import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseMermaid } from "./briefs.ts";
import { type Precedes, type RequiresInput, type Standard, standardMapping, standardsIn } from "./standards.ts";

/**
 * Machine-checkable standards (ORCHID-295): a standard may require a function to be called with an exact input
 * value (`requiresInput`) or one node to run before another on every path (`precedes`). Plan's artifacts are
 * checked here, deterministically, from files only: `plan.md` (`## Primitives`, `## Function reuse`,
 * `## Standards`), `workflow.mmd` and the client's function catalog in the play's context.
 */

const CONTEXT = [".greenware", "context", "client"];

/** Body text under one "## " heading (empty when the heading is absent). */
function section(text: string, heading: string): string {
  const lines = text.split("\n");
  const i = lines.findIndex((l) => l.trim() === heading);
  if (i < 0) return "";
  const end = lines.findIndex((l, j) => j > i && /^## /.test(l));
  return lines.slice(i + 1, end < 0 ? undefined : end).join("\n");
}

const escapeRe = (x: string) => x.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
const squash = (x: string) => x.replace(/\s+/g, " ").trim().toLowerCase();

/** A function id as written anywhere: bare or `function:`/`workflow:` prefixed, never part of a longer id. */
function idPattern(id: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_])(?:function:|workflow:)?${escapeRe(id)}(?![A-Za-z0-9_])`);
}

/** A function's name from the catalog snapshot, matched as a whole word, case-insensitively. */
function namePattern(name: string): RegExp {
  return new RegExp(`(?<![A-Za-z0-9_])${escapeRe(name)}(?![A-Za-z0-9_])`, "i");
}

/** Catalog names by bare id, from the play's snapshot of functions.json (empty when there is none). */
export function catalogNames(dir: string): Map<string, string> {
  try {
    const cat = JSON.parse(readFileSync(join(dir, ...CONTEXT, "functions.json"), "utf8")) as { functions?: Array<{ id?: unknown; name?: unknown }> };
    return new Map(
      (cat.functions ?? []).flatMap((f) => (typeof f.id === "string" && typeof f.name === "string" && f.name.trim().length >= 3 ? [[f.id.replace(/^(?:function|workflow):/, ""), f.name.trim()] as [string, string]] : [])),
    );
  } catch {
    return new Map();
  }
}

/** Does this text name the function (by id, or by its catalog name)? */
export function namesFunction(text: string, id: string, names: Map<string, string>): boolean {
  const name = names.get(id);
  return idPattern(id).test(text) || (!!name && namePattern(name).test(text));
}

export interface PlanNode {
  /** The item's number as written ("4"). */
  n: string;
  text: string;
}

/** The numbered items of `## Primitives`; continuation lines belong to the item above them. */
export function primitiveNodes(planText: string): PlanNode[] {
  const out: PlanNode[] = [];
  for (const line of section(planText, "## Primitives").split("\n")) {
    const m = /^\s*(\d+)[.)]\s+(.*)$/.exec(line);
    if (m) out.push({ n: m[1]!, text: m[2]! });
    else if (out.length && line.trim()) out[out.length - 1]!.text += `\n${line}`;
  }
  return out;
}

