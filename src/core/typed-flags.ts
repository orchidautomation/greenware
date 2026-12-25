/** The flags a person typed, carried into the commands a refusal prints: a line that drops `--no-run` runs what they held back. */
import { oneLine, quoteArg } from "./reasons.ts";

/** One flag as typed: its name without the dashes, and its value when it takes one. */
export type TypedFlag = readonly [name: string, value?: string];

/** How a command that moves a play goes on: every one of them takes these, so they go into whatever such command gw prints next. */
export const GO_ON = ["no-run", "json", "detach"] as const;

/** Flags for a command line, each after a space; "" for none. */
export function flagWords(flags: readonly TypedFlag[]): string {
  return flags.map(([name, value]) => ` --${name}${value === undefined ? "" : ` ${/^[\w.:/-]+$/.test(value) ? value : quoteArg(oneLine(value))}`}`).join("");
}

/**
 * Whether `--not-a-secret` may go along with a printed command's words: only when every one of them is there to read. A
 * `<…>` or an ellipsis gw left to fill in, or no words at all where the command needs some, was read by nobody.
 */
export const canVouch = (words: string | undefined): boolean => words !== undefined && !/<[^<>]+>|"\s*(?:…|\.{3})\s*"/.test(words);

/** The typed flags a printed command keeps, given its words. */
export function keptFlags(typed: readonly TypedFlag[] | undefined, words: string | undefined): TypedFlag[] {
  return (typed ?? []).filter(([name]) => name !== "not-a-secret" || canVouch(words));
}

/** What another command keeps of the flags typed with this one: how it goes on, and that its `words` hold no secret. */
export function goOnWords(typed: readonly TypedFlag[] | undefined, words?: string): string {
  const carried: readonly string[] = ["not-a-secret", ...GO_ON];
  return flagWords(keptFlags(typed, words).filter(([name]) => carried.includes(name)));
}
