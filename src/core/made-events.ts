import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { answerOf, type ClayCallResult, clayx, throwIfClayUnavailable } from "../clay/clayx.ts";
import { SIGNAL_EVENT_TRIGGER, signalEventCommand } from "../clay/triggers.ts";
import { sleepSync } from "../clay/twin-store.ts";
import { signalCreateArgs, signalNow } from "./engine-signals.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { isRealOrigin } from "./coverage.ts";
import { nowIso, readJson, writeAtomic } from "./fsutil.ts";
import { inventedRecord, inventor } from "./invented.ts";
import { type LeavingStep, readLedger, signalEventRowIds } from "./ledger.ts";
import { draftFacts, NO_ANSWER, type ReadJson, signalTriggers } from "./draft-reach.ts";
import { goLiveEdits, nodeReach } from "./golive.ts";
import { digestOf, type EventRule, eventRule, type LiveStep, liveSteps, loadMadeEvents, MADE_LABEL, type MadeEvent, type MadeEvents, saveMadeEvents as save, staysOff, stricter, type ToldStep, unjudged } from "./made-guard.ts";
import { oneLineOf, rawPrereqs } from "./open-settings.ts";
import { appendEvent, playDir, readEvents, refString } from "./play.ts";
import { Contract, type PlayState, type SignalPrereq, Verification } from "./schemas.ts";
import { loadPrereqs, loadSetup } from "./setup.ts";
import { snapshotOf } from "./snapshot.ts";
import { standardsIn } from "./standards.ts";
import { type TestCase, testCases } from "./test-rows.ts";
import { needsSignalEvents } from "./verify-evidence.ts";

/**
 * The signal events Greenware makes for a play that only listens to a signal (ORCHID-739). Clay gives a signal trigger
 * no test rows, so Verify used to stop until a person wrote some. The engine now takes real records from the audience
 * the signal watches and gives each a plausible event, enough on every branch for a pass.
 *
 * They are made, not observed: they can support a passing verdict, they never count as real records, and every view says
 * so in the engine's own words (madeEventsText). A person's own events come first. Adding them starts nothing and spends
 * nothing; it writes only to the draft's test data.
 *
 * The events hold real people's details, so they go to Clay and nowhere else. The signed record keeps row ids, record
 * ids and digests.
 */

/** How a play that couldn't get its events starts its status message. */
export const MADE_EVENTS_STOP = "Verify couldn't add its test events: ";
/** Clay's cap on one trigger's test dataset. */
const MAX_ROWS = 50;
/** How long to wait before each repeat of a read of the draft that failed. Verify then goes on without the events, so a moment's trouble shouldn't cost them. */
const AGAIN_MS = [250, 750, 2_000];
const MAX_BYTES = 100_000;
const FULL = `The draft's test data is full (${MAX_ROWS} rows)`;

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");

/** The test rows that are events Greenware made, by row id. */
export function madeEventRows(f: Factory, play: PlayState): Map<string, MadeEvent> {
  const rec = loadMadeEvents(f, play);
  return new Map((rec?.workflowId === snapshotOf(f, play)?.workflowId ? rec?.events ?? [] : []).flatMap((e) => (e.rowId ? [[e.rowId, e] as const] : [])));
}

/** What the tested rows were, in the only words any view uses for them; null when none of them was made. */
export function madeEventsText(f: Factory, play: PlayState, testedRowIds: readonly string[]): string | null {
  const rec = loadMadeEvents(f, play);
  const made = madeEventRows(f, play);
  const n = new Set(testedRowIds.filter((id) => made.has(id))).size;
  if (!rec || !n) return null;
  const events = `tested on ${n} event${n === 1 ? "" : "s"} Greenware made`;
  return rec.source === "records" ? `${events} from real records` : `${events} up from the plan's sample shape`;
}

// ---------------------------------------------------------------------------------------------------------------------
// What an event says

interface Company { name: string; domain: string; title: string }
interface WatchedRecord { id: number | null; fields: Raw }
interface Made { branch: string; recordId: number | null; inputs: { fields: Raw; signal: Raw } }

const find = (fields: Raw, ...patterns: RegExp[]): string => {
  for (const p of patterns) for (const [k, v] of Object.entries(fields)) if (p.test(k) && text(v)) return text(v);
  return "";
};
const companyOf = (r: WatchedRecord): Company => ({
  name: find(r.fields, /^(company|org|account)(_?name)?$/i, /company.*name|org.*name|account.*name/i) || find(r.fields, /domain/i).split(".")[0]!,
  domain: find(r.fields, /^(company_?)?domain$/i, /domain|website/i),
  title: find(r.fields, /title|role/i),
});

/** The fields that say who a record is. These always come from the real record, whatever a plan's test case holds. */
const IDENTITY = /^(record_?id|id|.*(email|linkedin|domain|website).*|(first|last|full)?_?-?name|(company|org|account)(_?name)?)$/i;

/** One value of a signal event, from what its field is called. Undefined when the name says nothing we could fill honestly. */
function valueFor(path: string, x: { type: string; from: Company; to: Company; person: string; topic: string; confidence: number; date: string }): string | number | undefined {
  const p = path.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  const which = /old|prev|prior|former|from_/.test(p) ? x.from : x.to;
  if (/linkedin/.test(p)) return undefined;
  if (/confidence|score/.test(p)) return x.confidence;
  if (/date|time|_at$|_on$/.test(p)) return x.date;
  if (/domain/.test(p)) return which.domain;
  if (/website|url/.test(p)) return which.domain && `https://${which.domain}`;
  if (/title|role|position/.test(p)) return which.title;
  if (/topic|category/.test(p)) return x.topic;
  if (/company|employer|org|account/.test(p)) return which.name;
  if (/(^|[._])(event_|signal_)?type$/.test(p)) return x.type;
  if (/name/.test(p)) return x.person || which.name;
  if (/headline|summary|description/.test(p)) return `${which.name}: ${x.topic || x.type}`;
  return undefined;
}

const DEFAULT_KEYS: Record<string, string[]> = {
  JobChange: ["type", "newCompany", "newCompanyDomain", "newTitle", "previousCompany", "previousCompanyDomain", "previousTitle", "confidence", "observedAt"],
  Promotion: ["type", "newTitle", "previousTitle", "confidence", "observedAt"],
  News: ["type", "topic", "headline", "confidence", "observedAt"],
};
const OTHER_KEYS = ["type", "title", "topic", "confidence", "observedAt"];

function setPath(target: Raw, path: string, value: unknown): void {
  const keys = path.split(".");
  let at = target;
  for (const k of keys.slice(0, -1)) {
    if (at[k] === undefined) at[k] = {};
    if (!isRecord(at[k])) return;
    at = at[k];
  }
  at[keys.at(-1)!] ??= value;
}

/** The branches an event of this type can take. The first is the ordinary one that goes all the way. */
function branchesOf(type: string): string[] {
  return type === "JobChange"
    ? ["moved to a company that should fit", "moved to a company that shouldn't fit", "no usable new company"]
    : ["an ordinary event", "a weak event (low confidence, another topic)", "an event with its details missing"];
}

