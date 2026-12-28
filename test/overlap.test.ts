import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { previewCuts } from "../src/core/cuts.ts";
import { advance } from "../src/core/engine.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { gateReview, loadApproval } from "../src/core/gates.ts";
import { acquireLease, type Lease, leasePath, liveRuns } from "../src/core/lease.ts";
import { ledgerPath } from "../src/core/ledger.ts";
import { nextStep, waysOf } from "../src/core/next.ts";
import { overlapFacts, overlapLines, overlapNote, publishInTurn } from "../src/core/overlap.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { RECORDS } from "../src/clay/twin-records.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { expectedMost } from "../src/core/plan-audiences.ts";
import { shownChanged } from "../src/core/shown.ts";
import { decideConfirmed as decideGate, decideShown, factoryAtGateA, readBy, type TempFactory } from "./helpers.ts";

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
  decideShown(f, one, A);
  await advance(f, one, { runner });
  expect(loadPlay(f, one).stage).toBe("gate_b");
  expect(loadPlay(f, one).statusMessage).toContain("may reach the same people as acme/p-02 (3 records in both)");
  expect(review(f, one, "B")).toContain("acme/p-02 (Gate A, gate): same source audience audseg_closedwon45d");
}, 60_000);

test("approved at Gate B before either published, the second play stops before publishing and names the first", async () => {
  const f = await twoAtGateA();
  for (const ref of [one, two]) decideShown(f, ref, A);
  for (const ref of [one, two]) await advance(f, ref, { runner });
  for (const ref of [one, two]) decideShown(f, ref, B);
  await advance(f, one, { runner });
  const live = JSON.parse(readFileSync(join(playDir(f, one), "published.json"), "utf8")).workflowId as string;

  const back = await advance(f, two, { runner });
  expect([back.stage, back.status]).toEqual(["gate_b", "gate"]);
  expect(back.statusMessage).toStartWith(`Not published: acme/p-01: ${live} "Closed-won lookalikes" (same name and audience)`);
  expect(existsSync(join(playDir(f, two), "published.json"))).toBe(false);
  expect(Object.values(JSON.parse(readFileSync(join(f.root, ".greenware", "twin", "state.json"), "utf8")).workflows as Record<string, { publishedSnapshotId: string | null }>).filter((w) => w.publishedSnapshotId)).toHaveLength(1);
  // The old approval is spent: running it again publishes nothing, and only a new one that names the first does.
  expect(loadApproval(f, two, "B")?.decision).toBe("rejected");
  expect((await advance(f, two, { runner })).stage).toBe("gate_b");
  expect(waysOf(nextStep(f, back)).at(-1)!.command).toContain(`--ack-live ${live}`);
  decideShown(f, two, { ...B, ackLive: [live] });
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

  // Another machine's is never taken over: whether that process still runs can't be seen from here.
  const far = { ...gone, host: "another-machine", heartbeatAt: new Date(Date.now() - 3_600_000).toISOString() };
  const lock = leasePath(t.f, { client: "acme", id: ".publish" });
  writeFileSync(lock, JSON.stringify(far));
  const asked = await publishInTurn(t.f, play, run, publish);
  expect([asked.status, published]).toEqual(["blocked", 2]);
  expect(asked.statusMessage).toContain("Once you know it doesn't, delete .greenware/locks/acme--.publish.lock, then gw retry acme/p-01");
  // The next step names the whole file: it is what the person has to delete.
  const next = nextStep(t.f, savePlay(t.f, { ...asked, stage: "publish" }));
  expect([next.command, next.needsHuman]).toEqual(["gw retry acme/p-01", true]);
  expect(next.reason).toContain("they delete .greenware/locks/acme--.publish.lock, then");
  savePlay(t.f, play);
  expect(JSON.parse(readFileSync(lock, "utf8")).host).toBe("another-machine");
  rmSync(lock);

  // Stopped while it waited: the turn is free now, and nothing is published.
  expect((await publishInTurn(t.f, play, { ...run, held: () => false }, publish)).stage).toBe("gate_a");
  expect((await publishInTurn(t.f, play, { ...run, signal: stopped.signal }, publish)).status).toBe("ready");
  expect(published).toBe(2);
});

