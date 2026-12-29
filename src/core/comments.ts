/**
 * The comments gw prints after a command (`next: gw retry acme/la-01   # resumes a stopped play`), in one list that the
 * printer and the parser both read. An interactive zsh hands a pasted `# …` to gw as arguments, and so does an agent
 * that runs gw without a shell. gw drops those words only when they are exactly a comment it prints with that command;
 * anything else is a person's, and dropping it would lose what they said ("# but only after Dana signs off").
 *
 * To print a new comment, add it here under its command: a comment that isn't listed is left off the line, and so is one
 * with anything but letters, digits and `, . : - /` in it.
 */

/** Commands that only show things: whatever follows a `#` changes nothing, so it is dropped. */
const READS: ReadonlySet<string> = new Set([
  "status", "show", "validate", "questions", "logs", "wait", "board", "models", "blueprints", "blueprint show", "bench list", "version", "help", "doctor", "inbox",
  "client status", "client sheet", "client list", "client decisions", "client callers", "client audience list", "skills status", "herdr doctor",
]);

/** `gw doctor` ends with the first fix and one of these, whichever command that fix is. */
const DOCTOR = ["then the other fixes above", "then the other checks above"];
/** `gw start` ends with the step it stopped at. */
const START = "or run gw start again";

/**
 * Every comment gw prints with a command that does something, under that command with its flags: "approve Gate B" says
 * nothing about a command for Gate A. `client status` adds the name of the step (`domain`). A command that decides or
 * keeps a person's words (idea, answer, client decide, client standard, approve, reject, reopen, accept) has none, so a #
 * there is always the person's.
 */
const COMMENTS: Readonly<Record<string, readonly string[]>> = {
  "doctor --fix": [
    ...DOCTOR,
    "marks the factory folder trusted",
    "collects it again from Clay",
    "the next stage run also removes them",
    "installs the pinned Clay CLI",
    "installs the pinned Clay CLI, then run gw start again",
    "adds the missing lines at the end, with the other fixes gw doctor lists",
    "adds the missing lines at the end and takes the private data out of those event logs, with the other fixes gw doctor lists",
    "takes the private data out of those event logs, then commit them",
    "finishes the Clay setup",
  ],
  start: ["in your own terminal", "sets up the rest", "set up your own factory and first client"],
  init: [...DOCTOR, "in the folder that will hold your clients and plays"],
  update: [...DOCTOR, "the newest release", "reinstalls Greenware"],
  "skills link": [...DOCTOR, "after you move or rename what is there"],
  "herdr setup --chrome": ["to add them later"],
  "herdr setup --toasts": ["to add them later"],
  "herdr setup --chrome --toasts": ["to add them later"],
  "herdr open": ["its Herdr tab runs it", "starts it: nothing is running it", "goes on in a new tab: its window is paused", "its agent needs you"],

  pause: ["once that is fixed", "stops what starts it"],
  "pause --also": ["also stops what is named above"],
  resume: ["when it should run again", "still paused: starts it again"],

  "client add --domain": [...DOCTOR, START, "or gw start", "or gw start for a guided setup", "add a client first", "then gw client login"],
  "client login": [...DOCTOR, START, "signs in to its Clay workspace and pins it", "the checklist is in gw client status", "clay workspace", "its Clay login expired: sign in again first"],
  "client research": [...DOCTOR, START, "proposes them again", "once Claude Code is installed", "client context", "research brief", "workspace facts", "function shortlist", "standards"],
  "client research --domain": [START, "domain"],
  "client research --accept-proposal": [START, "client context", "field map"],
  "client refresh": [...DOCTOR, START, "collect audiences, filters and counts", "re-read audiences and counts", "workspace facts"],
  "client functions": [START, "function shortlist"],
  "client functions --accept-proposal": [START, "function shortlist"],
  "client standards --accept": [START, "every play follows them from then on", "after reviewing the proposal", "standards"],
  "client icp": ["who the client sells to is a question for you: answer it there"],
  "client suppression --csv": [START, "suppression lists", "save the suppression list it needs"],
  "client reps --accept --expect": ["save the names Clay gave, as active"],
  "client gold --audience": [START, "holdouts"],
  "client gold --csv": [START, "holdouts"],
  "client precedent --forget": DOCTOR,
  "client reps --accept": ["confirm the names Clay gave"],
  "client reps --rep": ["or: left, Riley Novak takes over"],
  "client audience forget": ["drop a recipe no play should reuse"],
  check: ["find calls from plays published before Greenware recorded them", "after a re-publish: each caller whose function changed since Gate B", "part of it may be running", "still paused, but something live can start it", "reads in Clay what runs now"],
  "bench run": ["replay it on the twin"],
  "blueprint promote --accept": ["in your own terminal"],
  "blueprint promote --accept --as": ["in your own terminal"],

  "run --detach": ["starts it in the background"],
  retry: ["after your to-do is done", "after signing in with gw client login", "after fixing the cause", "recovers the run", "resumes a stopped play"],
  "retry --from": ["after fixing the cause"],
  "todo done --value": ["when it is done, with its value"],
};

/** `gw run acme/la-01 --detach` → `run --detach`: the longest name either list has, then the flags. */
function keyOf(words: readonly string[]): { name: string; key: string } | null {
  const flags = [...new Set(words.filter((w) => w.startsWith("--")).map((w) => w.split("=")[0]!))].sort();
  for (let n = Math.min(3, words.length); n > 0; n--) {
    const name = words.slice(0, n).join(" ");
    const key = [name, ...flags].join(" ");
    if (READS.has(name) || Object.hasOwn(COMMENTS, key)) return { name, key };
  }
  return null;
}

/** Whether a command, as its words after `gw`, changes and keeps nothing. */
export function onlyShows(words: readonly string[]): boolean {
  const name = keyOf(words)?.name;
  if (!name || !READS.has(name)) return false;
  if (name === "doctor") return !words.includes("--fix");
  if (name === "questions") return !words.some((w) => /^--asking(=|$)/.test(w));
  return name !== "inbox" || !words.some((w) => w === "ack" || w === "snooze");
}

/** Whether `comment` is exactly one gw prints with this command and these flags (its words after `gw`). */
export function isOwnComment(words: readonly string[], comment: string): boolean {
  const key = keyOf(words)?.key;
  return key !== undefined && Object.hasOwn(COMMENTS, key) && COMMENTS[key]!.includes(comment);
}

/** Every listed comment, for the test that pastes each one back. */
export const ownComments = (): [command: string, comment: string][] => Object.entries(COMMENTS).flatMap(([c, all]) => all.map((x): [string, string] => [c, x]));

/** A command with what gw says about it, when that pastes back; the command alone when it wouldn't. A line in words, or another program's command, keeps its comment. */
export function commented(command: string, comment: string | undefined): string {
  return comment && canFollow(command, comment) ? `${command}   # ${comment}` : command;
}

/** Characters no shell reads as its own: an apostrophe in a comment leaves zsh waiting for the rest of a quote. */
const PLAIN = /^[A-Za-z0-9][A-Za-z0-9 ,.:/-]*$/;

export function canFollow(line: string, comment: string): boolean {
  const command = line.split("→ ").at(-1)!; // `next: <reason> → gw approve …`
  if (!command.startsWith("gw ")) return true;
  const words = command.slice(3).trim().split(/\s+/);
  return PLAIN.test(comment) && (onlyShows(words) || isOwnComment(words, comment));
}
