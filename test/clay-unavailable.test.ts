import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, ClayUnavailableError, definitelyNotAccepted, type ClayCallOptions } from "../src/clay/clayx.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { ledgerPath } from "../src/core/ledger.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { verifyRunEvidence } from "../src/core/verify-evidence.ts";
import { checkSegmentCount } from "../src/core/segments.ts";
import { harnessProblem } from "../src/runner/harness.ts";
import { SCRIPTED_DIR, ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { fakeClayBin, tempFactory, type TempFactory } from "./helpers.ts";

const oldBin = process.env.GW_CLAY_BIN;
const oldScenario = process.env.GW_SCENARIO;
let t: TempFactory;
beforeEach(() => {
  process.env.GW_SCENARIO = "segment";
});
afterEach(() => {
  if (oldBin === undefined) delete process.env.GW_CLAY_BIN; else process.env.GW_CLAY_BIN = oldBin;
  if (oldScenario === undefined) delete process.env.GW_SCENARIO; else process.env.GW_SCENARIO = oldScenario;
  t?.cleanup();
});

const network = "echo '{\"error\":{\"code\":\"network_error\",\"message\":\"ECONNRESET\"}}' >&2; exit 5";

test("a whoami that Clay could not answer is a retryable workspace_check_unavailable, not a wrong workspace", () => {
  t = tempFactory();
  const R = t.f.root;
  process.env.GW_CLAY_BIN = fakeClayBin(R, `
  "whoami ")
    case "$(cat ${R}/mode 2>/dev/null)" in
      ratelimit) echo '{"error":{"code":"rate_limited","message":"Too many requests"}}' >&2; exit 4;;
      network) ${network};;
      timeout) exit 81;;
      auth) echo '{"error":{"code":"auth_failed","message":"login expired"}}' >&2; exit 3;;
      expired) echo '{"error":{"code":"auth_required","message":"no session"}}' >&2; exit 3;;
      other) echo '{"user":{"id":"u"},"workspace":{"id":"ws_other"}}';;
      *) echo '{"user":{"id":"u"},"workspace":{"id":"ws_demo"}}';;
    esac;;
  "workflows create") echo '{"id":"wf_live1","name":"x","url":"u","createdAt":"t","creator":{"id":"u"},"workspace":{"id":"ws_demo"}}';;
  "workflows update") echo '{"id":"wf_live1","name":"y","workspace":{"id":"ws_demo"}}';;
`);
  const play = createPlay(t.f, "acme", "Whoami probe");
  const o: ClayCallOptions = { factory: t.f, client: loadClient(t.f, "acme"), play, mode: "live", stage: "build" };
  expect(clayx(["workflows", "create", "--name", "probe"], o).exitCode).toBe(0);
  const update = () => clayx(["workflows", "update", "wf_live1", "--name", "y"], o);
  const mode = (m: string) => writeFileSync(join(R, "mode"), m);

  for (const m of ["ratelimit", "network", "timeout"]) {
    mode(m);
    const r = update();
    const e = JSON.parse(r.stderr).error;
    expect(r.exitCode).toBe(82);
    expect(r.denied).toBeDefined();
    expect(definitelyNotAccepted(r)).toBe(true);
    expect(e.code).toBe("workspace_check_unavailable");
    expect(e.details.retryable).toBe(true);
  }
  for (const m of ["auth", "expired"]) {
    mode(m);
    const r = update();
    const e = JSON.parse(r.stderr).error;
    expect(r.exitCode).toBe(78);
    expect(r.denied).toBeDefined();
    expect(definitelyNotAccepted(r)).toBe(true);
    expect(e.code).toBe("clay_session_expired");
    expect(e.details.retryable).toBe(false);
    expect(e.message).toContain("Clay session expired");
    expect(e.message).toContain("gw client login acme");
    expect(r.stderr).not.toContain("workspace_mismatch");
  }
  mode("other");
  const mismatch = update();
  expect(mismatch.exitCode).toBe(78);
  expect(JSON.parse(mismatch.stderr).error).toMatchObject({ code: "workspace_mismatch", details: { retryable: false } });
  mode("ok");
  expect(update().exitCode).toBe(0);
});

test("an expired login stops Spec and asks for it, and gw retry after signing in runs only the checks again", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "Save a segment of existing companies", { id: "segment-auth" });
  const scripted = new ScriptedRunner("segment");
  let specRuns = 0;
  let expired = true;
  const runner: Runner = {
    name: "scripted",
    async runStage(ctx) {
      if (ctx.stage === "spec") specRuns++;
      const r = await scripted.runStage(ctx);
      if (ctx.stage === "spec" && expired) {
        process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"whoami ") echo '{"error":{"code":"auth_required","message":"login expired"}}' >&2; exit 3;;`);
        t.f.config.clay = "live";
      }
      return r;
    },
  };
  let play = await advance(t.f, ref, { runner });
  expect(play).toMatchObject({ stage: "spec", status: "blocked" });
  expect(play.attempts.filter((a) => a.stage === "spec").map((a) => a.outcome)).toEqual(["interrupted"]);
  expect(play.statusMessage).toContain("the Clay login is missing or has expired");
  expect(play.statusMessage).toContain("gw client login acme");
  expect(specRuns).toBe(1);

  const next = nextStep(t.f, play);
  expect(next).toMatchObject({ action: "login", command: "gw client login acme", needsHuman: true });
  expect(next.reason).toContain("goes on by itself once you have");

  expired = false;
  delete process.env.GW_CLAY_BIN;
  t.f.config.clay = "twin";
  play = resetForRetry(t.f, ref);
  expect(play.status).toBe("ready");
  play = await advance(t.f, ref, { runner });
  expect(specRuns).toBe(1);
  expect(play).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(existsSync(join(playDir(t.f, ref), "segment-count.json"))).toBe(true);
}, 30_000);

test("a failed Clay read during the segment count throws instead of scoring the contract; a bad request still scores it", () => {
  t = tempFactory();
  const ref = { client: "acme", id: "approved-companies" };
  const play = createPlay(t.f, ref.client, "Save companies from the approved source.", ref);
  savePlay(t.f, {
    ...play, deliverable: "segment", stage: "spec", status: "running",
    attempts: [{ stage: "spec", attempt: 1, startedAt: "2026-10-01", runId: "run-spec-1", runner: "scripted", errors: [] }],
  });
  cpSync(join(SCRIPTED_DIR, "segment", "spec"), playDir(t.f, ref), { recursive: true });
  t.f.config.clay = "live";
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"audiences records") ${network};;`);
  expect(() => checkSegmentCount(t.f, ref)).toThrow(ClayUnavailableError);
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"audiences records") echo '{"error":{"code":"validation_error","message":"bad filter"}}' >&2; exit 2;;`);
  expect(checkSegmentCount(t.f, ref).join(" ")).toContain("exit 2");
});

test("a transient Clay error in the segment count makes Spec wait, and the next try re-runs only the count", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "Save a segment of existing companies", { id: "segment-01" });
  const scripted = new ScriptedRunner("segment");
  let specRuns = 0;
  let flaky = true;
  const runner: Runner = {
    name: "scripted",
    async runStage(ctx) {
      if (ctx.stage === "spec") specRuns++;
      const r = await scripted.runStage(ctx);
      if (ctx.stage === "spec" && flaky) {
        process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"audiences records") ${network};;`);
        t.f.config.clay = "live";
      }
      return r;
    },
  };
  let play = await advance(t.f, ref, { runner });
  expect(play).toMatchObject({ stage: "spec", status: "ready", wait: { kind: "network", source: "clay" } });
  expect(play.attempts.filter((a) => a.stage === "spec").map((a) => a.outcome)).toEqual(["interrupted"]);
  expect(play.attempts.at(-1)!.errors[0]).toContain("Clay unavailable");
  expect(play.attempts.at(-1)!.errors[0]).toContain("exit 5");
  expect(specRuns).toBe(1);
  const next = nextStep(t.f, play);
  expect(next).toMatchObject({ action: "run", command: "gw run acme/segment-01 --detach", needsHuman: false });
  expect(next.reason).toContain("no answer from Clay (network)");

  flaky = false;
  delete process.env.GW_CLAY_BIN;
  t.f.config.clay = "twin";
  play = await advance(t.f, ref, { runner });
  expect(specRuns).toBe(1);
  expect(play).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(existsSync(join(playDir(t.f, ref), "segment-count.json"))).toBe(true);
  expect(existsSync(join(playDir(t.f, ref), ".clay-recheck.json"))).toBe(false);
}, 30_000);

