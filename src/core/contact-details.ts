/**
 * Contact details of a client's customers (an email address, a phone number) never go on the client sheet or into the
 * files a person commits with it (ORCHID-763). Bare digit runs are left alone: Clay and CRM ids look the same.
 */

const EMAIL = /[\p{L}\p{N}._%+'-]+@(?:[a-z0-9-]+\.)+[a-z]{2,}/giu;
const GAP = "[ \\t\u00a0().\u2010-\u2013-]*";
const PHONES: readonly RegExp[] = [
  new RegExp(`(?<![\\w+])\\+(?:${GAP}\\d){8,15}(?!\\d)`, "g"),
  /(?<![\w.-])(?:1[ .-]?)?(?:\(\d{3}\)[ \u00a0]?|\d{3}[ .\u00a0\u2010-\u2013-])\d{3}[ .\u00a0\u2010-\u2013-]\d{4}(?![\w-])/g,
  /(?<![\w.+-])0\d{1,4}(?=(?:[ .-]?\d){7,10}(?!\d))(?:[ .-]\d{2,8})+(?!\d)/g,
];

/** The email addresses and phone numbers in a text. An address at one of `own` (the client's own domains) is not one. */
export function contactDetails(text: string, own: readonly string[] = []): string[] {
  const mine = own.map((d) => d.toLowerCase().replace(/^www\./, ""));
  const theirs = (email: string) => {
    const domain = email.slice(email.lastIndexOf("@") + 1).toLowerCase();
    return !mine.some((d) => domain === d || domain.endsWith(`.${d}`));
  };
  return [...[...text.matchAll(EMAIL)].map((m) => m[0]).filter(theirs), ...PHONES.flatMap((re) => [...text.matchAll(re)].map((m) => m[0]))];
}

/** The email addresses in a text, whoever's they are: a client standard holds none, the client's own people's included. */
export const emailsIn = (text: string): string[] => [...text.matchAll(EMAIL)].map((m) => m[0]);
export const withoutEmails = (text: string): string => text.replace(EMAIL, "(email left out)");

/** The text with each contact detail replaced by a note that one was there. */
export function withoutContactDetails(text: string, own: readonly string[] = []): string {
  let out = text;
  for (const found of contactDetails(text, own)) out = out.replaceAll(found, found.includes("@") ? "(email left out)" : "(phone number left out)");
  return out;
}
