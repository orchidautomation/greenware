/**
 * A held play (ORCHID-757): its idea names another client and nobody was there to say which client it is for. The hold
 * is the play's own status, `waiting_human` before Decompose has run, which nothing else produces. So it is in the signed
 * state.json from the first write, and everything that starts ready plays without naming one passes it by, an older gw
 * included. Only a person naming the play clears it (releaseHold).
 */
import { type Factory, FactoryError, isClient } from "./factory.ts";
import { withPlayLease } from "./lease.ts";
import type { Next } from "./next.ts";
import { hasFactorySecret } from "./integrity.ts";
import { assertNotRetired, listPlays, listPlaysWithProblems, loadPlay, MOVING_FROM, type PlayRef, readEvents, readPlay, refString, setStatus } from "./play.ts";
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
  /** The old play was dropped, retired, started or moved elsewhere since, or it can't be read: the new one can only be dropped. */
  dropped: boolean;
  /** The one command that finishes it, or drops the new play. */
  command: string;
}

/** Stops the old play of an unfinished move, and the new one with it (stopPlay in engine.ts). */
const dropBoth = (from: string) => `gw stop ${from} --comment "<why>"`;

/** The move of `from` to `copy` that still waits to be finished. */
const waiting = (from: string, copy: PlayRef): Move => ({ from, to: { client: copy.client, id: copy.id }, dropped: false, command: `gw idea ${copy.client} --from ${from}` });

/** The plays being moved, by the play their words come from, while inOnePass runs. */
const passes = new WeakMap<Factory, { moves?: Map<string, PlayState> }>();

/**
 * Runs something that looks at many plays without changing any. Only the new play of a move names the other, so finding
 * it reads every play: in here that is done once for all of them, not once for each held play.
 */
export function inOnePass<T>(f: Factory, look: () => T): T {
  if (passes.has(f)) return look();
  passes.set(f, {});
  try {
    return look();
  } finally {
    passes.delete(f);
  }
}

function movesByOldPlay(f: Factory): Map<string, PlayState> {
  const pass = passes.get(f);
  if (pass?.moves) return pass.moves;
  const moves = new Map<string, PlayState>();
  const { plays, unverified } = listPlaysWithProblems(f);
  // As readPlay has it: a new play whose state.json was changed by hand can't start, so it holds nothing up either.
  const changed = new Set(hasFactorySecret(f.root) ? unverified.map((x) => refString(x.ref)) : []);
  for (const p of plays) {
    if (changed.has(refString(p))) continue;
    const from = movingFrom(p);
    if (from !== null && !moves.has(from)) moves.set(from, p);
  }
  if (pass) pass.moves = moves;
  return moves;
}

export function unfinishedMove(f: Factory, play: PlayState): Move | null {
  const waits = (from: PlayState, copy: PlayState) =>
    movingFrom(copy) === refString(from) && (isHeld(from) || (from.stage === "decompose" && from.status === "stopped" && Boolean(from.statusMessage?.endsWith(`: Moved to ${refString(copy)}`))));
  const source = movingFrom(play);
  if (source === null) {
    // Stopped by the move, the old play names the new one. Still held, only the new one knows.
    const named = play.stage === "decompose" && play.status === "stopped" ? /: Moved to (\S+)$/.exec(play.statusMessage ?? "")?.[1] : undefined;
    const copy = named ? readPlay(f, named) : isHeld(play) ? movesByOldPlay(f).get(refString(play)) : undefined;
    return copy && waits(play, copy) ? waiting(refString(play), copy) : null;
  }
  const from = readPlay(f, source);
  if (from && waits(from, play)) return waiting(source, play);
  return { from: source, to: { client: play.client, id: play.id }, dropped: true, command: `gw stop ${refString(play)} --comment "Its move was dropped"` };
}

