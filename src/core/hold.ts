/**
 * A held play (ORCHID-757): its idea names another client and nobody was there to say which client it is for. The hold
 * is the play's own status, `waiting_human` before Decompose has run, which nothing else produces. So it is in the signed
 * state.json from the first write, and everything that starts ready plays without naming one passes it by, an older gw
 * included. Only a person naming the play clears it (releaseHold).
 */
import { type Factory, FactoryError, listClients } from "./factory.ts";
import { withPlayLease } from "./lease.ts";
import type { Next } from "./next.ts";
import { assertNotRetired, listPlays, loadPlay, MOVING_FROM, type PlayRef, readEvents, refString, setStatus } from "./play.ts";
import { listed, printable } from "./printable.ts";
import type { PlayState } from "./schemas.ts";

export const isHeld = (play: Pick<PlayState, "stage" | "status">): boolean => play.stage === "decompose" && play.status === "waiting_human";

/**
 * The play a new play's words are being moved from (`acme/p-01`), or null. moveHeld (engine.ts) creates the new play
 * held, with this in its signed state, and lets it go in its last write, once the old play is stopped. So a move cut
 * short anywhere leaves at most the old play able to run, and nothing but finishing the move starts the new one.
 */
export const movingFrom = (play: PlayState): string | null => (isHeld(play) && play.statusMessage?.startsWith(MOVING_FROM) ? play.statusMessage.slice(MOVING_FROM.length) : null);

/** A move that was cut short, seen from either of its plays. */
export interface Move {
  from: string;
  to: PlayRef;
  /** The old play was dropped, retired, started or moved elsewhere since, or its client is gone: the new one can only be dropped. */
  dropped: boolean;
  /** The one command that finishes it, or drops the new play. */
  command: string;
}

export function unfinishedMove(f: Factory, play: PlayState): Move | null {
  const waits = (from: PlayState, copy: PlayState) =>
    movingFrom(copy) === refString(from) && (isHeld(from) || (from.stage === "decompose" && from.status === "stopped" && Boolean(from.statusMessage?.endsWith(`: Moved to ${refString(copy)}`))));
  const source = movingFrom(play);
  if (source === null) {
    if (!isHeld(play) && !(play.stage === "decompose" && play.status === "stopped")) return null;
    const copy = listPlays(f).find((p) => waits(play, p));
    return copy ? { from: refString(play), to: { client: copy.client, id: copy.id }, dropped: false, command: `gw idea ${copy.client} --from ${refString(play)}` } : null;
  }
  const dropped = !listPlays(f).some((p) => waits(p, play));
  return { from: source, to: { client: play.client, id: play.id }, dropped, command: dropped ? `gw stop ${refString(play)} --comment "Its move was dropped"` : `gw idea ${play.client} --from ${source}` };
}

