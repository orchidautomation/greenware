/**
 * A signal Gate A approved (prereqs.json `signals`) is created by the engine, never an agent: once, paused, with exactly
 * the hashed config, read back and recorded as its to-do done, before Build runs (ORCHID-306, GitHub #158). Resuming,
 * updating, pausing and deleting it stay a person's. Every refusal below must leave Clay without a create.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { loadResources } from "../src/clay/resources.ts";
import { injectFault } from "../src/clay/twin-faults.ts";
import { runPersonAction } from "../src/core/actions.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { argsHash, createApprovedSignals, ENGINE_SIGNAL_BY, engineSignalLines, readSignalClaim, recreateSignal, signalClaimPath, SIGNAL_STOP } from "../src/core/engine-signals.ts";
import { clientDir, loadClient } from "../src/core/factory.ts";
import { writeJson } from "../src/core/fsutil.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { approvalPath, gateHash, loadApproval, reopenGate } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, playDir, readEvents, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { Prereqs } from "../src/core/schemas.ts";
import { loadSetup, personTodos, recordPersonTodoDone } from "../src/core/setup.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, callRecord, decideShown, fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(30_000);

let t: TempFactory;
const previousBin = process.env.GW_CLAY_BIN;
afterEach(() => {
  t?.cleanup();
  if (previousBin === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = previousBin;
});

async function atGate(id: string): Promise<PlayRef> {
  const ref = createPlay(t.f, "acme", "lookalikes", { id });
  const runner = new ScriptedRunner("engine-signal");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  return ref;
}

/** Every Clay call the ledger holds for this client, as "signals create" etc. */
function ledger(): Array<{ command: string; stage: string; exitCode: number; denied: unknown }> {
  const p = join(clientDir(t.f, "acme"), "ledger.jsonl");
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8").trim().split("\n").filter(Boolean).filter(callRecord).map((l) => JSON.parse(l)).map((e) => ({ command: (e.args as string[]).filter((a) => /^[a-z][a-z-]*$/.test(a)).slice(0, 2).join(" "), stage: e.stage, exitCode: e.exitCode, denied: e.denied }));
}
const sent = (command: string) => ledger().filter((e) => e.command === command && !e.denied);

/** A Build agent that must never run (the play stops before it). */
const noBuild: Runner = { name: "scripted", runStage: async () => { throw new Error("Build's agent ran"); } };
const buildAttempts = (ref: PlayRef) => loadPlay(t.f, ref).attempts.filter((a) => a.stage === "build");

test("approving Gate A has the engine create the signal paused, once, from the hashed config; Build then runs on its sig_ id", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("sig-happy");
  // Gate A shows exactly what approving pre-authorizes, and asks no --ack-todo for it.
  const lines = gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text.trim());
  const at = lines.lastIndexOf("Approving also has the engine create this signal paused, once, before Build (prereqs.json signals):");
  expect(at).toBeGreaterThan(-1);
  expect(lines[at + 1]).toBe('signal.news: News "[GREENWARE] sig-happy: funding news" watching [GREENWARE] sig-happy: qualified, weekly');
  expect(lines[at + 2]).toBe(`clay signals create --type News --name '[GREENWARE] sig-happy: funding news' --input '{"entityType":"ACCOUNT","segmentIds":["audience:[GREENWARE] sig-happy: qualified"]}' --schedule weekly`);
  expect(lines[at + 3]).toContain("Its price is unknown until it's created: read it in Clay, then decide whether to resume it");
  expect(lines[at + 3]).toContain("gw action acme/sig-happy --confirm -- signals resume <its td_ id>");
  expect(lines[at + 4]).toContain("one more Clay prompt (aar_…)");
  expect(lines.some((l) => l.includes("--ack-todo signal.news"))).toBe(false);
  expect(loadPlay(t.f, ref).statusMessage).toContain("approving also creates signal.news paused, once, before Build");
  expect(nextStep(t.f, loadPlay(t.f, ref)).command).not.toContain("--ack-todo");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", ackTodos: ["signal.news"] })).toThrow("isn't a pending to-do Build needs");

  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  // Approving alone creates nothing: the create waits for the engine, as Build starts.
  expect(sent("signals create")).toEqual([]);
  const after = await advance(t.f, ref, { runner: new ScriptedRunner("engine-signal"), maxSteps: 1 });
  expect(after.stage).toBe("verify");
  expect(buildAttempts(ref).map((a) => a.outcome)).toEqual(["success"]);

  const creates = sent("signals create");
  expect(creates).toHaveLength(1);
  expect(creates[0]).toMatchObject({ stage: "build", exitCode: 0 });
  // The engine reads it back, and never resumes, updates, pauses or deletes it.
  expect(sent("signals get")).toHaveLength(1);
  for (const verb of ["resume", "update", "pause", "delete"]) expect(ledger().filter((e) => e.command === `signals ${verb}`)).toEqual([]);

  const todo = loadSetup(t.f, ref)!.external.find((x) => x.key === "signal.news")!;
  expect(todo).toMatchObject({ status: "done", doneBy: ENGINE_SIGNAL_BY });
  expect(todo.value).toMatch(/^sig_twin\d+$/);
  const claim = readSignalClaim(t.f, ref, "signal.news")!;
  expect(claim).toMatchObject({ sent: true, signalId: todo.value });
  const listed = clayx(["signals", "get", claim.triggerId!], { factory: t.f, client: loadClient(t.f, "acme"), stage: "human", mode: "twin" });
  expect(listed.json).toMatchObject({ runStatus: "Paused", name: "[GREENWARE] sig-happy: funding news", signal: { id: todo.value, type: "News" } });
  // The audience it watches is the one Gate A created for this play, resolved from the signed setup.json.
  expect((listed.json as { signal: { inputs: { segmentIds: string[] } } }).signal.inputs.segmentIds).toEqual([loadSetup(t.f, ref)!.audiences["[GREENWARE] sig-happy: qualified"]!]);
  // It is this play's, so the person's `gw action … signals resume <td_>` needs no --acknowledge-unowned.
  expect(loadResources(t.f, loadClient(t.f, "acme")).find((r) => r.kind === "signal")).toMatchObject({ id: claim.triggerId, play: "acme/sig-happy" });
  expect(readEvents(t.f, ref).some((e) => (e.data as { engineSignal?: { runStatus?: string } }).engineSignal?.runStatus === "Paused")).toBe(true);

  // Once recorded, nothing creates it again: not a retry, not a direct call.
  expect(createApprovedSignals(t.f, ref)).toBeNull();
  savePlay(t.f, { ...loadPlay(t.f, ref), stage: "build", status: "ready" });
  await advance(t.f, ref, { runner: new ScriptedRunner("engine-signal"), maxSteps: 1 });
  expect(sent("signals create")).toHaveLength(1);
}, 120_000);

