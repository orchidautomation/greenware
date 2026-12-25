import { existsSync } from "node:fs";
import { join } from "node:path";
import { ensureShim, type Factory } from "../core/factory.ts";
import { readJson, writeJson } from "../core/fsutil.ts";
import { stageDef } from "../core/pipeline.ts";
import { appendEvent, loadPlay, type PlayRef, playDir, refString, savePlay } from "../core/play.ts";
import type { PlayState, PlayStatus, StageId } from "../core/schemas.ts";
import { z } from "zod";
import { Herdr } from "./cli.ts";
import { maestroName, readMaestroRecord } from "./maestro-settings.ts";
import { bareShell, paneUse } from "./pane-use.ts";

/** Single-quote a value for a POSIX shell command line (Herdr `pane run` types the line into a shell). */
export function shq(v: string): string {
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

/** Herdr reporter source and agent label for every Greenware play. */
export const SOURCE = "greenware";
export const AGENT_LABEL = "greenware";

const HerdrMap = z.object({ clients: z.record(z.string(), z.object({ workspaceId: z.string(), /** The pane gw opened for the client's board. */ boardPaneId: z.string().optional() })).default({}) });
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
  const known = clientWorkspace(f, h, client);
  if (known) {
    restoreBoard(f, h, client);
    return known;
  }
  const ws = h.workspaceCreate({ label: `gw:${client}`, cwd: f.root });
  // The workspace's first tab is the client's board, named so (ORCHID-284); plays get their own tabs.
  h.tabRename(ws.rootTabId, CLIENT_BOARD_TAB);
  h.paneRun(ws.rootPaneId, clientBoardCommand(f, client));
  recordBoard(f, client, ws.workspaceId, ws.rootPaneId);
  return ws.workspaceId;
}

/** The workspace gw opened for a client, while it is there. */
function clientWorkspace(f: Factory, h: Herdr, client: string): string | null {
  const known = readMap(f).clients[client]?.workspaceId;
  // Herdr ids are per session ("w1" exists in every one) and a factory is opened from more than one session
  // (the startup hook runs in each). A recorded id is ours only while it still carries our label; otherwise
  // it is someone else's workspace, and play tabs must not open there.
  return known && h.workspaceLabel(known) === `gw:${client}` ? known : null;
}

function recordBoard(f: Factory, client: string, workspaceId: string, boardPaneId: string): void {
  const map = readMap(f);
  map.clients[client] = { workspaceId, boardPaneId };
  writeJson(mapPath(f), map);
}

/** The clients gw has opened a workspace for. */
export const clientsInHerdr = (f: Factory): string[] => Object.keys(readMap(f).clients);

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

/**
 * live: the board runs there, or Herdr can't say. shell: only a shell is left, in a tab still named `board` (Herdr can give
 * a closed pane's id to a new one after a restart). busy: anything else, such as a shell's startup files.
 */
function boardState(h: Herdr, { pane, tab }: { pane: string; tab: string }, client: string): "live" | "shell" | "busy" {
  const p = h.paneProcesses(pane);
  if (!p || p.foreground.some((x) => x.argv.some((a, i) => a === "board" && x.argv[i + 1] === "--client" && x.argv[i + 2] === client))) return "live";
  return p.foreground.every(bareShell) && h.tabLabel(tab) === CLIENT_BOARD_TAB ? "shell" : "busy";
}

/**
 * After a Herdr restart a client's board is an empty shell: start it again there, unless anybody has typed in that shell
 * since. A board the person closed or quit stays closed; its key brings it back (openClientBoard). `busy` (its shell
 * may still be starting) is worth another look a moment later.
 */
export function restoreBoard(f: Factory, h: Herdr, client: string): "done" | "busy" {
  const workspaceId = clientWorkspace(f, h, client);
  const at = workspaceId && boardPane(f, h, client, workspaceId);
  if (!at) return "done";
  const state = boardState(h, at, client);
  if (state === "live") return "done";
  if (state === "busy" || paneUse(h, at.pane) !== "unused") return "busy";
  h.paneRun(at.pane, clientBoardCommand(f, client));
  recordBoard(f, client, workspaceId, at.pane);
  return "done";
}

/**
 * The person asked for a client's board (its key): bring it to the front, running. Its own pane when the board runs there
 * or is a shell nobody uses, else a new `board` tab, so nothing is typed into a shell somebody works in.
 */
