import { existsSync } from "node:fs";
import { join } from "node:path";
import { ensureShim, type Factory, FactoryError } from "../core/factory.ts";
import { readJson, writeJson } from "../core/fsutil.ts";
import { acquireLease, driverOf, newRunId, pausedDriver } from "../core/lease.ts";
import { saveUnsent } from "../core/pane-text.ts";
import { stageDef } from "../core/pipeline.ts";
import { appendEvent, listPlays, loadPlay, type PlayRef, playDir, readEvents, refString, savePlay } from "../core/play.ts";
import type { PlayState, PlayStatus, StageId } from "../core/schemas.ts";
import { z } from "zod";
import { type ClaudeLook, claudeLook, holdsPaste } from "./claude-ready.ts";
import { type AgentInfo, Herdr, HerdrError } from "./cli.ts";
import { maestroName, readMaestroRecord } from "./maestro-settings.ts";
import { bareShell, LOOK_WAIT_MS, LOOKS, onlyShell, paneShell, type PaneUse, paneUse, settledUse, startedAt } from "./pane-use.ts";

/** Single-quote a value for a POSIX shell command line (Herdr `pane run` types the line into a shell). */
export function shq(v: string): string {
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

/** Herdr reporter source and agent label for every Greenware play. */
export const SOURCE = "greenware";
export const AGENT_LABEL = "greenware";

const HerdrMap = z.object({ clients: z.record(z.string(), z.object({ workspaceId: z.string(), /** The pane gw opened for the client's board. */ boardPaneId: z.string().optional(), /** When gw last typed the board's command there (ms). */ boardTypedAt: z.number().optional() })).default({}) });
type HerdrMap = z.infer<typeof HerdrMap>;

function mapPath(f: Factory): string {
  return join(f.root, ".greenware", "herdr.json");
}

const readMap = (f: Factory): HerdrMap => (existsSync(mapPath(f)) ? readJson(mapPath(f), HerdrMap) : HerdrMap.parse({}));

export function herdrFor(f: Factory): Herdr {
  return new Herdr({ session: f.config.herdr.session });
}

/** The label of a client workspace's first tab. */
export const CLIENT_BOARD_TAB = "board";

/** The command a client workspace's first tab runs: that client's board. */
export function clientBoardCommand(f: Factory, client: string): string {
  return `${shq(join(ensureShim(f), "gw"))} board --client ${shq(client)}`;
}

/** Client = Herdr workspace ("gw:<client>"), created once and reused while it exists, with its board running (see restoreBoard). */
export function ensureClientWorkspace(f: Factory, h: Herdr, client: string): string {
  // Its board can wait, a play can't: with the workspace there, another gw at the boards isn't waited for.
  const known = clientWorkspace(f, h, client);
  if (known) return onlyOne(f, BOARDS_LOCK, () => ensureWorkspace(f, h, client), () => known, 0);
  return onlyOneAtBoards(f, () => ensureWorkspace(f, h, client), () => {
    throw new FactoryError(`Another gw is opening Herdr's tabs for this factory. Run the command again in a moment.`);
  });
}

function ensureWorkspace(f: Factory, h: Herdr, client: string): string {
  const known = clientWorkspace(f, h, client);
  if (known) {
    startBoard(f, h, client);
    return known;
  }
  const ws = h.workspaceCreate({ label: `gw:${client}`, cwd: f.root });
  // The workspace's first tab is the client's board, named so (ORCHID-284); plays get their own tabs.
  h.tabRename(ws.rootTabId, CLIENT_BOARD_TAB);
  h.paneRun(ws.rootPaneId, clientBoardCommand(f, client));
  recordBoard(f, client, ws.workspaceId, ws.rootPaneId);
  return ws.workspaceId;
}

const LOCK_WAIT_MS = 10_000;
/** No client, so its file is neither a play's nor listed as a run (liveRuns). */
const BOARDS_LOCK: PlayRef = { client: "", id: "boards" };
/** On a play's own tab. */
const tabLock = (ref: PlayRef): PlayRef => ({ client: "", id: `tab.${ref.client}.${ref.id}` });
const sleeper = new Int32Array(new SharedArrayBuffer(4));

/**
 * Look at the boards' panes and type into them as the only gw doing so (the startup hook, a key and \`gw idea\` can come
 * together): a start command typed twice reaches the running board as keys, and those retry and create plays. \`busy\` is
 * what happens when another gw stays at it.
 */
const onlyOneAtBoards = <T>(f: Factory, fn: () => T, busy: () => T): T => onlyOne(f, BOARDS_LOCK, fn, busy);

function onlyOne<T>(f: Factory, lock: PlayRef, fn: () => T, busy: () => T, waitMs = LOCK_WAIT_MS): T {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const lease = acquireLease(f, lock, newRunId());
    if (!("busy" in lease)) {
      try {
        return fn();
      } finally {
        lease.release();
      }
    }
    if (Date.now() >= deadline) return busy();
    Atomics.wait(sleeper, 0, 0, 25);
  }
}

