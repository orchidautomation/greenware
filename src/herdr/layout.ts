import { existsSync } from "node:fs";
import { join } from "node:path";
import { ensureShim, type Factory } from "../core/factory.ts";
import { readJson, writeJson } from "../core/fsutil.ts";
import { loadPlay, type PlayRef, playDir, refString, savePlay } from "../core/play.ts";
import type { PlayState } from "../core/schemas.ts";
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
  // The workspace's first tab is a client overview; plays get their own tabs.
  h.paneRun(ws.rootPaneId, `${shq(join(ensureShim(f), "gw"))} status ${shq(client)} --watch`);
  map.clients[client] = { workspaceId: ws.workspaceId };
  writeJson(path, map);
  return ws.workspaceId;
}

/** The command a play's viewer pane runs: it renders the play, reports to Herdr and drives the engine. */
export function viewerCommand(f: Factory, ref: PlayRef): string {
  return `${shq(join(ensureShim(f), "gw"))} watch ${shq(refString(ref))} --drive`;
}

/** Play = Herdr tab. Its root pane is the viewer/driver; stage agents split off to its right. */
export function ensurePlayTab(f: Factory, h: Herdr, ref: PlayRef): PlayState {
  let play = loadPlay(f, ref);
  const workspaceId = ensureClientWorkspace(f, h, play.client);
  if (play.herdr.tabId && play.herdr.viewerPaneId && play.herdr.workspaceId === workspaceId && h.paneExists(play.herdr.viewerPaneId)) {
    return play;
  }
  const tab = h.tabCreate({ workspaceId, label: play.id, cwd: playDir(f, play) });
  play = savePlay(f, { ...play, herdr: { workspaceId, tabId: tab.tabId, viewerPaneId: tab.rootPaneId } });
  h.paneRun(tab.rootPaneId, viewerCommand(f, ref));
  return play;
}
