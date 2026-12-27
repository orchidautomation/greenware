import type { Edge, Node, Step } from "./twin-runs.ts";
import { UnmodelledScope, InvalidScope } from "./twin-records.ts";
import { isObject } from "./twin-simulate.ts";

/**
 * The shapes `runs get`, `runs steps`, `runs entries` and `runs query` give a run's recorded steps. The fields are
 * those the pinned CLI's help declares. Left out because their contents are not recorded anywhere: `nextNodes`,
 * `mappedParameters` and `parameterSources` of `runs get --verbose`.
 */

export interface RunHead {
  id: string;
  startedAt?: string;
}

export const stepId = (run: RunHead, nodeId: string, index?: number) => `wfrs_${run.id}_${nodeId}${index === undefined ? "" : `_${index}`}`;
const listId = (run: RunHead, nodeId: string) => `dl_${run.id}_${nodeId}`;
const done = (s: Step) => s.entries!.filter((e) => e.status === "complete").length;
const cut = (v: unknown) => {
  const text = typeof v === "string" ? v : JSON.stringify(v);
  return text.length > 200 ? `${text.slice(0, 200)}…` : v;
};

function mapReduce(run: RunHead, s: Step, results: boolean) {
  const total = s.entries!.length;
  return {
    dataListId: listId(run, s.nodeId), totalEntries: total, totalCount: total, successCount: done(s), failedCount: total - done(s), creditsUsed: s.credits,
    resultCount: done(s), emptyInput: total === 0, ...(results ? { results: s.entries!.filter((e) => e.status === "complete").map((e) => e.output) } : {}),
  };
}

/** `nodes[]` of `runs get`. `detail` is --nodes or --verbose; one named node carries its Repeat's results. */
export function nodeViews(run: RunHead, steps: Step[], o: { detail: boolean; verbose: boolean; only?: string }) {
  return steps
    .filter((s) => (o.only !== undefined ? s.nodeId === o.only : o.detail || s.entries || ["map", "reduce", "waterfall"].includes(s.nodeType)))
    .map((s) => {
      const at = s.status === "skipped" ? null : (run.startedAt ?? null);
      const total = s.entries?.length ?? 0;
      return {
        stepId: stepId(run, s.nodeId), nodeId: s.nodeId, nodeName: s.name, nodeType: s.nodeType, status: s.status, startedAt: at, completedAt: at,
        ...(s.error === undefined ? {} : { errors: [s.error] }),
        // The twin's own fields: Clay declares none here, and only `runs steps` has a statusDetail. Verify's evidence check
        // reads clayWouldFail (core/verify-evidence.ts).
        ...(s.detail === undefined || s.status === "skipped" ? {} : { simulatorNote: s.detail }),
        ...(s.clayWouldFail === undefined ? {} : { clayWouldFail: s.clayWouldFail }),
        ...(s.unprovenSave === undefined ? {} : { unprovenSave: s.unprovenSave }),
        ...(s.savesInside === undefined ? {} : { savesInside: s.savesInside }),
        ...(s.entries ? {
          mapReduce: mapReduce(run, s, o.only !== undefined),
          entryProgress: { total, completed: done(s), failed: total - done(s), active: 0, waiting: 0, pending: 0, percentage: 100 },
        } : {}),
        ...(o.verbose && s.status !== "skipped" ? { inputs: s.inputs, outputs: s.output } : {}),
        ...(o.verbose && s.entries ? { entrySteps: s.entries.map((e) => ({ stepId: stepId(run, s.nodeId, e.index), status: e.status === "complete" ? "completed" : "failed", nodeName: s.name, entryMetadata: { index: e.index }, output: cut(e.output), ...(e.error === undefined ? {} : { errors: [e.error] }) })) } : {}),
      };
    });
}

