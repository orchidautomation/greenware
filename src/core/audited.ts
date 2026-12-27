import { readFileSync } from "node:fs";
import { join } from "node:path";
import { settledIds } from "./blocked-build.ts";
import { buildFixableFindings, type HumanFinding, humanFindings, noBuildLoopLeft, readAudit } from "./checks.ts";
import type { Factory } from "./factory.ts";
import { sha256 } from "./fsutil.ts";
import { oneLine } from "./reasons.ts";
import { type PlayRef, playDir, refString } from "./play.ts";
import { currentRulings } from "./rulings.ts";
import type { PlayState } from "./schemas.ts";
import { readSnapshot } from "./snapshot.ts";

/** What Audit read and wrote, and Gate B rests on. Gate B's own hash doesn't hold build.json for a workflow. */
const AUDITED = ["audit.json", "audit.md", "build.json"] as const;

/** Each audited file's own hash as it is on disk now, so a refusal can name the one that changed. A file that can't be read has none. */
export function auditedHashes(f: Factory, ref: PlayRef): Record<string, string> {
  return Object.fromEntries(AUDITED.flatMap((file) => {
    try {
      return [[file, sha256([readFileSync(join(playDir(f, ref), file), "utf8")])]];
    } catch {
      return [];
    }
  }));
}

/** The audited files that aren't as they were when Audit passed; null when the play has no record of that. */
export function auditedChanges(f: Factory, play: PlayState): string[] | null {
  if (!play.auditedHashes) return null;
  const now = auditedHashes(f, play);
  return AUDITED.filter((file) => !now[file] || now[file] !== play.auditedHashes![file]);
}

/**
 * What audit.json asks for that no person has ruled on for this draft, whoever wrote it: judged by each finding's
 * severity, as Audit's own pass is (engine.ts afterSuccess), and by a verdict that asks for changes and names none.
 */
function openInAudit(f: Factory, play: PlayState): string[] {
  const at: PlayState = { ...play, stage: "audit" };
  const settled = settledIds(f, at);
  const accepted = currentRulings(f, play).accepted.filter((r) => r.stage === "audit");
  const ruled = (x: HumanFinding) => settled.has(x.id) || accepted.some((r) => r.finding === null || r.findingText === x.text);
  // One an earlier `gw accept --fix` left unruled has a refusal of its own (play.unruled).
  const raised = [...buildFixableFindings(f, at), ...humanFindings(f, at).filter((x) => !x.earlier)];
  if (!raised.length && readAudit(f, play).verdict !== "pass") return ["it names no finding"];
  return raised.filter((x) => !ruled(x)).map((x) => oneLine(`${x.id}: ${x.text}`));
}

/** "audit.json, audit.md and build.json" */
export const filesSaid = (files: readonly string[]): string => files.join(", ").replace(/, ([^,]*)$/, " and $1");

export interface AuditProblem {
  /** One line: why Gate B can't be approved on this audit. */
  why: string;
  /** Has the same draft verified and audited again. */
  command: string;
  /** That, as one line to paste. With no build loop left a rejection stops for a person, so it starts the fresh budget too. */
  paste: string;
}

/**
 * Why Gate B can't rest on the audit as it is on disk, or null. Every surface that offers Gate B's approval asks here,
 * and the approval itself refuses on it. A function's route has no Audit.
 */
export function auditProblem(f: Factory, play: PlayState): AuditProblem | null {
  if (play.deliverable !== "workflow") return null;
  // Rulings are on a snapshot. One that isn't this play's own is refused for that, and its way back, through Build, has Audit run again.
  if (readSnapshot(f, play).problem) return null;
  const changed = auditedChanges(f, play);
  let open: string[];
  try {
    open = openInAudit(f, play);
  } catch {
    open = ["it can't be read"];
  }
  const found = [
    ...(changed?.length ? [`${filesSaid(changed)} changed after Audit passed, so nobody checked what ${changed.length === 1 ? "it says" : "they say"} now`] : []),
    ...(open.length ? [`audit.json asks for changes that nobody has ruled on (${open.slice(0, 3).map((x) => (x.length > 200 ? `${x.slice(0, 200)}…` : x)).join("; ")}${open.length > 3 ? `; and ${open.length - 3} more` : ""})`] : []),
    ...(changed ? [] : ["Greenware has no record of audit.json, audit.md and build.json from when Audit passed, so it can't tell whether they changed since"]),
  ];
  if (!found.length) return null;
  const ref = refString(play);
  const command = `gw reject ${ref} --gate B --to verify --comment "verify and audit this draft again: the audit on file no longer counts"`;
  return { why: found.join(", and "), command, paste: noBuildLoopLeft(f, play) ? `${command}; gw retry ${ref} --from verify` : command };
}

/** That, as one sentence with its command. */
export const auditProblemLine = ({ why, paste }: AuditProblem): string => `${why}. To have the draft verified and audited again: ${paste}`;
