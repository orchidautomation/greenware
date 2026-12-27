/** Part A: what only a Mac can show. No Clay login, no model calls: simulated Clay and a stand-in for Claude, in temp folders. */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { VERSION } from "../../src/version.ts";
import { type Check, type Io, NotRun, type Outcome, type Ran, type Recorder, saw, Skipped, yes } from "./record.ts";

export const REPO = join(import.meta.dir, "..", "..");
export const LAST_RELEASE = "v0.20.1";

export const CHECKS_A = {
  board: {
    id: "A1", title: "A killed run shows within 2 seconds", settles: "#349 and #358: the board and the play window say so when a run's process dies, though no file moves",
    otherwise: "In src/tui/App.tsx and the play window, look again at whether a running play's process is alive on every tick, in each view.",
  },
  half: {
    id: "A2", title: "Closing a terminal on a half-typed answer", settles: "#349 and #362: nothing half-typed is saved, and gw doesn't stay behind",
    otherwise: "An answer nobody finished would start work: fix the prompt's end-of-input handling in src/herdr/interactive.ts.",
  },
  clean: {
    id: "A3", title: "The installer on a clean folder", settles: "This commit installs on a Mac, with its Clay CLI, and starts a play",
    otherwise: "Don't release: new users can't install it.",
  },
  over: {
    id: "A4", title: `The installer over ${LAST_RELEASE}`, settles: "Updating keeps the factory as it was, and the new gw reads it",
    otherwise: "Don't release: an update would break an existing factory.",
  },
  upgrade: {
    id: "A5", title: `Upgrading from ${LAST_RELEASE} with a play open at each gate`, settles: "#354 and #340: plays that wait at Clarify, Gate A, mid-Build and Gate B finish on this commit",
    otherwise: "The output names the stop point; an expected failure there is in EXPECTED_FAILURES (scripts/upgrade-check.ts).",
  },
  notice: {
    id: "A6", title: "A desktop notice from a run you start", settles: "#356: macOS shows gw's notice when a play starts to wait",
    otherwise: "Turn notices.desktop off by default, or fix desktopCommand in src/core/notice-channels.ts.",
  },
  cron: {
    id: "A7", title: "A desktop notice from a scheduled run", settles: "#356: the documented cron line reaches the desktop too",
    otherwise: "Say in docs/guides/running-plays.mdx that a scheduled run on a Mac reaches Slack only.",
  },
  sleep: {
    id: "A8", title: "Sleep and wake during a run", settles: "#360: a run that slept goes on by itself, once, and isn't taken for dead",
    otherwise: "A closed laptop would stop or repeat work: fix the lease or the time limits in src/core/lease.ts and src/runner/headless.ts.",
  },
  herdr: {
    id: "A9", title: "The board and popups in a real Herdr", settles: "#362, #364 and #354: popups, windows and gw resume in a real Herdr, which the tests only imitate",
    otherwise: "Say which line was wrong, and hold the pull request it names.",
  },
} satisfies Record<string, Check>;

interface Done {
  code: number | null;
  output: string;
  late: boolean;
}

/** This environment without anything that reaches a real factory, Clay login, Herdr session or the user's settings. */
export function apart(dir: string, more: Record<string, string> = {}): Record<string, string> {
  const env = Object.fromEntries(Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined && !/^(HERDR|GW|GREENWARE|CLAY)_/.test(e[0])));
  return { ...env, GREENWARE_STATE_DIR: join(dir, "state"), CLAUDE_CONFIG_DIR: join(dir, "claude"), XDG_CONFIG_HOME: join(dir, "xdg"), GW_TWIN_WORKSPACE: "seeded", GW_NO_UPDATE_CHECK: "1", GW_NO_NOTICES: "1", NO_COLOR: "1", ...more };
}

async function run(argv: string[], o: { cwd: string; env: Record<string, string>; limit?: number; input?: string }): Promise<Done> {
  const p = Bun.spawn(argv, { cwd: o.cwd, env: o.env, stdin: o.input === undefined ? "ignore" : new Blob([o.input]), stdout: "pipe", stderr: "pipe" });
  let late = false;
  const timer = setTimeout(() => {
    late = true;
    p.kill("SIGKILL");
  }, o.limit ?? 120_000);
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  clearTimeout(timer);
  return { code: late ? null : code, output: out + err, late };
}

