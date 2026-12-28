import { existsSync } from "node:fs";
import { failedBefore, unreadBefore } from "./failed-checks.ts";
import { join } from "node:path";
import { answerOf, clayx } from "../clay/clayx.ts";
import { noBuildLoopLeft } from "./checks.ts";
import { costCap } from "./credits.ts";
import { draftFacts, shutSteps } from "./draft-reach.ts";
import { type Factory, loadClient } from "./factory.ts";
import { readJson, sha256 } from "./fsutil.ts";
import { triggerAudience } from "./golive.ts";
import { readLedger } from "./ledger.ts";
import { costOf, creditLimit, creditsSpent, lastShape, measuredRuns, nextRunCost, readMeter, runsThatFit, settling } from "./meter.ts";
import { resolvePathNode } from "./plan-graph.ts";
import { type PlayRef, playDir, refString } from "./play.ts";
import { oneLine } from "./reasons.ts";
import { Contract, type PlayState, type SnapshotRecord, Verification } from "./schemas.ts";
import { canonical } from "./integrity.ts";
import { shownSnapshot, snapshotOf } from "./snapshot.ts";
import { sourceRowIds, verifyRows } from "./verify-evidence.ts";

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
  /** What this round's tests count as, `assumed` included. */
  spent: number;
  /** The part of `spent` Clay hasn't shown. */
  assumed: number;
  /** Credits left when it began, and how many of them it may use. */
  left: number;
  share: number;
  /** What the play may still spend; below 0 once its last run went over. */
  open: number;
}

/** When the tests that count now began: with this draft, or with the person's last word on it. */
const roundStart = (play: PlayState, snap: SnapshotRecord): number => Math.max(Date.parse(snap.takenAt), Date.parse(play.gateFeedback?.at ?? "") || 0);

/**
 * What this round of tests has used. The first may use half of what was left. All of it is open once there is nothing to
 * keep any for: an earlier draft's tests have been paid for, no build loop is left, or a person asked for more tests on
 * this draft. A run whose cost Clay hasn't shown counts as an assumed cost, here as in the play's limit. `settled`: leave
 * out what is assumed for runs that finished at 0 credits a moment ago.
 */
export function roundOf(f: Factory, play: PlayState, snap: SnapshotRecord, opts: { settled?: boolean } = {}): Round {
  const start = roundStart(play, snap);
  const meter = readMeter(f, play, f.config.clay);
  const all = creditsSpent(meter, play.spend, f.config.maxCreditsPerPlay);
  const free = new Set(opts.settled ? all.runs.filter(settling).map((r) => r.runId) : []);
  const guess = (id: string) => (free.has(id) ? 0 : all.assumedFor.get(id) ?? 0);
  const total = all.total - [...free].reduce((n, id) => n + (all.assumedFor.get(id) ?? 0), 0);
  const open = creditLimit(f, play) - total;
  const foundBy = (call?: string) => (call ? [...meter.runs.values()].filter((r) => r.found === call).map((r) => r.runId) : []);
  const rows = new Set<string>();
  let spent = 0;
  let assumed = 0;
  let before = 0;
  const { calls, interrupted, inFlight } = readLedger(f, play.client);
  // A call whose answer never came is no answered call, and may have started its runs all the same.
  for (const c of [...calls, ...[...interrupted, ...inFlight].map((x) => ({ ...x, started: undefined, testRuns: undefined, lost: true }))]) {
    if (c.play !== refString(play) || c.mode !== f.config.clay || c.stage !== "verify" || c.ts < play.createdAt) continue;
    const runs = new Set([...(c.started ?? []), ...foundBy(c.callId)]);
    const guessed = [...runs, ...(c.callId ? [c.callId] : [])].reduce((n, id) => n + guess(id), 0);
    const cost = [...runs].reduce((n, id) => n + costOf(meter.runs.get(id)?.cost ?? null), 0) + guessed;
    if (Date.parse(c.ts) < start) before += cost;
    else {
      spent += cost;
      assumed += guessed;
      // The ledger lists refused calls too: `started` is there only on one that reached Clay, and null when Clay named no run.
      const ran = c.testRuns?.map((r) => r.rowId) ?? ("lost" in c || c.started === null || c.started?.length ? rowsNamed(c.args) : []);
      for (const id of ran) rows.add(id);
    }
  }
  const left = Math.max(0, open + spent);
  const asked = Date.parse(play.gateFeedback?.at ?? "") > Date.parse(snap.takenAt);
  return { rows, spent, assumed, left, share: before > 0 || asked || noBuildLoopLeft(f, play) ? left : left / 2, open };
}

