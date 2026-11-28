import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { appendJsonl, nowIso, readJson, slugify, writeAtomic, writeJson } from "./fsutil.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { signRecord, verifyRecord } from "./integrity.ts";
import { Breakdown, PlayEvent, PlayState, type PlayStatus, type StageId } from "./schemas.ts";

export interface PlayRef {
  client: string;
  id: string;
}

export function playDir(f: Factory, ref: PlayRef): string {
  return join(f.root, "plays", ref.client, ref.id);
}

/** Parse "client/play-id". */
export function parseRef(text: string): PlayRef {
  const m = /^([a-z0-9][a-z0-9-]*)\/([a-z0-9][a-z0-9-]*)$/.exec(text);
  if (!m) throw new FactoryError(`Expected <client>/<play-id>, got "${text}"`);
  return { client: m[1]!, id: m[2]! };
}

export function refString(ref: PlayRef): string {
  return `${ref.client}/${ref.id}`;
}

/**
 * Load a play's state. state.json sits in the agent's working folder, so it must carry the engine's
 * signature and name the play it was loaded as; anything else was not written by the engine.
 */
export function loadPlay(f: Factory, ref: PlayRef): PlayState {
  const path = join(playDir(f, ref), "state.json");
  if (!existsSync(path)) throw new FactoryError(`No play ${refString(ref)}`);
  const raw = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  if (!verifyRecord(f.root, raw)) throw new FactoryError(`${refString(ref)}: state.json was modified outside the engine (signature mismatch); refusing to run it`);
  const state = PlayState.parse(raw);
  if (state.client !== ref.client || state.id !== ref.id) {
    throw new FactoryError(`${refString(ref)}: state.json names ${state.client}/${state.id}; refusing to run it`);
  }
  return state;
}

export function savePlay(f: Factory, state: PlayState): PlayState {
  const next = PlayState.parse({ ...state, updatedAt: nowIso() });
  writeJson(join(playDir(f, state), "state.json"), signRecord(f.root, next as unknown as Record<string, unknown>));
  return next;
}

export function appendEvent(
  f: Factory,
  ref: PlayRef,
  type: PlayEvent["type"],
  data: Record<string, unknown> = {},
  stage?: StageId,
): void {
  const ev = PlayEvent.parse({ ts: nowIso(), play: refString(ref), stage, type, data });
  appendJsonl(join(playDir(f, ref), "events.jsonl"), ev);
}

export function readEvents(f: Factory, ref: PlayRef): PlayEvent[] {
  const path = join(playDir(f, ref), "events.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter(Boolean)
    .map((l) => PlayEvent.parse(JSON.parse(l)));
}

export function setStatus(f: Factory, state: PlayState, status: PlayStatus, message?: string): PlayState {
  const prev = state.status;
  const next = savePlay(f, { ...state, status, statusMessage: message });
  if (prev !== status || message) {
    appendEvent(f, state, "status.changed", { from: prev, to: status, message }, state.stage);
  }
  return next;
}

function uniqueId(f: Factory, client: string, base: string): string {
  const existing = new Set(listPlays(f, client).map((p) => p.id));
  for (let n = 1; ; n++) {
    const id = `${base}-${String(n).padStart(2, "0")}`;
    if (!existing.has(id)) return id;
  }
}

/** Openers people type before the actual idea ("start a play where we …", "can you build …"). */
const LEAD_IN =
  /^(?:(?:please|pls|hey|ok|okay|so|can you|could you|would you|i want(?: you)? to|i'd like(?: you)? to|we want to|we need to|let'?s|help me|start|create|build|set up|spin up)\s+)*(?:(?:(?:a|an|the)\s+)?(?:new\s+)?(?:play|workflow|campaign)\s+)?(?:(?:where|that|which|to|for|so that|in which)\s+)?(?:(?:we|i|you)\s+)?/i;

/** A play id that reads like the idea: lead-in phrases dropped, cut at a word boundary. */
export function playSlug(idea: string, max = 40): string {
  const core = idea.trim().replace(LEAD_IN, "");
  const s = slugify(core || idea, 200);
  if (s.length <= max) return s;
  const cut = s.slice(0, max + 1);
  const i = cut.lastIndexOf("-");
  return i > 0 ? cut.slice(0, i) : s.slice(0, max);
}

export function createPlay(f: Factory, client: string, idea: string, opts: { id?: string } = {}): PlayState {
  const c = loadClient(f, client); // validates the client exists
  // Every stage after Gate A writes to the client's workspace; find out now, not after an approval.
  if (!c.clayWorkspaceId) {
    throw new FactoryError(
      `Client ${client} has no Clay workspace pinned, so a play would stop at Build. Sign in to its Clay login and run gw client pin ${client} (or set it with gw client add ${client} --workspace-id <id>). Checklist: gw client status ${client}`,
    );
  }
  const id = opts.id ?? uniqueId(f, client, playSlug(idea));
  const ref = { client, id };
  if (existsSync(join(playDir(f, ref), "state.json"))) throw new FactoryError(`Play ${refString(ref)} exists`);
  const ts = nowIso();
  const state = PlayState.parse({
    schema: "greenware.play/v1",
    id,
    client,
    idea,
    stage: "decompose",
    status: "ready",
    createdAt: ts,
    updatedAt: ts,
  });
  writeAtomic(join(playDir(f, ref), "idea.md"), `# Idea\n\n${idea.trim()}\n`);
  savePlay(f, state);
  appendEvent(f, ref, "play.created", { idea });
  return state;
}

export function listPlays(f: Factory, client?: string): PlayState[] {
  const root = join(f.root, "plays");
  if (!existsSync(root)) return [];
  const clients = client ? [client] : readdirSync(root);
  const out: PlayState[] = [];
  for (const c of clients) {
    const dir = join(root, c);
    if (!existsSync(dir)) continue;
    for (const id of readdirSync(dir)) {
      const path = join(dir, id, "state.json");
      if (existsSync(path)) out.push(readJson(path, PlayState));
    }
  }
  return out.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

/** How Decompose read the idea, in the person's terms: what the workflow does, what starts it, where results go. */
export interface Reading {
  job: string;
  trigger: string;
  destinations: string[];
}

export function loadReading(f: Factory, ref: PlayRef): Reading | null {
  const p = join(playDir(f, ref), "breakdown.json");
  if (!existsSync(p)) return null;
  try {
    const b = readJson(p, Breakdown);
    return { job: b.job, trigger: b.trigger, destinations: b.destinations };
  } catch {
    return null; // an invalid breakdown is reported by Decompose's validation
  }
}

export function readingLines(r: Reading): string[] {
  return [`does:     ${r.job}`, `starts:   ${r.trigger}`, `results:  ${r.destinations.join("; ")}`];
}