/** The workspace gw opened for a client, while it is there. */
function clientWorkspace(f: Factory, h: Herdr, client: string): string | null {
  const known = readMap(f).clients[client]?.workspaceId;
  // Herdr ids are per session ("w1" exists in every one) and a factory is opened from more than one session
  // (the startup hook runs in each). A recorded id is ours only while it still carries our label; otherwise
  // it is someone else's workspace, and play tabs must not open there.
  return known && h.workspaceLabel(known) === `gw:${client}` ? known : null;
}

function recordBoard(f: Factory, client: string, workspaceId: string, boardPaneId: string, typed = true): void {
  const map = readMap(f);
  map.clients[client] = { workspaceId, boardPaneId, boardTypedAt: typed ? Date.now() : map.clients[client]?.boardTypedAt };
  writeJson(mapPath(f), map);
}

/** The clients gw has opened a workspace for. */
export const clientsInHerdr = (f: Factory): string[] => Object.keys(readMap(f).clients);

/** The panes gw opened for the clients' boards. */
export const boardPanes = (f: Factory): string[] => Object.values(readMap(f).clients).flatMap((c) => c.boardPaneId ?? []);

/**
 * The pane of a client's board: the one gw recorded, else (a workspace from before that was recorded) the only pane of the
 * tab named `board`. Null when it was closed or can't be told.
 */
function boardPane(f: Factory, h: Herdr, client: string, workspaceId: string): { pane: string; tab: string } | null {
  const known = readMap(f).clients[client];
  if (known?.boardPaneId && known.workspaceId === workspaceId) {
    const tab = h.paneTab(known.boardPaneId);
    return tab ? { pane: known.boardPaneId, tab } : null;
  }
  const tabs = h.tabList(workspaceId).filter((t) => t.label === CLIENT_BOARD_TAB);
  const panes = tabs.length === 1 ? h.paneList(workspaceId).filter((p) => p.tab_id === tabs[0]!.tab_id) : [];
  return panes.length === 1 ? { pane: panes[0]!.pane_id, tab: tabs[0]!.tab_id } : null;
}

/** A board, or a play's viewer, takes this long at most to start in its shell: gw types no second line there meanwhile. */
const STARTS_MS = 10_000;
const justTyped = (at: number | undefined) => Math.abs(Date.now() - (at ?? 0)) < STARTS_MS;

/**
 * live: the board runs there or is starting, or Herdr can't say. shell: only a shell is left, in a tab still named `board` (Herdr can give
 * a closed pane's id to a new one after a restart). busy: anything else, such as a shell's startup files.
 */
function boardState(f: Factory, h: Herdr, { pane, tab }: { pane: string; tab: string }, client: string): "live" | "shell" | "busy" {
  // Its command was typed a moment ago: the shell may not have started it yet, and a second one would be read as keys.
  const known = readMap(f).clients[client];
  if (known?.boardPaneId === pane && justTyped(known.boardTypedAt)) return "live";
  const p = paneShell(h, pane);
  if (!p || p.foreground.some((x) => x.argv.some((a, i) => a === "board" && x.argv[i + 1] === "--client" && x.argv[i + 2] === client))) return "live";
  return onlyShell(p) && h.tabLabel(tab) === CLIENT_BOARD_TAB ? "shell" : "busy";
}

/**
 * After a Herdr restart a client's board is an empty shell: start it again there, unless anybody has typed in that shell
 * since. A board the person closed or quit stays closed; its key brings it back (openClientBoard). `busy` (its shell
 * may still be starting) is worth another look a moment later.
 */
export function restoreBoard(f: Factory, h: Herdr, client: string): "done" | "busy" {
  return onlyOneAtBoards(f, () => startBoard(f, h, client), () => "busy" as const);
}

