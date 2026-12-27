import { expect } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ClayCallOptions, clayx } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { setRunCosts } from "../src/clay/twin-faults.ts";
import { advance } from "../src/core/engine.ts";
import { type Factory, loadClient } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, type PlayRef } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** Plays whose Verify would test everybody, for the tests of its sample and of `gw test-more` (ORCHID-799). */

const scripted = new ScriptedRunner("lookalikes");
export interface Seen { prompt: string; refused: { code: string; message: string; details: Record<string, unknown> }[] }

/** Build points the play's trigger at the audience of the test: everyone in the workspace, unless `approved` made another. */
function pointAt(ctx: StageContext) {
  const o: ClayCallOptions = { factory: t.f, client: loadClient(t.f, "acme"), play: ctx.play, stage: "build", mode: "twin" };
  const { triggerIds } = JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8"));
  const updated = clayx(["workflows", "triggers", "update", triggerIds[0], "--input", JSON.stringify({ entityType: "CONTACT", segmentId: audience })], o);
  expect({ exit: updated.exitCode, error: updated.stderr }).toMatchObject({ exit: 0 });
}
let audience = "";
let t: TempFactory;

export interface Verifier {
  /** Copy what is proven already, as the prompt says. */
  keep?: boolean;
  fails?: string[];
  /** How many of its rows a check that failed cites. */
  failedOn?: number;
  /** Checks it passes on a read of the draft alone. */
  reads?: string[];
  /** The evidence it writes for a check that passed. */
  says?: string;
  /** How many of its new runs its report names. */
  cites?: number;
  /** Take rows from the source first (`test-data seed`). */
  seed?: boolean;
  /** Instead of testing anything itself: the rows and runs it cites. */
  cite?: (o: ClayCallOptions, workflowId: string) => { runId: string; rowId: string }[];
  /** Something that happens while it works, before it tests anything. */
  first?: (o: ClayCallOptions, workflowId: string) => void;
}

/** A Verify that would test everybody: it adds rows and runs as many as it may, until it is refused for good. */
export function greedy(seen: Seen[], passes: string[], { keep = true, fails = [], failedOn = 0, reads = [], says = "each row finished the step", cites = Infinity, seed = true, cite, first }: Verifier = {}): Runner["runStage"] {
  return async (ctx) => {
    const o: ClayCallOptions = { factory: t.f, client: loadClient(t.f, "acme"), play: ctx.play, stage: "verify", mode: "twin" };
    const json = (args: string[]) => clayx(args, o).json as Record<string, any>;
    const { workflowId, snapshotId, draftNodes } = snapshotOf(t.f, ctx.play)!;
    const before = loadPlay(t.f, ctx.play).gateFeedback?.goesOn;
    const report = join(ctx.dir, "verification.json");
    const told = before && existsSync(report) ? (JSON.parse(readFileSync(report, "utf8")).verdicts as { id: string; status: string; evidence: string }[]) : [];
    const s: Seen = { prompt: ctx.prompt, refused: [] };
    seen.push(s);
    clayx(["workflows", "graph", "get", workflowId, "--mode", "full"], o);
    first?.(o, workflowId);
    if (seed) clayx(["workflows", "test-data", "seed", workflowId], o);
    const done = new Set(before?.runs.map((r) => r.rowId));
    const have = () => (json(["workflows", "test-data", "list", workflowId]).data as { id: string; record?: { id: number } }[]);
    const known = new Set(have().map((r) => r.record?.id));
    const ids = Array.from({ length: 60 }, (_, i) => 200_001 + i).filter((id) => !known.has(id));
    // A dataset holds at most 50 rows, so only the first round adds any.
    const added = have().length > 10 ? null : clayx(["workflows", "test-data", "add", workflowId, "--rows", JSON.stringify(ids.slice(0, 40).map((recordId) => ({ recordId })))], o);
    if (added?.exitCode) throw new Error(added.stderr);
    const given = cite?.(o, workflowId);
    const todo = given ? [] : have().map((r) => r.id).filter((id) => !done.has(id));
    const runs: { runId: string; rowId: string }[] = given ?? [];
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
    const ran = runs.length;
    runs.splice(cites);
    const contract = JSON.parse(readFileSync(join(ctx.dir, "contract.json"), "utf8")).assertions as { id: string; pathNode: string }[];
    const nodeId = (name: string) => Object.entries(draftNodes!).find(([, n]) => n.name === name)?.[0];
    const verdicts = contract.map((a) => {
      const was = keep && before?.proven.some((x) => x.id === a.id) ? told.find((x) => x.id === a.id) : undefined;
      if (was) return was;
      return passes.includes(a.id)
        ? { id: a.id, status: "passed", nodeId: nodeId(a.pathNode), rowIds: [...new Set(runs.map((r) => r.rowId))], evidence: says }
        : fails.includes(a.id) ? { id: a.id, status: "failed", rowIds: runs.slice(0, failedOn).map((r) => r.rowId), evidence: "wrong on every row", fix: "correct the step" }
        : reads.includes(a.id) ? { id: a.id, status: "passed", nodeId: nodeId(a.pathNode), rowIds: [], evidence: "the draft has the step as the plan asks" }
        : { id: a.id, status: "unverified", evidence: "no tested record shows it" };
    });
    writeFileSync(join(ctx.dir, "verification.json"), JSON.stringify({ snapshotId, realRecordsTested: ran, creditsUsed: 0, runs: [...(keep ? before?.runs ?? [] : []), ...runs], verdicts }));
    writeFileSync(join(ctx.dir, "verification.md"), `# Verification\n\n## Summary\nSnapshot ${snapshotId}.\n\n## Real records tested\n${runs.length}\n\n## Cost observed\nMetered by Greenware.\n\n## Fix list\nNone.\n\n## Assertions\n${verdicts.map((v) => `- ${v.id}: ${v.status}, ${v.evidence}`).join("\n")}\n`);
    return { ok: true, sessionId: "greedy" };
  };
}

