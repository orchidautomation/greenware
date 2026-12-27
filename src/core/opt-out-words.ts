/**
 * Whether a name or a value says somebody must not be contacted (ORCHID-746). No list of words is ever complete, so this one
 * only sorts: `yes` is left out, `likely` is left out and said to be doubtful, and whatever it doesn't know is named to a
 * person by who asks (audience-map.ts). Nothing here decides that somebody may be contacted.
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

/** A name as its words, in small letters: one form for every width, accent, joiner, case and separator. `as` is how look-alikes are read. */
function words(name: string, as: (s: string) => string): string {
  return as(oneLine(name).normalize("NFKC").replace(/[\p{Cf}\u034f\ufe00-\ufe0f]/gu, ""))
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
/** The words of a name, for every rule that reads one. */
export const spaced = (name: string): string => words(name, latin);

const any = (alternatives: string[], end = "(?![\\p{L}\\p{N}])") => new RegExp(`(?<![\\p{L}\\p{N}])(?:${alternatives.join("|")})${end}`, "u");
const TOUCH = "contact|e ?mail|mail|call|phone|ring|text|sms|message|write|sell|solicit|disturb|market|approach|outreach";

const CLEAR = any([
  `(?:do not|never) (?:${TOUCH})\\p{L}*`,
  "dn[cd]s?",
  "opt(?:s|ed|ing)? ?outs?",
  "unsub\\p{L}*",
  "suppress\\p{L}*",
  "(?:block|black|deny) ?list\\p{L}*",
  // German, French, Spanish, Portuguese, Italian, Dutch, the Nordic languages, Polish, Russian.
  "nicht (?:mehr )?(?:kontakt|anruf|anschreib|anmail|mail|ansprech|bewerb)\\p{L}*", "abgemeld\\p{L}*", "abbestell\\p{L}*", "ausgetragen\\p{L}*", "sperrliste\\p{L}*",
  "ne (?:pas|plus) (?:re)?(?:contact|appel|solicit|sollicit|ecri|envoy|derang|demarch|mail)\\p{L}*", "desinscri\\p{L}*", "desabonn\\p{L}*", "listes? (?:noires?|rouges?)",
  "no (?:contact[ae]\\p{L}+|llam\\p{L}+|enviar\\p{L}*|escribir\\p{L}*|molestar\\p{L}*)", "dad[oa]s? de baja", "listas? negras?", "desuscri\\p{L}*",
  "nao (?:contat|contact|ligar|envi|perturb)\\p{L}*", "descadastr\\p{L}*",
  "non (?:contatt|chiam|scriv|invi|disturb)\\p{L}*", "disiscri\\p{L}*", "list[ae] ner[ae]",
  "niet (?:meer )?(?:contact|benader|bell|mail|stor)\\p{L}*", "uitgeschreven\\p{L}*", "uitschrijv\\p{L}*", "afgemeld\\p{L}*", "zwarte lijst\\p{L}*",
  "(?:ikke|inte|ej) (?:kontakt|ring|mail|send)\\p{L}*", "kontakta? (?:ikke|inte|ej)", "avregistrer\\p{L}*", "a[vf]meld\\p{L}*", "avprenumer\\p{L}*",
  "nie (?:kontakt|dzwon|pisac|wysyl)\\p{L}*", "wypisan\\p{L}*",
  "не (?:связыв|контакт|звон|пис|беспоко|отправл)\\p{L}*", "отпис\\p{L}*",
]);
const CLEAR_ANYWHERE = /配信停止|連絡不可|連絡禁止|送信不可|勿联系|勿聯繫|勿聯絡|退订|退訂|黑名单|黑名單|수신거부|연락금지/u;

const LIKELY = any([
  // Also a name Clay cut short: "Do not cont…". What people write on an audience nobody may use is no opt-out.
  "do not (?!(?:use|edit|delete|remove|touch|archive|change|modify|sync|share|run|enrich|merge|move|rename)(?!\\p{L}))\\p{L}+", "do not$",
  "dn[em]s?",
  "blocked", "bloqu\\p{L}*", "gesperrt\\p{L}*", "\\p{L}*sperre\\p{L}*",
  "exclu(?:de|des|ded|sions?)", "ausschluss\\p{L}*", "ausgeschlossen\\p{L}*",
  "no (?:more |further )?(?:contact|outreach|marketing|mailings?|call(?:s|ing)?|e ?mails?|sms|newsletters?|solicit\\p{L}*)(?! (?:info\\p{L}*|address\\p{L}*|found|yet|since|in|for|on|data|details?|numbers?|owner|history|last|within|status|\\p{N}+)(?!\\p{L}))",
  "kein\\p{L}* (?:kontakt|werbung|e ?mails?|anrufe?|newsletter)", "pas de (?:contact|mail|appel|demarchage)\\p{L}*", "(?:de|^) ?bajas?",
  "(?:consent|permission) (?:withdrawn|revoked|refused|denied|declined)", "(?:withdr[ae]w\\p{L}*|revoked?|refused?|denied|declined|no) (?:consent|permission)", "widerspr\\p{L}*", "widerruf\\p{L}*",
  "complain\\p{L}*", "reported spam",
  "gdpr (?:delet|eras|remov|object|request)\\p{L}*", "right to be forgotten", "erasure",
]);

/** A "no" right before the words turns them round: "Not opted out", "Customers minus DNC". A list of removed or excluded people is still a list of them. */
const TURNED = /(?<![\p{L}\p{N}])(?:not|non|no|never|without|minus|except|clean\p{L}*)(?: (?:yet|been|has|have|had|be|is|are|an?|any|the|all|on|in|from|for|of|e ?mail|marketing|sms|global|globally))*$/u;
const TAKEN_OUT = /(?<![\p{L}\p{N}])(?:excl\p{L}*|remov\p{L}*)(?!\p{L})/u;

/** `turned`: it is about opting out and says these people didn't. Null: these words say nothing gw knows. */
export type OptOut = "yes" | "likely" | "turned" | null;

export function saysOptOut(name: string): OptOut {
  const read = (said: string): OptOut => {
    if (CLEAR_ANYWHERE.test(said)) return "yes";
    for (const [is, re] of [["yes", CLEAR], ["likely", LIKELY]] as const) {
      const at = re.exec(said);
      if (!at) continue;
      const before = said.slice(0, at.index).trim();
      return TURNED.test(before) ? "turned" : TAKEN_OUT.test(before) ? "likely" : is;
    }
    return null;
  };
  // Read both as it looks and as it is written: Cyrillic made to look Latin, and Cyrillic that is Russian.
  const both = [read(spaced(name)), read(words(name, (s) => s))];
  return both.find((x) => x === "yes") ?? both.find((x) => x === "likely") ?? both.find(Boolean) ?? null;
}

const NO = /^(?:false|no|n|0|0 0|none|nein|non|nao|nee|nej|nie|нет|subscribed|still subscribed|(?:opt|opted) ?in|allowed|contactable|can (?:be )?contact(?:ed)?|ok(?:ay)?(?: to (?:contact|email|call))?|consented|consent given|granted|n a|not applicable|null)$/u;
const YES = /^(?:true|yes|y|1|1 0|x|ja|oui|si|sim|tak|да)$/u;

/** What a value in an opt-out field says of the person it is on. Anything that isn't clearly a no is at least doubtful. */
export function valueSays(value: unknown): "yes" | "no" | "doubtful" {
  const raw = String(value).trim();
  if (/^[-–—]?$/.test(raw)) return "no";
  const said = spaced(raw);
  const out = saysOptOut(raw);
  if (NO.test(said) || NO.test(words(raw, (s) => s)) || out === "turned") return "no";
  return YES.test(said) || YES.test(words(raw, (s) => s)) || out === "yes" ? "yes" : "doubtful";
}