/** The test rows a `test-data run` names. */
export function rowsNamed(args: readonly string[]): string[] {
  // As one word with its value, or as two.
  const [flag, value] = args.flatMap((a, i): [string, string | undefined][] => (/^--rows(?:=|$)/.test(a) ? [[a, args[i + 1]]] : []))[0] ?? [];
  const given = flag === undefined ? undefined : flag.includes("=") ? flag.slice(flag.indexOf("=") + 1) : value;
  return given?.split(",").map((x) => x.trim()).filter(Boolean) ?? [];
}

interface Price { credits: number; from: "measured" | "listed" | "assumed"; atLeast?: true }
/**
 * What a run costs as far as anyone knows: the costliest run of the latest draft that ran; what each counts as when some
 * ran and Clay showed no cost; else what Clay lists for this draft.
 */
function priceOf(f: Factory, play: PlayState, snap: SnapshotRecord): Price | null {
  const meter = readMeter(f, play, f.config.clay);
  const shape = lastShape(meter);
  if (measuredRuns(meter)) return { credits: round(runsThatFit(meter, shape, 0).highest ?? nextRunCost(meter, shape, f.config.maxCreditsPerPlay)), from: "measured" };
  const e = snap.estimatedCredits;
  const listed = e && e.data !== null ? round(e.data + (e.action ?? 0)) : null;
  if ([...meter.runs.values()].some((r) => r.kind === "full")) return { credits: round(Math.max(listed ?? 0, nextRunCost(meter, shape, f.config.maxCreditsPerPlay))), from: "assumed" };
  return listed === null ? null : { credits: listed, from: "listed", ...(e!.hasFanOut ? { atLeast: true as const } : {}) };
}

const round = (n: number) => Math.round(n * 10) / 10;
const whole = (n: number) => Math.floor(n).toLocaleString("en-US");
const rowsThatFit = (credits: number, price: Price | null) => (price ? Math.floor(credits / Math.max(1, price.credits)) : Infinity);

type Sample = NonNullable<PlayState["testSample"]>;
type Source = NonNullable<Sample["source"]>;

/** Each trigger of the draft with the saved audience it runs on, when it has one. */
const audiencesOf = (snap: SnapshotRecord): { trigger: string; id: string | null; kind: "people" | "companies" }[] =>
  Object.entries(snap.triggerSettings ?? {}).map(([trigger, t]) => ({ trigger, id: triggerAudience(t), kind: t.entityType === "CONTACT" ? "people" : "companies" }));

const readerOf = (f: Factory, play: PlayState) => {
  const o = { factory: f, client: loadClient(f, play.client), stage: "verify" as const, play, mode: f.config.clay };
  return (args: string[]) => answerOf(clayx(args, o));
};

/** How many records the draft's triggers start on, when each one runs on a saved audience; else why nobody can say. Counting is a free read. */
function sourceSize(f: Factory, play: PlayState, snap: SnapshotRecord): Pick<Sample, "source" | "uncounted"> {
  const audiences = new Map(audiencesOf(snap).map((a) => [a.id, a.kind]));
  if (!audiences.size || audiences.has(null)) return { uncounted: "no_audience" };
  const read = readerOf(f, play);
  let count = 0;
  for (const [id, kind] of audiences) {
    const n = (read(["audiences", "records", "search-count", "--entity-type", kind, "--audience-id", id!]) as { count?: unknown } | undefined)?.count;
    if (typeof n !== "number") return { uncounted: "no_answer" };
    count += n;
  }
  const kinds = new Set(audiences.values());
  return { source: { count, what: kinds.size === 1 ? [...kinds][0]! : "records" } };
}