/** Refuses to start, retry or move either play of a move that was cut short. */
export function refuseWhileMoving(f: Factory, play: PlayState): void {
  const m = unfinishedMove(f, play);
  if (!m) return;
  const [from, to] = [printable(m.from), refString(m.to)];
  const why = m.dropped ? `${from} no longer waits for it, so ${to} can't start.` : "neither play can start until it is finished.";
  const or = m.dropped ? "" : `\n  or, to drop the idea: ${dropBoth(from)}`;
  throw new FactoryError(`The move of ${from} to ${to} was cut short, and ${why}\nnext: ${m.command}${or}`);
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
  /** With cutShort, when the move can still be finished: drops both plays instead. */
  drop?: string;
}

export function heldPlay(f: Factory, play: PlayState): Held {
  const ref = refString(play);
  const m = unfinishedMove(f, play);
  if (m) {
    const move = `Its move ${m.from === ref ? `to ${refString(m.to)}` : `from ${printable(m.from)}`} was cut short`;
    const cutShort = m.dropped ? `${move}, and ${printable(m.from)} no longer waits for it.` : `${move}, so neither play can start.`;
    return { ref, clients: [m.to.client], run: m.command, move: m.command, cutShort, ...(m.dropped ? {} : { drop: dropBoth(m.from) }) };
  }
  // The event is a file in the play's folder, so only names of clients this factory has are taken from it.
  const said = (readEvents(f, play).find((e) => e.type === "play.created")?.data.namesClients ?? []) as unknown;
  const clients = Array.isArray(said) ? [...new Set(said)].filter((id): id is string => typeof id === "string" && id !== play.client && isClient(f, id)).sort() : [];
  return { ref, clients, run: `gw run ${ref}`, move: `gw idea ${clients.length === 1 ? `${clients[0]} ` : ""}--from ${ref}` };
}

/** Every held play, oldest first: what a command that starts ready plays leaves alone and says so. */
export const heldPlays = (f: Factory, plays = listPlays(f)): Held[] => inOnePass(f, () => plays.filter(isHeld).map((p) => heldPlay(f, p)));

const onward = (h: Held) => (h.move.startsWith("gw stop ") ? "drop it" : "finish it");

/** "If it is for acme: gw run acme/p-01. If it is for globex: gw stop …" */
export const waysOn = (h: Held): string => h.cutShort ? `${h.cutShort} To ${onward(h)}: ${h.move}${h.drop ? `. To drop the idea: ${h.drop}` : ""}` : `If it is for ${h.ref.split("/")[0]}: ${h.run}. If it is for ${h.clients.length ? listed(h.clients, "or") : "another client"}: ${h.move}`;

/** The line a command prints for a held play it did not start. */
export const heldLine = (h: Held): string => h.cutShort ? `${h.ref} was not started. ${waysOn(h)}` : `${h.ref} was not started: its idea names ${h.clients.length ? listed(h.clients, "and") : "another client"} too. ${waysOn(h)}`;

/** What a held play waits for, in a sentence or two. */
export const heldFor = (h: Held, play: PlayState): string => h.cutShort ?? `${play.statusMessage ?? "Which client is it for?"} It hasn't started.`;

/** Its commands, one a line and never wrapped, so each pastes whole. */
export const settleLines = (h: Held): string[] => h.cutShort ? [`${onward(h)}: ${h.move}`, ...(h.drop ? [`drop the idea: ${h.drop}`] : [])] : [`for ${h.ref.split("/")[0]}: ${h.run}`, `for ${h.clients.join(" or ") || "another client"}: ${h.move}`];

/** The next step of a held play: a person's ruling, never an agent's. */
export function heldStep(f: Factory, play: PlayState): Next {
  const h = heldPlay(f, play);
  if (h.cutShort) return { action: "rule", command: h.move, needsHuman: true, reason: `${h.cutShort[0]!.toLowerCase()}${h.cutShort.slice(1, -1)}: ${onward(h)}`, ...(h.drop ? { alternatives: [{ action: "rule", command: h.drop, needsHuman: true, reason: "to drop the idea instead" }] } : {}) };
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
