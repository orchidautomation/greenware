import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { publishedObject } from "../clay/soql-fields.ts";
import { FILLED, parseSoql, RECORD_ID, resolveField, soqlProblems, type SoqlQuery, SoqlRefused, SoqlUnwritten, soqlTests } from "../clay/soql.ts";
import { simulatedLookupGap, simulatedObjects, simulatedSoqlGaps } from "../clay/twin-crm.ts";
import { loadRequirements } from "./requirements.ts";
import { QuestionsFile } from "./schemas.ts";
import { type PlanNode, primitiveNodes } from "./standard-constraints.ts";

/**
 * What a plan's CRM and message steps can get wrong that only Build used to find (ORCHID-776). A query Salesforce refuses,
 * or that can never match, is a plan error with a form that works. A query Salesforce takes is never one: what simulated
 * Clay can't answer, and what Research didn't confirm, are lines at Gate A (`planQueryNotes`).
 */
const SOQL_ACTION = "salesforce-lookup-via-soql";
/** How a plan writes a value a step fills in: {{domain}}, ${domain}, {domain}, <domain>, $.fields.domain. */
const PLACEHOLDER = /\{\{([^{}]*)\}\}|\$?\{([\w.$ -]+)\}|<([A-Za-z_$][^<>'=]*)>|(\$\.[\w.[\]]*\w)/g;
/** Said anywhere about the value, this is a plan that thought about an empty one. */
const EMPTY = /\b(?:blank|empty|missing|null|absent|present|unsafe|unusable|invalid|without an?|no (?:value|domain|email|id|owner|account|match)|has (?:a|an|no) (?:value|domain|email|id|owner)|not found|nothing found)\b|\b(?:non|not)[- ]?(?:blank|empty)\b/i;

interface PlanQuery {
  /** How messages name the step: `node 3 (Find won deals)`. */
  step: string;
  name: string;
  node: PlanNode;
  /** The values its steps fill in, by their last name. */
  filled: string[];
  parsed: SoqlQuery | SoqlRefused | SoqlUnwritten;
}

const read = (dir: string, name: string) => (existsSync(join(dir, name)) ? readFileSync(join(dir, name), "utf8") : "");
/** What a text has in backticks or a code block; a query without the name of the input it is for. */
const spans = (text: string) => [...text.matchAll(/```[^\n]*\n([\s\S]*?)```|`([^`]+)`/g)].map((m) => (m[1] ?? m[2]!).trim().replace(/^soql_query\s*[:=]\s*(["']?)(select\s[\s\S]*)\1$/i, "$2"));
const isQuery = (span: string) => /^select\s[\s\S]*\sfrom\s/i.test(span);
/** `Find won deals` in "Tool (clay_action): Find won deals, `salesforce-…`; …". */
const nameOf = (n: PlanNode) => (/^[^:`\n]*:\s*([^,;`\n(]+)/.exec(n.text)?.[1] ?? "").trim();
const label = (n: PlanNode) => `node ${n.n}${nameOf(n) ? ` (${nameOf(n)})` : ""}`;

function queriesOf(nodes: PlanNode[]): { written: PlanQuery[]; unwritten: PlanNode[] } {
  const written: PlanQuery[] = [];
  const unwritten: PlanNode[] = [];
  for (const node of nodes) {
    // A code step may write the queries another step runs, so its own are read as well.
    const looksUp = node.text.includes(SOQL_ACTION);
    if (!looksUp && !/salesforce|soql/i.test(node.text)) continue;
    const all = spans(node.text).filter(isQuery);
    if (looksUp && !all.length) unwritten.push(node);
    for (const span of all) {
      const filled: string[] = [];
      const text = span.replace(PLACEHOLDER, (_m, ...groups: (string | undefined)[]) => {
        const inside = groups.slice(0, 4).find((g) => g !== undefined) ?? "";
        filled.push(inside.trim().split(/[.\s]/).filter(Boolean).at(-1) ?? "");
        return FILLED;
      });
      let parsed: PlanQuery["parsed"];
      try {
        parsed = /…|\.\.\./.test(text) ? new SoqlUnwritten("it is shortened with …") : parseSoql(text);
      } catch (e) {
        if (!(e instanceof SoqlRefused) && !(e instanceof SoqlUnwritten)) throw e;
        parsed = e;
      }
      written.push({ step: label(node), name: nameOf(node) || label(node), node, filled, parsed });
    }
  }
  return { written, unwritten };
}

const mentions = (text: string, name: string) => new RegExp(`(?<![A-Za-z0-9_])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![A-Za-z0-9_])`, "i").test(text);
const withoutQueries = (text: string) => spans(text).filter(isQuery).reduce((out, q) => out.replace(q, ""), text);

export function planQueryErrors(dir: string): string[] {
  const nodes = primitiveNodes(read(dir, "plan.md"));
  const research = `${read(dir, "research.md")}\n${read(dir, "requirements.json")}`;
  const errors: string[] = [];
  for (const q of queriesOf(nodes).written) {
    const refuse = (e: SoqlRefused, more = "") => errors.push(`plan.md: Salesforce would refuse or never match the query of ${q.step} under "## Primitives": ${e.message}.${more}${e.fix ? ` Instead: ${e.fix}` : ""}`);
    if (q.parsed instanceof SoqlRefused) {
      refuse(q.parsed);
      continue;
    }
    if (q.parsed instanceof Error) continue;
    for (const e of soqlProblems(q.parsed)) {
      const value = /compares it with "([^"]+)"/.exec(e.message)?.[1];
      refuse(e, value && mentions(research, value) ? ` Research names ${JSON.stringify(value)}, but a value read from Clay's own data is no proof of what Salesforce stores: use Salesforce's own name for it, marked as a guess until someone confirms it, or read it from the Clay field Research found it in.` : "");
    }
    for (const name of new Set(q.filled)) {
      const about = nodes.filter((n) => n === q.node || mentions(n.text, name)).map((n) => withoutQueries(n.text));
      if (!about.some((text) => EMPTY.test(text))) {
        errors.push(`plan.md: ${q.step} under "## Primitives" fills {{${name}}} into its query, and no step says what happens when it is empty. An empty value matches every record in a LIKE search and is refused as an ID. Say it in that node, and which step holds the rest, e.g. runs only when {{${name}}} has a value`);
      }
      if (/name|company|title/i.test(name) && !/domain|id$/i.test(name) && !about.some((text) => /escap|apostrophe|backslash/i.test(text))) {
        errors.push(`plan.md: ${q.step} under "## Primitives" puts {{${name}}} into its query as text. An apostrophe in it (O'Brien) ends the value early, and Salesforce refuses the query. Search by domain or ID, or have a code step write each ' as \\' first and say so in the node`);
      }
    }
  }
  return [...new Set([...errors, ...inputErrors(nodes)])];
}

