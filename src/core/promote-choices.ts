/**
 * What a blueprint draft still shows of each intake answer: numbers and ranges, times, places, labels, quoted values and
 * everyday words. The scrub leaves these as written (replacing "10" or "weekly" everywhere would break the text), and
 * none is private enough to stop the save, but each is one client's choice. So a person gets them by question, with
 * their lines. Deterministic, like the scrub: patterns and fixed lists.
 */

export interface AnswerChoices {
  question: string;
  values: {
    /** As the answer writes it: "200–2,000", where the draft may say "200 to 2,000". */
    value: string;
    /** Lines of the draft, from 1. */
    lines: number[];
  }[];
}

/** An answer to look for: its text, and the parts of it the scrub left alone because they are everyday words. */
export interface AnswerText {
  question: string;
  text: string;
  everyday: string[];
}

interface NumberAt {
  /** "200" or "200-2000": the same however it is written. */
  key: string;
  /** The two ends of a range. */
  ends: string[];
  text: string;
  before: string;
  after: string;
}

const NUM = "[$€£]?((?:\\d{1,3}(?:,\\d{3})+|\\d+)(?:\\.\\d+)?)([kKMB](?![A-Za-z]))?";
// Not inside a word, a decimal, a date or a link's path; `x25`, `>=70` and `last-45-days` count.
const NUM_START = "(?<![A-Za-z0-9.,:/$€£]|\\d[-\u2010-\u2015])[x×]?";
const NUM_END = "(?:%|x|\\+|d|h|w|mo|m|days?|hrs?|hours?|mins?|weeks?|months?)?(?![A-Za-z0-9])(?![.,:/\u2010-\u2015-]\\d)";
const RANGE_RE = new RegExp(`${NUM_START}${NUM}%?(?:\\s*[-\u2010-\u2015\u2212~]\\s*|\\s*\\.{2,3}\\s*|(?:\\s+[a-z]+)?\\s+(?:to|through|up to)\\s+|(?<=\\bbetween\\s+\\S+)\\s+and\\s+)${NUM}${NUM_END}`, "g");
const NUMBER_RE = new RegExp(`${NUM_START}${NUM}${NUM_END}`, "g");
const TIME_RE = /(?<![\w:.])(\d{1,2})(?::([0-5]\d)(?!\d)(?:\s*([ap])\.?m\b)?|\s*([ap])m\b)/gi;
const TIMES_BY: Record<string, number> = { k: 1e3, K: 1e3, M: 1e6, B: 1e9 };

const plain = (digits: string, unit?: string): string => String(Number(digits.replaceAll(",", "")) * (unit ? TIMES_BY[unit]! : 1));
const stem = (word: string): string => word.replace(/s$/, "");
const blank = (x: string): string => " ".repeat(x.length);

/** Every number in a line, ranges first, so "200-2000" is one range and never two numbers. */
function numbersIn(line: string): NumberAt[] {
  const out: NumberAt[] = [];
  const around = (at: number, length: number) => ({
    before: /([A-Za-z]+)[\s-]*$/.exec(line.slice(Math.max(0, at - 40), at))?.[1]?.toLowerCase() ?? "",
    after: /^[\s-]*([A-Za-z]+)/.exec(line.slice(at + length, at + length + 40))?.[1]?.toLowerCase() ?? "",
  });
  // A list's own numbering is nobody's choice.
  let rest = line.replace(/^\s*\d+[.)]\s/, blank);
  rest = rest.replace(RANGE_RE, (text: string, a: string, au: string | undefined, b: string, bu: string | undefined, at: number) => {
    const ends = [plain(a, au), plain(b, bu)];
    out.push({ key: ends.join("-"), ends, text: text.trim(), ...around(at, text.length) });
    return blank(text);
  });
  for (const m of rest.matchAll(NUMBER_RE)) out.push({ key: plain(m[1]!, m[2]), ends: [], text: m[0], ...around(m.index, m[0].length) });
  return out;
}

