/** Part B: live Clay, read only. Each check settles something an open pull request had to guess. */
import catalog from "../../src/clay/action-catalog.json" with { type: "json" };
import { type EntityType, matchFilter, runQuery } from "../../src/clay/twin-records.ts";
import { bareId, isWorkflowFunction } from "../../src/core/function-contracts.ts";
import type { Balance } from "./balance.ts";
import { type Answer, type Clay, data, list, need, type Obj, obj, refusedBy, said, shown, SOQL, within } from "./clay.ts";
import { type Check, NotRun, type Outcome, type Ran, type Recorder, saw, Skipped } from "./record.ts";

export const CHECKS_B = {
  won: {
    id: "B1", title: "Won deals in Salesforce, by date", settles: "#357: Salesforce takes the won-deals query plans are told to write, and its rows arrive under result.records",
    otherwise: "Fix the query, or the path to its rows, in knowledge/synthesis/07-handoffs-graph.md before the release: every plan copies it.",
  },
  blanks: {
    id: "B2", title: "NOT IN (SELECT …) when some IDs are blank", settles: "#365: what Salesforce answers when the inner query returns blank IDs",
    otherwise: "Make simulated Salesforce answer the same way, and have the query check refuse the pattern unless it leaves blanks out.",
  },
  names: {
    id: "B3", title: "Record types and owners in Salesforce", settles: "#357: a plan can read the client's record type names instead of guessing New_Business; #369: owners can be read by ID with whether they are active",
    otherwise: "Have the plan ask the client for the record type or the owners, because it can't look them up.",
  },
  owners: {
    id: "B4", title: "Who owns the deals Clay holds", settles: "#369: exactly one field holds the owner's ID, on deals or else on companies, the queries are accepted, and a record's values sit under fields",
    otherwise: "Fix ownerFields or the reading in src/core/reps.ts (#369) before it merges: the rep list would come out empty or wrong.",
  },
  users: {
    id: "B5", title: "Clay users linked to CRM owners", settles: "#369: whether Clay can name a rep from their CRM owner ID",
    otherwise: "Keep the rep list, but say in the docs that a person types the names: Clay can't propose them.",
  },
  filters: {
    id: "B6", title: "Yes/no, number and date filters on an audience count", settles: "#350 and #355: live Clay takes these filters inline, and counts each side of them correctly",
    otherwise: "Hold #350: an audience built on that field type would hold the wrong records.",
  },
  agent: {
    id: "B7", title: "The settings of an agent step", settles: "#347: a Claygent's tools show the same keys as Clay's action list, so gw can tell a reading tool from a writing one",
    otherwise: "Every Claygent with a tool counts as able to write outside Clay: fix the lookup in src/clay/action-reach.ts (#347).",
  },
  published: {
    id: "B8", title: "The steps of a published function", settles: "#343: a snapshot shows a published function's steps and tools, so gw can tell whether a test would send something",
    otherwise: "Hold #343: every call of a workflow function would count as unread and be refused in tests.",
  },
  build: {
    id: "B9", title: "This build's own reading commands", settles: "#369, #355, #359: gw client reps, gw client audience map and gw client sheet match what you know of the client",
    otherwise: "Say what was wrong in the pull request that adds the command.",
  },
  not: {
    id: "B11", title: "Whether not_in counts records with a blank field", settles: "#359: gw tells people that a cut by not_in keeps the records whose field is blank. (Clay refuses the spelling `field not in (…)`.)",
    otherwise: "Every list cut by not_in loses the records with a blank field, without a word. Make a blank count as false for not_in (outcome in src/core/cut-query.ts, #359), and have plans add `or <field> is_null`.",
  },
  empty: {
    id: "B12", title: "Which filters count a record whose field is blank", settles: "#355 and #359: = false, != true, != and, on a dropdown, NotEqual on a blank field count in live Clay as they do in simulated Clay, which the counts and warnings about who gets contacted rest on. That a yes/no field's stored no and its blank are one answer there. And whether NotEqual null leaves out the blanks of a dropdown, which #355 needs to leave out a value added later",
    otherwise: "Make simulated Clay count blanks as live Clay does (src/clay/twin-records.ts), then recheck every count and warning about who gets contacted that uses the filter named here (outcome in src/core/cut-query.ts). When Clay refuses or ignores NotEqual null, or counts nobody by it, #355 must keep asking a dropdown for today's values only.",
  },
  credits: {
    id: "B10", title: "What Part B cost: Clay's own answers, and the balance before and after", settles: "No run of Part B on this commit cost anything, and Clay reports data credits and action credits apart",
    otherwise: "A Salesforce query costs credits: Clay said so in its answer. A balance that only fell is never a failure or a pass, because the workspace may have spent that on its own. The runs under balance in this file say which checks ran in each. When it isn't settled because a query isn't free, nothing is wrong with the check.",
  },
} satisfies Record<string, Check>;

/** The checks that are about a Salesforce query, the one thing in Part B that may have a price. */
const SALESFORCE = new Set<Check>([CHECKS_B.won, CHECKS_B.blanks, CHECKS_B.names]);
/** The commands B9 is about: some are still in open pull requests. */
const BUILD_READS = ["client reps", "client audience map", "client sheet"];
/** Every check but B10 that this build can run. */
export const asksB = (has: (command: string) => boolean): string[] => Object.values(CHECKS_B).filter((c: Check) => c !== CHECKS_B.credits && (c !== CHECKS_B.build || BUILD_READS.some(has))).map((c) => c.id);

/** A command as it is sent, but for the client's values in its filter: those are nobody's to read over a shoulder. */
function hidden(c: string[], values: readonly string[]): string[] | string {
  if (c.at(-2) !== "--filter") return c;
  return shown([...c.slice(0, -1), JSON.stringify(JSON.parse(c.at(-1)!), (k, v) => (k === "value" && values.includes(v) ? `<value ${values.indexOf(v) + 1}>` : v))]);
}

/** The rows of a Salesforce query. Null when the answer holds none in the place gw's plans read. */
const rows = (a: Answer): Obj[] | null => {
  const records = obj(obj(a.json).result).records;
  return Array.isArray(records) ? list(records) : null;
};

/** What Clay's catalog says one query costs: 0 only when it says so. */
export function price(action: Obj | undefined): number | null {
  const v = action?.usesPrivateKeyCost ?? action?.creditCost;
  if (typeof v === "number") return v;
  const parts = Object.values(obj(v)).filter((x): x is number => typeof x === "number");
  return parts.length ? parts.reduce((a, b) => a + b, 0) : null;
}

const id = (x: Obj) => String(x.id ?? "");
/** One that was deleted since, or that a list still names: Clay's own "not found" and nothing else. */
const isGone = (a: Answer) => a.exitCode === 6 && a.error?.code === "not_found";
/** B5 reads no more users than this. */
const MOST_USERS = 50;
const skips = (gone: number, listed: number) => (gone ? ` ${gone} of the ${listed} listed ${gone === 1 ? "is" : "are"} gone from Clay and ${gone === 1 ? "was" : "were"} skipped.` : "");
/** The count in an answer. NaN, which equals nothing, when Clay refused or gave none. */
const counted = (a: Answer | undefined): number => {
  const n = a?.exitCode === 0 ? obj(a.json).count : undefined;
  return typeof n === "number" ? n : NaN;
};

/**
 * Whether simulated Clay counts a record whose field is blank: asked of its small workspace, with a field that none of
 * its people hold. Its realistic workspace refuses the negative filters on a blank instead of answering.
 */
const simulatedCounts = (test: string): boolean =>
  runQuery(`select from people where release_check_blank ${test}`, () => new Map([["release_check_blank", "text"]])).ids.length > 0;

