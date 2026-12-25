/**
 * What Greenware keeps out of its own files and out of what a model reads (ORCHID-765, ORCHID-754). Hide first, write
 * second: every value passes through here before it is appended, printed or handed on, never after.
 *
 * Two readers, two rules:
 * - The play's event log is committed to git. It records what happened and never the contents: `hideEvent` keeps a
 *   file's path and drops its text, keeps a Clay command and drops its inputs, and takes emails, phone numbers, keys
 *   and private webhook addresses out of what an agent said.
 * - What Clay answers goes to a model. People type API keys straight into HTTP headers, formulas and URLs, so
 *   `hideClay` replaces each credential with a marker that says its kind and place, never the value or its hash.
 *   Emails and phones stay: they are the rows a stage works on.
 *
 * The marker is made to be refused: a stage may read a node and write it back, and a marker saved in Clay would replace
 * a key that works. clayx refuses any write that holds one (`hiddenInWrite`).
 *
 * The engine itself reads Clay's own values, because draft fingerprints and the go-live comparison are made from them;
 * only what leaves the engine is hidden. Every function gives the same text back when it is run on its own answer.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { CLAY_ID, findSecrets, looksGenerated, plain, UUID } from "./secrets.ts";

// ---------------------------------------------------------------- the marker

/** In every marker hideClay writes. No character of it changes in a URL, in JSON or in a formula, so a copied one is always found. */
export const HIDDEN_MARK = "hidden-by-greenware";
const MARKER = new RegExp(`\\[${HIDDEN_MARK}: [^\\]\\n]{0,160}\\]`, "g");

/** `[hidden-by-greenware: an API key, header X-Api-Key]`. A name from Clay can't end the marker or break the string it stands in. */
function marker(kind: string, place: string): string {
  const at = place.replace(/[^\p{L}\p{N} _.:/-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 80);
  return `[${HIDDEN_MARK}: ${kind}${at ? `, ${at}` : ""}]`;
}

/** Whether text holds a marker, also when it was escaped as JSON or for a URL on the way. */
export function holdsMarker(text: string): boolean {
  if (text.toLowerCase().includes(HIDDEN_MARK)) return true;
  if (!/\\u00|%[0-9a-f]{2}/i.test(text)) return false;
  const bare = text
    .replace(/\\+u00([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)))
    .replace(/%([2-7][0-9a-f])/gi, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)));
  return bare.toLowerCase().includes(HIDDEN_MARK);
}

