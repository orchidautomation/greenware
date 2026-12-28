#!/usr/bin/env bun
/**
 * Before a release: does a play started on the last release finish on this checkout?
 *
 * Five plays start on the old source (a detached git worktree of the release tag), each in its own throwaway twin
 * factory, and stop at a different point. This checkout's source then takes each one to Document with the commands a
 * person would type. No Clay login, no model calls, no Herdr, and nothing outside a temp folder is read or written,
 * except that git records the worktree until it is removed.
 *
 * Usage: bun scripts/upgrade-check.ts [--from <tag>] [--keep]
 */
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unverifiedRecordProblem, verifyRecord } from "../src/core/integrity.ts";

export type StopPoint = "clarify" | "gate-a" | "mid-build" | "gate-b" | "done";

export interface ExpectedFailure {
  /** The release tag the play started on. */
  from: string;
  stop: StopPoint;
  /** Text the failing command prints; line wrapping doesn't matter. */
  message: string;
  issue: string;
}

/** Failures already known and tracked. One that stops failing fails the check too, so an entry can't outlive its issue. */
export const EXPECTED_FAILURES: ExpectedFailure[] = [];

const USAGE = `usage: bun scripts/upgrade-check.ts [--from <tag>] [--keep]

Starts five plays on a release and finishes them on this checkout, on simulated Clay.

  --from <tag>  the release to upgrade from (default: the newest v* tag by version)
  --keep        keep the temp folder and the old checkout, even when everything passes
  --help        print this and exit

Exit 0: every play finished, or failed as EXPECTED_FAILURES says. 1: one didn't. 2: it couldn't start.`;

const RELEASE_TAG = /^v\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/** The newest release tag by version, so v0.20.1 beats v0.9.0; tags that aren't versions are ignored. */
export function newestTag(tags: string[]): string | undefined {
  return tags.filter((t) => RELEASE_TAG.test(t)).sort((a, b) => Bun.semver.order(a.slice(1), b.slice(1))).at(-1);
}

export interface Outcome {
  stop: StopPoint;
  ok: boolean;
  /** False when the old source never got the play to its stop point: nothing was learned about the upgrade. */
  upgraded: boolean;
  /** Everything the failing command printed, or why the check itself failed. */
  output: string;
}

export type Verdict = { kind: "pass" } | { kind: "expected"; entry: ExpectedFailure } | { kind: "failed"; entry?: ExpectedFailure } | { kind: "remove-entry"; entry: ExpectedFailure };

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

export function judge(from: string, o: Outcome, expected: ExpectedFailure[] = EXPECTED_FAILURES): Verdict {
  const entries = expected.filter((e) => e.from === from && e.stop === o.stop);
  if (o.ok) return entries[0] ? { kind: "remove-entry", entry: entries[0] } : { kind: "pass" };
  const match = o.upgraded ? entries.find((e) => oneLine(o.output).includes(oneLine(e.message))) : undefined;
  return match ? { kind: "expected", entry: match } : { kind: "failed", entry: entries[0] };
}

/** 0 only when all five stop points were judged and each passed or failed as expected. */
export function exitCode(verdicts: Verdict[]): number {
  return verdicts.length === STOPS.length && verdicts.every((v) => v.kind === "pass" || v.kind === "expected") ? 0 : 1;
}

const PLAY = "acme/look-01";
const GW_LIMIT_MS = 120_000;
const INSTALL_LIMIT_MS = 300_000;
const ANSWER = ["answer", PLAY, "--defaults"];
const GATE_A = ["approve", PLAY, "--gate", "A", "--waive-gold", "Twin demo"];
const GATE_B = ["approve", PLAY, "--gate", "B", "--accept-unverified", "Twin demo"];
const NO_STANDARDS = "--ack-no-standards";

interface Stop {
  id: StopPoint;
  title: string;
  /** What state.json must say once the old source stops. */
  at: { stage: string; status: string };
}