/** `peers`: companies of other watched records, which the client already sells to, so a move to one should fit. */
function eventFor(type: string, branch: number, r: WatchedRecord, peers: Company[], paths: readonly string[], topic: string, date: string): Made {
  const from = companyOf(r);
  const moved = type === "JobChange";
  const title = from.title || "VP Operations";
  const peer = peers.find((c) => c.domain && c.domain !== from.domain) ?? { name: "Greenware Test Company", domain: "fits.example", title };
  const to = !moved ? { ...from, title } : branch === 0 ? { ...peer, title } : branch === 1 ? { name: "Outside Profile Example", domain: "outside-profile.example", title: "Student Volunteer" } : { name: "", domain: "", title };
  const person = [find(r.fields, /^first_?name$/i), find(r.fields, /^last_?name$/i)].filter(Boolean).join(" ") || find(r.fields, /^(full_?)?name$/i);
  const x = { type, from, to, person, topic: branch === 1 && !moved ? "Other" : topic, confidence: branch === 1 && !moved ? 40 : 95, date };
  const signal: Raw = {};
  for (const path of new Set([...(DEFAULT_KEYS[type] ?? OTHER_KEYS), ...paths])) {
    const bare = branch === 2 && !moved && !/type|date|time|At$|_at$/.test(path);
    const value = bare ? "" : valueFor(path, x);
    if (value !== undefined) setPath(signal, path, value);
  }
  return { branch: branchesOf(type)[branch]!, recordId: r.id, inputs: { fields: fieldsOf(r), signal } };
}

const fieldsOf = (r: WatchedRecord): Raw => ({ ...(r.id === null ? {} : { recordId: r.id }), ...Object.fromEntries(Object.entries(r.fields).filter(([, v]) => v !== null && v !== "")) });

/** A plan's test case on a real record: the case's event and settings, the record's identity. */
function eventFromCase(c: TestCase, r: WatchedRecord): Made {
  const given = isRecord(c.inputs.fields) ? c.inputs.fields : {};
  const signal = isRecord(c.inputs.signal) ? c.inputs.signal : Object.fromEntries(Object.entries(c.inputs).filter(([k]) => k !== "fields"));
  const branch = cutText(`${c.id}: ${c.expect || `held on ${c.holds ?? "an empty setting"}`}`);
  // A made-up record names nobody, even when the plan's case does; it keeps every field a real one has.
  if (r.id === null) {
    const swap = inventor();
    return { branch, recordId: null, inputs: { fields: { ...fieldsOf(r), ...swap(given) }, signal: swap(signal) } };
  }
  const real = fieldsOf(r);
  const own = Object.fromEntries(Object.entries(given).filter(([k]) => !IDENTITY.test(k)));
  // Where the event repeats one of the case's own identity values (a "move" to the same company), it repeats the record's.
  const same = new Map(Object.entries(given).flatMap(([k, v]) => (IDENTITY.test(k) && text(v) && text(real[k]) ? [[text(v), real[k]] as const] : [])));
  const swap = (v: unknown): unknown => (isRecord(v) ? Object.fromEntries(Object.entries(v).map(([k, y]) => [k, swap(y)])) : Array.isArray(v) ? v.map(swap) : same.get(text(v)) ?? v);
  return { branch, recordId: r.id, inputs: { fields: { ...real, ...own }, signal: swap(signal) as Raw } };
}

const cutText = (s: string) => (oneLineOf(s).length > 120 ? `${oneLineOf(s).slice(0, 119)}…` : oneLineOf(s));

/**
 * `need` events on each branch, the ordinary one first and on `records` in order (golden records lead). Fewer per branch
 * when that would pass `room`, never fewer branches while there is room for one of each. `paths` are the parts of the
 * event the workflow reads, `reads` the record's fields it reads.
 */
export function buildEvents(o: { type: string; records: WatchedRecord[]; cases: TestCase[]; need: number; room: number; paths: readonly string[]; reads?: readonly string[]; topic: string; today: Date }): Made[] {
  const records = o.records.length ? o.records : [{ id: null, fields: inventedRecord(o.reads) }];
  const peers = records.map(companyOf);
  // The plan's own cases are its branches; without any, the ones an event of this type can take.
  const makers: ((r: WatchedRecord, date: string) => Made)[] = [
    (r, date) => eventFor(o.type, 0, r, peers, o.paths, o.topic, date),
    ...(o.cases.length ? o.cases.map((c) => (r: WatchedRecord) => eventFromCase(c, r)) : [1, 2].map((b) => (r: WatchedRecord, date: string) => eventFor(o.type, b, r, peers, o.paths, o.topic, date))),
  ];
  const each = Math.max(1, Math.min(o.need, Math.floor(o.room / makers.length)));
  // Every golden record gets an ordinary event, however few a branch needs.
  const ordinary = Math.max(each, Math.min(o.records.filter((r) => r.fields[GOLDEN] === true).length, o.room));
  const day = (i: number) => new Date(o.today.getTime() - (i + 1) * 86_400_000).toISOString().slice(0, 10);
  return makers
    .flatMap((make, m) => Array.from({ length: m === 0 ? ordinary : each }, (_, i) => {
      const { id, fields } = records[i % records.length]!;
      const { [GOLDEN]: _golden, ...own } = fields;
      return make({ id, fields: own }, day(i));
    }))
    .slice(0, o.room);
}

/** Marks a golden record inside this file; never sent to Clay. */
const GOLDEN = "\u0000golden";

// ---------------------------------------------------------------------------------------------------------------------
// Adding them

/**
 * Make sure a play that only listens to a signal has events to test on, before Verify's agent starts. Null when it has
 * them or needs none; otherwise why Clay didn't take them, as the play's status message.
 */
export function addMadeEvents(f: Factory, play: PlayState): string | null {
  if (!needsSignalEvents(f, play)) return null;
  const workflowId = snapshotOf(f, play)?.workflowId;
  if (!workflowId) return null; // Verify's own checks say what is missing
  // The draft can change between the check and the add. Each pass starts over under the stricter rule it met.
  let floor: EventRule = { use: "records" };
  for (let pass = 0; pass < 3; pass++) {
    const r = addOnce(f, play, workflowId, floor);
    if (typeof r !== "object" || r === null) return r;
    floor = r;
  }
  return `${MADE_EVENTS_STOP}the draft kept changing while they were made. gw retry ${refString(play)} tries again`;
}

