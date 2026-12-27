import { clayReads } from "../clay/clayx.ts";
import { callName, isRegistered, lookFor, madeBy, recordedBy, saidCalls, type SaidCall, settledAs, type Shown } from "../clay/said.ts";
import { addResource, loadResources } from "../clay/resources.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { readLedger } from "./ledger.ts";
import { stageDef } from "./pipeline.ts";
import { parseRef, refString, savePlay, setStatus } from "./play.ts";
import type { PlayState } from "./schemas.ts";
import { leftOpen, UNSURE } from "./wait-out.ts";

/** What a message says Clay shows of a recorded call. */
function shownWords(c: SaidCall, s: Extract<Shown, { state: "none" | "several" }>): string {
  return s.state === "none" ? "Clay now shows nothing of it" : `Clay now shows ${s.ids.length} that it could have made (${s.ids.join(", ")})`;
}

export const SAID = "Clay now shows ";
/** The two answers a person can give after the first one wasn't borne out. */
const again = (play: PlayState, c: SaidCall): string =>
  `If it didn't happen: gw client resolve-call ${play.client} ${c.callId} did-not-happen. If it did: gw client resolve-call ${play.client} ${c.callId} happened ${isRegistered(c) ? '--note "<the id of the one it made>"' : '--note "<where it is in Clay>"'}. Then gw retry ${refString(play)}. ${UNSURE}`;

/**
 * Before a stage's agent starts over: every call a person recorded as "happened" is looked up in Clay, so that the agent
 * is told what is there and `gw clay` doesn't make it twice. Blocked when Clay doesn't bear the answer out, can't be read,
 * or when gw can't tell the call from a new one. Nothing is sent.
 */
export function settleSaid(f: Factory, play: PlayState): PlayState {
  if (play.status !== "ready" || !["build", "verify"].includes(play.stage)) return play;
  const { title } = stageDef(play.stage, play.deliverable);
  const open = leftOpen(f, play, true);
  if (open) return setStatus(f, play, "blocked", `${title} wasn't started: ${open.why}`);
  const calls = saidCalls(f, play).filter((c) => c.resolution.outcome === "happened" && !settledAs(play, c));
  if (!calls.length) return play;
  const client = loadClient(f, play.client);
  const clay = () => clayReads({ factory: f, client, play, stage: play.stage, mode: f.config.clay });
  for (const c of calls) {
    const s = lookFor(f, c, clay());
    const said = `${title} wasn't started: ${recordedBy(c)} (\`${callName(c)}\`)`;
    if (s.state === "unread") return setStatus(f, play, "blocked", `${said}, and Greenware couldn't look it up: ${s.why}. Nothing is sent again by itself. When Clay answers again: gw retry ${refString(play)}`);
    if (s.state === "none" || s.state === "several") return setStatus(f, play, "blocked", `${said}, but ${shownWords(c, s)}, so nothing is sent again by itself. ${again(play, c)}`);
    const ids = s.state === "seen" ? s.ids : [];
    if (ids[0] && isRegistered(c)) addResource(f, client, madeBy(c, ids[0], loadResources(f, client)));
    play = savePlay(f, { ...play, said: { ...play.said, [c.callId]: { how: "seen", at: c.resolution.ts, ids } } });
  }
  return play;
}

/**
 * Whether a person may answer again for a call they said had happened: only when Clay, read right now, shows none or
 * several. Returns what it shows; throws with the reason otherwise. `note` is the new answer's.
 */
export function mayAnswerAgain(f: Factory, clientId: string, callId: string, outcome: "happened" | "did-not-happen", note: string | undefined): { first: SaidCall; shows: string[]; words: string } | null {
  const client = loadClient(f, clientId);
  const first = firstAnswer(f, clientId, callId);
  if (!first) return null;
  const ref = parseRef(first.play!);
  const clay = clayReads({ factory: f, client, play: ref, stage: first.stage as "build", mode: f.config.clay });
  const was = `Call ${callId} was already recorded as happened by ${first.resolution.by} at ${first.resolution.ts}`;
  const s = lookFor(f, first, clay);
  if (s.state === "unread") throw new FactoryError(`${was}, and Greenware couldn't read in Clay whether that still holds: ${s.why}. Nothing was changed; try again when Clay answers.`);
  if (s.state === "no-trace") throw new FactoryError(`${was}, and nothing in Clay says otherwise that Greenware can read. That answer is final. If the change isn't there, make it in Clay yourself, then gw retry ${refString(ref)}.`);
  if (s.state === "seen") throw new FactoryError(`${was}, and Clay shows it: ${s.ids.join(", ")}. That answer is final.`);
  const words = shownWords(first, s);
  if (outcome === "happened" && isRegistered(first)) {
    const now = lookFor(f, { ...first, resolution: { ...first.resolution, note } }, clay);
    if (now.state !== "seen") throw new FactoryError(`${was}, but ${words}. Name the one it made by its id: gw client resolve-call ${clientId} ${callId} happened --note "<the id of the one it made>"`);
  }
  return { first, shows: s.state === "several" ? s.ids : [], words };
}

function firstAnswer(f: Factory, clientId: string, callId: string): SaidCall | undefined {
  const ledger = readLedger(f, clientId);
  const play = [...ledger.resolved, ...ledger.calls].find((c) => c.callId === callId)?.play;
  return play ? saidCalls(f, parseRef(play)).find((c) => c.callId === callId && c.resolution.outcome === "happened") : undefined;
}