const STOPS: Stop[] = [
  { id: "clarify", title: "Clarify", at: { stage: "clarify", status: "waiting_human" } },
  { id: "gate-a", title: "Gate A", at: { stage: "gate_a", status: "gate" } },
  { id: "mid-build", title: "mid-Build", at: { stage: "build", status: "running" } },
  { id: "gate-b", title: "Gate B", at: { stage: "gate_b", status: "gate" } },
  { id: "done", title: "Document done", at: { stage: "document", status: "done" } },
];

class CheckError extends Error {
  constructor(
    message: string,
    readonly output = "",
  ) {
    super(message);
  }
}

interface Ran {
  code: number | null;
  signal: string | null;
  timedOut: boolean;
  output: string;
}

/** Every process group this run started, and the ones whose leader is still running. */
const groups = new Set<number>();
const live = new Set<number>();

/** Kills a group whose leader is still ours to wait for, so its id can't have passed to someone else's process. */
function killGroup(pid: number): void {
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    /* it exited first */
  }
}

/**
 * Runs a command in its own process group with a time limit. Output goes to a file, not a pipe: it stays in a kept
 * folder, and a child that outlives a killed gw can't hold this run open. `until` is polled; once true, that one
 * process (not its group) gets SIGKILL, as when a machine kills gw but not what it started.
 */
async function run(argv: string[], o: { cwd: string; env: NodeJS.ProcessEnv; log: string; limitMs: number; until?: () => boolean }): Promise<Ran> {
  const fd = openSync(o.log, "w");
  const child = spawn(argv[0]!, argv.slice(1), { cwd: o.cwd, env: o.env, detached: true, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  const { pid } = child;
  const exit = new Promise<{ code: number | null; signal: string | null }>((resolve, reject) => {
    child.once("exit", (code, signal) => {
      if (pid) live.delete(pid);
      resolve({ code, signal });
    });
    child.once("error", reject);
  });
  if (pid) {
    groups.add(pid);
    live.add(pid);
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (pid && live.has(pid)) killGroup(pid);
  }, o.limitMs);
  const poll = o.until
    ? setInterval(() => {
        if (o.until!()) {
          clearInterval(poll);
          child.kill("SIGKILL");
        }
      }, 20)
    : undefined;
  try {
    const { code, signal } = await exit;
    return { code, signal, timedOut, output: readFileSync(o.log, "utf8") };
  } finally {
    clearTimeout(timer);
    clearInterval(poll);
  }
}

/** This environment without anything that could reach a real factory, a Herdr session or another gw's settings. */
function isolatedEnv(dir: string): NodeJS.ProcessEnv {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(HERDR|GW|GREENWARE)_/.test(k)));
  return { ...env, GREENWARE_STATE_DIR: join(dir, "state"), CLAUDE_CONFIG_DIR: join(dir, "claude"), XDG_CONFIG_HOME: join(dir, "xdg"), GW_TWIN_WORKSPACE: "seeded", GW_NO_UPDATE_CHECK: "1", NO_COLOR: "1" };
}

/** One throwaway factory and the play in it. */
class Trial {
  readonly factory: string;
  private readonly env: NodeJS.ProcessEnv;
  private n = 0;

  constructor(
    readonly dir: string,
    private readonly oldRoot: string,
  ) {
    this.factory = join(dir, "factory");
    this.env = isolatedEnv(dir);
    mkdirSync(join(dir, "logs"), { recursive: true });
  }

  /** Runs gw as a person does: when it shows their reason back first, they say yes with the code it prints. */
  async gw(side: "old" | "new", args: string[], until?: () => boolean): Promise<Ran> {
    const ran = await this.once(side, args, until);
    const yes = args[0] === "approve" && ran.code === 1 ? /--expect [0-9a-f]{64} --confirm \w+/.exec(ran.output)?.[0] : undefined;
    return yes ? this.once(side, [...args, ...yes.split(" ")], until) : ran;
  }

