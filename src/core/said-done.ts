import { checkUse, clayReads, pendingCreate } from "../clay/clayx.ts";
import { confirmable, type Found, foundLine, whyNot } from "../clay/made-by.ts";
import { callName, isRegistered, lookFor, madeBy, namesId, recordedBy, saidCalls, type SaidCall, settledAs, type Shown, stillThere, unreadWords } from "../clay/said.ts";
import { addResource, type FactoryResource, forgetMadeBy, loadResources, reopenResource } from "../clay/resources.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { type LedgerCall, type LedgerResolution, type LedgerStart, readLedger, type ResolutionOutcome, resolveInterruptedCall, unanswered } from "./ledger.ts";
import { stageDef } from "./pipeline.ts";
import { parseRef, refString, savePlay, setStatus } from "./play.ts";
import type { Vouched } from "./secrets.ts";
import type { PlayState } from "./schemas.ts";
import { leftOpen, UNSURE } from "./wait-out.ts";

type Unborne = Extract<Shown, { state: "none" | "several" }>;
/** What a message says Clay shows of a recorded call. */
function shownWords(s: Unborne): string {
  if (s.state === "none") return s.older ? `Clay now shows nothing it made: ${s.older.map(foundLine).join("; ")} was there before this call` : "Clay now shows nothing of it";
  const [one, ...more] = s.found ?? [];
  if (one && !more.length) return `Clay now shows ${foundLine(one)}, and Greenware doesn't use it by itself, because ${whyNot(one) ?? "the note names another one"}`;
  return `Clay now shows ${s.ids.length} that it could have made (${s.found?.map((x) => `${foundLine(x)}${x.why ? `: ${whyNot(x)}` : ""}`).join("; ") ?? s.ids.join(", ")})`;
}

/** Those a person can name with `--use`: never one that was there before, is published, has another name, or belongs to something else. */
const usable = (s: Unborne): Found[] => (s.state === "several" ? (s.found ?? []).filter((x) => !x.why || confirmable(x.why)) : []);

export const SAID = "Clay now shows ";
const didNot = (client: string, c: SaidCall): string => `gw client resolve-call ${client} ${c.callId} did-not-happen`;
const useCommand = (client: string, c: SaidCall, id?: string): string => `gw client resolve-call ${client} ${c.callId} happened --use ${id ?? '"<the id of the one it made>"'}`;
/** The answers a person can give after the first one wasn't borne out. */
function again(client: string, c: SaidCall, s: Unborne): string {
  const ids = usable(s);
  const did = !isRegistered(c) ? `gw client resolve-call ${client} ${c.callId} happened --note "<where it is in Clay>"` : ids.length === 1 ? useCommand(client, c, ids[0]!.id) : ids.length ? useCommand(client, c) : null;
  const renamed = s.state === "several" && !ids.length ? s.found?.find((x) => x.why === "another name") : undefined;
  if (renamed) return `If it didn't happen: ${didNot(client, c)}. If ${renamed.id} is what it made, give it the name Build asked for again in Clay, then: ${useCommand(client, c, renamed.id)}. Then gw retry ${c.play}. ${UNSURE}`;
  return `If it didn't happen: ${didNot(client, c)}. ${did ? `${isRegistered(c) ? "If that is what it made" : "If it did"}: ${did}. ` : isRegistered(c) ? "Build then makes its own, and leaves what is there alone. " : ""}Then gw retry ${c.play}. ${UNSURE}`;
}

const readsFor = (f: Factory, c: SaidCall) => clayReads({ factory: f, client: loadClient(f, parseRef(c.play!).client), play: parseRef(c.play!), stage: c.stage as "build", mode: f.config.clay });

/**
 * Before a stage's agent starts over: every call a person recorded as "happened" is looked up in Clay, so that the agent
 * is told what is there and `gw clay` doesn't make it twice. Blocked when Clay doesn't bear the answer out, can't be read,
 * shows something the person wasn't shown when they answered, or when gw can't tell the call from a new one. Nothing is sent.
 */
