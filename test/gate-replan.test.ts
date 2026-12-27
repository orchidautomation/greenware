import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gateReplanChecks } from "../src/cli/doctor.ts";
import { renderBoard } from "../src/cli/board.ts";
import { showJson, statusCell, statusItem } from "../src/cli/views.ts";
import { advance } from "../src/core/engine.ts";
import { gateReplan } from "../src/core/gate-replan.ts";
import { decideGate } from "../src/core/gates.ts";
import { playItems } from "../src/core/inbox.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { loadStandards, setStandard, standardsIn } from "../src/core/standards.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { VERSION } from "../src/version.ts";
import { decideShown, tempFactory, type TempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());
const scripted = new ScriptedRunner("lookalikes");

async function gateA() {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "old-plan" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref).status).toBe("gate");
  return ref;
}

const editJson = (path: string, edit: (x: Record<string, unknown>) => void) => {
  const x = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  edit(x);
  writeFileSync(path, JSON.stringify(x, null, 2));
};

/**
 * Pretend Spec and Plan ran under another gw: rewrite the `engine` their stage.started events recorded, and drop it
 * from the attempts (re-signed through savePlay), as on a play recorded before attempts carried it.
 */
function plannedUnder(dir: string, version: string | null) {
  const ref = { client: "acme", id: "old-plan" };
  const p = loadPlay(t.f, ref);
  savePlay(t.f, { ...p, attempts: p.attempts.map(({ engine: _, ...a }) => a) });
  const path = join(dir, "events.jsonl");
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => {
    const e = JSON.parse(l);
    if (e.type === "stage.started") {
      if (version === null) delete e.data.engine;
      else e.data.engine = version;
    }
    return JSON.stringify(e);
  });
  writeFileSync(path, `${lines.join("\n")}\n`);
}

test("a Gate A play that passes today's checks reads as before: review and decide, approve next", async () => {
  const ref = await gateA();
  const play = loadPlay(t.f, ref);
  expect(gateReplan(t.f, play)).toBeNull();
  expect(nextStep(t.f, play).action).not.toBe("reject_gate");
  expect(statusCell(play, gateReplan(t.f, play))).toBe("at Gate A · review and decide");
  expect(playItems(t.f, play)[0]!.title).toBe("Gate A: review and decide");
  expect(showJson(t.f, play).gate!.replan).toBeNull();
  expect(gateReplanChecks(t.f)).toEqual([]);
});

test("a Gate A plan written before triggers were required says replan needed everywhere, with the reject command, and writes nothing", async () => {
  const ref = await gateA();
  const dir = playDir(t.f, ref);
  // The 2026-12-11 case: a plan from an older gw whose prereqs.json has no triggers.
  editJson(join(dir, "prereqs.json"), (x) => delete x.triggers);
  plannedUnder(dir, "0.16.2");
  const state = readFileSync(join(dir, "state.json"), "utf8");
  const events = readFileSync(join(dir, "events.jsonl"), "utf8");
  const play = loadPlay(t.f, ref);

  const r = gateReplan(t.f, play)!;
  expect(r.gate).toBe("A");
  expect(r.to).toBe("plan");
  expect(r.plannedUnder).toBe("0.16.2");
  expect(r.checks.join("\n")).toContain("prereqs.json");
  expect(r.command).toBe(`gw reject acme/old-plan --gate A --to plan --comment "<their rulings for the replan>"`);

  const next = nextStep(t.f, play);
  expect(next.action).toBe("reject_gate");
  expect(next.command).toBe(r.command);
  expect(next.needsHuman).toBe(true);
  expect(next.reason).toContain("replan needed (planned under 0.16.2)");
  expect(next.reason).toContain("prereqs.json");

  expect(statusCell(play, r)).toBe("at Gate A · replan needed (planned under 0.16.2)");
  expect(renderBoard([play], { width: 160, links: false, factory: t.f })).toContain("replan needed (planned under 0.16.2)");
  expect(statusItem(t.f, play).next.command).toBe(r.command);
  const item = playItems(t.f, play)[0]!;
  expect(item.title).toBe("Gate A: replan needed (planned under 0.16.2)");
  expect(item.next).toBe(r.command);
  expect(item.detail).toContain("prereqs.json");
  const gate = showJson(t.f, play).gate!;
  expect(gate.replan).toEqual({ checks: r.checks, to: "plan", plannedUnder: "0.16.2", command: r.command });
  const doctor = gateReplanChecks(t.f);
  expect(doctor).toHaveLength(1);
  expect(doctor[0]).toMatchObject({ name: "play acme/old-plan", ok: null, fix: `gw reject acme/old-plan --gate A --to plan --comment "<your rulings for the replan>"` });

  // Read-only: the signed state and the event log are byte-for-byte what they were.
  expect(readFileSync(join(dir, "state.json"), "utf8")).toBe(state);
  expect(readFileSync(join(dir, "events.jsonl"), "utf8")).toBe(events);

  // And approval refuses it with the same words as before the checks were shared.
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", comment: "1-4 as recommended" })).toThrow(/^Cannot approve the plan: .*prereqs\.json/);
});

