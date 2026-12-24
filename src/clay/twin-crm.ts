import { deals, OWNER_ID, RECORDS } from "./twin-records.ts";
import { isObject, simulatedId } from "./twin-simulate.ts";

/**
 * The simulated Salesforce, HubSpot and Slack behind the recorded handoff actions
 * (fixtures/twin/recorded-handoff-actions.json). A lookup answers from the few records below; a write changes nothing.
 *
 * Recorded: each action's inputs and, where Clay declares them, its outputs; that a lookup which found nothing answers
 * `result: null` (`workflows actions test --help`: "null when it found nothing"); that a field of a dynamic container
 * is bound as `<container>|<field>` and a bare name drops the value at run time (`actions dynamic-fields --help`).
 * Not recorded: the output of an action that declares none, and what Salesforce, HubSpot and Slack refuse. Each answer
 * that rests on one says so in `assumed`, which the step's output shows as `simulatorAssumption`.
 */

type Value = string | number | boolean | null;
type Row = Record<string, Value>;
type Inputs = Record<string, unknown>;
export interface Answer {
  /** What the action returned; null when a lookup found nothing. */
  result?: unknown;
  error?: string;
  note: string;
  assumed?: string;
}

const id = (prefix: string, n: number) => `${prefix}SIM${String(n).padStart(9, "0")}AAA`;
/** The rep who owns accounts and is active, and one who has left but still owns an account. */
const REP = { Id: OWNER_ID, FirstName: "Riley", LastName: "Novak", Name: "Riley Novak", Email: "riley.novak@demo.example", IsActive: true };
const LEFT = { Id: id("005", 2), FirstName: "Sam", LastName: "Idris", Name: "Sam Idris", Email: "sam.idris@demo.example", IsActive: false };
const NORTHWIND = id("001", 1);
const GLOBEX = id("001", 2);
const LARKSPUR = id("001", 3);

/**
 * Initech has no account. Fernwood has no account but an open lead, and Larkspur an open task, so a duplicate check has
 * something to find. Websites carry `https://www.`, as CRM websites often do: an exact match on a bare domain finds none.
 */
const TABLES: Record<string, () => Row[]> = {
  User: () => [REP, LEFT],
  Account: () => [
    { Id: NORTHWIND, Name: "Northwind", Website: "https://www.northwind.example", OwnerId: REP.Id },
    { Id: GLOBEX, Name: "Globex", Website: "https://www.globex.example", OwnerId: LEFT.Id },
    { Id: LARKSPUR, Name: "Larkspur Supply", Website: "https://www.larkspur.example", OwnerId: REP.Id },
  ],
  Contact: () => RECORDS.people.filter((p) => p.fields.company_domain !== "initech.example").map((p, i) => ({
    Id: id("003", i + 1), FirstName: p.fields.first_name!, LastName: p.fields.last_name!, Name: `${p.fields.first_name} ${p.fields.last_name}`, Email: p.fields.email!, Title: p.fields.job_title!,
    AccountId: p.fields.company_domain === "northwind.example" ? NORTHWIND : GLOBEX, OwnerId: p.fields.company_domain === "northwind.example" ? REP.Id : LEFT.Id,
  })),
  Lead: () => [{ Id: id("00Q", 1), FirstName: null, LastName: "Unknown", Name: "Unknown", Company: "Fernwood Capital Tools", Website: "https://www.fernwood.example", Email: null, Status: "Open", IsConverted: false, OwnerId: REP.Id }],
  Task: () => [{ Id: id("00T", 1), Subject: "Lookalike review: larkspur.example", Status: "Not Started", Priority: "Normal", IsClosed: false, WhatId: LARKSPUR, WhoId: null, OwnerId: REP.Id }],
  Opportunity: () => deals().map((d) => ({
    Id: id("006", d.id), Name: `${d.companyId === 101 ? "Northwind" : "Globex"} ${d.id}`, AccountId: d.companyId === 101 ? NORTHWIND : GLOBEX, OwnerId: d.fields.owner_id!, StageName: d.fields.stage!,
    IsClosed: d.fields.is_closed!, IsWon: d.fields.is_won!, Amount: d.fields.amount!, CloseDate: d.fields.close_date!,
  })),
};
/** The relationships a SOQL query may follow, by the field that holds the related record's Id. */
const RELATED: Record<string, { by: string; object: string }> = { owner: { by: "OwnerId", object: "User" }, account: { by: "AccountId", object: "Account" } };

