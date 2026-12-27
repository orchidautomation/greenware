/**
 * Whether a name or a value looks like it says somebody must not be contacted (ORCHID-746). `yes` is only for words that say
 * a person asked, or that contact is forbidden: a field or a value with them is left out by proposal. Any other word that
 * sounds like it makes a question of it. A person sees every list and field, so a word that is missing here costs them a
 * look, never an opt-out. Nothing here decides that somebody may be contacted.
 */
import { oneLine } from "./reasons.ts";

/** Letters of other scripts drawn like Latin ones: a pasted "Dо nоt cоntact" must read as what it looks like. */
const LOOKS_LIKE: Record<string, string> = {
  а: "a", в: "b", е: "e", ё: "e", һ: "h", н: "h", і: "i", ї: "i", ј: "j", к: "k", ӏ: "l", м: "m", о: "o", р: "p", ԛ: "q", г: "r", ѕ: "s", т: "t", у: "y", ү: "y", х: "x", ԝ: "w", с: "c", ԁ: "d", п: "n", ц: "u", ь: "b",
  α: "a", β: "b", ε: "e", η: "n", ι: "i", κ: "k", μ: "u", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x", ϲ: "c", ζ: "z",
  ı: "i", ɡ: "g", ᴅ: "d", ɴ: "n", ᴄ: "c", ᴏ: "o", ᴜ: "u", ʙ: "b", ѵ: "v",
};
/** Capitals that look like another letter than their small form does. */
const CAPITALS: Record<string, string> = { Н: "H", В: "B", Р: "P", С: "C", У: "Y", Η: "H", Μ: "M", Ν: "N", Υ: "Y", Ρ: "P", Χ: "X", Τ: "T" };
const NOT_ACCENTS: Record<string, string> = { ł: "l", ø: "o", đ: "d", ß: "ss", æ: "ae", œ: "oe" };
const latin = (s: string) =>
  [...s].map((c) => {
    const small = c.toLowerCase();
    return CAPITALS[c] ?? (LOOKS_LIKE[small] === undefined ? c : c === small ? LOOKS_LIKE[small] : LOOKS_LIKE[small].toUpperCase());
  }).join("");

/** A name as its words, in small letters: one form for every width, accent, joiner, case and separator. */
export function spaced(name: string): string {
  return latin(oneLine(name).normalize("NFKC").replace(/[\p{Cf}\u034f\ufe00-\ufe0f]/gu, ""))
    .replace(/(?<!\p{L})(?:\p{L}\.){2,}\p{L}?(?!\p{L})/gu, (m) => m.replaceAll(".", ""))
    .replace(/(?<!\p{L})don\s?['’‘`´ʼ′]?\s?t(?!\p{L})/giu, "do not")
    .replace(/(\p{Ll})(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu}{2,})(\p{Lu}\p{Ll}{2,})/gu, "$1 $2")
    .replace(/(\p{L})(\p{N})/gu, "$1 $2")
    .replace(/(\p{N})(\p{L})/gu, "$1 $2")
    .normalize("NFKD")
    .replace(/(?<=\p{Script=Latin})\p{M}+/gu, "")
    .normalize("NFC")
    .toLowerCase()
    .replace(/[łøđßæœ]/g, (c) => NOT_ACCENTS[c]!)
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    // "D N C" and "D-N-C" are "dnc".
    .replace(/(?<![\p{L}\p{N}])(?:\p{L} ){2,}\p{L}(?![\p{L}\p{N}])/gu, (m) => m.replaceAll(" ", ""));
}

const any = (alternatives: string[]) => new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives.join("|")})(?![\\p{L}\\p{N}])`, "u");
const TOUCH = "(?:contact|e ?mail|mail|call|phone|text|sms|message|disturb|market|solicit)";

const CLEAR = any([
  `do not ${TOUCH}\\p{L}*`, `never ${TOUCH}`, "dn[cd]s?", "opt(?:s|ed|ing)? ?outs?", "unsub\\p{L}*", "hard ?bounc\\p{L}*",
  "nicht (?:mehr )?kontakt\\p{L}*", "abgemeld\\p{L}*",
  "ne (?:pas|plus) contact\\p{L}*", "desinscri\\p{L}*", "desabonn\\p{L}*",
  "no contact[ae]\\p{L}+", "dad[oa]s? de baja", "nao contat\\p{L}*", "non contatt\\p{L}*", "niet (?:meer )?(?:contact|benader)\\p{L}*", "uitgeschreven\\p{L}*",
]);
const LIKELY = any([
  // Also a name Clay cut short: "Do not cont…". "Do not use" and the like say what to do with the list, not with who is on it.
  "do not (?!(?:use|edit|delete|remove|touch|archive|change|sync|share|run|enrich)(?!\\p{L}))\\p{L}+", "do not$",
  `never ${TOUCH}\\p{L}+`,
  // Who keeps such a list, and why, isn't said: it may hold competitors, customers, or everybody one campaign was done with.
  "suppress\\p{L}*", "(?:block|black|deny) ?list\\p{L}*", "sperrliste\\p{L}*", "bounced?",
  "blocked", "gesperrt\\p{L}*", "exclu(?:de|des|ded|sions?)",
  "no (?:more |further )?(?:contact|outreach|marketing|mailings?|calls|emails)$",
  "(?:consent|permission) (?:withdrawn|revoked|refused|denied)", "complain\\p{L}*", "(?:gdpr|legal) (?:delet|eras|remov|object|request|hold)\\p{L}*",
]);
/** A "no" right before the words turns them round: "Not opted out", "Customers minus DNC". */
const TURNED = /(?<![\p{L}\p{N}])(?:not|non|no|without|minus|except)(?: (?:yet|been|has|have|is|are|any|the|on|in|from|e ?mail|marketing|sms|globally))*$/u;
const TAKEN_OUT = /(?<![\p{L}\p{N}])(?:excl|remov)\p{L}*/u;

/** `turned`: it speaks of opting out and seems to say these people didn't. Null: these words say nothing gw knows. */
export type OptOut = "yes" | "likely" | "turned" | null;

export function saysOptOut(name: string): OptOut {
  const said = spaced(name);
  for (const [is, re] of [["yes", CLEAR], ["likely", LIKELY]] as const) {
    const at = re.exec(said);
    if (!at) continue;
    const before = said.slice(0, at.index).trim();
    return TURNED.test(before) ? "turned" : TAKEN_OUT.test(before) ? "likely" : is;
  }
  return null;
}
