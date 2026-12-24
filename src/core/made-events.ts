import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type ClayCallResult, clayx, throwIfClayUnavailable } from "../clay/clayx.ts";
import { SIGNAL_EVENT_TRIGGER, signalEventCommand } from "../clay/triggers.ts";
import { signalCreateArgs } from "./engine-signals.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { nowIso, sha256, writeJson } from "./fsutil.ts";
import { canonical, signRecord, verifyRecord } from "./integrity.ts";
import { signalEventRowIds } from "./ledger.ts";
import { oneLineOf, rawPrereqs } from "./open-settings.ts";
import { appendEvent, playDir, refString } from "./play.ts";
import type { PlayState } from "./schemas.ts";
import { loadPrereqs, loadSetup } from "./setup.ts";
import { snapshotOf } from "./snapshot.ts";
import { standardsIn } from "./standards.ts";
import { type TestCase, testCases } from "./test-rows.ts";
import { needsSignalEvents, readTriggerType } from "./verify-evidence.ts";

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

export const MADE_EVENTS_FILE = "made-events.json";
/** How a play that couldn't get its events starts its status message. */
export const MADE_EVENTS_STOP = "Verify couldn't add its test events: ";
/** Clay's cap on one trigger's test dataset. */
const MAX_ROWS = 50;
const MAX_BYTES = 100_000;

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" || typeof v === "number" ? String(v).trim() : "");

const MadeEvents = z.object({
  at: z.string(),
  workflowId: z.string(),
  /** `records`: made from records of the watched audience. `sample`: that audience gave none, for the reason in `why`. */
  source: z.enum(["records", "sample"]),
  why: z.string().optional(),
  /** What the events were made for: the plan's cases and the parts of an event the build reads. Another key means make them again. */
  key: z.string(),
  events: z.array(z.object({ triggerId: z.string(), branch: z.string(), recordId: z.number().nullable(), label: z.string(), digest: z.string(), rowId: z.string().nullable() })),
});
export type MadeEvents = z.infer<typeof MadeEvents>;