class Refused extends Error {}
const notSimulated = (what: string) => new Refused(`Simulated Clay does not model ${what}. That says nothing about real Clay: check it in the client's workspace`);

const blank = (v: unknown) => v === undefined || v === null || (typeof v === "string" && !v.trim());
const lower = (v: unknown) => String(v ?? "").toLowerCase();
const named = <T>(all: Record<string, T>, name: string): string | undefined => Object.keys(all).find((k) => k.toLowerCase() === name.toLowerCase());
const RECORD_ID = /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/;
const isIdField = (field: string) => /^(?:Id|\w+Id)$/.test(field);
/** A Salesforce Id is 15 characters, or the same 15 and a 3-character checksum. */
const sameId = (a: unknown, b: unknown) => !blank(a) && !blank(b) && String(a).slice(0, 15) === String(b).slice(0, 15);
function assertId(value: unknown, field: string): void {
  if (!RECORD_ID.test(String(value ?? ""))) throw new Refused(`${field} ${JSON.stringify(value ?? null)} is not a Salesforce record Id. Salesforce refuses a query or a write with a malformed Id, a blank one included`);
}

function table(name: string): { object: string; rows: Row[]; fields: Record<string, true> } {
  const object = named(TABLES, name);
  if (!object) throw notSimulated(`the Salesforce object ${JSON.stringify(name)} (it holds ${Object.keys(TABLES).join(", ")})`);
  const rows = TABLES[object]!();
  return { object, rows, fields: Object.fromEntries(Object.keys(rows[0]!).map((k) => [k, true])) };
}
function fieldOf(t: ReturnType<typeof table>, name: string): string {
  const field = named(t.fields, name);
  if (!field) throw notSimulated(`the field ${name} on ${t.object} (it holds ${Object.keys(t.fields).join(", ")})`);
  return field;
}

/** Reads `Field` or `Owner.Field` from a row of a table, checking both names first. */
function reader(t: ReturnType<typeof table>, name: string): { path: string[]; get: (row: Row) => Value } {
  const [head, ...rest] = name.split(".");
  if (!rest.length) {
    const field = fieldOf(t, head!);
    return { path: [field], get: (row) => row[field] ?? null };
  }
  const relation = RELATED[lower(head)];
  if (!relation || rest.length > 1 || !named(t.fields, relation.by)) throw notSimulated(`${name} on ${t.object} (it follows Owner.<field> and Account.<field>)`);
  const other = table(relation.object);
  const field = fieldOf(other, rest[0]!);
  return { path: [relation.object === "User" ? "Owner" : "Account", field], get: (row) => other.rows.find((r) => sameId(r.Id, row[relation.by]))?.[field] ?? null };
}

const WORDS = /\s*(?:('(?:[^'\\]|\\.)*')|(-?\d+(?:\.\d+)?)(?![\w-])|(!=|<>|<=|>=|=|<|>|\(|\)|,)|([A-Za-z_][\w.]*))/y;
type Word = { text: string; string?: string; number?: number };
function words(soql: string): Word[] {
  const out: Word[] = [];
  for (let at = 0; soql.slice(at).trim(); at = WORDS.lastIndex) {
    WORDS.lastIndex = at;
    const m = WORDS.exec(soql);
    if (!m) throw new Refused(`the SOQL query can't be read near ${JSON.stringify(soql.slice(at).trim().slice(0, 30))}: is an apostrophe in a value missing its backslash (O\\'Brien), or a string not closed?`);
    out.push({ text: m[0].trim(), ...(m[1] === undefined ? {} : { string: m[1].slice(1, -1).replace(/\\(.)/g, "$1") }), ...(m[2] === undefined ? {} : { number: Number(m[2]) }) });
  }
  return out;
}

