/**
 * A play's files that should be here and aren't (ORCHID-753). On a second computer, one that has the play through git,
 * a file is missing when .gitignore keeps it out there. A gate is bound to its files and later stages read them, so the
 * play stops with that as the reason and a command that has the file written again; nothing ever goes on without it.
 *
 * Which files a play has made is in its signed state (`made`), because some are optional: that a golive.md is gone can't
 * be told from the folder.
 */
import { existsSync, mkdirSync, readFileSync, renameSync } from "node:fs";
import { basename, join } from "node:path";
import { type Factory, PACKAGE_ROOT } from "./factory.ts";
import { gateArtifacts } from "./gates.ts";
import { pipelineFor, stageDef } from "./pipeline.ts";
import { appendEvent, playDir, refString } from "./play.ts";
import type { Deliverable, PlayState, StageId } from "./schemas.ts";

/** The record of what Build made and of what went live: without the first Build makes a second workflow. */
const RECORDS = ["build.json", "published.json"];
const bound = (kind: Deliverable, gate: "A" | "B") => gateArtifacts(kind, gate).map((x) => x.replace(/\?$/, ""));
const tracked = (kind: Deliverable): string[] => [...new Set([...bound(kind, "A"), ...bound(kind, "B"), ...RECORDS, "setup.json", ...pipelineFor(kind).flatMap((s) => s.outputs)])];
const orderOf = (kind: Deliverable): StageId[] => pipelineFor(kind).map((s) => s.id);

/** The stage that writes a file, in this kind of play. */
export function writerOf(kind: Deliverable, file: string): StageId | null {
  if (file === "snapshot.json") return "build"; // the engine, from the draft Build made
  if (file === "golive.md") return "plan";
  if (file === "setup.json") return kind === "workflow" ? "plan" : null; // the engine, when a person approves what Plan wrote
  if (file === "segment-count.json" || file === "search-size.json") return "spec";
  return pipelineFor(kind).find((s) => s.outputs.includes(file))?.id ?? null;
}

/** The one file no stage has to write: a play from before `made` that hasn't got it may never have had it. */
const MAYBE = "golive.md";

/** What the play has made. For a play from before `made`: what its finished stages always write. */
const madeSoFar = (play: PlayState): string[] =>
  play.made ?? tracked(play.deliverable).filter((x) => x !== MAYBE && play.attempts.some((a) => a.stage === writerOf(play.deliverable, x) && a.outcome === "success"));

/** `made`, once the stage the play is at has finished. A file an earlier stage made stays in it, also when it is gone. */
export function madeNow(f: Factory, play: PlayState): string[] {
  const here = (x: string) => existsSync(join(playDir(f, play), x));
  const had = madeSoFar(play);
  return tracked(play.deliverable).filter((x) => here(x) || (had.includes(x) && writerOf(play.deliverable, x) !== play.stage));
}

/** Whether a file is there and damaged: it can't be read as JSON, so it is no more use than one that isn't there. Never said of the records of what is in Clay. */
function isDamaged(f: Factory, play: PlayState, file: string): boolean {
  const path = join(playDir(f, play), file);
  if (!file.endsWith(".json") || RECORDS.includes(file) || !existsSync(path)) return false;
  try {
    return JSON.parse(readFileSync(path, "utf8")) === undefined;
  } catch {
    return true;
  }
}

/** Damaged files make way for the stage that writes them again, which would stop on one. What they held stays on this computer. */
function setDamagedAside(f: Factory, play: PlayState): void {
  const dir = playDir(f, play);
  for (const file of tracked(play.deliverable).filter((x) => isDamaged(f, play, x))) {
    const kept = join(".greenware", "damaged", `${Date.now()}-${basename(file)}`);
    mkdirSync(join(dir, ".greenware", "damaged"), { recursive: true });
    renameSync(join(dir, file), join(dir, kept));
    appendEvent(f, play, "note", { message: `${file} is damaged (it can't be read as JSON), so it is written again. What it held is in ${kept}` });
  }
}

/** `made` for a play that goes back to a stage: what is gone and gets written again from there isn't missing any more. */
export function madeBefore(f: Factory, play: PlayState, back: StageId): string[] {
  setDamagedAside(f, play);
  const order = orderOf(play.deliverable);
  return madeSoFar(play).filter((x) => existsSync(join(playDir(f, play), x)) || order.indexOf(writerOf(play.deliverable, x) ?? back) < order.indexOf(back));
}

export interface Missing {
  files: string[];
  /** The earliest stage that writes one of them. */
  to: StageId;
  /** Has them written again, from where the play is now. Null when only the file itself helps. */
  command: string | null;
  message: string;
}

