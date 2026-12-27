/**
 * A person with no past results is taken at their word at Gate A (ORCHID-756): said in any ordinary way, it is the reason
 * that data is missing, kept as typed and shown at Gate B. One table of sentences: taken, asked back, refused.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { approvalSteps } from "../src/core/approval-steps.ts";
import { advance } from "../src/core/engine.ts";
import { renderDecisions } from "../src/core/gate-decisions.ts";
import { approvalWords, decideGate, type GateDecision, loadApproval, reviewGate } from "../src/core/gates.ts";
import { isNoReason, saysWithout } from "../src/core/no-data.ts";
import { loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { gateBReport, gateBLines } from "../src/core/review.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { App } from "../src/tui/App.tsx";
import { approveShown, factoryAtGateA, type TempFactory } from "./helpers.ts";

setDefaultTimeout(90_000);
const P: PlayRef = { client: "acme", id: "p-01" };
let t: TempFactory;
afterEach(() => t?.cleanup());

/** They name the past results. */
const NAMED = [
  "We have no checked list of past results", "we don't have past results", "We don't have any past results.", "no past results", "There are no past results yet",
  "We never kept past results", "I don't have a list of closed-won deals", "we don’t have historical data", "The client has no past results", "Our client doesn't have any historical results",
  "We haven't got any past results", "Go ahead without past results", "go ahead without the past results", "Carry on without a list of past results", "please continue without historical data",
  "We have nothing to check it against", "We've nothing to compare against", "there's nothing to test it against", "Sorry, we don't have any past results to share", "We're new, so there are no past results",
  "Skip the check against past results", "let's go on without the results", "No holdouts", "we do not have a track record", "We don't have a list to check against",
  "Unfortunately we have no past results, please go ahead without them", "I don't have any old results, go ahead anyway", "We can do without past results", "no historical outcomes at the moment",
  "We have none of that. No past results at all", "Yes, go ahead. We have no checked list of past results.", "we dont have past results",
];
/** They say "it", "that list": clear only while nothing else is missing. */
const UNNAMED = [
  "Go ahead without it", "go ahead without it.", "We don't have it", "we don't have that", "I don't have one", "We don't have any", "Carry on without it", "please go on without it",
  "Let's proceed without it", "Just go without it", "I'm fine without it", "We can live without it", "We don't have that list", "I don't have the file", "no data", "We have none",
  "We've got nothing like that", "don't have it, go ahead", "We don't have it so go ahead without it", "Continue without the data", "I want to go on without it", "I'd rather go ahead without it",
  "go ahead w/o it", "We don't need it", "no such list", "That list doesn't exist", "can't give you that", "build it without it", "we don't have such data", "without it", "We don't have it yet",
  "Unfortunately we don't have it", "We do not have this data for this client", "I dont have it", "We haven't got that",
];
/** A question, a wait, a no, a condition, a limit, or words about something else. */
const REFUSED = [
  "what list?", "what list", "Which results do you mean?", "do we need one?", "why do you need it", "where do I put the file", "wait", "not yet", "don't go ahead without it", "Do not proceed without it",
  "hold off until we have it", "We don't have it yet, wait for Dana", "Go ahead without it but skip EMEA", "go ahead without EMEA", "go ahead without past customers", "go ahead without Slack",
  "without customer accounts", "go ahead without the enrichment step", "We have no budget", "we don't have approval", "We don't have it, ask Dana", "we have a list", "We have past results",
  "I'll send the list tomorrow", "go ahead without it once legal signs", "no", "none", "nothing", "skip it", "leave it out", "publish without it", "send without it", "We don't have consent", "no deals",
  "we don't have the list in EMEA", "only US", "go ahead without it if you can", "maybe go ahead without it", "we don't have it but we will on Monday", "no emails without it",
  "we have no past results in EMEA", "No. We have no past results", "go ahead without the suppression list", "go ahead without the list of customers", "go ahead without closed-won data",
  "go ahead without old records", "I have no idea", "we have no preference", "there are no accounts", "no list no launch",
];

