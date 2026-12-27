/**
 * The board shows what each play's state needs (ORCHID-283) and a client's own board (ORCHID-284): the Now
 * panel per state, the client panel, gw:// links on play refs, and the client workspace's first tab.
 */
import { afterEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { testRender } from "@opentui/solid";
import { linksOn, renderBoard, renderPanel, renderStatus } from "../src/cli/board.ts";
import { statusCell } from "../src/cli/views.ts";
import { checkCachePath } from "../src/core/check.ts";
import { advance, stopPlay } from "../src/core/engine.ts";
import { addClient } from "../src/core/factory.ts";
import { reviewGate } from "../src/core/gates.ts";
import { acquireLease } from "../src/core/lease.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay, setStatus } from "../src/core/play.ts";
import { acceptAllDefaults, assumedAnswers, loadQuestions } from "../src/core/questions.ts";
import { Herdr } from "../src/herdr/cli.ts";
import { CLIENT_BOARD_TAB, ensureClientWorkspace } from "../src/herdr/layout.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { App } from "../src/tui/App.tsx";
import { DETAIL_TABS, detailLines, inboxItems, initialSelection, loadBoard, runningRefs, tabWindow } from "../src/tui/model.ts";
import { clientLines, nowLines } from "../src/tui/now.ts";
import { localClock, localDay, zoneName } from "../src/tui/time.ts";
import { hostName } from "../src/core/lease.ts";
import { decideConfirmed as decideGate, decideShown, metered, type TempFactory, tempFactory } from "./helpers.ts";
import { until } from "./run-helpers.ts";

setDefaultTimeout(60_000);

let t: TempFactory;
let setup: Awaited<ReturnType<typeof testRender>> | undefined;
afterEach(() => {
  setup?.renderer.destroy();
  setup = undefined;
  t?.cleanup();
});

const runner = () => new ScriptedRunner("lookalikes");
const text = (lines: { text: string }[]) => lines.map((l) => l.text).join("\n");
const last = (lines: { text: string }[]) => lines.filter((l) => l.text).at(-1)!.text.trim();

/** This process runs the play, as a stage's run does: without that, it stopped partway (ORCHID-781). */
function held<T extends PlayRef>(play: T): T {
  if (!("info" in acquireLease(t.f, play, "run-1"))) throw new Error("expected the lease");
  return play;
}

async function atClarify(id = "la-01", client = "acme"): Promise<PlayRef> {
  const ref = createPlay(t.f, client, "lookalikes off last 45 days of closed-won", { id });
  await advance(t.f, ref, { runner: runner() });
  return ref;
}

async function atGateA(id = "la-01"): Promise<PlayRef> {
  const ref = await atClarify(id);
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: runner() });
  return ref;
}

async function atGateB(id = "la-01"): Promise<PlayRef> {
  const ref = await atGateA(id);
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Twin fixture without holdouts" });
  await advance(t.f, ref, { runner: runner() });
  return ref;
}

async function published(id = "la-01"): Promise<PlayRef> {
  const ref = await atGateB(id);
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  await advance(t.f, ref, { runner: runner() });
  return ref;
}

