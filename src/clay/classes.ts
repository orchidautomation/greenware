import type { ClayClass } from "../core/pipeline.ts";
import known from "./commands.json" with { type: "json" };

// The CLI registers the GTM Agent preview command but hides it from the generated help tree.
const KNOWN = new Set<string>([...known.commands, "searches preview", "searches preview create"]);

/**
 * Classify a `clay` CLI invocation. Fails closed: anything not recognised is `gated`.
 * Sources: `clay --help` tree (knowledge/clay-official/cli-reference.md) and Clay's own
 * approve-cli.sh hook, whose never-auto-approve list is feedback/login/logout/api-keys/webhooks/update
 * and `credits top-up`.
 */
export interface Classified {
  cls: ClayClass;
  /** The subcommand words, flags removed: e.g. ["workflows", "nodes", "create"]. */
  path: string[];
  reason: string;
  /** A request for help text (`--help`, `-h`, a leading `help`, or no subcommand at all): never runs the command. */
  help?: boolean;
  /**
   * What the class rests on, for a command that would run: a rule for this exact command, a rule for a shorter one it
   * starts with, its last word alone, or nothing (a bare group, or the fail-closed default).
   */
  basis?: "exact" | "prefix" | "verb" | "none";
  /** The words aren't a Clay command (or a group was given a subcommand it doesn't have). Always refused. */
  unknown?: boolean;
  /** The flag that sits between a command group and its subcommand (`--intent`); such a call is always `unknown`. */
  misplacedFlag?: string;
}

const NEVER: string[][] = [
  ["login"],
  ["logout"],
  ["update"],
  ["feedback"],
  ["api-keys"],
  ["credits", "top-up"],
  ["workspaces", "switch"], // isolation is per CLAY_CONFIG_HOME, never by switching
  // Clay CLI 1.32 (ORCHID 572). Greenware never starts or restarts a sequence's sends, and never changes what the
  // client's Clay CLI/MCP calls may run without asking: its own gating must not depend on that tier.
  ["sequences", "launch"],
  ["sequences", "resume"],
  ["approvals", "tier", "set"],
];

const GATED: string[][] = [
  ["app-accounts"], // connection management: reads allowed via read verbs, changes gated
  ["workflows", "publish"],
  ["workflows", "delete"],
  ["workflows", "groups", "publish-as-function"],
  ["workflows", "alerts"],
  ["workflows", "ensure-audience-writeback"],
  ["approvals", "approve"],
  ["approvals", "deny"],
  ["approvals", "rules", "delete"],
  ["sequences"],
  ["webhooks"],
  ["ad-syncs"],
  ["schedules"],
  ["signals", "create"],
  ["signals", "update"],
  ["signals", "delete"],
  ["signals", "pause"],
  ["signals", "resume"],
  ["audiences", "archive"],
  ["audiences", "fields"],
  ["knowledge-hub", "business-context", "propose"],
  ["knowledge-hub", "business-context", "suggestions"],
  ["knowledge-hub", "skills"],
  ["claygents", "delete"],
  ["folders", "create"],
  ["folders", "update"],
  ["folders", "move"],
  ["tables", "update"],
  ["routines", "create"],
  ["routines", "update"],
  // Clay CLI 1.32 (ORCHID 572), explicit so a later read verb can't reclassify them. Pausing a sequence is a person's
  // call; a records write changes the client's Audiences; the exports pull up to 100k audience records, or every
  // email event with its body and replies (--include-content), into a file outside the play (--output). (The older
  // `workflows runs export start` is still read: an export of the play's own runs.)
  ["sequences", "pause"],
  ["audiences", "records", "write"],
  ["audiences", "export", "start"],
  ["sequences", "events", "export", "start"],
  // Clay CLI 1.39 (ORCHID-685). A signal-guide preview runs the signal's draft on real records and names a signal,
  // not a play's workflow, so spend scoping can't hold it; publishing turns the signal on. `workflows alerts slack
  // set/clear` repoint every alert on a workflow and are gated through `workflows alerts` above.
  ["signals", "preview"],
  ["signals", "publish"],
];

/** Gated although the last word reads like a read: it writes a file of another system's data (every email event, with --output). */
const GATED_DESPITE_VERB = new Set(["sequences events export get"]);

