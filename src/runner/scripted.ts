import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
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
    let src = join(SCRIPTED_DIR, this.scenario, ctx.stage);
    // A scenario that records only some stages names the scenario that plays the rest in its `base` file.
    const base = join(SCRIPTED_DIR, this.scenario, "base");
    if (!existsSync(src) && existsSync(base)) src = join(SCRIPTED_DIR, readFileSync(base, "utf8").trim(), ctx.stage);
    if (!existsSync(src)) return { ok: false, error: `no scripted fixture for ${this.scenario}/${ctx.stage}` };
    // A Clarify follow-up round plays clarify/round-<n>/ when the scenario records one; otherwise it asks
    // nothing new and keeps the person's answers.
    const round = ctx.play.clarifyRounds + 1;
    if (ctx.stage === "clarify" && round > 1) {
      src = join(src, `round-${round}`);
      if (!existsSync(src)) {
        const file = join(ctx.dir, "questions.json");
        writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), round }, null, 2));
        ctx.onEvent?.("agent.tool", { name: "Write", input: { file_path: "questions.json" } });
        ctx.onEvent?.("agent.result", { ok: true, scripted: true });
        return { ok: true, sessionId: `scripted-${ctx.stage}-${ctx.attempt}` };
      }
    }
    for (const name of readdirSync(src)) {
      if (name === "script.ts" || /^round-\d+$/.test(name)) continue;
      cpSync(join(src, name), join(ctx.dir, name), { recursive: true });
      ctx.onEvent?.("agent.tool", { name: "Write", input: { file_path: name } });
    }
    // A fixture may drive Clay like an agent would (through `gw clay`, so clayx and the twin apply).
    const script = join(src, "script.ts");
    if (existsSync(script)) {
      const r = Bun.spawnSync([process.execPath, script], { cwd: ctx.dir, env: { ...process.env, ...ctx.env }, stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) return { ok: false, error: `scripted ${ctx.stage} script failed: ${stderrTail(r.stderr.toString())}` };
    }
    // A recorded contract names the play it was recorded for; an agent writes the play it is running.
    const contractFile = join(ctx.dir, "contract.json");
    if (existsSync(contractFile)) {
      const contract = JSON.parse(readFileSync(contractFile, "utf8")) as { play?: string };
      const play = `${ctx.play.client}/${ctx.play.id}`;
      if (contract.play !== play) writeFileSync(contractFile, JSON.stringify({ ...contract, play }, null, 2) + "\n");
    }
    ctx.onEvent?.("agent.result", { ok: true, scripted: true });
    return { ok: true, sessionId: `scripted-${ctx.stage}-${ctx.attempt}` };
  }
}