describe("the Now panel shows what the play's state needs, then the action", () => {
  test("Clarify waiting: each open question with its default, the inbox keys, and gw answer", async () => {
    t = tempFactory();
    const ref = await atClarify();
    const lines = nowLines(t.f, loadPlay(t.f, ref));
    expect(lines[0]).toEqual({ text: "? 2 questions only you can answer.", tone: "warn" });
    // Each question is marked with its id; it and what happens if you skip it hang under the text when they wrap.
    const q1 = lines.findIndex((l) => l.bullet === "Q1");
    expect(lines[q1 + 1]).toMatchObject({ tone: "dim", indent: 3 });
    expect(lines[q1 + 1]!.text).toStartWith("if you skip: ");
    // A blank line between questions, like the inbox.
    expect(lines[q1 + 2]!.text).toBe("");
    expect(lines[q1 + 3]!.bullet).toBe("Q2");
    expect(text(lines)).toContain("Press 2 for the inbox: ⏎ answers, d accepts the default.");
    // The two commands on their own lines, so a long ref never wraps a trailing comment mid-sentence.
    expect(lines.at(-2)!.text).toBe("next: gw answer acme/la-01 --defaults");
    expect(last(lines)).toBe("or one at a time: gw questions acme/la-01");
    // Now is the first tab, so it is what the board opens on.
    expect(text(detailLines(t.f, loadPlay(t.f, ref), "Now"))).toBe(text(lines));
  });

  test("Clarify waiting beside the inbox: a one-line count, the assumed answers and how to change one, no question list (ORCHID-302)", async () => {
    t = tempFactory();
    const ref = await atClarify();
    const play = loadPlay(t.f, ref);
    const lines = nowLines(t.f, play, Date.now(), { besideInbox: true });
    expect(lines[0]).toEqual({ text: "? 2 questions waiting, answer at left.", tone: "warn" });
    expect(lines[1]).toEqual({ text: "3 assumed answers", tone: "dim" });
    // The inbox at left already shows the open questions and their defaults: none of them is repeated here.
    const q = JSON.parse(readFileSync(join(playDir(t.f, play), "questions.json"), "utf8")) as { questions: Array<{ id: string; status: string; question: string; default: string | null }> };
    for (const x of q.questions.filter((x) => x.status === "open")) {
      expect(text(lines)).not.toContain(x.question);
      expect(lines.some((l) => l.bullet === x.id)).toBe(false);
    }
    expect(text(lines)).not.toContain("if you skip:");
    // Each assumed answer: the question, then what was assumed and who assumed it (the fixture: Q3, Q4 by the agent, Q5 a default).
    expect(text(lines)).toContain("Assumed answers (you typed none of these)");
    expect(lines.filter((l) => l.bullet).map((l) => l.bullet)).toEqual(["Q3", "Q4", "Q5"]);
    const q5 = lines.findIndex((l) => l.bullet === "Q5");
    expect(lines[q5 + 1]).toEqual({ text: "assumed: No customer names in copy (default)", tone: "dim", indent: 3 });
    expect(lines[lines.findIndex((l) => l.bullet === "Q3") + 1]!.text).toEndWith("(agent)");
    expect(text(lines)).toContain('change one: gw answer acme/la-01 Qn "<your answer>"');
    expect(lines.at(-2)!.text).toBe("next: gw answer acme/la-01 --defaults");
    expect(last(lines)).toBe("or one at a time: gw questions acme/la-01");
    expect(text(detailLines(t.f, play, "Now", 80, { besideInbox: true }))).toBe(text(lines));
  });

  test("beside the inbox changes only Clarify's Now: a gate and a stopped play read the same either way", async () => {
    t = tempFactory({ gold: true });
    const ref = await atGateA();
    const gate = loadPlay(t.f, ref);
    expect(nowLines(t.f, gate, 0, { besideInbox: true })).toEqual(nowLines(t.f, gate, 0));
    const stopped = setStatus(t.f, gate, "manual", "Build failed twice");
    expect(nowLines(t.f, stopped, 0, { besideInbox: true })).toEqual(nowLines(t.f, stopped, 0));
  });

  test("Gate A: the engine's review lines (cost, what approving creates), the assumed answers, a and x, gw approve", async () => {
    t = tempFactory({ gold: true });
    const ref = await atGateA();
    const lines = nowLines(t.f, loadPlay(t.f, ref));
    expect(lines[0]).toMatchObject({ text: "⛨ Gate A: review the plan and its cost, then approve or reject.", tone: "warn" });
    expect(text(lines)).toMatch(/credits/i);
    expect(text(lines)).toMatch(/^Approving keeps these \d+ answers, defaults and the agent's own:$/m);
    // Every answer the person didn't type, whose it is, and how to change one.
    const assumed = assumedAnswers(loadQuestions(t.f, ref));
    expect(assumed.length).toBeGreaterThan(1);
    for (const q of assumed) expect(text(lines)).toMatch(new RegExp(`^\\s*${q.id} .*\\((?:the agent's answer|the default|you accepted the default)\\)$`, "m"));
    expect(text(lines)).toContain('To change one: gw reject acme/la-01 --gate A --to research --comment "Qn: <your answer>"');
    expect(text(lines)).toContain("Press a to approve (you type approve to confirm), x to reject with a comment.");
    expect(last(lines)).toBe(`next: gw approve acme/la-01 --gate A --expect ${reviewGate(t.f, ref, "A").hash}`);
  });

  test("building: nothing needed from you, the stage and its time, the checklist and credits, recent activity", async () => {
    t = tempFactory();
    const ref = await atGateB();
    // Put the play back in Verify, running, as it is while the stage agent works.
    const p = loadPlay(t.f, ref);
    const running = held(setStatus(t.f, savePlay(t.f, { ...p, stage: "verify" }), "running"));
    const lines = nowLines(t.f, running);
    expect(lines[0]).toEqual({ text: "◐ Verify is running. Nothing needed from you.", tone: "work" });
    expect(text(lines)).toMatch(/^Checks \d+ of \d+ decided$/m);
    expect(text(lines)).toMatch(/^[✓✗?·] A1 /m);
    expect(text(lines)).toContain(`Credits spent in tests: ${metered(t.f, ref).credits} of ${t.f.config.maxCreditsPerPlay}`);
    expect(text(lines)).toContain("Recent activity");
    expect(text(lines)).not.toContain("next:"); // nothing to run while it works
  });

  test("Gate B: verdicts and what publishing does, then where the command with the hash is", async () => {
    t = tempFactory();
    const ref = await atGateB();
    const lines = nowLines(t.f, loadPlay(t.f, ref));
    expect(lines[0]!.text).toBe("⛨ Gate B: review what was built and verified, then approve or reject.");
    expect(text(lines)).toContain("VERDICT");
    expect(text(lines)).toContain("confirmed on real records");
    expect(last(lines)).toBe("next: gw show acme/la-01 (prints the approve command with its hash)");
    // An approval without the hash of a review is about whichever was opened last, so no command without one is shown.
    expect(text(lines)).not.toMatch(/gw approve \S+ --gate/);
  });

  test("stopped: one plain sentence in red, where the full reason is, r to retry, and the fix command", async () => {
    t = tempFactory();
    const ref = await atGateA();
    const error = `plan.md "## Audiences": the net-new row needs a reason the CRM doesn't already hold it`;
    const stopped = setStatus(t.f, savePlay(t.f, { ...loadPlay(t.f, ref), stage: "plan" }), "manual", `Plan failed validation 2 times: ${error}`);
    const lines = nowLines(t.f, stopped);
    expect(lines[0]).toEqual({ text: "✗ Plan stopped: Plan failed validation.", tone: "bad" });
    expect(text(lines)).toContain("full reason: gw show acme/la-01");
    expect(text(lines)).toContain("Press r to retry");
    expect(last(lines)).toStartWith("next: gw retry acme/la-01");
  });

  test("done: what was published, and an inbox item the last check found, with its command", async () => {
    t = tempFactory();
    const ref = await published();
    const play = loadPlay(t.f, ref);
    expect(play.status).toBe("done");
    let lines = nowLines(t.f, play);
    expect(lines[0]).toEqual({ text: "✓ Done.", tone: "good" });
    expect(text(lines)).toMatch(/^Published .*wf_/m);
    expect(text(lines)).toContain("Not checked since it was published.");
    expect(last(lines)).toBe("next: gw check acme");

    const item = { key: "broken:acme/la-01", kind: "broken", client: "acme", play: "acme/la-01", title: "3 of the last 5 runs failed", next: "gw logs acme/la-01" };
    mkdirSync(dirname(checkCachePath(t.f, "acme")), { recursive: true });
    writeFileSync(checkCachePath(t.f, "acme"), JSON.stringify({ client: "acme", checkedAt: new Date().toISOString(), plays: [{ play: "acme/la-01", workflowId: "wf_1", items: [item] }] }));
    lines = nowLines(t.f, play);
    expect(text(lines)).toContain("Needs you: 1 item");
    expect(lines.find((l) => l.text.startsWith("broken:"))).toEqual({ text: "broken: 3 of the last 5 runs failed", tone: "bad" });
    expect(last(lines)).toBe("next: gw logs acme/la-01");
  });

  test("an unreadable contract while building is a plain line, not a crash", async () => {
    t = tempFactory();
    const ref = await atGateB();
    const p = held(setStatus(t.f, savePlay(t.f, { ...loadPlay(t.f, ref), stage: "build" }), "running"));
    writeFileSync(join(playDir(t.f, ref), "contract.json"), "{ half written");
    expect(text(nowLines(t.f, p))).toContain("The contract is being written…");
  });
});

test.each([30, 130])("the board renders within 100×%i: the Now panel's state shows, nothing runs off, and its next line is whole or a scroll away", async (height) => {
  t = tempFactory({ gold: true });
  const ref = await atGateA();
  setup = await testRender(() => <App factory={t.f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 100, height });
  await setup.renderOnce();
  const frame = setup.captureCharFrame();
  const rows = frame.replace(/\n$/, "").split("\n");
  expect(rows.length).toBeLessThanOrEqual(height);
  for (const r of rows) expect(r.length).toBeLessThanOrEqual(100);
  expect(frame).toContain(" Now ");
  const panel = rows.map((r) => r.split("││")[1]?.replace(/[█▀▄]?│$/, "").trim() ?? "").join("");
  if (height === 30) expect(frame).toMatch(/[█▀▄]│$/m);
  else expect(panel).toContain(`next: gw approve acme/la-01 --gate A --expect${reviewGate(t.f, ref, "A").hash}`);
  expect(frame).toContain("Gate A: review the plan");
  expect(frame).toContain("acme/la-01");
  // The hash of what was shown is this run's own.
  // Neither the hash nor when Clay was asked is the same in two runs.
  expect(frame.replace(/(?<=[│ ])[0-9a-f]{8,}(?=[ │])/g, (hash) => "#".repeat(hash.length)).replace(/\d{4}-\d\d-\d\d \d\d:\d\d(?= UTC)/g, "YYYY-MM-DD hh:mm")).toMatchSnapshot();
});

test("what to do next stays on screen at every size, at both gates, however much there is to read", async () => {
  t = tempFactory({ gold: true });
  await atGateB("lb-01");
  await atGateA();
  for (const [id, next] of [["lb-01", "gw show acme/lb-01"], ["la-01", "gw approve acme/la-01 --gate A"]] as const) for (const [width, height] of [[100, 30], [80, 24], [70, 16], [160, 50]] as const) {
    setup = await testRender(() => <App factory={t.f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width, height });
    await setup.renderOnce();
    if (!setup.captureCharFrame().includes(`╭─ acme/${id} `)) { setup.mockInput.pressKey("j"); await setup.renderOnce(); }
    // A narrow panel wraps it.
    const panel = setup.captureCharFrame().split("\n").map((r) => r.slice(r.indexOf("││") + 2).replace(/[│█▀▄\s]+$/, "")).join("").replace(/\s+/g, "");
    expect([id, width, height, panel.includes(`next:${next}`.replace(/\s+/g, ""))]).toEqual([id, width, height, true]);
    setup.renderer.destroy();
    setup = undefined;
  }
});

test("the inbox view's Now doesn't repeat the questions at left; the board view's Now still lists them (ORCHID-302)", async () => {
  t = tempFactory();
  const ref = await atClarify();
  const play = loadPlay(t.f, ref);
  const q = JSON.parse(readFileSync(join(playDir(t.f, play), "questions.json"), "utf8")) as { questions: Array<{ status: string; question: string }> };
  const firstOpen = q.questions.find((x) => x.status === "open")!.question;
  // A fragment short enough to sit on one row of either pane.
  const probe = firstOpen.slice(0, 24);
  setup = await testRender(() => <App factory={t.f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 160, height: 50 });
  for (let i = 0; i < 3; i++) await setup.renderOnce();
  const board = setup.captureCharFrame();
  expect(board).toContain("2 questions only you can answer.");
  expect(board.split(probe).length - 1).toBe(1);
  setup.mockInput.pressKey("2");
  for (let i = 0; i < 3; i++) await setup.renderOnce();
  const inbox = setup.captureCharFrame();
  expect(inbox).toContain("2 questions waiting, answer at left.");
  expect(inbox).toContain("Assumed answers");
  expect(inbox).toContain("next: gw answer acme/la-01 --defaults");
  // The question shows once, in the inbox at left, not again in Now.
  expect(inbox.split(probe).length - 1).toBe(1);
});

test("tabWindow keeps the active tab and its neighbours in a narrow panel, all of them in a wide one", () => {
  expect(tabWindow(DETAIL_TABS, "Now", 200)).toEqual([...DETAIL_TABS]);
  const narrow = tabWindow(DETAIL_TABS, "Review", 30);
  expect(narrow).toContain("Review");
  expect(narrow[0]).toBe("…");
  expect(narrow.reduce((n, t) => n + (t === "…" ? 1 : t.length + 2), 0)).toBeLessThanOrEqual(30);
  expect(tabWindow(DETAIL_TABS, "Now", 30).at(-1)).toBe("…");
});

describe("the client board (gw board --client)", () => {
  async function twoClients() {
    t = tempFactory();
    addClient(t.f, { id: "globex", name: "Globex", clayWorkspaceId: "ws_globex" });
    await atClarify("la-01", "acme");
    await atClarify("gx-01", "globex");
  }

  test("lists only that client's plays and questions", async () => {
    await twoClients();
    expect(loadBoard(t.f, Date.now(), "acme").rows.map((r) => r.ref)).toEqual(["acme/la-01"]);
    expect(loadBoard(t.f).rows.map((r) => r.ref).sort()).toEqual(["acme/la-01", "globex/gx-01"]);
    expect(new Set(inboxItems(t.f, "acme").map((i) => i.ref))).toEqual(new Set(["acme/la-01"]));
  });

  test("the client panel: what needs you, published workflows, and the onboarding gaps with their commands", async () => {
    await twoClients();
    const lines = clientLines(t.f, "acme");
    const all = text(lines);
    expect(lines[0]!.text).toStartWith("Acme (acme)");
    expect(all).toContain("waiting: acme/la-01 · Clarify: 2 questions waiting");
    expect(all).not.toContain("globex");
    expect(all).toContain("None published yet.");
    expect(all).toContain("Onboarding");
    // The twin client has no research yet: its gap and the command that fills it.
    expect(all).toContain("next: gw client research acme");
  });

  test("the TUI opens on the client panel, titled with the client, without other clients' plays", async () => {
    await twoClients();
    setup = await testRender(() => <App factory={t.f} client="acme" links={false} refreshMs={60_000} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 120, height: 34 });
    await setup.renderOnce();
    const frame = setup.captureCharFrame();
    expect(frame).toContain("greenware · acme");
    expect(frame).toContain("4 Client");
    expect(frame).toContain("Onboarding");
    expect(frame).toContain("acme/la-01");
    expect(frame).not.toContain("globex/gx-01");
  });

  test("gw board --client prints the client's board and panel in a pipe; an unknown client is an error", async () => {
    await twoClients();
    const gw = (...args: string[]) => {
      const env: Record<string, string | undefined> = { ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", COLUMNS: "80" };
      for (const k of Object.keys(env)) if (k.startsWith("HERDR_")) delete env[k];
      const r = Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "cli", "main.ts"), ...args], { env, stdout: "pipe", stderr: "pipe" });
      return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
    };
    const r = gw("board", "--client", "acme");
    expect(r.code).toBe(0);
    expect(r.out).toContain("acme/la-01");
    expect(r.out).not.toContain("globex");
    expect(r.out).toContain("Needs you");
    expect(r.out).not.toContain("\x1b]8;;"); // a pipe gets no links
    expect(gw("board", "--client", "nope").code).not.toBe(0);
  });
});