test("no create without a current Gate A approval: the play stops before Build, and clayx refuses the engine's create", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("sig-unapproved");
  savePlay(t.f, { ...loadPlay(t.f, ref), stage: "build", status: "ready" });
  const stopped = await advance(t.f, ref, { runner: noBuild, maxSteps: 1 });
  expect(stopped.status).toBe("blocked");
  expect(sent("signals create")).toEqual([]);
  // Even called directly, with the exact config and a fresh claim, the guard refuses it without an approval.
  const r = engineCreate(ref, approvedArgs("sig-unapproved", "audseg_q"));
  expect(r.exitCode).toBe(77);
  expect(r.stderr).toContain("signal_create_denied");
  expect(sent("signals create")).toEqual([]);
});

test("a prereqs.json edited after approval voids it: the edited signal is never created", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("sig-edited");
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  const p = join(playDir(t.f, ref), "prereqs.json");
  const prereqs = JSON.parse(readFileSync(p, "utf8"));
  prereqs.signals[0].schedule = "daily";
  writeFileSync(p, JSON.stringify(prereqs));
  const stopped = await advance(t.f, ref, { runner: noBuild, maxSteps: 1 });
  expect(stopped).toMatchObject({ stage: "build", status: "blocked" });
  expect(buildAttempts(ref)).toEqual([]);
  expect(sent("signals create")).toEqual([]);
});

test("the engine allowance takes only the approved create: other arguments, --activate and every other signal verb are refused", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("sig-args");
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  savePlay(t.f, { ...loadPlay(t.f, ref), stage: "build" });
  const q = loadSetup(t.f, ref)!.audiences["[GREENWARE] sig-args: qualified"]!;
  const good = approvedArgs("sig-args", q);
  const refused = (args: string[]) => {
    const r = engineCreate(ref, args, good);
    expect(r.exitCode).toBe(77);
    expect(r.stderr).toContain("signal_create_denied");
  };
  refused([...good, "--activate"]);
  refused(good.map((a) => (a === "weekly" ? "daily" : a)));
  refused(good.map((a) => (a.startsWith("{") ? JSON.stringify({ entityType: "ACCOUNT", segmentIds: ["ALL"] }) : a)));
  refused(good.map((a) => (a.startsWith("[GREENWARE]") ? "[GREENWARE] something else" : a)));
  for (const verb of ["resume", "update", "pause", "delete"]) refused(["signals", verb, "td_twin1"]);
  refused(["signals", "create", "--help"]);
  expect(sent("signals create")).toEqual([]);
  // An agent at Build (no engine allowance) is still refused every signal write, the approved create included.
  for (const args of [good, ["signals", "resume", "td_twin1"], ["signals", "update", "td_twin1", "--name", "x"], ["signals", "delete", "td_twin1"]]) {
    const r = clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage: "build", play: ref, mode: "twin" });
    expect(r.exitCode).toBe(77);
    expect(r.stderr).toContain("stage_permission_denied");
  }
  expect(sent("signals create")).toEqual([]);
  // The exact approved create, once: then the same claim can't send a second.
  const nonce = freshClaim(ref, good);
  expect(clayx(good, engineOptions(ref, nonce)).exitCode).toBe(0);
  const again = clayx(good, engineOptions(ref, nonce));
  expect(again.exitCode).toBe(77);
  expect(again.stderr).toContain("a signal is created once");
  expect(sent("signals create")).toHaveLength(1);
});

test("a second create for the same play and to-do is never sent: an unconfirmed earlier create stops the play instead", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("sig-twice");
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  // A create that timed out after Clay made it: the claim stays, unconfirmed.
  injectFault(t.f.root, { command: "signals create", kind: "timeout", commit: true });
  let stopped = await advance(t.f, ref, { runner: noBuild, maxSteps: 1 });
  expect(stopped).toMatchObject({ stage: "build", status: "blocked" });
  expect(stopped.statusMessage).toStartWith(SIGNAL_STOP);
  expect(stopped.statusMessage).toContain("may have reached Clay, so it isn't sent again");
  expect(stopped.statusMessage).toContain("gw todo done acme/sig-twice signal.news");
  expect(buildAttempts(ref)).toEqual([]);
  // Retrying never resends it.
  resetForRetry(t.f, ref);
  stopped = await advance(t.f, ref, { runner: noBuild, maxSteps: 1 });
  expect(stopped.statusMessage).toContain("was never confirmed, so it isn't sent again");
  expect(ledger().filter((e) => e.command === "signals create")).toHaveLength(1);
  expect(nextStep(t.f, stopped)).toMatchObject({ action: "record_todo", command: 'gw todo done acme/sig-twice signal.news --value "<its sig_ id>"' });
  // Nor does approving a new plan, and Gate A says so.
  replanned(ref);
  expect(gateA(ref)).toContain("An earlier create of it may have reached Clay and was never confirmed, so approving doesn't send it again");
});

