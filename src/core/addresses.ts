/**
 * What reads as an email address in what a person types, and the addresses typed in this process that nobody has judged
 * yet (ORCHID-793). Every file of a factory is written by `writeAtomic` or `appendJsonl` (fsutil.ts), and both ask here
 * first: a typed address that the caller forgot to ask about is refused before the file changes. Who judges it, and by
 * which rule, is kept-addresses.ts, which this file can't import.
 */
const AT = "[@＠﹫]";
/** What ends an address on either side, in a sentence or a command. */
const STOP = "\\s\"'`<>()\\[\\]{}|=;,:";
const ONE = new RegExp(`[^${STOP}@＠﹫]+${AT}[^${STOP}@＠﹫]+`, "gu");
/** With spaces around the sign: "riley @ acme.example". A time or a handle ("lunch @ noon") has no dotted end. */
const SPACED = new RegExp(`[^${STOP}@＠﹫]+\\s*${AT}\\s*[\\p{L}\\p{N}-]+(?:\\s?[.．。]\\s?[\\p{L}\\p{N}-]{2,})+`, "gu");
/** Broken right after the sign, by a line's end or a semicolon: "riley@;acme.example". */
const BROKEN = new RegExp(`[^${STOP}@＠﹫]+${AT}[\\s;,]+[\\p{L}\\p{N}-]+(?:[.．。][\\p{L}\\p{N}-]{2,})+`, "gu");
/** Anything else with the sign inside a word: gw can't tell what it is, so it counts as an address. */
const LOOSE = new RegExp(`\\S+${AT}\\S+`, "gu");
const PLAIN = /[a-z0-9._%+'-]+@(?:[a-z0-9-]+\.)+[a-z0-9-]{2,}/;
/** Scripts written without spaces, so a word may stand right beside the address. */
const NO_SPACES = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}ー]*$/u;

export const plainly = (typed: string): string => {
  const text = typed.normalize("NFKC").toLowerCase().replace(/[\s\p{Cf}]/gu, "").replace(/@[;,]+/g, "@").replace(/^\p{P}+|\p{P}+$/gu, "");
  const inside = PLAIN.exec(text);
  return inside && NO_SPACES.test(text.replace(inside[0], "")) ? inside[0] : text;
};

/** Each address in the text, where it stands and as it compares with another. */
export function addressesAt(text: string): { start: number; end: number; address: string }[] {
  const found: { start: number; end: number; address: string }[] = [];
  if (!/[@＠﹫]/.test(text)) return found;
  for (const rule of [ONE, SPACED, BROKEN, LOOSE]) {
    for (const m of text.matchAll(rule)) {
      const start = m.index;
      const end = start + m[0].length;
      if (!found.some((x) => x.start < end && start < x.end)) found.push({ start, end, address: plainly(m[0]) });
    }
  }
  return found.sort((a, b) => a.start - b.start);
}

export const addressesIn = (text: string): string[] => addressesAt(text).map((x) => x.address);

/** The line or answer an address stands in; both lines, where it is broken over two. */
export function lineAround(text: string, start: number, end: number): string {
  const from = Math.max(text.lastIndexOf("\n", start - 1), text.lastIndexOf(";", start - 1)) + 1;
  const to = text.slice(end).search(/[\n;]/);
  return text.slice(from, to < 0 ? text.length : end + to).trim();
}

/** Each address typed in this process and not judged yet, with the words it stood in. */
const waiting = new Map<string, string>();
type Judge = (path: string, content: string, waiting: ReadonlyMap<string, string>, added: boolean) => void;
let judge: Judge | null = null;
export const judgedBy = (fn: Judge): void => void (judge = fn);

/** Remember what a person typed until somebody judges the addresses in it. Every place that takes their words calls this, before anything is done with them. */
export function hear(text: string | null | undefined): void {
  if (text) for (const address of addressesIn(text)) waiting.set(address, text);
}
/** These were judged: nobody has to be asked about them, or a person said that they belong there. */
export const settle = (texts: readonly (string | null | undefined)[]): void => texts.forEach((x) => x && waiting.size && addressesIn(x).forEach((address) => waiting.delete(address)));
/**
 * All that was typed here was saved or refused: the check covers a person's words until then, never what a stage or a
 * later decision writes. Called where a process goes on after it: to run stages (runHere), or to the next thing on the
 * board or in a popup.
 */
export const forget = (): void => waiting.clear();

/** Called with what a file is about to hold, before anything of it is written. `added`: it goes behind what is there. */
export function beforeWrite(path: string, content: string, added = false): void {
  if (!waiting.size) return;
  if (!judge) throw new Error("An address was typed and nothing can judge it: import kept-addresses.ts where the words come in.");
  judge(path, content, waiting, added);
}
