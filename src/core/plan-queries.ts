import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import catalog from "../clay/action-catalog.json" with { type: "json" };
import { publishedObject } from "../clay/soql-fields.ts";
import { hole, holesIn, parseSoql, RECORD_ID, resolveField, soqlApart, soqlDoubts, soqlLeftOut, soqlNever, soqlProblems, type SoqlQuery, soqlSides, soqlTests, soqlWanted, STAYS, withSubqueries } from "../clay/soql.ts";
import { simulatedLookupGap, simulatedObjects, simulatedSoqlGaps } from "../clay/twin-crm.ts";
import type { LedgerCall } from "./ledger.ts";
import { loadRequirements } from "./requirements.ts";
import { QuestionsFile } from "./schemas.ts";
import { type PlanNode, primitiveNodes } from "./standard-constraints.ts";

/**
 * What a plan's CRM and message steps can get wrong that only Build used to find (ORCHID-776).
 *
 * The rule: a plan is refused only when the step, as the plan writes it, is certain to fail or do the wrong thing on
 * real Salesforce, HubSpot, Outreach or Slack. A good play that gets stuck is worse than a bad query Build finds, so
 * whatever this can't read, doesn't know or only suspects passes, and is a line at Gate A (`planQueryNotes`).
 */
const SOQL_ACTION = "salesforce-lookup-via-soql";
const ACTIONS = new Set(catalog.actions.map((a) => a.key));

interface PlanQuery {
  /** How messages name the step: `node 3 (Find won deals)`. */
  step: string;
  name: string;
  node: PlanNode;
  /** What the plan has where each hole is, by its last name: `company` for `{{row.company}}`. */
  filled: string[];
  parsed: SoqlQuery;
  /** This is the query the step runs, so a mistake in it is certain to reach Salesforce. */
  certain: boolean;
}

