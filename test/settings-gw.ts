/**
 * The `gw` command with the sample play's Plan and Build replaced (settings-play.ts), for a test that runs what gw prints.
 * PLAY_EXTRA holds the prereqs.json fields Plan adds; with a setting among them, Build makes the settings step.
 */
import { loadFactory } from "../src/core/factory.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { buildSettings, planWith } from "./settings-play.ts";

const extra = JSON.parse(process.env.PLAY_EXTRA ?? "{}") as { external?: { setting?: unknown }[] };
const settings = Boolean(extra.external?.some((x) => x.setting));
const own = ScriptedRunner.prototype.runStage;
let inside = false;
ScriptedRunner.prototype.runStage = async function (ctx) {
  if (inside || (ctx.stage !== "plan" && !(ctx.stage === "build" && settings))) return own.call(this, ctx);
  inside = true; // the replacement starts from the sample stage
  try {
    return await (ctx.stage === "plan" ? planWith(extra, settings) : buildSettings(() => loadFactory(process.cwd())))(ctx);
  } finally {
    inside = false;
  }
};
await import("../src/cli/main.ts");