/** Read-only commands whose last word isn't a generic read verb (from `clay --help` descriptions). */
const READ_EXPLICIT: string[][] = [
  ["searches", "query-mode", "reference"],
  ["workflows", "analysis"], // "Read-only; investigate workflow execution data"
  ["audiences", "activities", "summary"],
  ["audiences", "signals", "summary"],
  ["audiences", "fields", "segments"], // lists the saved audiences that filter on a field: the impact read before a field delete
  ["audiences", "records", "search-calls"],
  ["workflows", "actions", "dynamic-fields"],
  ["workflows", "alerts", "metrics"],
  ["workflows", "alerts", "destinations"],
  ["workflows", "runs", "query", "run"],
  ["workflows", "runs", "export", "start"],
  ["sequences", "options"],
  ["sequences", "context", "resolve"],
  ["sequences", "steps", "spam-check"],
  ["workflows", "views", "list"],
  ["workflows", "views", "get"],
  ["app-accounts", "resources"],
  ["ad-syncs", "get-by-source"],
  // Clay CLI 1.32 (ORCHID 572).
  ["sequences", "usage"], // the workspace's Flex enrollment usage this billing month
  ["workflows", "get-outputs"], // a function draft's output schema and bindings
  ["workflows", "usage"], // a workflow's run usage against its plan's run limit
  // Clay CLI 1.39 (ORCHID-685): a workspace user's linked Salesforce ids, and their manager and direct reports, the
  // same people `users list` already returns. `workflows sources list/schema` and `workflows alerts slack get/list`
  // classify as reads by their verbs.
  ["users", "external-ids"],
  ["users", "reporting-lines"],
];

/** Costs credits or executes steps for real (a test run performs outside writes too). */
const SPEND: string[][] = [
  ["workflows", "runs", "test"],
  ["workflows", "runs", "rerun"],
  ["workflows", "runs", "bulk"],
  ["workflows", "runs", "pause"],
  ["workflows", "runs", "resume"],
  ["workflows", "test-data", "run"],
  ["workflows", "test-data", "seed"],
  ["workflows", "nodes", "test"],
  ["workflows", "code", "test"],
  ["workflows", "triggers", "csv", "run"],
  ["workflows", "actions", "test"],
  ["routines", "runs", "start"],
  ["searches", "query-mode", "run"],
];

/**
 * Saved segments (Audiences): a named filter over records already in Clay. Free, changes no record, sends
 * nothing anywhere. clayx adds the guard: new names start with [GREENWARE]; only factory-made ones change.
 */
const SEGMENT: string[][] = [
  ["audiences", "create"],
  ["audiences", "update"],
];

/**
 * Adds a field definition to an Audiences entity type: a workspace schema change, so only a person or an
 * approved Gate A setup may run it, and clayx requires a [GREENWARE] name. Update and delete stay gated.
 */
const SCHEMA: string[][] = [["audiences", "fields", "create"]];

/** Edits drafts only: nothing runs, nothing leaves Clay. */
const BUILD: string[][] = [
  ["workflows", "create"],
  ["workflows", "update"],
  ["workflows", "nodes", "create"],
  ["workflows", "nodes", "insert"],
  ["workflows", "nodes", "update"],
  ["workflows", "nodes", "delete"],
  ["workflows", "nodes", "upgrade-to-account-agent"],
  ["workflows", "nodes", "create-account-agent"],
  ["workflows", "triggers", "create"],
  ["workflows", "triggers", "update"],
  ["workflows", "triggers", "delete"],
  ["workflows", "triggers", "csv", "upload"], // links a file to the trigger; it starts no run
  ["workflows", "triggers", "csv", "remove"],
  ["workflows", "groups", "create"],
  ["workflows", "groups", "add-nodes"],
  ["workflows", "groups", "remove-nodes"],
  ["workflows", "groups", "delete"],
  ["workflows", "graph", "format"],
  ["workflows", "test-data", "delete"],
  ["workflows", "snapshots", "restore"],
  ["workflows", "views"],
  // Clay CLI 1.32 (ORCHID 572): a function draft's outputs. Draft only (no publish, inputs unchanged); clayx scopes
  // them to a workflow the play owns like every build command.
  ["workflows", "set-outputs"],
  ["workflows", "upsert-outputs"],
];

/**
 * Adds real rows to a draft's test dataset. It is the only draft change Verify may make, so it has a class of
 * its own: Verify holds no `build` class and can't edit nodes, triggers or workflow settings after Gate A.
 */
const TESTDATA: string[][] = [["workflows", "test-data", "add"]];

/** The `workflows update` flags Build may use (`--intent` is Clay's global note on why a command runs). The budget and failure handling are recorded in the signed snapshot and compared at Gate B and Publish; no other stage holds the build class. */
const STAGE_UPDATE_FLAGS = new Set(["--name", "--description", "--budget-id", "--on-node-failure", "--clear-on-node-failure", "--intent"]);