test("a contract check that fails sends the replan back to Spec", async () => {
  const ref = await gateA();
  const dir = playDir(t.f, ref);
  // A play specced before v0.10.0: its assertions name no pathNode.
  editJson(join(dir, "contract.json"), (x) => {
    for (const a of x.assertions as Record<string, unknown>[]) delete a.pathNode;
  });
  const r = gateReplan(t.f, loadPlay(t.f, ref))!;
  expect(r.to).toBe("spec");
  expect(r.checks.some((c) => c.includes("pathNode"))).toBe(true);
  expect(r.command).toContain("--gate A --to spec");
});

test("the version shown is the one the plan was written under, and none is claimed when it's this gw or unknown", async () => {
  const ref = await gateA();
  const dir = playDir(t.f, ref);
  editJson(join(dir, "prereqs.json"), (x) => delete x.triggers);
  // Written under this gw (a hand edit, say): replan needed, no version claimed.
  let r = gateReplan(t.f, loadPlay(t.f, ref))!;
  expect(r.plannedUnder).toBeNull();
  expect(statusCell(loadPlay(t.f, ref), r)).toBe("at Gate A · replan needed");
  // Before v0.16.0 stage.started recorded no version.
  plannedUnder(dir, null);
  r = gateReplan(t.f, loadPlay(t.f, ref))!;
  expect(r.olderUnknown).toBe(true);
  expect(statusCell(loadPlay(t.f, ref), r)).toBe("at Gate A · replan needed (planned under an older gw)");
  expect(VERSION).not.toBe("0.16.2");
});

test("at Gate B, a golive.md Publish can't apply says replan needed and sends it back to Plan", async () => {
  const ref = await gateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner: scripted, maxSteps: 20 });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
  expect(gateReplan(t.f, loadPlay(t.f, ref))).toBeNull();
  // A golive.md written as notes (before v0.15.0): Gate B's approval refuses it.
  writeFileSync(join(playDir(t.f, ref), "golive.md"), "# Go-live\n\n- raise the limit to 50 → once it's tested\n");
  const play = loadPlay(t.f, ref);
  const r = gateReplan(t.f, play)!;
  expect(r).toMatchObject({ gate: "B", to: "plan" });
  expect(r.command).toContain("gw reject acme/old-plan --gate B --to plan");
  expect(nextStep(t.f, play)).toMatchObject({ action: "reject_gate", command: r.command });
  expect(statusCell(play, r)).toStartWith("at Gate B · replan needed");
});

test("at Gate B, standards that changed since Gate A say replan needed everywhere, and a yes that Publish would stop is refused", async () => {
  const ref = await gateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner: scripted, maxSteps: 20 });
  expect(gateReplan(t.f, loadPlay(t.f, ref))).toBeNull();
  const before = loadStandards(t.f, "acme");
  setStandard(t.f, "acme", { key: "icp.company.default", rule: "Companies with 50–500 employees.", by: "dana" });
  const play = loadPlay(t.f, ref);
  const r = gateReplan(t.f, play)!;
  expect(r).toMatchObject({ gate: "B", to: "plan", plannedUnder: null, olderUnknown: false });
  expect(r.checks).toEqual(["the client's standards changed since Gate A was approved (icp.company.default), so its approval no longer counts and Publish would stop"]);
  expect(r.command).toBe('gw reject acme/old-plan --gate B --to plan --comment "plan it again under the changed icp.company.default"');
  expect(statusCell(play, r)).toBe("at Gate B · replan needed");
  expect(playItems(t.f, play)[0]!).toMatchObject({ title: "Gate B: replan needed", next: r.command });
  expect(nextStep(t.f, play)).toMatchObject({ action: "reject_gate", command: r.command });
  // Refused as that whatever else the yes lacks, and nothing is recorded.
  expect(() => decideShown(t.f, ref, { gate: "B", decision: "approved" })).toThrow(`Gate B: ${r.checks[0]}. Have it planned again: ${r.command}`);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
  // The printed command is taken, and Plan writes it under the new standards.
  decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "plan", comment: "plan it again under the changed icp.company.default" });
  await advance(t.f, ref, { runner: scripted, maxSteps: 3 });
  expect(standardsIn(playDir(t.f, ref))).toEqual(loadStandards(t.f, "acme"));
  expect(loadStandards(t.f, "acme")).not.toEqual(before);
}, 20_000);
