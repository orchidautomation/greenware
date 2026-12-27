import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ClayCallOptions, clayx } from "../src/clay/clayx.ts";
import { setRunCosts } from "../src/clay/twin-faults.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { creditLimit } from "../src/core/meter.ts";
import { createPlay, loadPlay, playDir, type PlayRef, refString } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { testMore } from "../src/core/test-more.ts";
import { sampleSize } from "../src/core/test-sample.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { metered, type TempFactory, tempFactory } from "./helpers.ts";

/** ORCHID-799: Verify tests a sample of the source within the play's credits, and says how many of how many. */

setDefaultTimeout(60_000);

let t: TempFactory;
afterEach(() => t?.cleanup());

const scripted = new ScriptedRunner("lookalikes");
interface Seen { prompt: string; refused: { code: string; message: string; details: Record<string, unknown> }[] }

/** Everyone in the workspace starts the play: Build points its trigger at an audience of all the people. */
function everyone(ctx: StageContext) {
  const o: ClayCallOptions = { factory: t.f, client: loadClient(t.f, "acme"), play: ctx.play, stage: "build", mode: "twin" };
  const { triggerIds } = JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8"));
  const updated = clayx(["workflows", "triggers", "update", triggerIds[0], "--input", JSON.stringify({ entityType: "CONTACT", segmentId: allPeople })], o);
  expect({ exit: updated.exitCode, error: updated.stderr }).toMatchObject({ exit: 0 });
}
let allPeople = "";

/** A Verify that would test everybody: it adds rows and runs as many as it may, until it is refused for good. */
function greedy(seen: Seen[], passes: string[], { keep = true, fails = [] as string[] } = {}): Runner["runStage"] {
  return async (ctx) => {
    const o: ClayCallOptions = { factory: t.f, client: loadClient(t.f, "acme"), play: ctx.play, stage: "verify", mode: "twin" };
    const json = (args: string[]) => clayx(args, o).json as Record<string, any>;
    const { workflowId, snapshotId, draftNodes } = snapshotOf(t.f, ctx.play)!;
    const before = loadPlay(t.f, ctx.play).gateFeedback?.goesOn;
    const s: Seen = { prompt: ctx.prompt, refused: [] };
    seen.push(s);
    clayx(["workflows", "graph", "get", workflowId, "--mode", "full"], o);
    clayx(["workflows", "test-data", "seed", workflowId], o);
    const done = new Set(before?.runs.map((r) => r.rowId));
    const have = () => (json(["workflows", "test-data", "list", workflowId]).data as { id: string; record?: { id: number } }[]);
    const known = new Set(have().map((r) => r.record?.id));
    const ids = Array.from({ length: 60 }, (_, i) => 200_001 + i).filter((id) => !known.has(id));
    // A dataset holds at most 50 rows, so only the first round adds any.
    const added = seen.length > 1 ? null : clayx(["workflows", "test-data", "add", workflowId, "--rows", JSON.stringify(ids.slice(0, 40).map((recordId) => ({ recordId })))], o);
    if (added?.exitCode) throw new Error(added.stderr);
    const todo = have().map((r) => r.id).filter((id) => !done.has(id));
    const runs: { runId: string; rowId: string }[] = [];
    for (let size = 1; todo.length;) {
      const call = clayx(["workflows", "test-data", "run", workflowId, "--rows", todo.slice(0, size).join(",")], o);
      if (call.exitCode === 0) {
        const got = (call.json as { runs: { rowId: string; workflowRunId: string }[] }).runs.map((r) => ({ runId: r.workflowRunId, rowId: r.rowId }));
        for (const r of got) clayx(["workflows", "runs", "get", r.runId, "--wait", "60"], o);
        runs.push(...got);
        todo.splice(0, size);
        size = 50;
        continue;
      }
      const error = JSON.parse(call.stderr).error;
      s.refused.push(error);
      const fits = Number(error.details?.runsThatFit ?? 0);
      if (!fits || fits >= size) break;
      size = fits;
    }
    const contract = JSON.parse(readFileSync(join(ctx.dir, "contract.json"), "utf8")).assertions as { id: string; pathNode: string }[];
    const nodeId = (name: string) => Object.entries(draftNodes!).find(([, n]) => n.name === name)?.[0];
    const verdicts = contract.map((a) => {
      const was = keep ? before?.proven.find((x) => x.id === a.id) : undefined;
      if (was) return was;
      return passes.includes(a.id)
        ? { id: a.id, status: "passed", nodeId: nodeId(a.pathNode), rowIds: runs.map((r) => r.rowId), evidence: "each row finished the step" }
        : fails.includes(a.id) ? { id: a.id, status: "failed", evidence: "wrong on every row", fix: "correct the step" }
        : { id: a.id, status: "unverified", evidence: "no tested record shows it" };
    });
    writeFileSync(join(ctx.dir, "verification.json"), JSON.stringify({ snapshotId, realRecordsTested: runs.length, creditsUsed: 0, runs: [...(keep ? before?.runs ?? [] : []), ...runs], verdicts }));
    writeFileSync(join(ctx.dir, "verification.md"), `# Verification\n\n## Summary\nSnapshot ${snapshotId}.\n\n## Real records tested\n${runs.length}\n\n## Cost observed\nMetered by Greenware.\n\n## Fix list\nNone.\n\n## Assertions\n${verdicts.map((v) => `- ${v.id}: ${v.status}, ${v.evidence}`).join("\n")}\n`);
    return { ok: true, sessionId: "greedy" };
  };
}