/** The same for one operator of a filter on a select field. */
const simulatedFilterCounts = (operator: string, value: string): boolean =>
  matchFilter("people", all(leaf("release_check_blank", operator, value, "people")), () => new Map([["release_check_blank", "select"]])).length > 0;

/** Which records a filter that asks for blanks counted: everyone, only the blank or the filled ones, or nobody. Null when it fits none. */
type Who = "everyone" | "the blank ones" | "the filled ones" | "nobody";
const whoOf = (count: number, all: number, blank: number, meant: Who): Who | null =>
  count === (meant === "the blank ones" ? blank : all - blank) ? meant : count === all ? "everyone" : count === 0 ? "nobody" : null;
/** The same in simulated Clay, on a field that some of its people hold and one doesn't. */
const simulatedNull = (operator: string, meant: Who): Who | null => {
  const n = (...items: Obj[]) => matchFilter("people", all(...items), () => new Map([["email", "select"]])).length;
  const [every, blank] = [runQuery("select from people").ids.length, runQuery("select from people where email is_null").ids.length];
  return whoOf(n(leaf("email", operator, null, "people")), every, blank, meant);
};

/** Whether `count` holds the blank records on top of the filled ones that match. Null when it fits neither. */
const withBlanks = (count: number, filled: number, blank: number): boolean | null => (count === filled + blank ? true : count === filled ? false : null);

/** What the filters on a yes/no field are held against: its `= true` and everybody else. Live Clay can't tell a stored no from a blank. */
const YES_NO = ["= false", "!= true", "= false and is_not_null", "is_not_null", "is_null"] as const;
const yesNoTest = (field: string, filter: string) => filter.split(" and ").map((part) => `${field} ${part}`).join(" and ");
type Side = "everybody who isn't a yes" | "only the yes" | "nobody" | "something else";
const sideOf = (count: number, all: number, yes: number, meant?: Side): Side => {
  const fits = ([["everybody who isn't a yes", all - yes], ["only the yes", yes], ["nobody", 0]] as [Side, number][]).filter(([, n]) => n === count).map(([side]) => side);
  return meant && fits.includes(meant) ? meant : (fits[0] ?? "something else");
};
/** The same in simulated Clay: on its deals, where one holds a stored no, and on a field that nobody holds. */
const simulatedSide = (filter: string): Side => {
  const n = (where = "") => runQuery(`select from opportunities${where && ` where ${where}`}`).ids.length;
  const side = sideOf(n(yesNoTest("is_won", filter)), n(), n("is_won = true"));
  const blank = runQuery(`select from people where ${yesNoTest("release_check_blank", filter)}`, () => new Map([["release_check_blank", "boolean"]])).ids.length > 0;
  return blank === (side === "everybody who isn't a yes") ? side : "something else";
};
/** What each filter on a yes/no field counts, in live Clay and in simulated Clay. */
export function yesNoSides(n: { all: number; yes: number; counts: readonly number[] }): { filter: string; live: Side; simulated: Side }[] {
  return YES_NO.map((filter, i) => {
    const simulated = simulatedSide(filter);
    return { filter, live: sideOf(n.counts[i]!, n.all, n.yes, simulated), simulated };
  });
}
const words = (s: unknown) => String(s ?? "").replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[\W_]+/g, " ").trim().toLowerCase();
const DAY = 86_400_000;

