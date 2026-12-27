import { existsSync } from "node:fs";
import { join } from "node:path";
import { answerOf, clayx } from "../clay/clayx.ts";
import { noBuildLoopLeft } from "./checks.ts";
import { costCap } from "./credits.ts";
import { draftFacts, shutSteps } from "./draft-reach.ts";
import { type Factory, loadClient } from "./factory.ts";
import { readJson } from "./fsutil.ts";
import { triggerAudience } from "./golive.ts";
import { readLedger } from "./ledger.ts";
import { costOf, creditLimit, creditsSpent, measuredRuns, readMeter } from "./meter.ts";
import { resolvePathNode } from "./plan-graph.ts";
import { type PlayRef, playDir, refString } from "./play.ts";
import { oneLine } from "./reasons.ts";
import { Contract, type PlayState, type SnapshotRecord, Verification } from "./schemas.ts";
import { snapshotOf } from "./snapshot.ts";

/**
 * Verify tests a sample of the source, never all of it by default (ORCHID-799). The engine sizes the sample from the
 * draft and the contract, says what it will cost, and `gw clay` holds Verify to it: a round of tests uses at most half of
 * the credits that were left when it began, so one more round fits after a repair.
 */

/** Real rows a round may always test, however small its sample is. */
const LEAST_ROWS = 10;
/** A round may test this many times its sample: the first rows picked may all take the same way through the draft. */
const SPARE = 2;
/** A trigger's test dataset holds no more. */
const DATASET_ROWS = 50;

export interface Branch { name: string; to: string[] }
export interface SampleSize {
  /** Real rows that can cover every check, every way through the draft and both sides of each rule. */
  rows: number;
  /** The most distinct real rows a round may test. */
  most: number;
  branches: Branch[];
}

type Nodes = NonNullable<SnapshotRecord["draftNodes"]>;

/** Every step a run can still reach from this one, itself included. */
function onward(from: string, next: ReadonlyMap<string, readonly string[]>): Set<string> {
  const seen = new Set([from]);
  for (const id of seen) for (const to of next.get(id) ?? []) seen.add(to);
  return seen;
}

/**
 * A way out of a rule needs as many rows as a pass takes when a check sits only on that way, else one. Every row takes
 * one way out of each rule, so the way that needs most is counted once for the whole draft; two more rows for each rule
 * are the records just inside and just outside its edge. `off`: steps a test never reaches, such as a write behind a live-run check.
 */
export function sampleSize(nodes: Nodes, pathNodes: readonly string[], minRows: number, off: readonly string[] = []): SampleSize {
  const steps = Object.entries(nodes).filter(([id]) => !id.startsWith("(") && !off.includes(id));
  const next = new Map<string, string[]>();
  for (const [id, n] of steps) for (const from of n.from ?? []) next.set(from, [...(next.get(from) ?? []), id]);
  const scope = { nodes: steps.map(([, n]) => ({ name: n.name, type: n.nodeType ?? null })), triggers: [] };
  const names = new Set(pathNodes.flatMap((p) => { const t = resolvePathNode(p, scope); return t.kind === "nodes" ? t.names : []; }));
  const checked = steps.filter(([, n]) => names.has(n.name)).map(([id]) => id);
  const rules = steps.filter(([id, n]) => n.nodeType === "conditional" && (next.get(id)?.length ?? 0) > 1);
  let rows = minRows;
  for (const [id] of rules) {
    const ways = next.get(id)!.map((to) => onward(to, next));
    const needs = ways.map((way) => (checked.some((c) => way.has(c) && !ways.every((w) => w.has(c))) ? minRows : 1));
    rows += needs.reduce((a, b) => a + b, 0) - Math.max(...needs) + 2;
  }
  rows = Math.min(rows, DATASET_ROWS);
  return { rows, most: Math.max(LEAST_ROWS, rows * SPARE), branches: rules.map(([id, n]) => ({ name: n.name, to: next.get(id)!.map((to) => nodes[to]!.name) })) };
}

