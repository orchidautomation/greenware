/**
 * The `gw` command with the sample play's Plan and Build replaced by those of a kind of play (PLAY_KIND, ways-on.ts), for a
 * test that runs what gw prints.
 */
import { loadFactory } from "../src/core/factory.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type Kind, stages } from "./settings-play.ts";

const replaced = stages(process.env.PLAY_KIND as Kind, () => loadFactory(process.cwd()));
const own = ScriptedRunner.prototype.runStage;
let inside = false;
ScriptedRunner.prototype.runStage = async function (ctx) {
  const stage = inside ? undefined : replaced[ctx.stage];
  if (!stage) return own.call(this, ctx);
  inside = true; // the replacement starts from the sample stage
  try {
    return await stage(ctx);
  } finally {
    inside = false;
  }
};
await import("../src/cli/main.ts");
