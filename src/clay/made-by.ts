/**
 * Whether something in Clay can be what a create of ours made (ORCHID-761, ORCHID-787). A create that got no clear answer
 * is looked for by its name, and a person may own one of that name: it must never be taken over, since Greenware then edits
 * it, publishes over it, or hides it when the play is retired.
 */
import type { ResourceKind } from "./resources.ts";

/** Something in Clay a create could have made. `why`: what keeps Greenware from using it by itself. */
export interface Found {
  id: string;
  name: string;
  createdAt: string | null;
  /** Workflows: null when Clay doesn't say. */
  published?: boolean | null;
  /** `paused`, `hidden`: what else Clay says of it now. */
  state?: string;
  why?: "older" | "later" | "published" | "publication unknown" | "undated" | "send time unknown" | "another name" | "another play's" | "said not ours" | "may be said not ours";
}
/**
 * `row`: what a list of Clay's shows of it. `since`: when the create was sent, on this computer's clock. `until`: when it
 * ended, or the latest it can have been running (its started line's `deadline`) when nobody saw it end. `read`: one read of
 * Clay, undefined when it failed.
 */
export interface Candidate { kind: ResourceKind; row: Record<string, unknown>; since: string | undefined; until: string | undefined; read: (args: string[]) => unknown }

/** How far this computer's clock and Clay's may be apart. */
export const CLOCKS_APART_MS = 2 * 60_000;

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const time = (x: unknown): number => (typeof x === "string" ? Date.parse(x) : NaN);

/** What a list of Clay's says of whether something runs or shows: a signal's `runStatus`, a schedule's `status`, an alert's `enabled`, a field's `hidden`. */
export function stateOf(row: Record<string, unknown>): string | undefined {
  const status = row.runStatus ?? row.status;
  if (typeof status === "string" && /^[A-Za-z][\w -]{0,30}$/.test(status)) return status.toLowerCase();
  if (typeof row.enabled === "boolean") return row.enabled ? "enabled" : "disabled";
  return typeof row.hidden === "boolean" ? (row.hidden ? "hidden" : "shown") : undefined;
}

/**
 * The age and "already live" rule. `found.why` is unset only when it can be what the create made, which is when Clay made
 * it while the create could have been running, two minutes either way:
 * - `older`: it was there before the create was sent, so it is somebody else's.
 * - `later`: it was made after the create had ended, by hand or by something else. Only a person can say otherwise.
 * - `published`, `publication unknown`: a workflow that runs, or that Clay doesn't say doesn't. Never used.
 * - `undated`: Clay doesn't say when it was made. `send time unknown`: nobody knows when the create ran. Only a person can tell.
 * The name isn't compared: the caller looked for it. Of a function only the age counts, since Clay publishes one as it
 * makes it. `unread`: Clay didn't answer, which says nothing either way.
 */
export function canBeMadeBy({ kind, row, since, until, read }: Candidate): { found: Found } | { unread: string } {
  const id = String(row.id);
  const [from, to] = [time(since), time(until)];
  let full = row;
  if (kind === "workflow" && (Number.isNaN(time(row.createdAt)) || row.publishedSnapshotId === undefined)) {
    const wf = read(["workflows", "get", id]);
    if (!isObject(wf) || wf.id !== id) return { unread: `\`clay workflows get ${id}\` didn't answer` };
    full = { ...row, ...wf };
  }
  const at = time(full.createdAt);
  const found: Found = { id, name: typeof full.name === "string" ? full.name : "", createdAt: Number.isNaN(at) ? null : new Date(at).toISOString() };
  const state = stateOf(full);
  if (state) found.state = state;
  if (kind === "workflow") found.published = full.publishedSnapshotId === undefined ? null : full.publishedSnapshotId !== null;
  const older = !Number.isNaN(at) && !Number.isNaN(from) && at < from - CLOCKS_APART_MS;
  if (kind === "workflow" && found.published === false && !older) {
    // A trigger can run a version of its own while the workflow itself has none published.
    const live = read(["workflows", "triggers", "list", "--workflow-id", id, "--scope", "live"]);
    if (!isObject(live) || live.scope !== "live" || !Array.isArray(live.data)) return { unread: `\`clay workflows triggers list\` didn't answer for ${id}` };
    if (live.data.length) found.published = true;
  }
  const why = older ? "older" : found.published ? "published" : found.published === null ? "publication unknown"
    : Number.isNaN(at) ? "undated" : Number.isNaN(from) || Number.isNaN(to) ? "send time unknown" : at > to + CLOCKS_APART_MS ? "later" : undefined;
  return { found: { ...found, ...(why ? { why } : {}) } };
}

/** Reasons a person may set aside, by confirming the very one: nothing says that it can't be theirs to give. */
export const confirmable = (why: Found["why"]): boolean => why === "undated" || why === "send time unknown" || why === "later" || why === "may be said not ours";
/** Those to choose from: one made after the create had ended counts only when there is no other. */
export const likeliest = (found: Found[]): Found[] => (found.some((x) => x.why !== "later") ? found.filter((x) => x.why !== "later") : found);

const WHY: Record<NonNullable<Found["why"]>, string> = {
  older: "it was there before this call", later: "it was created after this call had ended", published: "it is published, and Greenware never takes over a published workflow",
  "publication unknown": "Clay doesn't say whether it is published", undated: "Clay doesn't say when it was created",
  "send time unknown": "Greenware has no record of when this call was sent",
  "another name": "it has another name than the one Build asked for", "another play's": "it belongs to something else Greenware made",
  "said not ours": "a person recorded that it isn't this play's",
  "may be said not ours": "it was there when a person recorded that an earlier create of that name made nothing",
};
/** `"Closed-won" (wf_1), created 2026-12-27 15:04 UTC, not published`: what a person needs to know it by. */
export const foundLine = (x: Found): string =>
  `${JSON.stringify(x.name.replace(/\s+/g, " ").slice(0, 80))} (${x.id}), created ${x.createdAt ? `${x.createdAt.slice(0, 16).replace("T", " ")} UTC` : "at a time Clay doesn't say"}${x.published === undefined || x.published === null ? "" : x.published ? ", published" : ", not published"}${x.state ? `, ${x.state}` : ""}`;
/** When something was made against when the create was sent: ", 3 minutes after the call was sent". Empty when either time isn't known. */
export function sinceSent(createdAt: string | null | undefined, sentAt: string | undefined): string {
  const ms = time(createdAt) - time(sentAt);
  if (Number.isNaN(ms)) return "";
  const s = Math.round(Math.abs(ms) / 1000);
  const [n, unit] = s < 120 ? [s, "second"] : s < 7200 ? [Math.round(s / 60), "minute"] : s < 172_800 ? [Math.round(s / 3600), "hour"] : [Math.round(s / 86_400), "day"];
  return `, ${n} ${unit}${n === 1 ? "" : "s"} ${ms < 0 ? "before" : "after"} the call was sent`;
}
export const whyNot = (x: Found): string | undefined => x.why && WHY[x.why];