const read = (dir: string, name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
const nameOf = (n: PlanNode) => (/^[^:`\n]*:\s*([^,;`\n(]+)/.exec(n.text)?.[1] ?? "").trim();
const label = (n: PlanNode) => `node ${n.n}${nameOf(n) ? ` (${nameOf(n)})` : ""}`;
const mentions = (text: string, name: string) => new RegExp(`(?<![A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_])`, "i").test(text);

/** What a text has in backticks or a code block, and what stands on each side of it. */
interface Span {
  text: string;
  before: string;
  after: string;
  /** Written as the step's `soql_query` input. */
  named: boolean;
}
const spans = (text: string): Span[] =>
  [...text.matchAll(/```[^\n]*\n([\s\S]*?)```|`([^`]+)`/g)].map((m) => {
    const inside = (m[1] ?? m[2]!).trim();
    const input = /^soql_query\s*[:=]\s*(["']?)([\s\S]*)\1$/i.exec(inside);
    return { text: input ? input[2]!.trim() : inside, before: text.slice(Math.max(0, m.index - 60), m.index), after: text.slice(m.index + m[0].length, m.index + m[0].length + 60), named: !!input };
  });
/** A SELECT, but not a sentence that starts with that word: "Select one owner from the list". */
function isQuery(text: string): boolean {
  const m = /^(select)\s([\s\S]*?)\s(from)\s+(\S+)/i.exec(text);
  if (!m) return false;
  if (m[1] === "SELECT" && m[3] === "FROM") return true;
  return !/^(?:the|an?|each|every|this|that|these|those|our|your|their|its|all|any)$/i.test(m[4]!) && !/^\w+ \w+ \w+/.test(m[2]!) && !/^(?:one|the|an?|all|any|each|every|only)\s/i.test(m[2]!);
}
/** Right before a query, this says the step doesn't run it. */
const NOT_THIS = /\b(?:(?:not|never|instead of|rather than|unlike|avoid(?:s|ing)?|replac(?:es|ing)|(?:old|previous|earlier|wrong)(?: query)?)[:,]?|(?:do not|must not|cannot|never|no longer|\w+n[’']t)\b[^.;:\n`]{0,30})\s*$/i;
/** And right after it: `SELECT * FROM Account` isn't allowed. */
const NOT_THAT = /^[\s,)]*(?:which |that |it )?(?:(?:is|are|was|would be|will be)(?: not|n[’']t| never)? (?:wrong|invalid|refused|rejected|forbidden|unsupported|illegal|broken)|(?:is|are|was|would be) (?:not|never) (?:allowed|valid|supported|soql|right|correct|ok|permitted|legal)|(?:is|are|was|would|wo|ca|do|does)n[’']t (?:be )?(?:allowed|valid|supported|soql|right|correct|ok|permitted|legal|work)|(?:would |will )?fails?|(?:would |will )?never works?|does not work|will not work|would not work|cannot work)\b/i;

/** The kinds of step that call no action, whatever their text names. */
const NO_ACTION = /^\W*(?:code|agent|claygent|conditional|merge|delay|trigger|search)(?:\s+(?:step|node))?\s*(?:[^\w\s]|$)/i;
/** The one action a step runs: the first its text names, as a plan writes a tool. Null for a step that only mentions one. */
function actionOf(n: PlanNode): string | null {
  if (NO_ACTION.test(n.text)) return null;
  const keys = [...n.text.matchAll(/(?<![\w-])[a-z][a-z0-9]*(?:-[a-z0-9]+)+(?![\w-])/g)].map((m) => m[0]);
  const key = keys.find((k) => ACTIONS.has(k)) ?? null;
  // `create-object` is Salesforce's key; a plan may use it loosely for another CRM.
  if (key && /^(?:create|update|upsert)-object$/.test(key) && /hubspot|dynamics|activecampaign|marketo|pipedrive|zoho|attio|notion/i.test(n.text) && !/salesforce/i.test(n.text)) return null;
  return key;
}

/** A step that sends a query to Salesforce, by its action or, where the plan leaves that to verify, as a SOQL tool. */
const isLookup = (n: PlanNode): boolean => actionOf(n) === SOQL_ACTION || (actionOf(n) === null && /^\W*tool\b/i.test(n.text) && /\bsoql\b/i.test(withoutQueries(n.text)) && /salesforce/i.test(n.text));

/**
 * A plan's query with a hole for each value a step fills in, however the plan writes one: {{domain}}, {domain},
 * ${domain}, $.fields.domain, <domain>, [domain], :domain, @domain, %s or ?.
 */
function fillIn(query: string): { text: string; filled: string[] } {
  const filled: string[] = [];
  let text = "";
  let quoted = false;
  const take = (re: RegExp, at: number) => {
    re.lastIndex = at;
    return re.exec(query);
  };
  for (let at = 0; at < query.length; ) {
    const c = query[at]!;
    if (quoted && c === "\\" && /['\\]/.test(query[at + 1] ?? "")) {
      text += query.slice(at, (at += 2));
      continue;
    }
    if (c === "'") quoted = !quoted;
    const whole = quoted && /['%]/.test(text.at(-1) ?? ""); // the start of a quoted value
    const m =
      c === "{" ? take(/\{\{([^{}]*)\}\}|\{([^{}]*)\}/y, at)
      : c === "$" ? take(/\$\{([^{}]*)\}|\$\.([\w.[\]*]*\w)|\$([A-Za-z_]\w*)/y, at)
      : c === "<" ? (quoted || !afterField(text.slice(-200)) ? take(/<([A-Za-z_$][^<>'=]*)>/y, at) : null)
      : c === "[" ? (quoted && !whole ? null : take(quoted ? /\[([^[\]'=<>]*)\](?=['%])/y : /\[([^[\]'=<>]*)\]/y, at))
      : c === "%" ? take(quoted ? (whole ? /%(?:\((\w+)\))?s(?=['%])/y : /%\((\w+)\)s/y) : /%(?:\((\w+)\))?[sd]\b/y, at)
      : quoted ? null
      : c === ":" ? take(/:([A-Za-z_][\w.]*)/y, at)
      : c === "@" ? take(/@([A-Za-z_][\w.]*)/y, at)
      : c === "?" ? take(/\?/y, at)
      : null;
    if (!m) {
      text += c;
      at++;
      continue;
    }
    // LAST_N_DAYS:n keeps its colon.
    if (c === ":" && /\w/.test(text.at(-1) ?? "")) text += ":";
    text += hole(filled.length);
    const inside = m.slice(1).find((g) => g !== undefined) ?? "";
    filled.push(inside.split("|")[0]!.match(/[A-Za-z_]\w*/g)?.at(-1) ?? "");
    at += m[0].length;
  }
  return { text, filled };
}
/** Whether what comes next compares a field: `WHERE CloseDate <TODAY` is no placeholder. */
const afterField = (text: string) => /(?:\b(?:WHERE|AND|OR|NOT)\b|\()\s*(?!(?:NOT|SELECT)\b)[A-Za-z_][\w.]*\s*$/i.test(text) || /\)\s*$/.test(text);

function queriesOf(nodes: PlanNode[]): { written: PlanQuery[]; unwritten: PlanNode[] } {
  const written: PlanQuery[] = [];
  const unwritten: PlanNode[] = [];
  for (const node of nodes) {
    const looksUp = isLookup(node);
    // A code step may write the query another step runs, or quote another database's: it is read, never refused.
    if (!looksUp && !/\bsoql\b|salesforce-lookup-via-soql/i.test(node.text)) continue;
    const all = spans(node.text).filter((s) => (s.named || isQuery(s.text)) && !NOT_THIS.test(s.before) && !NOT_THAT.test(s.after));
    const own = all.some((s) => s.named) ? all.filter((s) => s.named) : all;
    const readable = own.filter((s) => isQuery(s.text) && !/…|\.\.\./.test(s.text));
    if (looksUp && (!own.length || readable.length < own.length)) unwritten.push(node);
    const queries = readable.map((s) => {
      const { text, filled } = fillIn(s.text);
      return { step: label(node), name: nameOf(node) || label(node), node, filled, parsed: parseSoql(text, { plan: true }) };
    });
    // Of several, one that is fine may be the one the step runs.
    const certain = looksUp && (own.some((s) => s.named) || queries.every((q) => soqlProblems(q.parsed).length > 0));
    written.push(...queries.map((q) => ({ ...q, certain })));
  }
  return { written, unwritten };
}

export function planQueryErrors(dir: string): string[] {
  const nodes = primitiveNodes(read(dir, "plan.md"));
  const research = `${read(dir, "research.md")}\n${read(dir, "requirements.json")}`;
  const errors: string[] = [];
  for (const q of queriesOf(nodes).written) {
    if (!q.certain) continue;
    for (const e of soqlProblems(q.parsed)) {
      const value = /compares it with "([^"]+)"/.exec(e.message)?.[1];
      const more = value && mentions(research, value) ? ` Research names ${JSON.stringify(value)}, but a value read from Clay's own data is no proof of what Salesforce stores: use Salesforce's own name for it, marked as a guess until someone confirms it, or read it from the Clay field Research found it in.` : "";
      errors.push(`plan.md: Salesforce would refuse or never match the query of ${q.step} under "## Primitives": ${e.message}.${more}${e.fix ? ` Instead: ${e.fix}` : ""}`);
    }
  }
  for (const n of nodes) for (const x of inputFindings(n)) if (x.certain) errors.push(`plan.md: ${label(n)} under "## Primitives" sets ${x.input} to ${JSON.stringify(x.value)}: ${x.why}`);
  return [...new Set(errors)];
}

// ── Other lookups, writes and messages ──

/** The inputs a node names with a value, from backticked `Input: value` or `Input = value`. */
const inputsOf = (n: PlanNode): [string, string][] =>
  spans(n.text).flatMap((s): [string, string][] => {
    const m = s.named || isQuery(s.text) ? null : /^([\w]+(?:\\?\|[\w.]+)?)\s*[:=]\s*(\S.*)$/.exec(s.text);
    return m ? [[m[1]!.replace("\\|", "|"), m[2]!.trim().replace(/^(["'])(.*)\1$/, "$2")]] : [];
  });
/** An address written out, and nothing else: not a variable, a path or a description of one. */
const isEmail = (value: string) => /^[^\s@{}<>[\]$:]+@[^\s@{}<>[\]$:]+\.[a-z]{2,}$/i.test(value);
const isNumber = (value: string) => /^\d+$/.test(value);
/** A word in capitals, such as USEREMAIL, is a stand-in. */
const isSlackId = (value: string) => /^(?=.*\d)[UW][A-Z0-9]{7,}$/.test(value);
/** Reads like a value a step fills in, or a description of an ID, rather than the value itself. */
const refers = (value: string) => /[${}<>[\]]|\bids?\b|\w\.\w|Id\b|_id\b|\b(?:owner|user|account|contact|lead|record|node|step|from|the)\b/i.test(value);
const saysEmail = (value: string) => !isEmail(value) && /e-?mail(?:_?address)?\W*$/i.test(value);

interface InputFinding {
  input: string;
  value: string;
  why: string;
  certain: boolean;
}
/** A value the tool can never take. Certain only for one the plan writes out; a name that suggests one is a suspicion. */
function inputFindings(n: PlanNode): InputFinding[] {
  const out: InputFinding[] = [];
  const action = actionOf(n);
  if (!action) return out;
  const inputs = inputsOf(n);
  const say = (input: string, value: string, why: string, certain: boolean) => out.push({ input, value, why, certain });
  for (const [input, value] of inputs) {
    const [container, field = ""] = input.split("|");
    if (/^(?:salesforce-lookup-(?:record-v2|by-id)|(?:create|update|upsert)-object)$/.test(action)) {
      const idField = (input === "recordId" && action === "update-object") || ((container === "object_fields" || container === "dynamicFields") && /^(?:Id|(?:Owner|Account|Contact|RecordType|What|Who|Parent|Campaign)Id)$/i.test(field));
      const why = `it takes a Salesforce ID, 15 or 18 letters and digits. Look the record up first, and pin its Id${/RecordTypeId/i.test(field) ? " (a RecordType, by DeveloperName and SobjectType)" : ""}`;
      if (idField && (isEmail(value) || (isNumber(value) && !RECORD_ID.test(value)))) say(input, value, why, true);
      else if (idField && (saysEmail(value) || (!RECORD_ID.test(value) && !refers(value)))) say(input, value, why, false);
      const relation = container === "object_fields" ? /^(Owner|Account|What|Who|RecordType)(?:\.\w+)?$/i.exec(field)?.[1] : undefined;
      if (relation) say(input, value, `it names a related record, which a write may drop without an error. object_fields|${relation}Id takes its ID`, false);
    }
    const number = /^hubspot-(?:create|update|lookup)-object$/.test(action) && field === "hubspot_owner_id" ? "a HubSpot owner is a number. Find it by email with hubspot-find-owner"
      : action === "outreach-create-task" && (input === "subject_id" || input === "owner_id") ? "Outreach takes its own number here. Find it with Lookup Prospect or Lookup Mailbox by Email Address" : "";
    if (number && (isEmail(value) || /^00[1356QT](?:[A-Za-z0-9]{12}|[A-Za-z0-9]{15})$/.test(value))) say(input, value, number, !isNumber(value));
    else if (number && saysEmail(value)) say(input, value, number, false);
  }
  if (action === "slack-send-message-to-dm") {
    const by = inputs.find(([k]) => k === "recipientType")?.[1];
    const to = inputs.find(([k]) => k === "recipient")?.[1] ?? "";
    const wantsEmail = by !== undefined && /^email$/i.test(by);
    const wantsId = by !== undefined && /^(?:slack[ _-]?)?(?:user[ _-]?)?id$/i.test(by);
    if (!mentions(n.text, "recipientType")) say("recipientType", "nothing", "Clay needs one: email, with the person's address as the recipient", false);
    else if (wantsEmail && isSlackId(to)) say("recipientType", by, `but its recipient, ${to}, is a Slack user ID. Make the two match`, true);
    else if (wantsId && isEmail(to)) say("recipientType", by, `but its recipient, ${to}, is an email address. Make the two match`, true);
    else if (wantsId && saysEmail(to)) say("recipientType", by, `but its recipient, ${to}, sounds like an email address`, false);
  }
  return out;
}

// ── Gate A ──

export interface PlanQueryNotes {
  /** A person's answer about a field, and the other value the query looks for in it. */
  answered?: string;
  /** Fields and values of a query that nothing confirmed for this client's Salesforce. */
  guesses?: string;
  /** Simulated Clay only: what it can't answer, so Build can't test it. */
  notSimulated?: string;
  /** Queries, and parts of them, that no rule here looked at. */
  unchecked?: string;
  /** Values a step puts into a query with no word on escaping them, or on an empty one. */
  values?: string;
  /** What may be wrong but isn't certain to be. */
  suspects?: string;
}

/**
 * What Gate A says about a plan's queries: one line each, and nothing when there is nothing to say. Never a plan error.
 * `reads`: what the ledger says was read of the client's own Salesforce (`salesforceReads`).
 */
export function planQueryNotes(dir: string, clay: "live" | "twin", reads: SalesforceReads = NO_READS): PlanQueryNotes {
  const nodes = primitiveNodes(read(dir, "plan.md"));
  const { written, unwritten } = queriesOf(nodes);
  const known = confirmations(dir, reads);
  /** By what follows when one is wrong, the worst first: each field or value, and the first step that uses it. */
  const guesses = { stays: new Map<string, string>(), dropped: new Map<string, string>(), nothing: new Map<string, string>() };
  const guess = (kind: keyof typeof guesses, what: string, step: string) => guesses[kind].set(what, guesses[kind].get(what) ?? step);
  const answered = new Set<string>();
  /** The objects this plan compares each field on: a question that names no object is about the only one. */
  const tested = new Map<string, Set<string>>();
  for (const q of written) for (const one of withSubqueries(q.parsed)) for (const c of claimsOf(one)) tested.set(c.field, (tested.get(c.field) ?? new Set()).add(c.on));
  const otherCrm = nodes.some((n) => OTHER_CRM.test(n.text));
  const gaps = new Set<string>();
  const names = [...new Set(unwritten.map((n) => nameOf(n) || label(n)))];
  const unchecked = new Set(names.length ? [`the quer${names.length > 1 ? "ies" : "y"} of ${names.join(", ")}, which the plan doesn't write out`] : []);
  const suspects = new Set<string>();
  /** Build shows a query that finds nothing, and not one that leaves nothing out. */
  let silent = false;
  /** Each value a step puts into a query, once, with every step that uses it. */
  const unescaped = new Map<string, Set<string>>();
  const empty = new Map<string, Set<string>>();
  const add = (to: Map<string, Set<string>>, value: string, step: string) => to.set(value, (to.get(value) ?? new Set()).add(step));
  for (const q of written) {
    const own = isLookup(q.node);
    // A code step's SELECT counts only when it reads an object Salesforce has.
    if (!own && !publishedObject(q.parsed.object) && !/__c$/i.test(q.parsed.object)) continue;
    if (!q.certain) for (const e of soqlProblems(q.parsed)) suspects.add(`${e.message}, in ${q.name}`);
    for (const what of soqlDoubts(q.parsed)) unchecked.add(`${what}, in ${q.name}`);
    for (const what of soqlApart(q.parsed)) unchecked.add(`${what}, in ${q.name}`);
    const leftOut = soqlLeftOut(q.parsed);
    for (const one of withSubqueries(q.parsed)) {
      const out = leftOut.has(one);
      for (const what of guessesOf(one, known)) guess(out ? "stays" : "nothing", what, q.name);
      for (const c of claimsOf(one)) {
        const alone = tested.get(c.field)!.size === 1;
        const claim = { ...c, alone, onlyCrm: alone && !otherCrm };
        if (known.some((k) => k.value(claim))) continue;
        guess(c.finds ? (out ? "stays" : "nothing") : out ? "dropped" : "stays", c.what, q.name);
        for (const k of known) for (const said of c.wanted && !out ? [k.differs?.(claim)] : []) if (said) answered.add(`You answered ${said}; the query of ${q.name} looks for ${c.what}.`);
      }
      for (const what of unlistedOf(one)) unchecked.add(`${what}, a field Greenware has no list for, in ${q.name}`);
      for (const what of soqlNever(one, out)) {
        suspects.add(`${what}, in ${q.name}`);
        silent ||= out;
      }
      // An object the reference file doesn't list, or a typo: `guessesOf` can't tell which of its fields hold a fixed value.
      if (one.object && !publishedObject(one.object) && !/__\w$/.test(one.object)) unchecked.add(`the fields and values of ${one.object}, an object Greenware has no list for, in ${q.name}`);
    }
    if (clay === "twin" && !soqlProblems(q.parsed).length) for (const gap of simulatedSoqlGaps(q.parsed)) if (!soqlDoubts(q.parsed).some((d) => gap.startsWith(d))) gaps.add(`${gap}, in ${q.name}`);
    for (const { text, isId } of quotedValues(q.parsed)) for (const n of holesIn(text)) {
      const name = q.filled[n] ?? "";
      const what = name ? `{{${name}}}` : "a value";
      if (!isId && !isEscaped(nodes, name)) add(unescaped, what, q.name);
      if (!saysEmpty(nodes, q.node, name)) add(empty, what, q.name);
    }
  }
  for (const n of nodes) {
    if (clay === "twin") for (const gap of simulatedLookupGap(n.text, inputsOf(n).filter(([, v]) => !/[${}<>]/.test(v)))) gaps.add(`${gap}, in ${nameOf(n) || label(n)}`);
    for (const x of inputFindings(n)) if (!x.certain) suspects.add(`${nameOf(n) || label(n)} sets ${x.input} to ${x.value}, and ${x.why}`);
  }
  const all = (x: Iterable<string>) => [...x].join("; ");
  const steps = (x: Map<string, Set<string>>) => all([...x].map(([value, of]) => `${value} (${[...of].join(", ")})`));
  const fields = [...guesses.stays.keys()].some((what) => /^the (?:field|object) /.test(what));
  const wrong = [
    [guesses.stays, `${STAYS}${fields ? ", or the lookup fails" : ""}`], [guesses.dropped, "more is left out than meant, so records that belong on the list are missing"], [guesses.nothing, "the lookup finds nothing or fails, and if a later step leaves out what it finds, nothing is left out"],
  ] as const;
  const guessed = wrong.filter(([of]) => of.size).map(([of, then]) => `${all([...of].map(([what, step]) => `${what} (${step})`))}. If it differs, ${then}`);
  const values = [
    ...(unescaped.size ? [`the steps under "## Primitives" in plan.md, the only place Greenware looks, don't say in words it recognises that ${steps(unescaped)} is escaped. If it isn't, an apostrophe or a backslash in it can break the query or change what it finds`] : []),
    ...(empty.size ? [`${unescaped.size ? "they also" : 'the steps under "## Primitives" in plan.md, the only place Greenware looks,'} don't say in words it recognises what happens when ${steps(empty)} is empty. The plan may say it elsewhere or in other words`] : []),
  ];
  return {
    ...(answered.size ? { answered: [...answered].join(" ") } : {}),
    ...(guessed.length ? { guesses: `Guess: nothing confirms for this client's Salesforce ${guessed.join(". Nor does anything confirm ")}: check it with whoever runs their Salesforce` } : {}),
    ...(gaps.size ? { notSimulated: `Simulated Clay can't answer ${all(gaps)}. Real Clay can, but Build here will stop on it: reject to Plan for another form, or run this play on live Clay` } : {}),
    ...(unchecked.size ? { unchecked: `Not checked in the plan's Salesforce queries: ${all(unchecked)}` } : {}),
    ...(values.length ? { values: `Values put into a Salesforce query: ${values.join(". ")}` } : {}),
    ...(suspects.size ? { suspects: `May not work${silent ? "" : ", and Build will show it"}: ${all(suspects)}` } : {}),
  };
}

/** Told to the planner on simulated Clay, before it writes a query Build could not test. */
export const simulatedQueryGuide = (): string => `

## Queries simulated Clay can answer

This factory runs on simulated Clay, whose Salesforce answers only part of what the real one does. Nothing below makes a query wrong, but Build can't test one that goes past it and stops there. Choose a form it answers when one does the job; otherwise keep the right query and say under \`## Risks\` that simulated Clay can't test it.

- It answers SELECT with plain and related fields, WHERE with =, !=, <, >, LIKE, IN, NOT IN, AND, OR, NOT and brackets, dates and date literals, ORDER BY, LIMIT and OFFSET. It answers up to two of Id IN (SELECT AccountId FROM …) and Id NOT IN (SELECT AccountId FROM …), which is how one query leaves out customers: add AccountId != null inside the brackets. It does not answer COUNT() or any other function, GROUP BY, a subquery in SELECT, TYPEOF, a fiscal date literal, LAST_N_YEARS, or ORDER BY on a picklist: sort, count and group in a code step.
- It holds these objects and fields: ${simulatedObjects()}. Owner, Account and RecordType can be followed.
- Its records are made up. What a lookup returns here never confirms a field, a stage or a record type of the client's own Salesforce.
`;

/** The quoted values of a query and of those inside it, and whether each is for an ID. An empty number or date fails the query; an empty text can match every record. */
function quotedValues(q: SoqlQuery): { text: string; isId: boolean }[] {
  return withSubqueries(q).flatMap((one) => soqlTests(one.where).flatMap((t) => {
    const type = one.object ? resolveField(one.object, t.field).type : null;
    return t.values.flatMap((v) => (v.kind === "text" ? [{ text: v.text, isId: type === "id" || type === "ref" }] : []));
  }));
}

const withoutQueries = (text: string) => spans(text).filter((s) => isQuery(s.text)).reduce((out, s) => out.replace(s.text, ""), text);
/**
 * The one form a planner is told to use: a code step makes `<name>_soql` with both characters escaped, and says so. A
 * name alone proves nothing, and neither does a step that escapes something else.
 */
const isEscaped = (nodes: PlanNode[], name: string): boolean =>
  /_soql$/i.test(name) && nodes.some((n) => /^\W*code\b/i.test(n.text) && mentions(/outputs?:([\s\S]*)$/i.exec(n.text)?.[1] ?? "", name) && /\bescap(?:es?|ed|ing)\b/i.test(n.text) && !/\b(?:not|never|no|without|isn't|doesn't)\b[^.;\n]{0,20}\bescap/i.test(n.text));

const EMPTY = /\b(?:blank|empty|missing|null|absent|unsafe|unusable|not found|nothing found|without an?|no (?:value|domain|email|id|owner|account|match)|has (?:a|an|no) (?:value|domain|email|id|owner))\b/i;
/** Something in the lookup itself says when it runs, or a sentence about this value says what an empty one does. */
const saysEmpty = (nodes: PlanNode[], own: PlanNode, name: string): boolean => {
  const sentences = (n: PlanNode) => withoutQueries(n.text).split(/[;\n]|\.\s/);
  return sentences(own).some((s) => EMPTY.test(s) || /\b(?:runs?|only|skip(?:s|ped)?)\b.*\b(?:when|if|after|exactly one)\b/i.test(s)) || !!name && nodes.some((n) => n !== own && mentions(n.text, name) && sentences(n).some((s) => EMPTY.test(s) && (mentions(s, name) || mentions(s, name.replace(/_soql$/i, "")))));
};

// ── What confirms a guess ──

/** Reads of the client's own Salesforce that Clay answered, from the ledger. It keeps what was asked, never what came back. */
export interface SalesforceReads {
  /** What each lookup in Salesforce asked for. */
  lookups: string[];
  /** The run a workflow's steps were read from, by the IDs in the call: one of its steps may be a Salesforce lookup. */
  runs: string[][];
  /** What each listing of Salesforce's fields asked for. */
  fieldLists: string[];
}
export const NO_READS: SalesforceReads = { lookups: [], runs: [], fieldLists: [] };

/** Nothing on simulated Clay, or once this play has read it: that Salesforce is made up, and Research may cite it later. */
export function salesforceReads(calls: LedgerCall[], play: string, clay: "live" | "twin"): SalesforceReads {
  if (clay === "twin" || calls.some((c) => c.play === play && c.mode === "twin")) return NO_READS;
  const answered = calls.filter((c) => (c.play === play || c.play === null) && c.mode === "live" && c.exitCode === 0 && !c.denied && !c.args.some((a) => a === "--help" || a === "-h"));
  const asked = (...path: string[]) => answered.filter((c) => path.every((p, i) => c.args[i] === p));
  return {
    lookups: asked("workflows", "actions", "test").map((c) => c.args.join(" ")).filter((a) => /\bsalesforce-lookup-/.test(a)),
    runs: asked("workflows", "runs", "steps").map((c) => c.args.slice(3).filter((a) => /^\w*[-_]\w{4,}$/.test(a) && !a.startsWith("-"))),
    fieldLists: asked("workflows", "actions", "dynamic-fields").map((c) => c.args.join(" ")).filter((a) => /salesforce|\b(?:create|update|upsert)-object\b/i.test(a)),
  };
}

/** A value of a query that only this client's Salesforce settles. */
interface Claim {
  value: string;
  /** Salesforce's name for the field, and RecordType for either of a record type's names. */
  field: string;
  /** What may name that field in a text. Empty for a record's own Id. */
  beside: string[];
  /** The object that field is on. For a record type, the object it is a type of. */
  on: string;
  /** The other values the query compares the field with. */
  others: string[];
}
/** What the rest of the plan says about a claim's field: whether it is compared on one object only, and whether that leaves no other CRM a question may mean. */
type Asked = Claim & { alone: boolean; onlyCrm: boolean };
/** One thing the play knows, and what it settles. */
interface Known {
  value(claim: Asked): boolean;
  /** A field, or an object, by its name. */
  name(name: string, on: string): boolean;
  /** A person's own words about this field, quoted, when they name another value or turn this one down. */
  differs?(claim: Asked): string | undefined;
}

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const whole = (text: string) => new RegExp(`(?<![A-Za-z0-9_])${literal(text)}(?![A-Za-z0-9_])`, "gi");

/**
 * The only words an answer may have around a value it settles. A list of words that cast doubt would never be complete:
 * "Signed rather than Closed Won" has none. So any other word leaves the value a guess.
 */
const PLAIN = new Set("yes yep yeah correct right ok okay sure exactly please i we us our the that this that's it it's its is are be use uses using call called named means marks counts count only just always all one and in on for as of stage stages status type types record name field value deal deals opportunity opportunities salesforce".split(" "));
/** And a question a plain "Yes" settles: "Is Closed Won the stage for won deals?" */
const ASKED = new Set([...PLAIN, ..."do does should you your they their client client's mark mean won win wins new closed-won".split(" ")]);
/** And a question about won deals that needn't name Salesforce: "Which stage means won?" Any other word may name another place, or another time. */
const UNNAMED = new Set([...PLAIN, ..."which what a an won closed-won".split(" ")]);
/** What an answer may say the value is not: ", not Renewal", ", no others". */
const KIND = "(?:others?|renewals?|expansions?|upsells?|up-sells?|cross-sells?|add-ons?|existing(?: business| customers?)?|(?:closed[ -])?lost|open|net new|prospecting|qualification|proposal|negotiation|partners?|pilots?|trials?|\\w*_\\w+)";
const NOT_OTHERS = new RegExp(`[\\s,;(–—-]*\\b(?:and |but )?(?:nothing else|(?:not|no|excluding) (?:the |any )?["'\`]?${KIND}["'\`]?(?: (?:or|nor|and) (?:the |any )?["'\`]?${KIND}["'\`]?)*(?: (?:deals?|stages?|types?|ones|opportunities))?)\\)?(?=\\s*(?:[.,;)!]|$))`, "gi");
/** `StageName` as words: "stage". */
const inWords = (name: string) => name.replace(/__c$/i, "").replace(/(?<=.)(?:Name|Id)$/, "").replace(/_+|(?<=[a-z])(?=[A-Z])/g, " ").trim().toLowerCase();

/** Whether nothing but these words is left of a text, once the names of the field are taken out. */
function onlyWords(text: string, field: string[], words: Set<string>): boolean {
  let rest = text.replace(/\s*\(100% probability\)/gi, "").replace(NOT_OTHERS, "");
  for (const name of field.filter((x) => /[a-z][A-Z]|_/.test(x))) rest = rest.replace(new RegExp(`(?:\\b\\w+\\.)*\\b${literal(name)}\\b`, "g"), "");
  const own = new Set(field.flatMap((x) => inWords(x).split(" ")));
  if (/[^\s\w.,;:!?()'"`=\u0001\u2013\u2014-]|!=/.test(rest)) return false;
  // A capital inside a sentence is part of a name, such as "New Opportunity".
  return [...rest.matchAll(/[\w'-]*\w[\w'-]*/g)].every((m) => {
    const word = m[0].replace(/^['-]+|['-]+$/g, "");
    const starts = /(?:^|[.;:!])[\s"'`(]*$/.test(rest.slice(0, m.index)) || /^(?:I|Salesforce)$/.test(word);
    return (starts || word === word.toLowerCase()) && (words.has(word.toLowerCase()) || own.has(word.toLowerCase()));
  });
}
/** A text longer than this is no plain answer, and isn't read. */
const LONGEST = 500;
/** A question with one of these may ask what to leave out, so its answer is no value to look for. */
const LEAVES_OUT = /\b(?:(?:leav|left|keep|kept|rul|screen|filter|weed|hold|held|carv|tak|cut)\w*\b[^.?]{0,120}\b(?:out|off|back|away|aside)|exclu\w*|ignor\w*|skip\w*|avoid\w*|omit\w*|drop\w*|remov\w*|suppress\w*|disregard\w*|block\w*|reject\w*|disqualif\w*|stop\w*|not|no|nor|never|none|without|except\w*|unless|but|rather|instead|besides|(?:other|apart|aside) (?:than|from)|outside|wrong|old|former|retire\w*|deprecated|unused|cannot|formerly|previously|(?<!\b(?:is|are|was|be) )used to (?:be|mean|mark|count)|\w+n't)\b/i;
/** The stage a deal was lost at is no value to look for either, unless the play wants those deals: nothing here can tell. */
const LOST = /\blos(?:t|e|es|ing|s)\b/i;
/** A question that mentions Clay may be about Clay's own fields and values. */
const CLAY = /\bclay\b/i;
const OTHER_CRM = /hubspot|dynamics|activecampaign|marketo|pipedrive|zoho|attio/i;
const straight = (text: string) => text.replace(/[‘’]/g, "'").replace(/[“”]/g, '"').trim();
/** Whether a text gives this value and says nothing that isn't plain. `others` are values of the same query, which it may give too. */
function settles(text: string, value: string, field: string[], others: string[] = []): boolean {
  if (text.length > LONGEST) return false;
  let rest = straight(text);
  if (!whole(value).test(rest) || rest.includes("?") || /^is\b/i.test(rest)) return false;
  // This value first: "Closed Won" gives no stage called "Won".
  for (const x of [value, ...others]) rest = rest.replace(whole(x), "\u0001");
  return onlyWords(rest, field, PLAIN);
}
/** Whether a plain "Yes" answers a question that offers this value and nothing else. */
const saysYes = (question: string, answer: string, value: string, field: string[]): boolean =>
  question.length <= LONGEST && answer.length <= LONGEST && /^(?:yes|yep|yeah|correct|right|ok|okay|sure|exactly)\b/i.test(straight(answer)) && !straight(answer).includes("?") && onlyWords(straight(answer), [], PLAIN) && whole(value).test(straight(question)) && onlyWords(straight(question).replace(whole(value), "\u0001"), field, ASKED);

/** With one of these, evidence may say the opposite, that nothing was found, or that nobody is sure. */
const IN_DOUBT = /\?|(?<![\w.,:-])0(?![\w,:-]|\.\d)|\b(?:no|not|never|none|nothing|null|zero|empty|without|\w+n't|cannot|unsure|unknown|unclear|untested|unverified|unconfirmed|unavailable|maybe|perhaps|probably|possibly|likely|might|may|could|should|would|if|unless|think|believe|guess\w*|assum\w*|infer\w*|expect\w*|needs?|pending|todo|planned|example|fail\w*|error\w*|denied|refused|rejected|timed out|wrong|used to|formerly|previously|old|instead|except)\b|invalid/i;
/** Whether what a lookup brought back has this value as a whole: "Closed Won Partner" is another stage than "Closed Won", and so is "Won". */
const gives = (text: string, value: string) => mentions(text, value) && !new RegExp(`\\b(?!(?:Opportunity|Stage|Status|Type|Name)\\b)[A-Z][a-z]+ +${literal(value)}(?!\\w)|(?<!\\w)${literal(value)} +[A-Z]`).test(text);

const OBJECTS = ["Account", "Case", "Contact", "Contract", "Lead", "Opportunity", "Order", "Quote", "Task", "Campaign", "Event", "User"];
/** The objects a text names, a deal being an opportunity. */
const objectsIn = (text: string, on: string) => [...new Set([...OBJECTS, on])].filter((o) => [o, `${o}s`, o.replace(/y$/, "ies"), ...(o === "Opportunity" ? ["deal", "deals"] : [])].some((x) => mentions(text, x)));
/** Many objects have a Status or a Type, so a value on one says nothing of another. A stage is only on an opportunity, and an ID is only one record's. */
const oneObject = (c: Claim) => c.field === "StageName" || RECORD_ID.test(c.value);
const aboutObject = (text: string, c: Claim): boolean => {
  const named = objectsIn(text, c.on);
  return oneObject(c) || (named.length === 1 && named[0] === c.on);
};

const LOOKS_UP = /\bsalesforce-lookup-[\w-]+|\bselect\b[\s\S]+\bfrom\b|\bruns steps\b/i;
/** Another place the same value may come from: Clay's own copy of the data, another tool, or a file. */
const ELSEWHERE = /list-values|audiences?\b|synced|\bclay (?:field|list|table)|hubspot|warehouse|snowflake|bigquery|\bcsv\b|spreadsheet|\bsheet\b/i;
const CAME_BACK = /->|→|=>|\b(?:returns|returned|gave|found|answered|came back with)\b/i;
const SOME_ROWS = /(?<![\w.,-])[1-9][\d,]*\s+(?:rows?|records?|results?|deals?|opportunit(?:y|ies)|accounts?|contacts?|leads?|cases?|tasks?|users?)\b/i;
/** Whether evidence cites a lookup in Salesforce that brought back this value, or a field when `beside` is empty, in one sentence of its own. */
function broughtBack(evidence: string, value: string, beside: string[], about: (sentence: string) => boolean): boolean {
  return evidence.split(/;|\n|\.\s+/).some((s) => {
    const at = CAME_BACK.exec(s);
    if (!at || !about(s) || !LOOKS_UP.test(s.slice(0, at.index)) || ELSEWHERE.test(s) || (beside.length && !beside.some((w) => mentions(s, w)))) return false;
    const [asked, back] = [s.slice(0, at.index), s.slice(at.index + at[0].length)];
    if (beside.length ? gives(back, value) : mentions(back, value)) return true;
    // Rows that a filter on exactly this value let through hold it too.
    const filter = new RegExp(`([\\w.]+)\\s*=\\s*'${literal(value)}'`, "i").exec(asked);
    return !!filter && beside.some((w) => mentions(filter[1]!, w)) && !/\bor\b/i.test(asked) && SOME_ROWS.test(back);
  });
}

/**
 * What confirms something about the client's own Salesforce, and nothing else does: a person's answer that gives it, or
 * an answer of Research that gives it, citing a lookup that brought it back, which the ledger shows was made.
 */
function confirmations(dir: string, reads: SalesforceReads): Known[] {
  const out: Known[] = [];
  for (const r of loadRequirements(dir)?.requirements ?? []) {
    // Another play's reads may have been simulated, and this one can't tell.
    if (r.status !== "verified" || r.source === "precedent" || r.source === "none" || /simulat|\btwin\b|[0-9A-Z]{3}SIM\d/i.test(`${r.answer} ${r.evidence}`)) continue;
    if (r.evidence.length > 10 * LONGEST || IN_DOUBT.test(r.evidence.replace(/[‘’]/g, "'"))) continue;
    const made = (names: string[], on = "") => reads.lookups.some((a) => (!names.length || names.some((w) => mentions(a, w))) && (!on || mentions(a, on))) || reads.runs.some((ids) => ids.length > 0 && ids.every((id) => r.evidence.includes(id)));
    out.push({
      value: (c) => settles(r.answer, c.value, c.beside, c.others) && made(c.beside, oneObject(c) ? "" : c.on) && broughtBack(r.evidence, c.value, c.beside, (s) => aboutObject(s, c)),
      name: (name, on) => {
        if (made([name], on) && broughtBack(r.evidence, name, [], (s) => mentions(s, on))) return true;
        const listed = r.evidence.split(/;|\n|\.\s+/).some((s) => /dynamic-fields/i.test(s) && /salesforce|\b(?:create|update|upsert)-object\b/i.test(s) && !ELSEWHERE.test(s) && mentions(s, name));
        return listed && reads.fieldLists.some((a) => mentions(a, on));
      },
    });
  }
  try {
    const file = QuestionsFile.safeParse(JSON.parse(read(dir, "questions.json") || "null"));
    // The question's own words are the agent's: only the answer can give a value, or a plain "Yes" to the one it offers.
    if (file.success) for (const x of file.data.questions) if (x.answeredBy === "human" && x.answer) {
      const { question, answer } = x;
      if (question.length > 4 * LONGEST) continue;
      const leavesOut = LEAVES_OUT.test(straight(question));
      const lost = LOST.test(question);
      const gave = (value: string, field: string[], others?: string[]) => !leavesOut && !lost && (settles(answer, value, field, others) || saysYes(question, answer, value, field));
      out.push({
        value: (c) => gave(c.value, c.beside, c.others) && (RECORD_ID.test(c.value) || (asksAbout(question, c) && (oneObject(c) || objectsIn(answer.replace(whole(c.value), ""), c.on).every((o) => o === c.on)))),
        name: (name) => !CLAY.test(question) && gave(name, [name]),
        differs: (c) => {
          if (!asksAbout(question, c) || (lost && !leavesOut)) return undefined;
          const said = straight(answer.slice(0, LONGEST));
          const quote = (text: string) => JSON.stringify(text.length > 120 ? `${text.slice(0, 119)}…` : text);
          const names = whole(c.value).test(said);
          // What the person asked to leave out, by its name or with a "Yes" to a question that names it.
          if (leavesOut) return names || (/^(?:yes|yep|yeah|correct|right|ok|okay|sure|exactly)\b/i.test(said) && whole(c.value).test(question)) ? `${quote(said)} to ${quote(straight(question))}` : undefined;
          const short = said.split(/\s+/).length <= 4 && /\w_\w|(?<!\w)(?!(?:I|No|Not|None|Maybe|Unsure|Unknown|Yes|Ok|Okay|Don't|Either|Any|Ask|Skip)\b)[A-Z][a-z]/.test(said);
          return short || names ? quote(said) : undefined;
        },
      });
    }
  } catch {
    // A questions.json that can't be read confirms nothing, and Clarify's own check reports it.
  }
  return out;
}

/** Whether a question is about this field of this object: by Salesforce's name for it, or in plain words about Salesforce ("Which Salesforce stage means won?"). */
function asksAbout(question: string, c: Asked): boolean {
  if (CLAY.test(question)) return false;
  const named = objectsIn(question, c.on);
  if (!oneObject(c) && !(named.length ? aboutObject(question, c) : c.alone)) return false;
  if (c.beside.some((w) => /[a-z][A-Z]|_/.test(w) && mentions(question, w))) return true;
  if (ELSEWHERE.test(question)) return false;
  // Every CRM has deals, so that word doesn't name Salesforce's own object.
  if (!/\b(?:salesforce|sfdc)\b/i.test(question) && !(named.includes(c.on) && (c.on !== "Opportunity" || /opportunit/i.test(question)))) return c.field === "StageName" && c.onlyCrm && /\bstages?\b.*\bwon\b/i.test(question) && onlyWords(straight(question), c.beside, UNNAMED);
  // "What marks an opportunity as closed-won?" asks for a stage without the word.
  if (c.field === "StageName" && /\bclosed[- ]won\b|\b(?:marks?|means?|counts?)\b.*\bwon\b/i.test(question)) return true;
  return c.beside.some((w) => mentions(question, inWords(w)) || mentions(question, `${inWords(w)}s`));
}

/** The fixed values of a query that are a list each client sets for itself, a record type's names, a fixed ID, or in the client's own fields. */
function claimsOf(q: SoqlQuery): (Claim & { what: string; wanted: boolean; finds: boolean })[] {
  if (!q.object) return [];
  const wanted = new Set(soqlWanted(q.where));
  const sobject = soqlTests(q.where).find((t) => t.field.at(-1) === "SobjectType" && t.op === "=")?.values[0];
  const out = soqlSides(q.where).filter(([t]) => !t.fn).flatMap(([t, finds]) => {
    const f = resolveField(q.object, t.field);
    const own = f.path.at(-1)!;
    const isType = (f.on === "RecordType" || t.field.at(-2) === "RecordType") && /^(?:Developer)?Name$/i.test(own);
    if (!(f.type === "id" || f.type === "ref" || ((f.type === "picklist" || f.type === "multi") && f.on !== "Name" && own !== "SobjectType") || isType || (!f.type && /__c$/.test(own)) || (!f.on && t.field.at(-2) === "RecordType"))) return [];
    // What a record type is a type of: the object before it, or the SobjectType its own query asks for.
    const on = !isType ? (f.on ?? (t.field.length === 1 ? q.object : t.field.slice(0, -1).join("."))) : t.field.length > 1 ? (t.field.length === 2 ? q.object : (resolveField(q.object, [...t.field.slice(0, -2), "Id"]).on ?? "")) : sobject?.kind === "text" ? sobject.text : "RecordType";
    const beside = own === "Id" ? [] : isType ? ["RecordType", "record type", "DeveloperName"] : [own];
    return t.values.flatMap((v) => (v.kind === "text" && !v.filled && v.text.trim() ? [{ value: v.text, field: isType ? "RecordType" : own, beside, on, others: [] as string[], what: `${f.path.join(".")} '${v.text}'`, wanted: wanted.has(t) && ["=", "IN"].includes(t.op), finds }] : []));
  });
  return out.map((c) => ({ ...c, others: out.filter((x) => x !== c && x.wanted && c.wanted && x.field === c.field && x.on === c.on && x.value !== c.value).map((x) => x.value) }));
}
/** Fixed text compared with a field of a related object the reference file doesn't list: `Owner.UserRole.Name = 'Account Exec'`. */
const unlistedOf = (q: SoqlQuery): string[] =>
  !q.object ? [] : soqlTests(q.where).flatMap((t) => {
    const f = resolveField(q.object, t.field);
    if (t.field.length < 2 || f.type || (f.on && f.on !== "Name") || /__c$/.test(f.path.at(-1)!) || t.field.at(-2) === "RecordType") return [];
    return t.values.flatMap((v) => (v.kind === "text" && !v.filled && v.text.trim() ? [`${f.path.join(".")} ${t.op} '${v.text}'`] : []));
  });

/** The fields and objects of a query that nothing confirms. `claimsOf` has its values. */
function guessesOf(q: SoqlQuery, known: Known[]): string[] {
  const out: string[] = [];
  if (!q.object) return out;
  const hasField = (name: string, on = q.object) => known.some((k) => k.name(name, on));
  if (/__\w$/.test(q.object) && !hasField(q.object)) out.push(`the object ${q.object}`);
  const tests = soqlTests(q.where);
  const seen = new Set<string>();
  for (const path of [...q.fields, ...q.others, ...q.orderBy.map((o) => o.field), ...tests.map((t) => t.field)]) {
    const f = resolveField(q.object, path);
    const own = f.path.at(-1)!;
    const custom = path.find((x) => /__\w+$/.test(x));
    const name = f.path.join(".");
    if (seen.has(name.toLowerCase()) || f.type) continue;
    seen.add(name.toLowerCase());
    if (custom ? !hasField(custom, f.on) : f.on && f.on !== "Name" && !hasField(own, f.on)) out.push(`the field ${name}${custom ? "" : `, which Salesforce's own list of ${f.on} fields doesn't have`}`);
  }
  return [...new Set(out)];
}
