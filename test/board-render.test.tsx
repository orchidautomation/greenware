/**
 * The board reads as a finished app (ORCHID-287): it keeps the terminal's own background, renders the document
 * tabs as markdown, fits the graph to the pane, names the stages and spaces out the inbox. Rendered with OpenTUI's
 * test renderer at 80×24 and 200×50.
 */
import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { appendFileSync, copyFileSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BaseRenderable } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { advance } from "../src/core/engine.ts";
import { addClient } from "../src/core/factory.ts";
import { loadApproval, setAside } from "../src/core/gates.ts";
import { appendEvent, createPlay, listPlays, type PlayRef, playDir, loadPlay, readEvents, savePlay, setStatus } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion, loadQuestions } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { App } from "../src/tui/App.tsx";
import { graphFit, parseFlowchart } from "../src/tui/graph.ts";
import { fitTables, inlineSpans } from "../src/tui/markdown.ts";
import { factoryAtGateA, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

let t: TempFactory;
let setup: Awaited<ReturnType<typeof testRender>> | undefined;
afterEach(() => {
  setup?.renderer.destroy();
  setup = undefined;
  t?.cleanup();
});

const FIXTURES = join(import.meta.dir, "..", "fixtures", "board");
const GRAPH = readFileSync(join(FIXTURES, "workflow.mmd"), "utf8");

/** A play at Decompose with the fixture plan, spec and 20-node graph in its folder. */
function playWithDocs(id = "la-01"): PlayRef {
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id });
  const dir = playDir(t.f, loadPlay(t.f, ref));
  for (const file of ["plan.md", "spec.md", "workflow.mmd"]) copyFileSync(join(FIXTURES, file), join(dir, file));
  return ref;
}

async function board(width: number, height: number, keys: string[] = []): Promise<string> {
  setup = await testRender(() => <App factory={t.f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width, height });
  for (let i = 0; i < 3; i++) await setup.renderOnce();
  for (const k of keys) {
    setup.mockInput.pressKey(k);
    for (let i = 0; i < 3; i++) await setup.renderOnce();
  }
  return setup.captureCharFrame();
}

/** The tab key presses from Now: l moves one tab right. */
const TAB = { Spec: ["l"], Plan: ["l", "l"], Graph: ["l", "l", "l"], Cost: ["h"] } as const;

function walk(node: BaseRenderable, out: BaseRenderable[] = []): BaseRenderable[] {
  out.push(node);
  for (const child of (node as unknown as { getChildren(): BaseRenderable[] }).getChildren?.() ?? []) walk(child, out);
  return out;
}

describe("the terminal's own background shows through", () => {
  for (const [w, h] of [
    [80, 24],
    [200, 50],
  ] as const) {
    test(`no box paints a background, and text sets none either (${w}×${h})`, async () => {
      t = tempFactory();
      playWithDocs();
      await board(w, h);
      const nodes = walk(setup!.renderer.root);
      expect(nodes.length).toBeGreaterThan(10);
      const painted = nodes.filter((n) => {
        const bg = (n as { backgroundColor?: { a: number } }).backgroundColor;
        const textBg = (n as { bg?: { a: number } }).bg;
        return (bg && bg.a > 0) || (textBg && textBg.a > 0);
      });
      expect(painted.map((n) => n.id)).toEqual([]);
    });
  }
});

describe("colors come from the terminal's own palette, so a light theme reads as well as a dark one", () => {
  for (const [w, h, keys] of [
    [80, 24, []],
    [200, 50, [...TAB.Plan]],
    [80, 24, ["2"]],
  ] as const) {
    test(`no visible text in a fixed RGB color; the strip's marks in palette colors (${w}×${h} ${keys.join("") || "board"})`, async () => {
      t = tempFactory();
      playWithDocs("la-02");
      const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "la-01" });
      await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") }); // waits at Clarify
      await board(w, h, [...keys]);
      type Span = { text: string; fg: { intent: string; slot: number }; bg: { a: number; intent: string } };
      const spans = (setup!.captureSpans().lines as Array<{ spans: Span[] }>).flatMap((l) => l.spans);
      const fixed = spans.filter((sp) => sp.text.trim() && sp.fg.intent === "rgb").map((sp) => sp.text.trim());
      expect(fixed).toEqual([]);
      if (!keys.length) {
        const done = spans.find((sp) => sp.text === "✓")!; // the strip's first mark (the legend's is "✓ done")
        expect([done.fg.intent, done.fg.slot]).toEqual(["indexed", 2]); // green: done
      }
    });
  }
});