const READ_VERBS = new Set([
  "list",
  "get",
  "search",
  "schema",
  "validate",
  "diagram",
  "estimate-credits",
  "balance",
  "current",
  "steps",
  "entries",
  "query",
  "query-live",
  "query-usage",
  "analytics",
  "audience",
  "context",
  "options",
  "count",
  "search-ids",
  "search-count",
  "list-values",
  "search-topics",
  "reference",
  "whoami",
  "support",
]);

function startsWith(path: string[], prefix: string[]): boolean {
  return prefix.every((p, i) => path[i] === p);
}

/** Every inline `--input` JSON body a command was given; a file path or `-` is resolved later by clayx. */
function inlineInputs(args: string[]): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const raw = a === "--input" ? args[i + 1] : a.startsWith("--input=") ? a.slice(8) : undefined;
    if (raw === undefined) continue;
    const t = raw.trim();
    if (!t.startsWith("{")) continue;
    try {
      const body = JSON.parse(t) as unknown;
      if (body && typeof body === "object" && !Array.isArray(body)) out.push(body as Record<string, unknown>);
    } catch {
      // The twin/Clay reports the parse error; a broken duplicate cannot carry a status we could miss.
    }
  }
  return out;
}

/**
 * The command path: the longest prefix of leading words that is a real `clay` command
 * (src/clay/commands.json, generated from `clay --help`). Free-text arguments such as a
 * search query ("salesforce") are therefore never mistaken for subcommands.
 * Unknown commands fall back to all leading lowercase words, and fail closed in classify().
 */
export function commandPath(args: string[], catalog: ReadonlySet<string> = KNOWN): string[] {
  const words = commandWords(args);
  for (let n = words.length; n > 0; n--) {
    if (catalog.has(words.slice(0, n).join(" "))) return words.slice(0, n);
  }
  return words;
}

export function isKnownCommand(path: string[], catalog: ReadonlySet<string> = KNOWN): boolean {
  return catalog.has(path.join(" "));
}

/** The direct subcommands of a command group (empty for a leaf or an unknown path). */
export function subcommandsOf(path: string[], catalog: ReadonlySet<string> = KNOWN): string[] {
  const prefix = path.length ? `${path.join(" ")} ` : "";
  const out = new Set<string>();
  for (const c of catalog) {
    if (!c.startsWith(prefix) || c === path.join(" ")) continue;
    const next = c.slice(prefix.length).split(" ")[0];
    if (next) out.add(next);
  }
  return [...out].sort();
}

/** A word that can be a Clay command's name. The generator of commands.json accepts no other (src/clay/catalog.ts). */
export const COMMAND_NAME = /^[a-z][a-z0-9-]*$/;

/** The leading words a person typed as a command (stops at the first flag or non-word argument). */
function commandWords(args: string[]): string[] {
  const words: string[] = [];
  for (const a of args) {
    if (!COMMAND_NAME.test(a)) break;
    words.push(a);
  }
  return words;
}

/**
 * The word directly after a known command group when it isn't one of its subcommands (`workflows lst`,
 * `workflows List_2`): a group takes no argument of its own, and it would otherwise look like a real command to the
 * classifier.
 */
function straySubcommand(args: string[], path: string[], catalog: ReadonlySet<string> = KNOWN): string | null {
  if (!path.length) return null;
  const next = args[path.length];
  if (next === undefined || next.startsWith("-")) return null;
  const subs = subcommandsOf(path, catalog);
  return subs.length && !subs.includes(next) ? next : null;
}

/**
 * The flag directly after a command group (`sequences --intent x launch`), without its value. The Clay CLI reads past
 * it to the subcommand, which `path` then doesn't name, and no group takes a flag of its own (Clay CLI 1.39.0 help:
 * every group is `[command]` with only --help), so the call can't be classified (ORCHID-724).
 */
function flagInGroup(args: string[], path: string[], catalog: ReadonlySet<string> = KNOWN): string | null {
  const next = args[path.length];
  return next?.startsWith("-") && subcommandsOf(path, catalog).length ? next.split("=")[0]! : null;
}

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let prev = row[0]!;
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const cur = row[j]!;
      row[j] = Math.min(row[j]! + 1, row[j - 1]! + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = cur;
    }
  }
  return row[b.length]!;
}

