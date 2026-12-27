import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance, resetForRetry, stopPlay } from "../src/core/engine.ts";
import { appendEvent, createPlay, listPlays, listPlaysWithProblems, loadPlay, loadReading, parseRef, playDir, playSlug, readEvents, resolveRef, setStatus } from "../src/core/play.ts";
import { acquireLease } from "../src/core/lease.ts";
import { FactoryError, loadClient } from "../src/core/factory.ts";
import { signRecord } from "../src/core/integrity.ts";
import { acceptAllDefaults, loadQuestions, markShown, openQuestions, questionsPrint, READING_QUESTION } from "../src/core/questions.ts";
import { correctReading, pendingRulings } from "../src/core/gates.ts";
import { inboxPopup, gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { stderrTail } from "../src/runner/stderr.ts";
import { decideRead as decideGate, type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

const asker = (answers: string[]) => ({ question: async () => answers.shift() ?? null, close: () => {} });

test("play ids drop the lead-in and end on a whole word", () => {
  // The old 32-character cut gave "start-a-play-where-we-target-sof-01".
  expect(playSlug("start a play where we target software companies for their new MCP launch, targeting GTM engineers")).toBe("target-software-companies-for-their-new");
  expect(playSlug("Can you build a workflow that flags champions who change jobs")).toBe("flags-champions-who-change-jobs");
  expect(playSlug("lookalikes off last 45 days of closed-won, routed to AEs")).toBe("lookalikes-off-last-45-days-of-closed");
  expect(playSlug("new hires at target accounts get a gift")).toBe("new-hires-at-target-accounts-get-a-gift"); // "new" kept: it's the idea
  expect(playSlug("!!!")).toBe("play");
  // A name shows on screens, in Slack and in folder names (ORCHID-750).
  expect(playSlug("Email jane.doe@acme.com about the renewal")).toBe("email-about-the-renewal");
  expect(playSlug("notify jane @ acme.com and bob%40x.io daily")).toBe("notify-and-daily");
  expect(playSlug("call +1 (415) 555-0134 when a deal closes")).toBe("call-when-a-deal-closes");
  expect(playSlug("jane＠acme.com")).toBe("play");
  expect(playSlug("companies with 51-200 employees that hired since Q3 2026")).toBe("companies-with-51-200-employees-that");
});

test("a play can't start for a client with no pinned Clay workspace", () => {
  t = tempFactory({ workspaceId: null });
  expect(() => createPlay(t.f, "acme", "lookalikes")).toThrow(/no Clay workspace pinned.*gw client login acme \(checklist: gw client status acme\)/);
  expect(existsSync(join(t.f.root, "plays", "acme"))).toBe(false);
});

test("the reading can be corrected while Clarify waits: the correction is a binding human answer and Decompose runs again", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "p1" });
  await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") });
  expect(loadReading(t.f, ref)).toMatchObject({ kind: "workflow", blueprint: expect.any(String) });
  correctReading(t.f, ref, "Seeds are closed-won in the last 45 days, routed to the seed's AE only");
  const added = loadQuestions(t.f, ref)!.questions.at(-1)!;
  expect(added).toMatchObject({ question: READING_QUESTION, status: "answered", answeredBy: "human", priority: "P0" });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "decompose", status: "ready", clarifyRounds: 0 });
  expect(readdirSync(join(playDir(t.f, ref), "feedback")).some((n) => /^gate-reading-.*\.md$/.test(n))).toBe(true);
  const reread = await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") });
  expect(reread).toMatchObject({ stage: "clarify", status: "waiting_human" });
  expect(() => acceptAllDefaults(t.f, ref)).toThrow("no default was taken"); // nobody has seen what it asks now
  markShown(t.f, ref, loadQuestions(t.f, ref)!.questions);
  // Shown in some window, but nothing says it was this one: the defaults need the print of what was read.
  expect(() => acceptAllDefaults(t.f, ref)).toThrow("gw can't tell which ones you read, so no default was taken");
  acceptAllDefaults(t.f, ref, { print: questionsPrint(loadQuestions(t.f, ref)), named: true });
  expect(() => correctReading(t.f, ref, "too late")).toThrow(/while Clarify waits.*Gate A/);
});

