import { addressesNamed } from "./kept-addresses.ts";
import { fingerprintOf } from "./integrity.ts";
import type { Factory } from "./factory.ts";
import type { GateDecision } from "./gates.ts";
import { type PlayRef, refString } from "./play.ts";
import { isReady } from "./ready-reason.ts";
import { oneLine } from "./reasons.ts";

/**
 * A reason in the person's own words (ORCHID-793). gw never judges what it means: "only the US accounts" and "please
 * don't" are recorded like any other reason, and what the gate showed goes ahead all the same. So every one of them is
 * shown back once with that said, and counts only after a second, explicit yes to exactly those words. gw's own
 * reasons say nothing but what is accepted, so they need no second yes.
 */

/** The reason gw writes itself for a plan whose past results nobody has. It says what the person does, never why. */
export const WITHOUT_RESULTS = "Going ahead without past results";

export interface OwnReason {
  flag: "--waive-gold" | "--accept-unverified" | "--accept-failed";
  words: string;
}
type Reasons = Pick<GateDecision, "waiveGold" | "acceptUnverified" | "acceptFailed">;

/** The reasons of an approval that are somebody's own words, not gw's. */
export function ownReasons(d: Reasons): OwnReason[] {
  const all: OwnReason[] = [
    { flag: "--waive-gold", words: d.waiveGold ?? "" },
    { flag: "--accept-unverified", words: d.acceptUnverified ?? "" },
    { flag: "--accept-failed", words: d.acceptFailed ?? "" },
  ];
  return all.filter(({ flag, words }) => words.trim() && !(flag === "--waive-gold" ? oneLine(words) === WITHOUT_RESULTS : isReady(flag, words)));
}

/** What a reason does, said before the words are typed and again with them. */
export function changesNothing(gate: "A" | "B"): string {
  return `A reason is only kept on record. It limits and delays nothing: ${gate === "B" ? "everything shown goes live right away" : "Build starts right away, on everything shown"}.`;
}

/**
 * The value of `--confirm`: the person's yes to exactly these words on exactly this review, and to the email addresses in
 * them that they were told of. Other words, another review, or an address nobody named to them make another one. It is made with the factory's secret, so only the refusal that shows the words back has it.
 */
export const confirmToken = (f: Factory, ref: PlayRef, gate: "A" | "B", hash: string, own: readonly OwnReason[]): string =>
  fingerprintOf(f.root, JSON.stringify(["own reason", refString(ref), gate, hash, ...own.map((x) => [x.flag, oneLine(x.words)]), ...addressesNamed(f, ref, own.map((x) => x.words)).addresses.map((x) => ["address", x])])).replace(/^\w+:/, "").slice(0, 12);

/** Whether the person said yes to these words after gw showed them back: the token of the printed command, or the words themselves from the popup and the board. */
export function isConfirmed(f: Factory, ref: PlayRef, d: Pick<GateDecision, "gate" | "confirmed" | "expectedArtifactHash">, own: readonly OwnReason[]): boolean {
  if (!own.length) return true;
  const { confirmed, expectedArtifactHash: hash } = d;
  if (typeof confirmed === "string") return hash !== undefined && confirmed.trim() === confirmToken(f, ref, d.gate, hash, own);
  return own.every((x) => confirmed?.includes(x.words));
}
