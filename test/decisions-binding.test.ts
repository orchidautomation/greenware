import { afterEach, expect, test } from "bun:test";
import { decide } from "../src/core/decisions.ts";
import { advance } from "../src/core/engine.ts";
import { decideGate as decideUnshown, isGateApproved } from "../src/core/gates.ts";
import { createPlay, type PlayRef } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideRead as decideGate, readBy, type TempFactory, tempFactory } from "./helpers.ts";

// ORCHID-430: Gate A compares the client's checked decisions live against the plan's snapshot.
let t: TempFactory;
afterEach(() => t?.cleanup());

const constraint = JSON.stringify({ requiresInput: [{ function: "t_persona", input: "Persona", matches: "ICP-A" }] });

async function gateA(): Promise<PlayRef> {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "decisions" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  return ref;
}

test("a checked decision recorded after the plan was written stops Gate A", async () => {
  const ref = await gateA();
  decide(t.f, "acme", { key: "constraint.persona", value: constraint, by: "sam" });
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/Client decisions changed since the plan was written: `constraint.persona`/);
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
});

test("an unrelated decision recorded after the plan was written is named once to somebody who opened no review, and does not stop Gate A", async () => {
  const ref = await gateA();
  decide(t.f, "acme", { key: "outreach.sequencer", value: "instantly", by: "sam" });
  expect(() => readBy(() => decideUnshown(t.f, ref, { gate: "A", decision: "approved" }))).toThrow('NOT IN THIS PLAY: the client\'s decision outreach.sequencer: "instantly", which the plan was made without');
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
});

test("a checked decision recorded after Gate A voids the approval it was not made under", async () => {
  const ref = await gateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
  decide(t.f, "acme", { key: "constraint.persona", value: constraint, by: "sam" });
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
});