const approve = (d: Partial<GateDecision>) => decideGate(t.f, P, { gate: "A", decision: "approved", ...d });
const refusal = (d: Partial<GateDecision>): string => {
  try {
    approve(d);
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};
/** One more thing on Gate A's list: a decision only the person can make. */
function withDecision(): void {
  const dir = playDir(t.f, P);
  const file = join(dir, "prereqs.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), decisions: [{ id: "cap", question: "Keep the cap of 25 per seed?", recommended: "keep", options: [{ id: "keep", action: "approve", what: "Keep 25" }, { id: "ten", action: "approve", what: "Cap at 10" }] }] }));
  renderDecisions(dir, "workflow");
}

describe("taken at their word: the play goes on, with exactly what they typed on record", () => {
  const said = [...NAMED, ...UNNAMED];
  // Several at a time: each needs a play of its own.
  for (let i = 0; i < said.length; i += 12) {
    test(said.slice(i, i + 12).join(" | "), async () => {
      for (const words of said.slice(i, i + 12)) {
        t = await factoryAtGateA(false);
        const approval = approve({ comment: words });
        expect([words, approval.waiveGold, approval.comment]).toEqual([words, words, undefined]);
        expect(loadPlay(t.f, P)).toMatchObject({ stage: "build", status: "ready" });
        t.cleanup();
      }
    });
  }
});

test("asked back, quoting each choice, when the plan also waits for a decision", async () => {
  t = await factoryAtGateA(false);
  withDecision();
  const before = JSON.stringify(loadPlay(t.f, P));
  for (const words of UNNAMED) {
    const e = refusal({ comment: words });
    expect(e).toContain(`"${words}" could be about more than one thing here. Which do you mean?`);
    expect(e).toContain('(A2): type "go ahead without past results"');
    expect(e).toContain("Keep the cap of 25 per seed?");
    expect(e).toContain('type "1: as recommended"');
    expect(e).toContain(`--waive-gold "${words}"`);
  }
  // Named, it is no question; what stays open is the decision.
  for (const words of NAMED) {
    const e = refusal({ comment: words });
    expect(e).not.toContain("Which do you mean?");
    expect(e).toContain(`--waive-gold "${words}"`);
    expect(e).toContain("Still open: 1.");
  }
  expect(existsSync(join(playDir(t.f, P), "approvals", "gate-a.json"))).toBe(false);
  expect(JSON.stringify(loadPlay(t.f, P))).toBe(before);
  // With the decision answered beside it, "it" can only be the past results.
  const approval = approve({ comment: "1: ten; go ahead without it" });
  expect(approval).toMatchObject({ waiveGold: "go ahead without it", comment: "1: ten" });
});

test("no waiver: a question, a wait, a no, a condition or something else, each refused with what to type", async () => {
  t = await factoryAtGateA(false);
  const before = JSON.stringify(loadPlay(t.f, P));
  for (const words of REFUSED) {
    expect([words, saysWithout(words)]).toEqual([words, null]);
    const e = refusal({ comment: words });
    expect(e).toStartWith("Nothing was approved");
    expect(e).toContain("gw approve acme/p-01 --gate A");
    expect(e).toContain("gw reject acme/p-01 --gate A");
  }
  for (const words of ["what list?", "Which results do you mean?", "We don't have it, ask Dana"]) {
    expect(refusal({ comment: words })).toContain('This plan would check itself against a list of past results (A2), and none is on file. If you have none, say so: type "We have no past results".');
  }
  expect(JSON.stringify(loadPlay(t.f, P))).toBe(before);
});

test("a plain yes is still no word about the data, and nothing typed is none either", async () => {
  for (const comment of ["ok", undefined]) {
    t = await factoryAtGateA(false);
    // Not shown that the data is missing, a yes covers nothing.
    expect(refusal({ comment })).toContain("no gold data: A2");
    const approval = approveShown(t.f, P, { comment });
    expect(approval.waiveGold).toBeUndefined();
    expect(approval.acceptedByYes?.[0]?.kind).toBe("gold");
    t.cleanup();
  }
});

test("their word about the data is a yes to nothing else: a risk they weren't shown comes first, and the command keeps what they said", async () => {
  t = await factoryAtGateA(false);
  const file = join(playDir(t.f, P), "prereqs.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), risks: [{ effect: "nothing_found", what: "No won deal is newer than 45 days", youCan: "Ask for a longer window" }] }));
  const e = refusal({ comment: "We have no past results" });
  expect(e).toContain("so nothing was approved");
  expect(e).toContain("No won deal is newer than 45 days");
  expect(e).not.toContain("no gold data");
  const hash = reviewGate(t.f, P, "A").hash;
  expect(e).toContain(`--waive-gold "We have no past results" --expect ${hash}`);
  expect(existsSync(join(playDir(t.f, P), "approvals", "gate-a.json"))).toBe(false);
  expect(approve({ waiveGold: "We have no past results", expectedArtifactHash: hash })).toMatchObject({ waiveGold: "We have no past results" });
});

test("the question back prints what a yes covers, because its commands carry the hash", async () => {
  t = await factoryAtGateA(false);
  withDecision();
  const e = refusal({ comment: "Go ahead without it" });
  expect(e).toContain(`--expect ${reviewGate(t.f, P, "A").hash}`);
  expect(e).toContain("A yes here also covers this:");
  expect(e).toContain("no gold data: A2");
  // Beside the hash of a list they read, it isn't said again.
  expect(refusal({ comment: "Go ahead without it", expectedArtifactHash: reviewGate(t.f, P, "A").hash })).not.toContain("also covers this");
  // On a list that has changed since, their words are not read at all.
  expect(refusal({ comment: "We have no past results", expectedArtifactHash: "0".repeat(64) })).toContain("Gate A changed since you reviewed it");
});

test("the same words where the client has past results are no waiver", async () => {
  t = await factoryAtGateA(true);
  expect(refusal({ comment: "We have no past results" })).toContain("isn't a plain yes");
});

test("--waive-gold takes any reason, and no question, wait or no", async () => {
  t = await factoryAtGateA(false);
  for (const words of ["what list?", "why do you need it", "wait", "not yet", "no", "don't go ahead without it", "hold off until we have it"]) {
    const e = refusal({ waiveGold: words });
    expect(e).toStartWith(`Nothing was approved: --waive-gold "${words}"`);
    expect(e).toContain('--waive-gold "<why there are none>"');
  }
  expect(refusal({ waiveGold: "ok" })).toContain("needs more than an acknowledgement");
  for (const words of ["No past closed-won list to hand", "Not exported yet, Dana has it until Monday", "Only 3 deals so far", "Go ahead without it", "We have no checked list of past results"]) expect([words, isNoReason(words)]).toEqual([words, null]);
  // Beside a reason in the flag, the words in the comment are kept too.
  expect(approve({ waiveGold: "Pilot", comment: "We have no past results; go ahead" }).waiveGold).toBe("Pilot; We have no past results");
});

test("hostile or endless words end at once, and are no waiver", () => {
  const words = "such good real any the just please so then we have no do not data list results of with past without go ahead it check against to and".split(" ");
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  const t0 = performance.now();
  for (let i = 0; i < 300; i++) saysWithout(Array.from({ length: 24 }, () => words[Math.floor(next() * words.length)]).join(" "));
  for (const x of ["we really ".repeat(28), `go ahead without ${"the good such any real ".repeat(12)}x`, "we have no data and ".repeat(14), "please just ".repeat(5000)]) expect(saysWithout(x)).toBeNull();
  expect(performance.now() - t0).toBeLessThan(3_000);
});

test("Gate B shows it, on every surface, and still asks for its own reason", async () => {
  t = await factoryAtGateA(false);
  const said: string[] = [];
  approve({ comment: "We have no checked list of past results", report: (line) => said.push(line) });
  expect(said.join("\n")).toContain('in your words: "We have no checked list of past results"');
  const play = await advance(t.f, P, { runner: new ScriptedRunner("lookalikes") });
  expect(play.stage).toBe("gate_b");
  const line = 'ot checked against past results, because "We have no checked list of past results" (A2)';
  expect(play.statusMessage).toContain(line);
  expect(gateBLines(gateBReport(t.f, play)).map((l) => l.text).join("\n")).toContain(line);
  expect(approvalSteps(t.f, play, "B").flatMap((s) => s.lines).join("\n")).toContain(line);
  expect(() => decideGate(t.f, P, { gate: "B", decision: "approved", ackNoStandards: true })).toThrow("--accept-unverified");
});

describe("the popup and the board", () => {
  const popup = async (...replies: string[]): Promise<string> => {
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      await gatesPopup(t.f, { asker: { question: async (q) => (lines.push(q), replies.shift() ?? null), close() {} } });
    } finally {
      console.log = log;
    }
    return lines.join(" ").replace(/\u001b\[[0-9;]*m/g, "").replace(/\s+/g, " ");
  };
  const board = async (...replies: string[]): Promise<string> => {
    const s = await testRender(() => <App factory={t.f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 230, height: 60 });
    let said = "";
    const draw = async () => {
      for (let i = 0; i < 3; i++) await s.renderOnce();
      said += ` ${s.captureCharFrame()}`;
    };
    try {
      await draw();
      s.mockInput.pressKey("a");
      await draw();
      for (const text of replies) {
        await s.mockInput.typeText(text);
        s.mockInput.pressEnter();
        await draw();
      }
    } finally {
      s.renderer.destroy();
    }
    return said.replace(/[│┃\s]+/g, " ");
  };
  for (const [where, on] of [["popup", popup], ["board", board]] as const) {
    test(`${where}: said, read back, and approved with approve`, async () => {
      t = await factoryAtGateA(false);
      const said = await on("We have no checked list of past results", "approve");
      expect(said).toContain("it goes ahead without them, and Gate B says why");
      expect(loadApproval(t.f, P, "A")).toMatchObject({ decision: "approved", waiveGold: "We have no checked list of past results" });
    });
    test(`${where}: "it" is asked back, and the next words answer it`, async () => {
      t = await factoryAtGateA(false);
      withDecision();
      const said = await on("Go ahead without it", "go ahead without past results", "1: ten", "approve");
      expect(said).toContain("Which do you mean?");
      const approval = loadApproval(t.f, P, "A");
      expect(approval).toMatchObject({ decision: "approved", waiveGold: "go ahead without past results" });
      expect(approval!.comment).toContain("1: ten");
    });
  }
});

test("what the preview says is what the approval does", async () => {
  t = await factoryAtGateA(false);
  expect(approvalWords(t.f, loadPlay(t.f, P), "A", "Go ahead without it")).toMatchObject({ comment: "Go ahead without it", open: [] });
});
