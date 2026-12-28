import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { emailsIn } from "./contact-details.ts";
import { appendJsonl, nowIso, readFile, removeFile, writeAtomic, writeJson, zodIssues } from "./fsutil.ts";
import { oneLine } from "./reasons.ts";
import { ruleExamples } from "./rule-examples.ts";
import { findSecrets, refuseSecrets, type Vouched } from "./secrets.ts";

/**
 * Client standards (`gw client standard`): always-on, keyed rules every play for this client must follow,
 * such as what "customer" means, which companies may be contacted, the default personas and geography. They
 * aren't questions (they're already answered); they're gotchas an agent building a new play must not miss.
 *
 * Enforcement is deterministic: every plan maps every standard to a node (or says why it doesn't apply),
 * every standard with golden records gets a contract assertion tagged `std:<key>`, and Verify runs those
 * records. Only a person changes a standard; each change bumps its version and is kept in the history.
 */

export const Golden = z.object({
  entityType: z.enum(["people", "companies"]),
  recordId: z.number().int().positive(),
  /** What the play must do with this record, in words a verifier checks: "excluded as customer". */
  expect: z.string().min(1),
  note: z.string().optional(),
});

/** A regex source that compiles. */
function compiles(source: string): boolean {
  try {
    new RegExp(source);
    return true;
  } catch {
    return false;
  }
}

/** A bare Clay function id: a table function `t_…` or a workflow function `wf_…`. */
const FunctionId = z.string().regex(/^(?:t|wf)_[A-Za-z0-9]+$/, "must be a bare function id (t_… or wf_…)");

/**
 * A machine-checked constraint (ORCHID-295): every plan node that calls `function` passes `input` with this
 * value, as `Input: value` in backticks. `matches` is exact text, or with `regex: true` a regex the whole
 * value must match. Checked at the end of Plan (src/core/standard-constraints.ts).
 */
export const RequiresInput = z
  .object({ function: FunctionId, input: z.string().trim().min(1), matches: z.string().trim().min(1), regex: z.literal(true).optional() })
  .refine((c) => !c.regex || compiles(c.matches), { message: "matches isn't a valid regular expression", path: ["matches"] });
export type RequiresInput = z.infer<typeof RequiresInput>;

/** A machine-checked ordering: on every path of the graph to a node naming `then`, a node naming `first` runs first. */
export const Precedes = z.object({ first: z.string().trim().min(1), then: z.string().trim().min(1) });
export type Precedes = z.infer<typeof Precedes>;

/**
 * A write switch (ORCHID-296): the function writes to a system of record only when every input named here holds
 * the real boolean given (e.g. `Production: true` and `Dry Run: false`). A plan calling it must pass every input
 * explicitly, as a real boolean, at the opposite value (dry run); going live is a golive.md edit after Verify.
 */
export const WriteSwitch = z.object({
  function: FunctionId,
  writesWhen: z.record(z.string().trim().min(1), z.boolean()).refine((o) => Object.keys(o).length > 0, { message: "needs at least one switch input" }),
});
export type WriteSwitch = z.infer<typeof WriteSwitch>;

export const Standard = z.object({
  key: z.string().regex(/^[a-z][a-z0-9_-]*(\.[a-z0-9_-]+)+$/),
  rule: z.string().min(1),
  /** How it's implemented in this workspace: fields, functions, audiences. */
  implementation: z.string().default(""),
  golden: z.array(Golden).default([]),
  /** Optional machine-checked constraints; absent on a prose-only standard, so its file is unchanged. */
  requiresInput: z.array(RequiresInput).min(1).optional(),
  precedes: z.array(Precedes).min(1).optional(),
  writeSwitch: z.array(WriteSwitch).min(1).optional(),
  /** Functions a plan that applies this standard must call: a node under `## Primitives` calls each one (ORCHID-763). */
  uses: z.array(FunctionId).min(1).optional(),
  /** A plan that keeps the checked constraints and one that breaks them, in words. Absent on a prose-only standard. */
  examples: z.object({ passes: z.string(), fails: z.string() }).optional(),
  version: z.number().int().positive(),
  by: z.string(),
  at: z.string(),
});
export type Standard = z.infer<typeof Standard>;

const File = z.object({ standards: z.array(Standard) });

/**
 * One of a client's files can't be read. Names the client, the file and the line, says what is wrong and what to do.
 * Everything that depends on the file stops on it: a file nobody can read is never taken as "no rules".
 */
