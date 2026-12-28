import catalog from "../clay/action-catalog.json" with { type: "json" };
import { nodeKind as itemKind } from "./contract-plan.ts";
import { CLASSES, compareNumbers, type Edited, keyWords, type Numbers, type Reading, type Said, saidNumbers } from "./numbers.ts";
import { CONNECTIONS } from "./open-settings.ts";
import { describeDifference, nodeKind, planRows, stepKey } from "./plan-graph.ts";
import { actionOf, actionsIn, appsIn, appName, callsOf, fold, GUARDS, HOLDS, type PlanSends, type PlanStep, tokens } from "./plan-sends.ts";
import { oneLine } from "./reasons.ts";
import type { DeclaredSend } from "./send-to.ts";
import { primitiveNodes } from "./standard-constraints.ts";

/**
 * The steps a person approved at Gate A against the steps the draft has (ORCHID-784): what each one does, not only that
 * it is there. A step goes by one key (stepKey), its whole name; two steps with one key can't be told apart, and that is
 * said. What Greenware can't find, can't read or can't compare is never taken for the same.
 *
 * It compares a step's type, its action, its app, the function it calls, where it sends, its fixed numbers, and what
 * stood before it. It calls no difference harmless, and says of nothing it didn't compare that it is the same: the rule
 * inside a condition, the text of a message, the code of a code step, which record or field is sent or saved.
 *
 * Pure: both lists are plain data, made once from the plan (plannedSteps) and once from Clay's answer (gate-steps.ts).
 */

/** What a planned step is for, by its declared type and its sentence. Words only make a step count for more. */
export type Role =
  /** A task for a person. */
  | "person"
  /** Sends or writes outside Clay, or may. */
  | "sends"
  /** Saves to Clay's own Audiences. */
  | "saves"
  /** Everything else: a condition, a filter, a wait, a lookup, a loop, code, and whatever can't be told. */
  | "other";

export interface PlannedStep {
  key: string;
  name: string;
  /** The type as the table writes it. */
  type: string | null;
  role: Role;
  /** It asks for a person's word or keeps somebody out, by its name or its sentence. */
  asks: boolean;
  /** The plan's own sentence about it, for a person, and all of it. None when no sentence fits. */
  says?: string;
  whole?: string;
  /** The action its sentence declares, or, where it declares none, every one it names without ruling something out. */
  actions: string[];
  /** The apps it names. */
  apps: string[];
  /** Its sentence says that it calls a function, or that it uses an action. */
  calls: "function" | "action" | null;
  /** The functions it names, by id. */
  functions: string[];
  /** The numbers its name and its sentence say. */
  numbers: Said[];
  /** What golive.md, approved with it, sets to one number in the draft and to another once live. */
  approved?: Edited[];
  /** Where it goes. `other`: on the default route, null when Greenware can't read which. `label`: what the plan calls the route. */
  goes: { key: string; other: boolean | null; label?: string }[];
  /** A trigger starts it, or nothing leads to it. */
  starts?: true;
}

export type Does = "nothing" | "saves" | "outside" | "unknown";
export interface BuiltStep {
  id: string;
  key: string;
  name: string;
  type: string | null;
  /** As nodeFacts records them. */
  tools: string[];
  /** Where it sends, by its inputs; ELSEWHERE for one the draft doesn't fix. */
  to: Record<string, string>;
  /** Its fixed numbers. Not there when its settings weren't read. */
  numbers?: Reading[];
  /** What it sends or saves, one input each: `email from {{email}}`. */
  holds?: string[];
  /** `nothing` only of a step that was read and judged. */
  does: Does;
  /** After its name: `writes or sends outside Clay (send-email)`. */
  why?: string;
}
export interface BuiltSteps {
  steps: BuiltStep[];
  /** Every connection by id; a `from` that is no step is a trigger. `other`: the default route, null when the record doesn't say. `rule`: the id and the name of the rule it stands for. Null when they can't be read. */
  wires: { from: string; to: string; other: boolean | null; rule?: string[] }[] | null;
  /** The names of the steps that publishing turns on and no whole test ran (made-guard.ts, onlyLive). Absent when nobody could tell. */
  onlyLive?: string[];
}

// ---------------------------------------------------------------------------------------------------------------------
// The plan's steps

