import { join } from "node:path";
import { stateDir } from "../core/factory.ts";

/**
 * Greenware's own Clay CLI: the pinned release, installed in the state folder and run by full path (ORCHID 591).
 * It is never the `clay` on PATH, which belongs to the person (Clay's own installer, any version, updating itself),
 * so the two never fight over one name.
 */
export function privateClayLauncher(): string {
  return join(stateDir(), "clay-cli", "bin", "clay");
}

/** The Clay CLI every Greenware call runs: GW_CLAY_BIN when a person set it, otherwise Greenware's own. */
export function clayBin(): string {
  return process.env.GW_CLAY_BIN ?? privateClayLauncher();
}