/** One pass: null or a status message when it is over, or the stricter rule the draft now asks for. */
function addOnce(f: Factory, play: PlayState, workflowId: string, floor: EventRule): string | null | EventRule {
  const send = (args: string[]) => clayx(args, { factory: f, client: loadClient(f, play.client), play, mode: f.config.clay, stage: "verify" });
  const call = (args: string[]) => {
    const r = send(args);
    if (r.exitCode !== 0) throwIfClayUnavailable(r);
    return r;
  };
  const read = (args: string[]): Raw => {
    const r = call(args);
    if (r.exitCode !== 0) throw new FactoryError(`${MADE_EVENTS_STOP}gw clay ${args.join(" ")} failed (exit ${r.exitCode}). gw retry ${refString(play)} tries again`);
    return isRecord(r.json) ? r.json : {};
  };
  const tryRead: ReadJson = (args) => {
    for (const wait of AGAIN_MS) {
      const answer = answerOf(send(args));
      if (answer !== undefined) return answer;
      sleepSync(wait);
    }
    return answerOf(send(args));
  };
  const dir = playDir(f, play);
  /** What an event may be made from, for the draft as Clay returns it now. One that can't be read allows no real record. */
  const ruleNow = (ids: readonly string[][]): EventRule => {
    const now = tryRead(["workflows", "graph", "get", workflowId, "--mode", "full"]);
    const facts = draftFacts(f, play, tryRead);
    return ids.map((x) => eventRule(now, x, facts)).reduce(stricter, floor);
  };
  const graph = read(["workflows", "graph", "get", workflowId, "--mode", "full"]);
  const found = signalTriggers(graph, tryRead);
  if (!found) return `${MADE_EVENTS_STOP}the draft's triggers can't be read. gw retry ${refString(play)} tries again`;
  if (!found.length) return null;
  const triggers = found.map((t) => t.id);
  const ids = found.map((t) => t.ids);
  const rowsOf = (trigger: string) => {
    const data = read(["workflows", "test-data", "list", workflowId, "--trigger", trigger]).data;
    return Array.isArray(data) ? data.filter(isRecord) : [];
  };
  const datasets = new Map(triggers.map((id) => [id, rowsOf(id)]));
  const need = f.config.minRealRowsPerAssertion;
  const supplied = signalEventRowIds(f, play.client, refString(play), f.config.clay);
  const theirs = [...datasets.values()].flat().filter((r) => supplied.has(text(r.id))).length;
  const before = loadMadeEvents(f, play);
  // Rows an earlier pass made stay in Clay, so clayx goes on knowing which of them stand on a real record.
  const earlier = before ? [...before.earlier, ...before.events] : [];
  if (theirs >= need) {
    // The person's own events win: nothing Greenware made before may support a verdict of this run.
    if (before && (before.events.length || before.source === "none")) save(f, play, { ...before, source: before.source === "none" ? "sample" : before.source, events: [], earlier });
    return null;
  }
  const facts = draftFacts(f, play, tryRead);
  const rule = found.map((t) => eventRule(graph, t.ids, facts)).reduce(stricter, floor);
  const prereqs = loadPrereqs(dir);
  const cases = testCases(rawPrereqs(dir));
  const signals = listenedTo(f, play).map((x) => x.signal);
  const paths = new Map(found.map((t) => [t.id, partsRead(graph, t.settings, "signal")]));
  const audience = watchedAudience(f, play, call);
  const golden = goldenIn(dir);
  // Whose events these are: another audience, another filter on it or another golden record means other people.
  const people = digestOf([audience.watched, golden]);
  const key = digestOf({ use: rule.use, cases, signals, need: need - theirs, paths: triggers.map((id) => [id, [...paths.get(id)!].sort()]), people });
  if (rule.use === "none") {
    save(f, play, { at: nowIso(), workflowId, key, source: "none", why: rule.why!, events: [], earlier });
    appendEvent(f, play, "note", { madeEvents: { count: 0, source: "none", why: rule.why } }, "verify");
    return null;
  }
  // Events a run already made, or may have made before Clay's answer was lost, are found again, never made twice. They
  // also stay when the dataset has no room for new ones: older events are better than a stop, while they are about the
  // people the signal still watches.
  const samePeople = before?.people === people || !!before?.events.every((e) => e.recordId === null);
  if (before?.workflowId === workflowId && before.events.length && samePeople && (rule.use === "records" || before.events.every((e) => e.recordId === null))) {
    const again = matchRows(before, datasets);
    const kept = again.events.filter((e) => e.rowId);
    const full = triggers.some((id) => MAX_ROWS - datasets.get(id)!.length < Math.max(3, cases.length + 1));
    if (kept.length && ((before.key === key && kept.length === again.events.length) || full)) return save(f, play, { ...again, events: kept }), null;
  }

  const watched = rule.use === "sample" ? { records: [], why: rule.why } : watchedRecords(f, play, call, need, audience, golden);
  const setup = loadSetup(f, play);
  const names = (prereqs?.triggers ?? []).filter((t) => t.type === SIGNAL_EVENT_TRIGGER).map((t) => t.name);
  const tag = randomUUID().slice(0, 6);
  const fresh: { triggerId: string; made: Made; label: string }[] = [];
  for (const [i, t] of found.entries()) {
    const signal = signals.find((s) => setup?.external.some((x) => x.key === s.key && x.value && x.value === t.settings.signalId)) ?? signals[i] ?? signals[0];
    const topics = signal?.input.topics;
    const made = buildEvents({
      type: signal?.type ?? guessType(rawPrereqs(dir), cases),
      records: watched.records,
      cases: cases.filter((c) => !c.trigger || c.trigger === names[i]),
      need: need - theirs,
      room: MAX_ROWS - datasets.get(t.id)!.length,
      paths: paths.get(t.id)!,
      reads: partsRead(graph, t.settings, "fields"),
      topic: Array.isArray(topics) && text(topics[0]) ? text(topics[0]) : "Fundraising",
      today: new Date(),
    });
    for (const [n, m] of made.entries()) fresh.push({ triggerId: t.id, made: m, label: `${MADE_LABEL}${tag}-${n + 1}: ${m.branch}` });
  }
  if (triggers.some((id) => !fresh.some((x) => x.triggerId === id))) {
    save(f, play, { at: nowIso(), workflowId, key, source: "none", why: FULL, events: [], earlier });
    return null;
  }
  const rec: MadeEvents = {
    at: nowIso(), workflowId, key, people, source: watched.records.length ? "records" : "sample", ...(watched.why ? { why: watched.why } : {}),
    events: fresh.map((x) => ({ triggerId: x.triggerId, branch: x.made.branch, recordId: x.made.recordId, label: x.label, digest: digestOf(x.made.inputs), rowId: null })), earlier,
  };
  save(f, play, rec); // before the add, so one whose answer is lost is recognised on the retry
  for (const triggerId of triggers) {
    const rows = fresh.filter((x) => x.triggerId === triggerId).map((x) => ({ inputs: x.made.inputs, label: x.label }));
    for (const batch of batches(rows)) {
      const now = ruleNow(ids);
      if (stricter(rule, now) !== rule) return now;
      const r = send(["workflows", "test-data", "add", workflowId, "--trigger", triggerId, "--rows", JSON.stringify(batch)]);
      if (r.exitCode !== 0) return refusal(play, r, batch.length, batch);
    }
    datasets.set(triggerId, rowsOf(triggerId));
  }
  const added = matchRows(rec, datasets);
  save(f, play, added);
  const lost = added.events.filter((e) => !e.rowId).length;
  if (lost) return `${MADE_EVENTS_STOP}Clay took the add but lists ${added.events.length - lost} of ${added.events.length}. gw retry ${refString(play)} tries again`;
  appendEvent(f, play, "note", { madeEvents: { count: added.events.length, source: added.source, branches: [...new Set(added.events.map((e) => e.branch))] } }, "verify");
  return null;
}