describe("document tabs render markdown, not its markers", () => {
  const noMarkers = (frame: string) => {
    expect(frame).not.toContain("**");
    expect(frame).not.toContain("`");
    expect(frame).not.toMatch(/\|\s*-{3}/);
  };

  test("Plan at 200×50: bold and code lose their markers, and the table draws as aligned columns", async () => {
    t = tempFactory();
    playWithDocs();
    const frame = await board(200, 50, [...TAB.Plan]);
    noMarkers(frame);
    expect(frame).toContain("Workflow: [GREENWARE] acme: lookalikes v1. One open ruling in needs-ruling.md.");
    expect(frame).toContain("1. N1 Trigger: Find leads (cpj_criteria, companies), limit 25.");
    // One row of the table: its three cells, each starting under its header's column.
    const lines = frame.split("\n");
    const header = lines.find((l) => /│Standard\s+│Implemented by\s+│Notes/.test(l))!;
    const row = lines.find((l) => l.includes("│budget.play"))!;
    expect(header).toBeDefined();
    expect(row).toBeDefined();
    expect(row.indexOf("│Batch limit")).toBe(header.indexOf("│Implemented by"));
    expect(row.indexOf("│A8.")).toBe(header.indexOf("│Notes"));
  });

  test("Plan at 80×24: a table too wide for the pane reads as key: value rows", async () => {
    t = tempFactory();
    playWithDocs();
    const frame = await board(80, 24, [...TAB.Plan]);
    noMarkers(frame);
    expect(frame).toContain("budget.play");
    expect(frame).toMatch(/Implemented by: Batch limit 25/);
    expect(frame).toMatch(/Notes: A8\. The cap is 60 data/);
  });

  test("Spec and Cost show no markdown markers either", async () => {
    t = tempFactory();
    playWithDocs();
    const spec = await board(80, 24, [...TAB.Spec]);
    noMarkers(spec);
    expect(spec).toContain("Goal: lookalikes of the last 45 days");
    setup!.renderer.destroy();
    const cost = await board(200, 50, [...TAB.Cost]);
    noMarkers(cost);
    expect(cost).toContain("What the plan says drives cost");
    expect(cost).toMatch(/│Find leads search\s+│25 hits\s+│25 × S/);
  });

  test("fitTables keeps a table that fits and turns one that doesn't into rows; fenced code is left alone", () => {
    const md = "| A | B | C |\n|---|---|---|\n| x | y | z |";
    expect(fitTables(md, 200)).toBe(md);
    expect(fitTables(md, 30)).toBe("**x**\n\n- B: y\n- C: z\n");
    const fenced = "```\n| A | B |\n|---|---|\n```";
    expect(fitTables(fenced, 10)).toBe(fenced);
  });

  test("inline spans: bold and code without their markers, plain text kept", () => {
    expect(inlineSpans("run `gw answer` **now**, please")).toEqual([{ text: "run " }, { text: "gw answer", code: true }, { text: " " }, { text: "now", bold: true }, { text: ", please" }]);
    expect(inlineSpans("")).toEqual([{ text: "" }]);
  });
});