const main = join(REPO, "src", "cli", "main.ts");
export const gwHere = (args: string[], o: { cwd: string; env: Record<string, string>; limit?: number }) => run([process.execPath, main, ...args], o);

const tail = (s: string, n = 400) => s.trim().slice(-n);

/** Stops only processes whose command line names this temp folder: what a killed gw leaves behind. */
export function stopIn(dir: string): void {
  const ps = spawnSync("ps", ["-A", "-ww", "-o", "pid=,args="], { encoding: "utf8", timeout: 10_000 });
  for (const line of (ps.stdout ?? "").split("\n")) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!m || !m[2]!.includes(dir) || Number(m[1]) === process.pid) continue;
    try {
      process.kill(Number(m[1]), "SIGKILL");
    } catch {
      /* it exited first */
    }
  }
}

/** A stand-in for Claude Code: it waits SLOW seconds in Decompose, then writes the recorded files of its stage. */
const SLOW_CLAUDE = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "9.9.9 (Claude Code)"; exit 0; fi
if [ "$GW_STAGE" = decompose ]; then sleep "$SLOW"; fi
cp "$FIXTURES/$GW_STAGE"/*.json "$FIXTURES/$GW_STAGE"/*.md . 2>/dev/null
echo '{"type":"result","subtype":"success","is_error":false,"session_id":"check","result":"done"}'
`;

const REF = "acme/check-01";
const IDEA = ["idea", "acme", "lookalikes off last 45 days of closed-won, routed to AEs", "--id", "check-01"];

/** A throwaway factory with one client. `slow` makes its Decompose take that many seconds. */
async function factory(dir: string, o: { slow?: number; more?: Record<string, string> } = {}): Promise<{ root: string; env: Record<string, string> }> {
  mkdirSync(dir, { recursive: true });
  const root = join(dir, "factory");
  let more = o.more ?? {};
  if (o.slow !== undefined) {
    const claude = join(dir, "claude-stand-in");
    writeFileSync(claude, SLOW_CLAUDE, { mode: 0o755 });
    more = { ...more, GW_CLAUDE_BIN: claude, SLOW: String(o.slow), FIXTURES: join(REPO, "fixtures", "scripted", "lookalikes") };
  }
  const env = apart(dir, more);
  for (const [args, cwd] of [[["init", root, "--runner", o.slow === undefined ? "scripted" : "headless", "--clay", "twin"], dir], [["client", "add", "acme", "--domain", "acme.com", "--workspace-id", "ws_demo"], root]] as const) {
    const r = await gwHere([...args], { cwd, env });
    if (r.code !== 0) throw new Error(`gw ${args[0]} failed in a throwaway factory: ${tail(r.output)}`);
  }
  return { root, env };
}

interface Screen {
  text(): string;
  type(s: string): void;
  close(): void;
  exited: Promise<number>;
  kill(): void;
}

/** gw in a terminal of its own, as a person has it open. */
function screen(args: string[], o: { cwd: string; env: Record<string, string> }): Screen {
  let raw = "";
  const p = Bun.spawn([process.execPath, main, ...args], { cwd: o.cwd, env: { ...o.env, TERM: "xterm-256color" }, terminal: { cols: 150, rows: 40, data: (_t, d) => void (raw += Buffer.from(d).toString()) } });
  return {
    // eslint-disable-next-line no-control-regex
    text: () => raw.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "").replace(/\x1b\[[0-9;?>]*[A-Za-z]/g, " ").replace(/\s+/g, " "),
    type: (s) => void p.terminal!.write(s),
    close: () => p.terminal!.close(),
    exited: p.exited,
    kill: () => p.kill("SIGKILL"),
  };
}

async function until(test: () => boolean, limit: number): Promise<number | null> {
  const began = Date.now();
  while (Date.now() - began < limit) {
    if (test()) return Date.now() - began;
    await Bun.sleep(25);
  }
  return null;
}

const stateOf = (root: string) => JSON.parse(readFileSync(join(root, "plays", REF, "state.json"), "utf8")) as { stage: string; status: string; attempts?: { stage: string; outcome?: string }[] };

