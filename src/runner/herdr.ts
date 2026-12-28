import { join, relative } from "node:path";
import { shimExportCommand, shimPath } from "../core/factory.ts";
import { writeAtomic } from "../core/fsutil.ts";
import { agentName, type AgentStatus, type Herdr, HerdrError } from "../herdr/cli.ts";
import { type ClaudeLook, type ClaudeScreen, claudeLook } from "../herdr/claude-ready.ts";
import { savePaneText } from "../core/pane-text.ts";
import { refString } from "../core/play.ts";
import { stageDef } from "../core/pipeline.ts";
import { ensurePlayTab, herdrFor, letGoOfStagePane, openStagePane, stopStagePane } from "../herdr/layout.ts";
import { maestroPane } from "../herdr/maestro.ts";
import { AGENT_LINE, backAtPrompt, launchEnded, onlyShell } from "../herdr/pane-use.ts";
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

/** `p`, or ABORTED as soon as `signal` aborts (what `p` still does is left to end by itself). */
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

/** How much of a pane's output is read each time. */
const PANE_LINES = 400;

/**
 * A Herdr stage runs in a pane, not as a stream, so its tool calls are read from the pane: sample the recent
 * output (Herdr's scrollback, not just the viewport) while the agent works, then read once more as it settles.
 * Best-effort by nature: a call that never appears in the sampled output leaves no event; a call that does
 * appears in `events.jsonl` exactly as headless would record it.
 */