describe("the graph fits the pane", () => {
  const labels = parseFlowchart(GRAPH).nodes.map((n) => n.label);

  test("the 20-node fixture parses to 20 labelled nodes", () => {
    expect(labels).toHaveLength(20);
    expect(labels).toContain("GREENWARE result to results.csv");
  });

  test("Graph at 80 columns: every node label and branch label in full, no line past the pane", async () => {
    t = tempFactory();
    playWithDocs();
    // 80 columns wide; tall enough to hold the whole outline at once.
    const frame = await board(80, 120, [...TAB.Graph]);
    // The detail pane's text, rows joined: a long label wraps onto the next row (at a space or after punctuation).
    const pane = frame
      .split("\n")
      .filter((l) => l.includes("││"))
      .map((l) => l.slice(l.indexOf("││") + 2).replace(/[│█▀▄]+\s*$/, ""))
      .slice(1) // the tab bar, whose "…" marks tabs left out
      .join("");
    const squash = (s: string) => s.replace(/\s+/g, "");
    expect(pane).toContain("Shown as an outline");
    expect(pane).not.toContain("…");
    for (const label of labels) expect(squash(pane)).toContain(squash(label));
    expect(squash(pane)).toContain(squash("default: suppressed / held → GREENWARE result to results.csv"));
    for (const line of frame.split("\n")) expect(Bun.stringWidth(line)).toBeLessThanOrEqual(80);
  });

  test("graphFit draws only what fits: as written when wide enough, else top-down or the outline", () => {
    const small = "flowchart LR\n  A[Start] --> B{Fit >= 70}\n  B -- yes --> C[Contacts by persona]\n  B -- default --> D[Rejected]";
    const wide = graphFit(small, 200);
    expect(wide.mode).toBe("drawn");
    const narrow = graphFit(small, 40);
    expect(narrow.mode).toBe("drawn");
    if (narrow.mode === "drawn") {
      for (const l of narrow.lines) expect(Bun.stringWidth(l)).toBeLessThanOrEqual(40);
      expect(narrow.lines.join("\n")).toContain("Fit >= 70");
    }
    const big = graphFit(GRAPH, 44);
    expect(big.mode).toBe("outline");
    if (big.mode === "outline") expect(big.lines.filter((l) => l.node).map((l) => l.text.slice(2))).toEqual(expect.arrayContaining(labels));
  });
});

describe("plays say which stage they're at and which are done", () => {
  test("no 2-letter stage columns; a legend, a progress strip and the stage's full name", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "la-01" });
    await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") }); // waits at Clarify
    for (const [w, h] of [
      [80, 24],
      [200, 50],
    ] as const) {
      const frame = await board(w, h);
      expect(frame).not.toMatch(/\bDE\s+CL\s+RE\b/);
      expect(frame).toContain("✓ done");
      expect(frame).toContain("· to do");
      expect(frame).toMatch(/✓\?·+ Clarify · 2 of 12/);
      expect(frame).toContain("waiting on you");
      setup!.renderer.destroy();
    }
  });
});

describe("the inbox groups questions by play", () => {
  test("each play ref once, its questions under it, a blank line before each question, priority in words", async () => {
    t = tempFactory();
    for (const id of ["la-01", "la-02", "la-03", "la-04"]) {
      const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id });
      await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") });
    }
    for (const [w, h] of [
      [80, 24],
      [200, 50],
    ] as const) {
      const frame = await board(w, h, ["2"]);
      const lines = frame.split("\n");
      const panel = (l: string) => l.replace(/^│/, "").replace(/│.*$/, "").replace(/[█▀▄]+$/, "").trim();
      expect(lines.filter((l) => panel(l).startsWith("acme/la-01")).length).toBe(1);
      const qs = lines.map((l, i) => [panel(l), i] as const).filter(([l]) => /^(▸ )?Q\d+ · /.test(l));
      expect(qs.length).toBeGreaterThanOrEqual(2);
      for (const [, i] of qs) expect(panel(lines[i - 1]!)).toBe("");
      expect(frame).toMatch(/Q1 · (blocks the plan|blocks the build|has a safe default)/);
      expect(frame).toContain("if you skip: ");
      expect(lines.filter((l) => l.trim()).at(-1)).toContain("⏎ answer"); // the footer stays on screen
      if (w === 200) expect(lines.filter((l) => panel(l).startsWith("acme/la-02")).length).toBe(1);
      setup!.renderer.destroy();
    }
  });
});

/** The board, reading its list again every 40 ms, with what its keys started. */
async function liveBoard(width = 180, height = 44) {
  const retried: string[] = [];
  const s = (setup = await testRender(() => <App factory={t.f} refreshMs={40} links={false} actions={{ kick: () => {}, retry: (r) => retried.push(`${r.client}/${r.id}`), quit: () => {} }} />, { width, height }));
  const until = async (text: string | RegExp) => {
    for (let i = 0; i < 500; i++) {
      await s.renderOnce();
      const frame = s.captureCharFrame();
      if (typeof text === "string" ? frame.includes(text) : text.test(frame)) return frame;
      await Bun.sleep(10);
    }
    throw new Error(`never showed ${text}:\n${s.captureCharFrame()}`);
  };
  const press = async (...keys: string[]) => {
    for (const k of keys) {
      s.mockInput.pressKey(k);
      await Bun.sleep(5);
      await s.renderOnce();
    }
  };
  /** Page down to the end of the review an approve prompt shows, as a person has to before the board takes a yes. */
  const readOn = async () => {
    for (let i = 0; i < 60 && s.captureCharFrame().includes("read to the end to approve"); i++) await press("\x1b[6~");
    expect(s.captureCharFrame()).not.toContain("read to the end to approve");
  };
  await s.renderOnce();
  return { s, until, press, readOn, retried };
}

