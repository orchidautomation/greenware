/**
 * A play is saved whole or not at all (ORCHID-753), at every stop of a play: with a line of .gitignore over one of its
 * files, with a file git mustn't get or that is damaged, and gone on with on a second computer that lacks a file. What gw
 * says about it works the first time, and no file GitHub has ever differs from the one here.
 *
 * GW_KEPT_OUT=all runs every case, GW_KEPT_OUT=2/4 the second quarter of them; without it, a spread of them.
 */
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { acceptFindings, advance, resetForRetry } from "../src/core/engine.ts";
import type { Factory } from "../src/core/factory.ts";
import { beforeRun, keepOutOfGit } from "../src/core/kept-out.ts";
import { neededFiles } from "../src/core/needed-files.ts";
import { playFileKind, SAVED_PLAY_FILES, SAVED_PLAY_SAMPLES } from "../src/core/play-files.ts";
import { appendEvent, createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion } from "../src/core/questions.ts";
import { playBranch, readSave, saveLine, saveNow } from "../src/core/record-git.ts";
import { readRep, saveReps, WHO_NODE } from "../src/core/reps.ts";
import { sendingLines } from "../src/core/save-choice.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { decideShown, tempFactory } from "./helpers.ts";
import { onGitHub, PretendGitHub, reload, sent } from "./save-helpers.ts";

setDefaultTimeout(120_000);

const ref: PlayRef = { client: "acme", id: "p-01" };
const BRANCH = playBranch(ref);
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const STOPS = ["idea", "gate_a", "a_approved", "gate_b", "b_approved", "done"] as const;
type Stop = (typeof STOPS)[number];

// ------------------------------------------------------------------------------------------------ one play, a name in each file

/** The name that stands in one file and nowhere else. */
const planted = (file: string) => `Riley Zq${file.replace(/[^A-Za-z0-9]/g, "")}xNovak`;
type Json = Record<string, any>;

/** Runs the recorded stages, and writes a name into every file they leave, where gw's own texts quote it from. */
class Planting implements Runner {
  readonly name = "scripted";
  private readonly inner = new ScriptedRunner("lookalikes");
  async runStage(ctx: StageContext) {
    const done = await this.inner.runStage(ctx);
    if (done.ok) for (const file of filesIn(ctx.dir)) this.plant(ctx.dir, file);
    return done;
  }
  private plant(dir: string, file: string): void {
    const at = join(dir, file);
    const text = readFileSync(at, "utf8");
    const name = planted(file);
    if (text.includes(name) || file.startsWith("approvals/") || file === "contract.json" && !text.includes("assertions")) return;
    const json = (change: (x: Json) => void) => {
      const x = JSON.parse(text) as Json;
      change(x);
      writeFileSync(at, `${JSON.stringify(x, null, 2)}\n`);
    };
    const said: Record<string, () => void> = {
      "breakdown.json": () => json((x) => (x.job += ` for ${name}`)),
      "questions.json": () => json((x) => (x.questions[0].why += ` ${name} asked.`)),
      "requirements.json": () => json((x) => x.requirements.forEach((r: Json) => typeof r.answer === "string" && (r.answer += `, says ${name}`))),
      "audiences.json": () => json((x) => (x.roles[0].reason += ` ${name} made it.`)),
      "contract.json": () => json((x) => x.assertions.forEach((a: Json) => (a.statement += ` (${name})`))),
      "prereqs.json": () => json((x) => (x.fields[0].purpose += `, for ${name}`)),
      "verification.json": () => json((x) => x.verdicts.forEach((v: Json) => (v.evidence += `; checked with ${name}`))),
      "audit.json": () => json((x) => (x.findings[0].finding += `, says ${name}`)),
      "plan.md": () => writeFileSync(at, text.replace("reused as is", `reused as is, ${name} keeps it`).replace("## Risks\n", `## Risks\n- ${name} is away in July.\n`)),
      "workflow.mmd": () => writeFileSync(at, `${text.trimEnd()}\n%% ${name}\n`),
    };
    if (said[file]) said[file]();
    else if (file.endsWith(".md")) writeFileSync(at, `${text.trimEnd()}\n\n${name} knows more.\n`);
  }
}

/**
 * The same play with everything that makes gw write a file's text down again: a stage that fails and says why, a second
 * round of questions, a check that fails, a finding only a person can rule on, a to-do and a question for a person.
 */