test("Clay holding the create for approval stops the play with the aar_ id; the create isn't sent again", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("sig-held");
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  injectFault(t.f.root, { command: "signals create", kind: "approval_required" });
  const stopped = await advance(t.f, ref, { runner: noBuild, maxSteps: 1 });
  expect(stopped).toMatchObject({ stage: "build", status: "blocked" });
  expect(stopped.statusMessage).toMatch(/Clay is holding the create of signal\.news for approval \(aar_[A-Za-z0-9]+\): approve it in Clay/);
  expect(readSignalClaim(t.f, ref, "signal.news")).toMatchObject({ sent: true });
  expect(loadSetup(t.f, ref)!.external.find((x) => x.key === "signal.news")).toMatchObject({ status: "pending" });
});

/** A play at Build in live mode against a fake clay, with an engine-signed Gate A approval and setup.json. */
async function liveAtBuild(id: string, cases: string): Promise<PlayRef> {
  const ref = await atGate(id);
  t.f.config.clay = "live";
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, cases);
  const prereqs = Prereqs.parse(JSON.parse(readFileSync(join(playDir(t.f, ref), "prereqs.json"), "utf8")));
  writeJson(join(playDir(t.f, ref), "setup.json"), signRecord(t.f.root, {
    appliedAt: "2026-12-03", mode: "live", workspaceId: "ws_demo", fields: {}, audiences: { [`[GREENWARE] ${id}: qualified`]: "audseg_q" }, records: {},
    external: prereqs.external.map((x) => ({ ...x, status: "pending", value: null })),
  }));
  writeJson(approvalPath(t.f, ref, "A"), signRecord(t.f.root, { gate: "A", decision: "approved", by: "person", at: "2026-12-03", artifactHash: gateHash(t.f, ref, "A") }));
  savePlay(t.f, { ...loadPlay(t.f, ref), stage: "build", status: "ready" });
  return ref;
}
const calls = () => (existsSync(join(t.f.root, "clay-calls.txt")) ? readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").trim().split("\n") : []);

test("a create Clay answers as not Paused stops the play with the pause command; Build never runs and nothing is recorded", async () => {
  t = tempFactory({ gold: true });
  const ref = await liveAtBuild("sig-active", `"signals create") echo '{"id":"td_live","runStatus":"Active","signal":{"id":"sig_live","type":"News"}}';;`);
  const stopped = await advance(t.f, ref, { runner: noBuild, maxSteps: 1 });
  expect(stopped).toMatchObject({ stage: "build", status: "blocked" });
  expect(stopped.statusMessage).toBe(`${SIGNAL_STOP}Clay created signal.news as td_live but didn't confirm it is paused (runStatus Active). Pause it now: gw action acme/sig-active --confirm -- signals pause td_live. Then record it with gw todo done acme/sig-active signal.news --value "<its sig_ id>", then gw retry acme/sig-active. Build won't run until it is recorded`);
  expect(buildAttempts(ref)).toEqual([]);
  expect(loadSetup(t.f, ref)!.external.find((x) => x.key === "signal.news")).toMatchObject({ status: "pending", value: null });
  expect(calls().filter((c) => c.startsWith("signals create"))).toHaveLength(1);
  expect(calls().some((c) => /^signals (resume|update|pause|delete)/.test(c))).toBe(false);
  // A retry doesn't create another.
  resetForRetry(t.f, ref);
  await advance(t.f, ref, { runner: noBuild, maxSteps: 1 });
  expect(calls().filter((c) => c.startsWith("signals create"))).toHaveLength(1);
});

test("a signal that reads back as not Paused stops the play; once a person pauses it, a retry records it without creating again", async () => {
  t = tempFactory({ gold: true });
  const created = `"signals create") echo '{"id":"td_live","runStatus":"Paused","signal":{"id":"sig_live","type":"News"}}';;`;
  const get = (status: string) => `"signals get") echo '{"id":"td_live","name":"[GREENWARE] sig-readback: funding news","runStatus":"${status}","signal":{"id":"sig_live","type":"News"}}';;`;
  const ref = await liveAtBuild("sig-readback", `${created}\n${get("Active")}`);
  const stopped = await advance(t.f, ref, { runner: noBuild, maxSteps: 1 });
  expect(stopped).toMatchObject({ stage: "build", status: "blocked" });
  expect(stopped.statusMessage).toBe(`${SIGNAL_STOP}signal.news (td_live) reads back as Active, not Paused. Pause it now: gw action acme/sig-readback --confirm -- signals pause td_live; gw retry acme/sig-readback reads it again`);
  expect(buildAttempts(ref)).toEqual([]);
  expect(loadSetup(t.f, ref)!.external.find((x) => x.key === "signal.news")?.status).toBe("pending");
  expect(nextStep(t.f, stopped)).toMatchObject({ action: "retry", command: "gw retry acme/sig-readback", needsHuman: true });

  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `${created}\n${get("Paused")}`);
  resetForRetry(t.f, ref);
  const ran: string[] = [];
  const build: Runner = { name: "scripted", runStage: async (ctx) => { ran.push(ctx.stage); return { ok: false, error: "stop here" }; } };
  await advance(t.f, ref, { runner: build, maxSteps: 1 });
  expect(ran).toEqual(["build"]);
  expect(loadSetup(t.f, ref)!.external.find((x) => x.key === "signal.news")).toMatchObject({ status: "done", value: "sig_live", doneBy: ENGINE_SIGNAL_BY });
  expect(calls().filter((c) => c.startsWith("signals create"))).toHaveLength(1);
  expect(calls().some((c) => /^signals (resume|update|pause|delete)/.test(c))).toBe(false);
});

test("a standing --approve can't approve a plan that has the engine create a signal", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("sig-standing");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", approveReplan: true, comment: "Plan limit: cap 25 -> 10" })).toThrow(
    "--approve can't apply: prereqs.json has the engine create a signal (signal.news), paused, which needs your explicit approval",
  );
  expect(loadApproval(t.f, ref, "A")).toBeNull();
});