/** The sample for the draft the play is on; null for a play whose Verify takes no rows from a source, and before Build recorded a draft. */
export function sampleOf(f: Factory, play: PlayState): (SampleSize & { snap: SnapshotRecord }) | null {
  const snap = play.deliverable === "workflow" ? snapshotOf(f, play) : null;
  if (!snap) return null;
  const file = join(playDir(f, play), "contract.json");
  const paths = existsSync(file) ? readJson(file, Contract).assertions.flatMap((a) => (a.pathNode ? [a.pathNode] : [])) : [];
  return { ...sampleSize(snap.draftNodes ?? {}, paths, f.config.minRealRowsPerAssertion, play.testSample?.snapshotId === snap.snapshotId ? play.testSample.off : []), snap };
}

export interface Round {
  /** Distinct rows Verify started in this round. */
  rows: Set<string>;
  spent: number;
  /** Credits left when it began, and how many of them it may use. */
  left: number;
  share: number;
}

/** When the tests that count now began: with this draft, or with the person's last word on it. */
const roundStart = (play: PlayState, snap: SnapshotRecord): number => Math.max(Date.parse(snap.takenAt), Date.parse(play.gateFeedback?.at ?? "") || 0);

/**
 * What this round of tests has used. The first may use half of what was left. All of it is open once there is nothing to
 * keep any for: an earlier draft's tests have been paid for, no build loop is left, or a person asked for more tests on
 * this draft.
 */
export function roundOf(f: Factory, play: PlayState, snap: SnapshotRecord): Round {
  const start = roundStart(play, snap);
  const meter = readMeter(f, play, f.config.clay);
  const limit = creditLimit(f, play);
  const total = creditsSpent(meter, play.spend, limit).total;
  const rows = new Set<string>();
  let spent = 0;
  let before = 0;
  for (const c of readLedger(f, play.client).calls) {
    if (c.play !== refString(play) || c.mode !== f.config.clay || c.stage !== "verify" || c.ts < play.createdAt) continue;
    const cost = (c.started ?? []).reduce((n, id) => n + costOf(meter.runs.get(id)?.cost ?? null), 0);
    if (Date.parse(c.ts) < start) before += cost;
    else {
      spent += cost;
      // The ledger lists refused calls too: `started` is there only on one that reached Clay, and null when Clay named no run.
      const ran = c.testRuns?.map((r) => r.rowId) ?? (c.started === null || c.started?.length ? rowsNamed(c.args) : []);
      for (const id of ran) rows.add(id);
    }
  }
  const left = Math.max(0, limit - (total - spent));
  const asked = Date.parse(play.gateFeedback?.at ?? "") > Date.parse(snap.takenAt);
  return { rows, spent, left, share: before > 0 || asked || noBuildLoopLeft(f, play) ? left : left / 2 };
}

/** The test rows a `test-data run` names. */
export function rowsNamed(args: readonly string[]): string[] {
  // As one word with its value, or as two.
  const [flag, value] = args.flatMap((a, i): [string, string | undefined][] => (/^--rows(?:=|$)/.test(a) ? [[a, args[i + 1]]] : []))[0] ?? [];
  const given = flag === undefined ? undefined : flag.includes("=") ? flag.slice(flag.indexOf("=") + 1) : value;
  return given?.split(",").map((x) => x.trim()).filter(Boolean) ?? [];
}

interface Price { credits: number; from: "measured" | "listed"; atLeast?: true }
/** What a run costs as far as anyone knows: the costliest run measured on the latest draft that ran, else what Clay lists for this one. */
function priceOf(f: Factory, play: PlayState, snap: SnapshotRecord): Price | null {
  const m = measuredRuns(readMeter(f, play, f.config.clay));
  if (m) return { credits: m.highest, from: "measured" };
  const e = snap.estimatedCredits;
  return e && e.data !== null ? { credits: round(e.data + (e.action ?? 0)), from: "listed", ...(e.hasFanOut ? { atLeast: true as const } : {}) } : null;
}

const round = (n: number) => Math.round(n * 10) / 10;
const whole = (n: number) => Math.floor(n).toLocaleString("en-US");
const rowsThatFit = (credits: number, price: Price | null) => (price ? Math.floor(credits / Math.max(1, price.credits)) : Infinity);