/** `data` of `runs steps`: a row for each step that ran and, for a Repeat, one for each item. A step the run skipped has none. */
export function stepRows(run: RunHead, steps: Step[], omitPayloads: boolean) {
  const at = run.startedAt ?? null;
  const payload = (inputs: unknown, outputs: unknown) => ({ stepInputs: omitPayloads ? null : inputs, stepOutputs: omitPayloads ? null : outputs });
  // ASSUMED: Clay's stepOutputs is an object or null, so a step that returned anything else is wrapped.
  const outputs = (v: unknown) => (v === null || v === undefined || isObject(v) ? (v ?? null) : { output: v });
  return steps.filter((s) => s.status !== "skipped").flatMap((s) => [
    {
      stepId: stepId(run, s.nodeId), nodeId: s.nodeId, stepType: s.entries ? "map_reduce" : "base", status: s.status, ...(s.detail === undefined ? {} : { statusDetail: s.detail }),
      nodeName: s.name, isAsync: false, startedAt: at, completedAt: at, ...(s.error === undefined ? {} : { errors: [s.error] }),
      ...(s.entries ? { mapReduceStats: mapReduce(run, s, false) } : {}), ...payload(s.inputs, outputs(s.output)),
    },
    ...(s.entries ?? []).map((e) => ({
      stepId: stepId(run, s.nodeId, e.index), nodeId: s.nodeId, stepType: "entry", status: e.status === "complete" ? "completed" : "failed", nodeName: s.name, isAsync: false,
      startedAt: at, completedAt: at, ...(e.error === undefined ? {} : { errors: [e.error] }), mapIndex: e.index, entryMetadata: { index: e.index }, ...payload(e.input, outputs(e.output)),
    })),
  ]);
}

/** The Repeat step `--node-id` or `--data-list-id` names. */
export const listStep = (run: RunHead, steps: Step[], nodeId: string | undefined, dataListId: string | undefined): Step | undefined =>
  steps.find((s) => s.entries && (nodeId !== undefined ? s.nodeId === nodeId : listId(run, s.nodeId) === dataListId));

export function entriesPage(run: RunHead, s: Step, o: { status?: string; search?: string; offset: number; limit: number }) {
  const hits = s.entries!.filter((e) => {
    if (o.status !== undefined && (o.status === "succeeded" ? e.status !== "complete" : e.status !== o.status)) return false;
    return o.search === undefined || (JSON.stringify(e.output ?? null) ?? "").toLowerCase().includes(o.search.toLowerCase());
  });
  const next = o.offset + o.limit;
  return {
    dataListId: listId(run, s.nodeId), total: hits.length, offset: o.offset, limit: o.limit, ...(next < hits.length ? { nextOffset: next } : {}),
    data: hits.slice(o.offset, next).map((e) => ({ index: e.index, status: e.status, input: e.input, ...(e.output === null ? {} : { output: e.output }), ...(e.error === undefined ? {} : { error: e.error }), creditsUsed: e.credits, actionExecutionsUsed: 1 })),
  };
}

export function progressOf(steps: Step[]) {
  const ran = steps.filter((s) => s.status !== "skipped");
  const failed = ran.filter((s) => s.status === "failed").length;
  // ASSUMED: steps on branches the run did not take are left out of the total, so a finished run reads 100%.
  return { completed: ran.length - failed, active: 0, waiting: 0, failed, pending: 0, paused: 0, total: ran.length, percentage: ran.length ? Math.round(((ran.length - failed) / ran.length) * 100) : 100 };
}

export interface QueriedRun {
  status: string;
  createdAt: number;
  batchId?: string;
}
type RunTest = (r: QueriedRun) => boolean;

/** Clay's own reference is not recorded, so this is the twin's: what it answers, and nothing it only guesses at. */
export const RUN_QUERY_REFERENCE = `# Workflow-run queries, as simulated Clay answers them

This is simulated Clay's own text, not Clay's reference. It lists only the forms Clay's CLI help shows; real Clay has more
(node predicates and content search among them), and simulated Clay refuses those with exit 80.

    select from runs [where <conditions>]     matching runs, newest first
    count from runs [where <conditions>]      how many match

| Field | Operators | Values |
|---|---|---|
| status | =, !=, in | "pending", "running", "paused", "waiting", "completed", "failed", "cancelled" |
| created_at | <, <=, >, >= | today(), today() - interval N day |
| run_batch | =, !=, in | a run's batch id, from runBatch.id |

Join conditions with and, or, not and parentheses. today() is midnight UTC.
`;

const DAY = 24 * 3600_000;