/** Ids per page, and pages read of one audience: past that, a record that wasn't seen isn't shown to be in it. */
const PAGE = 10_000;
const PAGES = 20;

/**
 * How many of these tested rows are records of the saved audience their own trigger runs on. Clay's label doesn't say it:
 * a row added by record id can be anybody in the workspace. Undefined when the draft runs on no saved audience, or Clay
 * didn't answer. A free read.
 */
export function inSource(f: Factory, play: PlayState, rows: readonly { trigger: string; record?: number }[]): number | undefined {
  const snap = snapshotOf(f, play);
  if (!snap) return undefined;
  const read = readerOf(f, play);
  let shown = 0;
  for (const { trigger, id, kind } of audiencesOf(snap)) {
    const own = rows.filter((r) => r.trigger === trigger);
    if (!own.length) continue;
    if (!id) return undefined;
    const open = new Set(own.flatMap((r) => (r.record === undefined ? [] : [r.record])));
    let cursor: string | undefined;
    for (let page = 0; open.size && page < PAGES; page++) {
      const got = read(["audiences", "records", "search-ids", "--entity-type", kind, "--audience-id", id, "--limit", String(PAGE), ...(cursor ? ["--cursor", cursor] : [])]) as { data?: unknown; cursor?: unknown } | undefined;
      if (!Array.isArray(got?.data)) return undefined;
      for (const x of got.data) if (open.delete(x)) shown += own.filter((r) => r.record === x).length;
      cursor = typeof got.cursor === "string" && got.cursor ? got.cursor : undefined;
      if (!cursor) break;
    }
  }
  return shown;
}

/** As Verify starts: what the engine keeps of the sample, so Gate B can say how many of how many were tested. */
export function startSample(f: Factory, play: PlayState): PlayState["testSample"] {
  const snap = sampleOf(f, play)?.snap;
  if (!snap) return undefined;
  const read = readerOf(f, play);
  const graph = read(["workflows", "graph", "get", snap.workflowId, "--mode", "full"]);
  const off = graph === undefined ? [] : [...shutSteps(graph, draftFacts(f, play, read)).keys()];
  const kept = { snapshotId: snap.snapshotId, rows: 0, ...(off.length ? { off } : {}) };
  const size = sourceSize(f, play, snap);
  return { ...kept, rows: Math.min(sampleOf(f, { ...play, testSample: kept })!.rows, size.source?.count ?? Infinity), ...size };
}

/** As Verify starts: what is proven already, without the checks whose test rows somebody has deleted since. */
export function stillProven(f: Factory, play: PlayState): PlayState["gateFeedback"] {
  const kept = play.gateFeedback?.goesOn;
  return kept?.proven.length ? { ...play.gateFeedback!, goesOn: { ...kept, ...withRows(f, play, kept) } } : play.gateFeedback;
}

