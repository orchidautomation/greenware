import { join } from "node:path";
import { writeAtomic } from "../core/fsutil.ts";
import { agentName, type AgentStatus, type Herdr, HerdrError } from "../herdr/cli.ts";
import { ensurePlayTab, herdrFor, openStagePane, stopStagePane } from "../herdr/layout.ts";
import { maestroPane } from "../herdr/maestro.ts";
import { TRUST_PROMPT } from "./claude-trust.ts";
import { NO_USER_HOOKS, SETTING_SOURCES, STAGE_FILESYSTEM_SETTINGS, stagePermissions } from "./headless.ts";
import type { Runner, StageContext, StageRunResult } from "./types.ts";

/**
 * Where a stage's Claude Code settings go: the factory's private .greenware folder, which stage agents can
 * neither read nor edit, so no agent can loosen its own rules.
 */
export function stageSettingsPath(ctx: StageContext): string {
  return join(ctx.factory.root, ".greenware", "stages", `${ctx.play.client}--${ctx.play.id}`, `${ctx.stage}-${ctx.attempt}.settings.json`);
}

/**
 * Interactive Claude Code flags: the same tool policy as headless, minus -p/stream-json. Herdr types this
 * line into the pane's shell, and a shell still starting up (macOS zsh sourcing its rc files) cuts a typed
 * line at 1024 bytes, so the long rule lists go in a settings file and the line stays short.
 */
export function interactiveClaudeArgs(ctx: StageContext): string[] {
  const { allow, deny } = stagePermissions(ctx);
  const settings = stageSettingsPath(ctx);
  writeAtomic(settings, `${JSON.stringify({ ...NO_USER_HOOKS, permissions: { ...STAGE_FILESYSTEM_SETTINGS, allow, deny } }, null, 2)}\n`);
  return [
    "--model",
    ctx.model,
    ...(ctx.effort ? ["--effort", ctx.effort] : []),
    "--permission-mode",
    "dontAsk",
    ...SETTING_SOURCES,
    // No skills or slash commands: the user's skills are noise to a stage agent, and it can't run them anyway.
    "--disable-slash-commands",
    "--strict-mcp-config",
    "--settings",
    settings,
  ];
}

/** Herdr types `claude <args>` into the pane; this is that line (POSIX-quoted), for length checks. */
export function typedLaunchLine(bin: string, args: string[]): string {
  const q = (a: string) => (/^[A-Za-z0-9_@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, "'\\''")}'`);
  return [bin, ...args].map(q).join(" ");
}

const SETTLED: AgentStatus[] = ["idle", "done"];

const ABORTED = Symbol("aborted");

/** `p`, or ABORTED as soon as `signal` aborts (the Herdr call itself is left to fail once its pane closes). */
function untilAbort<T>(p: Promise<T>, signal?: AbortSignal): Promise<T | typeof ABORTED> {
  if (!signal) return p;
  if (signal.aborted) {
    p.catch(() => {});
    return Promise.resolve(ABORTED);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(ABORTED);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(
      (v) => {
        signal.removeEventListener("abort", onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener("abort", onAbort);
        reject(e);
      },
    );
  });
}

function abortReason(signal?: AbortSignal): string {
  const r = signal?.reason;
  return r instanceof Error ? r.message : typeof r === "string" ? r : "the run was stopped";
}

/** What a play says while its stage pane waits on Claude Code's folder trust prompt. */
export const TRUST_ATTENTION =
  'Waiting on folder trust: switch to the stage pane and choose "Yes, I trust this folder" (that covers this play only; gw doctor --fix trusts the whole factory, so no play asks again)';

/**
 * While an agent starts, watch its pane for Claude Code's folder trust prompt and say so on the play at
 * once, instead of looking like a running stage until the start times out. Returns a stop function that
 * reports whether the prompt was seen.
 */
function watchForTrustPrompt(h: Herdr, pane: string, ctx: StageContext, everyMs: number): () => boolean {
  let seen = false;
  let stopped = false;
  const tick = async () => {
    while (!stopped) {
      await Bun.sleep(everyMs);
      if (stopped || seen) return;
      if (TRUST_PROMPT.test(await h.paneText(pane))) {
        seen = true;
        if (!stopped) ctx.setAttention?.(TRUST_ATTENTION);
      }
    }
  };
  void tick();
  return () => {
    stopped = true;
    return seen;
  };
}

/** What to do about a Herdr failure the person can fix (a stage agent that never started says nothing else). */
export function herdrHint(e: HerdrError): string {
  if (e.code !== "timeout" && !/timed out/i.test(e.message)) return "";
  return ". The stage agent never came up, and nothing was written. Open the stage pane in the play's Herdr tab: if Claude Code is asking you to sign in, trust the folder or pick a theme, answer it there; otherwise run `claude` once in your terminal to confirm it starts, and `gw doctor`. Then `gw retry` the play";
}

/**
 * Runs each stage as a real, interactive Claude Code session in a Herdr pane next to the play's viewer.
 * The engine still validates artifacts on disk; the pane is there so a human can watch or take over.
 */
