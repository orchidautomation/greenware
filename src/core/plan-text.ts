import { ESCAPES, oneLine, visible } from "./reasons.ts";
import { CLAY_ID, findSecrets, HIDDEN, isName, looksGenerated, plain, SALESFORCE_ID, SIGNS_IN, strength, UUID } from "./secrets.ts";

/**
 * The approved plan's own words, as a person reads them at Gate B (ORCHID-796). A value is left out for its shape only:
 * a known key, or a run that mixes letters with digits. Where it stands ("token:", "session:") only lowers how long it
 * must be. So no plain word is ever left out, in any language and with any marks around it: "token: **never** stops the
 * run" has to reach the person as it is, and a passphrase of plain words stays too. An error comes from outside, so what
 * stands after such a name in one goes whatever it looks like (`masked`).
 */
export interface PlanText {
  text: string;
  /** Something that looks like a secret was left out of it. */
  hidden: boolean;
}

/** One plain word by its letters: "never", "Nunca", "NOT". A generated key mixes its capitals, or has digits. */
const WORD = "(?:\\p{Lu}?[\\p{Ll}\\p{Lo}\\p{M}]{2,}|\\p{Lu}{2,})";
const WORD_BEFORE = new RegExp(`^${WORD}(?![\\p{L}\\p{N}\\p{M}])[-_.~+]+`, "u");
const WORD_AFTER = new RegExp(`[-_.~+]+${WORD}$`, "u");
/** "avoid", and "step12": a word with a small number to it. */
const NUMBERED_WORD = new RegExp(`^${WORD}\\d{0,3}$`, "u");
/** What a password or a key is written in. Quotes, brackets, `*` and the like end it, so a word beside it is its own. */
const PIECE = /[\p{L}\p{M}\p{N}_~+!@#$%^.-]+/gu;
/** What a generated key is written in, where no name says that one stands there. */
const RUN = /[\p{L}\p{M}\p{N}_~+-]+/gu;
const mixes = (run: string): boolean => /\p{L}/u.test(run) && /\p{N}/u.test(run);

/** `acme_2026`: a word and a year or a longer number, joined by a sign. */
const WORD_AND_NUMBER = /^\p{L}+[-_.~+]\d{4,}$/u;
const WORDS = new RegExp(`(?<![\\p{L}\\p{N}])${WORD}(?![\\p{L}\\p{N}])`, "gu");
/**
 * What a person types for a password: letters, digits and signs together, such as `Acme-2026!`. More than two plain
 * words in it are a phrase, and stay. `strict`: `hunter2` is one too.
 */
function typed(value: string, strict: boolean): boolean {
  const s = strength(value);
  if (strict && s > 0) return true;
  return (s === 3 && (value.match(WORDS)?.length ?? 0) < 3) || (WORD_AND_NUMBER.test(value) && !isName(value, false) && !/^rfc/i.test(value));
}

/** The part of `piece` that looks like a secret by itself, as its place in it. `named`: it stands where a secret does, so a shorter one counts. */
function secretIn(piece: string, named: boolean, strict: boolean): [start: number, end: number] | null {
  let [start, end] = [0, piece.replace(/[-_.]+$/, "").length];
  if (named && (UUID.test(piece) || typed(piece.slice(0, end), strict))) return [0, end];
  // A plain word at either end of it stays: "never-9fQ2xYz81LmN0pQr".
  for (let m = WORD_BEFORE.exec(piece.slice(start, end)); m; m = WORD_BEFORE.exec(piece.slice(start, end))) start += m[0].length;
  for (let m = WORD_AFTER.exec(piece.slice(start, end)); m; m = WORD_AFTER.exec(piece.slice(start, end))) end -= m[0].length;
  const value = piece.slice(start, end);
  if (UUID.test(value) || CLAY_ID.test(value) || SALESFORCE_ID.test(value)) return null;
  const mixed = value.split(/[^\p{L}\p{N}]+/u).filter((run) => mixes(run) && !NUMBERED_WORD.test(run));
  const secret = named ? mixed.length > 0 && value.length >= 7 && (strength(value) > 0 || looksGenerated(value) || mixed.length > 1) : mixed.some((run) => run.length >= 16);
  return secret ? [start, end] : null;
}

/** A name that signs in and what stands between it and its value: marks, quotes, a line break. */
const NAMED = new RegExp(`(?<![A-Za-z0-9_-])(?:${SIGNS_IN}|pass(?:phrase|code)|bearer|basic)[*_\`~"'\\\\)\\]]{0,6}[ \\t]{0,5}(?:=>|:=|[:=,]|(?:is|was)(?=[ \\t])|(?=[ \\t]))[ \\t]{0,20}(?:\\n[ \\t]{0,20})?`, "gi");
const COOKIES = /(?<![A-Za-z0-9_-])(?:set-)?cookie["']?[ \t]{0,5}[:=][^\n]{1,4000}/gi;
const QUERY_VALUE = /(?<=[?&#;][A-Za-z0-9_.~%[\]-]{1,80}=)[^\s&#"'<>\\)]+/g;
/** `user:password@host`, without `https://` before it. */
const LOGIN = /(?<![^\s"'<>(])(?!mailto:)[^\s"'<>:@/]{1,200}:([^\s"'<>@]{1,400})(?=@[\w[])/g;
const KEY_BLOCK = /-----BEGIN [^\n]{0,80}-----\n([\s\S]{1,20000}?)(?=-----END )/g;
/** How far after its name a value is looked for: a few words, as long as each looks like a part of it. */
const MOST_PARTS = 8;
const PART = /[^\S\n]*(\S{1,4000})/y;

function placesIn(text: string, strict: boolean): [start: number, end: number][] {
  const out: [number, number][] = [];
  const pieces = (start: number, end: number, named: boolean) => {
    let any = false;
    for (const m of text.slice(start, end).matchAll(named ? PIECE : RUN)) {
      const at = secretIn(m[0], named, strict);
      if (at) out.push([start + m.index + at[0], start + m.index + at[1]]);
      any ||= at !== null;
    }
    return any;
  };
  for (const { kind, certain, start, end } of findSecrets(text)) {
    const found = text.slice(start, end);
    // Between "://" and "@" stands a login, not a sentence.
    if (kind === "a URL with a password in it") out.push([start + found.indexOf("://") + 3, start + found.lastIndexOf("@")]);
    // A key with a known start goes whole, unless it is only words ("sk-ant-your-key-goes-here").
    else if (certain && found.split(/[^\p{L}\p{N}]+/u).some((run) => mixes(run) && !NUMBERED_WORD.test(run))) out.push([start, end]);
    else pieces(start, end, true);
  }
  for (const m of text.matchAll(NAMED)) {
    const from = m.index + m[0].length;
    // Word by word, and no further than the first that is no part of a value.
    PART.lastIndex = from;
    for (let n = 0; n < MOST_PARTS; n++) {
      const word = PART.exec(text)?.[1];
      if (!word || (!pieces(PART.lastIndex - word.length, PART.lastIndex, true) && /[\p{L}\p{N}]/u.test(word))) break;
    }
  }
  for (const rule of [COOKIES, QUERY_VALUE]) for (const m of text.matchAll(rule)) pieces(m.index, m.index + m[0].length, true);
  for (const m of text.matchAll(LOGIN)) if (secretIn(m[1]!, true, strict)) out.push([m.index, m.index + m[0].length]);
  for (const m of text.matchAll(KEY_BLOCK)) {
    const from = m.index + m[0].length - m[1]!.length;
    for (const l of m[1]!.matchAll(/[A-Za-z0-9+/=]{16,}/g)) if (mixes(l[0])) out.push([from + l.index, from + l.index + l[0].length]);
  }
  pieces(0, text.length, false);
  return out;
}

/** `text`, as `plain` gives it, without those places. Its lines stay. */
function withoutPlaces(text: string, strict: boolean): string {
  // What is left out may have stood between a name and another value, so it is read again.
  for (let again = 0, at = placesIn(text, strict); at.length && again < 5; again++, at = placesIn(text, strict)) {
    let start = Infinity;
    for (const [from, to] of at.sort((a, b) => b[1] - a[1] || a[0] - b[0])) {
      const end = Math.min(to, start);
      if (from >= end) continue;
      // One sign for two places that touch.
      const sign = end === start ? "" : HIDDEN;
      text = `${text.slice(0, from)}${text.slice(from, end).split("\n").map((part) => (part ? sign : "")).join("\n")}${text.slice(end)}`;
      start = from;
    }
  }
  return text;
}

/** The lines of a plan or a contract, each as it is written, but without what looks like a secret and without control characters. As many as were given. */
export function planTexts(lines: readonly string[]): PlanText[] {
  const clean = lines.map((l) => visible(l.replaceAll("\t", "    ")));
  // A sign the rules read as a line break would move every line after it.
  const was = clean.map((l) => plain(l).replaceAll("\n", " "));
  const out = withoutPlaces(was.join("\n"), false).split("\n");
  // A line nothing was taken from keeps its own dashes and spaces.
  return clean.map((l, i) => (out[i] === was[i] ? { text: l, hidden: false } : { text: out[i]!, hidden: true }));
}

/** `?key=…&next=…`: a link's query holds no sentence, so every value of it goes, whatever its name. */
const LINK_VALUE = /((?:[?&#]|\\u0026)(?:amp;)?[A-Za-z0-9_.~%[\]-]{1,80}=)([^\s&#"'<>\\)]+)/g;
/** `user:password@host`, with or without `https://` before it. One pass over each word. */
const withoutLogins = (text: string) => text.replace(/[^\s"'<>]+/g, (word) => {
  const at = word.lastIndexOf("@");
  return at > 0 && word.slice(0, at).includes(":") && /[\w[]/.test(word[at + 1] ?? "") ? `${HIDDEN}${word.slice(at)}` : word;
});

/** A name that signs in, as an error writes it: also `accessToken`, `cookies`, `passphrase` and `api key`. */
const FIELD = `(?:${SIGNS_IN}|cookies|pass(?:phrase|code)|(?:api|access)[ _-]?key|[a-z0-9]{1,30}(?:token|secret|passw(?:or)?d|api[-_]?key))`;
/** The name, in quotes or not, and what stands between it and its value. A word before the name that is part of it, or a link's `?`, makes it another one. */
const FIELD_START = new RegExp(`(?<![A-Za-z0-9_?&#;-])(?:(\\\\{0,3}["'\`])${FIELD}\\1[ \\t]{0,5}(:|=>?|,)|${FIELD}[*_]{0,3}[ \\t]{0,5}(=>|:=|[:=])|${FIELD}[ \\t]{1,5}(?=\\\\{0,3}["'\`]))[ \\t]{0,20}`, "gi");
/**
 * The words an error uses to say what is wrong with a field: "password: is required", "token: **never** stops". Only a
 * sentence made of nothing else is shown, and one of `STATES` has to be in it. Any other word may be the value, or a part of it.
 */
const words = (list: string) => list.trim().split(/\s+/);
const STATES = new Set(words(`is are was were be been has have had must should can cannot could may might will would shall
not no never none nothing nobody neither nor without unless rarely
can't won't don't doesn't isn't wasn't aren't weren't hasn't haven't didn't mustn't shouldn't couldn't
null undefined empty blank unset missing required optional needed absent invalid incorrect wrong malformed expired revoked
unauthorized forbidden denied refused rejected unsupported failed`));
const PROSE = new Set([...STATES, ...words(`a an the this that it its do does did except only yet still already again always often
and or but so if then when while because before after until since for of on in to from by at with as than nil expected given provided
supplied specified present valid unknown disabled accepted allowed permitted supported found set sent stored saved used read written
passed defined configured returned stop stops stopped fail fails go goes too short long please check provide enter value field header
parameter argument lookup step run request`)]);
const LETTERS = /^\p{L}+(?:['’]\p{L}+)*/u;

/** How far from `from` a sentence about the field goes, or null when a word of it may be the value. */
function proseEnd(text: string, from: number, end: number): number | null {
  let any = false;
  if (!text.slice(from, end).trim()) return from;
  for (let at = from; at < end;) {
    while (at < end && /[\s*_"'`([]/.test(text[at]!)) at++;
    if (at >= end) break;
    const word = LETTERS.exec(text.slice(at, at + 40))?.[0];
    if (!word || !PROSE.has(word.toLowerCase().replaceAll("’", "'"))) return null;
    any ||= STATES.has(word.toLowerCase().replaceAll("’", "'"));
    at += word.length;
    while (at < end && /[*_`]/.test(text[at]!)) at++;
    if (at >= end || /[.!?]/.test(text[at]!) && (at + 1 >= end || /[\s"'}]/.test(text[at + 1]!))) return any ? at : null;
    // The quote, the bracket or the tag it stands in is closed: what follows is no part of it.
    if (/["'}\])<\\]/.test(text[at]!)) return any ? at : null;
    if (/[,;:]/.test(text[at]!)) at++;
    if (at < end && !/\s/.test(text[at]!)) return null;
  }
  return any ? end : null;
}

/**
 * An error without the values of the fields that sign in. After such a name and a colon the rest of the line goes, because
 * nothing says where a passphrase ends; in quotes, all that is in them. After `=`, the value up to
 * a comma or a sentence about it, else the rest of the line too. Only a sentence that is plainly about the field stays.
 */
function withoutFields(text: string): string {
  let out = "";
  let done = 0;
  FIELD_START.lastIndex = 0;
  for (let m = FIELD_START.exec(text); m; m = FIELD_START.exec(text)) {
    const from = m.index + m[0].length;
    const line = lineEnd(text, from);
    const [start, end] = valueOf(text, from, line, { quotedName: m[1] !== undefined, sign: m[2] ?? m[3] ?? "", cookie: /cookie/i.test(m[0]) });
    if (end > start) {
      out += `${text.slice(done, start)}${HIDDEN}`;
      done = end;
    }
    // Past an empty match too.
    FIELD_START.lastIndex = Math.max(end, m.index + 1);
  }
  return out + text.slice(done);
}

/** Where the value after a field's name stands; an empty place, after what may stay, when nothing has to go. */
function valueOf(text: string, from: number, line: number, field: { quotedName: boolean; sign: string; cookie: boolean }): [start: number, end: number] {
  const quote = /^b?(\\{0,3}["'`])/.exec(text.slice(from, from + 6));
  if (quote) {
    const start = from + quote[0].length;
    const mark = quote[1]!;
    let end = start;
    // An escaped quote inside is a part of it. One that is never closed goes to the end of the line.
    while (end < line && !text.startsWith(mark, end)) end += text[end] === "\\" ? 2 : 1;
    end = Math.min(end, line);
    if (gone(text, start, end)) return [end, end];
    // Words behind the closing quote may be more of it, unless they go on about the field.
    const after = Math.min(end + mark.length, line);
    if (!/^[ \t]*(?:[,;:}\])>\\]|$)/.test(text.slice(after, line)) && proseEnd(text, after, line) === null) return [start, line];
    return proseEnd(text, start, end) === end ? [end, end] : [start, end];
  }
  // Nothing on its own line: the value is the next one that has any words, and every line set in after it. `|` and `>` start one in YAML.
  const block = /^\s*[|>][+-]?\s*$/.test(text.slice(from, line));
  if (block || !text.slice(from, line).trim()) {
    const next = /^\n(\s*)(\S[^\n]*)/.exec(text.slice(line, line + 4_000));
    if (!next) return [line, line];
    const start = line + 1 + next[1]!.length;
    let end = start + next[2]!.length;
    while (/^\n[ \t]+\S/.test(text.slice(end, end + 200))) end = lineEnd(text, end + 1);
    end = Math.max(end, lineEnd(text, start));
    if (!block && (gone(text, start, end) || proseEnd(text, start, end) !== null)) return [end, end];
    return [block ? from : start, end];
  }
  if (text.startsWith(HIDDEN, from)) return [from + 1, from + 1];
  const said = proseEnd(text, from, line);
  if (said !== null) return [said, said];
  const alone = /^[^\s,;}\])"']+/.exec(text.slice(from, Math.min(line, from + 4_000)))?.[0].length ?? 0;
  // `"pin": 1234, "status": 403`: one word, and the next field after it.
  if (field.quotedName && alone && /^[ \t]*[,}\])]/.test(text.slice(from + alone, line))) return [from, from + alone];
  if (field.cookie || field.sign === ":" || field.quotedName) return [from, line];
  // After "=", the value ends at a comma or a bracket, or where the sentence goes on about it.
  const after = from + alone;
  return alone && (/^[ \t]*(?:[,;}\])]|$)/.test(text.slice(after, line)) || proseEnd(text, after, line) !== null) ? [from, after] : [from, line];
}

const lineEnd = (text: string, from: number) => { const at = text.indexOf("\n", from); return at < 0 ? text.length : at; };
/** Hidden already: an error that was saved is shown by the same rules once more. */
const gone = (text: string, start: number, end: number) => start >= end || text.slice(start, end).trim() === HIDDEN;

/** A generated run of letters and digits standing alone, its signs counted in: a key that is missing, or a part of a link's path. */
const GENERATED = /(?<![A-Za-z0-9_~+=-])[A-Za-z0-9_~+=-]{16,}/g;

/** How much of an error is read. */
const MOST_READ = 20_000;

/**
 * An error Clay or a step gave, on one line and without what may sign in: a step's error often repeats the call it made.
 * In doubt it is left out. Null when something that looks like a secret is left even so, or when nothing is left to read.
 */
export function masked(whole: string): string | null {
  // Every screen shows the first few hundred characters at most. A word cut in two there could be half a key.
  const text = whole.length > MOST_READ ? whole.slice(0, MOST_READ).replace(/\S*$/, "") : whole;
  if (!text && whole) return null;
  // The escape codes go first, whole: without its escape character, a window title in one would read as words.
  const links = withoutLogins(plain(text.replace(ESCAPES, ""))).replace(LINK_VALUE, `$1${HIDDEN}`);
  const keys = withoutFields(links).replace(GENERATED, (x) => (looksGenerated(x, 16) && !UUID.test(x) && !CLAY_ID.test(x) && !SALESFORCE_ID.test(x) ? HIDDEN : x));
  const shown = oneLine(withoutPlaces(keys, true)).replace(/…(?:\s+…)+/g, HIDDEN);
  return findSecrets(shown).length || (shown.includes(HIDDEN) && !/[\p{L}\p{N}]/u.test(shown)) ? null : shown;
}

/** An error as it may be saved and shown: on one line, without control characters. What looks like a secret is never kept. */
export const errorShown = (text: string): string => masked(text) ?? "its error holds what looks like a secret, so it isn't shown here";