function startBoard(f: Factory, h: Herdr, client: string): "done" | "busy" {
  const workspaceId = clientWorkspace(f, h, client);
  const at = workspaceId && boardPane(f, h, client, workspaceId);
  if (!at) return "done";
  const state = boardState(f, h, at, client);
  if (state === "live") return "done";
  if (state === "busy" || paneUse(h, at.pane, { toType: true }) !== "unused") return "busy";
  h.paneRun(at.pane, clientBoardCommand(f, client));
  recordBoard(f, client, workspaceId, at.pane);
  return "done";
}

/**
 * The person asked for a client's board (its key): bring it to the front, running. Its own pane when the board runs there
 * or is a shell nobody uses, else a new `board` tab, so nothing is typed into a shell somebody works in.
 */
export function openClientBoard(f: Factory, h: Herdr, client: string, workspaceId: string): void {
  onlyOneAtBoards(f, () => bringUpBoard(f, h, client, workspaceId), () => {
    throw new HerdrError("boards_busy", "another gw is opening Herdr's tabs for this factory");
  });
}

function bringUpBoard(f: Factory, h: Herdr, client: string, workspaceId: string): void {
  const command = clientBoardCommand(f, client);
  const at = boardPane(f, h, client, workspaceId);
  const state = at && boardState(f, h, at, client);
  if (at && (state === "live" || (state === "shell" && paneUse(h, at.pane, { command, toType: true }) === "unused"))) {
    if (state === "shell") h.paneRun(at.pane, command);
    recordBoard(f, client, workspaceId, at.pane, state === "shell");
    return h.focusTab(workspaceId, at.tab);
  }
  const tab = h.tabCreate({ workspaceId, label: CLIENT_BOARD_TAB, cwd: f.root });
  h.paneRun(tab.rootPaneId, command);
  recordBoard(f, client, workspaceId, tab.rootPaneId);
  h.focusTab(workspaceId, tab.tabId);
}

/** The command a play's viewer pane runs: it renders the play, reports to Herdr and drives the engine. */
export function viewerCommand(f: Factory, ref: PlayRef): string {
  return `${shq(join(ensureShim(f), "gw"))} watch ${shq(refString(ref))} --drive`;
}

/**
 * A play tab's fixed layout (ORCHID-282), the same every time the tab is built:
 *
 *   ┌ maestro ──────────┬ board (viewer) ─────┐
 *   │ the conversation  │ the play's status    │
 *   │                   ├ working · Plan (1) ──┤
 *   │                   │ the stage agent,     │
 *   │                   │ only while it runs   │
 *   └───────────────────┴──────────────────────┘
 *
 * Herdr splits only right or down, with `ratio` the share the split pane keeps (the first of the two).
 * The maestro splits off the viewer to the right, and the viewer then moves to its right (Herdr.paneToRightOf). Without a maestro the
 * working pane opens right of the board instead.
 */
export const PLAY_LAYOUT = {
  maestro: { direction: "right", ratio: 0.45 },
  working: { direction: "down", ratio: 0.35 },
  workingSolo: { direction: "right", ratio: 0.62 },
} as const;

/** The working pane's title: "working · Plan (attempt 1)", "stopped · …" once its stage failed. One gw leaves to the person says why: "yours, unsent paste · Plan (attempt 1)". */
export function stagePaneTitle(state: "working" | "stopped", stage: StageId, attempt: number): string {
  return `${state} · ${stageDef(stage).title} (attempt ${attempt})`;
}

/** Close a pane only when it holds a shell nobody uses. This and letGoOfStagePane, for a Claude, are all in gw that closes a pane. */
export function closeShell(h: Herdr, pane: string, o: Parameters<typeof paneUse>[2] = {}): PaneUse {
  const use = paneUse(h, pane, o);
  if (use === "unused") h.paneClose(pane);
  return use;
}

/** The pane an agent of gw's runs in, or undefined. Herdr may still name one whose process has ended. */
function agentPane(h: Herdr, agent: string | undefined): string | undefined {
  const pane = agent && h.agentGet(agent)?.pane_id;
  return pane && !onlyShell(h.paneProcesses(pane)) ? pane : undefined;
}