test("the questions popup shows the reading first, records a correction and sends the play back to Decompose", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "p1" });
  await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") });
  // The correction ends this play's questions: Decompose reads the idea again and Clarify asks afresh.
  await inboxPopup(t.f, { asker: asker(["Route to the seed's AE only", "", "", "", ""]) });
  const q = loadQuestions(t.f, ref)!;
  expect(q.questions.find((x) => x.question === READING_QUESTION)?.answer).toBe("Route to the seed's AE only");
  expect(openQuestions(q).length).toBeGreaterThan(0);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "decompose", status: "ready" });
});

test("the popup takes every default when the reading is right", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "p1" });
  await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") });
  await inboxPopup(t.f, { asker: asker(["", "", "", "", "", ""]) });
  expect(openQuestions(loadQuestions(t.f, ref)!)).toEqual([]);
  expect(loadPlay(t.f, ref).status).toBe("ready");
});

test("the gates popup won't approve past a ruling without one; 'ok' takes the recommendations on record", async () => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "p1" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  writeFileSync(join(playDir(t.f, ref), "needs-ruling.md"), "1. Batch 15 accounts? Recommend: accept.\n");
  expect(pendingRulings(t.f, ref).needsRuling).toContain("Batch 15");
  await gatesPopup(t.f, { asker: asker(["approve", ""]) }); // approve, then no ruling
  expect(loadPlay(t.f, ref).stage).toBe("gate_a");
  await gatesPopup(t.f, { asker: asker(["approve", "ok"]) });
  expect(loadPlay(t.f, ref).stage).toBe("build");
});

test("gw stop takes a play off the board; gw retry puts it back where it was", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "p1" });
  await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") });
  const waiting = loadPlay(t.f, ref);
  expect(waiting.status).toBe("waiting_human");
  expect(() => stopPlay(t.f, ref, { comment: " " })).toThrow(/needs a comment/);
  expect(stopPlay(t.f, ref, { comment: "practice run", by: "sam" }).status).toBe("stopped");
  expect(loadPlay(t.f, ref).statusMessage).toBe("Stopped by sam: practice run");
  expect((await advance(t.f, ref)).status).toBe("stopped"); // no driver moves it
  const back = resetForRetry(t.f, ref);
  expect(back.status).toBe("waiting_human");
  expect(back.statusMessage).toBe(waiting.statusMessage);
  // A live run (this process holds its lease) is refused; the same play left running by nobody is stopped.
  const lease = acquireLease(t.f, ref, "r-live");
  setStatus(t.f, loadPlay(t.f, ref), "running", "Research (attempt 1)");
  expect(() => stopPlay(t.f, ref, { comment: "pausing it" })).toThrow(/is being run by pid/);
  if (!("busy" in lease)) lease.release();
  expect(stopPlay(t.f, ref, { comment: "pausing it" }).status).toBe("stopped");
});

test("gw stop withdraws a standing --approve, so a retried plan isn't approved unseen", async () => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "p1" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Plan limit: cap 25 -> 10", approveReplan: true });
  expect(loadPlay(t.f, ref).autoApprove).toBeDefined();
  stopPlay(t.f, ref, { comment: "rethinking" });
  expect(loadPlay(t.f, ref).autoApprove).toBeUndefined();
  resetForRetry(t.f, ref);
  const p = await advance(t.f, ref, { runner });
  expect(p.stage).toBe("gate_a"); // the replan waits for the person again
  expect(p.status).toBe("gate");
});

test("gw stop refuses a finished play", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "p1" });
  setStatus(t.f, loadPlay(t.f, ref), "done");
  expect(() => stopPlay(t.f, ref, { comment: "x" })).toThrow(/already done/);
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/not waiting/);
});

