/** A number or a phone number that starts with a sign: a spreadsheet reads both as what they are. */
const SIGNED_NUMBER = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$|^\+\d[\d ().-]*$/;
/** The starts a spreadsheet takes for a formula, the full-width ones some versions take too. */
const FORMULA = /^[=+\-@\t\r\n\uFF1D\uFF0B\uFF0D\uFF20]/;

/** What a CSV cell holds of a value. A list or an object is its JSON, and nothing is an empty cell. */
export const cellText = (v: unknown): string => (typeof v === "object" && v !== null ? JSON.stringify(v) : String(v ?? ""));

/**
 * The same for a file a person opens in a spreadsheet: text it could run as a formula gets a ' in front, so that it
 * shows as text. The values come from strangers.
 */
export function spreadsheetText(v: unknown): string {
  const text = cellText(v);
  return typeof v !== "number" && FORMULA.test(text) && !SIGNED_NUMBER.test(text) ? `'${text}` : text;
}
