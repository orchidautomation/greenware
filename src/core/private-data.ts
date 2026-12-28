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
import { CLAY_ID, findSecrets, looksGenerated, plain, SALESFORCE_ID, strength, UUID } from "./secrets.ts";

// ---------------------------------------------------------------- the marker

/**
 * In every marker gw writes, whatever it hid and wherever it stands, so the check on what goes to Clay knows them all.
 * No character of it changes in a URL, in JSON or in a formula, so a copied one is always found.
 */
export const HIDDEN_MARK = "hidden-by-greenware";
const MARKER = new RegExp(`\\[${HIDDEN_MARK}: [^\\]\\n]{0,160}\\]`, "g");

/** `[hidden-by-greenware: an API key, header X-Api-Key]`. A name from Clay can't end the marker or break the string it stands in. */
export function marker(kind: string, place = ""): string {
  const at = place.replace(/[^\p{L}\p{N} _.:/-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 80);
  return `[${HIDDEN_MARK}: ${kind}${at ? `, ${at}` : ""}]`;
}

/** Whether text holds a marker, also when it was escaped as JSON or for a URL on the way. */
export function holdsMarker(text: string, kind = ""): boolean {
  const mark = `${HIDDEN_MARK}${kind && `: ${kind}`}`.toLowerCase();
  if (text.toLowerCase().includes(mark)) return true;
  if (!/\\u00|%[0-9a-f]{2}/i.test(text)) return false;
  const bare = text
    .replace(/\\+u00([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)))
    .replace(/%([2-7][0-9a-f])/gi, (_, h: string) => String.fromCharCode(Number.parseInt(h, 16)));
  return bare.toLowerCase().includes(mark);
}

/** What was hidden for how it looks alone: a key, or an id under a name that doesn't say so. */
export const GENERATED_VALUE = "a generated value";

/** The argument of a Clay command that would write a marker into Clay, itself or in the file it names. Null when none does. */
export function hiddenInWrite(args: readonly string[], cwd: string, kind = ""): string | null {
  for (const arg of args) {
    const flag = /^(--[a-z][a-z-]*)=/.exec(arg)?.[1];
    const value = flag ? arg.slice(flag.length + 1) : arg;
    if (holdsMarker(value, kind)) return flag ?? before(args, arg);
    if (!value || value.length > 4_000 || /^[[{-]/.test(value.trim())) continue;
    const path = resolve(cwd, value.trim());
    try {
      if (existsSync(path) && statSync(path).isFile() && holdsMarker(readFileSync(path, "utf8"), kind)) return value;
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
  /(script\.google\.com\/)(?:a\/[\w.-]{1,100}\/)?(?:a\/)?macros\/(?:[\w.-]{1,100}\/)?s\/[^\s"'`<>\\)\]}]{1,2000}/gi,
  /(api\.clay\.com\/v\d\/sources\/webhook\/)[^\s"'`<>\\)\]}]{1,2000}/gi,
  // Any other host: a path that says webhook, then a generated segment. A docs page about webhooks has none.
  new RegExp(`(https?:\\/\\/[a-z0-9.:-]{1,200}\\/(?:[A-Za-z0-9._~-]{1,60}\\/){0,5}(?:web)?hooks?(?:[-_](?:test|catch))?\\/)(?:[a-z0-9._~-]{1,60}\\/){0,3}(?:${GENERATED})${REST}`, "gi"),
];

type Mark = (kind: string, place: string) => string;

function hideWebhooks(text: string, place: string, mark: Mark): string {
  if (!/hook|logic\.azure|chat\.googleapis|telegram|script\.google/i.test(text)) return text;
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

const isMarked = (text: string) => text.includes(HIDDEN_MARK) || /^\[[^\]]{0,60}$/.test(text);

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
/** Digits alone are ids, counts and dates, so they are a phone number only after the word, and not in "cell 1000000 rows". */
const PHONE_AFTER_WORD = /(\b(?:phone|telephone|tel|mobile|cell|cellphone|whatsapp|fax|direct dial)(?:[ _-]?(?:number|no|#))?["'*]{0,3}[ \t]{0,3}(?:[:=]|is)?[ \t]{0,3}["']?)(\(?\d(?:[ .()-]{0,2}\d){6,14})(?![\p{L}\p{N}])/giu;

/** Emails and phone numbers out of a text. */
export const hidePeople = (text: string): string => hidePeopleAs(text, logMark);

/** The same, with `mark` saying what stands for each value: for a record in which two people must not read as one. */
export function hidePeopleAs(text: string, mark: (kind: "email" | "phone number", value: string) => string): string {
  let out = text;
  if (/@|%40/.test(out)) out = out.replace(EMAIL, (e) => (NOT_A_PERSON.test(e) ? e : mark("email", e)));
  if (/\d{4}|\d[ .()-]\d/.test(out)) {
    for (const rule of PHONES) out = out.replace(rule, (n) => mark("phone number", n));
    out = out.replace(PHONE_AFTER_WORD, (all, word: string, number: string, at: number, text: string) =>
      /^\d{4}-\d{1,2}-\d{1,2}/.test(number) || (/^\d{1,9}$/.test(number) && !/[:=]["'\s]*$|\bis\s+$/i.test(word)) || /^[ \t]{1,3}(?:rows?|records?|people|companies|contacts|credits|cells|leads|accounts|times)\b/i.test(text.slice(at + all.length)) ? all : `${word}${mark("phone number", number)}`,
    );
  }
  return out;
}

// ---------------------------------------------------------------- the event log

/** The event log says what it left out without a place: `[hidden-by-greenware: email]`. */
const logMark = (kind: string) => marker(kind.replace(/^an? /, ""));
const inLog: Mark = (kind) => logMark(kind);

/** Keys, passwords and private webhook addresses out of a text. For what a person may read back: their own names and addresses stay. */
export function hideCredentials(text: string): string {
  return hideFound(hideWebhooks(text, "", inLog), "", inLog);
}

/** The same for a file a stage or a person wrote, and what an agent said: a generated value too, but for a file's or a commit's hash. */
export function hideKeys(text: string): string {
  return hideCredentials(hideGenerated(text, "", inLog, true));
}

/** The same as `hideCredentials`, and emails and phone numbers too: for anything an agent said or Clay answered. */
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

const isWholeMark = (value: string) => value === "[test rows]" || (value.startsWith(`[${HIDDEN_MARK}: `) && value.indexOf("]") === value.length - 1);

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
const sized = (what: string, value: unknown) => marker(`${(typeof value === "string" ? value : (JSON.stringify(value) ?? "")).length} characters of ${what}`);
const isSized = (value: unknown) => typeof value === "string" && isWholeMark(value);

/** Words and operators of a shell command. An unclosed quote takes the rest. */
const SHELL = /(?:(\|\||&&|[|;&\n]|\d?>{1,2}&?\d?|<)|((?:"(?:[^"\\]|\\[\s\S])*(?:"|$)|'[^']*(?:'|$)|\\[\s\S]|[^\s|;&<>"'\\])+))/g;
const unquoted = (word: string) => word.replace(/"((?:[^"\\]|\\[\s\S])*)(?:"|$)|'([^']*)(?:'|$)|\\([\s\S])/g, (_, d?: string, s?: string, e?: string) => (d !== undefined ? d.replace(/\\(["\\$`])/g, "$1") : (s ?? e ?? "")));
const inShell = (word: string) => (/^[\w@%+=:,./\-[\]]*$/.test(word) && word ? word : `'${word.replaceAll("'", "'\\''")}'`);

/** A shell command an agent ran: each program with its flags and file names, and a `gw clay` call as the ledger keeps it. */
export function hideCommand(command: string): string {
  const [head = "", here] = command.split(/<<-?\s*(?:["'\\]?[A-Za-z_]|\[hidden-by-greenware: text\])/, 2);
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
  return `${out.join(" ")}${here === undefined ? "" : ` << ${logMark("text")}`}`;
}

/** A file, a folder, a jq path or a plain address. A segment that was generated may be a key, so then it isn't shown. */
const isPath = (word: string) => /[./]/.test(word) && PLAIN_VALUE.test(word.replace(/^[~./]{1,20}/, "") || "x") && !word.split(/[/.:@]/).some((s) => looksGenerated(s) && !UUID.test(s));

function hideSimple(words: string[]): string {
  const at = words.findIndex((w) => !/^[A-Za-z_]\w*=/.test(w));
  const set = words.slice(0, at < 0 ? words.length : at).map((w) => (isWholeMark(w.slice(w.indexOf("=") + 1)) ? w : `${w.slice(0, w.indexOf("="))}=${logMark("value")}`));
  const rest = at < 0 ? [] : words.slice(at);
  const clay = /(?:^|\/)gw$/.test(rest[0] ?? "") && /^clay(?:-read)?$/.test(rest[1] ?? "") ? 2 : /(?:^|\/)clay$/.test(rest[0] ?? "") ? 1 : 0;
  const shown = clay
    ? [...rest.slice(0, clay), ...hideArgs(rest.slice(clay))]
    : rest.map((w, i) => {
        if (isWholeMark(w) || FLAG.test(w) || /^\d{1,6}$/.test(w)) return w;
        // The program, a subcommand of plain letters, and paths. Any other word may be what was echoed, searched or sent.
        if (i === 0 || (i < 3 && /^[a-z][a-z-]{0,30}$/.test(w)) || isPath(w)) return hidePrivate(w);
        return logMark("text");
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
      return each(data, (key, v) => eachString(key === "text" && typeof v === "string" && v.length >= CUT ? v.replace(/\S{1,400}$/, "…") : v, (text) => hidePeople(hideKeys(text))));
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
const splitWords = (name: string) => name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
/** The same few field names come back on every record of an answer. */
const seenWords = new Map<string, string[]>();
function wordsOf(name: string): string[] {
  let words = seenWords.get(name);
  if (words) return words;
  words = splitWords(name);
  if (seenWords.size >= 2_000) seenWords.clear();
  if (name.length <= 100) seenWords.set(name, words);
  return words;
}

const SECRET_WORDS = new Set(["password", "passwd", "passphrase", "passcode", "pwd", "secret", "secrets", "token", "apikey", "authorization", "auth", "cookie", "credential", "credentials", "bearer", "jwt", "apitoken", "accesstoken", "authtoken", "clientsecret", "secretkey", "accesskey", "privatekey"]);
const SECRET_KEYS = new Set(["api", "access", "secret", "private", "auth", "subscription", "signing", "encryption", "license", "shared", "master", "functions", "rapidapi", "security"]);
/** `nextPageToken` and the like say where a list goes on. */
const PLACE_TOKENS = new Set(["page", "next", "previous", "prev", "continuation", "cursor", "sync", "pagination", "start", "resume", "max", "min", "count", "csrf"]);
/** Keys that name a thing in Clay or the client's data. */
const NAMING_KEYS = new Set(["action", "field", "foreign", "primary", "sort", "group", "cache", "idempotency", "external", "lookup", "dedupe", "unique", "public", "partition", "object", "record", "column", "node", "item", "entity", "requirement", "issue", "project", "key"]);
/** `account_key` and `user_key` are a CRM's ids as often as a service's keys, so only a long generated value counts. */
const RECORD_KEYS = new Set(["account", "user", "customer", "company", "contact", "person", "lead", "deal", "client", "row", "member", "order", "tenant", "org", "organization", "team", "campaign", "app", "application"]);

/** Words after a credential's name that say which one or what it is: `api_key_prod`, `apiKeyValue`, `authHeader`, `apiKey1`. */
const WHICH = new Set(["prod", "production", "live", "test", "testing", "sandbox", "staging", "stage", "dev", "development", "demo", "primary", "secondary", "backup", "old", "new", "default", "value", "values", "val", "string", "str", "text", "raw", "plain", "header", "headers"]);
/** The same names written as one word, `openaiapikeylive`, which no other word ends in. */
const ONE_WORD = /(?:apikey|accesskey|secretkey|privatekey|signingkey|encryptionkey|subscriptionkey|authkey|accesstoken|apitoken|authtoken|bearertoken|refreshtoken|sessiontoken|clientsecret|appsecret|webhooksecret|signingsecret|password|passphrase|passcode|authorization)(?:prod|production|live|test|sandbox|staging|dev|value|string|header|text|\d)*$/;

/** A name's own words, without a number at the end or the words that only say which one it is. */
function nameWords(name: string): string[] {
  const words = [...wordsOf(name.split("|").at(-1)!)];
  while (words.length > 1 && (WHICH.has(words.at(-1)!) || /^\d+$/.test(words.at(-1)!))) words.pop();
  const last = words.at(-1);
  if (last !== undefined) words[words.length - 1] = last.replace(/(?<=[a-z]{3})\d+$/, "");
  return words.length > 1 && WHICH.has(words.at(-1)!) ? nameWords(words.join(" ")) : words;
}

/** Services a play signs in to. Beside `key`, `token` or `secret` one of these says whose it is: `Apollo Key`, `hubspotKey`, `key for Serper`. */
const SERVICE = "(?:active ?campaign|adyntel|affinity|ahrefs|air ?table|ai ?ark|algolia|amplitude|anthropic|apify|apollo(?: ?io)?|asana|ashby|attio|auth0|aws|azure|better ?contact|bigquery|bombora|bouncer|box|bright ?data|brevo|browse ?ai|builtwith|calendly|canva|chorus|claude|clay|clear ?bit|click ?up|clodura|close(?: ?crm)?|cognism|cohere|contact ?out|common ?room|crunch ?base|crust ?data|customer ?io|databricks|data ?ma|datagma|deep ?seek|deep ?l|demandbase|dialpad|discord|drop ?contact|dropbox|dub|email ?bison|enrow|exa|explorium|expandi|factors|find ?y ?mail|findymail|firecrawl|firmable|forager|fresh ?works|full ?enrich|g2|gemini|ghl|github|gitlab|gmail|gong|google|greenhouse|groq|happenstance|harmonic|harvest|hey ?reach|hg ?insights|hub ?spot|hugging ?face|hunter(?: ?io)?|icypeas|instantly|intercom|iterable|jina|jira|keyplay|kitt|klaviyo|koala|la ?growth ?machine|leadmagic|lead ?magic|leads ?mask|lem ?list|lever|linear|linked ?in|linkup|loops|lusha|mail ?chimp|mail ?gun|make|mailjet|marketo|mercury|microsoft|million ?verifier|mistral|mixmax|mix ?panel|monday|mongo(?: ?db)?|ms ?teams|n8n|never ?bounce|nimbler|notion|nylas|ocean(?: ?io)?|okta|open ?ai|open ?mart|open ?router|open ?weather|orum|outreach|owler|people ?data ?labs|parallel|pdl|perplexity|phantom ?buster|pinecone|pipedrive|pitchbook|plain|post ?hog|postmark|predict ?leads|prospeo|proxy ?curl|quick ?mail|rapid ?api|reb2b|replicate|reply(?: ?io)?|resend|retool|rocket ?reach|sales ?force|sales ?loft|sales ?nav|scraping ?bee|scraping ?dog|scrape ?in|seamless|segment|semrush|send ?grid|sentry|serp ?api|serper|serpstat|shopify|similar ?web|slack|smart ?lead|smarte|snov(?: ?io)?|snowflake|stripe|store ?leads|supabase|surfe|swan|swarm|tavily|teams|telegram|the ?org|tally|trello|trigify|trellus|twilio|twitter|typeform|unify|un ?bounce|upcell|user ?gems|vercel|vitally|waterfall|web ?flow|wiza|woodpecker|workable|xai|youtube|zapier|zen ?desk|zen ?rows|zero ?bounce|zoho|zoom ?info|zoom)";
/** What is a credential wherever it stands in a name: `API key - HubSpot`, `apiKeyV2`, `Password for portal`. */
const NAMED_CREDENTIAL = /(?:(?<![a-z])api|(?<=[a-z])api) ?(?:keys?|tokens?|secrets?)|(?:client|app|application|consumer|webhook|signing|shared) ?secrets?|(?:access|auth|bearer|refresh|session|private|personal|developer) ?tokens?|(?:secret|private|access|signing|encryption|subscription|auth|master|developer|consumer|service account) ?keys?|password|passwd|passphrase|(?<![a-z])pass ?code|(?<![a-z])pwd(?![a-z])/g;
const SERVICE_KEY = new RegExp(`(?<![a-z])${SERVICE} ?(?:account |app |bot |oauth |user |admin |workspace )?(?:keys?|tokens?|secrets?|pat)(?![a-z])|(?<![a-z])(?:keys?|tokens?|secrets?|pat) (?:(?:for|to|of|from|in|on|by|with|the|our|my) ){1,3}${SERVICE}(?![a-z])|(?<![a-z])(?:keys?|tokens?|secrets?|pat) ${SERVICE}(?= ?(?:v?\\d+|[a-z]{2}|prod|production|live|test|sandbox|staging|dev|old|new|value)?$)`, "g");
/** The word after one, when the name is about the credential and not for its value: `Password reset date`, `API key status`. */
const ABOUT_ONE = /^(?:resets?|date|time|counts?|status|state|expir\w*|valid\w*|ids?|names?|types?|required|needed|missing|changed|updated|created|rotat\w*|polic(?:y|ies)|strength|length|limit|usage|used|age|docs?|page|link|guide|instructions|managers?|management|based|owner|url|error|message|hints?|help|description|label|exists|present|set|(?!sales|ads|ops|aws|teams|loops|emea)[a-z]{3,}[^s\W]s)$/;
/** and before one, when it says whether there is one. */
const WHETHER = /^(?:has|have|is|needs?|requires?|no|without|missing|forgot|forgotten|lost|uses|max|min|count|number|page|next|previous|prev)$/;

/** Whether a name holds a credential's, read in the parts its own marks make: `API key - HubSpot`, `Client secret (Salesforce)`. */
function namesOne(name: string): boolean {
  const parts = name.split(/[()[\]:;,/|–—]|\s-\s/).map((part) => wordsOf(part).join(" ")).filter(Boolean);
  const whole = wordsOf(name).join(" ");
  if (whole.split(" ").length > 12) return false;
  const sure = (text: string, rule: RegExp) =>
    [...text.matchAll(rule)].some((m) => {
      const before = text.slice(0, m.index).trim().split(" ").at(-1)!;
      const after = text.slice(m.index + m[0].length).trim().split(" ")[0]!;
      return !WHETHER.test(before) && !ABOUT_ONE.test(after);
    });
  return parts.some((part) => sure(part, NAMED_CREDENTIAL) || sure(part, SERVICE_KEY)) || (parts.length > 1 && sure(whole, SERVICE_KEY));
}

/** `api` and `apiId`, as MillionVerifier and Datagma call their keys: one only when the value was generated. */
const isApiName = (name: string) => /^api(?: ?id)?$/.test(wordsOf(name.split("|").at(-1)!).join(" "));
/** A name that is a service and nothing more, where a plain UUID may be that service's key: `Lusha`, `Exa`. Smartlead's has a short ending. */
const JUST_A_SERVICE = new RegExp(`^${SERVICE}$`);
const isService = (name: string) => name.length <= 40 && JUST_A_SERVICE.test(wordsOf(name).join(" "));
/** `LinkedIn session` is a login, where `session` alone is a call's id. */
const SERVICE_SESSION = new RegExp(`(?<![a-z])${SERVICE} session$`);

/** `PAT`, a personal access token. `Pat` is a person. */
const isPat = (name: string) => /(?:^|[^A-Za-z])PAT(?:$|[^A-Za-z])/.test(name) || /^pat$/.test(name);

const seenNames = new Map<string, boolean>();
/** Whether a field, header or parameter called this holds a credential, whatever its value looks like. */
export function credentialName(name: string): boolean {
  if (name.length > 80) return false;
  let is = seenNames.get(name);
  if (is === undefined) {
    is = endsAsOne(name) || isPat(name) || (/key|token|secret|pass|pwd|pat/i.test(name) && namesOne(name));
    if (seenNames.size >= 5_000) seenNames.clear();
    seenNames.set(name, is);
  }
  return is;
}

function endsAsOne(name: string): boolean {
  const words = nameWords(name);
  const last = words.at(-1);
  const prior = words.at(-2);
  if (!last || words.length > 6) return false;
  if (last === "key" && prior !== undefined && SECRET_KEYS.has(prior)) return true;
  if (last === "token") return prior === undefined || !PLACE_TOKENS.has(prior);
  return SECRET_WORDS.has(last) || ONE_WORD.test(words.join(""));
}

/** `token` alone is as often a word, a design's or a language model's, so what a schema gives it by default can be read. */
const bareToken = (name: string) => nameWords(name).join(" ") === "token";

/** Before `code`, in a URL: a sign-in's, not a promotion's or a country's. */
const SIGN_IN_CODE = new Set(["auth", "oauth", "authorization", "access", "invite", "functions"]);

/**
 * `key` and `sig`: a credential only when the value was generated. `code`, `session` and `hash` count only as a
 * parameter of a URL: anywhere else they are a node's code, a call, a version.
 */
function maybeCredential(name: string, value: string, inUrl = false): boolean {
  if (/\s/.test(value.trim())) return false;
  const words = wordsOf(name.split("|").at(-1)!);
  const last = words.at(-1);
  const prior = words.at(-2);
  if (last === undefined || words.length > 6) return false;
  if (last === "key") return !NAMING_KEYS.has(prior ?? "") && (RECORD_KEYS.has(prior ?? "") ? !UUID.test(value) && readsGenerated(value, 24) : readsGenerated(value));
  if (last === "sig" || last === "signature" || last === "pass") return readsGenerated(value);
  if (!inUrl) return false;
  return (last === "code" ? prior === undefined || SIGN_IN_CODE.has(prior) : ["hash", "session", "sid", "sessionid", "hmac", "appid"].includes(last)) && readsGenerated(value);
}

/** Not an id of Clay's or of a CRM's. */
const readsGenerated = (value: string, mixed = 12) => !CLAY_ID.test(value) && !SALESFORCE_ID.test(value) && !/^0x[0-9a-f]+$/i.test(value) && (looksGenerated(value, mixed) || UUID.test(value));
/** A short key, where the words beside it say that is what it is: `abc12345`. Not a name, a size or `response2`. */
const readsAsKey = (value: string) => readsGenerated(value) || (strength(value) >= 1 && (value.match(/\d/g)?.length ?? 0) >= 3);

/** Names of ids, places in a list and hashes: what stands there is generated and signs nobody in. */
const ID_NAME = /(?:^| )(?:ids?|uuid|guid|urn|cursor|etag|session|identifier|slug|hash|hashes|sha|sha1|sha256|md5|mac|digest|checksum|fingerprint)$/;
const isIdName = (name: string) => {
  const words = wordsOf(name.split("|").at(-1)!);
  const all = words.join(" ");
  return (ID_NAME.test(all) && !isApiName(name) && !SERVICE_SESSION.test(all)) || (words.at(-1) === "token" && PLACE_TOKENS.has(words.at(-2) ?? ""));
};
/** Clay's ids, wherever they stand in a longer one, a LinkedIn member's and a Google place's. */
const KNOWN_ID = /(?<![A-Za-z0-9])(?:[a-z]{1,8}_0[a-z0-9]{5,30}|AC[ow]AA[\w-]{20,50}|ChIJ[\w-]{20,30}|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})(?![A-Za-z0-9])/gi;
/** Letters and digits mixed as no name, slug or word of code mixes them, by how short the pieces between them are. */
function isRandom(run: string): boolean {
  if (run.length < 16 || !/\d/.test(run) || !/[A-Za-z]/.test(run) || SALESFORCE_ID.test(run)) return false;
  const piece = run.length / run.match(/[A-Z]?[a-z]+|[A-Z]+|\d+/g)!.length;
  if (run.length < 20) return piece <= 2.2 && /[a-z]/.test(run) && /[A-Z]/.test(run);
  return piece <= (run.length < 32 ? 3.3 : 4);
}
/** Where a list goes on, who sent a visitor, and what a page counts: generated, and no key. */
const TRACKING = /^(?:utm_.*|_?_?hs[a-z]{2,}.*|mc_[ce]id|mkt_tok|_g[al]|_gac|[a-z]{0,8}cl(?:ick)?_?id|[gw]braid|li_fat_id|igshi?d?|epik|trk.*|tracking.*|ref|ref_?src|referrer|si|spm|vero_.*|oly_.*|after|before|starting_after|ending_before|next|prev|previous|page|offset|continuation|[a-z]{1,4}id)$/i;
const literal = (value: string) => value.trim().replace(/^\\*["'`]|\\*["'`]$/g, "");

/** What a parameter of a URL holds that is private: by its name, or by how its value looks under any other. Null when nothing is. */
function paramKind(name: string, value: string): string | null {
  if (credentialName(name) || maybeCredential(name, value, true) || ((nameWords(name).join(" ") === "key" || isApiName(name)) && readsAsKey(value))) return kindOf(name);
  // An address or a file in the parameter has rules of its own.
  if (isIdName(name) || TRACKING.test(name) || /^https?(?::|%3a)/i.test(value) || /\.[a-z][a-z0-9]{1,4}$/i.test(value)) return null;
  return value.replace(KNOWN_ID, " ").split(/[^A-Za-z0-9]+/).some(isRandom) ? GENERATED_VALUE : null;
}

/** Which view, table or shared file an app's own page shows. */
const PAGE_PARAM = /^(?:v|view|table|list|resourcekey)$/i;
/** The start of an address whose parameters say where on a page somebody is: those apps' pages, and a LinkedIn picture, whose signature opens the picture only. */
const PAGE = /https?:\/\/(?:[\w-]{1,63}\.){0,4}(?:notion\.(?:so|site|com)|airtable\.com|apollo\.io|google\.com)(?::\d{1,5})?(?:[/?#][^\s"'`<>\\]{0,2000})?$/i;
const PICTURE = /https?:\/\/media\.licdn\.com\/[^\s"'`<>\\]{0,2000}$/i;

/** `?api_key=…&q=acme`. */
const hideParams = (text: string, mark: Mark, at: (name: string) => string) =>
  text.replace(PARAM, (all, sep: string, name: string, value: string, start: number) => {
    if (onlyRefers(value) || value.startsWith("{{") || value.startsWith("$") || value.startsWith(`[${HIDDEN_MARK}:`)) return all;
    const kind = paramKind(name, value);
    if (kind === null || (kind === GENERATED_VALUE && (PAGE_PARAM.test(name) ? PAGE : PICTURE).test(text.slice(Math.max(0, start - 2_050), start)))) return all;
    return `${sep}${name}=${mark(kind, at(`query ${name}`))}`;
  });

const A_HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/** An address, a file's checksum or a picture, whose generated parts are read by the rules for addresses; then any run long enough. */
const LONG_RUN = /(?:https?:\/\/|data:[a-z]+\/|sha\d{3}-)[^\s"'`<>\\]{1,8000}|(?<![\w+/=~-])[A-Za-z0-9_+/=~-]{16,8000}/gi;

/** A value that was generated, whatever it is called. `hashes`: a file's or a commit's hash may be among the text. */
function hideGenerated(text: string, place: string, mark: Mark, hashes = false): string {
  if (text.length < 16) return text;
  return text.replace(LONG_RUN, (run: string, at: number) => {
    if (/^https?:/i.test(run)) return hideParams(run, mark, (name) => [place, name].filter(Boolean).join(" "));
    if (/^(?:data:|sha\d{3}-)/i.test(run) || (hashes && A_HASH.test(run))) return run;
    const bare = run.replace(KNOWN_ID, " ");
    if (!bare.split(/[^A-Za-z0-9]+/).some(isRandom)) return run;
    // A file or a folder, an address of mail, and the mark itself.
    if (/^\.[a-z][a-z0-9]{1,4}(?![A-Za-z0-9])|^@/.test(text.slice(at + run.length)) && !/^\.[a-z]\w*\(/.test(text.slice(at + run.length))) return run;
    if (run.includes("/") && !/[+=]/.test(run) && run.split("/").some((x) => /^[a-z][a-z_-]{1,30}$/.test(x))) return run;
    return mark(GENERATED_VALUE, place);
  });
}

/** A capital or a mark of its own tells the service `Clearbit` from the word `clear`; Clay's own hashes are beside its name. */
const NAMED_SERVICE = new RegExp(`(?<![a-z])(?!clay(?![a-z]))(?:${SERVICE.slice(3)}(?![a-z])`, "gi");
const HEX = /(?<![\w-])(?:[0-9a-f]{40}|[0-9a-f]{64})(?![\w-])/gi;
/** Whether a text says a service or an API right beside a value as long as a hash, which may then be a key. */
export function hexBesideService(text: string): boolean {
  return [...text.matchAll(HEX)].some((m) => {
    const before = text.slice(Math.max(0, m.index - 60), m.index).split("\n").at(-1)!;
    const beside = `${before} ${text.slice(m.index + m[0].length, m.index + m[0].length + 60).split("\n")[0]}`;
    if (/\b(?:commit|sha-?\d*|hash(?:es)?|digest|checksum|md5|snapshot|revision|mac)\b/i.test(beside)) return false;
    return /\bapi\b/i.test(beside) || [...beside.matchAll(NAMED_SERVICE)].some((s) => /^[A-Z]/.test(s[0]));
  });
}

/** Headers that say what is sent, not who sends it. Any other header's value is hidden: a private name can hold a key too. */
const OPEN_HEADER = /^(?:accept(?:-.*)?|content-(?:type|length|encoding|language|disposition)|user-agent|cache-control|host|origin|referer|connection|prefer|date|if-.*|.*-version|.*-id|x-request-.*|.*idempotency-key|x-clay-.*)$/i;
const HEADER_WORD = new Set(["headers", "header"]);
const isHeaders = (name: string | undefined) => name !== undefined && HEADER_WORD.has(wordsOf(name).at(-1) ?? "");
/** Lists whose entries say their own name beside their value. */
const PAIR_LISTS = new Set(["params", "param", "parameters", "parameter", "inputs", "input", "query", "auth", "authentication", "credentials", "variables", "secrets", "env", "cookies", "settings", "fields", "mapping", "mappings", "bindings", "arguments", "args"]);
/** What the list an entry stands in says about it: its entries are headers, or named values. */
type Within = "headers" | "query" | "pairs" | "ids" | "service" | undefined;
/** `queryString`, `queryParams`: in one, `key` is the key. A `query` is as often a search. */
const isQuery = (name: string | undefined) => name !== undefined && /(?:^| )query ?(?:strings?|params?|parameters?|args|arguments)$/.test(wordsOf(name).join(" "));
const inQuery = (name: string, within: Within) => (within === "query" || (name.includes("|") && /query/i.test(name.split("|").at(-2)!))) && nameWords(name).at(-1) === "key";
const withinOf = (key: string, outer: Within): Within => (isIdName(key) || (outer === "ids" && VALUE_OF.has(key.toLowerCase())) ? "ids" : isService(key) || (outer === "service" && VALUE_OF.has(key.toLowerCase())) ? "service" : isHeaders(key) || outer === "headers" ? "headers" : isQuery(key) || outer === "query" ? "query" : PAIR_LISTS.has(wordsOf(key).at(-1) ?? "") ? "pairs" : undefined);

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

/** `auth: "Auth0 and Okta"` and a field called "Security token" are as often a sentence. Under any other name words are a password. */
function onlySays(value: string, name: string | undefined): boolean {
  const said = name === undefined ? "" : wordsOf(name).join(" ");
  if (said !== "auth" && said !== "security token") return false;
  const words = value.trim().split(/\s+/);
  return words.length >= 3 && !/^(?:bearer|basic|token|key|apikey|api-key)$/i.test(words[0]!) && words.every((w) => /^[("']?\p{L}[\p{Ll}'’-]{0,20}\d?[)"']?[.,;:!?]?$|^\p{Lu}{1,6}[.,;:]?$|^[\d&–-]{1,2}$/u.test(w));
}

const LITERAL = /(["'`])((?:(?!\1)[^\\\n]|\\.){0,4000})\1/g;
/** A formula that works something out from other fields: what is not a string in it is references, calls and operators. */
function isWorkedOut(value: string): boolean {
  if (!/\{\{[^{}]{1,400}\}\}/.test(value)) return false;
  const rest = value.replace(LITERAL, '""').replace(/\{\{[^{}]{0,400}\}\}/g, " @ ").replace(/\?\.[A-Za-z_$][\w$]{0,60}|\.[A-Za-z_$][\w$]{0,60}/g, " ").replace(/\b[A-Za-z_$][\w$.]{0,60}(?=\()/g, " ").replace(/\b(?:return|new|typeof|null|undefined|true|false|if|else)\b|\b\d{1,3}\b/g, " ");
  return /[?:|&+()[\]]|@\s+@/.test(value.replace(/\{\{[^{}]{0,400}\}\}/g, "@")) && !/[\p{L}\p{N}]/u.test(rest);
}

/** What a value in a credential's place becomes; the value itself when it only refers to one, or says what kind it is. */
function hideLeaf(value: string, kind: string, place: string, name?: string): string {
  const bare = value.trim().replace(/^\\*["']|\\*["']$/g, "");
  if (bare.length < 3 || TYPE_WORD.test(bare) || onlyRefers(value) || onlySays(bare, name)) return value;
  if (isWorkedOut(value)) {
    // Any string in it can be the key, or a part of one: only references to other fields stay.
    return value.replace(LITERAL, (all, quote: string, text: string) => (text.trim().length < 3 || TYPE_WORD.test(text.trim()) || isMarked(text) ? all : `${quote}${marker(kind, place)}${quote}`));
  }
  // A formula writes a string in quotes, and stays a formula when they do.
  const quote = /^\s*(["'])[\s\S]*\1\s*$/.exec(value)?.[1] ?? "";
  return `${quote}${marker(kind, place)}${quote}`;
}

const kindOf = (name: string) => {
  const words = nameWords(name);
  const last = endsAsOne(name) ? (words.at(-1) ?? "") : (words.join(" ").match(/pass ?(?:word|wd|phrase|code)|pwd|secret|token|key/)?.[0] ?? (isPat(name) ? "token" : ""));
  if (/^(?:pass|pwd)/.test(last)) return "a password";
  if (last === "authorization" || last === "auth" || last === "bearer") return "a sign-in";
  if (last.includes("cookie")) return "a cookie";
  if (last.includes("token") || last === "jwt") return "a token";
  if (last.includes("secret") || last.startsWith("credential")) return "a secret";
  return "an API key";
};

/** `name: "value"`, in JSON, a formula, code or a pasted snippet, with its quotes escaped any number of times. */
const QUOTED_PAIR = /(?<![A-Za-z0-9_-])([A-Za-z][\w|-]{1,63})(\\{0,8}["'`]?\]?\s{0,8}(?::=|=>|[:=,])\s{0,8}(?:[rbf]{1,2}(?=["']))?)(\\{0,8}["'`])((?:(?!\3)[^\n]){2,4000}?)\3/g;
/** The other ways code gives a name its value: `api_key: str = "…"`, `env.API_KEY ?? "…"`, `api_key = ("…")`, `key = env.KEY || "…"`, `"""…"""`. */
const CODE_PAIR = /(?<![A-Za-z0-9_-])([A-Za-z]\w{1,63})(["']?[\])]?\s{0,8}(?:(?::\s{0,8}[A-Za-z][\w.[\]| ]{0,40}?)?=\s{0,8}(?:[A-Za-z_$][\w$.?]{0,80}(?:\[["']\w{1,60}["']\]|\(["']\w{1,60}["']\))?\s{0,8}(?:\?\?|\|\||\bor\b)\s{0,8})?|(?:\?\?|\|\|)=?\s{0,8}|\bor\b\s{0,8}|:\s{0,8}(?=\(|"""|'''))(?:\(\s{0,8}){0,3}(?:[rbf]{1,2}(?=["']))?)("""|'''|["'`])((?:(?!\3)[\s\S]){2,4000}?)\3/g;
/** A name with spaces or marks in it: `{"Apollo Key": "…"}`, `row["API key (HubSpot)"] = "…"`. */
const SPACED_PAIR = /(\\{0,8}["'`])([A-Za-z][^"'`\\\n]{1,78})(\1\]?\s{0,8}(?:=>|[:=,])\s{0,8})(\\{0,8}["'`])((?:(?!\4)[^\n]){2,4000}?)\4/g;
/** The headers a piece of code sends: as an object, and one at a time. */
const HEADERS_IN_CODE = /(headers?\\{0,8}["'`]?\s{0,8}(?::|=>|=)\s{0,8}(?:new\s{1,4}Headers\(|dict\()?\s{0,8}\{)((?:[^{}]|\{\{[^{}]{0,400}\}\}|\$\{[^{}]{0,400}\}){1,8000})/gi;
const HEADER_PAIR = /(?<=^|[[{,(\s])((?:\\{0,8}["'`])?)([A-Za-z][\w-]{1,63})(\1\s{0,8}[:,]\s{0,8})(\\{0,8}["'`])((?:(?!\4)[^\n]){2,4000}?)\4/g;
const HEADER_LIST = /(headers?\\{0,8}["'`]?\s{0,8}(?::|=>|=)\s{0,8}(?:new\s{1,4}Headers\()?\s{0,8}\[)((?:[^[\]]|\[[^[\]]{0,4000}\]){1,8000})/gi;
/** `{name: "X-Acme-Thing", value: "…"}`, one header in such a list. */
const HEADER_ENTRY = /\{(?:[^{}]|\{\{[^{}]{0,400}\}\}|\$\{[^{}]{0,400}\}){1,4000}\}/g;
const HEADER_NAME = /(?:^|[{,\s"'`\\])(?:name|key|header|headerName)\\{0,8}["'`]?\s{0,8}:\s{0,8}\\{0,8}["'`]([A-Za-z][\w-]{1,63})/i;
const HEADER_VALUE = /((?:^|[{,\s"'`\\])(?:value|val|values|content|data|text)\\{0,8}["'`]?\s{0,8}:\s{0,8})(\\{0,8}["'`])((?:(?!\2)[^\n]){2,4000}?)\2/gi;
const HEADER_SET = /(headers?(?:\[|\.(?:set|append|add|setdefault)\(|\()\s{0,4})(\\{0,8}["'`])([A-Za-z][\w-]{1,63})(\2\s{0,4}(?:\]\s{0,4}=|,)\s{0,8})(\\{0,8}["'`])((?:(?!\5)[^\n]){2,4000}?)\5/gi;
/** The same with the text cut before the closing quote. */
const UNCLOSED_PAIR = /(?<![A-Za-z0-9_-])([A-Za-z][\w|-]{1,63})(\\{0,8}["'`]?\]?\s{0,8}[:=]\s{0,8})(\\{0,8}["'`])([^"'`\n\\]{3,4000})$/;
/** `Authorization: Bearer …` and `X-Api-Key: …` with no quotes: a curl header, a prompt. */
const BARE_PAIR = /(?<![A-Za-z0-9_-])([A-Za-z][\w-]{1,63})([ \t]{0,3}[:=][ \t]{0,3})((?:(?:bearer|basic|token)[ \t]{1,3})?)([^\s"'`,;&|\\{}()[\]<>]{6,2000})/gi;
/** `the api key is abc12345`, and an error that gives the key on its next line. */
const SAID_KEY = /\b((?:(?:api|access|secret|auth|private|security|client|bearer)[ _-]?(?:key|token|secret)|password|passcode|passphrase)(?:[ \t]{1,3}(?:for|to|on)[ \t][^\n.:;=]{1,40}?)?)([ \t]{1,3}(?:is|was)[ \t]{1,3}|[ \t]{0,3}[:=]?[ \t]{0,3}\r?\n[ \t]{0,12}|[ \t]{0,3}[:=][ \t]{0,3})(\\{0,8}["'`]?)([^\s"'`,;|\\{}()[\]<>]{6,2000})/gi;
/** `"Bearer " + "…"`: the scheme and the key as two strings. */
const JOINED = /(\\{0,8}["'`](?:bearer|basic|token|apikey|api-key|key)[ =:]{0,3}\\{0,8}["'`]\s{0,8}\+\s{0,8})(\\{0,8}["'`])((?:(?!\2)[^\n]){3,4000}?)\2/gi;
/** `"abc" + "def"`: one string written as two. */
const SPLIT = /(\\{0,8}["'`])[ \t\n]{0,8}\+[ \t\n]{0,8}\1/g;
/** `btoa("user:password")`. */
const ENCODED_LOGIN = /((?:btoa|b64encode|b64|base64|Buffer\.from)\(\s{0,4}b?\\{0,8}["'`])([^"'`\\\n]{1,200}:[^"'`\\\n]{1,400})(?=\\{0,8}["'`])/gi;
/** `Basic dXNlcjpwYXNz`, on its own: hidden when it decodes to a login. */
const BASIC = /(?<![A-Za-z0-9])(basic[ \t]{1,3})([A-Za-z0-9+/_-]{8,2000}={0,2})/gi;
/** A key known by its first letters, however little of it is left. */
const CUT_KEY = /(?<![A-Za-z0-9])(?:sk-ant-|sk-proj-|sk-svcacct-|xox[abeoprs]-|xapp-|gh[pousr]_|github_pat_|glpat-|AIza|GOCSPX-|ya29\.|whsec_|[sr]k_(?:live|test)_|pat-(?:na|eu)\d-|lin_api_|ntn_)(?=[A-Za-z_-]{0,40}\d)[A-Za-z0-9_-]{4,400}/g;
const PARAM = /([?&;#]|\\u0026|&amp;)([A-Za-z][\w.\-[\]]{0,60})=([^&\s"'`<>\\;#]{1,4000})/g;
/** `https://token@host`: a login with no password. */
const URL_USER = /(:\/\/)([^\s/?#:@"'`{}[\]]{8,400})(?=@[A-Za-z0-9])/g;
const TAG = /(<([A-Za-z][\w.:-]{1,63})(?:\s[^<>]{0,400})?>)([^<>]{3,4000})(?=<\/\2>)/g;
/** One header a line, as a text under `headers` gives them. */
const HEADER_LINE = /^([ \t]{0,20}(?:-H[ \t]{1,3})?["']?)([A-Za-z][\w-]{1,63})([ \t]{0,3}:[ \t]{0,3})(?!\/\/)([^\n\r"']{1,4000})/gm;

const isLogin = (encoded: string) => /^[\x20-\x7e]{0,400}:[\x20-\x7e]{1,400}$/.test(Buffer.from(encoded.replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("latin1"));

/**
 * The value in a JSON text, and whether the text writes one of its names twice. A reader sees the last one only, and
 * the text would still hold the first.
 */
function readJsonText(text: string): { value: unknown; twice: boolean } | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  let written = 0;
  for (const m of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?/g)) if (m[1]) written++;
  const kept = (v: unknown): number => (Array.isArray(v) ? v.reduce<number>((n, x) => n + kept(x), 0) : v && typeof v === "object" ? Object.values(v).reduce<number>((n, x) => n + 1 + kept(x), 0) : 0);
  return { value, twice: written !== kept(value) };
}

/** Credentials out of a string from Clay: a formula, code, a URL, a prompt, a body. Nothing else in it changes. */
function hideInString(text: string, place: string, within?: Within): string {
  if (within === "service") return hideInString(text.replace(new RegExp(`(?<![\\w-])${UUID.source.slice(1)}(?:[_-][a-z0-9]{1,16})?(?![\\w-])`, "gi"), () => marker(GENERATED_VALUE, place)), place);
  if (text.length < 8 && within !== "headers" && within !== "query") return text;
  const trimmed = text.trimStart();
  if (trimmed[0] === "{" || trimmed[0] === "[") {
    const read = readJsonText(text); // null for a formula or a template: the rules below read it as text
    if (read && read.value && typeof read.value === "object") {
      // Read as JSON it loses a value nobody would see go, and read as text the lost one can't be placed.
      if (read.twice) return marker("a text that writes a field twice", place);
      const safe = hideIn(read.value, place, undefined, within);
      return safe === read.value ? text : JSON.stringify(safe);
    }
  }
  const out = hideInText(within === "headers" ? hideHeaderText(hideHeaderLines(text, place), place) : within === "query" ? hideQueryKey(hidePairs(text, place, within), place) : text, place, within === "ids");
  if (!out.includes("+") || out.search(SPLIT) < 0) return out;
  // Read again with split strings put together. When that shows a key, the joined text is what is given: it says the same.
  const whole = out.replace(SPLIT, "");
  const safe = hideInText(whole.replace(new RegExp(`(${MARKER.source})[\\w./+=~-]+`, "g"), "$1"), place);
  return safe === whole ? out : safe;
}

const hideHeaderLines = (text: string, place: string) =>
  text.replace(HEADER_LINE, (all, start: string, name: string, colon: string, value: string) => {
    const held = heldBy(name, place, "headers");
    return held ? `${start}${name}${colon}${hideLeaf(value.trimEnd(), held.kind, held.place, held.name)}` : all;
  });

/** `{"X-Acme-Thing": "…"}` where it can't be read as JSON: a formula, or code. */
const hidePairs = (text: string, place: string, within: Within) =>
  text.replace(HEADER_PAIR, (all, open: string, name: string, link: string, quote: string, value: string) => {
    const held = heldBy(name, place, within) ?? (within === "query" && isApiName(name) && readsAsKey(value) ? heldFor(name, place) : undefined);
    return held ? `${open}${name}${link}${quote}${hideLeaf(value, held.kind, held.place, held.name)}${quote}` : all;
  });

/** The headers written as entries, in a list that can't be read as JSON: it has a reference in it, or it is code. */
const hideEntries = (text: string, place: string) =>
  text.replace(HEADER_ENTRY, (entry) => {
    const name = HEADER_NAME.exec(entry)?.[1];
    const held = name === undefined ? undefined : heldBy(name, place, "headers");
    return held ? entry.replace(HEADER_VALUE, (_, start: string, quote: string, value: string) => `${start}${quote}${hideLeaf(value, held.kind, held.place, held.name)}${quote}`) : entry;
  });
const hideHeaderText = (text: string, place: string) => hidePairs(hideEntries(text, place), place, "headers");

/** `key=…&q=acme`, the parameters of a URL on their own. */
const hideQueryKey = (text: string, place: string) =>
  text.replace(/(^\s*["'`]?\??|[&;]|\u0026)([A-Za-z][\w.-]{0,60})=([^&\s"'`{}<>\\;#]{1,4000})/g, (all, sep: string, name: string, value: string) => {
    const kind = heldBy(name, place, "query")?.kind ?? paramKind(name, value);
    return kind && !value.startsWith("$") && !isMarked(value) ? `${sep}${name}=${marker(kind, `query ${name}`)}` : all;
  });

/** A word written for a URL (`https%3A%2F%2F…`), up to three times over, that holds something private when it is read. */
function hideEncoded(text: string, place: string): string {
  return text.replace(/[^\s"'`<>\\&?=;,(){}[\]]{8,8000}/g, (word) => {
    if (!word.includes("%")) return word;
    let read = word;
    for (let i = 0; i < 3 && /%[0-9a-f]{2}/i.test(read); i++) {
      try {
        read = decodeURIComponent(read);
      } catch {
        break;
      }
      const safe = hideInText(read, place);
      if (safe !== read) return marker(WEBHOOKS.some((rule) => read.search(rule) >= 0) ? "a private webhook address" : "an address with a key in it", place);
    }
    return word;
  });
}

function hideInText(text: string, place: string, ids = false): string {
  const at = (name: string) => [place, name].filter(Boolean).join(" ");
  let out = hideWebhooks(text, place, marker);
  if (/%[0-9a-f]{2}/i.test(out)) out = hideEncoded(out, place);
  if (/[:=,]|\?\?|\|\||\bor\b/.test(out) && /["'`]/.test(out)) {
    const pair = (all: string, name: string, link: string, quote: string, value: string, end: string) => {
      const sure = credentialName(name);
      // A comma joins a name and its value only in a call, `set("X-Api-Key", "…")`, where the name was quoted.
      if ((!sure && !maybeCredential(name, value) && !(isApiName(name) && readsGenerated(value))) || (link.includes(",") && !/["'`]/.test(link))) return all;
      const safe = hideLeaf(value, kindOf(name), at(name), name);
      return safe === value ? all : `${name}${link}${quote}${safe}${end}`;
    };
    out = out.replace(QUOTED_PAIR, (all, name: string, link: string, quote: string, value: string) => pair(all, name, link, quote, value, quote));
    out = out.replace(UNCLOSED_PAIR, (all, name: string, link: string, quote: string, value: string) => pair(all, name, link, quote, value, ""));
    out = out.replace(SPACED_PAIR, (all, open: string, name: string, link: string, quote: string, value: string) =>
      /[^\w|-]/.test(name) && !link.includes(",") && credentialName(name) ? `${open}${name}${link}${quote}${hideLeaf(value, kindOf(name), at(name), name)}${quote}` : all);
    out = out.replace(CODE_PAIR, (all, name: string, link: string, quote: string, value: string) => pair(all, name, link, quote, value, quote));
    if (/header/i.test(out)) {
      out = out.replace(HEADERS_IN_CODE, (_, open: string, body: string) => `${open}${hideHeaderText(body, place)}`);
      out = out.replace(HEADER_LIST, (_, open: string, body: string) => `${open}${hideHeaderText(body, place)}`);
      out = out.replace(HEADER_SET, (all, open: string, quote: string, name: string, link: string, own: string, value: string) => {
        const held = heldBy(name, place, "headers");
        return held ? `${open}${quote}${name}${link}${own}${hideLeaf(value, held.kind, held.place, held.name)}${own}` : all;
      });
    }
    out = out.replace(JOINED, (all, scheme: string, quote: string, value: string) => (onlyRefers(value) ? all : `${scheme}${quote}${marker("a sign-in", place)}${quote}`));
    out = out.replace(ENCODED_LOGIN, (all, call: string, login: string) => (onlyRefers(login) ? all : `${call}${marker("a password", place)}`));
  }
  if (out.includes("=")) {
    out = hideParams(out, marker, at);
  }
  if (/[:=]/.test(out)) {
    out = out.replace(BARE_PAIR, (all, name: string, link: string, scheme: string, value: string) => {
      if (!credentialName(name) || onlyRefers(value) || !(scheme ? value.length >= 8 : readsAsKey(value))) return all;
      return `${name}${link}${scheme}${marker(kindOf(name), at(name))}`;
    });
  }
  if (/key|token|secret|pass/i.test(out)) {
    out = out.replace(SAID_KEY, (all, name: string, link: string, quote: string, value: string) => {
      const said = value.replace(/[.!?:]+$/, "");
      return readsAsKey(said) ? `${name}${link}${quote}${marker(kindOf(name), place)}${value.slice(said.length)}` : all;
    });
  }
  if (/basic[ \t]/i.test(out)) out = out.replace(BASIC, (all, scheme: string, login: string) => (isLogin(login) ? `${scheme}${marker("a sign-in", place)}` : all));
  if (out.includes("@")) out = out.replace(URL_USER, (_, start: string) => `${start}${marker("a sign-in", at("in a URL"))}`);
  if (out.includes("</")) out = out.replace(TAG, (all, open: string, name: string, value: string) => (credentialName(name) ? `${open}${hideLeaf(value, kindOf(name), at(name))}` : all));
  // A key's own format says more of it than that it was generated.
  out = hideFound(out, place, marker).replace(CUT_KEY, () => marker("an API key", place));
  return ids ? out : hideGenerated(out, place, marker);
}

/** Keys that describe the value beside them, in a schema, a mapping or a field's settings. */
const ABOUT = new Set(["type", "description", "title", "name", "key", "label", "id", "path", "sourcepath", "sourcenodeid", "sourcetype", "nodeid", "fieldid", "format", "required", "placeholder", "mode", "kind", "status", "displayname", "header", "headername", "param", "paramname", "parameter", "parametername", "inputname", "field", "fieldname", "datatype", "createdat", "updatedat", "appaccountid", "authaccountid", "accountid", "helptext", "tooltip", "$ref"]);
const isAbout = (key: string) => ABOUT.has(key.toLowerCase()) || /(?:[a-z]Id|_id|Ids|_ids)$/.test(key);
/** What an entry in a list of headers, parameters or inputs calls itself, */
const NAMED_BY = ["name", "key", "header", "headerName", "param", "paramName", "parameter", "parameterName", "inputName", "field", "fieldName", "label", "displayName", "id"];
/** where it keeps its value, whatever else it is, */
const VALUE_OF = new Set(["formulatext", "formulamap", "value", "values", "val", "static", "staticvalue", "default", "defaultvalue", "content", "text", "data", "raw", "expression", "formula", "input"]);
/** what more it says of itself, beside ABOUT: hidden only when it reads as a key, */
const SAYS = new Set(["enum", "options", "allowedvalues", "choices", "oneof", "group", "section", "category", "visibility", "inputtype", "language", "operator", "source", "provider", "service", "scope", "scopes", "owner", "createdby", "created_at", "updated_at", "widget", "component", "icon", "color", "pattern", "direction", "position", "unit", "hint", "help", "package", "version", "integration", "app", "labels", "tags"]);
/** and what only a step or a column that does something has. Of those, nothing but VALUE_OF is the credential's. */
const DOES = new Set(["actionkey", "inputsbinding", "code", "language", "nodes", "steps", "edges", "next", "triggertype", "nodetype", "url", "method", "inputs", "prompt", "model", "retries"]);
const doesWork = (value: unknown, deep = 4): boolean => !!value && typeof value === "object" && deep > 0 && (Array.isArray(value) ? value.some((v) => doesWork(v, deep - 1)) : Object.entries(value).some(([k, v]) => DOES.has(k.toLowerCase()) || doesWork(v, deep - 1)));
/** What a map of headers may hold beside the headers. */
const NOT_A_HEADER = new Set([...VALUE_OF, "entries", "candidates", "items", "list"]);
/** Links Clay makes for the person who asked, which expire. */
const DOWNLOAD = /^(?:download|export|signed|presigned)_?url$/i;

/** The credential whose place this is: an entry named for one, and what is under it. */
interface Held {
  kind: string;
  place: string;
  name: string;
  /** Beside the value: a number is a size or a place there, */
  beside?: true;
  /** and in what the entry says of itself only a text that reads as a key is one. */
  says?: true;
}

/** The credential an entry is for, when it is named after one: `{"name": "X-Api-Key", "value": …}`. */
function entryFor(value: Record<string, unknown>, place: string, within: Within): Held | undefined {
  const names = NAMED_BY.map((k) => value[k]).filter((v): v is string => typeof v === "string" && v.length > 0);
  const secret = names.find((n) => credentialName(n) || inQuery(n, within));
  const api = secret ? undefined : names.find((n) => isApiName(n) && Object.entries(value).some(([k, v]) => VALUE_OF.has(k.toLowerCase()) && holdsKey(v)));
  if (api) return heldFor(api, place);
  if (secret) return heldBy(secret, place, within);
  const joined = names.find((n) => n.includes("|") && isHeaders(n.split("|").at(-2)));
  if (joined) return heldBy(joined, place, "headers");
  const header = within === "headers" ? names[0] : [value.header, value.headerName].find((v): v is string => typeof v === "string" && v.length > 0);
  return header ? heldBy(header, place, "headers") : undefined;
}

function hideIn(value: unknown, place: string, held: Held | undefined, within?: Within, map = false): unknown {
  if (typeof value === "string") {
    if (!held) return hideInString(value, place, within);
    // Its own name says more of it than that it was generated.
    const inner = hideInString(value, held.place, held.says || held.beside ? undefined : "ids");
    if (held.says || (held.beside && (CLAY_ID.test(value) || /^\d{4}-\d{2}-\d{2}(?:T[\d:.]{4,15}(?:Z|[+-]\d{2}:?\d{2})?)?$/.test(value)))) return inner === value && readsAsKey(value) && !CLAY_ID.test(value) && !UUID.test(value) ? marker(held.kind, held.place) : inner;
    return inner === value ? hideLeaf(value, held.kind, held.place, held.name) : onlyRefers(inner) ? inner : marker(held.kind, held.place);
  }
  if (typeof value === "number") return held && !held.beside && !held.says && Math.abs(value) >= 1000 ? marker(held.kind, held.place) : value;
  if (!value || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    // `["X-Api-Key", "…"]`: a header as a pair.
    const [name, own] = value as unknown[];
    if (!held && value.length === 2 && typeof name === "string" && typeof own === "string" && /^[A-Za-z][\w-]{1,60}$/.test(name)) {
      const pair = heldBy(name, place, within);
      if (pair && (within || readsGenerated(own))) return keep(value, [name, hideIn(own, pair.place, pair)]);
    }
    return keep(value, value.map((v) => hideIn(v, place, held, within)));
  }
  const entries = Object.entries(value);
  const entry = map ? undefined : entryFor(value as Record<string, unknown>, place, within);
  // Everything in an entry named for a credential is the credential's, but what says what the entry is.
  const whole = entry && !doesWork(value);
  // `{"name": "headers", "formulaMap": {…}}`: what it holds is headers, or the parameters of a URL.
  const called = entry ? [] : NAMED_BY.map((k) => (value as Record<string, unknown>)[k]).filter((v): v is string => typeof v === "string" && (!/\s/.test(v) || (v.length <= 40 && isHeaders(v))));
  const holds: Within = called.some(isHeaders) ? "headers" : called.some((n) => isQuery(n) || (/^query$/i.test(n) && entries.some(([k]) => /^formulaMap$/i.test(k)))) ? "query" : NAMED_BY.slice(0, -1).some((k) => typeof (value as Record<string, unknown>)[k] === "string" && isIdName((value as Record<string, string>)[k]!)) ? "ids" : ["name", "label", "displayName", "inputName"].some((k) => typeof (value as Record<string, unknown>)[k] === "string" && isService((value as Record<string, string>)[k]!)) ? "service" : undefined;
  // In a map of values every name is the client's own, `key` and `name` too. An entry says its name beside its value.
  const values = map || ((within === "headers" || within === "query") && !entries.some(([k]) => VALUE_OF.has(k.toLowerCase())));
  const out = entries.map(([key, v]): [string, unknown] => {
    const name = key.length < 16 ? key : hideFound(hideWebhooks(key, place, marker), place, marker);
    if (whole && /^key$/i.test(key) && typeof v === "string" && !credentialName(v) && looksGenerated(v) && !CLAY_ID.test(v)) return [name, marker(entry.kind, entry.place)];
    if (map && held) return [name, hideIn(v, held.place, held)];
    if (values && nameWords(key).join(" ") === "key" && within) return [name, hideIn(v, at(place, key), { name: key, kind: "an API key", place: at(place, key) })];
    if (key.toLowerCase() === "formulamap" && v && typeof v === "object") {
      const own = entry ?? held;
      return [name, hideIn(v, own?.place ?? at(place, key), own && { name: own.name, kind: own.kind, place: own.place }, holds ?? within, true)];
    }
    if (isApiName(key) && (within === "query" || within === "pairs" || map) && holdsKey(v)) return [name, hideIn(v, at(place, key), heldFor(key, place))];
    if (isAbout(key) || DOWNLOAD.test(key)) {
      // What describes a credential says nothing of it, but a description can hold a pasted one.
      return [name, typeof v === "string" && DOWNLOAD.test(key) ? v : hideIn(v, at(place, key), undefined, isIdName(key) ? "ids" : undefined)];
    }
    if (/webhook_?(?:url|address)$/i.test(key) && typeof v === "string") return [name, hideAddress(v, at(place, key))];
    const about = entry ?? held;
    if (about && /^default_?(?:value)?$/i.test(key) && bareToken(about.name)) return [name, hideIn(v, at(place, key), { ...about, says: true })];
    if ((whole || held) && SAYS.has(key.toLowerCase())) return [name, hideIn(v, at(place, key), { ...(entry ?? held)!, says: true })];
    if (whole) return [name, hideIn(v, entry.place, VALUE_OF.has(key.toLowerCase()) ? entry : { ...entry, beside: true })];
    if (entry && VALUE_OF.has(key.toLowerCase())) return [name, hideIn(v, entry.place, entry)];
    // An HTTP column called "API Key" has steps' settings, each under its own name, and a formula of its own.
    if (entry && SETTINGS.has(key.toLowerCase()) && v && typeof v === "object" && !Array.isArray(v)) return [name, hideOwn(v as Record<string, unknown>, place, entry)];
    if (holds && !doesWork(value) && (VALUE_OF.has(key.toLowerCase()) || (v && typeof v === "object"))) return [name, hideIn(v, at(place, key), undefined, holds)];
    const own = heldBy(key, place, within);
    // `{"Get auth token": {…}}` is a map of steps by name.
    if (own && doesWork(v) && !Array.isArray(v)) return [name, hideOwn(v as Record<string, unknown>, at(place, key), own)];
    if (own) return [name, hideIn(v, own.place, own)];
    if (typeof v === "string" && !/^actionKey$/i.test(key) && maybeCredential(key, v)) return [name, hideLeaf(v, "an API key", at(place, key))];
    const under = held?.beside && VALUE_OF.has(key.toLowerCase()) ? { name: held.name, kind: held.kind, place: held.place } : held;
    return [name, hideIn(v, at(place, key), under, within === "headers" && OPEN_HEADER.test(key) ? undefined : withinOf(key, within))];
  });
  return keep(value, out.some(([k, v], i) => k !== entries[i]![0] || v !== entries[i]![1]) ? Object.fromEntries(out) : value);
}

const SETTINGS = new Set(["settings", "typesettings", "config", "configuration", "options"]);
/** The settings of a column named for a credential that also does something: its own value, then the rest by its names. */
function hideOwn(settings: Record<string, unknown>, place: string, entry: Held): unknown {
  const own = Object.fromEntries(Object.entries(settings).map(([k, v]) => [k, VALUE_OF.has(k.toLowerCase()) ? hideIn(v, entry.place, entry) : hideIn(v, at(place, k), undefined, withinOf(k, undefined))]));
  return Object.entries(own).every(([k, v]) => v === settings[k]) ? settings : own;
}

const at = (place: string, key: string) => (/^\d+$/.test(key) ? place : [...place.split(".").filter(Boolean), key].slice(-4).join("."));

const heldFor = (name: string, place: string): Held => ({ name: name.split("|").at(-1)!, kind: "an API key", place: at(place, name.split("|").at(-1)!) });
/** Whether a setting's value reads as a key: written out, as a string in a formula, or one level in. */
const holdsKey = (v: unknown, deep = 2): boolean =>
  typeof v === "string" ? readsAsKey(literal(v)) || [...v.matchAll(LITERAL)].some((m) => readsAsKey(m[2]!)) : !!v && typeof v === "object" && deep > 0 && Object.entries(v).some(([k, x]) => (Array.isArray(v) || VALUE_OF.has(k.toLowerCase())) && holdsKey(x, deep - 1));

function heldBy(name: string, place: string, within: Within): Held | undefined {
  const own = name.split("|").at(-1)!;
  const header = within === "headers" || isHeaders(name.includes("|") ? name.split("|").at(-2) : undefined);
  if (credentialName(name) || inQuery(name, within)) return { name: own, kind: kindOf(name), place: header ? `header ${own}` : at(place, own) };
  return header && !isAbout(own) && !NOT_A_HEADER.has(own.toLowerCase()) && !OPEN_HEADER.test(own) ? { name: own, kind: "a header value", place: `header ${own}` } : undefined;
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
  const note = `Note: values shown as [${HIDDEN_MARK}: …] work in Clay: credentials${holdsMarker(stdout, GENERATED_VALUE) ? `, and generated values that may be a key or an id` : ""}. Leave those settings out of any update: a write that holds one is refused, and an update changes only what you send.\n`;
  return { exitCode: r.exitCode, stdout, stderr: `${stderr}${stderr && !stderr.endsWith("\n") ? "\n" : ""}${note}` };
}

/** One JSON value, or one a line. Null when it is neither. */
function hideJson(text: string): string | null {
  const one = (t: string): string | null => {
    const read = readJsonText(t);
    if (!read) return null;
    const safe = hideClay(read.value);
    return safe === read.value && !read.twice ? t : `${JSON.stringify(safe, null, /^\s*[[{]\s*\n/.test(t) ? 2 : undefined)}${/\s*$/.exec(t)![0]}`;
  };
  const whole = one(text);
  if (whole !== null) return whole;
  const lines = text.split("\n").map((l) => (l.trim() ? one(l) : l));
  return lines.includes(null) ? null : lines.join("\n");
}

/** Clay's errors repeat what was sent. Lines that aren't JSON are a warning a person or a stage needs, so they are read as text, together: a key can be on the line after its name. */
function hideErrors(stderr: string): string {
  if (!stderr.trim()) return stderr;
  const whole = hideJson(stderr);
  if (whole !== null) return whole;
  const out: string[] = [];
  let said: string[] = [];
  const flush = () => {
    if (said.length) out.push(hideInString(said.join("\n"), ""));
    said = [];
  };
  for (const line of stderr.split("\n")) {
    const json = /^\s*[[{]/.test(line) ? hideJson(line) : null;
    if (json === null) said.push(line);
    else {
      flush();
      out.push(json);
    }
  }
  flush();
  return out.join("\n");
}
