import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseMermaid } from "./briefs.ts";
import { type Precedes, type RequiresInput, type Standard, standardMapping, standardsIn, switchLine, type WriteSwitch } from "./standards.ts";
import { type DoorSwitch, editLine, inputKey, loadGoLive, show } from "./golive.ts";

/**
 * Machine-checkable standards (ORCHID-295): a standard may require a function to be called with an exact input
 * value (`requiresInput`) or one node to run before another on every path (`precedes`), and a standard or a
 * functions.md entry may declare a write switch (`writeSwitch`, ORCHID-296). Plan's artifacts are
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

/** Who a machine-checkable constraint belongs to, for messages. A decision carries no version. */
export interface ConstraintOwner {
  key: string;
  version?: number;
  kind?: "standard" | "decision";
}

const label = (s: ConstraintOwner) => (s.kind === "decision" ? `decision \`${s.key}\`` : `standard \`${s.key}\` (v${s.version})`);

/** A `## Function reuse` row that names the function and doesn't say it's unused. */
function reuseRowUses(planText: string, id: string, names: Map<string, string>): boolean {
  return section(planText, "## Function reuse")
    .split("\n")
    .some((r) => r.trim().startsWith("|") && namesFunction(r, id, names) && !/\bnot used\b/i.test(r));
}

/**
 * The `## Primitives` nodes that call a function. A `## Function reuse` row that marks it used while no node
 * names it is an error: the call can't be checked.
 */
function callersOf(fn: string, planText: string, nodes: PlanNode[], names: Map<string, string>, why: string, errors: string[]): PlanNode[] {
  const callers = nodes.filter((x) => namesFunction(x.text, fn, names));
  if (!callers.length && reuseRowUses(planText, fn, names)) {
    errors.push(`plan.md "## Function reuse" marks ${fn} as used, but no node under "## Primitives" names it. Name ${fn} in the node that calls it, ${why}`);
  }
  return callers;
}