async function killedRun(work: string): Promise<Outcome> {
  const dir = join(work, "killed");
  const f = await factory(dir, { slow: 120 });
  const views = [["gw board", ["board"]], ["gw board --client acme", ["board", "--client", "acme"]], ["gw watch", ["watch", REF]]] as const;
  const p = Bun.spawn([process.execPath, main, ...IDEA], { cwd: f.root, env: f.env, stdout: "ignore", stderr: "ignore" });
  const open: Screen[] = [];
  try {
    const running = await until(() => existsSync(join(f.root, "plays", REF, "state.json")) && stateOf(f.root).status === "running", 20_000);
    if (running === null) throw new Error("the throwaway run didn't start");
    for (const [, args] of views) open.push(screen([...args], { cwd: f.root, env: f.env }));
    if ((await until(() => open.every((s) => /Decompose/.test(s.text())), 20_000)) === null) throw new Error("a view didn't open");
    await Bun.sleep(1_500);
    const gone = /stopped partway|interrupted|nothing is running it/;
    const early = open.findIndex((s) => gone.test(s.text()));
    if (early >= 0) throw new Error(`${views[early]![0]} said so before the run was killed`);
    p.kill("SIGKILL");
    await p.exited;
    const took = await Promise.all(open.map((s) => until(() => gone.test(s.text()), 8_000)));
    const why = views.map(([name], i) => `${name}: ${took[i] === null ? "NOT within 8 s" : `${(took[i]! / 1000).toFixed(1)} s`}`).join(", ");
    return { verdict: took.every((t) => t !== null && t <= 2_000) ? "pass" : "fail", why: `After the kill, ${why}.` };
  } finally {
    for (const s of open) s.kill();
    p.kill("SIGKILL");
    stopIn(dir);
  }
}

async function halfTyped(work: string): Promise<Outcome> {
  const dir = join(work, "half");
  const f = await factory(dir);
  const made = await gwHere(IDEA, { cwd: f.root, env: f.env });
  if (made.code !== 0) throw new Error(`gw idea failed: ${tail(made.output)}`);
  const files = ["questions.json", "state.json", "events.jsonl"].map((n) => join(f.root, "plays", REF, n));
  const read = () => files.map((p) => readFileSync(p, "utf8")).join("\0");
  const before = read();
  const s = screen(["herdr", "inbox", REF], { cwd: f.root, env: f.env });
  try {
    if ((await until(() => /› $/.test(s.text()), 20_000)) === null) throw new Error("the questions didn't open");
    s.type("only accounts in EM");
    if ((await until(() => s.text().includes("only accounts in EM"), 5_000)) === null) throw new Error("the typed text didn't show");
    s.close();
    const left = await Promise.race([s.exited.then(() => true), Bun.sleep(5_000).then(() => false)]);
    const same = read() === before;
    return left && same ? { verdict: "pass", why: "gw ended with the terminal, and nothing half-typed was saved." } : { verdict: "fail", why: `${left ? "" : "gw was still running 5 s after its terminal closed. "}${same ? "" : "The play's files changed."}`.trim() };
  } finally {
    s.kill();
    stopIn(dir);
  }
}

/** This commit (or an older one) as the release would pack it. */
function pack(work: string, ref: string): string {
  const file = join(work, `greenware-${ref.replace(/\W/g, "-")}.tar.gz`);
  const r = spawnSync("git", ["archive", "--prefix=greenware/", "-o", file, ref], { cwd: REPO, encoding: "utf8", timeout: 60_000 });
  if (r.status !== 0) throw new Error(`git archive ${ref} failed: ${tail(r.stderr)}. Run git fetch --tags`);
  return file;
}

interface Installed {
  dir: string;
  env: Record<string, string>;
  gw(args: string[], cwd?: string): Promise<Done>;
}

/** An install of its own: its own home, no Claude Code, Codex or Herdr changes, no shell profile. */
function place(dir: string): Installed {
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const env = {
    ...apart(dir), HOME: home, GREENWARE_HOME: join(home, ".greenware", "app"), GREENWARE_BIN: join(home, "bin"), GREENWARE_SKIP_CLAUDE: "1", GREENWARE_SKIP_SKILLS: "1", GREENWARE_SKIP_HERDR: "1",
    GREENWARE_NO_START: "1", GREENWARE_NO_PROFILE: "1", BUN_INSTALL_CACHE_DIR: process.env.BUN_INSTALL_CACHE_DIR ?? join(homedir(), ".bun", "install", "cache"),
  };
  return { dir, env, gw: (args, cwd = home) => run([join(env.GREENWARE_BIN, "gw"), ...args], { cwd, env }) };
}

