import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Factory } from "./factory.ts";
import { type GraphNode, graphNodes } from "./function-contracts.ts";
import { type PlayRef, playDir, refString } from "./play.ts";
import { optOutLines } from "./opt-out-lines.ts";
import { quoted } from "./printable.ts";
import type { GoLiveEdit } from "./golive.ts";
import { type Called, listEditErrors, listInput, listPaths, ANSWER, listUse, lookups, OLDER_ANSWER, withEdits } from "./list-use.ts";
import { calledVersions, type Read, undeclared } from "./list-reads.ts";
import type { SnapshotRecord } from "./schemas.ts";
import { DAMAGED, isOlderCode, LIST_INPUTS, listFingerprint, listKind, listProblem, namedLists, stepNamedFor, suppressionListHash, suppressionLists } from "./suppression.ts";

/**
 * Which opt-out lists a workflow's own steps hold (ORCHID-762). A list is known current, known old, or not known. The
 * script of a step decides: never its name alone, and never what a spec says in passing. A script Clay didn't show is
 * not known, and whoever asks says so and puts it to a person.
 */
export interface StepLists {
  /** Each list a step holds, by its fingerprint (listFingerprint): the saved list's own when they hold the same entries (suppressionListHash). */
  hashes: Record<string, string>;
  /** Steps that may hold a list, and nobody can tell which or in what version. */
  unknown: string[];
  /** All of `unknown` is steps whose code Clay doesn't show, and none is named for a list: while no list is saved, there is none to compare them with. */
  unnamed?: true;
  /** The ones of `unknown` whose code Clay does show: Build can put those right. */
  foreign?: ForeignStep[];
  /** Lists a step holds in the code an earlier gw wrote, which lets on whoever it can't look up. */
  older?: string[];
  /** Each version that was read, by itself: a list one of them holds says nothing about another. */
  each?: VersionLists[];
}

/** A step that holds a list in code of its own, or is only named for one. */
export interface ForeignStep {
  step: string;
  /** The list its name says. */
  called: string | null;
  /** Its code holds a list. False: only its name says so. */
  holds: boolean;
}

export interface VersionLists {
  /** Null for a draft. */
  version: string | null;
  lists: string[];
  /** Every step that could hold a list was read, and is the generated code or holds none. */
  whole: boolean;
}

/**
 * The script of a code step, or null when Clay didn't show it. A draft shows it as `code`. A version may keep it in
 * `currentScriptVersion`, which is the script this version runs only when it is the one the step names.
 */
export function stepScript(n: GraphNode): string | null {
  if (typeof n.code === "string") return n.code;
  const kept = n.currentScriptVersion as { id?: unknown; code?: unknown } | null | undefined;
  return kept && typeof kept.code === "string" && typeof kept.id === "string" && kept.id === n.scriptVersionId ? kept.code : null;
}

