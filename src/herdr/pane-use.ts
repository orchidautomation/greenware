import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readlinkSync, statSync } from "node:fs";
import { uptime } from "node:os";
import type { Herdr, PaneProcesses } from "./cli.ts";

/**
 * Whether a pane gw made is a shell nobody uses (ORCHID-781), which is what Herdr turns every pane into when it restarts.
 * gw closes such a pane or types into it, so each check must say so: whatever can't be told counts as in use.
 */
export type PaneUse = "unused" | "in_use" | "gone";

const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh", "nu"]);

/**
 * An interactive shell at its prompt: a shell binary with only option flags. `bash deploy.sh` or `sh -c …` is a program
 * that may be reading its input.
 */
export const bareShell = (p: { name: string; argv: string[] }): boolean =>
  SHELLS.has((p.name || p.argv[0] || "").replace(/^-/, "").split("/").pop()!) && p.argv.slice(1).every((a) => a.startsWith("-") && a !== "-c" && !a.startsWith("-c"));

/** Whether only a shell at its prompt is left in a pane. Herdr naming no process at all says nothing, so it isn't that. */
export const onlyShell = (p: PaneProcesses | null): boolean => Boolean(p?.foreground.length) && p!.foreground.every(bareShell);

/** Whether a process has children (a job in the background, a stopped editor), or null when that can't be told. */
function hasChildren(pid: number): boolean | null {
  try {
    return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim() !== "";
  } catch {
    const r = spawnSync("pgrep", ["-P", String(pid)], { encoding: "utf8", timeout: 5000 });
    return r.status === 0 ? true : r.status === 1 ? false : null;
  }
}

/** When a shell started and its terminal, or null when that can't be told. */
function shellTerminal(pid: number): { started: number; tty: string } | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const ticks = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
    // Linux counts a process's start in hundredths of a second since boot, whatever the kernel's own clock.
    return { started: Date.now() - (uptime() - ticks / 100) * 1000, tty: readlinkSync(`/proc/${pid}/fd/0`) };
  } catch {
    /* no /proc: ask ps */
  }
  const r = spawnSync("ps", ["-p", String(pid), "-o", "tty=,lstart="], { encoding: "utf8", timeout: 5000, env: { ...process.env, LC_ALL: "C" } });
  const m = r.status === 0 ? /^\s*(\S+)\s+(.+?)\s*$/.exec(r.stdout) : null;
  const started = m ? Date.parse(m[2]!) : Number.NaN;
  return m && Number.isFinite(started) ? { started, tty: m[1]!.startsWith("/dev/") ? m[1]! : `/dev/${m[1]!}` } : null;
}

/** When a process started, or null when that can't be told. */
export const startedAt = (pid: number): number | null => shellTerminal(pid)?.started ?? null;

/** A shell takes this long at most to reach its prompt; nobody types before. */
const STARTUP_MS = 3000;
/** Linux moves a terminal's times in steps of 8 seconds. */
const TTY_STEP_MS = 8000;

/** A shell whose start-up files are still at it isn't one somebody started a program in. */
const STARTUP_LIMIT_MS = 60_000;
/** Two looks this close leave no time to type something and clear the screen again between them. */
const NEXT_LOOK_MS = 3000;
/** The shells this process saw running a program of their start-up files, when last, and when it then saw each at its prompt (0: not yet, or too long after). */
const startups = new Map<number, { busy: number; prompt: number }>();

/**
 * What runs in a pane. A new shell seen here with a program in front is reading its start-up files, so it reaches its
 * prompt late: when the very next look finds it there, nobody has typed in it yet (typedSince).
 */
export function paneShell(h: Herdr, pane: string): PaneProcesses | null {
  const p = h.paneProcesses(pane);
  if (!p?.shellPid || !p.foreground.length) return p;
  const now = Date.now();
  const seen = startups.get(p.shellPid);
  if (onlyShell(p)) {
    if (seen?.busy) startups.set(p.shellPid, { busy: 0, prompt: now - seen.busy <= NEXT_LOOK_MS ? now : 0 });
  } else if (seen?.busy) seen.busy = now;
  else if (!seen) {
    const started = startedAt(p.shellPid);
    if (started !== null && now - started < STARTUP_LIMIT_MS) startups.set(p.shellPid, { busy: now, prompt: 0 });
  }
  return p;
}

