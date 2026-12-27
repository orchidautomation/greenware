/** `gw save` (ORCHID-753): where plays are saved, choosing it, and saving by hand. The rules live in src/core/record-git.ts and save-choice.ts. */
import { basename } from "node:path";
import { type Factory, FactoryError, loadFactory } from "../core/factory.ts";
import { type PlayRef, playDirs, refString } from "../core/play.ts";
import { printable } from "../core/printable.ts";
import { refuseInStage } from "../core/questions.ts";
import { answeredOffer, currentSaves, leftLine, mayHoldKeyLine, newlyMayHoldKey, newlyStaying, newlyStillThere, offerAnswered, onlyThereLine, type Differs, readSave, readSent, type SaveRecord, saveLine, saveNow, savedMayHoldKey, saveSettings, shownBefore, stillThereOnce, unsureLine } from "../core/record-git.ts";
import { chooseComputer, chooseGitHub, githubLogin, NoSuchRepository, NotAgreed, originOf, parseRepository, saveAll, saveFactoryFiles, type Sending, sendingLines } from "../core/save-choice.ts";
import { differences } from "../core/send-save.ts";
import { UsageError } from "./args.ts";
import type { Io } from "./drive.ts";
import { dim, green, nextLine, wrap, yellow } from "./format.ts";
import { yesOr } from "./yes.ts";

export interface SaveFlags {
  play?: PlayRef;
  to?: string;
  repo?: string;
  create: boolean;
  confirm: boolean;
  all: boolean;
  files: boolean;
  useMine?: boolean;
  full?: boolean;
}