describe("the board opens on the play that matters now (ORCHID-303)", () => {
  /** The reported factory: an old stopped play, a running one, a finished one, in that order on disk. */
  function reported(): { stopped: PlayRef; running: PlayRef; done: PlayRef } {
    const stopped = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "la-01" });
    stopPlay(t.f, stopped, { by: "sam", comment: "Client paused the project" });
    const running = createPlay(t.f, "acme", "route inbound demo requests to the right AE", { id: "la-02" });
    held(setStatus(t.f, savePlay(t.f, { ...loadPlay(t.f, running), stage: "research" }), "running"));
    const done = createPlay(t.f, "acme", "score last quarter's churned accounts", { id: "la-03" });
    setStatus(t.f, loadPlay(t.f, done), "done");
    return { stopped, running, done };
  }

  async function frame(width = 110, height = 30): Promise<string> {
    setup = await testRender(() => <App factory={t.f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width, height });
    for (let i = 0; i < 3; i++) await setup.renderOnce();
    return setup.captureCharFrame();
  }

  test("stopped, running, done on disk: running is listed above stopped, and the cursor starts on it", async () => {
    t = tempFactory();
    reported();
    const rows = loadBoard(t.f).rows;
    expect(rows.map((r) => r.ref)).toEqual(["acme/la-02", "acme/la-01", "acme/la-03"]);
    expect(rows[initialSelection(rows)]!.ref).toBe("acme/la-02");
    const out = await frame();
    expect(out).toContain("▸ acme/la-02");
    expect(out).not.toContain("▸ acme/la-01");
    // The detail pane describes the running play, not the stopped one.
    expect(out).toContain("─ acme/la-02 ─");
    expect(out).toContain("Research is running");
  });

  test("gw status and the plain board list the running play above the stopped one too (one shared order)", async () => {
    t = tempFactory();
    reported();
    const out = renderStatus(t.f, [loadPlay(t.f, { client: "acme", id: "la-01" }), loadPlay(t.f, { client: "acme", id: "la-02" }), loadPlay(t.f, { client: "acme", id: "la-03" })], { width: 100, links: false });
    expect(out.indexOf("acme/la-02")).toBeLessThan(out.indexOf("acme/la-01"));
    expect(out.indexOf("acme/la-01")).toBeLessThan(out.indexOf("acme/la-03"));
  });

  test("a play waiting on questions beats a running one, and a manual one listed above it", async () => {
    t = tempFactory();
    const running = createPlay(t.f, "acme", "route inbound demo requests to the right AE", { id: "la-00" });
    held(setStatus(t.f, loadPlay(t.f, running), "running"));
    await atClarify("la-01");
    const manual = createPlay(t.f, "acme", "score last quarter's churned accounts", { id: "la-02" });
    setStatus(t.f, loadPlay(t.f, manual), "manual", "Plan failed validation 2 times: no cost estimate");
    const rows = loadBoard(t.f).rows;
    expect(rows.map((r) => [r.ref, r.play.status])).toEqual([
      ["acme/la-02", "manual"],
      ["acme/la-01", "waiting_human"],
      ["acme/la-00", "running"],
    ]);
    expect(rows[initialSelection(rows)]!.ref).toBe("acme/la-01");
  });

  test("only finished plays: the cursor starts on the most recently active one; an empty board starts at 0", async () => {
    t = tempFactory();
    expect(initialSelection(loadBoard(t.f).rows)).toBe(0);
    expect(await frame()).toContain("No plays yet");
    setup?.renderer.destroy();
    setup = undefined;
    const a = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "la-01" });
    const b = createPlay(t.f, "acme", "route inbound demo requests to the right AE", { id: "la-02" });
    setStatus(t.f, loadPlay(t.f, b), "done");
    await Bun.sleep(15);
    setStatus(t.f, loadPlay(t.f, a), "done");
    const rows = loadBoard(t.f).rows;
    expect(rows.map((r) => r.ref)).toEqual(["acme/la-01", "acme/la-02"]);
    expect(rows[initialSelection(rows)]!.ref).toBe("acme/la-01");
    // Touch la-02 last: now it is the most recently active.
    await Bun.sleep(15);
    savePlay(t.f, loadPlay(t.f, b));
    const again = loadBoard(t.f).rows;
    expect(again[initialSelection(again)]!.ref).toBe("acme/la-02");
    const out = await frame();
    expect(out).toContain("▸ acme/la-02");
    expect(out).toContain("✓ Done.");
  });

  test("a selected stopped play says who stopped it and why at the top of every tab, and names the running play", async () => {
    t = tempFactory();
    const { stopped } = reported();
    const play = loadPlay(t.f, stopped);
    const running = runningRefs(loadBoard(t.f).rows);
    expect(running).toEqual(["acme/la-02"]);
    const contract = detailLines(t.f, play, "Contract", 80, { running });
    expect(contract.slice(0, 4)).toEqual([
      { text: "■ Stopped by sam: Client paused the project. Nothing runs until it's resumed.", tone: "bad" },
      { text: "◐ Running now: acme/la-02 (listed above)", tone: "work" },
      { text: "" },
      { text: "No contract yet. Spec writes it; it is frozen at Gate A.", tone: "dim" },
    ]);
    // Now says the same thing once, then the step that resumes it.
    const now = detailLines(t.f, play, "Now", 80, { running });
    expect(now.slice(0, 2).map((l) => l.text)).toEqual(contract.slice(0, 2).map((l) => l.text));
    expect(text(now).match(/Stopped by sam/g)).toHaveLength(1);
    expect(last(now)).toStartWith("next: ");
    // With nothing running, no pointer; other states get no banner.
    expect(text(detailLines(t.f, play, "Spec", 80, { running: [] }))).not.toContain("Running now");
    expect(detailLines(t.f, loadPlay(t.f, { client: "acme", id: "la-02" }), "Contract", 80, { running })[0]!.text).toStartWith("No contract yet");
    // On the board: move down to the stopped play and the pane leads with the banner.
    await frame();
    setup!.mockInput.pressKey("j");
    for (let i = 0; i < 3; i++) await setup!.renderOnce();
    const out = setup!.captureCharFrame();
    expect(out).toContain("▸ acme/la-01");
    expect(out).toContain("Stopped by sam: Client paused the project");
    expect(out).toContain("Running now: acme/la-02");
  });

  test("a stopped play with no stop note falls back to its status message", async () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "la-01" });
    const play = setStatus(t.f, loadPlay(t.f, ref), "stopped", "Stopped by ops: duplicate of la-07");
    expect(detailLines(t.f, play, "Plan", 80)[0]).toEqual({ text: "■ Stopped by ops: duplicate of la-07. Nothing runs until it's resumed.", tone: "bad" });
  });
});