export class ClientFileError extends FactoryError {
  constructor(
    readonly client: string,
    /** The file's name inside `clients/<client>/`. */
    readonly file: string,
    /** 1-based. */
    readonly line: number,
    readonly problem: string,
  ) {
    const path = `clients/${client}/${file}`;
    super(
      `${client}'s ${file} can't be read: line ${line} ${problem}. ${
        problem === CONFLICT ? `Open ${path}, keep the lines you want from both sides, delete the <<<<<<<, ======= and >>>>>>> lines` : `Fix ${path}, or restore it from git`
      }, then run the command again. Until then nothing that depends on it goes ahead.`,
    );
  }
}

const CONFLICT = "has an unresolved git merge conflict";
const CONFLICT_MARKER = /^(?:<{7}|\|{7}|={7}|>{7})(?:\s|$)/;

/** The line of the first git conflict marker, or null. Ask only about text that failed to parse. */
export function conflictLine(text: string): number | null {
  const at = text.split("\n").findIndex((l) => CONFLICT_MARKER.test(l));
  return at < 0 ? null : at + 1;
}

/**
 * Where each value of a JSON text starts (by its path, joined with "."), and where the text stops being JSON. Bun's own
 * parse error has no position, so this is only run on a file that already failed, to name the line.
 */
function jsonPositions(text: string): { starts: Map<string, number>; bad: number | null } {
  const starts = new Map<string, number>();
  let i = 0;
  const token = (re: RegExp): boolean => {
    re.lastIndex = i;
    const m = re.exec(text);
    if (m) i += m[0].length;
    return !!m;
  };
  const space = () => token(/\s*/y);
  const string = () => token(/"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y);
  const list = (close: RegExp, item: (n: number) => boolean): boolean => {
    space();
    if (token(close)) return true;
    for (let n = 0; ; n++) {
      if (!item(n)) return false;
      space();
      if (token(close)) return true;
      if (!token(/,/y)) return false;
      space();
    }
  };
  const value = (path: string): boolean => {
    space();
    starts.set(path, i);
    const under = (key: string | number) => (path ? `${path}.${key}` : String(key));
    if (token(/\{/y)) {
      return list(/\}/y, () => {
        const from = i;
        if (!string()) return false;
        const key = JSON.parse(text.slice(from, i)) as string;
        space();
        return token(/:/y) && value(under(key));
      });
    }
    if (token(/\[/y)) return list(/\]/y, (n) => value(under(n)));
    return string() || token(/-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y);
  };
  const ok = value("");
  space();
  return { starts, bad: ok && i === text.length ? null : i };
}

/** Parse one of a client's JSON files. What can't be parsed, or doesn't fit the schema, is a ClientFileError with its line. */
export function parseClientJson<S extends z.ZodType>(text: string, schema: S, client: string, file: string): z.infer<S> {
  const lineAt = (offset: number) => text.slice(0, offset).split("\n").length;
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    const conflict = conflictLine(text);
    if (conflict !== null) throw new ClientFileError(client, file, conflict, CONFLICT);
    const bad = jsonPositions(text).bad ?? text.length;
    // An empty or cut-off file ends too early: name its last line with text on it, not the blank one after it.
    const end = text.trimEnd().length;
    throw new ClientFileError(client, file, lineAt(Math.min(bad, end)), bad >= end ? "ends before the JSON is complete (the file is empty or was cut short)" : "isn't valid JSON");
  }
  const parsed = schema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const { starts } = jsonPositions(text);
  // A missing key has no place of its own: its nearest parent does.
  const at = parsed.error.issues[0]!.path.map(String);
  while (at.length && !starts.has(at.join("."))) at.pop();
  throw new ClientFileError(client, file, lineAt(starts.get(at.join(".")) ?? 0), `doesn't fit what gw writes there (${zodIssues(parsed.error)})`);
}

/** Parse one line of a client's JSONL file. `index` is the line's place in the file, from 0. */
export function parseClientLine<S extends z.ZodType>(line: string, index: number, schema: S, client: string, file: string): z.infer<S> {
  if (CONFLICT_MARKER.test(line)) throw new ClientFileError(client, file, index + 1, CONFLICT);
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    throw new ClientFileError(client, file, index + 1, "isn't JSON (it may have been cut short)");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new ClientFileError(client, file, index + 1, `doesn't fit what gw writes there (${zodIssues(parsed.error)})`);
  return parsed.data;
}

const LOCK_WAIT_MS = 15_000;
const sleeper = new Int32Array(new SharedArrayBuffer(4));
const lockedClients = new Set<string>();

