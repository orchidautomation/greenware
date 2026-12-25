import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import type { Factory } from "../src/core/factory.ts";
import { decideGate, loadApproval } from "../src/core/gates.ts";
import { acquireLease, type Lease, leasePath, liveRuns } from "../src/core/lease.ts";
import { nextStep } from "../src/core/next.ts";
import { overlapLines, overlapNote, publishInTurn } from "../src/core/overlap.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { factoryAtGateA, type TempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

const runner = new ScriptedRunner("lookalikes");
const A = { gate: "A", decision: "approved" } as const;
const B = { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true } as const;
const one: PlayRef = { client: "acme", id: "p-01" };
const two: PlayRef = { client: "acme", id: "p-02" };

/** Two plays on the same saved audience, both waiting at Gate A. */
async function twoAtGateA(): Promise<Factory> {
  t = await factoryAtGateA();
  createPlay(t.f, "acme", "closed-won lookalikes for the west team", { id: two.id });
  await advance(t.f, two, { runner });
  acceptAllDefaults(t.f, two);
  await advance(t.f, two, { runner });
  return t.f;
}

const review = (f: Factory, ref: PlayRef, gate: "A" | "B") => gateReviewLines(f, loadPlay(f, ref), gate).map((l) => l.text).join("\n");
const edit = (f: Factory, ref: PlayRef, change: (prereqs: { audiences: unknown[]; existingTables?: string[] }) => void) => {
  const file = join(playDir(f, ref), "prereqs.json");
  const prereqs = JSON.parse(readFileSync(file, "utf8"));
  change(prereqs);
  writeFileSync(file, JSON.stringify(prereqs));
};
/** Gives a play a source audience of its own: the companies in one country, or the people in one. */
const from = (f: Factory, ref: PlayRef, name: string, field: string, value: string, entityType = "companies") => {
  writeFileSync(join(playDir(f, ref), "plan.md"), readFileSync(join(playDir(f, ref), "plan.md"), "utf8").replace(/^\| source \|.*$/m, ""));
  const people = entityType === "people";
  edit(f, ref, (p) => {
    p.audiences = [{ entityType, name: `[GREENWARE] ${name}`, description: name, role: "source", query: `count from ${entityType} where ${field} = '${value}'`, filter: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: field, dataPath: [people ? "contact_entity_field_values" : "account_entity_field_values", "field", field], operator: "Equal", value, entityType: people ? "CONTACT" : "ACCOUNT" }] } }];
  });
};
const lineOf = (f: Factory, ref: PlayRef, other: PlayRef) => overlapLines(f, loadPlay(f, ref)).find((l) => l.text.includes(`acme/${other.id} (`))?.text;

test("both gates name the client's other unfinished play on the same audience, and how many records are in both", async () => {
  const f = await twoAtGateA();
  // The play that got there second counted; the first one's gate shows the same number.
  expect(loadPlay(f, two).statusMessage).toContain("may reach the same people as acme/p-01 (3 records in both)");
  for (const [ref, other] of [[one, two], [two, one]] as const) {
    expect(review(f, ref, "A")).toContain(`acme/${other.id} (Gate A, gate): same source audience audseg_closedwon45d; same destination "Audiences: pending_ae_review", "Rep task to seed AE"; 3 records in both source audiences (Clay, `);
  }
  decideGate(f, one, A);
  await advance(f, one, { runner });
  expect(loadPlay(f, one).stage).toBe("gate_b");
  expect(loadPlay(f, one).statusMessage).toContain("may reach the same people as acme/p-02 (3 records in both)");
  expect(review(f, one, "B")).toContain("acme/p-02 (Gate A, gate): same source audience audseg_closedwon45d");
}, 60_000);

test("approved at Gate B before either published, the second play stops before publishing and names the first", async () => {
  const f = await twoAtGateA();
  for (const ref of [one, two]) decideGate(f, ref, A);
  for (const ref of [one, two]) await advance(f, ref, { runner });
  for (const ref of [one, two]) decideGate(f, ref, B);
  await advance(f, one, { runner });
  const live = JSON.parse(readFileSync(join(playDir(f, one), "published.json"), "utf8")).workflowId as string;

  const back = await advance(f, two, { runner });
  expect([back.stage, back.status]).toEqual(["gate_b", "gate"]);
  expect(back.statusMessage).toStartWith(`Not published: acme/p-01: ${live} "Closed-won lookalikes" (same name)`);
  expect(existsSync(join(playDir(f, two), "published.json"))).toBe(false);
  expect(Object.values(JSON.parse(readFileSync(join(f.root, ".greenware", "twin", "state.json"), "utf8")).workflows as Record<string, { publishedSnapshotId: string | null }>).filter((w) => w.publishedSnapshotId)).toHaveLength(1);
  // The old approval is spent: running it again publishes nothing, and only a new one that names the first does.
  expect(loadApproval(f, two, "B")?.decision).toBe("rejected");
  expect((await advance(f, two, { runner })).stage).toBe("gate_b");
  expect(nextStep(f, back).command).toContain("--ack-live");
  decideGate(f, two, { ...B, ackLive: [live] });
  expect((await advance(f, two, { runner })).status).toBe("done");
}, 60_000);