function matchRows(rec: MadeEvents, datasets: ReadonlyMap<string, Raw[]>): MadeEvents {
  const taken = new Set<string>();
  return {
    ...rec,
    events: rec.events.map((e) => {
      const free = (datasets.get(e.triggerId) ?? []).filter((r) => !taken.has(text(r.id)));
      // The row id Greenware recorded comes first: a label is text anyone can type again.
      const row = (e.rowId ? free.find((r) => text(r.id) === e.rowId) : undefined) ?? free.find((r) => r.label === e.label) ?? free.find((r) => digestOf(r.inputs) === e.digest);
      if (row) taken.add(text(row.id));
      return { ...e, rowId: row ? text(row.id) : null };
    }),
  };
}

function batches<T>(rows: T[]): T[][] {
  const out: T[][] = [];
  for (const row of rows) {
    const last = out.at(-1);
    if (last && Buffer.byteLength(JSON.stringify([...last, row])) <= MAX_BYTES) last.push(row);
    else out.push([row]);
  }
  return out;
}

/** Why Clay didn't take the add, with nothing of the rows in it: Clay's own error may quote what it was sent. */
function refusal(play: PlayState, r: ClayCallResult, count: number, rows: readonly { inputs: Made["inputs"] }[]): string {
  const ref = refString(play);
  let code = "";
  let message = "";
  let held: unknown;
  try {
    const e = (JSON.parse(r.stderr.trim().split("\n").at(-1) ?? "") as { error?: { code?: unknown; message?: unknown; details?: { actionApprovalRequestId?: unknown } } }).error;
    code = text(e?.code);
    message = oneLineOf(text(e?.message));
    held = e?.details?.actionApprovalRequestId;
  } catch {
    /* no envelope: the exit code is all there is to say */
  }
  if (typeof held === "string" && /^aar_[A-Za-z0-9]+$/.test(held)) {
    return `${MADE_EVENTS_STOP}Clay is holding the add of ${count} rows for a person. It starts nothing and spends nothing: gw test-data ${ref} add --approve ${held}, then gw retry ${ref}`;
  }
  const sent = new Set<string>();
  const walk = (v: unknown): void => (isRecord(v) ? Object.values(v).forEach(walk) : Array.isArray(v) ? v.forEach(walk) : void (text(v).length > 2 && sent.add(text(v).toLowerCase())));
  rows.forEach((x) => walk(x.inputs));
  const quotes = [...sent].some((v) => message.toLowerCase().includes(v)) || /--rows/.test(message);
  const why = [code, quotes ? "" : message.slice(0, 200)].filter(Boolean).join(": ") || `exit ${r.exitCode}`;
  return `${MADE_EVENTS_STOP}Clay ${r.exitCode === 81 ? "gave no answer to the add of" : "refused"} ${count} rows (${why}). Nothing ran and nothing was spent. gw retry ${ref} tries again; or add your own: ${signalEventCommand(ref)}`;
}

/** The plan's golden records, in one order. */
const goldenIn = (dir: string) => standardsIn(dir).flatMap((s) => s.golden).map((g) => ({ entityType: g.entityType, recordId: g.recordId })).sort((a, b) => a.recordId - b.recordId || a.entityType.localeCompare(b.entityType));

interface Watched {
  /** The audience whose records the events are made from; empty when the plan names none. */
  id: string;
  /** Said when there is none. */
  why: string;
  entity: "people" | "companies";
  /** Every audience the signals watch, as Clay has it now, and what the plan asks of them. */
  watched: unknown;
}

/** The signals the draft listens to: the plan's, or the one the person kept instead, as it was made. */
function listenedTo(f: Factory, play: PlayState): { signal: SignalPrereq; watches: string[] | null }[] {
  const setup = loadSetup(f, play);
  return (loadPrereqs(playDir(f, play))?.signals ?? []).map((s) => {
    const now = signalNow(f, play, s);
    if (now.state === "kept") return { signal: { ...s, ...now.was, key: s.key }, watches: now.watches ?? null };
    const args = setup ? signalCreateArgs(s, setup) : "";
    const ids = typeof args === "string" ? [] : (JSON.parse(args[args.indexOf("--input") + 1]!) as { segmentIds?: unknown }).segmentIds;
    return { signal: s, watches: Array.isArray(ids) ? ids.map(text).filter(Boolean) : [] };
  });
}

/** Which audience the play's signal watches, and who is in it by its own filter. */
function watchedAudience(f: Factory, play: PlayState, call: (args: string[]) => ClayCallResult): Watched {
  const setup = loadSetup(f, play);
  const prereqs = loadPrereqs(playDir(f, play));
  const signals = listenedTo(f, play);
  const [first] = signals;
  if (first?.watches === null) return { id: "", why: "Greenware has no record of who the signal you kept watches", entity: "people", watched: first.signal };
  const source = prereqs?.audiences.find((a) => a.role === "source");
  const audience = first?.watches[0] || (source && setup ? setup.audiences[`${source.entityType}:${source.name}`] ?? setup.audiences[source.name] ?? "" : "") || setup?.existingAudiences[0] || "";
  // Every audience a signal watches counts, whichever one the records come from.
  const ids = [...new Set([...signals.flatMap((x) => x.watches ?? []), audience])].filter(Boolean).sort();
  const answers = new Map(ids.map((id) => [id, call(["audiences", "get", id]).json]));
  const own = answers.get(audience);
  const kind = isRecord(own) ? text(own.entityType) : "";
  const entity = kind === "people" || kind === "CONTACT" ? "people" : kind === "companies" || kind === "ACCOUNT" ? "companies" : first?.signal.input.entityType === "CONTACT" ? "people" : "companies";
  return { id: audience, why: "the plan names no audience the signal watches", entity, watched: [prereqs?.audiences ?? [], ids.map((id) => [id, filterOf(answers.get(id))])] };
}

/** An audience's own filter as Clay gives it. Its name, its counts and its dates say nothing about who is in it by rule. */
const filterOf = (audience: unknown): unknown => (isRecord(audience) ? audience.filter ?? null : null);