const HOLDS_A_LIST = /^SUPPRESSED = frozenset\(/m;
const stepName = (n: GraphNode) => quoted(String(n.name ?? n.id ?? "a step"));

/**
 * A published version with the code Clay left out of it. `graph get` shows a step's code, and only the draft's: that is
 * this version's too while no later one was made. Anything else stays without its code, so not known.
 */
export function withCode(read: (args: string[]) => unknown, workflowId: string, version: unknown): unknown {
  const { id } = version as { id?: unknown };
  const nodes = graphNodes(version);
  if (typeof id !== "string" || !nodes.some((n) => n.nodeType === "code" && stepScript(n) === null)) return version;
  try {
    const code = new Map(graphNodes(read(["workflows", "graph", "get", workflowId, "--mode", "full"])).map((n) => [n.id, stepScript(n)]));
    // Read after the draft: an edit made in between has a later version by now.
    const latest = (read(["workflows", "snapshots", "list", workflowId]) as { data?: Array<{ id?: unknown }> } | undefined)?.data?.[0]?.id;
    return latest === id ? { ...(version as object), nodes: nodes.map((n) => (stepScript(n) === null && code.get(n.id) ? { ...n, code: code.get(n.id) } : n)) } : version;
  } catch {
    return version;
  }
}

/** The lists a step's own script says it holds, by the header `gw client suppression` writes. */
function headerLists(script: string): string[] {
  const first = script.trimStart().split("\n")[0]!;
  return first.startsWith("#") ? namedLists(first, true) : [];
}

/** `graphs`: every version that runs. `members`: the steps that become a function; one outside them stays behind in the draft. */
export function stepLists(f: Factory, client: string, graphs: readonly unknown[], members?: readonly string[]): StepLists {
  const out: StepLists = { hashes: {}, unknown: [] };
  const hidden = new Map<string, boolean>();
  const foreign = new Map<string, ForeignStep>();
  const older = new Set<string>();
  const each = graphs.map((g): VersionLists => ({ version: typeof (g as { id?: unknown } | null)?.id === "string" ? (g as { id: string }).id : null, lists: [], whole: true }));
  for (const [i, n] of graphs.flatMap((g, i) => graphNodes(g).filter((x) => !members || members.includes(String(x.id))).map((x) => [i, x] as const))) {
    const called = stepNamedFor(String(n.name ?? ""));
    const script = stepScript(n);
    if (script === null) {
      // Said also while no list is saved: one may be later. A step of another type holds no script, whatever its name.
      if (n.nodeType === "code" || n.nodeType === undefined) {
        hidden.set(stepName(n), called !== null);
        each[i]!.whole = false;
      }
      continue;
    }
    const names = headerLists(script);
    const holds = HOLDS_A_LIST.test(script);
    // Named for one list and holding another's code, nobody is told when the first one is saved.
    const other = called !== null && !names.some((x) => called === x || called.startsWith(`${x}-`));
    if (names.length ? other : holds || called !== null) {
      foreign.set(`${stepName(n)} ${holds}`, { step: stepName(n), called, holds });
      each[i]!.whole = false;
    }
    for (const name of names) {
      each[i]!.lists.push(name);
      const hash = listFingerprint(f, script);
      if (isOlderCode(script)) older.add(name);
      // Two versions or two steps of one list: the one that isn't the saved list is what counts.
      if (out.hashes[name] === undefined || out.hashes[name] === suppressionListHash(f, client, name)) out.hashes[name] = hash;
    }
  }
  // The steps named for a list first: those are the ones to open in Clay.
  const names = [...hidden].sort((a, b) => Number(b[1]) - Number(a[1])).map(([name]) => name);
  const more = names.length > 3 ? ` and ${names.length - 3} more` : "";
  if (names.length) out.unknown.push(`Clay doesn't show the code of its step${names.length === 1 ? "" : "s"} ${names.slice(0, 3).join(", ")}${more}, so nobody can tell whether ${names.length === 1 ? "it holds" : "they hold"} an opt-out list, or which version`);
  if (names.length && !foreign.size && ![...hidden.values()].includes(true)) out.unnamed = true;
  out.unknown.push(...new Set([...foreign.values()].map((x) => `its step ${x.step} holds an opt-out list, or is named for one, and its code isn't the generated code, so nobody can tell which list or version it holds`)));
  return { ...out, each, ...(foreign.size ? { foreign: [...foreign.values()] } : {}), ...(older.size ? { older: [...older].sort() } : {}) };
}

/** The lists a function or routine play's approved spec names, and the ones of them it leaves to whoever calls it (opt-out-lines.ts). */
export function specLists(f: Factory, ref: PlayRef): { lists: string[]; callers: string[] } {
  const spec = join(playDir(f, ref), "spec.md");
  return existsSync(spec) ? optOutLines(readFileSync(spec, "utf8")) : { lists: [], callers: [] };
}

/** The command a person saves a list with, and what goes in the file: whoever asked for it may only have typed a sentence. */
const saveFirst = (client: string, name: string | null) => `a person saves it first: gw client suppression ${client} ${name ?? "<name>"} --csv <file>, where${name ? "" : " `<name>` is lowercase letters, digits and dashes, and"} the file is a CSV with the heading \`domain\` (companies) or \`email\` (people), and one of them on each line below it`;

/** What a snapshot keeps of a list nobody can see stop anyone. */
type Checked = NonNullable<SnapshotRecord["onlyCheckedLists"]>[string];
type Applied = NonNullable<SnapshotRecord["appliedLists"]>[string];

/** What becomes of the people on each list a draft holds. */
export interface ListVerdicts {
  /** Lists nobody on them gets past, and what a person still has to know about each. */
  applied: Record<string, Applied>;
  /** Lists whose answer a later step reads, and Greenware can't see that anything stops whoever is on them. */
  onlyChecked: Record<string, Checked>;
  /** The ids of the steps that hold each list. */
  steps: Record<string, string[]>;
}

export interface BuiltLists extends StepLists, ListVerdicts {
  /** What Build has to put right. */
  errors: string[];
}

/** Each list step of a draft: the list it is for, whether it is given anybody to look up, and what the later steps do with its answer. */
function usedLists(graph: unknown, members?: readonly string[]) {
  return graphNodes(graph).filter((n) => !members || members.includes(String(n.id))).flatMap((n) => {
    const script = stepScript(n);
    const lists = script === null ? (n.nodeType === "code" ? [stepNamedFor(String(n.name ?? "")) ?? []].flat() : []) : headerLists(script);
    // Its own code says what it looks people up by, and what it answers. Hidden, or somebody else's, it may be either.
    const kind = script === null ? null : listKind(script);
    const older = kind !== null && isOlderCode(script!);
    const fields = kind ? (older ? [kind] : LIST_INPUTS[kind]) : ["email", "domain"];
    const says = kind === null ? undefined : older ? [OLDER_ANSWER] : [ANSWER];
    return lists.length ? [{ step: stepName(n), node: String(n.id), lists, fields, older, ...(kind ? { each: true as const } : {}), input: listInput(graph, String(n.id), fields), ...listUse(graph, String(n.id), members, says ?? [ANSWER, OLDER_ANSWER]) }] : [];
  });
}

/**
 * Why a list step leaves nobody out as it is built, or everyone, each with what Build has to do. `callers`: lists spec.md
 * leaves to whoever calls the function. `read`: to look up what the step it takes its input from is declared to give.
 */
export function idleLists(graph: unknown, members?: readonly string[], callers: readonly string[] = [], read?: Read): string[] {
  const inside = members ? " of the function (inside the group)" : "";
  return usedLists(graph, members).flatMap((x) => {
    const field = x.fields.join("` or `");
    // An earlier gw's step answers only who is on the list: Build puts the current one in its place.
    const none = x.older ? "finds nobody" : "clears nobody";
    const pin = `"${x.fields[0]}": {"type": "string", "sourceNodeId": "<the step or trigger that has it>", "sourcePath": "$.${x.fields[0]}"}`;
    if (x.input === "none") return [`nothing is pinned to the input \`${field}\` of the step ${x.step}, so it ${none}. Pin it in its inputSchema to the trigger, or to an earlier step that has it: ${pin}`];
    if (x.input === "late") return [`the input \`${field}\` of the step ${x.step} is pinned to a step that doesn't run before it, so it ${none}. Pin it in its inputSchema to the trigger, or to an earlier step that has it: ${pin}`];
    const missing = read ? lookups(graph, x.node, x.fields).flatMap((p) => undeclared(graph, p, read) ?? []) : [];
    if (missing.length) return missing.map((m) => `the input \`${field}\` of the step ${x.step} is pinned to \`${m.path}\` of ${m.from}, which doesn't give that, so it ${lookups(graph, x.node, x.fields).length > 1 ? "looks up less than it should" : "clears nobody"}. ${m.from === "the trigger" ? "The trigger" : m.from} gives ${m.known.slice(0, 12).map((k) => `\`${k}\``).join(", ")}${m.known.length > 12 ? ` and ${m.known.length - 12} more` : ""}. Pin it to the one that holds one ${x.fields[0]}, or add a step before it that returns one`);
    if (x.used) {
      const joined = members && x.lists.every((name) => callers.includes(name)) ? undefined : listPaths(graph, [{ id: x.node, fields: x.fields }], { members }).joined;
      return joined === undefined ? [] : [`the rule ${quoted(joined)} sends whoever the step ${x.step} cleared and whoever it didn't to the same step, so whoever is on the list goes on like everyone else. Give the rule on \`$.clear\` (operator True) the route that goes on, and a default route to a step of its own that reaches nothing outside Clay${members ? " and returns nothing of the person" : ""}`];
    }
    if (members && x.lists.every((name) => callers.includes(name))) return x.handed ? [] : [`spec.md says the caller decides about the opt-out list ${x.lists.map(quoted).join(" and ")}, and the function doesn't give the answer back: ${x.older ? "Build puts the current step in its place, and passes its answer on" : `pass \`clear\`, \`suppressed\` and \`reason\` of the step ${x.step} on in its last step`}`];
    if (x.older) return [`no later step${inside} uses what the step ${x.step} finds, so whoever is on the list goes on like everyone else. Build puts the current step in its place, with a rule step after it that stops them`];
    return [`no later step${inside} uses whether the step ${x.step} cleared somebody, so whoever is on the list goes on like everyone else. Act on its \`clear\` output in a later step${inside}: a rules conditional that pins \`$.clear\`, with one rule on it (operator True) whose route goes on, and a default route to a step that reaches nothing outside Clay${members ? " and returns nothing of the person" : ""}`];
  });
}

