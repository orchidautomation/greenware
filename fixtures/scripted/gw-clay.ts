// How the scripted Build and Verify fixtures call `gw clay`, as a stage agent would. Run from the play folder, with the
// stage environment the engine sets (GW_PLAY, GW_STAGE, GW_STAGE_PROOF, GW_HOME).
//
// By default the call runs in this process: the same gwClay the `gw clay` command runs, so target resolution, the
// stage-proof check and clayx all apply, without starting a new `gw` (which loads the whole CLI) about 30 times per
// Gate A → Gate B pass. GW_FIXTURE_CLAY=process calls the factory's real `gw` shim instead; the CLI end-to-end test
// (test/cli.test.ts) sets it so one whole pass still crosses the real process boundary.
import { gwClay, type GwClayResult } from "../../src/cli/gw-clay.ts";

export function gwClayCall(args: string[]): GwClayResult {
  if (process.env.GW_FIXTURE_CLAY !== "process") return gwClay(args);
  const r = Bun.spawnSync(["gw", "clay", ...args], { stdout: "pipe", stderr: "pipe" });
  return { exitCode: r.exitCode ?? -1, stdout: r.stdout.toString(), stderr: r.stderr.toString() };
}
