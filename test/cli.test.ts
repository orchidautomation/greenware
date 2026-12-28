import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { userInfo } from "node:os";
import catalog from "../src/clay/commands.json" with { type: "json" };
import { advance } from "../src/core/engine.ts";
import { loadFactory } from "../src/core/factory.ts";
import { loadPlay, parseRef, playDir, savePlay, setStatus } from "../src/core/play.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { fakeClayBin, tempFactory, callRecord, metered } from "./helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
let root = "";
afterEach(() => root && rmSync(root, { recursive: true, force: true }));

function gw(...args: string[]) {
  return gwEnv({}, ...args);
}

function gwEnv(env: Record<string, string>, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], {
    env: { ...process.env, GW_HOME: root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", ...env },
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

/** A twin factory with client acme and a play acme/p-01 waiting at Clarify. */
function twinPlay(): string {
  root = mkdtempSync(join(tmpdir(), "gw-cli-"));
  expect(gw("init", "--runner=scripted", "--clay=twin").code).toBe(0);
  expect(gw("client", "add", "acme", "--workspace-id", "ws_demo").code).toBe(0);
  expect(gw("idea", "acme", "lookalikes off last 45 days of closed-won", "--id", "p-01").code).toBe(0);
  return "acme/p-01";
}

/** stderr is one `gw: …` line with no stack trace, a usage error adds `next:`, and every text error ends with `docs:`. */
function oneLine(err: string): string {
  const lines = err.trim().split("\n");
  expect(lines.at(-1)).toStartWith("docs: https://docs.greenware.sh/reference/troubleshooting");
  const body = lines.slice(0, -1);
  if (body.length === 2) expect(body[1]).toStartWith("next: gw ");
  expect(body.length).toBeLessThanOrEqual(2);
  expect(body[0]).toStartWith("gw: ");
  expect(err).not.toContain("    at ");
  return body[0]!;
}

test("gw end to end in twin mode: init → client → idea → answer → approve", () => {
  root = mkdtempSync(join(tmpdir(), "gw-cli-"));
  expect(gw("init", "--runner", "scripted", "--clay", "twin").code).toBe(0);
  expect(gw("client", "add", "acme", "--workspace-id", "ws_demo").code).toBe(0);

  const idea = gw("idea", "acme", "lookalikes off last 45 days of closed-won", "--id", "lookalikes-01");
  expect(idea.code).toBe(0);
  expect(idea.out).toContain("acme/lookalikes-01  Clarify · waiting_human");
  expect(idea.out).toContain("gw answer acme/lookalikes-01");

  const status = gw("status");
  expect(status.out).toContain("PLAY");
  expect(status.out).toMatch(/acme\/lookalikes-01\s+✓\?·+\s+waiting on you/);

  const answered = gw("answer", "acme/lookalikes-01", "--defaults");
  expect(answered.code).toBe(0);
  expect(answered.out).toContain("is at Gate A");

  const clay = Bun.spawnSync(["bun", MAIN, "clay", "workflows", "create"], {
    env: { ...process.env, GW_HOME: root, GW_CLAY: "twin", GW_PLAY: "acme/lookalikes-01", GW_STAGE: "plan" },
  });
  expect(clay.exitCode).toBe(77);
  expect(JSON.parse(clay.stderr.toString()).error.code).toBe("untrusted_stage");

  // The scripted Build and Verify call `gw clay` in-process everywhere else (fixtures/scripted/gw-clay.ts); this one pass
  // goes through the factory's real `gw` shim and a separate process, with the engine's real stage proof.
  const viaShim = { GW_FIXTURE_CLAY: "process" };
  gw("show", "acme/lookalikes-01");
  const approved = gwEnv(viaShim, "approve", "acme/lookalikes-01", "--gate", "A", "--waive-gold", "Going ahead without past results");
  expect(approved.code).toBe(0);
  expect(approved.out).toContain("is at Gate B"); // Build → Verify → Audit ran on the twin

  // The shim refuses a stage call whose proof the engine didn't sign.
  const shim = join(root, ".greenware", "bin", "gw");
  const forged = Bun.spawnSync([shim, "clay", "workflows", "list"], {
    env: { ...process.env, GW_HOME: root, GW_CLAY: "twin", GW_PLAY: "acme/lookalikes-01", GW_STAGE: "verify", GW_STAGE_PROOF: "0".repeat(64) },
  });
  expect(forged.exitCode).toBe(77);
  expect(JSON.parse(forged.stderr.toString()).error.code).toBe("untrusted_stage");

  // Nobody was shown this review yet: the first yes shows it, and the command it prints approves it.
  const unseen = gwEnv(viaShim, "approve", "acme/lookalikes-01", "--gate", "B", "--accept-unverified", "Accepted without confirmation on real records: A2", "--ack-no-standards");
  expect(unseen.code).toBe(1);
  expect(unseen.err).toContain("nothing was approved, because you haven't been shown this review yet.");
  const expect_ = /--expect ([0-9a-f]{64})/.exec(unseen.err)![1]!;
  const published = gwEnv(viaShim, "approve", "acme/lookalikes-01", "--gate", "B", "--expect", expect_, "--accept-unverified", "Accepted without confirmation on real records: A2", "--ack-no-standards");
  expect(published.code).toBe(0);
  expect(published.out).toContain("done");
}, 60_000);

test("gw clay-read accepts read commands and refuses writes by classification", () => {
  const ref = twinPlay();
  const read = gw("clay-read", ref, "--", "whoami");
  expect(read.code).toBe(0);
  const write = gw("clay-read", ref, "--", "workflows", "create", "workflow", "--name", "not allowed");
  expect(write.code).toBe(77);
  expect(JSON.parse(write.err).error.message).toContain("gw clay-read only allows Clay commands classified as read");
});

test("gw clay-read refuses --output and -o flags so callers cannot write files outside the factory (ORCHID-606)", () => {
  const ref = twinPlay();
  const out = join(root, "escaped.json");
  for (const args of [
    ["whoami", "--output", out],
    ["whoami", "-o", out],
    ["whoami", `--output=${out}`],
    ["whoami", `-o${out}`],
  ]) {
    const r = gw("clay-read", ref, "--", ...args);
    expect(r.code).toBe(77);
    const body = JSON.parse(r.err) as { error: { code: string; message: string } };
    expect(body.error.code).toBe("output_flag_refused");
    expect(body.error.message).toContain("--output / -o");
    expect(existsSync(out)).toBe(false);
  }
});

test("gw show notes unreferenced build and evidence files without failing the play", () => {
  const ref = twinPlay();
  const dir = join(root, "plays", "acme", "p-01");
  mkdirSync(join(dir, "build"), { recursive: true });
  mkdirSync(join(dir, "evidence"), { recursive: true });
  writeFileSync(join(dir, "build", "n10-exits-customer.json"), "{}\n");
  writeFileSync(join(dir, "build", "n11-referenced.json"), "{}\n");
  writeFileSync(join(dir, "evidence", "orphan.txt"), "unused\n");
  // A play artifact that names the file: it is working evidence, so the note must leave it out.
  writeFileSync(join(dir, "build-index.md"), "Build evidence: build/n11-referenced.json\n");
  const shown = gw("show", ref);
  expect(shown.code).toBe(0);
  expect(shown.out).toContain("note: unreferenced files in build/ or evidence/");
  expect(shown.out).toContain("build/n10-exits-customer.json");
  expect(shown.out).toContain("evidence/orphan.txt");
  expect(shown.out).not.toContain("n11-referenced.json");
  expect(shown.out).not.toContain("error: unreferenced");
});

test("gw doctor --fix removes agents.mcpStages after preserving factory.yaml", () => {
  root = mkdtempSync(join(tmpdir(), "gw-cli-"));
  gw("init", "--runner=scripted", "--clay=twin");
  const factoryFile = join(root, "factory.yaml");
  const original = readFileSync(factoryFile, "utf8").replace("agents:\n", "agents:\n  mcpStages:\n    - research\n");
  writeFileSync(factoryFile, original);
  const claudeConfig = join(root, "claude-config");
  mkdirSync(claudeConfig, { recursive: true });
  writeFileSync(join(claudeConfig, ".claude.json"), "{}\n");
  const bin = fakeClayBin(root, `"--version ") echo '${catalog.version}';;`);
  const result = Bun.spawnSync(["bun", MAIN, "doctor", "--fix"], {
    env: { ...process.env, GW_HOME: root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_CLAY_BIN: bin, CLAUDE_CONFIG_DIR: claudeConfig },
  });
  expect(readFileSync(factoryFile, "utf8")).not.toContain("mcpStages");
  expect(readFileSync(`${factoryFile}.greenware-backup`, "utf8")).toBe(original);
  expect(result.stdout.toString()).toContain("Removed retired agents.mcpStages");
});

test("gw doctor prints exact forget commands for play-scoped precedent without removing it", () => {
  twinPlay();
  const path = join(root, "clients", "acme", "answers.jsonl");
  writeFileSync(path, `${JSON.stringify({ key: "seed.closed_won", answer: "Won accounts", source: "workspace", evidence: "play", play: "acme/p-01", at: "2026-11-28T00:00:00Z" })}\n`);
  const result = gw("doctor");
  expect(result.out).toContain("gw client precedent acme --forget seed.closed_won");
  expect(readFileSync(path, "utf8")).toContain("seed.closed_won");
});

test("gw Gate A requires both representations and applies a DSL/AST pair in twin mode", () => {
  const ref = twinPlay();
  expect(gw("answer", ref, "--defaults").out).toContain("is at Gate A");
  const dir = join(root, "plays", "acme", "p-01");
  const pre = join(dir, "prereqs.json");
  writeFileSync(join(dir, "plan.md"), readFileSync(join(dir, "plan.md"), "utf8").replace(/^\| output \|.*\n/m, ""));
  const a = { entityType: "companies", name: "[GREENWARE] Won cut", description: "One won deal", query: 'count from companies where country = "United States"' };
  const filter = { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "country", dataPath: ["account_entity_field_values", "field", "country"], operator: "Equal", value: "United States", entityType: "ACCOUNT" }] };
  for (const invalid of [a, { ...a, filter, query: undefined }]) {
    writeFileSync(pre, JSON.stringify({ audiences: [invalid] }));
    const blocked = gw("approve", ref, "--gate", "A", "--waive-gold", "Going ahead without past results");
    expect(blocked.code).not.toBe(0);
    expect(oneLine(blocked.err)).toContain("prereqs.json");
    expect(existsSync(join(dir, "approvals", "A.json"))).toBe(false);
  }
  writeFileSync(pre, JSON.stringify({ triggers: [{ name: "closed-won", need: "sweep", type: "audience_scheduled", recordOrigin: "record" }], risks: [], audiences: [{ ...a, filter }] }));
  gw("show", ref);
  expect(gw("approve", ref, "--gate", "A", "--waive-gold", "Going ahead without past results").out).toContain("is at Gate B");
  expect(JSON.parse(readFileSync(join(dir, "setup.json"), "utf8")).audienceCounts[a.name]).toBe(2);
}, 60_000);