class Troubled extends Planting {
  private readonly ran: Record<string, number> = {};
  override async runStage(ctx: StageContext) {
    const n = (this.ran[ctx.stage] = (this.ran[ctx.stage] ?? 0) + 1);
    if (ctx.stage === "plan" && n === 1) return { ok: false as const, error: `the plan leans on ${planted("research.md")}` };
    const done = await super.runStage(ctx);
    const edit = (file: string, change: (x: Json) => void) => {
      const x = JSON.parse(readFileSync(join(ctx.dir, file), "utf8")) as Json;
      change(x);
      writeFileSync(join(ctx.dir, file), `${JSON.stringify(x, null, 2)}\n`);
    };
    const read = { verify: "verification.md", audit: "audit.md", plan: "plan.md", research: "research.md", spec: "spec.md" }[ctx.stage as string];
    if (read) {
      ctx.onEvent?.("agent.text", { text: `I wrote down ${planted(read)}` });
      ctx.onEvent?.("agent.tool", { name: "Bash", input: { command: `gw clay audiences list --query "${planted(read)}"`, description: planted(read) } });
      ctx.onEvent?.("agent.result", { ok: true, result: `done, see ${planted(read)}` });
    }
    if (ctx.stage === "plan") {
      edit("prereqs.json", (x) => (x.external = [{ key: "access.crm", what: `Ask ${planted("prereqs.json")} for access to the CRM`, neededBy: "launch" }]));
      writeFileSync(join(ctx.dir, "needs-ruling.md"), `# Needs a ruling\n\n1. Should ${planted("needs-ruling.md")} get the tasks? Recommended: yes.\n`);
    }
    if (ctx.stage === "verify" && n === 1) edit("verification.json", (x) => Object.assign(x.verdicts[2], { status: "failed", evidence: `a customer of ${planted("verification.json")} surfaced`, fix: `leave out what ${planted("verification.json")} owns` }));
    if (ctx.stage === "audit" && n === 1) edit("audit.json", (x) => x.findings.push({ area: "safety", severity: "needs_human", finding: `${planted("audit.json")} has to agree to the cap`, fix: `ask ${planted("audit.json")}` }));
    return done;
  }
}

/** The files under a folder that an agent or a person wrote, from it. */
function filesIn(dir: string, at = dir): string[] {
  return readdirSync(at).flatMap((x) => {
    const p = join(at, x);
    if (statSync(p).isDirectory()) return /^(?:\.greenware|\.claude|attempts|logs|feedback|raw)$/.test(x) ? [] : filesIn(dir, p);
    return /\.(?:md|json|mmd)$/.test(x) && x !== "state.json" ? [relative(dir, p)] : [];
  });
}

const TROUBLED = ["at Gate A", "at the audit", "at Gate B", "at the end"] as const;
/** Takes a troubled play from its idea to the end; `stop` is called at each of its four stops, and ends it with "sent back". */
async function trouble(f: Factory, stop: (at: (typeof TROUBLED)[number]) => unknown): Promise<void> {
  const runner = new Troubled();
  const go = async (stage: string, status: string) => {
    const p = await advance(f, ref, { runner });
    expect([p.stage, p.status, p.statusMessage]).toEqual([stage as typeof p.stage, status as typeof p.status, p.statusMessage]);
  };
  createPlay(f, "acme", "lookalikes off the last 45 days of closed-won", { id: "p-01" });
  await go("clarify", "waiting_human");
  answerQuestion(f, ref, "Q1", "Only Canada, and only companies with a sales team");
  acceptAllDefaults(f, ref);
  await go("plan", "blocked");
  resetForRetry(f, ref);
  await go("gate_a", "gate");
  if (stop("at Gate A") === "sent back") return;
  decideShown(f, ref, { gate: "A", decision: "approved", by: "sam", comment: "1: yes, they get the tasks", asIs: true });
  await go("audit", "manual");
  stop("at the audit");
  acceptFindings(f, ref, { comment: "The cap is agreed with the client", by: "sam" });
  expect(loadPlay(f, ref).stage).toBe("gate_b");
  if (stop("at Gate B") === "sent back") return;
  decideShown(f, ref, { gate: "B", decision: "approved", by: "sam", acceptUnverified: "The twin has no holdout data", ackNoStandards: true, ackTodos: ["access.crm"] });
  await go("document", "done");
  stop("at the end");
}

const work = mkdtempSync(join(tmpdir(), "gw-kept-out-"));
const at = {} as Record<Stop | (typeof TROUBLED)[number], string>;
beforeAll(async () => {
  const t = tempFactory({ gold: true });
  try {
    const runner = new Planting();
    const here = (stop: Stop) => {
      cpSync(t.f.root, (at[stop] = join(work, stop)), { recursive: true });
      const sent = [...new Bun.Glob("**/*").scanSync({ cwd: playDir(t.f, ref) })].filter((x) => playFileKind(x) === "saved" && !x.startsWith("feedback/") && !ALWAYS.includes(x));
      expect([stop, sent.sort()]).toEqual([stop, upTo(stop).sort()]);
    };
    createPlay(t.f, "acme", "lookalikes off the last 45 days of closed-won", { id: "p-01" });
    await advance(t.f, ref, { runner });
    here("idea");
    acceptAllDefaults(t.f, ref);
    const a = await advance(t.f, ref, { runner });
    expect([a.stage, a.status, a.statusMessage]).toEqual(["gate_a", "gate", expect.any(String)]);
    here("gate_a");
    decideShown(t.f, ref, { gate: "A", decision: "approved", by: "sam" });
    here("a_approved");
    const b = await advance(t.f, ref, { runner });
    expect([b.stage, b.status, b.statusMessage]).toEqual(["gate_b", "gate", expect.any(String)]);
    here("gate_b");
    decideShown(t.f, ref, { gate: "B", decision: "approved", by: "sam", acceptUnverified: "The twin has no holdout data", ackNoStandards: true });
    here("b_approved");
    const d = await advance(t.f, ref, { runner });
    expect([d.stage, d.status, d.statusMessage]).toEqual(["document", "done", d.statusMessage]);
    here("done");
  } finally {
    t.cleanup();
  }
  const u = tempFactory({ gold: true });
  try {
    await trouble(u.f, (stop) => cpSync(u.f.root, (at[stop] = join(work, stop.replaceAll(" ", "-"))), { recursive: true }));
    // The play did all of it: each name is in a record of gw's own on this computer.
    const own = ["state.json", "events.jsonl", "setup.json", "questions-round-1.json", ...new Bun.Glob("feedback/*").scanSync({ cwd: playDir(u.f, ref) })].map((x) => readFileSync(join(playDir(u.f, ref), x), "utf8")).join("\n");
    for (const x of COPIED) expect([x, own.includes(planted(x))]).toEqual([x, true]);
  } finally {
    u.cleanup();
  }
});
afterAll(() => rmSync(work, { recursive: true, force: true }));