describe("the header counts plays a person stopped, and the list shows the whole stop reason (ORCHID-331)", () => {
  /** One play stopped with gw stop, one that failed validation (manual). */
  function stoppedAndFailed(): { stopped: PlayRef; failed: PlayRef } {
    const stopped = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "la-01" });
    stopPlay(t.f, stopped, { by: "sam", comment: "Client paused the project" });
    const failed = createPlay(t.f, "acme", "score last quarter's churned accounts", { id: "la-02" });
    setStatus(t.f, loadPlay(t.f, failed), "manual", "Plan failed validation 2 times: no cost estimate");
    return { stopped, failed };
  }

  async function frame(width: number, height = 30): Promise<string> {
    setup = await testRender(() => <App factory={t.f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width, height });
    for (let i = 0; i < 3; i++) await setup.renderOnce();
    return setup.captureCharFrame();
  }

  test("a play stopped with gw stop and a failed play read as 2 stopped in the header", async () => {
    t = tempFactory();
    stoppedAndFailed();
    expect(loadBoard(t.f).counts.stopped).toBe(2);
    const out = await frame(140);
    expect(out).toContain("✗ 2 stopped");
  });

  test("the status cell shows who stopped the play and the whole reason, cut only by the width", async () => {
    t = tempFactory();
    const { stopped, failed } = stoppedAndFailed();
    expect(statusCell(loadPlay(t.f, stopped))).toBe("stopped · Stopped by sam: Client paused the project");
    // Other statuses keep their short headline.
    expect(statusCell(loadPlay(t.f, failed))).toBe("manual · Plan failed validation");
    // The board's play list, wide enough for the whole cell.
    expect(await frame(140)).toContain("stopped · Stopped by sam: Client paused the project");
    // gw status: whole when it fits, and cut with … (not at the colon) when it does not.
    const plays = [loadPlay(t.f, stopped)];
    expect(renderStatus(t.f, plays, { width: 120, links: false })).toContain("stopped · Stopped by sam: Client paused the project");
    const narrow = renderStatus(t.f, plays, { width: 60, links: false });
    expect(narrow).toContain("stopped · Stopped by sam: Cl");
    expect(narrow).toContain("…");
  });

  test("a multi-line stop comment shows its first line", () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "la-01" });
    stopPlay(t.f, ref, { by: "sam", comment: "Client paused the project.\nThey restart in January." });
    expect(statusCell(loadPlay(t.f, ref))).toBe("stopped · Stopped by sam: Client paused the project");
  });
});

