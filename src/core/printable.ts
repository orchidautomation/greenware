/**
 * Text gw didn't write (a client's name, a pasted idea, a path) on its way to a terminal: control characters taken out
 * for display, and quoted so a printed command does what it says when pasted. What is saved is never changed here.
 */

/** Everything a terminal could act on: C0 and C1 controls, DEL, and the marks that reorder text. Newlines and tabs too, unless kept. */
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g;

/** `s` on one line, safe to print. */
export function printable(s: string): string {
  return s.replace(/\s+/g, " ").replace(CONTROL, "").trim();
}

/** "a", "a or b", "a, b or c". */
export const listed = (names: readonly string[], word: "and" | "or"): string => (names.length < 2 ? (names[0] ?? "") : `${names.slice(0, -1).join(", ")} ${word} ${names.at(-1)}`);

/** `s` as one shell word that is always quoted: double quotes, or single ones when the shell would act on what's inside. */
export function quoted(s: string): string {
  const clean = s.replace(/\r\n?/g, "\n").replace(CONTROL, (c) => (c === "\n" || c === "\t" ? c : ""));
  return /["$`\\!\n]/.test(clean) ? `'${clean.replaceAll("'", "'\\''")}'` : `"${clean}"`;
}

/** `s` as one shell word, quoted only when it has to be. */
export function shellArg(s: string): string {
  return /^[A-Za-z0-9_@%+:,./-][A-Za-z0-9_@%+=:,./-]*$/.test(s) ? s : quoted(s);
}
