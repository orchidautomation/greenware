import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import known from "../src/clay/commands.json" with { type: "json" };
import { clayx, EXIT_DENIED } from "../src/clay/clayx.ts";
import { resolveClayTarget } from "../src/clay/target.ts";
import { runDoctor } from "../src/cli/doctor.ts";
import { runUpdate, updateBlockers } from "../src/cli/update.ts";
import { advance, stageEnv } from "../src/core/engine.ts";
import { addClient, diskRunner, loadClient, loadFactory, setDiskRunner } from "../src/core/factory.ts";
import { acquireLease, newRunId } from "../src/core/lease.ts";
import { createPlay, listPlaysWithProblems, loadPlay } from "../src/core/play.ts";
import { FactoryConfig } from "../src/core/schemas.ts";
import { setupHerdr } from "../src/herdr/commands.ts";
import { Herdr } from "../src/herdr/cli.ts";
import { runWatch } from "../src/herdr/watch.ts";
import { HeadlessRunner } from "../src/runner/headless.ts";
import { HerdrRunner } from "../src/runner/herdr.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const ENV_KEYS = ["GW_CLIENT", "GW_CLAY", "GW_RUNNER", "GW_CLAY_BIN", "GW_HOME", "HOME", "XDG_CONFIG_HOME", "FAKE_HERDR_LOG", "FAKE_HERDR_SCRIPT"] as const;
const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
let t: TempFactory | undefined;
const scratch: string[] = [];
afterEach(() => {
  t?.cleanup();
  t = undefined;
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k];
    else process.env[k] = saved[k];
  }
});

function gw(env: Record<string, string>, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { env: { ...process.env, GW_NO_UPDATE_CHECK: "1", ...env } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function scratchDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "gw-s6-"));
  scratch.push(dir);
  return dir;
}

describe("an exported GW_CLIENT can't leak into a stage (GREE-17 #6)", () => {
  test("the stage environment names the play's own client, so gw clay resolves it whatever the shell exported", () => {
    t = tempFactory();
    addClient(t.f, { id: "beta", clayWorkspaceId: "ws_demo2" });
    const play = loadPlay(t.f, createPlay(t.f, "acme", "lookalikes"));
    const env = { GW_CLIENT: "beta", ...stageEnv(t.f, play) };
    expect(env.GW_CLIENT).toBe("acme");
    expect(resolveClayTarget(t.f, env).client.id).toBe("acme");
  });

  test("a headless agent started from a shell with GW_CLIENT=beta sees the play's client", async () => {
    t = tempFactory();
    addClient(t.f, { id: "beta", clayWorkspaceId: "ws_demo2" });
    process.env.GW_CLIENT = "beta";
    const bin = join(t.f.root, "fake-claude");
    writeFileSync(bin, "#!/usr/bin/env bash\ncat > /dev/null\necho \"$GW_CLIENT\" > \"" + t.f.root + "/seen-client.txt\"\necho '{\"type\":\"result\",\"subtype\":\"success\",\"is_error\":false}'\n");
    chmodSync(bin, 0o755);
    await advance(t.f, createPlay(t.f, "acme", "lookalikes"), { runner: new HeadlessRunner(bin), maxSteps: 1 });
    expect(readFileSync(join(t.f.root, "seen-client.txt"), "utf8").trim()).toBe("acme");
  });

  test("Herdr stage panes and the maestro are started with the play's client", async () => {
    t = tempFactory();
    const log = join(t.f.root, "herdr-calls.log");
    writeFileSync(log, "");
    process.env.FAKE_HERDR_LOG = log;
    process.env.FAKE_HERDR_SCRIPT = "{}";
    const play = createPlay(t.f, "acme", "lookalikes off closed-won");
    const herdr = new Herdr({ bin: join(import.meta.dir, "fake-herdr.ts") });
    await runWatch(t.f, play, { drive: true, herdr, paneId: "w1:p1", maxTicks: 1, intervalMs: 5, render: () => {} });
    await advance(t.f, play, { runner: new HerdrRunner(herdr), maxSteps: 1 });
    const splits = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]).filter((c) => c[0] === "pane" && c[1] === "split");
    expect(splits.length).toBeGreaterThanOrEqual(2);
    for (const s of splits) expect(s.join(" ")).toContain("GW_CLIENT=acme");
  });
});