/**
 * The SOQL a routing play needs: `SELECT fields FROM object [WHERE a = 'x' AND …] [LIMIT n]`, with =, !=, LIKE and IN
 * against text, numbers, booleans and null, and Owner.<field> and Account.<field>. Anything else is refused by name.
 */
function soql(query: string): Record<string, unknown>[] {
  const all = words(query);
  let at = 0;
  const is = (word: string) => all[at]?.string === undefined && lower(all[at]?.text) === word;
  const expect = (word: string) => {
    if (!is(word)) throw notSimulated(`this SOQL: it expects ${word.toUpperCase()} ${all[at] ? `where the query has ${JSON.stringify(all[at]!.text)}` : "before the end of the query"}. It answers SELECT fields FROM object WHERE field = value AND … LIMIT n, with =, !=, LIKE and IN`);
    at++;
  };
  const list = <T>(read: () => T): T[] => {
    const items = [read()];
    while (is(",")) {
      at++;
      items.push(read());
    }
    return items;
  };
  const next = () => all[at++]?.text ?? "";
  expect("select");
  const names = list(next);
  if (is("(")) throw notSimulated(`${names.at(-1)}(…) in a SOQL query`);
  expect("from");
  const t = table(next());
  const columns = names.map((n) => reader(t, n));
  const literal = (field: string): Value => {
    const w = all[at++];
    const value = w?.string ?? w?.number ?? { true: true, false: false, null: null }[lower(w?.text)];
    if (value === undefined) throw notSimulated(`the value ${JSON.stringify(w?.text ?? "")} in a SOQL query (dates, bind variables and subqueries are left out)`);
    if (isIdField(field) && value !== null) assertId(value, field);
    return value;
  };
  const tests: ((row: Row) => boolean)[] = [];
  if (is("where")) {
    do {
      at++;
      const name = next();
      const { path, get } = reader(t, name);
      const field = path.at(-1)!;
      const equal = (a: Value, b: Value) => (isIdField(field) && b !== null ? sameId(a, b) : typeof a === "string" && typeof b === "string" ? lower(a) === lower(b) : a === b);
      const typed = (v: Value) => {
        const held = t.rows.map(get).find((x) => x !== null);
        if (v !== null && held !== undefined && typeof held !== typeof v) throw new Refused(`${name} holds a ${typeof held}, and the SOQL query compares it with ${JSON.stringify(v)}: Salesforce refuses that`);
        return v;
      };
      const op = lower(next());
      if (op === "=" || op === "!=" || op === "<>") {
        const v = typed(literal(field));
        tests.push((row) => equal(get(row), v) === (op === "="));
      } else if (op === "like") {
        const v = literal("");
        if (typeof v !== "string") throw new Refused("LIKE in a SOQL query needs quoted text");
        if (!v.replace(/[%_]/g, "").trim()) throw new Refused(`the SOQL query asks for ${name} LIKE '${v}', which matches every record: the value it was built from is empty`);
        const pattern = new RegExp(`^${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/%/g, "[\\s\\S]*").replace(/_/g, "[\\s\\S]")}$`, "i");
        tests.push((row) => pattern.test(String(get(row) ?? "")));
      } else if (op === "in") {
        expect("(");
        const values = list(() => typed(literal(field)));
        expect(")");
        tests.push((row) => values.some((v) => equal(get(row), v)));
      } else throw notSimulated(`the SOQL operator ${op.toUpperCase()}`);
    } while (is("and"));
  }
  let limit = Infinity;
  if (is("limit")) {
    at++;
    limit = all[at++]?.number ?? Number.NaN;
    if (!Number.isInteger(limit) || limit < 0) throw new Refused("LIMIT in a SOQL query needs a whole number");
  }
  if (at < all.length) throw notSimulated(`${JSON.stringify(all[at]!.text)} in a SOQL query. It answers SELECT fields FROM object WHERE field = value AND … LIMIT n, with =, !=, LIKE and IN`);
  return t.rows.filter((row) => tests.every((test) => test(row))).slice(0, limit).map((row) => {
    const out: Record<string, unknown> = {};
    for (const { path, get } of columns) {
      if (path.length === 1) out[path[0]!] = get(row);
      else out[path[0]!] = { ...(isObject(out[path[0]!]) ? (out[path[0]!] as object) : {}), [path[1]!]: get(row) };
    }
    return out;
  });
}

