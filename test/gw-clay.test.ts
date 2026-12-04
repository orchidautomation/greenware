/**
 * `gw clay` called in-process (src/cli/gw-clay.ts), as the scripted fixtures call it: the stage-proof check still keeps
 * a stage call inside the stage the engine started. Only the engine's own proof passes; a forged or missing one is
 * refused before Clay is called, exactly as through the `gw` shim (test/cli.test.ts covers the real process).
 */
import { afterEach, expect, test } from "bun:test";
import { advance } from "../src/core/engine.ts";
import { createPlay } from "../src/core/play.ts";
import { gwClay, type GwClayResult } from "../src/cli/gw-clay.ts";
import type { Runner, StageContext, StageRunResult } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

const KEYS = ["GW_HOME", "GW_CLIENT", "GW_PLAY", "GW_STAGE", "GW_STAGE_PROOF"] as const;
const saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
let t: TempFactory | undefined;
afterEach(() => {
  for (const k of KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
  t?.cleanup();
  t = undefined;
});

/** Runs gwClay with exactly this stage environment (unset keys are removed), then restores nothing: afterEach does. */
function callAs(env: Record<string, string | undefined>, args: string[]): GwClayResult {
  for (const k of KEYS) env[k] === undefined ? delete process.env[k] : (process.env[k] = env[k]);
  return gwClay(args);
}

const errorCode = (r: GwClayResult) => JSON.parse(r.stderr.trim()).error.code as string;

/** A stage agent that, while the engine runs its stage, calls `gw clay --help` with the given proofs, then stops. */
class Probe implements Runner {
  readonly name = "probe";
  readonly results: Record<string, GwClayResult> = {};
  async runStage(ctx: StageContext): Promise<StageRunResult> {
    const proof = ctx.env.GW_STAGE_PROOF!;
    expect(proof).toMatch(/\S/);
    this.results.forged = callAs({ ...ctx.env, GW_STAGE_PROOF: proof.replace(/.$/, (c) => (c === "0" ? "1" : "0")) }, ["--help"]);
    this.results.missing = callAs({ ...ctx.env, GW_STAGE_PROOF: undefined }, ["--help"]);
    this.results.empty = callAs({ ...ctx.env, GW_STAGE_PROOF: "" }, ["--help"]);
    this.results.genuine = callAs({ ...ctx.env }, ["--help"]);
    return { ok: false, error: "probe done" };
  }
}

test("in-process gw clay refuses a forged, missing or empty stage proof and accepts the engine's own", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "proof-01" });
  const probe = new Probe();
  await advance(t.f, ref, { runner: probe });
  for (const name of ["forged", "missing", "empty"]) {
    const r = probe.results[name]!;
    expect({ name, exitCode: r.exitCode, stdout: r.stdout }).toEqual({ name, exitCode: 77, stdout: "" });
    expect(errorCode(r)).toBe("untrusted_stage");
  }
  expect(probe.results.genuine!.exitCode).toBe(0);
  expect(probe.results.genuine!.stdout).toMatch(/\S/);
});

test("in-process gw clay refuses a stage that names no play, and resolves a person's call by --client", () => {
  t = tempFactory();
  const noPlay = callAs({ GW_HOME: t.f.root, GW_STAGE: "build" }, ["--help"]);
  expect(noPlay.exitCode).toBe(77);
  expect(errorCode(noPlay)).toBe("stage_without_play");
  const unknown = callAs({ GW_HOME: t.f.root }, ["--client", "nobody", "--help"]);
  expect(unknown.exitCode).toBe(2);
  expect(errorCode(unknown)).toBe("unknown_client");
  const person = callAs({ GW_HOME: t.f.root }, ["--client", "acme", "--help"]);
  expect(person.exitCode).toBe(0);
});