/** A sentence that also says what not to use or where not to send: what it names is then not all approved. */
const RULES_OUT = /\b(?:not|never|no|without|except|instead of|rather than|avoid)\b|n't\b/i;
const OTHERWISE = /^(?:default|else|otherwise|no|false|fail\w*|none|not\b.*|reject\w*)(?: route)?$/i;
const LABEL = /^(?:code|tool|conditional|condition|agent|claygent|function|message|rep task|delay|merge|audiences|write to audiences|run output|loop|map|filter)\s*(?:\([^)]*\))?\s*:\s*/i;
const TYPED = /^\W*(?:tool|agent|claygent|code|message|conditional|delay|merge|map|loop|repeat|rep task|trigger|workflow function|subworkflow|function call)\b[*_`]*\s*(?:\([^)]*\))?\s*:?\s*/i;

/** What a sentence calls the route that is taken when no rule matches. */
const DEFAULT = /^(?:default|else|otherwise)(?: route)?$/i;
/** What may follow a step's name in a sentence. Anything else may be the rest of another, longer name. */
const NAME_ENDS = "(?=\\W*$|[\"'`\\])*]*\\s*[,;.(—–]|[\"'`\\])*]*\\s+(?:and|or|so|when|which|with|if|for|as|because|then|where|on|at)\\b)";
const nameWords = (x: string) => x.replace(/≥/g, ">=").replace(/≤/g, "<=").replace(/^\W*write to\s+/i, "").match(/[\p{L}\p{N}]+|[<>=]+/gu) ?? [];
/**
 * The steps that the words after an arrow name, out of those the step goes to: whole names only, and the longest that
 * fits, because one name can stand inside another ("Create the task" in "Would create the task"). Null when they begin
 * with none of them, or with one that two steps share.
 */
function leadsTo(text: string, targets: readonly string[]): string[] | null {
  const out: string[] = [];
  for (let rest = text.replace(/≥/g, ">=").replace(/≤/g, "<=").replace(/^\W*(?:the\s+)?(?:write to\s+)?/i, "");;) {
    const fits = targets.flatMap((to) => [to, to.replace(LABEL, "")].flatMap((name) => {
      const words = nameWords(name);
      const hit = words.length ? new RegExp(`^[^\\p{L}\\p{N}<>=]*${words.join("[^\\p{L}\\p{N}<>=]*")}${NAME_ENDS}`, "iu").exec(rest)?.[0] : undefined;
      return hit ? [{ to, hit }] : [];
    }));
    const longest = Math.max(...fits.map((x) => x.hit.length));
    const best = [...new Set(fits.filter((x) => x.hit.length === longest).map((x) => x.to))];
    if (best.length > 1) return null;
    if (!best.length) return out.length ? out : null;
    out.push(best[0]!);
    // `default → Hold, Notify the owner and Log it` names three.
    const more = /^["'`\])*]*\s*(?:,\s*(?:and\s+)?|and\s+)/i.exec(rest.slice(longest));
    if (!more) return out;
    rest = rest.slice(longest + more[0].length);
  }
}

/** Where a row of the plan goes, and on which route: by the word before the arrow in its cell, then by its sentence. */
function routesOf(goes: readonly { to: string; on: string | null }[], sentence: string): PlannedStep["goes"] {
  const targets = goes.map((x) => x.to);
  const labels = new Map<string, string>();
  const defaults: string[][] = [];
  for (const m of sentence.matchAll(/(?:`([^`]+)`|([\p{L}\p{N}_-]+))(?:\s+route)?\s*(→|->|goes to\b|to\b|:)\s*/giu)) {
    const label = (m[1] ?? m[2])!;
    const other = DEFAULT.test(label);
    // "to" and ":" stand in too many sentences to mean a route after any other word.
    if (!other && /^(?:to|:)$/i.test(m[3]!)) continue;
    const to = leadsTo(sentence.slice(m.index + m[0].length).split(/;|\.(?=\s|$)/, 1)[0]!, targets);
    if (to && other) defaults.push(to);
    else for (const x of to ?? []) labels.set(x, label);
  }
  const marked = goes.filter((x) => x.on !== null && DEFAULT.test(x.on)).map((x) => x.to);
  // What the table marks comes before the sentence, and two sentences that name another default each settle nothing.
  const other = marked.length ? marked : defaults.length && defaults.every((x) => sameNames(x, defaults[0]!)) ? defaults[0]! : null;
  return goes.map(({ to, on }) => {
    const label = on ?? labels.get(to);
    const by = on !== null && (DEFAULT.test(on) || !OTHERWISE.test(on)) ? DEFAULT.test(on) : other ? other.includes(to) : on !== null ? true : labels.has(to) && !OTHERWISE.test(labels.get(to)!) ? false : null;
    return { key: stepKey(to), other: by, ...(label && !DEFAULT.test(label) ? { label } : {}) };
  });
}
const sameNames = (x: readonly string[], y: readonly string[]) => x.length === y.length && x.every((n) => y.includes(n));

type Fine = "rep_task" | "message" | "audiences" | null;
const fineRow = (type: string | null, name: string): Fine =>
  /\brep[ _-]?task\b/i.test(type ?? "") ? "rep_task" : /\bmessage\b/i.test(type ?? "") ? "message" : /\baudiences?\b/i.test(type ?? "") || /^\W*(?:write to )?audiences\b/i.test(name) ? "audiences" : null;
const fineItem = (text: string): Fine => { const k = itemKind(text); return k === "rep_task" || k === "message" || k === "audiences" ? k : null; };
/** The kind a sentence declares, in the table's own terms; null when it starts with no type. */
const kindOfItem = (text: string): string | null => {
  const k = itemKind(text);
  if (k === "other") return HOLDS.test(text) ? nodeKind(HOLDS.exec(text)![1]!) : null;
  return k === "function_call" ? "subworkflow" : fineItem(text) ? "tool" : k;
};
const calling = (kind: string | null) => (kind === "subworkflow" ? "tool" : kind);

/** Which sentence of the plan is about which row of its table: by name, then by the words they share, then by what is left over in order. */
function sentencesFor(rows: readonly { name: string; type: string | null }[], items: readonly { n: string; text: string }[]): Map<number, number> {
  const out = new Map<number, number>();
  const used = new Set<number>();
  const fits = (r: number, i: number) => {
    const [x, y] = [fineRow(rows[r]!.type, rows[r]!.name), fineItem(items[i]!.text)];
    const [a, b] = [calling(nodeKind(rows[r]!.type)) ?? (x ? "tool" : null), calling(kindOfItem(items[i]!.text))];
    return (a === null || b === null || a === b) && (x === y || !x || !y);
  };
  const bare = (name: string) => fold(name.replace(LABEL, ""));
  const scored = rows.flatMap((row, r) => items.flatMap((item, i) => {
    const said = fold(oneLine(item.text).replace(TYPED, ""));
    const name = bare(row.name);
    if (name.length > 2 && (said.startsWith(name) || (fits(r, i) && said.includes(name)))) return [{ r, i, score: 100 + name.length }];
    if (!fits(r, i)) return [];
    const [mine, theirs] = [tokens(row.name.replace(LABEL, ""), 2), tokens(item.text.replace(TYPED, ""), 2)];
    const shared = [...mine].filter((x) => theirs.has(x)).length;
    return shared && shared / mine.size >= 1 / 3 ? [{ r, i, score: shared / mine.size + shared / 100 }] : [];
  }));
  for (const { r, i, score } of scored.sort((a, b) => b.score - a.score || Math.abs(a.r - a.i) - Math.abs(b.r - b.i))) {
    if (out.has(r) || (used.has(i) && score < 100)) continue;
    out.set(r, i);
    used.add(i);
  }
  const kinds = new Set(rows.map((x) => calling(nodeKind(x.type))));
  for (const kind of kinds) {
    if (kind === null) continue;
    const left = rows.flatMap((x, r) => (!out.has(r) && calling(nodeKind(x.type)) === kind ? [r] : []));
    const free = items.flatMap((x, i) => (!used.has(i) && calling(kindOfItem(x.text)) === kind ? [i] : []));
    if (left.length === free.length) left.forEach((r, at) => { if (fits(r, free[at]!)) out.set(r, free[at]!), used.add(free[at]!); });
  }
  return out;
}

export interface PlanInput {
  plan: string;
  /** What planSends found in the same plan. */
  sends: PlanSends;
  /** The client's functions, by id. */
  functions?: ReadonlyMap<string, string>;
  twin?: boolean;
}

/**
 * What the plan's sentences say it sends (planSends), once its column "Who gets it" has settled what it can
 * (declaredSends, send-to.ts). The column adds: a row that says somebody or some system gets something sends, whatever
 * its sentence says. It settles only a sentence that Greenware can't judge and that names nobody and no app, when every
 * row it stands for says that nobody gets anything, and when every such sentence and every row that sends has its pair. That a row is a check settles nothing of a sentence that says more of it. A known sending action, and words that speak of a send, stay marked.
 */
export function byDeclaration(plan: string, sends: PlanSends, declared: readonly DeclaredSend[] | "unknown"): PlanSends {
  if (declared === "unknown") return { ...sends, nothing: false };
  const rows = (planRows(plan) ?? []).filter((x) => nodeKind(x.type) !== "trigger");
  const items = primitiveNodes(plan).filter((x) => itemKind(x.text) !== "trigger");
  const sentence = sentencesFor(rows, items);
  const of = new Map(declared.map((d) => [stepKey(d.step), d]));
  const out: PlanSends = { ...sends, outside: [...sends.outside], reps: [...sends.reps], audiences: [...sends.audiences], unknown: [...sends.unknown], inside: [...sends.inside] };
  const take = (n: string): PlanStep | undefined => {
    for (const list of [out.unknown, out.audiences, out.inside]) { const at = list.findIndex((x) => x.n === n); if (at >= 0) return list.splice(at, 1)[0]; }
  };
  for (const d of declared) {
    if (d.declares !== "recipient" && d.declares !== "system" && d.declares !== "sends") continue;
    const item = items[sentence.get(rows.findIndex((x) => stepKey(x.name) === stepKey(d.step))) ?? -1];
    if (item && [...out.outside, ...out.reps].some((x) => x.n === item.n)) continue;
    const { n, says, whole } = (item && take(item.n)) ?? { n: d.step, says: d.step, whole: d.step };
    (d.gets?.kind === "user" ? out.reps : out.outside).push({ n, says, whole });
  }
  const cells = (n: string) => [...sentence].filter(([, i]) => items[i]!.n === n).map(([r]) => of.get(stepKey(rows[r]!.name))?.declares);
  // A sentence without a row, or a row that may send without a sentence, means that some pair may be the wrong one.
  const sure = sends.unknown.every((x) => cells(x.n).length) && rows.every((x, r) => sentence.has(r) || ["nobody", "flow"].includes(of.get(stepKey(x.name))?.declares ?? ""));
  out.unknown = out.unknown.filter((x) => {
    const own = cells(x.n);
    if (!sure || x.loud || !own.length || own.some((y) => y !== "nobody" && (y !== "flow" || HOLDS.test(x.whole)))) return true;
    out.inside.push({ n: x.n, says: x.says, whole: x.whole });
    out.byWord = true;
    return false;
  });
  out.nothing = items.length > 0 && declared.every((d) => d.declares === "nobody" || d.declares === "flow") && !out.outside.length && !out.reps.length && !out.unknown.length && !out.disagree.length;
  return out;
}

/** Every step of the plan's table but its triggers, with what its sentence says of it. Null when the plan has no table. */
export function plannedSteps({ plan, sends, functions = new Map(), twin = false }: PlanInput): PlannedStep[] | null {
  const written = planRows(plan);
  if (!written) return null;
  const known = new Set(written.map((x) => stepKey(x.name)));
  // A step only an edge names is planned too, and its type isn't known.
  const only = written.flatMap((x) => x.goes).filter((x) => !known.has(stepKey(x.to)));
  const all = [...written, ...new Map(only.map((x) => [stepKey(x.to), { name: x.to, type: null as string | null, goes: [] as (typeof written)[number]["goes"] }])).values()];
  const isTrigger = (x: { type: string | null }) => nodeKind(x.type) === "trigger";
  const rows = all.filter((x) => !isTrigger(x));
  const items = primitiveNodes(plan).filter((x) => itemKind(x.text) !== "trigger");
  const sentence = sentencesFor(rows, items);
  const triggers = new Set(all.filter(isTrigger).map((x) => stepKey(x.name)));
  const led = new Set(all.flatMap((x) => (triggers.has(stepKey(x.name)) ? [] : x.goes.map((y) => stepKey(y.to)))));
  const started = new Set(all.filter(isTrigger).flatMap((x) => x.goes.map((y) => stepKey(y.to))));
  const found = (n: string, of: readonly PlanStep[]) => of.find((x) => x.n === n);
  return rows.map((row, r): PlannedStep => {
    const item = items[sentence.get(r) ?? -1];
    // A tool step whose cell says that a Clay user gets it is a rep task: Clay has no other step that does that.
    const fine = (/\ba clay user\b/i.test("gets" in row && typeof row.gets === "string" ? row.gets : "") ? "rep_task" : fineRow(row.type, row.name)) ?? (item ? fineItem(item.text) : null);
    const n = item?.n ?? "";
    const step = item && [sends.outside, sends.reps, sends.audiences, sends.unknown, sends.inside].map((x) => found(n, x)).find(Boolean);
    const text = `${row.name}. ${step?.whole ?? ""}`;
    const role: Role = fine === "rep_task" ? "person"
      : fine === "message" || found(n, sends.outside) || found(row.name, sends.outside) || sends.unknown.some((x) => x.n === n && x.loud) ? "sends"
      : fine === "audiences" || found(n, sends.audiences) ? "saves"
      : "other";
    const action = item ? actionOf(item.text) : null;
    const starts = started.has(stepKey(row.name)) || !led.has(stepKey(row.name));
    return {
      key: stepKey(row.name), name: row.name, type: row.type, role, asks: GUARDS.test(`${row.name}. ${step?.says ?? ""}`),
      ...(step ? { says: step.says.replace(/^\W*(?:conditional|delay|merge|map|loop|repeat|rep task)\b[*_]*\s*(?:\([^)]*\))?\s*:\s*(?=\S)/i, ""), whole: step.whole } : {}),
      actions: action ? [action] : item && !RULES_OUT.test(item.text) ? actionsIn(item.text, twin) : [],
      apps: appsIn(text),
      calls: !item ? null : /^\W*tool\s*\(clay_function/i.test(item.text) || itemKind(item.text) === "function_call" ? "function" : /^\W*tool\s*\(clay_action/i.test(item.text) || action ? "action" : null,
      functions: item ? [...new Set([...callsOf(item.text, functions), ...[...functions].filter(([, name]) => fold(name).length > 3 && fold(item.text).includes(fold(name))).map(([id]) => id)])] : [],
      numbers: saidNumbers(`${row.name}. ${item?.text ?? ""}`),
      goes: routesOf(row.goes, item ? oneLine(item.text) : ""),
      ...(starts ? { starts: true as const } : {}),
    };
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// One step against the other

/** Which app an action's package belongs to, by the names of the package's own actions; null when none of them says. Made when it is first asked for: open-settings.ts may not have its list yet while this file loads. */
let packages: ReadonlyMap<string, string> | null = null;
function appsByPackage(): ReadonlyMap<string, string> {
  const keys = new Map<string, string[]>();
  for (const a of catalog.actions as { package: string; key: string }[]) keys.set(a.package, [...(keys.get(a.package) ?? []), a.key]);
  const names = [...CONNECTIONS.map((x) => x.replace(/-key-pair$/, "")), "google-bigquery", "google-sheets", "gmail", "outlook", "notion", "airtable"];
  return new Map([...keys].flatMap(([pkg, own]) => { const app = names.find((x) => own.some((k) => k.startsWith(`${x}-`))); return app ? [[pkg, app.replace("google-bigquery", "bigquery")] as const] : []; }));
}

interface Tool { action?: string; pkg?: string; app?: string; function?: string; special?: "message" | "rep_task"; raw: string }
function toolOf(raw: string): Tool {
  if (raw === "message" || raw === "rep_task") return { special: raw, raw };
  const fn = /^(?:clay_function:(?:function:)?([^/]+)\/|subworkflow:(.+)$)/.exec(raw);
  if (fn) return { function: fn[1] ?? fn[2]!, raw };
  const [, pkg = "", action = ""] = /^clay_action:([^/]*)\/([^?]*)/.exec(raw) ?? [];
  const app = (packages ??= appsByPackage()).get(pkg);
  return action ? { action, pkg, ...(app ? { app } : {}), raw } : { raw };
}
const withApp = (action: string, app?: string) => `${action}${app ? ` (${appName(app)})` : ""}`;
const toolWords = (t: Tool): string => t.special === "message" ? "a message" : t.special ? "a rep task" : t.function ? `a call to the function ${t.function}` : t.action ? withApp(t.action, t.app) : t.raw;

const idLike = (v: string) => /^[\w-]*\d[\w-]*$/.test(v) || /^\d+$/.test(v);
const hosts = (s: string) => [...s.matchAll(/https?:\/\/([^\s/"'`<>)]+)/gi)].map((m) => m[1]!.toLowerCase());
const emails = (s: string) => [...s.matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)].map((m) => m[0].toLowerCase());

