/** What stands above Clarify's questions says what the answers settled, and a question asks a person for a name, not an id (ORCHID-757). */
import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { createPlay, loadPlay, loadReading, playDir } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion, loadQuestions, openQuestions } from "../src/core/questions.ts";
import { wantsRawId } from "../src/core/raw-ids.ts";
import { currentReading } from "../src/core/reading.ts";
import { inboxPopup } from "../src/herdr/interactive.ts";
import { renderPlay } from "../src/herdr/watch.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { StageContext } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

/** The recorded agents, with one JSON artifact of a stage changed after it is written. */
class Changed extends ScriptedRunner {
  attempts = 0;
  constructor(scenario: string, private readonly stage: string, private readonly file: string, private readonly change: (json: any, attempt: number) => void) {
    super(scenario);
  }
  override async runStage(ctx: StageContext) {
    const r = await super.runStage(ctx);
    if (ctx.stage !== this.stage) return r;
    const path = join(ctx.dir, this.file);
    const json = JSON.parse(readFileSync(path, "utf8"));
    this.change(json, ++this.attempts);
    writeFileSync(path, JSON.stringify(json));
    return r;
  }
}

const start = async (runner: ScriptedRunner) => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won, routed to AEs", { id: "p-01" });
  const play = await advance(t.f, ref, { runner });
  expect([play.stage, play.status]).toEqual(["clarify", "waiting_human"]);
  return ref;
};

/** As two real plays wrote it: what is open in brackets, with and without the unknown's number. */
const written = (b: any) => {
  b.trigger = "One demo form submission starts one run (webhook assumed; form tool unknown). Event-driven; volume unknown.";
  b.destinations = ["Alert to the requester (channel to be confirmed, U1)", "Rep task for the old AE (system to confirm, U2)", "Run export: deliverables/results.csv", "Slack, channel to be confirmed (U3)"];
};

test("round two opens with every answer behind the line it settled", async () => {
  const runner = new Changed("many-p0s", "decompose", "breakdown.json", written);
  const ref = await start(runner);
  const by = (u: string) => loadQuestions(t.f, ref)!.questions.filter((q) => q.unknowns?.includes(u));
  const open = by("U1").filter((q) => q.status === "open");
  expect(open.length).toBeGreaterThan(0);
  expect(currentReading(t.f, ref)!.destinations[0]).toContain("channel to be confirmed, U1"); // still open: it stays
  for (const q of open) answerQuestion(t.f, ref, q.id, "A Slack direct message to me");
  const settled = currentReading(t.f, ref)!;
  expect(settled.destinations[0]).toBe(`Alert to the requester (channel to be confirmed) (${by("U1").map((q) => `${q.id}: ${q.answer}`).join("; ")})`);
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  expect([loadPlay(t.f, ref).clarifyRounds, openQuestions(loadQuestions(t.f, ref)).length]).toEqual([2, 1]);
  const said: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void said.push(a.join(" "));
  try {
    await inboxPopup(t.f, { asker: { question: async () => null, close() {} } });
  } finally {
    console.log = log;
  }
  const popup = said.join(" ").replace(/\s+/g, " ");
  const view = renderPlay(t.f, loadPlay(t.f, ref), { color: false, width: 100, height: 80 }).replace(/\s+/g, " ");
  for (const shown of [popup, view]) {
    expect(shown).toContain("A Slack direct message to me");
    expect(shown).not.toMatch(/\bU\d/);
    expect(shown).toContain("(webhook assumed; form tool unknown). Event-driven; volume unknown."); // no number: as written
    expect(shown).toContain("Rep task for the old AE (system to confirm) (Q");
  }
  // The file is Decompose's own, and stays as it wrote it.
  expect(loadReading(t.f, ref)!.destinations[0]).toBe("Alert to the requester (channel to be confirmed, U1)");
}, 30_000);