export function checkRequiresInput(s: ConstraintOwner, c: RequiresInput, planText: string, nodes: PlanNode[], names: Map<string, string>, errors: string[]): boolean {
  const callers = callersOf(c.function, planText, nodes, names, `with \`${c.input}: …\`, so ${label(s)} can be checked`, errors);
  if (!callers.length) return false;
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

/** Whether a step names the function only to say it isn't called: "doesn't call t_x", "t_x is not used", "skip t_x". */
function saysNotCalled(text: string, id: string, names: Map<string, string>): boolean {
  const name = names.get(id);
  const fn = `\\W*(?:(?:the|function:|workflow:)\\W*)*(?:${[id, ...(name ? [name] : [])].map(escapeRe).join("|")})(?![A-Za-z0-9_])`;
  const not = "(?:do(?:es)?\\s+not|don['’]t|doesn['’]t|never|not|without|no longer)";
  return [
    `\\b${not}\\s+(?:\\w+\\s+)?(?:call|use|run|need|invoke|apply)(?:s|ing|ling|ning)?\\b${fn}`,
    `\\b(?:skip(?:s|ped|ping)?|instead of|drops?|leaves? out)\\b${fn}`,
    `${fn}\\W*\\s*(?:is|are|isn['’]t|was)?\\s*(?:not|never|no longer)?\\s*(?:not\\s+)?(?:called|used|needed|run|applied|skipped|left out)\\b`,
  ].some((re, i) => {
    const m = new RegExp(re, "i").exec(text);
    // "t_x is called" says the opposite: the last pattern needs its "not", or a word that means it.
    return !!m && (i < 2 || /\b(?:not|never|no longer|isn['’]t|skipped|left out)\b/i.test(m[0]));
  });
}

/** The steps that call the function. */
const usersOf = (id: string, nodes: PlanNode[], names: Map<string, string>) => nodes.filter((x) => namesFunction(x.text, id, names) && !saysNotCalled(x.text, id, names));

/** A standard that names the function applying it: some node of the plan calls it. */
function checkUses(s: ConstraintOwner, id: string, nodes: PlanNode[], names: Map<string, string>, errors: string[]): void {
  if (usersOf(id, nodes, names).length) return;
  const name = names.get(id);
  const denied = nodes.find((x) => namesFunction(x.text, id, names));
  errors.push(`plan.md: ${label(s)} is applied by ${id}${name ? ` (${name})` : ""}, but ${denied ? `node ${denied.n} under "## Primitives" names it without calling it, and no other node does` : 'no node under "## Primitives" calls it'}. Add the step that calls it, or write "n/a" and why in this standard's ## Standards row`);
}

/** A step that reaches people or writes where they are reached from. By its words, so what it finds is only ever a line to read. */
const SENDS = /\b(?:sends?|sending|enrol(?:l|ls|led|ling)?|outreach|sequencer?|sequences?|campaigns?|launch(?:es)?)\b/i;

/** For the person at Gate A: a rule's function that the plan calls only after a step that seems to send (ORCHID-763). */
export function lateUses(dir: string): string[] {
  const planFile = join(dir, "plan.md");
  if (!existsSync(planFile)) return [];
  const planText = readFileSync(planFile, "utf8");
  const nodes = primitiveNodes(planText);
  const names = catalogNames(dir);
  return standardsIn(dir).flatMap((s) => (standardMapping(planText, s.key)?.notApplicable ? [] : (s.uses ?? []).flatMap((id) => {
    const at = nodes.indexOf(usersOf(id, nodes, names)[0]!);
    const sends = nodes.findIndex((x) => SENDS.test(x.text) && !namesFunction(x.text, id, names));
    return at > 0 && sends >= 0 && sends < at ? [`${label(s)} is applied by ${names.get(id) ?? id} in step ${nodes[at]!.n}, after step ${nodes[sends]!.n} already seems to send: check that nobody is reached before the rule is applied.`] : [];
  })));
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

export function checkPrecedes(s: ConstraintOwner, c: Precedes, nodes: PlanNode[], g: Graph | null, names: Map<string, string>, errors: string[]): string[] | null {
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

// ---------------------------------------------------------------------------------------------------------
// Write switches (ORCHID-296)

/** A write switch with where it was declared, for messages. */
export interface DeclaredSwitch extends WriteSwitch {
  /** "standard `crm.writes` (v2)" or "the write switch functions.md declares for wf_x". */
  label: string;
}

const SWITCH_LINE = /^\s*- Write switch:\s*(.*)$/;

/**
 * Write switches the client's function shortlist declares: an entry's `- Write switch: \`Production\`=true,
 * \`Dry Run\`=false` line (each input and the real boolean that turns writes on) applies to its `- Id:`/`- Ids:`.
 * A line that doesn't parse is an error, never skipped: a switch must not silently vanish.
 */
export function shortlistWriteSwitches(text: string): { switches: DeclaredSwitch[]; errors: string[] } {
  const switches: DeclaredSwitch[] = [];
  const errors: string[] = [];
  for (const block of text.split(/^### /m).slice(1)) {
    const lines = block.split(/^## /m)[0]!.split("\n");
    const title = lines[0]!.trim();
    const line = lines.find((l) => SWITCH_LINE.test(l));
    if (!line) continue;
    const ids = [...(lines.find((l) => /^\s*- Ids?:/.test(l)) ?? "").matchAll(/`([^`]+)`/g)].map((m) => m[1]!.replace(/^(?:function|workflow):/, ""));
    const writesWhen: Record<string, boolean> = {};
    let ok = ids.length > 0 && ids.every((id) => /^(?:t|wf)_[A-Za-z0-9]+$/.test(id));
    for (const part of SWITCH_LINE.exec(line)![1]!.split(",")) {
      const a = /^\s*`?([^`=]+?)`?\s*=\s*`?(true|false)`?\s*$/.exec(part);
      if (!a || a[1]! in writesWhen) ok = false;
      else writesWhen[a[1]!] = a[2] === "true";
    }
    if (!ok || !Object.keys(writesWhen).length) {
      errors.push(`functions.md: "${title}" has a "- Write switch:" line that can't be read, so the switch can't be checked. A person fixes it in the client's functions.md as: - Write switch: \`Production\`=true, \`Dry Run\`=false (each input and the real boolean that turns writes on), under an entry with a "- Id:" line`);
      continue;
    }
    for (const id of ids) switches.push({ function: id, writesWhen, label: `the write switch functions.md declares for ${id}` });
  }
  return { switches, errors };
}

/** The contract's assertions, tolerating a contract that fails its own schema (the contract check reports that). */
function assertions(dir: string): Array<{ statement: string; kind?: string }> {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, "contract.json"), "utf8")) as { assertions?: unknown };
    if (!Array.isArray(parsed.assertions)) return [];
    return parsed.assertions.flatMap((a: unknown) => {
      const o = a as Record<string, unknown> | null;
      return o && typeof o.statement === "string" ? [{ statement: o.statement, kind: typeof o.kind === "string" ? o.kind : undefined }] : [];
    });
  } catch {
    return [];
  }
}

/** A value a plan passes that is a real boolean literal: `true` or `false`, nothing else (no quotes, no case). */
const BOOLEAN = /^(true|false)$/;

/**
 * A plan that calls a switched function passes every switch input, as a real boolean, at its dry-run value, in
 * every node that calls it; the contract has a deterministic `switch:<id>` assertion for Verify's dry run; and a
 * golive.md edit of a switch input sets a real boolean. Returns whether the plan calls the function.
 */
export function checkWriteSwitch(w: DeclaredSwitch, dir: string, planText: string, nodes: PlanNode[], names: Map<string, string>, errors: string[]): boolean {
  const dry = switchLine(w, false);
  const callers = callersOf(w.function, planText, nodes, names, `passing ${dry}, so ${w.label} can be checked`, errors);
  if (!callers.length) return false;
  for (const node of callers) {
    for (const [input, on] of Object.entries(w.writesWhen)) {
      const values = inputValues(node.text, input);
      if (!values.length) {
        errors.push(`plan.md: ${w.label}: node ${node.n} calls ${w.function} without the switch input \`${input}\`. Pass every switch input explicitly, as a real boolean, starting in dry run: ${dry}`);
        continue;
      }
      for (const v of values) {
        if (!BOOLEAN.test(v)) {
          errors.push(`plan.md: ${w.label}: node ${node.n} passes \`${input}: ${v}\` to ${w.function}, which isn't a real boolean. Clay doesn't turn text or other values into a boolean, so the switch must be the literal \`${input}: ${!on}\` (no quotes)`);
        } else if ((v === "true") === on) {
          errors.push(`plan.md: ${w.label}: node ${node.n} passes \`${input}: ${v}\` to ${w.function}, which turns writes on. A play starts in dry run (${dry}); turning writes on is a golive.md edit, after Verify's dry run`);
        }
      }
    }
  }
  const tag = new RegExp(`^[\\s\`*_]*switch:${escapeRe(w.function)}(?![A-Za-z0-9_])`);
  const tagged = assertions(dir).filter((a) => tag.test(a.statement));
  if (!tagged.length) {
    errors.push(`contract.json needs an assertion tagged switch:${w.function} (its statement starts with the tag, kind deterministic): Verify runs ${w.function}'s path in dry run (${dry}) and proves from the run's nodes that nothing was written`);
  } else if (!tagged.some((a) => a.kind !== "judgment")) {
    errors.push(`contract.json: the switch:${w.function} assertion is a judgment; make it deterministic, so Verify proves the dry run from the run's nodes`);
  }
  // golive.md is the edits Publish applies after Gate B (ORCHID-298's format, parsed by loadGoLive). An edit of a
  // node value whose path names a switch input (Clay's key for it: `Dry Run` matches `dryRun` or `dry_run`) is
  // the switch going live, so it must set a real boolean. Lines that don't parse are refused by checkGoLive.
  for (const edit of loadGoLive(dir)?.edits ?? []) {
    if (edit.target.kind !== "node") continue;
    for (const input of Object.keys(w.writesWhen)) {
      if (!edit.path.some((seg) => inputKey(seg) === inputKey(input))) continue;
      if (typeof edit.to !== "boolean") {
        errors.push(`golive.md line ${edit.line}: the go-live edit of \`${input}\` (${editLine(edit)}) sets it to ${show(edit.to)}, not a real boolean; write true or false without quotes. Clay doesn't turn text into a boolean`);
      }
    }
  }
  return true;
}

/** Every backticked span of a mapping row. */
const quoted = (row: string) => [...row.matchAll(/`([^`\n]+)`/g)].map((m) => m[1]!);

/** Check the plan against every constrained standard. Empty when the client has none. */
export function checkStandardConstraints(dir: string): string[] {
  const standards = standardsIn(dir).filter((s) => s.uses?.length || s.requiresInput?.length || s.precedes?.length || s.writeSwitch?.length);
  const shortlistFile = join(dir, ...CONTEXT, "functions.md");
  const shortlist = existsSync(shortlistFile) ? shortlistWriteSwitches(readFileSync(shortlistFile, "utf8")) : { switches: [], errors: [] };
  const planFile = join(dir, "plan.md");
  if ((!standards.length && !shortlist.switches.length && !shortlist.errors.length) || !existsSync(planFile)) return [];
  const planText = readFileSync(planFile, "utf8");
  const nodes = primitiveNodes(planText);
  const names = catalogNames(dir);
  const mmdFile = join(dir, "workflow.mmd");
  const g = existsSync(mmdFile) ? parseMermaid(readFileSync(mmdFile, "utf8")) : null;
  const errors: string[] = [...shortlist.errors];
  for (const s of standards) {
    const m = standardMapping(planText, s.key);
    // A play the rule doesn't apply to says so in its row; checkStandards wants the reason there.
    if (m && !m.notApplicable) for (const id of s.uses ?? []) checkUses(s, id, nodes, names, errors);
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
    for (const w of s.writeSwitch ?? []) {
      if (!checkWriteSwitch({ ...w, label: label(s) }, dir, planText, nodes, names, errors)) continue;
      triggered.push(`the plan calls ${w.function}`);
      for (const [input, on] of Object.entries(w.writesWhen)) {
        quotes.push({ ok: (q) => inputValues(`\`${q}\``, input).some((v) => v === String(!on)), want: `the switch's dry-run value (\`${input}: ${!on}\`)` });
      }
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
  // A functions.md switch on a function no standard already switches is checked on its own.
  const switched = new Set(standards.flatMap((s) => (s.writeSwitch ?? []).map((w) => w.function)));
  for (const w of shortlist.switches) if (!switched.has(w.function)) checkWriteSwitch(w, dir, planText, nodes, names, errors);
  return errors;
}

/**
 * Every write switch the play declares, for Gate B's one-way labels (ORCHID-337): the client's standards first, then
 * the function shortlist's switches on functions no standard switches (as checkStandardConstraints reads them), each
 * with the function's catalog name when the play's context has one. A shortlist line that doesn't parse is Plan's
 * error to report; here it just labels nothing, so the edit falls back to the node rule.
 */
export function declaredWriteSwitches(dir: string): DoorSwitch[] {
  const fromStandards = standardsIn(dir).flatMap((s) => (s.writeSwitch ?? []).map((w): DoorSwitch => ({ ...w, label: label(s) })));
  const file = join(dir, ...CONTEXT, "functions.md");
  const switched = new Set(fromStandards.map((w) => w.function));
  const shortlist = existsSync(file) ? shortlistWriteSwitches(readFileSync(file, "utf8")).switches.filter((w) => !switched.has(w.function)) : [];
  const names = catalogNames(dir);
  return [...fromStandards, ...shortlist].map((w) => (names.has(w.function) ? { ...w, name: names.get(w.function)! } : w));
}
