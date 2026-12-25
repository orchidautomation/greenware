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
 * What another command keeps of the flags typed with this one: how it goes on, and, where it repeats the person's words
 * (`sameWords`), that those hold no secret. Words they still have to write were read by nobody.
 */
export function goOnWords(typed: readonly TypedFlag[] | undefined, sameWords: boolean): string {
  const kept: readonly string[] = sameWords ? ["not-a-secret", ...GO_ON] : GO_ON;
  return flagWords((typed ?? []).filter(([name]) => kept.includes(name)));
}