const runner = (verify: Runner["runStage"]): Runner => ({
  name: "sample",
  runStage: async (ctx) => {
    if (ctx.stage === "verify") return verify(ctx);
    const built = await scripted.runStage(ctx);
    if (ctx.stage === "build" && built.ok) everyone(ctx);
    return built;
  },
});

/** A play on the source of thousands, approved at Gate A, whose runs cost `credits` each. */
async function approved(credits: number): Promise<PlayRef> {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "sample-01" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  const o: ClayCallOptions = { factory: t.f, client: loadClient(t.f, "acme"), stage: "human", mode: "twin" };
  const made = clayx(["audiences", "create", "--entity-type", "people", "--name", "[GREENWARE] everyone", "--filter", JSON.stringify({ type: "GroupOp", combinationMode: "And", items: [] })], o);
  allPeople = (made.json as { id: string }).id;
  setRunCosts(t.f.root, [{ data: credits, action: 0 }]);
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  // The scripted research is about the small workspace. From here on the client has thousands of people.
  const saved = join(t.f.root, ".greenware", "twin", "state.json");
  writeFileSync(saved, JSON.stringify({ ...JSON.parse(readFileSync(saved, "utf8")), workspace: "realistic" }));
  return ref;
}

/** Where it is, and why when that isn't a stop a test expects. */
const where = (play: PlayState) => `${play.stage} ${play.status}${play.status === "blocked" ? `: ${play.statusMessage}` : ""}`;
const tested = (play: PlayState) => JSON.parse(readFileSync(join(playDir(t.f, play), "verification.json"), "utf8")).realRecordsTested as number;

test("on a source of thousands a round may use half the credits, and when all are spent one command goes on with nothing proven lost", async () => {
  const ref = await approved(40);
  const seen: Seen[] = [];
  let play = await advance(t.f, ref, { runner: runner(greedy(seen, ["A1", "A3"])), maxSteps: 30 });
  expect(where(play)).toBe("gate_b gate");
  expect(seen).toHaveLength(1);
  expect(seen[0]!.prompt).toContain("The source holds 2,792 people. Test a sample of about 6 real rows, never the whole source.");
  expect(seen[0]!.prompt).toContain("500 credits were left when this round of tests began. It may use 250 of them");
  expect(tested(play)).toBe(6);
  expect(metered(t.f, ref).credits).toBe(240);
  expect(seen[0]!.refused.at(-1)).toMatchObject({ code: "budget_would_exceed", details: { runsThatFit: 0 } });
  expect(play.statusMessage).toContain("Tested on a sample: 6 of the 2,792 people in the source.");
  expect(play.statusMessage).toContain("Testing stopped at the credits this round of tests could use (240 of 250), with A2, A4 not proven. To test them too and keep what is proven: gw test-more acme/sample-01 ·");

  // Going on uses no build loop, the earlier runs still count, and all that is left is open to it.
  testMore(t.f, ref, { by: "sam" });
  play = await advance(t.f, ref, { runner: runner(greedy(seen, ["A2"])), maxSteps: 30 });
  expect(where(play)).toBe("gate_b gate");
  expect(seen[1]!.prompt).toContain("Proven already on this draft");
  expect(seen[1]!.prompt).toContain("This round of tests may use the 260 credits that were left when it began.");
  expect(play.buildLoops).toBe(0);
  expect(metered(t.f, ref).credits).toBe(480);
  expect(tested(play)).toBe(12);
  expect(play.statusMessage).toContain("with A4 not proven. To test it too and keep what is proven: gw test-more acme/sample-01 --credits 100 ·");

  // The budget is gone. The command it prints is enough to finish.
  testMore(t.f, ref, { credits: 100, by: "sam" });
  expect(creditLimit(t.f, loadPlay(t.f, ref))).toBe(600);
  play = await advance(t.f, ref, { runner: runner(greedy(seen, ["A4"])), maxSteps: 30 });
  expect(where(play)).toBe("gate_b gate");
  expect(metered(t.f, ref).credits).toBe(600);
  expect(tested(play)).toBe(15);
  expect(play.statusMessage).not.toContain("not confirmed");
  expect(play.statusMessage).not.toContain("gw test-more");
});

