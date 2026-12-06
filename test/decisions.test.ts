import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { currentDecisions, decide, decisionLog } from "../src/core/decisions.ts";
import { clientDir } from "../src/core/factory.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

test("decisions are keyed and append-only; the latest per key is in force and rendered for agents", () => {
  t = tempFactory();
  decide(t.f, "acme", { key: "outreach.sequencer", value: "amplemarket", by: "sam" });
  decide(t.f, "acme", { key: "outreach.sequencer", value: "instantly", note: "Amplemarket isn't connected", by: "sam" });
  decide(t.f, "acme", { key: "workflow.read_back", value: "none: a Clay action's success is the receipt", by: "sam", play: "acme/p1" });
  expect(decisionLog(t.f, "acme").length).toBe(3);
  expect(currentDecisions(t.f, "acme").map((d) => [d.key, d.value])).toEqual([
    ["outreach.sequencer", "instantly"],
    ["workflow.read_back", "none: a Clay action's success is the receipt"],
  ]);
  const md = readFileSync(join(clientDir(t.f, "acme"), "decisions.md"), "utf8");
  expect(md).toContain("`outreach.sequencer`: instantly (Amplemarket isn't connected). sam");
  expect(md).not.toContain("amplemarket.");
  expect(md).toContain("from acme/p1");
  // It no longer promises an authority nothing checks (ORCHID-430).
  expect(md).not.toContain("override");
});

test("a constraint decision is machine-checked; its row says so and a bad value is refused", () => {
  t = tempFactory();
  const value = JSON.stringify({ requiresInput: [{ function: "t_persona", input: "Persona", matches: "A" }] });
  decide(t.f, "acme", { key: "constraint.persona", value, by: "sam" });
  const md = readFileSync(join(clientDir(t.f, "acme"), "decisions.md"), "utf8");
  expect(md).toContain("machine-checked at Plan");
  expect(md).toContain("`constraint.persona`");
  expect(() => decide(t.f, "acme", { key: "constraint.bad", value: "not json", by: "sam" })).toThrow(/isn't JSON/);
  expect(() => decide(t.f, "acme", { key: "constraint.empty", value: "{}", by: "sam" })).toThrow(/name at least one of requiresInput, precedes or writeSwitch/);
});

test("bad keys and empty values are refused", () => {
  t = tempFactory();
  expect(() => decide(t.f, "acme", { key: "Sequencer", value: "x" })).toThrow(/dotted lowercase/);
  expect(() => decide(t.f, "acme", { key: "outreach.sequencer", value: " " })).toThrow(/needs a value/);
  expect(() => decide(t.f, "nobody", { key: "outreach.sequencer", value: "x" })).toThrow();
});