/** The places of one sort that a sentence names, each time it does: `campaign 4417`, `#ae-lookalikes`, a web address, an email address. */
function namesOf(text: string, sort: string): string[] {
  if (sort === "address") return hosts(text);
  if (sort === "mail") return emails(text);
  const word = new RegExp(`\\b${sort}s?\\s+(?:ids?\\s+|named\\s+|called\\s+)?(?:"([^"]+)"|\`([^\`]+)\`|\\(?([A-Za-z]*\\d[\\w-]*)\\)?)`, "gi");
  return [...[...text.matchAll(word)].map((m) => (m[1] ?? m[2] ?? m[3])!), ...(sort === "channel" ? [...text.matchAll(/(?<![\w&])#[a-z][\w-]*/gi)].map((m) => m[0]) : [])];
}
const placesIn = (text: string, sort: string): string[] => [...new Set(namesOf(text, sort))];
/** What sort of place an input holds, by its name; null when it holds none. */
export function placeSort(key: string): string | null {
  const words = keyWords(key);
  if (/\b(?:url|endpoint|webhook)\b/.test(words)) return "address";
  if (/^(?:to|cc|bcc|from)$|\b(?:recipients?|mailbox|sender|(?:to|from) (?:email|address))\b/.test(words)) return "mail";
  return CLASSES.find((x) => new RegExp(`\\b${x}s?\\b`).test(words)) ?? null;
}

/** What stands for a place the draft doesn't fix. */
export const ELSEWHERE = "taken from another step or the record";
export interface Placed { key: string; value: string; planned: string | null; is: "other" | "unclear" | "unsaid" }
/** Each place the draft fixes that the plan doesn't name as such. */
function placesOf(p: PlannedStep, b: BuiltStep): Placed[] {
  const whole = `${p.name}. ${p.whole ?? ""}`;
  return Object.entries(b.to).flatMap(([key, value]): Placed[] => {
    const named = placesIn(whole, placeSort(key) ?? key);
    if (value === ELSEWHERE) return named.length ? [{ key: keyWords(key), value, planned: named.join(", "), is: "unclear" }] : [];
    const v = value.replace(/^#/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    if (!v || new RegExp(`(?<![\\w-])${v}(?![\\w-])`, "i").test(whole)) return named.length > 1 && RULES_OUT.test(whole) ? [{ key: keyWords(key), value, planned: named.join(", "), is: "unclear" }] : [];
    const theirs = named;
    if (!theirs.length) return [{ key: keyWords(key), value, planned: null, is: "unsaid" }];
    // An id and a name can be the same place, and nothing here says whether they are.
    const alike = theirs.every((x) => idLike(x) === idLike(value)) || ["address", "mail"].includes(placeSort(key)!);
    return [{ key: keyWords(key), value, planned: theirs.join(", "), is: alike ? "other" : "unclear" }];
  });
}

export interface Changed { plan: PlannedStep; step: BuiltStep; planned: string; built: string }
const a = (word: string) => `${/^[aeiou]/i.test(word) ? "an" : "a"} ${word}`;
const typeWords = (type: string | null) => a((type ?? "step of no known type").replace(/[_-]+/g, " ").trim().toLowerCase().replace(/^(code|delay|map|merge|repeat|loop|tool)$/, "$1 step"));

/** What the draft's step does instead of what was approved, in pairs of what was planned and what was built. */
function differs(p: PlannedStep, b: BuiltStep): [string, string][] {
  const [was, is] = [nodeKind(p.type), nodeKind(b.type)];
  const tools = b.tools.map(toolOf);
  const built = tools.length ? tools.map(toolWords).join(", ") : typeWords(b.type);
  // A row says "tool" of a call to a workflow function too, when its sentence says that it calls one.
  const same = was === is || (p.calls === "function" && calling(was) === calling(is));
  if (was && is && !same) return [[typeWords(p.type), tools.length ? `${typeWords(b.type)} with ${built}` : typeWords(b.type)]];
  const fine = fineRow(p.type, p.name);
  const special = fine === "rep_task" ? "rep_task" : fine === "message" ? "message" : null;
  if (special && !tools.some((t) => t.special === special)) return [[special === "message" ? "a message" : "a rep task", built]];
  const extra = tools.filter((t) => t.special && t.special !== special && p.role !== "person");
  if (extra.length && p.type && (p.calls || p.actions.length || p.role === "saves" || nodeKind(p.type) !== "tool")) return [[p.actions.length ? p.actions.join(" or ") : `${typeWords(p.type)}`, built]];
  if (p.role === "saves" && b.does !== "saves") return [["a save to Clay's own Audiences", built]];
  const actions = tools.filter((t) => t.action);
  const calls = tools.filter((t) => t.function);
  if (p.actions.length) {
    const others = actions.filter((t) => !p.actions.includes(t.action!));
    // A step may name an action it only mentions. What the draft calls has to be named, and at least one that is named has to be called.
    if (!actions.some((t) => p.actions.includes(t.action!)) || (others.length && b.does !== "nothing")) return [[p.actions.map((x) => withApp(x, p.apps.length === 1 ? p.apps[0] : undefined)).join(" or "), built]];
    return [];
  }
  if (p.calls === "function" && actions.length && !calls.length) return [["a call to a function", built]];
  if (p.calls === "action" && calls.length) return [["a Clay action", built]];
  if (p.functions.length && calls.some((t) => !p.functions.includes(t.function!))) return [[`a call to the function ${p.functions.join(" or ")}`, built]];
  const apps = [...new Set(actions.flatMap((t) => t.app ?? []))];
  if (b.does !== "nothing" && p.apps.length && apps.some((x) => !p.apps.includes(x))) return [[`something in ${p.apps.map(appName).join(" or ")}`, built]];
  return [];
}

/** What it sends or writes with that the plan never names, so nobody approved it by name. */
const unnamed = (p: PlannedStep, b: BuiltStep): string[] =>
  b.does !== "outside" && b.does !== "unknown" ? []
  : b.tools.map(toolOf).filter((t) => (t.action && !p.actions.includes(t.action)) || (t.function && !p.functions.includes(t.function) && !(p.whole ?? "").includes(t.function)) || (t.special && p.role !== "person" && p.role !== "sends")).map(toolWords);

/** Steps whose work is a text: a number the plan names stands in that text or nowhere, and texts aren't compared. */
const TEXTS = new Set(["code", "agent"]);
/**
 * The plan's numbers against the step's. One that names a place ("campaign 4417") is no setting: it is compared as the
 * place it is, so it counts here only when no input of that sort has it and nothing above says so.
 */
function numbersOf(p: PlannedStep, b: BuiltStep, places: readonly Placed[]): Numbers | null {
  if (!b.numbers) return null;
  const whole = `${p.name}. ${p.whole ?? ""}`;
  const said = [...p.numbers];
  for (const [key, value] of Object.entries(b.to)) {
    const sort = placeSort(key) ?? key;
    const told = places.filter((x) => x.key === keyWords(key) && x.planned !== null).flatMap((x) => x.planned!.split(", "));
    // Each time it stands there as that place, and no other time: "campaign 3, at most 3 leads" still limits.
    for (const name of namesOf(whole, sort)) {
      const at = name === value || told.includes(name) ? said.findIndex((s) => !s.unit && !s.percent && String(s.value) === name) : -1;
      if (at >= 0) said.splice(at, 1);
    }
  }
  const n = compareNumbers(said, b.numbers, p.approved);
  return TEXTS.has(nodeKind(b.type) ?? "") || b.tools.some((t) => t === "message" || t === "rep_task") ? { ...n, missing: [] } : n;
}

// ---------------------------------------------------------------------------------------------------------------------
// What stood before what

type Wire = { from: string; to: string; other: boolean | null; rule?: readonly string[] };
/** Every step a run can get to from these, without going through `without`. */
function reach(from: Iterable<string>, wires: readonly Wire[], without?: string): Set<string> {
  const seen = new Set([...from].filter((x) => x !== without));
  for (const at of seen) for (const w of wires) if (w.from === at && w.to !== without) seen.add(w.to);
  return seen;
}
/** Whether a run gets to `to` only through `by`, on which of its routes, and on which it doesn't. */
function through(starts: readonly string[], wires: readonly Wire[], by: string, to: string): { only: boolean; on: Wire[]; off: Wire[] } {
  const leads = (w: Wire) => w.to === to || reach([w.to], wires, by).has(to);
  const own = wires.filter((w) => w.from === by);
  return { only: !reach(starts, wires, by).has(to), on: own.filter(leads), off: own.filter((w) => !leads(w)) };
}
type Routes = ReturnType<typeof through>;

/**
 * Whether a step stands on the route of a condition that the plan put it on. A rule by the plan's own name for the route
 * settles it. Else the default route is told from the others, and one rule from another only by such a name. A default
 * route also takes everyone the condition got no answer for, so it is never as planned unless the plan put the step there.
 * `unclear`: Greenware can't tell. Null: the condition leads nowhere else, on either side, so there is no other route to be on.
 */
function onItsRoute(was: Routes, now: Routes): "same" | "other" | "unclear" | null {
  const called = (w: Wire, by: readonly Wire[]) => by.some((p) => p.rule?.some((x) => w.rule?.some((y) => fold(x) === fold(y))));
  const onDefault = was.on.some((w) => w.other === true);
  if (now.on.every((w) => called(w, was.on) && (onDefault || w.other !== true))) return "same";
  if (now.on.some((w) => called(w, was.off))) return "other";
  // Every other route has the plan's name for it, so this is the one that is left, unless it is a default the plan doesn't have.
  if ((onDefault || now.on.every((w) => w.other === false)) && was.off.length && now.off.length && now.off.every((w) => called(w, was.off)) && was.off.every((w) => called(w, now.off))) return "same";
  const [before, after] = [was, now].map((x) => x.on.map((w) => w.other)) as [(boolean | null)[], (boolean | null)[]];
  if (before.includes(null)) return was.off.length || after.includes(true) ? "unclear" : null;
  if (after.some((x) => x !== null && !before.includes(x))) return "other";
  if (!was.off.length && !now.off.length) return null;
  // The default route is one. Of several rules, only a name tells which one this is.
  const rules = (x: Routes) => x.off.some((w) => w.other !== true);
  return after.includes(null) || (after.includes(false) && (rules(was) || rules(now))) ? "unclear" : "same";
}

export interface Moved { step: BuiltStep; /** Steps the plan put before it, and that a run of the draft can now go around. */ past: PlannedStep[]; /** Conditions it now stands on another route of. */ route: PlannedStep[]; /** Conditions of which Greenware can't tell whether it stands on the route the plan put it on. */ unsaid: PlannedStep[] }

function movedSteps(planned: readonly PlannedStep[], built: BuiltSteps, pairs: readonly { plan: PlannedStep; step: BuiltStep }[]): Moved[] | null {
  const acting = pairs.filter((x) => x.step.does !== "nothing");
  if (!acting.length) return [];
  if (!built.wires) return null;
  const was: Wire[] = planned.flatMap((x) => x.goes.map((y) => ({ from: x.key, to: y.key, other: y.other, ...(y.label ? { rule: [y.label] } : {}) })));
  const starts = planned.filter((x) => x.starts).map((x) => x.key);
  const ids = new Set(built.steps.map((x) => x.id));
  const now = built.wires.filter((w) => ids.has(w.from) && ids.has(w.to));
  const roots = built.steps.filter((x) => { const into = built.wires!.filter((w) => w.to === x.id); return !into.length || into.some((w) => !ids.has(w.from)); }).map((x) => x.id);
  // A condition sends nothing, whatever its words speak of ("Clear to email?").
  const guards = pairs.filter((x) => x.plan.role === "other" || x.plan.role === "person" || x.plan.asks || nodeKind(x.plan.type) === "conditional");
  return acting.flatMap(({ plan, step }): Moved[] => {
    const out: Moved = { step, past: [], route: [], unsaid: [] };
    for (const g of guards) {
      if (g.step.id === step.id) continue;
      const before = through(starts, was, g.plan.key, plan.key);
      if (!before.only || !before.on.length) continue;
      const after = through(roots, now, g.step.id, step.id);
      if (!after.only || !after.on.length) out.past.push(g.plan);
      else if (nodeKind(g.plan.type) === "conditional") {
        const is = onItsRoute(before, after);
        if (is === "other") out.route.push(g.plan);
        else if (is === "unclear") out.unsaid.push(g.plan);
      }
    }
    return out.past.length || out.route.length || out.unsaid.length ? [out] : [];
  });
}

// ---------------------------------------------------------------------------------------------------------------------
// All of it

export interface StepMatch {
  pairs: { plan: PlannedStep; step: BuiltStep; places: Placed[]; unnamed: string[]; /** Null when the settings of the draft's step weren't read. */ numbers: Numbers | null }[];
  /** Steps of the draft that the plan doesn't have. */
  added: BuiltStep[];
  /** Steps of the plan that the draft doesn't have. */
  dropped: PlannedStep[];
  changed: Changed[];
  /** Names that more than one step goes by, on either side, so which is which can't be told. */
  twice: { name: string; planned: number; steps: BuiltStep[] }[];
  /** Null when the draft's connections can't be read. */
  moved: Moved[] | null;
}

export function matchSteps(planned: readonly PlannedStep[], built: BuiltSteps): StepMatch {
  const by = <T extends { key: string }>(xs: readonly T[]) => { const m = new Map<string, T[]>(); for (const x of xs) m.set(x.key, [...(m.get(x.key) ?? []), x]); return m; };
  const [was, is] = [by(planned), by(built.steps)];
  const out: StepMatch = { pairs: [], added: built.steps.filter((x) => !was.has(x.key)), dropped: planned.filter((x) => !is.has(x.key)), changed: [], twice: [], moved: [] };
  for (const [key, ps] of was) {
    const bs = is.get(key) ?? [];
    if (ps.length > 1 || bs.length > 1) out.twice.push({ name: ps[0]!.name, planned: ps.length, steps: bs });
    if (ps.length !== 1 || bs.length !== 1) continue;
    const [plan, step] = [ps[0]!, bs[0]!];
    const places = step.does === "outside" || step.does === "unknown" ? placesOf(plan, step) : [];
    const what = [...differs(plan, step), ...places.filter((x) => x.is === "other").map((x): [string, string] => [`${x.key} ${x.planned}`, `${x.key} ${x.value}`])];
    out.pairs.push({ plan, step, places, unnamed: what.length ? [] : unnamed(plan, step), numbers: numbersOf(plan, step, places) });
    if (what.length) out.changed.push({ plan, step, planned: what.map((x) => x[0]).join(" and "), built: what.map((x) => x[1]).join(" and ") });
  }
  out.moved = movedSteps(planned, built, out.pairs);
  return out;
}

/**
 * Build's reasons, out of the differences it recorded. Each is found by the whole sentence plan-graph.ts writes for it,
 * never by a pattern, because a name may hold anything. `edges`: how many are about connections. `stray`: those about a
 * step that fit nothing in the plan and the draft as they are now.
 */
export function reasonsIn(lines: readonly string[], planned: readonly PlannedStep[], built: readonly BuiltStep[]): { of: (kind: "added" | "dropped" | "retyped", key: string) => string | undefined; edges: string[]; stray: string[] } {
  const wanted = [
    ...built.map((x) => ({ id: `added\n${x.key}`, says: describeDifference({ kind: "node-added", node: x.name, key: x.key }) })),
    ...planned.flatMap((x) => [
      { id: `dropped\n${x.key}`, says: describeDifference({ kind: "node-dropped", node: x.name, key: x.key }) },
      ...built.filter((y) => y.key === x.key && x.type && y.type).map((y) => ({ id: `retyped\n${x.key}`, says: describeDifference({ kind: "node-retyped", node: x.name, plannedType: x.type!, builtType: y.type!, key: x.key }) })),
    ]),
    // A name can hold the words that end another step's sentence: the longest that fits is the one it was written for.
  ].sort((x, y) => y.says.length - x.says.length);
  const reasons = new Map<string, string>();
  const [edges, stray]: [string[], string[]] = [[], []];
  for (const l of lines) {
    const w = wanted.find((x) => l === x.says || l.startsWith(`${x.says} — `));
    if (w) { if (!reasons.has(w.id)) reasons.set(w.id, l.slice(w.says.length + 3)); }
    else if (/^(?:the draft|the plan's graph) wires "/.test(l)) edges.push(l);
    else stray.push(l);
  }
  return { of: (kind, key) => reasons.get(`${kind}\n${key}`), edges, stray };
}

/** What a dropped step was, the heaviest first: one that asks for a person's word or keeps somebody out, a person's task, one that sends (each a line of its own), and every other one. */
export const weightOf = (p: PlannedStep): 0 | 1 | 2 | 3 => (p.role === "person" ? 1 : p.asks ? 0 : p.role === "sends" ? 2 : 3);
