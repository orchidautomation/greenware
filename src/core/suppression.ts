import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { nowIso, sha256, writeAtomic } from "./fsutil.ts";
import { type PlayRef, playDir } from "./play.ts";
import { planDescribesData, planSuppressionLists } from "./validate.ts";

/**
 * Suppression lists (`gw client suppression`): who a play must never reach, kept in the factory as a
 * normalized CSV, for workspaces whose plan has no Audiences to hold a suppression segment. Build turns each
 * list into a `[GREENWARE] suppress: <name>` code node, generated here, so the list reaches Clay through a
 * workflow primitive and nobody builds a table by hand. Lists are client data: the factory's .gitignore
 * keeps them out of git.
 */

export type SuppressionKind = "domain" | "email";

export interface SuppressionList {
  name: string;
  kind: SuppressionKind;
  values: string[];
  /** Rows that held no usable domain or email. */
  skipped: number;
  /** The first few skipped cells as they were, so the person confirming the list sees what it leaves out. */
  skippedExamples?: string[];
  source: string;
}

const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
/** A code node runs in 1 s; a list much past this belongs in Audiences, or split across nodes (to verify). */
export const MAX_SUPPRESSION_ENTRIES = 10_000;
const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const EMAIL = /^[^\s@,;]+@[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;
const COLUMNS: Record<SuppressionKind, string[]> = {
  domain: ["domain", "company domain", "website", "company website", "url"],
  email: ["email", "email address", "work email"],
};

/** Parse CSV text (RFC 4180 quoting) into rows of cells. */
export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) {
    row.push(cell);
    rows.push(row);
  }
  return rows.filter((r) => r.some((c) => c.trim()));
}