/** Proven checks whose rows are all still in the draft's test dataset, and their runs. When Clay doesn't show the rows nothing is dropped: Verify's end reads them again. */
function withRows(f: Factory, play: PlayState, kept: Pick<GoesOn, "runs" | "proven">): Pick<GoesOn, "runs" | "proven"> {
  let held: ReadonlyMap<string, string>;
  try {
    held = verifyRows(f, play);
  } catch {
    return { runs: kept.runs, proven: kept.proven };
  }
  const proven = kept.proven.filter((x) => x.rowIds.every((id) => held.has(id)));
  const rows = new Set(proven.flatMap((x) => x.rowIds));
  return { runs: kept.runs.filter((r) => rows.has(r.rowId)), proven };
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
  const audiences = [...new Set(audiencesOf(snap).flatMap((a) => (a.id ? [a.id] : [])))];
  const room = Math.max(0, r.share - r.spent);
  const fit = rowsThatFit(room, price);
  const quote = (s: string) => `"${oneLine(s).replaceAll('"', "'")}"`;
  const cost = price?.from === "assumed"
    ? `Clay hasn't shown what a run of this play costs, so each counts as ${price.credits} credits: ${rows} rows count as about ${whole(Math.ceil(rows * price.credits))}.`
    : price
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
      ...(audiences.length
        ? [`Look for such records in the source itself: \`gw clay audiences records search-ids --audience-id ${audiences[0]}\`${audiences.length > 1 ? ` (and ${audiences.slice(1).join(", ")})` : ""}. Add them by \`recordId\`. Only records of that audience count as tested from the source. Don't just take the first ones Clay lists.`]
        : ["The source is no saved audience, so take records its own trigger gives you."]),
    ]),
    "",
    `${cost} ${share}${r.spent ? ` ${round(r.spent)} are used${assumedPart(r.assumed)}.` : ""}${fit < rows ? ` That pays for about ${Math.max(1, fit)} rows: run first the ones that prove the most checks.` : ""}`,
    "",
    `\`gw clay\` refuses a test over this share (\`budget_would_exceed\`), and more than ${most} different real rows in one round (\`sample_full\`). Rows the person required, golden records and rows Greenware wrote don't count toward the ${most}. When it refuses, that is no reason to stop as blocked: mark what isn't proven \`unverified\`, say in its evidence which records would show it, and finish. Greenware tells the person how many of how many were tested, and how to go on.`,
    "",
  ].join("\n") + goesOnPrompt(f, play);
}

type GoesOn = NonNullable<NonNullable<PlayState["gateFeedback"]>["goesOn"]>;
type Verdict = Verification["verdicts"][number];

/** What the engine keeps of a proven check is a hash of its verdict: the words stay in the report, because they may name people. */
const verdictHash = ({ id, status, evidence, nodeId, rowIds }: Verdict): string => sha256([canonical({ id, status, evidence, ...(nodeId ? { nodeId } : {}), rowIds })]);

const reportOf = (f: Factory, play: PlayState): Verification | undefined => {
  try {
    return readJson(join(playDir(f, play), "verification.json"), Verification);
  } catch {
    return undefined; // Missing or half written: every proven check is then named without its words.
  }
};

/** After `gw test-more`: what is proven on this draft already, to be kept as it is. */
function goesOnPrompt(f: Factory, play: PlayState): string {
  const kept = play.gateFeedback?.goesOn;
  if (!kept) return "";
  if (!kept.proven.length) return "\n## Tests go on\n\nThe person asked for more tests on the same draft. Nothing is proven on it yet.\n";
  const report = reportOf(f, play)?.verdicts ?? [];
  const verdicts = kept.proven.flatMap((x) => report.filter((v) => v.id === x.id && verdictHash(v) === x.hash).map(({ id, status, evidence, nodeId, rowIds }) => ({ id, status, evidence, ...(nodeId ? { nodeId } : {}), rowIds })));
  const reworded = kept.proven.filter((x) => !verdicts.some((v) => v.id === x.id));
  return [
    "\n## Proven already on this draft\n",
    "The person asked for more tests on the same draft. Everything below stands. Copy these runs and verdicts into `verification.json` as they are, don't run their rows again, and spend only on the other checks. The engine refuses a report that takes one of them back to `unverified`; one that new runs prove wrong is `failed`.\n",
    `\`\`\`json\n${JSON.stringify({ runs: kept.runs, verdicts })}\n\`\`\``,
    ...(reworded.length ? [`\nProven too, but the report no longer holds their words: ${reworded.map((x) => `${x.id}${x.rowIds.length ? ` (rows ${x.rowIds.join(", ")})` : ""}`).join("; ")}. Cite the same rows and runs again, and write the evidence from \`gw clay workflows runs get\`.`] : []),
    "",
  ].join("\n");
}