test("a failed stage's status shows the error line, not the stack trace", () => {
  const bun = [
    '1 | const r = gw("workflows","create");',
    "             ^",
    'error: gw clay failed: {"error":{"message":"client acme has no clayWorkspaceId pinned; set it in client.yaml before any non-read Clay command"}}',
    "",
    "      at gw (/x/fixtures/scripted/lookalikes/build/script.ts:6:35)",
    "      at /x/fixtures/scripted/lookalikes/build/script.ts:18:12",
    "",
    "Bun v1.3.14 (Linux x64)",
    "",
  ].join("\n");
  const tail = stderrTail(bun);
  expect(tail).toContain("client acme has no clayWorkspaceId pinned");
  expect(tail).not.toContain(" at ");
  expect(tail).not.toContain("Bun v");
  expect(tail.startsWith("error: gw clay failed")).toBe(true); // whole line, not cut mid-word
});

// ---------------------------------------------------------------------------------------------------------
// Robustness: old plays still load, stray files and one broken play don't take the board down.

test("a play saved before run ownership existed (no runId/owner/childPid) still loads, verifies and runs", async () => {
  t = tempFactory();
  // state.json exactly as v0.8.0 wrote it, signed with this factory's secret.
  const old = {
    schema: "greenware.play/v1",
    id: "old-01",
    client: "acme",
    idea: "lookalikes off closed-won",
    blueprint: null,
    stage: "decompose",
    status: "ready",
    statusMessage: "Retrying Decompose",
    attempts: [{ stage: "decompose", attempt: 1, startedAt: "2026-11-01T00:00:00.000Z", endedAt: "2026-11-01T00:01:00.000Z", outcome: "flawed", errors: ["breakdown.json is missing"], runner: "headless", sessionId: "s1" }],
    clarifyRounds: 0,
    buildLoops: 0,
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:01:00.000Z",
    spend: { estimatedCredits: null, actualCredits: 0, countedRuns: [] },
    herdr: {},
  };
  const dir = join(t.f.root, "plays", "acme", "old-01");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "idea.md"), "# Idea\n\nlookalikes off closed-won\n");
  writeFileSync(join(dir, "state.json"), JSON.stringify(signRecord(t.f.root, old), null, 2));
  const ref = { client: "acme", id: "old-01" };
  const loaded = loadPlay(t.f, ref);
  expect(loaded.attempts[0]!.runId).toBeUndefined();
  const play = await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") });
  expect(play.status).toBe("waiting_human");
  expect(play.attempts[1]!.runId).toStartWith("run-");
});

test("stray files in plays/ (.DS_Store, a README) are not clients or plays", () => {
  t = tempFactory();
  createPlay(t.f, "acme", "lookalikes", { id: "p1" });
  writeFileSync(join(t.f.root, "plays", ".DS_Store"), "x");
  writeFileSync(join(t.f.root, "plays", "README.md"), "x");
  writeFileSync(join(t.f.root, "plays", "acme", ".DS_Store"), "x");
  expect(listPlays(t.f).map((p) => p.id)).toEqual(["p1"]);
  expect(listPlays(t.f, "acme").map((p) => p.id)).toEqual(["p1"]);
  expect(createPlay(t.f, "acme", "lookalikes").id).toBe("lookalikes-01");
});

test("a corrupt state.json is a FactoryError naming the file and the fix; the board still lists the others", () => {
  t = tempFactory();
  createPlay(t.f, "acme", "lookalikes", { id: "good" });
  const bad = createPlay(t.f, "acme", "lookalikes", { id: "bad" });
  const path = join(playDir(t.f, bad), "state.json");
  writeFileSync(path, '{"schema": "greenware.play/v1", "id": ');
  let err: unknown;
  try {
    loadPlay(t.f, bad);
  } catch (e) {
    err = e;
  }
  expect(err).toBeInstanceOf(FactoryError);
  expect((err as Error).message).toContain(`${path} is not valid JSON`);
  expect((err as Error).message).toContain("Restore it from git, or move the play aside.");
  const { plays, problems } = listPlaysWithProblems(t.f);
  expect(plays.map((p) => p.id)).toEqual(["good"]);
  expect(problems).toHaveLength(1);
  expect(problems[0]).toMatchObject({ ref: { client: "acme", id: "bad" }, path });
  expect(listPlays(t.f).map((p) => p.id)).toEqual(["good"]);

  writeFileSync(path, JSON.stringify({ hello: "world" }));
  expect(() => loadPlay(t.f, bad)).toThrow(FactoryError); // valid JSON, not a signed play
});

