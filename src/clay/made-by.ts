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
  why?: "older" | "published" | "publication unknown" | "undated" | "another name" | "another play's";
}
/** `row`: what a list of Clay's shows of it. `since`: when the create was sent, on this computer's clock. `read`: one read of Clay, undefined when it failed. */
export interface Candidate { kind: ResourceKind; row: Record<string, unknown>; since: string | undefined; read: (args: string[]) => unknown }

/** How far this computer's clock and Clay's may be apart. */
export const CLOCKS_APART_MS = 2 * 60_000;

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const time = (x: unknown): number => (typeof x === "string" ? Date.parse(x) : NaN);

/**
 * The age and "already live" rule. `found.why` is unset only when it can be what the create made:
 * - `older`: it was there before the create was sent, so it is somebody else's.
 * - `published`, `publication unknown`: a workflow that runs, or that Clay doesn't say doesn't. Never used.
 * - `undated`: Clay doesn't say when it was made, or nobody knows when the create was sent. Only a person can tell.
 * The name isn't compared: the caller looked for it. Of a function only the age counts, since Clay publishes one as it
 * makes it. `unread`: Clay didn't answer, which says nothing either way.
 */
export function canBeMadeBy({ kind, row, since, read }: Candidate): { found: Found } | { unread: string } {
  const id = String(row.id);
  const from = time(since);
  let full = row;
  if (kind === "workflow" && (Number.isNaN(time(row.createdAt)) || row.publishedSnapshotId === undefined)) {
    const wf = read(["workflows", "get", id]);
    if (!isObject(wf) || wf.id !== id) return { unread: `\`clay workflows get ${id}\` didn't answer` };
    full = { ...row, ...wf };
  }
  const at = time(full.createdAt);
  const found: Found = { id, name: typeof full.name === "string" ? full.name : "", createdAt: Number.isNaN(at) ? null : new Date(at).toISOString() };
  if (kind === "workflow") found.published = full.publishedSnapshotId === undefined ? null : full.publishedSnapshotId !== null;
  const older = !Number.isNaN(at) && !Number.isNaN(from) && at < from - CLOCKS_APART_MS;
  if (kind === "workflow" && found.published === false && !older) {
    // A trigger can run a version of its own while the workflow itself has none published.
    const live = read(["workflows", "triggers", "list", "--workflow-id", id, "--scope", "live"]);
    if (!isObject(live) || live.scope !== "live" || !Array.isArray(live.data)) return { unread: `\`clay workflows triggers list\` didn't answer for ${id}` };
    if (live.data.length) found.published = true;
  }
  const why = older ? "older" : found.published ? "published" : found.published === null ? "publication unknown" : Number.isNaN(at) || Number.isNaN(from) ? "undated" : undefined;
  return { found: { ...found, ...(why ? { why } : {}) } };
}

const WHY: Record<NonNullable<Found["why"]>, string> = {
  older: "it was there before this call", published: "it is published, and Greenware never takes over a published workflow",
  "publication unknown": "Clay doesn't say whether it is published", undated: "Clay doesn't say when it was created",
  "another name": "it has another name than the one Build asked for", "another play's": "it belongs to something else Greenware made",
};
/** `"Closed-won" (wf_1), created 2026-12-27 15:04 UTC, not published`: what a person needs to know it by. */
export const foundLine = (x: Found): string =>
  `${JSON.stringify(x.name.replace(/\s+/g, " ").slice(0, 80))} (${x.id}), created ${x.createdAt ? `${x.createdAt.slice(0, 16).replace("T", " ")} UTC` : "at a time Clay doesn't say"}${x.published === undefined || x.published === null ? "" : x.published ? ", published" : ", not published"}`;
export const whyNot = (x: Found): string | undefined => x.why && WHY[x.why];