  private once(side: "old" | "new", args: string[], until?: () => boolean): Promise<Ran> {
    const root = side === "old" ? this.oldRoot : REPO;
    const log = join(this.dir, "logs", `${String(++this.n).padStart(2, "0")}-${side}-${args[0]}.txt`);
    // `init` makes the factory folder, so it is the one command that starts outside it.
    const cwd = args[0] === "init" ? this.dir : this.factory;
    return run([process.execPath, join(root, "src", "cli", "main.ts"), ...args], { cwd, env: this.env, log, limitMs: GW_LIMIT_MS, until });
  }

  get play(): string {
    return join(this.factory, "plays", PLAY);
  }

  state(): { stage: string; status: string } {
    return JSON.parse(readFileSync(join(this.play, "state.json"), "utf8")) as { stage: string; status: string };
  }

  /** The next step this checkout's gw names for the play. */
  async next(): Promise<Parameters<typeof stepBack>[0]> {
    const r = await this.gw("new", ["show", PLAY, "--json"]);
    if (r.code !== 0) throw new CheckError(`gw show --json ${how(r)}`, r.output);
    return (JSON.parse(r.output.slice(r.output.indexOf("{"))) as { next?: Parameters<typeof stepBack>[0] }).next;
  }

  building(): boolean {
    const events = join(this.play, "events.jsonl");
    // Not just any Build event: the first is Gate A's approval making Build ready, before anything has started.
    return existsSync(events) && readFileSync(events, "utf8").split("\n").some((l) => l.includes('"stage":"build"') && l.includes('"type":"stage.started"'));
  }
}

const how = (r: Ran) => (r.timedOut ? `ran past its ${GW_LIMIT_MS / 1000}s limit` : r.signal ? `was killed by ${r.signal}` : `exited ${r.code}`);
const where = (s: { stage: string; status: string }) => `${s.stage} (${s.status})`;

/** The old source takes a new play to `stop` and leaves it there. */
async function startOnOld(t: Trial, stop: Stop, ackFlag: string[]): Promise<void> {
  const old = async (args: string[]) => {
    const r = await t.gw("old", args);
    if (r.code !== 0) throw new CheckError(`the old gw ${args[0]} ${how(r)}`, r.output);
  };
  await old(["init", t.factory, "--runner", "scripted", "--clay", "twin"]);
  await old(["client", "add", "acme", "--domain", "acme.com", "--workspace-id", "ws_demo"]);
  await old(["idea", "acme", "lookalikes off last 45 days of closed-won, routed to AEs", "--id", "look-01"]);
  if (stop.id !== "clarify") await old(ANSWER);
  // Nobody approves a review they weren't shown.
  if (!["clarify", "gate-a"].includes(stop.id)) await old(["show", PLAY]);
  if (stop.id === "mid-build") {
    const r = await t.gw("old", GATE_A, () => t.building());
    if (r.signal !== "SIGKILL" || r.timedOut) throw new CheckError(`the old gw approve ${how(r)} before it could be killed in Build`, r.output);
  }
  if (stop.id === "gate-b" || stop.id === "done") await old(GATE_A);
  if (stop.id === "done") {
    await old(["show", PLAY]);
    await old([...GATE_B, ...ackFlag]);
  }
  const at = t.state();
  if (at.stage !== stop.at.stage || at.status !== stop.at.status) throw new CheckError(`the old gw left the play at ${where(at)}, not ${where(stop.at)}`);
}

