/**
 * ORCHID-757: what a person types or pastes in a Herdr popup is saved whole or not at all. The popups here are gw's own,
 * each on a real terminal (a pty), because what a key or a paste sends is what went wrong.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { approvalPath, correctReading, gateHash, loadApproval, reopenGate } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { createPlay, listPlays, loadPlay, loadReading, type PlayRef, playDir } from "../src/core/play.ts";
import { answerQuestion, loadQuestions } from "../src/core/questions.ts";
import { gatesPopup, ideaPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideRead as decideGate, factoryAtGateA, type TempFactory, tempFactory } from "./helpers.ts";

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
  return { PATH: `${join(process.execPath, "..")}:/usr/bin:/bin`, HOME: home, TERM: "xterm-256color", GW_HOME: t.f.root, GREENWARE_STATE_DIR: join(home, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_TWIN_WORKSPACE: "seeded", GW_NO_UPDATE_CHECK: "1" };
};

/** `gw herdr <popup>` on a terminal of its own. `says` waits for text that comes after what was read before. */
function popup(name: string, cols = 200, rows = 50, command = [MAIN, "herdr", name]) {
  let screen = "";
  let read = 0;
  const child = Bun.spawn(["bun", ...command], { env: env(), terminal: { cols, rows, data: (_: unknown, d: Uint8Array) => void (screen += Buffer.from(d).toString("utf8")) } } as Parameters<typeof Bun.spawn>[1]);
  const { terminal } = child as unknown as { terminal: { write(s: string): void; resize(cols: number, rows: number): void; close(): void } };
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
    closeWindow: () => terminal.close(),
    /** Waits until the popup drew itself again. */
    async resize(to: [cols: number, rows: number]): Promise<void> {
      [cols, rows] = to;
      read = screen.length;
      terminal.resize(cols, rows);
      await this.says("\u001b[2J");
      await Bun.sleep(300);
    },
    ended: () => child.exited,
    /** What a pane of this size shows now: the last screenful, long lines wrapped. */
    shown(): string {
      const plain = screen.slice(Math.max(0, screen.lastIndexOf("\u001b[2J"))).replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, "");
      const lines = plain.split(/\r?\n/).flatMap((l) => l.match(new RegExp(`.{1,${cols}}`, "gu")) ?? [""]);
      return lines.slice(-rows).join("\n");
    },
  };
}

const SKIP = "[s]kip › ";
/** Reads the review to its end, a screenful at a time: only then does the popup take an approval. */
async function toApprove(p: ReturnType<typeof popup>): Promise<void> {
  for (let pages = 0; pages < 200; pages++) {
    await p.says(SKIP);
    if (!p.shown().trimEnd().endsWith(SKIP.trimEnd()) || !/enter for more[^\n]*$/.test(p.shown().replace(/\s+/g, " ").trimEnd().slice(-70))) return;
    p.type("\r");
  }
  throw new Error("the end of the review is never reached");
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
    /** The play and its client, what it does, the cost and what approving does. */
    const stays = () => {
      const now = p.shown().replace(/\s+/g, " ");
      for (const text of ["Gate A · acme/p-01 · Acme", "You asked for: \"lookalikes", "One scheduled pass: about 299 credits", "Approving creates 6 fields and 1 saved audience", "type approve"]) expect(now).toContain(text);
      return now;
    };
    await toApprove(p);
    expect(stays()).toMatch(/↑ \d+ more lines? above: u, then Enter/);
    let pages = 0;
    while (p.shown().includes("above: u")) {
      p.type("u\r");
      await p.says("\u001b[2J");
      await p.says(PROMPT);
      stays();
      if (++pages > 20) throw new Error("the top is never reached");
    }
    const TOP = "Simulated Clay: nothing reaches a real workspace"; // the review's first lines
    expect(p.shown()).toContain(TOP);
    expect(p.shown()).toMatch(/↓ \d+ below: Enter/);
    p.type("\r");
    await p.says("\u001b[2J");
    await p.says(PROMPT);
    expect(stays()).not.toContain(TOP);
    p.type("d\r"); // the details, and back
    await p.says("\u001b[2J");
    await p.says(PROMPT);
    expect(stays()).toContain("The plan's steps that act, or that Greenware can't judge, in full");
    p.type("d\r");
    await p.says("\u001b[2J");
    await p.says(PROMPT);
    expect(stays()).toContain("gate hash");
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
  await toApprove(p);
  for (const text of ["Gate B · acme/p-01 · Acme", "Nothing was confirmed on real records: 0 of 4 checks", "credits a run, and what one", "Can't be undone once live: 1 change at go-live", " more lines above: u, then Enter"]) expect(p.shown().replace(/\s+/g, " ")).toContain(text);
  p.type("\u001b");
  expect(await p.ended()).toBe(0);
  expect(loadPlay(t.f, ref).stage).toBe("gate_b");
});