async function install(at: Installed, ref: string, work: string): Promise<Done> {
  const script = spawnSync("git", ["show", `${ref}:scripts/install.sh`], { cwd: REPO, encoding: "utf8" });
  if (script.status !== 0) throw new Error(`no scripts/install.sh at ${ref}. Run git fetch --tags`);
  return run(["sh"], { cwd: at.dir, env: { ...at.env, GREENWARE_TARBALL: pack(work, ref) }, input: script.stdout, limit: 240_000 });
}

/** gw init, a client and a play that stops at its questions, on an installed gw. */
async function firstPlay(at: Installed, root: string): Promise<string | null> {
  for (const [args, cwd] of [[["init", root, "--runner", "scripted", "--clay", "twin"], undefined], [["client", "add", "acme", "--domain", "acme.com", "--workspace-id", "ws_demo"], root], [IDEA, root]] as const) {
    const r = await at.gw([...args], cwd);
    if (r.code !== 0) return `gw ${args[0]} exited ${r.code}: ${tail(r.output, 200)}`;
  }
  return null;
}

async function installClean(work: string): Promise<Outcome> {
  const at = place(join(work, "clean"));
  const r = await install(at, "HEAD", work);
  if (r.code !== 0) return { verdict: "fail", why: `The installer ${r.late ? "took over 4 minutes" : `exited ${r.code}`}: ${tail(r.output, 250)}` };
  const version = await at.gw(["--version"]);
  if (!version.output.includes(VERSION)) return { verdict: "fail", why: `gw --version says ${tail(version.output, 80)}, not ${VERSION}.` };
  const clay = await run([join(at.env.GREENWARE_STATE_DIR!, "clay-cli", "bin", "clay"), "--version"], { cwd: at.dir, env: at.env, limit: 30_000 }).catch((e: Error) => ({ code: null, output: e.message, late: false }));
  const problem = await firstPlay(at, join(at.dir, "factory"));
  if (problem || clay.code !== 0) return { verdict: "fail", why: problem ?? `The Clay CLI it installed doesn't start: ${tail(clay.output, 150)}` };
  return { verdict: "pass", why: `gw ${VERSION} and Clay CLI ${tail(clay.output, 20)} installed, and a first play reached its questions.` };
}

async function installOver(work: string): Promise<Outcome> {
  const at = place(join(work, "over"));
  const root = join(at.dir, "factory");
  const old = await install(at, LAST_RELEASE, work);
  if (old.code !== 0) throw new Error(`${LAST_RELEASE} itself didn't install (exit ${old.code}): ${tail(old.output, 200)}`);
  const problem = await firstPlay(at, root);
  if (problem) throw new Error(`${LAST_RELEASE} itself didn't start a play: ${problem}`);
  const tree = () => spawnSync("sh", ["-c", "find . -type f -exec cksum {} + | sort"], { cwd: root, encoding: "utf8", timeout: 30_000 }).stdout;
  const before = tree();
  const now = await install(at, "HEAD", work);
  if (now.code !== 0) return { verdict: "fail", why: `The installer ${now.late ? "took over 4 minutes" : `exited ${now.code}`}: ${tail(now.output, 250)}` };
  if (tree() !== before) return { verdict: "fail", why: "Installing changed files in the factory." };
  const version = await at.gw(["--version"]);
  const status = await at.gw(["status"], root);
  if (!version.output.includes(VERSION) || status.code !== 0 || !status.output.includes(REF)) return { verdict: "fail", why: `After the update gw --version says ${tail(version.output, 60)} and gw status exits ${status.code}: ${tail(status.output, 200)}` };
  return { verdict: "pass", why: `${LAST_RELEASE} became ${VERSION}, no factory file changed, and its play is still there.` };
}

async function upgrade(io: Io): Promise<Outcome> {
  const r = await run([process.execPath, join(REPO, "scripts", "upgrade-check.ts"), "--from", LAST_RELEASE], { cwd: REPO, env: process.env as Record<string, string>, limit: 420_000 });
  const lines = r.output.split("\n").filter((l) => /^[✓~✗]/.test(l)).map((l) => l.replace(/\s+/g, " ").replace(/ stopped there on the old gw/, "").replace(/, \d+ commands?, \d+s/, ""));
  // It keeps a failed play's folder, and prints the command that removes it.
  const left = r.output.split("\n").find((l) => l.startsWith("remove it with: "));
  if (left) io.say(`\nA5 kept the failed play's folder. When you're done with it, ${left}`);
  const why = lines.length ? `${lines.join("; ")}.` : tail(r.output, 300);
  return { verdict: r.code === 0 ? "pass" : r.code === 1 ? "fail" : "couldn't tell", why };
}

