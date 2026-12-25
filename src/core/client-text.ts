import { contactDetails, withoutContactDetails } from "./contact-details.ts";
import { oneLine } from "./reasons.ts";

/**
 * Text gw didn't write on its way to the client sheet and the files every stage agent reads (ORCHID-763). A field name
 * or a stage somebody typed into the CRM is data: it can't add a line, open a heading or a code span, or point anywhere.
 */

const WEB = /(?:https?:\/\/|www\.)\S+|(?<![\p{L}\p{N}@.-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/\S*)?(?![\p{L}\p{N}])/giu;
const VALUE_CHARS = 80;

/** A name or value from Clay as it may be shown and saved: one line, no code marks, no address, at most 80 characters. */
export function clayText(raw: string, own: readonly string[] = []): string {
  const text = oneLine(withoutContactDetails(oneLine(raw).replaceAll("`", ""), own).replace(WEB, "(web address left out)"));
  return text.length > VALUE_CHARS ? `${text.slice(0, VALUE_CHARS - 1).trimEnd()}…` : text;
}

/** Whether a stored value can be shown and saved as it is. A cut uses the exact value, so one that can't isn't tidied: it is left out and counted. */
export const showable = (raw: string, own: readonly string[] = []): boolean => raw.trim() !== "" && clayText(raw, own) === raw.replace(/ +/g, " ").trim();

/** An id a query can hold and a sentence can name. */
export const plainId = (id: string): boolean => /^[^\s`"'<>\\]{1,120}$/.test(id);

/**
 * A rule an agent proposed, as it is shown, approved and saved: the same words on one line. Nothing is shortened, because
 * it may say who must never be contacted; a link keeps its domain, which may be the company to leave out.
 */
export function ruleText(raw: string, own: readonly string[] = []): string {
  return oneLine(withoutContactDetails(oneLine(raw).replaceAll("`", ""), own).replace(/\bhttps?:\/\/(?:www\.)?([^\s/?#]+)[^\s,;)]*/gi, "$1"));
}

/** Whether `ruleText` leaves a person out of a rule: somebody has to put them on a list instead. */
export const namesSomebody = (raw: string, own: readonly string[] = []): boolean => contactDetails(raw, own).length > 0;

const EXCLUDES = /\b(?:never|exclud\w*|except|do(?:es)? not|don['’]t|not (?:to )?contact\w*|leave out|left out|off[- ]limits|suppress\w*|blocklist\w*|opt(?:ed|s)?[ -]?out|competitors?|do[- ]not[- ]contact)\b/i;
/** Whether a line says who or what a client leaves out. Such a line is never shortened or left off the page. */
export const saysExclusion = (key: string, says: string): boolean => key.startsWith("reach.") || EXCLUDES.test(says);
