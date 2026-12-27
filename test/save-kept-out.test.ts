/**
 * Every file of a play, kept out of git or holding what git mustn't get, at every stop of the play (ORCHID-753). Each case
 * is saved to GitHub, cloned on a second computer and gone on with there: the play reaches its end, or stops with the
 * true reason and a command that works the first time. Nothing GitHub got has a text of a file that was kept out.
 *
 * GW_KEPT_OUT=all runs every case, GW_KEPT_OUT=2/4 the second quarter of them; without it, a spread of them.
 */
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { acceptFindings, advance, resetForRetry } from "../src/core/engine.ts";
import type { Factory } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { verifyRecord } from "../src/core/integrity.ts";
import { neededFiles } from "../src/core/needed-files.ts";
import { playFileKind } from "../src/core/play-files.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion } from "../src/core/questions.ts";
import { playBranch, readSave, saveLine, saveNow } from "../src/core/record-git.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { tempFactory } from "./helpers.ts";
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

const TROUBLED = ["at the audit", "at Gate B", "at the end"] as const;
/** Takes a troubled play from its idea to the end; `stop` is called at each of its three stops. */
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
  decideGate(f, ref, { gate: "A", decision: "approved", by: "sam", comment: "1: yes, they get the tasks" });
  await go("audit", "manual");
  stop("at the audit");
  acceptFindings(f, ref, { comment: "The cap is agreed with the client", by: "sam" });
  expect(loadPlay(f, ref).stage).toBe("gate_b");
  stop("at Gate B");
  decideGate(f, ref, { gate: "B", decision: "approved", by: "sam", acceptUnverified: "The twin has no holdout data", ackNoStandards: true, ackTodos: ["access.crm"] });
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
    decideGate(t.f, ref, { gate: "A", decision: "approved", by: "sam" });
    here("a_approved");
    const b = await advance(t.f, ref, { runner });
    expect([b.stage, b.status, b.statusMessage]).toEqual(["gate_b", "gate", expect.any(String)]);
    here("gate_b");
    decideGate(t.f, ref, { gate: "B", decision: "approved", by: "sam", acceptUnverified: "The twin has no holdout data", ackNoStandards: true });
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
/** Each file of a play that a save doesn't write itself, by its text. */
const snapshotOf = (dir: string) => Object.fromEntries([...new Bun.Glob("**/*").scanSync({ cwd: dir, dot: true })].filter((x) => x !== "next-time.json").sort().map((x) => [x, readFileSync(join(dir, x), "utf8")]));

/** Where on GitHub a name is, so that a failure says it. */
function whereOnHub(name: string): string[] {
  if (!onHub().includes(name)) return [];
  const inFiles = hub.branches().flatMap((b) => hub.files(b).filter((p) => hub.file(b, p).includes(name)).map((p) => `${b}:${p}`));
  const inPulls = hub.state.pulls.filter((p) => `${p.title}\n${p.body}`.includes(name)).map((p) => `pull request ${p.number}`);
  return [...inFiles, ...inPulls, ...(inFiles.length + inPulls.length ? [] : ["an older version or a commit message"])];
}