/** The engine's record of the events it made, or null: one that is missing, edited or unsigned counts for nothing. */
export function loadMadeEvents(f: Factory, play: PlayState): MadeEvents | null {
  const p = join(playDir(f, play), MADE_EVENTS_FILE);
  if (!existsSync(p)) return null;
  try {
    const raw: unknown = JSON.parse(readFileSync(p, "utf8"));
    if (!isRecord(raw) || !verifyRecord(f.root, raw)) return null;
    const parsed = MadeEvents.safeParse(raw);
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

const save = (f: Factory, play: PlayState, rec: MadeEvents) => writeJson(join(playDir(f, play), MADE_EVENTS_FILE), signRecord(f.root, rec));

/** The test rows that are events Greenware made, by row id. */
export function madeEventRows(f: Factory, play: PlayState): Map<string, MadeEvents["events"][number]> {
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
  if (r.id === null) return { branch, recordId: null, inputs: { fields: Object.keys(given).length ? given : fieldsOf(r), signal } };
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
 * when that would pass `room`, never fewer branches while there is room for one of each.
 */
export function buildEvents(o: { type: string; records: WatchedRecord[]; cases: TestCase[]; need: number; room: number; paths: readonly string[]; topic: string; today: Date }): Made[] {
  const records = o.records.length ? o.records : [{ id: null, fields: { first_name: "Test", last_name: "Contact", email: "test.contact@sample.example", company_name: "Sample Company", domain: "sample.example", job_title: "VP Finance" } }];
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
  const graph = read(["workflows", "graph", "get", workflowId, "--mode", "full"]);
  const summary = isRecord(graph.summary) ? graph.summary : {};
  const triggers = (Array.isArray(summary.triggers) ? summary.triggers.filter(isRecord) : []).flatMap((t) => {
    const id = text(t.id);
    return id && (text(t.triggerType) || readTriggerType(f, play, id)) === SIGNAL_EVENT_TRIGGER ? [id] : [];
  });
  if (!triggers.length) return null;
  const rowsOf = (trigger: string) => {
    const data = read(["workflows", "test-data", "list", workflowId, "--trigger", trigger]).data;
    return Array.isArray(data) ? data.filter(isRecord) : [];
  };
  const datasets = new Map(triggers.map((id) => [id, rowsOf(id)]));
  const need = f.config.minRealRowsPerAssertion;
  const supplied = signalEventRowIds(f, play.client, refString(play), f.config.clay);
  const theirs = [...datasets.values()].flat().filter((r) => supplied.has(text(r.id))).length;
  const before = loadMadeEvents(f, play);
  if (theirs >= need) {
    // The person's own events win: nothing Greenware made before may support a verdict of this run.
    if (before?.events.length) save(f, play, { ...before, events: [] });
    return null;
  }
  const cases = testCases(rawPrereqs(playDir(f, play)));
  const signals = loadPrereqs(playDir(f, play))?.signals ?? [];
  const details = new Map(triggers.map((id) => [id, read(["workflows", "triggers", "get", id])]));
  const paths = new Map(triggers.map((id) => [id, signalPaths(graph, details.get(id)!)]));
  const key = digestOf({ cases, signals, need: need - theirs, paths: triggers.map((id) => [id, [...paths.get(id)!].sort()]) });
  // Events a run already made, or may have made before Clay's answer was lost, are found again, never made twice. They
  // also stay when the dataset has no room for new ones: older events are better than a stop.
  if (before?.workflowId === workflowId && before.events.length) {
    const found = matchRows(before, datasets);
    const kept = found.events.filter((e) => e.rowId);
    const full = triggers.some((id) => MAX_ROWS - datasets.get(id)!.length < Math.max(3, cases.length + 1));
    if (kept.length && ((before.key === key && kept.length === found.events.length) || full)) return save(f, play, { ...found, events: kept }), null;
  }

  const watched = watchedRecords(f, play, call, need);
  const setup = loadSetup(f, play);
  const names = (loadPrereqs(playDir(f, play))?.triggers ?? []).filter((t) => t.type === SIGNAL_EVENT_TRIGGER).map((t) => t.name);
  const tag = randomUUID().slice(0, 6);
  const fresh: { triggerId: string; made: Made; label: string }[] = [];
  for (const [i, triggerId] of triggers.entries()) {
    const trigger = details.get(triggerId)!;
    const signal = signals.find((s) => setup?.external.some((x) => x.key === s.key && x.value && x.value === trigger.signalId)) ?? signals[i] ?? signals[0];
    const topics = signal?.input.topics;
    const made = buildEvents({
      type: signal?.type ?? guessType(rawPrereqs(playDir(f, play)), cases),
      records: watched.records,
      cases: cases.filter((c) => !c.trigger || c.trigger === names[i]),
      need: need - theirs,
      room: MAX_ROWS - datasets.get(triggerId)!.length,
      paths: paths.get(triggerId)!,
      topic: Array.isArray(topics) && text(topics[0]) ? text(topics[0]) : "Fundraising",
      today: new Date(),
    });
    for (const [n, m] of made.entries()) fresh.push({ triggerId, made: m, label: `Greenware made ${tag}-${n + 1}: ${m.branch}` });
  }
  const rec: MadeEvents = {
    at: nowIso(), workflowId, key, source: watched.records.length ? "records" : "sample", ...(watched.why ? { why: watched.why } : {}),
    events: fresh.map((x) => ({ triggerId: x.triggerId, branch: x.made.branch, recordId: x.made.recordId, label: x.label, digest: digestOf(x.made.inputs), rowId: null })),
  };
  save(f, play, rec); // before the add, so one whose answer is lost is recognised on the retry
  for (const triggerId of triggers) {
    const rows = fresh.filter((x) => x.triggerId === triggerId).map((x) => ({ inputs: x.made.inputs, label: x.label }));
    if (!rows.length) return `${MADE_EVENTS_STOP}the draft's test data is full (${MAX_ROWS} rows). Remove some with gw test-data ${refString(play)} delete --rows <ids> --confirm, then gw retry ${refString(play)}`;
    for (const batch of batches(rows)) {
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

const digestOf = (inputs: unknown) => sha256([canonical(inputs ?? null)]);

function matchRows(rec: MadeEvents, datasets: ReadonlyMap<string, Raw[]>): MadeEvents {
  const taken = new Set<string>();
  return {
    ...rec,
    events: rec.events.map((e) => {
      const free = (datasets.get(e.triggerId) ?? []).filter((r) => !taken.has(text(r.id)));
      const row = free.find((r) => r.label === e.label) ?? free.find((r) => digestOf(r.inputs) === e.digest);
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

/** The records of the audience the signal watches: golden records first, then the first ones Clay lists. */
function watchedRecords(f: Factory, play: PlayState, call: (args: string[]) => ClayCallResult, need: number): { records: WatchedRecord[]; why?: string } {
  const dir = playDir(f, play);
  const setup = loadSetup(f, play);
  const prereqs = loadPrereqs(dir);
  const signal = prereqs?.signals[0];
  const created = signal && setup ? signalCreateArgs(signal, setup) : null;
  const input = Array.isArray(created) ? (JSON.parse(created[created.indexOf("--input") + 1]!) as { segmentIds?: unknown }) : null;
  const source = prereqs?.audiences.find((a) => a.role === "source");
  const audience = (Array.isArray(input?.segmentIds) ? text(input.segmentIds[0]) : "") || (source && setup ? setup.audiences[`${source.entityType}:${source.name}`] ?? setup.audiences[source.name] ?? "" : "") || setup?.existingAudiences[0] || "";
  if (!audience) return { records: [], why: "the plan names no audience the signal watches" };
  const listed = call(["audiences", "get", audience]);
  const kind = isRecord(listed.json) ? text(listed.json.entityType) : "";
  const entity = kind === "people" || kind === "CONTACT" ? "people" : kind === "companies" || kind === "ACCOUNT" ? "companies" : signal?.input.entityType === "CONTACT" ? "people" : "companies";
  const found = call(["audiences", "records", "search-ids", "--entity-type", entity, "--audience-id", audience, "--limit", String(Math.max(need, 10))]);
  // Exit 80: simulated Clay can't evaluate this filter. That is a limit of the simulation, not a failed read.
  if (found.exitCode === 80) return { records: [], why: `simulated Clay can't list audience ${audience}` };
  if (found.exitCode !== 0) throw new FactoryError(`${MADE_EVENTS_STOP}the audience the signal watches (${audience}) can't be read (exit ${found.exitCode}). gw retry ${refString(play)} tries again`);
  const golden = new Set(standardsIn(dir).flatMap((s) => s.golden).filter((g) => g.entityType === entity).map((g) => g.recordId));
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

/** The parts of the event the built workflow reads (`$.signal.…`), and the ones the trigger says it gives. */
function signalPaths(graph: Raw, trigger: Raw): string[] {
  const out = new Set<string>();
  const add = (v: string) => {
    const m = /(?:^|\.)signal\.([A-Za-z_][\w]*(?:\.[A-Za-z_][\w]*)*)/.exec(v.replace(/\[\d+\]/g, ""));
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
  const schema = isRecord(trigger.outputSchema) && isRecord(trigger.outputSchema.properties) ? trigger.outputSchema.properties.signal : undefined;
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

/** What Verify is told about the events: which row is on which branch, and what they may and may not prove. */
export function madeEventsPrompt(f: Factory, play: PlayState): string {
  const rec = loadMadeEvents(f, play);
  const made = [...madeEventRows(f, play)];
  if (!rec || !made.length) return "";
  const by = new Map<string, string[]>();
  for (const [id, e] of made) by.set(e.branch, [...(by.get(e.branch) ?? []), id]);
  const what = rec.source === "records" ? "events Greenware made from real records" : "events Greenware made up from the plan's sample shape";
  return `\n\n## Signal events Greenware made\n\nThe draft listens to a signal, so Greenware added its test rows. They are ${what}: nobody observed them.${rec.why ? ` (${rec.why}.)` : ""}\n\n${[...by].map(([b, ids]) => `- ${b}: ${ids.join(", ")}`).join("\n")}\n
- Run them, at least one from each line. \`test-data list\` shows them as \`manual\`.
- Unlike other made-up rows, they can support a \`passed\` verdict, with the usual number of distinct rows. They are not real records: leave them out of \`realRecordsTested\`.
- The events are not true, and the records are. Before you run a row, read what the draft writes: a step that would save the event's facts (a new employer, a stage) to a record, in Audiences or outside Clay, must be in its test mode. If it isn't, don't run that path: test the step with \`gw clay workflows nodes test <wf> <node> --inputs <file>\` and send the missing test mode back to Build in your fix list.
- Write "${what}", never "real events". Don't copy a name or an email from a row into any file.
- Add no rows to this trigger, and ask nobody for events.\n`;
}
