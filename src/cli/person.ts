import { FactoryError } from "../core/factory.ts";
import { type ApprovalFlags, ReasonShown } from "../core/gates.ts";
import { PersonNeeded } from "../core/live-lists.ts";
import { AddressError } from "../core/kept-addresses.ts";
import { inStage } from "../core/questions.ts";
import type { Asker } from "../herdr/interactive.ts";
import { refusalPrinted } from "../core/printed.ts";
import { visible } from "../core/reasons.ts";
import { termWidth, wrap, yellow } from "./format.ts";
import { ttyAsker } from "./tty.ts";
import { yesOr } from "./yes.ts";

export interface Terminal {
  tty: boolean;
  ask: () => Asker;
  print: (line: string) => void;
}
const here = (): Terminal => ({ tty: process.stdin.isTTY === true, ask: ttyAsker, print: (l) => console.error(l) });

/**
 * Runs a command that may need a person's yes (PersonNeeded), and asks each question at the terminal. Without one it is
 * refused, whatever flags were given. A yes covers what was shown: a second PersonNeeded means it changed since. Null: a no.
 */
export async function asPerson<T>(run: (agreed?: string) => T, at: Terminal = here()): Promise<T | null> {
  let need: PersonNeeded;
  try {
    return run();
  } catch (e) {
    if (!(e instanceof PersonNeeded) || !at.tty) throw e;
    need = e;
  }
  for (const l of need.lines) for (const x of wrap(visible(l), termWidth())) at.print(yellow(x));
  const asker = at.ask();
  try {
    for (const q of need.questions) {
      if (yesOr(await asker.question(`${visible(q)} [y/N] › `), false)) continue;
      at.print("No action was performed.");
      return null;
    }
  } finally {
    asker.close();
  }
  try {
    return run(need.shown);
  } catch (e) {
    if (e instanceof PersonNeeded) throw new FactoryError("What this would start changed in Clay while you were deciding, so no action was performed. Run it again to see what is different.");
    throw e;
  }
}

/**
 * Runs a command that keeps a person's words. An address in them that gw doesn't save on its own judgment (AddressError)
 * is asked about once at the terminal, and `address` then holds the lines their yes was about. Null: a no.
 */
export async function askingOfAddresses<T>(run: (address: readonly string[]) => T | Promise<T>, at: Terminal = here()): Promise<T | null> {
  let said: readonly string[] = [];
  for (;;) {
    try {
      return await run(said);
    } catch (e) {
      if (!(e instanceof AddressError) || !at.tty || inStage()) throw e;
      for (const x of wrap(visible(e.why), termWidth())) at.print(yellow(x));
      const asker = at.ask();
      try {
        if (!yesOr(await asker.question(e.question), false)) {
          for (const x of wrap(`Nothing was saved. ${visible(e.onList)}`, termWidth())) at.print(x);
          return null;
        }
      } finally {
        asker.close();
      }
      said = [...said, ...e.lines];
    }
  }
}

/**
 * Runs an approval that may hold a reason in the person's own words (ReasonShown). At a terminal gw shows what it accepts
 * and the reason, word for word, and asks once, naming everything the yes accepts: it approves exactly what the printed command would. Enter is a no. Without
 * a terminal the refusal stands, with that command. Null: a no.
 */
export async function withReason<T>(run: (yes: ApprovalFlags) => Promise<T | null>, at: Terminal = here()): Promise<T | null> {
  let back: ReasonShown;
  try {
    return await run({});
  } catch (e) {
    if (!(e instanceof ReasonShown) || !e.yes || !at.tty) throw e;
    back = e;
  }
  for (const l of back.shown.split("\n")) for (const x of wrap(visible(l), termWidth())) at.print(yellow(x));
  refusalPrinted(back);
  const asker = at.ask();
  let yes: boolean;
  try {
    // The question names all of it: the yes accepts more than the reason explains.
    const { accepts } = back;
    const what = accepts.length ? `, accepting ${accepts.length === 1 ? "" : `${accepts.length} things: `}${visible(accepts.join("; "))}` : "";
    yes = yesOr(await asker.question(`Approve with that on record${what}? [y/N] › `), false);
  } finally {
    asker.close();
  }
  if (yes) return run(back.yes!);
  at.print("Nothing was approved.");
  return null;
}