/** The play's branch on a second computer, which has what the person takes there by hand: gw's secret, the twin, the client's own lists. */
function secondComputer(f: Factory): Factory {
  const root = join(work, `clone-${n}`);
  hub.git(["clone", "--quiet", "--branch", BRANCH, hub.bare, root]);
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
        follow((e as Error).message);
      }
    }
    else if (play.status === "gate") {
      try {
        const gate = play.stage === "gate_a" ? "A" : "B";
        decideGate(f, ref, { gate, decision: "approved", by: "sam", ...(gate === "B" ? { acceptUnverified: "The twin has no holdout data", ackNoStandards: true } : {}) });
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
  gate_a: ["research.md", "requirements.json", "requirements.mmd", "audiences.json", "audience-counts.json", "spec.md", "contract.json", "plan.md", "prereqs.json", "workflow.mmd"],
  a_approved: ["approvals/A.json", "setup.json"],
  gate_b: ["build.json", "build.md", "build/graph.json", "workflow.built.mmd", "snapshot.json", "audience-live.json", "live-workflows.json", "verification.md", "verification.json", "audit.md", "audit.json"],
  b_approved: ["approvals/B.json", "next-time.json"],
  done: ["published.json", "function-contracts.json", "ops.md", "deliverables/README.md", "deliverables/workflow.mmd", "deliverables/briefs/reps.md", "deliverables/briefs/crm-admin.md", "deliverables/briefs/decision-maker.md"],
};
const MAY_NAME = ["spec.md", "contract.json", "plan.md", "prereqs.json", "audiences.json", "setup.json"];
/** The files whose text gw writes into records of its own as a play goes on. */
const COPIED = ["questions.json", "research.md", "plan.md", "prereqs.json", "needs-ruling.md", "verification.json", "verification.md", "audit.json", "audit.md"];
/** Without these a play isn't one: gw signs the first, and the other two are its log and what it was asked. */
const ALWAYS = ["state.json", "events.jsonl", "idea.md"];
const upTo = (stop: Stop) => STOPS.slice(0, STOPS.indexOf(stop) + 1).flatMap((s) => FILES[s]);
const needed = neededFiles("workflow");

type Case = [name: string, run: () => Promise<void>];
const cases: Case[] = [];

async function keptOut(stop: Stop, files: string[], patterns = files.map((x) => `/${x}`)): Promise<void> {
  on = await factoryAt(stop, (dir) => writeFileSync(join(dir, ".gitignore"), `${patterns.join("\n")}\n`));
  const r = saveNow(on, ref);
  expect(r.problem).toBeUndefined();
  for (const file of files) {
    expect(hub.files(BRANCH)).not.toContain(`plays/acme/p-01/${file}`);
    expect([file, whereOnHub(planted(file))]).toEqual([file, []]);
  }
  const f = (on = await onGitHub(secondComputer(on)));
  const stops = await goOn(f);
  // One stop at most, for what isn't there, and it names it. Only what gw can't do without stops a play.
  expect(named(stops).length).toBeLessThanOrEqual(1);
  expect(stops).toEqual(named(stops));
  const missing = files.filter((x) => named(stops)[0]?.split(" missing ")[0]!.includes(x));
  for (const x of missing) expect(needed.has(x)).toBe(true);
  if (stop === "done") expect(stops).toEqual([]);
  if (/gate|approved/.test(stop)) for (const x of files) if (["spec.md", "contract.json", "plan.md", "workflow.mmd", "prereqs.json", "requirements.json"].includes(x) || (stop.includes("b") && ["verification.md", "verification.json", "audit.md", "audit.json", "snapshot.json"].includes(x))) expect([x, missing.includes(x)]).toEqual([x, true]);
  // What the second computer saved on its way holds none of it either.
  if (readSave(f, ref)) expect((await sent(f, ref)).problem).toBeUndefined();
  for (const file of files) expect([file, whereOnHub(planted(file))]).toEqual([file, []]);
}

for (const stop of STOPS) {
  const files = upTo(stop);
  for (const file of files.filter((x) => needed.has(x))) cases.push([`${stop}: ${file} kept out of git`, () => keptOut(stop, [file])]);
  const others = files.filter((x) => !needed.has(x) && !x.startsWith("approvals/"));
  for (const x of files.filter((x) => x.startsWith("approvals/"))) cases.push([`${stop}: ${x} kept out of git`, async () => {
    on = await factoryAt(stop, (dir) => writeFileSync(join(dir, ".gitignore"), `/${x}\n`));
    expect(saveNow(on, ref).problem).toBeUndefined();
    on = await onGitHub(secondComputer(on));
    const stops = await goOn(on);
    // An approval that isn't there never counts, whatever else says so: the gate is asked again.
    expect(stops.length).toBe(stop === "done" ? 0 : 1);
    for (const s of stops) expect(s).toContain(`(no ${x}, which another computer may keep out of git)`);
  }]);
  cases.push([`${stop}: every file kept out that no stage needs`, () => keptOut(stop, others)]);
  cases.push([`${stop}: everything kept out but the play's state`, () => keptOut(stop, files.filter((x) => !x.startsWith("approvals/")), ["*", "!/state.json", "!/events.jsonl", "!/idea.md", "!/approvals", "!/approvals/*"])]);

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
      const before = hub.git(["rev-parse", BRANCH], hub.bare);
      const p = join(playDir(on, ref), file);
      const text = readFileSync(p, "utf8");
      writeFileSync(p, file.endsWith(".json") ? text.replace(/^\s*\{/, `{ "rows": ${JSON.stringify(rows)},`) : `${text}\n${rows.slice(0, 6).map((_, i) => `| ${who} | +44 20 7946 0${100 + i} |`).join("\n")}\n`);
      const r = saveNow(on, ref);
      const line = saveLine(r);
      // The plan has to hold the people it reaches and leaves out, so these files may name them (cli/private-files.ts).
      if (MAY_NAME.includes(file) || !r.problem) return expect([r.problem, MAY_NAME.includes(file) || whereOnHub(who).length === 0]).toEqual([undefined, true]);
      expect(line).toContain(file);
      expect(line).toContain("GitHub has this play as it was at an earlier save");
      expect(hub.git(["rev-parse", BRANCH], hub.bare)).toBe(before);
      expect(whereOnHub(who)).toEqual([]);
      expect(line.includes("or add the file to .gitignore")).toBe(!needed.has(file) && !file.startsWith("approvals/"));
      if (!printed(line.replace(/gw save.*/, ""))) return;
      doAs(on, line);
      expect(await goOn(on)).toEqual([]);
      await sent(on, ref);
      expect(saveLine(saveNow(on, ref))).not.toContain(file);
      expect(whereOnHub(who)).toEqual([]);
    }]);
  }

  cases.push([`${stop}: what may be a key in every file of an agent's`, async () => {
    const key = "h7Gk29sLq0Zx84Vb1Nw6Rt3Yp5Md";
    const prose = files.filter((x) => x.endsWith(".md") && x !== "ops.md" && !(stop !== "idea" && ["spec.md", "plan.md", "verification.md", "audit.md"].includes(x)));
    on = await factoryAt(stop, (dir) => prose.forEach((x) => writeFileSync(join(dir, x), `${readFileSync(join(dir, x), "utf8")}\nid ${key}${x.length}\n`)));
    const r = saveNow(on, ref);
    expect(r.problem).toBeUndefined();
    expect([...(r.mayHoldKey ?? [])].sort()).toEqual(prose.map((x) => `plays/acme/p-01/${x}`).sort());
    on = await onGitHub(secondComputer(on));
    expect(await goOn(on)).toEqual([]);
  }]);
}

