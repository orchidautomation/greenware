import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { conversionLost } from "./conversion.ts";
import { type Factory, FactoryError } from "./factory.ts";
import { readable, readFile, sha256 } from "./fsutil.ts";
import { gateReplan } from "./gate-replan.ts";
import { isGateApproved } from "./gates.ts";
import { verifyRecord } from "./integrity.ts";
import { loadPlay, type PlayRef, playDir, refString } from "./play.ts";
import { type PlayState, SnapshotRecord } from "./schemas.ts";

/** The signed record as it stands, or null when it is missing or isn't as the engine wrote it. The signature doesn't say whose it is. */
export function signedSnapshot(f: Factory, ref: PlayRef): SnapshotRecord | null {
  try {
    const raw = JSON.parse(readFile(join(playDir(f, ref), "snapshot.json")));
    return raw && typeof raw === "object" && verifyRecord(f.root, raw) ? SnapshotRecord.safeParse(raw).data ?? null : null;
  } catch {
    return null;
  }
}

/** What went live, by published.json: the workflow it was built as, and the version tested. */
function published(f: Factory, ref: PlayRef): { workflowId?: string; built?: string; tested?: string } {
  try {
    const p = JSON.parse(readFileSync(join(playDir(f, ref), "published.json"), "utf8")) as { workflowId?: unknown; sourceWorkflowId?: unknown; publishedSnapshotId?: unknown; testedSnapshotId?: unknown; goLive?: { testedSnapshotId?: unknown } } | null;
    const text = (x: unknown) => (typeof x === "string" ? x : undefined);
    const source = text(p?.sourceWorkflowId);
    return { workflowId: text(p?.workflowId), built: source, tested: text(p?.testedSnapshotId ?? p?.goLive?.testedSnapshotId ?? (source ? undefined : p?.publishedSnapshotId)) };
  } catch {
    return {}; // Not published, or a record its own reader already calls damaged.
  }
}

/** Edited, cut short, or with a field of another type. Read as "there is none", the views would say nothing of it. */
const UNREADABLE = "its snapshot.json isn't as this factory signed it, so it can't be read (edited by hand, or damaged)";

/** Why a snapshot isn't of what the play published, or null. */
function notPublished(snap: SnapshotRecord, built: string | undefined, tested: string | undefined): string | null {
  if (built && snap.workflowId !== built) return `its snapshot.json is of the workflow ${snap.workflowId}, not of ${built}, which it published`;
  if (tested && snap.snapshotId !== tested) return `its snapshot.json is of the version ${snap.snapshotId}, not of ${tested}, which went live`;
  return null;
}

/**
 * A play's snapshot.json, only when it is that play's own, of the workflow and the version its last Build recorded. The
 * signature alone says this factory wrote it, not for which play or when. `problem`: there is a file, and it is another's
 * or isn't as gw signed it. Without a `problem`, null means there is none, or no ordinary file (recordProblem).
 * A play built by an earlier gw has no `builtDraft` in its signed state; once it is published, published.json says which
 * draft it was, and until then its Gate B approval is bound to the file (gates.ts).
 */
export function readSnapshot(f: Factory, ref: PlayRef): { snap: SnapshotRecord | null; problem?: string } {
  const snap = signedSnapshot(f, ref);
  const not = (problem: string) => ({ snap: null, problem });
  if (!snap) return readable(join(playDir(f, ref), "snapshot.json")) === null ? { snap } : not(UNREADABLE);
  if (snap.play !== undefined && snap.play !== refString(ref)) return not(`its snapshot.json is ${snap.play}'s, not its own`);
  let play: PlayState;
  try {
    play = loadPlay(f, ref);
  } catch (e) {
    return not(`nobody can tell which draft its snapshot.json should be of: ${(e as Error).message}`);
  }
  const built = play.builtDraft;
  if (built) {
    if (snap.workflowId !== built.workflowId) return not(`its snapshot.json is of the workflow ${snap.workflowId}, and its last Build made ${built.workflowId}`);
    if (snap.snapshotId !== built.snapshotId) return not(`its snapshot.json is of the version ${snap.snapshotId}, and its last Build recorded ${built.snapshotId}`);
    if (snap.takenAt !== built.takenAt) return not(`its snapshot.json was written ${snap.takenAt}, and its last Build wrote it ${built.takenAt}`);
  } else if (play.stage === "document" || play.status === "done" || play.status === "retired") {
    const went = published(f, ref);
    const wrong = notPublished(snap, went.built ?? went.workflowId, went.tested);
    if (wrong) return not(wrong);
  }
  return { snap };
}

const MISSING = "its snapshot.json is missing";
const NO_FILE = "its snapshot.json isn't an ordinary file";