export function settleSaid(f: Factory, play: PlayState): PlayState {
  if (play.status !== "ready" || !["build", "verify"].includes(play.stage)) return play;
  const { title } = stageDef(play.stage, play.deliverable);
  const open = leftOpen(f, play, true);
  if (open) return setStatus(f, play, "blocked", `${title} wasn't started: ${open.why}`);
  const client = loadClient(f, play.client);
  for (const c of saidCalls(f, play)) {
    const registered = isRegistered(c);
    if (c.resolution.outcome !== "happened") {
      forgetUntouched(f, c);
      continue;
    }
    const before = settledAs(play, c);
    // What Build works on may have been removed since the last look. A step it may have removed itself.
    if (before && !(registered && play.stage === "build" && before.ids.length)) continue;
    const s = before ? stillThere(f, c, before.ids, readsFor(f, c)) : lookFor(f, c, readsFor(f, c));
    const said = `${title} wasn't started: ${recordedBy(c)} (\`${callName(c)}\`)`;
    if (s.state === "unread") return setStatus(f, play, "blocked", `${said}, and ${unreadWords(s)}${s.refused ? " Nothing is sent again by itself. Then" : ". Nothing is sent again by itself. When Clay answers again:"} gw retry ${refString(play)}`);
    if (s.state === "none" || s.state === "several") return setStatus(f, play, "blocked", `${said}, but ${shownWords(s)}, so nothing is sent again by itself. ${again(play.client, c, s)}`);
    const ids = s.state === "seen" ? s.ids : [];
    if (!before && registered && ids[0]) {
      if (s.state === "seen" && !s.own && c.resolution.showed !== ids[0]) {
        return setStatus(f, play, "blocked", `${said}, but Clay now shows ${s.found ? foundLine(s.found) : ids[0]}, which nobody has confirmed, so nothing is sent again by itself. If it didn't happen: ${didNot(play.client, c)}. If that is what it made: ${useCommand(play.client, c, ids[0])}. Then gw retry ${refString(play)}. ${UNSURE}`);
      }
      forgetMadeBy(f, client, c.callId, ids[0]);
    }
    if (registered && ids[0]) addResource(f, client, madeBy(c, ids[0], loadResources(f, client)));
    if (!before) play = savePlay(f, { ...play, said: { ...play.said, [c.callId]: { how: "seen", at: c.resolution.ts, ids } } });
  }
  return play;
}

type Call = (LedgerCall | LedgerStart) & { resolution?: LedgerResolution };
/**
 * Whether the play has changed something in Clay with what a call made, or may have: any call that names it anywhere,
 * except a read. One that can't be told counts once the call was answered or gw took the thing by itself: before that,
 * nothing had been taken for what it made.
 */
function changedSince(f: Factory, c: Call, id: string): boolean {
  const taken = loadResources(f, loadClient(f, parseRef(c.play!).client)).find((r) => r.fromCall === c.callId && r.id === id);
  if (taken?.retiredAt) return true;
  const ledger = readLedger(f, parseRef(c.play!).client);
  const sent = [...ledger.calls.filter((x) => x.exitCode === 0 || unanswered(x)), ...ledger.interrupted, ...ledger.inFlight, ...ledger.resolved];
  const from = Math.min(...[c.resolution?.firstAt ?? c.resolution?.ts, taken?.takenAt].map((x) => (x ? Date.parse(x) : Infinity)));
  return sent.some((x: LedgerCall | LedgerStart) => {
    // A line without an id is of a call that gw answered itself: nothing went to Clay.
    if (!x.callId || x.play !== c.play || x.mode !== c.mode || x.callId === c.callId || ["read", "sizing"].includes(x.class) || Date.parse(x.ts) < Date.parse(c.ts)) return false;
    return namesId(f.root, x, id) ?? Date.parse(x.ts) >= from;
  });
}

/** A call that didn't happen made nothing: what was taken for it is no longer the play's, unless the play has worked on it. */
function forgetUntouched(f: Factory, c: SaidCall): void {
  if (!c.play) return;
  const client = loadClient(f, parseRef(c.play).client);
  const taken = loadResources(f, client).filter((r) => r.fromCall === c.callId);
  if (taken.length && !taken.some((r) => changedSince(f, c, r.id))) forgetMadeBy(f, client, c.callId);
}