const REF = { client: "acme", id: "p-01" };
const undecided = () => expect([loadApproval(t.f, REF, "A"), loadPlay(t.f, REF).status]).toEqual([null, "gate"]);

test("closing the window on a half-typed line approves nothing, answers nothing and starts nothing", async () => {
  // Without the signal that usually ends gw first, so the reader always gets to see that the terminal is gone.
  const module = JSON.stringify(join(import.meta.dir, "..", "src", "herdr", "interactive.ts"));
  const alone = (call: string) => ["-e", `process.on("SIGHUP", () => {}); const p = await import(${module}); const { loadFactory } = await import(${JSON.stringify(join(import.meta.dir, "..", "src", "core", "factory.ts"))}); await p.${call}; process.exit(0);`];
  const half = async (call: string, prompt: string, typed: string) => {
    const p = popup("", 200, 50, alone(call));
    await p.says(prompt);
    p.type(typed);
    await Bun.sleep(300);
    p.closeWindow();
    await p.ended();
  };
  t = await factoryAtGateA();
  await half("gatesPopup(loadFactory())", "[s]kip › ", "approve");
  undecided();
  const plays = listPlays(t.f).length;
  await half("ideaPopup(loadFactory(), () => false)", "raw idea › ", "Lookalikes of closed won that are");
  expect(listPlays(t.f).length).toBe(plays);
});

test("gates: after an Esc nothing typed before it is approved, however fast the next key comes", async () => {
  t = await factoryAtGateA();
  for (const keys of ["\u001b\u001b", "\u001b\r", "\u001bOK", "\u001b\u001b[A", "\u001bx", "\u001b[", "\r\u001b"]) {
    const p = popup("gates");
    await p.says("[s]kip › ");
    p.type("approve");
    await Bun.sleep(150);
    p.type(keys);
    await Bun.sleep(200);
    p.type("\r");
    await Bun.sleep(200);
    // What is left on the line is nothing, and a blank Enter only asks again.
    p.type("s\r");
    expect([keys, await p.ended()]).toEqual([keys, 0]);
    undecided();
  }
  // Alt with a letter looks the same as Esc and that letter: Enter then sends nothing, and neither does a second one.
  const p = popup("gates");
  await p.says("[s]kip › ");
  p.type("approve");
  await Bun.sleep(150);
  p.type("\u001bb");
  await Bun.sleep(150);
  p.type("\r");
  await p.says("Not sent: an Esc or Alt key came before that Enter. Type it again");
  p.type("\r");
  await Bun.sleep(900);
  p.type("s\r");
  expect(await p.ended()).toBe(0);
  undecided();
});

test("idea: Alt with Delete takes back a word, and the words stay on the line for an Enter of their own", async () => {
  t = tempFactory();
  const p = popup("idea");
  await p.says("raw idea › ");
  p.type("Lookalikes of closed won in the US now\u001b\u007f");
  await Bun.sleep(150);
  p.type("\r");
  await p.says("Enter sends it");
  await Bun.sleep(900);
  expect(listPlays(t.f)).toEqual([]);
  p.type("only\r");
  await p.says("Enter to close › ");
  p.type("\r");
  expect(await p.ended()).toBe(0);
  expect(listPlays(t.f).map((x) => x.idea)).toEqual(["Lookalikes of closed won in the US only"]);
});

test("gates: a rejection that quotes a merge tag is taken, and words gw refuses come back on the line", async () => {
  const reject = async (words: string, then: (p: ReturnType<typeof popup>) => Promise<void> = async () => {}) => {
    t?.cleanup();
    t = await factoryAtGateA();
    const p = popup("gates");
    await p.says("[s]kip › ");
    p.type("r\r");
    await p.says("what should change? › ");
    p.type(`${words}\r`);
    await then(p);
    await p.says("exact ruling? [y/N] › ");
    p.type("n\r");
    expect(await p.ended()).toBe(0);
    return JSON.parse(readFileSync(approvalPath(t.f, REF, "A"), "utf8")) as { comment: string };
  };
  const quoted = "In email 1: “<First name>, saw your post” is too casual, make it formal";
  expect((await reject(quoted)).comment).toBe(quoted);
  const kept = await reject("Only the US; D1: <your ruling>", async (p) => {
    await p.says("Your words are on the line again");
    await p.says("what should change? › Only the US; D1: <your ruling>");
    p.type(`${"\u007f".repeat("<your ruling>".length)}90 days\r`);
  });
  expect(kept.comment).toBe("Only the US; D1: 90 days");
  // What only looks like a password goes on when the person says so, and the play's history says they did.
  const odd = "The subject line is password: goodbye";
  const vouched = await reject(odd, async (p) => {
    await p.says("Is it safe to save as it is? [y/N] › ");
    p.type("y\r");
  });
  expect(vouched.comment).toBe(odd);
  expect(readFileSync(join(playDir(t.f, REF), "events.jsonl"), "utf8")).toContain('"notASecret":{"in":["This rejection"]');
});