/** The values bound to a dynamic container, `dynamicFields|Email` as Email. */
const fieldsOf = (inputs: Inputs, container: string): [string, unknown][] =>
  Object.entries(inputs).filter(([k]) => k.startsWith(`${container}|`)).map(([k, v]) => [k.slice(container.length + 1), v]);
/** Every field a lookup searches by must hold a value: a blank one could match every record. */
function searchBy(inputs: Inputs, container: string): [string, unknown][] {
  const all = fieldsOf(inputs, container);
  const empty = all.filter(([, v]) => blank(v)).map(([k]) => `${container}|${k}`);
  if (!all.length) throw new Refused(`the lookup has no field to search by: bind one as ${container}|<field>`);
  if (empty.length) throw new Refused(`${empty.join(", ")} is empty, and what Clay does with an empty search value is not recorded, so simulated Clay stops here. Check for the value before the lookup`);
  return all;
}

const SHAPE = "Clay declares no output for this action, so this shape is the simulator's own. Read the real paths from `runs steps` of a test in the client's workspace";
const READ = "read from simulated Salesforce";
const found = (rows: unknown[], note: string): Answer =>
  rows.length ? { result: { records: rows, totalSize: rows.length }, note: `${note}: ${rows.length} found`, assumed: SHAPE } : { result: null, note: `${note}: nothing found` };

const PREFIX: Record<string, string> = { Account: "001", Contact: "003", User: "005", Opportunity: "006", Lead: "00Q", Task: "00T" };
const NOTHING_SENT = "simulated: nothing was sent or changed";

function salesforceWrite(actionKey: string, inputs: Inputs): Answer {
  const type = String(inputs.object_type);
  const object = named(PREFIX, type) ?? type;
  const fields = Object.fromEntries(fieldsOf(inputs, "object_fields"));
  if (Object.values(fields).every(blank)) throw new Refused("the write has no value in any object_fields|<field>, so it would save an empty record");
  if (actionKey === "update-object") assertId(inputs.recordId, "recordId");
  for (const [name, value] of Object.entries(fields)) if (/^(?:OwnerId|AccountId|WhatId|WhoId)$/.test(name) && !blank(value)) assertId(value, name);
  if (LEFT.Id === fields.OwnerId || sameId(fields.OwnerId, LEFT.Id)) throw new Refused(`OwnerId is ${LEFT.Name}, who is not active: Salesforce refuses to give a record to an inactive user. Look up the owner's IsActive first`);
  if (object === "Task" && String(fields.WhoId ?? "").startsWith("00Q") && !blank(fields.WhatId)) throw new Refused("the task names a lead in WhoId and a record in WhatId: Salesforce takes no WhatId on a lead's task");
  const recordId = actionKey === "update-object" ? String(inputs.recordId) : `${PREFIX[object] ?? "a00"}NEW${simulatedId("", [object, fields]).slice(-9)}AAA`;
  const notes = [NOTHING_SENT, ...(actionKey !== "update-object" && ["Task", "Lead", "Account", "Contact"].includes(object) && blank(fields.OwnerId) ? ["no OwnerId: Salesforce gives the record to whoever connected it to Clay"] : [])];
  return { result: { id: recordId, success: true, ...(actionKey === "upsert-object" ? { created: true } : {}) }, note: notes.join("; "), assumed: SHAPE };
}