for (const stop of TROUBLED) {
  for (const files of [...COPIED.map((x) => [x]), [...COPIED]]) {
    cases.push([`a play with trouble, ${stop}: ${files.length > 1 ? "all that gw copies" : files[0]} kept out of git`, async () => {
      on = await factoryAt(stop, (dir) => writeFileSync(join(dir, ".gitignore"), files.map((x) => `/${x}\n`).join("")));
      const before = snapshotOf(playDir(on, ref));
      expect(saveNow(on, ref).problem).toBeUndefined();
      for (const x of files) expect([x, whereOnHub(planted(x))]).toEqual([x, []]);
      // What a person typed is there as typed, and the files on this computer are as they were.
      expect(whereOnHub("they get the tasks")).not.toEqual([]);
      if (stop !== "at the audit") expect(whereOnHub("The cap is agreed with the client")).not.toEqual([]);
      expect(snapshotOf(playDir(on, ref))).toEqual(before);
      // Saved once more with nothing new, nothing changes there.
      saveNow(on, ref); // the pull request's address, on the play's page
      const tip = hub.git(["rev-parse", BRANCH], hub.bare);
      expect(saveNow(on, ref).problem).toBeUndefined();
      expect(hub.git(["rev-parse", BRANCH], hub.bare)).toBe(tip);
      // Another computer goes on with that state: gw signed it.
      expect(loadPlay(secondComputer(on), ref).stage).toBe(loadPlay(on, ref).stage);
    }]);
  }
}