test("half of the credits are still there for the round after a repair, which may use them all", async () => {
  const ref = await approved(40);
  const seen: Seen[] = [];
  const first = greedy(seen, ["A1", "A3"], { fails: ["A4"] });
  const second = greedy(seen, ["A1", "A2", "A3", "A4"]);
  const play = await advance(t.f, ref, { runner: runner((ctx) => (seen.length ? second(ctx) : first(ctx))), maxSteps: 30 });
  expect(where(play)).toBe("gate_b gate");
  expect(play.buildLoops).toBe(1);
  expect(seen).toHaveLength(2);
  expect(seen[1]!.prompt).toContain("A run of this play has cost up to 40 credits, so 6 rows cost about 240. This round of tests may use the 260 credits that were left when it began.");
  expect(metered(t.f, ref).credits).toBe(480);
  expect(play.statusMessage).not.toContain("gw test-more");
});

test("cheap runs don't make it test everybody: the number of records has its own limit", async () => {
  const ref = await approved(1);
  const seen: Seen[] = [];
  const play = await advance(t.f, ref, { runner: runner(greedy(seen, ["A1", "A3"])), maxSteps: 30 });
  expect(where(play)).toBe("gate_b gate");
  const full = seen[0]!.refused.at(-1)!;
  expect(full.code).toBe("sample_full");
  expect(full.message).toContain("may test 12 different real rows, it has tested 12");
  const most = 12;
  expect(tested(play)).toBe(most);
  expect(play.statusMessage).toContain(`Tested on a sample: ${most} of the 2,792 people in the source.`);
  expect(play.statusMessage).toContain(`gw test-more ${refString(ref)}`);
  expect(play.statusMessage).not.toContain("--credits");
});

test("a report that drops what was proven is refused, and only a person can go on", async () => {
  const ref = await approved(13);
  const seen: Seen[] = [];
  await advance(t.f, ref, { runner: runner(greedy(seen, ["A1", "A3"])), maxSteps: 30 });
  process.env.GW_STAGE = "verify";
  try {
    expect(() => testMore(t.f, ref, {})).toThrow("is a person's to decide");
  } finally {
    delete process.env.GW_STAGE;
  }
  expect(() => testMore(t.f, ref, { credits: 0 })).toThrow("--credits takes a whole number");
  testMore(t.f, ref, { credits: 100, by: "sam" });
  expect(loadPlay(t.f, ref).testCredits).toMatchObject([{ credits: 100, by: "sam" }]);
  const play = await advance(t.f, ref, { runner: runner(greedy(seen, ["A2"], { keep: false })), maxSteps: 30 });
  expect(where(play)).toBe("verify manual");
  expect(play.attempts.flatMap((a) => a.errors).join("\n")).toContain("A1 is proven on this draft already (passed, rows ");
  expect(() => testMore(t.f, ref, {})).not.toThrow();
});

test("the sample grows with the ways through a draft and the checks that sit on them", () => {
  const node = (name: string, from: string[], nodeType = "code") => ({ name, hash: "h", nodeType, from });
  const line = { a: node("Score", ["t"]), b: node("Write", ["a"]) };
  expect(sampleSize(line, ["Write"], 3)).toEqual({ rows: 3, most: 10, branches: [] });
  const fork = { a: node("Fit?", ["t"], "conditional"), b: node("Write", ["a"]), c: node("Hold", ["a"]), d: node("End", ["b", "c"]) };
  // Three rows through the checked way, one through the other, and one on each side of the rule.
  expect(sampleSize(fork, ["Write"], 3)).toEqual({ rows: 6, most: 12, branches: [{ name: "Fit?", to: ["Write", "Hold"] }] });
  expect(sampleSize(fork, ["Write", "Hold"], 3).rows).toBe(8);
  // A check both ways lead to is proven by any row.
  expect(sampleSize(fork, ["End"], 3).rows).toBe(6);
  // A write that only a live run reaches takes no row.
  expect(sampleSize(fork, ["Hold"], 3, ["b"])).toEqual({ rows: 3, most: 10, branches: [] });
});
