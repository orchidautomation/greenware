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
});

test("bad keys and empty values are refused", () => {
  t = tempFactory();
  expect(() => decide(t.f, "acme", { key: "Sequencer", value: "x" })).toThrow(/dotted lowercase/);
  expect(() => decide(t.f, "acme", { key: "outreach.sequencer", value: " " })).toThrow(/needs a value/);
  expect(() => decide(t.f, "nobody", { key: "outreach.sequencer", value: "x" })).toThrow();
});
