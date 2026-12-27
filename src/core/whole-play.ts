/**
 * A play is saved to git whole or not at all (ORCHID-753), so no file there ever says something else than the one here.
 * What stands in the way of that is found here, before anything is committed: a line of .gitignore over one of a play's
 * files, a file with a login, a key, contacts or rows of data in it, and one that is damaged or was changed by hand.
 * It never stops the play, and says which file, why, and what to do about it.
 */
import { existsSync } from "node:fs";
import { join } from "node:path";
import { decided, ignoredBy } from "../cli/git-asked.ts";
import { OLD_LOG, readyToCommit } from "../cli/private-files.ts";
import { SIGNED_RECORDS } from "./artifacts.ts";
import { BUILT_GRAPH } from "./built-graph.ts";
import type { Factory } from "./factory.ts";
import { gateArtifacts } from "./gates.ts";
import { readFactorySecret, unverifiedRecordProblem, verifyRecord } from "./integrity.ts";
import { keptOutOfGit } from "./kept-out.ts";
import { againCommand, writerOf } from "./missing-files.ts";
import { neededFiles } from "./needed-files.ts";
import { lessonsPath } from "./next-time.ts";
import { pipelineFor, stageDef } from "./pipeline.ts";
import { indexPath } from "./play-card.ts";
import { graphIsBroken, graphLoose, graphSaid } from "./play-reps.ts";
import { SAVED_PLAY_FILES, SAVED_PLAY_SAMPLES } from "./play-files.ts";
import { loadPlay, playDir, type PlayRef, refString } from "./play.ts";
import { printable } from "./printable.ts";
import type { SavedFile } from "./record-git.ts";
import { type FactoryGit, SaveProblem } from "./safe-git.ts";
import type { PlayState } from "./schemas.ts";

/** A play that can't be saved whole, so nothing of it is. */
export class HeldBack extends SaveProblem {}

/** Every line of a .gitignore that covers a file a play has or may get. A file that comes and goes would otherwise take its text along to git in another one. */
export function checkIgnores(f: Factory, git: FactoryGit, ref: PlayRef, here: readonly string[]): void {
  const dir = `plays/${refString(ref)}/`;
  const paths = [...new Set([...[...SAVED_PLAY_FILES, ...SAVED_PLAY_SAMPLES].map((x) => dir + x), indexPath(ref), lessonsPath(ref), ...here])];
  const rules = decided(git.root, paths, git.privateDir);
  if (!rules) throw new SaveProblem("git couldn't say which files .gitignore keeps out");
  const lines = new Map<string, string[]>();
  for (const path of paths) {
    if (!ignoredBy(rules, path)) continue;
    const { file, line, pattern } = rules.get(path)!;
    const at = `line ${line} of ${printable(file.startsWith(git.privateDir) ? git.excludeFile : file)} (${printable(pattern)})`;
    lines.set(at, [...(lines.get(at) ?? []), path.startsWith(dir) ? path.slice(dir.length) : path]);
  }
  if (!lines.size) return checkGraph(f, ref);
  // A line gw wrote itself (kept-out.ts) is over one file that is there, and never one a stage needs.
  const listed = keptOutOfGit(playDir(f, ref));
  const names = (files: readonly string[]) => files.length === 1 && listed.includes(files[0]!);
  const unsure = () => { try { return graphIsBroken(f, loadPlay(f, ref)); } catch { return false; } };
  const all = [...lines].map(([at, files]) => `${at} keeps ${files.slice(0, 3).join(", ")}${files.length > 3 ? ` and ${files.length - 3} more` : ""} out of git${names(files) ? ", which gw added because " + (files[0] === BUILT_GRAPH && unsure() ? "it can't tell whether the file names the client's sales reps" : "the file names the client's sales reps") : ""}`);
  const first = [...lines.values()].some(names) ? "take the reps out of the file if git shouldn't have them, " : "";
  throw new HeldBack(`a play is saved whole or not at all, and ${all.slice(0, 3).join("; ")}${all.length > 3 ? `; and ${all.length - 3} more lines` : ""}. To save it, ${first}delete ${all.length === 1 ? "that line" : "those lines"} and run gw save ${refString(ref)}`, `gw save ${refString(ref)}`);
}

/** The record of what was built that names a rep and that no line keeps out: gw couldn't add one, or can't read who the reps are. */
function checkGraph(f: Factory, ref: PlayRef): void {
  if (!existsSync(join(playDir(f, ref), BUILT_GRAPH))) return;
  let play: PlayState;
  try {
    play = loadPlay(f, ref);
  } catch {
    return; // check() names the damaged file
  }
  const loose = graphLoose(f, play);
  if (!loose) return;
  const again = `gw save ${refString(ref)}`;
  throw new HeldBack(`a play is saved whole or not at all, and ${graphSaid(f, ref, loose)}. To save it, ${loose.why && !loose.broken ? "put the client's rep list right" : "make that file one gw can write"} and run ${again}`, again);
}