/**
 * What Gate B says of each list the steps of a draft hold, on the graph as its go-live edits leave it: "applies" only
 * when no path lets anybody through whom it didn't clear, and nobody is contacted at another address (listPaths). `callers`: lists spec.md leaves to whoever calls the
 * function. `called`: what the functions it calls do.
 */
export function listVerdicts(draft: unknown, edits: readonly GoLiveEdit[] = [], members?: readonly string[], callers: readonly string[] = [], called?: Called): ListVerdicts {
  const graph = withEdits(draft, edits);
  const applied: Record<string, Applied> = {};
  const checked: Record<string, Checked> = {};
  const used = usedLists(graph, members);
  const steps = (xs: typeof used) => xs.map((x) => ({ id: x.node, fields: x.fields, ...(x.each ? { each: x.each } : {}) }));
  const nameOf = (id: string) => String(graphNodes(graph).find((n) => String(n.id) === id)?.name ?? id);
  for (const name of new Set(used.flatMap((x) => x.lists))) {
    const mine = used.filter((x) => x.lists.includes(name));
    const p = listPaths(graph, steps(mine), { members, called, every: steps(used) });
    const more = p.reaches.length ? { reaches: p.reaches } : {};
    const by = p.checked.length ? { checked: p.checked } : {};
    // No ordinary row gets to these, so Verify asks for no test run of them. That says nothing of the list: the verdict is below.
    const aside = p.aside.length ? { aside: p.aside } : {};
    const lost = mine.find((x) => x.input !== null);
    const x = lost ?? mine[0]!;
    if (p.applies && !lost) {
      applied[name] = { from: nameOf(x.node), by: [...new Set(mine.flatMap((y) => { const given = lookups(graph, y.node, y.fields).map((z) => z.name); return given.length ? given : y.fields; }))], ...by, ...more, ...aside };
      continue;
    }
    const other = p.doubt === undefined ? p.other : undefined;
    const node = lost ? x.node : other?.step ?? p.step ?? x.by ?? x.node;
    const step = node === x.node ? "any step" : quoted(nameOf(node));
    const caller = callers.includes(name);
    const told = "The caller must stop everyone it isn't `clear` for";
    checked[name] = lost ? { why: `Greenware can't see where the step ${x.step} gets its ${x.fields.join(" or ")}`, node, ...aside }
      : caller && !p.contact && !p.blind && mine.every((y) => y.handed) ? { why: told, node, caller: true, ...by, ...more, ...aside }
      : caller && !p.contact && !p.blind ? { why: `${told}, and Greenware can't see that the function gives them the answer`, node, ...by, ...aside }
      : other ? { why: `Greenware can't see that the list looked up everyone it contacts: ${other.why}`, node, ...by, ...more, ...aside }
      : { why: `Greenware can't see that ${step} stops whoever is on it${p.doubt ? `: ${p.doubt}` : ""}`, node, ...by, ...aside };
  }
  return { applied, onlyChecked: checked, steps: Object.fromEntries([...new Set(used.flatMap((x) => x.lists))].map((name) => [name, used.filter((x) => x.lists.includes(name)).map((x) => x.node)])) };
}