/** Looks at a finished stage's Claude for the words in its box. */
const BOX_LOOKS = 4;
/** How long after Esc a Claude has stopped, or is at work on what was queued. */
const ESC_LOOK_MS = 4_000;
/** Why gw leaves a stage's pane open, as its title says it. All but the last: closing it could lose words of the person's that gw can't read. */
type LeftFor = "stashed draft" | "unsent paste" | "unsent draft" | "open question" | "maybe unsent text" | "shell in use";
function hiddenDraft(x: ClaudeLook): LeftFor | null {
  if (x.stashed) return "stashed draft";
  if (x.box && !x.box.whole) return holdsPaste(x.box.words) ? "unsent paste" : "unsent draft";
  return x.screen === "asking" ? "open question" : x.screen === "other" ? "maybe unsent text" : null; // a draft taller than the pane, say
}
/** A title gw gives a stage's pane. */
const STAGE_TITLE = /^(?:working|stopped) · /;
/** … and the one it gives when it leaves that pane to the person: with why, for as long as that is known to hold. */
const LEFT_TITLE = /^yours(, [a-z ]+)? · .+ \(attempt \d+\)$/;

/**
 * Close a stage's pane gw is done with (ORCHID-781), its agent with it, or leave it to the person who is using it: then it
 * is titled theirs and the play's activity says so. What it printed is in savePaneText's file either way.
 *
 * An agent that is still there ends with its stage, and words the person had typed to it and not sent are kept: the play's
 * window shows them. When gw can't read all of them (a paste, a draft taller than the pane, one put aside), nothing is
 * closed: the pane is theirs, and its Claude keeps the rules it started with. A shell somebody typed in stays too.
 */
export async function letGoOfStagePane(f: Factory, h: Herdr, ref: PlayRef, pane: string, agent: string | undefined, waitMs?: number): Promise<PaneUse> {
  if (h.paneTab(pane) === null) return "gone";
  const live = agent !== undefined && agentPane(h, agent) === pane;
  const title = h.paneList(pane.split(":")[0]!).find((p) => p.pane_id === pane)?.label ?? "";
  // Herdr can give a closed pane's id to a new one, so gw's agent or gw's title has to be there. Any other pane isn't touched.
  if (!live && !STAGE_TITLE.test(title)) return "in_use";
  const leaveOpen = (why: LeftFor): PaneUse => {
    titlePane(h, pane, title.replace(/^(?:working|stopped)(?= ·)/, `yours, ${why}`));
    appendEvent(f, ref, "note", { stagePane: "left open", pane, why });
    return "in_use";
  };
  if (live) {
    let look = await claudeLook(h, agent, pane, { stash: true });
    // A screen gw doesn't know is most often one being drawn.
    for (let i = 1; hiddenDraft(look) && i < BOX_LOOKS; i++) {
      await Bun.sleep(Math.min(waitMs ?? LOOK_WAIT_MS, 300));
      look = await claudeLook(h, agent, pane, { stash: true });
    }
    const why = hiddenDraft(look);
    if (why) {
      const worked = stopWorking(h, agent, pane);
      const use = leaveOpen(why);
      if (worked !== false) {
        // Esc may only have closed a list or a search that stood open there, and what the person had queued is sent after it.
        await Bun.sleep(waitMs ?? ESC_LOOK_MS);
        const now = works(h, agent, pane);
        const said = now === null ? "may still work" : now ? "still working" : worked ? "stopped working" : null;
        if (said) appendEvent(f, ref, "note", { stagePane: said, pane });
      }
      return use;
    }
    if (look.screen === "draft") {
      saveUnsent(f, ref, agent, look.box!.words);
      appendEvent(f, ref, "note", { stagePane: "closed with unsent words" });
    } else if (look.screen === "unclear") appendEvent(f, ref, "note", { stagePane: "closed, box unclear" });
    // One that ended meanwhile left a shell, which the person may be using.
    if (look.screen !== "gone") {
      h.paneClose(pane);
      return "unused";
    }
  }
  let use = await settledUse(h, pane, { waitMs });
  if (use === "unused") use = closeShell(h, pane);
  // An agent that was still starting is one now.
  if (use === "in_use" && !live && agent !== undefined && agentPane(h, agent) === pane) return letGoOfStagePane(f, h, ref, pane, agent, waitMs);
  return use === "in_use" ? leaveOpen("shell in use") : use;
}

/** Herdr's answers that say the agent, or its pane, isn't there any more. */
const NOT_THERE = new Set(["agent_not_running", "agent_not_found", "pane_not_found"]);

