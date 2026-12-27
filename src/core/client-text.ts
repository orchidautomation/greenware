import { contactDetails, withoutContactDetails } from "./contact-details.ts";
import { oneLine } from "./reasons.ts";

/**
 * Text gw didn't write on its way to the client sheet and the files every stage agent reads (ORCHID-763). A field name
 * or a stage somebody typed into the CRM is data: it can't add a line, open a heading or a code span, or point anywhere.
 */

const WEB = /(?:https?:\/\/|www\.)\S+|(?<![\p{L}\p{N}@.-])(?:[a-z0-9-]+\.)+[a-z]{2,}(?:\/\S*)?(?![\p{L}\p{N}])/giu;
const VALUE_CHARS = 80;

/** A name or value from Clay as it may be shown and saved: one line, no code marks, no double quotes (the page puts it in some), no address, at most 80 characters. */
export function clayText(raw: string, own: readonly string[] = []): string {
  const text = oneLine(withoutContactDetails(oneLine(raw).replaceAll("`", "").replaceAll('"', "'"), own).replace(WEB, "(web address left out)"));
  return text.length > VALUE_CHARS ? `${text.slice(0, VALUE_CHARS - 1).trimEnd()}…` : text;
}

/** Whether a stored value can be shown and saved as it is. A cut uses the exact value, so one that can't isn't tidied: it is left out and counted. */
export const showable = (raw: string, own: readonly string[] = []): boolean => raw.trim() !== "" && clayText(raw, own) === raw.replace(/ +/g, " ").trim();

/** An id a query can hold and a sentence can name. */
export const plainId = (id: string): boolean => /^[^\s`"'<>\\]{1,120}$/.test(id);

/**
 * A rule as a page shows it: its own words on one line, whole, with an email address or phone number replaced by a note.
 * For showing only. What is saved, and what decides whether a rule changed, is the text itself.
 */
export const ruleShown = (raw: string, own: readonly string[] = []): string => oneLine(withoutContactDetails(raw, own));

/** Whether a page shows this rule without somebody's address or number that the rule itself keeps. */
export const namesSomebody = (raw: string, own: readonly string[] = []): boolean => contactDetails(raw, own).length > 0;
