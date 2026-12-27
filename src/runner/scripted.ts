import { cpSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BUN_RUN_FLAGS, PACKAGE_ROOT, playConfigFile, playConfigMessage } from "../core/factory.ts";
import type { StageId } from "../core/schemas.ts";
import type { Runner, StageContext, StageRunResult } from "./types.ts";
import { stderrTail } from "./stderr.ts";

export const SCRIPTED_DIR = join(PACKAGE_ROOT, "fixtures", "scripted");

/**
 * Deterministic runner for tests, demos and CI: copies recorded stage artifacts from
 * fixtures/scripted/<scenario>/<stage>/ into the play folder. No model, no network.
 */
export class ScriptedRunner implements Runner {
  readonly name = "scripted";
  /**
   * `overlay` is a folder shaped like a scenario (`<stage>/…`) that is checked before the bundled scenario: a stage it
   * holds replaces that stage's bundled folder whole (`gw bench` recordings), and any other stage is the scenario's.
   */
  constructor(private readonly scenario = process.env.GW_SCENARIO ?? "lookalikes", private readonly opts: { overlay?: string } = {}) {}

  /** The folder that plays a stage: the overlay's, else the scenario's, else the scenario's `base`; undefined when none records it. */
  private stageFolder(stage: StageId): string | undefined {
    const overlay = this.opts.overlay ? join(this.opts.overlay, stage) : undefined;
    if (overlay && existsSync(overlay)) return overlay;
    const own = join(SCRIPTED_DIR, this.scenario, stage);
    if (existsSync(own)) return own;
    // A scenario that records only some stages names the scenario that plays the rest in its `base` file.
    const base = join(SCRIPTED_DIR, this.scenario, "base");
    const inherited = existsSync(base) ? join(SCRIPTED_DIR, readFileSync(base, "utf8").trim(), stage) : undefined;
    return inherited && existsSync(inherited) ? inherited : undefined;
  }

  /** Whether this runner has recorded artifacts for the stage (a stage without them fails with "no scripted fixture"). */
  hasFixture(stage: StageId): boolean {
    return this.stageFolder(stage) !== undefined;
  }

  async runStage(ctx: StageContext): Promise<StageRunResult> {
    let src = this.stageFolder(ctx.stage);
    if (!src) return { ok: false, error: `no scripted fixture for ${this.scenario}/${ctx.stage}` };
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
      const config = playConfigFile(ctx.dir);
      if (config) return { ok: false, error: playConfigMessage(config) };
      const r = Bun.spawnSync([process.execPath, ...BUN_RUN_FLAGS, script], { cwd: ctx.dir, env: { ...process.env, ...ctx.env }, stdout: "pipe", stderr: "pipe" });
      if (r.exitCode !== 0) return { ok: false, error: `scripted ${ctx.stage} script failed: ${stderrTail(r.stderr.toString())}` };
    }
    // A recorded contract names the play it was recorded for; an agent writes the play it is running.
    const contractFile = join(ctx.dir, "contract.json");
    if (existsSync(contractFile)) {
      const contract = JSON.parse(readFileSync(contractFile, "utf8")) as { play?: string };
      const play = `${ctx.play.client}/${ctx.play.id}`;
      if (contract.play !== play) writeFileSync(contractFile, JSON.stringify({ ...contract, play }, null, 2) + "\n");
    }
    // A recorded handoff names the workflow and client it was recorded for; an agent writes the ones it documents.
    const readme = join(ctx.dir, "deliverables", "README.md");
    if (ctx.stage === "document" && existsSync(readme)) {
      const published = JSON.parse(readFileSync(join(ctx.dir, "published.json"), "utf8")) as { workflowId?: string };
      const ops = existsSync(join(ctx.dir, "ops.md")) ? readFileSync(join(ctx.dir, "ops.md"), "utf8") : "";
      const live = [...new Set(ops.split("## Still live; unpublish in Clay")[1]?.match(/\bwf_[A-Za-z0-9]+/g) ?? [])];
      const text = readFileSync(readme, "utf8").replaceAll("<workflow>", published.workflowId ?? "<workflow>").replaceAll("<client>", ctx.play.client);
      writeFileSync(readme, text.replace("<still-live>", live.length ? ` Still live, so a person unpublishes in Clay: ${live.join(", ")}.` : ""));
      // What a play costs differs with each run of it, so the brief copies ops.md's own lines, as an agent would.
      const maker = join(ctx.dir, "deliverables", "briefs", "decision-maker.md");
      if (existsSync(maker)) writeFileSync(maker, readFileSync(maker, "utf8").replace("<cost>", () => /^- What it costs once live:\n((?:  - .*\n)+)/m.exec(ops)?.[1]!.replace(/^  /gm, "").trimEnd() ?? "Not known: ops.md doesn't say."));
    }
    ctx.onEvent?.("agent.result", { ok: true, scripted: true });
    return { ok: true, sessionId: `scripted-${ctx.stage}-${ctx.attempt}` };
  }
}
