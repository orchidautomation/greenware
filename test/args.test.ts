import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs, parseCommand, SPECS, subcommands, UsageError } from "../src/cli/args.ts";
import { FactoryError } from "../src/core/factory.ts";

const parse = (cmd: string, ...argv: string[]) => parseArgs(cmd, SPECS[cmd]!, argv);
function usage(fn: () => unknown): string {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(UsageError);
    return (e as Error).message;
  }
  throw new Error("expected a UsageError");
}

test("--flag=value works for every value flag (init --clay=twin used to make a live factory)", () => {
  const p = parse("init", "f", "--runner=herdr", "--clay=twin");
  expect(p.str("runner")).toBe("herdr");
  expect(p.str("clay")).toBe("twin");
  expect(p.positional).toEqual(["f"]);
  expect(parse("approve", "acme/p", "--comment=looks good", "--gate=A").str("comment")).toBe("looks good");
  expect(parse("retry", "acme/p", "--from=plan").str("from")).toBe("plan");
  expect(parse("idea", "acme", "x", "--id=route").str("id")).toBe("route");
});

test("an empty or blank value is refused like a missing one (--workspace-id \"\" used to pin workspace \"\")", () => {
  for (const v of ["", "   ", "\t"]) {
    expect(usage(() => parse("approve", "acme/p", `--comment=${v}`))).toBe("--comment needs a value, got an empty one (gw approve)");
    expect(usage(() => parse("approve", "acme/p", "--waive-gold", v))).toContain("--waive-gold needs a value");
    expect(usage(() => parse("client add", "acme", "--workspace-id", v))).toContain("--workspace-id needs a value");
    expect(usage(() => parse("client research", "acme", "--model", v))).toContain("--model needs a value");
    expect(usage(() => parse("client precedent", "acme", "--forget", v))).toContain("--forget needs a value"); // repeatable too
  }
  // Integer flags keep their own message; a value with text around spaces is kept as typed.
  expect(usage(() => parse("client gold", "acme", "cw", "--limit="))).toContain("--limit must be a positive whole number");
  expect(parse("approve", "acme/p", "--comment", " 1-4 as recommended ").str("comment")).toBe(" 1-4 as recommended ");
});

test("a declared value flag takes the next argument even when it starts with --", () => {
  const p = parse("approve", "acme/p", "--gate", "A", "--comment", "--skip enrichment");
  expect(p.str("comment")).toBe("--skip enrichment");
  expect(p.str("gate")).toBe("A");
  expect(usage(() => parse("approve", "acme/p", "--comment"))).toContain("--comment needs a value");
  expect(usage(() => parse("idea", "acme", "x", "--id"))).toContain("--id needs a value");
});

test("-- ends options; a dash-leading answer survives with or without it", () => {
  const p = parse("answer", "acme/p", "Q2", "--", "--no competitors", "--no-run");
  expect(p.bool("no-run")).toBe(false);
  expect(p.text()).toBe("--no competitors --no-run");
  // A quoted "--no competitors" has a space, so it is text, not a flag.
  expect(parse("answer", "acme/p", "Q2", "--no competitors").text()).toBe("--no competitors");
});

test("unknown flags are usage errors with did-you-mean, and never swallow the next argument", () => {
  expect(usage(() => parse("approve", "acme/p", "--commnet", "ok"))).toBe("unknown flag --commnet for gw approve (did you mean --comment?)");
  expect(usage(() => parse("run", "--dry-run", "acme/route"))).toContain("unknown flag --dry-run for gw run");
  expect(usage(() => parse("status", "--jsno"))).toContain("did you mean --json?");
  expect(usage(() => parse("board", "--plian"))).toContain("did you mean --plain?");
  expect(usage(() => parse("models", "--frob"))).toContain("unknown flag --frob for gw models");
  expect(usage(() => parse("demo", "--x"))).toContain("it takes no flags");
  expect(usage(() => parse("show", "-x", "acme/p"))).toContain("unknown flag -x for gw show");
  expect(new UsageError("x")).toBeInstanceOf(FactoryError);
});

test("-n belongs to gw logs only, in every spelling; elsewhere it is text", () => {
  for (const argv of [["-n", "5"], ["-n5"], ["-n=5"], ["--n", "5"], ["--n=5"]]) expect(parse("logs", "acme/p", ...argv).int("n")).toBe(5);
  expect(parse("logs", "acme/p").int("n")).toBeUndefined();
  expect(usage(() => parse("logs", "acme/p", "-n", "abc"))).toContain('-n must be a positive whole number, got "abc"');
  expect(usage(() => parse("logs", "acme/p", "-n", "-3"))).toContain('got "-3"');
  expect(usage(() => parse("logs", "acme/p", "-n", "0"))).toContain('got "0"');
  expect(usage(() => parse("logs", "acme/p", "-n"))).toContain("-n needs a value");
  // Free text keeps its dashes: `gw answer acme/look Q2 no, top -n 5 only` used to store "no, top only".
  expect(parse("answer", "acme/look", "Q2", "no,", "top", "-n", "5", "only").text()).toBe("no, top -n 5 only");
  expect(parse("answer", "acme/look", "Q2", "-").text()).toBe("-");
});