// ------------------------------------------------------------------------------------------------ one case

let hub: PretendGitHub;
let n = 0;
let on: Factory | null = null;
afterEach(async () => {
  if (on && readSave(on, ref)) await sent(on, ref);
  on = null;
  hub?.close();
});

/** The factory as it was at a stop, on the person's computer, with GitHub chosen and nothing of the play saved. `change` comes before the first save. */
async function factoryAt(stop: keyof typeof at, change: (dir: string) => void): Promise<Factory> {
  hub = new PretendGitHub();
  const root = join(work, `case-${++n}`);
  cpSync(at[stop], root, { recursive: true });
  const aside = join(work, `aside-${n}`);
  renameSync(join(root, "plays"), aside);
  if (existsSync(join(root, "index"))) renameSync(join(root, "index"), `${aside}-index`);
  // What Gate B adds for the whole client comes with this play, not with the choice.
  const shared = ["answers.jsonl", "answers.md", "audience-recipes.json", "audiences.md"].filter((x) => existsSync(join(root, "clients/acme", x)));
  for (const x of shared) renameSync(join(root, "clients/acme", x), `${aside}-${x}`);
  mkdirSync(join(root, "plays"));
  await onGitHub(reload({ root } as Factory));
  rmSync(join(root, "plays"), { recursive: true });
  renameSync(aside, join(root, "plays"));
  if (existsSync(`${aside}-index`)) {
    rmSync(join(root, "index"), { recursive: true, force: true });
    renameSync(`${aside}-index`, join(root, "index"));
  }
  for (const x of shared) renameSync(`${aside}-${x}`, join(root, "clients/acme", x));
  const f = reload({ root } as Factory);
  change(playDir(f, ref));
  return f;
}

/** Everything GitHub has: each version of each file with its path, each commit message, each pull request. */
function onHub(): string {
  const objects = hub.git(["rev-list", "--all", "--objects"], hub.bare).trim().split("\n");
  const blobs = Bun.spawnSync(["git", "cat-file", "--batch"], { cwd: hub.bare, stdin: Buffer.from(objects.map((x) => x.split(" ")[0]).join("\n")), env: process.env }).stdout.toString();
  return [objects.join("\n"), blobs, hub.git(["log", "--all", "--format=%an %ae %B"], hub.bare), ...hub.state.pulls.map((p) => `PULL REQUEST ${p.title}\n${p.body}`)].join("\n");
}
/** The files of a folder by their text; only those a save sends, when asked. */
const snapshotOf = (dir: string, only?: "saved") => Object.fromEntries([...new Bun.Glob("**/*").scanSync({ cwd: dir, dot: true })].filter((x) => !only || playFileKind(x) === only).sort().map((x) => [x, readFileSync(join(dir, x), "utf8")]));

/** Where on GitHub a name is, so that a failure says it. */
function whereOnHub(name: string): string[] {
  if (!onHub().includes(name)) return [];
  const inFiles = hub.branches().flatMap((b) => hub.files(b).filter((p) => hub.file(b, p).includes(name)).map((p) => `${b}:${p}`));
  const inPulls = hub.state.pulls.filter((p) => `${p.title}\n${p.body}`.includes(name)).map((p) => `pull request ${p.number}`);
  return [...inFiles, ...inPulls, ...(inFiles.length + inPulls.length ? [] : ["an older version or a commit message"])];
}

/** A branch on a second computer, which has what the person takes there by hand: gw's secret, the twin, the client's own lists. */
function secondComputer(f: Factory, branch = BRANCH): Factory {
  const root = join(work, `clone-${n}`);
  hub.git(["clone", "--quiet", "--branch", branch, hub.bare, root]);
  for (const x of [".greenware/secret", ".greenware/twin", "clients/acme/gold", "clients/acme/suppression"]) if (existsSync(join(f.root, x))) cpSync(join(f.root, x), join(root, x), { recursive: true });
  return reload({ root } as Factory);
}

/** Runs a command gw printed, as a person who copies it. */
function type(f: Factory, command: string): { code: number; said: string } {
  const args = [...command.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!).slice(1);
  const r = Bun.spawnSync(["bun", MAIN, ...args], { env: { ...process.env, GW_HOME: f.root, GW_NO_UPDATE_CHECK: "1", GW_RUNNER: "scripted", GW_CLAY: "twin" } });
  return { code: r.exitCode, said: r.stdout.toString() + r.stderr.toString() };
}
const printed = (message: string) => /gw (?:retry|reject|reopen) acme\/p-01(?: --(?:gate|to|from) \w+)*(?: --comment "[^"]*")?/.exec(message)?.[0];