/** Why Build's record of the draft can't be used, for a play that has one on its state or is published: the file is gone, another's, or can't be read. */
export function recordProblem(f: Factory, play: PlayState): string | undefined {
  const { snap, problem } = readSnapshot(f, play);
  if (snap || problem) return problem;
  return play.builtDraft || existsSync(join(playDir(f, play), "published.json")) ? (existsSync(join(playDir(f, play), "snapshot.json")) ? NO_FILE : MISSING) : undefined;
}

/** The replan a play at Gate B needs besides: going back to Build alone would only stop there on the same thing. */
function replanFirst(f: Factory, ref: PlayRef): string | null {
  try {
    return gateReplan(f, loadPlay(f, ref))?.command ?? null;
  } catch {
    return null; // another file can't be read either, and is named where it is read
  }
}

/** From Gate B back to Build for its record of the draft, or to Plan when that is needed too. Verify only reads that record, so going back there ends at the same gate. */
export function recordAgain(f: Factory, ref: PlayRef): { does: string; command: string } {
  const replan = replanFirst(f, ref);
  return replan
    ? { does: "The play has to be planned again, and Build then records a new one", command: replan }
    : { does: "Build records it again", command: `gw reject ${refString(ref)} --gate B${loadPlay(f, ref).deliverable === "workflow" ? " --to build" : ""} --comment "build it again and record the draft"` };
}

/** How a play whose snapshot.json can't be used gets a right one: Build writes it, so it goes back there while it can. */
export function snapshotWayBack(f: Factory, ref: PlayRef): string {
  const name = refString(ref);
  let stage: string | undefined;
  try {
    const play = loadPlay(f, ref);
    if (play.status !== "done" && play.status !== "retired") stage = play.stage;
  } catch {}
  if (stage === "gate_b") {
    const { does, command } = recordAgain(f, ref);
    return `${does}: ${command}`;
  }
  const lost = stage === "publish" ? conversionLost(f, loadPlay(f, ref)) : null;
  if (lost) return lost;
  if (stage === "publish" && !isGateApproved(f, ref, "A")) return `Gate A's approval doesn't count any more either, so the play is planned again, and Build then records a new one: gw reopen ${name} --gate A --comment "plan it again and record the draft"`;
  if (stage === "publish") return `Build records it again: gw reopen ${name} --gate B --comment "build it again and record the draft"`;
  if (stage === "build" || stage === "verify" || stage === "audit") return `Build records it again: gw retry ${name} --from build`;
  return `A person puts ${name}'s own snapshot.json back from a backup or git history, or makes a new version: gw idea ${ref.client} "change ${name}: build it again"`;
}

/** A snapshot.json that isn't this play's draft, or can't be read. Never taken for one that is missing. */
export class SnapshotMismatch extends FactoryError {}

export function snapshotMismatch(f: Factory, ref: PlayRef, problem: string): string {
  return `${refString(ref)}: ${problem} (${join(playDir(f, ref), "snapshot.json")})${problem === MISSING ? "" : ", so it isn't used"}. ${snapshotWayBack(f, ref)}`;
}

/** The play's own signed snapshot, or null when there is none. Throws when the file is another play's, workflow's or version's, or can't be read. */
export function snapshotOf(f: Factory, ref: PlayRef): SnapshotRecord | null {
  const { snap, problem } = readSnapshot(f, ref);
  if (problem) throw new SnapshotMismatch(snapshotMismatch(f, ref, problem));
  return snap;
}

/**
 * For a view, which says `readSnapshot`'s problem once in its own place: the play's own snapshot, or null. What decides
 * something for an approval or a publish reads snapshotOf, which throws. Going back, retiring and showing never do: they
 * say what they can't tell.
 */
export const shownSnapshot = (f: Factory, ref: PlayRef): SnapshotRecord | null => readSnapshot(f, ref).snap;

/**
 * The snapshot a live play's opt-out lists and settings are read from: its own, and also of the workflow it published
 * and of the version that went live. `problem`: there is a file, and it can't be used.
 */
export function playSnapshot(f: Factory, ref: PlayRef, workflowId?: string): { snap: SnapshotRecord | null; problem?: string } {
  const { snap, problem } = readSnapshot(f, ref);
  if (problem) return { snap: null, problem };
  if (!snap) return { snap };
  const went = published(f, ref);
  const wrong = notPublished(snap, went.built ?? workflowId, went.tested);
  return wrong ? { snap: null, problem: wrong } : { snap };
}

export function functionEvidenceHash(dir: string): string | null {
  try {
    return sha256(["build.json", "verification.json", "verification.md"].map((file) => readFile(join(dir, file))));
  } catch {
    return null;
  }
}

/** The snapshot as written: parsed first, so its defaults are what the signature covers. */
export function snapshotRecord(s: Record<string, unknown>) {
  return SnapshotRecord.parse(s) as unknown as Record<string, unknown>;
}