/** Refuses to start, retry or move either play of a move that was cut short. */
export function refuseWhileMoving(f: Factory, play: PlayState): void {
  const m = unfinishedMove(f, play);
  if (m) throw new FactoryError(`The move of ${printable(m.from)} to ${refString(m.to)} was ${m.dropped ? `dropped, so ${refString(m.to)} can't start.` : "cut short; only finishing it goes on."}\nnext: ${m.command}`);
}

/** A held play and the two commands that settle it. */
export interface Held {
  ref: string;
  /** The other clients the idea names. */
  clients: string[];
  /** Starts it for the client it was typed for. */
  run: string;
  /** Starts the same words for the client they name, and stops this one (moveHeld in engine.ts). Several names: it asks which. */
  move: string;
  /** Set on both plays of a move that was cut short, and says so: `run` and `move` are then both the one command that goes on. */
  cutShort?: string;
}

export function heldPlay(f: Factory, play: PlayState): Held {
  const ref = refString(play);
  const m = unfinishedMove(f, play);
  if (m) {
    const cutShort = m.from === ref ? `Its move to ${refString(m.to)} was cut short.` : m.dropped ? `It was being moved from ${printable(m.from)}, and that was dropped.` : `Its move from ${m.from} was cut short.`;
    return { ref, clients: [m.to.client], run: m.command, move: m.command, cutShort };
  }
  // The event is a file in the play's folder, so only names of clients this factory has are taken from it.
  const said = (readEvents(f, play).find((e) => e.type === "play.created")?.data.namesClients ?? []) as unknown;
  const clients = Array.isArray(said) ? listClients(f).filter((id) => id !== play.client && said.includes(id)) : [];
  return { ref, clients, run: `gw run ${ref}`, move: `gw idea ${clients.length === 1 ? `${clients[0]} ` : ""}--from ${ref}` };
}

/** Every held play, oldest first: what a command that starts ready plays leaves alone and says so. */
export const heldPlays = (f: Factory): Held[] => listPlays(f).filter(isHeld).map((p) => heldPlay(f, p));

const onward = (h: Held) => (h.move.startsWith("gw stop ") ? "drop it" : "finish it");

/** "If it is for acme: gw run acme/p-01. If it is for globex: gw stop …" */
export const waysOn = (h: Held): string => h.cutShort ? `${h.cutShort} To ${onward(h)}: ${h.move}` : `If it is for ${h.ref.split("/")[0]}: ${h.run}. If it is for ${h.clients.length ? listed(h.clients, "or") : "another client"}: ${h.move}`;

/** The line a command prints for a held play it did not start. */
export const heldLine = (h: Held): string => h.cutShort ? `${h.ref} was not started. ${waysOn(h)}` : `${h.ref} was not started: its idea names ${h.clients.length ? listed(h.clients, "and") : "another client"} too. ${waysOn(h)}`;

/** What a held play waits for, in a sentence or two. */
export const heldFor = (h: Held, play: PlayState): string => h.cutShort ?? `${play.statusMessage ?? "Which client is it for?"} It hasn't started.`;

/** Its commands, one a line and never wrapped, so each pastes whole. */
export const settleLines = (h: Held): string[] => h.cutShort ? [`${onward(h)}: ${h.move}`] : [`for ${h.ref.split("/")[0]}: ${h.run}`, `for ${h.clients.join(" or ") || "another client"}: ${h.move}`];

/** The next step of a held play: a person's ruling, never an agent's. */
export function heldStep(f: Factory, play: PlayState): Next {
  const h = heldPlay(f, play);
  if (h.cutShort) return { action: "rule", command: h.move, needsHuman: true, reason: `${h.cutShort[0]!.toLowerCase()}${h.cutShort.slice(1, -1)}: ${onward(h)}` };
  const names = h.clients.length ? listed(h.clients, "and") : "another client";
  return {
    action: "rule",
    command: h.run,
    needsHuman: true,
    reason: `the idea names ${names} too: ask which client it is for before running it`,
    alternatives: [{ action: "rule", command: h.move, needsHuman: true, reason: `it is for ${h.clients.length ? listed(h.clients, "or") : "another client"}` }],
  };
}

/** `gw run <client>/<play>`: naming a held play says whose it is, so the hold ends. Any other play comes back as it is. */
export function releaseHold(f: Factory, ref: PlayRef): PlayState {
  const before = loadPlay(f, ref);
  assertNotRetired(before, "run");
  refuseWhileMoving(f, before);
  if (!isHeld(before)) return before;
  if (process.env.GW_STAGE || process.env.GW_PLAY || process.env.GW_STAGE_PROOF) {
    throw new FactoryError(`${refString(ref)} waits for a person to say which client it is for, so a play stage can't start it. Run gw run ${refString(ref)} from your own shell, with GW_STAGE, GW_PLAY and GW_STAGE_PROOF unset.`);
  }
  return withPlayLease(f, ref, () => {
    const play = loadPlay(f, ref);
    refuseWhileMoving(f, play);
    return isHeld(play) ? setStatus(f, play, "ready", `Started for ${play.client}`) : play;
  });
}

/** A held play someone stopped: `gw retry` puts the hold back, whatever `--from` says, so only `gw run` starts it. */
export function stoppedWhileHeld(f: Factory, play: PlayState): boolean {
  if (play.stage !== "decompose" || play.status !== "stopped") return false;
  const stop = readEvents(f, play).filter((e) => e.type === "note" && Boolean(e.data.stopped)).at(-1)?.data.stopped as { from?: string } | undefined;
  return stop?.from === "waiting_human";
}