describe("the Log tab and Now share one local clock, with the day and zone named (ORCHID-304)", () => {
  // Bun applies a TZ assignment at runtime but stops following TZ once it is deleted, so restore by assigning.
  const savedTz = process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  afterEach(() => {
    process.env.TZ = savedTz;
    setSystemTime();
  });

  // Two days apart in events.jsonl (GitHub #156), then a stage started late on Dec 1 in New York, which is
  // already Dec 2 in UTC. The board's "now" is the afternoon of Dec 2.
  const EVENTS = [
    { ts: "2026-11-29T22:07:16Z", stage: "clarify", type: "status.changed", data: { from: "running", to: "waiting_human" } },
    { ts: "2026-12-01T19:38:18Z", stage: "clarify", type: "status.changed", data: { from: "waiting_human", to: "stopped" } },
    { ts: "2026-12-02T03:00:00Z", stage: "research", type: "stage.started", data: { attempt: 1 } },
  ];

  async function runningWithEvents(tz: string, events: object[] = EVENTS) {
    process.env.TZ = tz;
    setSystemTime(new Date("2026-12-02T20:00:00Z"));
    const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "la-01" });
    const play = held(savePlay(t.f, { ...loadPlay(t.f, ref), stage: "research", status: "running" }));
    writeFileSync(join(playDir(t.f, ref), "events.jsonl"), events.map((e) => JSON.stringify({ play: "acme/la-01", ...e })).join("\n") + "\n");
    return play;
  }

  test("New York: a day heading named EST before each day's events, local times, in order", async () => {
    t = tempFactory();
    const play = await runningWithEvents("America/New_York");
    const log = detailLines(t.f, play, "Log").map((l) => l.text);
    expect(log.map((l) => l.slice(0, 8))).toEqual(["Sun Nov ", "17:07:16", "", "Tue Dec ", "14:38:18", "22:00:00"]);
    expect(log[0]).toBe("Sun Nov 29 · EST");
    expect(log[3]).toBe("Tue Dec 1 · EST");
    expect(detailLines(t.f, play, "Log")[0]!.tone).toBe("heading");
    expect(log[5]).toMatch(/^22:00:00 research +stage\.started/);
  });

  test("UTC: the same events fall on three days, named UTC", async () => {
    t = tempFactory();
    const play = await runningWithEvents("UTC");
    const log = detailLines(t.f, play, "Log").map((l) => l.text);
    expect(log.filter((l) => / · /.test(l))).toEqual(["Sun Nov 29 · UTC", "Tue Dec 1 · UTC", "Wed Dec 2 · UTC"]);
    expect(log.some((l) => l.startsWith("22:07:16 clarify"))).toBe(true);
    expect(log.at(-1)).toMatch(/^03:00:00 research/);
  });

  test("Now's recent activity reads the same clock as the Log: zone in the heading, a date on an earlier day", async () => {
    t = tempFactory();
    let play = await runningWithEvents("America/New_York");
    let now = text(nowLines(t.f, play));
    expect(now).toContain("Recent activity (EST)");
    expect(now).toContain("Sun Nov 29 17:07 Clarify waiting on you");
    expect(now).toContain("Tue Dec 1 22:00 Research started");
    t.cleanup();

    t = tempFactory();
    play = await runningWithEvents("UTC");
    now = text(nowLines(t.f, play));
    expect(now).toContain("Recent activity (UTC)");
    expect(now).toMatch(/^03:00 Research started$/m); // today in UTC: the time alone
    expect(text(detailLines(t.f, play, "Log"))).toMatch(/^03:00:00 research/m);
  });

  test("an event whose time can't be read keeps its raw text and starts no day", async () => {
    t = tempFactory();
    const play = await runningWithEvents("America/New_York", [{ ts: "garbled", stage: "research", type: "stage.started", data: {} }, ...EVENTS.slice(0, 1)]);
    const log = detailLines(t.f, play, "Log").map((l) => l.text);
    expect(log[0]).toMatch(/^ research +stage\.started/);
    expect(log[1]).toBe("Sun Nov 29 · EST");
  });

  test("the day names its year when it isn't this year; summer time is EDT", () => {
    process.env.TZ = "America/New_York";
    setSystemTime(new Date("2026-12-02T20:00:00Z"));
    expect(localDay("2025-12-01T15:00:00Z")).toBe("Mon Dec 1 2025");
    expect(zoneName("2026-07-01T12:00:00Z")).toBe("EDT");
    expect(localClock("2026-07-01T12:00:00Z", true)).toBe("08:00:00");
  });
});

