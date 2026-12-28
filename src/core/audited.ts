import { lstatSync } from "node:fs";
import { join } from "node:path";
import { settledIds } from "./blocked-build.ts";
import { buildFixableFindings, type HumanFinding, humanFindings, noBuildLoopLeft, readAudit } from "./checks.ts";
import type { Factory } from "./factory.ts";
import { readFile, sha256 } from "./fsutil.ts";
import { buildsFunction } from "./pipeline.ts";
import { oneLine } from "./reasons.ts";
import { type PlayRef, playDir, refString } from "./play.ts";
import { currentRulings } from "./rulings.ts";
import { AuditRecord, BuildRecord, type PlayState } from "./schemas.ts";
import { functionEvidenceHash, readSnapshot } from "./snapshot.ts";

/** What Audit read and wrote, and Gate B rests on. Gate B's own hash doesn't hold build.json for a workflow. */
const AUDITED = ["audit.json", "audit.md", "build.json"] as const;
/** What Audit reads that no signature covers, and none of it is Audit's to write. */
const AUDIT_READS = ["build.json", "verification.json", "verification.md"] as const;
/** The rest of what Gate B's review holds. */
const REVIEWED = ["verification.json", "verification.md", "snapshot.json"] as const;
/** What a function's tests were signed with (functionEvidenceHash). */
const FUNCTION_TESTED = ["build.json", "verification.json", "verification.md"] as const;
/** Only Build writes these: with one of them gone, no Verify or Audit gets the play on. */
const BUILDS = new Set(["build.json", "snapshot.json"]);

/** A file's text, or why there is none. Anything but an ordinary file can't be read, and is never opened to wait on. */
function textOf(f: Factory, ref: PlayRef, file: string): { text: string } | { how: "missing" | "unreadable" } {
  const path = join(playDir(f, ref), file);
  try {
    return { text: readFile(path) };
  } catch {
    return { how: lstatSync(path, { throwIfNoEntry: false }) ? "unreadable" : "missing" };
  }
}

function hashes(f: Factory, ref: PlayRef, files: readonly string[]): Record<string, string> {
  return Object.fromEntries(files.flatMap((file) => {
    const got = textOf(f, ref, file);
    return "text" in got ? [[file, sha256([got.text])]] : [];
  }));
}

/** Each audited file's own hash as it is on disk now, so a refusal can name the one that changed. A file that can't be read has none. */
export const auditedHashes = (f: Factory, ref: PlayRef): Record<string, string> => hashes(f, ref, AUDITED);

/** The same for what Audit goes by, taken when it starts. */
export const auditReads = (f: Factory, ref: PlayRef): Record<string, string> => hashes(f, ref, AUDIT_READS);

/** The files that aren't as they were when this Audit started: what it says may not be about them. */
export function changedDuringAudit(f: Factory, ref: PlayRef, before: Record<string, string>): string[] {
  const now = auditReads(f, ref);
  return AUDIT_READS.filter((file) => now[file] !== before[file]);
}

interface Off {
  file: string;
  how: "missing" | "unreadable" | "changed";
}

function parses(file: string, text: string): boolean {
  const schema = file === "build.json" ? BuildRecord : file === "audit.json" ? AuditRecord : null;
  if (!schema) return true;
  try {
    return schema.safeParse(JSON.parse(text)).success;
  } catch {
    return false;
  }
}

/** The audited files that are gone, can't be read, or (with a record of them) aren't as they were when Audit passed. */
function auditedOff(f: Factory, play: PlayState): Off[] {
  const record = play.auditedHashes;
  return AUDITED.flatMap((file): Off[] => {
    const got = textOf(f, play, file);
    if ("how" in got) return [{ file, how: got.how }];
    if (record && record[file] === sha256([got.text])) return [];
    return parses(file, got.text) ? (record ? [{ file, how: "changed" }] : []) : [{ file, how: "unreadable" }];
  });
}

/** "audit.json, audit.md and build.json" */
export const filesSaid = (files: readonly string[]): string => files.join(", ").replace(/, ([^,]*)$/, " and $1");