test("a run that works without a pause keeps its lock fresh between Clay calls", async () => {
  t = await factoryAtGateA();
  const turn = acquireLease(t.f, { client: "acme", id: ".publish" }, "run-long") as Lease;
  turn.info.heartbeatAt = new Date(Date.now() - 60_000).toISOString();
  writeFileSync(turn.path, JSON.stringify(turn.info));
  overlapNote(t.f, createdOnUs());
  expect(Date.now() - Date.parse(JSON.parse(readFileSync(turn.path, "utf8")).heartbeatAt)).toBeLessThan(30_000);
  turn.release();
});

/** p-01 with a second play to count against, so that asking about them calls Clay. */
function createdOnUs() {
  createPlay(t.f, "acme", "lookalikes in the US", { id: two.id });
  planned(t.f, two, "US", { country: "United States" });
  return loadPlay(t.f, one);
}

/** Gives a play just enough of a plan to have a source audience: the companies in any of these. */
function planned(f: Factory, ref: PlayRef, name: string, any: Record<string, string>): void {
  const own = JSON.parse(readFileSync(join(playDir(f, one), "prereqs.json"), "utf8"));
  const items = Object.entries(any).map(([field, value]) => ({ type: "BinOp", key: field, dataPath: ["account_entity_field_values", "field", field], operator: "Equal", value, entityType: "ACCOUNT" }));
  const query = `count from companies where ${Object.entries(any).map(([field, value]) => `${field} = '${value}'`).join(" or ")}`;
  writeFileSync(join(playDir(f, ref), "prereqs.json"), JSON.stringify({ ...own, audiences: [{ entityType: "companies", name: `[GREENWARE] ${name}`, description: name, role: "source", query, filter: { type: "GroupOp", combinationMode: "Or", items } }] }));
}

const twin = (f: Factory) => join(f.root, ".greenware", "twin", "state.json");
/** Renames a workflow in simulated Clay. */
const rename = (f: Factory, id: string, name: string) => {
  const s = JSON.parse(readFileSync(twin(f), "utf8"));
  s.workflows[id].name = name;
  writeFileSync(twin(f), JSON.stringify(s));
};

test("a live workflow of another name on the same audience is named at Gate B and at Publish, and needs --ack-live", async () => {
  const f = await twoAtGateA();
  for (const ref of [one, two]) decideShown(f, ref, A);
  for (const ref of [one, two]) await advance(f, ref, { runner });
  decideShown(f, one, B);
  decideShown(f, two, B);
  await advance(f, one, { runner });
  const live = JSON.parse(readFileSync(join(playDir(f, one), "published.json"), "utf8")).workflowId as string;
  rename(f, live, "West team outreach");

  // Approved before the first was live: Publish stops.
  const back = await advance(f, two, { runner });
  expect([back.stage, back.status]).toEqual(["gate_b", "gate"]);
  expect(back.statusMessage).toStartWith(`Not published: acme/p-01: ${live} "West team outreach" (same audience)`);
  // At Gate B the finished play is on the list, and a plain approval is refused.
  expect(back.statusMessage).toContain("may reach the same people as acme/p-01 (live; 3 records in both)");
  expect(lineOf(f, two, one)).toStartWith(`  acme/p-01 (live: ${live}): same source audience audseg_closedwon45d`);
  expect(() => decideShown(f, two, B)).toThrow(`approve with --ack-live ${live}`);
  decideShown(f, two, { ...B, ackLive: [live] });
  expect((await advance(f, two, { runner })).status).toBe("done");
}, 60_000);

