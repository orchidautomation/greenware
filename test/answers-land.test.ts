/**
 * An answer lands on the question it was typed for, or nowhere (ORCHID-764). Every command that takes an answer, at every
 * stage, at rest, stopped or running, with the print of the questions as they read now, an old one or none. Then every
 * command gw printed is run as it stands, and what it asks the person to fill in is filled in and run too.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { correctReading } from "../src/core/gates.ts";
import { KEPT_FILE } from "../src/core/kept.ts";
import { hostName, leasePath } from "../src/core/lease.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults, loadQuestions, markShown, questionsPath, questionsPrint } from "../src/core/questions.ts";
import type { PlayState, StageId } from "../src/core/schemas.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { tempFactory } from "./helpers.ts";

setDefaultTimeout(400_000);
const REF: PlayRef = { client: "acme", id: "m" };
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const NEW_Q1 = "Which contacts must never be emailed?";
/** What the person typed: read from the first questions, or from the ones asked now. */
const OLD_WORDS = "US only, over 50M";
const NEW_WORDS = "Anyone at Globex";
const FILLED = "Anyone at Initech";

const scratch = mkdtempSync(join(tmpdir(), "gw-answers-land-"));
const children = new Set<ReturnType<typeof Bun.spawn>>();
let oldPrint = "";
let nowPrint = "";
afterAll(() => {
  for (const c of children) c.kill();
  rmSync(scratch, { recursive: true, force: true });
});

/** Window A read the first questions; window B corrected the reading, and read and answered what is asked now. */
beforeAll(async () => {
  const t = tempFactory({ gold: true });
  const runner = new ScriptedRunner("reread");
  createPlay(t.f, "acme", "lookalikes of recent wins, to the AEs", { id: "m" });
  await advance(t.f, REF, { runner });
  markShown(t.f, REF, loadQuestions(t.f, REF)!.questions);
  oldPrint = questionsPrint(loadQuestions(t.f, REF))!;
  correctReading(t.f, REF, "It should email people, not make tasks");
  await advance(t.f, REF, { runner });
  const q = loadQuestions(t.f, REF)!;
  expect(q.questions[0]!.question).toBe(NEW_Q1);
  markShown(t.f, REF, q.questions);
  nowPrint = questionsPrint(q)!;
  cpSync(t.f.root, join(scratch, "clarify"), { recursive: true });
  acceptAllDefaults(t.f, REF, { print: nowPrint, named: true });
  await advance(t.f, REF, { runner });
  expect(loadPlay(t.f, REF)).toMatchObject({ stage: "gate_a", status: "gate" });
  cpSync(t.f.root, join(scratch, "later"), { recursive: true });
  t.cleanup();
});

type Way = "rest" | "stopped" | "running";
interface At {
  stage: StageId;
  way: Way;
}
/** How a play rests at a stage: waiting for the person, held up, or finished. */
const rests: [StageId, PlayState["status"]][] = [["clarify", "waiting_human"], ["research", "blocked"], ["spec", "ready"], ["plan", "manual"], ["gate_a", "gate"], ["build", "blocked"], ["verify", "ready"], ["gate_b", "gate"], ["publish", "manual"], ["document", "done"]];
const states: At[] = rests.flatMap(([stage, status]) => (["rest", "stopped", "running"] as const).filter((way) => way === "rest" || (status !== "done" && (way === "stopped" || status !== "gate"))).map((way) => ({ stage, way })));

let made = 0;
/** A factory of its own with the play there. A running one is held by another process, which only `gw stop --force` ends. */
function put({ stage, way }: At): { f: Factory; end: () => void; alive: () => boolean } {
  const root = join(scratch, `w${made++}`);
  cpSync(join(scratch, stage === "clarify" ? "clarify" : "later"), root, { recursive: true });
  const f = loadFactory(root);
  const status = way === "rest" ? rests.find(([s]) => s === stage)![1] : way;
  savePlay(f, { ...loadPlay(f, REF), stage, status });
  let child: ReturnType<typeof Bun.spawn> | undefined;
  if (way === "running") {
    child = Bun.spawn(["sleep", "300"]);
    children.add(child);
    const now = new Date().toISOString();
    mkdirSync(join(root, ".greenware", "locks"), { recursive: true });
    writeFileSync(leasePath(f, REF), JSON.stringify({ pid: child.pid, host: hostName(), runId: "run-other", startedAt: now, heartbeatAt: now }));
  }
  return { f, alive: () => !child || child.exitCode === null && child.signalCode === null, end: () => (child?.kill(), children.delete(child!), rmSync(root, { recursive: true, force: true })) };
}