/** Commands agents ask for that Clay doesn't have, and the one that does the job. Spelling alone finds the wrong one or none. */
const RENAMED: Record<string, string> = {
  "workflows actions get": "workflows actions schema",
  "workflows runs export": "workflows runs export start",
  "workflows groups list": "workflows graph get",
  "audiences count": "audiences records search-count",
};

/** The command that does what was typed (`audiences count`), or the known ones closest to it (`workflow list` → `workflows list`), best first, at most 3. */
export function suggestCommands(args: string[]): string[] {
  const words = commandWords(args[0] === "help" ? args.slice(1) : args);
  const asked = Object.keys(RENAMED).find((c) => c === words.slice(0, c.split(" ").length).join(" "));
  if (asked) return [RENAMED[asked]!];
  // Compare only up to the first word that leaves the known command tree: later words are arguments.
  const known = commandPath(words);
  const typed = isKnownCommand(known) ? words.slice(0, known.length + 1) : words;
  for (let k = Math.min(typed.length, 5); k > 0; k--) {
    const attempt = typed.slice(0, k).join(" ");
    const hits: Array<{ c: string; d: number }> = [];
    for (const c of KNOWN) {
      if (c.split(" ").length !== k || c === attempt) continue;
      const d = editDistance(c, attempt);
      if (d <= Math.max(1, Math.floor(c.length / 4))) hits.push({ c, d });
    }
    if (hits.length) return hits.sort((x, y) => x.d - y.d || x.c.localeCompare(y.c)).slice(0, 3).map((h) => h.c);
  }
  return [];
}

/**
 * `catalog` is the command catalog to classify against: the pinned one (src/clay/commands.json) unless a test passes
 * another release's, to check the classes before the pin moves.
 */