const timeKey = (m: RegExpMatchArray): string => {
  const half = (m[3] ?? m[4])?.toLowerCase();
  const hour = half ? (Number(m[1]) % 12) + (half === "p" ? 12 : 0) : Number(m[1]);
  return `${hour}:${m[2] ?? "00"}`;
};

/** Names of one place, the first the one a match is listed under when the answer uses another. */
const PLACE_NAMES: string[][] = [
  ["US", "USA", "U.S.", "U.S.A.", "United States", "United States of America"],
  ["UK", "U.K.", "United Kingdom", "Great Britain"],
  ["EU", "European Union"],
  ["UAE", "United Arab Emirates"],
  ..."EMEA,APAC,LATAM,DACH,ANZ,MENA,NAMER,AMER,GCC,Nordics,Benelux,Baltics,Balkans,Scandinavia,Iberia,Europe,Asia,Africa,Oceania,North America,South America,Latin America,Central America,Middle East,Southeast Asia,Western Europe,Eastern Europe,England,Scotland,Wales,Northern Ireland,Ontario,Quebec,British Columbia,Alberta,Alabama,Alaska,Arizona,Arkansas,California,Colorado,Connecticut,Delaware,Florida,Georgia,Hawaii,Idaho,Illinois,Indiana,Iowa,Kansas,Kentucky,Louisiana,Maine,Maryland,Massachusetts,Michigan,Minnesota,Mississippi,Missouri,Montana,Nebraska,Nevada,New Hampshire,New Jersey,New Mexico,New York,North Carolina,North Dakota,Ohio,Oklahoma,Oregon,Pennsylvania,Rhode Island,South Carolina,South Dakota,Tennessee,Texas,Utah,Vermont,Virginia,Washington,West Virginia,Wisconsin,Wyoming"
    .split(",")
    .map((x) => [x]),
];

let places: string[][] | null = null;
/** The places above and every country, by all of their names. */
function placeNames(): string[][] {
  if (places) return places;
  const listed = new Set(PLACE_NAMES.flat());
  const names = new Intl.DisplayNames(["en"], { type: "region", fallback: "none" });
  const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"];
  const countries = new Set(letters.flatMap((a) => letters.map((b) => names.of(a + b))).filter((x): x is string => !!x && !listed.has(x) && !/unknown|pseudo|^world$/i.test(x)));
  places = [...PLACE_NAMES, ...[...countries].map((x) => [x])];
  return places;
}

export const isPlace = (name: string): boolean => placeNames().some((names) => names.includes(name));

/** One place by any of its names, longest first and case-sensitive: "US" is a place, "us" isn't. */
function placeRe(names: string[]): RegExp {
  const any = [...names].sort((a, b) => b.length - a.length).map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replaceAll(" ", "\\s+")).join("|");
  return new RegExp(`(?<![\\p{L}\\p{N}_])(?:${any})(?![\\p{L}\\p{N}_])`, "gu");
}

const TIME_ZONE = /\b(?:Africa|America|Antarctica|Asia|Atlantic|Australia|Europe|Indian|Pacific|Etc)\/[A-Z][A-Za-z_]+(?:\/[A-Z][A-Za-z_]+)?|\b(?:UTC|GMT|EST|EDT|CST|CDT|MST|MDT|PST|PDT|ET|PT|CET|CEST|BST|IST|AEST|AEDT)\b/g;
const WEEKDAY = /\b(?:mon|tues|wednes|thurs|fri|satur|sun)days?\b/gi;
const LABEL = /(?<![A-Za-z0-9_])[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+(?![A-Za-z0-9_])/g;
const QUOTED = /"([^"\n]{2,60})"|“([^”\n]{2,60})”|`([^`\n]{2,60})`|(?<![A-Za-z0-9])['‘]([^'‘’\n]{2,60})['’](?![A-Za-z0-9])/g;

