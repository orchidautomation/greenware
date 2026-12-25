import { type ClayCallResult, clayx } from "../clay/clayx.ts";
import { assertStageContext, ClayTargetError, renderClayTargetError, resolveClayTarget, splitClientFlag } from "../clay/target.ts";
import { loadFactory } from "../core/factory.ts";
import { hideClayAnswer } from "../core/private-data.ts";

export interface GwClayResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** A Clay call's answer as a stage, a person's agent or a terminal may see it: without the credentials people typed into Clay (ORCHID-754). */
export function shownAnswer(r: ClayCallResult): GwClayResult {
  // Help and `--version` are text, and nothing of a client's is in them.
  return hideClayAnswer(r, { text: r.classified.help, read: r.classified.cls === "read" });
}

/**
 * `gw clay [--client <id>] …`: the whole command, as the CLI (and so the stage agents' shim) runs it. Which client,
 * stage and play the call runs as comes from GW_PLAY/GW_STAGE/GW_CLIENT or --client; an ambiguous factory is refused,
 * never guessed, and a stage call is refused unless GW_STAGE_PROOF proves the engine started that stage.
 *
 * It reads the factory and the environment on every call, like a fresh process would. The scripted fixtures call it
 * in-process instead of spawning `gw clay` (fixtures/scripted/gw-clay.ts).
 */
export function gwClay(rest: string[]): GwClayResult {
  const f = loadFactory();
  try {
    const { client, rest: args } = splitClientFlag(rest);
    const t = resolveClayTarget(f, { GW_PLAY: process.env.GW_PLAY, GW_STAGE: process.env.GW_STAGE, GW_CLIENT: process.env.GW_CLIENT }, { client });
    assertStageContext(f, t, process.env.GW_STAGE_PROOF);
    const r = clayx(args, { factory: f, client: t.client, stage: t.stage, play: t.play, mode: f.config.clay });
    return shownAnswer(r);
  } catch (e) {
    if (!(e instanceof ClayTargetError)) throw e;
    const r = renderClayTargetError(e);
    return { exitCode: r.exitCode, stdout: "", stderr: r.stderr };
  }
}
