import { PersonNeeded } from "../src/core/live-lists.ts";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import known from "../src/clay/commands.json" with { type: "json" };
import { acceptFindings, advance } from "../src/core/engine.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { addClient, type Factory, initFactory, loadClient, loadFactory } from "../src/core/factory.ts";
import { gateReviewLines } from "../src/core/gate-block.ts";
import { approvalPath, decideGate, gateArtifacts, type GateDecision, gateHash, gateReview, loadApproval, reviewGate } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { buildTestSpend, costOf, creditsSpent, readMeter, SETTLED_RUN } from "../src/core/meter.ts";
import { auditedHashes } from "../src/core/audited.ts";
import { createPlay, loadPlay, playDir, type PlayRef, savePlay } from "../src/core/play.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { refusalPrinted } from "../src/core/printed.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";

/** First line of a fake clay: answers `--version` like the pinned CLI, which clayx requires before any non-read call. */
export const CLAY_VERSION_LINE = `[ "$1" = "--version" ] && { echo ${known.version}; exit 0; }`;

/** What a stage agent that reads its feedback and rewrites its files does, minimally: every named output that exists is written again as it stands. */
export function rewriteOutputs(dir: string, names: string[]): void {
  for (const name of names) if (existsSync(join(dir, name))) writeFileSync(join(dir, name), readFileSync(join(dir, name)));
}

export interface TempFactory {
  f: Factory;
  cleanup: () => void;
}

