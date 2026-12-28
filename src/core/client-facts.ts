import type { Factory } from "./factory.ts";
import { sha256 } from "./fsutil.ts";
import type { AffectedPlay } from "./reps.ts";
import type { ClientConfig } from "./schemas.ts";

/**
 * What onboarding knows about one client, in the one shape every part hands to the review sheet (ORCHID-763). Each part
 * (its ideal customers, audiences, reps, field meanings and rules) lives in its own module and keeps its own file in the
 * client's folder, so a fact has one home and the sheet only shows it.
 */

/** One count that speaks against a line. `what` names it from one reading to the next, and `count` is how many records it is about. */
export interface Against {
  what: string;
  count: number;
  /** `off for 12 of 40 companies with a closed-won deal` */
  says: string;
}

/** `confirmed`: a person said yes. `proposed`: a guess with evidence. `gap`: it couldn't be read, and counts as nothing. */
export type FactState = "confirmed" | "proposed" | "gap";

/** Between the answers a person picked by their numbers, each in its own words. */
export const PICKED = "; ";
/** The answers a text picked from a question's own, or null when it is none of them. One of them can hold a "; " itself. */
export function pickedIn(said: string, options: readonly string[]): string[] | null {
  if (options.includes(said)) return [said];
  for (const o of options) {
    const rest = said.startsWith(o + PICKED) ? pickedIn(said.slice(o.length + PICKED.length), options) : null;
    if (rest) return [o, ...rest];
  }
  return null;
}

export interface SheetFact {
  /** Stable within its section, so a correction can name it. */
  key: string;
  /** One plain line a person can judge. */
  says: string;
  /** Where it came from, with its counts. */
  evidence: string;
  state: FactState;
  /** When it was read (ISO). */
  asOf: string;
  /**
   * A `proposed` fact whose evidence is plain: every record agrees, or there was nothing to choose. The sheet shows it as
   * known, without its evidence, and spends its room on the guesses. It still becomes `confirmed` only when a person approves.
   */
  settled?: boolean;
  /**
   * The breakdown behind another line (the sizes behind a profile). The page counts it and `--all` shows it. A gap or a
   * question is on the page whatever this says, and so is every rule. Never set it on a line that says who or what a
   * client leaves out, or that a person has to act on.
   */
  detail?: boolean;
  /** What gw counted that speaks against the line, as the evidence has it too. The page shows it whatever the line's standing. */
  against?: Against[];
  /** Set on a rep nobody has confirmed and Clay doesn't show as active: who that is. A yes says they still work there, so the page says that beside it. */
  stillThere?: string;
  /** The rest of a list the line shortens: every value a field holds, with its count. `--all` shows it, and the page's code covers it. */
  rest?: string;
  /**
   * Set when what is saved isn't shown word for word (a rule that holds somebody's address): a fingerprint of the exact
   * words, so the page's code covers them and a change to them is a change.
   */
  words?: string;
  /**
   * The one question it needs, when the evidence disagrees with what was stated. Without `recommended`, nothing is
   * approved until a person has picked an option. `words`: as above, for an option that isn't shown word for word. `form`:
   * how an answer in a person's own words is written, for a hint that would otherwise show only the option numbers.
   * `meanwhile`: what happens to an owner's work while nobody answers: nobody gets it, or whoever had it keeps it.
   * `several`: more than one of the options may be picked, by their numbers.
   * `counted`: the question repeats counts of the evidence, which move on their own, so `says` and the options tell it from another.
   */
  ask?: { question: string; options: string[]; recommended?: string; words?: string; form?: string; meanwhile?: "held" | "kept"; counted?: true; several?: true };
}

/**
 * Where a section keeps the data it was made from, for `accept`: files can change between the page and the yes, so a part
 * saves from this and never reads them a second time. It holds what the page leaves out (an address in a rule), so it is
 * set by `madeFrom`: not enumerable, and read through a getter, because Bun prints what isn't enumerable too. A spread
 * leaves it behind (`reworded` doesn't), and the page rewords every section, so no sheet shows it when printed.
 */
export const MADE_FROM: unique symbol = Symbol("the data a sheet section was made from");

export interface SheetSection {
  id: "icp" | "audiences" | "reps" | "fields" | "rules";
  title: string;
  facts: SheetFact[];
  /** Changes whenever what a person would approve changes, and only then. */
  hash: string;
  [MADE_FROM]?: unknown;
}

/** The section with the data it was made from. */
export const madeFrom = (section: SheetSection, data: unknown): SheetSection => Object.defineProperty(section, MADE_FROM, { get: () => data, enumerable: false });
/** The section with other words, still holding the data it was made from. */
export const reworded = (section: SheetSection, over: Partial<SheetSection>): SheetSection => madeFrom({ ...section, ...over }, section[MADE_FROM]);