function watchPaneTools(h: Herdr, pane: string, ctx: StageContext, everyMs: number, seen: (text: string) => void): () => Promise<void> {
  const reporter = new PaneToolReporter((u) => ctx.onEvent?.("agent.tool", { name: u.name, input: u.input }));
  let stopped = false;
  let inflight: Promise<void> | null = null;
  const read = async (): Promise<void> => {
    if (inflight) return inflight;
    inflight = (async () => {
      try {
        const text = await h.paneText(pane, { source: "recent-unwrapped", lines: PANE_LINES });
        reporter.scan(text);
        seen(text);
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

/** How long a stage's Claude may take to start before the play says that it waits for it. */
const SLOW_START_MS = 10_000;
/** Looks in a row that find a Claude ended before gw says so. */
const ENDED_LOOKS = 2;

/** Whether a process is the Claude gw starts with `args`, not one the person's start-up files run (`claude --version`). A Claude that names its process itself shows only that name. */
const isLaunched = (argv: string[], args: string[]): boolean => argv.includes(args[args.indexOf("--settings") + 1]!) || (argv.length === 1 && /(?:^|\/)claude$/.test(argv[0]!));

/**
 * While an agent starts, Herdr waits up to two minutes for it and says nothing. Meanwhile this watches its pane: Claude
 * Code's folder trust prompt, or a start that takes long, is said on the play, and `ended` aborts once the pane is back at
 * its shell, because that Claude won't come up any more. A shell in front proves nothing by itself: Herdr types the launch
 * line while a slow start-up file, or a `claude` function that loads first, still runs. So gw must have seen this Claude run,
 * or see that its line ran and ended; else it waits for Herdr's own limit. `stop` ends the watch.
 */
function watchStart(h: Herdr, pane: string, ctx: StageContext, args: string[], trustMs: number, everyMs: number, slowMs: number): { ended: AbortSignal; stop: () => void } {
  const ended = new AbortController();
  const from = Date.now();
  let stopped = false;
  let trust = false;
  let slow = false;
  void (async () => {
    while (!stopped && !trust) {
      await Bun.sleep(trustMs);
      if (stopped) return;
      trust = TRUST_PROMPT.test(await h.paneText(pane));
      if (trust && !stopped) ctx.setAttention?.(TRUST_ATTENTION);
    }
  })().catch(() => {});
  void (async () => {
    let ran = false;
    let back = 0;
    while (!stopped) {
      await Bun.sleep(everyMs);
      const p = await h.paneProcessesNow(pane);
      if (stopped) return;
      ran ||= Boolean(p?.foreground.some((x) => isLaunched(x.argv, args)));
      // One that ended between two looks left its line, what it said, and the shell's prompt.
      const over = onlyShell(p) && (ran || launchEnded(await h.paneTail(pane, PANE_LINES)));
      if (stopped) return;
      back = over ? back + 1 : 0;
      if (back >= ENDED_LOOKS) return ended.abort();
      if (!slow && !trust && Date.now() - from > slowMs) {
        slow = true;
        ctx.setAttention?.(`The stage waits for Claude Code to start in its pane. Look there if this takes long: it may ask you something. To stop waiting, close the pane, then run gw retry ${refString(ctx.play)}`);
      }
    }
  })().catch(() => {});
  return { ended: ended.signal, stop: () => void (stopped = true) };
}

/** What a play says while its stage pane's Claude can't take the stage's instructions yet, and only the person can change that. */
const STAGE_WAITS: Record<Exclude<ClaudeScreen, "ready" | "unclear" | "gone">, string> = {
  trust: TRUST_ATTENTION,
  setup: "Claude Code needs you to sign in (or finish its setup) in the stage pane. The stage starts by itself once it's ready",
  asking: "Claude Code needs you in the stage pane",
  draft: "The stage waits to start: send or clear what you typed in its pane",
  other: "The stage waits to start: Greenware can't tell whether Claude Code in its pane is ready. Look at the stage pane. If it has little room, close the panes titled `yours`",
};

/** How long a screen gw doesn't know may stay before the play says so: Claude Code takes a moment to draw. */
const UNKNOWN_FOR_MS = 10_000;
/** Looks at a box whose text gw can't tell from Claude's own suggestion before the stage starts all the same. */
const UNCLEAR_LOOKS = 3;
/** How often a stage's pane is looked at, over Herdr's socket, to see that it was closed. */
const CLOSED_POLL_MS = 1_000;

/** Aborts once Herdr says the pane is gone. `stop` ends the watch. */
function watchPaneClosed(h: Herdr, pane: string, everyMs: number): { signal: AbortSignal; stop: () => void } {
  const closed = new AbortController();
  let stopped = false;
  void (async () => {
    while (!stopped) {
      await Bun.sleep(everyMs);
      if (!stopped && (await h.paneGone(pane))) {
        closed.abort();
        return;
      }
    }
  })().catch(() => {});
  return { signal: closed.signal, stop: () => void (stopped = true) };
}

/** Herdr's words for an agent that ended while something waited for it. */
const AGENT_ENDED = new Set(["agent_not_running", "agent_not_found", "pane_not_found"]);

/** Herdr's words for an agent that took a message and was idle again at once: Claude Code showed an error, most often. */
const NEVER_WORKED = "agent_prompt_stalled";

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
    private readonly closedPollMs = CLOSED_POLL_MS,
    /** How far apart gw looks at a pane whose agent ended, before it closes it, and how long after an Esc. Unset, each has its own time (layout.ts). */
    private readonly lookWaitMs?: number,
    private readonly slowStartMs = SLOW_START_MS,
  ) {}

  /**
   * Wait until the stage's Claude takes a message, saying on the play what it waits for. Herdr calls Claude's sign-in
   * and theme screens idle, so without this the stage's instructions were typed into them (ORCHID-781).
   */
  private async untilReady(h: Herdr, name: string, pane: string, ctx: StageContext, signal: AbortSignal, timeoutMs: number): Promise<"ready" | "gone" | "timeout"> {
    const start = Date.now();
    let told: string | null = null;
    let gone = 0;
    let unclear = 0;
    const same = (a: ClaudeLook, b: ClaudeLook) => a.screen === b.screen && a.box?.words === b.box?.words;
    for (let looks = 1; !signal.aborted; looks++) {
      const look = await claudeLook(h, name, pane);
      let { screen } = look;
      // gw opened this pane moments ago: what stands in its box is Claude's suggestion unless it is surely typed.
      unclear = screen === "unclear" ? unclear + 1 : 0;
      if (screen === "ready" || unclear >= UNCLEAR_LOOKS) {
        // Also what was said while the agent started.
        ctx.setAttention?.(null);
        told = null;
        // Once more just before the send: words the person has started typing would go out in front of the instructions.
        const again = await claudeLook(h, name, pane);
        if (same(look, again)) return "ready";
        screen = again.screen;
      }
      // Herdr may need a moment to know an agent it has just started.
      gone = screen === "gone" ? gone + 1 : 0;
      if (gone >= 3) return "gone";
      const says: string | null = screen === "ready" || screen === "gone" || screen === "unclear" || (screen === "other" && (told !== null || Date.now() - start < UNKNOWN_FOR_MS)) ? told : STAGE_WAITS[screen];
      if (says !== null && says !== told) ctx.setAttention?.((told = says));
      if (Date.now() - start > timeoutMs) return "timeout";
      await Bun.sleep(looks < 10 ? Math.min(500, this.trustPollMs) : this.trustPollMs);
    }
    return "gone";
  }

  async runStage(ctx: StageContext): Promise<StageRunResult> {
    const h = this.herdr ?? herdrFor(ctx.factory);
    const timeout = ctx.factory.config.herdr.stageTimeoutMs;
    // The stage's settings file may hold the user's API key, so it lives only while the stage runs. The Herdr
    // viewer (`gw watch --drive`) runs the stage in its own process, and a signal to it (its pane closing) would
    // skip the `finally` below, so the file is also removed on exit and on a signal.
    const uninstallExit = removeStageSettingsOnExit(ctx);
    let stopWatchingPane = () => {};
    // The person closed the stage's pane: the stage stopped, and only they start it again.
    const title = stageDef(ctx.stage).title;
    const again = `To run the stage again: gw retry ${refString(ctx.play)}`;
    let closedPane: ((e: unknown) => Promise<StageRunResult | null>) | null = null;
    try {
      const play = ensurePlayTab(ctx.factory, h, ctx.play);
      // One working pane per play (layout.ts): the previous attempt's, if it is still up, makes way for this
      // one in the same slot. With a maestro (left) it opens under the board; without one, right of it.
      const pane = await openStagePane(ctx.factory, h, play, {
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
      // The last text its Claude showed: Claude Code clears it when it ends.
      let shown = "";
      const save = () => savePaneText(ctx.factory, ctx.play, ctx.stage, ctx.attempt, [shown, h.paneTextNow(pane, PANE_LINES)]);
      // A stage that fails keeps its pane while its agent is there, titled stopped, until the person retries or moves on.
      const failed = (error: string): StageRunResult => {
        save();
        stopStagePane(h, pane, ctx.stage, ctx.attempt);
        return { ok: false, error };
      };
      // One gw is done with is closed, unless the person is using it.
      const letGo = async () => {
        await letGoOfStagePane(ctx.factory, h, ctx.play, pane, name, this.lookWaitMs);
        ctx.updateHerdr?.({ stagePaneId: undefined, stageAgent: undefined });
      };

      const promptFile = join(ctx.dir, ".greenware", "prompts", `${ctx.stage}-${ctx.attempt}.md`);
      writeAtomic(promptFile, ctx.prompt);

      // Stopped mid-stage (another process took the run over, say): its agent ends with it, but not words the person hadn't sent.
      const interrupted = async (): Promise<StageRunResult> => {
        try {
          save();
          await letGo();
        } catch (e) {
          if (!(e instanceof HerdrError)) throw e;
          ctx.updateHerdr?.({ stagePaneId: undefined, stageAgent: undefined });
        }
        return { ok: false, interrupted: true, error: `interrupted: ${abortReason(ctx.signal)}` };
      };
      if (ctx.signal?.aborted) return await interrupted();

      const closing = watchPaneClosed(h, pane, this.closedPollMs);
      stopWatchingPane = closing.stop;
      const closed = (): StageRunResult => {
        ctx.setAttention?.(null);
        ctx.updateHerdr?.({ stagePaneId: undefined, stageAgent: undefined });
        return { ok: false, error: `${title}'s pane was closed before the stage finished, so the stage stopped. ${again}` };
      };
      const cut = () => (ctx.signal?.aborted ? interrupted() : closed());
      const ended = async (): Promise<StageRunResult> => {
        const kept = save();
        stopStagePane(h, pane, ctx.stage, ctx.attempt);
        await letGo();
        return { ok: false, error: `Claude Code ended in ${title}'s pane before the stage finished.${kept ? ` What it showed last is in ${relative(ctx.factory.root, kept)}.` : ""} ${again}` };
      };
      closedPane = async (e) => {
        if (closing.signal.aborted || (await h.paneGone(pane))) return closed();
        if (!(e instanceof HerdrError)) return null;
        if (AGENT_ENDED.has(e.code)) return ended();
        return failed(e.code === NEVER_WORKED
          ? `Herdr saw no sign of Claude Code working on ${title}'s instructions in the first seconds after it got them, so the stage stopped. Look at its pane, which is still open: it may say why (no connection, say, or a usage limit). ${again}`
          : `herdr ${e.code}: ${e.message}${herdrHint(e)}`);
      };
      const signal = ctx.signal ? AbortSignal.any([ctx.signal, closing.signal]) : closing.signal;

      const args = interactiveClaudeArgs(ctx);
      const start = watchStart(h, pane, ctx, args, this.trustPollMs, this.closedPollMs, this.slowStartMs);
      const startSignal = AbortSignal.any([signal, start.ended]);
      try {
        if ((await untilAbort(h.agentStart(name, "claude", pane, args, undefined, startSignal), startSignal)) === ABORTED) return signal.aborted ? await cut() : await ended();
      } catch (e) {
        if (e instanceof HerdrError && (e.code === "agent_start_input_failed" || e.code === "agent_pane_busy")) {
          return (await h.paneGone(pane)) ? closed() : failed(`The terminal in ${title}'s pane is still starting, so Claude Code couldn't be started there: the start-up files of its shell are still running, or one of them started a program that stays. Look at the pane and wait until it shows a prompt. ${again}`);
        }
        // Not ready: it runs, and waits for the person (usually Claude Code's folder trust prompt. Accepting it in the
        // pane trusts this play's folder only; trusting the factory root, gw doctor --fix, covers every play).
        if (!(e instanceof HerdrError) || e.code !== "agent_not_ready") throw e;
      } finally {
        start.stop();
      }
      const ready = await untilAbort(this.untilReady(h, name, pane, ctx, signal, timeout), signal);
      if (ready === ABORTED) return await cut();
      if (ready === "gone") return (await closedPane(null)) ?? ended();
      if (ready === "timeout") return failed(`Claude Code never became ready in ${title}'s pane, so nothing was sent to it. Look at the pane first. ${again}`);
      ctx.onEvent?.("agent.tool", { name: "herdr.agent.start", input: { agent: name, pane } });

      const stopWatchingTools = watchPaneTools(h, pane, ctx, this.toolPollMs, (text) => void (text && !backAtPrompt(text, AGENT_LINE) && (shown = text)));
      let status: AgentStatus | typeof ABORTED;
      try {
        status = await untilAbort(
          h.agentPrompt(name, `Read ${promptFile} and follow its instructions exactly. Write your outputs to files in this folder, then stop.`, [...SETTLED, "blocked"], timeout, signal),
          signal,
        );
        while (status === "blocked") {
          ctx.setAttention?.("The stage agent is waiting for you in its pane");
          status = await untilAbort(h.agentWait(name, SETTLED, timeout, signal), signal);
        }
      } finally {
        await stopWatchingTools();
      }
      if (status === ABORTED) return await cut();
      stopWatchingPane();
      // Herdr calls an agent that ended while it worked done, and a pane closed at the last moment reads so too.
      if (await h.paneGone(pane)) return closed();
      if (onlyShell(h.paneProcesses(pane))) return await ended();
      ctx.setAttention?.(null);
      ctx.onEvent?.("agent.result", { ok: SETTLED.includes(status), status, agent: name });
      // A pane that ended oddly stays up for inspection; the next attempt replaces it.
      if (!SETTLED.includes(status)) return failed(`stage agent ended as ${status}`);
      // Stage panes live only while their stage runs: talking to a finished stage agent changes nothing.
      save();
      await letGo();
      return { ok: true, sessionId: name };
    } catch (e) {
      const known = e instanceof HerdrError ? await closedPane?.(e) : null;
      if (known) return known;
      if (e instanceof HerdrError) return { ok: false, error: `herdr ${e.code}: ${e.message}${herdrHint(e)}` };
      throw e;
    } finally {
      stopWatchingPane();
      uninstallExit();
      removeStageSettings(ctx);
    }
  }
}