export class HerdrRunner implements Runner {
  readonly name = "herdr";
  constructor(
    private readonly herdr?: Herdr,
    /** How often a starting stage pane is checked for the folder trust prompt. */
    private readonly trustPollMs = 2_000,
  ) {}

  async runStage(ctx: StageContext): Promise<StageRunResult> {
    const h = this.herdr ?? herdrFor(ctx.factory);
    const timeout = ctx.factory.config.herdr.stageTimeoutMs;
    try {
      const play = ensurePlayTab(ctx.factory, h, ctx.play);
      // One working pane per play (layout.ts): the previous attempt's, if it is still up, makes way for this
      // one in the same slot. With a maestro (left) it opens under the board; without one, right of it.
      const pane = openStagePane(h, {
        viewerPaneId: play.herdr.viewerPaneId!,
        previous: play.herdr.stagePaneId,
        withMaestro: Boolean(ctx.factory.config.herdr.maestro && maestroPane(h, ctx.play)),
        cwd: ctx.dir,
        env: ctx.env,
        stage: ctx.stage,
        attempt: ctx.attempt,
      });
      // ≤32 chars: "gw-<play prefix>-<stage><attempt>-<4 random>", unique among live agents.
      const name = agentName(["gw", ctx.play.id.slice(0, 14), `${ctx.stage.slice(0, 3)}${ctx.attempt}`, Math.random().toString(36).slice(2, 6)]);
      ctx.updateHerdr?.({ stagePaneId: pane, stageAgent: name });
      // A stage that fails keeps its pane, titled stopped, until the person retries or moves on.
      const failed = (error: string): StageRunResult => {
        stopStagePane(h, pane, ctx.stage, ctx.attempt);
        return { ok: false, error };
      };

      const promptFile = join(ctx.dir, ".greenware", "prompts", `${ctx.stage}-${ctx.attempt}.md`);
      writeAtomic(promptFile, ctx.prompt);

      // Stopped mid-stage (a signal to gw, gw stop --force): close the stage pane, which ends its agent.
      const interrupted = (): StageRunResult => {
        try {
          h.paneClose(pane);
        } catch {
          /* already closed */
        }
        ctx.updateHerdr?.({ stagePaneId: undefined, stageAgent: undefined });
        return { ok: false, interrupted: true, error: `interrupted: ${abortReason(ctx.signal)}` };
      };
      if (ctx.signal?.aborted) return interrupted();

      const stopWatching = watchForTrustPrompt(h, pane, ctx, this.trustPollMs);
      try {
        if ((await untilAbort(h.agentStart(name, "claude", pane, interactiveClaudeArgs(ctx)), ctx.signal)) === ABORTED) {
          stopWatching();
          return interrupted();
        }
        // The person accepted the prompt while the start waited: the stage runs on.
        if (stopWatching()) ctx.setAttention?.(null);
      } catch (e) {
        stopWatching();
        if (e instanceof HerdrError && e.code === "agent_start_input_failed") {
          return failed(`herdr couldn't type the stage's launch command into its pane (${e.message}); the pane's shell never reached its prompt. Check the stage pane, then gw retry.`);
        }
        if (!(e instanceof HerdrError) || e.code !== "agent_not_ready") throw e;
        // Usually Claude Code's folder trust prompt. Accepting it in the pane trusts this play's folder only;
        // trusting the factory root (gw doctor --fix) covers every play.
        ctx.setAttention?.(TRUST_PROMPT.test(await h.paneText(pane)) ? TRUST_ATTENTION : "Claude Code needs you in the stage pane");
        const s = await untilAbort(h.agentWait(name, SETTLED, timeout), ctx.signal);
        if (s === ABORTED) return interrupted();
        if (!SETTLED.includes(s)) return failed(`stage agent did not become ready (${s})`);
        ctx.setAttention?.(null);
      }
      ctx.onEvent?.("agent.tool", { name: "herdr.agent.start", input: { agent: name, pane } });

      let status = await untilAbort(
        h.agentPrompt(name, `Read ${promptFile} and follow its instructions exactly. Write your outputs to files in this folder, then stop.`, [...SETTLED, "blocked"], timeout),
        ctx.signal,
      );
      while (status === "blocked") {
        ctx.setAttention?.("The stage agent is waiting for you in its pane");
        status = await untilAbort(h.agentWait(name, SETTLED, timeout), ctx.signal);
      }
      if (status === ABORTED) return interrupted();
      ctx.setAttention?.(null);
      ctx.onEvent?.("agent.result", { ok: SETTLED.includes(status), status, agent: name });
      // A pane that ended oddly stays up for inspection; the next attempt replaces it.
      if (!SETTLED.includes(status)) return failed(`stage agent ended as ${status}`);
      // Stage panes live only while their stage runs: talking to a finished stage agent changes nothing.
      h.paneClose(pane); // a pane the user already closed is fine
      ctx.updateHerdr?.({ stagePaneId: undefined, stageAgent: undefined });
      return { ok: true, sessionId: name };
    } catch (e) {
      if (e instanceof HerdrError) return { ok: false, error: `herdr ${e.code}: ${e.message}${herdrHint(e)}` };
      throw e;
    }
  }
}
