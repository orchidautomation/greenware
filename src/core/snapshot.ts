import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Factory } from "./factory.ts";
import { sha256 } from "./fsutil.ts";
import { verifyRecord } from "./integrity.ts";
import { type PlayRef, playDir, refString } from "./play.ts";
import { SnapshotRecord } from "./schemas.ts";

export function snapshotOf(f: Factory, ref: PlayRef): SnapshotRecord | null {
  try {
    const raw = JSON.parse(readFileSync(join(playDir(f, ref), "snapshot.json"), "utf8"));
    return raw && typeof raw === "object" && verifyRecord(f.root, raw) ? SnapshotRecord.safeParse(raw).data ?? null : null;
  } catch {
    return null;
  }
}

/**
 * The snapshot a live play's opt-out lists and settings are read from, only when it is that play's own, of the workflow
 * it published, and of the version that went live. The signature alone says this factory wrote it, not for which play:
 * another play's snapshot.json copied here still verifies. `problem`: there is a file, and it can't be used.
 */
export function playSnapshot(f: Factory, ref: PlayRef, workflowId?: string): { snap: SnapshotRecord | null; problem?: string } {
  const at = (file: string) => join(playDir(f, ref), file);
  const snap = snapshotOf(f, ref);
  if (!snap) return { snap, ...(existsSync(at("snapshot.json")) ? { problem: "its snapshot.json isn't as this factory signed it" } : {}) };
  const not = (problem: string) => ({ snap: null, problem });
  if (snap.play !== undefined && snap.play !== refString(ref)) return not(`its snapshot.json is ${snap.play}'s, not its own`);
  let went: { workflowId?: unknown; sourceWorkflowId?: unknown; publishedSnapshotId?: unknown; testedSnapshotId?: unknown; goLive?: { testedSnapshotId?: unknown } } = {};
  try {
    went = (JSON.parse(readFileSync(at("published.json"), "utf8")) as typeof went) ?? {};
  } catch {
    // Not published, or a record its own reader already calls damaged.
  }
  const built = went.sourceWorkflowId ?? workflowId;
  if (typeof built === "string" && snap.workflowId !== built) return not(`its snapshot.json is of the workflow ${snap.workflowId}, not of ${built}, which it published`);
  const tested = went.testedSnapshotId ?? went.goLive?.testedSnapshotId ?? (went.sourceWorkflowId ? undefined : went.publishedSnapshotId);
  if (typeof tested === "string" && snap.snapshotId !== tested) return not(`its snapshot.json is of the version ${snap.snapshotId}, not of ${tested}, which went live`);
  return { snap };
}

export function functionEvidenceHash(dir: string): string | null {
  try {
    return sha256(["build.json", "verification.json", "verification.md"].map((file) => readFileSync(join(dir, file), "utf8")));
  } catch {
    return null;
  }
}