const MAC_ONLY = "This needs a Mac: run Part A there.";

/** A factory that sends desktop notices, though it replays recorded stages. */
async function noisy(dir: string): Promise<{ root: string; env: Record<string, string> }> {
  const f = await factory(dir);
  const config = join(f.root, "factory.yaml");
  writeFileSync(config, `${readFileSync(config, "utf8").trimEnd()}\nnotices:\n  desktop: true\n`);
  return f;
}
const without = (env: Record<string, string>, key: string) => Object.fromEntries(Object.entries(env).filter(([k]) => k !== key));

async function noticeByHand(work: string, io: Io): Promise<Outcome> {
  if (process.platform !== "darwin") throw new NotRun(MAC_ONLY);
  const f = await noisy(join(work, "notice"));
  await io.ask("  Watch the top right of your screen, then press Enter.");
  const r = await gwHere(IDEA, { cwd: f.root, env: without(f.env, "GW_NO_NOTICES") });
  if (r.code !== 0) throw new Error(`gw idea failed: ${tail(r.output)}`);
  const failed = join(f.root, ".greenware", "notices", "failed.jsonl");
  if (existsSync(failed)) return { verdict: "fail", why: `gw couldn't send it: ${tail(readFileSync(failed, "utf8"), 200)}` };
  const v = await saw(io, `  Did a notice "${REF} needs you" appear?`);
  return { verdict: v, why: v === "pass" ? "The notice appeared." : v === "fail" ? "gw sent it without an error, but nothing appeared. Check System Settings, Notifications, Script Editor." : "You weren't sure." };
}

export const CRON_MARK = "# greenware-release-check";
/** A crontab without this script's own lines; every other line stays as it is. */
export const withoutOurs = (tab: string): string => tab.split("\n").filter((l) => !l.endsWith(CRON_MARK)).join("\n");
const crontab = (args = ["-l"], input?: string) => spawnSync("crontab", args, { encoding: "utf8", input, timeout: input === undefined ? 15_000 : 60_000 });
/** The person's own lines. Anything but a crontab or a plain "no crontab" stops here: writing after it could lose them. */
export function cronLines(r: { status: number | null; stdout?: string; stderr?: string }): string {
  if (r.status === 0) return withoutOurs(r.stdout ?? "").trimEnd();
  if (r.status === 1 && /no crontab for/i.test(r.stderr ?? "")) return "";
  throw new NotRun("Your crontab couldn't be read, so nothing was added to it.");
}
function writeCrontab(tab: string): void {
  const r = crontab(tab.trim() ? ["-"] : ["-r"], tab);
  if (r.status !== 0) throw new Error(`crontab couldn't be changed: ${tail(r.stderr ?? "", 150)}`);
}
/** Takes this script's line out again, also one an interrupted run left. */
export function cleanCrontab(): void {
  const now = crontab();
  if (now.status === 0 && now.stdout.includes(CRON_MARK)) writeCrontab(withoutOurs(now.stdout));
}

