import { classify } from "../clay/classes.ts";
import { argParts, type ClayCallResult, clayx, errorEnvelope, EXIT_DENIED, factoryAudiences } from "../clay/clayx.ts";
import { assertStageContext, ClayTargetError, renderClayTargetError, resolveClayTarget, splitClientFlag } from "../clay/target.ts";
import { loadFactory } from "../core/factory.ts";
import { checkedAudienceUpdate, PersonNeeded, StartRefused } from "../core/live-lists.ts";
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
 *
 * A person's new filter for an audience live plays run on throws PersonNeeded until `agreed` answers it.
 */
export function gwClay(rest: string[], agreed?: string): GwClayResult {
  const f = loadFactory();
  try {
    const { client, rest: args } = splitClientFlag(rest);
    const t = resolveClayTarget(f, { GW_PLAY: process.env.GW_PLAY, GW_STAGE: process.env.GW_STAGE, GW_CLIENT: process.env.GW_CLIENT }, { client });
    assertStageContext(f, t, process.env.GW_STAGE_PROOF);
    // One this factory didn't make is refused by clayx whatever the answer, so nobody is asked about it.
    const { path } = classify(args);
    const checked = t.stage === "human" && path.join(" ") === "audiences update" && factoryAudiences(f, t.client).some((a) => argParts(args, path.length).positionals.includes(a.id));
    if (checked) checkedAudienceUpdate(f, t.client.id, args, agreed);
    const r = clayx(args, { factory: f, client: t.client, stage: t.stage, play: t.play, mode: f.config.clay, ...(checked ? { audienceChecked: true as const } : {}) });
    return shownAnswer(r);
  } catch (e) {
    if (e instanceof StartRefused && !(e instanceof PersonNeeded)) return { exitCode: EXIT_DENIED, stdout: "", stderr: errorEnvelope("audience_update_refused", e.message) };
    if (!(e instanceof ClayTargetError)) throw e;
    const r = renderClayTargetError(e);
    return { exitCode: r.exitCode, stdout: "", stderr: r.stderr };
  }
}
