#!/usr/bin/env bun
/**
 * The last checks before a release that need a Mac, a real Clay workspace, or eyes (ORCHID-734). RELEASE-CHECKS.md is
 * the one page to run it by. Only a maintainer runs Parts B and C on live Clay: an agent runs them on a twin factory.
 *
 * Usage: bun scripts/release-checks.ts <a|b|c|show> [--client <id>] [--factory <path>] [--only <ids>]
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Factory, loadClient, loadFactory, stateDir } from "../src/core/factory.ts";
import { runClay } from "../src/cli/claycli.ts";
import { Balance, IDLE, type Idle, idleBefore } from "./release-checks/balance.ts";
import { type Answer, Clay, Made, quote } from "./release-checks/clay.ts";
import { Credits } from "./release-checks/credits.ts";
import { CHECKS_A, cleanCrontab, gwHere, partA, REPO, stopIn } from "./release-checks/part-a.ts";
import { asksB, CHECKS_B, partB } from "./release-checks/part-b.ts";
import { CHECKS_C, MOST_CREDITS, MOST_RUNS, PartC, type Waits, where } from "./release-checks/part-c.ts";
import { Damaged, exitCode, type Io, mark, onlyOne, type Ran, readReport, Recorder, StopPart, terminalIo, when, workspaceCode } from "./release-checks/record.ts";

export const USAGE = `usage: bun scripts/release-checks.ts <a|b|c|show> [options]

  a     on your Mac: no Clay login, no credits, about 12 minutes
  b     live Clay, read only: about 11 minutes, no credits expected
  c     live Clay, on throwaway workflows in a TEST workspace: about 15 minutes, free by Clay's
        prices, and it starts no run that could take it past ${MOST_CREDITS} credits by those prices
  show  what is settled so far

  --client <id>     the client whose Clay login b or c uses
  --factory <path>  the factory that client is in (default: the one gw uses here)
  --only <ids>      just these checks of Part A or B, like A1,A8 or B12; every other result stays,
                    and B10 is made anew
  --help            print this and exit

b and c show every command before it is sent, and wait for a yes. Everything lands in one file, safe to hand to an
agent: .agent-artifacts/release-checks/results.json. A no keeps the result a check already has on this commit, for this
client. Every run of b reads the balance a few times before its first command and after its last. B10 fails when
Clay's own answers name a cost. When only the balance fell it can't tell, because the workspace may have spent that itself.
Exit 0: all passed. 1: something failed. 3: nothing failed, but something is still open. 2: it couldn't start, or it
stopped halfway.`;

export interface Options {
  part: "a" | "b" | "c" | "show";
  client?: string;
  factory?: string;
  only?: string[];
}

/** The arguments, or why they can't be used. */
export function parseArgs(argv: string[]): Options | string {
  const [part, ...rest] = argv;
  if (part !== "a" && part !== "b" && part !== "c" && part !== "show") return part ? `there is no part "${part}"` : "name a part: a, b, c or show";
  const o: Options = { part };
  for (let i = 0; i < rest.length; i += 2) {
    const [flag, value] = [rest[i]!, rest[i + 1]];
    if (!value || value.startsWith("--")) return `${flag} needs a value`;
    if (flag === "--client") o.client = value;
    else if (flag === "--factory") o.factory = value;
    else if (flag === "--only") o.only = value.toUpperCase().split(",");
    else return `there is no ${flag}`;
  }
  if ((part === "b" || part === "c") && !o.client) return `Part ${part.toUpperCase()} needs --client <id>`;
  if (o.only && part !== "a" && part !== "b") return "--only is for Parts A and B: the checks of Part C build on each other, so say no to the ones you don't need";
  const strange = o.only?.find((id) => !Object.values(part === "a" ? CHECKS_A : CHECKS_B).some((c) => c.id === id));
  return strange ? `Part ${part.toUpperCase()} has no check ${strange}` : o;
}

export interface Setting {
  io: Io;
  /** Where the results go. */
  out: string;
  /** Where the list of made things and what they cost are kept: outside the checkout, which may be deleted. */
  keep: string;
  waits?: Waits;
  /** How often B10 reads the balance while nothing runs. */
  idle?: Idle;
  /** How long the Clay CLI may take to start. */
  starts?: number;
}