/** Whether that agent works in that pane; null when Herdr doesn't say: no answer, or a status it doesn't know. */
function works(h: Herdr, agent: string, pane: string): boolean | null {
  try {
    const { agent: now } = h.call(["agent", "get", agent]) as { agent?: AgentInfo };
    if (!now) return null;
    return now.pane_id === pane && (now.agent_status === "unknown" ? null : now.agent_status === "working");
  } catch (e) {
    if (!(e instanceof HerdrError)) throw e;
    return NOT_THERE.has(e.code) ? false : null;
  }
}

/**
 * A Claude left open because of a draft has nothing to work on any more: its stage is over. One Esc stops it, most times,
 * and leaves its box alone; two in a row can clear the draft, so gw never sends another, and none when it can't tell that
 * the Claude works. Whether it was working, as `works` says it.
 */
function stopWorking(h: Herdr, agent: string, pane: string): boolean | null {
  const now = works(h, agent, pane);
  if (!now) return now;
  try {
    h.call(["pane", "send-keys", pane, "esc"]);
  } catch (e) {
    if (!(e instanceof HerdrError)) throw e;
  }
  return true;
}

/**
 * Panes gw left to the person share the play's column, and two of them leave the next stage a few rows, too few for
 * Claude's box. So they go to a tab of their own when a stage needs the room, with all that is in them. Never the one the
 * person is in: their keys would go on to another pane. One Herdr won't move (a zoomed tab) stays too.
 */
function makeRoom(f: Factory, h: Herdr, play: PlayState): void {
  for (const { pane_id: pane } of h.paneList(play.herdr.workspaceId!).filter((p) => p.tab_id === play.herdr.tabId && LEFT_TITLE.test(p.label ?? ""))) {
    try {
      if (h.paneToOwnTab(pane, `yours · ${play.id}`)) appendEvent(f, play, "note", { stagePane: "moved", pane });
    } catch (e) {
      if (!(e instanceof HerdrError)) throw e;
    }
  }
}

/**
 * Open the play's one working pane for a stage. A pane left from an earlier attempt (a failed stage the
 * person has now retried) is closed first, so the retry takes the same slot rather than stacking a new one.
 */
export async function openStagePane(
  f: Factory,
  h: Herdr,
  play: PlayState,
  o: { withMaestro: boolean; cwd: string; env?: Record<string, string>; stage: StageId; attempt: number; waitMs?: number },
): Promise<string> {
  if (play.herdr.stagePaneId) await letGoOfStagePane(f, h, play, play.herdr.stagePaneId, play.herdr.stageAgent, o.waitMs);
  makeRoom(f, h, play);
  const slot = o.withMaestro ? PLAY_LAYOUT.working : PLAY_LAYOUT.workingSolo;
  const pane = h.paneSplit(play.herdr.viewerPaneId!, { ...slot, cwd: o.cwd, env: o.env });
  titlePane(h, pane, stagePaneTitle("working", o.stage, o.attempt));
  return pane;
}

/** Mark a failed stage's pane stopped: it stays open so the person can see what happened, until retry. */
export function stopStagePane(h: Herdr, pane: string, stage: StageId, attempt: number): void {
  titlePane(h, pane, stagePaneTitle("stopped", stage, attempt));
}

function titlePane(h: Herdr, pane: string, title: string): void {
  try {
    h.paneRename(pane, title);
  } catch {
    /* cosmetic */
  }
}

/** While the play sits in one of these, a failed stage's pane is still the thing to look at. */
const KEEP_STAGE_PANE: PlayStatus[] = ["manual", "blocked", "stopped"];

/**
 * Close a stage's pane nothing needs any more: its agent ended (Herdr restarted, say), or the person accepted, rejected or
 * answered past the failed stage without a retry (a retry closes it itself). Until then a failed stage's live agent is the
 * thing to look at. A pane somebody is using stays theirs. Returns true when it closed one.
 */
export async function tidyStagePane(f: Factory, h: Herdr, ref: PlayRef, waitMs?: number): Promise<boolean> {
  const play = loadPlay(f, ref);
  const { stagePaneId: pane, stageAgent: agent } = play.herdr;
  if (!pane || play.status === "running") return false;
  if (KEEP_STAGE_PANE.includes(play.status) && agent && h.agentGet(agent)?.pane_id === pane) return false;
  const use = await letGoOfStagePane(f, h, ref, pane, agent, waitMs);
  // Re-read: only the herdr fields change, whatever else moved meanwhile.
  const cur = loadPlay(f, ref);
  if (cur.herdr.stagePaneId === pane) savePlay(f, { ...cur, herdr: { ...cur.herdr, stagePaneId: undefined, stageAgent: undefined } });
  return use === "unused";
}

