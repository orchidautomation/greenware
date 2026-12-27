import { answersInTheWay, type AnyCall, carryOut, changedSince, contradicted, type Late, lateLine, takenFor, unconfirmed } from "../clay/answers.ts";
import { askedFor, checkUse, clayReads, lookAtPending, pendingCreate, whatItCreates } from "../clay/clayx.ts";
import { canBeMadeBy, confirmable, type Found, foundLine, sinceSent, whyNot } from "../clay/made-by.ts";
import { callName, isRegistered, lookFor, madeBy, recordedBy, saidCalls, type SaidCall, sentAt, settledAs, type Shown, stillThere, unreadWords } from "../clay/said.ts";
import { addResource, type FactoryResource, forgetMadeBy, loadResources, updateResources } from "../clay/resources.ts";
import { filterDiff, filterLines, sameFilter } from "./audience-filter.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { keyedHash } from "./integrity.ts";
import { isPublishCall, type LedgerCall, type LedgerResolution, type LedgerStart, readLedger, type ResolutionOutcome, resolveInterruptedCall } from "./ledger.ts";
import { stageDef } from "./pipeline.ts";
import { parseRef, playDir, refString, savePlay, setStatus } from "./play.ts";
import type { Vouched } from "./secrets.ts";
import type { PlayState } from "./schemas.ts";
import { segmentFilter } from "./segments.ts";
import { plannedFilter } from "./setup.ts";
import { leftOpen, UNSURE } from "./wait-out.ts";

