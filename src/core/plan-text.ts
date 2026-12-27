import { visible } from "./reasons.ts";
import { CLAY_ID, findSecrets, HIDDEN, looksGenerated, plain, SALESFORCE_ID, SIGNS_IN, strength, UUID } from "./secrets.ts";

/**
 * The approved plan's own words, as a person reads them at Gate B (ORCHID-796). A value is left out for its shape only:
 * a known key, or a run that mixes letters with digits. Where it stands ("token:", "session:") only lowers how long it
 * must be. So no plain word is ever left out, in any language and with any marks around it: "token: **never** stops the
 * run" has to reach the person as it is. Errors from outside are held to stricter rules (`masked` in secrets.ts).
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
const MIXED = /(?=[^\p{L}]*\p{L})(?=[^\p{N}]*\p{N})[\p{L}\p{N}]+/u;

/** The part of `piece` that looks like a secret by itself, as its place in it. `named`: it stands where a secret does, so a shorter one counts. */
function secretIn(piece: string, named: boolean): [start: number, end: number] | null {
  let [start, end] = [0, piece.replace(/[-_.]+$/, "").length];
  if (named && UUID.test(piece)) return [0, end];
  // A plain word at either end of it stays: "never-9fQ2xYz81LmN0pQr".
  for (let m = WORD_BEFORE.exec(piece.slice(start, end)); m; m = WORD_BEFORE.exec(piece.slice(start, end))) start += m[0].length;
  for (let m = WORD_AFTER.exec(piece.slice(start, end)); m; m = WORD_AFTER.exec(piece.slice(start, end))) end -= m[0].length;
  const value = piece.slice(start, end);
  if (UUID.test(value) || CLAY_ID.test(value) || SALESFORCE_ID.test(value)) return null;
  const mixed = value.split(/[^\p{L}\p{N}]+/u).filter((run) => MIXED.test(run) && !NUMBERED_WORD.test(run));
  const secret = named ? mixed.length > 0 && value.length >= 7 && (strength(value) > 0 || looksGenerated(value) || mixed.length > 1) : mixed.some((run) => run.length >= 16);
  return secret ? [start, end] : null;
}

/** A name that signs in and what stands between it and its value: marks, quotes, a line break. */
const NAMED = new RegExp(`(?<![A-Za-z0-9_-])(?:${SIGNS_IN}|pass(?:phrase|code)|bearer|basic)[*_\`~"'\\\\)\\]]{0,6}[ \\t]{0,5}(?:=>|:=|[:=,]|(?=[ \\t]))[ \\t]{0,20}(?:\\n[ \\t]{0,20})?`, "gi");
const COOKIES = /(?<![A-Za-z0-9_-])(?:set-)?cookie["']?[ \t]{0,5}[:=][^\n]{1,4000}/gi;
const QUERY_VALUE = /(?<=[?&#;][A-Za-z0-9_.~%[\]-]{1,80}=)[^\s&#"'<>\\)]+/g;
/** `user:password@host`, without `https://` before it. */
const LOGIN = /(?<![^\s"'<>(])(?!mailto:)[^\s"'<>:@/]{1,200}:([^\s"'<>@]{1,400})(?=@[\w[])/g;
const KEY_BLOCK = /-----BEGIN [^\n]{0,80}-----\n([\s\S]{1,20000}?)(?=-----END )/g;
/** How far after its name a value is looked for: a few words, as long as each looks like a part of it. */
const MOST_PARTS = 8;

function placesIn(text: string): [start: number, end: number][] {
  const out: [number, number][] = [];
  const pieces = (start: number, end: number, named: boolean) => {
    let any = false;
    for (const m of text.slice(start, end).matchAll(named ? PIECE : RUN)) {
      const at = secretIn(m[0], named);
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
    else if (certain && found.split(/[^\p{L}\p{N}]+/u).some((run) => MIXED.test(run) && !NUMBERED_WORD.test(run))) out.push([start, end]);
    else pieces(start, end, true);
  }
  for (const m of text.matchAll(NAMED)) {
    const from = m.index + m[0].length;
    const line = text.slice(from, from + 4000).split("\n", 1)[0]!;
    for (const word of [...line.matchAll(/\S+/g)].slice(0, MOST_PARTS)) if (!pieces(from + word.index, from + word.index + word[0].length, true) && /[\p{L}\p{N}]/u.test(word[0])) break;
  }
  for (const rule of [COOKIES, QUERY_VALUE]) for (const m of text.matchAll(rule)) pieces(m.index, m.index + m[0].length, true);
  for (const m of text.matchAll(LOGIN)) if (secretIn(m[1]!, true)) out.push([m.index, m.index + m[0].length]);
  for (const m of text.matchAll(KEY_BLOCK)) {
    const from = m.index + m[0].length - m[1]!.length;
    for (const l of m[1]!.matchAll(/[A-Za-z0-9+/=]{16,}/g)) if (MIXED.test(l[0])) out.push([from + l.index, from + l.index + l[0].length]);
  }
  pieces(0, text.length, false);
  return out;
}

/** The lines of a plan or a contract, each as it is written, but without what looks like a secret and without control characters. As many as were given. */
export function planTexts(lines: readonly string[]): PlanText[] {
  const clean = lines.map((l) => visible(l.replaceAll("\t", "    ")));
  // A sign the rules read as a line break would move every line after it.
  let text = clean.map((l) => plain(l).replaceAll("\n", " ")).join("\n");
  const was = text.split("\n");
  // What is left out may have stood between a name and another value, so it is read again.
  for (let again = 0, at = placesIn(text); at.length && again < 5; again++, at = placesIn(text)) {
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
  const out = text.split("\n");
  // A line nothing was taken from keeps its own dashes and spaces.
  return clean.map((l, i) => (out[i] === was[i] ? { text: l, hidden: false } : { text: out[i]!, hidden: true }));
}
