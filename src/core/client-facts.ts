import type { Factory } from "./factory.ts";
import type { ClientConfig } from "./schemas.ts";

/**
 * What onboarding knows about one client, in the one shape every part hands to the review sheet (ORCHID-763). Each part
 * (its ideal customers, audiences, reps, field meanings and rules) lives in its own module and keeps its own file in the
 * client's folder, so a fact has one home and the sheet only shows it.
 */

/** `confirmed`: a person said yes. `proposed`: a guess with evidence. `gap`: it couldn't be read, and counts as nothing. */
export type FactState = "confirmed" | "proposed" | "gap";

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
   * The one question it needs, when the evidence disagrees with what was stated. Without `recommended` nothing
   * is approved until a person picks. `form` is how an answer in their own words is written, for a hint that would else show only the option numbers.
   */
  ask?: { question: string; options: string[]; recommended?: string; form?: string };
}

export interface SheetSection {
  id: "icp" | "audiences" | "reps" | "fields" | "rules";
  title: string;
  facts: SheetFact[];
  /** Changes whenever what a person would approve changes, and only then. */
  hash: string;
}

export interface ClientPart {
  id: SheetSection["id"];
  /** Reads the client's Clay with free, read-only calls. Returns what it couldn't read, in plain words. */
  collect(f: Factory, client: ClientConfig): Promise<string[]>;
  /** Null until something was collected. */
  section(f: Factory, clientId: string): SheetSection | null;
  /** Records a person's yes, with their corrections by fact key. Throws on a key it doesn't have. `after`: what to print once it is saved. */
  accept(f: Factory, clientId: string, corrections: Record<string, string>, by: string): { after: string[] } | void;
}