/** What an interrupt has to put away: the folder and the processes of Part A. */
let putAway = () => {};

const git = (args: string[]) => (spawnSync("git", args, { cwd: REPO, encoding: "utf8", timeout: 20_000, maxBuffer: 256 * 1024 * 1024 }).stdout ?? "").trim();
/**
 * What the checks run on: the commit, and which changes are on top of it, so two different states never share a name.
 * A new file under scripts/ or src/ is a change too. Empty when git can't say, and then no earlier result is kept.
 */
export function standing(repo = REPO): string {
  const ask = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd: repo, encoding: "utf8", timeout: 20_000, maxBuffer: 256 * 1024 * 1024 });
    return r.status === 0 && !r.error ? r.stdout : null;
  };
  const [commit, changes, added] = [ask("rev-parse", "--short=12", "HEAD"), ask("diff", "HEAD", "--binary"), ask("ls-files", "-z", "--others", "--exclude-standard", "--", "scripts", "src")];
  if (!commit || changes === null || added === null) return "";
  if (!changes && !added) return commit.trim();
  const hash = createHash("sha256").update(changes);
  try {
    for (const file of added.split("\0").filter(Boolean)) hash.update(`\0${file}\0`).update(readFileSync(join(repo, file)));
  } catch {
    return "";
  }
  return `${commit.trim()} with uncommitted changes (${hash.digest("hex").slice(0, 8)})`;
}

/** Which gw commands this checkout has: some checks are about commands that are still in open pull requests. */
function commands(): (command: string) => boolean {
  const help = new Map<string, string>();
  return (command) => {
    const topic = command.split(" ")[0]!;
    if (!help.has(topic)) help.set(topic, spawnSync(process.execPath, [join(REPO, "src", "cli", "main.ts"), "help", topic], { cwd: tmpdir(), encoding: "utf8", timeout: 20_000 }).stdout ?? "");
    return new RegExp(`^\\s*gw ${command}(?![\\w-])`, "m").test(help.get(topic)!);
  };
}

/**
 * Opens a client's Clay login: reads which workspace it is, shows it, and goes on only when the person types the
 * client's name. A login that opens another workspace than the client's own is refused.
 */
