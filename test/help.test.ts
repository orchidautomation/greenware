import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { commandHelp, commandNames, suggestCommand } from "../src/cli/help.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const source = readFileSync(MAIN, "utf8");
const HELP = source.match(/const HELP = `([\s\S]*?)`;/)![1]!;

function gw(...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { env: { ...process.env, GW_HOME: "/nonexistent-factory" } });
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
    "  gw status [<client>] [--json [--full]] [--watch]\n                                    the board; --json: one compact item per play with its next step; --full:\n                                    every play's full state; --watch redraws every 2s (terminal only)",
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
  // `herdr inbox|gates|idea|client` is one entry that each name finds.
  for (const w of ["inbox", "gates", "idea", "client"]) expect(commandHelp(HELP, ["herdr", w])).toStartWith("  gw herdr inbox|gates|idea|client");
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