/** What gw took for what a call made. */
const takenFor = (f: Factory, clientId: string, callId: string): FactoryResource | undefined =>
  loadResources(f, loadClient(f, clientId)).find((r) => r.fromCall === callId && !r.pending);
const RETIRES: Partial<Record<FactoryResource["kind"], string>> = { audience: "archive", field: "hide", signal: "pause", schedule: "pause" };
/** Why an answer that says something else than what was taken comes too late. */
function tooLate(f: Factory, c: Call, r: FactoryResource): string | null {
  if (!changedSince(f, c, r.id)) return null;
  const would = RETIRES[r.kind];
  const what = r.retiredAt ? `gw retire has changed the ${r.kind} ${r.id} since: put it back in Clay yourself if it isn't this play's`
    : `${c.play} has changed something in Clay with the ${r.kind} ${r.id} since. If it isn't this play's, put that back in Clay yourself${would ? `, and don't confirm gw retire for this play: it would ${would} it` : ""}`;
  return `Greenware took ${r.id} for what call ${c.callId} made, and ${what}. Nothing was recorded.`;
}

/**
 * What a person is told of something gw took for the play's own by its name and its time, without anybody confirming it.
 * Null when a person did, or Clay's own answer named it.
 */
export function ownJudgment(f: Factory, clientId: string, r: FactoryResource): string | null {
  const c = r.fromCall ? callOf(f, clientId, r.fromCall) : undefined;
  if (!r.fromCall || !c) return null;
  const said = c.resolution;
  if (said?.outcome === "happened" && (said.use === r.id || said.showed === r.id)) return null;
  const judged = `Greenware judged ${r.kind} ${r.id} to be this play's own from its name and the time it was created, and nobody has confirmed it.`;
  if (!changedSince(f, c, r.id)) return `${judged} If it isn't: gw client resolve-call ${clientId} ${r.fromCall} did-not-happen`;
  return RETIRES[r.kind] ? `${judged} The play has changed something in Clay with it since, so if it isn't this play's, don't confirm this.` : null;
}

interface Second { by: LedgerResolution; shows: string[]; words: string; found?: Found }
/**
 * Whether a person may answer again for a call they said had happened: when Clay, read right now, shows none or several,
 * or the one it shows is still untouched by the play. Returns what it shows; throws with the reason otherwise.
 */