test("a corrupt client.yaml is a FactoryError naming the file", () => {
  t = tempFactory();
  writeFileSync(join(t.f.root, "clients", "acme", "client.yaml"), "id: [unclosed\n");
  expect(() => loadClient(t.f, "acme")).toThrow(FactoryError);
  expect(() => loadClient(t.f, "acme")).toThrow(/clients\/acme\/client\.yaml is not valid YAML/);
  writeFileSync(join(t.f.root, "clients", "acme", "client.yaml"), "schema: nope\n");
  expect(() => loadClient(t.f, "acme")).toThrow(/client\.yaml doesn't match its schema/);
});

test("a client folder copied from another refuses every command until its client.yaml names its folder", () => {
  t = tempFactory();
  cpSync(join(t.f.root, "clients", "acme"), join(t.f.root, "clients", "acme-copy"), { recursive: true });
  const mismatch = /clients\/acme-copy\/client\.yaml says id: acme, but its folder is clients\/acme-copy/;
  expect(() => loadClient(t.f, "acme-copy")).toThrow(FactoryError);
  expect(() => loadClient(t.f, "acme-copy")).toThrow(mismatch);
  expect(() => createPlay(t.f, "acme-copy", "lookalikes")).toThrow(mismatch);
  expect(existsSync(join(t.f.root, "plays", "acme-copy"))).toBe(false);
  // The client it was copied from still works.
  expect(loadClient(t.f, "acme")).toMatchObject({ id: "acme", clayWorkspaceId: "ws_demo" });
});

test("events.jsonl: a line cut short by a killed process is skipped, not fatal", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "p1" });
  const path = join(playDir(t.f, ref), "events.jsonl");
  writeFileSync(path, `${require("node:fs").readFileSync(path, "utf8")}{"ts":"2026-11-29T00:00:00Z","play":"acme/p1","ty`);
  appendEvent(t.f, ref, "note", { after: true });
  const events = readEvents(t.f, ref);
  expect(events.map((e) => e.type)).toEqual(["play.created", "note"]);
});

test("refs: case and a trailing slash are forgiven; a bare play id resolves when one client has it", () => {
  t = tempFactory();
  expect(parseRef("ACME/P1/")).toEqual({ client: "acme", id: "p1" });
  expect(() => parseRef("acme")).toThrow(/Expected <client>\/<play-id>/);
  createPlay(t.f, "acme", "lookalikes", { id: "p1" });
  expect(resolveRef(t.f, "P1")).toEqual({ client: "acme", id: "p1" });
  expect(resolveRef(t.f, "acme/p1/")).toEqual({ client: "acme", id: "p1" });
  expect(() => resolveRef(t.f, "nope")).toThrow(/No play "nope"/);
  require("../src/core/factory.ts").addClient(t.f, { id: "beta", clayWorkspaceId: "ws_demo2" });
  createPlay(t.f, "beta", "lookalikes", { id: "p1" });
  expect(() => resolveRef(t.f, "p1")).toThrow(/acme\/p1, beta\/p1/);
});

test("No play acme/x names the client's plays and the status command", () => {
  t = tempFactory();
  createPlay(t.f, "acme", "lookalikes", { id: "p1" });
  createPlay(t.f, "acme", "lookalikes", { id: "p2" });
  expect(() => loadPlay(t.f, { client: "acme", id: "x" })).toThrow("No play acme/x. acme has: p1, p2 (gw status acme).");
  expect(() => loadPlay(t.f, { client: "zed", id: "x" })).toThrow(/there is no client "zed"/);
});

test("a retry shows the build-loop budget only from Build on", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes off closed-won");
  const stuck = (stage: "plan" | "verify") => {
    const p = loadPlay(t.f, ref);
    setStatus(t.f, { ...p, stage }, "manual", "stopped");
    return resetForRetry(t.f, ref).statusMessage;
  };
  expect(stuck("plan")).toBe("Retrying Plan");
  expect(stuck("verify")).toBe("Retrying Verify (build loops 0/3)");
});