/** How long ago a process last ran, in milliseconds, or null when that can't be told. Linux only. */
function sinceRan(pid: number): number | null {
  const at = (p: number | "self") => Number(/^se\.exec_start\s*:\s*([\d.]+)/m.exec(readFileSync(`/proc/${p}/sched`, "utf8"))?.[1] ?? Number.NaN);
  try {
    const ago = at("self") - at(pid);
    return Number.isFinite(ago) ? ago : null;
  } catch {
    return null;
  }
}

/**
 * Whether anything was typed into a shell's terminal since the shell started, by when the terminal was last read (what `w`
 * shows as idle time). Null when that can't be told. Linux doesn't show a read in the first seconds, so there the shell must
 * not have run at all since it started, or since gw saw it get to its prompt: somebody may have typed and cleared the screen
 * (a resized window runs it too).
 */
export function typedSince(pid: number): boolean | null {
  const t = shellTerminal(pid);
  if (!t) return null;
  try {
    const s = statSync(t.tty);
    if (!s.isCharacterDevice()) return null;
    const linux = existsSync("/proc/self/stat");
    if (s.atimeMs - t.started > STARTUP_MS + (linux ? TTY_STEP_MS : 0)) return true;
    if (!linux) return false;
    const ago = sinceRan(pid);
    if (ago === null) return null;
    const ran = Date.now() - ago;
    return ran - t.started <= STARTUP_MS || ran - (startups.get(pid)?.prompt ?? 0) <= STARTUP_MS ? false : null;
  } catch {
    return null;
  }
}

