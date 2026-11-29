import { afterEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance, resetForRetry, stopPlay } from "../src/core/engine.ts";
import { createPlay, loadPlay, loadReading, playDir, playSlug, setStatus } from "../src/core/play.ts";
import { acquireLease } from "../src/core/lease.ts";
import { acceptAllDefaults, correctReading, loadQuestions, openQuestions, READING_QUESTION } from "../src/core/questions.ts";
import { decideGate, pendingRulings } from "../src/core/gates.ts";
import { inboxPopup, gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { stderrTail } from "../src/runner/stderr.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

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
});

test("a play can't start for a client with no pinned Clay workspace", () => {
  t = tempFactory({ workspaceId: null });
  expect(() => createPlay(t.f, "acme", "lookalikes")).toThrow(/no Clay workspace pinned.*gw client pin acme/);
  expect(existsSync(join(t.f.root, "plays", "acme"))).toBe(false);
});

test("the reading can be corrected while Clarify waits, and the correction is a binding human answer", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "p1" });
  await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") });
  expect(loadReading(t.f, ref)?.job).toBeTruthy();
  const before = openQuestions(loadQuestions(t.f, ref)).length;
  correctReading(t.f, ref, "Seeds are closed-won in the last 45 days, routed to the seed's AE only");
  const q = loadQuestions(t.f, ref)!;
  const added = q.questions.at(-1)!;
  expect(added).toMatchObject({ question: READING_QUESTION, status: "answered", answeredBy: "human", priority: "P0" });
  expect(openQuestions(q).length).toBe(before); // still waiting on the agent's questions
  expect(loadPlay(t.f, ref).status).toBe("waiting_human");
  acceptAllDefaults(t.f, ref);
  expect(() => correctReading(t.f, ref, "too late")).toThrow(/while Clarify waits/);
});

test("the questions popup shows the reading first and records a correction", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "p1" });
  await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") });
  // correction, then enter (default) for every question
  await inboxPopup(t.f, { asker: asker(["Route to the seed's AE only", "", "", "", ""]) });
  const q = loadQuestions(t.f, ref)!;
  expect(q.questions.find((x) => x.question === READING_QUESTION)?.answer).toBe("Route to the seed's AE only");
  expect(openQuestions(q)).toEqual([]);
  expect(loadPlay(t.f, ref).status).toBe("ready");
});

test("the gates popup won't approve past a ruling without one; 'ok' takes the recommendations on record", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "p1" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  writeFileSync(join(playDir(t.f, ref), "needs-ruling.md"), "1. Batch 15 accounts? Recommend: accept.\n");
  expect(pendingRulings(t.f, ref).needsRuling).toContain("Batch 15");
  await gatesPopup(t.f, { asker: asker(["a", ""]) }); // approve, then no ruling
  expect(loadPlay(t.f, ref).stage).toBe("gate_a");
  await gatesPopup(t.f, { asker: asker(["a", "ok"]) });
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
  expect(() => stopPlay(t.f, ref, { comment: "x" })).toThrow(/is being run by pid/);
  if (!("busy" in lease)) lease.release();
  expect(stopPlay(t.f, ref, { comment: "x" }).status).toBe("stopped");
});

test("gw stop withdraws a standing --approve, so a retried plan isn't approved unseen", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "p1" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Batch 10", approveReplan: true });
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