cases.unshift(["with trouble, saved from the first milestone to the last: nothing gw copies from a kept-out file is there", async () => {
  const t = tempFactory({ gold: true });
  try {
    hub = new PretendGitHub();
    const f = await onGitHub(t.f);
    mkdirSync(join(f.root, "plays/acme"), { recursive: true });
    writeFileSync(join(f.root, "plays/acme/.gitignore"), COPIED.map((x) => `/p-01/${x}\n`).join(""));
    const stops: string[] = [];
    await trouble(f, async (stop) => stops.push(stop));
    expect(stops).toEqual([...TROUBLED]);
    const r = await sent(f, ref);
    expect([r.problem, r.left]).toEqual([undefined, undefined]);
    for (const x of COPIED) expect([x, whereOnHub(planted(x))]).toEqual([x, []]);
    expect(hub.file(BRANCH, "clients/acme/lessons/p-01.md")).toContain("see audit.md on the computer this play ran on");
  } finally {
    t.cleanup();
  }
}]);

cases.unshift(["an approval changed by hand gets no signature from the copy git gets, and a damaged file stays here", async () => {
  const lines = ["/prereqs.json", "/verification.json"];
  on = await factoryAt("at Gate B", (dir) => {
    writeFileSync(join(dir, ".gitignore"), `${lines.join("\n")}\n`);
    const at = join(dir, "approvals/A.json");
    writeFileSync(at, readFileSync(at, "utf8").replace(/"by": "[^"]*"/, '"by": "mallory"'));
    writeFileSync(join(dir, "contract.json"), '{ "assertions": [ ');
  });
  expect(saveNow(on, ref).problem).toBeUndefined();
  expect(hub.files(BRANCH)).toContain("plays/acme/p-01/state.json");
  for (const x of ["approvals/A.json", "contract.json"]) expect(hub.files(BRANCH)).not.toContain(`plays/acme/p-01/${x}`);
  // One that gw signed is there, still signed, without what it took from prereqs.json.
  hub.close();
  on = await factoryAt("at Gate B", (dir) => writeFileSync(join(dir, ".gitignore"), `${lines.join("\n")}\n`));
  expect(saveNow(on, ref).problem).toBeUndefined();
  const there = JSON.parse(hub.file(BRANCH, "plays/acme/p-01/approvals/A.json")) as Json;
  expect([there.decision, there.acknowledgedTodos, verifyRecord(on.root, there)]).toEqual(["approved", undefined, true]);
}]);

cases.unshift(["from the first save to the last: the files gw's own texts quote are kept out", async () => {
  const out = ["breakdown.json", "questions.json", "requirements.json", "audiences.json", "contract.json", "plan.md", "prereqs.json", "verification.json", "audit.json"];
  const t = tempFactory({ gold: true });
  try {
    hub = new PretendGitHub();
    const f = await onGitHub(t.f);
    createPlay(f, "acme", "lookalikes off the last 45 days of closed-won", { id: "p-01" });
    writeFileSync(join(playDir(f, ref), ".gitignore"), out.map((x) => `/${x}\n`).join(""));
    expect(await goOn(f, new Planting())).toEqual([]);
    expect(await sent(f, ref)).toMatchObject({ milestone: "done", pushed: expect.any(String) });
    expect((await sent(f, ref)).problem).toBeUndefined();
    for (const file of out) {
      expect(readFileSync(join(playDir(f, ref), file), "utf8")).toContain(planted(file));
      expect([file, whereOnHub(planted(file))]).toEqual([file, []]);
    }
    expect(hub.state.pulls[0]!.body).toContain("ept out of git");
  } finally {
    t.cleanup();
  }
}]);

const [part, parts] = (process.env.GW_KEPT_OUT ?? "").split("/").map(Number);
const only = process.env.GW_KEPT_OUT_ONLY;
const chosen = cases.filter(([name], i) => (only ? name.includes(only) : process.env.GW_KEPT_OUT === "all" ? true : parts ? i % parts === part! - 1 : i === 0 || i % 14 === 3));
test.each(chosen)("%s", (_, run) => run());
