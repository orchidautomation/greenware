import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { commandHelp, commandNames, helpOverview, suggestCommand } from "../src/cli/help.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const source = readFileSync(MAIN, "utf8");
const HELP = source.match(/const HELP = `([\s\S]*?)`;/)![1]!;

function gw(...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { env: { ...process.env, GW_HOME: "/nonexistent-factory", COLUMNS: "80" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

test("every command gw handles has a usage line (gw rejects anything that doesn't)", () => {
  const cases = [...source.matchAll(/^ {4}case "([a-z-]+)":/gm)].map((m) => m[1]!);
  expect(cases.length).toBeGreaterThan(10);
  const names = commandNames(HELP);
  expect(cases.filter((c) => !names.includes(c))).toEqual([]);
});

test("gw help <command> prints just that command, with its continuation lines", () => {
  expect(commandHelp(HELP, ["status"])).toBe(
    "  gw status [<client>] [--json [--full]] [--watch]\n      the board: every play and what it's waiting on\n      --json: one compact item per play with its next step; --full: every play's\n      full state; --watch redraws every 2s (terminal only)",
  );
  const login = commandHelp(HELP, ["client", "login"])!;
  expect(login.split("\n")[0]).toStartWith("  gw client login <id>");
  expect(login).toContain("--yes pins one");
  expect(login).not.toContain("gw client pin");
  // Extra words (a play ref) fall back to the command.
  expect(commandHelp(HELP, ["answer", "acme/p", "Q1"])).toContain("gw answer <client>/<play> <Qn>");
  expect(commandHelp(HELP, ["nope"])).toBeNull();
});

test("typos get the command they meant; nonsense gets none", () => {
  expect(suggestCommand(HELP, "stauts")).toBe("status");
  expect(suggestCommand(HELP, "aprove")).toBe("approve");
  expect(suggestCommand(HELP, "frobnicate")).toBeNull();
});

test("the real CLI: help, --help, typos without a factory, and gw clay --help left to Clay", () => {
  expect(gw("help", "logs").out).toContain("gw logs <client>/<play>");
  expect(gw("retry", "--help").out).toContain("gw retry <client>/<play>");
  const typo = gw("stauts");
  expect(typo.code).toBe(2); // a usage error
  expect(typo.err).toContain('Unknown command "stauts". Did you mean `gw status`?');
  expect(gw("help", "nope").err).toContain('No command "nope"');
  expect(gw("clay", "--help").out).not.toContain("the board"); // not gw's help
});

test("help covers every command and form an agent may type", () => {
  // `herdr inbox|gates|idea` is one entry that each name finds; the client popup has its own.
  for (const w of ["inbox", "gates", "idea"]) expect(commandHelp(HELP, ["herdr", w])).toStartWith("  gw herdr inbox|gates|idea [<client>|<client>/<play>]");
  expect(commandHelp(HELP, ["herdr", "client"])).toStartWith("  gw herdr client");
  expect(commandHelp(HELP, ["herdr", "view"])).toContain("internal");
  expect(commandHelp(HELP, ["herdr", "open-pane"])).toContain("internal");
  expect(commandHelp(HELP, ["upgrade"])).toContain("same as gw update");
  expect(commandHelp(HELP, ["--version"])).toContain("gw --version|-V");
  expect(commandHelp(HELP, ["init"])).toContain("--remember");
  for (const c of ["answer", "approve", "reject", "accept", "reopen"]) expect(commandHelp(HELP, [c])).toContain("[--no-run | --detach]");
  expect(commandHelp(HELP, ["watch"])).toContain("Terminal only");
  expect(gw("help", "herdr", "gates").code).toBe(0);
  expect(gw("help", "upgrade").out).toContain("gw upgrade");
  expect(suggestCommand(HELP, "stauts")).toBe("status"); // swapped letters are one edit
}, 30_000);

const longest = (text: string) => Math.max(...text.split("\n").map((l) => l.length));

test("gw --help: every command with the arguments to type, grouped by task, fits 80 columns and ends with next:", () => {
  const r = gw("--help");
  expect(r.code).toBe(0);
  const lines = r.out.trimEnd().split("\n");
  expect(lines[0]).toStartWith("gw ");
  expect(lines[0]).toContain("Greenware, from raw idea to verified Clay workflow");
  expect(longest(r.out)).toBeLessThanOrEqual(80);
  expect(lines.at(-1)).toBe("next: gw help <command>   # its flags and details, or gw help all for everything");
  const groups = lines.filter((l) => /^[A-Z]/.test(l));
  expect(groups).toEqual(["Get started", "Run and watch", "Decide", "Clients", "Blueprints", "Clay", "Herdr", "Benchmarks", "Maintenance"]);
  // Every command gw accepts is listed, each once, with its summary.
  for (const name of commandNames(HELP).filter((n) => !n.startsWith("-"))) expect(r.out, name).toMatch(new RegExp(`^  gw ${name}\\b`, "m"));
  expect(r.out).toContain("  gw --version|-V ");
  // Each command shows what to type after it, so `gw client precedent` alone is never a guess.
  expect(r.out).toMatch(/^ {2}gw status \[<client>\] +the board: every play and what it's/m);
  expect(r.out).toMatch(/^ {2}gw client precedent <id> /m);
  expect(r.out).toMatch(/^ {2}gw show <client>\/<play> /m);
  expect(r.out).not.toMatch(/\[[^\]\n]*$/m); // no optional part left open
  expect(lines.filter((l) => /^ {2}gw answer /.test(l))).toHaveLength(1);
  expect(r.out).not.toContain("…"); // summaries wrap, never cut
  // Each summary stands alone: an entry's first line, never a sentence that goes on below it.
  const rows = helpOverview(HELP, 200).split("\n").filter((l) => l.startsWith("  gw ")).map((l) => l.trim().split(/ {2,}/));
  const wide = helpOverview(HELP, 200).split("\n");
  for (const [name, what = wide[wide.findIndex((l) => l.trim() === name) + 1]!.trim()] of rows) {
    expect(what, name).toMatch(/^[a-z].*[a-z)?]$/i);
    expect([what.split("(").length, what], name).toEqual([what.split(")").length, what]);
    expect(what, name).not.toMatch(/ (?:and|or|the|a|of|to|only|whether|they|have|adding)$/);
  }
  expect(gw().out).toBe(r.out);
});

test("gw help all and gw help <command> fit 80 columns", () => {
  const all = gw("help", "all");
  expect(all.code).toBe(0);
  expect(all.out).toContain("Exit codes");
  expect(longest(all.out)).toBeLessThanOrEqual(80);
  expect(longest(HELP)).toBeLessThanOrEqual(80);
  // A narrower terminal truncates the summaries rather than wrapping a row.
  expect(helpOverview(HELP, 70).split("\n").filter((l) => l.startsWith("  gw ")).every((l) => l.length <= 70)).toBe(true);
});

test("a usage error is one line, then next: with where the command's usage is; --json keeps the message", () => {
  const missing = gw("blueprint");
  expect(missing.code).toBe(2);
  const docs = "docs: https://docs.greenware.sh/reference/troubleshooting#a-mistyped-command-or-flag";
  expect(missing.err).toBe(`gw: Missing blueprint subcommand.\nnext: gw help blueprint\n${docs}\n`);
  const flag = gw("approve", "acme/p", "--commnet", "x");
  expect(flag.err).toBe(`gw: unknown flag --commnet for gw approve (did you mean --comment?)\nnext: gw help approve\n${docs}\n`);
  expect(gw("init", "/nonexistent-factory/x", "--runner", "bogus").err).toBe(`gw: --runner must be one of headless, herdr, scripted; got "bogus"\nnext: gw help init\n${docs}\n`);
  expect(gw("stauts").err.split("\n")[1]).toBe("next: gw --help");
  expect(gw("stauts").err.split("\n")[2]).toBe(docs);
  const json = gw("blueprint", "--json");
  expect(JSON.parse(json.out).error.message).toContain("Missing blueprint subcommand. Usage:\n  gw blueprint show");
  expect(JSON.parse(json.out).error.docs).toBe("https://docs.greenware.sh/reference/troubleshooting#a-mistyped-command-or-flag");
});