/** The argument of a Clay command that would write a marker into Clay, itself or in the file it names. Null when none does. */
export function hiddenInWrite(args: readonly string[], cwd: string): string | null {
  for (const arg of args) {
    const flag = /^(--[a-z][a-z-]*)=/.exec(arg)?.[1];
    const value = flag ? arg.slice(flag.length + 1) : arg;
    if (holdsMarker(value)) return flag ?? before(args, arg);
    if (!value || value.length > 4_000 || /^[[{-]/.test(value.trim())) continue;
    const path = resolve(cwd, value.trim());
    try {
      if (existsSync(path) && statSync(path).isFile() && holdsMarker(readFileSync(path, "utf8"))) return value;
    } catch {
      // Not a file this process can read; the Clay CLI, run as the same user, can't either.
    }
  }
  return null;
}

const before = (args: readonly string[], arg: string) => args.slice(0, args.indexOf(arg)).filter((a) => a.startsWith("--")).at(-1) ?? "its arguments";

// ---------------------------------------------------------------- webhook addresses

/** A path segment that was generated: what makes a webhook's address private. */
const GENERATED = "(?=[A-Za-z0-9_-]{0,80}\\d)[A-Za-z0-9_-]{8,}|[A-Za-z0-9_-]{24,}";
const REST = "[^\\s\"'`<>\\\\)\\]}]{0,2000}";
/** The hosts and paths that take a POST from anyone who has the address. The first group is what may stay. */
const WEBHOOKS: readonly RegExp[] = [
  /(hooks\.slack\.com\/)(?:services|workflows|triggers)\/[^\s"'`<>\\)\]}]{1,2000}/gi,
  /(hooks\.zapier\.com\/)hooks\/[^\s"'`<>\\)\]}]{1,2000}/gi,
  /(discord(?:app)?\.com\/api\/webhooks\/)[^\s"'`<>\\)\]}]{1,2000}/gi,
  /((?:[a-z0-9-]{1,63}\.){1,3}webhook\.office\.com\/|outlook\.office(?:365)?\.com\/webhook\/)[^\s"'`<>\\)\]}]{1,2000}/gi,
  /((?:hook\.(?:[a-z0-9]{1,8}\.)?(?:make|integromat)\.com|hooks\.airtable\.com|webhook\.site)\/)[^\s"'`<>\\)\]}]{1,2000}/gi,
  /((?:[a-z0-9-]{1,63}\.){1,4}logic\.azure\.com(?::\d{1,5})?\/)[^\s"'`<>\\)\]}]{1,2000}/gi,
  /(chat\.googleapis\.com\/v1\/spaces\/)[^\s"'`<>\\)\]}]{1,2000}/gi,
  /(api\.telegram\.org\/)bot\d[^\s"'`<>\\)\]}]{1,2000}/gi,
  /(api\.clay\.com\/v\d\/sources\/webhook\/)[^\s"'`<>\\)\]}]{1,2000}/gi,
  // Any other host: a path that says webhook, then a generated segment. A docs page about webhooks has none.
  new RegExp(`(https?:\\/\\/[a-z0-9.:-]{1,200}\\/(?:[A-Za-z0-9._~-]{1,60}\\/){0,5}(?:web)?hooks?(?:[-_](?:test|catch))?\\/)(?:[a-z0-9._~-]{1,60}\\/){0,3}(?:${GENERATED})${REST}`, "gi"),
];

type Mark = (kind: string, place: string) => string;

function hideWebhooks(text: string, place: string, mark: Mark): string {
  if (!/hook|logic\.azure|chat\.googleapis|telegram/i.test(text)) return text;
  return WEBHOOKS.reduce((t, rule) => t.replace(rule, (all, stays: string) => (all.slice(stays.length).startsWith("[") ? all : `${stays}${mark("a private webhook address", place)}`)), text);
}

// ---------------------------------------------------------------- secrets with a shape or a word beside them

const PEM = /-----BEGIN (?:[A-Z0-9]{1,20} ){0,4}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,60}-----|$)/g;

/**
 * Every secret core/secrets.ts finds, each replaced where it stands. The rest of the text keeps its own characters:
 * the rules read a copy with plain spaces and dashes, so a find is looked up in the original.
 */
function hideFound(text: string, place: string, mark: Mark): string {
  let out = text.includes("PRIVATE KEY") ? text.replace(PEM, () => mark("a private key", place)) : text;
  // findSecrets stops at 100 finds, and taking one out can show another.
  for (let round = 0; round < 50; round++) {
    const read = plain(out);
    // What is a marker already is not found again.
    const found = findSecrets(out).filter((x) => !isMarked(read.slice(x.start, x.end)));
    if (!found.length) return out;
    const same = read === out;
    let next = same ? out : out;
    for (const x of [...found].sort((a, b) => b.start - a.start)) {
      const secret = read.slice(x.start, x.end);
      if (same) next = next.slice(0, x.start) + mark(x.kind, place) + next.slice(x.end);
      else if (next.includes(secret)) next = next.replaceAll(secret, () => mark(x.kind, place));
      else return mark("text with a secret in it", place); // written in characters that can't be matched back
    }
    if (next === out) break;
    out = next;
  }
  return mark("text with secrets in it", place);
}

const LOG_MARK = /\[[^\][\n]{1,80} hidden\]/;
const isMarked = (text: string) => text.includes(HIDDEN_MARK) || LOG_MARK.test(text) || /^\[[^\]]{0,60}$/.test(text);

// ---------------------------------------------------------------- people

const EMAIL = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+'-]{1,64}(?:@|%40)(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,62})\.){1,6}\p{L}{2,24}(?![\p{L}\p{N}-])/gu;
/** `git@github.com:org/repo` is an address of a repository. */
const NOT_A_PERSON = /^git@/i;
const PHONES: readonly RegExp[] = [
  // +44 20 7946 0958, +1 (415) 555-0132
  /(?<![\p{L}\p{N}+])\+\d(?:[ .()-]{0,3}\d){7,14}(?![\p{L}\p{N}])/gu,
  // (415) 555-0132, 415-555-0132, 415.555.0132, 1-415-555-0132
  /(?<![\p{L}\p{N}.+/_-])(?:1[ .-])?(?:\([2-9]\d{2}\) ?|[2-9]\d{2}[.-])[2-9]\d{2}[ .-]\d{4}(?![\p{L}\p{N}_-]|\.\d)/gu,
];
/** Digits alone are ids, counts and dates, so they are a phone number only after the word. */
const PHONE_AFTER_WORD = /(\b(?:phone|telephone|tel|mobile|cell|cellphone|whatsapp|fax|direct dial)(?:[ _-]?(?:number|no|#))?["'*]{0,3}[ \t]{0,3}(?:[:=]|is)?[ \t]{0,3}["']?)(\(?\d(?:[ .()-]{0,2}\d){6,14})(?![\p{L}\p{N}])/giu;

function hidePeople(text: string): string {
  let out = text;
  if (/@|%40/.test(out)) out = out.replace(EMAIL, (e) => (NOT_A_PERSON.test(e) ? e : logMark("email")));
  if (/\d{4}|\d[ .()-]\d/.test(out)) {
    for (const rule of PHONES) out = out.replace(rule, logMark("phone number"));
    out = out.replace(PHONE_AFTER_WORD, (_, word: string) => `${word}${logMark("phone number")}`);
  }
  return out;
}

// ---------------------------------------------------------------- the event log

/** How the event log shows what it left out: `[email hidden]`. */
const logMark = (kind: string) => `[${kind.replace(/^an? /, "")} hidden]`;
const inLog: Mark = (kind) => logMark(kind);

/** Keys, passwords and private webhook addresses out of a text. For what a person may read back: their own names and addresses stay. */
export function hideCredentials(text: string): string {
  return hideFound(hideWebhooks(text, "", inLog), "", inLog);
}

/** The same, and emails and phone numbers too: for anything an agent said or Clay answered. */
export function hidePrivate(text: string): string {
  return hidePeople(hideCredentials(text));
}

/** One value a name, id, mode, number, date or file is written as. Lists of them too: `wfts_1,wfts_2`. */
const PLAIN_VALUE = /^[A-Za-z0-9_][\w.:/@+-]{0,199}(?:, ?[\w][\w.:/@+-]{0,199}){0,400}$/;
/** What these flags take is the content of a row, a message or a request. A file's name stays; what is in it was never here. */
const CONTENT_FLAG = /^--(?:inputs?|rows|filter|query|search|preset|output-schema|workflow-input-bindings|headers?|body|data|params?|variables|prompt|message|content|text|value|values|code|formula|criteria|settings|config)$/;
const FILE_NAME = /^(?:-|[\w.-]{0,200}(?:\/[\w.-]{1,200}){0,12}\.(?:json|jsonl|csv|tsv|txt|md|ts|js|py|sql|ya?ml|xml|html))$/;
/** Row ids: Verify's receipts are matched on them. A name, a domain or an email isn't one. */
const ID_LIST = /^(?=[\w-]*[\d_])[\w-]{1,90}(?:, ?(?=[\w-]*[\d_])[\w-]{1,90}){0,400}$/;
/** Free text a stage writes to name or describe something. */
const PROSE_FLAG = /^--(?:name|description|notes?|intent|reason|comment|label|title)$/;

/** `-pPASSWORD` is a value too. */
const FLAG = /^(?:--[A-Za-z][\w-]{0,60}|-[A-Za-z0-9]{1,4})$/;

function hideValue(flag: string | null, value: string): string {
  if (!value || isWholeMark(value)) return value;
  const kind = flag ? flag.slice(2) : "text";
  if (flag && credentialName(flag.slice(2))) return logMark(kind);
  if (flag && CONTENT_FLAG.test(flag)) {
    return (flag === "--rows" && ID_LIST.test(value)) || FILE_NAME.test(value) ? hidePrivate(value) : logMark(kind);
  }
  if (flag && PROSE_FLAG.test(flag)) return hidePrivate(value);
  if (/^\s*[[{]/.test(value)) return logMark(kind);
  if (flag && !PLAIN_VALUE.test(value)) return logMark(kind);
  return hidePrivate(value);
}

const isWholeMark = (value: string) => /^\[[^\][\n]{1,80}\]$/.test(value) && (LOG_MARK.test(value) || value === "[test rows]");

/**
 * A Clay command as the ledger and the event log keep it: the command, its ids, flags, modes and file names. Inputs,
 * filters, queries, headers and rows are named and left out. The checks that read the ledger back (a node's read-back,
 * the rows a held test names, `--mode full`) look only at what stays.
 */
export function hideArgs(args: readonly string[]): string[] {
  return args.map((arg, i) => {
    const joined = /^(--[A-Za-z][\w-]*)=([\s\S]*)$/.exec(arg);
    if (joined) return `${joined[1]}=${hideValue(joined[1]!, joined[2]!)}`;
    if (FLAG.test(arg) || arg === "-" || arg === "--") return arg;
    const prior = args[i - 1];
    return hideValue(prior && /^--[A-Za-z][\w-]*$/.test(prior) ? prior : null, arg);
  });
}

/** Each value hideArgs leaves out, with its flag: `["--filter", "{…}"]`. */
export function hiddenArgs(args: readonly string[]): Array<[name: string, value: string]> {
  return hideArgs(args).flatMap((kept, i): Array<[string, string]> => {
    const arg = args[i]!;
    if (kept === arg) return [];
    const flag = /^(--[A-Za-z][\w-]*)=/.exec(arg)?.[1];
    return [[flag ?? (FLAG.test(args[i - 1] ?? "") ? args[i - 1]! : "text"), flag ? arg.slice(flag.length + 1) : arg]];
  });
}

/** What was hidden, by its size: enough to see that a file was written empty. */
const sized = (what: string, value: unknown) => `[${(typeof value === "string" ? value : (JSON.stringify(value) ?? "")).length} characters of ${what} hidden]`;
const isSized = (value: unknown) => typeof value === "string" && /^\[\d+ characters of [\w -]{1,60} hidden\]$/.test(value);

/** Words and operators of a shell command. An unclosed quote takes the rest. */
const SHELL = /(?:(\|\||&&|[|;&\n]|\d?>{1,2}&?\d?|<)|((?:"(?:[^"\\]|\\[\s\S])*(?:"|$)|'[^']*(?:'|$)|\\[\s\S]|[^\s|;&<>"'\\])+))/g;
const unquoted = (word: string) => word.replace(/"((?:[^"\\]|\\[\s\S])*)(?:"|$)|'([^']*)(?:'|$)|\\([\s\S])/g, (_, d?: string, s?: string, e?: string) => (d !== undefined ? d.replace(/\\(["\\$`])/g, "$1") : (s ?? e ?? "")));
const inShell = (word: string) => (/^[\w@%+=:,./\-[\]]*$/.test(word) && word ? word : `'${word.replaceAll("'", "'\\''")}'`);

/** A shell command an agent ran: each program with its flags and file names, and a `gw clay` call as the ledger keeps it. */
export function hideCommand(command: string): string {
  const [head = "", here] = command.split(/<<-?\s*(?:["'\\]?[A-Za-z_]|\[text hidden\])/, 2);
  const lines: string[][] = [[]];
  const out: string[] = [];
  const flush = () => {
    const words = lines.pop()!;
    lines.push([]);
    if (words.length) out.push(hideSimple(words));
  };
  for (const m of head.matchAll(SHELL)) {
    if (m[1] !== undefined) {
      flush();
      // A line's end is a `;`, unless an operator is there already.
      if (m[1] !== "\n") out.push(m[1]);
      else if (out.length && !/^[|;&]+$/.test(out.at(-1)!)) out.push(";");
    } else lines.at(-1)!.push(unquoted(m[2]!));
  }
  flush();
  return `${out.join(" ")}${here === undefined ? "" : " << [text hidden]"}`;
}

/** A file, a folder, a jq path or a plain address. A segment that was generated may be a key, so then it isn't shown. */
const isPath = (word: string) => /[./]/.test(word) && PLAIN_VALUE.test(word.replace(/^[~./]{1,20}/, "") || "x") && !word.split(/[/.:@]/).some((s) => looksGenerated(s) && !UUID.test(s));

function hideSimple(words: string[]): string {
  const at = words.findIndex((w) => !/^[A-Za-z_]\w*=/.test(w));
  const set = words.slice(0, at < 0 ? words.length : at).map((w) => (isWholeMark(w.slice(w.indexOf("=") + 1)) ? w : `${w.slice(0, w.indexOf("="))}=[value hidden]`));
  const rest = at < 0 ? [] : words.slice(at);
  const clay = /(?:^|\/)gw$/.test(rest[0] ?? "") && /^clay(?:-read)?$/.test(rest[1] ?? "") ? 2 : /(?:^|\/)clay$/.test(rest[0] ?? "") ? 1 : 0;
  const shown = clay
    ? [...rest.slice(0, clay), ...hideArgs(rest.slice(clay))]
    : rest.map((w, i) => {
        if (isWholeMark(w) || FLAG.test(w) || /^\d{1,6}$/.test(w)) return w;
        // The program, a subcommand of plain letters, and paths. Any other word may be what was echoed, searched or sent.
        if (i === 0 || (i < 3 && /^[a-z][a-z-]{0,30}$/.test(w)) || isPath(w)) return hidePrivate(w);
        return "[text hidden]";
      });
  return [...set, ...shown].map(inShell).join(" ");
}

/** The parts of a tool call that say where and how much, for Claude Code's own tools and any other harness's. */
const WHERE = new Set(["file_path", "path", "notebook_path", "glob", "type", "output_mode", "offset", "limit", "head_limit", "timeout", "replace_all", "multiline", "run_in_background", "pages", "-n", "-i", "-A", "-B", "-C"]);
const SAID = new Set(["description", "pattern", "subject"]);

/** What a tool was asked to do, without what it was given to write. */
export function hideToolInput(input: unknown): unknown {
  if (typeof input === "string") return isSized(input) ? input : sized("input", input);
  if (!input || typeof input !== "object" || Array.isArray(input)) return input === undefined || input === null ? input : sized("input", input);
  return Object.fromEntries(
    Object.entries(input).map(([key, value]) => {
      if (value === null || typeof value === "boolean" || (typeof value === "number" && WHERE.has(key))) return [key, value];
      if (typeof value === "string" && (WHERE.has(key) || SAID.has(key))) return [key, hidePrivate(value)];
      if (typeof value === "string" && key === "command") return [key, hideCommand(value)];
      return [key, isSized(value) ? value : sized(key.replace(/[^\w -]/g, "").slice(0, 40) || "input", value)];
    }),
  );
}

/** Every string in a value through `hide`; keys, numbers and ids are as they were. */
export function eachString(value: unknown, hide: (text: string) => string): unknown {
  if (typeof value === "string") return hide(value);
  if (Array.isArray(value)) return value.map((v) => eachString(v, hide));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, eachString(v, hide)]));
  return value;
}

const each = (data: Record<string, unknown>, hide: (key: string, value: unknown) => unknown) => Object.fromEntries(Object.entries(data).map(([k, v]) => [k, hide(k, v)]));

/** Agent text is cut at this length before it reaches the log (headless.ts), which can leave half of a key. */
const CUT = 2000;

/**
 * An event's data as events.jsonl keeps it. A person's own words (an idea, a gate comment, an answer) keep the names
 * and addresses they gave: gw refused any secret in them before they got here, and the engine reads them back.
 */
export function hideEvent(type: string, data: Record<string, unknown>): Record<string, unknown> {
  switch (type) {
    case "agent.text":
      return each(data, (key, v) => eachString(key === "text" && typeof v === "string" && v.length >= CUT ? v.replace(/\S{1,400}$/, "…") : v, hidePrivate));
    case "agent.tool":
      return each(data, (key, v) => (key === "input" ? hideToolInput(v) : eachString(v, hidePrivate)));
    case "clay.call":
      return each(data, (key, v) => (key === "args" && Array.isArray(v) ? hideArgs(v.map(String)) : eachString(v, hidePrivate)));
    case "play.created":
    case "question.answered":
    case "gate.decided":
    case "gate.reopened":
      return data;
    case "note":
      if (data.readingCorrected !== undefined) return data;
      // `gw retry` puts the stopped play's own message back, and state.json keeps that the same way.
      if (data.stopped !== undefined) return eachString(data, hideCredentials) as Record<string, unknown>;
  }
  return eachString(data, hidePrivate) as Record<string, unknown>;
}

// ---------------------------------------------------------------- what Clay answers

/** camelCase, kebab-case and `headers|X-Api-Key`, as words. */
const wordsOf = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

const SECRET_WORDS = new Set(["password", "passwd", "passphrase", "passcode", "pwd", "secret", "secrets", "token", "apikey", "authorization", "auth", "cookie", "credential", "credentials", "bearer", "jwt", "apitoken", "accesstoken", "authtoken", "clientsecret", "secretkey", "accesskey", "privatekey"]);
const SECRET_KEYS = new Set(["api", "access", "secret", "private", "auth", "subscription", "signing", "encryption", "license", "account", "shared", "master", "service", "client", "app", "application", "functions", "rapidapi", "admin", "user", "integration", "webhook", "security", "storage"]);
/** `nextPageToken` and the like say where a list goes on. */
const PLACE_TOKENS = new Set(["page", "next", "previous", "prev", "continuation", "cursor", "sync", "pagination", "start", "resume", "max", "min", "count", "csrf"]);
/** Keys that name a thing in Clay or the client's data. */
const NAMING_KEYS = new Set(["action", "field", "foreign", "primary", "sort", "group", "cache", "idempotency", "external", "lookup", "dedupe", "unique", "public", "partition", "object", "record", "column", "node", "item", "entity", "requirement", "issue", "project", "key"]);

/** Whether a field, header or parameter called this holds a credential, whatever its value looks like. */
export function credentialName(name: string): boolean {
  if (name.length > 80) return false;
  const words = wordsOf(name.split("|").at(-1)!);
  const last = words.at(-1);
  const prior = words.at(-2);
  if (!last || words.length > 6) return false;
  if (last === "key") return prior !== undefined && SECRET_KEYS.has(prior);
  if (last === "token") return prior === undefined || !PLACE_TOKENS.has(prior);
  return SECRET_WORDS.has(last);
}

/** `key`, `code`, `sig`: a credential only when the value was generated. */
function maybeCredential(name: string): boolean {
  const words = wordsOf(name.split("|").at(-1)!);
  const last = words.at(-1);
  if (last === undefined || words.length > 6) return false;
  return last === "key" ? !NAMING_KEYS.has(words.at(-2) ?? "") : ["code", "sig", "signature", "hash", "session", "sid", "pass", "sessionid"].includes(last);
}

const readsGenerated = (value: string) => !CLAY_ID.test(value) && !/^0x[0-9a-f]+$/i.test(value) && (looksGenerated(value, 12) || UUID.test(value));

/** Headers that say what is sent, not who sends it. Any other header's value is hidden: a private name can hold a key too. */
const OPEN_HEADER = /^(?:accept(?:-.*)?|content-(?:type|length|encoding|language|disposition)|user-agent|cache-control|host|origin|referer|connection|prefer|date|if-.*|.*-version|.*-id|x-request-.*|.*idempotency-key|x-clay-.*)$/i;
const HEADER_WORD = new Set(["headers", "header"]);
const isHeaders = (name: string | undefined) => name !== undefined && HEADER_WORD.has(wordsOf(name).at(-1) ?? "");

/** Words that describe a credential's field instead of filling it. */
const TYPE_WORD = /^(?:string|text|number|integer|boolean|object|array|null|none|undefined|true|false|yes|no|required|optional|header|headers|query|body|basic|bearer|token|oauth2?|api[_-]?key|jwt|static|reference|skip|item|map|coalesce|default|disabled|enabled|connected|<[^<>]{1,60}>|\*{3,}|•{3,}|x{4,}|your[_ -].{1,40}|\.{3})$/i;

/** Nothing but references to other fields, the scheme before them and the punctuation that joins them. */
function onlyRefers(value: string): boolean {
  const rest = value
    .replace(/\{\{[^{}]{0,400}\}\}|\$\{[^{}]{0,400}\}/g, "")
    .replace(MARKER, "")
    .replace(/(?<![A-Za-z0-9_])(?:process\.env|os\.environ|env|inputs?|row|record|item|settings|config|secrets|credentials|context|steps?|params?|args|data)(?:\.[A-Za-z_$][\w$]{0,60}|\[\\*["'][^"'\\\]]{1,80}\\*["']\]|\.get\(\\*["'][^"'\\)]{1,80}\\*["']\)){1,6}/g, "")
    .replace(/\b(?:bearer|basic|token|apikey|api-key|key|zoho-oauthtoken)\b/gi, "");
  return !/[\p{L}\p{N}]/u.test(rest) || /^\$[.[]/.test(value.trim());
}

/** What a value in a credential's place becomes; the value itself when it only refers to one, or says what kind it is. */
function hideLeaf(value: string, kind: string, place: string): string {
  const bare = value.trim().replace(/^\\*["']|\\*["']$/g, "");
  if (bare.length < 3 || TYPE_WORD.test(bare) || onlyRefers(value)) return value;
  // A formula writes a string in quotes, and stays a formula when they do.
  const quote = /^\s*(["'])[\s\S]*\1\s*$/.exec(value)?.[1] ?? "";
  return `${quote}${marker(kind, place)}${quote}`;
}

const kindOf = (name: string) => {
  const last = wordsOf(name.split("|").at(-1)!).at(-1) ?? "";
  if (/^(?:pass|pwd)/.test(last)) return "a password";
  if (last === "authorization" || last === "auth" || last === "bearer") return "a sign-in";
  if (last.includes("cookie")) return "a cookie";
  if (last.includes("token") || last === "jwt") return "a token";
  if (last.includes("secret") || last.startsWith("credential")) return "a secret";
  return "an API key";
};

/** `name: "value"`, in JSON, a formula, code or a pasted snippet, with its quotes escaped any number of times. */
const QUOTED_PAIR = /(?<![A-Za-z0-9_-])([A-Za-z][\w|-]{1,63})(\\{0,8}["'`]?\]?\s{0,8}(?::=|=>|[:=,])\s{0,8}(?:[rbf]{1,2}(?=["']))?)(\\{0,8}["'`])((?:(?!\3)[^\n]){3,4000}?)\3/g;
/** `Authorization: Bearer …` and `X-Api-Key: …` with no quotes: a curl header, a prompt. */
const BARE_PAIR = /(?<![A-Za-z0-9_-])([A-Za-z][\w-]{1,63})([ \t]{0,3}[:=][ \t]{0,3})((?:(?:bearer|basic|token)[ \t]{1,3})?)([^\s"'`,;&|\\{}()[\]<>]{8,2000})/gi;
/** `"Bearer " + "…"`: the scheme and the key as two strings. */
const JOINED = /(\\{0,8}["'`](?:bearer|basic|token|apikey|api-key|key)[ =:]{0,3}\\{0,8}["'`]\s{0,8}\+\s{0,8})(\\{0,8}["'`])((?:(?!\2)[^\n]){3,4000}?)\2/gi;
/** `btoa("user:password")`. */
const ENCODED_LOGIN = /((?:btoa|b64encode|b64|base64|Buffer\.from)\(\s{0,4}b?\\{0,8}["'`])([^"'`\\\n]{1,200}:[^"'`\\\n]{1,400})(?=\\{0,8}["'`])/gi;
const PARAM = /([?&;]|\\u0026|&amp;)([A-Za-z][\w.\-[\]]{0,60})=([^&\s"'`<>\\;#]{1,4000})/g;
/** `https://token@host`: a login with no password. */
const URL_USER = /(:\/\/)([^\s/?#:@"'`{}[\]]{8,400})(?=@[A-Za-z0-9])/g;
const TAG = /(<([A-Za-z][\w.:-]{1,63})(?:\s[^<>]{0,400})?>)([^<>]{3,4000})(?=<\/\2>)/g;

/** Credentials out of a string from Clay: a formula, code, a URL, a prompt, a body. Nothing else in it changes. */
function hideInString(text: string, place: string): string {
  if (text.length < 8) return text;
  const trimmed = text.trimStart();
  if (trimmed[0] === "{" || trimmed[0] === "[") {
    try {
      const inner = JSON.parse(text) as unknown;
      if (inner && typeof inner === "object") {
        const safe = hideIn(inner, place, undefined);
        return safe === inner ? text : JSON.stringify(safe);
      }
    } catch {
      // Not JSON by itself: a formula or a template. The rules below read it as text.
    }
  }
  const at = (name: string) => [place, name].filter(Boolean).join(" ");
  let out = hideWebhooks(text, place, marker);
  if (/[:=,]/.test(out) && /["'`]/.test(out)) {
    out = out.replace(QUOTED_PAIR, (all, name: string, link: string, quote: string, value: string) => {
      const sure = credentialName(name);
      // A comma joins a name and its value only in a call, `set("X-Api-Key", "…")`, where the name was quoted.
      if ((!sure && !(maybeCredential(name) && readsGenerated(value))) || (link.includes(",") && !/["'`]/.test(link))) return all;
      const safe = hideLeaf(value, kindOf(name), at(name));
      return safe === value ? all : `${name}${link}${quote}${safe}${quote}`;
    });
    out = out.replace(JOINED, (all, scheme: string, quote: string, value: string) => (onlyRefers(value) ? all : `${scheme}${quote}${marker("a sign-in", place)}${quote}`));
    out = out.replace(ENCODED_LOGIN, (all, call: string, login: string) => (onlyRefers(login) ? all : `${call}${marker("a password", place)}`));
  }
  if (out.includes("=")) {
    out = out.replace(PARAM, (all, sep: string, name: string, value: string) => {
      const sure = credentialName(name);
      const refers = onlyRefers(value) || value.startsWith("{{") || value.startsWith("$") || value.startsWith(`[${HIDDEN_MARK}:`);
      return refers || !(sure || (maybeCredential(name) && readsGenerated(value))) ? all : `${sep}${name}=${marker(kindOf(name), at(`query ${name}`))}`;
    });
  }
  if (/[:=]/.test(out)) {
    out = out.replace(BARE_PAIR, (all, name: string, link: string, scheme: string, value: string) => {
      if (!credentialName(name) || onlyRefers(value) || !(scheme ? value.length >= 8 : readsGenerated(value))) return all;
      return `${name}${link}${scheme}${marker(kindOf(name), at(name))}`;
    });
  }
  if (out.includes("@")) out = out.replace(URL_USER, (_, start: string) => `${start}${marker("a sign-in", at("in a URL"))}`);
  if (out.includes("</")) out = out.replace(TAG, (all, open: string, name: string, value: string) => (credentialName(name) ? `${open}${hideLeaf(value, kindOf(name), at(name))}` : all));
  return hideFound(out, place, marker);
}

/** Keys that describe the value beside them, in a schema, a mapping or a field's settings. */
const ABOUT = new Set(["type", "description", "title", "name", "key", "label", "id", "path", "sourcepath", "sourcenodeid", "sourcetype", "nodeid", "fieldid", "format", "required", "placeholder", "mode", "kind", "status", "displayname", "header", "headername", "param", "parameter", "field", "datatype", "createdat", "updatedat", "appaccountid", "authaccountid", "accountid", "helptext", "tooltip", "$ref"]);
const isAbout = (key: string) => ABOUT.has(key.toLowerCase()) || /(?:[a-z]Id|_id|Ids|_ids)$/.test(key);
/** What an entry in a list of headers, parameters or inputs calls itself. */
const NAMED_BY = ["name", "key", "header", "headerName", "param", "parameter", "field", "label"];
/** Links Clay makes for the person who asked, which expire. */
const DOWNLOAD = /^(?:download|export|signed|presigned)_?url$/i;

/** The credential whose place this is: an entry named for one, and what is under it. */
interface Held { kind: string; place: string }

function hideIn(value: unknown, place: string, held: Held | undefined, inHeaders = false): unknown {
  if (typeof value === "string") {
    if (!held) return hideInString(value, place);
    const inner = hideInString(value, held.place);
    return inner === value ? hideLeaf(value, held.kind, held.place) : onlyRefers(inner) ? inner : marker(held.kind, held.place);
  }
  if (typeof value === "number") return held && Math.abs(value) >= 1000 ? marker(held.kind, held.place) : value;
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) return keep(value, value.map((v) => hideIn(v, place, held, inHeaders)));
  const entries = Object.entries(value);
  const called = NAMED_BY.map((k) => (value as Record<string, unknown>)[k]).find((v): v is string => typeof v === "string" && v.length > 0);
  const named = called === undefined ? undefined : heldBy(called, place, inHeaders);
  const headersHere = inHeaders || isHeaders(called);
  const out = entries.map(([key, v]): [string, unknown] => {
    if (isAbout(key) || DOWNLOAD.test(key)) {
      // What describes a credential says nothing of it, but a description can hold a pasted one.
      return [key, typeof v === "string" ? (DOWNLOAD.test(key) ? v : hideInString(v, at(place, key))) : hideIn(v, at(place, key), undefined)];
    }
    if (/webhook_?(?:url|address)$/i.test(key) && typeof v === "string") return [key, hideAddress(v, at(place, key))];
    const own = heldBy(key, place, inHeaders);
    if (own) return [key, hideIn(v, own.place, own)];
    if (maybeCredential(key) && typeof v === "string" && !/^actionKey$/i.test(key) && readsGenerated(v)) return [key, hideLeaf(v, "an API key", at(place, key))];
    return [key, hideIn(v, at(place, key), named ?? held, isHeaders(key) || headersHere)];
  });
  return keep(value, out.some(([, v], i) => v !== entries[i]![1]) ? Object.fromEntries(out) : value);
}

const at = (place: string, key: string) => (/^\d+$/.test(key) ? place : [...place.split(".").filter(Boolean), key].slice(-4).join("."));

function heldBy(name: string, place: string, inHeaders: boolean): Held | undefined {
  const own = name.split("|").at(-1)!;
  const header = inHeaders || isHeaders(name.includes("|") ? name.split("|").at(-2) : undefined);
  if (credentialName(name)) return { kind: kindOf(name), place: header ? `header ${own}` : at(place, own) };
  return header && !isAbout(own) && !["entries", "value", "static", "candidates", "expression"].includes(own) && !OPEN_HEADER.test(own) ? { kind: "a header value", place: `header ${own}` } : undefined;
}

/** The same array when nothing in it changed, so an answer with nothing to hide is passed on as Clay wrote it. */
const keep = <T>(was: T, now: unknown): T | unknown => (Array.isArray(was) && Array.isArray(now) && was.every((v, i) => v === now[i]) ? was : now);

/** A webhook's whole address but its host. */
function hideAddress(value: string, place: string): string {
  if (onlyRefers(value) || holdsMarker(value)) return value;
  const host = /^\s*["']?(https?:\/\/[^/\s"'?#@]{1,200}\/)[^\s"']/i.exec(value)?.[1];
  return host ? `${host}${marker("a private webhook address", place)}` : hideInString(value, place);
}

/** A value from Clay without the credentials people typed into it. The same object when it holds none. */
export function hideClay<T>(value: T): T {
  return hideIn(value, "", undefined) as T;
}

/** The text of a Clay answer, or of a layout Clay gives as text. */
export const hideClayText = (text: string): string => hideInString(text, "");

/** What state.json says about a play: its own words, the person's idea included, without any key an error repeated. */
export function hideInState<T extends { statusMessage?: string; attention?: string; attempts: Array<{ errors?: string[] }> }>(state: T): T {
  const said = (text: string | undefined) => (text === undefined ? {} : { text: hideCredentials(text) });
  const message = said(state.statusMessage).text;
  const attention = said(state.attention).text;
  return {
    ...state,
    ...(message === undefined ? {} : { statusMessage: message }),
    ...(attention === undefined ? {} : { attention }),
    attempts: state.attempts.map((a) => (a.errors?.length ? { ...a, errors: a.errors.map(hideCredentials) } : a)),
  };
}

export const WITHHELD = "output_withheld";

/**
 * What a `gw clay` command prints. JSON is passed on as Clay wrote it unless something in it had to be hidden. An answer
 * that isn't JSON can't be checked, so it is withheld; `text` is for help, which Clay writes as text and which holds
 * nothing of a client's. A read whose answer is withheld fails; a write keeps Clay's exit code, because it was done.
 */
export function hideClayAnswer(r: { exitCode: number; stdout: string; stderr: string }, o: { text?: boolean; read?: boolean } = {}): { exitCode: number; stdout: string; stderr: string } {
  if (o.text) return { exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
  const stderr = hideErrors(r.stderr);
  if (!r.stdout.trim()) return { exitCode: r.exitCode, stdout: r.stdout, stderr };
  const stdout = hideJson(r.stdout);
  if (stdout === null) {
    const said = JSON.stringify({ error: { code: WITHHELD, message: "Clay's answer isn't JSON, so Greenware can't check it for keys and withheld it", details: { retryable: false, clayExitCode: r.exitCode, hint: o.read ? "read it another way (another command, or a smaller page), or note in your artifact that it couldn't be read" : "Clay already ran this command: read the result back instead of running it again" } } });
    return { exitCode: o.read && r.exitCode === 0 ? 1 : r.exitCode, stdout: "", stderr: `${stderr}${stderr && !stderr.endsWith("\n") ? "\n" : ""}${said}\n` };
  }
  if (stdout === r.stdout) return { exitCode: r.exitCode, stdout, stderr };
  const note = `Note: values shown as [${HIDDEN_MARK}: …] are credentials that work in Clay. Leave those settings out of any update: a write that holds one is refused, and an update changes only what you send.\n`;
  return { exitCode: r.exitCode, stdout, stderr: `${stderr}${stderr && !stderr.endsWith("\n") ? "\n" : ""}${note}` };
}

/** One JSON value, or one a line. Null when it is neither. */
function hideJson(text: string): string | null {
  const one = (t: string): string | null => {
    let value: unknown;
    try {
      value = JSON.parse(t);
    } catch {
      return null;
    }
    const safe = hideClay(value);
    return safe === value ? t : `${JSON.stringify(safe, null, /^\s*[[{]\s*\n/.test(t) ? 2 : undefined)}${/\s*$/.exec(t)![0]}`;
  };
  const whole = one(text);
  if (whole !== null) return whole;
  const lines = text.split("\n").map((l) => (l.trim() ? one(l) : l));
  return lines.includes(null) ? null : lines.join("\n");
}

/** Clay's errors repeat what was sent. A line that isn't JSON is a warning a person or a stage needs, so it is read as text. */
function hideErrors(stderr: string): string {
  if (!stderr.trim()) return stderr;
  return hideJson(stderr) ?? stderr.split("\n").map((l) => (l.trim() ? (hideJson(l) ?? hideInString(l, "")) : l)).join("\n");
}