/** "https://www.Acme.com/pricing" → "acme.com"; null when it isn't a domain. */
export function normalizeSuppressionDomain(v: string): string | null {
  const d = v
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .replace(/^www\./, "")
    .replace(/[/?#:].*$/, "")
    .replace(/\.+$/, ""); // "globex.com." (a fully qualified name) is globex.com
  return DOMAIN.test(d) ? d : null;
}

export function normalizeSuppressionEmail(v: string): string | null {
  const e = v.trim().toLowerCase().replace(/^mailto:/, "");
  return EMAIL.test(e) ? e : null;
}

/**
 * Read a CSV into a suppression list: the named column, or the first header that looks like a domain or
 * email column. Values are normalized and deduplicated; rows without a usable value are counted, not kept.
 */
export function readSuppressionCsv(name: string, file: string, opts: { column?: string } = {}): SuppressionList {
  if (!NAME.test(name)) throw new FactoryError(`Suppression list names are lowercase letters, digits and dashes (got "${name}").`);
  if (!existsSync(file)) throw new FactoryError(`No such file: ${file}`);
  const [header, ...rows] = parseCsv(readFileSync(file, "utf8"));
  if (!header) throw new FactoryError(`${file} is empty.`);
  const heads = header.map((h) => h.trim().toLowerCase());
  let col = -1;
  let kind: SuppressionKind | null = null;
  if (opts.column) {
    col = heads.indexOf(opts.column.trim().toLowerCase());
    if (col < 0) throw new FactoryError(`${basename(file)} has no column "${opts.column}". Columns: ${header.join(", ")}`);
    kind = rows.some((r) => (r[col] ?? "").includes("@")) ? "email" : "domain";
  } else {
    for (const k of ["domain", "email"] as const) {
      const i = heads.findIndex((h) => COLUMNS[k].includes(h));
      if (i >= 0) {
        col = i;
        kind = k;
        break;
      }
    }
    if (col < 0) throw new FactoryError(`${basename(file)} has no domain or email column (${header.join(", ")}). Name one with --column.`);
  }
  const norm = kind === "email" ? normalizeSuppressionEmail : normalizeSuppressionDomain;
  const values = new Set<string>();
  let skipped = 0;
  const skippedExamples: string[] = [];
  for (const r of rows) {
    // CRMs put several domains or emails in one cell ("initech.io, initech.com"): each one is suppressed.
    const found = (r[col] ?? "").split(/[,;\s]+/).map(norm).filter((v): v is string => v !== null);
    for (const v of found) values.add(v);
    if (!found.length) {
      skipped++;
      if (skippedExamples.length < 5) skippedExamples.push((r[col] ?? "").trim() || "(empty)");
    }
  }
  if (!values.size) throw new FactoryError(`${basename(file)} has no usable ${kind === "email" ? "emails" : "domains"} in column "${header[col]}".`);
  if (values.size > MAX_SUPPRESSION_ENTRIES) {
    throw new FactoryError(`${values.size} entries is more than a code node should hold (${MAX_SUPPRESSION_ENTRIES}). Split the list, or keep it in Audiences on a plan that has them.`);
  }
  return { name, kind: kind!, values: [...values].sort(), skipped, skippedExamples, source: basename(file) };
}

/**
 * The `[GREENWARE] suppress: <name>` code node's handler: set membership, no network, well inside the 1 s
 * limit. Input `domain` (or `email`); outputs `suppressed` (boolean) and `key` (the normalized value).
 */
export function suppressionCode(list: SuppressionList): string {
  const input = list.kind;
  const norm =
    list.kind === "email"
      ? `    v = (value or "").strip().lower()\n    return v[7:] if v.startswith("mailto:") else v`
      : `    v = (value or "").strip().lower()\n    if "://" in v:\n        v = v.split("://", 1)[1]\n    if v.startswith("www."):\n        v = v[4:]\n    for sep in "/?#:":\n        v = v.split(sep)[0]\n    return v.rstrip(".")`;
  return [
    `# [GREENWARE] suppress: ${list.name} · ${list.values.length} ${list.kind}s from ${list.source}`,
    "# Generated by `gw client suppression`. Change the list there, then rebuild; never edit this node by hand.",
    `SUPPRESSED = frozenset(${JSON.stringify(list.values)})`,
    "",
    "def _norm(value):",
    norm,
    "",
    "def handler(context):",
    `    key = _norm(context.get_input("${input}"))`,
    `    return {"suppressed": key in SUPPRESSED, "key": key}`,
    "",
  ].join("\n");
}

/** Save a confirmed list: clients/<id>/suppression/<name>.csv plus the code node it becomes (<name>.py). */
export function saveSuppressionList(f: Factory, clientId: string, list: SuppressionList, by = process.env.USER ?? "unknown"): { csv: string; code: string } {
  loadClient(f, clientId);
  const dir = join(clientDir(f, clientId), "suppression");
  const csv = join(dir, `${list.name}.csv`);
  const code = join(dir, `${list.name}.py`);
  // Client data: ignored by git even in factories made before gw init's .gitignore listed this folder.
  writeAtomic(join(dir, ".gitignore"), "*\n");
  writeAtomic(csv, `${list.kind}\n${list.values.join("\n")}\n`);
  // The first line names the CSV it came from. The same list under another file name is not a new list, so it must not
  // read as one to the plays that hold it (suppressionListHash).
  const next = suppressionCode(list);
  const body = (text: string) => text.slice(text.indexOf("\n"));
  if (!existsSync(code) || body(readFileSync(code, "utf8")) !== body(next)) writeAtomic(code, next);
  writeAtomic(join(dir, `${list.name}.json`), `${JSON.stringify({ name: list.name, kind: list.kind, entries: list.values.length, skipped: list.skipped, source: list.source, by, at: nowIso() }, null, 2)}\n`);
  return { csv, code };
}

/** The client's saved suppression lists, by name. */
export function suppressionLists(f: Factory, clientId: string): string[] {
  const dir = join(clientDir(f, clientId), "suppression");
  return existsSync(dir) ? readdirSync(dir).filter((x) => x.endsWith(".csv")).map((x) => x.slice(0, -4)).sort() : [];
}

/**
 * Suppression lists the client's standards name (`suppression: <name>` or `suppression/<name>`) that no one has
 * saved yet. Plans without Audiences can only apply saved lists, so Clarify asks for them up front instead of Plan
 * stopping on them later. Empty when the client's plan has Audiences (a saved audience holds them there).
 */
export function unsavedStandardsLists(f: Factory, clientId: string, clientFolder = clientDir(f, clientId)): string[] {
  let audiences = true;
  try {
    audiences = (JSON.parse(readFileSync(join(clientFolder, "workspace.json"), "utf8")) as { audiencesAvailable?: unknown }).audiencesAvailable !== false;
  } catch {
    /* no workspace facts yet */
  }
  if (audiences) return [];
  const file = join(clientFolder, "standards.md");
  if (!existsSync(file)) return [];
  const saved = new Set(suppressionLists(f, clientId));
  return namedLists(readFileSync(file, "utf8")).filter((n) => !saved.has(n));
}

/** The list a step's name says it holds, in the only form a list's name has: "Reseller Partners" is `reseller-partners`. */
export function stepNamedFor(step: string): string | null {
  const said = /^\s*\[GREENWARE\]\s*suppress(?:ion)?\s*:\s*([^(\[,;:·|"]+)/i.exec(step)?.[1] ?? "";
  const name = said.replace(/\s[–—-]\s.*$/, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 40).replace(/-+$/, "");
  return NAME.test(name) ? name : null;
}

/** The suppression lists a text names, as `[GREENWARE] suppress: <name>` or (unless `step`) `suppression/<name>`. */
export function namedLists(text: string, step = false): string[] {
  const named = new Set<string>();
  const found = step ? /\[GREENWARE\]\s*suppress(?:ion)?\s*:\s*([a-z0-9][a-z0-9-]*)/gi : /(?:\[GREENWARE\]\s*suppress(?:ion)?\s*:\s*|suppression\/)([a-z0-9][a-z0-9-]*)/gi;
  for (const m of text.matchAll(found)) named.add(m[1]!.toLowerCase());
  return [...named].filter((n) => NAME.test(n)).sort();
}

/**
 * The suppression lists a play's plan applies (`needed`) and the ones the client hasn't saved (`missing`), in the
 * plan's order. Only a plan whose `## Audiences` table describes data applies factory lists; any other has none.
 */
export function planListsMissing(f: Factory, play: PlayRef): { needed: string[]; missing: string[] } {
  const dir = playDir(f, play);
  const plan = join(dir, "plan.md");
  if (!existsSync(plan) || !planDescribesData(dir)) return { needed: [], missing: [] };
  const saved = join(clientDir(f, play.client), "suppression");
  const needed = planSuppressionLists(readFileSync(plan, "utf8"));
  return { needed, missing: needed.filter((n) => !existsSync(join(saved, `${n}.csv`))) };
}

/** SHA-256 of a saved suppression list's generated code (or CSV if no .py exists), or null when absent. */
export function suppressionListHash(f: Factory, clientId: string, name: string): string | null {
  const dir = join(clientDir(f, clientId), "suppression");
  const py = join(dir, `${name}.py`);
  if (existsSync(py)) return sha256([readFileSync(py, "utf8")]);
  const csv = join(dir, `${name}.csv`);
  if (existsSync(csv)) return sha256([readFileSync(csv, "utf8")]);
  return null;
}

/** When a saved list last changed, or undefined when it isn't there: the same list saved again leaves its code as it was. */
export function suppressionListSince(f: Factory, clientId: string, name: string): string | undefined {
  try {
    return statSync(join(clientDir(f, clientId), "suppression", `${name}.py`)).mtime.toISOString();
  } catch {
    return undefined;
  }
}

/** Current hashes of every factory suppression list a play's plan applies (empty when it uses none). */
export function planSuppressionHashes(f: Factory, play: PlayRef): Record<string, string> {
  const dir = playDir(f, play);
  const plan = join(dir, "plan.md");
  if (!existsSync(plan) || !planDescribesData(dir)) return {};
  const names = planSuppressionLists(readFileSync(plan, "utf8")).sort();
  const out: Record<string, string> = {};
  for (const name of names) out[name] = suppressionListHash(f, play.client, name) ?? "missing";
  return out;
}

/** Planned suppression lists whose saved file differs from the hashes Build recorded in snapshot.json (ORCHID-248). */
export function suppressionListDrift(f: Factory, play: PlayRef, recorded: Record<string, string> | undefined): string[] {
  if (!recorded) return [];
  return Object.entries(recorded)
    .filter(([name, builtHash]) => (suppressionListHash(f, play.client, name) ?? "missing") !== builtHash)
    .map(([name]) => name)
    .sort();
}