test("Herdr stage panes and the maestro get the play folder as gw names it for PWD, in a linked factory too", async () => {
  for (const linked of [false, true]) {
    t = tempFactory();
    const log = join(t.f.root, "herdr-calls.log");
    writeFileSync(log, "");
    process.env.FAKE_HERDR_LOG = log;
    process.env.FAKE_HERDR_SCRIPT = "{}";
    let f = t.f;
    if (linked) {
      f = { ...t.f, root: join(scratchDir(), "factory") };
      symlinkSync(t.f.root, f.root);
    }
    const play = createPlay(f, "acme", "lookalikes off closed-won");
    const herdr = new Herdr({ bin: join(import.meta.dir, "fake-herdr.ts") });
    await runWatch(f, play, { drive: true, herdr, paneId: "w1:p1", maxTicks: 1, intervalMs: 5, render: () => {} });
    const splits = () => readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]).filter((c) => c[0] === "pane" && c[1] === "split");
    const pwd = (c: string[]) => c.filter((a) => a.startsWith("PWD="));
    const maestro = splits();
    expect(maestro.length).toBeGreaterThanOrEqual(1);
    const stages = new HerdrRunner(herdr);
    // Whatever the stage's own env says.
    await advance(f, play, { runner: { name: "herdr", runStage: (ctx) => stages.runStage({ ...ctx, env: { ...ctx.env, PWD: "/elsewhere" } }) }, maxSteps: 1 });
    const stage = splits().slice(maestro.length);
    expect(stage.length).toBeGreaterThanOrEqual(1);
    const want = [`PWD=${join(f.root, "plays", "acme", play.id)}`];
    expect({ maestro: maestro.map(pwd), stage: stage.map(pwd) }).toEqual({ maestro: maestro.map(() => want), stage: stage.map(() => want) });
    t.cleanup();
  }
});