test("prereqs.json signals hold only a paused create on this play's own audiences, tied to a person's to-do", () => {
  const base = {
    audiences: [{ entityType: "companies", name: "[GREENWARE] Q", description: "d", filter: "field:[GREENWARE] F=x" }],
    fields: [{ entityType: "companies", name: "[GREENWARE] F", dataType: "text", purpose: "p" }],
    external: [{ key: "signal.news", what: "Create the News signal", neededBy: "build" }],
  };
  const signal = { key: "signal.news", type: "News", name: "[GREENWARE] News", input: { entityType: "ACCOUNT", segmentIds: ["audience:[GREENWARE] Q"] } };
  const issues = (s: Record<string, unknown>, over: Record<string, unknown> = {}) => {
    const r = Prereqs.safeParse({ ...base, ...over, signals: [{ ...signal, ...s }] });
    return r.success ? [] : r.error.issues.map((i) => i.message);
  };
  expect(issues({})).toEqual([]);
  expect(issues({ input: { entityType: "ACCOUNT", segmentIds: ["audseg_existing1"] } })).toEqual([]);
  expect(issues({ activate: true }).join()).toContain("activate");
  expect(issues({ runStatus: "Active" }).length).toBeGreaterThan(0);
  expect(issues({ key: "signal.other" }).join()).toContain('must be the key of the "external" to-do');
  expect(issues({}, { external: [{ key: "signal.news", what: "x", neededBy: "gate_a" }] }).join()).toContain("use neededBy build");
  expect(issues({ input: { entityType: "ACCOUNT", segmentIds: ["ALL"] } }).join()).toContain("never ALL");
  expect(issues({ input: { tableId: "t_1", viewId: "v_1", entityType: "ACCOUNT", segmentIds: ["audience:[GREENWARE] Q"] } }).join()).toContain("never a table");
  expect(issues({ input: { entityType: "ACCOUNT", segmentIds: ["audience:[GREENWARE] Q"], extra: { audienceIds: ["audseg_x"] } } }).join()).toContain("top-level input.segmentIds");
  expect(issues({ input: { entityType: "CONTACT", segmentIds: ["audience:[GREENWARE] Q"] } }).join()).toContain("holds companies");
  expect(issues({ input: { entityType: "ACCOUNT", segmentIds: ["audience:[GREENWARE] Missing"] } }).join()).toContain("names no audience");
  expect(issues({ name: "News" }).join()).toContain("[GREENWARE]");
  expect(issues({ name: "[GREENWARE] News\n  clay signals create --type News --name safe" }).join()).toContain("one line");
  expect(issues({ type: "Weather" }).length).toBeGreaterThan(0);
});

test("only the engine module issues an engine signal create, and no Greenware code resumes, updates or deletes a signal (only a person's gw retire pauses one)", () => {
  const files = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(dir, e.name)) : e.name.endsWith(".ts") ? [join(dir, e.name)] : []));
  const src = join(import.meta.dir, "..", "src");
  // src/clay classifies these verbs (to refuse them) and the twin models them; nothing there sends one on its own.
  for (const file of files(src).filter((x) => !x.includes(`${join("src", "clay")}`) || x.endsWith("clayx.ts"))) {
    const text = readFileSync(file, "utf8");
    const rel = file.slice(src.length + 1);
    if (/engineSignalCreate:\s*\{/.test(text)) expect(rel).toBe("core/engine-signals.ts");
    // A signal verb that changes a live signal, as an argument list a call could send.
    const verbs = rel === "core/actions.ts" ? "resume|update|delete" : "resume|update|pause|delete"; // gw retire's person-run cleanup pauses a play's signals
    expect({ rel, hits: text.match(new RegExp(`\\["signals",\\s*"(${verbs})"`, "g")) ?? [] }).toEqual({ rel, hits: [] });
  }
});

// --- helpers for driving the guard directly ---

function approvedArgs(id: string, audienceId: string): string[] {
  return ["signals", "create", "--type", "News", "--name", `[GREENWARE] ${id}: funding news`, "--input", JSON.stringify({ entityType: "ACCOUNT", segmentIds: [audienceId] }), "--schedule", "weekly"];
}

function freshClaim(ref: PlayRef, args: string[]): string {
  const nonce = `n-${Math.random().toString(36).slice(2)}`;
  const p = signalClaimPath(t.f, ref, "signal.news");
  require("node:fs").mkdirSync(join(t.f.root, ".greenware", "signal-creates"), { recursive: true });
  writeFileSync(p, JSON.stringify({ play: `${ref.client}/${ref.id}`, key: "signal.news", mode: t.f.config.clay, workspace: "ws_demo", argsHash: argsHash(args), nonce, sent: false, at: "2026-12-03" }));
  return nonce;
}

function engineOptions(ref: PlayRef, nonce: string) {
  return { factory: t.f, client: loadClient(t.f, "acme"), stage: "build" as const, play: ref, mode: t.f.config.clay, engineSignalCreate: { key: "signal.news", nonce } };
}

/** The engine's create, with a fresh claim for `claimFor` (the approved args by default), sent with `args`. */
function engineCreate(ref: PlayRef, args: string[], claimFor = args) {
  return clayx(args, engineOptions(ref, freshClaim(ref, claimFor)));
}


// ---------------------------------------------------------------------------------------------------------------------
// A replan: what is on file for a signal answers the config it was made with, and no other

type Config = Record<string, any>;
const external = (ref: PlayRef) => loadSetup(t.f, ref)!.external.find((x) => x.key === "signal.news")!;
const gateA = (ref: PlayRef) => gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text.trim()).join("\n");
const approve = (ref: PlayRef) => decideGate(t.f, ref, { gate: "A", decision: "approved" });
const build = (ref: PlayRef) => advance(t.f, ref, { runner: new ScriptedRunner("engine-signal"), maxSteps: 1 });

/** Gate A approved, and the engine's signal created and recorded. */
async function created(id: string): Promise<PlayRef> {
  const ref = await atGate(id);
  approve(ref);
  await build(ref);
  expect(external(ref)).toMatchObject({ status: "done", doneBy: ENGINE_SIGNAL_BY });
  return ref;
}