describe("play refs are gw:// links while color is on", () => {
  test("renderStatus with links wraps each ref in OSC 8; without, none, and the table still fits", async () => {
    t = tempFactory();
    await atClarify();
    const plays = [loadPlay(t.f, { client: "acme", id: "la-01" })];
    const on = renderStatus(t.f, plays, { width: 80, links: true });
    expect(on).toContain("\x1b]8;;gw://play/acme/la-01\x1b\\acme/la-01\x1b]8;;\x1b\\");
    const off = renderStatus(t.f, plays, { width: 80, links: false });
    expect(off).not.toContain("\x1b]8;;");
    // The link wrapper takes no columns: the plain and linked boards line up the same.
    expect(renderBoard(plays, { width: 80, links: true }).replace(/\x1b\]8;;[^\x1b]*\x1b\\/g, "")).toBe(renderBoard(plays, { width: 80, links: false }));
  });

  test("linksOn: a terminal with color gets links; NO_COLOR or a pipe does not", () => {
    const tty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    const noColor = process.env.NO_COLOR;
    try {
      Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
      delete process.env.NO_COLOR;
      expect(linksOn()).toBe(true);
      process.env.NO_COLOR = "1";
      expect(linksOn()).toBe(false);
      Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
      delete process.env.NO_COLOR;
      expect(linksOn()).toBe(false);
    } finally {
      if (tty) Object.defineProperty(process.stdout, "isTTY", tty);
      else delete (process.stdout as { isTTY?: boolean }).isTTY;
      if (noColor === undefined) delete process.env.NO_COLOR;
      else process.env.NO_COLOR = noColor;
    }
  });

  test("renderPanel never wraps a next: command and keeps tones as words", () => {
    const out = renderPanel([{ text: "next: gw client research acme --domain a-very-long-domain-name-for-testing.example.com", tone: "id" }, { text: "word ".repeat(30), tone: "dim" }], 40);
    const rows = out.split("\n");
    expect(rows[0]).toBe("next: gw client research acme --domain a-very-long-domain-name-for-testing.example.com");
    for (const r of rows.slice(1)) expect(r.length).toBeLessThanOrEqual(40);
  });
});