/** The commands someone runs first after upgrading. They read; none may crash, whatever the play is waiting on. */
async function inspect(t: Trial): Promise<void> {
  const finished = t.state().status === "done";
  for (const args of [["status"], ["show", PLAY], ["inbox"], ["doctor"]]) {
    const r = await t.gw("new", args);
    const name = `gw ${args[0]}`;
    // Doctor exits 1 for a missing tool, which says something about this machine and not about the upgrade.
    const codeOk = r.code === 0 || (args[0] === "doctor" && r.code === 1);
    if (!codeOk || /^gw: /m.test(r.output)) throw new CheckError(`${name} ${how(r)} after the upgrade`, r.output);
    if (args[0] === "doctor" && /^\s*✗ (factory|play|client)\b/m.test(r.output)) throw new CheckError("gw doctor reports a problem with the factory after the upgrade", r.output);
    if (finished && args[0] === "status" && !r.output.split("\n").some((l) => l.startsWith(PLAY) && /\bdone\b/.test(l))) throw new CheckError("gw status doesn't show the finished play as done", r.output);
    if (finished && args[0] === "show" && !r.output.startsWith(`${PLAY} is done`)) throw new CheckError("gw show doesn't show the finished play as done", r.output);
  }
}

/** Every record the engine signs in a finished play is there and verifies with this checkout's code. */
function verifyRecords(t: Trial): void {
  for (const file of ["state.json", "setup.json", "snapshot.json", "approvals/A.json", "approvals/B.json"]) {
    const path = join(t.play, file);
    if (!existsSync(path)) throw new CheckError(`the finished play has no ${file}`);
    if (!verifyRecord(t.factory, JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)) throw new CheckError(unverifiedRecordProblem(t.factory, file));
  }
}

/**
 * The command gw itself prints when the play has to go back a stage first (an old plan today's checks refuse, a draft
 * Clay refuses), with the person's words filled in. Undefined for every other next step.
 */
export function stepBack(next: { action?: string; command?: string | null; replan?: boolean } | undefined): string[] | undefined {
  if (!next?.command || !(next.action === "reopen" || (next.action === "reject_gate" && next.replan))) return undefined;
  const words = [...next.command.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!);
  if (words.shift() !== "gw") return undefined;
  return words.map((w) => (/^<.*>$/.test(w) ? "Write it again under the new gw" : w));
}

/** What a person types next, read from where the play is and what gw says; undefined when no command here moves it on. */
export function nextCommand(s: { stage: string; status: string }, next?: Parameters<typeof stepBack>[0]): string[] | undefined {
  const back = stepBack(next);
  if (back) return back;
  if (s.stage === "clarify" && s.status === "waiting_human") return ANSWER;
  if (s.stage === "gate_a" && s.status === "gate") return GATE_A;
  if (s.stage === "gate_b" && s.status === "gate") return [...GATE_B, NO_STANDARDS];
  if (s.status === "running" || s.status === "ready") return ["retry", PLAY];
  return undefined;
}

interface Result extends Outcome {
  title: string;
  dir: string;
  /** Where the play ended, or why it couldn't be read. */
  ended: string;
  commands: number;
  reason: string;
  seconds: number;
}