/** The records of the audience the signal watches: golden records first, then the first ones Clay lists. */
function watchedRecords(f: Factory, play: PlayState, call: (args: string[]) => ClayCallResult, need: number, { id: audience, why, entity }: Watched, goldens: ReturnType<typeof goldenIn>): { records: WatchedRecord[]; why?: string } {
  if (!audience) return { records: [], why };
  const found = call(["audiences", "records", "search-ids", "--entity-type", entity, "--audience-id", audience, "--limit", String(Math.max(need, 10))]);
  // Exit 80: simulated Clay can't evaluate this filter. That is a limit of the simulation, not a failed read.
  if (found.exitCode === 80) return { records: [], why: `simulated Clay can't list audience ${audience}` };
  if (found.exitCode !== 0) throw new FactoryError(`${MADE_EVENTS_STOP}the audience the signal watches (${audience}) can't be read (exit ${found.exitCode}). gw retry ${refString(play)} tries again`);
  const golden = new Set(goldens.filter((g) => g.entityType === entity).map((g) => g.recordId));
  const members = isRecord(found.json) && Array.isArray(found.json.data) ? found.json.data.filter((x): x is number => typeof x === "number") : [];
  const ids = [...new Set([...golden, ...members])].slice(0, 50);
  if (!ids.length) return { records: [], why: `audience ${audience} holds no records` };
  const got = call(["audiences", "records", "get", "--entity-type", entity, "--ids", ids.join(",")]);
  if (got.exitCode !== 0) throw new FactoryError(`${MADE_EVENTS_STOP}the records of audience ${audience} can't be read (exit ${got.exitCode}). gw retry ${refString(play)} tries again`);
  const rows = isRecord(got.json) && Array.isArray(got.json.data) ? got.json.data.filter(isRecord) : [];
  const byId = new Map(rows.flatMap((r) => (typeof r.recordId === "number" && isRecord(r.fields) ? [[r.recordId, r.fields] as const] : [])));
  const records = ids.flatMap((id) => (byId.has(id) ? [{ id, fields: { ...byId.get(id)!, ...(golden.has(id) ? { [GOLDEN]: true } : {}) } }] : []));
  return records.length ? { records } : { records: [], why: `Clay returned none of the records of audience ${audience}` };
}

/** The parts of the event, or of its record, that the built workflow reads (`$.signal.…`, `$.fields.…`), and the ones the trigger says it gives. */
function partsRead(graph: Raw, trigger: Raw, part: "signal" | "fields"): string[] {
  const out = new Set<string>();
  const named = new RegExp(`(?:^|\\.)${part}\\.([A-Za-z_][\\w]*(?:\\.[A-Za-z_][\\w]*)*)`);
  const add = (v: string) => {
    const m = named.exec(v.replace(/\[\d+\]/g, ""));
    if (m) out.add(m[1]!);
  };
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) return v.forEach(walk);
    if (!isRecord(v)) return;
    for (const [k, x] of Object.entries(v)) {
      if (typeof x === "string" && /^(sourcePath|path|expression)$/.test(k)) add(x);
      else walk(x);
    }
  };
  walk(graph.nodes);
  const schema = isRecord(trigger.outputSchema) && isRecord(trigger.outputSchema.properties) ? trigger.outputSchema.properties[part] : undefined;
  if (isRecord(schema) && isRecord(schema.properties)) for (const k of Object.keys(schema.properties)) if (/^[A-Za-z_]\w*$/.test(k)) out.add(k);
  return [...out];
}

/** The signal's type for a plan that names no signal of its own to create: from its cases, else News. */
function guessType(raw: Raw | null, cases: readonly TestCase[]): string {
  const said = cases.map((c) => (isRecord(c.inputs.signal) ? text(c.inputs.signal.type) : "")).find(Boolean);
  return said || (/job.?change/i.test(JSON.stringify(raw?.external ?? "")) ? "JobChange" : "News");
}

// ---------------------------------------------------------------------------------------------------------------------
// What stages are told

/** Where Greenware's events come from when not from a real record, and why, in the words Verify's report and Gate B use; null when there is nothing to say. */
export function madeEventsNote(f: Factory, play: PlayState): string | null {
  const rec = loadMadeEvents(f, play);
  if (!rec || rec.workflowId !== snapshotOf(f, play)?.workflowId) return null;
  if (rec.source === "none") return `Greenware sent no made-up signal event: ${rec.why}. What only such an event can show is not proven.`;
  return rec.source === "sample" && rec.events.length ? `The signal events Greenware made hold no real record: ${rec.why}.` : null;
}

/** What already ran through a step in this play's own tests. A test runs a step for real, so whatever it does, it did. */
interface Ran {
  /** Test rows whose run got to it. */
  rows: number;
  /** Tests that ran it without a test row: a test of one step, or a run on typed inputs. */
  alone: number;
}
interface Told extends ToldStep {
  ran?: Ran;
  /** Known to send, when it ran. */
  sends?: true;
  /** It isn't in the draft any more. */
  gone?: true;
}
export interface DraftSteps {
  /** Greenware can't judge it, so nothing invented ran through it. */
  unjudged: Told[];
  /** The same, and only golive.md's edits turn it on: no test reaches it. */
  gated: Told[];
  /** A switch keeps it off after go-live too. */
  off: Told[];
  /** Ran in a test, and Build has taken it out, changed it or held it off since: what it sent then is still sent. */
  before: Told[];
  /** The same, in a test run Greenware can't see. */
  maybe: Told[];
  /** Every step that may write or send, with whether it runs once live. */
  live: LiveStep[];
  /** Test runs that hadn't finished, that Greenware couldn't read, or that Clay never named: they may have run a step above too. */
  unknownRuns: number;
}

const readAsPerson = (f: Factory, play: PlayState): ReadJson => {
  const client = loadClient(f, play.client);
  return (args) => {
    try {
      const r = clayx(args, { factory: f, client, stage: "human", play, mode: f.config.clay });
      return answerOf(r);
    } catch {
      return undefined; // unread: the list then says so itself
    }
  };
};

/** Every test run this play started, whoever asked for it, with its test row when it had one and the steps it could run that may leave Clay; `unnamed` holds the calls that never said which runs they started. */
function testRunsOf(f: Factory, play: PlayState): { runs: Map<string, TestRun>; unnamed: { leaves?: LeavingStep[] }[] } {
  const ledger = readLedger(f, play.client);
  const mine = (c: { play: string | null; mode: string }) => c.play === refString(play) && c.mode === f.config.clay;
  const runs = new Map<string, TestRun>();
  const unnamed: { leaves?: LeavingStep[] }[] = [];
  for (const c of ledger.calls.filter(mine)) {
    // Seeding rows spends and starts no run of the draft.
    if (c.started === null && !/^workflows test-data seed /.test(c.args.join(" "))) unnamed.push({ leaves: c.leaves });
    for (const id of c.started ?? []) if (!runs.has(id)) runs.set(id, { rowId: null, leaves: c.leaves });
    for (const r of c.testRuns ?? []) runs.set(r.runId, { rowId: r.rowId, leaves: c.leaves ?? runs.get(r.runId)?.leaves });
  }
  for (const c of ledger.interrupted) if (mine(c) && /^workflows (?:test-data run|runs test|nodes test) /.test(c.args.join(" "))) unnamed.push({ leaves: c.starts?.leaves });
  return { runs, unnamed };
}
interface TestRun { rowId: string | null; leaves?: LeavingStep[] }