/** What a prompt ends with; a line somebody has started typing doesn't. */
const PROMPT_END = /[$%#>❯➜»λ›]$/;

const written = (text: string) => text.split("\n").map((l) => l.trimEnd()).filter(Boolean);

/** A prompt's sign and something behind it: `$ echo half $`. */
const TYPED_BEHIND = /[$%#>❯➜»λ›]\s+\S/;

/**
 * Whether a new shell's screen shows its first prompt and nothing typed after it. What somebody types while the start-up
 * files still run stands on the screen by itself first, and then again behind the prompt, or in front of the `>` that asks
 * for the rest of it; and it may end in a prompt's sign.
 */
export function onlyPrompt(text: string): boolean {
  const lines = written(text);
  const prompt = lines.pop();
  if (prompt === undefined || !PROMPT_END.test(prompt) || TYPED_BEHIND.test(prompt)) return false;
  if (CONTINUED.test(prompt) && lines.some((l) => TYPED_BEHIND.test(l) || l.endsWith("\\"))) return false;
  return !lines.some((l) => l.startsWith(prompt) || prompt.endsWith(l));
}

/** The line Herdr types to start an agent for gw: `claude --model … --settings …`. */
export const AGENT_LINE = /^claude --model \S+ .*--settings /;

/** What stands before `command` where a line ends with it (gw's own command), or before what Herdr typed to start an agent. */
function beforeCommand(line: string, command: string | RegExp): string | null {
  if (typeof command === "string") return line.endsWith(command) ? line.slice(0, -command.length).trimEnd() : null;
  for (let at = line.indexOf("claude --model "); at >= 0; at = line.indexOf("claude --model ", at + 1)) if (command.test(line.slice(at))) return line.slice(0, at).trimEnd();
  return null;
}

/** A line with its numbers levelled: a prompt that shows the time or a count is the same prompt a minute later. */
const still = (line: string) => line.replace(/\d+/g, "0");

/**
 * Whether the shell shows a prompt again below the line `command` was typed at. Enough to tell that what ran there has
 * ended with nothing typed since, so the pane can close; before gw types there itself, `untouchedAtPrompt` has to agree.
 */
export const backAtPrompt = (text: string, command: string | RegExp): boolean => printedBy(text, command) !== null;

/**
 * Whether the pane alone shows that what Herdr typed to start an agent has run and ended: something was printed under it,
 * and then came the prompt. Shells take what is typed while they still load, and some draw a prompt before they are done
 * (zsh's instant prompt), so a prompt right under that line may stand there before the shell has read it.
 */
export const launchEnded = (text: string): boolean => Boolean(printedBy(text, AGENT_LINE)?.length);

/** The lines between `command` and the prompt that is back below it, or null when it isn't back or more was typed. */
function printedBy(text: string, command: string | RegExp): string[] | null {
  const lines = written(text).map(still);
  const prompt = lines.pop();
  if (prompt === undefined || !PROMPT_END.test(prompt)) return null;
  // What follows the prompt on a line, also where a window whose width changed has a cut-off copy of it in front.
  const typed = (l: string) => {
    const at = l.indexOf(prompt);
    return at === 0 || (at > 0 && at < prompt.length && prompt.startsWith(l.slice(0, at))) ? l.slice(at + prompt.length).trim() : null;
  };
  const at = lines.map(typed).map((x) => x !== null && (typeof command === "string" ? x === still(command) : command.test(x))).lastIndexOf(true);
  if (at < 0) return null;
  // What Claude Code printed until it ended may look like the prompt: its own `❯`.
  const since = lines.slice(at + 1);
  const bye = command === AGENT_LINE ? since.findIndex((l) => /^\s*claude --resume \S+$/.test(l)) : -1;
  return since.slice(bye + 1).some((l) => typed(l) !== null) ? null : since;
}

/**
 * A prompt a shell also shows in the middle of a command could be hiding a half-typed one, and Enter would run it: bash
 * asks for the rest with `>`, zsh with `quote>`. Only these endings are never taken for one.
 */
const WHOLE_PROMPT = /[$%#]$/;
/** … and this one is what they ask with. */
const CONTINUED = />$/;

/**
 * Whether the shell stands at the very prompt `command` was typed at, with nothing typed since. The full prompt is what
 * stands before gw's own command, so the last line has to be exactly that. In a window whose width changed, the shell drew
 * it again on the same line: then a cut-off copy of it stands there too, before the whole. Any doubt is a no.
 */
export function untouchedAtPrompt(text: string, command: string | RegExp): boolean {
  const lines = written(text);
  const prompt = lines.pop();
  if (prompt === undefined || !WHOLE_PROMPT.test(prompt)) return false;
  const typedHere = (line: string) => {
    const before = beforeCommand(line, command);
    if (!before?.endsWith(prompt)) return false;
    const cut = before.slice(0, -prompt.length);
    return cut === "" || (cut.length < prompt.length && prompt.startsWith(cut));
  };
  const at = lines.map(typedHere).lastIndexOf(true);
  return at >= 0 && !lines.slice(at + 1).some((l) => l.includes(prompt));
}

/**
 * Whether the shell in a pane gw made is unused: nothing runs in it, in front or behind, and nobody has typed in it since
 * it started, since the agent gw started there ended or, with `command`, since that command did. `toType`: gw is about to
 * type there, and Enter runs what stands on the line, so not even a new shell's prompt may look like the rest of a command.
 */
export function paneUse(h: Herdr, pane: string, o: { command?: string; toType?: boolean; processes?: PaneProcesses | null; typed?: (pid: number) => boolean | null } = {}): PaneUse {
  if (h.paneTab(pane) === null) return "gone";
  const p = o.processes ?? paneShell(h, pane);
  if (!p?.shellPid || !p.foreground.length || !p.foreground.every((x) => x.pid === p.shellPid && bareShell(x)) || hasChildren(p.shellPid) !== false) return "in_use";
  const text = h.paneTextNow(pane, o.command ? 5000 : undefined); // the command may be far up, above what it printed
  if (text === null) return "in_use";
  if (o.toType && CONTINUED.test(text.trimEnd())) return "in_use";
  if ((o.typed ?? typedSince)(p.shellPid) === false && onlyPrompt(text)) return "unused";
  return [AGENT_LINE, ...(o.command ? [o.command] : [])].some((c) => (o.toType ? untouchedAtPrompt : backAtPrompt)(text, c)) ? "unused" : "in_use";
}

/** A shell needs a moment to reach its prompt, after a restart or once its agent ended: how often, and how far apart, gw looks. */
export const LOOKS = 5;
export const LOOK_WAIT_MS = 1000;

/** `paneUse`, looked at again for a few seconds while the pane still seems in use. */
export async function settledUse(h: Herdr, pane: string, o: Parameters<typeof paneUse>[2] & { waitMs?: number } = {}): Promise<PaneUse> {
  let use = paneUse(h, pane, o);
  for (let i = 1; use === "in_use" && i < LOOKS; i++) {
    await Bun.sleep(o.waitMs ?? LOOK_WAIT_MS);
    use = paneUse(h, pane, o);
  }
  return use;
}
