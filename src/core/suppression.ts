import { existsSync, readdirSync, readFileSync, statSync, utimesSync } from "node:fs";
import { basename, join } from "node:path";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { nowIso, sha256, writeAtomic } from "./fsutil.ts";
import { fingerprintOf, isKeyed } from "./integrity.ts";
import { type PlayRef, playDir } from "./play.ts";
import { quoteArg } from "./reasons.ts";
import { planSuppressionLists } from "./validate.ts";

/**
 * Suppression lists (`gw client suppression`): who a play must not reach, kept in the factory as a normalized CSV. A
 * workflow that reaches people applies each saved list, with or without Audiences (saved-lists.ts). Build turns each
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

/**
 * How one value is read, by kind: patterns applied in order, each taken out, or replaced by its group. Saving a list and
 * the step that looks somebody up in it both use these, so the two always read a value alike: gw runs them here, and the
 * step's code is written from them. Only what JavaScript and Python read the same way may be used.
 */
const READS: Record<SuppressionKind, ReadonlyArray<readonly [pattern: string, keep?: "group"]>> = {
  email: [
    ["^[^<>@]*<([^<>]*)>[^<>@]*$", "group"], // Ann <ann@acme.com>
    ["^[\\s\\\"'<]+|[\\s\\\"'>]+$"],
    ["^mailto:([^?]*)(?:[?].*)?$", "group"],
    ["[.]+$"],
  ],
  domain: [
    ["^[\\s\\\"'<]+|[\\s\\\"'>]+$"],
    ["^[a-z]+://"], // only at the start: a link further on is part of the page's address
    ["^www[.]"],
    ["[/?#].*$"],
    [":[0-9]*$"],
    ["[.]+$"], // "globex.com." (a fully qualified name) is globex.com
  ],
};
const LABEL = "[a-z0-9](?:[a-z0-9-]*[a-z0-9])?";
const HOST = `${LABEL}(?:[.]${LABEL})+`;
/** What one readable value looks like after that. Anything else is never looked up, and never saved. */
const SHAPE: Record<SuppressionKind, string> = { domain: HOST, email: `[a-z0-9_](?:[a-z0-9._%+'&=/~#-]*[a-z0-9_+-])?@${HOST}` };
const compiled = (kind: SuppressionKind) => ({ steps: READS[kind].map(([p, keep]) => [new RegExp(p, "g"), keep ? "$1" : ""] as const), shape: new RegExp(`^(?:${SHAPE[kind]})$`) });
const COMPILED: Record<SuppressionKind, ReturnType<typeof compiled>> = { domain: compiled("domain"), email: compiled("email") };
/** One domain or email as it is looked up ("https://www.Acme.com/pricing" \u2192 "acme.com"); null when it isn't one. */
export function readValue(kind: SuppressionKind, value: string): string | null {
  const v = COMPILED[kind].steps.reduce((x, [p, to]) => x.replace(p, to), value.trim().toLowerCase());
  return COMPILED[kind].shape.test(v) ? v : null;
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
  const values = new Set<string>();
  let skipped = 0;
  const skippedExamples: string[] = [];
  for (const r of rows) {
    // CRMs put several domains or emails in one cell ("initech.io, initech.com"): each one is suppressed.
    const found = (r[col] ?? "").split(/[,;\s]+/).map((v) => readValue(kind!, v)).filter((v): v is string => v !== null);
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

/** The reasons a list step gives for whoever it doesn't clear. Fixed words: they say nothing about the person. */
export const ON_THE_LIST = "on the list";
/** What a list step looks up, as its reasons say it: a list of companies also finds the company of a work email. */
const LOOKED_UP: Record<SuppressionKind, string> = { domain: "domain or work email", email: "email" };
export const noValue = (kind: SuppressionKind) => `no ${LOOKED_UP[kind]}`;
export const unreadable = (kind: SuppressionKind) => `not one readable ${LOOKED_UP[kind]}`;

/** The inputs a list step looks somebody up by, its own kind first. A list of companies takes either, and looks up both when it is given both. */
export const LIST_INPUTS: Readonly<Record<SuppressionKind, readonly string[]>> = { domain: ["domain", "email"], email: ["email"] };

/** Mail providers anybody has an address at: such an address says nothing of the company somebody works for. */
export const FREE_MAIL: readonly string[] = ["126.com", "163.com", "aol.com", "fastmail.com", "free.fr", "gmail.com", "gmx.com", "gmx.de", "gmx.net", "googlemail.com", "hey.com", "hotmail.co.uk", "hotmail.com", "hotmail.fr", "icloud.com", "laposte.net", "libero.it", "live.com", "mac.com", "mail.com", "mail.ru", "me.com", "msn.com", "orange.fr", "outlook.com", "pm.me", "proton.me", "protonmail.com", "qq.com", "t-online.de", "web.de", "yahoo.co.in", "yahoo.co.jp", "yahoo.co.uk", "yahoo.com", "yahoo.de", "yahoo.fr", "yandex.com", "yandex.ru", "ymail.com", "zoho.com"];

/** Sites where many companies have a page: a link to one says nothing of the company behind it. Its own subdomains (`uk.linkedin.com`) neither. */
export const SHARED_SITES: readonly string[] = ["crunchbase.com", "facebook.com", "fb.com", "github.com", "instagram.com", "linkedin.com", "linktr.ee", "medium.com", "sites.google.com", "tiktok.com", "twitter.com", "wikipedia.org", "x.com", "youtu.be", "youtube.com"];

/** Python that reads one input as gw does (readValue): its value, or why there is none. */
const reader = (name: string, reads: SuppressionKind, list: SuppressionKind): string[] => [
  `def ${name}(value):`,
  "    if value is None or not str(value).strip():",
  `        return "", "${noValue(list)}"`,
  `    v = value.strip().lower() if isinstance(value, str) else ""`,
  ...READS[reads].map(([p, keep]) => `    v = re.sub(r"${p}", ${keep ? 'r"\\1"' : '""'}, v)`),
  `    if not re.fullmatch(r"${SHAPE[reads]}", v):`,
  `        return "", "${unreadable(list)}"`,
  `    return v, ""`,
  "",
];

/** Everything of a list step's code after its entries. */
const handler = (kind: SuppressionKind): string =>
  (kind === "email"
    ? [
        "",
        "import re",
        "",
        ...reader("_read", "email", kind),
        "def handler(context):",
        `    key, why = _read(context.get_input("email"))`,
        "    listed = key in SUPPRESSED",
        `    return {"clear": bool(key) and not listed, "suppressed": listed, "reason": "${ON_THE_LIST}" if listed else why, "key": key}`,
        "",
      ]
    : [
        "",
        "import re",
        "",
        `FREE_MAIL = frozenset(${JSON.stringify(FREE_MAIL)})`,
        `SHARED_SITES = (${SHARED_SITES.map((x) => JSON.stringify(x)).join(", ")})`,
        "",
        ...reader("_domain", "domain", kind),
        ...reader("_email", "email", kind),
        "def handler(context):",
        `    own, why = _domain(context.get_input("domain"))`,
        `    mail, bad = _email(context.get_input("email"))`,
        `    work = mail.split("@")[-1]`,
        "    on = [x for x in (own, work) if x in SUPPRESSED]",
        "    if on:",
        `        return {"clear": False, "suppressed": True, "reason": "${ON_THE_LIST}", "key": on[0]}`,
        "    # Anything it was given and couldn't read may be the one on the list.",
        `    if "${unreadable(kind)}" in (why, bad):`,
        `        return {"clear": False, "suppressed": False, "reason": "${unreadable(kind)}", "key": ""}`,
        "    # An address or a page anybody can have says nothing of the company.",
        `    if own in FREE_MAIL or any(("." + own).endswith("." + x) for x in SHARED_SITES):`,
        `        own = ""`,
        `    key = own or ("" if work in FREE_MAIL else work)`,
        `    return {"clear": bool(key), "suppressed": False, "reason": "" if key else "${noValue(kind)}", "key": key}`,
        "",
      ]
  ).join("\n");
/** The same as gw wrote it up to v0.20: it answers only `suppressed`, and somebody it couldn't look up isn't on the list. */
const olderHandler = (kind: SuppressionKind): string =>
  [
    "",
    "def _norm(value):",
    kind === "email"
      ? `    v = (value or "").strip().lower()\n    return v[7:] if v.startswith("mailto:") else v`
      : `    v = (value or "").strip().lower()\n    if "://" in v:\n        v = v.split("://", 1)[1]\n    if v.startswith("www."):\n        v = v[4:]\n    for sep in "/?#:":\n        v = v.split(sep)[0]\n    return v.rstrip(".")`,
    "",
    "def handler(context):",
    `    key = _norm(context.get_input("${kind}"))`,
    `    return {"suppressed": key in SUPPRESSED, "key": key}`,
    "",
  ].join("\n");

/**
 * The `[GREENWARE] suppress: <name>` code node's handler: set membership, no network, well inside the 1 s limit. A list
 * of emails takes the input `email`. A list of companies takes `domain`, `email` or both: it finds the company's own
 * domain and the one of a work email, and a personal address or a page on a shared site says nothing of a company. `clear` is true only for somebody
 * it looked up and didn't find: nothing to look up, or anything it was given and can't read, is neither `clear` nor
 * `suppressed`, and `reason` says which. `key` is the value it looked up.
 */
export function suppressionCode(list: SuppressionList): string {
  return [
    `# [GREENWARE] suppress: ${list.name} · ${list.values.length} ${list.kind}s from ${list.source}`,
    "# Generated by `gw client suppression`. Change the list there, then rebuild; never edit this node by hand.",
    `SUPPRESSED = frozenset(${JSON.stringify(list.values)})`,
    handler(list.kind),
  ].join("\n");
}

/** What a script that gw generated is made of: its header and entries, the kind of list, and whether an earlier gw wrote it. */
function generated(script: string): { head: string; kind: SuppressionKind; older: boolean } | null {
  const text = `${script.trim()}\n`;
  const head = /^#.*\n#.*\nSUPPRESSED = frozenset\(.*\)\n/.exec(text)?.[0];
  if (!head) return null;
  for (const kind of ["domain", "email"] as const) {
    if (text === head + handler(kind)) return { head, kind, older: false };
    if (text === head + olderHandler(kind)) return { head, kind, older: true };
  }
  return null;
}

/** A list as an earlier gw wrote its step: whoever it can't look up goes on. */
export const isOlderCode = (script: string): boolean => generated(script)?.older === true;
/** The kind of list a generated script holds, or null for any other script. */
export const listKind = (script: string): SuppressionKind | null => generated(script)?.kind ?? null;

/**
 * Which list a script holds: the same for the same entries, whichever gw wrote the code around them. A play that is live
 * with an earlier gw's code still holds the current list; Build and Gate B look at the code itself (isOlderCode).
 */
export function listIdentity(script: string): string {
  const own = generated(script);
  return sha256([own ? own.head + olderHandler(own.kind) : `${script.trim()}\n`]);
}

/** Put the code this gw writes into the client's saved lists, entries unchanged: Build copies those files into its steps. */
export function refreshListCode(f: Factory, clientId: string): void {
  for (const name of suppressionLists(f, clientId)) {
    const file = join(clientDir(f, clientId), "suppression", `${name}.py`);
    const own = existsSync(file) ? generated(readFileSync(file, "utf8")) : null;
    if (!own?.older) continue;
    const { atime, mtime } = statSync(file);
    writeAtomic(file, own.head + handler(own.kind));
    utimesSync(file, atime, mtime); // the list itself didn't change (suppressionListSince)
  }
}

/** Save a confirmed list: clients/<id>/suppression/<name>.csv plus the code node it becomes (<name>.py). */
export function saveSuppressionList(f: Factory, clientId: string, list: SuppressionList, by = process.env.USER ?? "unknown"): { csv: string; code: string } {
  loadClient(f, clientId);
  suppressionLists(f, clientId); // a folder gw can't read is said before anything is written
  const dir = join(clientDir(f, clientId), "suppression");
  const csv = join(dir, `${list.name}.csv`);
  const code = join(dir, `${list.name}.py`);
  // Client data: ignored by git even in factories made before gw init's .gitignore listed this folder.
  writeAtomic(join(dir, ".gitignore"), "*\n");
  writeAtomic(csv, `${list.kind}\n${list.values.join("\n")}\n`);
  // The first line names the CSV it came from. The same list under another file name is not a new list, so it must not
  // read as one to the plays that hold it (suppressionListHash).
  refreshListCode(f, clientId);
  const next = suppressionCode(list);
  const body = (text: string) => text.slice(text.indexOf("\n"));
  if (!existsSync(code) || body(readFileSync(code, "utf8")) !== body(next)) writeAtomic(code, next);
  writeAtomic(join(dir, `${list.name}.json`), `${JSON.stringify({ name: list.name, kind: list.kind, entries: list.values.length, skipped: list.skipped, source: list.source, by, at: nowIso() }, null, 2)}\n`);
  return { csv, code };
}

/** What saving a list does, for whoever is asked to confirm it: only what gw enforces. */
export const SAVED_LIST_DOES = "From now on gw refuses a workflow plan that reaches people without a step that checks this list first, unless a person decides at Gate A that it doesn't apply. Gate B says what the built step does. A segment or search is never checked against it, and a function only when its spec names it. Plays already planned or live change only when you have them changed.";

/** How a plan says, under `## Graph`, that no row can be looked up in a list. */
export const nothingToLookUp = (list: string) => `Nothing to look up for the opt-out list ${list}: <why no row has one>`;

/** The folder of a client's lists can't be opened: `fix` is the command that gives access. */
export class ListsUnreadable extends FactoryError {
  constructor(readonly why: string, readonly fix: string) {
    super(`${why}. Give yourself access, then run it again: ${fix}`);
  }
}

const LIST_FILE = /^([a-z0-9][a-z0-9-]{0,39})\.(?:csv|py|json)$/;

/** The client's saved suppression lists, by name: one with any of its files left counts, so a damaged one never reads as none (listProblem). */
export function suppressionLists(f: Factory, clientId: string): string[] {
  const dir = join(clientDir(f, clientId), "suppression");
  if (!existsSync(dir)) return [];
  try {
    return [...new Set(readdirSync(dir).flatMap((x) => LIST_FILE.exec(x)?.[1] ?? []))].sort();
  } catch (e) {
    throw new ListsUnreadable(`gw can't open the folder of ${clientId}'s saved opt-out lists (${(e as NodeJS.ErrnoException).code ?? "it can't be read"}), so it can't tell who opted out`, accessCommand(dir));
  }
}
const accessCommand = (dir: string) => `chmod -R u+rwX ${quoteArg(dir)}`;

export interface ListProblem {
  name: string;
  /** What is wrong with its files. */
  why: string;
  /** The command that puts it right. */
  fix: string;
  /** Both, as one sentence. */
  text: string;
}

/** A saved list as its three files have it. */
function readList(f: Factory, clientId: string, name: string): { kind: SuppressionKind; script: string } | { problem: ListProblem; kind?: SuppressionKind } | null {
  const dir = join(clientDir(f, clientId), "suppression");
  const folder = join("clients", clientId, "suppression");
  const problem = (why: string, fix: string, does = "Save it again") => ({ problem: { name, why, fix, text: `${clientId}'s saved opt-out list ${name} can't be used: ${why}. ${does}: ${fix}` } });
  const text: Partial<Record<"csv" | "py" | "json", string>> = {};
  for (const kind of ["csv", "py", "json"] as const) {
    try {
      text[kind] = readFileSync(join(dir, `${name}.${kind}`), "utf8");
    } catch (e) {
      const { code } = e as NodeJS.ErrnoException;
      if (code !== "ENOENT") return problem(`gw can't read ${join(folder, `${name}.${kind}`)} (${code ?? "unknown error"})`, accessCommand(dir), "Give yourself access");
    }
  }
  if (text.csv === undefined && text.py === undefined && text.json === undefined) return null;
  const [head, ...values] = (text.csv ?? "").trimEnd().split("\n");
  const kind: SuppressionKind | undefined = head === "email" || head === "domain" ? head : undefined;
  const parsed = (raw: string | undefined): unknown => {
    try {
      return JSON.parse(raw ?? "null");
    } catch {
      return null;
    }
  };
  const note = parsed(text.json) as { name?: unknown; kind?: unknown; entries?: unknown } | null;
  const noted = note?.name === name && note.kind === kind && note.entries === values.length;
  const whole = kind !== undefined && values.length > 0 && values.every((v) => v.trim() !== "");
  const again = (csv: string) => `gw client suppression ${clientId} ${name} --csv ${csv}`;
  // The person confirms it again with its count and examples, so the file they saved last is offered only while both others don't contradict it.
  const bad = (why: string) => ({ ...problem(why, again(whole && noted ? quoteArg(join(dir, `${name}.csv`)) : "<file>")), ...(kind ? { kind } : {}) });
  const gone = (["csv", "py", "json"] as const).filter((x) => text[x] === undefined).map((x) => join(folder, `${name}.${x}`));
  if (gone.length) return bad(`${gone.join(" and ")} ${gone.length === 1 ? "is" : "are"} gone`);
  if (!whole) return bad(`${join(folder, `${name}.csv`)} doesn't hold a list as gw saves it`);
  const own = generated(text.py!);
  if (!own) return bad(`${join(folder, `${name}.py`)} isn't the code gw writes for it`);
  const entries = parsed(/frozenset\((.*)\)\n$/.exec(own.head)![1]);
  if (own.kind !== kind || JSON.stringify(entries) !== JSON.stringify(values)) return bad(`${name}.csv and ${name}.py in ${folder} don't hold the same entries (${values.length} and ${Array.isArray(entries) ? entries.length : "none that can be read"})`);
  if (!noted) return bad(`${join(folder, `${name}.json`)} doesn't say what ${name}.csv holds (${values.length} ${kind}${values.length === 1 ? "" : "s"})`);
  return { kind, script: text.py! };
}

/** Why a saved list can't be used, or null: its files must say the same, or nobody can tell who is on it. */
export function listProblem(f: Factory, clientId: string, name: string): ListProblem | null {
  const list = readList(f, clientId, name);
  return list && "problem" in list ? list.problem : null;
}
/** Every one of the client's saved lists that can't be used. */
export const listProblems = (f: Factory, clientId: string): ListProblem[] => suppressionLists(f, clientId).flatMap((x) => listProblem(f, clientId, x) ?? []);

/** What a saved list holds. */
export const savedKind = (f: Factory, clientId: string, name: string): SuppressionKind => readList(f, clientId, name)?.kind ?? "domain";

/** Suppression lists the client's standards name (`suppression: <name>` or `suppression/<name>`) that no one has saved yet, and whether its Clay plan has Audiences, which may hold them instead. */
export function standardsLists(f: Factory, clientId: string, clientFolder = clientDir(f, clientId)): { named: string[]; audiences: boolean } {
  let audiences = true;
  try {
    audiences = (JSON.parse(readFileSync(join(clientFolder, "workspace.json"), "utf8")) as { audiencesAvailable?: unknown }).audiencesAvailable !== false;
  } catch {
    /* no workspace facts yet */
  }
  const file = join(clientFolder, "standards.md");
  if (!existsSync(file)) return { named: [], audiences };
  const saved = new Set(suppressionLists(f, clientId));
  return { named: namedLists(readFileSync(file, "utf8")).filter((n) => !saved.has(n)), audiences };
}

/**
 * The ones nobody can stand in for: a plan without Audiences can only apply saved lists, so Clarify asks for them up
 * front instead of Plan stopping on them later. Empty when the client's plan has Audiences.
 */
export function unsavedStandardsLists(f: Factory, clientId: string, clientFolder = clientDir(f, clientId)): string[] {
  const { named, audiences } = standardsLists(f, clientId, clientFolder);
  return audiences ? [] : named;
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

/** The suppression lists a play's plan applies (`needed`) and the ones the client hasn't saved, or whose files are damaged (`missing`), in the plan's order. */
export function planListsMissing(f: Factory, play: PlayRef): { needed: string[]; missing: string[] } {
  const dir = playDir(f, play);
  const plan = join(dir, "plan.md");
  if (!existsSync(plan)) return { needed: [], missing: [] };
  const needed = planSuppressionLists(readFileSync(plan, "utf8"));
  return { needed, missing: needed.filter((n) => { const list = readList(f, play.client, n); return !list || "problem" in list; }) };
}

/** `listIdentity`, keyed: it goes into files a factory commits, and a plain hash of a list of one gives that one away. */
export const listFingerprint = (f: Factory, script: string): string => fingerprintOf(f.root, listIdentity(script));

/** In place of a list's fingerprint while its files can't be used: it is no list anybody approved, built with or decided about. */
export const DAMAGED = "damaged";

/**
 * Which list is saved under a name, by its generated code (listFingerprint). Null when absent, DAMAGED when its files
 * can't be used. `like` is a recorded hash to answer in the same form: an earlier gw recorded a plain one.
 */
export function suppressionListHash(f: Factory, clientId: string, name: string, like?: string): string | null {
  const list = readList(f, clientId, name);
  if (!list) return null;
  if ("problem" in list) return DAMAGED;
  const identity = listIdentity(list.script);
  return like !== undefined && !isKeyed(like) ? identity : fingerprintOf(f.root, identity);
}

/** When a saved list last changed, or undefined when it isn't there: the same list saved again leaves its code as it was. */
export function suppressionListSince(f: Factory, clientId: string, name: string): string | undefined {
  try {
    return statSync(join(clientDir(f, clientId), "suppression", `${name}.py`)).mtime.toISOString();
  } catch {
    return undefined;
  }
}

/** Current hashes of every factory suppression list a play's plan applies (empty when it uses none), each in the form `recorded` has it. */
export function planSuppressionHashes(f: Factory, play: PlayRef, recorded?: Record<string, string>): Record<string, string> {
  const dir = playDir(f, play);
  const plan = join(dir, "plan.md");
  if (!existsSync(plan)) return {};
  const names = planSuppressionLists(readFileSync(plan, "utf8")).sort();
  const out: Record<string, string> = {};
  for (const name of names) out[name] = suppressionListHash(f, play.client, name, recorded && (recorded[name] ?? "")) ?? "missing";
  return out;
}

/** Planned suppression lists whose saved file differs from the hashes Build recorded in snapshot.json (ORCHID-248). */
export function suppressionListDrift(f: Factory, play: PlayRef, recorded: Record<string, string> | undefined): string[] {
  if (!recorded) return [];
  return Object.entries(recorded)
    .filter(([name, builtHash]) => (suppressionListHash(f, play.client, name, builtHash) ?? "missing") !== builtHash)
    .map(([name]) => name)
    .sort();
}