function mayAnswerAgain(f: Factory, clientId: string, callId: string, outcome: ResolutionOutcome, use: string | undefined): Second | null {
  const first = firstAnswer(f, clientId, callId);
  if (asked(f, clientId, callId)) {
    // gw asked about this create and named what Clay shows. It looks again before it uses anything (reconcilePending).
    const said = callOf(f, clientId, callId)?.resolution;
    return said?.outcome === "happened" ? { by: said, shows: [], words: "Greenware still couldn't tell which one it made" } : null;
  }
  const c = callOf(f, clientId, callId);
  const taken = c && !builds(c) ? takenFor(f, clientId, callId) : undefined;
  if (taken) {
    const said = c!.resolution;
    return said?.outcome === "happened" ? { by: said, shows: [taken.id], words: `Greenware had taken the ${taken.kind} ${taken.id} for it` } : null;
  }
  if (!first) {
    if (use) throw new FactoryError(`--use confirms one that Greenware has shown you, so record that it happened first, without it: gw client resolve-call ${clientId} ${callId} happened`);
    return null;
  }
  const clay = readsFor(f, first);
  const was = `Call ${callId} was already recorded as happened by ${first.resolution.by} at ${first.resolution.ts}`;
  if (use && !isRegistered(first)) throw new FactoryError(`--use names a workflow or an audience that a call created, and \`${callName(first)}\` made neither. Nothing was changed.`);
  const s = lookFor(f, first, clay);
  if (s.state === "unread") throw new FactoryError(s.refused ? `${was}. ${unreadWords(s)} Nothing was changed; then run this again.` : `${was}, and Greenware couldn't read in Clay whether that still holds: ${s.why}. Nothing was changed; try again when Clay answers.`);
  if (s.state === "no-trace") throw new FactoryError(`${was}, and nothing in Clay says otherwise that Greenware can read. That answer is final. If the change isn't there, make it in Clay yourself, then gw retry ${first.play}.`);
  if (s.state === "seen") {
    const shows = `${was}, and Clay shows it: ${s.found ? foundLine(s.found) : s.ids.join(", ")}`;
    if (!isRegistered(first) || s.own) throw new FactoryError(`${shows}. That answer is final.`);
    if (changedSince(f, first, s.ids[0]!)) throw new FactoryError(`${shows}. ${first.play} has worked on it since, so that answer is final. If it isn't this play's, stop the play (gw stop ${first.play}) and give the idea to a new one.`);
    if (outcome === "happened" && (use ?? s.ids[0]) === s.ids[0] && first.resolution.showed === s.ids[0]) throw new FactoryError(`${shows}. Nothing has to be recorded again: gw retry ${first.play} goes on with it. For another one, name it: ${useCommand(clientId, first)}`);
  }
  const words = s.state === "seen" ? `Clay now shows ${s.found ? foundLine(s.found) : s.ids[0]}` : shownWords(s);
  if (outcome === "happened" && isRegistered(first)) {
    if (!use) throw new FactoryError(`${was}, but ${words}. Name the one it made by its id: ${useCommand(clientId, first)}`);
    const now = lookFor(f, { ...first, resolution: { ...first.resolution, use } }, clay);
    if (now.state === "unread") throw new FactoryError(now.refused ? `${unreadWords(now)} Nothing was changed; then run this again.` : `Greenware couldn't look ${use} up: ${now.why}. Nothing was changed; try again when Clay answers.`);
    if (now.state !== "seen" || !now.found) throw new FactoryError(`Greenware can't use ${use}: ${now.state === "none" || now.state === "several" ? shownWords(now) : "Clay doesn't show it"}. Nothing was changed. ${now.state === "several" && now.found?.some((x) => x.id === use && x.why === "another name") ? `If it is what the call made, give it the name Build asked for again in Clay, then run this again. If not` : "If none of them is what it made"}: ${didNot(clientId, first)}`);
    return { by: first.resolution, shows: s.state === "none" ? [] : s.ids, words, found: now.found };
  }
  return { by: first.resolution, shows: s.state === "none" ? [] : s.ids, words };
}

/** The registry's entry of a create gw itself asks about (reconcilePending). Build's own workflows and audiences are settled above. */
function asked(f: Factory, clientId: string, callId: string) {
  const c = callOf(f, clientId, callId);
  if (c && builds(c)) return undefined;
  return pendingCreate(asPerson(f, clientId), callId);
}
const AGENTS = ["build", "verify"];
/** Build's own workflows and audiences: what they made is shown as the person answers, and settled when the stage starts. */
const builds = (c: Call): boolean => AGENTS.includes(c.stage) && isRegistered(c);
const asPerson = (f: Factory, clientId: string) => ({ factory: f, client: loadClient(f, clientId), stage: "human" as const, mode: f.config.clay });

function firstAnswer(f: Factory, clientId: string, callId: string): SaidCall | undefined {
  const play = callOf(f, clientId, callId)?.play;
  return play ? saidCalls(f, parseRef(play)).find((c) => c.callId === callId && c.resolution.outcome === "happened") : undefined;
}
const callOf = (f: Factory, clientId: string, callId: string): ((LedgerCall | LedgerStart) & { resolution?: LedgerResolution }) | undefined => {
  const ledger = readLedger(f, clientId);
  return [...ledger.resolved, ...ledger.calls, ...ledger.interrupted].find((c) => c.callId === callId);
};

