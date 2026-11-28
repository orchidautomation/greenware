import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tempFactory } from "./helpers.ts";

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
let root = "";
afterEach(() => root && rmSync(root, { recursive: true, force: true }));

function gw(...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], {
    env: { ...process.env, GW_HOME: root, GW_RUNNER: "scripted", GW_CLAY: "twin" },
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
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
  expect(status.out).toMatch(/acme\/lookalikes-01\s+✓\s+\?/);

  const answered = gw("answer", "acme/lookalikes-01", "--defaults");
  expect(answered.code).toBe(0);
  expect(answered.out).toContain("Gate A · gate");

  const clay = Bun.spawnSync(["bun", MAIN, "clay", "workflows", "create"], {
    env: { ...process.env, GW_HOME: root, GW_CLAY: "twin", GW_PLAY: "acme/lookalikes-01", GW_STAGE: "plan" },
  });
  expect(clay.exitCode).toBe(77);

  const approved = gw("approve", "acme/lookalikes-01", "--gate", "A");
  expect(approved.code).toBe(0);
  expect(approved.out).toContain("Gate B · gate"); // Build → Verify → Audit ran on the twin

  const published = gw("approve", "acme/lookalikes-01", "--gate", "B");
  expect(published.code).toBe(0);
  expect(published.out).toContain("done");
}, 60_000);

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
  expect(r.out).toContain("Clarify · waiting_human");
});

test("gw doctor reports what is missing and how to fix it", () => {
  root = mkdtempSync(join(tmpdir(), "gw-cli-"));
  gw("init", "--clay", "live");
  gw("client", "add", "acme");
  const r = Bun.spawnSync(["bun", MAIN, "doctor"], { env: { ...process.env, GW_HOME: root, GW_CLAY_BIN: "/nonexistent/clay" } });
  const out = r.stdout.toString();
  expect(r.exitCode).toBe(1);
  expect(out).toContain("✓ factory");
  expect(out).toContain("✗ client acme");
  expect(out).toContain("no clayWorkspaceId pinned");
});

test("gw idea refuses an unpinned client; reading, stop and retry are wired", () => {
  root = mkdtempSync(join(tmpdir(), "gw-cli-"));
  gw("init", "--runner", "scripted", "--clay", "twin");
  gw("client", "add", "nopin");
  const refused = gw("idea", "nopin", "lookalikes");
  expect(refused.code).toBe(1);
  expect(refused.err).toContain("gw client pin nopin");
  gw("client", "add", "acme", "--workspace-id", "ws_demo");
  const idea = gw("idea", "acme", "start a play where we target software companies for their new MCP launch");
  expect(idea.out).toContain("acme/target-software-companies-for-their-new-01  Clarify · waiting_human");
  const ref = "acme/target-software-companies-for-their-new-01";
  expect(gw("questions", ref).out).toContain("How the agent read your idea");
  expect(gw("answer", ref, "reading", "the client's own MCP launch").code).toBe(0);
  expect(gw("questions", ref).out).toContain("answer:  the client's own MCP launch");
  const stopped = gw("stop", ref, "--comment", "practice run");
  expect(stopped.out).toContain("stopped · Stopped by");
  expect(stopped.out).toContain(`next: Resume: gw retry ${ref}`);
  expect(gw("retry", ref).out).toContain("Clarify · waiting_human");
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
  expect(onMain.ok && onMain.steps.map((x) => x.argv.slice(3).join(" "))).toEqual(["pull --ff-only", ""]);
  sh("checkout", "-q", "--detach");
  const detached = updatePlan(root);
  expect(detached.ok && detached.steps.map((x) => x.argv.slice(3).join(" "))).toEqual(["fetch origin", "checkout --detach origin/main", ""]);
  sh("checkout", "-qb", "greenware/x");
  const branch = updatePlan(root);
  expect(!branch.ok && branch.reason).toContain("on branch greenware/x");
  await Bun.write(join(root, "a.ts"), "2\n");
  const dirty = updatePlan(root);
  expect(!dirty.ok && dirty.reason).toContain("1 uncommitted change");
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

test("gw doctor flags a Herdr older than 0.9.4 (it cuts long launch lines silently)", async () => {
  const { herdrCheck } = await import("../src/cli/doctor.ts");
  const old = herdrCheck("herdr 0.9.3", true);
  expect(old.ok).toBeNull();
  expect(old.detail).toContain("older than 0.9.4");
  expect(old.fix).toContain("update Herdr");
  expect(herdrCheck("herdr 0.9.4", true)).toMatchObject({ ok: true, detail: "herdr 0.9.4 · server running" });
  expect(herdrCheck("herdr 0.10.0", false).ok).toBeNull();
  expect(herdrCheck("herdr 0.10.0", false).detail).not.toContain("older");
  expect(herdrCheck(null, false).detail).toBe("not installed (optional)");
});