type Source = NonNullable<NonNullable<PlayState["testSample"]>["source"]>;
/** How many records the draft's triggers start on, when each one runs on a saved audience. Counting is a free read. */
function sourceSize(f: Factory, play: PlayState, snap: SnapshotRecord): Source | undefined {
  const triggers = Object.values(snap.triggerSettings ?? {});
  let count = 0;
  const kinds = new Set<string>();
  for (const id of new Set(triggers.map((t) => triggerAudience(t)))) {
    if (!id) return undefined;
    const kind = triggers.find((t) => triggerAudience(t) === id)?.entityType === "CONTACT" ? "people" : "companies";
    const n = (answerOf(clayx(["audiences", "records", "search-count", "--entity-type", kind, "--audience-id", id], { factory: f, client: loadClient(f, play.client), stage: "verify", play, mode: f.config.clay })) as { count?: unknown } | undefined)?.count;
    if (typeof n !== "number") return undefined;
    count += n;
    kinds.add(kind);
  }
  return kinds.size ? { count, what: kinds.size === 1 ? ([...kinds][0] as "people" | "companies") : "records" } : undefined;
}

/** As Verify starts: what the engine keeps of the sample, so Gate B can say how many of how many were tested. */
export function startSample(f: Factory, play: PlayState): PlayState["testSample"] {
  const snap = sampleOf(f, play)?.snap;
  if (!snap) return undefined;
  const read = (args: string[]) => answerOf(clayx(args, { factory: f, client: loadClient(f, play.client), stage: "verify", play, mode: f.config.clay }));
  const graph = read(["workflows", "graph", "get", snap.workflowId, "--mode", "full"]);
  const off = graph === undefined ? [] : [...shutSteps(graph, draftFacts(f, play, read)).keys()];
  const kept = { snapshotId: snap.snapshotId, rows: 0, ...(off.length ? { off } : {}) };
  const source = sourceSize(f, play, snap);
  return { ...kept, rows: Math.min(sampleOf(f, { ...play, testSample: kept })!.rows, source?.count ?? Infinity), ...(source ? { source } : {}) };
}

/** For Verify's prompt: which rows to test, what they cost, and what this round may use. */
export function samplePrompt(f: Factory, play: PlayState): string {
  const size = sampleOf(f, play);
  if (!size) return "";
  const { snap, branches, most } = size;
  const source = play.testSample?.snapshotId === snap.snapshotId ? play.testSample.source : undefined;
  const all = source && source.count <= size.rows;
  const rows = all ? source.count : size.rows;
  const price = priceOf(f, play, snap);
  const r = roundOf(f, play, snap);
  const room = Math.max(0, r.share - r.spent);
  const fit = rowsThatFit(room, price);
  const quote = (s: string) => `"${oneLine(s).replaceAll('"', "'")}"`;
  const cost = price
    ? `A run ${price.from === "measured" ? "of this play has cost up to" : `is listed by Clay at ${price.atLeast ? "at least" : "about"}`} ${price.credits} credits, so ${rows} rows cost about ${whole(Math.ceil(rows * Math.max(1, price.credits)))}.`
    : "Clay lists no price for a run, so the first row shows it.";
  const share = r.share < r.left
    ? `${whole(r.left)} credits were left when this round of tests began. It may use ${whole(r.share)} of them; the rest is kept for one more round after a repair.`
    : `This round of tests may use the ${whole(r.share)} credits that were left when it began.`;
  return [
    "\n\n## Your test sample\n",
    all
      ? `The source holds ${whole(source.count)} ${source.what}: few enough to test them all.`
      : `${source ? `The source holds ${whole(source.count)} ${source.what}. ` : ""}Test a sample of about ${rows} real rows, never the whole source. Pick rows that together cover:`,
    ...(all ? [] : [
      `- every check: ${f.config.minRealRowsPerAssertion} real rows that finish its step`,
      ...branches.map((b) => `- each way out of ${quote(b.name)}: ${b.to.map(quote).join(", ")}`),
      "- the edges of each rule (a score cut, a size range, a date window): one record just inside and one just outside",
      "",
      "Look for such records with `gw clay audiences records search-ids`, then add them by `recordId`. Don't take the first ones Clay lists, unless the source is no audience.",
    ]),
    "",
    `${cost} ${share}${r.spent ? ` ${round(r.spent)} are used.` : ""}${fit < rows ? ` That pays for about ${Math.max(1, fit)} rows: run first the ones that prove the most checks.` : ""}`,
    "",
    `\`gw clay\` refuses a test over this share (\`budget_would_exceed\`), and more than ${most} different real rows in one round (\`sample_full\`). Rows the person required, golden records and rows Greenware wrote don't count toward the ${most}. When it refuses, that is no reason to stop as blocked: mark what isn't proven \`unverified\`, say in its evidence which records would show it, and finish. Greenware tells the person how many of how many were tested, and how to go on.`,
    "",
  ].join("\n") + goesOnPrompt(play);
}

