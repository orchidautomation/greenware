import { join } from "node:path";
import { shimExportCommand, shimPath } from "../core/factory.ts";
import { writeAtomic } from "../core/fsutil.ts";
import { agentName, type AgentStatus, type Herdr, HerdrError } from "../herdr/cli.ts";
import { ensurePlayTab, herdrFor, openStagePane, stopStagePane } from "../herdr/layout.ts";
import { maestroPane } from "../herdr/maestro.ts";
import { TRUST_PROMPT } from "./claude-trust.ts";
import { RESTRICTED_SETTINGS, removeStageSettings, removeStageSettingsOnExit, STAGE_TOOLS, stageSettingsPath, writeStageSettings } from "./headless.ts";
import type { Runner, StageContext, StageRunResult } from "./types.ts";

export { stageSettingsPath };

/**
 * Interactive Claude Code flags: the same tool policy as headless, minus -p/stream-json. Herdr types this
 * line into the pane's shell, and a shell still starting up (macOS zsh sourcing its rc files) cuts a typed
 * line at 1024 bytes, so the long rule lists go in a settings file and the line stays short.
 */
export function interactiveClaudeArgs(ctx: StageContext): string[] {
  const settings = writeStageSettings(ctx);
  return [
    "--model",
    ctx.model,
    ...(ctx.effort ? ["--effort", ctx.effort] : []),
    "--permission-mode",
    "dontAsk",
    ...RESTRICTED_SETTINGS,
    "--tools",
    STAGE_TOOLS.join(","),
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
 * Claude Code's rendered tool-use line in a pane: a `⏺` bullet, the tool's title, and its argument in
 * parentheses (`⏺ Read(src/plan.md)`, `⏺ Update(src/plan.md)`, `⏺ Bash(gw clay …)`). A result line
 * starts with `⎿` instead, and prose carries no bullet, so neither is mistaken for a call.
 */
const PANE_TOOL_LINE = /^\s*[⏺●]\s+([A-Z][A-Za-z]*)(?:\((.*)\))?[.…]*\s*$/;

/** Claude Code's title for a tool whose name differs from the tool that ran. */
const TOOL_TITLES: Record<string, string> = { Update: "Edit", Search: "Grep" };

export interface PaneToolUse {
  /** The tool name headless `agent.tool` events carry (`Update` renders as `Edit`, `Search` as `Grep`). */
  name: string;
  /** The call's input, keyed the way `gw logs` renders a tool target (`file_path`, `command`, `pattern`). */
  input: Record<string, unknown>;
  /** Rendered name and argument; identifies the call across repeated reads of the same transcript. */
  key: string;
}

/** A tool's rendered argument, mapped to the input keys a headless `agent.tool` event would carry. */
function toolInput(name: string, arg: string): Record<string, unknown> {
  if (!arg) return {};
  if (name === "Bash") return { command: arg };
  if (name === "Grep" || name === "Glob") {
    const pattern = /^pattern:\s*"?([^",]+)"?/.exec(arg)?.[1];
    const path = /path:\s*"([^"]+)"/.exec(arg)?.[1];
    return pattern ? { pattern, ...(path ? { path } : {}) } : { path: arg };
  }
  if (name === "WebFetch") return { url: arg };
  return { file_path: arg };
}

/** Tool uses Claude Code rendered into a pane's text, in the order it rendered them. */
export function paneToolUses(text: string): PaneToolUse[] {
  const out: PaneToolUse[] = [];
  for (const raw of text.split("\n")) {
    const m = PANE_TOOL_LINE.exec(raw.replace(/\r$/, ""));
    if (!m) continue;
    const name = TOOL_TITLES[m[1]!] ?? m[1]!;
    const arg = (m[2] ?? "").trim();
    out.push({ name, input: toolInput(name, arg), key: `${name}\u0000${arg}` });
  }
  return out;
}

/**
 * Records each tool use in a pane's transcript once. The transcript is re-read as it grows and its window
 * slides, so a call is recorded only when its occurrence count in the window rises above what this reporter
 * has already recorded: re-reading the same screen adds nothing, while two identical calls are still two.
 */
export class PaneToolReporter {
  private readonly seen = new Map<string, number>();
  constructor(private readonly record: (use: PaneToolUse) => void) {}