test("integer flags are positive whole numbers (--limit ten used to export 0 records)", () => {
  expect(parse("client gold", "acme", "cw", "--limit", "10").int("limit")).toBe(10);
  for (const bad of ["ten", "1.5", "-1", "0", "1e3", ""]) expect(usage(() => parse("client gold", "acme", "cw", `--limit=${bad}`))).toContain("--limit must be a positive whole number");
  expect(usage(() => parse("wait", "acme/p", "--timeout", "soon"))).toContain("--timeout must be a positive whole number");
});

test("extra positionals are refused, naming them, with a --comment hint where the command has one", () => {
  const m = usage(() => parse("approve", "acme/p", "--gate", "A", "rulings: keep it"));
  expect(m).toContain('unexpected argument "rulings: keep it" for gw approve');
  expect(m).toContain('put free text in --comment "…"');
  expect(usage(() => parse("show", "acme/p", "acme/q", "more"))).toBe('unexpected argument "acme/q" "more" for gw show (it takes <client>/<play>)');
  expect(usage(() => parse("models", "x"))).toContain("it takes no arguments");
  // Free-text positionals collect the rest instead.
  expect(parse("client decide", "acme", "outreach.sequencer", "Outreach", "dot", "io", "only").text()).toBe("Outreach dot io only");
  expect(parse("idea", "acme", "lookalikes", "off", "closed-won").text()).toBe("lookalikes off closed-won");
});

test("single-value flags given twice are refused; repeatable flags keep every value", () => {
  expect(usage(() => parse("approve", "acme/p", "--comment", "a", "--comment", "b"))).toContain("--comment given twice");
  expect(usage(() => parse("logs", "acme/p", "-n", "1", "-n", "2"))).toContain("-n given twice");
  expect(parse("client standard", "acme", "k", "--rule", "r", "--golden", "companies:1=a", "--golden", "companies:2=b").list("golden")).toEqual(["companies:1=a", "companies:2=b"]);
  expect(usage(() => parse("status", "--json=yes"))).toContain("--json takes no value");
});

test("subcommands pick their own spec; unknown ones go to the caller's message", () => {
  const p = parseCommand("client", ["add", "acme", "--workspace-id=ws_1"], () => new UsageError("nope"));
  expect(p.command).toBe("client add");
  expect(p.str("workspace-id")).toBe("ws_1");
  expect(() => parseCommand("client", ["frob"], (s) => new UsageError(`sub ${s}`))).toThrow("sub frob");
  expect(() => parseCommand("herdr", [], (s) => new UsageError(`sub ${s}`))).toThrow("sub undefined");
  expect(usage(() => parseCommand("client", ["research", "acme", "--model", "x", "--skip-function"], () => new UsageError("")))).toContain("did you mean --skip-functions?");
  expect(subcommands("client")).toEqual(expect.arrayContaining(["add", "research", "login", "pin", "functions", "callers", "status", "refresh", "audience list", "audience map", "standard", "standards", "sheet", "approve", "icp", "decide", "decisions", "read-only", "reps", "resolve-call", "precedent", "gold", "suppression", "list", "audience forget"]));
  expect(subcommands("client")).toHaveLength(25);
  const aud = parseCommand("client", ["audience", "list", "acme", "--json"], () => new UsageError("nope"));
  expect(aud.command).toBe("client audience list");
  expect(aud.positional).toEqual(["acme"]);
  expect(aud.bool("json")).toBe(true);
  expect(() => parseCommand("client", ["audience", "bogus"], () => new UsageError("nope"))).toThrow('unknown subcommand "bogus" for gw client audience (try: list, map, forget)');
  expect(() => parseCommand("client", ["audience"], () => new UsageError("nope"))).toThrow("missing subcommand for gw client audience (try: list, map, forget)");
});

test("reading a flag the spec doesn't declare is a programming error, not a silent undefined", () => {
  expect(() => parse("approve", "acme/p").bool("approve")).toThrow("doesn't declare");
  expect(() => parse("approve", "acme/p").str("no-run")).toThrow("doesn't declare");
  expect(() => parse("show", "acme/p").text()).toThrow("no free-text positional");
});

test("the flags reserved for later slices are accepted now", () => {
  for (const c of ["show", "questions", "logs", "client status", "client list", "models", "idea", "run", "answer", "approve", "reject", "accept", "reopen", "retry", "stop"]) {
    expect(SPECS[c]!.boolean).toContain("json");
  }
  for (const c of ["run", "idea", "answer", "approve", "reject", "accept", "reopen", "retry"]) expect(SPECS[c]!.boolean).toContain("detach");
  expect(SPECS.status!.boolean).toContain("full");
  expect(SPECS.stop!.boolean).toContain("force");
  expect(SPECS.init!.boolean).toContain("remember");
  expect(parse("wait", "acme/p", "--timeout", "540", "--json").int("timeout")).toBe(540);
});

test("every flag main.ts reads is declared for some command", () => {
  const src = readFileSync(join(import.meta.dir, "..", "src", "cli", "main.ts"), "utf8");
  const read = [...src.matchAll(/p\.(bool|str|int|list)\("([a-z-]+)"\)/g)].map((m) => m[2]!);
  const declared = new Set(Object.values(SPECS).flatMap((s) => [...(s.boolean ?? []), ...(s.value ?? []), ...(s.int ?? []), ...(s.repeatable ?? [])]));
  expect(read.length).toBeGreaterThan(30);
  expect(read.filter((r) => !declared.has(r))).toEqual([]);
});