/** The files the play needs at its stage and doesn't have; null when it has them all. */
export function missingFiles(f: Factory, play: PlayState): Missing | null {
  if (play.status === "done" || play.status === "retired") return null;
  const kind = play.deliverable;
  const order = orderOf(kind);
  const at = order.indexOf(play.stage);
  const stops = new Set([...bound(kind, "A"), ...bound(kind, "B"), ...RECORDS, "setup.json"]);
  const due = (x: string) => {
    // Build goes on with the workflow its own earlier record names, and answers need their questions.
    if (x === "build.json" && play.stage === "build") return true;
    if (x === "questions.json" && play.stage === "clarify") return play.status === "waiting_human";
    if (x === "setup.json" && at <= order.indexOf("gate_a")) return false;
    // What only the stages before Gate A read stops the play there; past it, the approved files say all of it.
    return order.indexOf(writerOf(kind, x)!) < at && (stops.has(x) || at < order.indexOf("gate_a"));
  };
  // A stage that stopped for a person wrote what it asks about, though it counts as finished only once they have said.
  const last = play.attempts.at(-1);
  const asks = play.stage === "clarify" && play.status === "waiting_human" && play.attempts.some((a) => a.stage === "clarify" && a.outcome === "needs_clarification") ? "questions.json"
    : play.status === "manual" && last?.stage === play.stage && last.outcome === "success" ? { verify: "verification.json", audit: "audit.json" }[play.stage as string] : undefined;
  const files = [...new Set([...madeSoFar(play), ...(asks ? [asks] : [])])].filter((x) => writerOf(kind, x) && (x === asks || due(x)) && (!existsSync(join(playDir(f, play), x)) || isDamaged(f, play, x)));
  if (!files.length) return null;
  const to = order[Math.min(...files.map((x) => order.indexOf(writerOf(kind, x)!)))]!;
  const command = to === "publish" ? null : againCommand(play, to, `write ${files.join(" and ")} again, because ${files.some((x) => isDamaged(f, play, x)) ? `${files.length === 1 ? "it is" : "they are"} damaged or missing` : `this computer doesn't have ${files.length === 1 ? "it" : "them"}`}`);
  const it = files.length === 1 ? "it" : "them";
  const damaged = files.filter((x) => isDamaged(f, play, x));
  const gone = files.filter((x) => !damaged.includes(x));
  const are = (x: string[]) => (x.length === 1 ? "is" : "are");
  const says = [
    ...(gone.length ? [`${gone.join(", ")} ${are(gone)} missing from plays/${refString(play)}/`] : []),
    ...(damaged.length ? [`${damaged.join(", ")} in plays/${refString(play)}/ ${are(damaged)} damaged (not readable as JSON)`] : []),
  ].join(" and ");
  const second = files.includes("build.json") ? ` build.json says which workflow in Clay this play made${play.testedDraft ? ` (${play.testedDraft.workflowId})` : ""}: without it Build makes a second one, and the first is yours to delete there.` : "";
  const copy = `copy ${it} into plays/${refString(play)}/ from the computer that has ${it}`;
  return {
    files, to, command,
    message: `${says}, so nothing goes on without ${it}. ${gone.length ? `Another computer may keep ${gone.length === 1 ? "it" : "them"} out of git with .gitignore. ` : ""}${command ? `Either ${copy}, or ${files.join() === "setup.json" ? "go back to Plan and approve Gate A again" : `have ${stageDef(to, kind).title} write ${it} again`}: ${command}` : `Only ${it === "it" ? "that file" : "those files"} will do: ${copy}, then: gw retry ${refString(play)}`}.${second}`,
  };
}

/**
 * What a gate says of a file that gw can't know about: the play is from before `made`, and golive.md isn't there. Null
 * when there is nothing to say. Not a refusal: most plays have none, because what was tested goes live as it is.
 */
export function maybeMissing(f: Factory, play: PlayState): string | null {
  const planned = play.attempts.some((a) => a.stage === "plan" && a.outcome === "success");
  if (play.deliverable !== "workflow" || play.made || !planned || existsSync(join(playDir(f, play), MAYBE))) return null;
  return `${MAYBE} (the changes Publish makes just before going live) isn't in plays/${refString(play)}/. An earlier gw planned this play and kept no list of its files, so gw can't tell whether it had one. If another computer has it, copy it here first`;
}

/** Files the stage about to run is told to read, that an earlier one made and that aren't here, though the play goes on without them. */
export function readWithout(f: Factory, play: PlayState): string[] {
  const def = stageDef(play.stage, play.deliverable);
  if (!def.prompt || missingFiles(f, play)) return [];
  const prompt = readFileSync(join(PACKAGE_ROOT, "prompts", "stages", def.prompt), "utf8");
  const order = orderOf(play.deliverable);
  return madeSoFar(play).filter((x) => prompt.includes(`\`${x}\``) && order.indexOf(writerOf(play.deliverable, x) ?? play.stage) < order.indexOf(play.stage) && !existsSync(join(playDir(f, play), x)));
}

/**
 * The command that sends a play back to `to` from where it stands, so that stage writes its files again. A gate the play
 * passed is reopened; from a gate it waits at, the rejection finds the way to an earlier stage itself.
 */
export function againCommand(play: PlayState, to: StageId, comment: string): string {
  const ref = refString(play);
  const order = orderOf(play.deliverable);
  const [at, target] = [order.indexOf(play.stage), order.indexOf(to)];
  const said = ` --comment "${comment}"`;
  const past = (g: StageId) => order.includes(g) && at > order.indexOf(g);
  if (play.status === "gate" && play.stage === "gate_a") return `gw reject ${ref} --gate A --to ${to}${said}`;
  if (play.status === "gate") return `gw reject ${ref} --gate B${play.deliverable === "workflow" ? ` --to ${target <= order.indexOf("plan") ? "plan" : to === "build" ? "build" : "verify"}` : ""}${said}`;
  if (past("gate_b")) return `gw reopen ${ref} --gate ${target < order.indexOf("gate_a") ? "A" : "B"}${said}`;
  return past("gate_a") && target < order.indexOf("gate_a") ? `gw reopen ${ref} --gate A${said}` : `gw retry ${ref} --from ${to}`;
}
