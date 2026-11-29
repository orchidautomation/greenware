import { userInfo } from "node:os";
import { clayx } from "../clay/clayx.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { loadPlay, type PlayRef } from "./play.ts";

export function runPersonAction(f: Factory, ref: PlayRef, args: string[], confirmed: boolean) {
  if (process.env.GW_STAGE || process.env.GW_PLAY) throw new FactoryError("Workspace actions must be run by a person outside a stage session.");
  if (!confirmed) throw new FactoryError("Review the play and exact Clay arguments, then pass --confirm before -- to run this action.");
  loadPlay(f, ref);
  return clayx(args, { factory: f, client: loadClient(f, ref.client), stage: "human", play: ref, mode: f.config.clay, confirmedBy: userInfo().username });
}
