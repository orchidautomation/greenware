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

/**
 * The play a held play's words were moved to, or null. Known from both ends, because a move can be cut short between any
 * two of its writes: the held play names the new one before it exists, and the new one names the play it came from.
 * `finished`: the held play was stopped after it, so holding it again is a new question.
 */
export function movedTo(f: Factory, play: PlayState): { ref: PlayRef; exists: boolean; finished: boolean } | null {
  const name = refString(play);
  const events = readEvents(f, play);
  const at = events.map((e) => e.type === "note" && typeof e.data.movingTo === "string").lastIndexOf(true);
  const finished = events.slice(at + 1).some((e) => e.type === "note" && Boolean(e.data.stopped));
  const copy = listPlays(f).find((p) => p.client !== play.client && p.idea === play.idea && readEvents(f, p).some((e) => e.type === "play.created" && e.data.movedFrom === name));
  if (copy) return { ref: { client: copy.client, id: copy.id }, exists: true, finished };
  const [client, id] = (events[at]?.data.movingTo as string | undefined)?.split("/") ?? [];
  if (!client || !id || newIdProblem(id) || !listClients(f).includes(client)) return null;
  const there = listPlays(f, client).find((p) => p.id === id);
  return there && there.idea !== play.idea ? null : { ref: { client, id }, exists: Boolean(there), finished };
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
}

export function heldPlay(f: Factory, play: PlayState): Held {
  const ref = refString(play);
  // The event is a file in the play's folder, so only names of clients this factory has are taken from it.
  const said = (readEvents(f, play).find((e) => e.type === "play.created")?.data.namesClients ?? []) as unknown;
  const clients = Array.isArray(said) ? listClients(f).filter((id) => id !== play.client && said.includes(id)) : [];
  return { ref, clients, run: `gw run ${ref}`, move: `gw idea ${clients.length === 1 ? `${clients[0]} ` : ""}--from ${ref}` };
}

/** Every held play, oldest first: what a command that starts ready plays leaves alone and says so. */
export const heldPlays = (f: Factory): Held[] => listPlays(f).filter(isHeld).map((p) => heldPlay(f, p));

/** "If it is for acme: gw run acme/p-01. If it is for globex: gw stop …" */
export const waysOn = (h: Held): string => `If it is for ${h.ref.split("/")[0]}: ${h.run}. If it is for ${h.clients.length ? listed(h.clients, "or") : "another client"}: ${h.move}`;

/** The line a command prints for a held play it did not start. */
export const heldLine = (h: Held): string => `${h.ref} was not started: its idea names ${h.clients.length ? listed(h.clients, "and") : "another client"} too. ${waysOn(h)}`;

/** Both commands, one a line and never wrapped, so each pastes whole. */
export const settleLines = (h: Held): string[] => [`for ${h.ref.split("/")[0]}: ${h.run}`, `for ${h.clients.join(" or ") || "another client"}: ${h.move}`];

/** The next step of a held play: a person's ruling, never an agent's. */
export function heldStep(f: Factory, play: PlayState): Next {
  const h = heldPlay(f, play);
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
  if (!isHeld(before)) return before;
  if (process.env.GW_STAGE || process.env.GW_PLAY || process.env.GW_STAGE_PROOF) {
    throw new FactoryError(`${refString(ref)} waits for a person to say which client it is for, so a play stage can't start it. Run gw run ${refString(ref)} from your own shell, with GW_STAGE, GW_PLAY and GW_STAGE_PROOF unset.`);
  }
  return withPlayLease(f, ref, () => {
    const play = loadPlay(f, ref);
    return isHeld(play) ? setStatus(f, play, "ready", `Started for ${play.client}`) : play;
  });
}

/** A held play someone stopped: `gw retry` puts the hold back, whatever `--from` says, so only `gw run` starts it. */
export function stoppedWhileHeld(f: Factory, play: PlayState): boolean {
  if (play.stage !== "decompose" || play.status !== "stopped") return false;
  const stop = readEvents(f, play).filter((e) => e.type === "note" && Boolean(e.data.stopped)).at(-1)?.data.stopped as { from?: string } | undefined;
  return stop?.from === "waiting_human";
}