/** What a person's words would save, worked out before the yes, for words that don't say all of it themselves. */
export interface ReadBack {
  /** What saving it would mean, in plain lines a person can say yes to. */
  lines: string[];
  /** The corrections that save exactly that, by fact key: the words to send with the yes. */
  say: Record<string, string>;
  /** What `accept` gets as `corrections.expect` in place of the section's hash, when the part tells this reading apart itself. */
  expect?: string;
}

/** What a part couldn't read, in plain words. `lasting`: true until something changes in Clay, so reading again now finds the same. */
export type Unread = string | { lasting: string };
export const unreadSays = (x: Unread): string => (typeof x === "string" ? x : x.lasting);

/** What a saved reading keeps of where it came from: the client's Clay workspace. */
export const readFrom = (client: Pick<ClientConfig, "clayWorkspaceId">): { workspace?: string } => (client.clayWorkspaceId ? { workspace: client.clayWorkspaceId } : {});
/** Whether a saved reading is of the workspace the client is pinned to now. Another one's fields, deals and people are never shown as this client's. */
export const readHere = (client: Pick<ClientConfig, "clayWorkspaceId">, workspace: string | undefined): boolean => (workspace ?? null) === (client.clayWorkspaceId || null);

export interface ClientPart {
  id: SheetSection["id"];
  /** Reads the client's Clay with free, read-only calls. Returns what it couldn't read. The page reads again for all of it but what is `lasting`. */
  collect(f: Factory, client: ClientConfig): Promise<Unread[]>;
  /** It needs nothing that another part reads or saves, so it is read beside the others, and a correction to one of them doesn't read it again. */
  alone?: true;
  /** When it was last read whole, for a part that is also read elsewhere (`gw client reps`, Plan): what an earlier read for the page couldn't give is out of date then. */
  readAt?(f: Factory, clientId: string): string | null;
  /** Null until something was collected. */
  section(f: Factory, clientId: string): SheetSection | null;
  /**
   * Records a person's yes, with their corrections by fact key. Throws on a key it doesn't have. `shown` is the section
   * exactly as it was on the page the person approved: a part saves nothing that isn't in it, and saves it from the data
   * the section was made from (`MADE_FROM`). A part whose section has none is handed the yes only while its section still
   * has the hash that was shown. `preview`: nothing of the client's is saved, this is the copy a person is shown first, and
   * it has no Clay login. What Clay says now is then what the page read (`shown`); only the yes itself asks Clay again. Returns the plays it means
   * something for, and what Clay says otherwise that it settled, to tell once it is saved.
   */
  accept(f: Factory, clientId: string, corrections: Record<string, string>, by: string, shown?: SheetSection, preview?: boolean): { plays: readonly AffectedPlay[]; settled?: readonly string[] } | void;
  /**
   * What these corrections would save, when the words alone don't say it (a count Clay has to make, a name that was
   * guessed at). Null when they do. The sheet shows it and takes the yes afterwards. It saves nothing a play reads, may
   * make free reads the first time, and answers the same words on the same page with the same reading and no call.
   */
  readBack?(f: Factory, clientId: string, corrections: Record<string, string>, shown: SheetSection): ReadBack | null;
  /** Its lines hold names or addresses of people (the client's reps): the page shows them, and no file a person commits keeps them. */
  private?: true;
  /**
   * Fact keys whose correction makes everything read so far out of date (which deals are new business). The sheet hands
   * such a correction over alone, collects this part and those after it again, and shows the new page; nothing is
   * approved on the old counts.
   */
  rereads?: readonly string[];
  /** More of them, by what was typed: the keys whose correction makes counts of this page out of date (which stages are won, for a customer field). */
  rereadsFor?(shown: SheetSection, corrections: Record<string, string>): string[];
  /** Whether what was read no longer covers what the client's files name (another field mapped since), so the page reads it again first. */
  stale?(f: Factory, clientId: string): boolean;
  /** Standards this part writes itself (`icp.company.default`). The rules never adopt or show research's proposal for one. */
  standards?: readonly string[];
  /** The part checks what was approved itself: the page passes back the `hash` of the section it showed, as `corrections.expect`. */
  expects?: true;
}

/**
 * The hash of a section's facts: what a person reads as true (`says`), a question, and whether it is known at all.
 * Evidence, counts, dates, `settled` and `detail` are left out, and so is the step from `proposed` to `confirmed`: approving the sheet, or a
 * count that moved, is no change to approve again. Exact words that aren't shown (`words`) count like the ones that are.
 */
export function factsHash(facts: readonly SheetFact[]): string {
  return sha256(facts.map((x) => JSON.stringify([x.key, x.says, x.state === "gap", x.ask ?? null, ...(x.words ? [x.words] : [])])));
}