/** Gate B, over a cap a person set and with 30 checks that didn't pass. */
async function warnedAtGateB(): Promise<void> {
  t = await factoryAtGateA();
  decideGate(t.f, REF, { gate: "A", decision: "approved" });
  expect((await advance(t.f, REF, { runner: new ScriptedRunner("lookalikes") })).stage).toBe("gate_b");
  const edit = (name: string, change: (x: { assertions: Record<string, unknown>[]; verdicts: Record<string, unknown>[] }) => void) => {
    const path = join(playDir(t.f, REF), name);
    const x = JSON.parse(readFileSync(path, "utf8"));
    change(x);
    writeFileSync(path, JSON.stringify(x));
  };
  edit("contract.json", (c) => void c.assertions.push({ ...c.assertions[0], id: "A99", statement: "cost:1/run", goldRef: null }));
  // The cap was in the contract the person approved.
  writeFileSync(approvalPath(t.f, REF, "A"), JSON.stringify(signRecord(t.f.root, { ...loadApproval(t.f, REF, "A")!, artifactHash: gateHash(t.f, REF, "A") })));
  edit("verification.json", (v) => void v.verdicts.push(...Array.from({ length: 30 }, (_, i) => ({ ...v.verdicts[0], id: `A${100 + i}`, status: "unverified" }))));
}
/** What a person has to see beside a prompt that approves, in 40 columns and 12 rows. */
const inSight = (p: ReturnType<typeof popup>, more: string[]) => {
  const flat = (x: string) => x.replace(/\s+/g, ""); // a word may be cut in two at the edge
  for (const text of ["Gate B · acme/p-01 · Acme", "Nothing was confirmed on real records:", "About 14 to 16 credits a run, and what", "Over a cost limit a person set: A99", "Can't be undone once live", ...more]) expect(flat(p.shown())).toContain(flat(text));
};
const CHOICES = ["as is", "[r]eject", "[c]ancel › "];

test("gates at 40x12: the cost cap, the checks that didn't pass and the cost are beside the prompt, also at the as-is prompt", async () => {
  await warnedAtGateB();
  const p = popup("gates", 40, 12);
  await toApprove(p);
  inSight(p, ["above: u, then Enter", "type approve"]);
  p.type("yes but only US\r");
  await p.says("[c]ancel › ");
  inSight(p, CHOICES);
  p.type("\u001b");
  expect(await p.ended()).toBe(0);
  expect(loadPlay(t.f, REF).stage).toBe("gate_b");
});

test("gates: one Enter too many at the end of the review closes nothing, and approve still counts", async () => {
  t = await factoryAtGateA();
  const p = popup("gates", 80, 24);
  await toApprove(p);
  p.type("\r");
  await p.says("Nothing was decided. Type approve, or r to reject, or s to leave it at the gate.");
  p.type("\r");
  await Bun.sleep(200);
  expect(loadPlay(t.f, REF).status).toBe("gate");
  p.type("approve\r");
  await p.says("Approved Gate A");
  p.type("\u001b");
  expect(await p.ended()).toBe(0);
});

test("gates: a window made small while a review is open shows what is approved again, with what was typed", async () => {
  await warnedAtGateB();
  const p = popup("gates", 200, 200);
  await p.says("[s]kip › ");
  p.type("yes but only");
  await Bun.sleep(150);
  await p.resize([40, 12]);
  inSight(p, ["above: u, then Enter", "[s]kip › yes but only"]);
  await p.resize([200, 200]);
  p.type(" US\r");
  await p.says("[c]ancel › ");
  await p.resize([40, 12]);
  inSight(p, CHOICES);
  p.type("\u001b");
  expect(await p.ended()).toBe(0);
  expect(loadPlay(t.f, REF).stage).toBe("gate_b");
});

test("inbox: an answer given elsewhere while the popup waits for a person is kept, and theirs is shown", async () => {
  const ref = await withQuestions();
  const answers = () => loadQuestions(t.f, ref)!.questions.map((q) => q.answer);
  // While it asks whether the words are safe, and while refused words are on the line again.
  const p = popup("inbox");
  await toAnswers(p, ref);
  p.type("The subject line is password: goodbye\r");
  await p.says("Is it safe to save as it is? [y/N] › ");
  answerQuestion(t.f, ref, "Q1", "EU only");
  p.type("y\r");
  await p.says("Q1 was answered meanwhile (EU only); left as it is.");
  await p.says("Your words");
  await p.says(ANSWER);
  p.type("<the segment>\r");
  await p.says("answer Q2 › <the segment>");
  answerQuestion(t.f, ref, "Q2", "Fintech");
  p.type(`${"\u007f".repeat("<the segment>".length)}Health care\r`);
  await p.says("Q2 was answered meanwhile (Fintech); left as it is.");
  await p.says('Your words, not saved: "Health care"');
  await p.says(ANSWER);
  p.type("\u001b");
  expect(await p.ended()).toBe(0);
  expect(answers().slice(0, 2)).toEqual(["EU only", "Fintech"]);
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