test("the cursor stays on the question and play chosen when another process takes rows away; a key on a row that is gone does nothing (ORCHID-756)", async () => {
  t = tempFactory();
  addClient(t.f, { id: "globex", name: "Globex", clayWorkspaceId: "ws_demo2" });
  const runner = new ScriptedRunner("lookalikes");
  const a = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "a-01" });
  const b = createPlay(t.f, "globex", "lookalikes off closed-won", { id: "b-01" });
  for (const ref of [a, b]) await advance(t.f, ref, { runner });
  const status = (ref: PlayRef, id: string) => loadQuestions(t.f, ref)!.questions.find((q) => q.id === id)!.status;
  const { press, until, retried } = await liveBoard();
  await press("2", "j");
  await until("▸ Q2");
  // acme's Q1 is answered elsewhere: every row moves up one, and the cursor stays on acme's Q2.
  answerQuestion(t.f, a, "Q1", "US only");
  await until("Inbox (3)");
  await press("d");
  await until("Inbox (2)");
  expect([status(a, "Q2"), status(b, "Q1"), status(b, "Q2")]).toEqual(["assumed", "open", "open"]);
  // The chosen question itself is answered elsewhere: keys do nothing until the person moves.
  await until(/▸ Q1/);
  answerQuestion(t.f, b, "Q1", "EMEA only");
  await until("Inbox (1)");
  await press("d");
  await until("That row is gone");
  expect(status(b, "Q2")).toBe("open");
  await press("j", "d");
  await until("Inbox (0)");
  expect(status(b, "Q2")).toBe("assumed");
  // r retries the play the cursor is on, after a play above it appears and moves it down.
  setStatus(t.f, loadPlay(t.f, b), "blocked", "Clay unavailable");
  setStatus(t.f, loadPlay(t.f, a), "blocked", "Clay unavailable");
  await press("1");
  for (const _ of [0, 1]) await press("j");
  await until("▸ globex/b-01");
  createPlay(t.f, "acme", "another play", { id: "a-00" });
  await until("acme/a-00");
  await press("r");
  expect(retried).toEqual(["globex/b-01"]);
});

test("a plan changed while the board's approve prompt is open is not approved (ORCHID-756)", async () => {
  t = tempFactory({ gold: true });
  const runner = new ScriptedRunner("lookalikes");
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "a-01" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  const { s, press, until, readOn } = await liveBoard();
  await press("a");
  await until("Type approve to confirm");
  await readOn();
  appendFileSync(join(playDir(t.f, ref), "plan.md"), "\n- Route every lead to one AE.\n");
  await s.mockInput.typeText("approve");
  s.mockInput.pressEnter();
  const frame = await until("changed since you reviewed it");
  expect(frame).toContain("Changed: plan.md");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
});

/** The live board at a play's Gate A, with `words` typed after approve and refused. */
async function refusedOnBoard(words: string, needsRuling?: string, shown = words, aside?: string) {
  t = tempFactory({ gold: true });
  const runner = new ScriptedRunner("lookalikes");
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "a-01" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  if (needsRuling) writeFileSync(join(playDir(t.f, ref), "needs-ruling.md"), needsRuling);
  if (aside) savePlay(t.f, { ...loadPlay(t.f, ref), planAsks: { wrote: [], aside } });
  const { s, press, until, readOn } = await liveBoard(180, 24);
  const say = async (text: string) => {
    await s.mockInput.typeText(text);
    s.mockInput.pressEnter();
  };
  await press("a");
  await until("Type approve to confirm");
  await say(`approve, ${words}`);
  const frame = (await until("Nothing was approved")).replace(/\s+/g, " ");
  expect(frame).toContain(shown);
  expect(frame).toContain(needsRuling ? "reject · cancel" : aside ? "as is · reject · cancel" : "as is · approve · reject · cancel");
  expect(frame.includes("as is ·")).toBe(!needsRuling);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  return { ref, say, until, readOn };
}