/** After `gw test-more`: what is proven on this draft already, to be kept as it is. */
function goesOnPrompt(play: PlayState): string {
  const kept = play.gateFeedback?.goesOn;
  if (!kept) return "";
  return `\n## Proven already on this draft\n\nThe person asked for more tests on the same draft. Everything below stands. Copy these runs and verdicts into \`verification.json\` as they are, don't run their rows again, and spend only on the other checks. The engine refuses a report that takes one of them back to \`unverified\`; one that new runs prove wrong is \`failed\`.\n\n\`\`\`json\n${JSON.stringify({ runs: kept.runs, verdicts: kept.proven })}\n\`\`\`\n`;
}

/** What `gw test-more` keeps: the checks that are proven, and the runs they cite. */
export function provenSoFar(f: Factory, play: PlayState): { runs: Verification["runs"]; proven: { id: string; status: "passed" | "step_tested"; evidence: string; nodeId?: string; rowIds: string[] }[] } {
  const file = join(playDir(f, play), "verification.json");
  const snap = snapshotOf(f, play);
  const v = existsSync(file) ? Verification.safeParse(readJson(file, Verification)).data : undefined;
  if (!v || v.snapshotId !== snap?.snapshotId) return { runs: [], proven: [] };
  const proven = v.verdicts.flatMap(({ id, status, evidence, nodeId, rowIds }) => (status === "passed" || status === "step_tested" ? [{ id, status, evidence, ...(nodeId ? { nodeId } : {}), rowIds }] : []));
  const rows = new Set(proven.flatMap((x) => x.rowIds));
  return { runs: v.runs.filter((r) => rows.has(r.rowId)), proven };
}

/** As Verify ends: whether a limit kept it from proving the rest, and what going on would cost. */
export function endSample(f: Factory, play: PlayState): PlayState["testSample"] {
  const size = sampleOf(f, play);
  const kept = play.testSample;
  if (!size || kept?.snapshotId !== size.snap.snapshotId) return kept;
  const { stopped: _, ...sample } = kept;
  const contract = readJson(join(playDir(f, play), "contract.json"), Contract);
  const caps = new Set(contract.assertions.filter((a) => costCap(a.statement)).map((a) => a.id));
  const v = readJson(join(playDir(f, play), "verification.json"), Verification);
  if (!v.verdicts.some((x) => x.status === "unverified" && !caps.has(x.id))) return sample;
  const r = roundOf(f, play, size.snap);
  const price = Math.max(1, priceOf(f, play, size.snap)?.credits ?? 1);
  const why = r.share - r.spent < price ? "credits" as const : v.realRecordsTested >= size.most ? "rows" as const : null;
  if (!why) return sample;
  const more = Math.max(f.config.minRealRowsPerAssertion, sample.rows - v.realRecordsTested) * price - (r.left - r.spent);
  return { ...sample, stopped: { why, used: round(r.spent), share: Math.floor(r.share), ...(more > 0 ? { add: Math.ceil(more / 10) * 10 } : {}) } };
}

export const testMoreCommand = (ref: PlayRef, add?: number): string => `gw test-more ${refString(ref)}${add ? ` --credits ${add}` : ""}`;

/** For Gate B: how many of how many were tested, and, when a limit ended the tests, the one command that goes on. */
export function sampleLines(f: Factory, play: PlayState, tested: number, unproven: readonly string[], opts: { published?: boolean } = {}): string[] {
  const s = play.testSample;
  if (!s || s.snapshotId !== snapshotOf(f, play)?.snapshotId) return [];
  const part = s.source && tested && tested < s.source.count ? [`Tested on a sample: ${whole(tested)} of the ${whole(s.source.count)} ${s.source.what} in the source.`] : [];
  if (!s.stopped || !unproven.length || opts.published) return part;
  const end = s.stopped.why === "credits" ? `the credits this round of tests could use (${s.stopped.used} of ${s.stopped.share})` : "the most records one round may test";
  return [...part, `Testing stopped at ${end}, with ${unproven.join(", ")} not proven. To test ${unproven.length === 1 ? "it" : "them"} too and keep what is proven: ${testMoreCommand(play, s.stopped.add)}`];
}
