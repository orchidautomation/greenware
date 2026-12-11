import { existsSync } from "node:fs";
import { join } from "node:path";
import { ensureShim, type Factory } from "../core/factory.ts";
import { readJson, writeJson } from "../core/fsutil.ts";
import { stageDef } from "../core/pipeline.ts";
import { loadPlay, type PlayRef, playDir, refString, savePlay } from "../core/play.ts";
import type { PlayState, PlayStatus, StageId } from "../core/schemas.ts";
import { z } from "zod";
import { Herdr } from "./cli.ts";

/** Single-quote a value for a POSIX shell command line (Herdr `pane run` types the line into a shell). */
export function shq(v: string): string {
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

/** Herdr reporter source and agent label for every Greenware play. */
export const SOURCE = "greenware";
export const AGENT_LABEL = "greenware";

const HerdrMap = z.object({ clients: z.record(z.string(), z.object({ workspaceId: z.string() })).default({}) });

function mapPath(f: Factory): string {
  return join(f.root, ".greenware", "herdr.json");
}

export function herdrFor(f: Factory): Herdr {
  return new Herdr({ session: f.config.herdr.session });
}

/** The label of a client workspace's first tab. */
export const CLIENT_BOARD_TAB = "board";

/** The command a client workspace's first tab runs: that client's board. */
export function clientBoardCommand(f: Factory, client: string): string {
  return `${shq(join(ensureShim(f), "gw"))} board --client ${shq(client)}`;
}

/** Client = Herdr workspace ("gw:<client>"), created once and reused while it exists. */
export function ensureClientWorkspace(f: Factory, h: Herdr, client: string): string {
  const path = mapPath(f);
  const map = existsSync(path) ? readJson(path, HerdrMap) : HerdrMap.parse({});
  const label = `gw:${client}`;
  const known = map.clients[client]?.workspaceId;
  // Herdr ids are per session ("w1" exists in every one) and a factory is opened from more than one session
  // (the startup hook runs in each). A recorded id is ours only while it still carries our label; otherwise
  // it is someone else's workspace, and play tabs must not open there.
  if (known && h.workspaceLabel(known) === label) return known;
  const ws = h.workspaceCreate({ label, cwd: f.root });
  // The workspace's first tab is the client's board, named so (ORCHID-284); plays get their own tabs.
  h.tabRename(ws.rootTabId, CLIENT_BOARD_TAB);
  h.paneRun(ws.rootPaneId, clientBoardCommand(f, client));
  map.clients[client] = { workspaceId: ws.workspaceId };
  writeJson(path, map);
  return ws.workspaceId;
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
 * The maestro splits off the viewer to the right and is swapped to the left. Without a maestro the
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

const SHELLS = new Set(["sh", "bash", "zsh", "fish", "dash", "ksh", "tcsh", "csh", "nu"]);

/**
 * Is a play's viewer (`gw watch <ref> --drive`) running in its pane? `gone`: no pane. `dead`: the pane holds only a
 * shell at its prompt. `busy`: something else holds the pane's foreground, so nothing is typed into it. `live`: the
 * viewer runs, or Herdr can't say (older Herdr), which is how every pane that exists was treated before ORCHID-564.
 */
export function viewerState(h: Herdr, play: PlayState): "live" | "dead" | "busy" | "gone" {
  const pane = play.herdr.viewerPaneId;
  if (!pane || !h.paneExists(pane)) return "gone";
  const fg = h.paneForeground(pane);
  if (!fg) return "live";
  const ref = refString(play);
  if (fg.some((p) => p.argv.some((a, i) => a === "watch" && p.argv[i + 1] === ref))) return "live";
  // An interactive shell at its prompt: a shell binary with only option flags. `bash deploy.sh` or `sh -c …` is a
  // program that may be reading its input, so the pane counts as busy and nothing is typed into it.
  const shell = (p: { name: string; argv: string[] }) =>
    SHELLS.has((p.name || p.argv[0] || "").replace(/^-/, "").split("/").pop()!) &&
    p.argv.slice(1).every((a) => a.startsWith("-") && a !== "-c" && !a.startsWith("-c"));
  return fg.every(shell) ? "dead" : "busy";
}

/**
 * Play = Herdr tab, built to PLAY_LAYOUT. Its root pane is the board (viewer/driver); the maestro joins on the
 * left once the driver starts, and stage agents open in the working slot. Reopening a play whose board is
 * gone closes its old tab (the maestro and any stage pane in it) and builds the layout again from scratch,
 * so a reopened play looks like a new one, never like two half tabs.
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
  if (play.herdr.tabId && play.herdr.workspaceId === workspaceId && h.tabLabel(play.herdr.tabId) === play.id) h.tabClose(play.herdr.tabId);
  const tab = h.tabCreate({ workspaceId, label: play.id, cwd: playDir(f, play) });
  play = savePlay(f, { ...play, herdr: { workspaceId, tabId: tab.tabId, viewerPaneId: tab.rootPaneId } });
  h.paneRun(tab.rootPaneId, viewerCommand(f, ref));
  return play;
}
