/** An approval gw was killed in the middle of applying is finished with every yes the person gave, and no other (ORCHID-766, ORCHID-739). */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayConfigHome, loadClient } from "../src/core/factory.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { previewCuts } from "../src/core/cuts.ts";
import { audienceChangesPath, previewAudienceChanges } from "../src/core/gate-asks.ts";
import { approvalPath, loadApproval } from "../src/core/gates.ts";
import { loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { deadRuns } from "../src/core/resume.ts";
import { goesOn, goesOnUnasked } from "../src/core/pick-up.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { advance } from "../src/core/engine.ts";
import { decideConfirmed as decideGate, approveShown, cutShort, factoryAtGateA, type TempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
afterEach(() => t?.cleanup());
const ref = { client: "acme", id: "p-01" };

type Raw = Record<string, any>;
const plan = (change: (p: Raw) => Raw) => {
  const path = join(playDir(t.f, ref), "prereqs.json");
  writeFileSync(path, JSON.stringify(change(JSON.parse(readFileSync(path, "utf8")))));
};
const inClay = (...args: string[]): Raw => {
  const c = loadClient(t.f, "acme");
  const r = new ClayTwin(t.f.root, { workspaceName: `${c.name} (twin)`, configHome: clayConfigHome(t.f, c) }).exec(args, t.f.root, "lookalikes")!;
  if (r.exitCode !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as Raw;
};
const built = { stage: "build", status: "ready" };

test("--ack-todo, --waive-gold and a risk that was shown", async () => {
  t = await factoryAtGateA(false);
  plan((p) => ({ ...p, external: [{ key: "crm.attio", what: "Connect Attio in Clay", neededBy: "build", reason: "connection_missing", connection: "attio" }], risks: [{ effect: "build_stops", what: "The first lookup might fail", youCan: "Run it once in Clay" }] }));
  const { play, given, resumed } = await cutShort(t.f, ref, () => approveShown(t.f, ref, { ackTodos: ["crm.attio"], waiveGold: "The client has no closed-won export yet" }));
  expect(given).toMatchObject({ acknowledgedTodos: ["crm.attio"], waiveGold: "The client has no closed-won export yet", reviewHash: expect.any(String) });
  expect(resumed).toEqual(given);
  expect(play).toMatchObject(built);
});

test("a reason typed for missing gold data needs no hash, then or when it is finished", async () => {
  t = await factoryAtGateA(false);
  const { play, given, resumed } = await cutShort(t.f, ref, () => decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The client has no closed-won export yet" }));
  expect(given.reviewHash).toBeUndefined();
  expect(resumed).toEqual(given);
  expect(play).toMatchObject(built);
});

test("what a yes accepted with no word stays that, and never becomes the person's own reason or flag", async () => {
  t = await factoryAtGateA(false);
  t.f.config.maxNewFieldsPerPlay = 1;
  plan((p) => ({ ...p, fieldBudgetRequest: "Each routing key is read by a different team", fields: [...p.fields, ...["One", "Two"].map((x) => ({ entityType: "companies", name: `[GREENWARE] Key ${x}`, dataType: "text", purpose: "Routing" }))] }));
  const { play, given, resumed } = await cutShort(t.f, ref, () => approveShown(t.f, ref));
  expect(given.acceptedByYes?.map((x) => x.kind)).toEqual(["gold", "field_budget"]);
  expect(given.waiveGold).toBeUndefined();
  expect(resumed).toEqual(given);
  expect(play).toMatchObject(built);
});

test("--update-audience: the audience Clay holds by then is the reviewed one, and it is changed once", async () => {
  t = await factoryAtGateA();
  const leaf = (operator: string, value: number) => ({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["employees"], key: "employees", operator, value, entityType: "ACCOUNT" }] });
  const id = inClay("audiences", "create", "--entity-type", "companies", "--name", "Closed won", "--description", "the client's own", "--filter", JSON.stringify(leaf("GreaterThan", 200))).id as string;
  plan((p) => ({ ...p, audiences: [...p.audiences, { id, entityType: "companies", name: "Closed won", description: "the client's own", query: "count from companies where employees >= 100", filter: leaf("GreaterThanOrEqual", 100) }] }));
  previewCuts(t.f, ref); // as when a plan with this audience reaches the gate
  previewAudienceChanges(t.f, loadPlay(t.f, ref));
  expect(existsSync(audienceChangesPath(t.f, ref))).toBe(true);
  const { play, given, resumed } = await cutShort(t.f, ref, () => approveShown(t.f, ref, { updateAudiences: [id] }));
  expect(given.updatedAudiences).toEqual([id]);
  expect(resumed).toEqual(given);
  expect(play).toMatchObject(built);
  const updates = readFileSync(join(playDir(t.f, ref), "events.jsonl"), "utf8").split("\n").filter((l) => l.includes('"audiences","update"'));
  expect(updates).toHaveLength(1);
});

test("a plan's risk that is new since the yes sends it back to the gate, with what the person said", async () => {
  t = await factoryAtGateA(false);
  const before = loadPlay(t.f, ref);
  approveShown(t.f, ref, { waiveGold: "The client has no closed-won export yet" });
  savePlay(t.f, before);
  plan((p) => ({ ...p, risks: [{ effect: "build_stops", what: "The first lookup might fail", youCan: "Run it once in Clay" }] }));
  const play = await advance(t.f, ref, { maxSteps: 0 });
  expect(play).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(play.statusMessage).toContain("it no longer applies");
  expect(play.statusMessage).toContain("The client has no closed-won export yet");
  expect(loadApproval(t.f, ref, "A")).toMatchObject({ decision: "rejected", voided: { why: expect.stringContaining("prereqs.json") } });
});

test("gw resume and an open window finish it too, but not one given more than a day ago: that takes gw run with the play's name", async () => {
  t = await factoryAtGateA();
  const before = loadPlay(t.f, ref);
  approveShown(t.f, ref);
  savePlay(t.f, before);
  const mine = () => deadRuns(t.f).find((x) => x.play.id === ref.id)!;
  expect(mine()).toMatchObject({ resume: true, why: "it was stopped before what was decided was applied" });
  const old = { ...loadApproval(t.f, ref, "A")!, mac: undefined, at: new Date(Date.now() - 25 * 3600_000).toISOString() };
  writeSignedRecord(t.f, approvalPath(t.f, ref, "A"), "approval", old as unknown as Record<string, unknown>);
  savePlay(t.f, { ...before, attempts: before.attempts.map((a) => ({ ...a, startedAt: old.at, endedAt: old.at })) });
  expect(goesOnUnasked(t.f, loadPlay(t.f, ref))).toBe(false);
  expect(mine().resume).toBe(false);
  expect(goesOn(t.f, loadPlay(t.f, ref))).toBe(true);
});