/** Each of them in words: "build.json is missing, and audit.md changed after Audit passed, …". */
function offSaid(off: readonly Off[], changed: (files: string, one: boolean) => string): string[] {
  const named = (how: Off["how"]) => off.filter((x) => x.how === how).map((x) => x.file);
  const [missing, unreadable, moved] = [named("missing"), named("unreadable"), named("changed")];
  return [
    ...(missing.length ? [`${filesSaid(missing)} ${missing.length === 1 ? "is" : "are"} missing`] : []),
    ...(unreadable.length ? [`${filesSaid(unreadable)} can't be read`] : []),
    ...(moved.length ? [changed(filesSaid(moved), moved.length === 1)] : []),
  ];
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

export interface AuditProblem {
  /** One line: why Gate B can't be approved on this audit. */
  why: string;
  /** Where the draft is checked again from: Build when a file only Build writes is gone. */
  to: "build" | "verify";
  /** What the command does, before it: "To have the draft verified and audited again". */
  again: string;
  /** Has the same draft checked again. */
  command: string;
  /** That, as one line to paste. With no build loop left a rejection stops for a person, so it starts the fresh budget too. */
  paste: string;
}

/**
 * A function's Gate B rests on its build record and its Verify report, which the engine signed as one when the tests
 * passed. Publish refuses any other, so an approval of one is never taken.
 */
function functionProblem(f: Factory, play: PlayState): AuditProblem | null {
  const { snap, problem } = readSnapshot(f, play);
  if (problem) return null; // refused for that, with its way back
  const lost = [...FUNCTION_TESTED, "snapshot.json"].flatMap((file): Off[] => {
    const got = textOf(f, play, file);
    return "how" in got ? [{ file, how: got.how }] : [];
  });
  const tested = snap?.functionTarget?.tested;
  const why = lost.length ? offSaid(lost, () => "").join(", and ")
    : !snap || !tested ? "Greenware has no record of the tests this function passed"
    : tested.artifactsHash !== functionEvidenceHash(playDir(f, play)) ? `${filesSaid(FUNCTION_TESTED).replace(" and ", " or ")} changed after Verify tested the function, so nobody tested what they say now`
    : null;
  if (!why) return null;
  const ref = refString(play);
  const command = `gw reject ${ref} --gate B --comment "record the build again for the draft as it is, change nothing in the draft, and run the tests again"`;
  return { why, to: "build", again: "To have Build record the draft again, and Verify test it again", command, paste: noBuildLoopLeft(f, play) ? `${command}; gw retry ${ref} --from build` : command };
}

/**
 * Why Gate B can't rest on the audit, and the files beside it, as they are on disk, or null. Every surface that offers
 * Gate B's approval asks here, and the approval itself refuses on it. A function's route has no Audit: its tests are asked.
 */
export function auditProblem(f: Factory, play: PlayState): AuditProblem | null {
  if (buildsFunction(play.deliverable)) return functionProblem(f, play);
  if (play.deliverable !== "workflow") return null;
  // Rulings are on a snapshot. One that isn't this play's own is refused for that, and its way back, through Build, has Audit run again.
  if (readSnapshot(f, play).problem) return null;
  const off = auditedOff(f, play);
  const lost = REVIEWED.flatMap((file): Off[] => {
    const got = textOf(f, play, file);
    return "how" in got ? [{ file, how: got.how }] : [];
  });
  let open: string[] = [];
  // What can't be read asks for nothing, and without the snapshot nobody can tell which draft a ruling was on.
  if (![...off, ...lost].some((x) => x.how !== "changed" && (x.file === "audit.json" || x.file === "snapshot.json"))) {
    try {
      open = openInAudit(f, play);
    } catch {
      open = ["it can't be read"];
    }
  }
  const found = [
    ...offSaid([...off, ...lost], (files, one) => `${files} changed after Audit passed, so nobody checked what ${one ? "it says" : "they say"} now`),
    ...(open.length ? [`audit.json asks for changes that nobody has ruled on (${open.slice(0, 3).map((x) => (x.length > 200 ? `${x.slice(0, 200)}…` : x)).join("; ")}${open.length > 3 ? `; and ${open.length - 3} more` : ""})`] : []),
    ...(play.auditedHashes || off.length === AUDITED.length ? [] : ["Greenware has no record of audit.json, audit.md and build.json from when Audit passed, so it can't tell whether they changed since"]),
  ];
  if (!found.length) return null;
  const ref = refString(play);
  const byBuild = [...off, ...lost].filter((x) => x.how !== "changed" && BUILDS.has(x.file)).map((x) => x.file);
  const to = byBuild.length ? "build" : "verify";
  const comment = byBuild.length
    ? `write ${filesSaid(byBuild)} again for the draft as it is, change nothing in the draft, and run the tests again`
    : "verify and audit this draft again: the audit on file no longer counts";
  const command = `gw reject ${ref} --gate B --to ${to} --comment "${comment}"`;
  const again = `To have ${byBuild.length ? `Build write ${filesSaid(byBuild)} again, and ` : ""}the draft verified and audited again`;
  return { why: found.join(", and "), to, again, command, paste: noBuildLoopLeft(f, play) ? `${command}; gw retry ${ref} --from ${to}` : command };
}

/** That, as one sentence with its command. */
export const auditProblemLine = ({ why, again, paste }: AuditProblem): string => `${why}. ${again}: ${paste}`;

/** Why neither Verify nor Audit can work on this play: only Build writes build.json. Null when it is there to read. */
export function buildFileGone(f: Factory, play: PlayState): { why: string; command: string } | null {
  if (play.deliverable !== "workflow") return null;
  const got = textOf(f, play, "build.json");
  if ("text" in got && parses("build.json", got.text)) return null;
  const how = "how" in got ? got.how : "unreadable";
  return { why: `build.json ${how === "missing" ? "is missing" : "can't be read"}, and only Build writes it`, command: `gw retry ${refString(play)} --from build` };
}

/** That, as a stop of the play: what it says and the one command that gets it on. */
export const buildFileStop = (gone: { why: string; command: string }): string => `${gone.why}. To have Build write it again, and Verify and Audit run after it: ${gone.command}`;

/**
 * A play stopped at Audit, or before it, whose files are no longer what Audit left: no ruling or other step gets it on,
 * only this command. Null for any other stop.
 */
export function auditAgain(f: Factory, play: PlayState): { why: string; command: string } | null {
  if (play.deliverable !== "workflow" || (play.status !== "manual" && play.status !== "blocked")) return null;
  const gone = play.stage === "audit" || (play.stage === "verify" && play.status === "blocked") ? buildFileGone(f, play) : null;
  if (gone) return gone;
  // Only a result that passed its checks is one a person can rule on; without one, Audit runs again anyway.
  if (play.stage !== "audit" || play.attempts.filter((a) => a.stage === "audit").at(-1)?.outcome !== "success") return null;
  const off = auditedOff(f, play);
  if (!off.length) return null;
  return { why: `${offSaid(off, (files) => `${files} changed after Audit ran`).join(", and ")}, so a ruling now could be on something Audit never said`, command: `gw retry ${refString(play)}` };
}
