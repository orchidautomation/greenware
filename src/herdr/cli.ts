import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { herdrServerVersion } from "./version.ts";

/** The only module that talks to Herdr. Wraps the `herdr` CLI (portable across Unix sockets and Windows pipes). */

export class HerdrError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export type AgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";

export interface HerdrOptions {
  /** Herdr binary. Inside a Herdr pane or plugin, HERDR_BIN_PATH points at the running binary. */
  bin?: string;
  /** Named Herdr session (HERDR_SESSION). */
  session?: string;
  timeoutMs?: number;
  /** How long `agent start` retries a pane whose shell isn't ready yet (default 15 s). */
  startRetryMs?: number;
}

interface PaneInfo {
  pane_id: string;
  tab_id: string;
  workspace_id: string;
  agent_status?: AgentStatus;
}

export interface AgentInfo {
  name?: string;
  agent?: string;
  agent_status: AgentStatus;
  pane_id: string;
}

/** Herdr prints results on stdout and error envelopes on stderr. */
function parseHerdrOutput(args: string[], stdout: string, stderr: string, status: number | null): Record<string, unknown> {
  const out = stdout.trim() || (status !== 0 ? stderr.trim() : "");
  if (!out) {
    if (status === 0) return {};
    throw new HerdrError("herdr_failed", `herdr ${args[0]} exited ${status}`);
  }
  let json: { result?: Record<string, unknown>; error?: { code?: string; message?: string } };
  try {
    json = JSON.parse(out.split("\n").at(-1)!);
  } catch {
    if (status === 0) return { text: out };
    throw new HerdrError("herdr_failed", out.slice(0, 500));
  }
  if (json.error) throw new HerdrError(json.error.code ?? "herdr_error", json.error.message ?? "herdr error");
  return json.result ?? {};
}

export class Herdr {
  private lastSeq = 0;
  readonly bin: string;
  readonly session?: string;
  private readonly timeoutMs: number;
  private readonly startRetryMs: number;

  constructor(opts: HerdrOptions = {}) {
    this.bin = opts.bin ?? herdrBin();
    this.session = opts.session ?? process.env.HERDR_SESSION;
    this.timeoutMs = opts.timeoutMs ?? 60_000;
    this.startRetryMs = opts.startRetryMs ?? 15_000;
  }

  /** Run a herdr CLI command and return its `result` (or {} for commands that print nothing). */
  call(args: string[], opts: { timeoutMs?: number } = {}): Record<string, unknown> {
    const env = { ...process.env };
    if (this.session) env.HERDR_SESSION = this.session;
    const r = spawnSync(this.bin, args, { encoding: "utf8", env, timeout: opts.timeoutMs ?? this.timeoutMs });
    if (r.error) throw new HerdrError("spawn_failed", `${this.bin}: ${r.error.message}`);
    return parseHerdrOutput(args, r.stdout ?? "", r.stderr ?? "", r.status);
  }