test("gw test-data fixes a manual Verify stop as a person, bills the run and confirms deletes", () => {
  const playRef = twinPlay();
  expect(gw("answer", playRef, "--defaults").code).toBe(0);
  expect(gw("test-data", playRef, "run", "--rows", "wfts_unowned").err).toContain("workflow_scope_denied");
  gw("show", playRef);
  expect(gw("approve", playRef, "--gate", "A", "--waive-gold", "Going ahead without past results").out).toContain("is at Gate B");
  const f = loadFactory(root);
  const ref = parseRef(playRef);
  const tested = loadPlay(f, ref);
  expect(tested.spend.estimatedActionCredits).toBeGreaterThan(0);
  const dir = join(root, "plays", playRef);
  const verification = JSON.parse(readFileSync(join(dir, "verification.json"), "utf8"));
  verification.verdicts[1] = { id: "A2", status: "failed", needsHuman: true, evidence: "row missing", fix: "Add a supplied test row, then run it" };
  writeFileSync(join(dir, "verification.json"), JSON.stringify(verification));
  setStatus(f, savePlay(f, { ...tested, stage: "verify" }), "manual", "Needs a human: A2");
  const { workflowId } = JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8"));
  expect(gw("show", playRef).out).toContain("Add a supplied test row, then run it");
  expect(gwEnv({ GW_STAGE: "verify", GW_PLAY: playRef }, "clay", "workflows", "test-data", "run", workflowId).err).toContain("untrusted_stage");
  expect(gwEnv({ GW_STAGE: "verify" }, "test-data", playRef, "run", "--rows", "test").code).toBe(2);
  const rows = '[{"inputs":{"domain":"test-row.example"}}]';
  expect(gw("test-data", playRef, "add", "--workflow", "wf_other", "--rows", rows).code).toBe(2);
  const before = metered(f, ref).credits;
  const added = gw("test-data", playRef, "add", "--rows", rows);
  expect(added.code).toBe(0);
  const row = JSON.parse(added.out).data[0].id;
  const run = gw("test-data", playRef, "run", "--rows", row);
  expect(run.code).toBe(0);
  const runId = JSON.parse(run.out).runs[0].workflowRunId as string;
  const receipt = JSON.parse(gw("clay", "workflows", "runs", "get", runId).out);
  const after = loadPlay(f, ref);
  expect(metered(f, ref).credits - before).toBeCloseTo(receipt.dataCreditsUsed + receipt.actionCreditsUsed);
  expect(metered(f, ref).runs).toContain(runId);
  expect(after.status).toBe("manual");
  expect(gw("test-data", playRef, "delete", "--rows", row).err).toContain("person_confirmation_required");
  expect(JSON.parse(gw("test-data", playRef, "delete", "--rows", row, "--confirm").out).deletedCount).toBe(1);
  const raw = readFileSync(join(root, "clients/acme/ledger.jsonl"), "utf8");
  const ledger = raw.trim().split("\n").filter(callRecord).map((line) => JSON.parse(line));
  for (const operation of ["add", "delete", "run"]) {
    expect(ledger).toContainEqual(expect.objectContaining({ stage: "human", actor: userInfo().username, play: playRef, operation, exitCode: 0 }));
  }
  expect(raw).not.toContain("test-row.example");
  expect(readFileSync(join(dir, "events.jsonl"), "utf8")).not.toContain("test-row.example");
}, 30_000);

test("gw doctor requires an exact Clay version and won't replace GW_CLAY_BIN", () => {
  twinPlay();
  const factoryFile = join(root, "factory.yaml");
  writeFileSync(factoryFile, readFileSync(factoryFile, "utf8").replace("maestro: true", "maestro: false"));
  const check = (v: string, fix = false) => {
    const bin = fakeClayBin(root, `"--version ") echo '${v}';;`);
    return gwEnv({ GW_CLAY_BIN: bin, GW_CLAUDE_BIN: bin }, "doctor", ...(fix ? ["--fix"] : []));
  };
  const wrong = check("1.20.0");
  expect(wrong.code).toBe(1);
  expect(wrong.out).toContain(`1.20.0; commands.json requires exactly ${catalog.version}`);
  expect(wrong.out).toContain("gw doctor --fix");
  // The release the pin moved from (ORCHID-685): a machine still on it fails until gw doctor --fix installs 1.39.0.
  expect(catalog.version).toBe("1.39.0");
  const previous = check("1.32.0");
  expect(previous.code).toBe(1);
  expect(previous.out).toContain("1.32.0; commands.json requires exactly 1.39.0");
  expect(previous.out).toContain("gw doctor --fix");
  expect(check(`${catalog.version}-dev`).code).toBe(1);
  // --fix can't replace GW_CLAY_BIN: it says why, and still prints every check rather than crashing.
  const fix = check("1.20.0", true);
  expect(fix.err).toContain("Couldn't install the pinned Clay CLI: GW_CLAY_BIN points to");
  expect(fix.err).not.toContain("internal error");
  expect(fix.out).toContain("1.20.0; commands.json requires exactly");
  expect(fix.out).toContain("factory");
  expect(fix.code).toBe(1);
  // Semver build metadata is the same release (as `clay --version` prints for some builds).
  const build = check(`${catalog.version}+da85d35baf93`);
  expect(build.code).toBe(0);
  expect(build.out).toContain(`${catalog.version} (matches commands.json)`);
  const exact = check(catalog.version);
  expect(exact.code).toBe(0);
  expect(exact.out).toContain(`${catalog.version} (matches commands.json)`);
});