const WORDS = "Bob in finance wants his own copy";

test("the board keeps refused words on screen; as is approves with them on record (ORCHID-756)", async () => {
  const { ref, say, until, readOn } = await refusedOnBoard(WORDS);
  await readOn();
  await say("as is");
  await until("change nothing");
  expect(loadApproval(t.f, ref, "A")).toMatchObject({ decision: "approved", comment: WORDS });
  expect(readEvents(t.f, ref).filter((e) => e.type === "gate.decided").at(-1)!.data).toMatchObject({ asIs: true });
});

test("approve after refused words on the board records that they were set aside (ORCHID-756)", async () => {
  const { ref, say, until, readOn } = await refusedOnBoard(WORDS);
  await readOn();
  await say("approve");
  await until("Approved");
  expect(loadApproval(t.f, ref, "A")).toMatchObject({ decision: "approved", comment: setAside(WORDS) });
});

test("a ruling that decides nothing can't be approved past on the board, with as is or approve (ORCHID-756)", async () => {
  const { ref, say, until, readOn } = await refusedOnBoard("1: ?", "1. Keep the 25 cap per seed? Recommended: yes.\n");
  await say("approve");
  expect((await until("Not approved yet")).replace(/\s+/g, " ")).toContain('then type your ruling on 1. Your words are kept: "1: ?"');
  await readOn();
  await say("approve");
  await until("decisions only you can make");
  await say("as is");
  await until("isn't a plain yes");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(loadApproval(t.f, ref, "A")).toBeNull();
  // The decision itself goes through, with the words before it on record.
  await say("1: 25");
  await until("your ruling goes along");
  await readOn();
  await say("approve");
  await until("Approved");
  expect(loadApproval(t.f, ref, "A")!.comment).toStartWith("1: 25\nTyped at the gate and set aside before approving: 1: ?");
});

test("an answer about the planner's text is shown back on the board, and counts only with as is (ORCHID-775)", async () => {
  const { ref, say, until, readOn } = await refusedOnBoard("1: none of it", undefined, undefined, "People who opted out are in the list.");
  await say("approve");
  await until("approve alone");
  expect(loadApproval(t.f, ref, "A")).toBeNull();
  // Asked before the end was on screen: the word that will count is named, and what they typed stays on screen.
  await say("as is");
  const early = (await until("Not approved yet")).replace(/\s+/g, " ");
  expect(early).toContain('to its end, then type as is. Your words are kept: "1: none of it"');
  expect(loadApproval(t.f, ref, "A")).toBeNull();
  await readOn();
  await say("as is");
  await until("Approved");
  expect(loadApproval(t.f, ref, "A")).toMatchObject({ decision: "approved", comment: "1: none of it" });
});

test("one answer typed after two that differ is the ruling on the board, and the other one is set aside (ORCHID-756)", async () => {
  const { ref, say, until, readOn } = await refusedOnBoard("1: yes; 2: no; 1: 25", "## Cap\n1. Keep the 25 cap? Recommended: yes.\n## EU\n1. Mail EU contacts? Recommended: no.\n", 'Your words: "1: yes; 1: 25"');
  await say("1: 25");
  await until("your rulings go along");
  await readOn();
  await say("approve");
  await until("Approved");
  const comment = loadApproval(t.f, ref, "A")!.comment!;
  expect(comment).toBe(`2: no\n1: 25\n${setAside("1: yes")}`);
});