/** Back at Gate A with the signal's plan entry (and to-do) changed. */
function replanned(ref: PlayRef, change: (signal: Config, todo: Config) => void = () => {}): void {
  savePlay(t.f, { ...loadPlay(t.f, ref), status: "stopped" });
  reopenGate(t.f, ref, { gate: "A", comment: "Watch something else instead", by: "dana" });
  const p = join(playDir(t.f, ref), "prereqs.json");
  const prereqs = JSON.parse(readFileSync(p, "utf8"));
  change(prereqs.signals[0], prereqs.external.find((x: Config) => x.key === "signal.news"));
  writeFileSync(p, JSON.stringify(prereqs));
  savePlay(t.f, { ...loadPlay(t.f, ref), stage: "gate_a", status: "gate" });
}

const CHANGES: Record<string, (s: Config) => void> = {
  type: (s) => { s.type = "JobPost"; },
  name: (s) => { s.name = `${s.name} (EU)`; },
  input: (s) => { s.input = { ...s.input, keywords: ["layoffs"] }; },
  schedule: (s) => { s.schedule = "daily"; },
  filter: (s) => { s.filter = { type: "GroupOp", combinationMode: "And", items: [] }; },
};
for (const [field, change] of Object.entries(CHANGES)) {
  test(`a replan that changes the signal's ${field} never inherits the old one: Gate A shows both and is refused until the person settles it`, async () => {
    t = tempFactory({ gold: true });
    const ref = await created("sig-change");
    const { value } = external(ref);
    const { triggerId } = readSignalClaim(t.f, ref, "signal.news")!;
    replanned(ref, change);

    const shown = gateA(ref);
    expect(shown).not.toContain("(already created)");
    expect(shown).toContain("(CHANGED since its signal was made)");
    expect(shown).toContain(`was: clay signals create --type News --name '[GREENWARE] sig-change: funding news' --input '{"entityType":"ACCOUNT","segmentIds":["audience:[GREENWARE] sig-change: qualified"]}' --schedule weekly`);
    expect(shown.split("\n").find((l) => l.startsWith("now: "))).not.toBe(shown.split("\n").find((l) => l.startsWith("was: "))!.replace("was:", "now:"));
    expect(shown).toContain(`The old signal (${value}, trigger ${triggerId}) is still in Clay, unchanged`);
    const keep = `gw todo done acme/sig-change signal.news --value "${value}"`;
    expect(shown).toContain(keep);
    expect(nextStep(t.f, loadPlay(t.f, ref))).toMatchObject({ action: "record_todo", command: keep });

    expect(() => approve(ref)).toThrow(keep);
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
    expect(sent("signals create")).toHaveLength(1);
  });
}

test("a changed signal is settled in the same Gate A visit: deleting the old one has the new one created, once", async () => {
  t = tempFactory({ gold: true });
  const ref = await created("sig-replace");
  const old = readSignalClaim(t.f, ref, "signal.news")!;
  replanned(ref, CHANGES.type!);
  expect(() => approve(ref)).toThrow(`gw action acme/sig-replace --confirm -- signals delete ${old.triggerId}`);
  expect(runPersonAction(t.f, ref, ["signals", "delete", old.triggerId!], true).exitCode).toBe(0);
  approve(ref);
  expect(external(ref)).toMatchObject({ status: "pending", value: null });
  expect((await build(ref)).stage).toBe("verify");
  expect(sent("signals create")).toHaveLength(2);
  const now = readSignalClaim(t.f, ref, "signal.news")!;
  expect(external(ref)).toMatchObject({ status: "done", value: now.signalId!, doneBy: ENGINE_SIGNAL_BY });
  expect(now.triggerId).not.toBe(old.triggerId);
  expect(clayx(["signals", "get", now.triggerId!], { factory: t.f, client: loadClient(t.f, "acme"), stage: "human", mode: "twin" }).json).toMatchObject({ signal: { type: "JobPost" } });
});

test("or the person keeps the old one for the new plan: their word is recorded, and nothing is created", async () => {
  t = tempFactory({ gold: true });
  const ref = await created("sig-keep");
  const { value } = external(ref);
  replanned(ref, CHANGES.schedule!);
  recordPersonTodoDone(t.f, ref, "signal.news", { value, by: "dana" });
  // The plan says daily; the one they kept runs weekly, and that is the one shown.
  const { triggerId } = readSignalClaim(t.f, ref, "signal.news")!;
  const kept = new RegExp(`signal\\.news: ${value}, trigger ${triggerId}, made with clay signals create --type News .* --schedule weekly, watching audseg_\\S+ \\(\\[GREENWARE\\] sig-keep: qualified\\)`);
  const shown = gateA(ref);
  expect(shown).not.toContain("(already created)");
  expect(shown).toContain(", daily (not created: you kept another signal for it)");
  expect(shown).toMatch(kept);
  approve(ref);
  expect(external(ref)).toMatchObject({ status: "done", value, doneBy: "dana" });
  const prompts: Record<string, string> = {};
  const scripted = new ScriptedRunner("engine-signal");
  const runner: Runner = { name: "scripted", runStage: (ctx) => ((prompts[ctx.stage] = ctx.prompt), scripted.runStage(ctx)) };
  await advance(t.f, ref, { runner, maxSteps: 30 });
  for (const stage of ["build", "verify", "audit"]) expect([stage, prompts[stage]]).toEqual([stage, expect.stringMatching(kept)]);
  expect(engineSignalLines(t.f, ref).join()).toMatch(kept);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
  decideShown(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true, acceptUnverified: "Simulated Clay has too few records", ackTodos: personTodos(t.f, ref).filter((x) => !x.done).map((x) => x.key) });
  await advance(t.f, ref, { runner, maxSteps: 30 });
  expect(prompts.document).toMatch(kept);
  expect(readFileSync(join(playDir(t.f, ref), "ops.md"), "utf8")).toMatch(kept);
  expect(sent("signals create")).toHaveLength(1);
  // It was their word on that plan. The next change asks again.
  savePlay(t.f, { ...loadPlay(t.f, ref), stage: "gate_b", status: "gate" });
  rmSync(join(playDir(t.f, ref), "published.json"), { force: true });
  replanned(ref, CHANGES.type!);
  expect(() => approve(ref)).toThrow("you already have a signal in Clay for signal.news");
});