test("a play with no credit estimate anywhere passes Plan, both gates and its tests with no warning; Gate B says what was measured (ORCHID-740)", async () => {
  const target = twinPlay();
  expect(gw("answer", target, "--defaults").out).toContain("Gate A");
  expect(gw("reject", target, "--gate", "A", "--comment", "Recheck pricing", "--no-run").code).toBe(0);
  const ref = { client: "acme", id: "p-01" };
  const f = loadFactory(root);
  const dir = playDir(f, ref);
  const scripted = new ScriptedRunner();
  const gatedA = await advance(f, ref, {
    runner: {
      name: "scripted",
      async runStage(ctx) {
        const result = await scripted.runStage(ctx);
        if (ctx.stage === "plan" && result.ok) {
          const plan = join(dir, "plan.md");
          writeFileSync(plan, readFileSync(plan, "utf8").replace(/^Estimate: .*$/m, "Estimate: unknown"));
        }
        return result;
      },
    },
  });
  expect(gatedA).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(gatedA.statusMessage).not.toContain("Warning");
  const atA = JSON.parse(gw("show", target, "--json").out);
  expect(atA.gate.creditWarning).toBeNull();
  expect(atA.gate.summary.join("\n")).toContain("metered credits for all of this play's tests");

  gw("show", target);
  expect(gw("approve", target, "--gate", "A", "--waive-gold", "Going ahead without past results").out).toContain("is at Gate B");
  const atB = JSON.parse(gw("show", target, "--json").out);
  expect(atB.gate.creditWarning).toBeNull();
  expect(atB.credits.measured.runs).toBeGreaterThan(0);
  expect(atB.credits.measured.perMonth).toBeNull(); // the plan gave no volume
  expect(atB.gate.summary.join("\n")).toMatch(/a run, costs [\d.]+ credits \([\d.]+ data \+ [\d.]+ action\)/);
}, 60_000);

test("gw reject --to verify runs the named row again; publishing uncovered assertions takes its own reason", () => {
  const ref = twinPlay();
  const config = join(root, "factory.yaml");
  writeFileSync(config, readFileSync(config, "utf8").replace("maxUnverifiedShare: 0.3", "maxUnverifiedShare: 0"));
  expect(gw("answer", ref, "--defaults").out).toContain("gold/closed_won.csv");
  gw("show", ref);
  expect(gw("approve", ref, "--gate", "A", "--waive-gold", "Going ahead without past results").out).toContain("is at Gate B");
  const file = join(root, "plays", ref, "verification.json");
  const first = JSON.parse(readFileSync(file, "utf8")).runs[0];
  expect(gw("reject", ref, "--gate", "B", "--to", "verify", "--comment", `Retest ${first.rowId}`).out).toContain("is at Gate B");
  const second = JSON.parse(readFileSync(file, "utf8")).runs.find((r: { rowId: string }) => r.rowId === first.rowId);
  expect(second.runId).not.toBe(first.runId);
  expect(gw("approve", ref, "--gate", "B").err).toContain("--accept-unverified");
  gw("show", ref);
  expect(gw("approve", ref, "--gate", "B", "--accept-unverified", "Accepted without confirmation on real records: A2", "--ack-no-standards").out).toContain("done");
}, 60_000);

test("gw approve --gate B refuses while v1 of the same workflow stays published, and --ack-live records the person's choice", () => {
  const ref = twinPlay();
  gw("answer", ref, "--defaults");
  gw("show", ref);
  expect(gw("approve", ref, "--gate", "A", "--waive-gold", "Going ahead without past results").out).toContain("is at Gate B");
  gw("show", ref);
  expect(gw("approve", ref, "--gate", "B", "--accept-unverified", "Accepted without confirmation on real records: A2", "--ack-no-standards").out).toContain("done");
  gw("idea", "acme", "change Closed-won lookalikes to the last 30 days", "--id", "p-02");
  gw("answer", "acme/p-02", "--defaults");
  // All that approving needs is there, before how much was tested, and never counted under "n more" (ORCHID-799).
  gw("show", "acme/p-02");
  const landed = gw("approve", "acme/p-02", "--gate", "A", "--waive-gold", "Going ahead without past results").out;
  const places = ["--accept-unverified", "--ack-no-standards", "--ack-live wf_twin1", "Tested on"].map((x) => landed.indexOf(x));
  expect(places.every((x) => x > 0)).toBe(true);
  expect(Math.max(...places.slice(0, 3))).toBeLessThan(places[3]!);
  const show = gw("show", "acme/p-02");
  expect(show.out.replace(/\n +/g, " ")).toMatch(/! wf_twin1 "[^"]+" is live already, with the same .*\. It stays published next to this one, and Greenware can't unpublish it/);
  expect(show.out.replace(/\n +/g, " ")).toContain("Your yes to keeping the other workflow live too: --ack-live wf_twin1");
  const refused = gw("approve", "acme/p-02", "--gate", "B", "--accept-unverified", "Accepted without confirmation on real records: A2");
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain('wf_twin1 "Closed-won lookalikes" (same name and audience)');
  expect(refused.err).toContain("unpublish it in Clay and approve again, or approve with --ack-live wf_twin1");
  expect(gw("approve", "acme/p-02", "--gate", "B", "--accept-unverified", "Accepted without confirmation on real records: A2", "--ack-live", "wf_twin1", "--ack-no-standards").out).toContain("done");
  expect(readFileSync(join(root, "plays", "acme", "p-02", "ops.md"), "utf8")).toContain('- wf_twin1 "Closed-won lookalikes" (same name and audience): still live; unpublish in Clay');
}, 120_000);

test("gw accept --fix on the twin: Audit stops on needs-a-human findings, one goes back to Build, the other waits unruled until accepted, and Gate B shows both", () => {
  root = mkdtempSync(join(tmpdir(), "gw-cli-"));
  gw("init", "--runner", "scripted", "--clay", "twin");
  gw("client", "add", "acme", "--workspace-id", "ws_demo");
  gw("idea", "acme", "lookalikes off last 45 days of closed-won", "--id", "p-01");
  gw("answer", "acme/p-01", "--defaults");
  expect(gw("accept", "acme/p-01", "--fix", "all", "--comment", "fix them").err).toContain("accept applies to a play that Verify or Audit stopped for a human");
  gw("show", "acme/p-01");
  expect(gw("approve", "acme/p-01", "--gate", "A", "--waive-gold", "Going ahead without past results").out).toContain("is at Gate B");
  // Put the play where Audit stops for a person (state.json is signed, so through the engine).
  const factoryMod = require("../src/core/factory.ts");
  const playMod = require("../src/core/play.ts");
  const f = { root, config: factoryMod.loadFactory(root).config };
  const ref = { client: "acme", id: "p-01" };
  writeFileSync(
    join(playMod.playDir(f, ref), "audit.json"),
    JSON.stringify({
      verdict: "changes_requested",
      findings: [
        { area: "prompts", severity: "needs_human", finding: "no candidate can reach qualified" },
        { area: "safety", severity: "needs_human", finding: "budget counts data credits only" },
      ],
    }),
  );
  playMod.setStatus(f, playMod.savePlay(f, { ...playMod.loadPlay(f, ref), stage: "audit", auditedHashes: undefined }), "manual", "Needs a human: F1 · F2");

  const show = gw("show", "acme/p-01");
  expect(show.out).toContain("needs a human: F1: [prompts] no candidate can reach qualified");
  expect(show.out).toContain('gw accept acme/p-01 --fix all --comment "<your ruling>"');
  expect(JSON.parse(gw("show", "acme/p-01", "--json").out).stoppedOn.map((x: { id: string }) => x.id)).toEqual(["F1", "F2"]);
  expect(oneLine(gw("accept", "acme/p-01", "--fix", "F3", "--comment", "fix it").err)).toContain("F3 isn't one");

  const ruled = gw("accept", "acme/p-01", "--fix", "f1", "--comment", "Lower the threshold to 20");
  expect(ruled.out).toContain("✓ Recorded your ruling on acme/p-01: Build fixes F1");
  expect(ruled.out).toContain("Not ruled on: F2. It waits for your ruling");
  expect(JSON.parse(readFileSync(join(root, "plays", "acme", "p-01", "state.json"), "utf8")).accepted).toBeUndefined();
  // Build → Verify → Audit ran again on the twin, and Audit stops on F2: nobody ruled on it.
  expect(ruled.out).toContain("is manual (needs you) at Audit");
  expect(gw("show", "acme/p-01").out.replace(/\n +|\n/g, " ")).toContain("needs a human: F2: [safety] budget counts data credits only (raised on an earlier draft and still unruled)");
  const accepted = gw("accept", "acme/p-01", "--comment", "Data credits only is fine");
  expect(accepted.out).toContain("✓ Recorded your ruling on acme/p-01: accepted F2 as it is\n  comment: Data credits only is fine\n");
  expect(accepted.out).toContain("is at Gate B");
  const gateB = { out: gw("show", "acme/p-01", "--details").out.replace(/\n +/g, " ") }; // show wraps long lines
  // F1 was sent to Build and the run after it raised nothing new; F2 was accepted on the draft Gate B approves.
  expect(gateB.out).toContain("fixed on a person's ruling, confirmed by a later passing run: Audit F1: [prompts] no candidate can reach qualified");
  expect(gateB.out).toContain("accepted by a person: Audit F2");
  expect(gateB.out).toContain("build loops 1");
  expect(gw("help", "accept").out).toContain("--fix all|<ids>");
}, 150_000);