test("no word of the reading is ever cut: only an answered number goes, and the answer stands behind the line", async () => {
  const keeps = [
    "Ops queue for accounts whose owner is unknown",
    "Alert in Slack (channel to be confirmed)",
    "Report on deals whose stage is unclear; the rest to be decided",
    "Accounts with an unknown owner go to the ops queue",
    "Alert to the owner (system to confirm, U2)",
    "Audiences: status and the held list, in [GREENWARE] fields", "Leads to be confirmed by the AE each week", "CRM (Salesforce, sandbox); e.g. a task",
  ];
  /** As written, and as shown with U1 answered and U2 still open. */
  const lines: [string, string][] = [
    ["Rep task (ops queue if unknown, U1)", "Rep task (ops queue if unknown)"],
    ["A new deal in Salesforce, U1", "A new deal in Salesforce"],
    ["Slack channel to be confirmed, U1", "Slack channel to be confirmed"],
    ["Queue (accounts whose owner is unknown, U1)", "Queue (accounts whose owner is unknown)"],
    ["CRM (which CRM is unknown, U1; sandbox first)", "CRM (which CRM is unknown; sandbox first)"],
    ["Slack or email (to be decided, U1, U2)", "Slack or email (to be decided, U2)"],
    ["Slack (U1 and U2)", "Slack (U2)"],
    ["Slack (U1, channel unclear). Then a task", "Slack (channel unclear). Then a task"],
    ["Slack, as U1 says", "Slack, as U1 says"],
    ["U1", ""],
  ];
  const ref = await start(
    new Changed("lookalikes", "decompose", "breakdown.json", (b) => {
      b.job = "Ops queue for accounts whose owner is unknown (U1), and leads the AE has to confirm, U1";
      b.trigger = "To be confirmed, U1";
      b.destinations = [...keeps, ...lines.map(([written]) => written)];
    }),
  );
  const q = loadQuestions(t.f, ref)!.questions.find((x) => x.unknowns?.includes("U1"))!;
  const answer = `${q.id}: ${q.answer}`;
  const now = currentReading(t.f, ref)!;
  expect(now.job).toBe(`Ops queue for accounts whose owner is unknown, and leads the AE has to confirm (${answer})`);
  expect(now.trigger).toBe(`To be confirmed (${answer})`);
  expect(now.destinations).toEqual([...keeps, ...lines.map(([, shown]) => (shown ? `${shown} (${answer})` : answer))]);
  const words = (x: string) => x.replace(/\bU\d+\b(?:\s+and(?=\s+U\d))?/g, " ").match(/[\p{L}\d]+/gu) ?? [];
  for (const [i, [line]] of lines.entries()) expect(words(now.destinations[keeps.length + i]!.replace(answer, ""))).toEqual(words(line));
}, 30_000);

const ASKS_ID = "Which Salesforce opportunity record type ID means new business?";
const ASKS_NAME = "What is the deal type for new customers called in Salesforce? You see it in the Type field on a deal.";

test("a question only an id would answer is sent back once, and never stops the play", async () => {
  const asking = (words: (attempt: number) => string) => new Changed("lookalikes", "clarify", "questions.json", (q, n) => void (q.questions[0].question = words(n)));
  const outcomes = (ref: { client: string; id: string }) => loadPlay(t.f, ref).attempts.filter((a) => a.stage === "clarify").map((a) => a.outcome);
  let ref = await start(asking((n) => (n === 1 ? ASKS_ID : ASKS_NAME)));
  expect(outcomes(ref)).toEqual(["flawed", "needs_clarification"]);
  expect(loadPlay(t.f, ref).attempts.find((a) => a.outcome === "flawed")!.errors).toEqual([expect.stringContaining("Ask for the name they see on screen")]);
  expect(loadQuestions(t.f, ref)!.questions[0]!.question).toBe(ASKS_NAME);
  t.cleanup();
  ref = await start(asking(() => ASKS_ID)); // asked the same way again: the person gets the question
  expect(outcomes(ref)).toEqual(["flawed", "needs_clarification"]);
}, 30_000);

test("which questions want an id", () => {
  const asks = (question: string, fallback = "New Business") => wantsRawId({ question, default: fallback });
  for (const q of [ASKS_ID, "What is the RecordTypeId for renewals?", "What are the Salesforce IDs of the deal types that count?", "Please paste the Slack channel ID for alerts.", "What's the ID of the owner's queue?"]) expect([q, asks(q)]).toEqual([q, true]);
  expect(asks("Which deal type means new business?", ["0125g0", "00000", "QkXtAAK"].join(""))).toBe(true);
  for (const q of [
    ASKS_NAME,
    "Which CRM field marks an account's owner for routing?",
    "Which field holds the account ID?",
    "Should we match on the CRM ID or the domain?",
    "Which record wins when two share a Salesforce ID?",
    "Which record type means new business (its name or its ID)?",
    "Which ideas should the report cover?",
    "Which country codes count as EMEA?",
    "What makes someone a champion, and where is that recorded?",
  ]) expect([q, asks(q)]).toEqual([q, false]);
  expect(asks("Which field marks the owner?", "Account.OwnerId")).toBe(false);
  expect(asks("Which deal type means new business?", "New Business")).toBe(false);
});
