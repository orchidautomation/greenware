import { FactoryError } from "./factory.ts";

const ACKNOWLEDGEMENTS = new Set([
  "ok", "okay", "k", "kk", "yes", "y", "yep", "yeah", "yup", "sure", "fine", "good", "great", "right", "correct", "approve", "approved", "agree", "agreed", "accept", "accepted",
  "lgtm", "ack", "acknowledged", "noted", "proceed", "go", "ahead", "ship", "it", "looks", "sounds", "all", "as", "is", "done", "na", "none", "nothing", "skip", "waive", "waived", "please", "pls", "thanks", "thx",
]);

/** True for text that says nothing a stage could act on: "ok", "yes", "fine", "looks good", "n/a", a stray character. A ruling, waiver or acceptance reason must be more. */
export function isBareAcknowledgement(text: string): boolean {
  const words = text.toLowerCase().replace(/n\/a/g, "na").split(/[^a-z0-9]+/).filter(Boolean);
  return words.join("").length < 3 || words.every((w) => ACKNOWLEDGEMENTS.has(w));
}

/** Refuses a person's justification that is only an acknowledgement. `what` names the flag or field for the message. */
export function requireSubstance(text: string, what: string): void {
  if (isBareAcknowledgement(text)) throw new FactoryError(`${what} needs more than an acknowledgement (got "${text.trim()}"): say what you decide, or the reason, in words a later stage can act on.`);
}