test("an unchanged signal is confirmed again through its claim after a replan, with one create in all, however its to-do is worded", async () => {
  t = tempFactory({ gold: true });
  const ref = await created("sig-same");
  const { value } = external(ref);
  replanned(ref, (_, todo) => { todo.what = "The funding-news signal the workflow listens to"; });
  expect(gateA(ref)).toContain("(already created)");
  expect(gateA(ref)).not.toContain("clay signals create");
  approve(ref);
  // What the engine made isn't taken from the old record: it is read in Clay again.
  expect(external(ref)).toMatchObject({ status: "pending", value: null });
  expect((await build(ref)).stage).toBe("verify");
  expect(external(ref)).toMatchObject({ status: "done", value, doneBy: ENGINE_SIGNAL_BY });
  expect(sent("signals create")).toHaveLength(1);
});

/** Gate A approved, with a sig_ id the person made and recorded by hand before Build ran. */
async function byHand(id: string): Promise<{ ref: PlayRef; value: string; trigger: string }> {
  const ref = await atGate(id);
  approve(ref);
  const audience = loadSetup(t.f, ref)!.audiences[`[GREENWARE] ${id}: qualified`]!;
  const made = clayx(["signals", "create", "--type", "News", "--name", "Mine", "--input", JSON.stringify({ entityType: "ACCOUNT", segmentIds: [audience] })], { factory: t.f, client: loadClient(t.f, "acme"), play: ref, stage: "human", mode: "twin", personConfirmed: true }).json as { id: string; signal: { id: string } };
  recordPersonTodoDone(t.f, ref, "signal.news", { value: made.signal.id, by: "dana" });
  await build(ref);
  return { ref, value: made.signal.id, trigger: made.id };
}

test("a sig_ id a person recorded survives an unchanged replan; a changed config asks, and names the trigger it found in Clay", async () => {
  t = tempFactory({ gold: true });
  const { ref, value, trigger } = await byHand("sig-hand");
  replanned(ref);
  approve(ref);
  expect(external(ref)).toMatchObject({ status: "done", value, doneBy: "dana" });
  await build(ref);
  replanned(ref, CHANGES.schedule!);
  expect(gateA(ref)).toContain("(CHANGED since its signal was made)");
  expect(() => approve(ref)).toThrow(`signals delete ${trigger}`);
  // Only theirs: the engine never made one beside it.
  expect(sent("signals create")).toHaveLength(1);
});

test("a damaged setup.json never leads to a second signal: Gate A refuses, and without a copy the person names theirs first", async () => {
  t = tempFactory({ gold: true });
  const { ref, value } = await byHand("sig-cut");
  replanned(ref);
  const p = join(playDir(t.f, ref), "setup.json");
  const whole = readFileSync(p, "utf8");
  for (const left of ["{}", "null", JSON.stringify({ ...JSON.parse(whole), external: [] }), whole.slice(0, 300)]) {
    writeFileSync(p, left);
    expect(() => approve(ref)).toThrow(/nothing was approved, because acme\/sig-cut is damaged .*which signals acme\/sig-cut already has in Clay/);
  }
  expect(() => createApprovedSignals(t.f, savePlay(t.f, { ...loadPlay(t.f, ref), stage: "build", status: "ready" }))).toThrow("isn't valid JSON");
  expect(sent("signals create")).toHaveLength(1);
  savePlay(t.f, { ...loadPlay(t.f, ref), stage: "gate_a", status: "gate" });

  // The documented steps: the file out of the way, approve without running on, name the signal, then run.
  rmSync(p);
  approve(ref);
  expect(external(ref)).toMatchObject({ status: "pending" });
  recordPersonTodoDone(t.f, ref, "signal.news", { value, by: "dana" });
  await build(ref);
  expect(external(ref)).toMatchObject({ status: "done", value });
  expect(sent("signals create")).toHaveLength(1);
});

test("an older setup.json doesn't say what a recorded id was for: Gate A says so and asks, and doesn't create a second signal", async () => {
  t = tempFactory({ gold: true });
  const { ref, value } = await byHand("sig-old");
  const { external: todos, ...rest } = loadSetup(t.f, ref)!;
  writeSignedRecord(t.f, join(playDir(t.f, ref), "setup.json"), "setup.json", { ...rest, external: todos.map(({ asks: _, ...x }) => x) });
  // On the plan it was recorded under, it stands.
  expect(personTodos(t.f, ref).find((x) => x.key === "signal.news")!.done).toBe(true);
  replanned(ref);
  expect(gateA(ref)).toContain("was: nothing on file says which config its signal was made with");
  expect(() => approve(ref)).toThrow("nothing on file says which config it was made with");
  expect(sent("signals create")).toHaveLength(1);
  recordPersonTodoDone(t.f, ref, "signal.news", { value, by: "dana" });
  approve(ref);
  expect(external(ref)).toMatchObject({ status: "done", value });
});

test("a signal watching an audience that was made again in Clay counts as changed; Clay not answering approves nothing", async () => {
  t = tempFactory({ gold: true });
  const { ref } = await byHand("sig-aud");
  const { audiences, ...rest } = loadSetup(t.f, ref)!;
  writeSignedRecord(t.f, join(playDir(t.f, ref), "setup.json"), "setup.json", { ...rest, audiences: Object.fromEntries(Object.keys(audiences).map((k) => [k, "audseg_gone"])) });
  replanned(ref);
  expect(() => approve(ref)).toThrow("the plan has changed its config or the audience it watches since");
  injectFault(t.f.root, { command: "signals list", kind: "error", exitCode: 4, code: "rate_limited", message: "slow down" });
  expect(() => approve(ref)).toThrow("Nothing was approved");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
});

