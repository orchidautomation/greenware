import { cpSync, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE_ROOT } from "../core/factory.ts";
import type { Runner, StageContext, StageRunResult } from "./types.ts";
import { stderrTail } from "./stderr.ts";

export const SCRIPTED_DIR = join(PACKAGE_ROOT, "fixtures", "scripted");

/**
 * Deterministic runner for tests, demos and CI: copies recorded stage artifacts from
 * fixtures/scripted/<scenario>/<stage>/ into the play folder. No model, no network.
 */
export class ScriptedRunner implements Runner {
  readonly name = "scripted";
  constructor(private readonly scenario = process.env.GW_SCENARIO ?? "lookalikes") {}

  async runStage(ctx: StageContext): Promise<StageRunResult> {
    const src = join(SCRIPTED_DIR, this.scenario, ctx.stage);
    if (!existsSync(src)) return { ok: false, error: `no scripted fixture for ${this.scenario}/${ctx.stage}` };
    for (const name of readdirSync(src)) {
      if (name === "script.ts") continue;
      cpSync(join(src, name), join(ctx.dir, name), { recursive: true });
      ctx.onEvent?.("agent.tool", { name: "Write", input: { file_path: name } });
    }
    // A fixture may drive Clay like an agent would (through `gw clay`, so clayx and the twin apply).
    const script = join(src, "script.ts");
    if (existsSync(script)) {
      const r = Bun.spawnSync([process.execPath, script], { cwd: ctx.dir, env: { ...process.env, ...ctx.env }, stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) return { ok: false, error: `scripted ${ctx.stage} script failed: ${stderrTail(r.stderr.toString())}` };
    }
    ctx.onEvent?.("agent.result", { ok: true, scripted: true });
    return { ok: true, sessionId: `scripted-${ctx.stage}-${ctx.attempt}` };
  }
}
