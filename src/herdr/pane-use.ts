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

/** A shell takes this long at most to reach its prompt; nobody types before. */
const STARTUP_MS = 3000;
/** Linux moves a terminal's times in steps of 8 seconds. */
const TTY_STEP_MS = 8000;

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
 * not have run at all since it started: somebody may have typed and cleared the screen (a resized window runs it too).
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
    return ago !== null && Date.now() - ago - t.started <= STARTUP_MS ? false : null;
  } catch {
    return null;
  }
}

/** What a prompt ends with; a line somebody has started typing doesn't. */
const PROMPT_END = /[$%#>❯➜»λ›]$/;

const written = (text: string) => text.split("\n").map((l) => l.trimEnd()).filter(Boolean);

/** Whether a new shell's screen shows its first prompt and nothing typed after it. */
export function onlyPrompt(text: string): boolean {
  const lines = written(text);
  const prompt = lines.pop();
  return prompt !== undefined && PROMPT_END.test(prompt) && !lines.some((l) => l.startsWith(prompt));
}

/** The line Herdr types to start an agent for gw: `claude --model … --settings …`. */
export const AGENT_LINE = /^claude --model \S+ .*--settings /;

/** Whether the shell is back at the prompt `command` was typed at, with nothing typed since. */
export function backAtPrompt(text: string, command: string | RegExp): boolean {
  const lines = written(text);
  const prompt = lines.pop();
  if (prompt === undefined || !PROMPT_END.test(prompt)) return false;
  // A shell in a window whose width changed draws its prompt again on the same line, behind what is left of the first.
  const typedAt = (l: string) => (l.startsWith(prompt) ? l.slice(prompt.length) : typeof command === "string" && l.endsWith(command) && l.slice(0, -command.length).trimEnd().endsWith(prompt) ? command : null);
  const typed = lines.map(typedAt).filter((x) => x !== null).at(-1)?.trim();
  return typed !== undefined && (typeof command === "string" ? typed === command : command.test(typed));
}

/**
 * Whether the shell in a pane gw made is unused: nothing runs in it, in front or behind, and nobody has typed in it since
 * it started, since the agent gw started there ended or, with `command`, since that command did.
 */
export function paneUse(h: Herdr, pane: string, o: { command?: string; processes?: PaneProcesses | null; typed?: (pid: number) => boolean | null } = {}): PaneUse {
  if (h.paneTab(pane) === null) return "gone";
  const p = o.processes ?? h.paneProcesses(pane);
  if (!p?.shellPid || !p.foreground.length || !p.foreground.every((x) => x.pid === p.shellPid && bareShell(x)) || hasChildren(p.shellPid) !== false) return "in_use";
  const text = h.paneTextNow(pane, o.command ? 5000 : undefined); // the command may be far up, above what it printed
  if (text === null) return "in_use";
  if ((o.typed ?? typedSince)(p.shellPid) === false && onlyPrompt(text)) return "unused";
  return [AGENT_LINE, ...(o.command ? [o.command] : [])].some((c) => backAtPrompt(text, c)) ? "unused" : "in_use";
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
