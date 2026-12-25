/**
 * ORCHID-757: what a person types or pastes in a Herdr popup is saved whole or not at all. The popups here are gw's own,
 * each on a real terminal (a pty), because what a key or a paste sends is what went wrong.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { approvalPath, correctReading, decideGate, loadApproval, reopenGate } from "../src/core/gates.ts";
import { createPlay, listPlays, loadPlay, loadReading, type PlayRef, playDir } from "../src/core/play.ts";
import { answerQuestion, loadQuestions } from "../src/core/questions.ts";
import { gatesPopup, ideaPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { factoryAtGateA, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
let t: TempFactory;
let ends: (() => void)[] = [];
afterEach(() => {
  for (const end of ends) end();
  ends = [];
  t?.cleanup();
});

const env = () => {
  const home = mkdtempSync(join(tmpdir(), "gw-popup-"));
  ends.push(() => rmSync(home, { recursive: true, force: true }));
  return { PATH: `${join(process.execPath, "..")}:/usr/bin:/bin`, HOME: home, TERM: "xterm-256color", GW_HOME: t.f.root, GREENWARE_STATE_DIR: join(home, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" };
};

/** `gw herdr <popup>` on a terminal of its own. `says` waits for text that comes after what was read before. */
function popup(name: string, cols = 200, rows = 50) {
  let screen = "";
  let read = 0;
  const child = Bun.spawn(["bun", MAIN, "herdr", name], { env: env(), terminal: { cols, rows, data: (_: unknown, d: Uint8Array) => void (screen += Buffer.from(d).toString("utf8")) } } as Parameters<typeof Bun.spawn>[1]);
  const { terminal } = child as unknown as { terminal: { write(s: string): void; close(): void } };
  ends.push(() => (child.kill("SIGKILL"), terminal.close()));
  return {
    async says(text: string): Promise<void> {
      for (let i = 0; i < 1_500; i++) {
        const at = screen.indexOf(text, read);
        if (at >= 0) return void (read = at + text.length);
        await Bun.sleep(20);
      }
      throw new Error(`the popup never said ${JSON.stringify(text)}:\n${screen}`);
    },
    type: (s: string) => terminal.write(s),
    ended: () => child.exited,
    /** What a pane of this size shows now: the last screenful, long lines wrapped. */
    shown(): string {
      const plain = screen.slice(screen.lastIndexOf("\u001b[2J") + 1).replace(/\u001b?\[[0-?]*[ -/]*[@-~]/g, "");
      const lines = plain.split(/\r?\n/).flatMap((l) => l.match(new RegExp(`.{1,${cols}}`, "gu")) ?? [""]);
      return lines.slice(-rows).join("\n");
    },
  };
}

/** A paste as a terminal that marks it sends it, and as one that doesn't. */
const PASTES = [["marked", (s: string) => `\u001b[200~${s.replaceAll("\n", "\r")}\u001b[201~`], ["unmarked", (s: string) => s.replaceAll("\n", "\r")]] as const;

async function withQuestions(): Promise<PlayRef> {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes of closed won", { id: "asks" });
  await advance(t.f, ref, { runner: new ScriptedRunner("many-p0s") });
  expect(loadPlay(t.f, ref).status).toBe("waiting_human");
  return ref;
}
const ANSWER = "answer (enter = default, s = skip) › ";
const toAnswers = async (p: ReturnType<typeof popup>, ref: PlayRef) => {
  if (loadReading(t.f, ref)) {
    await p.says("right? (enter = yes");
    p.type("\r");
  }
  await p.says(ANSWER);
};

test("inbox: Esc, then Enter, at the reading confirms and saves nothing", async () => {
  const ref = await withQuestions();
  const files = () => ["questions.json", "state.json", "events.jsonl"].map((n) => readFileSync(join(playDir(t.f, ref), n), "utf8"));
  const before = files();
  const p = popup("inbox");
  await p.says("right? (enter = yes");
  p.type("\u001b[D\u001b");
  await Bun.sleep(300);
  p.type("\r");
  expect(await p.ended()).toBe(0);
  expect(files()).toEqual(before);
  expect(p.shown()).not.toContain(ANSWER);
});

test("inbox: Esc closes the question and saves nothing, also after some words", async () => {
  const ref = await withQuestions();
  const before = readFileSync(join(playDir(t.f, ref), "questions.json"), "utf8");
  for (const typed of ["", "half an ans"]) {
    const p = popup("inbox");
    await toAnswers(p, ref);
    p.type(`${typed}\u001b`);
    await Bun.sleep(300);
    p.type("\r");
    expect(await p.ended()).toBe(0);
    expect(readFileSync(join(playDir(t.f, ref), "questions.json"), "utf8")).toBe(before);
  }
});

for (const [name, paste] of PASTES) {
  test(`inbox: a ${name} paste is one answer, whole, and answers nothing else`, async () => {
    const ref = await withQuestions();
    const before = loadQuestions(t.f, ref)!.questions.slice(1).map((q) => [q.id, q.status]);
    const p = popup("inbox");
    await toAnswers(p, ref);
    p.type(`\u001b[A${paste("US and Canada only\n100-500 people\napprove")}\r`); // an arrow key first: it types nothing
    await p.says("Answered Q1");
    await p.says(ANSWER);
    await Bun.sleep(300);
    p.type("\u001b");
    expect(await p.ended()).toBe(0);
    const [first, ...rest] = loadQuestions(t.f, ref)!.questions;
    expect(first).toMatchObject({ status: "answered", answer: "US and Canada only\n100-500 people\napprove" });
    expect(rest.map((q) => [q.id, q.status])).toEqual(before);
  });

  test(`idea: every line of a ${name} paste is the idea`, async () => {
    t = tempFactory();
    const idea = "Lookalikes of closed won\n  - US only\n  - routed to the AE";
    const p = popup("idea");
    await p.says("raw idea › ");
    p.type(`${paste(idea)}\r`);
    await p.says("Enter to close › ");
    expect(p.shown()).toContain(`next: gw run acme/${listPlays(t.f)[0]!.id} --detach   # starts it in the background`); // no Herdr here, so no tab has it
    p.type("\r");
    expect(await p.ended()).toBe(0);
    expect(listPlays(t.f).map((x) => x.idea)).toEqual([idea]);
  });

  test(`gates: a ${name} paste with approve on a line of its own approves nothing, and a rejection keeps every line`, async () => {
    t = await factoryAtGateA();
    const ref = { client: "acme", id: "p-01" };
    const words = "Please change these before I approve:\n1. only the US\n2. no Slack\napprove";
    const p = popup("gates");
    await p.says("[s]kip › ");
    p.type(`${paste(`Not like this yet\napprove\nyes`)}\r`);
    await p.says("[c]ancel › ");
    p.type("c\r");
    expect(await p.ended()).toBe(0);
    expect([loadApproval(t.f, ref, "A"), loadPlay(t.f, ref).status]).toEqual([null, "gate"]);
    const q = popup("gates");
    await q.says("[s]kip › ");
    q.type("r\r");
    await q.says("what should change? › ");
    q.type(`${paste(words)}\r`);
    await q.says("exact ruling? [y/N] › ");
    await Bun.sleep(300);
    expect(loadPlay(t.f, ref).status).toBe("gate"); // the last lines didn't answer this one
    q.type("n\r");
    expect(await q.ended()).toBe(0);
    expect(JSON.parse(readFileSync(approvalPath(t.f, ref, "A"), "utf8"))).toMatchObject({ decision: "rejected", comment: words });
  });
}

// Herdr gives the popup 85% by 80% of the window: 120x35 and 80x24 windows, and a bare 80x24.
for (const [cols, rows] of [[68, 19], [80, 24], [102, 28]] as const) {
  test(`gates at ${cols}x${rows}: what is approved stays beside the prompt, and the rest is a key away`, async () => {
    t = await factoryAtGateA();
    const p = popup("gates", cols, rows);
    const PROMPT = "[s]kip › ";
    /** The play and its client, the cost and what approving does. */
    const stays = () => {
      const now = p.shown().replace(/\s+/g, " ");
      for (const text of ["Gate A · acme/p-01 · Acme", "Approving: ", "/run planned", "creates 6 fields and 1 audience", "type approve"]) expect(now).toContain(text);
      return now;
    };
    await p.says(PROMPT);
    expect(stays()).toMatch(/↑ \d+ more lines? above: u, then Enter/);
    let pages = 0;
    while (p.shown().includes("above: u")) {
      p.type("u\r");
      await p.says("\u001b[2J");
      await p.says(PROMPT);
      stays();
      if (++pages > 20) throw new Error("the top is never reached");
    }
    expect(p.shown()).toContain("gate hash"); // the review's first lines
    expect(p.shown()).toMatch(/↓ \d+ below: d, then Enter/);
    p.type("d\r");
    await p.says("\u001b[2J");
    await p.says(PROMPT);
    expect(stays()).not.toContain("gate hash");
    p.type("yes\r"); // no page key, and no approval
    await p.says("Type approve in full");
    await p.says(PROMPT);
    stays();
    p.type("\u001b");
    expect(await p.ended()).toBe(0);
    expect([loadApproval(t.f, { client: "acme", id: "p-01" }, "A"), loadPlay(t.f, { client: "acme", id: "p-01" }).status]).toEqual([null, "gate"]);
  });
}

test("gates: Gate B on a small screen keeps the cost and what gets published beside the prompt", async () => {
  t = await factoryAtGateA();
  const ref = { client: "acme", id: "p-01" };
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect((await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") })).stage).toBe("gate_b");
  const p = popup("gates", 68, 19);
  await p.says("[s]kip › ");
  for (const text of ["Gate B · acme/p-01 · Acme", "/run", "publishes snapshot ", " more lines above: u, then Enter"]) expect(p.shown().replace(/\s+/g, " ")).toContain(text);
  p.type("\u001b");
  expect(await p.ended()).toBe(0);
  expect(loadPlay(t.f, ref).stage).toBe("gate_b");
});

test("gates: closing the last question of a rejection rejects nothing, and neither does a blank", async () => {
  t = await factoryAtGateA();
  for (const answers of [["r", "only the US"], ["r", "1: <your ruling>", "n"]]) await gatesPopup(t.f, { asker: { question: async () => answers.shift() ?? null, close() {} } });
  expect(loadPlay(t.f, { client: "acme", id: "p-01" }).status).toBe("gate");
});

test("words made only of control characters are refused by every route", async () => {
  const refused = (run: () => unknown): string => {
    try {
      run();
    } catch (e) {
      return (e as Error).message;
    }
    return "taken";
  };
  t = await factoryAtGateA();
  const [f, ref] = [t.f, { client: "acme", id: "p-01" }];
  createPlay(f, "acme", "another idea", { id: "asks" });
  await advance(f, { client: "acme", id: "asks" }, { runner: new ScriptedRunner("many-p0s") });
  const plays = listPlays(f).length;
  const questions = loadQuestions(f, { client: "acme", id: "asks" });
  const cli = (...args: string[]) => Bun.spawnSync(["bun", MAIN, ...args], { stdin: "ignore", env: env() });
  for (const keys of ["\u001b", "\u001b[A\u001b[B", " \u0007\u200b "]) {
    const only = "holds only control characters";
    expect(refused(() => answerQuestion(f, { client: "acme", id: "asks" }, "Q1", keys))).toContain(only);
    expect(refused(() => correctReading(f, { client: "acme", id: "asks" }, keys))).toContain(only);
    for (const decision of ["approved", "rejected"] as const) for (const comment of [keys, `Q1: ${keys}`]) expect(refused(() => decideGate(f, ref, { gate: "A", decision, comment }))).toContain(only);
    expect(refused(() => reopenGate(f, ref, { gate: "A", comment: keys }))).toContain(only);
    expect(refused(() => createPlay(f, "acme", keys))).toContain("An idea needs words");
    const asked = [keys];
    await ideaPopup(f, () => {}, { asker: { question: async () => asked.shift() ?? null, close() {} } });
  }
  for (const args of [["answer", "acme/asks", "Q1", "\u001b"], ["approve", "acme/p-01", "--gate", "A", "--comment", "\u001b"], ["stop", "acme/asks", "--comment", "\u001b[A"], ["idea", "acme", "\u001b"]]) expect([args[0], cli(...args).exitCode]).toEqual([args[0], 1]);
  expect([listPlays(f).length, loadPlay(f, ref).status, loadApproval(f, ref, "A")]).toEqual([plays, "gate", null]);
  expect(loadQuestions(f, { client: "acme", id: "asks" })).toEqual(questions);
});
