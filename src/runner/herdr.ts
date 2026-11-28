import { join } from "node:path";
import { writeAtomic } from "../core/fsutil.ts";
import { agentName, type AgentStatus, type Herdr, HerdrError } from "../herdr/cli.ts";
import { ensurePlayTab, herdrFor } from "../herdr/layout.ts";
import { maestroPane } from "../herdr/maestro.ts";
import { STAGE_ALLOWED_TOOLS, stageDisallowedTools, stageMcpTools } from "./headless.ts";
import type { Runner, StageContext, StageRunResult } from "./types.ts";

/** Interactive Claude Code flags: same tool policy as headless, minus -p/stream-json. */
export function interactiveClaudeArgs(ctx: StageContext): string[] {
  const args = [
    "--model",
    ctx.model,
    ...(ctx.effort ? ["--effort", ctx.effort] : []),
    "--permission-mode",
    "dontAsk",
    // No skills or slash commands: the user's skills are noise to a stage agent, and it can't run them anyway.
    "--disable-slash-commands",
    "--allowedTools",
    [...STAGE_ALLOWED_TOOLS, ...stageMcpTools(ctx.factory, ctx.stage)].join(","),
    "--disallowedTools",
    stageDisallowedTools(ctx).join(","),
  ];
  for (const d of ctx.readDirs) args.push("--add-dir", d);
  return args;
}

const SETTLED: AgentStatus[] = ["idle", "done"];

/**
 * Runs each stage as a real, interactive Claude Code session in a Herdr pane next to the play's viewer.
 * The engine still validates artifacts on disk; the pane is there so a human can watch or take over.
 */
export class HerdrRunner implements Runner {
  readonly name = "herdr";
  constructor(private readonly herdr?: Herdr) {}

  async runStage(ctx: StageContext): Promise<StageRunResult> {
    const h = this.herdr ?? herdrFor(ctx.factory);
    const timeout = ctx.factory.config.herdr.stageTimeoutMs;
    try {
      const play = ensurePlayTab(ctx.factory, h, ctx.play);
      const viewer = play.herdr.viewerPaneId!;
      if (play.herdr.stagePaneId) {
        // One live stage pane per play. The user may have closed it already.
        try {
          h.paneClose(play.herdr.stagePaneId);
        } catch {
          /* gone */
        }
      }

      // With a maestro (left), the right column is what's moving: the viewer on top, the stage agent under it.
      // Without one, the stage opens right of the viewer.
      const maestro = ctx.factory.config.herdr.maestro ? maestroPane(h, ctx.play) : null;
      const pane = maestro
        ? h.paneSplit(viewer, { direction: "down", ratio: 0.35, cwd: ctx.dir, env: ctx.env })
        : h.paneSplit(viewer, { direction: "right", ratio: 0.62, cwd: ctx.dir, env: ctx.env });
      // ≤32 chars: "gw-<play prefix>-<stage><attempt>-<4 random>", unique among live agents.
      const name = agentName(["gw", ctx.play.id.slice(0, 14), `${ctx.stage.slice(0, 3)}${ctx.attempt}`, Math.random().toString(36).slice(2, 6)]);
      ctx.updateHerdr?.({ stagePaneId: pane, stageAgent: name });
      try {
        h.paneRename(pane, `${ctx.stage} · attempt ${ctx.attempt}`);
      } catch {
        /* cosmetic */
      }

      const promptFile = join(ctx.dir, ".greenware", "prompts", `${ctx.stage}-${ctx.attempt}.md`);
      writeAtomic(promptFile, ctx.prompt);

      try {
        await h.agentStart(name, "claude", pane, interactiveClaudeArgs(ctx));
      } catch (e) {
        if (!(e instanceof HerdrError) || e.code !== "agent_not_ready") throw e;
        // Usually Claude Code's one-time folder trust prompt. Trusting the factory root covers every play.
        ctx.setAttention?.("Claude Code needs you in the stage pane (first run: trust the factory folder once)");
        const s = await h.agentWait(name, SETTLED, timeout);
        if (!SETTLED.includes(s)) return { ok: false, error: `stage agent did not become ready (${s})` };
        ctx.setAttention?.(null);
      }
      ctx.onEvent?.("agent.tool", { name: "herdr.agent.start", input: { agent: name, pane } });

      let status = await h.agentPrompt(
        name,
        `Read ${promptFile} and follow its instructions exactly. Write your outputs to files in this folder, then stop.`,
        [...SETTLED, "blocked"],
        timeout,
      );
      while (status === "blocked") {
        ctx.setAttention?.("The stage agent is waiting for you in its pane");
        status = await h.agentWait(name, SETTLED, timeout);
      }
      ctx.setAttention?.(null);
      ctx.onEvent?.("agent.result", { ok: SETTLED.includes(status), status, agent: name });
      // A pane that ended oddly stays up for inspection; the next attempt replaces it.
      if (!SETTLED.includes(status)) return { ok: false, error: `stage agent ended as ${status}` };
      // Stage panes live only while their stage runs: talking to a finished stage agent changes nothing.
      try {
        h.paneClose(pane);
      } catch {
        /* already closed by the user */
      }
      ctx.updateHerdr?.({ stagePaneId: undefined, stageAgent: undefined });
      return { ok: true, sessionId: name };
    } catch (e) {
      if (e instanceof HerdrError) return { ok: false, error: `herdr ${e.code}: ${e.message}` };
      throw e;
    }
  }
}