/**
 * Is a play's viewer (`gw watch <ref> --drive`) running in its pane? `gone`: no pane. `dead`: the pane holds only a
 * shell at its prompt. `busy`: something else holds the pane's foreground, so nothing is typed into it. `live`: the
 * viewer runs, or Herdr can't say (older Herdr), which is how every pane that exists was treated before ORCHID-564.
 */
export function viewerState(h: Herdr, play: PlayState): "live" | "dead" | "busy" | "gone" {
  const pane = play.herdr.viewerPaneId;
  if (!pane || !h.paneExists(pane)) return "gone";
  const p = paneShell(h, pane);
  if (!p) return "live";
  const ref = refString(play);
  if (p.foreground.some((x) => x.argv.some((a, i) => a === "watch" && x.argv[i + 1] === ref))) return "live";
  return onlyShell(p) ? "dead" : "busy";
}

/**
 * Leave a play's old tab for a new one. Only shells nobody uses are closed: the viewer's, and those the maestro or a stage
 * left. A Claude that is there keeps its pane, with its conversation and what stands in its box: the play's new window
 * takes the maestro over (ensureMaestro) and lets go of the stage's once it's over (letGoOfStagePane). With any pane left,
 * the tab stays, named the play's old window.
 */
function leaveOldTab(f: Factory, h: Herdr, play: PlayState): void {
  const tab = play.herdr.tabId!;
  // Without a maestro in this factory's settings, nothing takes a live one over: it's the person's.
  const maestro = f.config.herdr.maestro ? agentPane(h, maestroName(play)) : undefined;
  const stage = agentPane(h, play.herdr.stageAgent);
  // A pane whose agent ended is a shell now, which the person may be using. Herdr can give a closed pane's id to a new one
  // after a restart, so gw's title has to be on it too.
  const left = [readMaestroRecord(f, play)?.pane, play.herdr.stagePaneId];
  const titled = /^(?:maestro|working ·|stopped ·)/;
  const panes = h.paneList(play.herdr.workspaceId!).filter((p) => p.tab_id === tab);
  const stays = ({ pane_id: pane, label }: (typeof panes)[number]) => {
    if (pane === maestro || pane === stage) return true;
    if (pane === play.herdr.viewerPaneId) return closeShell(h, pane, { command: viewerCommand(f, play) }) === "in_use";
    return !(left.includes(pane) && titled.test(label ?? "")) || closeShell(h, pane) === "in_use";
  };
  const open = panes.filter(stays).map((p) => p.pane_id);
  if (panes.length && !open.length) return; // the tab went with its last pane
  // The play's name and state are the new tab's now.
  if (open.includes(play.herdr.viewerPaneId!)) titlePane(h, play.herdr.viewerPaneId!, `yours · ${oldWindow(play.id)}`);
  try {
    h.tabRename(tab, oldWindow(play.id));
  } catch (e) {
    if (!(e instanceof HerdrError)) throw e; // cosmetic: the play opens all the same
  }
  const others = open.filter((pane) => pane !== maestro && pane !== stage);
  if (others.length || !panes.length) appendEvent(f, play, "note", { herdr: "left a tab open", tab, panes: others });
  if (stage && open.includes(stage)) appendEvent(f, play, "note", { herdr: "left a stage's Claude", tab, pane: stage });
}

/** A shell this far into its start-up files still gets to gw's command by itself. */
const SLOW_SHELL_MS = 60_000;

/**
 * Whether a play's viewer isn't up yet though gw typed its command a moment ago: gw types nothing more there and opens no
 * other tab until that is over. A shell younger than that command lost it, with the Herdr that ended.
 */
function viewerStarting(h: Herdr, play: PlayState, viewer: ReturnType<typeof viewerState>): boolean {
  const at = play.herdr.viewerTypedAt;
  if (!at || (viewer !== "dead" && viewer !== "busy") || Math.abs(Date.now() - at) >= (viewer === "busy" ? SLOW_SHELL_MS : STARTS_MS)) return false;
  const shell = paneShell(h, play.herdr.viewerPaneId!)?.shellPid;
  const born = shell ? startedAt(shell) : null;
  return born === null || born <= at + 1000;
}