/** The values a text passes to one input, from backticked `Input: value` (or `Input = value`) spans. */
export function inputValues(text: string, input: string): string[] {
  const want = squash(input);
  const out: string[] = [];
  for (const m of text.matchAll(/`([^`\n]+)`/g)) {
    const a = /^\s*([^:=]+?)\s*[:=]\s?(.*)$/.exec(m[1]!);
    if (a && squash(a[1]!) === want) out.push(a[2]!.trim());
  }
  return out;
}

export function satisfies(value: string, c: RequiresInput): boolean {
  if (!c.regex) return value === c.matches.trim();
  try {
    return new RegExp(`^(?:${c.matches})$`).test(value);
  } catch {
    return false;
  }
}

export function describeRequired(c: RequiresInput): string {
  return c.regex ? `a value matching /^(?:${c.matches})$/` : `exactly "${c.matches.trim()}"`;
}

const label = (s: Standard) => `standard \`${s.key}\` (v${s.version})`;

/** A `## Function reuse` row that names the function and doesn't say it's unused. */
function reuseRowUses(planText: string, id: string, names: Map<string, string>): boolean {
  return section(planText, "## Function reuse")
    .split("\n")
    .some((r) => r.trim().startsWith("|") && namesFunction(r, id, names) && !/\bnot used\b/i.test(r));
}

function checkRequiresInput(s: Standard, c: RequiresInput, planText: string, nodes: PlanNode[], names: Map<string, string>, errors: string[]): boolean {
  const callers = nodes.filter((x) => namesFunction(x.text, c.function, names));
  if (!callers.length) {
    if (reuseRowUses(planText, c.function, names)) {
      errors.push(`plan.md "## Function reuse" marks ${c.function} as used, but no node under "## Primitives" names it. Name ${c.function} in the node that calls it, with \`${c.input}: …\`, so ${label(s)} can be checked`);
    }
    return false;
  }
  const line = c.regex ? `${c.input}: <${describeRequired(c)}>` : `${c.input}: ${c.matches.trim()}`;
  for (const node of callers) {
    const values = inputValues(node.text, c.input);
    if (!values.length) {
      errors.push(`plan.md: ${label(s)} requires every node that calls ${c.function} to pass \`${line}\`; node ${node.n} under "## Primitives" doesn't. Write it in that node, in backticks, as \`${c.input}: <value>\``);
      continue;
    }
    for (const v of values) {
      if (!satisfies(v, c)) errors.push(`plan.md: ${label(s)}: node ${node.n} passes \`${c.input}: ${v}\` to ${c.function}, but the standard requires ${describeRequired(c)}`);
    }
  }
  return true;
}

interface Graph {
  nodes: Map<string, string>;
  edges: Array<{ from: string; to: string }>;
}

function graphNodesFor(g: Graph, term: string, names: Map<string, string>): string[] {
  const t = term.toLowerCase();
  const name = names.get(term.replace(/^(?:function|workflow):/, ""));
  return [...g.nodes.entries()].filter(([id, lbl]) => id.toLowerCase().includes(t) || lbl.toLowerCase().includes(t) || (!!name && namePattern(name).test(lbl))).map(([id]) => id);
}

/** A path from a start node to one of `targets` that avoids every `blocked` node, or null when there is none. */
function bypass(g: Graph, blocked: Set<string>, targets: Set<string>): string[] | null {
  const incoming = new Set(g.edges.map((e) => e.to));
  let starts = [...g.nodes.keys()].filter((n) => !incoming.has(n));
  if (!starts.length) starts = [...g.nodes.keys()].slice(0, 1);
  const parent = new Map<string, string | null>();
  const queue: string[] = [];
  for (const s of starts) {
    if (blocked.has(s) || parent.has(s)) continue;
    parent.set(s, null);
    queue.push(s);
  }
  while (queue.length) {
    const n = queue.shift()!;
    if (targets.has(n)) {
      const path: string[] = [];
      for (let at: string | null = n; at !== null; at = parent.get(at) ?? null) path.unshift(at);
      return path;
    }
    for (const e of g.edges) {
      if (e.from !== n || blocked.has(e.to) || parent.has(e.to)) continue;
      parent.set(e.to, n);
      queue.push(e.to);
    }
  }
  return null;
}

function checkPrecedes(s: Standard, c: Precedes, nodes: PlanNode[], g: Graph | null, names: Map<string, string>, errors: string[]): string[] | null {
  const thenNodes = g ? graphNodesFor(g, c.then, names) : [];
  const mentions = (term: string) => nodes.filter((x) => namesFunction(x.text, term, names) || x.text.toLowerCase().includes(term.toLowerCase()));
  if (!thenNodes.length) {
    const named = mentions(c.then);
    if (named.length && g) {
      errors.push(`workflow.mmd: ${label(s)} requires ${c.first} before ${c.then}; node ${named[0]!.n} under "## Primitives" names ${c.then}, but workflow.mmd has no node for it. Draw it as its own node (its label naming ${c.then}) so its order can be checked`);
    }
    return named.length ? [] : null;
  }
  const firstNodes = graphNodesFor(g!, c.first, names).filter((n) => !thenNodes.includes(n));
  if (!firstNodes.length) {
    errors.push(`workflow.mmd: ${label(s)} requires ${c.first} to run before ${c.then} on every path, but no node in the graph names ${c.first}`);
    return [];
  }
  const path = bypass(g!, new Set(firstNodes), new Set(thenNodes));
  if (path) {
    const shown = path.map((n) => g!.nodes.get(n) ?? n).join(" → ");
    errors.push(`workflow.mmd: ${label(s)} requires ${c.first} to run before ${c.then} on every path, but ${shown} reaches "${g!.nodes.get(path[path.length - 1]!) ?? path[path.length - 1]}" without passing it`);
  }
  return firstNodes.map((n) => g!.nodes.get(n) ?? n);
}

/** Every backticked span of a mapping row. */
const quoted = (row: string) => [...row.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!);

/** Check the plan against every constrained standard. Empty when the client has none. */
export function checkStandardConstraints(dir: string): string[] {
  const standards = standardsIn(dir).filter((s) => s.requiresInput?.length || s.precedes?.length);
  const planFile = join(dir, "plan.md");
  if (!standards.length || !existsSync(planFile)) return [];
  const planText = readFileSync(planFile, "utf8");
  const nodes = primitiveNodes(planText);
  const names = catalogNames(dir);
  const mmdFile = join(dir, "workflow.mmd");
  const g = existsSync(mmdFile) ? parseMermaid(readFileSync(mmdFile, "utf8")) : null;
  const errors: string[] = [];
  for (const s of standards) {
    const m = standardMapping(planText, s.key);
    const triggered: string[] = [];
    const quotes: Array<{ ok: (q: string) => boolean; want: string }> = [];
    for (const c of s.requiresInput ?? []) {
      if (!checkRequiresInput(s, c, planText, nodes, names, errors)) continue;
      triggered.push(`the plan calls ${c.function}`);
      quotes.push({ ok: (q) => inputValues(`\`${q}\``, c.input).some((v) => satisfies(v, c)), want: `the input that satisfies it (\`${c.regex ? `${c.input}: <value>` : `${c.input}: ${c.matches.trim()}`}\`)` });
    }
    for (const c of s.precedes ?? []) {
      const firstLabels = checkPrecedes(s, c, nodes, g, names, errors);
      if (!firstLabels) continue;
      triggered.push(`the plan has ${c.then}`);
      quotes.push({
        ok: (q) => q.toLowerCase().includes(c.first.toLowerCase()) || firstLabels.some((l) => squash(q) === squash(l)) || (!!names.get(c.first) && namePattern(names.get(c.first)!).test(q)),
        want: `the node that runs first (it names ${c.first})`,
      });
    }
    // checkStandards reports a missing row; a standard that isn't triggered may be n/a like any other.
    if (!m || !triggered.length) continue;
    if (m.notApplicable) {
      errors.push(`plan.md "## Standards": \`${s.key}\` can't be n/a: ${triggered.join(" and ")}, so its constraints apply`);
      continue;
    }
    const spans = quoted(m.row).filter((q) => q !== s.key);
    for (const q of quotes) {
      if (!spans.some(q.ok)) errors.push(`plan.md "## Standards": \`${s.key}\`'s row must quote, in backticks, ${q.want}, so a reviewer sees it at Gate A`);
    }
  }
  return errors;
}