async function tryStop(work: string, oldRoot: string, stop: Stop, ackFlag: string[]): Promise<Result> {
  const began = Date.now();
  const t = new Trial(join(work, stop.id), oldRoot);
  let upgraded = false;
  let commands = 0;
  const result = (ok: boolean, reason: string, output: string): Result => {
    let ended = "no play";
    try {
      ended = where(t.state());
    } catch {
      /* the play was never created, or its state can't be read: the reason says which */
    }
    return { stop: stop.id, title: stop.title, dir: t.dir, ok, upgraded, output, reason, ended, commands, seconds: Math.round((Date.now() - began) / 1000) };
  };
  try {
    await startOnOld(t, stop, ackFlag);
    upgraded = true;
    await inspect(t);
    while (t.state().status !== "done") {
      const args = nextCommand(t.state(), await t.next());
      if (!args) throw new CheckError(`no command moves the play on from ${where(t.state())}`);
      // Clarify, both gates, a retry after each and one step back is the longest honest path; more means it is going round.
      if (commands === 8) throw new CheckError(`the play isn't done after ${commands} commands`);
      commands++;
      if (args[0] === "approve") await t.gw("new", ["show", PLAY]);
      const r = await t.gw("new", args);
      // A refusal is fine only when gw then names the command that moves the play on.
      const recovers = r.code !== 0 && !r.timedOut && !r.signal && t.state().status === "blocked" && stepBack(await t.next());
      if (r.code !== 0 && !recovers) throw new CheckError(`gw ${args.filter((a) => a !== PLAY).slice(0, 3).join(" ")} ${how(r)}`, r.output);
    }
    if (t.state().stage !== "document") throw new CheckError(`the play is done at ${t.state().stage}, not document`);
    verifyRecords(t);
    return result(true, "", "");
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    return result(false, message, e instanceof CheckError && e.output ? e.output : message);
  }
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
const indent = (s: string) => s.replace(/^/gm, "    ");

function report(r: Result, v: Verdict): string {
  const line = `${r.title.padEnd(13)} stopped there on the old gw → ${r.ended}, ${plural(r.commands, "command")}, ${r.seconds}s`;
  if (v.kind === "pass") return `✓ ${line}`;
  if (v.kind === "expected") return `~ ${line} · expected failure (${v.entry.issue}): ${v.entry.message}`;
  if (v.kind === "remove-entry") return `✗ ${line} · this no longer fails: remove this entry from EXPECTED_FAILURES (${v.entry.from}, ${v.entry.stop}, ${v.entry.issue})`;
  const other = v.entry ? `\n    ${v.entry.issue} expects another failure here: ${v.entry.message}` : "";
  const last = r.output === r.reason ? "" : `\n${indent(r.output.trim().split("\n").slice(-15).join("\n"))}`;
  return `✗ ${line} · ${r.reason}${other}${last}\n    kept: ${r.dir}`;
}

const REPO = join(import.meta.dir, "..");

function git(args: string[]): { ok: boolean; out: string; err: string } {
  // No hooks: a developer's post-checkout hook has no business running in the throwaway worktree.
  const r = spawnSync("git", ["-c", "core.hooksPath=/dev/null", ...args], { cwd: REPO, encoding: "utf8", timeout: 60_000 });
  return { ok: r.status === 0, out: (r.stdout ?? "").trim(), err: (r.stderr ?? "").trim() || String(r.error ?? "") };
}

/** Stops what a killed gw left running: only processes in a group this run started that also name its temp folder. */
function stopLeftovers(work: string): void {
  const ps = spawnSync("ps", ["-A", "-ww", "-o", "pid=,pgid=,args="], { encoding: "utf8", timeout: 10_000 });
  for (const l of (ps.stdout ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l);
    if (!m || !groups.has(Number(m[2])) || !m[3]!.includes(work)) continue;
    try {
      process.kill(Number(m[1]), "SIGKILL");
    } catch {
      /* it exited first */
    }
  }
}

/** Removes the worktree and temp folder this run made, and nothing else. */
function cleanUp(work: string, oldRoot: string): void {
  stopLeftovers(work);
  const modules = join(oldRoot, "node_modules");
  // The link goes first, so nothing that deletes the checkout can follow it into this checkout's dependencies.
  if (lstatSync(modules, { throwIfNoEntry: false })?.isSymbolicLink()) unlinkSync(modules);
  if (existsSync(oldRoot)) {
    const r = git(["worktree", "remove", "--force", oldRoot]);
    if (!r.ok) {
      console.error(`upgrade-check: couldn't remove the old checkout; run git worktree remove --force ${oldRoot}\n${r.err}`);
      return;
    }
  }
  rmSync(work, { recursive: true, force: true });
}

async function installOld(work: string, oldRoot: string): Promise<void> {
  const lock = (root: string) => readFileSync(join(root, "bun.lock"), "utf8");
  const installed = join(REPO, "node_modules");
  if (lock(oldRoot) === lock(REPO)) {
    if (!existsSync(installed)) throw new CheckError("node_modules is missing: run bun scripts/setup.ts");
    symlinkSync(installed, join(oldRoot, "node_modules"));
    return;
  }
  console.log("bun.lock differs: installing the old release's dependencies in its temp checkout");
  const r = await run([process.execPath, "install", "--frozen-lockfile"], { cwd: oldRoot, env: isolatedEnv(work), log: join(work, "install.txt"), limitMs: INSTALL_LIMIT_MS });
  if (r.code !== 0) throw new CheckError(`bun install in the old checkout failed${r.timedOut ? " (time limit)" : ""}`, r.output);
}

export interface Options {
  from?: string;
  keep: boolean;
}

/** Null when the arguments can't be used. */
export function parseArgs(argv: string[]): Options | null {
  const o: Options = { keep: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--keep") o.keep = true;
    else if (argv[i] === "--from" && argv[i + 1] && !argv[i + 1]!.startsWith("-")) o.from = argv[++i]!;
    else return null;
  }
  return o;
}

async function main(argv: string[]): Promise<number> {
  if (argv.includes("--help") || argv.includes("-h")) {
    console.log(USAGE);
    return 0;
  }
  const o = parseArgs(argv);
  if (!o) {
    console.error(USAGE);
    return 2;
  }
  const from = o.from ?? newestTag(git(["tag", "--list", "v*"]).out.split("\n"));
  if (!from) {
    console.error("upgrade-check: no release tag here; run git fetch --tags, or name one with --from");
    return 2;
  }
  const commit = git(["rev-parse", "--verify", "--quiet", `refs/tags/${from}^{commit}`]);
  if (!commit.ok) {
    console.error(`upgrade-check: there is no tag ${from} here; run git fetch --tags`);
    return 2;
  }

  const began = Date.now();
  const version = (JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")) as { version: string }).version;
  const dirty = git(["status", "--porcelain"]).out ? ", uncommitted changes" : "";
  console.log(`${from} → this checkout (${version}, ${git(["rev-parse", "--short", "HEAD"]).out}${dirty})`);

  // The real path: git prints worktrees by it, and macOS's temp folder is behind a link.
  const work = realpathSync(mkdtempSync(join(tmpdir(), "gw-upgrade-")));
  const oldRoot = join(work, "old");
  let keep = true;
  const onSignal = (signal: NodeJS.Signals) => {
    for (const pid of live) killGroup(pid);
    cleanUp(work, oldRoot);
    console.error(`upgrade-check: stopped by ${signal}`);
    process.exit(signal === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    const added = git(["worktree", "add", "--quiet", "--detach", oldRoot, commit.out]);
    if (!added.ok) throw new CheckError(`couldn't check out ${from}`, added.err);
    await installOld(work, oldRoot);
    // Releases before 0.20.0 don't have the flag, and refuse one they don't know.
    const ackFlag = readFileSync(join(oldRoot, "src", "cli", "main.ts"), "utf8").includes(NO_STANDARDS) ? [NO_STANDARDS] : [];
    const verdicts = await Promise.all(
      STOPS.map(async (stop) => {
        const r = await tryStop(work, oldRoot, stop, ackFlag);
        const v = judge(from, r);
        console.log(report(r, v));
        return v;
      }),
    );
    const count = (kind: Verdict["kind"]) => verdicts.filter((v) => v.kind === kind).length;
    const code = exitCode(verdicts);
    const unexpected = count("failed") + count("remove-entry");
    console.log(`${count("pass")} passed, ${plural(count("expected"), "expected failure")}, ${unexpected} to fix · ${Math.round((Date.now() - began) / 1000)}s`);
    keep = o.keep || count("failed") > 0;
    return code;
  } catch (e) {
    // Nothing ran, so there is no play worth keeping.
    keep = o.keep;
    console.error(`upgrade-check: ${e instanceof Error ? e.message : String(e)}${e instanceof CheckError && e.output ? `\n${indent(e.output.trim())}` : ""}`);
    return 2;
  } finally {
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    if (keep) {
      stopLeftovers(work);
      console.log(`kept ${work}\nremove it with: git worktree remove --force ${oldRoot} && rm -rf ${work}`);
    } else cleanUp(work, oldRoot);
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