test("gw reports user errors without a stack trace", () => {
  root = mkdtempSync(join(tmpdir(), "gw-cli-"));
  const r = gw("status");
  expect(r.code).toBe(1);
  expect(r.err).toContain("No factory yet. Run `gw start`");
  expect(r.err).not.toContain("    at ");
});

test("a malformed factory.yaml is a clean error", () => {
  root = mkdtempSync(join(tmpdir(), "gw-cli-"));
  expect(gw("init").code).toBe(0);
  Bun.write(join(root, "factory.yaml"), "runner: herdr\nrunner: headless\n");
  const r = gw("status");
  expect(r.code).toBe(1);
  expect(r.err).toContain("factory.yaml in");
  expect(r.err).not.toContain("    at ");
});

test("gw retry re-runs a blocked play's current stage and refuses healthy plays", () => {
  root = mkdtempSync(join(tmpdir(), "gw-cli-"));
  gw("init", "--runner", "scripted", "--clay", "twin");
  gw("client", "add", "acme", "--workspace-id", "ws_demo");
  gw("idea", "acme", "lookalikes", "--id", "p-01", "--no-run");
  expect(gw("retry", "acme/p-01").err).toContain("only blocked, manual or stopped");
  // Mark it blocked through the engine (state.json is signed; hand edits are refused).
  const { initFactory: _i, ...factoryMod } = require("../src/core/factory.ts");
  const playMod = require("../src/core/play.ts");
  const f = { root, config: factoryMod.loadFactory(root).config };
  playMod.setStatus(f, playMod.loadPlay(f, { client: "acme", id: "p-01" }), "blocked", "herdr down");
  const r = gw("retry", "acme/p-01");
  expect(r.code).toBe(0);
  expect(r.out).toContain("is waiting on you in Clarify");
});

test("gw doctor reports what is missing and how to fix it", () => {
  root = mkdtempSync(join(tmpdir(), "gw-cli-"));
  gw("init", "--clay", "live");
  gw("client", "add", "acme");
  const r = Bun.spawnSync(["bun", MAIN, "doctor"], { env: { ...process.env, GW_HOME: root, GW_CLAY: "live", GW_CLAY_BIN: "/nonexistent/clay" } });
  const out = r.stdout.toString();
  expect(r.exitCode).toBe(1);
  expect(out).toContain("✓ factory");
  expect(out).toContain("✗ client acme");
  expect(out).toContain("no clayWorkspaceId pinned");
  expect(out).toContain("gw client login acme   # the checklist is in gw client status");
});

test("gw idea refuses an unpinned client; reading, stop and retry are wired", () => {
  root = mkdtempSync(join(tmpdir(), "gw-cli-"));
  gw("init", "--runner", "scripted", "--clay", "twin");
  gw("client", "add", "nopin");
  const refused = gw("idea", "nopin", "lookalikes");
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("gw client login nopin (checklist: gw client status nopin)");
  gw("client", "add", "acme", "--workspace-id", "ws_demo");
  const idea = gw("idea", "acme", "start a play where we target software companies for their new MCP launch");
  expect(idea.out).toContain("acme/target-software-companies-for-their-new-01  Clarify · waiting_human");
  const ref = "acme/target-software-companies-for-their-new-01";
  expect(gw("questions", ref).out).toContain("How the agent read your idea");
  expect(gw("answer", ref, "reading", "the client's own MCP launch").code).toBe(0);
  expect(gw("questions", ref).out).toContain("answer:  the client's own MCP launch");
  const stopped = gw("stop", ref, "--comment", "practice run");
  expect(stopped.out).toContain("is stopped at");
  expect(stopped.out).toContain(`→ gw retry ${ref}`);
  expect(gw("retry", ref).out).toContain("is waiting on you in Clarify");
});

