import { heldConversions } from "./conversion.ts";
import type { Factory } from "./factory.ts";
import { publishSent } from "./gates.ts";
import { type MayLand, openInClay } from "./live-version.ts";
import { buildsFunction } from "./pipeline.ts";
import type { PlayState } from "./schemas.ts";

/**
 * What Clay may still put live for a play that is being ended, each with what the person does about it. The ledger says
 * what was sent and Clay what became of it, so it is asked at every stage, not only at Publish.
 */
export const stillOpen = (f: Factory, play: PlayState): MayLand[] =>
  buildsFunction(play.deliverable) ? heldConversions(f, play) : openInClay(f, play, publishSent(f, play) === "published");