test("after Gate A too, a recorded signal is done only for the config it was made with", async () => {
  t = tempFactory({ gold: true });
  const ref = await created("sig-after");
  const done = () => personTodos(t.f, ref).find((x) => x.key === "signal.news")!.done;
  expect(done()).toBe(true);
  const p = join(playDir(t.f, ref), "prereqs.json");
  const prereqs = JSON.parse(readFileSync(p, "utf8"));
  prereqs.signals[0].schedule = "daily";
  writeFileSync(p, JSON.stringify(prereqs));
  expect(done()).toBe(false);
});

test("a replan that renames the signal's to-do doesn't leave the old signal unsaid beside the new create", async () => {
  t = tempFactory({ gold: true });
  const ref = await created("sig-renamed");
  const { triggerId } = readSignalClaim(t.f, ref, "signal.news")!;
  expect(gateA(ref)).not.toContain("is not in this plan");
  replanned(ref, (signal, todo) => { signal.key = todo.key = "signal.funding"; });
  expect(gateA(ref)).toContain(`An earlier plan's signal for signal.news (sig_twin2, trigger ${triggerId}) is not in this plan.`);
  expect(gateA(ref)).toContain("the engine create this signal paused");
  // A claim cut short breaks no view.
  writeFileSync(signalClaimPath(t.f, ref, "signal.funding"), "{");
  expect(gateA(ref)).toContain("was never confirmed, so approving doesn't send it again");
});

/** Clay deletes a signal the person asked it to. */
const drop = (ref: PlayRef, trigger: string) => expect(runPersonAction(t.f, ref, ["signals", "delete", trigger], true).exitCode).toBe(0);
/** The audience the signal watches, made again in Clay under another id. */
const newAudience = (ref: PlayRef, id: string) => {
  const { audiences, ...rest } = loadSetup(t.f, ref)!;
  writeSignedRecord(t.f, join(playDir(t.f, ref), "setup.json"), "setup.json", { ...rest, audiences: Object.fromEntries(Object.keys(audiences).map((k) => [k, id])), external: rest.external.map((x) => (x.kept?.plan ? { ...x, kept: { ...x.kept, plan: [id] } } : x)) });
};

test("keeping a signal whose audience has another id now settles Gate A, until that id changes again", async () => {
  t = tempFactory({ gold: true });
  const { ref, value } = await byHand("sig-moved");
  newAudience(ref, "audseg_gone");
  replanned(ref);
  const keep = `gw todo done acme/sig-moved signal.news --value "${value}"`;
  expect(() => approve(ref)).toThrow(keep);
  recordPersonTodoDone(t.f, ref, "signal.news", { value, by: "dana" });
  expect(gateA(ref)).toContain("watching audseg_gone");
  approve(ref);
  expect(external(ref)).toMatchObject({ status: "done", value, kept: { watches: ["audseg_gone"], plan: [expect.stringMatching(/^audseg_/)] } });
  // The same plan again is still settled by their word; one more audience made again isn't.
  replanned(ref);
  approve(ref);
  newAudience(ref, "audseg_other");
  replanned(ref);
  expect(() => approve(ref)).toThrow(keep);
  recordPersonTodoDone(t.f, ref, "signal.news", { value, by: "dana" });
  approve(ref);
  expect(sent("signals create")).toHaveLength(1);
});

test("a signal deleted in Clay under an unchanged plan is created again on the person's one command, at Gate A or where Build stopped", async () => {
  t = tempFactory({ gold: true });
  const ref = await created("sig-deleted");
  const claim = () => readSignalClaim(t.f, ref, "signal.news")!;
  const again = "gw todo recreate acme/sig-deleted signal.news";
  replanned(ref);
  expect(() => recreateSignal(t.f, ref, "signal.news", "dana")).toThrow("is still in Clay, so it isn't created again");
  // A password typed where the signal's key goes is never printed back.
  expect(() => recreateSignal(t.f, ref, "password: hunter2-Zk9", "dana")).toThrow("has no signal … in its plan. Its signals: signal.news");
  injectFault(t.f.root, { command: "signals get", kind: "error", exitCode: 4, code: "rate_limited", message: "slow down" });
  expect(() => recreateSignal(t.f, ref, "signal.news", "dana")).toThrow("Clay couldn't say whether");
  const first = claim().triggerId!;
  drop(ref, first);
  expect(() => approve(ref)).toThrow(again);
  expect(recreateSignal(t.f, ref, "signal.news", "dana").gone).toContain(first);
  approve(ref);
  expect((await build(ref)).stage).toBe("verify");
  expect(claim().triggerId).not.toBe(first);
  expect(sent("signals create")).toHaveLength(2);

  // Deleted once Gate A is approved: Build stops before its agent, whether or not the to-do is recorded, and a retry alone changes nothing.
  for (const recorded of [false, true]) {
    if (!recorded) {
      replanned(ref);
      approve(ref);
    }
    const old = claim().triggerId!;
    drop(ref, old);
    savePlay(t.f, { ...loadPlay(t.f, ref), stage: "build", status: "ready" });
    for (const _ of [1, 2]) {
      const stopped = await advance(t.f, ref, { runner: noBuild });
      expect(stopped).toMatchObject({ stage: "build", status: "blocked" });
      expect(stopped.statusMessage).toContain(again);
      expect(nextStep(t.f, stopped)).toMatchObject({ command: again, needsHuman: true });
      resetForRetry(t.f, ref);
    }
    recreateSignal(t.f, ref, "signal.news", "dana");
    expect((await build(ref)).stage).toBe("verify");
    expect(claim().triggerId).not.toBe(old);
  }
  expect(sent("signals create")).toHaveLength(4);
  expect(() => recreateSignal(t.f, ref, "signal.news", "dana")).toThrow("what was built listens to the old signal");
  // Refused with the way on, and that way works.
  const at = loadPlay(t.f, ref);
  expect(at.stage).toBe("verify");
  expect(() => recreateSignal(t.f, ref, "signal.news", "dana")).toThrow('gw stop acme/sig-deleted --comment "the signal signal.news was deleted in Clay" && gw retry acme/sig-deleted --from build.');
  savePlay(t.f, { ...at, stage: "audit", status: "manual" });
  expect(() => recreateSignal(t.f, ref, "signal.news", "dana")).toThrow("Send it back first: gw retry acme/sig-deleted --from build.");
  drop(ref, claim().triggerId!);
  resetForRetry(t.f, ref, "build");
  expect((await advance(t.f, ref, { runner: noBuild })).statusMessage).toContain(again);
  recreateSignal(t.f, ref, "signal.news", "dana");
});

