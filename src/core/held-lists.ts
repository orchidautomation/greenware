import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Factory } from "./factory.ts";
import { sha256 } from "./fsutil.ts";
import { type GraphNode, graphNodes } from "./function-contracts.ts";
import { type PlayRef, playDir } from "./play.ts";
import { optOutLines } from "./opt-out-lines.ts";
import { quoted } from "./printable.ts";
import { namedLists, suppressionListHash, suppressionLists } from "./suppression.ts";

/**
 * Which opt-out lists a workflow's own steps hold (ORCHID-762). A list is known current, known old, or not known. The
 * script of a step decides: never its name alone, and never what a spec says in passing. A script Clay didn't show is
 * not known, and whoever asks says so and puts it to a person.
 */
export interface StepLists {
  /** Each list a step holds, and the hash of the script it holds: the saved list's own hash when they are the same (suppressionListHash). */
  hashes: Record<string, string>;
  /** Steps that may hold a list, and nobody can tell which or in what version. */
  unknown: string[];
  /** The ones of `unknown` whose code Clay does show: Build can put those right. */
  foreign?: string[];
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

/** `graphs`: every version that runs. `members`: the steps that become a function; one outside them stays behind in the draft. */
export function stepLists(f: Factory, client: string, graphs: readonly unknown[], members?: readonly string[]): StepLists {
  const saved = suppressionLists(f, client);
  const out: StepLists = { hashes: {}, unknown: [] };
  const hidden = new Map<string, boolean>();
  const unreadable = (why: string) => void ((out.foreign ??= []).includes(why) || out.foreign.push(why));
  for (const n of graphs.flatMap(graphNodes).filter((x) => !members || members.includes(String(x.id)))) {
    const called = namedLists(String(n.name ?? ""), true);
    const script = stepScript(n);
    if (script === null) {
      // Without a saved list there is none it could hold. A step of another type holds no script, whatever its name.
      if (saved.length && (n.nodeType === "code" || n.nodeType === undefined)) hidden.set(stepName(n), called.length > 0);
      continue;
    }
    const first = script.trimStart().split("\n")[0]!;
    const names = first.startsWith("#") ? namedLists(first, true) : [];
    if (!names.length && (HOLDS_A_LIST.test(script) || called.some((x) => saved.includes(x)))) unreadable(`its step ${stepName(n)} holds an opt-out list, or is named for one, and its code isn't the generated code, so nobody can tell which list or version it holds`);
    for (const name of names) {
      const hash = sha256([`${script.trim()}\n`]);
      // Two versions or two steps of one list: the one that isn't the saved list is what counts.
      if (out.hashes[name] === undefined || out.hashes[name] === suppressionListHash(f, client, name)) out.hashes[name] = hash;
    }
  }
  // The steps named for a list first: those are the ones to open in Clay.
  const names = [...hidden].sort((a, b) => Number(b[1]) - Number(a[1])).map(([name]) => name);
  const more = names.length > 3 ? ` and ${names.length - 3} more` : "";
  if (names.length) out.unknown.push(`Clay doesn't show the code of its step${names.length === 1 ? "" : "s"} ${names.slice(0, 3).join(", ")}${more}, so nobody can tell whether ${names.length === 1 ? "it holds" : "they hold"} an opt-out list, or which version`);
  out.unknown.push(...(out.foreign ?? []));
  return out;
}

/** The lists a function or routine play's approved spec says it applies (opt-out-lines.ts). */
export function specLists(f: Factory, ref: PlayRef): string[] {
  const spec = join(playDir(f, ref), "spec.md");
  return existsSync(spec) ? optOutLines(readFileSync(spec, "utf8")).lists : [];
}

export interface BuiltLists extends StepLists {
  /** What Build has to put right. */
  errors: string[];
}

/**
 * What Build records of the draft it just built: every list its steps hold, whoever asked for them, and what is wrong
 * with one. `members`: the steps of a function, whose spec says which lists they hold; a workflow's plan is checked apart.
 */
export function builtLists(f: Factory, ref: PlayRef, graph: unknown, members?: readonly string[]): BuiltLists {
  const held = stepLists(f, ref.client, [graph], members);
  const spec = members ? specLists(f, ref) : [];
  const file = (name: string) => join("clients", ref.client, "suppression", `${name}.py`);
  const errors = (held.foreign ?? []).map((why) => `${why.replace(/^its step/, "the step")}; copy ${file("<name>")} unchanged, or, if it applies none, rename the step`);
  for (const name of [...new Set([...Object.keys(held.hashes), ...spec])].sort()) {
    const now = suppressionListHash(f, ref.client, name);
    const hash = held.hashes[name];
    if (now === null) errors.push(`${spec.includes(name) ? "spec.md names" : "a step holds"} the opt-out list "${name}", and ${ref.client} has no saved list by that name (${file(name)}); a person saves it: gw client suppression ${ref.client} ${name} --csv <file>`);
    // A step whose code Clay doesn't show may be the one: that is asked about at Gate B.
    else if (!hash) held.unknown.length || errors.push(`spec.md says the function applies the opt-out list "${name}", and no step of it holds it: it needs a code step inside the group, named "[GREENWARE] suppress: ${name}", that holds ${file(name)} unchanged`);
    else if (hash !== now) errors.push(`the step for the opt-out list "${name}" holds other code than ${file(name)} as it is saved now; copy the generated code unchanged`);
  }
  return { ...held, errors };
}