export interface Recorded {
  call: (LedgerStart | LedgerCall) & { resolution: LedgerResolution };
  /** Set for an answer that takes the place of an earlier one. */
  second: { by: string; on: string; words: string } | null;
  /** The one Build will use. */
  uses?: Found;
  /** What the person reads about it: what will be used and how to correct that, or what Greenware needs to know first. */
  tells?: string;
}

/**
 * Records what a person found of a call that never answered. For a create that happened, Clay is read at once: the person
 * is told which one Build will use, and only that one is used (`showed`).
 */
export function recordAnswer(f: Factory, clientId: string, callId: string, outcome: ResolutionOutcome, o: { by: string; note?: string; use?: string; vouched?: Vouched }): Recorded {
  if (o.use && outcome !== "happened") throw new FactoryError("--use names what the call made, so it goes with happened.");
  const second = mayAnswerAgain(f, clientId, callId, outcome, o.use);
  const known = callOf(f, clientId, callId);
  const taken = takenFor(f, clientId, callId);
  // An answer that can no longer be followed is refused, never recorded and then ignored.
  const late = known && taken && (outcome === "did-not-happen" || (o.use && o.use !== taken.id)) ? tooLate(f, known, taken) : null;
  if (late) throw new FactoryError(late);
  const pending = asked(f, clientId, callId) ?? (known && taken && !builds(known) ? { ...taken, call: callId } : undefined);
  // Looked up before anything is recorded: a wrong id would hand gw something of the person's own.
  const confirmed = pending && o.use ? checkUse(asPerson(f, clientId), pending, o.use) : undefined;
  if (confirmed && "refused" in confirmed) throw new FactoryError(`${confirmed.refused} Nothing was recorded.${confirmed.not ? ` If the create made nothing: gw client resolve-call ${clientId} ${callId} did-not-happen` : ""}`);
  const c = known && { ...known, callId, resolution: { phase: "resolved" as const, callId, ts: new Date().toISOString(), outcome, by: o.by, note: o.note, use: o.use, firstAt: known.resolution?.firstAt ?? known.resolution?.ts } };
  const looks = c && outcome === "happened" && c.play && c.mode === f.config.clay && builds(c);
  const s: Shown | null = looks ? lookFor(f, c, readsFor(f, c)) : null;
  const uses = confirmed?.found ?? (s?.state === "seen" ? s.found : undefined);
  const call = resolveInterruptedCall(f, clientId, callId, outcome, { ...o, ...(second ? { clayShows: second.shows } : {}), ...(uses ? { showed: uses.id } : {}) });
  if (confirmed && taken && taken.id !== confirmed.found.id) reopenResource(f, loadClient(f, clientId), taken, callId);
  else if (second && uses) forgetMadeBy(f, loadClient(f, clientId), callId, uses.id);
  else if (c && outcome === "did-not-happen") forgetUntouched(f, c);
  const tells = confirmed && pending && c ? `Greenware will use the ${pending.kind} ${foundLine(confirmed.found)}. If that isn't what the create made, you can correct it until something in Clay is changed with it: gw client resolve-call ${clientId} ${callId} did-not-happen, or for another one gw client resolve-call ${clientId} ${callId} happened --use "<the id of the one it made>"`
    : taken && c && outcome === "did-not-happen" ? `Greenware no longer counts the ${taken.kind} ${taken.id} as this play's, and leaves it as it is. This answer is final`
    : !c || !s ? undefined
    : uses ? `Build will use ${foundLine(uses)}. If that isn't what the call made, you can correct it until Build has changed something in Clay with it: ${didNot(clientId, c)}, or for another one ${useCommand(clientId, c)}`
    : s.state === "none" || s.state === "several" ? `${shownWords(s)}. ${again(clientId, c, s)}`
    : s.state === "unread" ? s.refused ? `${unreadWords(s)} Then gw retry ${c.play} looks before Build starts` : `Greenware couldn't look up what it made: ${s.why}. gw retry ${c.play} looks again before Build starts`
    : undefined;
  return { call, second: second && { by: second.by.by, on: second.by.ts.slice(0, 10), words: second.words }, ...(uses ? { uses } : {}), ...(tells ? { tells } : {}) };
}