/**
 * Run `fn` as the only process changing this client's files: the lock is the one the resource registry takes
 * (src/clay/resources.ts), so `fn` must not write the registry. `fn` reads the file itself, inside the lock, and
 * checks its own write (`confirmSaved`) before anyone is told it was saved.
 */
export function withClientLock<T>(f: Factory, clientId: string, fn: () => T): T {
  const key = `${f.root}:${clientId}`;
  if (lockedClients.has(key)) return fn();
  // Loaded here, not at the top: lease.ts reaches decisions.ts through play.ts, and decisions.ts needs this module's schemas.
  const { acquireLease, clearingHint, newRunId } = require("./lease.ts") as typeof import("./lease.ts");
  const ref = { client: clientId, id: "resources.registry" };
  const deadline = Date.now() + LOCK_WAIT_MS;
  let lease = acquireLease(f, ref, newRunId());
  while ("busy" in lease) {
    if (Date.now() > deadline) throw new FactoryError(`Not saved: another gw process${lease.busy.pid ? ` (pid ${lease.busy.pid} on ${lease.busy.host})` : ""} is ${lease.busy.clearing ? "part way through clearing an earlier lock on" : "changing"} ${clientId}'s files. Nothing was written. ${clearingHint(lease.busy) ?? "Run the command again in a moment"}.`);
    Atomics.wait(sleeper, 0, 0, 20);
    lease = acquireLease(f, ref, newRunId());
  }
  lockedClients.add(key);
  try {
    return fn();
  } finally {
    lockedClients.delete(key);
    lease.release();
  }
}

/** Inside the lock, after a write: what the file holds now must be what was written, or the command fails. */
export function confirmSaved(clientId: string, file: string, what: string, wrote: unknown, holds: unknown): void {
  if (Bun.deepEquals(JSON.parse(JSON.stringify(wrote)), holds === undefined ? undefined : JSON.parse(JSON.stringify(holds)))) return;
  throw new FactoryError(`Not saved: clients/${clientId}/${file} doesn't hold ${what} after writing it, so something else changed the file at the same time. Check the file, then run the command again.`);
}

/** How the customer profile's standard starts once a person said that it isn't known yet (icp.ts writes it). */
export const NOT_KNOWN = "Not known yet:";

/** What onboarding proposes (no version or author yet; golden records are added by a person). */
export const ProposedStandards = z.object({
  standards: z.array(z.object({ key: Standard.shape.key, rule: z.string().min(1), implementation: z.string().default("") })),
});

/** No email address is saved in a standard: its files are committed to git, and every stage agent reads them. */
export const noEmail = (clientId: string, email: string): string =>
  `"${email}" is an email address, and a client's rules never hold one: their files are committed to git. Reps go on the rep list: gw client reps ${clientId}. To keep people out of every play, put them on a list: gw client suppression ${clientId} <list> --csv <file>`;
function refuseEmails(clientId: string, text: string, had = ""): void {
  const found = emailsIn(text).find((x) => !emailsIn(had).includes(x));
  if (found) throw new FactoryError(noEmail(clientId, found));
}

/** What `gw client standard` is given for one standard, before anything is written. */
type Given = Parameters<typeof setStandard>[2];
/** Every text in a value, the names in it included. */
const textsIn = (x: unknown): string[] => (typeof x === "string" ? [x] : x !== null && typeof x === "object" ? Object.entries(x).flatMap(([k, v]) => [...(Array.isArray(x) ? [] : [k]), ...textsIn(v)]) : []);
/** Refuses an email address in anything given for a standard, whatever part of it that is. What is there already may stay until somebody writes it anew. */
export function refuseStandardEmails(f: Factory, clientId: string, s: Given): void {
  const { key, by: _by, vouched: _vouched, rule, implementation, ...checks } = s;
  const prev = loadStandards(f, clientId).find((x) => x.key === key);
  if (rule !== undefined && rule.trim() !== prev?.rule) refuseEmails(clientId, rule);
  refuseEmails(clientId, implementation ?? "", prev?.implementation);
  refuseEmails(clientId, textsIn(checks).join("\n"));
}

/** A rule as a list shows it. One that may hold a password or key is only named: it is in the file. */
export const shownRule = (rule: string): string => (findSecrets(rule).length ? "(not shown: it looks like it holds a password or key)" : rule);