  /** Record the calls in `text` not recorded before; returns how many. */
  scan(text: string): number {
    const uses = paneToolUses(text);
    const total = new Map<string, number>();
    for (const u of uses) total.set(u.key, (total.get(u.key) ?? 0) + 1);
    const occurrence = new Map<string, number>();
    let recorded = 0;
    for (const u of uses) {
      const n = (occurrence.get(u.key) ?? 0) + 1;
      occurrence.set(u.key, n);
      if (n > (this.seen.get(u.key) ?? 0)) {
        this.record(u);
        recorded++;
      }
    }
    // A call that scrolled out of the window keeps its count, so it is not recorded again if it reappears.
    for (const [key, n] of total) this.seen.set(key, Math.max(this.seen.get(key) ?? 0, n));
    return recorded;
  }
}

/**
 * A Herdr stage runs in a pane, not as a stream, so its tool calls are read from the pane: sample the recent
 * output (Herdr's scrollback, not just the viewport) while the agent works, then read once more as it settles.
 * Best-effort by nature: a call that never appears in the sampled output leaves no event; a call that does
 * appears in `events.jsonl` exactly as headless would record it.
 */
function watchPaneTools(h: Herdr, pane: string, ctx: StageContext, everyMs: number): () => Promise<void> {
  const reporter = new PaneToolReporter((u) => ctx.onEvent?.("agent.tool", { name: u.name, input: u.input }));
  let stopped = false;
  let inflight: Promise<void> | null = null;
  const read = async (): Promise<void> => {
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        reporter.scan(await h.paneText(pane, { source: "recent-unwrapped", lines: 400 }));
      } finally {
        inflight = null;
      }
    })();
    return inflight;
  };
  const tick = async () => {
    while (!stopped) {
      await Bun.sleep(everyMs);
      if (stopped) return;
      await read().catch(() => {});
    }
  };
  void tick();
  return async () => {
    stopped = true;
    if (inflight) await inflight.catch(() => {});
    await read().catch(() => {});
  };
}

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
    /** How often a running stage pane's transcript is read for tool uses. */
    private readonly toolPollMs = 1_000,
  ) {}

  async runStage(ctx: StageContext): Promise<StageRunResult> {
    const h = this.herdr ?? herdrFor(ctx.factory);
    const timeout = ctx.factory.config.herdr.stageTimeoutMs;
    // The stage's settings file may hold the user's API key, so it lives only while the stage runs. The Herdr
    // viewer (`gw watch --drive`) runs the stage in its own process, and a signal to it (its pane closing) would
    // skip the `finally` below, so the file is also removed on exit and on a signal.
    const uninstallExit = removeStageSettingsOnExit(ctx);
    try {
      const play = ensurePlayTab(ctx.factory, h, ctx.play);
      // One working pane per play (layout.ts): the previous attempt's, if it is still up, makes way for this
      // one in the same slot. With a maestro (left) it opens under the board; without one, right of it.
      const pane = openStagePane(h, {
        viewerPaneId: play.herdr.viewerPaneId!,
        previous: play.herdr.stagePaneId,
        withMaestro: Boolean(ctx.factory.config.herdr.maestro && maestroPane(h, ctx.play)),
        cwd: ctx.dir,
        env: { ...ctx.env, PATH: shimPath(ctx.factory, ctx.env?.PATH ?? process.env.PATH ?? ""), PWD: ctx.dir },
        stage: ctx.stage,
        attempt: ctx.attempt,
      });
      // Herdr opens an interactive login shell whose ~/.zshrc or ~/.bashrc often prepends ~/.local/bin to PATH.
      // Re-export <factory>/.greenware/bin at the front after rc files run, before starting Claude Code. They may also
      // export the Slack address again, which the same line empties.
      h.paneRun(pane, shimExportCommand(ctx.factory));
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

      const stopWatchingTools = watchPaneTools(h, pane, ctx, this.toolPollMs);
      let status: AgentStatus | typeof ABORTED;
      try {
        status = await untilAbort(
          h.agentPrompt(name, `Read ${promptFile} and follow its instructions exactly. Write your outputs to files in this folder, then stop.`, [...SETTLED, "blocked"], timeout),
          ctx.signal,
        );
        while (status === "blocked") {
          ctx.setAttention?.("The stage agent is waiting for you in its pane");
          status = await untilAbort(h.agentWait(name, SETTLED, timeout), ctx.signal);
        }
      } finally {
        await stopWatchingTools();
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
    } finally {
      uninstallExit();
      removeStageSettings(ctx);
    }
  }
}
