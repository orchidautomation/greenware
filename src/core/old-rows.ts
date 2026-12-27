import { type ClayCallResult, clayx } from "../clay/clayx.ts";
import { type Factory, loadClient } from "./factory.ts";
import { appendJsonl, nowIso } from "./fsutil.ts";
import { ledgerPath } from "./ledger.ts";
import { appendEvent, refString } from "./play.ts";
import { clockGap, doubtedRows, type ListedRow } from "./row-source.ts";
import type { PlayState } from "./schemas.ts";
import { snapshotOf } from "./snapshot.ts";
import { lacksTestDataset } from "./trigger-plan.ts";

/** Clay's cap on one trigger's test dataset, and how many fresh rows Clay's own first draw takes. */
const MAX_ROWS = 50;
const DRAW = 10;

/** Test rows an older gw left that nobody can tell from an agent's own, for the prompt of the Verify that finds them. */
export interface OldRows { doubted: string[]; fresh: string[] }

/**
 * Settles, before Verify, which test rows an older gw left are real (ORCHID-739). Its receipts say when an agent added
 * rows and not which, so a real row made around then can't be told from a typed one. Clay's own times settle most of
 * them, once it is known how far apart the clocks are. In place of the others Clay draws fresh rows where it can. A row
 * still in doubt never counts as real, and never stops the play: what needed it is unverified.
 */
export function settleOldRows(f: Factory, play: PlayState): OldRows {
  const none = { doubted: [], fresh: [] };
  const wf = snapshotOf(f, play)?.workflowId;
  // Known from the receipts alone, so a play without old ones asks Clay nothing.
  if (!wf || !doubtedRows(f, play.client, wf, [{ id: "", origin: "search" }], [-Infinity, Infinity]).length) return none;
  const call = (args: string[], engineFreshRows?: true): ClayCallResult => clayx(args, { factory: f, client: loadClient(f, play.client), play, stage: "verify", mode: f.config.clay, ...(engineFreshRows ? { engineFreshRows } : {}) });
  const rowsOf = (r: ClayCallResult) => (((r.json as { data?: unknown } | undefined)?.data ?? []) as ListedRow[]).filter((x) => x && typeof x === "object");
  const graph = call(["workflows", "graph", "get", wf]).json as { summary?: { triggers?: { id?: string; triggerType?: string }[] } } | undefined;
  const held = (graph?.summary?.triggers ?? []).flatMap(({ id, triggerType }) => {
    if (!id || (triggerType && lacksTestDataset(triggerType))) return [];
    const rows = rowsOf(call(["workflows", "test-data", "list", wf, "--trigger", id]));
    const doubted = doubtedRows(f, play.client, wf, rows);
    return doubted.length ? [{ id, triggerType, rows, doubted }] : [];
  });
  if (!held.length) return none;
  const gap = clockGap(f, play.client, wf, (call(["workflows", "get", wf]).json as { createdAt?: unknown } | undefined)?.createdAt);
  const still = (rows: ListedRow[]) => (gap ? doubtedRows(f, play.client, wf, rows, gap) : rows);
  const ids = (rows: ListedRow[]) => rows.map((r) => String(r.id));
  const settled = held.flatMap((t) => { const left = ids(still(t.doubted)); return ids(t.doubted).filter((id) => !left.includes(id)); });
  if (settled.length) {
    appendJsonl(ledgerPath(f, play.client), { ts: nowIso(), play: refString(play), stage: "verify", mode: f.config.clay, args: ["workflows", "test-data", "list", wf], class: "read", exitCode: 0, denied: null, clayRows: settled });
  }
  const out: OldRows = { doubted: [], fresh: [] };
  for (const t of held) {
    const left = still(t.doubted);
    out.doubted.push(...ids(left));
    // Only a CSV's next rows can be drawn again: a Find leads search fills its dataset once.
    const room = Math.min(left.length, DRAW, MAX_ROWS - t.rows.length);
    if (t.triggerType === "csv_upload" && room > 0) out.fresh.push(...ids(rowsOf(call(["workflows", "test-data", "add", wf, "--trigger", t.id, "--count", String(room)], true))));
  }
  appendEvent(f, play, "note", { oldTestRows: { settled: settled.length, doubted: out.doubted.length, fresh: out.fresh.length } }, "verify");
  return out;
}

export function oldRowsPrompt({ doubted, fresh }: OldRows): string {
  if (!doubted.length) return "";
  return `\n\n## Test rows an older Greenware left\n\nGreenware can't tell whether these rows came from the trigger's own source or were typed by an agent, so they never count as real and no verdict can rest on them: ${doubted.join(", ")}.${fresh.length ? ` Clay drew fresh rows in their place: test ${fresh.join(", ")}.` : ""} Mark an assertion that has too few real rows without them \`unverified\` and say this is why.\n`;
}