/** A phrase anywhere in the draft, on word edges and in any case; `gap` is what may stand between its words. */
function phraseRe(phrase: string, gap = "\\s+"): RegExp {
  const words = phrase.split(gap === "\\s+" ? /\s+/ : /[_\s-]+/).filter(Boolean);
  return new RegExp(`(?<![\\p{L}\\p{N}])${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(gap)}(?![\\p{L}\\p{N}])`, "giu");
}

/** What `draft` still shows of each answer. `draft` has its placeholders blanked, so `{{Q10}}` isn't a 10. */
export function answerChoices(draft: string, answers: AnswerText[]): AnswerChoices[] {
  const lineStarts = [0, ...[...draft.matchAll(/\n/g)].map((m) => m.index + 1)];
  const lineAt = (index: number) => {
    let line = lineStarts.length;
    while (lineStarts[line - 1]! > index) line--;
    return line;
  };
  const linesOf = (re: RegExp) => [...draft.matchAll(re)].map((m) => lineAt(m.index));
  const times = [...draft.matchAll(TIME_RE)].map((m) => ({ key: timeKey(m), line: lineAt(m.index) }));
  const numbers = draft.replace(TIME_RE, blank).split("\n").map(numbersIn);
  const numberLines = (is: (n: NumberAt) => boolean) => numbers.flatMap((ns, i) => (ns.some(is) ? [i + 1] : []));

  return answers.flatMap(({ question, text, everyday }) => {
    const found = new Map<string, { value: string; lines: number[] }>();
    const add = (value: string, lines: number[]) => {
      const key = value.toLowerCase();
      const all = [...new Set([...(found.get(key)?.lines ?? []), ...lines])].sort((a, b) => a - b);
      if (all.length) found.set(key, { value: found.get(key)?.value ?? value, lines: all });
    };
    // Each kind is taken out of the answer before the next one looks: "09:00" isn't a 9, "America/New_York" isn't a label.
    let rest = text;
    const take = (re: RegExp, use: (m: RegExpMatchArray) => void) => {
      for (const m of rest.matchAll(re)) use(m);
      rest = rest.replace(re, blank);
    };
    for (const value of everyday) add(value, linesOf(phraseRe(value)));
    take(TIME_RE, (m) => add(m[0], times.filter((x) => x.key === timeKey(m)).map((x) => x.line)));
    take(TIME_ZONE, (m) => add(m[0], linesOf(new RegExp(`(?<![\\w/])${m[0]}(?![\\w/])`, "g"))));
    take(WEEKDAY, (m) => add(m[0], linesOf(new RegExp(`\\b${m[0].replace(/s$/i, "")}s?\\b`, "gi"))));
    for (const line of rest.split("\n")) for (const n of numbersIn(line)) {
      if (n.ends.length) {
        const whole = numberLines((x) => x.key === n.key);
        add(n.text, whole);
        // "at least 200 and at most 2,000" is the same choice in two halves. A 1 or a 3 alone could be anything.
        for (const end of n.ends) if (Number(end) >= 10) add(end, numberLines((x) => x.key === end || x.ends.includes(end)).filter((l) => !whole.includes(l)));
      } else if (Number(n.key) >= 10) add(n.text, numberLines((x) => x.key === n.key || x.ends.includes(n.key)));
      else add([n.before, n.text, n.after].filter(Boolean).join(" "), numberLines((x) => x.key === n.key && ((!!n.after && stem(x.after) === stem(n.after)) || (!!n.before && x.before === n.before))));
    }
    take(LABEL, (m) => add(m[0], linesOf(phraseRe(m[0], "[_\\s-]+"))));
    take(QUOTED, (m) => {
      const value = (m[1] ?? m[2] ?? m[3] ?? m[4])!.trim();
      if (/[\p{L}\p{N}]/u.test(value)) add(value, linesOf(phraseRe(value)));
    });
    const named = rest.replace(/\s+/g, " ");
    for (const names of placeNames()) {
      if (!names.some((x) => named.includes(x))) continue;
      const re = placeRe(names);
      const m = named.match(re);
      if (m) add(m[0], linesOf(re));
    }
    return found.size ? [{ question, values: [...found.values()] }] : [];
  });
}