describe("a client's Herdr workspace opens on its board", () => {
  const FAKE = join(import.meta.dir, "fake-herdr.ts");
  function fake(script: Record<string, unknown> = {}) {
    const log = join(t.f.root, "herdr-calls.log");
    writeFileSync(log, "");
    process.env.FAKE_HERDR_LOG = log;
    process.env.FAKE_HERDR_SCRIPT = JSON.stringify(script);
    return { herdr: new Herdr({ bin: FAKE }), calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]) };
  }

  test("the first tab is renamed board and runs gw board --client <id>", () => {
    t = tempFactory();
    const { herdr, calls } = fake();
    ensureClientWorkspace(t.f, herdr, "acme");
    const c = calls();
    expect(c.find((x) => x[0] === "workspace" && x[1] === "create")).toContain("gw:acme");
    // The fake's root pane lives in tab w1:t1.
    expect(c.find((x) => x[0] === "tab" && x[1] === "rename")).toEqual(["tab", "rename", "w1:t1", CLIENT_BOARD_TAB]);
    const run = c.find((x) => x[0] === "pane" && x[1] === "run");
    expect(run?.[3]).toMatch(/\/gw' board --client 'acme'$/);
    expect(c.some((x) => x.includes("--watch"))).toBe(false);
  });

  test("a recorded workspace someone else now owns gets a fresh workspace, also opening on a named board", () => {
    t = tempFactory();
    const { herdr, calls } = fake({ workspaces: { w9: "someone-else" } });
    mkdirSync(join(t.f.root, ".greenware"), { recursive: true });
    writeFileSync(join(t.f.root, ".greenware", "herdr.json"), JSON.stringify({ clients: { acme: { workspaceId: "w9" } } }));
    const id = ensureClientWorkspace(t.f, herdr, "acme");
    expect(id).not.toBe("w9");
    expect(calls().filter((x) => x[0] === "tab" && x[1] === "rename").map((x) => x[3])).toEqual(["board"]);
  });

  test("a workspace that still exists is reused: no second board tab", () => {
    t = tempFactory();
    const { herdr, calls } = fake();
    ensureClientWorkspace(t.f, herdr, "acme");
    ensureClientWorkspace(t.f, herdr, "acme");
    expect(calls().filter((x) => x[0] === "tab" && x[1] === "rename").length).toBe(1);
  });
});

