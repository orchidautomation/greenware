/**
 * A held play (ORCHID-757): its idea names another client and nobody was there to say which client it is for. The hold
 * is the play's own status, `waiting_human` before Decompose has run, which nothing else produces. So it is in the signed
 * state.json from the first write, and everything that starts ready plays without naming one passes it by, an older gw
 * included. Only a person naming the play clears it (releaseHold).
 */
import { type Factory, FactoryError, listClients, newIdProblem } from "./factory.ts";
import { withPlayLease } from "./lease.ts";
import type { Next } from "./next.ts";
import { assertNotRetired, listPlays, loadPlay, type PlayRef, readEvents, refString, setStatus } from "./play.ts";
import { listed } from "./printable.ts";
import type { PlayState } from "./schemas.ts";

export const isHeld = (play: Pick<PlayState, "stage" | "status">): boolean => play.stage === "decompose" && play.status === "waiting_human";

/** A move of a play's words to another client that was cut short between two of its writes. */
export interface Move {
  to: PlayRef;
  /** The play it had started there, or null when it was cut short before that. */
  copy: PlayState | null;
  /** The one command that finishes it. */
  finish: string;
}

/**
 * The unfinished move of a play, or null. moveHeld (engine.ts) first notes on the old play where its words go, and the
 * last thing it writes is that play's `status.changed`. So a move is unfinished exactly while its note is the later of
 * the two, and until then only the same move goes on: the words may already run at the other client.
 */
export function unfinishedMove(f: Factory, play: PlayState): Move | null {
  if (!isHeld(play) && !(play.stage === "decompose" && play.status === "stopped")) return null;
  const last = readEvents(f, play).filter((e) => e.type === "status.changed" || typeof e.data.movingTo === "string").at(-1);
  // The event is a file in the play's folder: only a client this factory has and a valid id are taken from it.
  const [client, id] = last && last.type !== "status.changed" ? (last.data.movingTo as string).split("/") : [];
  if (!client || !id || newIdProblem(id) || !listClients(f).includes(client)) return null;
  const name = refString(play);
  const there = listPlays(f, client).find((p) => p.id === id);
  const from = there && readEvents(f, there).find((e) => e.type === "play.created")?.data;
  // Cut short before it made the play, and since then someone else's took the name: the words went nowhere.
  if (there && (there.idea !== play.idea || (from && from.movedFrom !== name))) return null;
  return { to: { client, id }, copy: there ?? null, finish: `gw idea ${client} --from ${name}` };
}

/** What everything but the same move says while one is unfinished. */
export const cutShort = (play: PlayRef, m: Move): string => `The move of ${refString(play)} to ${refString(m.to)} was cut short; only finishing it goes on.`;

/** Refuses to start, retry or move a play elsewhere while its words may already be a play of another client. */
export function refuseWhileMoving(f: Factory, play: PlayState): void {
  const m = unfinishedMove(f, play);
  if (m) throw new FactoryError(`${cutShort(play, m)}\nnext: ${m.finish}`);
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
  /** Set while a move to another client is unfinished (`globex/p-01`): `run` and `move` are both the command that finishes it. */
  movingTo?: string;
}

export function heldPlay(f: Factory, play: PlayState): Held {
  const ref = refString(play);
  const m = unfinishedMove(f, play);
  if (m) return { ref, clients: [m.to.client], run: m.finish, move: m.finish, movingTo: refString(m.to) };
  // The event is a file in the play's folder, so only names of clients this factory has are taken from it.
  const said = (readEvents(f, play).find((e) => e.type === "play.created")?.data.namesClients ?? []) as unknown;
  const clients = Array.isArray(said) ? listClients(f).filter((id) => id !== play.client && said.includes(id)) : [];
  return { ref, clients, run: `gw run ${ref}`, move: `gw idea ${clients.length === 1 ? `${clients[0]} ` : ""}--from ${ref}` };
}

/** Every held play, oldest first: what a command that starts ready plays leaves alone and says so. */
export const heldPlays = (f: Factory): Held[] => listPlays(f).filter(isHeld).map((p) => heldPlay(f, p));

/** "If it is for acme: gw run acme/p-01. If it is for globex: gw stop …" */
export const waysOn = (h: Held): string => h.movingTo ? `Its move to ${h.movingTo} was cut short. Finish it: ${h.move}` : `If it is for ${h.ref.split("/")[0]}: ${h.run}. If it is for ${h.clients.length ? listed(h.clients, "or") : "another client"}: ${h.move}`;

/** The line a command prints for a held play it did not start. */
export const heldLine = (h: Held): string => h.movingTo ? `${h.ref} was not started. ${waysOn(h)}` : `${h.ref} was not started: its idea names ${h.clients.length ? listed(h.clients, "and") : "another client"} too. ${waysOn(h)}`;

/** What a held play waits for, in a sentence or two. */
export const heldFor = (h: Held, play: PlayState): string => h.movingTo ? `Its move to ${h.movingTo} was cut short.` : `${play.statusMessage ?? "Which client is it for?"} It hasn't started.`;

/** Its commands, one a line and never wrapped, so each pastes whole. */
export const settleLines = (h: Held): string[] => h.movingTo ? [`finish it: ${h.move}`] : [`for ${h.ref.split("/")[0]}: ${h.run}`, `for ${h.clients.join(" or ") || "another client"}: ${h.move}`];

/** The next step of a held play: a person's ruling, never an agent's. */
export function heldStep(f: Factory, play: PlayState): Next {
  const h = heldPlay(f, play);
  if (h.movingTo) return { action: "rule", command: h.move, needsHuman: true, reason: `its move to ${h.movingTo} was cut short, and this finishes it` };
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