export function classify(args: string[], catalog: ReadonlySet<string> = KNOWN): Classified {
  const path = commandPath(args, catalog);
  // A bare "--" ends option parsing in the Clay CLI, but the words after it are still dispatched as
  // subcommands, so it can hide the real command from the path (`workflows groups -- publish-as-function`).
  if (args.includes("--")) return { cls: args.includes("searches") ? "never" : "gated", path, reason: '"--" can hide the real subcommand (fail closed)' };
  // Publishing a function is gated wherever its words appear, never classified from a shorter prefix.
  if (args.includes("publish-as-function")) return { cls: "gated", basis: path.join(" ") === "workflows groups publish-as-function" ? "exact" : "prefix", path, reason: "publishes a function" };
  if (path.length === 0 && args[0] !== "help") return { cls: "read", path, reason: "help/version", help: true };
  // `clay help <command…>` is the same request as `clay <command…> --help`.
  if (args[0] === "help") {
    const p = commandPath(args.slice(1), catalog);
    const unknown = (p.length > 0 && !isKnownCommand(p, catalog)) || straySubcommand(args.slice(1), p, catalog) !== null;
    return { cls: "read", path: p, reason: "help", help: true, ...(unknown ? { unknown } : {}) };
  }
  const stray = straySubcommand(args, path, catalog);
  if (args.includes("--help") || args.includes("-h")) {
    const unknown = !isKnownCommand(path, catalog) || stray !== null;
    return { cls: "read", path, reason: "help", help: true, ...(unknown ? { unknown } : {}) };
  }
  const match = (table: string[][]) => table.find((p) => startsWith(path, p));
  // The first match gives the reason, but a table can also hold a rule for exactly this command further down.
  const by = (table: string[][]) => (table.some((p) => p.length === path.length && startsWith(path, p)) ? "exact" as const : "prefix" as const);
  let m = match(NEVER);
  if (m) return { cls: "never", basis: by(NEVER), path, reason: `clay ${m.join(" ")} is never allowed from the factory` };
  if (!isKnownCommand(path, catalog)) return { cls: "gated", path, reason: "not a known clay command (fail closed)", unknown: true };
  // `never`: the subcommand it hides may be one, and nothing may run it as anything looser.
  const flag = flagInGroup(args, path, catalog);
  if (flag !== null) return { cls: "never", path, reason: `${flag} sits before the subcommand of clay ${path.join(" ")}: put flags after the full command (fail closed)`, unknown: true, misplacedFlag: flag };
  if (stray !== null) return { cls: "gated", path, reason: `clay ${path.join(" ")} has no subcommand "${stray}" (fail closed)`, unknown: true };
  if (GATED_DESPITE_VERB.has(path.join(" "))) return { cls: "gated", basis: "exact", path, reason: `clay ${path.join(" ")} writes an export of sequence email events to a file` };
  // Specific build/spend prefixes win over broad gated ones (e.g. workflows groups create is build).
  m = match(READ_EXPLICIT);
  if (m) return { cls: "read", basis: by(READ_EXPLICIT), path, reason: `read-only clay ${m.join(" ")}` };
  if (path[0] === "searches" && ["query-mode", "preview"].includes(path[1] ?? "") && path[2] === "create") {
    return { cls: "sizing", basis: path.length === 3 ? "exact" : "prefix", path, reason: "starts a search without paging results; clayx returns only sizing metadata" };
  }
  m = match(SPEND);
  if (m) return { cls: "spend", basis: by(SPEND), path, reason: `clay ${m.join(" ")} runs steps or spends credits` };
  if (startsWith(path, ["workflows", "groups", "publish-as-function"])) {
    return { cls: "gated", basis: path.join(" ") === "workflows groups publish-as-function" ? "exact" : "prefix", path, reason: "publishes a function" };
  }
  // Clay CLI 1.32: `workflows create --preset` builds a whole draft in one call (a source trigger, enrichments and, for
  // people-onboarding, a save to Audiences; or a hosted form), past Build's node-by-node path and the gated Audiences
  // writeback. A person decides that; a plain `workflows create` stays a draft edit.
  if (path.join(" ") === "workflows create" && args.slice(path.length).some((a) => a === "--preset" || a.startsWith("--preset="))) {
    return { cls: "gated", basis: "exact", path, reason: "clay workflows create --preset builds a whole draft from a preset (trigger, enrichments, an Audiences save) in one call; Build creates an empty draft and adds nodes" };
  }
  if (path.join(" ") === "workflows update") {
    const other = args.slice(path.length).filter((a) => a.startsWith("-")).map((a) => a.split("=")[0]!).find((flag) => !STAGE_UPDATE_FLAGS.has(flag));
    if (other) return { cls: "gated", basis: "exact", path, reason: `clay workflows update ${other} is not a draft edit; Build may use --name, --description, --budget-id, --on-node-failure and --clear-on-node-failure` };
  }
  // Pausing or resuming a client's automation is a person's decision, like publishing: a draft edit must not
  // turn it back on. Every `--input` is inspected (not just the first): commander applies the last repeated
  // option, so a status in any occurrence is a status change. clayx resolves a file `--input` the same way.
  if (path.join(" ") === "workflows triggers update") {
    const resumes = args.some((a) => a === "--resume-paused-runs" || a.startsWith("--resume-paused-runs="));
    const status = inlineInputs(args).some((body) => Object.hasOwn(body, "status"));
    if (resumes || status) {
      return { cls: "gated", basis: "exact", path, reason: `clay workflows triggers update ${resumes ? "resumes a paused trigger and its runs" : "changes a trigger's status"}: a person decides when a client's automation pauses or resumes` };
    }
  }
  m = match(TESTDATA);
  if (m) return { cls: "testdata", basis: by(TESTDATA), path, reason: `clay ${m.join(" ")} adds test rows to the draft's dataset` };
  m = match(BUILD);
  if (m) return { cls: "build", basis: by(BUILD), path, reason: `clay ${m.join(" ")} edits a draft` };
  m = match(SEGMENT);
  if (m) return { cls: "segment", basis: by(SEGMENT), path, reason: `clay ${m.join(" ")} saves a segment (free; no records change)` };
  m = match(SCHEMA);
  if (m) return { cls: "schema", basis: by(SCHEMA), path, reason: `clay ${m.join(" ")} adds a field to the workspace schema` };
  m = match(GATED);
  if (m) {
    const verb = path.at(-1) ?? "";
    // Read verbs under gated families (sequences list, webhooks list, schedules list) are reads.
    if (READ_VERBS.has(verb)) return { cls: "read", basis: "verb", path, reason: `read-only ${verb}` };
    return { cls: "gated", basis: by(GATED), path, reason: `clay ${m.join(" ")} changes something outside a draft` };
  }
  const verb = path.at(-1) ?? "";
  if (path.length === 1 && path[0] === "whoami") return { cls: "read", basis: "exact", path, reason: "identity" };
  if (READ_VERBS.has(verb)) return { cls: "read", basis: "verb", path, reason: `read-only ${verb}` };
  // A bare group (`clay workflows`) names no command to run.
  if (subcommandsOf(path, catalog).length) return { cls: "gated", basis: "none", path, reason: `clay ${path.join(" ")} needs a subcommand (fail closed)`, unknown: true };
  return { cls: "gated", basis: "none", path, reason: "unclassified clay command (fail closed)" };
}