const SETTLED: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

/**
 * Which steps the play's tests ran, read from Clay's own record of the runs. `now` are the finished draft's, `ids` every
 * step it has (null when it can't be read). `before`: steps that ran and aren't among them any more, because Build took
 * them out, changed them or held them off since. `maybe`: the same, in a run nobody can see.
 */
function ranThrough(f: Factory, play: PlayState, now: readonly ToldStep[], ids: ReadonlySet<string> | null, read: ReadJson): { ran: Map<string, Ran>; before: Told[]; maybe: Told[]; unknownRuns: number; again: boolean } {
  const listed = new Map(now.flatMap((x) => (x.id ? [[x.id, x] as const] : [])));
  const ran = new Map<string, Ran>();
  const past = new Map<string, Told>();
  const maybe = new Map<string, Told>();
  const { runs, unnamed } = testRunsOf(f, play);
  const workflowId = snapshotOf(f, play)?.workflowId;
  const rows = new Map<string, Set<string>>();
  const told = (x: LeavingStep): Told => ({ ...x, ...(ids && !ids.has(x.id) ? { gone: true as const } : {}) });
  // What was known to send when it ran is told as that, whatever it is now.
  const isPast = (x: LeavingStep) => !listed.has(x.id) || !!x.sends;
  const unseen = (leaves: readonly LeavingStep[] | undefined, reached?: ReadonlySet<string>) => {
    for (const x of leaves ?? []) if (isPast(x) && !reached?.has(x.id)) maybe.set(x.id, told(x));
  };
  const matters = (leaves: readonly LeavingStep[] | undefined) => listed.size > 0 || !!leaves?.length;
  let missed = 0;
  for (const c of unnamed) if (matters(c.leaves)) missed++, unseen(c.leaves);
  let unread = 0;
  for (const [runId, { rowId, leaves }] of runs) {
    if (leaves && !matters(leaves)) continue; // nothing it could run leaves Clay
    const run = read(["workflows", "runs", "get", runId, "--nodes"]);
    if (!isRecord(run) || !Array.isArray(run.nodes)) {
      if (matters(leaves)) unread++, unseen(leaves);
      continue;
    }
    // A test of an earlier draft counts for what was recorded of it then.
    if (isRecord(run.workflow) && run.workflow.id !== workflowId && !leaves) continue;
    // A failed step may have sent before it failed, and one that is still going may yet.
    const nodes = new Map(run.nodes.flatMap((n) => (isRecord(n) && typeof n.nodeId === "string" && n.status !== "skipped" && n.status !== "pending" ? [[n.nodeId, n] as const] : [])));
    const could = new Set([...listed.keys(), ...(leaves ?? []).map((x) => x.id)]);
    const reached = new Set([...nodes.keys()].filter((id) => could.has(id)));
    if (reached.size < could.size && !SETTLED.has(text(run.status))) unread++, unseen(leaves, reached);
    for (const x of leaves ?? []) if (reached.has(x.id) && isPast(x) && !past.get(x.id)?.sends) past.set(x.id, told(x));
    // An older gw kept nothing of what its tests could run. A step that isn't in the draft any more is all that can be said.
    if (!leaves && ids) {
      for (const [id, n] of nodes) {
        if (ids.has(id) || nodeReach(text(n.nodeType), []).inside) continue;
        reached.add(id);
        if (!past.has(id)) past.set(id, { id, name: text(n.nodeName) || id, why: "", gone: true });
      }
    }
    for (const id of reached) {
      const was = ran.get(id) ?? { rows: 0, alone: 0 };
      if (rowId === null) ran.set(id, { ...was, alone: was.alone + 1 });
      else {
        const all = (rows.get(id) ?? new Set<string>()).add(rowId);
        rows.set(id, all);
        ran.set(id, { ...was, rows: all.size });
      }
    }
  }
  return {
    ran, before: [...past.values()].map((x) => ({ ...x, ran: ran.get(x.id!)! })), maybe: [...maybe.values()].filter((x) => !past.has(x.id!)), unknownRuns: missed + unread,
    // A call that never named its runs won't name them later either.
    again: unread > 0,
  };
}

/** What the list below was read from: the draft, and the tests that had run on it. */
function draftStepsKey(f: Factory, play: PlayState): string | null {
  const snap = play.deliverable === "workflow" ? snapshotOf(f, play) : null;
  if (!snap) return null;
  const { runs, unnamed } = testRunsOf(f, play);
  return `3:${snap.snapshotId}:${runs.size}:${unnamed.length}`;
}

/** Read the finished draft for what Gate B has to say about its steps. Called when a play reaches Gate B. */
export function noteDraftSteps(f: Factory, play: PlayState): void {
  const workflowId = play.deliverable === "workflow" ? snapshotOf(f, play)?.workflowId : undefined;
  if (!workflowId) return;
  const ask = readAsPerson(f, play);
  let lost = false;
  const read: ReadJson = (args) => {
    const answer = ask(args);
    lost ||= answer === undefined;
    return answer;
  };
  const graph = read(["workflows", "graph", "get", workflowId, "--mode", "full"]);
  const facts = draftFacts(f, play, read);
  const golive = goLiveEdits(f, play);
  const edits = typeof golive === "string" ? [] : golive;
  const { open, gated } = unjudged(graph, facts, edits);
  const nodes = isRecord(graph) && Array.isArray(graph.nodes) ? graph.nodes.filter(isRecord) : null;
  const { ran, before, maybe, unknownRuns, again } = ranThrough(f, play, [...open, ...gated], nodes && new Set(nodes.map((n) => text(n.id) || text(n.nodeId))), read);
  const line = (x: Told): Told => ({ ...x, name: oneLineOf(x.name).slice(0, 100), why: oneLineOf(x.why) });
  const told = (all: readonly ToldStep[]): Told[] => all.map((x) => ({ ...x, name: oneLineOf(x.name).slice(0, 100), why: oneLineOf(x.why), ...(x.id && ran.has(x.id) ? { ran: ran.get(x.id)! } : {}) }));
  const steps: DraftSteps = { unjudged: told(open), gated: told(gated), off: told(staysOff(graph, facts, edits)), before: before.map(line), maybe: maybe.map(line), live: liveSteps(graph, facts, typeof golive === "string" ? null : golive).map((x) => ({ ...x, name: oneLineOf(x.name).slice(0, 100), why: oneLineOf(x.why) })), unknownRuns };
  appendEvent(f, play, "note", { draftSteps: { ...steps, key: draftStepsKey(f, play), ...(!isRecord(graph) || again || lost ? { again: true } : {}) } });
}

/** How long a list that couldn't be read in full stands before Gate B asks Clay again. */
const REREAD_MS = 5 * 60_000;

/**
 * What Gate B says about the finished draft's steps: what noteDraftSteps last found. A play that waits at Gate B with no
 * list for this draft and its tests is read now: an older `gw` brought it there, or a person has tested since.
 */