/** A throwaway factory with one client pinned to the twin workspace (ws_demo). */
export function tempFactory(opts: { workspaceId?: string | null; gold?: boolean } = {}): TempFactory {
  const root = mkdtempSync(join(tmpdir(), "gw-test-"));
  const f = initFactory(root, { runner: "scripted", clay: "twin" });
  addClient(f, { id: "acme", name: "Acme", clayWorkspaceId: opts.workspaceId === undefined ? "ws_demo" : opts.workspaceId });
  if (opts.gold) writeFileSync(join(root, "clients", "acme", "gold", "closed_won.csv"), "domain,close_date\nnorthwind.example,2026-11-01\nglobex.example,2026-11-02\ninitech.example,2026-11-03\n");
  return { f, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Decides a gate as a person does who was shown its review: approving opens it first, unless the decision names the one it read. */
export function decideShown(f: Factory, ref: PlayRef, d: GateDecision): ReturnType<typeof decideGate> {
  if (d.decision === "approved" && d.expectedArtifactHash === undefined) gateReview(f, ref, d.gate);
  return decideConfirmed(f, ref, d);
}

/**
 * `decideGate` for somebody who already said yes to their own reasons when gw showed them back (own-reason.ts), as the
 * popup and the board pass it on. The second yes itself is tested in own-reason.test.tsx.
 */
export const decideConfirmed: typeof decideGate = (f, ref, d) => decideRead(f, ref, { confirmed: [d.waiveGold, d.acceptUnverified, d.acceptFailed].flatMap((x) => (x === undefined ? [] : [x])), ...d });

/**
 * `decideGate` for somebody who read Gate A: an approval that names no review is of the one it has as the test left it,
 * unless one was shown before. That an unshown one approves nothing is tested in last-shown.test.ts.
 */
export const decideRead: typeof decideGate = (f, ref, d) => {
  if (d.gate === "A" && d.decision === "approved" && d.expectedArtifactHash === undefined && !existsSync(join(playDir(f, ref), ".greenware", "gate-preview", "A.json"))) gateReview(f, ref, "A");
  return decideGate(f, ref, d);
};

/** Runs a decision as a person who reads what it answers: a refusal that is a review has then been shown to them, as when gw has printed it. */
export function readBy<T>(decision: () => T): T {
  try {
    return decision();
  } catch (e) {
    refusalPrinted(e);
    throw e;
  }
}

/** Approve Gate A as a person does: read the gate as it is now, then say yes to exactly that. `said` is what they typed. */
export const approveShown = (f: Factory, ref: PlayRef, said: Partial<GateDecision> = {}) =>
  decideConfirmed(f, ref, { gate: "A", decision: "approved", expectedArtifactHash: reviewGate(f, ref, "A").hash, ...said });

/**
 * A decision whose gw was killed right after it was signed: the play still waits at its gate, with the decision on
 * record. The next run applies it (pick-up.ts). Returns the decision as given and as it stands then, without signatures.
 */
export async function cutShort(f: Factory, ref: PlayRef, decide: () => unknown) {
  const before = loadPlay(f, ref);
  const gate = before.stage === "gate_a" ? "A" : "B";
  const onRecord = () => ({ ...loadApproval(f, ref, gate)!, mac: undefined });
  decide();
  const given = onRecord();
  savePlay(f, before);
  const play = await advance(f, ref, { maxSteps: 0 });
  return { play, given, resumed: onRecord() };
}

/**
 * End a shell a test runs in a terminal, and close that terminal. Killing it alone isn't enough: with old terminals left
 * open, Bun 1.3.14 sometimes waits forever in a later spawnSync, and no test timeout ends that.
 */
export function endShell(p: { kill(signal: number): void; terminal?: { close(): void } }): void {
  p.kill(9);
  p.terminal?.close();
}

const atGateA = new Map<boolean, Promise<TempFactory>>();

/** A factory whose play acme/p-01 waits at Gate A. The stages run once per test file; each call copies the result. */
export async function factoryAtGateA(gold = true): Promise<TempFactory> {
  if (!atGateA.has(gold)) {
    const made = tempFactory({ gold });
    process.on("exit", made.cleanup);
    atGateA.set(gold, (async () => {
      const runner = new ScriptedRunner("lookalikes");
      const ref = createPlay(made.f, "acme", "lookalikes off the last 45 days of closed-won", { id: "p-01" });
      await advance(made.f, ref, { runner });
      acceptAllDefaults(made.f, ref);
      const play = await advance(made.f, ref, { runner });
      if (play.stage !== "gate_a") throw new Error(`the scripted play stopped at ${play.stage}`);
      return made;
    })());
  }
  const root = mkdtempSync(join(tmpdir(), "gw-test-"));
  cpSync((await atGateA.get(gold)!).f.root, root, { recursive: true });
  return { f: loadFactory(root), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/**
 * A fake `clay` binary for live-mode tests (point GW_CLAY_BIN at it). `cases` is the body of a bash
 * `case "$1 $2" in … esac` (e.g. `"audiences list") echo '{…}';;`); anything unmatched answers
 * `{"workspace":{"id":"<workspaceId>"}}`. Every call is appended to <root>/clay-calls.txt.
 */
export function fakeClayBin(root: string, cases: string, workspaceId = "ws_demo"): string {
  const { chmodSync, writeFileSync } = require("node:fs") as typeof import("node:fs");
  const bin = join(root, "fake-clay");
  writeFileSync(
    bin,
    `#!/usr/bin/env bash
${cases.includes("--version") ? "" : CLAY_VERSION_LINE}
echo "$*" >> "${root}/clay-calls.txt"
case "$1 $2" in
${cases}
  *) echo '{"workspace":{"id":"${workspaceId}"}}';;
esac
`,
  );
  chmodSync(bin, 0o755);
  return bin;
}

/** A fake Clay's answers for a workspace with nothing live in it: what `gw action` reads before a command that may start something. */
export const NOTHING_LIVE = `"workflows list"|"functions list"|"schedules list"|"signals list"|"workflows triggers") echo '{"data":[]}';;`;

/** What `run` does once a person at the terminal says yes to everything it asks. */
export function agreeing<T>(run: (agreed?: string) => T): T {
  try {
    return run();
  } catch (e) {
    if (!(e instanceof PersonNeeded)) throw e;
    return run(e.shown);
  }
}

/** A schema-valid workspace.json body (what gw writes), with `over` laid on top. Fixtures use this, never a hand-rolled shape. */
export function wsFacts(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    collectedAt: "2026-01-01T00:00:00.000Z",
    workspaceId: "ws_demo",
    recordCounts: {},
    audiences: {},
    fields: {},
    audiencesAvailable: true,
    findLeadsEnabled: null,
    workflowsCanWriteTableRows: false,
    planTier: null,
    ...over,
  };
}

/**
 * A ledger line that records a call's answer, not the write-ahead `started` line clayx appends before a call that
 * can change Clay (ORCHID-239), not a person's `resolved` line (ORCHID-450), and not a run's `metered` cost (ORCHID-740). Tests that count calls by their
 * arguments count these.
 */
export function callRecord(line: string): boolean {
  if (!line.trim()) return false;
  try {
    const phase = (JSON.parse(line) as { phase?: unknown }).phase;
    return phase !== "started" && phase !== "resolved" && phase !== "metered";
  } catch {
    return false;
  }
}

/** What the ledger says a play's own runs and seeds cost, and what Build's tests used, in one mode ("twin" unless given). */
export function metered(f: Factory, ref: PlayRef, mode = "twin") {
  const meter = readMeter(f, ref, mode);
  const play = loadPlay(f, ref);
  const { total, assumed } = creditsSpent(meter, play.spend, f.config.maxCreditsPerPlay);
  const { credits, pending } = buildTestSpend(meter, play);
  return {
    credits: total - assumed,
    runs: [...meter.runs.values()].filter((r) => r.kind && SETTLED_RUN.includes(r.status) && costOf(r.cost) > 0).map((r) => r.runId),
    buildTestCredits: credits,
    buildTestPending: pending,
  };
}

const pastGateA = new Map<string, Promise<TempFactory>>();

/** As factoryAtGateA, further on: acme/p-01 about to run Audit (`audit`), or waiting at Gate B (`gate_b`). */
export async function factoryAt(stage: "audit" | "gate_b"): Promise<TempFactory> {
  if (!pastGateA.has(stage)) {
    pastGateA.set(stage, (async () => {
      const made = stage === "audit" ? await factoryAtGateA() : await factoryAt("audit");
      process.on("exit", made.cleanup);
      const runner = new ScriptedRunner("lookalikes");
      const ref = { client: "acme", id: "p-01" };
      if (stage === "audit") decideConfirmed(made.f, ref, { gate: "A", decision: "approved", waiveGold: "The sample has no holdout data" });
      for (let i = 0; i < 6 && loadPlay(made.f, ref).stage !== stage; i++) await advance(made.f, ref, { runner, maxSteps: 1 });
      const play = loadPlay(made.f, ref);
      if (play.stage !== stage) throw new Error(`the scripted play stopped at ${play.stage}: ${play.statusMessage}`);
      return made;
    })());
  }
  const root = mkdtempSync(join(tmpdir(), "gw-test-"));
  cpSync((await pastGateA.get(stage)!).f.root, root, { recursive: true });
  return { f: loadFactory(root), cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** Takes acme/p-01 from Gate B through a new Build and a Verify whose accepted report says A3 failed, and a person's yes to go on with that: it is about to run Audit. */
export async function withA3Failed(f: Factory): Promise<PlayState> {
  const ref = { client: "acme", id: "p-01" };
  const scripted = new ScriptedRunner("lookalikes");
  decideConfirmed(f, ref, { gate: "B", decision: "rejected", to: "build", comment: "look for existing customers before the search as well" });
  const stopped = await advance(f, ref, { maxSteps: 2, runner: { name: "scripted+", runStage: async (ctx) => {
    const r = await scripted.runStage(ctx);
    if (ctx.stage !== "verify") return r;
    const path = join(ctx.dir, "verification.json");
    const report = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...report, verdicts: report.verdicts.map((v: { id: string }) => (v.id === "A3" ? { id: "A3", status: "failed", needsHuman: true, fix: "Say whether they may", evidence: "an existing customer came through on every row" } : v)) }));
    return r;
  } } });
  if (stopped.stage !== "verify" || stopped.status !== "manual") throw new Error(`Verify ended at ${stopped.stage} ${stopped.status}: ${stopped.statusMessage}`);
  acceptFindings(f, ref, { comment: "Go on, the customer list is being cleaned", by: "sam" });
  const play = loadPlay(f, ref);
  if (play.stage !== "audit") throw new Error(`the ruling led to ${play.stage}: ${play.statusMessage}`);
  return play;
}

/** Puts a step that a test's Build adds in the plan, with who gets what it sends: Build refuses one that may send and isn't there (ORCHID-772). */
export function planRow(dir: string, name: string, gets: string, type = "tool"): void {
  const file = join(dir, "plan.md");
  writeFileSync(file, readFileSync(file, "utf8").replace(/(\| Node \| Type \| Goes to \| Who gets it \|\n\|[-|]+\|\n)/, (head) => `${head}| ${name} | ${type} | — | ${gets} |\n`));
}

/** The ledger mark of a run that began before the client's first call: every line is its own (src/core/ledger-mark.ts). */
export const LEDGER_START = { bytes: 0, sha: new Bun.CryptoHasher("sha256").digest("hex") };

/** The build.json a play has once Build ran, for one that a test puts past Build by hand: neither Verify nor Audit goes on without it. */
export function builtPlay<T extends PlayRef>(f: Factory, play: T): T {
  const file = join(playDir(f, play), "build.json");
  if (!existsSync(file)) writeFileSync(file, JSON.stringify({ workflowId: "wf_made", workflowName: "Made by a test", triggerIds: ["trg_made"], nodes: [{ id: "wfn_made", name: "Made", nodeType: "code" }] }));
  return play;
}

/** A play a test puts at Gate B without running Audit: with a clean audit, and the record of it that Audit's pass leaves. */
export function auditedPlay(f: Factory, play: PlayState): PlayState {
  const dir = playDir(f, play);
  const made = { "audit.json": JSON.stringify({ verdict: "pass", findings: [] }), "audit.md": "# Audit\n" };
  for (const [name, text] of Object.entries(made)) if (!existsSync(join(dir, name))) writeFileSync(join(dir, name), text);
  builtPlay(f, play);
  return { ...play, auditedHashes: auditedHashes(f, play) };
}

/** A gate's lines as every screen draws them, each without the spaces that show where it stands. */
export const gateText: typeof gateReviewLines = (...given) => gateReviewLines(...given).map((l) => ({ ...l, text: l.text.trim() }));

/** Puts Gate A on record, with every file its approval holds for, for a play a test starts at Build or later. */
export function approvedAtGateA(f: Factory, ref: PlayRef): void {
  const at = (file: string) => join(playDir(f, ref), file);
  for (const file of gateArtifacts("workflow", "A", false)) if (!existsSync(at(file))) writeFileSync(at(file), file.endsWith(".json") ? "{}" : "As approved\n");
  writeSignedRecord(f, at("setup.json"), "setup.json", { appliedAt: "2026-12-03", mode: "twin", workspaceId: loadClient(f, ref.client).clayWorkspaceId ?? null, fields: {}, audiences: {}, records: {}, external: [] });
  mkdirSync(at("approvals"), { recursive: true });
  writeFileSync(approvalPath(f, ref, "A"), JSON.stringify(signRecord(f.root, { gate: "A", decision: "approved", by: "person", at: "2026-12-03", artifactHash: gateHash(f, ref, "A") })));
}