export const runner = (verify: Runner["runStage"]): Runner => ({
  name: "sample",
  runStage: async (ctx) => {
    if (ctx.stage === "verify") return verify(ctx);
    const built = await scripted.runStage(ctx);
    if (ctx.stage === "build" && built.ok) pointAt(ctx);
    return built;
  },
});

/** A play approved at Gate A, whose runs cost `credits` each: on the source of thousands, or on the people `items` of a filter leave. Below 0, Clay shows no cost. `ofDraft`: a check that asks only how the draft is built. */
export async function approved(credits: number, items: unknown[] = [], ofDraft?: string): Promise<{ t: TempFactory; ref: PlayRef }> {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "sample-01" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  const o: ClayCallOptions = { factory: t.f, client: loadClient(t.f, "acme"), stage: "human", mode: "twin" };
  const made = clayx(["audiences", "create", "--entity-type", "people", "--name", "[GREENWARE] everyone", "--filter", JSON.stringify({ type: "GroupOp", combinationMode: "And", items })], o);
  audience = (made.json as { id: string }).id;
  setRunCosts(t.f.root, [{ data: credits, action: 0 }]);
  const contract = join(playDir(t.f, ref), "contract.json");
  const planned = JSON.parse(readFileSync(contract, "utf8"));
  if (ofDraft) writeFileSync(contract, JSON.stringify({ ...planned, assertions: planned.assertions.map((a: { id: string }) => (a.id === ofDraft ? { ...a, kind: "deterministic", tool: "gw clay workflows graph get <wf> --mode full" } : a)) }));
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  // The scripted research is about the small workspace. From here on the client has thousands of people.
  const saved = join(t.f.root, ".greenware", "twin", "state.json");
  writeFileSync(saved, JSON.stringify({ ...JSON.parse(readFileSync(saved, "utf8")), workspace: "realistic" }));
  return { t, ref };
}

/** Simulated Clay's answers without what it assumed in its searches: real Clay assumes nothing. */
export async function assumingNothing<T>(work: () => Promise<T>): Promise<T> {
  const exec = ClayTwin.prototype.exec;
  ClayTwin.prototype.exec = function (this: ClayTwin, ...a: Parameters<typeof exec>) {
    const r = exec.call(this, ...a);
    return r && a[0].slice(0, 3).join(" ") === "workflows runs steps" ? { ...r, stdout: r.stdout.replaceAll('"simulatorAssumption"', '"note"') } : r;
  } as typeof exec;
  try {
    return await work();
  } finally {
    ClayTwin.prototype.exec = exec;
  }
}

/** Where it is, and why when that isn't a stop a test expects. */
export const where = (play: PlayState) => `${play.stage} ${play.status}${play.status === "blocked" ? `: ${play.statusMessage}` : ""}`;
export const tested = (f: Factory, play: PlayState) => JSON.parse(readFileSync(join(playDir(f, play), "verification.json"), "utf8")).realRecordsTested as number;