export function compileRunQuery(query: string, statuses: readonly string[]): { mode: "select" | "count"; test: RunTest } {
  const m = /^\s*(select|count)\s+from\s+runs\b([\s\S]*)$/i.exec(query);
  if (!m) throw new InvalidScope('a run query reads "select from runs [where …]" or "count from runs [where …]"');
  const mode = m[1]!.toLowerCase() as "select" | "count";
  if (!m[2]!.trim()) return { mode, test: () => true };
  const where = /^\s*where\b([\s\S]+)$/i.exec(m[2]!);
  if (!where) throw new UnmodelledScope("anything but a where clause after runs");
  const tokens: string[] = [];
  const token = /\s*("[^"]*"|'[^']*'|<=|>=|!=|[=<>(),-]|\d+|[A-Za-z_][\w.]*)/y;
  const text = where[1]!.trimEnd();
  for (let at = 0; at < text.length; at = token.lastIndex) {
    token.lastIndex = at;
    const t = token.exec(text);
    if (!t) throw new InvalidScope(`unexpected text near "${text.slice(at).trim().slice(0, 20)}"`);
    tokens.push(t[1]!);
  }
  let at = 0;
  const is = (w: string) => tokens[at]?.toLowerCase() === w;
  const need = (w: string) => {
    if (!is(w)) throw new InvalidScope(`expected "${w}" but found "${tokens[at] ?? "the end of the query"}"`);
    at++;
  };
  const string = (): string => {
    const t = tokens[at++] ?? "";
    if (!/^["']/.test(t)) throw new InvalidScope(`expected a quoted value but found "${t || "the end of the query"}"`);
    return t.slice(1, -1);
  };
  const instant = (): number => {
    if (!is("today")) throw new UnmodelledScope("comparing created_at with anything but today() - interval N day");
    at++;
    need("(");
    need(")");
    const today = Math.floor(Date.now() / DAY) * DAY;
    if (!is("-")) return today;
    at++;
    need("interval");
    const n = tokens[at++] ?? "";
    if (!/^\d+$/.test(n)) throw new InvalidScope("an interval needs a whole number");
    if (!is("day")) throw new UnmodelledScope(`an interval in "${tokens[at] ?? ""}" (only day is recorded)`);
    at++;
    return today - Number(n) * DAY;
  };
  const comparison = (): RunTest => {
    const field = (tokens[at++] ?? "").toLowerCase();
    if (!["status", "created_at", "run_batch"].includes(field)) throw new UnmodelledScope(`"${field}" in a run query (it answers status, created_at and run_batch)`);
    const op = (tokens[at++] ?? "").toLowerCase();
    if (field === "created_at") {
      if (!["<", "<=", ">", ">="].includes(op)) throw new UnmodelledScope(`"${op}" on created_at`);
      const when = instant();
      return (r) => (op === "<" ? r.createdAt < when : op === "<=" ? r.createdAt <= when : op === ">" ? r.createdAt > when : r.createdAt >= when);
    }
    const values: string[] = [];
    if (op === "in") {
      need("(");
      do values.push(string());
      while (is(",") && ++at);
      need(")");
    } else if (op === "=" || op === "!=") values.push(string());
    else throw new UnmodelledScope(`"${op}" on ${field}`);
    const odd = field === "status" ? values.find((v) => !statuses.includes(v)) : undefined;
    if (odd !== undefined) throw new InvalidScope(`unknown status "${odd}" (one of ${statuses.join(", ")})`);
    const has: RunTest = (r) => values.includes((field === "status" ? r.status : r.batchId) ?? "");
    return op === "!=" ? (r) => !has(r) : has;
  };
  const unary = (): RunTest => {
    if (is("not")) {
      at++;
      const inner = unary();
      return (r) => !inner(r);
    }
    if (!is("(")) return comparison();
    at++;
    const inner = or();
    need(")");
    return inner;
  };
  const and = (): RunTest => {
    const parts = [unary()];
    while (is("and") && ++at) parts.push(unary());
    return (r) => parts.every((p) => p(r));
  };
  const or = (): RunTest => {
    const parts = [and()];
    while (is("or") && ++at) parts.push(and());
    return (r) => parts.some((p) => p(r));
  };
  const test = or();
  if (is("order") || is("group") || is("limit")) throw new UnmodelledScope(`${tokens[at]} in a run query`);
  if (at < tokens.length) throw new InvalidScope(`unexpected "${tokens[at]}"`);
  return { mode, test };
}

/** The group rule of `groups create --help`: no outside node may be both downstream and upstream of the members. */
export function leavesAndReenters(nodes: Node[], edges: (n: Node) => Edge[], members: ReadonlySet<string>): string | undefined {
  const spread = (next: (id: string) => string[]) => {
    const seen = new Set<string>();
    const queue = [...members];
    for (const id of queue) for (const x of next(id)) if (!members.has(x) && !seen.has(x)) { seen.add(x); queue.push(x); }
    return seen;
  };
  const below = spread((id) => nodes.filter((n) => edges(n).some((e) => e.sourceNode === id)).map((n) => n.id));
  const above = spread((id) => nodes.filter((n) => n.id === id).flatMap((n) => edges(n).map((e) => e.sourceNode)));
  return [...below].find((id) => above.has(id));
}