describe("a factory moved through git has no signing secret (GREE-17 #5)", () => {
  function clone() {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes");
    const dir = scratchDir();
    cpSync(t.f.root, dir, { recursive: true, filter: (p) => !p.includes(".greenware") });
    return { play, copy: { ...t.f, root: dir } };
  }

  test("loadPlay names the missing secret, and doesn't mint a new one that would hide it", () => {
    const { play, copy } = clone();
    expect(() => loadPlay(copy, play)).toThrow(/signing secret .*is missing/);
    expect(() => loadPlay(copy, play)).toThrow(/copy the original \.greenware\/secret/);
    expect(existsSync(join(copy.root, ".greenware", "secret"))).toBe(false);
  });

  test("with a different secret, the mismatch names both causes", () => {
    const { play, copy } = clone();
    mkdirSync(join(copy.root, ".greenware"), { recursive: true });
    writeFileSync(join(copy.root, ".greenware", "secret"), "ab".repeat(32));
    expect(() => loadPlay(copy, play)).toThrow(/modified outside the engine, or this factory's \.greenware\/secret isn't the one that signed it/);
  });

  test("gw status exits 1 with a warning and gw doctor fails, instead of calling the clone healthy", () => {
    const { play, copy } = clone();
    expect(listPlaysWithProblems(copy).unverified.map((p) => p.ref.id)).toEqual([play.id]);
    const status = gw({ GW_HOME: copy.root, GW_RUNNER: "scripted", GW_CLAY: "twin" }, "status");
    expect(status.code).toBe(1);
    expect(status.err).toContain("can't be run here");
    expect(status.err).toContain(".greenware/secret");
    expect(status.out).toContain(play.id);
    process.env.GW_HOME = copy.root;
    const checks = runDoctor();
    const check = checks.find((c) => c.name === "factory secret");
    expect(check?.ok).toBe(false);
    expect(check?.detail).toContain(play.id);
    expect(check?.fix).toContain("copy the original .greenware/secret");
    expect(checks.some((c) => c.name === "play signatures")).toBe(false); // said once, as the missing secret
  });

  test("a factory with its own secret is not flagged", () => {
    t = tempFactory();
    createPlay(t.f, "acme", "lookalikes");
    expect(listPlaysWithProblems(t.f).unverified).toEqual([]);
    expect(gw({ GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin" }, "status").code).toBe(0);
    process.env.GW_HOME = t.f.root;
    expect(runDoctor().some((c) => c.name === "factory secret" || c.name === "play signatures")).toBe(false);
  });
});

describe("gw update waits for running plays (GREE-17 #7, decision D6)", () => {
  test("a live run lease blocks the update and names the play", () => {
    t = tempFactory();
    process.env.GW_HOME = t.f.root;
    const ref = createPlay(t.f, "acme", "lookalikes");
    expect(updateBlockers()).toEqual([]);
    const lease = acquireLease(t.f, ref, newRunId());
    if ("busy" in lease) throw new Error("the lease should be free");
    try {
      const blockers = updateBlockers();
      expect(blockers).toHaveLength(1);
      expect(blockers[0]).toContain("acme/" + ref.id);
      expect(blockers[0]).toContain("pid " + process.pid);
      const err = console.error;
      const lines: string[] = [];
      console.error = (...a: unknown[]) => void lines.push(a.join(" "));
      try {
        expect(runUpdate("v9.9.9")).toBe(1);
      } finally {
        console.error = err;
      }
      expect(lines.join("\n")).toContain("acme/" + ref.id);
      expect(lines.join("\n")).toContain("not while plays are running");
    } finally {
      lease.release();
    }
    expect(updateBlockers()).toEqual([]);
  });

  test("a lease whose process is gone doesn't block it", () => {
    t = tempFactory();
    process.env.GW_HOME = t.f.root;
    mkdirSync(join(t.f.root, ".greenware", "locks"), { recursive: true });
    const now = new Date().toISOString();
    writeFileSync(join(t.f.root, ".greenware", "locks", "acme--old.lock"), JSON.stringify({ pid: 999999, host: require("node:os").hostname(), runId: "r", startedAt: now, heartbeatAt: now }) + "\n");
    expect(updateBlockers()).toEqual([]);
  });

  test("the installer refuses the same way", () => {
    t = tempFactory();
    const state = scratchDir();
    const app = scratchDir();
    writeFileSync(join(state, "factory"), t.f.root + "\n");
    const ref = createPlay(t.f, "acme", "lookalikes");
    const lease = acquireLease(t.f, ref, newRunId());
    if ("busy" in lease) throw new Error("the lease should be free");
    try {
      const r = Bun.spawnSync(["sh", join(import.meta.dir, "..", "scripts", "install.sh")], {
        env: { ...process.env, GREENWARE_STATE_DIR: state, GREENWARE_HOME: app, GREENWARE_TARBALL: "/nonexistent" },
      });
      expect(r.exitCode).toBe(1);
      expect(r.stderr.toString()).toContain("not while plays are running");
      expect(r.stderr.toString()).toContain("acme/" + ref.id);
    } finally {
      lease.release();
    }
  });
});

describe("the pinned Clay CLI is enforced when clayx runs (GREE-16 #15, GREE-17 #17)", () => {
  function fakeVersion(version: string) {
    t = tempFactory();
    t.f.config.clay = "live";
    const bin = join(t.f.root, "clay-" + version);
    const calls = join(t.f.root, "calls-" + version + ".txt");
    writeFileSync(bin, "#!/usr/bin/env bash\necho \"$*\" >> \"" + calls + "\"\n[ \"$1\" = \"--version\" ] && { echo " + version + "; exit 0; }\necho '{\"workspace\":{\"id\":\"ws_demo\"},\"data\":[]}'\n");
    chmodSync(bin, 0o755);
    process.env.GW_CLAY_BIN = bin;
    const client = loadClient(t.f, "acme");
    const play = createPlay(t.f, "acme", "Drift probe");
    const base = { factory: t.f, client, play, mode: "live" as const };
    return { base, calls: () => (existsSync(calls) ? readFileSync(calls, "utf8") : "") };
  }

  test("a CLI at another version still runs reads, but a write is refused before it runs", () => {
    const { base, calls } = fakeVersion("1.20.0");
    const read = clayx(["workflows", "list"], { ...base, stage: "human" });
    expect(read.exitCode).toBe(0);
    const write = clayx(["workflows", "create", "--name", "x"], { ...base, stage: "build" });
    expect(write.exitCode).toBe(EXIT_DENIED);
    expect(write.stderr).toContain("clay_version_mismatch");
    expect(write.stderr).toContain("1.20.0");
    expect(write.stderr).toContain("gw doctor --fix");
    expect(calls()).not.toContain("workflows create");
  });

  test("semver build metadata is the same release: 1.23.0+<build> runs writes; another release or a prerelease still can't", () => {
    const pinned = fakeVersion(`${known.version}+da85d35baf93`);
    expect(clayx(["workflows", "create", "--name", "x"], { ...pinned.base, stage: "build" }).exitCode).toBe(0);
    expect(pinned.calls()).toContain("workflows create");
    const [major, minor, patch] = known.version.split(".").map(Number);
    for (const other of [`${major}.${minor}.${patch! + 1}+da85d35baf93`, `${known.version}-beta.1`, `${known.version}-beta.1+da85d35`, `${known.version}+`]) {
      const { base, calls } = fakeVersion(other);
      const write = clayx(["workflows", "create", "--name", "x"], { ...base, stage: "build" });
      expect(write.exitCode, other).toBe(EXIT_DENIED);
      expect(write.stderr).toContain("clay_version_mismatch");
      expect(calls()).not.toContain("workflows create");
    }
  });

  test("the pinned version runs writes, and asks the binary for its version once", () => {
    const { base, calls } = fakeVersion(known.version);
    expect(clayx(["workflows", "create", "--name", "x"], { ...base, stage: "build" }).exitCode).toBe(0);
    clayx(["workflows", "create", "--name", "y"], { ...base, stage: "build" });
    expect(calls().split("\n").filter((l) => l === "--version")).toHaveLength(1);
  });
});

describe("environment overrides and factory.yaml (GREE-17 #10, #11)", () => {
  test("an unknown GW_CLAY or GW_RUNNER is refused with exit 2, never read as live", () => {
    t = tempFactory();
    for (const [key, value] of [["GW_CLAY", "TWIN"], ["GW_CLAY", "Twin"], ["GW_CLAY", "1"], ["GW_RUNNER", "Herdr"]] as const) {
      process.env[key] = value;
      expect(() => loadFactory(t!.f.root)).toThrow(key + " must be one of");
      delete process.env[key];
      const r = gw({ GW_HOME: t.f.root, [key]: value }, "status");
      expect(r.code).toBe(2);
      expect(r.err).toContain(key + " must be one of");
    }
    process.env.GW_CLAY = "twin";
    expect(loadFactory(t.f.root).config.clay).toBe("twin");
  });

  test("gw herdr setup changes only the runner key on disk, whatever GW_CLAY says in this shell", async () => {
    t = tempFactory();
    const file = join(t.f.root, "factory.yaml");
    writeFileSync(file, "# my factory\nschema: greenware.factory/v1\nrunner: headless\nclay: live # real clients\nmaxCreditsPerPlay: 250\n");
    const home = scratchDir();
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = join(home, ".config");
    process.env.GW_CLAY = "twin";
    process.env.FAKE_HERDR_LOG = join(home, "herdr.log");
    const f = loadFactory(t.f.root);
    expect(f.config.clay).toBe("twin");
    await setupHerdr(f);
    const text = readFileSync(file, "utf8");
    expect(text).toContain("clay: live # real clients");
    expect(text).toContain("# my factory");
    expect(text).toContain("maxCreditsPerPlay: 250");
    expect(diskRunner(t.f.root)).toBe("herdr");
    setDiskRunner(t.f.root, "headless");
    expect(readFileSync(file, "utf8")).toContain("runner: headless");
  });

  test("a misspelled setting is an error that names the one meant, at every level", () => {
    const parse = (extra: Record<string, unknown>) => FactoryConfig.safeParse({ schema: "greenware.factory/v1", ...extra });
    const message = (r: ReturnType<typeof parse>) => (r.success ? "" : r.error.issues.map((i) => i.message).join("; "));
    expect(message(parse({ maxCreditPerPlay: 50 }))).toContain('unknown key "maxCreditPerPlay"; did you mean "maxCreditsPerPlay"?');
    expect(message(parse({ maxBuildloops: 1 }))).toContain('did you mean "maxBuildLoops"?');
    expect(message(parse({ agents: { stageTimeoutMS: 1000 } }))).toContain('did you mean "stageTimeoutMs"?');
    expect(message(parse({ herdr: { maestroo: false } }))).toContain('did you mean "maestro"?');
    expect(message(parse({ completelyUnrelatedThing: 1 }))).toContain("valid keys:");
    expect(parse({ agents: { mcpStages: ["research"] } }).success).toBe(true);
  });

  test("a factory.yaml with a misspelled spend cap stops every command and names the fix", () => {
    t = tempFactory();
    const file = join(t.f.root, "factory.yaml");
    writeFileSync(file, readFileSync(file, "utf8") + "maxCreditPerPlay: 50\n");
    expect(() => loadFactory(t!.f.root)).toThrow(/factory\.yaml .* is invalid: .*did you mean "maxCreditsPerPlay"/);
    const r = gw({ GW_HOME: t.f.root }, "status");
    expect(r.code).toBe(1);
    expect(r.err).toContain("did you mean");
  });

  test("a headless stage timeout is on by default, the same 45 minutes as Herdr's", () => {
    const config = FactoryConfig.parse({ schema: "greenware.factory/v1" });
    expect(config.agents.stageTimeoutMs).toBe(45 * 60_000);
    expect(config.herdr.stageTimeoutMs).toBe(45 * 60_000);
    expect(FactoryConfig.parse({ schema: "greenware.factory/v1", agents: { stageTimeoutMs: 60_000 } }).agents.stageTimeoutMs).toBe(60_000);
  });
});