test("two rulings typed one after the other on the board both reach the signed approval and Build (ORCHID-756)", async () => {
  t = tempFactory({ gold: true });
  const runner = new ScriptedRunner("lookalikes");
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "a-01" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  writeFileSync(join(playDir(t.f, ref), "needs-ruling.md"), "1. Keep the 25 cap per seed? Recommended: yes.\n2. Mail EU contacts? Recommended: no.\n3. Post to Slack? Recommended: yes.\n");
  const { s, press, until, readOn } = await liveBoard(180, 24);
  const say = async (text: string) => {
    await s.mockInput.typeText(text);
    s.mockInput.pressEnter();
  };
  const flat = async (text: string) => (await until(text)).replace(/\s+/g, " ");
  await press("a");
  await until("Type approve to confirm");
  await say("1: no");
  expect(await flat("Still open")).toContain("2. Mail EU contacts?");
  // Approving now would leave 2 and 3 open.
  await readOn();
  await say("approve");
  expect(await flat("cancel to leave it")).toContain("3. Post to Slack?");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  // The settled part of a refused line is kept, and only the rest is asked for.
  await say("2: no, 3: ask the client");
  expect(await flat("question 3 still needs your decision")).toContain('Your rulings so far: "1: no; 2: no"');
  await say("3: weekly");
  await flat("Type approve on its own");
  await say("1: only for US seeds");
  expect(await flat("1: only for US seeds")).toContain('"2: no; 3: weekly; 1: only for US seeds"');
  await readOn();
  await say("approve");
  expect(await flat("Build follows")).toContain("2. Mail EU contacts? → no");
  const rulings = "2: no\n3: weekly\n1: only for US seeds";
  const comment = loadApproval(t.f, ref, "A")!.comment!;
  expect(comment).toStartWith(rulings);
  // What the last answer replaced stays on record, and Build isn't told it.
  expect(comment).toEndWith(setAside("3: ask the client\n1: no"));
  const dir = join(playDir(t.f, ref), "feedback");
  const file = readdirSync(dir).find((n) => n.startsWith("gate-A-rulings-"))!;
  expect(readFileSync(join(dir, file), "utf8")).toEndWith(`\n\n${rulings}\n`);
});

test("words so long that they push the review off an 80x24 board give way to it at the next key, and are still approved with (ORCHID-784)", async () => {
  const long = "Bob in finance wants his own copy of the list every Monday morning, sorted by region, ".repeat(9).trim();
  t = tempFactory({ gold: true });
  const runner = new ScriptedRunner("lookalikes");
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "a-01" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  const { s, press, until, readOn } = await liveBoard(80, 24);
  const say = async (text: string) => {
    await s.mockInput.typeText(text);
    s.mockInput.pressEnter();
  };
  await press("a");
  await until("Type approve to confirm");
  await say(`approve, ${long}`);
  expect(await until("Nothing was approved")).not.toContain("too small");
  await press("\x1b[6~");
  await until("read to the end to approve");
  await say("as is");
  expect((await until("Not approved yet")).replace(/\s+/g, " ")).toContain("then type as is. Your words are kept: \"Bob in finance");
  await readOn();
  await say("as is");
  await until("Approved");
  expect(loadApproval(t.f, ref, "A")).toMatchObject({ decision: "approved", comment: long });
});

test("reject after refused words on the board sends them back, and cancel leaves the gate as it was (ORCHID-756)", async () => {
  const { ref, say, until } = await refusedOnBoard(WORDS);
  await say("cancel");
  await until("stays at Gate A");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(loadApproval(t.f, ref, "A")).toBeNull();
  setup?.renderer.destroy();
  t.cleanup();
  const again = await refusedOnBoard(WORDS);
  await again.say("reject");
  await again.until("Rejected");
  expect(loadApproval(t.f, again.ref, "A")).toMatchObject({ decision: "rejected", comment: WORDS });
});

test("d on a question someone answered since the list was read leaves their answer (ORCHID-756)", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "a-01" });
  await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") });
  await board(180, 44, ["2"]); // reads its list once a minute
  answerQuestion(t.f, ref, "Q1", "US only");
  setup!.mockInput.pressKey("d");
  for (let i = 0; i < 5; i++) await setup!.renderOnce();
  expect(setup!.captureCharFrame()).toContain("Q1 was answered meanwhile (US only)");
  expect(loadQuestions(t.f, ref)!.questions.find((q) => q.id === "Q1")!.answer).toBe("US only");
});

/** The live board of acme and globex, with `idea` typed after n for acme. */
async function boardIdea(idea: string) {
  t = tempFactory();
  addClient(t.f, { id: "globex", name: "Globex", clayWorkspaceId: "ws_globex" });
  createPlay(t.f, "acme", "route demos", { id: "a-01" });
  const board = await liveBoard();
  await board.press("n");
  await board.until("New raw idea for acme");
  const say = async (text: string) => {
    if (text) await board.s.mockInput.typeText(text);
    board.s.mockInput.pressEnter();
  };
  await say(idea);
  const made = () => listPlays(t.f).filter((p) => p.id !== "a-01").map((p) => [p.client, p.idea, p.status]);
  return { ...board, say, made };
}
const GLOBEX = "lookalikes of Globex customers";