async function noticeFromCron(work: string, io: Io): Promise<Outcome> {
  if (process.platform !== "darwin") throw new NotRun(MAC_ONLY);
  const dir = join(work, "cron");
  const f = await noisy(dir);
  // The play starts to wait while notices are off, so the scheduled command is the first to tell anyone.
  const r = await gwHere(IDEA, { cwd: f.root, env: f.env });
  if (r.code !== 0) throw new Error(`gw idea failed: ${tail(r.output)}`);
  const out = join(dir, "cron.txt");
  const job = join(dir, "job.sh");
  const settings = Object.entries(without(f.env, "GW_NO_NOTICES")).filter(([k]) => /^(GREENWARE_|GW_|CLAUDE_CONFIG|XDG_CONFIG)/.test(k)).map(([k, v]) => `export ${k}='${v}'`);
  writeFileSync(job, `#!/bin/sh\n[ -e '${out}' ] && exit 0\n${settings.join("\n")}\nexport GW_HOME='${f.root}'\n'${process.execPath}' '${main}' inbox --notify > '${out}.part' 2>&1\necho "exit $?" >> '${out}.part'\nmv '${out}.part' '${out}'\n`, { mode: 0o755 });
  const line = `* * * * * /bin/sh '${job}' ${CRON_MARK}`;
  io.say(`  This adds one line to your crontab, waits up to 75 seconds, and takes it out again:\n  ${line}\n  macOS may ask whether your terminal may administer this computer.`);
  if (!(await yes(io, "  Add it?"))) throw new Skipped("Not run: you didn't say yes.");
  const kept = cronLines(crontab());
  try {
    writeCrontab(`${kept ? `${kept}\n` : ""}${line}\n`);
    io.say("  Waiting for the next full minute. Watch the top right of your screen.");
    if ((await until(() => existsSync(out), 75_000)) === null) return { verdict: "fail", why: "cron never ran the line. macOS may be keeping cron from that folder: System Settings, Privacy & Security, Full Disk Access." };
  } finally {
    cleanCrontab();
  }
  const text = readFileSync(out, "utf8");
  if (!/exit 0\s*$/.test(text)) return { verdict: "fail", why: `The scheduled gw inbox --notify failed: ${tail(text, 250)}` };
  const v = await saw(io, `  Did a notice "${REF} needs you" appear?`);
  return { verdict: v, why: v === "pass" ? "The scheduled command ran, and its notice appeared." : v === "fail" ? `The scheduled command exited 0, but nothing appeared. It said: ${tail(text, 150)}` : "The scheduled command exited 0; you weren't sure about the notice." };
}

/** Notices when this process itself was asleep: the longest time between two ticks a second apart. */
export function sleepMeter(now: () => number = Date.now): { longest(): number; tick(): void } {
  let last = now();
  let most = 0;
  return {
    tick() {
      const t = now();
      most = Math.max(most, t - last);
      last = t;
    },
    longest: () => most,
  };
}

export async function sleepAndWake(work: string, io: Io, slow = 100, asleep = 45_000): Promise<Outcome> {
  const dir = join(work, "sleep");
  const f = await factory(dir, { slow });
  const p = Bun.spawn([process.execPath, main, ...IDEA], { cwd: f.root, env: f.env, stdout: "ignore", stderr: "ignore" });
  const meter = sleepMeter();
  const timer = setInterval(() => meter.tick(), 1_000);
  try {
    io.say(`  A run is going, and works for ${slow} seconds. Put the Mac to sleep NOW (Apple menu, Sleep), wait a full minute, and wake it.\n  Nothing else to do: this goes on by itself once the run ends.`);
    const done = await Promise.race([p.exited, Bun.sleep(15 * 60_000).then(() => null)]);
    meter.tick();
    const slept = meter.longest();
    if (slept < asleep) return { verdict: "couldn't tell", why: `The Mac slept for ${Math.round(slept / 1000)} s at most, which is too short to test. Run this one again: --only A8.` };
    const s = stateOf(f.root);
    const tries = (s.attempts ?? []).filter((a) => a.stage === "decompose").length;
    const good = done === 0 && s.stage === "clarify" && s.status === "waiting_human" && tries === 1;
    return { verdict: good ? "pass" : "fail", why: `After ${Math.round(slept / 1000)} s asleep the run ${done === null ? "never ended" : `exited ${done}`}; the play is at ${s.stage} (${s.status}) after ${tries} ${tries === 1 ? "try" : "tries"} of the stage that slept.` };
  } finally {
    clearInterval(timer);
    p.kill("SIGKILL");
    stopIn(dir);
  }
}

/** Why the installed gw isn't this checkout's, or null: its source has to be the same, file by file. */
export function notThisBuild(gw: string | null): string | null {
  if (!gw) return "gw isn't installed here.";
  // The installer's launcher names the folder it runs; a linked checkout is the file itself.
  const at = /exec bun .*"([^"]+)\/src\/cli\/main\.ts"/.exec(readFileSync(gw, "utf8"))?.[1] ?? resolve(realpathSync(gw), "..", "..", "..");
  const same = ["src", "herdr-plugin", "prompts"].every((d) => spawnSync("diff", ["-rq", join(at, d), join(REPO, d)], { encoding: "utf8", timeout: 30_000 }).status === 0);
  return same ? null : "The installed gw isn't built from this commit.";
}