export async function partB(rec: Recorder, clay: Clay, balance: Balance, gw: (args: string[]) => Promise<{ code: number | null; output: string }>, has: (command: string) => boolean, o: { only?: string[]; command: (id: string) => string }): Promise<void> {
  const C = CHECKS_B;
  const check = async (c: Check, body: (ran: Ran[]) => Promise<Outcome>): Promise<void> => {
    if (o.only && !o.only.includes(c.id)) return;
    let ended = false;
    let again = true;
    const result = await rec.run(c, async (ran) => {
      try {
        const outcome = await body(ran);
        again = outcome.again !== false;
        ended = true;
        return outcome;
      } catch (e) {
        ended = e instanceof NotRun && !(e instanceof Skipped);
        throw e;
      } finally {
        // "Not valid" and "not found" are answers. A command that got none may cost something the next time.
        const sent = ran.some((r) => !SALESFORCE.has(c) || r.command.startsWith("clay workflows actions test "));
        if (ended && sent && ran.every((r) => [0, 2, 6].includes(r.exitCode))) balance.ran(c.id);
      }
    });
    if (result.verdict === "couldn't tell" && again) clay.io.say(`  To run this one again: ${o.command(c.id)}`);
  };
  let salesforce: string | undefined;

  /** One look at whether this client has a Salesforce to ask, and at what Clay says a query costs. */
  const ready = async (ran: Ran[]): Promise<string> => {
    if (salesforce !== undefined) return salesforce;
    const [accounts, actions] = await clay.asked(ran, [["app-accounts", "list", "--filter", "type=salesforce"], ["workflows", "actions", "list"]], { note: "First, whether a Salesforce is connected, and what Clay says a query costs:" });
    if (!data(need(accounts!, "list the connected accounts")).some((x) => x.isClayManaged !== true)) throw new NotRun("This client has no Salesforce connected in Clay. Use a client that has one.");
    const cost = price(data(actions!).find((x) => (x.packageId ?? x.actionPackageId) === SOQL.package && x.actionKey === SOQL.key));
    salesforce = cost === 0 ? "Clay's catalog prices one query at 0 credits." : cost === null ? "Clay's catalog gives no price for a query, so it may not be free. B10 compares the balance." : `NOT FREE: Clay's catalog prices one query at ${cost}. Say no to keep Part B free.`;
    return salesforce;
  };
  const query = async (ran: Ran[], queries: string[]): Promise<Answer[]> => {
    const note = await ready(ran);
    return clay.asked(ran, queries.map((q) => ["workflows", "actions", "test", SOQL.package, SOQL.key, "--inputs", JSON.stringify({ soql_query: q })]), { rows: true, note });
  };

  await check(C.won, async (ran): Promise<Outcome> => {
    const fields = "SELECT Id, Name, AccountId, Account.Name, Account.Website, CloseDate, IsWon, Owner.Id, Owner.Name, Owner.Email, Owner.IsActive FROM Opportunity";
    const from = new Date(Date.now() - 365 * DAY).toISOString().slice(0, 10);
    const answers = await query(ran, [
      `${fields} WHERE IsWon = true AND CloseDate = LAST_N_DAYS:45 ORDER BY CloseDate DESC, Id LIMIT 5`,
      `${fields} WHERE IsWon = true AND CloseDate >= ${from} ORDER BY CloseDate DESC, Id LIMIT 5`,
    ]);
    const bad = refusedBy(answers);
    if (bad) return { verdict: "fail", why: `Salesforce or Clay refused the query (${said(bad)}).` };
    const found = answers.map(rows);
    if (answers.some((a, i) => found[i] === null && obj(a.json).result !== null)) return { verdict: "fail", why: "The query ran, but its rows aren't under result.records, where plans read them." };
    if (!found[1]?.length) return { verdict: "couldn't tell", why: "Both queries ran, but this client won no deal in a year, so no row was seen." };
    const wrong = found[1].filter((r) => r.IsWon !== true || String(r.CloseDate) < from || !("Owner" in r) || !("Account" in r));
    return wrong.length ? { verdict: "fail", why: `${wrong.length} of ${found[1].length} rows aren't won deals in the dates asked for, or lack Owner or Account.` } : { verdict: "pass", why: `Both date forms ran; ${found[0]?.length ?? 0} and ${found[1].length} rows (5 at most), all won, in range, with owner and account.` };
  });

  await check(C.blanks, async (ran): Promise<Outcome> => {
    const [blank, plain, without] = await query(ran, [
      "SELECT Id FROM Opportunity WHERE AccountId = null LIMIT 1",
      "SELECT Id FROM Account WHERE Id NOT IN (SELECT AccountId FROM Opportunity) LIMIT 5",
      "SELECT Id FROM Account WHERE Id NOT IN (SELECT AccountId FROM Opportunity WHERE AccountId != null) LIMIT 5",
    ]);
    if (refusedBy([plain!])) return { verdict: "fail", why: `Salesforce or Clay refused the query (${said(plain!)}).` };
    const [b, p, w] = [blank!, plain!, without!].map((a) => (a.exitCode === 0 ? (rows(a)?.length ?? 0) : null));
    if (!b) return { verdict: "couldn't tell", why: "No deal here lacks an account, so blank IDs weren't tested. Use a client that has one." };
    if (p) return { verdict: "pass", why: "Blank IDs don't empty the answer: accounts without a deal still come back." };
    return w ? { verdict: "fail", why: "Blank IDs empty the answer: nothing came back until the inner query left blanks out." } : { verdict: "couldn't tell", why: "Every account here has a deal, so an empty answer proves nothing." };
  });

  await check(C.names, async (ran): Promise<Outcome> => {
    const [types, owners] = await query(ran, [
      "SELECT DeveloperName, Name FROM RecordType WHERE SobjectType = 'Opportunity' AND IsActive = true",
      "SELECT Id, Name, Email, IsActive FROM User WHERE IsActive = true LIMIT 5",
    ]);
    const bad = refusedBy([types!, owners!]);
    if (bad) return { verdict: "fail", why: `Salesforce or Clay refused the query (${said(bad)}).` };
    if (!rows(owners!)?.length) return { verdict: "fail", why: "No owner came back, though every Salesforce has active users." };
    const n = rows(types!)?.length ?? 0;
    return { verdict: "pass", why: `${n} record types${n ? "" : " (this Salesforce uses none, so a plan must not filter on one)"}, and owners with whether they are active.` };
  });

  /** The fields of a list that could hold the owner's ID. */
  const ownersIn = (fields: Answer, of: string): Obj[] => {
    const named = (re: RegExp) => data(fields).filter((x) => [words(x.id), words(x.name)].some((w) => re.test(w)));
    const byId = named(new RegExp(`^(?:(?:hubspot|crm|sfdc|salesforce|${of}) )?owner id$`));
    return byId.length ? byId : named(new RegExp(`^(?:(?:${of}) )?owner$`));
  };
  /** Some CRMs sync the owner to Clay with the company, and to no deal. */
  const onCompanies = async (ran: Ran[]): Promise<Outcome> => {
    const [fields] = await clay.asked(ran, [["audiences", "fields", "list", "--entity-type", "companies", "--include-system"]], { note: "No deal field holds the owner's ID. The companies' fields:" });
    if (refusedBy([fields!])) return { verdict: "fail", why: `No deal field could hold the owner's ID, and Clay refused to list the company fields (${said(fields!)}).` };
    const owner = ownersIn(fields!, "account|company").filter((x) => /^[A-Za-z]\w*$/.test(id(x)));
    if (owner.length !== 1) return { verdict: "fail", why: `No deal field and ${owner.length} company fields could hold the owner's ID; #369 needs exactly one.` };
    const [found] = await clay.asked(ran, [["audiences", "records", "search-ids", "--query", `select from companies where ${id(owner[0]!)} is_not_null`, "--limit", "2"]]);
    if (refusedBy([found!])) return { verdict: "fail", why: `Clay refused to list the companies that have an owner (${said(found!)}).` };
    const ids = ((obj(found!.json).data as unknown[] | undefined) ?? []).filter((x): x is string | number => typeof x === "string" || typeof x === "number");
    if (!ids.length) return { verdict: "couldn't tell", why: "The owner's ID sits on companies, not on deals, but Clay holds no company with one, or gives their IDs in another shape." };
    const [companies] = await clay.asked(ran, [["audiences", "records", "get", "--entity-type", "companies", "--ids", ids.join(",")]], { rows: true });
    if (refusedBy([companies!])) return { verdict: "fail", why: `Clay refused to read the companies (${said(companies!)}).` };
    const at = data(companies!).filter((d) => id(owner[0]!) in obj(d.fields)).length;
    return at ? { verdict: "pass", why: `The owner's ID sits on companies, not on deals: one field, and ${at} of ${ids.length} companies carry it under fields. gw client reps reads owners from deals only, so it lists none for this client.` } : { verdict: "fail", why: "The companies came back, but none carries the owner field under fields." };
  };

  await check(C.owners, async (ran): Promise<Outcome> => {
    const [fields, won, open] = await clay.asked(ran, [
      ["audiences", "fields", "list", "--entity-type", "deals", "--include-system"],
      ["audiences", "records", "search-ids", "--query", "select from opportunities where is_won = true", "--limit", "2"],
      ["audiences", "records", "search-ids", "--query", "select from opportunities where is_closed = false", "--limit", "2"],
    ]);
    const bad = refusedBy([fields!, won!, open!]);
    if (bad) return { verdict: "fail", why: `Clay refused one of the reads (${said(bad)}).` };
    const owner = ownersIn(fields!, "deal|opportunity|opp");
    if (!owner.length) return onCompanies(ran);
    if (owner.length !== 1) return { verdict: "fail", why: `${owner.length} deal fields could hold the owner's ID; #369 needs exactly one.` };
    const dealIds = [won!, open!].flatMap((a) => (obj(a.json).data as unknown[] | undefined) ?? []).filter((x): x is string | number => typeof x === "string" || typeof x === "number");
    if (!dealIds.length) return { verdict: "couldn't tell", why: "Clay holds no won or open deal for this client, or gives their IDs in another shape." };
    const [deals] = await clay.asked(ran, [["audiences", "records", "get", "--entity-type", "deals", "--ids", dealIds.join(",")]], { rows: true });
    if (refusedBy([deals!])) return { verdict: "fail", why: `Clay refused to read the deals (${said(deals!)}).` };
    const at = data(deals!).filter((d) => id(owner[0]!) in obj(d.fields)).length;
    return at ? { verdict: "pass", why: `One owner field, both queries accepted, and ${at} of ${dealIds.length} deals carry the owner under fields.` } : { verdict: "fail", why: "The deals came back, but none carries the owner field under fields." };
  });

  await check(C.users, async (ran): Promise<Outcome> => {
    const [users] = await clay.asked(ran, [["users", "list"]]);
    if (!Array.isArray(obj(need(users!, "list its users").json).data)) return { verdict: "fail", why: "Clay's list of users has another shape than gw reads." };
    const all = data(users!).map(id).filter(Boolean);
    if (!all.length) return { verdict: "couldn't tell", why: "Clay lists no users here." };
    const show = (u: string) => ["users", "external-ids", u];
    const some = all.slice(0, MOST_USERS);
    await clay.agree(some.map(show), some.length > 1 ? "It stops at the first one that is linked:" : undefined);
    let [read, gone] = [0, 0];
    const of = () => `Clay users read, of ${all.length} listed,`;
    for (const u of some) {
      const a = clay.run(ran, show(u));
      if (isGone(a)) {
        gone++;
        continue;
      }
      if (refusedBy([a])) return { verdict: "fail", why: `Clay wouldn't say (${said(a)}).` };
      read++;
      // Nobody linked is an empty list. Anything else without an ID in it is an answer gw can't read.
      const { identities } = obj(a.json);
      if (!Array.isArray(identities) || list(identities).some((x) => !["string", "number"].includes(typeof x.externalId) || x.externalId === "")) return { verdict: "fail", why: `Clay's answer about a user has another shape than gw reads.${skips(gone, all.length)}` };
      if (identities.length) return { verdict: "pass", why: `One of the ${read} ${of()} is linked to a CRM owner.${skips(gone, all.length)}` };
    }
    return { verdict: "couldn't tell", why: `${read ? `None of the ${read} ${of()} is linked to a CRM owner` : "No Clay user could be read"}, so this says nothing about Clay's answer for one who is.${skips(gone, all.length)}` };
  });

  await check(C.filters, async (ran): Promise<Outcome> => {
    const list_ = ["audiences", "fields", "list", "--entity-type", "companies", "--include-system"];
    const [answer] = await clay.asked(ran, [list_]);
    const fields = data(need(answer!, "list the company fields"));
    // The client's own fields first. One that no company holds proves nothing, so the first that some hold is used.
    const some = (...types: string[]) => fields.filter((f) => types.includes(String(f.dataType)) && /^[A-Za-z]\w*$/.test(id(f))).sort((a, b) => Number(!!a.isSystemField) - Number(!!b.isSystemField));
    const kinds = { "yes/no": some("boolean"), number: some("number", "currency"), date: some("date") };
    const holds = (f: Obj) => ["audiences", "records", "search-count", "--query", `count from companies where ${id(f)} is_not_null`];
    const tries = Object.values(kinds).flat().map(holds);
    if (tries.length) await clay.agree(tries, "Which of these fields some companies hold. For each type it stops at the first one:");
    const held = Object.fromEntries(Object.entries(kinds).map(([kind, of]) => {
      for (const f of of) {
        const a = clay.run(ran, holds(f));
        refusedBy([a]);
        if (counted(a) > 0) return [kind, f];
      }
      return [kind, of[0]];
    })) as Record<keyof typeof kinds, Obj | undefined>;
    const count = (field: Obj, operator: string, value?: unknown) => ["audiences", "records", "search-count", "--entity-type", "companies", "--filter", JSON.stringify({ type: "GroupOp", combinationMode: "And", items: [leaf(id(field), operator, value)] })];
    const midnight = Date.parse(`${new Date(Date.now() - 30 * DAY).toISOString().slice(0, 10)}T00:00:00Z`);
    // Each set of filters splits the companies: together they must count every one once.
    const sets = [
      ["yes/no", held["yes/no"], (f: Obj) => [count(f, "True"), count(f, "False")]],
      ["number", held.number, (f: Obj) => [count(f, "GreaterThanOrEqual", 100), count(f, "LessThan", 100), count(f, "Empty")]],
      ["date", held.date, (f: Obj) => [count(f, "After", new Date(midnight - 1).toISOString()), count(f, "Before", new Date(midnight).toISOString()), count(f, "Empty")]],
    ] as const;
    const there = sets.filter(([, f]) => f);
    const commands = [["audiences", "records", "search-count", "--entity-type", "companies"], ...there.flatMap(([, f, of]) => of(f!))];
    const answers = await clay.asked(ran, commands);
    const n = (a: Answer | undefined) => (a?.exitCode === 0 ? Number(obj(a.json).count) : NaN);
    refusedBy(answers);
    const total = n(answers[0]);
    const problems: string[] = [];
    let at = 1;
    const empty: string[] = [];
    for (const [type, f, of] of there) {
      const part = answers.slice(at, (at += of(f!).length));
      const refused = part.find((a) => a.exitCode !== 0);
      const sum = part.reduce((s, a) => s + n(a), 0);
      if (refused) problems.push(`Clay refused a ${type} filter (${said(refused)})`);
      // False counts a box nobody ticked or unticked too, so True and False are everybody.
      else if (sum !== total) problems.push(`the ${type} filters count ${sum} of ${total} companies`);
      else if (type === "yes/no" ? n(part[0]) === 0 : part.slice(0, 2).every((a) => n(a) === 0)) empty.push(type);
    }
    if (problems.length) return { verdict: "fail", why: `${problems.join("; ")}.` };
    const missing = sets.filter(([, f]) => !f).map(([t]) => t);
    if (missing.length || empty.length || !total) return { verdict: "couldn't tell", why: `Nothing was refused, but ${[missing.length && `companies have no ${missing.join(" or ")} field`, empty.length && `no company holds a ${empty.join(" or ")} field`].filter(Boolean).join(", and ") || "there are no companies"}, so not every type was tested.` };
    return { verdict: "pass", why: `All three types were accepted, and each set adds up to the ${total} companies.` };
  });

  await check(C.agent, async (ran): Promise<Outcome> => {
    const [found] = await clay.asked(ran, [["claygents", "list"]]);
    const agents = data(need(found!, "list its Claygents")).map(id).filter(Boolean);
    if (!agents.length) return { verdict: "couldn't tell", why: "This client has no saved Claygent." };
    const show = (a: string) => ["claygents", "get", a];
    const tools = (a: Answer) => list(obj(a.json).tools).filter((t) => t.type === "integration");
    await clay.agree(agents.map(show), agents.length > 1 ? "It stops at the first one that has a tool:" : undefined);
    const answers: Answer[] = [];
    for (const a of agents) {
      answers.push(clay.run(ran, show(a)));
      if (tools(answers.at(-1)!).length) break;
    }
    const rest = answers.filter((a) => !isGone(a));
    const skipped = skips(answers.length - rest.length, agents.length);
    const read = rest.filter((a) => a.exitCode === 0);
    // A key gw doesn't know is an answer, whatever became of the others.
    const keys = read.flatMap(tools).map((t) => String(t.key));
    const known = new Set((catalog.actions as { key: string }[]).map((a) => a.key));
    const strange = keys.filter((k) => !known.has(k)).length;
    if (strange) return { verdict: "fail", why: `${strange} of ${keys.length} tool keys aren't in gw's copy of Clay's action list.${skipped}` };
    const bad = refusedBy(rest);
    if (bad) return read.length ? { verdict: "couldn't tell", why: `Clay wouldn't show one of them (${said(bad)}).${skipped}` } : { verdict: "fail", why: `Clay wouldn't show one (${said(bad)}).${skipped}` };
    if (!read.length) return { verdict: "couldn't tell", why: `No Claygent could be read.${skipped}` };
    if (read.some((a) => !Array.isArray(obj(a.json).tools))) return { verdict: "fail", why: "A Claygent came back without its list of tools." };
    if (!keys.length) return { verdict: "couldn't tell", why: `None of the ${read.length} Claygents read has an integration tool, so no key was seen.${skipped}` };
    return { verdict: "pass", why: `All ${keys.length} tool keys are in gw's copy of Clay's action list.${skipped}` };
  });

  await check(C.published, async (ran): Promise<Outcome> => {
    const [functions] = await clay.asked(ran, [["functions", "list", "--filter", "source=custom", "--limit", "100"]]);
    // Clay lists a workflow function by its bare id and says what it is in `kind`. `workflows get` takes only the bare id.
    const ids = data(need(functions!, "list its functions")).filter((f) => isWorkflowFunction({ id: id(f), ...(typeof f.kind === "string" ? { kind: f.kind } : {}) })).map((f) => bareId(id(f)));
    if (!ids.length) return { verdict: "couldn't tell", why: "This client has no published workflow function." };
    const answers = await clay.asked(ran, ids.map((wf) => ["workflows", "get", wf]));
    const there = answers.flatMap((a, i) => (isGone(a) ? [] : [{ wf: ids[i]!, snapshot: obj(need(a, "show the function").json).publishedSnapshotId }]));
    // People keep functions they never finished: one without a published snapshot says nothing about Clay.
    const live = there.flatMap(({ wf, snapshot }) => (typeof snapshot === "string" ? [{ wf, snapshot }] : []));
    const draft = there.length - live.length;
    const skipped = `${skips(ids.length - there.length, ids.length)}${draft ? ` ${draft} of the ${ids.length} listed ${draft === 1 ? "has" : "have"} no published snapshot and ${draft === 1 ? "was" : "were"} skipped.` : ""}`;
    if (!live.length) return { verdict: "couldn't tell", why: `No function could be read.${skipped}` };
    let [read, seen] = [0, 0];
    const looked = () => ` Functions read: ${read} of ${ids.length}.${skipped}`;
    const steps = (wf: string, snapshot: string) => ["workflows", "snapshots", "get", wf, snapshot];
    const now = (wf: string) => ["workflows", "graph", "get", wf, "--mode", "full"];
    await clay.agree(live.flatMap(({ wf, snapshot }) => [steps(wf, snapshot), now(wf)]), live.length > 1 ? "It stops at the first function that has a tool step, and reads the draft of that one only:" : undefined);
    for (const { wf, snapshot } of live) {
      read++;
      const published = clay.run(ran, steps(wf, snapshot));
      if (refusedBy([published])) return { verdict: "fail", why: `Clay wouldn't show the snapshot (${said(published)}).${looked()}` };
      const nodes = list(obj(published.json).nodes);
      if (!nodes.length) return { verdict: "fail", why: `The snapshot came back without steps.${looked()}` };
      seen += nodes.length;
      const tools = nodes.filter((s) => s.nodeType === "tool");
      if (!tools.length) continue;
      const today = clay.run(ran, now(wf));
      const bare = tools.filter((s) => ![...within(s)].some((x) => typeof x.actionKey === "string" || typeof x.tableId === "string" || typeof x.toolId === "string" || typeof x.workflowId === "string"));
      const same = new Set(list(obj(today.json).nodes).map(id));
      return bare.length ? { verdict: "fail", why: `${bare.length} of ${tools.length} tool steps don't say what they run.${looked()}` } : { verdict: "pass", why: `All ${tools.length} tool steps say what they run; ${nodes.filter((s) => same.has(id(s))).length} of ${nodes.length} steps are in the draft too.${looked()}` };
    }
    return { verdict: "couldn't tell", why: `The snapshots show ${seen} steps, but none is a tool step.${looked()}` };
  });

  await check(C.build, async (ran): Promise<Outcome> => {
    const here = BUILD_READS.filter(has).map((name) => [name, [...name.split(" "), clay.client.id]] as const);
    if (!here.length) return { verdict: "couldn't tell", why: "This build has none of gw client reps (#369), gw client audience map (#355) and gw client sheet (#359)." };
    await clay.agree(here.map(([, args]) => `gw ${args.join(" ")}`), "These only read Clay. They may save what they read in the client's folder of your factory.");
    const verdicts: string[] = [];
    for (const [name, args] of here) {
      clay.sends++;
      clay.beforeSend();
      const r = await gw([...args]);
      clay.io.say(r.output);
      ran.push({ command: `gw ${args.join(" ")}`, exitCode: r.code ?? -1, answer: "(shown on screen only: it names people and rules)" });
      const v = r.code === 0 ? await saw(clay.io, `  Does ${name} match what you know of this client?`) : "fail";
      verdicts.push(v);
      ran[ran.length - 1]!.answer += ` ${v}`;
    }
    const failed = verdicts.filter((v) => v === "fail").length;
    return { verdict: failed ? "fail" : verdicts.includes("couldn't tell") || here.length < BUILD_READS.length ? "couldn't tell" : "pass", why: `${here.map(([n], i) => `gw ${n}: ${verdicts[i]}`).join("; ")}${here.length < BUILD_READS.length ? `; not in this build: ${BUILD_READS.filter((n) => !has(n)).join(", ")}` : ""}.` };
  });

  await check(C.not, async (ran): Promise<Outcome> => {
    const [answer] = await clay.asked(ran, [["audiences", "fields", "list", "--entity-type", "companies", "--include-system"]]);
    const texts = data(need(answer!, "list the company fields")).filter((f) => ["text", "longtext", "url", "email"].includes(String(f.dataType)) && /^[A-Za-z]\w*$/.test(id(f)));
    // The client's own fields first: those are blank more often than Clay's.
    const fields = [...texts.filter((f) => !f.isSystemField), ...texts.filter((f) => f.isSystemField)].slice(0, 8).map(id);
    if (!fields.length) return { verdict: "couldn't tell", why: "Companies here have no text field." };
    const count = (where: string) => ["audiences", "records", "search-count", "--query", `count from companies${where && ` where ${where}`}`];
    const [all, ...blanks] = await clay.asked(ran, [count(""), ...fields.map((f) => count(`${f} is_null`))], { note: "Which of a few text fields is blank on some companies and not on others:" });
    const n = (a: Answer | undefined) => (a?.exitCode === 0 ? Number(obj(a.json).count) : NaN);
    const total = n(need(all!, "count the companies"));
    const at = blanks.findIndex((a) => n(a) > 0 && n(a) < total);
    if (at < 0) {
      refusedBy(blanks);
      return { verdict: "couldn't tell", why: `None of ${fields.length} text fields is blank on some of the companies and filled on others.` };
    }
    // A value no record holds: every filled record must match, so only the blank ones are in question.
    const [not] = await clay.asked(ran, [count(`${fields[at]} not_in ("greenware-check-held-by-nobody")`)], { note: "The same count with a value nobody holds left out:" });
    if (refusedBy([not!])) return { verdict: "fail", why: `Clay refused a count with not_in (${said(not!)}).` };
    const [blank, matched] = [n(blanks[at]), n(not)];
    if (matched === total) return { verdict: "pass", why: `Blanks match not_in: all ${total} companies counted, ${blank} of them with the field blank.` };
    if (matched === total - blank) return { verdict: "fail", why: `Blanks do NOT match not_in: ${matched} of ${total} companies counted, without the ${blank} whose field is blank.` };
    return { verdict: "couldn't tell", why: `${matched} of ${total} companies counted with ${blank} blank, which fits neither answer. The records may have changed in between.` };
  });

  await check(C.empty, async (ran): Promise<Outcome> => {
    const MOST = 8;
    // With only a blank or two, one record that changes looks like a blank counted the other way.
    const ENOUGH = 5;
    const REPEATS = 2;
    const TRIES = 3;
    const entities: EntityType[] = ["people", "companies"];
    const lists = await clay.asked(ran, entities.map((e) => ["audiences", "fields", "list", "--entity-type", e, "--include-system"]), { rows: true, note: "Clay's help names no cost for these reads, and this hasn't been tried live. B10 compares the balance." });
    const fields = lists.flatMap((a, i) => data(need(a, `list the fields of ${entities[i]}`)).filter((f) => /^[A-Za-z]\w*$/.test(id(f))).map((f) => ({ entity: entities[i]!, id: id(f), name: String(f.name ?? ""), type: String(f.dataType), own: !f.isSystemField })));
    // The client's own fields first: those are blank more often than Clay's.
    const some = (type: string) => fields.filter((f) => f.type === type).sort((a, b) => Number(b.own) - Number(a.own)).slice(0, MOST);
    const looked = [...some("boolean"), ...some("text"), ...some("select")];
    if (!looked.length) return { verdict: "couldn't tell", answer: "On a dropdown: not answered.", why: "People and companies have no yes/no, text or select field here. Try another client." };
    const count = (entity: string, where = "") => ["audiences", "records", "search-count", "--query", `count from ${entity}${where && ` where ${where}`}`];

    // Which fields to use. These counts choose them and settle nothing: a person's answers come after them.
    const first = await clay.asked(ran, [...entities.map((e) => count(e)), ...looked.map((f) => count(f.entity, `${f.id} is_null`))], { rows: true, note: "Which of these fields are blank on some records and not on others:" });
    const total = Object.fromEntries(entities.map((e, i) => [e, counted(need(first[i]!, `count the ${e}`))]));
    const no = refusedBy(first);
    const sized = looked.map((f, i) => ({ ...f, blank: counted(first[entities.length + i]) }));
    // Where exactly half is blank, a count can't say which half it is: those come last.
    const half = (f: { entity: string; blank: number }) => Number(f.blank * 2 === total[f.entity]);
    const best = (type: string) => sized.filter((f) => f.type === type && f.blank >= ENOUGH && f.blank < total[f.entity]!).sort((a, b) => (type === "boolean" ? 0 : half(a) - half(b)));
    const flags = best("boolean");
    const text = best("text")[0];
    // What Clay refuses on a select field shows on any of them; what it does with a blank only on one with blanks.
    const selects = best("select").length ? best("select") : sized.filter((f) => f.type === "select").slice(0, 1);
    // Any of them does, so nobody is asked. The name is for the screen only.
    const flag = flags[0];
    if (flag) clay.io.say(`\n  The yes/no field counted here is ${JSON.stringify(flag.name)} on ${flag.entity}: ${flag.blank} of ${total[flag.entity]} no, or not filled in.`);
    const open: string[] = [];
    const few = `with fewer than ${ENOUGH} blank records, one that changes looks like an answer (try another client)`;
    const none = (what: string) => `none was found that ${what}${no ? `, and Clay refused is_null on one (${said(no)})` : ""}: ${few}`;
    if (!flag) open.push(`the yes/no field, because ${none(`isn't a yes on ${ENOUGH} records or more and is one on others`)}`);
    if (!text) open.push(`the text field, because ${none(`is blank on ${ENOUGH} records or more and filled on others`)}`);
    // A value it really holds. Clay's help doesn't list select fields for this read: without one, a refused Equal may mean the value.
    const listed = (selects.length ? await clay.asked(ran, selects.map((f) => ["audiences", "fields", "list-values", f.id, "--entity-type", f.entity, "--limit", String(MOST + 2)]), { rows: true, note: "The values of a select field, to count by. They aren't shown:" }) : []).map((values, i) => {
      const own = data(values).map((v) => v.value).filter((v) => v !== null && v !== "");
      const held = own.filter((v): v is string => typeof v === "string");
      return { select: selects[i]!, values, held: held.slice(0, MOST), whole: obj(values.json).truncated === false && held.length === own.length && held.length > 0 && held.length <= MOST };
    });
    // One whose every value can be counted, so that they add up to its filled records.
    const { select, values, held: found = [], whole = false } = listed.find((l) => l.whole && !half(l.select)) ?? listed.find((l) => l.whole) ?? listed.find((l) => l.held.length) ?? listed[0] ?? {};
    const valueless = !!values && values.exitCode !== 0 && values.exitCode !== 2;
    if (select && !valueless) {
      // Clay's help doesn't name dropdowns for list-values. A record that isn't blank holds a value too.
      if (!found.length) {
        const [ids] = await clay.asked(ran, [["audiences", "records", "search-ids", "--query", `select from ${select.entity} where ${select.id} is_not_null`, "--limit", String(TRIES)]], { note: "Clay listed no value of it. A record that has one:" });
        const some = ids!.exitCode === 0 && Array.isArray(obj(ids!.json).data) ? (obj(ids!.json).data as unknown[]).filter((x) => typeof x === "string" || typeof x === "number") : [];
        const [records] = some.length ? await clay.asked(ran, [["audiences", "records", "get", "--entity-type", select.entity, "--ids", some.join(",")]], { rows: true, note: "Its value isn't shown:" }) : [];
        const held = records ? data(records).map((r) => obj(r.fields)[select.id]).filter((v): v is string => typeof v === "string" && v !== "") : [];
        found.push(...new Set(held));
      }
      // Counting by a value nobody has says nothing about NotEqual.
      const tries = found.slice(0, TRIES).map((v) => ["audiences", "records", "search-count", "--entity-type", select.entity, "--filter", JSON.stringify(all(leaf(select.id, "Equal", v, select.entity)))]);
      if (tries.length) await clay.agree(tries.map((c) => hidden(c, found)), "A value that somebody has. It stops at the first one:");
      for (const [i, c] of tries.entries()) {
        if (!(counted(clay.run(ran, c, { rows: true, hide: found })) > 0)) continue;
        found.unshift(...found.splice(i, 1));
        break;
      }
    }
    const [held, ...others] = found;
    if (valueless) open.push(`the select field, because Clay didn't list its values (${said(values)})`);
    if (!select) open.push("on a select field, NotEqual null; NotEqual <value> alone; the two together, as #355 asks: not answered, because people and companies have no select field (try another client)");

    /** One field's counts, sent without a stop. They begin and end with its blanks and the total, and are compared with each other only. */
    interface Batch { kind: string; field: { entity: EntityType; id: string }; tests: string[][]; answers: Answer[]; moved?: true }
    const NOBODY = "greenware-check-held-by-nobody";
    const operators = ["Equal", "NotEqual", "NotEmpty", "Empty"] as const;
    const batches: Batch[] = [];
    // A yes that becomes a no, or a value another one, moves neither the blanks nor the total: so the first test is sent again at the end.
    if (flag) batches.push({ kind: "yes/no", field: flag, answers: [], tests: ["= true", ...YES_NO.slice(0, -1), "= true"].map((t) => count(flag.entity, yesNoTest(flag.id, t))) });
    if (text) batches.push({ kind: "text", field: text, answers: [], tests: [count(text.entity, `${text.id} != "${NOBODY}"`)] });
    if (select && !valueless) {
      const by = (...conditions: [string, unknown?][]) => ["audiences", "records", "search-count", "--entity-type", select.entity, "--filter", JSON.stringify(all(...conditions.map(([op, value]) => leaf(select.id, op, value, select.entity))))];
      const one = held ?? NOBODY;
      batches.push({
        kind: "select", field: select, answers: [], tests: [
          ...operators.map((op) => by([op, /Equal/.test(op) ? one : undefined])),
          // What #355 asks for whoever has a value that isn't fine: the last one is its exact form.
          by(["Equal", null]), by(["NotEqual", null]), by(["NotEqual", null], ["NotEqual", one]),
          ...(whole ? others : []).map((v) => by(["Equal", v])),
          by(["Equal", one]),
        ],
      });
    }
    const ends = (b: Batch) => [count(b.field.entity, `${b.field.id} is_null`), count(b.field.entity)];
    const commands = (b: Batch) => [...ends(b), ...b.tests, ...ends(b)];
    const reads = batches.flatMap(commands);
    if (reads.length) {
      await clay.agree(reads.map((c) => hidden(c, found)), `The last question. These ${reads.length} counts then run without a stop. If records change while a field is counted, that field's counts are sent again, at most twice.${select ? ` Clay may refuse some on the select field: that is an answer too.${held === undefined ? "" : " Its values are shown as <value 1> and so on."}` : ""}`, ` It may repeat: ${reads.length * (1 + REPEATS)} reads at most.`);
    }
    for (const b of batches) {
      for (let again = 0; ; again++) {
        b.answers = [];
        for (const c of commands(b)) {
          b.answers.push(clay.run(ran, c, { rows: true, ...(b.kind === "select" ? { hide: found } : {}) }));
          if (![0, 2].includes(b.answers.at(-1)!.exitCode)) break;
        }
        const n = b.answers.map(counted);
        const pairs = [[0, -2], [1, -1], ...(b.tests.length > 1 ? [[2, -3]] : [])] as [number, number][];
        const moved = n.length === commands(b).length && pairs.some(([x, y]) => Math.abs(n[x]! - n.at(y)!) > 0);
        if (!moved) break;
        if (again === REPEATS) {
          b.moved = true;
          break;
        }
        clay.io.say(`  Records changed while it counted. Counting the ${b.kind} field again:`);
      }
    }

    const wrong: string[] = [];
    const pattern: string[] = [];
    // The dropdown's own answers: what #355 can't use or simulated Clay does otherwise, the rest, and all of them in a few words.
    const bad: string[] = [];
    const good: string[] = [];
    const short: string[] = [];
    let compared = 0;
    /** The other kinds of field that have their answer, so that nobody counts them again for a dropdown's sake. */
    const answered: string[] = [];
    const lost = (b: Batch): string | null => {
      const last = b.answers.at(-1)!;
      return [0, 2].includes(last.exitCode) ? null : `Clay gave no usable answer (${said(last)})`;
    };
    /** Why a field's counts settle nothing, whatever they are. `at`: the counts it rests on. */
    const unsettled = (b: Batch, at: number[]): string | null => {
      const n = b.answers.map(counted);
      if (at.some((i) => b.answers.at(i)!.exitCode === 0 && Number.isNaN(n.at(i)!))) return "Clay answered a count without a number";
      if (b.moved) return `records changed during each of ${1 + REPEATS} tries`;
      if (n[0] === n[1]) return "it is blank on every record (try another client)";
      return n[0]! < ENOUGH ? few : null;
    };
    const ODD = "its counts don't add up";
    const ZERO = `Equal counts nobody by ${held === undefined ? "a made-up value, and Clay gave no real one" : "the values tried"}, so no value was really tested (try another client)`;
    const EITHER = "as many records are blank as it counted, so which ones it counted is unknown (try another client)";
    const compare = (live: Record<string, boolean>) => {
      compared++;
      answered.push("text");
      for (const [filter, counts] of Object.entries(live)) {
        const simulated = simulatedCounts(filter === "is empty" ? "is_null" : `!= "${NOBODY}"`);
        if (counts !== simulated) wrong.push(`${filter} on a text field: live Clay ${counts ? "counts" : "leaves out"} the blank records, simulated Clay ${simulated ? "counts them" : "leaves them out"}`);
      }
      pattern.push(`On a text field, blank counted by ${Object.entries(live).map(([k, v]) => `${k}: ${v ? "yes" : "no"}`).join(", ")}.`);
    };
    /** Why a yes/no or text field stays open before its counts are read. A refused filter says something, and is named. */
    const stuck = (b: Batch, filters: string[]): string | null => {
      const gone = lost(b);
      if (gone) return `the ${b.kind} field, because ${gone}`;
      const no = b.answers.find((a) => a.exitCode !== 0);
      if (no) {
        const which = filters.filter((_, i) => b.answers[2 + i]!.exitCode !== 0);
        for (const w of which) wrong.push(`${w} on a ${b.kind} field: live Clay refuses it (${said(no)}), simulated Clay takes it`);
        return which.length ? `the rest of the ${b.kind} field` : `the ${b.kind} field, because Clay refused another count it needs (${said(no)})`;
      }
      const why = unsettled(b, b.answers.map((_, i) => i));
      return why && `the ${b.kind} field, because ${why}`;
    };
    const shows = (x: number | undefined) => (x === undefined || Number.isNaN(x) ? "no count" : x);
    for (const b of batches) {
      const n = b.answers.map(counted);
      const [blank, every] = n as [number, number];
      if (b.kind === "yes/no") {
        const why = stuck(b, ["= true", ...YES_NO.slice(0, -1)]);
        const [, , yes, no, notYes, both, filled] = n as [number, number, number, number, number, number, number];
        clay.io.say(`  Yes/no field: ${shows(every)} ${b.field.entity}, = true ${shows(yes)}, = false ${shows(no)}, != true ${shows(notYes)}, is_null ${shows(blank)}, is_not_null ${shows(filled)}, = false and is_not_null ${shows(both)}`);
        if (why) open.push(why);
        else {
          compared++;
          answered.push("yes/no");
          const sides = yesNoSides({ all: every, yes, counts: [no, notYes, both, filled, blank] });
          for (const s of sides) if (s.live !== s.simulated) wrong.push(`${s.filter} on a yes/no field: live Clay counts ${s.live}, simulated Clay ${s.simulated}`);
          pattern.push(`On a yes/no field, ${[...new Set(sides.map((s) => s.live))].map((live) => `${live} counted by ${sides.filter((s) => s.live === live).map((s) => s.filter).join(", ")}`).join("; ")}.`);
        }
      } else if (b.kind === "text") {
        const why = stuck(b, ['!= "x"']);
        clay.io.say(`  Text field: ${shows(every)} ${b.field.entity}, != "x" ${shows(n[2])}, is empty ${shows(blank)}`);
        const live = why ? null : withBlanks(n[2]!, every - blank, blank);
        // Left out, or the only ones counted: with half of them blank both look the same.
        if (live === false && n[2] === blank) open.push(`the text field, because ${EITHER}`);
        else if (live !== null) compare({ '!= "x"': live, "is empty": true });
        else open.push(why ?? `the text field, because ${ODD}`);
      } else {
        const gone = lost(b);
        if (gone) {
          open.push(`the select field, because ${gone}`);
          continue;
        }
        const c = b.answers.slice(2);
        const [equal, not, filled, empty, isNull, notNull, both] = n.slice(2) as [number, number, number, number, number, number, number];
        const more = whole ? n.slice(9, -3) : [];
        const taken = operators.filter((_, i) => c[i]!.exitCode === 0);
        const refuses = operators.filter((op) => !taken.includes(op));
        const unsure = held === undefined && c.slice(0, 2).some((a) => a.exitCode !== 0);
        const asListed = !unsure && taken.join() === "Equal,NotEqual";
        const seen = (i: number) => (b.answers[i]!.exitCode === 0 ? shows(n[i]) : "refused");
        const V = held === undefined ? "<made-up value>" : "<value 1>";
        clay.io.say(`  Select field: ${shows(every)} ${b.field.entity}, is_null ${seen(0)}, Equal null ${seen(6)}, NotEqual null ${seen(7)}, Equal ${V} ${seen(2)}${more.map((_, i) => `, Equal <value ${i + 2}> ${seen(9 + i)}`).join("")}, NotEqual ${V} ${seen(3)}, NotEqual null and NotEqual ${V} together ${seen(8)}, NotEmpty ${seen(4)}, Empty ${seen(5)}`);
        pattern.push(`On a select field, live Clay ${[taken.length && `takes ${taken.join(", ")}`, refuses.length && `refuses ${refuses.join(", ")}`].filter(Boolean).join(" and ")}${unsure ? ", but it gave no value to count by, so refusing Equal or NotEqual may be about the value" : asListed ? ", as its reference says" : ", though its reference lists Equal and NotEqual alone of these"}.`);
        const off = [taken.includes("NotEmpty") && filled !== every - blank && "NotEmpty", taken.includes("Empty") && empty !== blank && "Empty"].filter(Boolean);
        if (off.length && !b.moved && blank >= 0) pattern.push(`What ${off.join(" and ")} counts there doesn't fit is_null.`);
        // Every value and the blanks are all there is. When they aren't, nothing here can be read off a difference.
        const sum = [equal, ...more].reduce((x, y) => x + y, blank);
        const base = [0, 1].some((i) => b.answers[i]!.exitCode !== 0) ? "Clay refused is_null or the total" : unsettled(b, [0, 1, 2, -3, -2, -1, ...more.map((_, i) => 9 + i)]) ?? (whole && !Number.isNaN(sum) && sum !== every ? ODD : null);
        const unanswered = new Map<string, string[]>();
        const leave = (what: string, why: string) => void unanswered.set(why, [...(unanswered.get(why) ?? []), what]);

        // #355's own form first: it is what the check is for. Anything but the filled ones with another value isn't what #355 needs.
        const pair = "NotEqual null and NotEqual <value>, the two together, as #355 asks";
        const asked = b.answers[8]!;
        if (asked.exitCode !== 0 && !(unsure && refuses.includes("NotEqual"))) {
          bad.push(`${pair}: Clay refuses it (${said(asked)}), and #355 needs it`);
          short.push("the two together, as #355 asks, are REFUSED");
        } else {
          const why = asked.exitCode !== 0 ? "Clay refused a filter and gave no value it surely takes" : refuses.includes("Equal") ? "Clay refused Equal" : base ?? unsettled(b, [8]);
          const rest = every - blank - equal;
          // With one value that everybody filled has, "nobody" is also what the right answer looks like.
          const doubt = why ?? (rest === 0 && both === 0 ? "every filled record has the same value (try another client)" : both === rest && equal === 0 ? ZERO : both === rest && rest === blank ? EITHER : null);
          if (doubt) leave("the two together, as #355 asks", doubt);
          else if (both === rest) {
            good.push(`${pair}: Clay counts only those with another value, so it leaves out the blanks`);
            short.push("the two together, as #355 asks, leave out the blanks");
          } else {
            const counts = both === rest + blank ? "those with another value and the blanks" : both === 0 ? "nobody" : both === every ? "everyone" : "something else";
            bad.push(`${pair}: Clay counts ${counts}, and #355 needs only those with another value`);
            short.push(`the two together, as #355 asks, count ${counts}`);
          }
        }

        const meets = (op: "Equal" | "NotEqual", at: number, count: number, meant: Who) => {
          const a = b.answers[at]!;
          if (a.exitCode !== 0) {
            if (op === "NotEqual") bad.push(`${op} null: Clay refuses it (${said(a)}), and #355 needs it`);
            else good.push(`${op} null: Clay refuses it (${said(a)})`);
            return void short.push(`${op} null is REFUSED`);
          }
          const why = base ?? unsettled(b, [at]);
          const who = why ? null : whoOf(count, every, blank, meant);
          if (!who || (who === meant && blank * 2 === every)) return leave(`${op} null`, why ?? (who ? EITHER : ODD));
          compared++;
          short.push(`${op} null counts ${who === meant ? "only " : ""}${who}`);
          const says = `${op} null: Clay accepts it ${who === meant ? `and counts only ${who}${op === "NotEqual" ? ", so it leaves out the blanks" : ""}` : who === "everyone" ? `but ignores it: it counts everyone${op === "NotEqual" ? ", so it keeps the blanks" : ""}` : "but counts nobody, filled or blank"}`;
          const simulated = simulatedNull(op, meant);
          if (who === simulated) good.push(says);
          else bad.push(`${says}. Simulated Clay counts ${simulated ?? "something else"}`);
        };
        meets("NotEqual", 7, notNull, "the filled ones");
        meets("Equal", 6, isNull, "the blank ones");

        if (refuses.includes("NotEqual") && !unsure) {
          bad.push(`NotEqual <value> alone: Clay refuses it (${said(c[1]!)}), and #355 needs it`);
          short.push("NotEqual <value> alone is REFUSED");
        } else {
          const why = unsure ? "Clay refused a filter and gave no value it surely takes" : refuses.includes("Equal") ? "Clay refused Equal" : base ?? unsettled(b, [3]) ?? (equal === 0 ? ZERO : null);
          const alone = why ? null : withBlanks(not, every - blank - equal, blank);
          if (alone === null || (!alone && not === blank)) leave("NotEqual <value> alone", why ?? (alone === null ? ODD : EITHER));
          else {
            compared++;
            short.push(`NotEqual <value> alone ${alone ? "keeps" : "leaves out"} the blanks`);
            const says = `NotEqual <value> alone: Clay ${alone ? "keeps" : "leaves out"} the blanks`;
            const simulated = simulatedFilterCounts("NotEqual", "x");
            if (alone === simulated) good.push(says);
            else bad.push(`${says}. Simulated Clay ${simulated ? "keeps" : "leaves out"} them`);
          }
        }
        for (const [why, what] of unanswered) {
          open.push(`on a select field, ${what.join("; ")}: not answered, because ${why}`);
          short.push(`not answered: ${what.join(", ")}`);
        }
      }
    }
    // What live Clay does comes first, and the dropdown before the rest: #355 waits for it.
    const dropdown = (says: string[], intro = "On a dropdown (select field)") => (says.length ? `${intro}: ${says.join(". ")}. ` : "");
    const seen = `${dropdown(good, bad.length ? "The rest of the dropdown" : undefined)}${pattern.join(" ")}`;
    const left = open.length ? `${compared || wrong.length || bad.length ? "Not everything was compared" : "Nothing was compared"}: ${open.join("; ")}. ` : "";
    // Another run for this client would find no dropdown either.
    const again = !!select || open.length > 1;
    const dropdownOpen = !select || open.some((x) => /select field/.test(x));
    const parts = open.length && dropdownOpen && answered.length ? ` The ${answered.join(" and ")} ${answered.length > 1 ? "fields are" : "field is"} answered${again ? "" : ", so don't run B12 again for this client: only one with a dropdown can settle the rest"}.` : "";
    const answer = `On a dropdown: ${short.length ? short.join("; ") : `not answered${select ? "" : ", because this client has none on people or companies"}`}.${parts}${wrong.length ? ` Elsewhere simulated Clay differs from live Clay: ${wrong.map((w) => w.split(":")[0]).join("; ")}.` : ""}`;
    if (bad.length || wrong.length) return { verdict: "fail", answer, why: `${dropdown(bad)}${wrong.length ? `Live and simulated Clay differ on ${wrong.join("; and on ")}. ` : ""}${left}${seen}`.trim() };
    if (open.length) return { verdict: "couldn't tell", answer, again, why: `${left}${seen}${seen ? " " : ""}To run it ${again ? "again" : "for a client that has a dropdown"}: bun scripts/release-checks.ts b --client <client> --only B12` };
    return { verdict: "pass", answer, why: `${dropdown(good)}Each filter that #355 and #359 use counts a blank in live Clay as it does in simulated Clay. ${pattern.join(" ")}` };
  });
}

/** One condition on a company or a person, as gw's own plans write it (#350). */
export function leaf(field: string, operator: string, value?: unknown, entity: EntityType = "companies"): Obj {
  const [root, entityType] = entity === "people" ? ["contact_entity_field_values", "CONTACT"] : ["account_entity_field_values", "ACCOUNT"];
  return { type: "BinOp", key: field, dataPath: [root, "field", field], operator, ...(value === undefined ? {} : { value }), entityType };
}
const all = (...items: Obj[]): Obj => ({ type: "GroupOp", combinationMode: "And", items });