async function openClient(part: "b" | "c", f: Factory, clientId: string, made: Made, rec: Recorder, io: Io, starts = 20_000): Promise<{ clay: Clay; balance: Answer; role: string }> {
  const client = loadClient(f, clientId);
  const clay = new Clay(f, client, part, made, io);
  rec.known = clay.known = [client.id, client.name, client.domain ?? ""];
  if (clay.simulated) io.say("SIMULATED CLAY: a rehearsal. Nothing here reaches Clay, and its results are kept apart.");
  else {
    const v = runClay(["--version"], { timeout: starts });
    if ((v.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") throw new StopPart(`Greenware's Clay CLI didn't answer in ${starts / 1000} seconds. This computer may be busy: wait a little, then run this again.`);
    if (v.status !== 0) throw new StopPart("Greenware's Clay CLI isn't installed here, or doesn't start. Run: gw update");
  }
  if (!client.clayWorkspaceId) throw new StopPart(`${client.id} has no pinned workspace. Run: gw client login ${client.id}`);
  await clay.agree([["whoami"], ["credits", "balance"]], `First, which workspace this login opens${part === "b" ? ". The balance is read a few times before the first command and after the last, also after a stop, to see whether anything was spent" : ""}:`);
  const who = clay.whoami();
  rec.known = clay.known = [...clay.known, ...who.words, client.clayWorkspaceId];
  if (who.id !== client.clayWorkspaceId) throw new StopPart(`${client.id}'s login opens "${who.name}" (${who.id}), but the client is pinned to ${client.clayWorkspaceId}. Nothing more was sent.`);
  clay.workspace = who.id;
  io.say(`\n  Client:     ${client.name} (${client.id})\n  Workspace:  ${who.name} (${who.id})\n  Your role:  ${who.role}`);
  if (part === "c") io.say(`\n  Part C makes three workflows and one saved audience here, starts at most ${MOST_RUNS} runs, and removes all of it again after a last yes from you.\n  EXPECTED COST: 0 credits, because code steps are free.\n  LIMIT: ${MOST_CREDITS} credits by Clay's own prices. A run that could go past that isn't started.\n  If Clay charges a run more than its price, that shows only afterwards. Then Part C can end above ${MOST_CREDITS}, and it starts no more runs once it sees that.`);
  const typed = ((await io.ask(`\n  To go on, type the client's name (${client.name}): `)) ?? "").trim().toLowerCase();
  if (typed !== client.name.toLowerCase()) throw new StopPart("Stopped: that isn't the client's name. Nothing more was sent.");
  const ran: Ran[] = [];
  return { clay, balance: clay.run(ran, ["credits", "balance"]), role: who.role };
}

/** What Part C used here before. A damaged record stops it, because what is left of the credits is unknown then. */
function openCredits(path: string, made: Made, workspace: string, io: Io): Credits {
  try {
    return new Credits(path, workspace, made.knows(workspace));
  } catch (e) {
    if (!(e instanceof Damaged)) throw e;
    const left = made.left(workspace).filter((t) => t.kind !== "trigger");
    io.say(left.length ? "\nStill in Clay, as far as this script knows:" : "\nAs far as this script knows, nothing of it is left in Clay.");
    for (const t of left) io.say(`  ${where(t)}`);
    throw new StopPart(`The record of what Part C used is damaged: ${path}\nNothing was run. Rename that file, then run Part C again. It first removes what is left in Clay, then asks whether to allow ${MOST_CREDITS} new credits.`);
  }
}

export async function main(argv: string[], s: Setting): Promise<number> {
  const { io } = s;
  if (argv.includes("--help") || argv.includes("-h")) {
    io.say(USAGE);
    return 0;
  }
  const o = parseArgs(argv);
  if (typeof o === "string") {
    io.say(`release-checks: ${o}\n\n${USAGE}`);
    return 2;
  }
  const results = join(s.out, "results.json");
  if (o.part === "show") return show(results, io);

  const commit = standing();
  let release = () => {};
  try {
    // Without a person at the keyboard nobody can see the workspace or say yes.
    if (!io.isTerminal) throw new StopPart("Run this yourself in a terminal: it asks before everything that matters.");
    release = onlyOne(s.keep);
    if (o.part === "a") {
      const rec = new Recorder(results, "live", commit, io);
      const work = realpathSync(mkdtempSync(join(tmpdir(), "gw-release-check-")));
      putAway = () => {
        if (process.platform === "darwin") cleanCrontab();
        stopIn(work);
        rmSync(work, { recursive: true, force: true });
      };
      // An interrupted run may have left its line in the crontab.
      if (process.platform === "darwin") cleanCrontab();
      const has = commands();
      await partA(rec, work, io, (id) => !o.only || o.only.includes(id), has);
      return end(rec, io);
    }
    const f = loadFactory(o.factory && resolve(o.factory));
    const simulated = f.config.clay === "twin";
    const rec = new Recorder(simulated ? join(s.out, "rehearsal.json") : results, simulated ? "simulated" : "live", commit, io);
    const made = new Made(join(s.keep, simulated ? "made-rehearsal.json" : "made.json"));
    const { clay, balance, role } = await openClient(o.part, f, o.client!, made, rec, io, s.starts);
    rec.workspace = workspaceCode(s.keep, clay.workspace);
    if (o.part === "b") {
      const has = commands();
      const idle = s.idle ?? (simulated ? { ...IDLE, reads: 0 } : IDLE);
      const compared = new Balance(rec, clay, CHECKS_B.credits, asksB(has), o.only?.join() === CHECKS_B.credits.id ? [balance] : await idleBefore(clay, balance, idle));
      clay.beforeSend = () => compared.open();
      // Also when it stops halfway, or on Ctrl-C: then without a long wait.
      putAway = () => {
        clay.timeout = 20_000;
        clay.retries = 1;
        compared.close();
      };
      await partB(rec, clay, compared, (args) => gwHere(args, { cwd: f.root, env: { ...(process.env as Record<string, string>), GW_HOME: f.root } }), has, {
        only: o.only,
        command: (id) => `bun scripts/release-checks.ts b --client ${quote(o.client!)}${o.factory ? ` --factory ${quote(o.factory)}` : ""} --only ${id}`,
      });
      await compared.settle(idle);
      compared.close();
    } else {
      const credits = openCredits(join(s.keep, simulated ? "credits-rehearsal.json" : "credits.json"), made, clay.workspace, io);
      const c = new PartC(rec, clay, credits, s.waits ?? { appear: 60_000, absent: 20_000, every: 2_000, settle: simulated ? 0 : 60_000 });
      // However it ends, it says what it left in Clay.
      putAway = () => c.leave();
      await c.start(role);
      await c.all();
    }
    return end(rec, io);
  } catch (e) {
    io.say(`\nrelease-checks: ${e instanceof Damaged ? `The list of what Part C made is damaged: ${e.path}\nNothing was run. Look in Clay for names that start with [GREENWARE CHECK] and delete them. Then rename that file, and run this again.` : e instanceof Error ? e.message : String(e)}`);
    return 2;
  } finally {
    putAway();
    putAway = () => {};
    release();
  }
}

function end(rec: Recorder, io: Io): number {
  io.say(`\n${rec.done.map((r) => `${mark(r.verdict)} ${r.id}  ${r.verdict.padEnd(13)} ${r.title}${rec.kept.has(r.id) ? `  (from ${when(r)})` : ""}${r.answer ? `\n      ${r.answer}` : ""}`).join("\n")}\n\nResults: ${rec.path}`);
  return exitCode(rec.done) || (rec.failed ? 3 : 0);
}

/** Every check of the page, settled or not. */
function show(path: string, io: Io): number {
  const { results, creditsUsed } = readReport(path, "live");
  const all = [CHECKS_A, CHECKS_B, CHECKS_C].flatMap((c) => Object.values(c));
  const head = git(["rev-parse", "--short=12", "HEAD"]);
  const old = results.filter((r) => r.commit !== head);
  for (const c of all) {
    const r = results.find((x) => x.id === c.id);
    io.say(`${r ? mark(r.verdict) : "·"} ${c.id.padEnd(4)}${(r?.verdict ?? "not run").padEnd(14)}${c.title}${r ? `  (${when(r)}${r.commit !== head ? `, on ${r.commit || "an unknown commit"}` : ""})` : ""}${r?.answer ? `\n      ${r.answer}` : ""}`);
  }
  if (old.length) io.say(`\n${old.length} of these results ${old.length === 1 ? "is" : "are"} from another commit than ${head}, the one you have now. Run those parts again.`);
  // Part C has a client of its own, so only within one part two workspaces are a mix-up.
  for (const [part, checks] of [["B", CHECKS_B], ["C", CHECKS_C]] as const) {
    const ids = Object.values(checks).map((c) => c.id as string);
    const clients = new Set(results.filter((r) => ids.includes(r.id)).flatMap((r) => r.workspace ?? [])).size;
    if (clients > 1) io.say(`\nThe results of Part ${part} come from ${clients} different Clay workspaces: some checks were run with another client.`);
  }
  if (creditsUsed) io.say(`\nClay charged ${creditsUsed.partC} credits for Part C${creditsUsed.counted > creditsUsed.partC ? `, and it may become ${creditsUsed.counted}: not every charge was final` : ""}.`);
  io.say(existsSync(path) ? `\nResults: ${path}` : "\nNothing was run yet.");
  return exitCode(results) || (results.length < all.length || old.length ? 3 : 0);
}

if (import.meta.main) {
  const io = terminalIo();
  process.on("SIGINT", () => {
    io.say("\nInterrupted. What finished is kept.");
    putAway();
    process.exit(130);
  });
  const code = await main(process.argv.slice(2), { io, out: join(REPO, ".agent-artifacts", "release-checks"), keep: join(stateDir(), "release-checks") });
  io.close();
  process.exit(code);
}
