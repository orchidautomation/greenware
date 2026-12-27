import { oneLineOf } from "./open-settings.ts";

/**
 * Whether a person's to-do that only has words asks them for a value (ORCHID-770). Plans before v0.21 had no `setting`
 * to say so: "Give the Salesforce User Id that gets …" looked like any other to-do. `unsure` is an answer of its own:
 * it is said to the person with the to-do's words, never read as "no value needed", and it stops nothing.
 */
export type AsksValue = "yes" | "no" | "unsure";

/** What a person types: an id, an address, a name. */
const VALUE = /\b(?:ids?|urls?|links?|e-?mails?|address(?:es)?|names?|numbers?|domains?|handles?|dates?|amounts?|thresholds?|percentages?|values?|codes?|slugs?)\b/i;
/** A credential is never recorded, so no command may ask for one. */
const SECRET = /\b(?:passwords?|secrets?|api[ -]?keys?|tokens?|credentials?)\b/i;
const FILE = /\b[\w-]+\.(?:csv|tsv|jsonl?|xlsx?|pdf|md|txt)\b|<file>/i;
const GIVES = /^(?:please )?(?:give|supply|provide|send|share|paste|enter|copy|get|find|look up|specify|note)\b/i;
const SAYS = /^(?:please )?(?:tell (?:us|me|greenware|gw)|specify|name the|name an?|choose|pick|(?:decide|confirm|say) (?:which|who|what|where|how (?:many|much)))\b/i;
const NOUN = /^(?:the|an?|your|its|their|which|what|who)\b/i;
/** Something done in Clay or elsewhere, with nothing to hand over. */
const DOES = /^(?:please )?(?:re)?(?:connect|load|import|upload|sync|fill|add|put|save|enrol|enroll|confirm|check|verify|review|read|log ?in|log in|sign in|enable|activate|turn on|resume|pause|point|install|invite)\b/i;

export function asksValue(what: string): AsksValue {
  const text = oneLineOf(what);
  if (SECRET.test(text)) return "no";
  const clauses = text.split(/[.;,]\s+|\s+(?:and|or|then)\s+/i).map((c) => c.trim()).filter(Boolean);
  if (clauses.some((c) => !FILE.test(c) && (SAYS.test(c) || (GIVES.test(c) && VALUE.test(c))))) return "yes";
  // "The Salesforce User Id that gets …": the value itself, named.
  if (NOUN.test(text) && VALUE.test(clauses[0]!)) return "yes";
  return DOES.test(text) ? "no" : "unsure";
}

/** What a printed command takes the person's answer with. */
export const ANSWER = "--value '<your answer>'";