/**
 * Adopt clients/<id>/standards.proposed.json: each proposal becomes (or updates) a versioned standard. One that looks like
 * it holds a secret or an email address stops all of them. A customer profile a person already approved beside the client's wins stays:
 * research's guess would replace it and cancel the approval. While the profile is a question for a person, research's
 * guess would answer it for them, so it goes on waiting in the file. One already in force, and read beside no win yet, stays too.
 * `ask` refuses what only a person can say belongs there (kept-addresses.ts), before anything is saved.
 */
export function acceptProposedStandards(f: Factory, clientId: string, by?: string, vouched: Vouched = { goOn: `gw client standards ${clientId} --accept --not-a-secret` }, ask?: (texts: string[]) => void): Standard[] {
  const p = join(clientDir(f, clientId), "standards.proposed.json");
  return withClientLock(f, clientId, () => {
    if (!existsSync(p)) throw new FactoryError(`${clientId} has no standards.proposed.json; run \`gw client research ${clientId}\` first`);
    const proposed = parseClientJson(readFile(p), ProposedStandards, clientId, "standards.proposed.json");
    const inFile = `It is still in that file, where research wrote it, and gw doesn't change it. A person has to edit it out of the file, and replace it in the tool it is for if it is a real one; then accept the standards again.`;
    for (const s of proposed.standards) refuseSecrets(`${s.rule}\n${s.implementation}`, `The proposed ${s.key} (clients/${clientId}/standards.proposed.json)`, { ...vouched, inFile });
    const mail = proposed.standards.find((s) => emailsIn(`${s.rule}\n${s.implementation}`).length);
    if (mail) throw new FactoryError(`Nothing was accepted: ${noEmail(clientId, emailsIn(`${mail.rule}\n${mail.implementation}`)[0]!)}. It is in the proposed ${mail.key}: take it out of clients/${clientId}/standards.proposed.json and accept again`);
    ask?.(proposed.standards.flatMap((s) => [s.rule, s.implementation]));
    // Required here because icp.ts imports this module.
    const { approvedProfile, ICP_STANDARD, isRead, profileIsOpen } = require("./icp.ts") as typeof import("./icp.ts");
    const open = profileIsOpen(f, clientId);
    const own = !isRead(f, clientId) && loadStandards(f, clientId).some((s) => s.key === ICP_STANDARD && !s.rule.startsWith(NOT_KNOWN));
    const keep = open || own || approvedProfile(f, clientId) ? ICP_STANDARD : null;
    const waits = open && !own ? proposed.standards.filter((s) => s.key === keep) : [];
    const out = proposed.standards.filter((s) => s.key !== keep).map((s) => setStandard(f, clientId, { ...s, uses: impliedUses(f, clientId, s.implementation), by, vouched }));
    if (waits.length) writeJson(p, { standards: waits });
    else removeFile(p);
    return out;
  });
}

/** Whether research's proposal for `key` waits to be accepted. A file nobody can read has none. */
export function isProposed(f: Factory, clientId: string, key: string): boolean {
  const file = "standards.proposed.json";
  const p = join(clientDir(f, clientId), file);
  try {
    return existsSync(p) && parseClientJson(readFile(p), ProposedStandards, clientId, file).standards.some((s) => s.key === key);
  } catch (e) {
    if (e instanceof ClientFileError) return false;
    throw e;
  }
}

/** A person said it themselves, so research's guess at `key` waits for nobody any more. A file nobody can read stays for them. */
export function retireProposal(f: Factory, clientId: string, key: string): void {
  const p = join(clientDir(f, clientId), "standards.proposed.json");
  withClientLock(f, clientId, () => {
    if (!existsSync(p)) return;
    try {
      const { standards } = parseClientJson(readFile(p), ProposedStandards, clientId, "standards.proposed.json");
      const left = standards.filter((s) => s.key !== key);
      if (!left.length) removeFile(p);
      else if (left.length < standards.length) writeJson(p, { standards: left });
    } catch (e) {
      if (!(e instanceof ClientFileError)) throw e;
    }
  });
}

/**
 * The functions an `implementation` says apply the rule, so a plan can be held to them: ids the client's catalog lists.
 * None when the text hedges or gives a choice ("unknown", "t_a or t_b"): that stays prose.
 */