export function draftSteps(f: Factory, play: PlayState): DraftSteps {
  const last = () => readEvents(f, play).flatMap((e) => (e.type === "note" && isRecord((e.data as Raw).draftSteps) ? [{ at: e.ts, steps: (e.data as Raw).draftSteps as Raw }] : [])).at(-1);
  let note = last();
  if (play.stage === "gate_b" && play.status === "gate") {
    const key = draftStepsKey(f, play);
    const stale = note?.steps.key !== key || (note?.steps.again === true && Date.now() - Date.parse(note.at) > REREAD_MS);
    if (key && stale) {
      noteDraftSteps(f, play);
      note = last();
    }
  }
  const told = (v: unknown): Told[] => (Array.isArray(v) ? v.filter((x): x is Told => isRecord(x) && typeof x.name === "string" && typeof x.why === "string") : []);
  const s = note?.steps;
  return { unjudged: told(s?.unjudged), gated: told(s?.gated), off: told(s?.off), before: told(s?.before), maybe: told(s?.maybe), live: told(s?.live).map((x) => ({ ...x, live: (x as Partial<LiveStep>).live ?? null })), unknownRuns: typeof s?.unknownRuns === "number" ? s.unknownRuns : 0 };
}

const some = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
export const NO_STEPS: DraftSteps = { unjudged: [], gated: [], off: [], before: [], maybe: [], live: [], unknownRuns: 0 };

/**
 * Gate B's one list of the steps a person has to look at: each once, with the reason, whether it already ran, and
 * whether it will act on real people once the play is live. Steps known to send, enroll or write come first, then those
 * Greenware can't judge. `never` are the ones no test ran for real (first-live-check.ts), in the order they run.
 */
export function draftStepLines(d: DraftSteps, never: readonly ToldStep[] = [], isFunction = false): { text: string; warn: boolean; heading?: boolean }[] {
  const by = <T extends ToldStep>(all: readonly T[]) => new Map(all.flatMap((x) => (x.id ? [[x.id, x] as const] : [])));
  const [untold, off, live, before, maybe, unrun] = [by([...d.unjudged, ...d.gated]), by(d.off), by(d.live), by(d.before), by(d.maybe), by(never)];
  // What has no id isn't a step: it says the draft itself couldn't be read.
  const unread = d.unjudged.some((x) => !x.id);
  const steps = [...new Set([...unrun.keys(), ...untold.keys(), ...off.keys(), ...before.keys(), ...maybe.keys()])].map((id) => {
    const past = before.get(id) ?? maybe.get(id);
    const now = untold.get(id) ?? unrun.get(id) ?? live.get(id);
    return { id, now, past, ran: before.get(id)?.ran ?? untold.get(id)?.ran, name: (now ?? past ?? off.get(id))!.name, writes: !!past?.sends || !!live.get(id)?.writes || off.has(id) || (!untold.has(id) && !live.has(id) && unrun.has(id)) };
  });
  const lines: { text: string; warn: boolean; heading?: boolean }[] = [];
  if (unread) lines.push({ text: "Greenware couldn't read all of the draft in Clay, so this list may leave out steps, or tests that already ran one. Look at the draft in Clay before you approve", warn: true });
  if (steps.length) {
    const n = steps.length;
    lines.push({ text: `Not proven by a test: ${some(n, "step")} that ${n === 1 ? "sends or writes" : "send or write"}, or that Greenware can't judge. Check ${n === 1 ? "it" : "each"} before you approve${unrun.size ? "; after publishing, ops.md says how to try what never ran on a few records first" : ""}:`, warn: true, heading: true });
  }
  const names = steps.map((x) => x.name);
  for (const { id, now, past, ran, name, writes } of [...steps.filter((x) => x.writes), ...steps.filter((x) => !x.writes)]) {
    const hidden = live.get(id)?.live;
    const gone = past?.gone && !now;
    const said = [
      ...(now ? [now.why] : []),
      ...(ran ? [`Already ran in tests, for ${[...(ran.rows ? [some(ran.rows, "test row")] : []), ...(ran.alone ? [`${some(ran.alone, "test")} without a row`] : [])].join(" and ")}: ${past?.sends || (!past && writes) ? "whatever it sent has already gone out" : "if it sends or changes anything, that has already happened"}`] : maybe.has(id) ? ["May have run in a test Greenware can't see"] : []),
      ...(past?.why && past.why !== now?.why ? [`As it was then, it ${past.why}`] : []),
      gone ? `It isn't in the draft any more${past.why ? "" : ", and Greenware kept no record of what it did"}`
        : off.has(id) ? `Stays off after go-live: ${off.get(id)!.why}, and golive.md doesn't change that`
        : isFunction ? "It acts on real people whenever something live calls this function"
        : hidden === false ? "Nothing turns it on at go-live, so it won't act on real people"
        : hidden ? (writes ? "Once live, it acts on real people" : "Once live, it runs for real people, whatever it does")
        : "Greenware couldn't read whether it runs once live, so count on it acting on real people",
    ];
    // Two steps with one name are told apart by the id Clay shows for each.
    lines.push({ text: `  "${name}"${names.indexOf(name) !== names.lastIndexOf(name) ? ` (${id})` : ""}: ${said.join(". ")}`, warn: true });
  }
  if (d.unknownRuns) lines.push({ text: `  Greenware can't see all of ${some(d.unknownRuns, "test run")} (not finished, or Clay didn't show it), so ${steps.length === 1 ? "this step" : "these steps"} may have run there too`, warn: true });
  return lines;
}

/** The assertions that passed on made events alone, with what they say. */
function onlyOnMade(f: Factory, play: PlayState): { id: string; statement: string }[] {
  const dir = playDir(f, play);
  const made = madeEventRows(f, play);
  if (!made.size || !existsSync(join(dir, "verification.json")) || !existsSync(join(dir, "contract.json"))) return [];
  const { verdicts } = readJson(join(dir, "verification.json"), Verification);
  const said = new Map(readJson(join(dir, "contract.json"), Contract).assertions.map((a) => [a.id, a.statement]));
  return verdicts.filter((v) => v.status === "passed" && v.rowIds.length && v.rowIds.every((id) => made.has(id))).map((v) => ({ id: v.id, statement: oneLineOf(said.get(v.id) ?? "") }));
}

/**
 * What the evidence was, counted from Clay and Greenware's own records, for every workflow's report: a report that calls
 * made events real ones is answered on its first line. `rows` gives each test row's origin.
 */
