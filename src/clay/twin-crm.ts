import { crmTables, deals, OWNER_ID, RECORDS } from "./twin-records.ts";
import { isObject, simulatedId } from "./twin-simulate.ts";

/**
 * The simulated Salesforce, HubSpot and Slack behind the recorded handoff actions
 * (fixtures/twin/recorded-handoff-actions.json). A lookup answers from the few records below, or from the
 * tables of a workspace that has its own (crmTables); a write changes nothing.
 *
 * Recorded: each action's inputs and, where Clay declares them, its outputs; that a lookup which found nothing answers
 * `result: null` (`workflows actions test --help`: "null when it found nothing"); that a field of a dynamic container
 * is bound as `<container>|<field>` and a bare name drops the value at run time (`actions dynamic-fields --help`).
 * Not recorded: the output of an action that declares none, and what Salesforce, HubSpot and Slack refuse. Each answer
 * that rests on one says so in `assumed`, which the step's output shows as `simulatorAssumption`; a refusal says so in its note.
 */

type Value = string | number | boolean | null;
type Row = Record<string, Value>;
type Inputs = Record<string, unknown>;
export interface Answer {
  /** What the action returned; null when a lookup found nothing. */
  result?: unknown;
  error?: string;
  /** The other tool turned this one record down, for the person it names. Every other error is a missing input or a step set up wrong. */
  declined?: true;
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

const lead = (n: number, Company: string, site: string, OwnerId: string): Row => ({ Id: id("00Q", n), FirstName: null, LastName: "Unknown", Name: "Unknown", Company, Website: `https://www.${site}.example`, Email: null, Status: "Open", IsConverted: false, OwnerId });
const contact = (n: number, Email: string, AccountId: string | null): Row => ({ Id: id("003", n), FirstName: null, LastName: "Unknown", Name: "Unknown", Email, Title: null, AccountId, OwnerId: REP.Id });
/** More accounts whose website holds "arc.example" than a lookup's LIMIT 50, all listed before the one that is arc.example. */
const CROWD = 60;
const account = (n: number, Name: string, Website: string | null, OwnerId: string | null): Row => ({ Id: id("001", n), Name, Website, OwnerId });

/**
 * What a duplicate or ownership check has to find. Initech has no account. Fernwood has no account but an open lead, and
 * Larkspur an open task. Websites are written as CRMs hold them: an exact match on a bare domain finds none.
 * - A longer domain that contains another: bolt.example finds only Thunderbolt; kite.example finds Redkite first, then itself.
 * - Bakery and Other Association share only an ending, or a site builder, with acme.asso.fr and acme.weebly.com.
 * - Cobalt has no website. Its contact, and the others below, are all that says the CRM knows a company.
 * - Pinecrest has two accounts, Harbor no owner, and arc.example more near matches than a query should trust.
 */
const SMALL: Record<string, () => Row[]> = {
  User: () => [REP, LEFT],
  Account: () => [
    { Id: NORTHWIND, Name: "Northwind", Website: "https://www.northwind.example", OwnerId: REP.Id },
    { Id: GLOBEX, Name: "Globex", Website: "https://www.globex.example", OwnerId: LEFT.Id },
    { Id: LARKSPUR, Name: "Larkspur Supply", Website: "https://www.larkspur.example", OwnerId: REP.Id },
    account(4, "Thunderbolt", "https://www.thunderbolt.example", REP.Id),
    account(5, "Redkite", "https://www.redkite.example", LEFT.Id),
    account(6, "Kite Labs", "http://kite.example/en", REP.Id),
    account(7, "Pinecrest", "https://www.pinecrest.example", REP.Id),
    account(8, "Pinecrest Europe", "eu.pinecrest.example", LEFT.Id),
    account(9, "Harbor Goods", "https://harbor.example", null),
    account(11, "Bakery", "https://bakery.weebly.com", REP.Id),
    account(12, "Other Association", "https://www.other.asso.fr", REP.Id),
    account(13, "Cobalt", null, REP.Id),
    ...Array.from({ length: CROWD }, (_, i) => account(100 + i, `Branch ${i + 1}`, `https://www.branch${i + 1}arc.example`, REP.Id)),
    account(10, "Arc", "https://www.arc.example", REP.Id),
  ],
  Contact: () => [...RECORDS.people.filter((p) => p.fields.company_domain !== "initech.example").map((p, i) => ({
    Id: id("003", i + 1), FirstName: p.fields.first_name!, LastName: p.fields.last_name!, Name: `${p.fields.first_name} ${p.fields.last_name}`, Email: p.fields.email!, Title: p.fields.job_title!,
    AccountId: p.fields.company_domain === "northwind.example" ? NORTHWIND : GLOBEX, OwnerId: p.fields.company_domain === "northwind.example" ? REP.Id : LEFT.Id,
  })),
  // One account, two accounts, a partner's address on Northwind's account, and a contact on none.
  contact(11, "jo@cobalt.example", id("001", 13)), contact(12, "kim@delta.example", id("001", 13)), contact(13, "lee@delta.example", id("001", 9)), contact(14, "max@partner.example", NORTHWIND), contact(15, "noa@solo.example", null)],
  // Leads: one a rep still works, one with a task already, a near match of fern.example, two for one company, one whose owner left, and one with an email but no website.
  Lead: () => [lead(1, "Fernwood Capital Tools", "fernwood", REP.Id), lead(2, "Tidewater", "tidewater", REP.Id), lead(3, "Glowfern", "glowfern", LEFT.Id), lead(4, "Marsh", "marsh", REP.Id), lead(5, "Marsh Group", "marsh", REP.Id), lead(6, "Quill", "quill", LEFT.Id), { ...lead(7, "Slate", "", REP.Id), Website: null, Email: "pat@slate.example" }],
  Task: () => [
    { Id: id("00T", 1), Subject: "Lookalike review: larkspur.example", Status: "Not Started", Priority: "Normal", IsClosed: false, WhatId: LARKSPUR, WhoId: null, OwnerId: REP.Id },
    { Id: id("00T", 2), Subject: "Lookalike review: tidewater.example", Status: "Not Started", Priority: "Normal", IsClosed: false, WhatId: null, WhoId: id("00Q", 2), OwnerId: REP.Id },
  ],
  Opportunity: () => deals().map((d) => ({
    Id: id("006", d.id), Name: `${d.companyId === 101 ? "Northwind" : "Globex"} ${d.id}`, AccountId: d.companyId === 101 ? NORTHWIND : GLOBEX, OwnerId: d.fields.owner_id!, StageName: d.fields.stage!,
    IsClosed: d.fields.is_closed!, IsWon: d.fields.is_won!, Amount: d.fields.amount!, CloseDate: d.fields.close_date!,
  })),
};
const tables = () => crmTables() ?? SMALL;
const users = () => tables().User!() as (typeof REP)[];
/** The relationships a SOQL query may follow, by the field that holds the related record's Id. */
const RELATED = new Map([["owner", { by: "OwnerId", object: "User" }], ["account", { by: "AccountId", object: "Account" }]]);
const CONSTANTS = new Map<string, Value>([["true", true], ["false", false], ["null", null]]);

/** A missing input, or a step set up in a way that can't work. */
class Refused extends Error {}
/** ASSUMED: Salesforce, HubSpot or Slack turned this one record down, the only failure `onNodeFailure continue_empty` goes past. */
class Declined extends Refused {}
const notSimulated = (what: string) => new Refused(`Simulated Clay does not model ${what}. That says nothing about real Clay: check it in the client's workspace`);

const blank = (v: unknown) => v === undefined || v === null || (typeof v === "string" && !v.trim());
const lower = (v: unknown) => String(v ?? "").toLowerCase();
const named = <T>(all: Record<string, T>, name: string): string | undefined => Object.keys(all).find((k) => k.toLowerCase() === name.toLowerCase());
/** SOQL's LIKE: `%` is any text, `_` one character. It goes back only to the last `%`, so no pattern is slow. */
function like(text: string, pattern: string): boolean {
  let at = 0;
  let p = 0;
  let star = -1;
  let from = 0;
  while (at < text.length) {
    if (pattern[p] === "%") {
      star = p++;
      from = at;
    } else if (p < pattern.length && (pattern[p] === "_" || pattern[p] === text[at])) {
      p++;
      at++;
    } else if (star >= 0) {
      p = star + 1;
      at = ++from;
    } else return false;
  }
  return !pattern.slice(p).replace(/%/g, "");
}
const RECORD_ID = /^[A-Za-z0-9]{15}(?:[A-Za-z0-9]{3})?$/;
const isIdField = (field: string) => /^(?:Id|\w+Id)$/.test(field);
/** A Salesforce Id is 15 characters, or the same 15 and a 3-character checksum. */
const sameId = (a: unknown, b: unknown) => !blank(a) && !blank(b) && String(a).slice(0, 15) === String(b).slice(0, 15);
function assertId(value: unknown, field: string): void {
  if (!RECORD_ID.test(String(value ?? ""))) throw new Refused(`${field} ${JSON.stringify(value ?? null)} is not a Salesforce record Id. Salesforce refuses a query or a write with a malformed Id, a blank one included`);
}

function table(name: string): { object: string; rows: Row[]; fields: Record<string, true> } {
  const object = named(tables(), name);
  if (!object) throw notSimulated(`the Salesforce object ${JSON.stringify(name)} (it holds ${Object.keys(tables()).join(", ")})`);
  const rows = tables()[object]!();
  return { object, rows, fields: Object.fromEntries(Object.keys(rows[0]!).map((k) => [k, true])) };
}
function fieldOf(t: ReturnType<typeof table>, name: string): string {
  const field = named(t.fields, name);
  if (!field) throw notSimulated(`the field ${name} on ${t.object} (it holds ${Object.keys(t.fields).join(", ")})`);
  return field;
}

/** Reads `Field` or `Owner.Field` from a row of a table, checking both names first. */
function reader(t: ReturnType<typeof table>, name: string): { path: string[]; get: (row: Row) => Value; related?: (row: Row) => Row | undefined } {
  const [head, ...rest] = name.split(".");
  if (!rest.length) {
    const field = fieldOf(t, head!);
    return { path: [field], get: (row) => row[field] ?? null };
  }
  const relation = RELATED.get(lower(head));
  if (!relation || rest.length > 1 || !named(t.fields, relation.by)) throw notSimulated(`${name} on ${t.object} (it follows Owner.<field> and Account.<field>)`);
  const other = table(relation.object);
  const field = fieldOf(other, rest[0]!);
  const related = (row: Row) => other.rows.find((r) => sameId(r.Id, row[relation.by]));
  return { path: [relation.object === "User" ? "Owner" : "Account", field], related, get: (row) => related(row)?.[field] ?? null };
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
    const value = w?.string ?? w?.number ?? CONSTANTS.get(lower(w?.text));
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
        tests.push((row) => like(lower(get(row)), lower(v)));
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
    for (const { path, get, related } of columns) {
      // A record with no owner has no Owner, rather than one with empty fields.
      if (!related) out[path[0]!] = get(row);
      else if (!related(row)) out[path[0]!] = null;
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

const PREFIX = new Map([["Account", "001"], ["Contact", "003"], ["User", "005"], ["Opportunity", "006"], ["Lead", "00Q"], ["Task", "00T"]]);
/** What Salesforce itself requires of a new record (general knowledge of Salesforce, not recorded). */
const REQUIRED = new Map([["Lead", ["LastName", "Company"]], ["Contact", ["LastName"]], ["Account", ["Name"]]]);
const NOTHING_SENT = "simulated: nothing was sent or changed";

/** The fields a write sets, by the name Salesforce gives them: it reads `ownerid` and `OwnerId` as one field. */
function writtenFields(inputs: Inputs, object: string): Map<string, unknown> {
  const known = [...(Object.hasOwn(tables(), object) ? Object.keys(tables()[object]!()[0]!) : []), "OwnerId", "AccountId", "WhatId", "WhoId"];
  const out = new Map<string, unknown>();
  for (const [given, value] of fieldsOf(inputs, "object_fields")) {
    const relation = PREFIX.has(object) ? /^(owner|account|what|who)(?:\.\w+)?$/i.exec(given)?.[1] : undefined;
    if (relation) throw new Refused(`object_fields|${given} is not a field a write can set, so its value would be lost. Bind the Id as object_fields|${relation[0]!.toUpperCase()}${relation.slice(1).toLowerCase()}Id`);
    const name = known.find((k) => k.toLowerCase() === given.toLowerCase()) ?? given;
    if (out.has(name)) throw new Refused(`${name} is bound twice, in different letter case. Keep object_fields|${name} and remove the other`);
    out.set(name, value);
  }
  return out;
}

function assertOwner(value: unknown): void {
  assertId(value, "OwnerId");
  if (!String(value).startsWith("005")) throw new Refused(`OwnerId ${JSON.stringify(value)} is not a user: a User Id starts with 005, and simulated Salesforce holds no queues. Bind the owner's own Id (Owner.Id), not the account's`);
  const user = users().find((u) => sameId(u.Id, value));
  if (!user) throw new Declined(`OwnerId ${JSON.stringify(value)} is no user in simulated Salesforce. Take the Id from the account's Owner.Id, or look the user up first`);
  if (!user.IsActive) throw new Declined(`OwnerId is ${user.Name}, who is not active: Salesforce refuses to give a record to an inactive user. Look up the owner's IsActive first`);
}

function salesforceWrite(actionKey: string, inputs: Inputs): Answer {
  const type = String(inputs.object_type);
  const object = [...PREFIX.keys()].find((k) => k.toLowerCase() === type.toLowerCase()) ?? type;
  const fields = writtenFields(inputs, object);
  const updates = actionKey === "update-object";
  if ([...fields.values()].every(blank)) throw new Refused("the write has no value in any object_fields|<field>, so it would save an empty record");
  if (updates) assertId(inputs.recordId, "recordId");
  // An upsert here always creates: which record it would match depends on an external ID field the simulator doesn't hold.
  const missing = (REQUIRED.get(object) ?? []).filter((f) => blank(fields.get(f)) && (!updates || fields.has(f)));
  if (missing.length) throw new Refused(`Salesforce saves no ${object} without ${missing.join(" and ")}. Bind ${missing.map((f) => `object_fields|${f}`).join(" and ")}`);
  if (!blank(fields.get("OwnerId"))) assertOwner(fields.get("OwnerId"));
  for (const name of ["AccountId", "WhatId", "WhoId"]) if (!blank(fields.get(name))) assertId(fields.get(name), name);
  const what = String(fields.get("WhatId") ?? "");
  const who = String(fields.get("WhoId") ?? "");
  if (who.trim() && !/^00[Q3]/.test(who)) throw new Refused("WhoId takes a lead or a contact. Bind an account or an opportunity as WhatId");
  if (/^00[Q35]/.test(what)) throw new Refused("WhatId takes an account, an opportunity or another object, not a person. Bind a lead or a contact as WhoId");
  if (who.startsWith("00Q") && what.trim()) throw new Refused("the task names a lead in WhoId and a record in WhatId: Salesforce takes no WhatId on a lead's task. Leave WhatId out");
  const recordId = updates ? String(inputs.recordId) : `${PREFIX.get(object) ?? "a00"}NEW${simulatedId("", [object, [...fields]]).slice(-9)}AAA`;
  const notes = [NOTHING_SENT, ...(!updates && ["Task", "Lead", "Account", "Contact"].includes(object) && blank(fields.get("OwnerId")) ? ["no OwnerId: Salesforce gives the record to whoever connected it to Clay"] : [])];
  return { result: { id: recordId, success: true, ...(actionKey === "upsert-object" ? { created: true } : {}) }, note: notes.join("; "), assumed: SHAPE };
}

export const hubspotOwners = () => users().map((u, i) => ({ id: String(9001 + i), email: u.Email, firstName: u.FirstName, lastName: u.LastName, userId: 9001 + i, archived: !u.IsActive }));
const HUBSPOT_COMPANIES = [
  { id: "8001", properties: { name: "Northwind", domain: "northwind.example", hubspot_owner_id: "9001" } },
  { id: "8002", properties: { name: "Globex", domain: "globex.example", hubspot_owner_id: "9002" } },
  { id: "8003", properties: { name: "Larkspur Supply", domain: "larkspur.example", hubspot_owner_id: null } },
];

/** ASSUMED: tasks are read and written by these two actions like any other object, under HubSpot's own property names. */
const HUBSPOT_TASKS = [{ id: "8101", properties: { hs_task_subject: "Lookalike review: larkspur.example", hs_task_status: "NOT_STARTED", hs_timestamp: "2026-12-01T09:00:00Z", hubspot_owner_id: "9001" } }];
const HUBSPOT_CONTACTS = [{ id: "8201", properties: { email: "jo@cobalt.example", hs_email_domain: "cobalt.example", associatedcompanyid: "8003", hubspot_owner_id: "9001" } }];
/** HubSpot's number for an object type; the names Clay's own list gives them are not recorded. */
type HubspotRow = { id: string; properties: Record<string, string | null> };
const HUBSPOT: { type: RegExp; one: string; rows: () => HubspotRow[] }[] = [
  { type: /^(?:0-1|contacts?)$/i, one: "contact", rows: () => ownHubspot()?.contacts ?? HUBSPOT_CONTACTS },
  { type: /^(?:0-2|compan(?:y|ies))$/i, one: "company", rows: () => ownHubspot()?.companies ?? HUBSPOT_COMPANIES },
  { type: /^(?:0-27|tasks?)$/i, one: "task", rows: () => HUBSPOT_TASKS },
];
/** A workspace with its own CRM tables holds the same companies and contacts in HubSpot, by HubSpot's kind of id. */
function ownHubspot(): { companies: HubspotRow[]; contacts: HubspotRow[] } | undefined {
  const crm = crmTables();
  if (!crm) return undefined;
  const site = (v: Value | undefined) => (v ? String(v).replace(/^https?:\/\/(?:www\.)?/, "") : null);
  const owner = new Map(users().map((u, i) => [u.Id as Value, String(9001 + i)]));
  const accounts = crm.Account!();
  const companyId = new Map(accounts.map((a, i) => [a.Id, String(80_001 + i)]));
  return {
    companies: accounts.map((a) => ({ id: companyId.get(a.Id)!, properties: { name: a.Name as string, domain: site(a.Website), hubspot_owner_id: owner.get(a.OwnerId!) ?? null } })),
    contacts: crm.Contact!().map((c, i) => ({ id: String(90_001 + i), properties: { email: c.Email as string | null, hs_email_domain: c.Email ? String(c.Email).split("@")[1]! : null, associatedcompanyid: companyId.get(c.AccountId!) ?? null, hubspot_owner_id: owner.get(c.OwnerId!) ?? null } })),
  };
}

function hubspotLookup(inputs: Inputs): Answer {
  const held = HUBSPOT.find((o) => o.type.test(String(inputs.objectTypeId)));
  if (!held) throw notSimulated(`the HubSpot object type ${JSON.stringify(inputs.objectTypeId)} (it holds contacts, 0-1, companies, 0-2, and tasks, 0-27)`);
  const rows = held.rows();
  const known = Object.keys(rows[0]!.properties);
  const wanted = searchBy(inputs, "fields").map(([name, value]) => {
    if (!known.includes(name)) throw notSimulated(`the HubSpot ${held.one} property ${name} (it holds ${known.join(", ")})`);
    return [name, lower(value).trim()] as const;
  });
  // Recorded: the domain filter is reduced to the root domain unless includeSubdomains is on.
  const matches = (name: string, has: unknown, value: string) => lower(has) === value || (name === "domain" && inputs.includeSubdomains !== true && value.endsWith(`.${lower(has)}`));
  const limit = blank(inputs.limit) ? 10 : Number(inputs.limit);
  const hits = rows.filter((c) => wanted.every(([k, v]) => matches(k, c.properties[k], v))).slice(0, limit)
    .map((c) => ({ ...c, properties: inputs.removeBlankValues === false ? c.properties : Object.fromEntries(Object.entries(c.properties).filter(([, v]) => !blank(v))) }));
  const note = "read from simulated HubSpot";
  return hits.length ? { result: { results: hits, total: hits.length }, note: `${note}: ${hits.length} found`, assumed: SHAPE } : { result: null, note: `${note}: nothing found` };
}

function hubspotCreate(inputs: Inputs): Answer {
  const fields = fieldsOf(inputs, "fields");
  if (fields.every(([, v]) => blank(v))) throw new Refused("the write has no value in any fields|<property>, so it would save an empty record. Bind each one as fields|<property>");
  const task = HUBSPOT.find((o) => o.type.test(String(inputs.objectTypeId)))?.one === "task";
  const value = (name: string) => fields.find(([k]) => k.toLowerCase() === name)?.[1];
  const owner = value("hubspot_owner_id");
  if (!blank(owner)) {
    const known = hubspotOwners().find((o) => o.id === String(owner).trim());
    if (!/^\d+$/.test(String(owner).trim())) throw new Refused(`hubspot_owner_id ${JSON.stringify(owner)} is not an owner id, which is a number. Find it by email with hubspot-find-owner`);
    if (!known) throw new Declined(`hubspot_owner_id ${JSON.stringify(owner)} is no owner in simulated HubSpot. Take it from the company's hubspot_owner_id, or find it with hubspot-find-owner`);
    if (known.archived) throw new Declined(`hubspot_owner_id is ${known.firstName} ${known.lastName}, who is archived: HubSpot gives no record to an archived owner. Check \`archived\` with hubspot-find-owner first`);
  }
  if (task && blank(value("hs_task_subject"))) throw new Refused("the task has no subject, so nobody can tell what it asks and a rerun can't find it. Bind fields|hs_task_subject");
  const notes = [NOTHING_SENT, ...(blank(owner) ? ["no hubspot_owner_id: the record has no owner"] : []), ...(task && blank(value("hs_timestamp")) ? ["no hs_timestamp: HubSpot may require a task's due time, so confirm it in the client's workspace"] : [])];
  return { result: { id: simulatedId("hubspot", inputs) }, note: notes.join("; "), assumed: SHAPE };
}

function hubspotOwner(inputs: Inputs): Answer {
  if (blank(inputs.ownerId) && blank(inputs.email)) throw new Refused("the lookup has neither an ownerId nor an email. Check for the value before the lookup");
  // Recorded: with both, the email is checked against the owner found by id. ASSUMED: one that doesn't match finds nothing.
  const owner = hubspotOwners().find((o) => (blank(inputs.ownerId) || o.id === String(inputs.ownerId)) && (blank(inputs.email) || lower(o.email) === lower(inputs.email).trim()));
  return owner ? { result: owner, note: "read from simulated HubSpot: 1 found", assumed: SHAPE } : { result: null, note: "read from simulated HubSpot: nothing found" };
}

/** Slack's declared output, for the fields a play reads; the others Clay declares are left out. */
const slackUser = (slackId: string, who: typeof REP, deleted: boolean) => ({
  id: slackId, team_id: "T0SIM", name: who.FirstName.toLowerCase(), deleted, real_name: who.Name, is_bot: false,
  profile: { email: who.Email, real_name: who.Name, first_name: who.FirstName, last_name: who.LastName, display_name: who.FirstName },
});
const slackUsers = () => users().map((u) => slackUser(`U0SIM${u.FirstName.toUpperCase()}`, u, !u.IsActive));
const TS = "1700000000.000100";

function slackSend(actionKey: string, inputs: Inputs): Answer {
  if (blank(inputs.summary) && (!isObject(inputs.formData) || !Object.keys(inputs.formData).length)) throw new Refused("the message has neither a summary nor formData, so there is nothing to send");
  const text = String(inputs.summary ?? "");
  if (actionKey === "send-message-to-channel-botname") return { result: { wasSent: true, channel: String(inputs.targetSlackChannel), message_ts: TS, thread_ts: null, request_ts: TS, message_text: text }, note: NOTHING_SENT };
  const to = lower(inputs.recipient).trim();
  // Recorded: the recipient is an email or a user ID "matching the selected identifier type". The ID option's own value is not.
  const by = lower(inputs.recipientType).trim();
  const email = by === "email";
  if (!email && !/id$/.test(by)) throw new Refused(`recipientType ${JSON.stringify(inputs.recipientType)} is neither an email nor a Slack user ID. Set it to "email" and send to the person's address`);
  if (email !== to.includes("@")) throw new Refused(`recipientType is ${JSON.stringify(inputs.recipientType)} but the recipient ${JSON.stringify(inputs.recipient)} is ${email ? "not an email address" : "an email address"}. Make the two match`);
  const user = slackUsers().find((u) => lower(email ? u.profile.email : u.id) === to);
  if (!user) throw new Declined(`${JSON.stringify(inputs.recipient)} is nobody in simulated Slack. Look the person up with slack-lookup-user-by-email first, and post to a channel when nobody is found`);
  if (user.deleted) throw new Declined(`${user.real_name} is deactivated in simulated Slack, and Slack sends no message to a deactivated user. Look the person up first`);
  return { result: { wasSent: true, slack_user_id: user.id, channel: "D0SIM", ts: TS, message: { ts: TS, thread_ts: null, text } }, note: NOTHING_SENT };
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
      case "hubspot-create-object": return hubspotCreate(inputs);
      case "slack-lookup-user-by-email": {
        const user = slackUsers().find((u) => lower(u.profile.email) === lower(inputs.email).trim());
        return { result: user ?? null, note: `read from simulated Slack: ${user ? "1 found" : "nothing found"}` };
      }
      case "slack-send-message-to-dm": case "send-message-to-channel-botname": return slackSend(actionKey, inputs);
      case "smartlead-lookup-lead-status": return { result: null, note: "simulated Smartlead campaigns hold no lead: nothing found" };
      case "hubspot-create-association": case "google-sheets-add-row-v2": case "add-lead-to-campaign": return { result: {}, note: NOTHING_SENT, assumed: SHAPE };
    }
    return undefined;
  } catch (e) {
    if (!(e instanceof Refused)) throw e;
    return { error: e.message, ...(e instanceof Declined ? { declined: true } : {}), note: "simulated Clay stopped this step; Clay's own wording is not recorded" };
  }
}