/** HubSpot's number for an object type; the names Clay's own list gives them are not recorded. */
const HUBSPOT_COMPANY = /^(?:0-2|compan(?:y|ies))$/i;
const HUBSPOT_OWNERS = [
  { id: "9001", email: REP.Email, firstName: REP.FirstName, lastName: REP.LastName, userId: 9001, archived: false },
  { id: "9002", email: LEFT.Email, firstName: LEFT.FirstName, lastName: LEFT.LastName, userId: 9002, archived: true },
];
const HUBSPOT_COMPANIES = [
  { id: "8001", properties: { name: "Northwind", domain: "northwind.example", hubspot_owner_id: "9001" } },
  { id: "8002", properties: { name: "Globex", domain: "globex.example", hubspot_owner_id: "9002" } },
  { id: "8003", properties: { name: "Larkspur Supply", domain: "larkspur.example", hubspot_owner_id: null } },
];

function hubspotLookup(inputs: Inputs): Answer {
  if (!HUBSPOT_COMPANY.test(String(inputs.objectTypeId))) throw notSimulated(`the HubSpot object type ${JSON.stringify(inputs.objectTypeId)} (it holds companies, 0-2)`);
  const known = HUBSPOT_COMPANIES[0]!.properties;
  const wanted = searchBy(inputs, "fields").map(([name, value]) => {
    if (!Object.hasOwn(known, name)) throw notSimulated(`the HubSpot company property ${name} (it holds ${Object.keys(known).join(", ")})`);
    return [name as keyof typeof known, lower(value).trim()] as const;
  });
  // Recorded: the domain filter is reduced to the root domain unless includeSubdomains is on.
  const matches = (name: string, held: unknown, value: string) => lower(held) === value || (name === "domain" && inputs.includeSubdomains !== true && value.endsWith(`.${lower(held)}`));
  const limit = blank(inputs.limit) ? 10 : Number(inputs.limit);
  const hits = HUBSPOT_COMPANIES.filter((c) => wanted.every(([k, v]) => matches(k, c.properties[k], v))).slice(0, limit)
    .map((c) => ({ ...c, properties: inputs.removeBlankValues === false ? c.properties : Object.fromEntries(Object.entries(c.properties).filter(([, v]) => !blank(v))) }));
  const note = "read from simulated HubSpot";
  return hits.length ? { result: { results: hits, total: hits.length }, note: `${note}: ${hits.length} found`, assumed: SHAPE } : { result: null, note: `${note}: nothing found` };
}

function hubspotOwner(inputs: Inputs): Answer {
  if (blank(inputs.ownerId) && blank(inputs.email)) throw new Refused("the lookup has neither an ownerId nor an email. Check for the value before the lookup");
  // Recorded: with both, the email is checked against the owner found by id. ASSUMED: one that doesn't match finds nothing.
  const owner = HUBSPOT_OWNERS.find((o) => (blank(inputs.ownerId) || o.id === String(inputs.ownerId)) && (blank(inputs.email) || lower(o.email) === lower(inputs.email).trim()));
  return owner ? { result: owner, note: "read from simulated HubSpot: 1 found", assumed: SHAPE } : { result: null, note: "read from simulated HubSpot: nothing found" };
}

/** Slack's declared output, for the fields a play reads; the others Clay declares are left out. */
const slackUser = (slackId: string, who: typeof REP, deleted: boolean) => ({
  id: slackId, team_id: "T0SIM", name: who.FirstName.toLowerCase(), deleted, real_name: who.Name, is_bot: false,
  profile: { email: who.Email, real_name: who.Name, first_name: who.FirstName, last_name: who.LastName, display_name: who.FirstName },
});
const SLACK_USERS = [slackUser("U0SIMRILEY", REP, false), slackUser("U0SIMSAM", LEFT, true)];
const TS = "1700000000.000100";