/**
 * Whether this pane is no longer the play's window: its tab was opened anew, and the new one is up or starting. A window
 * whose shell took long then stops instead of driving the play a second time (ORCHID-781).
 */
export function superseded(h: Herdr, play: PlayState, pane: string): boolean {
  const now = play.herdr.viewerPaneId;
  if (!now || now === pane) return false;
  const viewer = viewerState(h, play);
  return viewer === "live" || viewerStarting(h, play, viewer);
}

/**
 * Play = Herdr tab, built to PLAY_LAYOUT. Its root pane is the board (viewer/driver); the maestro joins on the
 * left once the driver starts, and stage agents open in the working slot. Reopening a play whose board is
 * gone builds the layout again in a new tab, and takes a live maestro along (see leaveOldTab), so a reopened play looks like
 * a new one, never like two half tabs.
 *
 * A viewer that died and left a shell (ORCHID-564) is started again in place, so the tab keeps its layout, but only while
 * nobody uses that shell: gw's command would run whatever stands half typed there. Otherwise, and when a program holds that
 * shell for longer than its start-up files take, it opens in a new tab, and the shell stays the person's.
 */
export function ensurePlayTab(f: Factory, h: Herdr, ref: PlayRef, waitMs = LOOK_WAIT_MS): PlayState {
  const workspaceId = ensureClientWorkspace(f, h, loadPlay(f, ref).client);
  const state = (play: PlayState) => (play.herdr.tabId && play.herdr.workspaceId === workspaceId ? viewerState(h, play) : "gone");
  /** Its window is up, or gets there by itself. One that is paused doesn't, but a window opened after it does, and takes the play over. */
  const up = (play: PlayState, viewer: ReturnType<typeof viewerState>) => {
    const paused = pausedDriver(f, ref);
    if (paused && !(Date.parse(paused.startedAt) < (play.herdr.viewerTypedAt ?? 0))) return false;
    return viewer === "live" || (viewer !== "gone" && driverOf(f, ref) !== null) || viewerStarting(h, play, viewer);
  };
  const unused = (play: PlayState) =>
    h.paneTab(play.herdr.viewerPaneId!) === play.herdr.tabId && h.tabLabel(play.herdr.tabId!) === play.id && paneUse(h, play.herdr.viewerPaneId!, { command: viewerCommand(f, ref), toType: true }) === "unused";
  // Asking Herdr takes a while, and the person may stop or decide the play meanwhile: only its Herdr part is written, on the
  // play as it is right now.
  const record = (to: (herdr: PlayState["herdr"]) => PlayState["herdr"]) => {
    const now = loadPlay(f, ref);
    return savePlay(f, { ...now, herdr: to(now.herdr) });
  };
  // After a restart a shell needs a moment to reach its prompt, and has the programs of its start-up files in front until
  // then. Looked at before the lock, so nobody waits for it.
  for (let i = 1; i < LOOKS; i++) {
    const play = loadPlay(f, ref);
    const viewer = state(play);
    if (up(play, viewer)) return play; // a stage's start asks too: a running window needs no lock
    if (viewer === "gone" || (viewer === "dead" && unused(play))) break;
    Atomics.wait(sleeper, 0, 0, waitMs);
  }
  return onlyOne(
    f,
    tabLock(ref),
    () => {
      let play = loadPlay(f, ref);
      const viewer = state(play);
      if (up(play, viewer)) return play;
      if (viewer === "dead" && unused(play)) {
        // Saved first: from the next line on, the play is its viewer's to change.
        play = record((herdr) => ({ ...herdr, viewerTypedAt: Date.now() }));
        h.paneRun(play.herdr.viewerPaneId!, viewerCommand(f, ref));
        return play;
      }
      // Tab ids are per session, like workspace ids: close the recorded one only while it is still this play's.
      if (play.herdr.tabId && play.herdr.workspaceId === workspaceId && h.tabLabel(play.herdr.tabId) === play.id) leaveOldTab(f, h, play);
      const tab = h.tabCreate({ workspaceId, label: play.id, cwd: playDir(f, play) });
      play = record(({ stagePaneId, stageAgent }) => ({
        workspaceId,
        tabId: tab.tabId,
        viewerPaneId: tab.rootPaneId,
        viewerTypedAt: Date.now(),
        // A stage's Claude that is still there is the new window's to let go of. Its name is its own in every session.
        ...(stagePaneId && agentPane(h, stageAgent) === stagePaneId ? { stagePaneId, stageAgent } : {}),
      }));
      h.paneRun(tab.rootPaneId, viewerCommand(f, ref));
      return play;
    },
    () => {
      throw new FactoryError(`Another gw is opening ${refString(ref)} in Herdr. Run the command again in a moment.`);
    },
  );
}