/** The inputs a node names with a value, from backticked `Input: value` or `Input = value`. */
const inputsOf = (n: PlanNode): [string, string][] =>
  spans(n.text).flatMap((span): [string, string][] => {
    const m = isQuery(span) ? null : /^([\w]+(?:\\?\|[\w.]+)?)\s*[:=]\s*(\S.*)$/.exec(span);
    return m ? [[m[1]!.replace("\\|", "|"), m[2]!.trim().replace(/^(["'])(.*)\1$/, "$2")]] : [];
  });
const filledIn = (value: string) => value.search(PLACEHOLDER) >= 0;

/** The same late surprise in the other lookups and writes: a value the tool can never take, where the plan writes it out. */
function inputErrors(nodes: PlanNode[]): string[] {
  const out: string[] = [];
  for (const n of nodes) {
    const inputs = inputsOf(n);
    const uses = (...keys: string[]) => keys.some((k) => mentions(n.text, k));
    const say = (input: string, value: string, why: string) => out.push(`plan.md: ${label(n)} under "## Primitives" sets ${input} to ${JSON.stringify(value)}: ${why}`);
    const from = (value: string) => value.match(/\w+/g)?.at(-1) ?? "";
    for (const [input, value] of inputs) {
      const [container, field = ""] = input.split("|");
      if (uses("salesforce-lookup-record-v2", "salesforce-lookup-by-id", "create-object", "update-object", "upsert-object")) {
        const idField = input === "recordId" || ((container === "object_fields" || container === "dynamicFields") && /^(?:Id|(?:Owner|Account|Contact|RecordType|What|Who|Parent|Campaign)Id)$/i.test(field));
        if (idField && !filledIn(value) && !RECORD_ID.test(value)) say(input, value, `it takes a Salesforce ID, 15 or 18 letters and digits. Look the record up first, and pin its Id${/RecordTypeId/i.test(field) ? " (a RecordType, by DeveloperName and SobjectType)" : ""}`);
        const relation = container === "object_fields" ? /^(Owner|Account|What|Who|RecordType)(?:\.\w+)?$/i.exec(field)?.[1] : undefined;
        if (relation) say(input, value, `a write can't set a related record, so the value would be lost. Set object_fields|${relation}Id to its ID`);
      }
      if (uses("hubspot-create-object", "hubspot-lookup-object") && field === "hubspot_owner_id" && (filledIn(value) ? /email/i.test(from(value)) : !/^\d+$/.test(value))) say(input, value, "a HubSpot owner is a number, not an email or a Salesforce ID. Find it by email with hubspot-find-owner");
      if (uses("outreach-create-task") && (input === "subject_id" || input === "owner_id") && (filledIn(value) ? /email/i.test(from(value)) : !/^\d+$/.test(value))) say(input, value, "Outreach takes its own number here, not an email or a CRM ID. Find it with Lookup Prospect or Lookup Mailbox by Email Address");
    }
    if (uses("slack-send-message-to-dm")) {
      const by = inputs.find(([k]) => k === "recipientType")?.[1];
      const to = inputs.find(([k]) => k === "recipient")?.[1];
      const email = to === undefined ? undefined : filledIn(to) ? /email/i.test(from(to)) : to.includes("@");
      if (!mentions(n.text, "recipientType")) out.push(`plan.md: ${label(n)} under "## Primitives" sends a Slack message with no recipientType, which Clay requires. Write \`recipientType: email\` and pin the person's address as the recipient`);
      else if (by && email !== undefined && /^email$/i.test(by) !== email) say("recipientType", by, `but its recipient, ${to}, is ${email ? "an email address" : "not one"}. Make the two match`);
    }
  }
  return out;
}

export interface PlanQueryNotes {
  /** Fields and values of a query that Research didn't confirm for this client. */
  guesses?: string;
  /** Simulated Clay only: what it can't answer, so Build can't test it. */
  notSimulated?: string;
  /** Lookups whose query the plan doesn't write out. */
  unwritten?: string;
}

/** What Gate A says about a plan's queries: one line each, and nothing when there is nothing to say. Never a plan error. */
export function planQueryNotes(dir: string, clay: "live" | "twin"): PlanQueryNotes {
  const nodes = primitiveNodes(read(dir, "plan.md"));
  const { written, unwritten } = queriesOf(nodes);
  const known = confirmations(dir);
  const guesses = new Map<string, string>();
  const gaps = new Set<string>();
  for (const q of written) {
    if (q.parsed instanceof SoqlUnwritten) unwritten.push(q.node);
    if (q.parsed instanceof Error) continue;
    for (const what of guessesOf(q.parsed, known)) guesses.set(what, guesses.get(what) ?? q.name);
    if (clay === "twin") for (const gap of simulatedSoqlGaps(q.parsed)) gaps.add(`${gap}, in ${q.name}`);
  }
  if (clay === "twin") for (const n of nodes) for (const gap of simulatedLookupGap(n.text, inputsOf(n).filter(([, v]) => !filledIn(v)))) gaps.add(`${gap}, in ${nameOf(n) || label(n)}`);
  const names = [...new Set(unwritten.map((n) => nameOf(n) || label(n)))];
  return {
    ...(guesses.size ? { guesses: `Guess: Research didn't confirm for this client's Salesforce ${[...guesses].map(([what, step]) => `${what} (${step})`).join("; ")}. If it differs, the lookup finds nothing or fails: check it with whoever runs their Salesforce` } : {}),
    ...(gaps.size ? { notSimulated: `Simulated Clay can't answer ${[...gaps].join("; ")}. Real Clay can, but Build here will stop on it: reject to Plan for another form, or run this play on live Clay` } : {}),
    ...(names.length ? { unwritten: `Salesforce queries the plan doesn't write out, so nothing checked them: ${names.join(", ")}` } : {}),
  };
}

/** Told to the planner on simulated Clay, before it writes a query Build could not test. */
export const simulatedQueryGuide = (): string => `

## Queries simulated Clay can answer

This factory runs on simulated Clay, whose Salesforce answers only part of what the real one does. Nothing below makes a query wrong, but Build can't test one that goes past it and stops there. Choose a form it answers when one does the job; otherwise keep the right query and say under \`## Risks\` that simulated Clay can't test it.

- It answers SELECT with plain and related fields, WHERE with =, !=, <, >, LIKE, IN, NOT IN, AND, OR, NOT and brackets, dates and date literals, ORDER BY, LIMIT and OFFSET. It does not answer COUNT() or any other function, GROUP BY, a subquery, TYPEOF, a fiscal date literal, LAST_N_YEARS, or ORDER BY on a picklist: sort, count and group in a code step.
- It holds these objects and fields: ${simulatedObjects()}. Owner, Account and RecordType can be followed.
`;

/** What the verified requirements and the person's own answers say, one text each. */
function confirmations(dir: string): string[] {
  const verified = (loadRequirements(dir)?.requirements ?? []).filter((r) => r.status === "verified").map((r) => `${r.need}\n${r.answer}\n${r.evidence}`);
  let asked: string[] = [];
  try {
    const file = QuestionsFile.safeParse(JSON.parse(read(dir, "questions.json") || "null"));
    asked = file.success ? file.data.questions.filter((x) => x.answeredBy === "human").map((x) => `${x.question}\n${x.answer ?? ""}`) : [];
  } catch {
    // A questions.json that can't be read confirms nothing, and Clarify's own check reports it.
  }
  return [...verified, ...asked];
}

function guessesOf(q: SoqlQuery, known: string[]): string[] {
  const out: string[] = [];
  /** A value counts only beside the Salesforce field it is for: Clay's own copy of a value names another field. */
  const confirmed = (value: string, ...beside: string[]) => known.some((text) => mentions(text, value) && (!beside.length || beside.some((w) => mentions(text, w))));
  if (/__\w$/.test(q.object) && !confirmed(q.object)) out.push(`the object ${q.object}`);
  const fields = [...q.fields, ...q.orderBy.map((o) => o.field), ...soqlTests(q.where).filter((t) => !t.fn).map((t) => t.field)];
  const seen = new Set<string>();
  for (const path of fields) {
    const f = resolveField(q.object, path);
    const own = f.path.at(-1)!;
    const custom = path.find((x) => /__\w+$/.test(x));
    const name = f.path.join(".");
    if (seen.has(name.toLowerCase()) || f.type) continue;
    seen.add(name.toLowerCase());
    if (custom ? !confirmed(custom) : f.on && f.on !== "Name" && publishedObject(f.on) && !confirmed(own)) out.push(`the field ${name}${custom ? "" : `, which Salesforce's own list of ${f.on} fields doesn't have`}`);
  }
  for (const t of soqlTests(q.where)) {
    if (t.subquery) out.push(...guessesOf(t.subquery, known));
    if (t.fn) continue;
    const f = resolveField(q.object, t.field);
    const own = f.path.at(-1)!;
    // A list of values each client sets for itself, a record type's names, a fixed ID and the client's own fields.
    const theirs = f.type === "id" || f.type === "ref" || ((f.type === "picklist" || f.type === "multi") && f.on !== "Name" && own !== "SobjectType") || (f.on === "RecordType" && /^(?:Developer)?Name$/.test(own)) || (!f.type && /__c$/.test(own));
    if (!theirs) continue;
    for (const v of t.values) if (v.kind === "text" && !v.filled && v.text && !confirmed(v.text, ...(own === "Id" ? [] : f.on === "RecordType" ? ["RecordType", "record type", "DeveloperName"] : [own]))) out.push(`${f.path.join(".")} '${v.text}'`);
  }
  return [...new Set(out)];
}