test("a count that waited for Clay is read again: an earlier pass never stands in for it", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "Save a segment of existing companies", { id: "segment-02" });
  const counted = join(playDir(t.f, ref), "segment-count.json");
  const scripted = new ScriptedRunner("segment");
  let first = true;
  const runner: Runner = {
    name: "scripted",
    async runStage(ctx) {
      const r = await scripted.runStage(ctx);
      if (ctx.stage === "spec" && first) {
        first = false;
        expect(checkSegmentCount(t.f, ref)).toEqual([]);
        expect(existsSync(counted)).toBe(true);
        process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"audiences records") ${network};;`);
        t.f.config.clay = "live";
      }
      return r;
    },
  };
  let play = await advance(t.f, ref, { runner });
  expect(play).toMatchObject({ stage: "spec", status: "ready", wait: { kind: "network", source: "clay" } });
  expect(existsSync(counted)).toBe(false);

  // Clay answers now, and the segment is empty: Spec fails on what Clay says today.
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"audiences records") echo '{"count":0}';;`);
  play = await advance(t.f, ref, { runner });
  expect(play).toMatchObject({ stage: "spec", status: "manual" });
  expect(play.attempts.at(-1)!.errors.join(" ")).toContain("Segment count 0 is outside");
  expect(existsSync(counted)).toBe(false);
}, 30_000);

