/**
 * The rules of the before-a-release upgrade check (scripts/upgrade-check.ts). The check itself starts real plays on
 * two versions of the source and takes about a minute, so a person runs it; this suite never does.
 */
import { expect, test } from "bun:test";
import { type ExpectedFailure, exitCode, judge, newestTag, nextCommand, type Outcome, parseArgs, stepBack, type Verdict } from "../scripts/upgrade-check.ts";

const entry: ExpectedFailure = { from: "v0.20.1", stop: "gate-b", message: 'maps "entity_type", which is not an input', issue: "ORCHID-770" };
const failed = (output: string, over: Partial<Outcome> = {}): Outcome => ({ stop: "gate-b", ok: false, upgraded: true, output, ...over });
const passed = (over: Partial<Outcome> = {}): Outcome => ({ stop: "gate-b", ok: true, upgraded: true, output: "", ...over });

test("the newest tag is the highest version, not the last by name or by position", () => {
  expect(newestTag(["v0.20.1", "v0.9.0", "v0.20.0", "v0.3.12"])).toBe("v0.20.1");
  expect(newestTag(["v0.9.0", "v0.10.0"])).toBe("v0.10.0");
});

test("a release beats its own prerelease, and tags that aren't versions don't count", () => {
  expect(newestTag(["v1.0.0", "v1.0.0-rc.1", "vnext", "v2", ""])).toBe("v1.0.0");
  expect(newestTag(["vnext", ""])).toBeUndefined();
});

test("a failure with the expected message is expected, however the terminal wrapped it", () => {
  expect(judge("v0.20.1", failed('publish failed: node maps "entity_type", which\n      is not an input of upsert'), [entry])).toEqual({ kind: "expected", entry });
});

test("a different message at the same stop point is a failure, and names the entry it isn't", () => {
  expect(judge("v0.20.1", failed("signature mismatch"), [entry])).toEqual({ kind: "failed", entry });
});

test("an entry covers only its own release and stop point", () => {
  expect(judge("v0.20.0", failed(entry.message), [entry])).toEqual({ kind: "failed", entry: undefined });
  expect(judge("v0.20.1", failed(entry.message, { stop: "gate-a" }), [entry])).toEqual({ kind: "failed", entry: undefined });
  expect(judge("v0.20.1", passed({ stop: "gate-a" }), [entry])).toEqual({ kind: "pass" });
});

test("an expected failure that no longer fails says to remove the entry", () => {
  expect(judge("v0.20.1", passed(), [entry])).toEqual({ kind: "remove-entry", entry });
});

test("a play the old release never got to its stop point is a failure, even with the expected message", () => {
  expect(judge("v0.20.1", failed(entry.message, { upgraded: false }), [entry]).kind).toBe("failed");
});

test("exit 0 needs all five stop points, each passed or expected", () => {
  const pass: Verdict = { kind: "pass" };
  const four = [pass, pass, pass, pass];
  expect(exitCode([...four, pass])).toBe(0);
  expect(exitCode([...four, { kind: "expected", entry }])).toBe(0);
  expect(exitCode([...four, { kind: "failed" }])).toBe(1);
  expect(exitCode([...four, { kind: "remove-entry", entry }])).toBe(1);
  expect(exitCode(four)).toBe(1);
  expect(exitCode([])).toBe(1);
});

test("arguments it can't use are refused, not ignored", () => {
  expect(parseArgs([])).toEqual({ keep: false });
  expect(parseArgs(["--from", "v0.20.1", "--keep"])).toEqual({ from: "v0.20.1", keep: true });
  expect(parseArgs(["--from"])).toBeNull();
  expect(parseArgs(["--from", "--keep"])).toBeNull();
  expect(parseArgs(["--form", "v0.20.1"])).toBeNull();
});

test("a play whose old plan or draft is refused goes back with the command gw prints, not a second try", () => {
  const replan = { action: "reject_gate", replan: true, command: 'gw reject acme/look-01 --gate A --to plan --comment "<their rulings for the replan>"' };
  expect(nextCommand({ stage: "gate_a", status: "gate" }, replan)).toEqual(["reject", "acme/look-01", "--gate", "A", "--to", "plan", "--comment", "Write it again under the new gw"]);
  expect(nextCommand({ stage: "publish", status: "blocked" }, { action: "reopen", command: 'gw reopen acme/look-01 --gate B --comment "Fix what Clay refused"' })).toEqual(["reopen", "acme/look-01", "--gate", "B", "--comment", "Fix what Clay refused"]);
  expect(nextCommand({ stage: "gate_a", status: "gate" }, { action: "approve_gate", command: "gw approve acme/look-01 --gate A" })?.[0]).toBe("approve");
});

test("a play gw can only tell a person to retry is stuck", () => {
  const retry = { action: "retry", command: "gw retry acme/look-01" };
  expect(stepBack(retry)).toBeUndefined();
  expect(nextCommand({ stage: "publish", status: "blocked" }, retry)).toBeUndefined();
});
