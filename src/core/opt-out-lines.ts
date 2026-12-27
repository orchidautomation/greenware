/**
 * The lines of a function or routine play's spec that say which saved opt-out lists it applies (ORCHID-762). One form
 * counts, in `## Scope`: `Opt-out list: suppression/<name>`, with ` (the caller decides)` after it when the function only
 * answers whether somebody is on the list, or `Opt-out list: none`. A line that starts like one and
 * can't be read fails Spec, so a list is never promised in a line nothing reads. Every other mention is prose.
 */
export const OPT_OUT_LINE = "Opt-out list: suppression/<name>";
export const CALLER_DECIDES = "(the caller decides)";

const START = String.raw`^[ \t]*(?:[-*+][ \t]+|\d+[.)][ \t]+)?[*_]*`;
const EXACT = new RegExp(String.raw`${START}Opt-out list[*_]*:[*_]*[ \t]*${"`"}?suppression/([a-z0-9][a-z0-9-]{0,39})${"`"}?[ \t]*(\(the caller decides\))?[ \t]*\.?[ \t]*$`, "i");
const LIKE = /^[\s>|#*+_`-]*(?:\d+[.)]\s+)?[\s|*_`]*(?:opt(?:ed)?[\s\u2010-\u2015-]*outs?|suppression)\s+lists?(?![\w-])[\s*_`]*(?:\([^)]*\))?[\s*_`]*(?:$|[:=|]|[\u2013\u2014-]\s|suppression\/)/i;
/**
 * What follows the separator is "none" by itself, or with a reason after a full stop, a semicolon, a bracket or a dash.
 * After a comma, or with a word that takes some of it back ("except", "only", "but"), it isn't: nobody can tell what is meant.
 */
const NONE = /\blists?[\s*_`]*(?:\([^)]*\))?[\s*_`]*[:=|][\s*_`]*none[*_`]*\s*(?:$|[.;(|\u2013\u2014-](?!.*\b(?:except\w*|exclu\w*|unless|only|just|but|besides|beyond|other|apart|aside|save|also|plus|however|though)\b))/i;

export interface OptOutLines {
  /** Each list named in the one form, in Scope. */
  lists: string[];
  /** The ones of `lists` the function only answers for: whoever calls it has to stop people on them. */
  callers: string[];
  /** Lines that start like one and name no list in that form, or name one outside Scope. */
  unread: string[];
}

export function optOutLines(spec: string): OptOutLines {
  const lists = new Map<string, boolean>();
  const unread: string[] = [];
  let scope = false;
  for (const line of spec.split(/\r?\n/)) {
    if (/^##? /.test(line)) scope = /^## Scope\b/.test(line);
    const [, named, caller] = EXACT.exec(line) ?? [];
    const name = named?.toLowerCase();
    // Named twice, once without the words: then the function applies it.
    if (name && scope) lists.set(name, !!caller && lists.get(name) !== false);
    else if (name || (scope && LIKE.test(line) && !NONE.test(line))) unread.push(line.trim());
  }
  return { lists: [...lists.keys()].sort(), callers: [...lists].filter(([, caller]) => caller).map(([name]) => name).sort(), unread };
}

/** What Spec has to put right, each line with the form to use. */
export const optOutLineErrors = (spec: string): string[] =>
  optOutLines(spec).unread.map((line) => `spec.md: ${JSON.stringify(line.slice(0, 120))} reads like an opt-out list, and nothing reads it as one. In "## Scope", write one line per saved list the function itself applies, exactly \`${OPT_OUT_LINE}\` (with \` ${CALLER_DECIDES}\` after it when it only answers whether somebody is on the list), or \`Opt-out list: none\` when it applies none; say what its callers check in a sentence`);