test("a live play with a damaged state.json or prereqs.json is named as not compared, and needs --ack-live at Gate B and at Publish", async () => {
  const f = await twoAtGateA();
  for (const ref of [one, two]) decideShown(f, ref, A);
  for (const ref of [one, two]) await advance(f, ref, { runner });
  decideShown(f, one, B);
  await advance(f, one, { runner });
  const live = JSON.parse(readFileSync(join(playDir(f, one), "published.json"), "utf8")).workflowId as string;
  rename(f, live, "West team outreach");
  const gateB = `${f.root}-gate-b`;
  cpSync(f.root, gateB, { recursive: true });
  try {
    const cases: [string, string | null, string, string][] = [
      ["state.json", "{ not json", "its state.json is damaged or missing", live],
      ["state.json", null, "its state.json is damaged or missing", live],
      ["prereqs.json", "{ not json", "its prereqs.json can't be read", live],
      ["prereqs.json", null, "its prereqs.json is missing", live],
      ["plan.md", null, "its plan.md is missing", live],
    ];
    for (const [file, text, why, id] of cases) {
      const root = `${gateB}-copy`;
      cpSync(gateB, root, { recursive: true });
      try {
        const g = loadFactory(root);
        const path = join(playDir(g, one), file);
        const whole = readFileSync(path, "utf8");
        const damage = () => (text === null ? rmSync(path) : writeFileSync(path, text));
        damage();
        overlapNote(g, loadPlay(g, two));
        expect(lineOf(g, two, one)).toContain(`acme/p-01 (live: ${live}): `);
        expect(lineOf(g, two, one)).toContain(`not compared, because ${why}`);
        expect(() => decideShown(g, two, B)).toThrow(`${live} "West team outreach" (not compared: a file of one of the two plays is damaged). Greenware cannot unpublish: unpublish it in Clay and approve again, or approve with --ack-live ${id}`);
        // Damaged only after the approval that didn't have to name it: Publish asks.
        const other = join(root, ".greenware", "twin", "state.json");
        const clay = readFileSync(other, "utf8");
        const state = JSON.parse(clay);
        const published = state.workflows[live].publishedSnapshotId;
        state.workflows[live].publishedSnapshotId = null;
        writeFileSync(other, JSON.stringify(state));
        writeFileSync(path, whole);
        decideShown(g, two, B);
        damage();
        const now = JSON.parse(readFileSync(other, "utf8"));
        now.workflows[live].publishedSnapshotId = published;
        writeFileSync(other, JSON.stringify(now));
        const back = await advance(g, two, { runner });
        expect([back.stage, back.status]).toEqual(["gate_b", "gate"]);
        expect(back.statusMessage).toStartWith(`Not published: acme/p-01: ${live} "West team outreach" (not compared: a file of one of the two plays is damaged) may be live`);
        decideShown(g, two, { ...B, ackLive: [id] });
        expect(loadPlay(g, two).stage).toBe("publish");
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
    // Which workflow it built is gone with the files that say so: the play itself is what the person names.
    for (const damage of [
      (dir: string) => ["snapshot.json", "published.json"].forEach((file) => rmSync(join(dir, file))),
      (dir: string) => ["state.json", "snapshot.json", "published.json"].forEach((file) => rmSync(join(dir, file))),
      (dir: string) => (["snapshot.json", "published.json"].forEach((file) => rmSync(join(dir, file))), rmSync(join(dir, "prereqs.json"))),
    ]) {
      const root = `${gateB}-gone`;
      cpSync(gateB, root, { recursive: true });
      try {
        const g = loadFactory(root);
        damage(playDir(g, one));
        overlapNote(g, loadPlay(g, two));
        expect(lineOf(g, two, one)).toMatch(/^  acme\/p-01 \((?:Document, done|damaged), may be live\): /);
        expect(() => decideShown(g, two, B)).toThrow("the workflow of acme/p-01 (");
        decideShown(g, two, { ...B, ackLive: ["acme/p-01"] });
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
    // One id given and another missing: the refusal ends in the whole command.
    const state = JSON.parse(readFileSync(twin(f), "utf8"));
    state.workflows.wf_other = { ...state.workflows[live], id: "wf_other", name: "Closed-won lookalikes" };
    const both = `${gateB}-both`;
    cpSync(gateB, both, { recursive: true });
    try {
      const g = loadFactory(both);
      writeFileSync(twin(g), JSON.stringify(state));
      const refused = (ackLive?: string[]) => {
        try {
          decideShown(g, two, { ...B, ackLive });
        } catch (e) {
          return (e as Error).message;
        }
        return "";
      };
      expect(refused()).not.toContain("The whole command");
      expect(refused([live])).toMatch(new RegExp(`The whole command: gw approve acme/p-02 --gate B --accept-unverified "Twin demo has no holdouts" --ack-no-standards(?: --ack-live (?:${live}|wf_other)){2} --expect [0-9a-f]{64} --confirm [0-9a-f]{12}$`));
    } finally {
      rmSync(both, { recursive: true, force: true });
    }
    // Or can't be read.
    writeFileSync(join(playDir(f, one), "state.json"), "{ not json");
    writeFileSync(join(playDir(f, one), "snapshot.json"), "{ not json");
    expect(() => decideShown(f, two, B)).toThrow("the workflow of acme/p-01 (not compared: a file of one of the two plays is damaged)");
    decideShown(f, two, { ...B, ackLive: ["acme/p-01"] });
    expect(loadPlay(f, two).stage).toBe("publish");
  } finally {
    rmSync(gateB, { recursive: true, force: true });
  }
}, 120_000);

test("an interrupted approval is finished only while its source audience and the records in both are the numbers it was given on", async () => {
  const f = await twoAtGateA();
  const more = () => RECORDS.companies.push({ ...RECORDS.companies[0]!, id: 199 });
  const atB = async () => {
    // The review on record says 4, and Clay has 3 again: that is shown before a yes counts.
    expect(() => readBy(() => decideShown(f, one, A))).toThrow("4 records → 3 records");
    decideGate(f, one, A);
    return advance(f, one, { runner });
  };
  for (const [gate, words] of [["A", A], ["B", B]] as const) {
    const waiting = gate === "A" ? loadPlay(f, one) : await atB();
    expect(waiting.status).toBe("gate");
    decideShown(f, one, words);
    savePlay(f, waiting);
    more();
    try {
      const back = await advance(f, one, { runner, maxSteps: 0 });
      expect([back.stage, back.status]).toEqual([gate === "A" ? "gate_a" : "gate_b", "gate"]);
      expect(back.statusMessage).toContain("records in source audience audseg_closedwon45d: 3 records → 4 records; records shared with acme/p-02: 3 records → 4 records");
      expect(lineOf(f, one, two)).toContain("4 records in both");
      // The review read and decided again on the new numbers, and cut short again: it goes on.
      gateReview(f, one, gate);
      decideShown(f, one, words);
      savePlay(f, waiting);
      expect((await advance(f, one, { runner, maxSteps: 0 })).stage).toBe(gate === "A" ? "build" : "publish");
    } finally {
      RECORDS.companies.pop();
    }
    if (gate === "A") savePlay(f, waiting);
  }
}, 60_000);

test("two plays listed as overlapping, their number not known: learned after a yes, it is asked about when it is more than the plan expected", async () => {
  const f = await twoAtGateA();
  const waiting = loadPlay(f, one);
  const plan = join(playDir(f, one), "plan.md");
  const written = readFileSync(plan, "utf8");
  const counts = [join(f.root, ".greenware", "overlap", "acme", "p-01.json"), join(f.root, ".greenware", "overlap", "acme", "p-02.json")];
  const was = RECORDS.companies.length;
  const grow = (to: number) => {
    RECORDS.companies.length = was;
    for (let n = 3; n < to; n++) RECORDS.companies.push({ ...RECORDS.companies[0]!, id: 200_000 + n });
  };
  try {
    // The plan expected "~40 seeds"; the last plan's words name no most.
    for (const [records, expected, on] of [[5000, "~40 seeds", false], [40, "~40 seeds", true], [41, "~40 seeds", false], [40, "25 or more", false]] as const) {
      grow(records);
      writeFileSync(plan, written.replace("~40 seeds", expected));
      savePlay(f, waiting);
      previewCuts(f, one);
      for (const file of counts) rmSync(file, { force: true });
      expect(lineOf(f, one, two)).toContain("records in both: not known");
      gateReview(f, one, "A");
      decideGate(f, one, A);
      savePlay(f, waiting);
      const back = await advance(f, one, { runner, maxSteps: 0 });
      const what = `${records} records, ${expected}`;
      expect([what, back.stage]).toEqual([what, on ? "build" : "gate_a"]);
      if (!on) expect(back.statusMessage).toContain(`records shared with acme/p-02: not known, though the two plays were listed as overlapping → ${records.toLocaleString("en-US")} records`);
    }
  } finally {
    RECORDS.companies.length = was;
  }
}, 60_000);

test("an approval's record holds no number of shared records that its list didn't print", async () => {
  t = await factoryAtGateA();
  const f = t.f;
  const other = (n: number): PlayRef => ({ client: "acme", id: `q-${String(n).padStart(2, "0")}` });
  // More than the list has lines for, and one a person stopped that shares nobody.
  for (let n = 1; n <= 24; n++) {
    createPlay(f, "acme", `play number ${n}`, { id: other(n).id });
    planned(f, other(n), `Banks ${n}`, { industry: "Financial Services", org_name: `Nobody ${n}` });
  }
  savePlay(f, { ...createPlay(f, "acme", "lookalikes nowhere", { id: two.id }), status: "stopped" });
  planned(f, two, "Nowhere", { country: "Nowhere", org_name: "Nobody" });
  for (let n = 0; n < 3; n++) overlapNote(f, loadPlay(f, one));
  const list = overlapLines(f, loadPlay(f, one)).map((l) => l.text);
  const { shared } = overlapFacts(f, loadPlay(f, one));
  expect(Object.keys(shared)).toHaveLength(24);
  for (const [name, number] of Object.entries(shared)) {
    const id = name.replace("records shared with ", "");
    expect([id, list.find((l) => l.includes(id))]).toEqual([id, expect.stringContaining(number.startsWith("not known") ? id : number)]);
    if (list.at(-2)!.includes(id)) expect(list.at(-2)).toContain(`${id} (${number} in both)`);
  }
  expect(list.at(-2)).toContain("and 4 more: 4 that overlap: ");
}, 60_000);

test("a play that creates its own audience at Gate A keeps its number of shared records, so its interrupted approval goes on", async () => {
  const f = await twoAtGateA();
  // A second source, which approving Gate A creates in Clay.
  const plan = join(playDir(f, one), "plan.md");
  writeFileSync(plan, readFileSync(plan, "utf8").replace(/^\| output \|/m, "| source | [GREENWARE] US | audience.source.us | new | 2 | no candidate fits: this play adds every company in the US |\n| output |"));
  const item = { type: "BinOp", key: "country", dataPath: ["account_entity_field_values", "field", "country"], operator: "Equal", value: "United States", entityType: "ACCOUNT" };
  edit(f, one, (p) => p.audiences.push({ entityType: "companies", name: "[GREENWARE] US", description: "US", role: "source", key: "audience.source.us", expectedCount: "2", query: "count from companies where country = 'United States'", filter: { type: "GroupOp", combinationMode: "And", items: [item] } }));
  overlapNote(f, loadPlay(f, one));
  const waiting = loadPlay(f, one);
  previewCuts(f, one); // as when a plan with both reaches the gate
  gateReview(f, one, "A");
  decideGate(f, one, A);
  expect(lineOf(f, one, two)).toContain("3 records in both source audiences");
  savePlay(f, waiting);
  expect((await advance(f, one, { runner, maxSteps: 0 })).stage).toBe("build");
}, 60_000);

test("a paused play that shared nobody is counted again at the next gate", async () => {
  t = await factoryAtGateA();
  const f = t.f;
  from(f, one, "Banks", "industry", "Financial Services");
  savePlay(f, { ...createPlay(f, "acme", "lookalikes in Canada", { id: two.id }), status: "stopped" });
  planned(f, two, "Canada", { country: "Canada" });
  expect(overlapNote(f, loadPlay(f, one))).toBe("");
  expect(lineOf(f, one, two)).toBeUndefined();
  // A bank in Canada is new in Clay. Neither plan changed.
  RECORDS.companies.push({ id: 199, fields: { org_name: "Maple", domain: "maple.example", industry: "Financial Services", country: "Canada", employees: 90, origin_source_id: "2888755680" } });
  try {
    expect(overlapNote(f, loadPlay(f, one))).toBe("may reach the same people as acme/p-02 (1 record in both) (gw show acme/p-01)");
    expect(lineOf(f, one, two)).toStartWith("  acme/p-02 (Decompose, stopped): 1 record in both source audiences");
  } finally {
    RECORDS.companies.pop();
  }
});

test("a paused play that was not counted at this gate keeps its line, whatever an earlier gate found", async () => {
  t = await factoryAtGateA();
  const f = t.f;
  from(f, one, "Banks", "industry", "Financial Services");
  savePlay(f, { ...createPlay(f, "acme", "lookalikes in Canada", { id: two.id }), status: "stopped" });
  planned(f, two, "Canada", { country: "Canada" });
  overlapNote(f, loadPlay(f, one));
  const file = join(f.root, ".greenware", "overlap", "acme", "p-01.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), at: new Date(Date.now() + 1000).toISOString() }));
  expect(lineOf(f, one, two)).toStartWith("  acme/p-02 (Decompose, stopped): 0 records in both source audiences");
});

test("plays that share one audience are one line with their names, and what differs between them stands with the name", async () => {
  t = await factoryAtGateA();
  const f = t.f;
  from(f, one, "US", "country", "United States");
  const id = (n: number) => `q-${String(n).padStart(2, "0")}`;
  for (let n = 1; n <= 20; n++) {
    createPlay(f, "acme", `play number ${n}`, { id: id(n) });
    cpSync(join(playDir(f, one), "prereqs.json"), join(playDir(f, { client: "acme", id: id(n) }), "prereqs.json"));
  }
  overlapNote(f, loadPlay(f, one));
  const lines = overlapLines(f, loadPlay(f, one)).map((l) => l.text);
  expect(lines).toHaveLength(3);
  expect(lines[1]).toMatch(/^  20 plays with the same source audience \[GREENWARE\] US; 2 records in both source audiences \(Clay, [^)]+\): acme\/q-01 \(Decompose, ready\), acme\/q-02 \(Decompose, ready\), /);
  for (let n = 1; n <= 20; n++) expect(lines[1]).toContain(`acme/${id(n)} (`);
  // Another play that shares people on an audience of its own keeps its line; one with another destination says so by its name.
  planned(f, { client: "acme", id: id(20) }, "Banks", { industry: "Financial Services" });
  cpSync(join(playDir(f, one), "breakdown.json"), join(playDir(f, { client: "acme", id: id(19) }), "breakdown.json"));
  overlapNote(f, loadPlay(f, one));
  const now = overlapLines(f, loadPlay(f, one)).map((l) => l.text);
  expect(now.find((l) => l.startsWith("  19 plays"))).toMatch(/acme\/q-18 \(Decompose, ready\), acme\/q-19 \(Decompose, ready; same destination "/);
  expect(now.some((l) => l.startsWith("  acme/q-20 (Decompose, ready): 2 records in both"))).toBe(true);
}, 60_000);

test("with thirty plays, the one that shares people is found in a few reads and named first; the rest are counted, or named as not compared", async () => {
  t = await factoryAtGateA();
  const f = t.f;
  from(f, one, "US", "country", "United States");
  const id = (n: number) => `q-${String(n).padStart(2, "0")}`;
  for (let n = 1; n <= 30; n++) {
    createPlay(f, "acme", `play number ${n}`, { id: id(n) });
    planned(f, { client: "acme", id: id(n) }, `cut ${n}`, { industry: n === 30 ? "Financial Services" : `None ${n}` });
  }
  savePlay(f, { ...loadPlay(f, { client: "acme", id: id(30) }), status: "stopped" });
  const reads = () => readFileSync(ledgerPath(f, "acme"), "utf8").split("\n").filter((l) => l.includes("search-count")).length;
  const before = reads();
  expect(overlapNote(f, loadPlay(f, one))).toBe("may reach the same people as acme/q-30 (2 records in both) (gw show acme/p-01)");
  expect(reads() - before).toBeLessThan(15);
  const lines = overlapLines(f, loadPlay(f, one)).map((l) => l.text);
  expect(lines[1]).toStartWith("  acme/q-30 (Decompose, stopped): 2 records in both source audiences");
  expect(lines.at(-2)).toBe("  and 22 more: 22 with no records in both");
  // One of the others, stopped, is known to share nothing: it needs no line.
  savePlay(f, { ...loadPlay(f, { client: "acme", id: id(1) }), status: "stopped" });
  expect(lineOf(f, one, { client: "acme", id: id(1) })).toBeUndefined();

  // All of them share people now: more than one gate's reads. What was left is named, with the reason, and is first the next time.
  for (let n = 1; n <= 30; n++) planned(f, { client: "acme", id: id(n) }, `cut ${n}`, { country: "United States", industry: `None ${n}` });
  expect(lineOf(f, one, { client: "acme", id: id(2) })).toContain("not known, because one of the two plans changed since they were counted");
  for (let n = 1; n <= 30; n++) planned(f, { client: "acme", id: id(n) }, `cut ${n}`, { country: "United States", industry: `Not ${n}` });
  rmSync(join(f.root, ".greenware", "overlap", "acme", "p-01.json"));
  overlapNote(f, loadPlay(f, one));
  const some = overlapLines(f, loadPlay(f, one)).map((l) => l.text).join("\n");
  expect(some).toMatch(/not compared, which may overlap: acme\/q-\d\d, |a gate makes at most 30 Clay reads for this, and starts with this play next time/);
  for (let again = 0; again < 3; again++) overlapNote(f, loadPlay(f, one));
  expect(overlapLines(f, loadPlay(f, one)).map((l) => l.text).join("\n")).not.toMatch(/not known|not compared/);
}, 60_000);

test("different audiences are compared by their records, and what can't be counted is said, never left out", async () => {
  const f = await twoAtGateA();
  from(f, one, "US", "country", "United States");
  from(f, two, "Banks", "industry", "Financial Services");
  expect(lineOf(f, one, two)).toContain("records in both: not known, because one of the two plans changed since they were counted");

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

test("a play with no plan yet is named as not compared, paused or not, and one that finished without a workflow is not listed", async () => {
  t = await factoryAtGateA();
  expect(overlapLines(t.f, loadPlay(t.f, one))).toEqual([]);
  const other = createPlay(t.f, "acme", "win back churned accounts", { id: two.id });
  // Paused is not gone: what isn't known of it is said.
  savePlay(t.f, { ...other, status: "stopped" });
  expect(lineOf(t.f, one, two)).toBe("  acme/p-02 (Decompose, stopped): records in both: not known, because it has no plan yet");
  savePlay(t.f, other);
  expect(lineOf(t.f, one, two)).toBe("  acme/p-02 (Decompose, ready): records in both: not known, because it has no plan yet");
  // Finished without a workflow, it reaches nobody.
  for (const status of ["done", "retired"] as const) {
    savePlay(t.f, { ...other, status });
    expect(overlapLines(t.f, loadPlay(t.f, one))).toEqual([]);
  }
});

test("with 45 plays, an interrupted approval goes on in one visit: a number nobody had is no change, unless two plays turn out to share people", async () => {
  t = await factoryAtGateA();
  const f = t.f;
  const other = (n: number): PlayRef => ({ client: "acme", id: `q-${String(n).padStart(2, "0")}` });
  // Each on an audience of its own that shares two companies with this play's, and all but the last listed for their destination.
  for (let n = 1; n <= 45; n++) {
    createPlay(f, "acme", `play number ${n}`, { id: other(n).id });
    planned(f, other(n), `Banks ${n}`, { industry: "Financial Services", org_name: `Nobody ${n}` });
    if (n < 45) cpSync(join(playDir(f, one), "breakdown.json"), join(playDir(f, other(n)), "breakdown.json"));
  }
  overlapNote(f, loadPlay(f, one));
  const cut = (g: Factory) => {
    const waiting = loadPlay(g, one);
    decideShown(g, one, A);
    savePlay(g, waiting);
    return Object.entries(loadApproval(g, one, "A")!.shown!).filter(([k, v]) => k.startsWith("records shared with") && v.startsWith("not known"));
  };
  expect(cut(f).length).toBeGreaterThan(10);
  const on = await advance(f, one, { runner, maxSteps: 0 });
  expect([on.stage, on.status]).toEqual(["build", "ready"]);

  const shared = (id: string) => `records shared with acme/${id}`;
  expect(shownChanged({ [shared("q-01")]: "not known" }, { [shared("q-01")]: "0 records" }, null)).toBeNull();
  expect(shownChanged({ [shared("q-01")]: "not known" }, { [shared("q-01")]: "2 records" }, 40)).toContain("records shared with acme/q-01: not known → 2 records");
  expect(shownChanged({ [shared("q-01")]: "not known, though the two plays were listed as overlapping" }, { [shared("q-01")]: "at least 2 records" }, 40)).toBeNull();
  expect(shownChanged({ [shared("q-01")]: "2 records" }, { [shared("q-01")]: "not known" }, 40)).toContain("2 records → not known");
  const trigger = "records in the audience trigger trg_1 runs on";
  expect(shownChanged({ [trigger]: "not known" }, { [trigger]: "40 records" }, 40)).toBeNull();
  expect(shownChanged({ [trigger]: "40 records" }, { [trigger]: "540 records" }, 40)).toContain("40 records → 540 records");
}, 60_000);

test("the most records a plan's words allow, and none where they name no such number", () => {
  const says: [string, number | null][] = [["~40 seeds", 40], ["40-60", 60], ["about 1,200 companies", 1200], ["1.5k to 2k", 2000], ["under 100 a week (assumed)", 100], ["0", 0], ["40", 40], ["0 → grows", null], ["25 or more rows", null], ["40+", null], ["at least 40", null], ["40%", null], ["unknown; likely 0 today", null], ["", null]];
  expect(says.map(([words]) => [words, expectedMost(words)])).toEqual(says);
});
