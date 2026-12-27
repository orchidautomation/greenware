import { type AgreedAtGate, type AgreedItem, inQuotes, type NotIn } from "./agreed.ts";

/**
 * What a person reads at Gate A about everything they asked for or agreed to. The data is agreed.ts's (AgreedAtGate); only
 * its wording is here, so a gate screen can set it out in its own way.
 */
export interface AgreedSays {
  /** How many have a place, and that nothing more was checked. */
  count: string;
  /** What they have to see before a yes, one line each. */
  marked: string[];
  /** What this client has no data for: a fact, not a fault. */
  facts: string[];
}

export const AGREED_UNCHECKED = "This plan doesn't say whether it leaves out anything you asked for or agreed to, so gw didn't check that. Compare it with your idea and your answers before you approve";
const ONLY_NAMED = "; gw didn't check that the plan does what you asked";

const stop = (s: string) => s.replace(/[.\s]+$/, "");

/** An item in the person's own words, always whole: a part of a sentence can say the opposite of the sentence. */
function itemSaid(item: AgreedItem): string {
  const who = { idea: "your idea says", reading: "the reading of your idea says", answer: "you said", default: "you took the default" }[item.from];
  return `${who} ${inQuotes(item.said)}${item.asked ? ` (asked: ${item.asked.replace(/"/g, "'")})` : ""}`;
}
/** Which part of it is meant, after the whole. */
const partOf = (words: string | undefined, items: readonly AgreedItem[]) => (words && words.trim() !== items[0]?.said ? `. This is about one part of it: ${inQuotes(words)}` : "");
const notIn = (x: NotIn) => `${x.items.map(itemSaid).join("; ")}${partOf(x.words, x.items)}`;

export function agreedSays(a: AgreedAtGate): AgreedSays {
  const things = `${a.total} things you asked for or agreed to`;
  return {
    count: a.state === "unchecked" ? `${AGREED_UNCHECKED}.` : a.state === "all" ? `The plan names a place for each of the ${things}${ONLY_NAMED}.` : `The plan names a place for ${a.placed} of the ${things}${ONLY_NAMED}. Read these:`,
    marked: [
      ...a.leftOut.map((x) => `Left out: ${notIn(x)}. The plan's reason: ${stop(x.reason)}`),
      ...a.disputed.map(({ item, words, stage, says, reason, places }) => {
        const [who, whose] = stage === "spec" ? ["The spec", "The spec's"] : ["Research", "Research's"];
        return `${who} ${says === "leftOut" ? "leaves this out" : "says this client has no data for this"}, and the plan names a place for it: ${itemSaid(item)}${partOf(words, [item])}. ${whose} reason: ${stop(reason)}. The plan's place: ${places.map(inQuotes).join(", ")}`;
      }),
      ...a.underHeading.map(({ item, heading, text }) => `Named under a heading, which gw doesn't count as a place: ${itemSaid(item)}. Under ${inQuotes(heading)} the plan says: ${inQuotes(stop(text))}`),
      ...a.changedSince.map(({ what, how }) => `${what === "breakdown.json" ? "How your idea was read" : what} was changed in the play's files after you agreed to it (${stop(how)}). What you read here is what you agreed to, and gw puts it back before the next stage`),
      ...a.unstated.map((stage) => `gw no longer has what ${stage === "spec" ? "the spec" : "Research"} said about the things you asked for or agreed to, so it can't show you whether ${stage === "spec" ? "the spec" : "Research"} left one out`),
      ...a.unsaid.map((x) => `The plan doesn't say where this is, or that it is left out: ${itemSaid(x)}`),
    ],
    facts: a.outOfReach.map((x) => `This client has no data for this: ${notIn(x)}. ${stop(x.reason)}`),
  };
}

/** What a yes covers here: everything of theirs that isn't simply in the plan. */
export const notInPlan = (says: AgreedSays | undefined): string[] => (says ? [...says.marked, ...says.facts] : []);
