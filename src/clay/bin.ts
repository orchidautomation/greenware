import { join, resolve } from "node:path";
import { stateDir } from "../core/factory.ts";

/**
 * Greenware's own Clay CLI: the pinned release, installed in the state folder and run by full path (ORCHID 591).
 * It is never the `clay` on PATH, which belongs to the person (Clay's own installer, any version, updating itself),
 * so the two never fight over one name.
 */
export function privateClayLauncher(): string {
  return join(stateDir(), "clay-cli", "bin", "clay");
}

/**
 * The Clay CLI every Greenware call runs: GW_CLAY_BIN when a person set it, otherwise Greenware's own. A relative
 * GW_CLAY_BIN counts from the folder gw runs in, and is made absolute here: calls start in different folders (the play's,
 * Greenware's own), and each must run the program the version check checked.
 */
export function clayBin(): string {
  const bin = process.env.GW_CLAY_BIN ?? privateClayLauncher();
  return bin.includes("/") ? resolve(bin) : bin;
}

/** GW_CLAY_BIN for a gw started in another folder (a stage's, a background run): the same program clayBin names here. */
export function clayBinEnv(): { GW_CLAY_BIN?: string } {
  return process.env.GW_CLAY_BIN === undefined ? {} : { GW_CLAY_BIN: clayBin() };
}