  /** Async variant for long waits (agent start/prompt/wait) so the caller's event loop keeps running. */
  async callAsync(args: string[], opts: { timeoutMs?: number } = {}): Promise<Record<string, unknown>> {
    const env = { ...process.env };
    if (this.session) env.HERDR_SESSION = this.session;
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn([this.bin, ...args], { env, stdout: "pipe", stderr: "pipe" });
    } catch (e) {
      throw new HerdrError("spawn_failed", `${this.bin}: ${(e as Error).message}`);
    }
    const timer = setTimeout(() => proc.kill(), opts.timeoutMs ?? this.timeoutMs);
    const [stdout, stderr, status] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    return parseHerdrOutput(args, stdout, stderr, status);
  }

  /** True when a Herdr server is reachable for this session. */
  available(): boolean {
    return this.serverStatus().running;
  }

  /**
   * `herdr status server`: whether the server is reachable, and the version it runs (null when it doesn't say). The
   * server can be older than the `herdr` binary: an update replaces the file but not a server that's already running.
   */
  serverStatus(): { running: boolean; version: string | null } {
    try {
      const r = spawnSync(this.bin, ["status", "server"], {
        encoding: "utf8",
        env: { ...process.env, ...(this.session ? { HERDR_SESSION: this.session } : {}) },
        timeout: 5000,
      });
      const running = r.status === 0 && /status:\s*running/.test(r.stdout ?? "");
      return { running, version: running ? herdrServerVersion(r.stdout) : null };
    } catch {
      return { running: false, version: null };
    }
  }

  private seq(): number {
    this.lastSeq = Math.max(Date.now(), this.lastSeq + 1);
    return this.lastSeq;
  }

  workspaceCreate(o: { label: string; cwd: string; env?: Record<string, string> }): { workspaceId: string; rootPaneId: string; rootTabId: string } {
    const args = ["workspace", "create", "--cwd", o.cwd, "--label", o.label, "--no-focus"];
    for (const [k, v] of Object.entries(o.env ?? {})) args.push("--env", `${k}=${v}`);
    const r = this.call(args) as { workspace: { workspace_id: string }; root_pane: PaneInfo };
    return { workspaceId: r.workspace.workspace_id, rootPaneId: r.root_pane.pane_id, rootTabId: r.root_pane.tab_id };
  }

  tabRename(tabId: string, label: string): void {
    this.call(["tab", "rename", tabId, label]);
  }

  /** The workspace's label, or null when this session has no workspace with that id. */
  workspaceLabel(id: string): string | null {
    try {
      const r = this.call(["workspace", "get", id]) as { workspace?: { label?: string } };
      return r.workspace?.label ?? null;
    } catch (e) {
      if (e instanceof HerdrError) return null;
      throw e;
    }
  }

  tabCreate(o: { workspaceId: string; label: string; cwd: string; env?: Record<string, string> }): { tabId: string; rootPaneId: string } {
    const args = ["tab", "create", "--workspace", o.workspaceId, "--cwd", o.cwd, "--label", o.label, "--no-focus"];
    for (const [k, v] of Object.entries(o.env ?? {})) args.push("--env", `${k}=${v}`);
    const r = this.call(args) as { tab: { tab_id: string }; root_pane: PaneInfo };
    return { tabId: r.tab.tab_id, rootPaneId: r.root_pane.pane_id };
  }

  /** The tab's label, or null when this session has no tab with that id. */
  tabLabel(id: string): string | null {
    try {
      const r = this.call(["tab", "get", id]) as { tab?: { label?: string } };
      return r.tab?.label ?? null;
    } catch (e) {
      if (e instanceof HerdrError) return null;
      throw e;
    }
  }

  /** Close a tab and every pane in it (a tab already gone is fine). */
  tabClose(id: string): void {
    try {
      this.call(["tab", "close", id]);
    } catch (e) {
      if (!(e instanceof HerdrError)) throw e;
    }
  }

  paneExists(id: string): boolean {
    try {
      this.call(["pane", "get", id]);
      return true;
    } catch (e) {
      if (e instanceof HerdrError) return false;
      throw e;
    }
  }

  /**
   * What runs in a pane's foreground: each process's name and argv, from `herdr pane process-info`. Null when Herdr
   * can't say (an older Herdr without the command, or any error), so a caller treats the pane as it did before.
   */
  paneForeground(id: string): { name: string; argv: string[] }[] | null {
    try {
      const r = this.call(["pane", "process-info", "--pane", id]) as {
        process_info?: { foreground_processes?: Array<{ name?: string; argv0?: string; argv?: string[]; cmdline?: string }> };
      };
      const list = r.process_info?.foreground_processes;
      if (!Array.isArray(list)) return null;
      return list.map((x) => ({ name: x.name ?? x.argv0 ?? "", argv: x.argv ?? (x.cmdline ? x.cmdline.split(/\s+/) : x.argv0 ? [x.argv0] : []) }));
    } catch (e) {
      if (e instanceof HerdrError) return null;
      throw e;
    }
  }

  paneSplit(paneId: string, o: { direction: "right" | "down"; ratio?: number; cwd: string; env?: Record<string, string> }): string {
    const args = ["pane", "split", paneId, "--direction", o.direction, "--cwd", o.cwd, "--no-focus"];
    if (o.ratio) args.push("--ratio", String(o.ratio));
    for (const [k, v] of Object.entries(o.env ?? {})) args.push("--env", `${k}=${v}`);
    const r = this.call(args) as { pane: PaneInfo };
    return r.pane.pane_id;
  }

  /** Swap two panes' places (Herdr splits only right or down; a swap puts a new pane on the left). */
  paneSwap(source: string, target: string): void {
    this.call(["pane", "swap", "--source-pane", source, "--target-pane", target]);
  }

  paneClose(id: string): void {
    try {
      this.call(["pane", "close", id]);
    } catch (e) {
      if (!(e instanceof HerdrError)) throw e;
    }
  }

  paneRun(id: string, command: string): void {
    this.call(["pane", "run", id, command]);
  }

  /**
   * The pane's output as plain text (`pane read` prints text, not JSON). Defaults to the visible screen;
   * `recent-unwrapped` with `lines` reaches into the pane's scrollback, which is where a finished tool
   * call has gone by the time a reporter reads the pane. Empty when the pane can't be read.
   */
  async paneText(id: string, opts: { source?: "visible" | "recent" | "recent-unwrapped" | "detection"; lines?: number } = {}): Promise<string> {
    const env = { ...process.env, ...(this.session ? { HERDR_SESSION: this.session } : {}) };
    try {
      const args = [this.bin, "pane", "read", id, "--source", opts.source ?? "visible"];
      if (opts.lines) args.push("--lines", String(opts.lines));
      const proc = Bun.spawn(args, { env, stdout: "pipe", stderr: "ignore" });
      const [text, status] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), proc.exited]);
      return status === 0 ? text : "";
    } catch {
      return "";
    }
  }

  paneRename(id: string, label: string): void {
    this.call(["pane", "rename", id, label]);
  }

  /** Report a Greenware-owned pane's lifecycle state to Herdr (sidebar, attention, waits). */
  reportAgent(paneId: string, o: { source: string; agent: string; state: AgentStatus; message?: string; resume?: string[] }): void {
    const args = ["pane", "report-agent", paneId, "--source", o.source, "--agent", o.agent, "--state", o.state, "--seq", String(this.seq())];
    if (o.message) args.push("--message", o.message.slice(0, 200));
    if (o.resume?.length) args.push("--", ...o.resume);
    this.call(args);
  }

  releaseAgent(paneId: string, o: { source: string; agent: string }): void {
    try {
      this.call(["pane", "release-agent", paneId, "--source", o.source, "--agent", o.agent, "--seq", String(this.seq())]);
    } catch (e) {
      if (!(e instanceof HerdrError)) throw e;
    }
  }

  /**
   * Display-only facts about a pane: its title, the name the sidebar shows instead of the agent's
   * (`displayAgent`), the words shown instead of Herdr's status word (`stateLabels`, keyed by status), and
   * tokens the sidebar rows read ($name).
   */
  reportPaneMetadata(paneId: string, o: { source: string; title?: string; displayAgent?: string; stateLabels?: Record<string, string>; tokens?: Record<string, string> }): void {
    const args = ["pane", "report-metadata", paneId, "--source", o.source, "--seq", String(this.seq())];
    if (o.title) args.push("--title", o.title.slice(0, 80));
    if (o.displayAgent) args.push("--display-agent", o.displayAgent.slice(0, 40));
    for (const [k, v] of Object.entries(o.stateLabels ?? {})) args.push("--state-label", `${k}=${v.slice(0, 40)}`);
    for (const [k, v] of Object.entries(o.tokens ?? {})) args.push("--token", `${k}=${v.slice(0, 80)}`);
    this.call(args);
  }

  /** Whether the pane has focus in its session (false when Herdr doesn't know it). */
  paneFocused(id: string): boolean {
    try {
      return Boolean((this.call(["pane", "get", id]) as { pane?: { focused?: boolean } }).pane?.focused);
    } catch (e) {
      if (e instanceof HerdrError) return false;
      throw e;
    }
  }

  /** Bring a pane's workspace and tab to the front. */
  focusTab(workspaceId: string, tabId: string): void {
    this.call(["workspace", "focus", workspaceId]);
    this.call(["tab", "focus", tabId]);
  }

  reportWorkspaceMetadata(workspaceId: string, o: { source: string; tokens: Record<string, string> }): void {
    const args = ["workspace", "report-metadata", workspaceId, "--source", o.source, "--seq", String(this.seq())];
    for (const [k, v] of Object.entries(o.tokens)) args.push("--token", `${k}=${v.slice(0, 80)}`);
    this.call(args);
  }

  notify(title: string, body?: string, sound: "none" | "done" | "request" = "request"): { shown: boolean; reason?: string } {
    const args = ["notification", "show", title, "--sound", sound];
    if (body) args.push("--body", body.slice(0, 300));
    try {
      const r = this.call(args) as { shown?: boolean; reason?: string };
      return { shown: Boolean(r.shown), reason: r.reason };
    } catch (e) {
      if (e instanceof HerdrError) return { shown: false, reason: e.code };
      throw e;
    }
  }

  /**
   * Start a coding agent in an existing shell pane. A freshly split pane needs a moment before its shell
   * owns the foreground and reaches its prompt, so `agent_pane_busy` and `agent_start_input_failed` (Herdr
   * ≥0.9.4 refuses to type into a shell that isn't ready) are retried for a few seconds.
   */
  async agentStart(name: string, kind: string, paneId: string, agentArgs: string[], timeoutMs = 120_000): Promise<AgentInfo> {
    const deadline = Date.now() + this.startRetryMs;
    for (;;) {
      try {
        const r = (await this.callAsync(["agent", "start", name, "--kind", kind, "--pane", paneId, "--timeout", String(timeoutMs), "--", ...agentArgs], {
          timeoutMs: timeoutMs + 10_000,
        })) as { agent: AgentInfo };
        return r.agent;
      } catch (e) {
        if (e instanceof HerdrError && (e.code === "agent_pane_busy" || e.code === "agent_start_input_failed") && Date.now() < deadline) {
          await Bun.sleep(500);
          continue;
        }
        throw e;
      }
    }
  }

  /** Submit a prompt and wait for the agent to settle in one of `until`. Returns the settled status. */
  async agentPrompt(target: string, text: string, until: AgentStatus[], timeoutMs: number): Promise<AgentStatus> {
    const args = ["agent", "prompt", target, text, "--wait", "--timeout", String(timeoutMs)];
    for (const u of until) args.push("--until", u);
    const r = (await this.callAsync(args, { timeoutMs: timeoutMs + 10_000 })) as { agent: AgentInfo };
    return r.agent.agent_status;
  }

  async agentWait(target: string, until: AgentStatus[], timeoutMs: number): Promise<AgentStatus> {
    const args = ["agent", "wait", target, "--timeout", String(timeoutMs)];
    for (const u of until) args.push("--until", u);
    const r = (await this.callAsync(args, { timeoutMs: timeoutMs + 10_000 })) as { agent?: AgentInfo };
    return r.agent?.agent_status ?? "unknown";
  }

  /** Submit a prompt without waiting for the agent to act on it. */
  agentSend(target: string, text: string): void {
    this.call(["agent", "prompt", target, text]);
  }

  /** A live agent by name, or null when Herdr does not know it. */
  agentGet(target: string): AgentInfo | null {
    try {
      return (this.call(["agent", "get", target]) as { agent?: AgentInfo }).agent ?? null;
    } catch (e) {
      if (e instanceof HerdrError) return null;
      throw e;
    }
  }

  agentStatus(target: string): AgentStatus {
    const r = this.call(["agent", "get", target]) as { agent: AgentInfo };
    return r.agent.agent_status;
  }

  /** Path of this session's API socket (for methods with no CLI form, such as agent.view.set). */
  socketPath(): string {
    if (process.env.HERDR_SOCKET_PATH) return process.env.HERDR_SOCKET_PATH;
    const r = spawnSync(this.bin, ["session", "list", "--json"], { encoding: "utf8", timeout: 5000 });
    const sessions = (JSON.parse(r.stdout || "{}") as { sessions?: Array<{ name: string; default?: boolean; socket_path: string }> }).sessions ?? [];
    const s = this.session ? sessions.find((x) => x.name === this.session) : sessions.find((x) => x.default);
    if (!s) throw new HerdrError("no_session", `no Herdr session ${this.session ?? "(default)"}`);
    return s.socket_path;
  }
}

/**
 * The Herdr binary to run. Inside a pane, HERDR_BIN_PATH names the binary the server started from. After
 * Herdr updates itself while the server keeps running, that file is gone and the variable reads
 * "<path> (deleted)" (the kernel's name for a replaced executable); the new binary sits at the same path.
 */
export function herdrBin(env: Record<string, string | undefined> = process.env): string {
  const p = env.HERDR_BIN_PATH;
  if (p) {
    if (existsSync(p)) return p;
    const live = p.replace(/ \(deleted\)$/, "");
    if (live !== p && existsSync(live)) return live;
  }
  return "herdr";
}

/** Herdr agent names: start with a lowercase letter; lowercase letters, digits, '-' or '_'; 1–32 chars. */
export function agentName(parts: string[]): string {
  const name = parts
    .join("-")
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/-+/g, "-")
    .replace(/^[^a-z]+/, "")
    .slice(0, 32)
    .replace(/-+$/, "");
  return name || "gw";
}