/** What `gw test-more` keeps of the report: the checks that are proven and whose rows are still there, and the runs they cite. */
export function provenSoFar(f: Factory, play: PlayState): Pick<GoesOn, "runs" | "proven"> {
  const v = reportOf(f, play);
  if (!v || v.snapshotId !== snapshotOf(f, play)?.snapshotId) return { runs: [], proven: [] };
  // One that failed earlier, and that no new run on real records has cleared, is tested again: never told as proven too.
  const again = new Set([...failedBefore(f, play), ...unreadBefore(f, play)]);
  const proven = v.verdicts.filter((x) => !again.has(x.id)).flatMap((x) => (x.status === "passed" || x.status === "step_tested" ? [{ id: x.id, rowIds: x.rowIds, hash: verdictHash(x) }] : []));
  return withRows(f, play, { runs: v.runs.map(({ runId, rowId }) => ({ runId, rowId })), proven });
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
  const r = roundOf(f, play, size.snap, { settled: true });
  const price = Math.max(1, priceOf(f, play, size.snap)?.credits ?? 1);
  // The rows that ran, cited or not: they are what `gw clay` counts against the most a round may test.
  const own = sourceRowIds(f, play);
  const required = new Set(play.gateFeedback?.rowIds ?? []);
  const tested = own ? [...r.rows].filter((id) => own.has(id) && !required.has(id)).length : v.realRecordsTested;
  const why = r.share - r.spent < price ? "credits" as const : tested >= size.most ? "rows" as const : null;
  if (!why) return sample;
  // Counted from what is really open, so the command it prints always pays for at least one more test.
  const more = Math.max(f.config.minRealRowsPerAssertion, sample.rows - v.realRecordsTested) * price - r.open;
  return { ...sample, stopped: { why, used: round(r.spent), ...(round(r.assumed) ? { assumed: round(r.assumed) } : {}), share: Math.floor(r.share), ...(more > 0 ? { add: Math.ceil(more / 10) * 10 } : {}) } };
}

const assumedPart = (n = 0): string => (round(n) ? `, ${round(n)} of them assumed because Clay hasn't shown the cost` : "");

export const testMoreCommand = (ref: PlayRef, add?: number): string => `gw test-more ${refString(ref)}${add ? ` --credits ${add}` : ""}`;

/** One of `sampleLines`, in a message that joined them with others. */
export const isSampleLine = (part: string): boolean => /^(?:Tested on|Testing stopped at) /.test(part);

/** How many records were tested, of how many. Only a record shown to be in the source counts as one of it. */
function testedLine(s: Sample, tested: number, fromSource: number | undefined): string[] {
  if (!tested) return [];
  const records = `${whole(tested)} real record${tested === 1 ? "" : "s"}`;
  if (!s.source) {
    return [`Tested on ${records}. How many the source holds isn't known: ${s.uncounted === "no_answer" ? "Clay didn't give the number" : "not every trigger runs on a saved audience"}.`];
  }
  const { count, what } = s.source;
  if (fromSource === undefined) return [`Tested on ${records}. Clay didn't show whether ${tested === 1 ? "it is" : "they are"} in the source, which holds ${whole(count)} ${what}.`];
  if (!fromSource) return [`Tested on ${records}, none of them shown to be in the source, which holds ${whole(count)} ${what}.`];
  const others = tested - fromSource;
  if (fromSource >= count && !others) return [];
  return [`Tested on ${fromSource < count ? `a sample: ${whole(fromSource)} of` : "all"} the ${whole(count)} ${what} in the source${others > 0 ? `, and on ${whole(others)} real record${others === 1 ? "" : "s"} not shown to be in it` : ""}.`];
}

/** For Gate B: how many of how many were tested, and, when a limit ended the tests, the one command that goes on. */
export function sampleLines(f: Factory, play: PlayState, tested: { real: number; fromSource?: number }, unproven: readonly string[], opts: { published?: boolean } = {}): string[] {
  const s = play.testSample;
  if (!s || s.snapshotId !== shownSnapshot(f, play)?.snapshotId) return [];
  const part = testedLine(s, tested.real, tested.fromSource);
  if (!s.stopped || !unproven.length || opts.published) return part;
  const end = s.stopped.why === "credits" ? `the credits this round of tests could use (${s.stopped.used} of ${s.stopped.share}${assumedPart(s.stopped.assumed)})` : "the most records one round may test";
  return [...part, `Testing stopped at ${end}, with ${unproven.join(", ")} not proven. To test ${unproven.length === 1 ? "it" : "them"} too and keep what is proven: ${testMoreCommand(play, s.stopped.add)}`];
}