export function openClientBoard(f: Factory, h: Herdr, client: string, workspaceId: string): void {
  const command = clientBoardCommand(f, client);
  const at = boardPane(f, h, client, workspaceId);
  const state = at && boardState(h, at, client);
  if (at && (state === "live" || (state === "shell" && paneUse(h, at.pane, { command }) === "unused"))) {
    if (state === "shell") h.paneRun(at.pane, command);
    recordBoard(f, client, workspaceId, at.pane);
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

/** The working pane's title: "working · Plan (attempt 1)", or "stopped · …" once its stage failed. */
export function stagePaneTitle(state: "working" | "stopped", stage: StageId, attempt: number): string {
  return `${state} · ${stageDef(stage).title} (attempt ${attempt})`;
}

/**
 * Open the play's one working pane for a stage. A pane left from an earlier attempt (a failed stage the
 * person has now retried) is closed first, so the retry takes the same slot rather than stacking a new one.
 */
export function openStagePane(
  h: Herdr,
  o: { viewerPaneId: string; previous?: string; withMaestro: boolean; cwd: string; env?: Record<string, string>; stage: StageId; attempt: number },
): string {
  if (o.previous) h.paneClose(o.previous); // the user may have closed it already
  const slot = o.withMaestro ? PLAY_LAYOUT.working : PLAY_LAYOUT.workingSolo;
  const pane = h.paneSplit(o.viewerPaneId, { ...slot, cwd: o.cwd, env: o.env });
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
const KEEP_STAGE_PANE: PlayStatus[] = ["running", "manual", "blocked", "stopped"];

/**
 * Close a working pane the play has moved past: a failed stage's pane once the person accepted, rejected or
 * answered past it without a retry (a retry closes it itself). Returns true when it closed one.
 */
export function tidyStagePane(f: Factory, h: Herdr, ref: PlayRef): boolean {
  const play = loadPlay(f, ref);
  const pane = play.herdr.stagePaneId;
  if (!pane || KEEP_STAGE_PANE.includes(play.status)) return false;
  h.paneClose(pane);
  // Re-read: only the herdr fields change, whatever else moved meanwhile.
  const cur = loadPlay(f, ref);
  if (cur.herdr.stagePaneId === pane) savePlay(f, { ...cur, herdr: { ...cur.herdr, stagePaneId: undefined, stageAgent: undefined } });
  return true;
}

/**
 * Is a play's viewer (`gw watch <ref> --drive`) running in its pane? `gone`: no pane. `dead`: the pane holds only a
 * shell at its prompt. `busy`: something else holds the pane's foreground, so nothing is typed into it. `live`: the
 * viewer runs, or Herdr can't say (older Herdr), which is how every pane that exists was treated before ORCHID-564.
 */
export function viewerState(h: Herdr, play: PlayState): "live" | "dead" | "busy" | "gone" {
  const pane = play.herdr.viewerPaneId;
  if (!pane || !h.paneExists(pane)) return "gone";
  const fg = h.paneProcesses(pane)?.foreground;
  if (!fg) return "live";
  const ref = refString(play);
  if (fg.some((p) => p.argv.some((a, i) => a === "watch" && p.argv[i + 1] === ref))) return "live";
  return fg.every(bareShell) ? "dead" : "busy";
}

/**
 * Close a play's old tab when its viewer is gone. Only gw's own panes go with it: the maestro and a stage's.
 * With any other pane in the tab (the person split it, or works in the shell the maestro left), the tab stays with that pane.
 */
function closeOldTab(f: Factory, h: Herdr, play: PlayState): void {
  const tab = play.herdr.tabId!;
  const agents = [maestroName(play), play.herdr.stageAgent].map((name) => name && h.agentGet(name)?.pane_id);
  // A pane whose agent ended is a shell now, which the person may be using. Herdr can give a closed pane's id to a new one
  // after a restart, so gw's title has to be on it too.
  const left = [readMaestroRecord(f, play)?.pane, play.herdr.stagePaneId];
  const titled = /^(?:maestro|working ·|stopped ·)/;
  const panes = h.paneList(play.herdr.workspaceId!).filter((p) => p.tab_id === tab);
  const others = panes.filter((p) => !agents.includes(p.pane_id) && !(left.includes(p.pane_id) && titled.test(p.label ?? "") && paneUse(h, p.pane_id) === "unused"));
  if (panes.length && !others.length) return h.tabClose(tab);
  for (const p of panes.filter((x) => !others.includes(x))) h.paneClose(p.pane_id);
  appendEvent(f, play, "note", { herdr: "left a tab open", tab, panes: others.map((p) => p.pane_id) });
}

/**
 * Play = Herdr tab, built to PLAY_LAYOUT. Its root pane is the board (viewer/driver); the maestro joins on the
 * left once the driver starts, and stage agents open in the working slot. Reopening a play whose board is
 * gone closes its old tab (the maestro and any stage pane in it; see closeOldTab) and builds the layout again from
 * scratch, so a reopened play looks like a new one, never like two half tabs.
 */
export function ensurePlayTab(f: Factory, h: Herdr, ref: PlayRef): PlayState {
  let play = loadPlay(f, ref);
  const workspaceId = ensureClientWorkspace(f, h, play.client);
  if (play.herdr.tabId && play.herdr.viewerPaneId && play.herdr.workspaceId === workspaceId) {
    const viewer = viewerState(h, play);
    if (viewer === "live" || viewer === "busy") return play;
    // The pane is there but its `gw watch --drive` died and left a shell (ORCHID-564): start the viewer again in
    // place, so the tab keeps its layout and the play has a driver.
    if (viewer === "dead") {
      h.paneRun(play.herdr.viewerPaneId, viewerCommand(f, ref));
      return play;
    }
  }
  // Tab ids are per session, like workspace ids: close the recorded one only while it is still this play's.
  if (play.herdr.tabId && play.herdr.workspaceId === workspaceId && h.tabLabel(play.herdr.tabId) === play.id) closeOldTab(f, h, play);
  const tab = h.tabCreate({ workspaceId, label: play.id, cwd: playDir(f, play) });
  play = savePlay(f, { ...play, herdr: { workspaceId, tabId: tab.tabId, viewerPaneId: tab.rootPaneId } });
  h.paneRun(tab.rootPaneId, viewerCommand(f, ref));
  return play;
}