async function herdr(work: string, io: Io, ran: Ran[], has: (command: string) => boolean): Promise<Outcome> {
  if (!Bun.which("herdr")) throw new NotRun("Herdr isn't installed here.");
  const wrong = notThisBuild(Bun.which("gw"));
  if (wrong) throw new NotRun(`${wrong} Herdr runs the installed gw, so install this commit first (step 1 of RELEASE-CHECKS.md). Then run: bun scripts/release-checks.ts a --only A9`);
  const f = await factory(join(work, "herdr"));
  for (const id of ["check-01", "check-02"]) {
    const r = await gwHere([...IDEA.slice(0, -1), id], { cwd: f.root, env: f.env });
    if (r.code !== 0) throw new Error(`gw idea failed: ${tail(r.output)}`);
  }
  await gwHere(["answer", "acme/check-02", "--defaults"], { cwd: f.root, env: f.env });
  const theirs = spawnSync("gw", ["--version"], { cwd: tmpdir(), encoding: "utf8", timeout: 20_000 });
  const installed = theirs.status === 0 ? theirs.stdout.trim() : "none";
  ran.push({ command: "gw --version", exitCode: theirs.status ?? -1, answer: installed });
  io.say(`  In another terminal, open a session of its own on a throwaway factory:\n\n    GW_HOME='${f.root}' GW_TWIN_WORKSPACE=seeded herdr --session gw-check\n`);
  const looks: [string, string, boolean][] = [
    ["prefix+m opens the board and shows acme/check-01 and acme/check-02", "board", true],
    ["prefix+i takes a long paste of several paragraphs whole, and Esc saves nothing (#362)", "idea popup", true],
    ["prefix+y on acme/check-02, in a small window, shows what Gate A approves before it asks (#362)", "gates popup", true],
    ["With both plays open, each window shows its own play, client and state after you run gw stop acme/check-01 (#364)", "windows", true],
    ["After herdr --session gw-check server stop and a new start, gw resume opens every stopped play's tab (#354)", "gw resume", has("resume")],
  ];
  const said: string[] = [];
  let worst: Outcome["verdict"] = "pass";
  for (const [question, name, here] of looks) {
    const v = here ? await saw(io, `  ${question}?`) : "couldn't tell";
    said.push(`${name}: ${here ? v : "not in this build"}`);
    if (v === "fail" || (v !== "pass" && worst === "pass")) worst = v;
  }
  io.say("  You can end it now: herdr --session gw-check server stop");
  return { verdict: worst, why: `${said.join("; ")}.` };
}

export async function partA(rec: Recorder, work: string, io: Io, only: (id: string) => boolean, has: (command: string) => boolean): Promise<void> {
  const C = CHECKS_A;
  const one = async (c: Check, body: (ran: Ran[]) => Promise<Outcome>) => {
    if (only(c.id)) await rec.run(c, body);
  };
  // A1 measures seconds, so nothing else runs beside it.
  await one(C.board, () => killedRun(work));
  await one(C.half, () => halfTyped(work));
  // These three take the longest and don't touch each other, so they run at the same time.
  const slow = ([[C.clean, () => installClean(work)], [C.over, () => installOver(work)], [C.upgrade, () => upgrade(io)]] as const).filter(([c]) => only(c.id));
  if (slow.length) io.say(`\n${slow.map(([c]) => c.id).join(", ")} run side by side now: one to three minutes, nothing to do.`);
  const settled = slow.map(([c, body]) => ({ c, began: Date.now(), result: body().then((o) => ({ o, ended: Date.now() }), (e: Error) => ({ o: { verdict: "couldn't tell", why: `The check itself broke: ${e.message}` } as Outcome, ended: Date.now() })) }));
  for (const { c, began, result } of settled) {
    const { o, ended } = await result;
    io.say(`\n── ${c.id}  ${c.title}`);
    rec.keep(c, { ...o, ran: [], seconds: Math.round((ended - began) / 1000) });
  }
  await one(C.notice, () => noticeByHand(work, io));
  await one(C.cron, () => noticeFromCron(work, io));
  await one(C.sleep, () => sleepAndWake(work, io));
  await one(C.herdr, (ran) => herdr(work, io, ran, has));
}