type Unborne = Extract<Shown, { state: "none" | "several" }>;
/** What a message says Clay shows of a recorded call. */
function shownWords(s: Unborne): string {
  if (s.state === "none") return s.older ? `Clay now shows nothing it made: ${s.older.map((x) => `${foundLine(x)}${x.why === "said not ours" ? `, and ${whyNot(x)}` : " was there before this call"}`).join("; ")}` : "Clay now shows nothing of it";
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
  const way = answersInTheWay(f, play);
  if (way) return setStatus(f, play, "blocked", `${title} wasn't started: ${way}`);
  const client = loadClient(f, play.client);
  for (const c of saidCalls(f, play)) {
    const registered = isRegistered(c);
    if (c.resolution.outcome !== "happened") continue;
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

const RETIRES: Partial<Record<FactoryResource["kind"], string>> = { audience: "archive", field: "hide", signal: "pause", schedule: "pause" };
/** Why an answer that says something else than what was taken comes too late. */
function tooLate(f: Factory, clientId: string, c: AnyCall, r: FactoryResource): string | null {
  if (!changedSince(f, readLedger(f, clientId), c, r)) return null;
  const would = RETIRES[r.kind];
  const what = r.retiredAt ? `the ${r.kind} ${r.id} was cleaned up with this play since. If it isn't this play's, put it back in Clay yourself`
    : `${c.play} has changed something in Clay with the ${r.kind} ${r.id} since. If it isn't this play's, put that back in Clay yourself${would ? `, and don't confirm gw retire for this play: it would ${would} it` : ""}`;
  return `Greenware took ${r.id} for what call ${c.callId} made, and ${what}. Nothing was recorded.`;
}

/**
 * What a person is told of something gw took for the play's own by its name and its time, without anybody confirming it.
 * Null when a person did, or Clay's own answer named it.
 */
export function ownJudgment(f: Factory, clientId: string, r: FactoryResource): string | null {
  const open = unconfirmed(f, loadClient(f, clientId), r);
  if (!open) return null;
  if (!open.call) return `An earlier Greenware took ${r.kind} ${r.id} for this play's own without noting for which create, and nobody has confirmed it. If it isn't this play's, don't confirm this.`;
  const judged = `Greenware judged ${r.kind} ${r.id} to be this play's own from its name and the time it was created, and nobody has confirmed it.`;
  return open.changed ? `${judged} The play has changed something in Clay with it since, so if it isn't this play's, don't confirm this.` : `${judged} If it isn't: gw client resolve-call ${clientId} ${open.call.callId} did-not-happen`;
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
  const taken = c && !builds(c) ? takenFor(f, loadClient(f, clientId), callId)?.resource : undefined;
  if (taken) {
    const said = c!.resolution;
    return said?.outcome === "happened" ? { by: said, shows: [taken.id], words: `Greenware had taken the ${taken.kind} ${taken.id} for it` } : null;
  }
  // gw was killed while Clay made it, so it never asked about this one. What the person names is checked like any other (recordAnswer).
  if (use && c && cutOff(f, clientId, c)) return c.resolution ? { by: c.resolution, shows: [], words: "Greenware didn't know which one it made" } : null;
  if (!first) {
    if (use && c && !builds(c) && whatItCreates(c.args)) throw new FactoryError(`Greenware no longer looks for what call ${callId} made: when it looked, Clay showed nothing of that name, and it uses only what the play made after that. So it doesn't use ${use}. If ${use} is what the call made, record where it is: gw client resolve-call ${clientId} ${callId} happened --note "<where it is in Clay>". Then change it in Clay yourself if it shouldn't run. Nothing was recorded.`);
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
    if (changedSince(f, readLedger(f, clientId), first, { ...takenFor(f, loadClient(f, clientId), callId)?.resource, id: s.ids[0]! })) throw new FactoryError(`${shows}. ${first.play} has worked on it since, so that answer is final. If it isn't this play's, stop the play (gw stop ${first.play}) and give the idea to a new one.`);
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
/** What a create asked for that was cut off with gw itself: only its started line is on record, so no entry was left to ask about. */
export function cutOff(f: Factory, clientId: string, c: AnyCall): FactoryResource | undefined {
  if (!("phase" in c) || !c.play || c.mode !== f.config.clay || builds(c)) return undefined;
  const made = askedFor({ ...asPerson(f, clientId), stage: c.stage as "gate_a", play: parseRef(c.play) }, c.args, { call: c.callId, since: c.ts });
  return made ? { ...made, id: `pending:${c.callId}`, createdAt: c.ts, pending: true } : undefined;
}
const AGENTS = ["build", "verify"];
/** Build's own workflows and audiences: what they made is shown as the person answers, and settled when the stage starts. */
const builds = (c: AnyCall): boolean => AGENTS.includes(c.stage) && isRegistered(c);
const asPerson = (f: Factory, clientId: string) => ({ factory: f, client: loadClient(f, clientId), stage: "human" as const, mode: f.config.clay });

function firstAnswer(f: Factory, clientId: string, callId: string): SaidCall | undefined {
  const play = callOf(f, clientId, callId)?.play;
  return play ? saidCalls(f, parseRef(play)).find((c) => c.callId === callId && c.resolution.outcome === "happened") : undefined;
}
const callOf = (f: Factory, clientId: string, callId: string): AnyCall | undefined => {
  const ledger = readLedger(f, clientId);
  return [...ledger.resolved, ...ledger.calls, ...ledger.interrupted].find((c) => c.callId === callId);
};

export interface Recorded {
  call: (LedgerStart | LedgerCall) & { resolution: LedgerResolution };
  /** Set for an answer that takes the place of an earlier one. */
  second: { by: string; on: string; words: string } | null;
  /** The one Build will use. */
  uses?: Found;
  /** The same answer was on record already, so nothing was added. */
  same?: true;
  /** What the person reads about it: what will be used and how to correct that, or what Greenware needs to know first. */
  tells?: string;
}

/** Whether this says no more than the answer that counts now. A new note is something new. */
const sameAnswer = (r: LedgerResolution, outcome: ResolutionOutcome, o: { note?: string; use?: string }): boolean =>
  r.outcome === outcome && (!o.use || o.use === r.use) && (!o.note?.trim() || o.note.trim() === r.note);

/** The ids of Clay's that `did-not-happen` says aren't what the create made: those of its name that Clay shows. Undefined when that can't be read. */
function shownNow(f: Factory, clientId: string, c: AnyCall & { callId: string }): string[] | undefined {
  if (!whatItCreates(c.args) || c.mode !== f.config.clay || !c.play) return undefined;
  const pending = asked(f, clientId, c.callId);
  if (pending) {
    const seen = lookAtPending(asPerson(f, clientId), pending);
    return seen.state === "adopted" ? [seen.found.id] : seen.state === "ambiguous" || seen.state === "unreadable" ? seen.found?.map((x) => x.id) : seen.state === "gone" ? [] : undefined;
  }
  if (!builds(c)) return undefined;
  const s = lookFor(f, { ...c, resolution: { ...(c.resolution ?? { phase: "resolved", callId: c.callId, ts: "", by: "" }), outcome: "happened" } }, readsFor(f, c as SaidCall));
  return s.state === "seen" || s.state === "several" ? s.ids : s.state === "none" ? [] : undefined;
}

/** `did-not-happen` is final, because Greenware goes by it at once: said with what it means for the one the person named. */
function finalNo(f: Factory, clientId: string, c: AnyCall, r: LedgerResolution, use: string | undefined): string {
  const made = whatItCreates(c.args);
  const since = made ? loadResources(f, loadClient(f, clientId)).filter((x) => !x.pending && x.kind === made.kind && x.play === c.play && (!made.name || x.name === made.name) && x.id !== use).map((x) => x.id) : [];
  return `Call ${c.callId} was already recorded as did-not-happen by ${r.by} at ${r.ts}. That answer is final, because ${since.length ? `the play has made ${since.join(", ")} instead since` : "the play may make its own instead from then on"}, and one create never counts for two.${use ? ` So Greenware doesn't use ${use}, and leaves it as it is. If the call made it after all, change it in Clay yourself.` : ""} Nothing was recorded.`;
}

/**
 * An audience a person named, against the filter the create asked for: one with another cut would be used for the wrong
 * records, and archived with the play. The ledger keeps only the hash of that filter, so the filter itself is read in the
 * play's own file. Throws when it is another one. Returns the audience as a person knows it, with its time against the
 * call's, and what they have to compare when gw can't.
 */
function compareAudience(f: Factory, clientId: string, c: AnyCall & { callId: string }, listed: Found): { line: string; more?: string } {
  const row = clayReads({ ...asPerson(f, clientId), ...(c.play ? { play: parseRef(c.play) } : {}) }).json(["audiences", "get", listed.id]) as Record<string, unknown> | undefined;
  const live = row?.filter;
  if (!row || !live || typeof live !== "object") throw new FactoryError(`Greenware couldn't read the filter of the audience ${listed.id} in Clay, so it can't tell whether that is what the create made. Nothing was recorded; try again when Clay answers.`);
  // Its own page can say when it was made where the list doesn't.
  const j = canBeMadeBy({ kind: "audience", row: { ...row, id: listed.id, name: listed.name, createdAt: listed.createdAt ?? row.createdAt }, since: sentAt(c), until: undefined, read: () => undefined });
  const found = "found" in j ? j.found : listed;
  const line = `${foundLine(found)}${sinceSent(found.createdAt, sentAt(c))}`;
  if (found.why === "older") throw new FactoryError(`Clay shows the audience ${line}, and ${whyNot(found)}. Greenware doesn't use it. Nothing was recorded. If the create made nothing: gw client resolve-call ${clientId} ${c.callId} did-not-happen`);
  const mac = c.inputMacs?.["--filter"];
  const sent = (filter: unknown) => mac !== undefined && keyedHash(f.root, JSON.stringify(filter)) === mac;
  if (!c.play || sent(live)) return { line };
  const ref = parseRef(c.play);
  const { name } = whatItCreates(c.args)!;
  const entity = c.args[c.args.indexOf("--entity-type") + 1];
  const filter = plannedFilter(f, ref, name, entity);
  const planned = segmentFilter(playDir(f, ref), name) ?? (filter === undefined ? null : { filter, same: (x: unknown) => sameFilter(filter, x) });
  if (planned?.same(live)) return { line };
  if (planned) {
    const whose = mac === undefined || sent(planned.filter) ? "the create asked for" : "the plan has for it now";
    throw new FactoryError(`Clay shows the audience ${line}, and its filter isn't the one ${whose}. Greenware doesn't use it. The lines with - are in Clay, those with + are what ${whose}:\n${filterDiff(live, planned.filter).join("\n")}\nNothing was recorded. If somebody changed the filter since, change it back in Clay, then run this again. If the create made nothing: gw client resolve-call ${clientId} ${c.callId} did-not-happen`);
  }
  return { line, more: ` Greenware no longer has the filter the create asked for, so check that this is it: ${filterLines(live).map((x) => x.trim()).join("; ")}.` };
}

/**
 * Records what a person found of a call that never answered. For a create that happened, Clay is read at once: the person
 * is told which one Build will use, and only that one is used (`showed`). The ledger is written first, and the registry
 * follows it (answers.ts); the same answer again finishes what a run that was cut off left.
 */
export function recordAnswer(f: Factory, clientId: string, callId: string, outcome: ResolutionOutcome, o: { by: string; note?: string; use?: string; vouched?: Vouched }): Recorded {
  if (o.use && outcome !== "happened") throw new FactoryError("--use names what the call made, so it goes with happened.");
  const client = loadClient(f, clientId);
  const late = carryOut(f, client);
  const known = callOf(f, clientId, callId);
  const prior = known?.resolution;
  const found = takenFor(f, client, callId);
  const cut = known && !found && o.use ? cutOff(f, clientId, known) : undefined;
  // One that was cut off is on record only once gw has registered it, which a run that was cut off didn't get to.
  if (known && prior && !cut && sameAnswer(prior, outcome, o)) {
    const again = answeredAlready(f, clientId, { ...known, callId, resolution: prior }, late, o.use);
    if (again) return again;
  }
  if (known && prior?.outcome === "did-not-happen" && outcome === "happened" && !isPublishCall(known)) throw new FactoryError(finalNo(f, clientId, known, prior, o.use));
  const other = found && (outcome === "did-not-happen" || (o.use !== undefined && o.use !== found.resource.id));
  if (known && found && other && !builds(known)) {
    const { kind, id, name } = found.resource;
    if (found.own) throw new FactoryError(`Clay answered call ${callId} with the ${kind} ${id}, so it did happen, and that is what it made. Nothing was recorded. Record it: gw client resolve-call ${clientId} ${callId} happened`);
    if (found.unsure) throw new FactoryError(`Greenware has the ${kind} ${JSON.stringify(name)} (${id}) on record for ${known.play}, and can't tell whether call ${callId} made it. If it did: gw client resolve-call ${clientId} ${callId} happened --use ${id}. If it isn't this play's, don't confirm gw retire for this play while its preview names it. Nothing was recorded.`);
  }
  const second = mayAnswerAgain(f, clientId, callId, outcome, o.use);
  const taken = found?.resource;
  // An answer that can no longer be followed is refused, never recorded and then ignored.
  const refused = known && taken && other ? tooLate(f, clientId, known, taken) : null;
  if (refused) throw new FactoryError(refused);
  const pending = asked(f, clientId, callId) ?? (known && taken && !builds(known) ? { ...taken, call: callId } : undefined) ?? cut;
  // Looked up before anything is recorded: a wrong id would hand gw something of the person's own.
  const confirmed = pending && o.use ? checkUse(asPerson(f, clientId), pending, o.use) : undefined;
  if (confirmed && "refused" in confirmed) throw new FactoryError(`${confirmed.refused} Nothing was recorded.${confirmed.not ? ` If the create made nothing: gw client resolve-call ${clientId} ${callId} did-not-happen` : ""}`);
  const c = known && { ...known, callId, resolution: { phase: "resolved" as const, callId, ts: new Date().toISOString(), outcome, by: o.by, note: o.note, use: o.use, firstAt: prior?.firstAt ?? prior?.ts } };
  const looks = c && outcome === "happened" && c.play && c.mode === f.config.clay && builds(c);
  const s: Shown | null = looks ? lookFor(f, c, readsFor(f, c)) : null;
  const uses = confirmed?.found ?? (s?.state === "seen" ? s.found : undefined);
  const byName = known && o.use && uses && whatItCreates(known.args)?.kind === "audience";
  const named = byName ? compareAudience(f, clientId, { ...known, callId }, uses) : undefined;
  const shown = outcome === "did-not-happen" && known && !taken ? shownNow(f, clientId, { ...known, callId }) : [];
  const not = shown && known && whatItCreates(known.args) && (outcome === "did-not-happen" || uses)
    ? [...new Set([...(prior?.not ?? []), prior?.use, prior?.showed, taken?.id, ...shown])].filter((id): id is string => !!id && id !== uses?.id) : undefined;
  // Something gw had taken, and the person says that the call happened: they are told which, so it counts as confirmed.
  const kept = taken && outcome === "happened" && !o.use && known && !builds(known) ? taken : undefined;
  const call = resolveInterruptedCall(f, clientId, callId, outcome, { ...o, ...(second ? { clayShows: second.shows } : {}), ...(uses ? { showed: uses.id } : kept ? { showed: kept.id } : {}), ...(not && (outcome === "did-not-happen" || not.length) ? { not } : {}) });
  try {
    if (cut && confirmed) {
      const { pending: _pending, call: _call, ...rest } = cut;
      // Beside another create of that name that is still open: this one's answer doesn't settle it.
      updateResources(f, client, (all) => [...all.filter((r) => r.pending || r.kind !== cut.kind || r.id !== confirmed.found.id), { ...rest, id: confirmed.found.id, fromCall: callId, takenAt: new Date().toISOString() }]);
    }
    carryOut(f, client);
  } catch (e) {
    if (!(e instanceof FactoryError)) throw e;
    throw new FactoryError(`Your answer is recorded in the ledger. ${e.message} gw follows the answer before it changes anything else for this client; to finish it now, run the same command again.`);
  }
  const tells = confirmed && pending && c ? useTold(clientId, callId, pending.kind, named?.line ?? foundLine(confirmed.found), named?.more)
    : kept ? useTold(clientId, callId, kept.kind, `${JSON.stringify(kept.name)} (${kept.id})`)
    : taken && c && outcome === "did-not-happen" ? `Greenware no longer counts the ${taken.kind} ${taken.id} as this play's, and leaves it as it is. This answer is final`
    : !c || !s ? undefined
    : uses ? buildUses(clientId, c, named?.line ?? foundLine(uses), named?.more)
    : s.state === "none" || s.state === "several" ? `${shownWords(s)}. ${again(clientId, c, s)}`
    : s.state === "unread" ? s.refused ? `${unreadWords(s)} Then gw retry ${c.play} looks before Build starts` : `Greenware couldn't look up what it made: ${s.why}. gw retry ${c.play} looks again before Build starts`
    : undefined;
  return { call, second: second && { by: second.by.by, on: second.by.ts.slice(0, 10), words: second.words }, ...(uses ? { uses } : {}), ...(tells ? { tells } : {}) };
}

const useTold = (clientId: string, callId: string, kind: string, line: string, more = ""): string =>
  `Greenware will use the ${kind} ${line}.${more} If that isn't what the create made, you can correct it until something in Clay is changed with it: gw client resolve-call ${clientId} ${callId} did-not-happen, or for another one gw client resolve-call ${clientId} ${callId} happened --use "<the id of the one it made>"`;
const buildUses = (clientId: string, c: SaidCall, line: string, more = ""): string =>
  `Build will use ${line}.${more} If that isn't what the call made, you can correct it until Build has changed something in Clay with it: ${didNot(clientId, c)}, or for another one ${useCommand(clientId, c)}`;

/**
 * The same answer again: nothing is added to the ledger, and the registry follows it by now. Null for a create of Build's
 * own that Clay doesn't bear out, where the person has to say more.
 */
function answeredAlready(f: Factory, clientId: string, c: SaidCall, late: Late[], use: string | undefined): Recorded | null {
  const stuck = late.find((x) => x.call.callId === c.callId);
  if (stuck) throw new FactoryError(`${lateLine(stuck)}. Nothing was recorded again.`);
  const client = loadClient(f, clientId);
  const found = takenFor(f, client, c.callId);
  const against = found?.own ? contradicted(f, client, found.resource) : null;
  if (against) throw new FactoryError(`${against}. Greenware keeps it on record for the play. Nothing was recorded again.`);
  let tells: string | undefined;
  if (c.resolution.outcome === "happened" && builds(c) && c.play && c.mode === f.config.clay) {
    const s = lookFor(f, c, readsFor(f, c));
    if (s.state !== "seen" || (!s.own && c.resolution.showed !== s.ids[0] && use !== s.ids[0])) return null;
    tells = `Clay shows it: ${s.found ? foundLine(s.found) : s.ids.join(", ")}. Nothing has to be recorded again: gw retry ${c.play} goes on with it`;
  }
  return { call: c, second: null, same: true, ...(tells ? { tells } : {}) };
}