test("n: an idea that names another client is asked about before anything is created, as gw idea does (ORCHID-757)", async () => {
  const { until, say, made } = await boardIdea(GLOBEX);
  await until("Which client is the play for: acme or globex?");
  expect(made()).toEqual([]);
  await say("hooli");
  await until("Type acme or globex, or press Enter for acme");
  expect(made()).toEqual([]);
  await say("globex");
  await until("New play for globex");
  expect(made()).toEqual([["globex", GLOBEX, "ready"]]);
});

test("n: Enter keeps the client the board is on, Esc starts nothing, and a key is refused before the question", async () => {
  const enter = await boardIdea(GLOBEX);
  await enter.until("Which client is the play for");
  await enter.say("");
  await enter.until("New play for acme");
  expect(enter.made()).toEqual([["acme", GLOBEX, "ready"]]);
  setup?.renderer.destroy();
  t.cleanup();
  const esc = await boardIdea(GLOBEX);
  await esc.until("Which client is the play for");
  esc.s.mockInput.pressEscape();
  await esc.until("Nothing was started");
  expect(esc.made()).toEqual([]);
  setup?.renderer.destroy();
  t.cleanup();
  const key = ["sk", "ant", "api03", "a1B2c3D4e5F6g7H8".repeat(3)].join("-"); // never a real one
  const secret = await boardIdea(`${GLOBEX} with ${key}`);
  expect(await secret.until("nothing was saved")).not.toContain("Which client is the play for");
  expect(secret.made()).toEqual([]);
});

test("the key that opens a prompt is not part of what is typed in it", async () => {
  t = await factoryAtGateA();
  const { s, press, until } = await liveBoard();
  await press("x");
  await until("what should change?");
  await s.mockInput.typeText("cap it at 25 rows");
  s.mockInput.pressEnter();
  await until("Rejected at Gate A");
  expect(JSON.stringify(readEvents(t.f, loadPlay(t.f, { client: "acme", id: "p-01" })))).toContain('"cap it at 25 rows"');
  await press("n");
  await until("New raw idea for acme");
  await s.mockInput.typeText("route inbound demos");
  s.mockInput.pressEnter();
  await until("New play for acme");
  expect(listPlays(t.f).map((p) => p.idea)).toContain("route inbound demos");
});

test("a damaged play is named on the board, with the command that says what to do, and the others stay on it", async () => {
  t = tempFactory();
  createPlay(t.f, "acme", "good idea", { id: "good" });
  const lost = createPlay(t.f, "acme", "lost idea", { id: "lost" });
  const { until } = await liveBoard();
  await until("acme/lost");
  rmSync(join(playDir(t.f, lost), "state.json"));
  const frame = await until("1 damaged play, not listed: acme/lost");
  expect(frame).toContain("gw doctor");
  expect(frame).toContain("acme/good");
});

test("a refresh of the live board reads each held play a few times, not once for every other one (ORCHID-757)", async () => {
  t = tempFactory();
  addClient(t.f, { id: "globex", name: "Globex", clayWorkspaceId: "ws_globex" });
  for (let i = 0; i < 40; i++) createPlay(t.f, "acme", `lookalikes of Globex ${i}`, { id: `p-${i}`, namesClients: [{ id: "globex", name: "Globex" }] });
  const reads = spyOn(fs, "readFileSync");
  // The board's own timer, run by hand.
  const setInterval_ = globalThis.setInterval;
  let refresh = () => {};
  globalThis.setInterval = ((run: () => void, ms: number) => (ms === 987_654 ? ((refresh = run), 0) : setInterval_(run, ms))) as never;
  try {
    const s = (setup = await testRender(() => <App factory={t.f} refreshMs={987_654} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 180, height: 44 }));
    await s.renderOnce();
    for (let n = 0; n < 3; n++) {
      appendEvent(t.f, { client: "acme", id: `p-${n}` }, "note", {}); // with nothing new, a refresh reads nothing (ORCHID-742)
      reads.mockClear();
      refresh();
      await s.renderOnce();
      expect(reads.mock.calls.length).toBeGreaterThan(40);
      expect(reads.mock.calls.length).toBeLessThan(40 * 30);
    }
  } finally {
    globalThis.setInterval = setInterval_;
    reads.mockRestore();
  }
});
