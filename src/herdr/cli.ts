import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { SocketAnswerError, socketRequest } from "./socket.ts";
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
  /** How long `agent start` retries a pane whose shell isn't ready yet (default 60 s). */
  startRetryMs?: number;
}

interface PaneInfo {
  pane_id: string;
  tab_id: string;
  workspace_id: string;
  agent_status?: AgentStatus;
  agent?: string | null;
  /** The title it was given (`pane rename`). */
  label?: string;
  /** The person is in it now. */
  focused?: boolean;
}

/** What runs in a pane: its shell and the processes in its foreground. */
export interface PaneProcesses {
  shellPid: number | null;
  foreground: { pid: number | null; name: string; argv: string[] }[];
}

/** Why Herdr gives an agent the status it does (`agent explain`): each detection rule, and whether the screen matched it. */
export interface AgentExplain {
  state: AgentStatus;
  rules: { region: string; state: string; matched: boolean; preview: string }[];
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
  // `agent explain --json` prints its answer bare, with neither an id nor a result around it.
  return json.result ?? ("id" in json ? {} : (json as Record<string, unknown>));
}

/** What `pane process-info` answered, or null when it doesn't say. */
function processesIn(r: Record<string, unknown>): PaneProcesses | null {
  const info = (r as { process_info?: { shell_pid?: number | null; foreground_processes?: Array<{ pid?: number; name?: string; argv0?: string; argv?: string[]; cmdline?: string }> } }).process_info;
  if (!Array.isArray(info?.foreground_processes)) return null;
  return {
    shellPid: info.shell_pid ?? null,
    foreground: info.foreground_processes.map((x) => ({ pid: x.pid ?? null, name: x.name ?? x.argv0 ?? "", argv: x.argv ?? (x.cmdline ? x.cmdline.split(/\s+/) : x.argv0 ? [x.argv0] : []) })),
  };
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
    this.startRetryMs = opts.startRetryMs ?? 60_000;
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
  async callAsync(args: string[], opts: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Record<string, unknown>> {
    const env = { ...process.env };
    if (this.session) env.HERDR_SESSION = this.session;
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn([this.bin, ...args], { env, stdout: "pipe", stderr: "pipe" });
    } catch (e) {
      throw new HerdrError("spawn_failed", `${this.bin}: ${(e as Error).message}`);
    }
    const kill = () => proc.kill();
    const timer = setTimeout(kill, opts.timeoutMs ?? this.timeoutMs);
    if (opts.signal?.aborted) kill();
    else opts.signal?.addEventListener("abort", kill, { once: true });
    const [stdout, stderr, status] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", kill);
    return parseHerdrOutput(args, stdout, stderr, status);
  }

  private socket?: string;

  /**
   * A question asked again and again (is the pane still there, is the agent ready): over Herdr's socket, which starts no
   * process, or through the CLI (`args`) when the socket gives no answer. Herdr's own errors come back as HerdrError.
   */
  private async ask(method: string, params: Record<string, unknown>, args: string[]): Promise<Record<string, unknown>> {
    try {
      this.socket ??= this.socketPath();
      return ((await socketRequest(this.socket, method, params)) ?? {}) as Record<string, unknown>;
    } catch (e) {
      if (e instanceof SocketAnswerError) throw new HerdrError(e.code, e.detail);
      return this.callAsync(args, { timeoutMs: 5000 });
    }
  }

  /** Whether a pane was closed: true only when Herdr says it doesn't know it. No answer is not a closed pane. */
  async paneGone(id: string): Promise<boolean> {
    try {
      await this.ask("pane.get", { pane_id: id }, ["pane", "get", id]);
      return false;
    } catch (e) {
      return e instanceof HerdrError && e.code === "pane_not_found";
    }
  }

  /** Herdr's reading of an agent's screen, rule by rule. Throws a HerdrError when it knows no such agent. */
  async agentExplain(target: string): Promise<AgentExplain> {
    const r = await this.ask("agent.explain", { target }, ["agent", "explain", target, "--json"]);
    // The socket wraps it in `explain`; the CLI prints it as it is.
    const x = (r.explain ?? r) as { state?: AgentStatus; evaluated_rules?: Array<{ region?: string; state?: string; matched?: boolean; evidence?: { region_preview?: string } }> };
    if (!x.state || !Array.isArray(x.evaluated_rules)) throw new HerdrError("explain_unreadable", "agent explain: no state or rules in the answer");
    return { state: x.state, rules: x.evaluated_rules.map((e) => ({ region: e.region ?? "", state: e.state ?? "", matched: e.matched === true, preview: e.evidence?.region_preview ?? "" })) };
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

  /** A workspace's tabs (empty when Herdr can't list them). */
  tabList(workspaceId: string): { tab_id: string; label?: string }[] {
    try {
      return (this.call(["tab", "list", "--workspace", workspaceId]) as { tabs?: { tab_id: string; label?: string }[] }).tabs ?? [];
    } catch (e) {
      if (e instanceof HerdrError) return [];
      throw e;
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
   * A pane's shell and what runs in its foreground, from `herdr pane process-info`. Null when Herdr can't say (an older
   * Herdr without the command, or any error), so a caller treats the pane as it did before.
   */
  paneProcesses(id: string): PaneProcesses | null {
    try {
      return processesIn(this.call(["pane", "process-info", "--pane", id]));
    } catch (e) {
      if (e instanceof HerdrError) return null;
      throw e;
    }
  }

  /** `paneProcesses` over the socket, for asking again and again. */
  async paneProcessesNow(id: string): Promise<PaneProcesses | null> {
    try {
      return processesIn(await this.ask("pane.process_info", { pane_id: id }, ["pane", "process-info", "--pane", id]));
    } catch (e) {
      if (e instanceof HerdrError) return null;
      throw e;
    }
  }

  /** The last lines of a pane, wrapped ones joined, over the socket. "" when they can't be read. */
  async paneTail(id: string, lines: number): Promise<string> {
    return this.readPane(id, { source: "recent-unwrapped", lines });
  }

  /** A workspace's panes (empty when Herdr can't list them). */
  paneList(workspaceId: string): PaneInfo[] {
    try {
      return (this.call(["pane", "list", "--workspace", workspaceId]) as { panes?: PaneInfo[] }).panes ?? [];
    } catch (e) {
      if (e instanceof HerdrError) return [];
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

  /**
   * Put `pane` right of `left` in the same tab, `left` keeping `ratio` of the width. Herdr splits only right or down, and
   * its `pane swap` takes the person's focus to the swapped panes, wherever they were; a move doesn't. It won't move a pane
   * within its tab, so the pane goes out to a tab of its own and straight back.
   */
  paneToRightOf(pane: string, left: string, tabId: string, ratio: number): void {
    const back = () => this.call(["pane", "move", pane, "--tab", tabId, "--split", "right", "--target-pane", left, "--ratio", String(ratio), "--no-focus"]);
    this.call(["pane", "move", pane, "--new-tab", "--no-focus"]);
    try {
      back();
    } catch (e) {
      if (!(e instanceof HerdrError)) throw e;
      back(); // never leave the pane out on its own for one failed call
    }
  }

  /** Move a pane to a new tab named `label`, unless the person is in it. False when it stayed where it is. */
  paneToOwnTab(id: string, label: string): boolean {
    return this.moveUnlessFocused(id, ["--new-tab", "--label", label]);
  }

  /** Move a pane from another tab into `tabId`, beside `target`, which keeps `ratio` of the width; unless the person is in it. False when it stayed where it is. */
  paneIntoTab(id: string, target: string, tabId: string, ratio: number): boolean {
    return this.moveUnlessFocused(id, ["--tab", tabId, "--split", "right", "--target-pane", target, "--ratio", String(ratio)]);
  }

  private moveUnlessFocused(id: string, to: string[]): boolean {
    if ((this.call(["pane", "get", id]) as { pane?: PaneInfo }).pane?.focused !== false) return false;
    const r = this.call(["pane", "move", id, ...to, "--no-focus"]) as { move_result?: { changed?: boolean } };
    return r.move_result?.changed === true;
  }

  /** The tab a pane is in, or null when Herdr doesn't know the pane. */
  paneTab(id: string): string | null {
    try {
      return (this.call(["pane", "get", id]) as { pane?: PaneInfo }).pane?.tab_id ?? null;
    } catch (e) {
      if (e instanceof HerdrError) return null;
      throw e;
    }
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
  async paneText(id: string, opts: { source?: "visible" | "recent" | "recent-unwrapped" | "detection"; lines?: number; ansi?: boolean } = {}): Promise<string> {
    const env = { ...process.env, ...(this.session ? { HERDR_SESSION: this.session } : {}) };
    try {
      const args = [this.bin, "pane", "read", id, "--source", opts.source ?? "visible"];
      if (opts.lines) args.push("--lines", String(opts.lines));
      if (opts.ansi) args.push("--format", "ansi");
      const proc = Bun.spawn(args, { env, stdout: "pipe", stderr: "ignore" });
      const [text, status] = await Promise.all([new Response(proc.stdout as ReadableStream).text(), proc.exited]);
      return status === 0 ? text : "";
    } catch {
      return "";
    }
  }

  /** The pane's screen as its program drew it last, wherever the person has scrolled to. Asked again and again: over the socket, or through the CLI when that gives no answer. "" when it can't be read. */
  async paneScreen(id: string): Promise<string> {
    return this.readPane(id, { source: "detection" });
  }

  /**
   * `paneScreen` with its styles. Herdr's `detection` source has none, whatever format is asked for, and `visible` shows
   * where the person has scrolled to: only the last lines of `recent`, as many as the pane is high, are the screen itself.
   */
  async paneStyled(id: string): Promise<string> {
    try {
      const r = (await this.ask("pane.get", { pane_id: id }, ["pane", "get", id])) as { pane?: { scroll?: { viewport_rows?: number } } };
      const lines = r.pane?.scroll?.viewport_rows;
      return lines ? await this.readPane(id, { source: "recent", lines, ansi: true }) : "";
    } catch (e) {
      if (e instanceof HerdrError) return "";
      throw e;
    }
  }

  private async readPane(id: string, o: { source: "recent" | "recent-unwrapped" | "detection"; lines?: number; ansi?: boolean }): Promise<string> {
    try {
      this.socket ??= this.socketPath();
      const r = (await socketRequest(this.socket, "pane.read", { pane_id: id, source: o.source.replaceAll("-", "_"), format: o.ansi ? "ansi" : "text", ...(o.lines ? { lines: o.lines } : {}) })) as { read?: { text?: unknown } } | undefined;
      if (typeof r?.read?.text === "string") return r.read.text;
    } catch (e) {
      if (e instanceof SocketAnswerError) return "";
    }
    return this.paneText(id, o);
  }

  /** A pane's recent output, wrapped lines joined, or null when it can't be read. */
  paneTextNow(id: string, lines = 200): string | null {
    const env = { ...process.env, ...(this.session ? { HERDR_SESSION: this.session } : {}) };
    const r = spawnSync(this.bin, ["pane", "read", id, "--source", "recent-unwrapped", "--lines", String(lines)], { encoding: "utf8", env, timeout: this.timeoutMs });
    return r.status === 0 ? (r.stdout ?? "") : null;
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

  /** Whether the focus is in the pane's tab, in any of its panes (false when Herdr doesn't know it). */
  paneTabFocused(id: string): boolean {
    try {
      const pane = (this.call(["pane", "get", id]) as { pane?: PaneInfo & { focused?: boolean } }).pane;
      if (!pane || pane.focused) return Boolean(pane?.focused);
      return Boolean((this.call(["tab", "get", pane.tab_id]) as { tab?: { focused?: boolean } }).tab?.focused);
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
   * ≥0.9.4 refuses to type into a shell that isn't ready) are retried for up to a minute: start-up files can take that long.
   */
  async agentStart(name: string, kind: string, paneId: string, agentArgs: string[], timeoutMs = 120_000, signal?: AbortSignal): Promise<AgentInfo> {
    const deadline = Date.now() + this.startRetryMs;
    for (;;) {
      try {
        const r = (await this.callAsync(["agent", "start", name, "--kind", kind, "--pane", paneId, "--timeout", String(timeoutMs), "--", ...agentArgs], {
          timeoutMs: timeoutMs + 10_000,
          signal,
        })) as { agent: AgentInfo };
        return r.agent;
      } catch (e) {
        if (e instanceof HerdrError && (e.code === "agent_pane_busy" || e.code === "agent_start_input_failed") && !signal?.aborted && Date.now() < deadline) {
          await Bun.sleep(500);
          continue;
        }
        throw e;
      }
    }
  }

  /** Submit a prompt and wait for the agent to settle in one of `until`. Returns the settled status. */
  async agentPrompt(target: string, text: string, until: AgentStatus[], timeoutMs: number, signal?: AbortSignal): Promise<AgentStatus> {
    const args = ["agent", "prompt", target, text, "--wait", "--timeout", String(timeoutMs)];
    for (const u of until) args.push("--until", u);
    const r = (await this.callAsync(args, { timeoutMs: timeoutMs + 10_000, signal })) as { agent: AgentInfo };
    return r.agent.agent_status;
  }

  async agentWait(target: string, until: AgentStatus[], timeoutMs: number, signal?: AbortSignal): Promise<AgentStatus> {
    const args = ["agent", "wait", target, "--timeout", String(timeoutMs)];
    for (const u of until) args.push("--until", u);
    const r = (await this.callAsync(args, { timeoutMs: timeoutMs + 10_000, signal })) as { agent?: AgentInfo };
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