test("every signal the plan doesn't listen to is listed at Gate A, the person's own included, until Clay says it is gone", async () => {
  t = tempFactory({ gold: true });
  const ref = await created("sig-left");
  const engine = readSignalClaim(t.f, ref, "signal.news")!;
  // They record one of their own in the place of the engine's.
  const audience = Object.values(loadSetup(t.f, ref)!.audiences)[0]!;
  const mine = clayx(["signals", "create", "--type", "News", "--name", "Mine", "--input", JSON.stringify({ entityType: "ACCOUNT", segmentIds: [audience] })], { factory: t.f, client: loadClient(t.f, "acme"), play: ref, stage: "human", mode: "twin", personConfirmed: true }).json as { id: string; signal: { id: string } };
  recordPersonTodoDone(t.f, ref, "signal.news", { value: mine.signal.id, by: "dana" });
  replanned(ref);
  expect(gateA(ref)).toContain(`Another signal for signal.news (${engine.signalId}, trigger ${engine.triggerId}) was made or recorded for this play, and the workflow doesn't listen to it.`);
  approve(ref);
  // The to-do is renamed: theirs is as much a leftover as the engine's, and stays listed after that plan is approved.
  replanned(ref, (signal, todo) => { signal.key = todo.key = "signal.funding"; });
  for (const _ of [1, 2]) {
    expect(gateA(ref)).toContain(`An earlier plan's signal for signal.news (${engine.signalId}, trigger ${engine.triggerId}) is not in this plan.`);
    expect(gateA(ref)).toContain(`An earlier plan's signal for signal.news (${mine.signal.id}) is not in this plan.`);
    approve(ref);
    replanned(ref);
  }
  drop(ref, mine.id);
  approve(ref);
  replanned(ref);
  expect(gateA(ref)).not.toContain(mine.signal.id);
});

test("an older record without a signal id names the command that clears it, and it does", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("sig-empty");
  approve(ref);
  const { external: todos, ...rest } = loadSetup(t.f, ref)!;
  writeSignedRecord(t.f, join(playDir(t.f, ref), "setup.json"), "setup.json", { ...rest, external: todos.map((x) => (x.key === "signal.news" ? { ...x, status: "done", value: null, doneBy: "dana" } : x)) });
  replanned(ref);
  const again = "gw todo recreate acme/sig-empty signal.news";
  expect(gateA(ref)).toContain(again);
  expect(nextStep(t.f, loadPlay(t.f, ref)).command).toBe(again);
  expect(() => approve(ref)).toThrow(again);
  expect(recreateSignal(t.f, ref, "signal.news", "dana")).toEqual({ key: "signal.news", gone: null });
  approve(ref);
  expect((await build(ref)).stage).toBe("verify");
  // With one of the plan's name in Clay, it isn't made twice.
  const { external: now, ...more } = loadSetup(t.f, ref)!;
  const { signalId } = readSignalClaim(t.f, ref, "signal.news")!;
  rmSync(signalClaimPath(t.f, ref, "signal.news"));
  writeSignedRecord(t.f, join(playDir(t.f, ref), "setup.json"), "setup.json", { ...more, external: now.map(({ asks: _, ...x }) => (x.key === "signal.news" ? { ...x, value: null } : x)) });
  replanned(ref);
  expect(() => recreateSignal(t.f, ref, "signal.news", "dana")).toThrow(`gw todo done acme/sig-empty signal.news --value "${signalId}"`);
  expect(sent("signals create")).toHaveLength(1);
});

test("gw todo recreate on the command line: refused inside a stage; where Build stopped on the signal, it carries the play on", async () => {
  t = tempFactory({ gold: true });
  const ref = await created("sig-cli");
  const claim = readSignalClaim(t.f, ref, "signal.news")!;
  replanned(ref);
  approve(ref);
  drop(ref, claim.triggerId!);
  await advance(t.f, ref, { runner: noBuild });
  const run = (extra: Record<string, string>, ...args: string[]) => {
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "cli", "main.ts"), ...args], { env: { ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_SCENARIO: "engine-signal", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", USER: "dana", ...extra } });
    return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
  };
  expect(run({ GW_STAGE: "build", GW_PLAY: "acme/sig-cli" }, "todo", "recreate", "acme/sig-cli", "signal.news").out).toContain("requires a person at the terminal, outside a play stage");
  expect(readSignalClaim(t.f, ref, "signal.news")).toEqual(claim);
  expect(run({}, "todo", "recreate", "acme/sig-cli", "signal.nope")).toMatchObject({ code: 1, out: expect.stringContaining("Its signals: signal.news.") });
  const ok = run({}, "todo", "recreate", "acme/sig-cli", "signal.news");
  expect(ok.out).toContain(`✓ signal.news will be created again, paused: Clay no longer has ${claim.signalId}, trigger ${claim.triggerId}`);
  expect(external(ref)).toMatchObject({ status: "done", doneBy: ENGINE_SIGNAL_BY });
  expect(loadPlay(t.f, ref).stage).not.toBe("build");
});