test("a client's workflows publish one at a time, and a lock left by a dead process is taken over", async () => {
  t = await factoryAtGateA();
  const play = loadPlay(t.f, one);
  const turn = acquireLease(t.f, { client: "acme", id: ".publish" }, "run-other") as Lease;
  // It is no play of its own: an update or a sweep must not wait for one.
  expect(liveRuns(t.f)).toEqual([]);
  let published = 0;
  const publish = () => (published++, play);
  const run = { signal: new AbortController().signal, held: () => true };
  const waiting = publishInTurn(t.f, play, run, publish);
  await Bun.sleep(50);
  expect(published).toBe(0);
  expect(loadPlay(t.f, one).statusMessage).toBe("Waiting for another play of acme to finish publishing");
  turn.release();
  await waiting;
  expect(published).toBe(1);

  const stuck = acquireLease(t.f, { client: "acme", id: ".publish" }, "run-other") as Lease;
  const gaveUp = await publishInTurn(t.f, play, { ...run, waitMs: 0 }, publish);
  expect([gaveUp.status, published]).toEqual(["blocked", 1]);
  expect(gaveUp.statusMessage).toContain("Nothing was published; once it's done, gw retry acme/p-01");
  const stopped = new AbortController();
  stopped.abort();
  expect((await publishInTurn(t.f, play, { ...run, signal: stopped.signal }, publish)).status).toBe("ready");
  stuck.release();

  const gone = { pid: 2 ** 22 + 1, host: hostname(), runId: "run-dead", startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() };
  writeFileSync(leasePath(t.f, { client: "acme", id: ".publish" }), JSON.stringify(gone));
  await publishInTurn(t.f, play, run, publish);
  expect(published).toBe(2);
});

test("different audiences are compared by their records, and what can't be counted is said, never left out", async () => {
  const f = await twoAtGateA();
  from(f, one, "US", "country", "United States");
  from(f, two, "Banks", "industry", "Financial Services");
  expect(lineOf(f, one, two)).toContain("records in both: not known, because they weren't counted since one of the two plans was written");

  overlapNote(f, loadPlay(f, one));
  const counted = lineOf(f, one, two)!;
  expect(counted).toContain("; 2 records in both source audiences (Clay, ");
  expect(counted).not.toContain("same source audience");

  // One more source that Clay can't count by: the number is only the least there is.
  edit(f, two, (p) => Object.assign(p, { existingTables: ["source:t_abc"] }));
  overlapNote(f, loadPlay(f, one));
  expect(lineOf(f, one, two)).toContain("; at least 2 records in both");
  edit(f, two, (p) => Object.assign(p, { existingTables: [] }));

  // A plan written since: the old number is about another audience.
  from(f, two, "Software", "industry", "Software Development");
  expect(lineOf(f, one, two)).toContain("not known");

  from(f, two, "Leads", "job_title", "Controller", "people");
  overlapNote(f, loadPlay(f, one));
  expect(lineOf(f, one, two)).toContain("not known, because one starts from people and the other from companies");

  from(f, two, "Odd", "no_such_field", "x");
  overlapNote(f, loadPlay(f, one));
  expect(lineOf(f, one, two)).toContain("not known, because Clay couldn't count the records in both");

  edit(f, two, (p) => Object.assign(p, { audiences: [], existingTables: ["source:t_abc"] }));
  overlapNote(f, loadPlay(f, one));
  expect(lineOf(f, one, two)).toContain("not known, because Clay has no filter to count that play's audience by");
}, 60_000);

test("a play with no plan yet is named as not compared, and one that is finished or shares nothing it was stopped with is not listed", async () => {
  t = await factoryAtGateA();
  expect(overlapLines(t.f, loadPlay(t.f, one))).toEqual([]);
  const other = createPlay(t.f, "acme", "win back churned accounts", { id: two.id });
  expect(lineOf(t.f, one, two)).toBe("  acme/p-02 (Decompose, ready): records in both: not known, because it has no plan yet");
  for (const status of ["stopped", "done", "retired"] as const) {
    savePlay(t.f, { ...other, status });
    expect(overlapLines(t.f, loadPlay(t.f, one))).toEqual([]);
  }
});