export function impliedUses(f: Factory, clientId: string, implementation: string): string[] {
  const ids = [...new Set(implementation.match(/(?<![A-Za-z0-9_])(?:t|wf)_[A-Za-z0-9]+(?![A-Za-z0-9_])/g) ?? [])];
  const catalog = join(clientDir(f, clientId), "functions.json");
  if (!ids.length || !existsSync(catalog) || /\b(?:not|never|don't|unknown|deprecated|old|instead|unless)\b/i.test(implementation) || (ids.length > 1 && /\bor\b/i.test(implementation))) return [];
  const known = readFileSync(catalog, "utf8");
  return ids.filter((id) => new RegExp(`"(?:function:|workflow:)?${id}"`).test(known));
}

function path(f: Factory, clientId: string): string {
  return join(clientDir(f, clientId), "standards.json");
}

/** The client's standards, `[]` when it has none. A file that can't be read throws a ClientFileError, never `[]`. */
export function loadStandards(f: Factory, clientId: string): Standard[] {
  const p = path(f, clientId);
  return existsSync(p) ? parseClientJson(withoutCount(readFile(p)), File, clientId, "standards.json").standards : [];
}

/** The client a play folder (`plays/<client>/<play>`) belongs to, for a message about its snapshot. */
export const clientOfPlay = (dir: string): string => basename(dirname(resolve(dir)));

/** Read a play context's standards snapshot (what the validator checks a plan against). Throws like `loadStandards`. */
export function standardsIn(dir: string): Standard[] {
  const p = join(dir, ".greenware", "context", "client", "standards.json");
  // The snapshot is a copy: the file to fix is the client's own, which the next run copies again.
  return existsSync(p) ? parseClientJson(withoutCount(readFileSync(p, "utf8")), File, clientOfPlay(dir), "standards.json").standards : [];
}

/** Parse "companies:123=excluded as customer" (repeatable on the CLI). */
export function parseGolden(spec: string): z.infer<typeof Golden> {
  const m = /^(people|companies):(\d+)=(.+)$/.exec(spec.trim());
  if (!m) throw new FactoryError(`golden record ${JSON.stringify(spec)} must look like companies:123=excluded as customer`);
  return { entityType: m[1] as "people" | "companies", recordId: Number(m[2]), expect: m[3]!.trim() };
}

/** Parse `--requires-input "t_abc123:Persona buckets=A, B, C"` (or `--requires-input-regex`, where the value is a regex). */
export function parseRequiresInput(spec: string, regex = false): RequiresInput {
  const m = /^\s*(?:(?:function|workflow):)?((?:t|wf)_[A-Za-z0-9]+)\s*:\s*([^=]*?)\s*=\s*(.*?)\s*$/.exec(spec);
  if (!m || !m[2] || !m[3]) throw new FactoryError(`${regex ? "--requires-input-regex" : "--requires-input"} ${JSON.stringify(spec)} must look like t_abc123:Persona buckets=A, B, C (function id, input name, then the value${regex ? " as a regex" : ""})`);
  if (regex && !compiles(m[3])) throw new FactoryError(`--requires-input-regex ${JSON.stringify(spec)}: ${JSON.stringify(m[3])} isn't a valid regular expression`);
  return { function: m[1]!, input: m[2], matches: m[3], ...(regex ? { regex: true as const } : {}) };
}

/** Parse `--write-switch "wf_crmsave:Production=true,Dry Run=false"`: each input and the real boolean that turns writes on. */
export function parseWriteSwitch(spec: string): WriteSwitch {
  const bad = () => new FactoryError(`--write-switch ${JSON.stringify(spec)} must look like wf_crmsave:Production=true,Dry Run=false (function id, then each switch input and the real boolean, true or false, that turns writes on)`);
  const m = /^\s*(?:(?:function|workflow):)?((?:t|wf)_[A-Za-z0-9]+)\s*:\s*(.+?)\s*$/.exec(spec);
  if (!m) throw bad();
  const writesWhen: Record<string, boolean> = {};
  for (const part of m[2]!.split(",")) {
    const a = /^\s*([^=]+?)\s*=\s*(true|false)\s*$/.exec(part);
    if (!a || a[1]! in writesWhen) throw bad();
    writesWhen[a[1]!] = a[2] === "true";
  }
  return { function: m[1]!, writesWhen };
}

/** How the approved customer profile's standard starts its implementation (icp.ts writes it). */
export const ICP_FILTER = "Filter on companies: `";
/** What a standard already said about applying its rule, kept after the filter. */
export const ICP_HOW = "Also apply, as set before: ";
const FILTER = `${ICP_FILTER}[^\`]*\`; the same as a query: \`[^\`]*\`\\.`;
const GENERATED = new RegExp(`^${FILTER}\\s*(?:${ICP_HOW})?`);
const COUNTED = new RegExp(`(${FILTER}) [\\d,]+ compan(?:y|ies) on \\d{4}-\\d\\d-\\d\\d\\.`, "g");
/**
 * A standards file without the number of companies an older gw wrote after the profile's filter. The number is of the Clay
 * workspace and the day it was counted in, and a rule holds in any (ORCHID-798), so nothing reads it or compares by it.
 */
export const withoutCount = (text: string): string => text.replace(COUNTED, "$1");
/** How a standard says to apply its rule, without the filter gw wrote there. */
export const howToApply = (implementation: string): string => implementation.replace(GENERATED, "").trim();

/** Parse `--precedes "t_freecheck before findymail"`. */
export function parsePrecedes(spec: string): Precedes {
  const m = /^\s*(.+?)\s+before\s+(.+?)\s*$/.exec(spec);
  if (!m) throw new FactoryError(`--precedes ${JSON.stringify(spec)} must look like t_freecheck before findymail (the node that must run first, "before", then the node it guards)`);
  return { first: m[1]!, then: m[2]! };
}

export function setStandard(
  f: Factory,
  clientId: string,
  s: {
    key: string;
    /** Omitted: keep the current version's rule (only when the standard exists). */
    rule?: string;
    implementation?: string;
    golden?: Array<z.infer<typeof Golden>>;
    /** Given: replace the list. Omitted: keep the previous version's. */
    requiresInput?: RequiresInput[];
    precedes?: Precedes[];
    writeSwitch?: WriteSwitch[];
    uses?: string[];
    /** Drop every machine-checked constraint (the standard becomes prose-only). */
    clearConstraints?: boolean;
    by?: string;
    vouched?: Vouched;
  },
): Standard {
  refuseSecrets(s.rule, "--rule", s.vouched);
  refuseSecrets(s.implementation, "--impl", s.vouched);
  loadClient(f, clientId);
  return withClientLock(f, clientId, () => {
    const all = loadStandards(f, clientId);
    const prev = all.find((x) => x.key === s.key);
    const rule = s.rule ?? prev?.rule;
    if (!rule?.trim()) throw new FactoryError(`${s.key} is a new standard: give its rule with --rule "<the rule>"`);
    refuseStandardEmails(f, clientId, s);
    const keep = <T>(given: T[] | undefined, before: T[] | undefined) => (s.clearConstraints ? given : (given ?? before));
    const requiresInput = keep(s.requiresInput, prev?.requiresInput);
    const precedes = keep(s.precedes, prev?.precedes);
    const writeSwitch = keep(s.writeSwitch, prev?.writeSwitch);
    // The customer profile's filter was counted for its rule: a rule typed by hand doesn't keep it, only what a person said beside it.
    const kept = prev && rule.trim() !== prev.rule ? howToApply(prev.implementation) : prev?.implementation;
    const implementation = (s.implementation ?? kept ?? "").trim();
    // A new implementation takes its check with it: a plan is never held to the function the old one named.
    const moved = prev?.uses && !s.clearConstraints && implementation !== prev.implementation ? impliedUses(f, clientId, implementation) : undefined;
    const uses = keep(s.uses ?? moved, prev?.uses);
    const checks = {
      ...(requiresInput?.length ? { requiresInput } : {}),
      ...(precedes?.length ? { precedes } : {}),
      ...(writeSwitch?.length ? { writeSwitch } : {}),
      ...(uses?.length ? { uses } : {}),
    };
    const examples = ruleExamples(checks);
    const next = Standard.parse({
      key: s.key,
      rule: rule.trim(),
      implementation,
      golden: s.golden ?? prev?.golden ?? [],
      ...checks,
      ...(examples ? { examples } : {}),
      version: (prev?.version ?? 0) + 1,
      by: s.by ?? process.env.USER ?? "human",
      at: nowIso(),
    });
    writeJson(path(f, clientId), { standards: [...all.filter((x) => x.key !== s.key), next].sort((a, b) => a.key.localeCompare(b.key)) });
    confirmSaved(clientId, "standards.json", s.key, next, loadStandards(f, clientId).find((x) => x.key === s.key));
    appendJsonl(join(clientDir(f, clientId), "standards-history.jsonl"), next);
    renderStandards(f, clientId);
    return next;
  });
}

/** A switch's inputs as backticked `Input: value` pairs, at the values that turn writes on (`writes`) or keep the dry run. */
export function switchLine(w: WriteSwitch, writes: boolean): string {
  return Object.entries(w.writesWhen)
    .map(([input, on]) => `\`${input}: ${writes ? on : !on}\``)
    .join(", ");
}

/** How standards.md (what every stage reads) states a standard's machine-checked constraints. */
export function constraintLines(s: Standard): string {
  const req = (s.requiresInput ?? []).map(
    (c) => `- Requires: every node that calls \`${c.function}\` passes \`${c.input}: ${c.regex ? "<value>" : c.matches}\`${c.regex ? `, the value matching /^(?:${c.matches})$/` : " exactly"} (write it in that node under ## Primitives, and quote it in this standard's ## Standards row)\n`,
  );
  const order = (s.precedes ?? []).map((c) => `- Order: \`${c.first}\` runs before \`${c.then}\` on every path of workflow.mmd (quote the \`${c.first}\` node in this standard's ## Standards row)\n`);
  const switches = (s.writeSwitch ?? []).map((w) => `- Write switch: \`${w.function}\` writes only when ${switchLine(w, true)}. Plans start in dry run: every node that calls it passes ${switchLine(w, false)} (real booleans, never "true" in quotes), the ## Standards row quotes those values, and contract.json has a deterministic \`switch:${w.function}\` assertion that Verify proves in dry run. Writes go on only as a golive.md edit\n`);
  const uses = (s.uses ?? []).map((id) => `- Uses: a node under ## Primitives calls \`${id}\`, before anything is sent, or this standard's ## Standards row says "n/a" and why\n`);
  return [...uses, ...req, ...order, ...switches, ...(s.examples ? [`- Passes: ${s.examples.passes}\n- Fails: ${s.examples.fails}\n`] : [])].join("");
}

export function renderStandards(f: Factory, clientId: string): void {
  const all = loadStandards(f, clientId);
  const body = all.length
    ? all
        .map(
          (s) =>
            `### \`${s.key}\` (v${s.version})\n- Rule: ${oneLine(s.rule)}\n${s.implementation ? `- Implementation: ${oneLine(s.implementation)}\n` : ""}${
              s.golden.length ? `- Golden records: ${s.golden.map((g) => `${g.entityType} ${g.recordId} → ${g.expect}`).join("; ")}\n` : ""
            }${constraintLines(s)}- Set by ${s.by}, ${s.at.slice(0, 10)}`,
        )
        .join("\n\n")
    : "None yet.";
  writeAtomic(
    join(clientDir(f, clientId), "standards.md"),
    `# Client standards\n\nEvery play must follow these. Under \`## Standards\`, map each one to its implementation or say why it doesn't apply. Use plan.md for a workflow, spec.md for a saved segment or function. Generated from standards.json by \`gw client standard\`; don't edit.\n\n${body}\n`,
  );
}

function mappingRow(text: string, key: string): string | undefined {
  const body = text.split(/^## /m).slice(1).find((s) => s.split("\n", 1)[0]?.trim() === "Standards");
  return body?.split("\n").find((r) => r.trim().startsWith("|") && (r.includes("`" + key + "`") || r.includes(`| ${key} `)));
}

const N_A = /^[\s`*_]*n\/a\b[\s`*_]*[:\-–—.,;]*/i;

/**
 * How a plan or spec maps one standard: the implementation cell is the one after the standard's key. Only
 * that cell can switch the standard off, and only by starting with "n/a"; an "n/a" elsewhere in the row
 * (a note about a partner cut, a reason) is prose.
 */
export function standardMapping(text: string, key: string): { row: string; implementation: string; notApplicable: boolean; reason: string } | undefined {
  const row = mappingRow(text, key);
  if (!row) return undefined;
  const cells = row.trim().replace(/^\|/, "").replace(/\|$/, "").split(/(?<!\\)\|/).map((c) => c.trim());
  const at = cells.findIndex((c) => c.replaceAll("`", "") === key || c.includes("`" + key + "`"));
  const first = at < 0 ? 0 : at;
  const implementation = cells[first + 1] ?? "";
  const notApplicable = N_A.test(implementation);
  const reason = [implementation.replace(N_A, ""), ...cells.slice(first + 2)].join(" ");
  return { row, implementation, notApplicable, reason };
}

export function standardApplies(text: string, key: string): boolean {
  const m = standardMapping(text, key);
  return !!m && !m.notApplicable;
}

/** What the contract's assertions say, tolerating a contract that fails its own schema (the contract check reports that). */
function contractAssertions(dir: string): Array<{ statement: string; kind?: string; text: string }> {
  try {
    const parsed = JSON.parse(readFileSync(join(dir, "contract.json"), "utf8")) as { assertions?: unknown };
    if (!Array.isArray(parsed.assertions)) return [];
    return parsed.assertions.flatMap((a: unknown) => {
      const o = a as Record<string, unknown> | null;
      if (!o || typeof o.statement !== "string") return [];
      const text = [o.statement, o.evidence, o.tool].filter((x) => typeof x === "string").join(" ");
      return [{ statement: o.statement, kind: typeof o.kind === "string" ? o.kind : undefined, text }];
    });
  } catch {
    return [];
  }
}

const escapeRe = (x: string) => x.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
const squash = (x: string) => x.replace(/\s+/g, " ").trim().toLowerCase();
const names = (id: number) => new RegExp(`\\b${id}\\b`);
/** A statement tagged `std:<key>` (the tag starts it), not `std:<key>.more` or `std:<key>-more`. */
const stdTag = (key: string) => new RegExp("^[\\s`*_]*std:" + escapeRe(key) + "(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])");

/** The contract assertions tagged `std:<key>`, with their statement, evidence and tool as one text. */
export function stdAssertions(dir: string, key: string): Array<{ statement: string; kind?: string; text: string }> {
  return contractAssertions(dir).filter((a) => stdTag(key).test(a.statement));
}

export type StandardsMode =
  /** A workflow, function or routine: applied standards with golden records need a tagged contract assertion. */
  | "assertion"
  /** A saved segment: the engine checks golden membership from segment.json. */
  | "segment"
  /** A one-off search: the query itself applies the standard, and each applied row quotes the part that does. */
  | "search";

export function checkStandards(dir: string, text: string, file: "plan.md" | "spec.md", mode: StandardsMode = "assertion"): string[] {
  const standards = standardsIn(dir);
  if (!standards.length) return [];
  if (!/^## Standards\s*$/m.test(text)) return [`${file} is missing the heading "## Standards" (the client has standards every play must map)`];
  const errors: string[] = [];
  const assertions = mode === "assertion" ? contractAssertions(dir) : [];
  let query = "";
  if (mode === "search") {
    try {
      query = squash(String((JSON.parse(readFileSync(join(dir, "search.json"), "utf8")) as { query?: unknown }).query ?? ""));
    } catch {}
  }
  for (const s of standards) {
    const m = standardMapping(text, s.key);
    if (!m) {
      errors.push(`${file} "## Standards" leaves out \`${s.key}\`: map it to ${file === "spec.md" ? "the deliverable" : "a node"}, or write "n/a" and why`);
      continue;
    }
    if (m.notApplicable) {
      if (!/\w{2,}/.test(m.reason)) errors.push(`${file} "## Standards": \`${s.key}\` is n/a with no reason; say why it doesn't apply to this play`);
      continue;
    }
    if (!m.implementation.trim()) {
      errors.push(`${file} "## Standards": \`${s.key}\` maps to nothing; name what implements it, or write "n/a" and why`);
      continue;
    }
    const golden = s.golden.map((g) => `${g.entityType} ${g.recordId}`).join(", ");
    if (mode === "search") {
      const quoted = [...m.row.matchAll(/`([^`]+)`/g)].map((q) => q[1]!).filter((q) => q !== s.key);
      if (!quoted.some((q) => squash(q).length > 1 && query.includes(squash(q)))) {
        errors.push(`${file} "## Standards": the search applies \`${s.key}\`, so quote the part of the query that does it in backticks, exactly as written in search.json; or write "n/a" and why`);
      }
      const unnamed = s.golden.filter((g) => !names(g.recordId).test(m.row));
      if (unnamed.length) {
        errors.push(`${file} "## Standards": say how the query treats ${unnamed.length === 1 ? "the golden record" : "the golden records"} of \`${s.key}\` (${unnamed.map((g) => `${g.entityType} ${g.recordId}`).join(", ")}); a person checks them at Gate A`);
      }
      continue;
    }
    if (mode !== "assertion" || !s.golden.length) continue;
    const tagged = assertions.filter((a) => stdTag(s.key).test(a.statement));
    if (!tagged.length) {
      errors.push(`contract.json needs an assertion tagged std:${s.key} (its statement starts with the tag) that runs its golden records (${golden})`);
      continue;
    }
    const runs = tagged.filter((a) => a.kind !== "judgment");
    if (!runs.length) {
      errors.push(`contract.json: the std:${s.key} assertion is a judgment; make it deterministic or a holdout so Verify runs its golden records (${golden})`);
    } else if (!runs.some((a) => s.golden.every((g) => names(g.recordId).test(a.text)))) {
      errors.push(`contract.json: the std:${s.key} assertion must name every golden record it runs (${golden})`);
    }
  }
  return errors;
}
