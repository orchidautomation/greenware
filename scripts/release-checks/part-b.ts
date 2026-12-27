/** Part B: live Clay, read only. Each check settles something an open pull request had to guess. */
import catalog from "../../src/clay/action-catalog.json" with { type: "json" };
import { type EntityType, matchFilter, runQuery } from "../../src/clay/twin-records.ts";
import { type Answer, type Clay, data, list, need, type Obj, obj, refusedBy, said, SOQL, within } from "./clay.ts";
import { type Check, NotRun, type Outcome, type Ran, type Recorder, saw } from "./record.ts";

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
    id: "B4", title: "Who owns the deals Clay holds", settles: "#369: exactly one deal field holds the owner's ID, both deal queries are accepted, and a deal's values sit under fields",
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
    id: "B11", title: "Whether not in counts records with a blank field", settles: "#359: gw tells people that a cut by not in keeps the records whose field is blank",
    otherwise: "Every list cut by not in loses the records with a blank field, without a word. Make a blank count as false for not in (outcome in src/core/cut-query.ts, #359), and have plans add `or <field> is_null`.",
  },
  empty: {
    id: "B12", title: "Which filters count a record whose field is blank", settles: "#355 and #359: = false, != true and != on a blank field count in live Clay as they do in simulated Clay, which the counts and warnings about who gets contacted rest on",
    otherwise: "Make simulated Clay count blanks as live Clay does (src/clay/twin-records.ts), then recheck every count and warning about who gets contacted that uses the filter named here (outcome in src/core/cut-query.ts).",
  },
  credits: {
    id: "B10", title: "The credit balance, before and after Part B", settles: "Part B cost nothing, and Clay reports data credits and action credits apart",
    otherwise: "Tell the maintainers which part spent: a check that says it is free isn't.",
  },
} satisfies Record<string, Check>;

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
/** The count in an answer. NaN, which equals nothing, when Clay refused or gave none. */
const counted = (a: Answer | undefined): number => {
  const n = a?.exitCode === 0 ? obj(a.json).count : undefined;
  return typeof n === "number" ? n : NaN;
};

/**
 * Whether simulated Clay counts a record whose field is blank: asked of its small workspace, with a field that none of
 * its people hold. Its realistic workspace refuses the negative filters on a blank instead of answering.
 */
const simulatedCounts = (type: "boolean" | "text", test: string): boolean =>
  runQuery(`select from people where release_check_blank ${test}`, () => new Map([["release_check_blank", type]])).ids.length > 0;

/** The same for one operator of a filter on a select field. */
const simulatedFilterCounts = (operator: string, value: string): boolean =>
  matchFilter("people", all(leaf("release_check_blank", operator, value, "people")), () => new Map([["release_check_blank", "select"]])).length > 0;

/** Whether `count` holds the blank records on top of the filled ones that match. Null when it fits neither. */
const withBlanks = (count: number, filled: number, blank: number): boolean | null => (count === filled + blank ? true : count === filled ? false : null);

/**
 * Which filters on a yes/no field count its blank records. `both` is how many are blank and `= true` at once: it tells
 * a blank that counts as true from one that counts as false. Null when the counts don't add up.
 */
export function yesNoPattern(n: { all: number; blank: number; yes: number; no: number; notYes: number; both: number }): Record<string, boolean> | null {
  const asYes = withBlanks(n.both, 0, n.blank);
  if (asYes === null || !(n.blank > 0)) return null;
  const yes = n.yes - (asYes ? n.blank : 0);
  const no = n.all - n.blank - yes;
  const [asNo, asNotYes] = [withBlanks(n.no, no, n.blank), withBlanks(n.notYes, no, n.blank)];
  return yes < 0 || no < 0 || asNo === null || asNotYes === null ? null : { "= true": asYes, "= false": asNo, "!= true": asNotYes, "is empty": true };
}
const words = (s: unknown) => String(s ?? "").replace(/([a-z\d])([A-Z])/g, "$1 $2").replace(/[\W_]+/g, " ").trim().toLowerCase();
const DAY = 86_400_000;