/** Does what a message says, in its order. The command goes on with the play, so it may end at the next gate (exit 3). */
function doAs(f: Factory, message: string): void {
  const command = printed(message);
  if (!command) throw new Error(`no command in: ${message}`);
  for (const c of [...(/gw stop acme\/p-01 --comment "[^"]*"/.exec(message) ?? []), command]) {
    const r = type(f, c);
    if (r.code !== 0 && r.code !== 3) throw new Error(`${c}\nended with ${r.code}: ${r.said}\nafter: ${message}`);
  }
}

/** Goes on with a play to its end, doing what gw says when it stops. Each stop with what it said. */
async function goOn(f: Factory, runner: Runner = new ScriptedRunner("lookalikes")): Promise<string[]> {
  const stops: string[] = [];
  const follow = (message: string) => {
    stops.push(message);
    doAs(f, message);
  };
  for (let step = 0; step < 14; step++) {
    const play = loadPlay(f, ref);
    if (play.status === "done") return stops;
    if (play.status === "waiting_human") {
      try {
        acceptAllDefaults(f, ref);
      } catch (e) {
        const { message } = e as Error;
        // Questions that are new here are shown first, with the command that takes their defaults: no stop.
        const take = /gw answer acme\/p-01 --defaults --expect \w+/.exec(message)?.[0];
        if (take) type(f, take);
        else follow(message);
      }
    }
    else if (play.status === "gate") {
      try {
        const gate = play.stage === "gate_a" ? "A" : "B";
        decideShown(f, ref, { gate, decision: "approved", by: "sam", ...(gate === "B" ? { acceptUnverified: "The twin has no holdout data", ackNoStandards: true } : {}) });
      } catch (e) {
        follow((e as Error).message);
      }
    } else if (play.status === "blocked" || play.status === "manual") follow(play.statusMessage ?? "");
    else await advance(f, ref, { runner });
    if (stops.length > 2) break;
  }
  throw new Error(`the play never ended:\n${stops.join("\n")}\nnow ${loadPlay(f, ref).stage} ${loadPlay(f, ref).status}: ${loadPlay(f, ref).statusMessage}`);
}

/** Which file of the play a stop names as missing. */
const named = (stops: string[]) => stops.filter((s) => s.includes("missing from plays/acme/p-01/"));

// ------------------------------------------------------------------------------------------------ the cases

/** What each stop adds to the play's folder, of what a save sends. The base run checks that this is all of it. */
const FILES: Record<Stop, string[]> = {
  idea: ["breakdown.json", "breakdown.md", "questions.json", "questions.md"],
  gate_a: ["research.md", "requirements.json", "requirements.mmd", "audiences.json", "audience-counts.json", "spec.md", "contract.json", "plan.md", "prereqs.json", "golive.md", "workflow.mmd"],
  a_approved: ["approvals/A.json", "setup.json"],
  gate_b: ["build.json", "build.md", "build/graph.json", "workflow.built.mmd", "snapshot.json", "audience-live.json", "live-workflows.json", "verification.md", "verification.json", "audit.md", "audit.json"],
  b_approved: ["approvals/B.json", "next-time.json"],
  done: ["published.json", "function-contracts.json", "ops.md", "deliverables/README.md", "deliverables/workflow.mmd", "deliverables/briefs/reps.md", "deliverables/briefs/crm-admin.md", "deliverables/briefs/decision-maker.md"],
};
const MAY_NAME = ["spec.md", "contract.json", "golive.md", "plan.md", "prereqs.json", "audiences.json", "setup.json"];
/** The files whose text gw writes into records of its own as a play goes on. */
const COPIED = ["questions.json", "research.md", "plan.md", "prereqs.json", "needs-ruling.md", "verification.json", "verification.md", "audit.json", "audit.md"];
/** Without these a play isn't one: gw signs the first, and the other two are its log and what it was asked. */
const ALWAYS = ["state.json", "events.jsonl", "idea.md"];
const upTo = (stop: Stop) => STOPS.slice(0, STOPS.indexOf(stop) + 1).flatMap((s) => FILES[s]);
const needed = neededFiles("workflow");

type Case = [name: string, run: () => Promise<void>];
const cases: Case[] = [];

/** The files of the play a save sends, by path from the factory's root. */
const sentFrom = (f: Factory): string[] => [
  ...[...new Bun.Glob("**/*").scanSync({ cwd: playDir(f, ref) })].filter((x) => playFileKind(x) === "saved").map((x) => `plays/acme/p-01/${x}`),
  "index/acme/p-01.md", ...(existsSync(join(playDir(f, ref), "next-time.json")) ? ["clients/acme/lessons/p-01.md"] : []),
].sort();
/** GitHub has the whole play, and every file of it is the one here, byte for byte. */
function same(f: Factory): void {
  const of = (all: string[]) => all.filter((x) => /^(?:plays|index)\/|\/lessons\//.test(x)).sort();
  expect(of(hub.files(BRANCH)).filter((x) => !x.includes("p-02"))).toEqual(sentFrom(f));
  for (const x of sentFrom(f)) expect([x, hub.file(BRANCH, x)]).toEqual([x, readFileSync(join(f.root, x), "utf8")]);
}
/** Nothing of the play is on GitHub: no branch, no pull request and none of its texts. */
function nothing(files: readonly string[]): void {
  expect(hub.branches()).toEqual(["main"]);
  expect(hub.state.pulls).toEqual([]);
  for (const x of files) expect([x, whereOnHub(planted(x))]).toEqual([x, []]);
}
const ignore = (f: Factory, ...lines: string[]) => writeFileSync(join(playDir(f, ref), ".gitignore"), lines.map((x) => `${x}\n`).join(""));

/** The play on a second computer without some of its files, as a commit made by hand leaves it: it ends, or stops once and names them. */
async function without(stop: Stop, files: string[]): Promise<void> {
  on = await factoryAt(stop, () => {});
  expect(saveNow(on, ref).problem).toBeUndefined();
  same(on);
  const f = (on = await onGitHub(secondComputer(on)));
  for (const x of files) rmSync(join(playDir(f, ref), x));
  const stops = await goOn(f);
  expect(named(stops).length).toBeLessThanOrEqual(1);
  expect(stops).toEqual(named(stops));
  const missing = files.filter((x) => named(stops)[0]?.split(" missing ")[0]!.includes(x));
  for (const x of missing) expect(needed.has(x)).toBe(true);
  if (stop === "done") expect(stops).toEqual([]);
  if (/gate|approved/.test(stop)) for (const x of files) if (["spec.md", "contract.json", "plan.md", "workflow.mmd", "prereqs.json", "requirements.json"].includes(x) || (stop.includes("b") && ["verification.md", "verification.json", "audit.md", "audit.json", "snapshot.json"].includes(x))) expect([x, missing.includes(x)]).toEqual([x, true]);
}

for (const stop of STOPS) {
  const files = upTo(stop);
  for (const file of files.filter((x) => needed.has(x))) cases.push([`${stop}: ${file} isn't on the second computer`, () => without(stop, [file])]);
  for (const x of files.filter((x) => x.startsWith("approvals/"))) cases.push([`${stop}: ${x} isn't on the second computer`, async () => {
    on = await factoryAt(stop, () => {});
    expect(saveNow(on, ref).problem).toBeUndefined();
    on = await onGitHub(secondComputer(on));
    rmSync(join(playDir(on, ref), x));
    const stops = await goOn(on);
    // An approval that isn't there never counts, whatever else says so: the gate is asked again.
    expect(stops.length).toBe(stop === "done" ? 0 : 1);
    for (const s of stops) expect(s).toContain(`(no ${x}, which another computer may keep out of git)`);
  }]);
  cases.push([`${stop}: nothing no stage needs is on the second computer`, () => without(stop, files.filter((x) => !needed.has(x) && !x.startsWith("approvals/")))]);
  cases.push([`${stop}: only the play's state is on the second computer`, () => without(stop, files.filter((x) => !x.startsWith("approvals/")))]);

  cases.push([`${stop}: a line over any file, there or not, keeps the play here; without the line it goes whole`, async () => {
    on = await factoryAt(stop, () => {});
    const f = on;
    for (const x of [...SAVED_PLAY_FILES, ...SAVED_PLAY_SAMPLES]) {
      ignore(f, "# mine", `/${x}`);
      const r = saveNow(f, ref);
      expect([x, r.held, r.problem]).toEqual([x, true, `a play is saved whole or not at all, and line 2 of plays/acme/p-01/.gitignore (/${x}) keeps ${x} out of git. To save it, delete that line and run gw save acme/p-01`]);
    }
    nothing(files);
    expect(readFileSync(join(f.root, "index/acme/p-01.md"), "utf8")).toBe("# acme/p-01\n\n- Now: not saved\n");
    ignore(f);
    expect(type(f, "gw save acme/p-01").code).toBe(0);
    same(f);
    const before = hub.git(["rev-parse", BRANCH], hub.bare);
    // GitHub's copy from before stays as it was.
    ignore(f, "*.md");
    writeFileSync(join(playDir(f, ref), "breakdown.md"), "newer\n");
    expect(saveNow(f, ref)).toMatchObject({ held: true, behind: true });
    expect(hub.git(["rev-parse", BRANCH], hub.bare)).toBe(before);
  }]);

  cases.push([`${stop}: a rep's name in every file`, async () => {
    on = await factoryAt(stop, (dir) => {
      mkdirSync(join(dir, "../../../clients/acme/reps"), { recursive: true });
      writeFileSync(join(dir, "../../../clients/acme/reps/reps.json"), JSON.stringify({ reps: files.map((x) => ({ name: planted(x), email: "r@acme.example", ownerId: "0051x00000AbCdE" })) }));
    });
    expect(saveNow(on, ref).problem).toBeUndefined();
    const all = onHub();
    expect(all).not.toContain("r@acme.example");
    expect(all).not.toContain("reps/reps.json");
    on = await onGitHub(secondComputer(on));
    expect(await goOn(on)).toEqual([]);
  }]);

  for (const file of files) {
    cases.push([`${stop}: contacts in ${file}`, async () => {
      const who = "Dana Whitfield";
      const rows = Array.from({ length: 200 }, (_, i) => ({ first_name: who, last_name: `W${i}`, company: "Northwind" }));
      on = await factoryAt(stop, () => {});
      expect(saveNow(on, ref).problem).toBeUndefined();
      const p = join(playDir(on, ref), file);
      const text = readFileSync(p, "utf8");
      const signed = file.endsWith(".json") && typeof (JSON.parse(text) as Json).mac === "string";
      writeFileSync(p, file.endsWith(".json") ? text.replace(/^\s*\{/, `{ "rows": ${JSON.stringify(rows)},`) : `${text}\n${rows.slice(0, 6).map((_, i) => `| ${who} | +44 20 7946 0${100 + i} |`).join("\n")}\n`);
      // The plan has to hold the people it reaches and leaves out, so these files may name them (cli/private-files.ts).
      if (MAY_NAME.includes(file) && !signed) return expect(saveNow(on, ref).problem).toBeUndefined();
      await refused(file, who);
    }]);
    if (file.endsWith(".json")) cases.push([`${stop}: ${file} is damaged`, async () => {
      on = await factoryAt(stop, () => {});
      expect(saveNow(on, ref).problem).toBeUndefined();
      const p = join(playDir(on, ref), file);
      writeFileSync(p, readFileSync(p, "utf8").slice(0, -20));
      await refused(file, "", "is damaged: it can't be read as JSON");
    }]);
  }

  cases.push([`${stop}: what may be a key in every file of an agent's`, async () => {
    const key = "h7Gk29sLq0Zx84Vb1Nw6Rt3Yp5Md";
    const prose = files.filter((x) => x.endsWith(".md") && x !== "ops.md" && !(stop !== "idea" && ["spec.md", "plan.md", "golive.md", "verification.md", "audit.md"].includes(x)));
    on = await factoryAt(stop, (dir) => prose.forEach((x) => writeFileSync(join(dir, x), `${readFileSync(join(dir, x), "utf8")}\nid ${key}${x.length}\n`)));
    const r = saveNow(on, ref);
    expect(r.problem).toBeUndefined();
    expect([...(r.mayHoldKey ?? [])].sort()).toEqual(prose.map((x) => `plays/acme/p-01/${x}`).sort());
    on = await onGitHub(secondComputer(on));
    expect(await goOn(on)).toEqual([]);
  }]);
}

/** The play isn't saved because of this file, and what gw says to do about it works: its command, or the file put back. */
async function refused(file: string, who: string, why = ""): Promise<void> {
  const f = on!;
  const before = hub.git(["rev-parse", BRANCH], hub.bare);
  const line = saveLine(saveNow(f, ref));
  expect(line).toContain(`plays/acme/p-01/${file} ${why}`.trim());
  expect(line).toContain("GitHub has this play as it was at an earlier save");
  expect(line).not.toContain("add the file to .gitignore");
  expect(hub.git(["rev-parse", BRANCH], hub.bare)).toBe(before);
  if (who) expect(whereOnHub(who)).toEqual([]);
  if (!printed(line.replace(/gw save.*/, ""))) return;
  doAs(f, line);
  expect(await goOn(f)).toEqual([]);
  await sent(f, ref);
  expect(saveNow(f, ref).problem).toBeUndefined();
  if (who) expect(whereOnHub(who)).toEqual([]);
  same(f);
}

for (const stop of TROUBLED) for (const x of COPIED) cases.push([`a play with trouble, ${stop}: a line over ${x}, which gw copies`, async () => {
  on = await factoryAt(stop, (dir) => writeFileSync(join(dir, ".gitignore"), `/${x}\n`));
  const f = on;
  expect(saveNow(f, ref).held).toBe(true);
  // Gone by hand, it still says so elsewhere.
  rmSync(join(playDir(f, ref), x), { force: true });
  expect(saveNow(f, ref).held).toBe(true);
  nothing(COPIED);
  ignore(f);
  expect(saveNow(f, ref).problem).toBeUndefined();
  same(f);
}]);

cases.unshift(["a question gw deletes once a person ruled on it, and a finding the play is sent back for: neither goes with a later save", async () => {
  for (const file of ["needs-ruling.md", "verification.json"]) {
    const t = tempFactory({ gold: true });
    try {
      hub = new PretendGitHub();
      const f = await onGitHub(t.f);
      mkdirSync(join(f.root, "plays/acme"), { recursive: true });
      writeFileSync(join(f.root, "plays/acme/.gitignore"), `/p-01/${file}\n`);
      await trouble(f, (stop) => {
        expect(readSave(f, ref)).toMatchObject({ held: true });
        if (stop === (file === "needs-ruling.md" ? "at Gate A" : "at Gate B")) {
          decideShown(f, ref, stop === "at Gate A" ? { gate: "A", decision: "rejected", by: "sam", comment: "1: yes, they get the tasks. And leave out Canada" } : { gate: "B", decision: "rejected", to: "build", by: "sam", comment: "Leave out the companies the last test named" });
          if (stop === "at Gate A") expect(existsSync(join(playDir(f, ref), file))).toBe(false);
          expect(saveNow(f, ref).held).toBe(true);
          return "sent back";
        }
      });
      nothing(COPIED);
    } finally {
      t.cleanup();
      hub.close();
    }
  }
}]);

cases.unshift(["an approval changed by hand is named, never left out, and the play's other files stay here too", async () => {
  on = await factoryAt("at Gate B", (dir) => {
    const at = join(dir, "approvals/A.json");
    writeFileSync(at, readFileSync(at, "utf8").replace(/"by": "[^"]*"/, '"by": "mallory"'));
  });
  const r = saveNow(on, ref);
  expect(r.held).toBe(true);
  expect(r.problem).toStartWith("plays/acme/p-01/approvals/A.json failed signature verification (edited by hand?). This file is the record of Gate A's approval");
  expect(r.problem).not.toContain(".gitignore");
  nothing(COPIED);
}]);

cases.unshift(["saved, merged, pulled and gone on with: every file of the play is the one here, byte for byte", async () => {
  on = await factoryAt("a_approved", () => {});
  let f = on;
  const git = (...args: string[]) => hub.git(args, f.root);
  // A line of the log nobody can read is a line of it all the same.
  const log = join(playDir(f, ref), "events.jsonl");
  writeFileSync(log, `${readFileSync(log, "utf8")}{"ts": "2026-01-01T00:0\nnot an event\n`);
  for (const step of ["here", "on the second computer"]) {
    expect(saveNow(f, ref).problem).toBeUndefined();
    same(f);
    hub.merge(BRANCH);
    const before = snapshotOf(playDir(f, ref));
    // The person commits what is here, as git asks before a pull, and takes what was merged.
    git("add", "--all");
    git("commit", "--quiet", "--allow-empty", "-m", step);
    git("pull", "--quiet", "--no-rebase", "--no-edit", "https://github.com/acme-gtm/factory.git", "main");
    expect(git("status", "--porcelain")).toBe("");
    expect(snapshotOf(playDir(f, ref))).toEqual(before);
    if (step === "here") {
      hub.git(["checkout", "--quiet", "-B", "main"], f.root);
      expect(readFileSync(log, "utf8")).toContain("\nnot an event\n");
      f = on = await onGitHub(secondComputer(f, "main"));
      expect(snapshotOf(playDir(f, ref), "saved")).toEqual(Object.fromEntries(Object.entries(before).filter(([x]) => playFileKind(x) === "saved")));
    }
  }
  expect(await goOn(f)).toEqual([]);
  expect((await sent(f, ref)).problem).toBeUndefined();
  same(f);
}]);

cases.unshift(["the first commit: a play that can't go is named, and nothing it left elsewhere goes; the client's files and other plays do", async () => {
  on = await factoryAt("done", (dir) => writeFileSync(join(dir, ".gitignore"), "/idea.md\n"));
  hub.close();
  hub = new PretendGitHub();
  rmSync(join(on.root, ".git"), { recursive: true });
  const yaml = join(on.root, "factory.yaml");
  writeFileSync(yaml, readFileSync(yaml, "utf8").replace(/\nsaves:\n(?: .*\n)+/, "\n"));
  let f = reload(on);
  createPlay(f, "acme", "a second play for the same client", { id: "p-02" });
  writeFileSync(join(playDir(f, { client: "acme", id: "p-02" }), "research.md"), "Builds on lesson p-01#1\n");
  const answers = join(f.root, "clients/acme/answers.jsonl");
  const own = (play: string, answer: string) => `${JSON.stringify({ key: `crm.${play}`, answer, source: "standing", evidence: "asked", play: `acme/${play}`, at: "2026-01-01T00:00:00.000Z" })}\n`;
  writeFileSync(answers, `${own("p-01", "from the first")}${own("p-02", "from the second")}{"key": "cut sho\n`);
  let lines: string[] = [];
  f = on = await onGitHub(f, (s) => ((lines = sendingLines(s)), true));
  expect(lines.join("\n")).toContain("Not sent:     acme/p-01: a play is saved whole or not at all, and line 1 of plays/acme/p-01/.gitignore (/idea.md) keeps idea.md out of git");
  expect(lines.join("\n")).toContain("Not sent:     1 entry of clients/acme/answers.jsonl stays here: nothing says which play it is from, and acme/p-01 can't be saved");
  nothing(upTo("done"));
  const there = hub.files("main");
  expect(there.filter((x) => x.includes("p-01"))).toEqual([]);
  expect(there).toContain("plays/acme/p-02/idea.md");
  expect(there).toContain("clients/acme/client.yaml");
  expect(hub.file("main", "clients/acme/answers.jsonl")).toBe(own("p-02", "from the second"));
  expect(hub.file("main", "clients/acme/answers.md")).not.toContain("from the first");
  expect(there).not.toContain("clients/acme/audience-recipes.json");
  expect(hub.file("main", "index/acme/p-02.md")).toContain("- Builds on: lesson p-01#1 (not saved)\n");
  expect(readSave(f, ref)).toMatchObject({ held: true });
  // The other play's own save says no more, and the first goes whole once its line is gone.
  expect(saveNow(f, { client: "acme", id: "p-02" }).problem).toBeUndefined();
  for (const x of upTo("done")) expect([x, whereOnHub(planted(x))]).toEqual([x, []]);
  ignore(f);
  expect(saveNow(f, ref).problem).toBeUndefined();
  same(f);
  expect(hub.file(BRANCH, "clients/acme/answers.jsonl")).toContain("from the first");
}]);

cases.unshift(["an audit that stopped the play, on a computer without audit.json: gw accept says what is missing", async () => {
  on = await factoryAt("at the audit", () => {});
  expect(saveNow(on, ref).problem).toBeUndefined();
  on = await onGitHub(secondComputer(on));
  rmSync(join(playDir(on, ref), "audit.json"));
  const r = type(on, 'gw accept acme/p-01 --comment "The cap is agreed with the client"');
  expect(r.code).toBe(1);
  expect(r.said).toContain("audit.json is missing from plays/acme/p-01/, so nothing goes on without it");
  expect(r.said).not.toContain("ENOENT");
  expect(printed(r.said)).toBe('gw retry acme/p-01 --from audit');
  doAs(on, r.said);
}]);

cases.unshift(["gw save, gw show and the next command say why, and only the first of them that isn't asked", async () => {
  on = await factoryAt("gate_b", (dir) => writeFileSync(join(dir, ".gitignore"), "/spec.md\n"));
  const why = "line 1 of plays/acme/p-01/.gitignore (/spec.md) keeps spec.md out of git";
  // The gate is approved, and the play goes on.
  type(on, 'gw approve acme/p-01 --gate B --no-run'); // the first shows the review
  const approved = type(on, 'gw approve acme/p-01 --gate B --no-run --accept-unverified "The twin has no holdout data" --ack-no-standards');
  expect(approved.said.split(why)).toHaveLength(2);
  expect(type(on, "gw inbox").said).toContain("not saved yet");
  expect(type(on, "gw plays").said).not.toContain(why);
  const oneLine = (x: string) => x.replace(/\s+/g, " ");
  expect(oneLine(type(on, "gw show acme/p-01").said)).toContain(why);
  expect(type(on, "gw save").said).toContain(why);
  expect(type(on, "gw save acme/p-01").said).toContain(why);
  expect(loadPlay(on, ref).stage).toBe("publish");
}]);

cases.unshift(["a file gw keeps out of git itself, because it names a rep, keeps the play here until its line is gone", async () => {
  const brief = "deliverables/briefs/reps.md";
  on = await factoryAt("done", (dir) => {
    appendEvent(reload({ root: join(dir, "../../..") } as Factory), ref, "note", { message: `Greenware keeps ${brief} out of git: it names the client's reps` });
    keepOutOfGit(dir, beforeRun(dir), [brief], [brief]);
  });
  const r = saveNow(on, ref);
  expect(r.held).toBe(true);
  expect(r.problem).toBe(`a play is saved whole or not at all, and line 2 of plays/acme/p-01/.gitignore (/${brief}) keeps ${brief} out of git, which gw added because the file names the client's sales reps. To save it, take the reps out of the file if git shouldn't have them, delete that line and run gw save acme/p-01`);
  const shown = type(on, "gw show acme/p-01").said.replace(/\s+/g, " ");
  expect(shown).toContain("So gw doesn't save this play to git");
  expect(shown).not.toContain("rm --cached");
  nothing(upTo("done"));
  const at = join(playDir(on, ref), ".gitignore");
  writeFileSync(at, readFileSync(at, "utf8").replace(`/${brief}\n`, ""));
  expect(type(on, "gw save acme/p-01").code).toBe(0);
  same(on);
}]);

cases.unshift(["a record of what was built that names a rep is never saved, also when gw can't write the line that keeps it out", async () => {
  const graph = "build/graph.json";
  let was = "";
  on = await factoryAt("done", (dir) => {
    saveReps(reload({ root: join(dir, "../../..") } as Factory), "acme", [readRep("005SIM000000001AAA", "Riley Novak, riley.novak@acme.example")], "dana");
    writeFileSync(join(dir, "plan.md"), readFileSync(join(dir, "plan.md"), "utf8").replaceAll("Code: review card", WHO_NODE));
    was = readFileSync(join(dir, graph), "utf8");
    writeFileSync(join(dir, graph), JSON.stringify({ ...JSON.parse(was), namesReps: true }));
    mkdirSync(join(dir, ".gitignore", "x"), { recursive: true });
  });
  const dir = playDir(on, ref);
  const r = saveNow(on, ref);
  expect([r.held, r.problem]).toEqual([true, "a play is saved whole or not at all, and build/graph.json names the client's reps, and Greenware couldn't keep it out of git, because it can't write plays/acme/p-01/.gitignore. To save it, make that file one gw can write and run gw save acme/p-01"]);
  expect(type(on, "gw show acme/p-01").said.replace(/\s+/g, " ")).toContain("So gw doesn't save this play to git. Leave it out of what you commit.");
  nothing(upTo("done"));
  // Once gw can write there, its line does it, and the message is the one for that.
  rmSync(join(dir, ".gitignore"), { recursive: true });
  expect(saveNow(on, ref).problem).toContain("(/build/graph.json) keeps build/graph.json out of git, which gw added because the file names the client's sales reps");
  nothing(upTo("done"));
  // Nor one with a step in it nobody can read.
  writeFileSync(join(dir, graph), JSON.stringify({ ...JSON.parse(was), nodes: [null] }));
  expect(saveNow(on, ref).problem).toContain("(/build/graph.json) keeps build/graph.json out of git, which gw added because it can't tell whether the file names the client's sales reps");
  // Written again without the name, the play is saved.
  writeFileSync(join(dir, graph), was);
  rmSync(join(dir, ".gitignore"));
  expect(type(on, "gw save acme/p-01").code).toBe(0);
  same(on);
}]);

const [part, parts] = (process.env.GW_KEPT_OUT ?? "").split("/").map(Number);
const only = process.env.GW_KEPT_OUT_ONLY;
const chosen = cases.filter(([name], i) => (only ? name.includes(only) : process.env.GW_KEPT_OUT === "all" ? true : parts ? i % parts === part! - 1 : i < 7 || i % 16 === 3));
test.each(chosen)("%s", (_, run) => run());