function slackSend(actionKey: string, inputs: Inputs): Answer {
  if (blank(inputs.summary) && (!isObject(inputs.formData) || !Object.keys(inputs.formData).length)) throw new Refused("the message has neither a summary nor formData, so there is nothing to send");
  const text = String(inputs.summary ?? "");
  if (actionKey === "send-message-to-channel-botname") return { result: { wasSent: true, channel: String(inputs.targetSlackChannel), message_ts: TS, thread_ts: null, request_ts: TS, message_text: text }, note: NOTHING_SENT };
  const to = lower(inputs.recipient).trim();
  const user = SLACK_USERS.find((u) => lower(u.id) === to || lower(u.profile.email) === to);
  if (user?.deleted) throw new Refused(`${user.real_name} is deactivated in simulated Slack, and Slack sends no message to a deactivated user. Look the person up first`);
  return {
    result: { wasSent: true, slack_user_id: user?.id ?? "U0SIMOTHER", channel: "D0SIM", ts: TS, message: { ts: TS, thread_ts: null, text } },
    note: user ? NOTHING_SENT : `${NOTHING_SENT}; ${JSON.stringify(inputs.recipient)} is not in simulated Slack, so whether they can get it is not shown here`,
  };
}

/** The answer of a recorded handoff action, or undefined for one this file has no records for. */
export function handoffAnswer(actionKey: string, inputs: Inputs): Answer | undefined {
  try {
    switch (actionKey) {
      case "salesforce-lookup-via-soql": return found(soql(String(inputs.soql_query)), READ);
      case "salesforce-lookup-record-v2": {
        const t = table(String(inputs.object_type));
        const exact = inputs.exact_match === true;
        const wanted = searchBy(inputs, "dynamicFields").map(([name, value]) => [fieldOf(t, name), lower(value).trim()] as const);
        // Recorded: a contains search in every field given, unless exact_match is on.
        return found(t.rows.filter((row) => wanted.every(([k, v]) => (isIdField(k) ? sameId(row[k], v) || lower(row[k]) === v : exact ? lower(row[k]) === v : lower(row[k]).includes(v)))), `${READ} (${exact ? "exact" : "contains"} match)`);
      }
      case "salesforce-lookup-by-id": {
        const t = table(String(inputs.object_type));
        // The name of the field that takes the Id comes from the connected account and is not recorded, so any name will do.
        const ids = fieldsOf(inputs, "dynamicFields").map(([, v]) => v).filter((v) => typeof v === "string" && RECORD_ID.test(v));
        if (ids.length !== 1) throw new Refused("the lookup needs one Salesforce record Id, bound as dynamicFields|<field>");
        const row = t.rows.find((r) => sameId(r.Id, ids[0]));
        return row ? { result: row, note: `${READ}: 1 found`, assumed: `${SHAPE}. The name of the Id field under dynamicFields is not recorded either` } : { result: null, note: `${READ}: nothing found` };
      }
      case "create-object": case "update-object": case "upsert-object": return salesforceWrite(actionKey, inputs);
      case "hubspot-lookup-object": return hubspotLookup(inputs);
      case "hubspot-find-owner": return hubspotOwner(inputs);
      case "hubspot-create-object": return { result: { id: simulatedId("hubspot", inputs) }, note: NOTHING_SENT, assumed: SHAPE };
      case "slack-lookup-user-by-email": {
        const user = SLACK_USERS.find((u) => lower(u.profile.email) === lower(inputs.email).trim());
        return { result: user ?? null, note: `read from simulated Slack: ${user ? "1 found" : "nothing found"}` };
      }
      case "slack-send-message-to-dm": case "send-message-to-channel-botname": return slackSend(actionKey, inputs);
      case "smartlead-lookup-lead-status": return { result: null, note: "simulated Smartlead campaigns hold no lead: nothing found" };
      case "hubspot-create-association": case "google-sheets-add-row-v2": case "add-lead-to-campaign": return { result: {}, note: NOTHING_SENT, assumed: SHAPE };
    }
    return undefined;
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    return { error: e.message, note: "simulated Clay stopped this step; Clay's own wording is not recorded" };
  }
}