async function sh(f: Factory, line: string): Promise<{ code: number; out: string }> {
  const env = { ...process.env, GW_HOME: f.root, GREENWARE_STATE_DIR: join(f.root, "state"), GW_RUNNER: "scripted", GW_SCENARIO: "reread", GW_CLAY: "twin", NO_COLOR: "1" } as Record<string, string>;
  const p = Bun.spawn(["sh", "-c", `gw() { "${process.execPath}" "${MAIN}" "$@"; }; ${line}`], { cwd: f.root, env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out: out + err };
}

/** Every command line in a text, each `&&` chain whole, as a person would copy it: up to the sentence's end or a bracket around it. */
function commands(text: string): string[] {
  const out: string[] = [];
  const starts = /\bgw (?=(?:answer|reject|reopen|approve|stop|retry) acme\/m\b)/g;
  for (let at = starts.exec(text); at; at = starts.exec(text)) {
    const i = at.index;
    let end = i;
    for (let quote = ""; end < text.length; end++) {
      const c = text[end]!;
      if (quote) {
        if (c === "\\" && quote === '"') end++;
        else if (c === quote) quote = "";
      } else if (c === "'" || c === '"') quote = c;
      else if (/[\n),;]/.test(c) || /^\.(\s|$)/.test(text.slice(end, end + 2)) || /^ (to|then|or|checks) /.test(text.slice(end, end + 8))) break;
    }
    const line = text.slice(i, end).trim();
    if (!/[<[](?!your answer>)/.test(line.replace(/'[^']*'|"[^"]*"/g, ""))) out.push(line);
    starts.lastIndex = Math.max(end, i + 3);
  }
  return [...new Set(out)];
}

type Print = "now" | "old" | "none";
const flag = (p: Print) => (p === "none" ? "" : ` --expect ${p === "now" ? nowPrint : oldPrint}`);
const takes: Record<string, (words: string, p: Print) => string> = {
  answer: (w, p) => `gw answer acme/m Q1 '${w}' --no-run${flag(p)}`,
  "answer -": (_, p) => `gw answer acme/m Q1 - --no-run${flag(p)}`,
  defaults: (_, p) => `gw answer acme/m --defaults --no-run${flag(p)}`,
  reading: (w, p) => `gw answer acme/m reading 'It was read wrong. Q1: ${w}' --no-run${flag(p)}`,
  reject: (w, p) => `gw reject acme/m --gate A --no-run --comment 'Q1: ${w}'${flag(p)}`,
  "reject to research": (w, p) => `gw reject acme/m --gate A --to research --no-run --comment 'Keep it short\nQ1: ${w}'${flag(p)}`,
  "reject to decompose": (w, p) => `gw reject acme/m --gate A --to decompose --no-run --comment 'Q1: ${w}'${flag(p)}`,
  reopen: (w, p) => `gw reopen acme/m --gate A --no-run --comment 'Q1: ${w}'${flag(p)}`,
};
/** These take answers too, or what reads like one, but no print of the questions. */
const without: Record<string, (words: string) => string> = {
  approve: (w) => `gw approve acme/m --gate A --no-run --comment 'Q1: ${w}'`,
  "reject at Gate B": (w) => `gw reject acme/m --gate B --no-run --comment 'Q1: ${w}'`,
};

const questionsOf = (f: Factory) => readFileSync(questionsPath(f, REF), "utf8");
const feedbackOf = (f: Factory) => {
  try {
    return readdirSync(join(playDir(f, REF), "feedback")).sort().join();
  } catch {
    return "";
  }
};
/** Words typed for the first questions are nowhere in them now, and words for the new Q1 only there. A blank is never an answer. */
function landed(f: Factory, where: string): void {
  const text = questionsOf(f);
  expect(text, where).not.toContain("<your answer>");
  for (const x of loadQuestions(f, REF)!.questions) {
    const { question, answer, history } = x;
    if (/^Is this reading of your idea right/.test(question)) {
      expect(JSON.stringify([answer, history]), where).not.toContain(OLD_WORDS);
      continue;
    }
    for (const words of [OLD_WORDS, NEW_WORDS, FILLED]) if (JSON.stringify([answer, history ?? []]).includes(words)) expect([where, words, question]).toEqual([where, words === OLD_WORDS ? "never saved" : words, NEW_Q1]);
  }
}

/** Runs `jobs` a few at a time: each starts gw itself. */
async function each<T>(jobs: readonly T[], run: (job: T) => Promise<void>): Promise<void> {
  const left = [...jobs];
  await Promise.all(Array.from({ length: 5 }, async () => {
    for (let job = left.shift(); job !== undefined; job = left.shift()) await run(job);
  }));
}

const ran = new Set<string>();
/** Runs what gw printed there: as it stands, filled in, and after another window had the idea read once more. */
async function runPrinted(at: At, text: string, typed: string): Promise<number> {
  let saved = 0;
  for (const line of commands(text)) {
    const key = `${at.stage} ${at.way} ${line}`;
    if (ran.has(key)) continue;
    ran.add(key);
    expect(line, key).not.toContain(OLD_WORDS);
    const blank = line.includes("<your answer>");
    for (const how of blank ? ["as printed", "filled in", "read once more"] : line.includes(typed) ? ["as printed", "read once more"] : ["as printed"]) {
      const { f, end } = put(at);
      try {
        const before = questionsOf(f);
        if (how === "read once more") {
          const q = JSON.parse(before) as { questions: { question: string }[] };
          q.questions[0]!.question = "Which domains must never be emailed?";
          writeFileSync(questionsPath(f, REF), JSON.stringify(q));
          // What gw saved of the settled questions goes with them: Clarify asked these afresh.
          rmSync(join(playDir(f, REF), KEPT_FILE), { force: true });
        }
        const was = questionsOf(f);
        const { out } = await sh(f, how === "as printed" ? line : line.replaceAll("<your answer>", FILLED));
        const where = `${key} (${how})\n${out}`;
        if (how === "read once more" || (blank && how === "as printed")) expect(questionsOf(f), where).toBe(was);
        else landed(f, where);
        if (how === "filled in" && questionsOf(f).includes(FILLED)) saved++;
      } finally {
        end();
      }
    }
  }
  return saved;
}

for (const [name, command] of Object.entries(takes)) {
  test(`gw ${name}: at every stage, an answer lands on the question it was typed for or nowhere, and so does every command gw prints`, async () => {
    let filled = 0;
    let taken = 0;
    await each(states.flatMap((at) => (["now", "old", "none"] as const).map((print) => ({ at, print }))), async ({ at, print }) => {
      const words = print === "now" ? NEW_WORDS : OLD_WORDS;
      const { f, end, alive } = put(at);
      try {
        const [before, notes, was] = [questionsOf(f), feedbackOf(f), loadPlay(f, REF)];
        const { code, out } = await sh(f, command(words, print));
        const where = `${name} at ${at.stage}, ${at.way}, print ${print}\n${out}`;
        landed(f, where);
        expect(out, where).not.toContain(OLD_WORDS);
        // Another window's run is never ended by an answer.
        expect(alive(), where).toBe(true);
        if (print === "now") {
          if (code === 0) taken++;
        } else {
          expect(code, where).not.toBe(0);
          expect([questionsOf(f), feedbackOf(f), loadPlay(f, REF)], where).toEqual([before, notes, was]);
          // With no question open, the defaults of an unread play are nothing to take: only that is said.
          if (name !== "defaults" || print === "old" || commands(out).some((x) => x.includes("Qn"))) expect(out, where).toContain(NEW_Q1);
          // Nobody is told to stop the play before they have read what it asks.
          if (at.way === "running" && print === "old") expect(out, where).not.toContain("gw stop");
        }
        const saved = await runPrinted(at, out, words); // not in one line with +=, which would lose what others counted meanwhile
        filled += saved;
      } finally {
        end();
      }
    });
    expect(taken).toBeGreaterThan(0);
    if (!["answer -", "defaults"].includes(name)) expect(filled).toBeGreaterThan(0);
  });
}

test("a comment that takes no print saves no answer anywhere, and the commands it prints ask for the answer again", async () => {
  await each(Object.entries(without).flatMap(([name, command]) => states.map((at) => ({ name, command, at }))), async ({ name, command, at }) => {
    const { f, end, alive } = put(at);
    try {
      const { out } = await sh(f, command(OLD_WORDS));
      const where = `${name} at ${at.stage}, ${at.way}\n${out}`;
      landed(f, where);
      expect(alive(), where).toBe(true);
      await runPrinted(at, out, OLD_WORDS);
    } finally {
      end();
    }
  });
});