const isOver = (play: PlayState): boolean => play.status === "done" || play.status === "retired";
/** A play that is on its way has to stop before a stage behind it can run again. */
const stopFirst = (play: PlayState, files: readonly string[]): string =>
  play.status === "ready" || play.status === "running" ? `stop the play (gw stop ${refString(play)} --comment "write ${files.join(" and ")} again") and run ` : "";

/** The same files, once none holds a login, a key, contacts or rows of data, and none is damaged. Throws naming the file that is. */
export function check(f: Factory, files: readonly SavedFile[]): SavedFile[] {
  const { files: ready, refused } = readyToCommit(files);
  const secret = readFactorySecret(f.root)?.toString("hex");
  const signing = secret ? ready.find((x) => x.bytes.includes(secret)) : undefined;
  if (signing) refused.unshift({ path: signing.path, why: "holds this factory's signing secret" });
  const held = refused.map((x) => ({ path: x.path, what: `${printable(x.path)} ${x.why}, and gw doesn't put that in git`, way: wayOut(f, x.path, x.why) }));
  for (const x of files) {
    const what = held.some((y) => y.path === x.path) ? null : damage(f, x);
    if (what) held.push({ path: x.path, what, way: wayOut(f, x.path, null) });
  }
  if (!held.length) return ready;
  const [first, ...rest] = held;
  const more = rest.length ? ` (${rest.length} more: ${rest.slice(0, 3).map((x) => printable(x.path)).join(", ")}${rest.length > 3 ? ", …" : ""})` : "";
  throw new HeldBack(`${first!.what}${more}. ${first!.way}`);
}

const PLAY_FILE = /^plays\/([^/]+)\/([^/]+)\/(.+)$/;
/** Whether gw signs this file of a play. */
const isSigned = (file: string): boolean => (SIGNED_RECORDS as readonly string[]).includes(file) || /^approvals\/[AB]\.json$/.test(file);

/** What is wrong with a play's file itself, or null. A log is never "damaged": a line of it nobody can read goes as it is. */
function damage(f: Factory, { path, bytes }: SavedFile): string | null {
  const file = PLAY_FILE.exec(path)?.[3];
  if (!file?.endsWith(".json")) return null;
  let record: unknown;
  try {
    record = JSON.parse(bytes.toString("utf8"));
  } catch {
    return `${path} is damaged: it can't be read as JSON`;
  }
  return isSigned(file) && !(record && typeof record === "object" && verifyRecord(f.root, record as Record<string, unknown>)) ? unverifiedRecordProblem(f.root, path) : null;
}

/** Files a play can't go on without that core/needed-files.ts doesn't count. */
const RUNS_ON = new Set(["idea.md", "events.jsonl"]);

/**
 * What a person does about a file that isn't let into git. `why` is null for a damaged one. One a gate has read already
 * can't be changed by hand, so the stage that wrote it writes it again.
 */
function wayOut(f: Factory, path: string, why: string | null): string {
  const [, client, id, file] = PLAY_FILE.exec(path) ?? [];
  const byHand = why === null ? "Put the file back as it was" : /in its name$/.test(why) ? "Rename it" : `Take it out of the ${/^isn't plain text|^is too large/.test(why) ? "folder" : "file"}`;
  if (why === OLD_LOG) return "To take that out here too: gw doctor --fix";
  if (!client || !id || !file) return /^(?:index|plays)\/|\/lessons\//.test(path) ? byHand : `${byHand}, or add the file to .gitignore`;
  const ref = { client, id };
  let play: PlayState;
  try {
    play = loadPlay(f, ref);
  } catch {
    return byHand; // said without what the play knows
  }
  const over = isOver(play);
  const signed = isSigned(file);
  if (!signed && !RUNS_ON.has(file) && !neededFiles(play.deliverable).has(file)) return byHand;
  const order = pipelineFor(play.deliverable);
  const at = order.findIndex((s) => s.id === play.stage);
  // The report is checked against its hash from Verify on, the plan's files from Gate A's approval on.
  const stop = stopFirst(play, [file]);
  const said = `write ${file} again${why === null ? "" : " without names, addresses, phone numbers and keys"}`;
  const approval = /^approvals\/([AB])\.json$/.exec(file)?.[1] ?? (file === "setup.json" ? "A" : file === "next-time.json" ? "B" : null);
  if (approval && !over) return `This file is the record of Gate ${approval}'s approval, so changing it by hand would undo that. Approve the gate again${why === null ? "" : ", without them in your words"}: ${stop}${againCommand(play, approval === "B" ? "build" : order.some((s) => s.id === "plan") ? "plan" : "spec", said)}`;
  const writer = writerOf(play.deliverable, file);
  const gate = (["A", "B"] as const).find((g) => gateArtifacts(play.deliverable, g).some((y) => y.replace(/\?$/, "") === file));
  const read = gate && (gate === "B" || at > order.findIndex((s) => s.gate === "A"));
  if ((read || signed) && writer && !over) return `${read ? `Gate ${gate} covers this file` : "Greenware signs this file"}, so changing it by hand would stop the play. Have ${stageDef(writer, play.deliverable).title} write it again: ${stop}${againCommand(play, writer, said)}`;
  return signed && why !== null ? "Greenware signs this file, so changing it by hand would break it: this play stays out of git" : byHand;
}