export function evidenceSection(f: Factory, play: PlayState, rows: ReadonlyMap<string, string>): string {
  const { runs } = readJson(join(playDir(f, play), "verification.json"), Verification);
  const tested = [...new Set(runs.map((r) => r.rowId))];
  const made = madeEventRows(f, play);
  const theirs = signalEventRowIds(f, play.client, refString(play), f.config.clay);
  const madeTested = tested.filter((id) => made.has(id));
  const sample = madeTested.filter((id) => made.get(id)!.recordId === null).length;
  const person = tested.filter((id) => !made.has(id) && theirs.has(id)).length;
  const real = tested.filter((id) => !made.has(id) && !theirs.has(id) && isRealOrigin(rows.get(id) ?? "")).length;
  const typed = tested.length - madeTested.length - person - real;
  const n = (count: number, one: string, many: string) => (count ? [`${count} ${count === 1 ? one : many}`] : []);
  const parts = [
    ...n(real, "real record", "real records"),
    ...n(person, "signal event a person added", "signal events a person added"),
    ...n(madeTested.length - sample, "signal event Greenware made from a real record", "signal events Greenware made from real records"),
    ...n(sample, "signal event Greenware made up, on a made-up record", "signal events Greenware made up, on a made-up record"),
    ...n(typed, "made-up row an agent added", "made-up rows an agent added"),
  ];
  const note = madeEventsNote(f, play);
  const only = onlyOnMade(f, play);
  return [
    `${tested.length ? `${tested.length} test row${tested.length === 1 ? " was" : "s were"} run: ${parts.join(", ")}.` : "No test row was run."}${madeTested.length ? " Nobody observed the events Greenware made." : ""} Greenware counted this itself; where the report below says otherwise, this is right.`,
    ...(only.length ? [`Proven only on events Greenware made: ${only.map((a) => a.id).join(", ")}.`] : []),
    ...(note ? [note] : []),
  ].join("\n\n");
}

const REPORT_OPEN = "<!-- greenware:evidence -->";
const REPORT_CLOSE = "<!-- /greenware:evidence -->";
const REPORT = /\n*<!-- greenware:evidence -->[\s\S]*?<!-- \/greenware:evidence -->\n*/g;
const block = (heading: string, body: string) => `${REPORT_OPEN}\n## ${heading}\n\n${body}\n${REPORT_CLOSE}`;

/** Put what the evidence was at the top of Verify's report, under its title, whatever the agent wrote. */
export function noteEvidence(f: Factory, play: PlayState, rows: ReadonlyMap<string, string>): void {
  const file = join(playDir(f, play), "verification.md");
  if (play.deliverable !== "workflow" || !existsSync(file)) return;
  const report = readFileSync(file, "utf8").replace(REPORT, "\n\n");
  const title = /^#\s[^\n]*\n/.exec(report)?.[0] ?? "";
  writeAtomic(file, `${title}\n${block("What was tested", evidenceSection(f, play, rows))}\n\n${report.slice(title.length).replace(/^\n+/, "")}`);
}

/** Keep a published play's ops.md saying what was proven only on events nobody observed, and what wasn't tested at all. */
export function noteMadeInOps(f: Factory, play: PlayState): void {
  const file = join(playDir(f, play), "ops.md");
  if (play.deliverable !== "workflow" || !existsSync(file)) return;
  const only = onlyOnMade(f, play);
  const rec = loadMadeEvents(f, play);
  const none = rec?.source === "none" && rec.workflowId === snapshotOf(f, play)?.workflowId ? madeEventsNote(f, play) : null;
  const was = readFileSync(file, "utf8");
  const rest = `${was.replace(REPORT, "\n").trimEnd()}\n`;
  if (!only.length && !none) return void (was.includes(REPORT_OPEN) && writeAtomic(file, rest));
  const body = [
    ...(only.length ? [`These passed only on signal events Greenware made. No real event has shown them yet, so check the first real runs against them:\n\n${only.map((a) => `- ${a.id}: ${a.statement}`).join("\n")}`] : []),
    ...(none ? [none] : []),
  ].join("\n\n");
  writeAtomic(file, `${rest}\n${block("Not yet seen on a real event", body)}\n`);
}

const unquoted = (why: string) => why.replace(/"[^"]*"/g, '""');
/** The command that declares what stood in the way. A step's or a column's own name stands in quotes and is never read as one. */
const declareCommand = (why: string) => /gw client read-only [\w-]+ [\w-]+(?: --play [\w-]+)?/.exec(unquoted(why))?.[0];
/** How to have Greenware test what it couldn't, for the person at Gate B. */
export const testableCommand = (ref: string, why = "") => declareCommand(why) ? `only if it changes nothing: ${declareCommand(why)} && gw reject ${ref} --gate B --to verify --comment "test it now"` : unquoted(why).includes(NO_ANSWER) ? `gw reject ${ref} --gate B --to verify --comment "test it now"` : why.includes(FULL) ? `gw test-data ${ref} delete --rows <ids> --confirm && gw reject ${ref} --gate B --to verify --comment "test on new events"` : `gw reject ${ref} --gate B --to build --comment "In the tested draft, put every write behind a rules route on run_mode = live, with run_mode fixed at test in a merge step"`;

/** What Verify is told about the events: which row is on which branch, and what they may and may not prove. */
export function madeEventsPrompt(f: Factory, play: PlayState): string {
  const rec = loadMadeEvents(f, play);
  const made = [...madeEventRows(f, play)];
  if (rec?.source === "none" && rec.workflowId === snapshotOf(f, play)?.workflowId) {
    return `\n\n## No signal events to test on\n\nThe draft listens to a signal, and Greenware made no event for it. ${rec.why}.\n
- Mark each assertion that needs a signal event \`unverified\`, with this as its evidence: "${rec.why}, so no made-up event was run". That is a finished Verify: the play goes on to Gate B, which tells the person.
- Assertions that a node test, a code test or a graph check proves go on as usual. Don't test a step that writes.
- Add no rows to this trigger, run none that Greenware or an agent added, and ask nobody for events. clayx refuses a run that would save or send one.
- Tell Build in your fix list only if the plan asked for a write that is held off in tests.\n`;
  }
  if (!rec || !made.length) return "";
  const by = new Map<string, string[]>();
  for (const [id, e] of made) by.set(e.branch, [...(by.get(e.branch) ?? []), id]);
  const what = rec.source === "records" ? "events Greenware made from real records" : "events Greenware made up from the plan's sample shape";
  return `\n\n## Signal events Greenware made\n\nThe draft listens to a signal, so Greenware added its test rows. They are ${what}: nobody observed them.${rec.why ? ` (${rec.why}.)` : ""}\n\n${[...by].map(([b, ids]) => `- ${b}: ${ids.join(", ")}`).join("\n")}\n
- Run them, at least one from each line. Greenware read the draft first. Every step on their way that sends, writes outside Clay or saves a new record is held off, and so is every one it couldn't rule that out for, so the whole path may run.${rec.source === "sample" ? " A step that updates an Audiences record may still run: these events name no real one." : ""} \`test-data list\` shows them as \`manual\`.
- Unlike other made-up rows, they can support a \`passed\` verdict, with the usual number of distinct rows. They are not real records: leave them out of \`realRecordsTested\`.
- The events are not true. clayx refuses a run or a step test that could send one, or save it to a real record: when it does, mark what it would show \`unverified\` with the reason it gives, and go on.
- Write "${what}", never "real events". Don't copy a name or an email from a row into any file.
- Add no rows to this trigger, and ask nobody for events.\n`;
}