/** What gw calls a play's window that a newer one took over from, because a pane in it may be the person's. */
const OLD_WINDOW = /^(.+)'s old window$/;
const oldWindow = (id: string) => `${id}'s old window`;
/** The window in `pane` stopped because its play runs in another tab. It may have titled itself as the play's again until then. */
export function titleOldWindow(h: Herdr, ref: PlayRef, pane: string): void {
  const tab = h.paneTab(pane);
  if (tab && h.tabLabel(tab) === oldWindow(ref.id)) titlePane(h, pane, `yours · ${oldWindow(ref.id)}`);
}
const tidyLock = (client: string): PlayRef => ({ client: "", id: `tidy.${client}` });
/** A title only gw gives a pane beside a play's viewer. */
const isLeft = (title: string) => /^maestro( ·|$)/.test(title) || STAGE_TITLE.test(title) || LEFT_TITLE.test(title) || OLD_WINDOW.test(title.replace(/^yours · /, ""));

/** The panes in a client's workspace that gw titled and may have left there. */
export function leftPanes(f: Factory, h: Herdr, client: string): string[] {
  const workspaceId = clientWorkspace(f, h, client);
  return workspaceId ? h.paneList(workspaceId).filter((p) => isLeft(p.label ?? "")).map((p) => p.pane_id) : [];
}

/**
 * Tidy what gw left in a client's workspace because it couldn't tell whether the person was using it (ORCHID-781). An old
 * window closes once every pane in it is one gw titled that holds an idle shell nobody typed in. So does a maestro's pane
 * from before the restart that a newer maestro took over from (`restored`: the panes Herdr brought back). And a pane left
 * open for unsent words stops saying so once its Claude has ended, as at a restart: the words are gone then.
 */
export function tidyLeftWindows(f: Factory, h: Herdr, client: string, restored: string[] = []): void {
  onlyOne(f, tidyLock(client), () => {
    const workspaceId = clientWorkspace(f, h, client);
    if (!workspaceId) return;
    const panes = h.paneList(workspaceId);
    const tabs = h.tabList(workspaceId);
    for (const t of tabs) {
      const id = OLD_WINDOW.exec(t.label ?? "")?.[1];
      const inIt = panes.filter((p) => p.tab_id === t.tab_id);
      const idle = (p: (typeof panes)[number]) => isLeft(p.label ?? "") && paneUse(h, p.pane_id, { command: viewerCommand(f, { client, id: id! }) }) === "unused";
      // All of them or none: the tab goes with its last pane.
      if (id && inIt.length && inIt.every(idle)) for (const p of inIt) closeShell(h, p.pane_id, { command: viewerCommand(f, { client, id }) });
    }
    if (restored.length) {
      for (const play of listPlays(f, client)) {
        const now = readMaestroRecord(f, play)?.pane;
        for (const p of panes.filter((x) => x.tab_id === play.herdr.tabId && x.pane_id !== now && restored.includes(x.pane_id) && /^maestro( ·|$)/.test(x.label ?? ""))) {
          closeShell(h, p.pane_id);
        }
      }
    }
    const claims = panes.filter((p) => LEFT_TITLE.exec(p.label ?? "")?.[1]);
    if (!claims.length) return;
    // When gw left each pane open. Herdr may have given a closed one's id to another since, so the last counts.
    const left = new Map<string, number>();
    for (const e of listPlays(f, client).flatMap((p) => readEvents(f, p))) {
      if (e.type === "note" && e.data.stagePane === "left open") left.set(String(e.data.pane), Math.max(Date.parse(e.ts), left.get(String(e.data.pane)) ?? 0));
    }
    for (const { pane_id: pane, label } of claims) {
      const since = left.get(pane);
      const there = h.paneProcesses(pane)?.foreground.some((x) => {
        const started = !bareShell(x) && x.pid ? startedAt(x.pid) : null;
        return since !== undefined && started !== null && started + 1000 < since; // a start time is right to about a second
      });
      if (!there) titlePane(h, pane, label!.replace(/^yours, [a-z ]+(?= ·)/, "yours"));
    }
  }, () => {}, 0);
}