/** Go-live edits that would change whom a draft leaves out, each with the way back: Plan writes golive.md, so only a new plan takes one out. */
export const listEdits = (ref: PlayRef, graph: unknown, edits: readonly GoLiveEdit[], members?: readonly string[]): string[] =>
  listEditErrors(graph, usedLists(graph, members).map((x) => x.node), edits).map((e) => `${e}: gw reopen ${refString(ref)} --gate A --comment "take the edit to the opt-out list step out of golive.md"`);

/** Why Build couldn't tell which lists some steps hold, as far as it matters now: hidden steps nobody named for a list are asked about once one is saved. */
export const uncheckedNow = (f: Factory, client: string, snap: Pick<SnapshotRecord, "uncheckedLists" | "uncheckedUnnamed">): string[] =>
  snap.uncheckedUnnamed && !suppressionLists(f, client).length ? [] : snap.uncheckedLists ?? [];

/**
 * What Build records of the draft it just built: every list its steps hold, whoever asked for them, and what is wrong
 * with one. `members`: the steps of a function, whose spec says which lists they hold; a workflow's plan is checked apart.
 */
export function builtLists(f: Factory, ref: PlayRef, graph: unknown, read: Read, members?: readonly string[], edits: readonly GoLiveEdit[] = []): BuiltLists {
  const held = stepLists(f, ref.client, [graph], members);
  const { lists: spec, callers } = members ? specLists(f, ref) : { lists: [], callers: [] };
  const file = (name: string) => join("clients", ref.client, "suppression", `${name}.py`);
  const saved = suppressionLists(f, ref.client);
  const retry = `. Then gw retry ${ref.client}/${ref.id}, and Build copies the generated code in`;
  const errors = (held.foreign ?? []).map((x) => {
    const mine = saved.filter((name) => x.called !== null && (x.called === name || x.called.startsWith(`${name}-`)));
    const copy = `copy ${(mine.length ? mine : saved).map(file).join(" or ")} into it unchanged`;
    const save = `${saveFirst(ref.client, x.called)}${retry}`;
    return `the step ${x.step} ${x.holds ? "holds an opt-out list" : "is named for an opt-out list"}, and its code isn't the generated code of a saved list, so nothing keeps it up to date. ${
      mine.length ? `The list is saved: ${copy}${x.holds ? "" : ", or rename the step if it applies none"}` : saved.length ? `If it is one of the saved lists, ${copy}. If it isn't saved yet, ${save}` : `The list isn't saved yet: ${save}`}`;
  });
  for (const name of [...new Set([...Object.keys(held.hashes), ...spec])].sort()) {
    const now = suppressionListHash(f, ref.client, name);
    const hash = held.hashes[name];
    if (now === DAMAGED) errors.push(listProblem(f, ref.client, name)!.text);
    else if (now === null) errors.push(`${spec.includes(name) ? "spec.md names" : "a step holds"} the opt-out list "${name}", and ${ref.client} has no saved list by that name (${file(name)}): ${saveFirst(ref.client, name)}${retry}`);
    // A step whose code Clay doesn't show may be the one: that is asked about at Gate B.
    else if (!hash) held.unknown.length || errors.push(`spec.md says the function applies the opt-out list "${name}", and no step of it holds it: it needs a code step inside the group, named "[GREENWARE] suppress: ${name}", that holds ${file(name)} unchanged`);
    else if (hash !== now) errors.push(`the step for the opt-out list "${name}" holds other code than ${file(name)} as it is saved now; copy the generated code unchanged`);
    else if (held.older?.includes(name)) errors.push(`the step for the opt-out list "${name}" holds the code an earlier gw wrote, which lets people on when it has nothing to look up. Copy ${file(name)} into it unchanged, and send only whom it answers \`clear\` for onward`);
  }
  // A hand-written step is replaced first.
  if (!held.foreign && !held.older) errors.push(...idleLists(graph, members, callers, read));
  errors.push(...listEdits(ref, graph, edits, members));
  return { ...held, errors, ...listVerdicts(graph, edits, members, callers, calledVersions(read)) };
}