const shown = (repository: string) => repository.replace(/^github\.com\//, "");
const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

function repositoryArg(typed: string): string {
  const r = parseRepository(typed);
  if (!r) throw new UsageError(`--repo takes a GitHub repository as <owner/name>, not "${printable(typed)}"`);
  return r;
}

export async function cmdSave(f: Factory, io: Io, o: SaveFlags): Promise<number> {
  const code = await save(f, io, o);
  if (io.json) return code;
  const now = currentSaves(f);
  for (const l of newlyStillThere(now)) io.print(yellow(`! ${l}`));
  for (const l of savedMayHoldKey(now)) io.print(yellow(`! ${l}`));
  for (const l of newlyStaying(now)) io.print(dim(`· ${l}`));
  return code;
}

async function save(f: Factory, io: Io, o: SaveFlags): Promise<number> {
  refuseInStage("Saving plays");
  const asked = [o.play && "a play", o.to !== undefined && "--to", o.all && "--all", o.files && "--files"].filter(Boolean);
  if (asked.length > 1) throw new UsageError(`gw save does one thing at a time, not ${asked.join(" and ")} together`);
  if (o.useMine && !o.play && !o.files) throw new UsageError("--use-mine goes with a play or --files: gw save <client>/<play> --use-mine");
  if (o.full && !o.useMine) throw new UsageError("--full goes with --use-mine: gw save <client>/<play> --use-mine --full");
  if ((o.repo !== undefined || o.create || (o.confirm && !o.useMine)) && o.to !== "github") throw new UsageError(`${o.repo !== undefined ? "--repo" : o.create ? "--create" : "--confirm"} goes with --to github: gw save --to github --repo <owner/name>`);
  const say = (line: string) => io.json || io.print(`${green("✓")} ${line}`);
  if (o.to !== undefined) return choose(f, io, o, say);
  if (o.useMine) return useThisComputers(f, io, o, say);
  if (o.play) {
    const r = saveNow(f, o.play);
    if (io.json) io.emit({ command: "save", ok: !r.problem, saved: r });
    else printSave(io, r);
    return r.problem ? 1 : 0;
  }
  if (o.all) return many(f, io, saveAll(f), "save --all");
  if (o.files) {
    const r = saveFactoryFiles(f);
    if (io.json) io.emit({ command: "save --files", ok: true, ...r, ...(r.mayHoldKey ? { mayHoldKey: Object.keys(r.mayHoldKey) } : {}) });
    else if (r.unchanged) say("The factory's own files are in git as they are now");
    else say(`Saved the factory's settings and client files: ${r.pullRequest ? `pull request ${r.pullRequest.url}` : `git branch ${r.branch} on this computer`}`);
    if (!io.json) sayKeys(f, io, r.mayHoldKey);
    if (!io.json && r.unsure) io.print(yellow(`! ${unsureLine(r.unsure)}`));
    const still = io.json ? null : stillThereOnce(currentSaves(f), { to: "github", branch: r.branch, stillThere: r.stillThere }, "the factory's files");
    if (still) io.print(yellow(`! ${still}`));
    if (!io.json && r.onlyThere) io.print(yellow(`! ${onlyThereLine(r.onlyThere)}`));
    if (!io.json && r.left.length) {
      io.print(yellow(`! But ${leftLine(r.left)}`));
      io.print(nextLine("gw save --files --use-mine"));
    }
    return 0;
  }
  return show(f, io);
}

/** The factory's own files among what was saved that may hold a key, each named once per value. */
function sayKeys(f: Factory, io: Io, held: Record<string, string[]> = {}): void {
  const files = newlyMayHoldKey(currentSaves(f), held);
  if (files.length) io.print(yellow(`! ${mayHoldKeyLine(files)}`));
}

async function askTty(question: string): Promise<boolean> {
  const { ttyAsker } = await import("./tty.ts");
  const asker = ttyAsker();
  try {
    return yesOr(await asker.question(question), false);
  } finally {
    asker.close();
  }
}

/** How many lines of a file's difference are printed without --full. */
const MOST = 200;

/**
 * Puts this computer's version of files someone changed on GitHub there, once the person has seen how they differ. A yes
 * is for what was shown: when either side changes after that, they are shown it again.
 */
async function useThisComputers(f: Factory, io: Io, o: SaveFlags, say: (l: string) => void): Promise<number> {
  const what = o.play ? refString(o.play) : "--files";
  const command = `gw save ${what} --use-mine`;
  // Everything else is saved first, so what is left is how things are now.
  const save = (over?: Record<string, Differs>) => {
    // Said here: the record of this save is written over by the next.
    const note = (files?: string[]) => files && !io.json && io.print(yellow(`! ${unsureLine(files)}`));
    if (!o.play) {
      const r = saveFactoryFiles(f, over);
      note(r.unsure);
      if (!io.json) sayKeys(f, io, r.mayHoldKey);
      return { save: null, differs: r.differs ?? {} };
    }
    const r = saveNow(f, o.play, over);
    if (!over) note(r.unsure);
    return { save: r, differs: (!r.problem && readSent(currentSaves(f), o.play, r.repository)?.differs) || {} };
  };
  let now = save();
  if (now.save?.problem) {
    if (io.json) io.emit({ command, ok: false, saved: now.save });
    else printSave(io, now.save);
    return 1;
  }
  if (!Object.keys(now.differs).length) {
    if (io.json) io.emit({ command, ok: true, replaced: [] });
    else say("GitHub has nothing of it that someone changed, so there is nothing to replace");
    return 0;
  }
  const replaced = new Set<string>();
  for (let again = false; ; again = true) {
    const files = Object.keys(now.differs);
    const shown = differences(f, now.differs, o.full ? Infinity : MOST);
    const same = shownBefore(f, what, now.differs);
    if (!io.json) {
      if (again) io.print(yellow(`! ${files.map((x) => printable(x)).join(", ")} changed after it was shown, so that wasn't replaced. As it is now:`));
      for (const x of shown) {
        io.print(`${printable(x.file)}  (- on GitHub, + on this computer)`);
        for (const l of x.lines) io.print(`  ${l}`);
        if (x.hidden) io.print(yellow(`  ${plural(x.hidden, "more line")} of this file ${x.hidden === 1 ? "isn't" : "aren't"} shown. All of them: ${command} --full`));
      }
    }
    if (again || !(o.confirm && same)) {
      if (io.json || !process.stdin.isTTY) {
        if (io.json) io.emit({ command, ok: false, needsConfirm: true, ...(replaced.size ? { replaced: [...replaced] } : {}), differences: shown, next: `${command} --confirm`, ...(shown.some((x) => x.hidden) ? { full: `${command} --full` } : {}) });
        else {
          io.print(again ? "When the person has read this too and wants this computer's version on GitHub:" : "Nothing was replaced yet. When the person has read this and wants this computer's version on GitHub:");
          io.print(nextLine(`${command} --confirm`));
        }
        return 1;
      }
      if (!(await askTty(`Put this computer's version of ${plural(files.length, "file")} on GitHub? [y/N]`))) {
        io.print(replaced.size ? `Replaced: ${[...replaced].map((x) => printable(x)).join(", ")}. The rest stays as it is on GitHub.` : "Nothing was replaced.");
        return 1;
      }
    }
    const after = save(now.differs);
    if (after.save?.problem) {
      if (io.json) io.emit({ command, ok: false, replaced: [...replaced], saved: after.save });
      else printSave(io, after.save);
      return 1;
    }
    for (const x of files) if (!after.differs[x]) replaced.add(x);
    if (!Object.keys(after.differs).length) {
      if (io.json) io.emit({ command, ok: true, replaced: [...replaced], ...(after.save ? { saved: after.save } : {}) });
      else {
        if (after.save) printSave(io, after.save);
        say(`GitHub has this computer's version of ${[...replaced].map((x) => printable(x)).join(", ")}. The other one stays in the history there`);
      }
      return 0;
    }
    now = after;
  }
}

function printSave(io: Io, r: SaveRecord): void {
  io.print(`${r.problem ? yellow("!") : green("✓")} ${r.play}  ${saveLine(r)}`);
  if (r.problem && r.next) io.print(nextLine(r.next));
}

function many(f: Factory, io: Io, all: ReturnType<typeof saveAll>, command?: string): number {
  const bad = all.saved.some((x) => x.problem) || all.left.length > 0;
  if (io.json && command) {
    io.emit({ command, ok: !bad, saved: all.saved, left: all.left });
    return bad ? 1 : 0;
  }
  if (!all.saved.length && !all.left.length) io.print("No plays to save yet.");
  for (const r of all.saved) printSave(io, r);
  for (const x of all.left) io.print(`${yellow("!")} ${x.play}  Not saved: ${printable(x.why)}`);
  return bad ? 1 : 0;
}

async function choose(f: Factory, io: Io, o: SaveFlags, say: (l: string) => void): Promise<number> {
  if (o.to !== "github" && o.to !== "computer") throw new UsageError(`--to takes github or computer, not "${printable(o.to!)}"`);
  let next: Factory;
  if (o.to === "computer") next = chooseComputer(f, say);
  else {
    if (o.repo === undefined) {
      const origin = originOf(f.root);
      throw new UsageError(`--to github needs the private repository to save to: gw save --to github --repo ${origin ? shown(origin) : "<owner/name>"}`);
    }
    const repository = repositoryArg(o.repo);
    let sending: Sending | undefined;
    const agree = async (s: Sending): Promise<boolean> => {
      sending = s;
      if (!io.json) for (const l of sendingLines(s)) io.print(l);
      if (o.confirm) return true;
      if (io.json || !process.stdin.isTTY) return false;
      return askTty("Send it? [y/N]");
    };
    try {
      next = await chooseGitHub(f, repository, { create: o.create, agree }, say);
    } catch (e) {
      if (!(e instanceof NotAgreed) || o.confirm) throw e;
      if (!io.json && process.stdin.isTTY) throw e;
      // An agent asked: the person reads the same lines first, and this command again says their yes.
      const command = `gw save --to github --repo ${shown(repository)}${sending?.create ? " --create" : ""} --confirm`;
      if (io.json) io.emit({ command: "save", ok: false, needsConfirm: true, sending, next: command });
      else {
        io.print("Nothing was sent, and nothing was chosen yet. When the person has read this and agrees:");
        io.print(nextLine(command));
      }
      return 1;
    }
  }
  offerAnswered(f.root);
  const waiting = notSaved(next);
  if (io.json) io.emit({ command: "save", ok: true, to: next.config.saves!.to, repository: next.config.saves!.repository ?? null, unsaved: waiting });
  else {
    for (const l of chosenLines(next)) say(l);
    if (waiting.length) {
      io.print(`${plural(waiting.length, "play")} here already: each is saved at its next milestone, and a finished one only when you ask. Or now:`);
      io.print(nextLine("gw save --all"));
    }
  }
  return 0;
}

function chosenLines(f: Factory): string[] {
  const s = f.config.saves!;
  return s.to === "github"
    ? [`Plays are saved to ${shown(s.repository!)} from now on`, "Each has its own branch, and a draft pull request from Gate A on. You merge it"]
    : ["Plays are saved to git on this computer from now on, each on its own branch"];
}

/** Plays no save has covered yet: the ones already here when the person chose. */
const notSaved = (f: Factory): string[] => playDirs(f).filter((ref) => readSave(f, ref)?.to !== f.config.saves?.to).map(refString);

function show(f: Factory, io: Io): number {
  const s = saveSettings(f);
  const plays = playDirs(f).map((ref) => ({ play: refString(ref), save: readSave(f, ref) }));
  if (io.json) {
    io.emit({ command: "save", ok: true, to: s.to, repository: s.repository, chosenHere: s.chosenHere, plays });
    return 0;
  }
  if (!s.to) {
    const origin = originOf(f.root);
    for (const l of OFFER) io.print(l);
    io.print(nextLine(`gw save --to github --repo ${origin ? shown(origin) : "<owner/name>"}`));
    io.print(`${dim("or:")} gw save --to computer`);
    return 0;
  }
  io.print(s.to === "github" ? `Plays are saved to ${shown(s.repository ?? "a repository nobody named")}, a private GitHub repository.` : "Plays are saved to git on this computer only.");
  if (s.to === "github" && !s.chosenHere) {
    io.print(yellow("! factory.yaml says so, and nobody chose it on this computer, so nothing is sent."));
    io.print(nextLine(`gw save --to github --repo ${s.repository ? shown(s.repository) : "<owner/name>"}`, undefined));
  }
  if (!plays.length) io.print("No plays yet.");
  for (const x of plays) {
    if (x.save) printSave(io, x.save);
    else io.print(`${dim("·")} ${x.play}  Not saved yet: it is saved at its next milestone if one is left, or now with gw save ${x.play}`);
  }
  return 0;
}

const OFFER = [
  "Plays aren't saved to git by gw yet. Choose once:",
  "  1. A private GitHub repository, with a pull request per play (recommended)",
  "  2. This computer only",
];

/**
 * The one question `gw start` asks about it. Skipped when it is chosen, or was asked before. No answer stops setup: what
 * goes wrong is printed with the command that finishes it later.
 */
export async function askWhereToSave(f: Factory, ask: (q: string) => Promise<string | null>, log: (line: string) => void): Promise<Factory> {
  if (f.config.saves || answeredOffer(f.root)) return f;
  log("\n  Where should plays be saved? gw can keep every play, and what it taught, in");
  log("  git, so later plays build on it.");
  log("   1. A private GitHub repository, with a pull request per play (recommended)");
  log("   2. This computer only");
  const pick = await ask("  1 or 2 (blank: not now)");
  if (pick === null) return f; // stopped, not answered: asked again next time
  offerAnswered(f.root);
  const later = () => log(dim("  Choose any time with gw save."));
  const say = (l: string) => log(`  ${green("✓")} ${l}`);
  try {
    if (pick === "2") {
      const next = chooseComputer(f, say);
      chosenLines(next).forEach(say);
      return next;
    }
    if (pick !== "1") {
      later();
      return f;
    }
    const login = githubLogin();
    if (!login) throw new FactoryError("gh, GitHub's command line, isn't installed or isn't signed in.\nnext: gh auth login");
    const origin = originOf(f.root);
    const fallback = origin ? shown(origin) : `${login}/${basename(f.root).replace(/[^A-Za-z0-9._-]+/g, "-")}`;
    const typed = await ask(`  Which private repository? [${fallback}]`);
    if (typed === null) return f;
    const repository = parseRepository(typed || fallback);
    if (!repository) throw new FactoryError(`"${printable(typed)}" isn't a repository; one looks like ${login}/factory.\nnext: gw save --to github --repo <owner/name>`);
    const agree = async (s: Sending): Promise<boolean> => {
      for (const l of sendingLines(s)) for (const x of wrap(l, 76)) log(`  ${x}`);
      return yesOr(await ask("  Send it? [y/N]"), false);
    };
    let next: Factory;
    try {
      next = await chooseGitHub(f, repository, { agree }, say);
    } catch (e) {
      if (!(e instanceof NoSuchRepository)) throw e;
      if (!yesOr(await ask(`  ${shown(repository)} isn't there. Create it, private? [Y/n]`), true)) {
        later();
        return f;
      }
      next = await chooseGitHub(f, repository, { create: true, agree }, say);
    }
    chosenLines(next).forEach(say);
    return next;
  } catch (e) {
    if (!(e instanceof FactoryError)) throw e;
    const [what, ...rest] = e.message.split("\nnext: ");
    log(`  ${yellow("!")} ${what}`);
    if (rest[0]) log(`  ${nextLine(rest[0])}`);
    later();
    return loadFactory(f.root);
  }
}