test("gw doctor flags a live factory running a dirty or feature-branch checkout", async () => {
  const { toolCheckout } = await import("../src/cli/doctor.ts");
  root = mkdtempSync(join(tmpdir(), "gw-git-"));
  const sh = (...a: string[]) => Bun.spawnSync(["git", "-C", root, ...a], { env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  sh("init", "-q", "-b", "main");
  await Bun.write(join(root, "a.ts"), "1\n");
  sh("add", "."), sh("commit", "-qm", "one");
  expect(toolCheckout(root, true).ok).toBe(true);
  sh("checkout", "-qb", "greenware/maestro");
  await Bun.write(join(root, "a.ts"), "2\n");
  const live = toolCheckout(root, true);
  expect(live.ok).toBe(false);
  expect(live.detail).toContain("greenware/maestro");
  expect(live.detail).toContain("1 uncommitted change");
  expect(toolCheckout(root, false).ok).toBeNull(); // twin / development: a note, not a failure
});

test("gw update: reinstalls a release, moves a clean checkout to origin/main, refuses a development checkout", async () => {
  const { updatePlan } = await import("../src/cli/update.ts");
  root = mkdtempSync(join(tmpdir(), "gw-upd-"));
  const installed = updatePlan(root);
  expect(installed.ok && installed.steps[0]!.argv.slice(0, 2)).toEqual(["sh", "-c"]);
  expect(installed.ok && installed.steps[0]!.argv[2]).toContain("gh release download");
  const pinned = updatePlan(root, "v0.4.0");
  expect(pinned.ok && pinned.steps[0]!.argv[2]).toContain("download v0.4.0 ");
  expect(pinned.ok && pinned.steps[0]!.argv.slice(5)).toEqual(["https://github.com/orchidautomation/greenware/releases/download/v0.4.0/install.sh", root]); // reinstalled in place
  expect(installed.ok && installed.steps[0]!.argv[5]).toBe("https://github.com/orchidautomation/greenware/releases/latest/download/install.sh");
  expect(updatePlan(root, "v1; rm -rf ~").ok).toBe(false); // only a tag shape reaches the script
  const sh = (...a: string[]) => Bun.spawnSync(["git", "-C", root, ...a], { env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  sh("init", "-q", "-b", "main");
  await Bun.write(join(root, "a.ts"), "1\n");
  sh("add", "."), sh("commit", "-qm", "one");
  const onMain = updatePlan(root);
  const refresh = [
    { argv: ["bun", "install", "--frozen-lockfile"], cwd: root, label: expect.stringContaining("dependencies") },
    { argv: [process.execPath, `--config=${join(root, "src", "runtime.bunfig.toml")}`, "--no-env-file", join(root, "src/cli/clay-maintenance.ts")], cwd: root, label: expect.stringContaining("Clay") },
  ];
  expect(onMain.ok && onMain.steps).toEqual([{ argv: ["git", "-C", root, "pull", "--ff-only"], label: `pull main in ${root}` }, ...refresh]);
  sh("checkout", "-q", "--detach");
  const detached = updatePlan(root);
  expect(detached.ok && detached.steps).toEqual([
    { argv: ["git", "-C", root, "fetch", "origin"], label: `fetch origin in ${root}` },
    { argv: ["git", "-C", root, "checkout", "--detach", "origin/main"], label: `move ${root} to origin/main` },
    ...refresh,
  ]);
  sh("checkout", "-qb", "greenware/x");
  const branch = updatePlan(root);
  expect(!branch.ok && branch.reason).toContain("on branch greenware/x");
  await Bun.write(join(root, "a.ts"), "2\n");
  const dirty = updatePlan(root);
  expect(!dirty.ok && dirty.reason).toContain("1 uncommitted change");
});

test("gw update offline (or for a tag with no release) says it couldn't download, not its internal script, and changes nothing", async () => {
  const { runUpdate } = await import("../src/cli/update.ts");
  root = mkdtempSync(join(tmpdir(), "gw-upd-off-"));
  const app = join(root, "app");
  const bin = join(root, "bin");
  mkdirSync(app);
  mkdirSync(bin);
  writeFileSync(join(app, "keep"), "installed\n");
  writeFileSync(join(bin, "curl"), '#!/bin/sh\necho "curl: (6) Could not resolve host" >&2\nexit 6\n', { mode: 0o755 });
  // No gh on PATH (the private-fork fallback), as on most machines.
  const path = process.env.PATH;
  const state = process.env.GREENWARE_STATE_DIR;
  const error = console.error;
  const errors: string[] = [];
  process.env.PATH = `${bin}:/usr/bin:/bin`;
  // The update marks itself running in the state folder (ORCHID-289): keep it off the real ~/.greenware.
  process.env.GREENWARE_STATE_DIR = join(root, "state");
  console.error = (...a: unknown[]) => void errors.push(a.join(" "));
  let code: number;
  try {
    code = runUpdate("v9.9.9", app);
  } finally {
    process.env.PATH = path;
    if (state === undefined) delete process.env.GREENWARE_STATE_DIR;
    else process.env.GREENWARE_STATE_DIR = state;
    console.error = error;
  }
  expect(code).toBe(1);
  // A failed update clears its marker, so Herdr drivers aren't held back by it.
  expect(existsSync(join(root, "state", "updating"))).toBe(false);
  expect(existsSync(join(root, "state"))).toBe(true);
  expect(errors.join("\n")).toContain("couldn't reinstall v9.9.9");
  expect(errors.join("\n")).not.toContain("is installed");
  expect(errors.join("\n")).not.toContain("set -eu");
  expect(readFileSync(join(app, "keep"), "utf8")).toBe("installed\n");
});

test("gw update whose installer swapped in the release but stopped at Clay setup says it's installed, re-checks plays, and exits 1", async () => {
  const { runUpdate } = await import("../src/cli/update.ts");
  root = mkdtempSync(join(tmpdir(), "gw-upd-partial-"));
  const app = join(root, "app");
  const factory = join(root, "factory");
  mkdirSync(join(app, "src"), { recursive: true });
  mkdirSync(factory);
  writeFileSync(join(app, "src", "version.ts"), 'export const VERSION = "0.17.0";\n');
  writeFileSync(join(factory, "factory.yaml"), "name: t\n");
  // A fake of what install.sh does: swap in the new app folder, then fail its Clay step. It's handed to runUpdate
  // as the plan's one step, so this test never downloads or runs a real installer.
  const installer = join(root, "install.sh");
  writeFileSync(installer, [
    "#!/bin/sh",
    'mkdir -p "$1.new/src"',
    `printf '%s\\n' 'export const VERSION = "9.9.9";' > "$1.new/src/version.ts"`,
    'mv "$1" "$1.old" && mv "$1.new" "$1" && rm -rf "$1.old"',
    'echo "Greenware Clay setup: Not replacing the unmanaged Clay launcher" >&2',
    "exit 1",
  ].join("\n") + "\n");
  const plan = { ok: true as const, how: "reinstall the newest release", reinstall: true as const, steps: [{ argv: ["sh", installer, app], label: "reinstall the newest release (the message above says why)" }] };
  const env = { GREENWARE_STATE_DIR: process.env.GREENWARE_STATE_DIR, GW_HOME: process.env.GW_HOME };
  const [log, error] = [console.log, console.error];
  const out: string[] = [];
  process.env.GREENWARE_STATE_DIR = join(root, "state");
  // A throwaway factory, so the re-check never looks for the remembered real one.
  process.env.GW_HOME = factory;
  console.log = console.error = (...a: unknown[]) => void out.push(a.join(" "));
  let code: number;
  try {
    code = runUpdate(undefined, app, plan);
  } finally {
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k];
    else process.env[k] = v;
    [console.log, console.error] = [log, error];
  }
  const text = out.join("\n");
  expect(code).toBe(1);
  expect(text).toContain("gw update: Greenware 9.9.9 is installed, but its Clay setup didn't finish (the message above says why)");
  expect(text).toContain("gw doctor --fix");
  expect(text).not.toContain("couldn't reinstall");
  expect(text).not.toContain("Updated Greenware");
  // The re-check ran (on the new app, which this fake doesn't make runnable, so it warns).
  expect(text).toContain("couldn't re-check the plays in flight");
  expect(existsSync(join(root, "state", "updating"))).toBe(false);
});

test("the factory's gw shim follows the copy of Greenware that runs the factory now", async () => {
  const { ensureShim } = await import("../src/core/factory.ts");
  const t = tempFactory();
  try {
    const shim = join(ensureShim(t.f), "gw");
    const want = readFileSync(shim, "utf8");
    writeFileSync(shim, '#!/bin/sh\nexec bun "/old/dev/checkout/src/cli/main.ts" "$@"\n');
    ensureShim(t.f);
    expect(readFileSync(shim, "utf8")).toBe(want);
  } finally {
    t.cleanup();
  }
});

test("gw doctor reports what herdr config check finds, such as a Greenware key another binding disables", () => {
  twinPlay();
  const herdr = join(root, "fake-herdr");
  const run = (configCheck: string) => {
    writeFileSync(herdr, `#!/bin/sh
case "$*" in
  --version) echo "herdr 0.9.4";;
  "status server") echo "status: running";;
  "config check") ${configCheck};;
  *) exit 2;;
esac
`, { mode: 0o755 });
    const r = gwEnv({ HERDR_BIN_PATH: herdr }, "doctor");
    return { ...r, out: r.out.replace(/\n {4,}/g, " ") }; // doctor wraps a note's detail under its row: read it as one line
  };
  // What Herdr 0.9.x prints when the installer's prefix+a collides with a key bound earlier.
  const clash = run(`printf 'config: issues found\\nprefix+a: kept keys.command[0].key, disabled keys.command[2].key\\n'; exit 1`);
  expect(clash.out).toContain("· herdr config");
  expect(clash.out).toContain("prefix+a: kept keys.command[0].key, disabled keys.command[2].key");
  expect(clash.out).toContain("herdr config check");
  const broken = run(`printf 'config: issues found\\nconfig parse error: TOML parse error at line 1, column 9\\n; using defaults\\n'; exit 1`);
  expect(broken.out).toContain("TOML parse error at line 1");
  expect(run(`echo "config: ok"`).out).toMatch(/✓ herdr config\s+config.toml ok/);
  // A Herdr without the subcommand is a note, not a failure.
  const old = run(`echo "error: unrecognized subcommand 'config'" >&2; exit 2`);
  expect(old.out).toContain("not checked (this Herdr has no `herdr config check`)");
  expect(old.out).not.toContain("✗ herdr config");
});

test("gw doctor flags a Herdr older than 0.9.4 (it cuts long launch lines silently)", async () => {
  const { herdrCheck } = await import("../src/cli/doctor.ts");
  const old = herdrCheck("herdr 0.9.3", true);
  expect(old.ok).toBeNull();
  expect(old.detail).toContain("Herdr 0.9.3 is older than 0.9.4, the oldest Greenware supports");
  expect(old.fix).toContain("update Herdr");
  expect(herdrCheck("herdr 0.9.4", true)).toMatchObject({ ok: true, detail: "herdr 0.9.4 · server running" });
  expect(herdrCheck("herdr 0.10.0", false).ok).toBeNull();
  expect(herdrCheck("herdr 0.10.0", false).detail).not.toContain("older");
  expect(herdrCheck("herdr 1.0.0", true).detail).not.toContain("older");
  expect(herdrCheck(null, false).detail).toBe("not installed (optional)");
});

test("gw doctor names a running Herdr server older than 0.9.4 even when the herdr command is newer", async () => {
  const { herdrCheck } = await import("../src/cli/doctor.ts");
  const stale = herdrCheck("herdr 0.9.5", true, "0.9.1");
  expect(stale.ok).toBeNull();
  expect(stale.detail).toBe(
    "herdr 0.9.5 · server 0.9.1 running · The running Herdr server is 0.9.1, older than 0.9.4, the oldest Greenware supports, though the herdr command here is 0.9.5: the server still runs the build it started with",
  );
  expect(stale.fix).toBe("restart Herdr (herdr server stop closes every pane, then start herdr), then run gw herdr setup");
  // A current server, one that doesn't say its version, or one that's stopped: as before.
  expect(herdrCheck("herdr 0.9.5", true, "0.9.5")).toMatchObject({ ok: true, detail: "herdr 0.9.5 · server running" });
  expect(herdrCheck("herdr 0.9.5", true, null)).toMatchObject({ ok: true, detail: "herdr 0.9.5 · server running" });
  expect(herdrCheck("herdr 0.9.6", true, "0.9.5")).toMatchObject({ ok: true, detail: "herdr 0.9.6 · server 0.9.5 running" });
  expect(herdrCheck("herdr 0.9.5", false, null).detail).toBe("herdr 0.9.5 · server not running");
});

describe("an old Herdr gets one message from doctor and herdr setup (GitHub #55)", () => {
  const FAKE = join(import.meta.dir, "fake-herdr.ts");
  const MIN_PLUGIN = "0.9.4"; // herdr-plugin.toml's min_herdr_version, which real Herdr enforces on plugin link
  const withHerdr = (version: string, serverVersion?: string) => {
    root = mkdtempSync(join(tmpdir(), "gw-cli-"));
    expect(gw("init", "--runner=scripted", "--clay=twin").code).toBe(0);
    const log = join(root, "herdr.log");
    const env = {
      HERDR_BIN_PATH: FAKE,
      FAKE_HERDR_LOG: log,
      FAKE_HERDR_SCRIPT: JSON.stringify({ version, serverVersion, minPluginVersion: MIN_PLUGIN }),
      XDG_CONFIG_HOME: join(root, ".config"),
      HOME: root,
    };
    return { env, calls: () => (existsSync(log) ? readFileSync(log, "utf8") : "") };
  };

  test("gw herdr setup on Herdr 0.8.0 is a normal refusal with the update hint, and changes nothing", () => {
    const { env, calls } = withHerdr("0.8.0");
    const before = readFileSync(join(root, "factory.yaml"), "utf8");
    const r = gwEnv(env, "herdr", "setup");
    expect(r.code).toBe(1);
    expect(r.err).not.toContain("internal error");
    expect(r.err).toContain("gw: Herdr 0.8.0 is older than 0.9.4, the oldest Greenware supports");
    expect(r.err).toContain("update Herdr (https://herdr.dev)");
    expect(calls()).not.toContain('"plugin","link"'); // refused before Herdr is asked to link anything
    expect(readFileSync(join(root, "factory.yaml"), "utf8")).toBe(before); // runner not switched to herdr
    expect(existsSync(join(root, ".config", "herdr", "plugins", "config", "greenware", "factory-root"))).toBe(false);

    // gw doctor says the same sentence about the same Herdr.
    const d = gwEnv(env, "doctor");
    expect(d.out.replace(/\n {4,}/g, " ")).toContain("Herdr 0.8.0 is older than 0.9.4, the oldest Greenware supports");
  });

  test("gw herdr setup with herdr 0.9.5 but a server still running 0.9.1 says to restart Herdr, and changes nothing", () => {
    // herdr update replaced the binary; the server kept running the old build, and it's the server that links plugins.
    const { env, calls } = withHerdr("0.9.5", "0.9.1");
    const before = readFileSync(join(root, "factory.yaml"), "utf8");
    const r = gwEnv(env, "herdr", "setup");
    expect(r.code).toBe(1);
    expect(r.err).not.toContain("internal error");
    expect(oneLine(r.err)).toBe(
      "gw: The running Herdr server is 0.9.1, older than 0.9.4, the oldest Greenware supports, though the herdr command here is 0.9.5: the server still runs the build it started with. Nothing was set up; restart Herdr (herdr server stop closes every pane, then start herdr), then run gw herdr setup.",
    );
    expect(calls()).not.toContain('"plugin","link"');
    expect(readFileSync(join(root, "factory.yaml"), "utf8")).toBe(before);
    expect(existsSync(join(root, ".config", "herdr", "plugins", "config", "greenware", "factory-root"))).toBe(false);

    const d = gwEnv(env, "doctor");
    expect(d.out.replace(/\n {4,}/g, " ")).toContain("The running Herdr server is 0.9.1, older than 0.9.4");
    expect(d.out.replace(/\n {4,}/g, " ")).toContain("restart Herdr");
  });

  test("gw herdr setup on Herdr 0.9.4 links the plugin", () => {
    const { env, calls } = withHerdr("0.9.4");
    const r = gwEnv(env, "herdr", "setup");
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("✓ Linked the Greenware plugin");
    expect(calls()).toContain('"plugin","link"');
  });

  test("a plugin link Herdr refuses for another reason is still a normal error that quotes Herdr", () => {
    // A version gw can't read gets past gw's own check; Herdr's refusal must not surface as an internal error.
    root = mkdtempSync(join(tmpdir(), "gw-cli-"));
    expect(gw("init", "--runner=scripted", "--clay=twin").code).toBe(0);
    const herdr = join(root, "fake-herdr");
    writeFileSync(herdr, `#!/bin/sh
case "$*" in
  --version) echo "herdr dev-build";;
  "status server") echo "status: running";;
  "plugin link"*) echo '{"id":"x","error":{"code":"plugin_incompatible","message":"plugin requires Herdr 0.9.4 or newer; current Herdr is 0.8.0"}}' >&2; exit 1;;
  *) echo "";;
esac
`, { mode: 0o755 });
    const r = gwEnv({ HERDR_BIN_PATH: herdr, XDG_CONFIG_HOME: join(root, ".config"), HOME: root }, "herdr", "setup");
    expect(r.code).toBe(1);
    expect(r.err).not.toContain("internal error");
    expect(r.err).toContain("Herdr couldn't link the Greenware plugin");
    expect(r.err).toContain("plugin requires Herdr 0.9.4 or newer; current Herdr is 0.8.0");
  });
});

test("gw init reads --flag=value (it used to make a live factory) and refuses bad values up front", () => {
  root = mkdtempSync(join(tmpdir(), "gw-cli-"));
  const f = join(root, "f");
  expect(gw("init", f, "--runner=herdr", "--clay=twin").code).toBe(0);
  const yaml = readFileSync(join(f, "factory.yaml"), "utf8");
  expect(yaml).toContain("runner: herdr");
  expect(yaml).toContain("clay: twin");
  const bad = gw("init", join(root, "bad"), "--runner", "bogus");
  expect(bad.code).toBe(2);
  expect(oneLine(bad.err)).toBe('gw: --runner must be one of headless, herdr, scripted; got "bogus"');
  expect(existsSync(join(root, "bad"))).toBe(false); // no empty folder left behind
  expect(gw("init", join(root, "bad"), "--clay=nope").err).toContain("--clay must be one of live, twin");
}, 60_000);

test("gw init for Herdr panes says how to trust the factory when nobody is at a terminal to ask", () => {
  root = mkdtempSync(join(tmpdir(), "gw-cli-"));
  const herdr = gwEnv({ GW_RUNNER: "" }, "init", join(root, "panes"), "--runner=herdr", "--clay=twin");
  expect(herdr.code).toBe(0);
  expect(herdr.out).toContain("Herdr stage panes stop at Claude Code's \"trust this folder?\" prompt");
  expect(herdr.out).toContain("gw doctor --fix");
  // Headless stages never meet the prompt: nothing to say.
  expect(gwEnv({ GW_RUNNER: "" }, "init", join(root, "headless"), "--runner=headless", "--clay=twin").out).not.toContain("trust this folder");
}, 60_000);

test("gw init keeps the remembered factory unless --remember (test runs used to clobber the real one)", () => {
  root = mkdtempSync(join(tmpdir(), "gw-cli-"));
  const state = join(root, "state");
  const env = { GREENWARE_STATE_DIR: state };
  const remembered = () => readFileSync(join(state, "factory"), "utf8").trim();
  expect(gwEnv(env, "init", join(root, "a")).out).toContain("gw now uses it from any folder.");
  expect(remembered()).toBe(join(root, "a"));
  const second = gwEnv(env, "init", join(root, "b"));
  expect(second.code).toBe(0);
  expect(second.out).toContain(`Your remembered factory stays ${join(root, "a")}; use GW_HOME=${join(root, "b")} or gw init ${join(root, "b")} --remember`);
  expect(remembered()).toBe(join(root, "a"));
  // The hint works: an existing factory with --remember just becomes the remembered one.
  expect(gwEnv(env, "init", join(root, "b"), "--remember").code).toBe(0);
  expect(remembered()).toBe(join(root, "b"));
  expect(gwEnv(env, "init", join(root, "c"), "--remember").code).toBe(0);
  expect(remembered()).toBe(join(root, "c"));
  // A remembered factory that is gone no longer counts.
  rmSync(join(root, "c"), { recursive: true });
  expect(gwEnv(env, "init", join(root, "d")).out).toContain("gw now uses it from any folder.");
  expect(remembered()).toBe(join(root, "d"));
}, 60_000);

test("unknown flags and extra arguments are usage errors (exit 2) that change nothing", () => {
  const ref = twinPlay();
  gw("answer", ref, "--defaults");
  expect(gw("show", ref).out).toContain("is at Gate A: review and decide");
  const typo = gw("approve", ref, "--gate", "A", "--commnet", "ok");
  expect(typo.code).toBe(2);
  expect(oneLine(typo.err)).toBe("gw: unknown flag --commnet for gw approve (did you mean --comment?)");
  const extra = gw("approve", ref, "--gate", "A", "rulings: keep it");
  expect(extra.code).toBe(2);
  expect(extra.err).toContain('unexpected argument "rulings: keep it" for gw approve');
  expect(extra.err).toContain("--comment");
  const dry = gw("run", "--dry-run", ref);
  expect(dry.code).toBe(2);
  expect(gw("status", "--jsno").code).toBe(2);
  expect(gw("show", ref).out).toContain("is at Gate A: review and decide"); // still waiting: nothing was approved or run
  expect(gw("status", "--plain").code).toBe(2);
  expect(gw("board", "--plain").code).toBe(0);
  // A value that starts with -- is still the value.
  const ok = gw("approve", ref, "--gate", "a", "--waive-gold", "Going ahead without past results", "--comment", "--skip enrichment", "--as-is", "--no-run");
  expect(ok.code).toBe(0);
  expect(JSON.parse(readFileSync(join(root, "plays", ref, "approvals", "A.json"), "utf8")).comment).toBe("--skip enrichment");
  expect(gw("logs", ref).out).toContain('approved Gate A: "--skip enrichment"');
  const missing = gw("approve", ref);
  expect(missing.code).toBe(2);
  expect(missing.err).toContain("Missing --gate");
}, 60_000);

test("an empty flag value is a usage error that writes nothing (--workspace-id \"\" used to pin workspace \"\")", () => {
  root = mkdtempSync(join(tmpdir(), "gw-cli-"));
  expect(gw("init", "--runner=scripted", "--clay=twin").code).toBe(0);
  const blank = gw("client", "add", "acme", "--workspace-id", "");
  expect(blank.code).toBe(2);
  expect(oneLine(blank.err)).toBe("gw: --workspace-id needs a value, got an empty one (gw client add)");
  expect(existsSync(join(root, "clients", "acme"))).toBe(false);
  expect(gw("client", "add", "acme", "--workspace-id", "ws_demo").code).toBe(0);
  expect(gw("idea", "acme", "lookalikes off last 45 days of closed-won", "--id", "p-01").code).toBe(0);
  const ref = "acme/p-01";
  gw("answer", ref, "--defaults");
  // An empty waiver reason at Gate A used to say it "applies only to approval at Gate A".
  const waiver = gw("approve", ref, "--gate", "A", "--waive-gold", "  ", "--no-run", "--json");
  expect(waiver.code).toBe(2);
  expect(JSON.parse(waiver.out).error).toEqual({ code: "usage", message: "--waive-gold needs a value, got an empty one (gw approve)", docs: "https://docs.greenware.sh/reference/troubleshooting#a-mistyped-command-or-flag" });
  expect(gw("show", ref).out).toContain("is at Gate A: review and decide");
}, 60_000);

test("gw answer: -- for dash-leading text, -n kept inside free text, --defaults refuses a question id", () => {
  const ref = twinPlay();
  const both = gw("answer", ref, "Q1", "--defaults");
  expect(both.code).toBe(2);
  expect(both.err).toContain("--defaults takes every open question's default");
  expect(gw("questions", ref).out).toContain("Q1 [P0, open]"); // nothing was accepted
  expect(gw("answer", ref, "Q1", "no,", "top", "-n", "5", "only", "--no-run").code).toBe(0);
  expect(gw("answer", ref, "Q2", "--", "--no competitors").code).toBe(0);
  const q = gw("questions", ref).out;
  expect(q).toContain("answer:  no, top -n 5 only");
  expect(q).toContain("answer:  --no competitors");
}, 60_000);

test("free text and repeated flags are kept whole", () => {
  const ref = twinPlay();
  expect(gw("client", "decide", "acme", "outreach.sequencer", "Outreach", "dot", "io", "only", "--note=from the kickoff").code).toBe(0);
  expect(gw("client", "decisions", "acme").out).toMatch(/^outreach\.sequencer\s+Outreach dot io only \(from the kickoff\)/m);
  const std = gw("client", "standard", "acme", "customer.definition", "--rule", "paying", "--golden", "companies:1=excluded as customer", "--golden", "companies:2=excluded as customer");
  expect(std.out).toContain("its 2 golden record(s)");
  expect(gw("client", "standard", "acme", "x.y", "--rule", "a", "--rule", "b").err).toContain("--rule given twice");
  expect(gw("idea", "acme", "route", "inbound", "--id=route-01", "--no-run").out).toContain("Created acme/route-01");
  expect(gw("retry", ref, "--from", "Plan").err).toContain("only blocked, manual or stopped"); // stage names in any case
  const stage = gw("retry", ref, "--from", "plann");
  expect(stage.code).toBe(2);
  expect(stage.err).toContain("--from must be a stage: decompose, clarify, research, spec, plan, build, verify, audit, document");
  // A gate or system stage is not one of those: it used to pass the CLI and fail later as a refusal (exit 1).
  for (const s of ["gate_a", "publish"]) {
    const gate = gw("retry", ref, "--from", s, "--json");
    expect(gate.code).toBe(2);
    expect(JSON.parse(gate.out).error.code).toBe("usage");
  }
}, 60_000);

test("integer flags are validated: --limit ten leaves the gold holdout untouched, logs -n abc fails", () => {
  const ref = twinPlay();
  const csv = join(root, "cw.csv");
  writeFileSync(csv, "domain\na.com\nb.com\nc.com\n");
  expect(gw("client", "gold", "acme", "closed_won", "--csv", csv, "--limit", "2").code).toBe(0);
  const gold = join(root, "clients", "acme", "gold", "closed_won.jsonl");
  const before = readFileSync(gold, "utf8");
  expect(before.trim().split("\n")).toHaveLength(2);
  const bad = gw("client", "gold", "acme", "closed_won", "--csv", csv, "--limit", "ten");
  expect(bad.code).toBe(2);
  expect(oneLine(bad.err)).toContain('--limit must be a positive whole number, got "ten"');
  expect(readFileSync(gold, "utf8")).toBe(before);
  // --audience and --csv together: the audience used to be dropped and the CSV imported.
  // Refused as a usage error before anything is read or written.
  const both = gw("client", "gold", "acme", "closed_won", "--audience", "a", "--csv", csv);
  expect(both.code).toBe(2);
  expect(oneLine(both.err)).toContain("pass --audience <audience-id> or --csv <file>, not both");
  expect(readFileSync(gold, "utf8")).toBe(before);
  expect(gw("client", "gold", "acme", "fresh", "--csv", csv, "--audience", "a").code).toBe(2);
  expect(existsSync(join(root, "clients", "acme", "gold", "fresh.jsonl"))).toBe(false);
  expect(gw("logs", ref, "-n", "abc").code).toBe(2);
  expect(gw("logs", ref, "-n2").out.trim().split("\n")).toHaveLength(2);
  expect(gw("logs", ref, "-n=1").out.trim().split("\n")).toHaveLength(1);
}, 60_000);

test("reads of a missing play or client fail instead of looking like success", () => {
  twinPlay();
  for (const args of [["logs", "acme/nope"], ["questions", "acme/nope"], ["answer", "acme/nope", "Q1", "x"], ["watch", "acme/nope"]]) {
    const r = gw(...args);
    expect(r.code).toBe(1);
    expect(oneLine(r.err)).toStartWith("gw: No play acme/nope");
  }
  for (const args of [["client", "standards", "nope"], ["client", "decisions", "nope"], ["client", "suppression", "nope"], ["status", "nope"], ["status", "nope", "--json"]]) {
    const r = gw(...args);
    expect(r.code).toBe(1);
    // With --json the same error is also the one line on stdout, and stderr keeps its single `gw:` line.
    if (args.includes("--json")) {
      expect(JSON.parse(r.out)).toEqual({ ok: false, error: { code: "not_found", message: expect.stringContaining('Unknown client "nope"'), docs: "https://docs.greenware.sh/reference/troubleshooting#unknown-client--did-you-mean" } });
      expect(r.err.trim().split("\n")).toHaveLength(1);
      expect(r.err).toStartWith('gw: Unknown client "nope"');
    } else {
      expect(r.out).toBe("");
      expect(oneLine(r.err)).toStartWith('gw: Unknown client "nope"');
    }
  }
}, 60_000);

test("a client id `gw client add` would refuse is called invalid, with no `gw client add` hint", () => {
  twinPlay();
  // A real client.yaml where ../acme would point from clients/: an invalid id must not reach it.
  mkdirSync(join(root, "acme"));
  writeFileSync(join(root, "acme", "client.yaml"), readFileSync(join(root, "clients", "acme", "client.yaml")));
  for (const id of ["../acme", "a/b", ""]) {
    const r = gw("status", id);
    expect(r.code).toBe(1);
    expect(r.out).toBe("");
    expect(oneLine(r.err)).toBe(
      `gw: Unknown client "${id}": that isn't a valid client id. Client ids are lowercase letters, digits and dashes, starting with a letter or digit, e.g. "acme". \`gw client list\` shows your clients.`,
    );
    expect(r.err).not.toContain("gw client add");
    expect(r.err).toContain("docs: https://docs.greenware.sh/reference/troubleshooting#unknown-client--that-isnt-a-valid-client-id\n");
    const json = gw("status", id, "--json");
    expect(json.code).toBe(1);
    expect(JSON.parse(json.out).error).toMatchObject({ code: "not_found", message: expect.stringContaining("isn't a valid client id") });
  }
  // A valid id with no folder: the clients there are, then how to add it, because `gw client add` can.
  const missing = gw("status", "nosuch");
  expect(missing.code).toBe(1);
  expect(missing.err).toBe('gw: Unknown client "nosuch". Your clients: acme. To add it, run `gw client add nosuch`.\ndocs: https://docs.greenware.sh/reference/troubleshooting#unknown-client--did-you-mean\n');
}, 60_000);

test("errors are one line: usage and schema errors exit 2, internal errors exit 1 with the stack behind GW_DEBUG", () => {
  const ref = twinPlay();
  const id = gw("client", "add", "Bad_Id");
  expect(id.code).toBe(2);
  expect(oneLine(id.err)).toBe('gw: "Bad_Id" can\'t be a client id: ids are lowercase letters, digits and dashes, starting with a letter or digit.');
  expect(oneLine(gw("idea", "acme", "x", "--id", "My_Play").err)).toContain("ids are lowercase letters, digits and dashes");
  const domain = gw("client", "add", "beta", "--domain", "not a domain");
  expect(domain.code).toBe(2);
  expect(oneLine(domain.err)).toBe('gw: "not a domain" isn\'t a web domain; one looks like acme.com.');
  // Not a user mistake: a directory where a file should be.
  const internal = gw("client", "gold", "acme", "cw", "--csv", root);
  expect(internal.code).toBe(1);
  expect(oneLine(internal.err)).toBe("gw: internal error: EISDIR: illegal operation on a directory, read (set GW_DEBUG=1 for the stack)");
  const debug = gwEnv({ GW_DEBUG: "1" }, "client", "gold", "acme", "cw", "--csv", root);
  expect(debug.err).toContain("    at ");
  // A corrupt play file is still one line.
  writeFileSync(join(root, "plays", "acme", "p-01", "state.json"), "{not json");
  const corrupt = gw("show", ref);
  expect(corrupt.code).toBe(1);
  oneLine(corrupt.err);
}, 60_000);

test("client usage comes from the help text; empty and unconfirmed results say so on the right stream", () => {
  root = mkdtempSync(join(tmpdir(), "gw-cli-"));
  gw("init");
  const frob = gw("client", "frob");
  expect(frob.code).toBe(2);
  expect(frob.err).toBe('gw: Unknown client subcommand "frob".\nnext: gw help client\ndocs: https://docs.greenware.sh/reference/troubleshooting#a-mistyped-command-or-flag\n');
  const usage = gw("help", "client").out;
  for (const sub of ["add", "research", "login", "pin", "functions", "status", "refresh", "standard", "standards", "decide", "decisions", "gold", "suppression", "list"]) {
    expect(usage).toContain(`gw client ${sub}`);
  }
  expect(gw("client", "lst").err).toContain("Did you mean `gw client list`?");
  expect(gw("client", "list").out).toBe("No clients yet.\nnext: gw client add <id> --domain <company.com>   # or gw start\n");
  gw("client", "add", "acme", "--workspace-id", "ws_demo");
  const csv = join(root, "s.csv");
  writeFileSync(csv, "domain\na.com\n");
  const unsaved = gw("client", "suppression", "acme", "customers", "--csv", csv);
  expect(unsaved.code).toBe(1);
  expect(unsaved.err).toBe(`gw: Not saved: a person confirms each suppression list. Ask the user to run this in their own terminal and answer its prompt (don't pass --yes):\n  gw client suppression acme customers --csv ${csv}\ndocs: https://docs.greenware.sh/reference/troubleshooting\n`);
  expect(unsaved.out).not.toContain("Not saved");
  // --yes stands in for a person at a keyboard: an agent's shell has none, so it is refused and nothing is saved.
  const forced = gw("client", "suppression", "acme", "customers", "--csv", csv, "--yes");
  expect(forced.code).toBe(2);
  expect(forced.err).toContain("--yes needs a terminal");
  expect(forced.err).toContain("\n  gw client suppression acme customers --csv <file>");
  expect(existsSync(join(root, "clients", "acme", "suppression"))).toBe(false);
  const login = gw("client", "login", "acme", "--yes");
  expect(login.code).toBe(2);
  expect(login.err).toContain("--yes needs a terminal");
  expect(login.err).toContain("\n  gw client login acme");
}, 60_000);

test("terminal-only commands refuse without a terminal instead of hanging an agent", () => {
  const ref = twinPlay();
  const watch = gw("watch", ref);
  expect(watch.code).toBe(2);
  expect(oneLine(watch.err)).toBe(`gw: watch needs a terminal; poll gw show ${ref} (or gw status --json)`);
  expect(gw("status", "--watch").code).toBe(2);
  expect(gw("status", "--watch").err).toContain("gw status --json");
  for (const popup of ["inbox", "gates", "idea", "client"]) {
    const r = gw("herdr", popup);
    expect(r.code).toBe(2);
    expect(r.err).toContain("needs a terminal; use gw answer / gw approve / gw idea");
  }
  // herdr open on a factory that doesn't run in Herdr would open a real tab: refused.
  const open = gw("herdr", "open", ref);
  expect(open.code).toBe(1);
  expect(open.err).toContain("herdr open needs runner=herdr");
}, 60_000);

test("gw client research and functions keep progress off stdout", () => {
  twinPlay();
  const r = gw("client", "research", "acme", "--domain", "acme.com");
  expect(r.code).toBe(0);
  expect(r.err).toContain("Checking the Clay login for acme");
  expect(r.out).not.toContain("Checking the Clay login");
  expect(r.out).toContain("research brief:");
  expect(r.out).toContain("Function shortlist");
  const facts = join(root, "clients", "acme", "research");
  expect(JSON.parse(readFileSync(join(facts, "deals-profile.json"), "utf8")).fields).toContainEqual(expect.objectContaining({ id: "opportunity_type" }));
  expect(JSON.parse(readFileSync(join(facts, "activities-summary.json"), "utf8")).activity[0].groups[0].source).toBe("GONG");
  expect(JSON.parse(readFileSync(join(facts, "signals.json"), "utf8")).signals[0].signal.type).toBe("JobChange");
  const fns = gw("client", "functions", "acme", "--force");
  expect(fns.out).toContain("Function shortlist");
  expect(fns.out).not.toContain("Reading acme's Clay functions");
  expect(fns.err).toContain("Reading acme's Clay functions");
}, 60_000);