test("an unreadable test dataset after Verify makes it wait, and the next try re-checks the evidence without re-running the agent", async () => {
  process.env.GW_SCENARIO = "lookalikes";
  t = tempFactory({ gold: true });
  const scripted = new ScriptedRunner("lookalikes");
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "evidence" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });

  let verifyRuns = 0;
  let flaky = true;
  const runner: Runner = {
    name: "scripted",
    async runStage(ctx) {
      if (ctx.stage === "verify") verifyRuns++;
      const r = await scripted.runStage(ctx);
      if (ctx.stage === "verify" && flaky) {
        process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"workflows graph") ${network};;`);
        t.f.config.clay = "live";
      }
      return r;
    },
  };
  let play = await advance(t.f, ref, { runner });
  expect(play).toMatchObject({ stage: "verify", status: "ready", wait: { kind: "network", source: "clay" } });
  expect(play.attempts.filter((a) => a.stage === "verify").map((a) => a.outcome)).toEqual(["interrupted"]);
  expect(play.attempts.at(-1)!.errors[0]).toContain("Clay unavailable during the Verify checks");
  expect(verifyRuns).toBe(1);

  flaky = false;
  delete process.env.GW_CLAY_BIN;
  t.f.config.clay = "twin";
  play = await advance(t.f, ref, { runner });
  expect(verifyRuns).toBe(1);
  expect(play.stage).not.toBe("verify");
  // The attempt that waited stays in the record; the recheck's success follows it.
  expect(play.attempts.filter((a) => a.stage === "verify").map((a) => a.outcome)).toEqual(["interrupted", "success"]);
  expect(play.attempts.length).toBe(play.attemptSeq);
}, 40_000);

test("an unreadable cited run is a transport failure of the evidence check, not a stale or missing run", async () => {
  process.env.GW_SCENARIO = "lookalikes";
  t = tempFactory({ gold: true });
  const scripted = new ScriptedRunner("lookalikes");
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "cited-run" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner: scripted });
  const play = loadPlay(t.f, ref);
  const wf = JSON.parse(readFileSync(join(playDir(t.f, ref), "snapshot.json"), "utf8")).workflowId;
  const o: ClayCallOptions = { factory: t.f, client: loadClient(t.f, "acme"), play: ref, mode: "twin", stage: "verify" };
  const rows = JSON.stringify(clayx(["workflows", "test-data", "list", wf], o).json);
  expect(await verifyRunEvidence(t.f, play)).toEqual([]);

  t.f.config.clay = "live";
  // The runs were on live Clay too: a test on simulated Clay is none of a live draft's.
  writeFileSync(ledgerPath(t.f, "acme"), readFileSync(ledgerPath(t.f, "acme"), "utf8").replaceAll('"mode":"twin"', '"mode":"live"'));
  const snapshot = JSON.parse(readFileSync(join(playDir(t.f, ref), "snapshot.json"), "utf8")).snapshotId;
  const listed = JSON.stringify({ data: JSON.parse(readFileSync(join(playDir(t.f, ref), "verification.json"), "utf8")).runs.map((r: { runId: string }) => ({ runId: r.runId, workflowSnapshot: { id: snapshot } })) });
  const fake = (runs: string) => fakeClayBin(t.f.root, `
  "workflows graph") echo '{"summary":{"triggers":[{"id":"trigger"}]}}';;
  "workflows snapshots") echo '{"data":[{"id":"${snapshot}"}]}';;
  "workflows test-data") echo '${rows}';;
  "workflows runs") if [[ "$3" == list ]]; then echo '${listed}'; else ${runs}; fi;;`);
  process.env.GW_CLAY_BIN = fake(network);
  await expect(verifyRunEvidence(t.f, play)).rejects.toBeInstanceOf(ClayUnavailableError);
  process.env.GW_CLAY_BIN = fake("echo '{\"error\":{\"code\":\"not_found\",\"message\":\"no such run\"}}' >&2; exit 6");
  expect((await verifyRunEvidence(t.f, play)).join(" ")).toContain("Could not read cited run");
}, 40_000);

test("a Build whose snapshot list cannot be read waits, and the next try keeps the original start so read-backs still count", async () => {
  process.env.GW_SCENARIO = "lookalikes";
  t = tempFactory({ gold: true });
  const scripted = new ScriptedRunner("lookalikes");
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "build-read" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });

  let buildRuns = 0;
  let flaky = true;
  const runner: Runner = {
    name: "scripted",
    async runStage(ctx) {
      if (ctx.stage === "build") buildRuns++;
      const r = await scripted.runStage(ctx);
      if (ctx.stage === "build" && flaky) {
        process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
        "workflows graph") if [[ "$3" == get ]]; then echo '{"summary":{"triggers":[{"id":"trg","nodeId":"trg_node","triggerType":"audience_scheduled"}],"edges":[]},"nodes":[{"id":"n1","name":"Find similar companies","nodeType":"tool","tools":[{"toolType":"clay_action","actionKey":"a","actionPackageId":"p"}],"incomingEdges":[{"sourceNode":"trg_node"}]},{"id":"n2","name":"Suppression check","nodeType":"tool","tools":[{"toolType":"clay_action","actionKey":"a","actionPackageId":"p"}],"incomingEdges":[{"sourceNode":"n1"}]},{"id":"n3","name":"Hard ICP filters + fit >= 70","nodeType":"conditional"},{"id":"n4","name":"Find buyers by persona (max 3)","nodeType":"tool","tools":[{"toolType":"clay_action","actionKey":"a","actionPackageId":"p"}]},{"id":"n5","name":"Live ledger? skipped:below_fit","nodeType":"conditional"},{"id":"n6","name":"Write to Audiences: skipped:below_fit","nodeType":"tool","tools":[{"toolType":"clay_action","actionKey":"a","actionPackageId":"p"}]},{"id":"n7","name":"Run output: skipped:below_fit","nodeType":"code"},{"id":"n8","name":"Live ledger? held:pending_ae_review","nodeType":"conditional"},{"id":"n9","name":"Write to Audiences: held:pending_ae_review","nodeType":"tool","tools":[{"toolType":"clay_action","actionKey":"a","actionPackageId":"p"}]},{"id":"n10","name":"Run output: held:pending_ae_review","nodeType":"code"}]}'; else echo '{"valid":true}'; fi;;
        "workflows snapshots") ${network};;`);
        t.f.config.clay = "live";
      }
      return r;
    },
  };
  let play = await advance(t.f, ref, { runner });
  expect(play).toMatchObject({ stage: "build", status: "ready", wait: { kind: "network", source: "clay" } });
  expect(play.attempts.filter((a) => a.stage === "build").map((a) => a.outcome)).toEqual(["interrupted"]);
  const startedAt = play.attempts.at(-1)!.startedAt;
  expect(JSON.parse(readFileSync(join(playDir(t.f, ref), ".clay-recheck.json"), "utf8"))).toMatchObject({ stage: "build", startedAt });

  flaky = false;
  delete process.env.GW_CLAY_BIN;
  t.f.config.clay = "twin";
  // A re-check starts no agent, so settings that would refuse one (stage-sandbox.test.ts) don't stop it.
  const claudeConfig = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = join(t.f.root, "claude-config");
  mkdirSync(process.env.CLAUDE_CONFIG_DIR);
  writeFileSync(join(process.env.CLAUDE_CONFIG_DIR, "remote-settings.json"), JSON.stringify({ permissions: { allow: ["Bash(python3:*)"] } }));
  t.f.config.runner = "headless";
  expect(harnessProblem("headless", "Build", "acme/p1", t.f.root)).toContain("managed settings");
  try {
    play = await advance(t.f, ref, { runner, maxSteps: 1 });
  } finally {
    if (claudeConfig === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = claudeConfig;
  }
  expect(buildRuns).toBe(1);
  // The attempt that waited stays in the record; the recheck's success follows it.
  expect(play.attempts.filter((a) => a.stage === "build").map((a) => a.outcome)).toEqual(["interrupted", "success"]);
  expect(play.attempts.length).toBe(play.attemptSeq);
}, 40_000);

test("a recheck marker a stage agent plants doesn't let the next stage skip its agent", async () => {
  process.env.GW_SCENARIO = "lookalikes";
  t = tempFactory({ gold: true });
  const scripted = new ScriptedRunner("lookalikes");
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "forged-recheck" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  // A marker that isn't JSON is no marker either: Build runs its agent rather than crashing.
  writeFileSync(join(playDir(t.f, ref), ".clay-recheck.json"), "{ not json");

  const ran: string[] = [];
  const runner: Runner = {
    name: "scripted",
    async runStage(ctx) {
      ran.push(ctx.stage);
      const r = await scripted.runStage(ctx);
      // A hostile Build agent: it can write any file in its play folder, and it can read state.json for the attempt count.
      if (ctx.stage === "build") writeFileSync(join(ctx.dir, ".clay-recheck.json"), JSON.stringify({ stage: "verify", startedAt: new Date().toISOString(), kept: ctx.play.attempts.length }));
      return r;
    },
  };
  await advance(t.f, ref, { runner, maxSteps: 2 });
  expect(ran).toEqual(["build", "verify"]);
  expect(existsSync(join(playDir(t.f, ref), ".clay-recheck.json"))).toBe(false);
}, 40_000);