test("an open board starts a dead run and a wait that is over again, each once; a wait still on is left alone (ORCHID-761)", async () => {
  t = tempFactory();
  const idea = (id: string) => createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id });
  const wait = (until: number) => ({ kind: "network" as const, source: "clay" as const, stage: "decompose" as const, since: new Date().toISOString(), until: new Date(until).toISOString(), tries: 1, waitedMs: 60_000, runs: 1, checks: 0, paid: 0 });
  idea("plain");
  savePlay(t.f, { ...idea("due"), wait: wait(Date.now() - 1000) });
  savePlay(t.f, { ...idea("later"), wait: wait(Date.now() + 3_600_000) });
  const gone = Bun.spawnSync(["true"]).pid;
  savePlay(t.f, { ...idea("dead"), status: "running", attempts: [{ stage: "decompose", attempt: 1, startedAt: new Date(Date.now() - 1000).toISOString(), errors: [], runner: "scripted", runId: "r-old", owner: { pid: gone, host: hostName() } }], attemptSeq: 1 });
  const kicked: string[] = [];
  setup = await testRender(() => <App factory={t.f} refreshMs={20} links={false} actions={{ kick: (r) => kicked.push(r.id), retry: () => {}, quit: () => {} }} />, { width: 120, height: 34 });
  await until(() => kicked.length >= 2);
  await Bun.sleep(150); // several more refreshes
  expect(kicked.sort()).toEqual(["dead", "due"]);
});