export async function partB(rec: Recorder, clay: Clay, before: Answer, gw: (args: string[]) => Promise<{ code: number | null; output: string }>, has: (command: string) => boolean): Promise<void> {
  const C = CHECKS_B;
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

  await rec.run(C.won, async (ran): Promise<Outcome> => {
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

  await rec.run(C.blanks, async (ran): Promise<Outcome> => {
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

  await rec.run(C.names, async (ran): Promise<Outcome> => {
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

  await rec.run(C.owners, async (ran): Promise<Outcome> => {
    const [fields, won, open] = await clay.asked(ran, [
      ["audiences", "fields", "list", "--entity-type", "deals", "--include-system"],
      ["audiences", "records", "search-ids", "--query", "select from opportunities where is_won = true", "--limit", "2"],
      ["audiences", "records", "search-ids", "--query", "select from opportunities where is_closed = false", "--limit", "2"],
    ]);
    const bad = refusedBy([fields!, won!, open!]);
    if (bad) return { verdict: "fail", why: `Clay refused one of the reads (${said(bad)}).` };
    const named = (re: RegExp) => data(fields!).filter((x) => [words(x.id), words(x.name)].some((w) => re.test(w)));
    const byId = named(/^(?:hubspot |crm |deal |opportunity |opp |sfdc |salesforce )?owner id$/);
    const owner = byId.length ? byId : named(/^(?:deal |opportunity )?owner$/);
    if (owner.length !== 1) return { verdict: "fail", why: `${owner.length} deal fields could hold the owner's ID; #369 needs exactly one.` };
    const dealIds = [won!, open!].flatMap((a) => (obj(a.json).data as unknown[] | undefined) ?? []).filter((x): x is string | number => typeof x === "string" || typeof x === "number");
    if (!dealIds.length) return { verdict: "couldn't tell", why: "Clay holds no won or open deal for this client, or gives their IDs in another shape." };
    const [deals] = await clay.asked(ran, [["audiences", "records", "get", "--entity-type", "deals", "--ids", dealIds.join(",")]], { rows: true });
    if (refusedBy([deals!])) return { verdict: "fail", why: `Clay refused to read the deals (${said(deals!)}).` };
    const at = data(deals!).filter((d) => id(owner[0]!) in obj(d.fields)).length;
    return at ? { verdict: "pass", why: `One owner field, both queries accepted, and ${at} of ${dealIds.length} deals carry the owner under fields.` } : { verdict: "fail", why: "The deals came back, but none carries the owner field under fields." };
  });

  await rec.run(C.users, async (ran): Promise<Outcome> => {
    const [users] = await clay.asked(ran, [["users", "list"]]);
    const some = data(need(users!, "list its users")).slice(0, 5).map(id).filter(Boolean);
    if (!some.length) return { verdict: "couldn't tell", why: "Clay lists no users here." };
    const links = await clay.asked(ran, some.map((u) => ["users", "external-ids", u]));
    const bad = refusedBy(links);
    if (bad) return { verdict: "fail", why: `Clay wouldn't say (${said(bad)}).` };
    const linked = links.filter((a) => list(obj(a.json).identities).some((x) => x.externalId)).length;
    return linked ? { verdict: "pass", why: `${linked} of the first ${some.length} Clay users are linked to a CRM owner.` } : { verdict: "fail", why: `None of the first ${some.length} Clay users is linked to a CRM owner.` };
  });

  await rec.run(C.filters, async (ran): Promise<Outcome> => {
    const list_ = ["audiences", "fields", "list", "--entity-type", "companies", "--include-system"];
    const [answer] = await clay.asked(ran, [list_]);
    const fields = data(need(answer!, "list the company fields"));
    const first = (...types: string[]) => fields.find((f) => types.includes(String(f.dataType)) && !f.isSystemField) ?? fields.find((f) => types.includes(String(f.dataType)));
    const count = (field: Obj, operator: string, value?: unknown) => ["audiences", "records", "search-count", "--entity-type", "companies", "--filter", JSON.stringify({ type: "GroupOp", combinationMode: "And", items: [leaf(id(field), operator, value)] })];
    const midnight = Date.parse(`${new Date(Date.now() - 30 * DAY).toISOString().slice(0, 10)}T00:00:00Z`);
    // Each set of filters splits the companies: together they must count every one once.
    const sets = [
      ["yes/no", first("boolean"), (f: Obj) => [count(f, "True"), count(f, "False")]],
      ["number", first("number", "currency"), (f: Obj) => [count(f, "GreaterThanOrEqual", 100), count(f, "LessThan", 100), count(f, "Empty")]],
      ["date", first("date"), (f: Obj) => [count(f, "After", new Date(midnight - 1).toISOString()), count(f, "Before", new Date(midnight).toISOString()), count(f, "Empty")]],
    ] as const;
    const there = sets.filter(([, f]) => f);
    const commands = [["audiences", "records", "search-count", "--entity-type", "companies"], ...there.flatMap(([, f, of]) => of(f!))];
    const answers = await clay.asked(ran, commands);
    const n = (a: Answer | undefined) => (a?.exitCode === 0 ? Number(obj(a.json).count) : NaN);
    refusedBy(answers);
    const total = n(answers[0]);
    const problems: string[] = [];
    let at = 1;
    let empty = 0;
    for (const [type, f, of] of there) {
      const part = answers.slice(at, (at += of(f!).length));
      const refused = part.find((a) => a.exitCode !== 0);
      const sum = part.reduce((s, a) => s + n(a), 0);
      if (refused) problems.push(`Clay refused a ${type} filter (${said(refused)})`);
      // A box nobody ticked or unticked may be in neither count.
      else if (type === "yes/no" ? sum > total : sum !== total) problems.push(`the ${type} filters count ${sum} of ${total} companies`);
      else if (part.slice(0, 2).every((a) => n(a) === 0)) empty++;
    }
    if (problems.length) return { verdict: "fail", why: `${problems.join("; ")}.` };
    const missing = sets.filter(([, f]) => !f).map(([t]) => t);
    if (missing.length || empty || !total) return { verdict: "couldn't tell", why: `Nothing was refused, but ${missing.length ? `companies have no ${missing.join(" or ")} field` : "a field is blank on every company"}, so not every type was tested.` };
    return { verdict: "pass", why: `All three types were accepted, and each set adds up to the ${total} companies.` };
  });

  await rec.run(C.agent, async (ran): Promise<Outcome> => {
    const [found] = await clay.asked(ran, [["claygents", "list"]]);
    const agents = data(need(found!, "list its Claygents")).slice(0, 5).map(id).filter(Boolean);
    if (!agents.length) return { verdict: "couldn't tell", why: "This client has no saved Claygent." };
    const answers = await clay.asked(ran, agents.map((a) => ["claygents", "get", a]));
    const read = answers.filter((a) => a.exitCode === 0);
    const bad = refusedBy(answers);
    if (bad && !read.length) return { verdict: "fail", why: `Clay wouldn't show one (${said(bad)}).` };
    if (read.some((a) => !Array.isArray(obj(a.json).tools))) return { verdict: "fail", why: "A Claygent came back without its list of tools." };
    const keys = read.flatMap((a) => list(obj(a.json).tools)).filter((t) => t.type === "integration").map((t) => String(t.key));
    if (!keys.length) return { verdict: "couldn't tell", why: `None of the ${read.length} Claygents read has an integration tool, so no key was seen.` };
    const known = new Set((catalog.actions as { key: string }[]).map((a) => a.key));
    const strange = keys.filter((k) => !known.has(k)).length;
    return strange ? { verdict: "fail", why: `${strange} of ${keys.length} tool keys aren't in gw's copy of Clay's action list.` } : { verdict: "pass", why: `All ${keys.length} tool keys are in gw's copy of Clay's action list.` };
  });

  await rec.run(C.published, async (ran): Promise<Outcome> => {
    const [functions] = await clay.asked(ran, [["functions", "list", "--filter", "source=custom", "--limit", "100"]]);
    const wf = data(need(functions!, "list its functions")).map(id).find((x) => x.startsWith("workflow:"))?.slice("workflow:".length);
    if (!wf) return { verdict: "couldn't tell", why: "This client has no published workflow function." };
    const [workflow] = await clay.asked(ran, [["workflows", "get", wf]]);
    const snapshot = obj(need(workflow!, "show the function").json).publishedSnapshotId;
    if (typeof snapshot !== "string") return { verdict: "fail", why: "Clay lists the function as published, but gives no published snapshot for it." };
    const [published, draft] = await clay.asked(ran, [["workflows", "snapshots", "get", wf, snapshot], ["workflows", "graph", "get", wf, "--mode", "full"]]);
    if (refusedBy([published!])) return { verdict: "fail", why: `Clay wouldn't show the snapshot (${said(published!)}).` };
    const steps = list(obj(published!.json).nodes);
    const tools = steps.filter((s) => s.nodeType === "tool");
    if (!steps.length) return { verdict: "fail", why: "The snapshot came back without steps." };
    if (!tools.length) return { verdict: "couldn't tell", why: `The snapshot shows its ${steps.length} steps, but none is a tool step.` };
    const bare = tools.filter((s) => ![...within(s)].some((x) => typeof x.actionKey === "string" || typeof x.tableId === "string" || typeof x.toolId === "string" || typeof x.workflowId === "string"));
    const same = new Set(list(obj(draft!.json).nodes).map(id));
    return bare.length ? { verdict: "fail", why: `${bare.length} of ${tools.length} tool steps don't say what they run.` } : { verdict: "pass", why: `All ${tools.length} tool steps say what they run; ${steps.filter((s) => same.has(id(s))).length} of ${steps.length} steps are in the draft too.` };
  });

  await rec.run(C.build, async (ran): Promise<Outcome> => {
    const all = [["client reps", ["client", "reps", clay.client.id]], ["client audience map", ["client", "audience", "map", clay.client.id]], ["client sheet", ["client", "sheet", clay.client.id]]] as const;
    const here = all.filter(([name]) => has(name));
    if (!here.length) throw new NotRun("This build has none of gw client reps (#369), gw client audience map (#355) and gw client sheet (#359).");
    await clay.agree(here.map(([, args]) => `gw ${args.join(" ")}`), "These only read Clay. They may save what they read in the client's folder of your factory.");
    const verdicts: string[] = [];
    for (const [name, args] of here) {
      const r = await gw([...args]);
      clay.io.say(r.output);
      ran.push({ command: `gw ${args.join(" ")}`, exitCode: r.code ?? -1, answer: "(shown on screen only: it names people and rules)" });
      const v = r.code === 0 ? await saw(clay.io, `  Does ${name} match what you know of this client?`) : "fail";
      verdicts.push(v);
      ran[ran.length - 1]!.answer += ` ${v}`;
    }
    const failed = verdicts.filter((v) => v === "fail").length;
    return { verdict: failed ? "fail" : verdicts.includes("couldn't tell") || here.length < all.length ? "couldn't tell" : "pass", why: `${here.map(([n], i) => `gw ${n}: ${verdicts[i]}`).join("; ")}${here.length < all.length ? `; not in this build: ${all.filter((x) => !here.includes(x)).map(([n]) => n).join(", ")}` : ""}.` };
  });

  await rec.run(C.not, async (ran): Promise<Outcome> => {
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
    const [not] = await clay.asked(ran, [count(`${fields[at]} not in ("greenware-check-held-by-nobody")`)], { note: "The same count with a value nobody holds left out:" });
    if (refusedBy([not!])) return { verdict: "fail", why: `Clay refused a count with not in (${said(not!)}).` };
    const [blank, matched] = [n(blanks[at]), n(not)];
    if (matched === total) return { verdict: "pass", why: `Blanks match not in: all ${total} companies counted, ${blank} of them with the field blank.` };
    if (matched === total - blank) return { verdict: "fail", why: `Blanks do NOT match not in: ${matched} of ${total} companies counted, without the ${blank} whose field is blank.` };
    return { verdict: "couldn't tell", why: `${matched} of ${total} companies counted with ${blank} blank, which fits neither answer. The records may have changed in between.` };
  });

  await rec.run(C.empty, async (ran): Promise<Outcome> => {
    const MOST = 8;
    // With only a blank or two, one record that changes looks like a blank counted the other way.
    const ENOUGH = 5;
    const entities: EntityType[] = ["people", "companies"];
    const lists = await clay.asked(ran, entities.map((e) => ["audiences", "fields", "list", "--entity-type", e, "--include-system"]), { rows: true, note: "Clay's help names no cost for these reads, and this hasn't been tried live. B10 compares the balance." });
    const fields = lists.flatMap((a, i) => data(need(a, `list the fields of ${entities[i]}`)).filter((f) => /^[A-Za-z]\w*$/.test(id(f))).map((f) => ({ entity: entities[i]!, id: id(f), name: String(f.name ?? ""), type: String(f.dataType), own: !f.isSystemField })));
    // The client's own fields first: those are blank more often than Clay's.
    const some = (type: string) => fields.filter((f) => f.type === type).sort((a, b) => Number(b.own) - Number(a.own)).slice(0, MOST);
    const looked = [...some("boolean"), ...some("text"), ...some("select")];
    if (!looked.length) return { verdict: "couldn't tell", why: "People and companies have no yes/no, text or select field here. Try another client." };
    const count = (entity: string, where = "") => ["audiences", "records", "search-count", "--query", `count from ${entity}${where && ` where ${where}`}`];
    const first = await clay.asked(ran, [...entities.map((e) => count(e)), ...looked.map((f) => count(f.entity, `${f.id} is_null`))], { rows: true, note: "Which of these fields are blank on some records and not on others:" });
    const total = Object.fromEntries(entities.map((e, i) => [e, counted(need(first[i]!, `count the ${e}`))]));
    const no = refusedBy(first);
    const sized = looked.map((f, i) => ({ ...f, blank: counted(first[entities.length + i]) }));
    const blanks = sized.filter((f) => f.blank > 0 && f.blank < total[f.entity]!);
    const best = (type: string) => {
      const these = blanks.filter((f) => f.type === type);
      const enough = these.filter((f) => f.blank >= ENOUGH);
      return enough.length ? enough : these;
    };
    const flags = best("boolean");
    const text = best("text")[0];
    // What Clay refuses on a select field shows on any of them; whether NotEqual counts a blank only on one with blanks.
    const select = best("select")[0] ?? sized.find((f) => f.type === "select");
    let flag = flags[0];
    if (flags.length > 1) {
      clay.io.say("\n  These yes/no fields are blank on some records:");
      flags.forEach((f, i) => clay.io.say(`  ${i + 1}. ${JSON.stringify(f.name)} on ${f.entity}: ${f.blank} of ${total[f.entity]} blank`));
      flag = flags[Number(((await clay.io.ask("  Which one shall be counted? Any will do. Type its number: ")) ?? "").trim() || NaN) - 1];
    }
    const open: string[] = [];
    const none = `field was found that is blank on some records and filled on others${no ? `, and Clay refused is_null on one (${said(no)})` : ""} (try another client)`;
    if (!flag) open.push(flags.length ? "you picked no yes/no field" : `no yes/no ${none}`);
    if (!text) open.push(`no text ${none}`);
    const NOBODY = '!= "greenware-check-held-by-nobody"';
    // A value it really holds. Clay's help doesn't list select fields for this read: without one, a refused Equal may mean the value.
    const values = select ? (await clay.asked(ran, [["audiences", "fields", "list-values", select.id, "--entity-type", select.entity, "--limit", "5"]], { rows: true, note: "One value of a select field, to count by:" }))[0]! : undefined;
    if (values) refusedBy([values]);
    const one = values && data(values).find((v) => typeof v.value === "string" && v.value !== "");
    const held = one && String(one.value);
    const operators = ["Equal", "NotEqual", "NotEmpty", "Empty"] as const;
    const filter = (x: { entity: EntityType; id: string }, o: string) => ["audiences", "records", "search-count", "--entity-type", x.entity, "--filter", JSON.stringify(all(leaf(x.id, o, /Equal/.test(o) ? (held ?? "greenware-check-held-by-nobody") : undefined, x.entity)))];
    /** Every record is a yes, a no or blank (or the value, another one or blank). Counting these again at the end shows whether any changed. */
    const again = (x: { entity: EntityType; id: string }) => [count(x.entity, `${x.id} is_null`), count(x.entity)];
    const steady = (x: { entity: EntityType; blank: number }, blank: number, every: number) => blank === x.blank && every === total[x.entity];
    const ofFlag = flag ? [...["= true", "= false", "!= true", `is_null and ${flag.id} = true`, "= true"].map((t) => count(flag.entity, `${flag.id} ${t}`)), ...again(flag)] : [];
    const ofText = text ? [count(text.entity, `${text.id} ${NOBODY}`), ...again(text)] : [];
    const ofSelect = select ? [...[...operators, "Equal"].map((o) => filter(select, o)), ...again(select)] : [];
    const commands = [...ofFlag, ...ofText, ...ofSelect];
    const answers = commands.length ? await clay.asked(ran, commands, { rows: true, note: `The same records, by each filter:${select ? " (Clay may refuse some on the select field. That is an answer too.)" : ""}` }) : [];
    refusedBy(answers);
    const [f, t, c] = [answers.slice(0, ofFlag.length), answers.slice(ofFlag.length, ofFlag.length + ofText.length), answers.slice(ofFlag.length + ofText.length)];
    const wrong: string[] = [];
    const pattern: string[] = [];
    let compared = 0;
    const compare = (type: "boolean" | "text", live: Record<string, boolean>) => {
      const kind = type === "boolean" ? "yes/no" : "text";
      compared++;
      for (const [filter, counts] of Object.entries(live)) {
        const simulated = simulatedCounts(type, filter === "is empty" ? "is_null" : filter === '!= "x"' ? NOBODY : filter);
        if (counts !== simulated) wrong.push(`${filter} on a ${kind} field: live Clay ${counts ? "counts" : "leaves out"} the blank records, simulated Clay ${simulated ? "counts them" : "leaves them out"}`);
      }
      pattern.push(`On a ${kind} field, blank counted by ${Object.entries(live).map(([k, v]) => `${k}: ${v ? "yes" : "no"}`).join(", ")}.`);
    };
    const refused = (kind: string, part: Answer[], filters: string[]): boolean => {
      const no = part.find((a) => a.exitCode !== 0);
      if (!no) return false;
      // Only a filter gw itself writes says something by being refused.
      const which = filters.filter((_, i) => part[i]!.exitCode !== 0);
      for (const w of which) wrong.push(`${w} on a ${kind} field: live Clay refuses it (${said(no)}), simulated Clay takes it`);
      open.push(which.length ? `the rest of the ${kind} field` : `the ${kind} field, because Clay refused another count it needs (${said(no)})`);
      return true;
    };
    const moved = "the counts don't add up, so records may have changed in between: run this part again";
    if (flag && !refused("yes/no", f, ["= true", "= false", "!= true"])) {
      const [yes, no, notYes, both, yesAgain, blank, every] = f.map(counted) as [number, number, number, number, number, number, number];
      clay.io.say(`  Yes/no field: ${every} ${flag.entity}, = true ${yes}, = false ${no}, != true ${notYes}, is empty ${blank}`);
      const live = steady(flag, blank, every) && yes === yesAgain ? yesNoPattern({ all: every, blank, yes, no, notYes, both }) : null;
      if (live) compare("boolean", live);
      else open.push(`on the yes/no field ${moved}`);
    }
    if (text && !refused("text", t, ['!= "x"'])) {
      const [not, blank, every] = t.map(counted) as [number, number, number];
      clay.io.say(`  Text field: ${every} ${text.entity}, != "x" ${not}, is empty ${blank}`);
      const live = steady(text, blank, every) ? withBlanks(not, every - blank, blank) : null;
      if (live !== null) compare("text", { '!= "x"': live, "is empty": true });
      else open.push(`on the text field ${moved}`);
    }
    if (!select) pattern.push("People and companies have no select field.");
    else {
      const taken = operators.filter((_, i) => c[i]!.exitCode === 0);
      const unsure = held === undefined && c.slice(0, 2).some((a) => a.exitCode !== 0);
      const refuses = operators.filter((o) => !taken.includes(o));
      const asListed = !unsure && taken.join() === "Equal,NotEqual";
      const [equal, not, filled, empty, equalAgain, blank, every] = c.map(counted) as [number, number, number, number, number, number, number];
      const still = steady(select, blank, every);
      clay.io.say(`  Select field: ${every} ${select.entity}, ${operators.map((o, i) => `${o} ${c[i]!.exitCode === 0 ? counted(c[i]) : "refused"}`).join(", ")}, is_null ${Number.isNaN(blank) ? "refused" : blank}`);
      pattern.push(`On a select field, live Clay ${[taken.length && `takes ${taken.join(", ")}`, refuses.length && `refuses ${refuses.join(", ")}`].filter(Boolean).join(" and ")}${unsure ? ", but it gave no value to count by, so refusing Equal or NotEqual may be about the value" : asListed ? ", as its reference says" : ", though its reference lists Equal and NotEqual alone of these"}.`);
      const off = [taken.includes("NotEmpty") && filled !== every - blank && "NotEmpty", taken.includes("Empty") && empty !== blank && "Empty"].filter(Boolean);
      if (off.length && still) pattern.push(`What ${off.join(" and ")} counts there doesn't fit is_null.`);
      const mixed = blank > 0 && blank < every;
      const live = still && mixed && equal === equalAgain && (!one || equal === one.count) ? withBlanks(not, every - blank - equal, blank) : null;
      if (refuses.includes("NotEqual") && !unsure) pattern.push("Blanks weren't compared there, because Clay refuses NotEqual.");
      else if (live === null) {
        const because = unsure ? "Clay refused a filter and gave no value it surely takes" : Number.isNaN(blank) || Number.isNaN(select.blank) ? "Clay gave no count for is_null" : refuses.includes("Equal") ? "Clay refused Equal" : still && !mixed ? "it is blank on no record or on all of them (try another client)" : moved;
        open.push(`whether NotEqual counts a blank on the select field: ${because}`);
      } else {
        compared++;
        pattern.push(`Blank counted by NotEqual: ${live ? "yes" : "no"}.`);
        const simulated = simulatedFilterCounts("NotEqual", "x");
        if (live !== simulated) wrong.push(`NotEqual on a select field: live Clay ${live ? "counts" : "leaves out"} the blank records, simulated Clay ${simulated ? "counts them" : "leaves them out"}`);
      }
    }
    const seen = pattern.length ? ` ${pattern.join(" ")}` : "";
    if (wrong.length) return { verdict: "fail", why: `Live and simulated Clay differ on ${wrong.join("; and on ")}.${open.length ? ` Not compared: ${open.join("; ")}.` : ""}${seen}` };
    if (open.length) return { verdict: "couldn't tell", why: `${compared ? "What was compared agrees, but not everything was" : "Nothing was compared"}: ${open.join("; ")}.${seen}` };
    return { verdict: "pass", why: `Live and simulated Clay agree on which filters count a blank field.${seen}` };
  });

  await rec.run(C.credits, async (ran): Promise<Outcome> => {
    const [after] = await clay.asked(ran, [["credits", "balance"]]);
    const [was, is] = [before, after!].map((a) => obj(a.json));
    if (before.exitCode !== 0 || after!.exitCode !== 0) return { verdict: "couldn't tell", why: `Clay didn't give the balance (${said(before)}, then ${said(after!)}).` };
    if (typeof is!.balance !== "number") return { verdict: "fail", why: "Clay's balance isn't a number." };
    const moved = (["balance", "actionExecutionBalance"] as const).map((k) => Number(was![k] ?? 0) - Number(is![k] ?? 0));
    const apart = typeof is!.actionExecutionBalance === "number";
    if (moved.some((m) => m > 0)) return { verdict: "fail", why: `Since Part B began the balance fell by ${moved[0]} data and ${moved[1]} action credits. Someone else's runs in this workspace count too.` };
    return { verdict: apart ? "pass" : "couldn't tell", why: `Nothing was spent.${apart ? " Data and action credits are reported apart." : " This plan shows no separate action credits."}` };
  });
}

/** One condition on a company or a person, as gw's own plans write it (#350). */
export function leaf(field: string, operator: string, value?: unknown, entity: EntityType = "companies"): Obj {
  const [root, entityType] = entity === "people" ? ["contact_entity_field_values", "CONTACT"] : ["account_entity_field_values", "ACCOUNT"];
  return { type: "BinOp", key: field, dataPath: [root, "field", field], operator, ...(value === undefined ? {} : { value }), entityType };
}
const all = (item: Obj): Obj => ({ type: "GroupOp", combinationMode: "And", items: [item] });
