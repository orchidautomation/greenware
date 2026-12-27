import { isYes, isPlaceholder, oneLine } from "./reasons.ts";

/**
 * A person's words for "we don't have that data" and "go on without it", read by code (ORCHID-756). A Gate A play can
 * ask for past results to check itself against, and most people have none. They say so in their own words, so these can't
 * be a list of whole replies like YESES. The rule that keeps it safe is the same: every part of the line has to be one of
 * the forms below and end there. "Go ahead without it, but skip EMEA" has a part that isn't, so it is no waiver.
 */

const any = (...x: string[]) => `(?:${x.join("|")})`;

const WHO = `${any("i", "we", "they", "the (?:client|customer|company|team)", "(?:our|my|this|the) (?:client|customer|team|company|side)", "nobody here", "no one here")}`;
const REALLY = any("just", "really", "actually", "simply", "honestly", "currently", "still", "unfortunately", "sadly", "also");
/** What they don't have, by name: past results, and nothing else a plan could lack. */
const PAST_WORDS = ["past", "previous", "prior", "historical", "historic", "gold", "golden", "holdout", "hold-out", "labell?ed", "expected", "reference"];
/** Only beside "we have no": "go ahead without closed-won data" or "without old records" could mean "leave those out". */
const MORE_PAST = ["old", "older", "earlier", "known", "closed[- ]won", "closed[- ]lost", "won", "lost"];
const KIND = any("checked", "verified", "confirmed", "clean", "good", "real", "proper", "usable", "existing", "complete", "full", "reliable", "right", "correct", "actual", "such");
const THE = any("the", "a", "an", "any", "our", "your", "their", "those", "these", "that", "this", "some", "enough", "such an?", "any of (?:the|our|your|those|these)", "anything like (?:a|the|that)");
/** What a list of past results is called. Never people or companies: "without past customers" leaves them out of the play. */
const RESULTS = any("(?:results?|outcomes?|answers?)(?: data)?", "wins and losses", "wins or losses", "track record");
const HOLDINGS = ["data", "data ?sets?", "lists?", "files?", "csvs?", "spreadsheets?", "examples?", "samples?", "exports?", "information", "info", "history", "sets?"];
const DATA = any(...HOLDINGS, "records?");
const DEALS = any("deals?", "wins", "losses", "opportunities");
const AGAINST = any(
  "to (?:check|compare|test|verify|measure|score|validate|backtest|judge)(?: (?:it|this|that|the play|the plan|the workflow|the results?|results?|things|you))?(?: (?:against|with|on|to))?",
);
const FOR = any("for (?:this|that|it)", "for (?:this|the) (?:client|play|plan|workflow|one)", "like (?:that|this)");
const named = (past: string, data: string, deals: string[]) => any(
  `(?:${THE} )?(?:${KIND} ){0,3}(?:${past} )+(?:${KIND} ){0,3}${any(RESULTS, data, ...deals.map((d) => `${d} (?:data|history|list|records|results)`))}`,
  `(?:${THE} )?(?:${KIND} ){0,3}${any("results?", "outcomes?", "wins and losses", "track record", "ground truth", "answer key", "hold-?outs?", "holdout data", "backtests?", "benchmarks?")}(?= |$)`,
  `(?:${THE} )?(?:${KIND} ){0,3}${data} (?:of|with|from|about) (?:${THE} )?(?:${KIND} ){0,3}(?:${past} ){0,3}${any(RESULTS, ...deals)}`,
  `(?:${THE} )?(?:${KIND} ){0,3}${data} ${AGAINST}`,
  `(?:anything|nothing|something) ${AGAINST}`,
);
const LACKED = named(any(...PAST_WORDS, ...MORE_PAST), DATA, [DEALS]);
const LEFT_OUT = named(any(...PAST_WORDS), any(...HOLDINGS), []);
/** What they say without naming it: right only when Gate A asks for one thing. */
const UNNAMED = any("it", "that", "this", "them", "those", "these", "one", "any", "any of (?:it|that|this|them|those|these)", "that one", "either", `(?:${any(THE, "no")} )?(?:${KIND} ){0,3}${DATA}`);
const TAIL = any("yet", "right now", "at the moment", "at this point", "currently", "for now", "any ?more", "at all", "anywhere", "handy", "(?:on|at|to) hand", "available", "to (?:give|share|show)(?: you)?", "unfortunately", "sadly", "sorry", "either", "though", FOR);

/** What a form says of `thing`: it is lacking, or the person goes on without it. */
const lacks = (thing: string, bare: string): string[] => [
  `${WHO}(?: ${REALLY})*(?: ha(?:ve|s)|'ve| keep| got)(?: got)? no ${bare}`,
  `(?:${WHO} )?(?:${REALLY} ){0,3}(?:do not|does not|did not|never|have not|has not)(?: ${REALLY})*(?: ever)? (?:have|had|got|own|keep|kept|hold|held|track|tracked|record|recorded|save|saved|collect|collected|possess)(?: got)? ${thing}`,
  `(?:${WHO} )?(?:${REALLY} ){0,3}can ?not (?:give you|provide|supply|offer|share|get)(?: you)? ${thing}`,
  `there (?:is|are)(?: ${REALLY})* no ${bare}`,
  `there (?:is|are) not ${thing}`,
  `${thing} (?:does|do) not exist`,
  `no ${bare}`,
];
const without = (thing: string): string[] => {
  const on = "(?:ahead|on|forward|along)";
  const go = any(`go(?: ${on})?`, `carry on`, `keep going`, "continue", "proceed", `move ${on}`, "start", "begin", "build(?: it)?", "do it", "plan", "approve(?: it)?");
  const going = any(`going(?: ${on})?`, "carrying on", "continuing", "proceeding", `moving ${on}`, "starting", "building(?: it)?", "doing it", "approving(?: it)?");
  const may = any("please", "just", "let us", "you can", "you may", "we can", "we will", "we would", "i will", "we shall", "happy to", "we are happy to", "i am happy to", "we want to", "i want to", "i would like to", "we would like to", "we would rather", "i would rather", "fine to", "ok to", "feel free to", "then", "so");
  return [
    `(?:${may} ){0,3}${go}(?: anyway)? without ${thing}`,
    `(?:${any("i am", "we are", "it is", "that is")} )?${any("fine", "happy", "ok", "okay", "good", "comfortable")}(?: (?:with )?${going}| with(?: ${going})?)? without ${thing}`,
    `${WHO} (?:can|will|have to|must) (?:live|do|manage|cope|make do) without ${thing}`,
    `without ${thing}`,
    `(?:${any("i", "we")} )?(?:do not|will not) (?:need|want|require) ${thing}`,
    `(?:there is )?no need for ${thing}`,
    `do not (?:bother with|worry about|wait for) ${thing}`,
  ];
};
/** The past results are what is skipped here, so the thing is in the words: "skip the check against past results". */
const CHECK = any("check(?:ing)?(?: (?:it|this))?", "comparison", "comparing(?: (?:it|this))?", "backtest(?:ing)?(?: (?:it|this))?", "test(?:ing)?(?: (?:it|this))?");
const SKIPS = [`(?:please |just )?(?:skip|do not bother|do not bother with|no need for|leave out)(?: the)? ${CHECK} (?:against|with|on) ${LEFT_OUT}`, `(?:please |just )?skip ${LEFT_OUT}(?: ${CHECK})?`];
/** There is nothing at all, with the thing in the words or not. */
const NOTHING = [`(?:${WHO} (?:have|has|'ve) (?:got )?)?nothing ${AGAINST}`, `there is nothing ${AGAINST}`];
const NONE = [`${WHO}(?: ${REALLY})* (?:have|has|'ve)(?: got)? (?:none|nothing)(?: (?:of (?:it|that|those|them|these)|like (?:that|this)))?`, `there (?:is|are) none`];

const whole = (forms: string[]) => new RegExp(`^${any(...forms)}(?: ${TAIL}){0,3}$`);
const PAST_RESULTS = whole([...lacks(LACKED, LACKED), ...without(LEFT_OUT), ...SKIPS, ...NOTHING]);
const SOMETHING = whole([...lacks(UNNAMED, `(?:${KIND} ){0,3}${any(DATA, "such (?:thing|list|data|file)")}`), ...without(UNNAMED), ...NONE]);
/** Parts that add nothing beside one of those: why there is none, and that they want to go on. */
const BESIDE = whole([
  "(?:i am |we are )?(?:sorry|afraid)", "unfortunately", "honestly", "thanks", "thank you", "please", "hi", "hello", "well", "anyway",
  "(?:please |just |let us |so ){0,3}(?:go|go ahead|go on|carry on|continue|proceed|keep going|move on)(?: anyway| regardless| as (?:it )?is)?",
  `${any("we are", "i am", "they are", "the client is", "it is", "this is", "the company is")} (?:a )?(?:brand[- ])?new(?: (?:client|company|customer|here|to this))?`,
  "(?:we|they|the client) (?:have |has )?(?:only )?just started(?: out)?", "(?:we are|they are) (?:only )?just starting(?: out)?",
  "(?:this|it) is (?:our|their|the) first (?:time|one|play|try|run)", "(?:that|this|it) is (?:fine|ok|okay)(?: (?:with|by) (?:me|us))?",
]);

const EXPAND: [RegExp, string][] = [[/\bcan't\b/g, "can not"], [/\bcannot\b/g, "can not"], [/\bwon't\b/g, "will not"], [/n't\b/g, " not"], [/\b(do|does|did|have|has|is|are)nt\b/g, "$1 not"], [/\bcant\b/g, "can not"], [/\b(let)'?s\b/g, "$1 us"], [/\b(there|it|that)'s\b/g, "$1 is"], [/\btheres\b/g, "there is"], [/\bi'm\b/g, "i am"], [/\bim\b/g, "i am"], [/\b(we|they|you)'re\b/g, "$1 are"], [/\b(\w+)'ll\b/g, "$1 will"], [/\b(\w+)'d\b/g, "$1 would"], [/\b(i|we|they)'ve\b/g, "$1 have"], [/\bgonna\b/g, "going to"], [/\bw\/o\b/g, "without"], [/\bgot no\b/g, "have no"], [/\bhave have\b/g, "have"]];

const plain = (text: string): string => EXPAND.reduce((t, [from, to]) => t.replace(from, to), text.normalize("NFKC").toLowerCase().replace(/[’‘ʼ`]/g, "'").replace(/[“”"]/g, "")).replace(/\s+/g, " ").trim();

type Says = "past" | "unnamed" | "beside" | null;

function part(text: string): Says {
  if (PAST_RESULTS.test(text)) return "past";
  if (SOMETHING.test(text)) return "unnamed";
  return BESIDE.test(text) || isYes(text) ? "beside" : null;
}

/** What two parts say together. */
const both = (a: Exclude<Says, null>, b: Exclude<Says, null>): Says => (a === "past" || b === "past" ? "past" : a === "unnamed" || b === "unnamed" ? "unnamed" : "beside");

/** One clause, or two or more joined by "so", "and" or "but": each has to be one of the forms. Read from the end, so each ending is looked at once. */
function clause(text: string): Says {
  const cuts = [...text.matchAll(/ (?:so|and|but|because|since|as|then) /g)].slice(0, 6).map((m) => [m.index, m.index + m[0].length] as const);
  const from = [0, ...cuts.map((c) => c[1])];
  const says: Says[] = [];
  for (let i = from.length - 1; i >= 0; i--) {
    says[i] = part(text.slice(from[i]));
    for (let j = i; !says[i] && j < cuts.length; j++) {
      const rest = says[j + 1];
      const first = rest ? part(text.slice(from[i], cuts[j]![0])) : null;
      if (first && rest) says[i] = both(first, rest);
    }
  }
  return says[0]!;
}

/**
 * Whether one line says the person has no such data or goes on without it: `past` names past results, `unnamed` is "it",
 * "the list" and the like, which the caller has to place. Null for everything else: a question, a condition, a limit, a
 * wait, a yes on its own.
 */
export function saysWithout(line: string): "past" | "unnamed" | null {
  if (line.length > 300 || /[?？¿<>]/.test(line)) return null;
  const clauses = plain(line).split(/[.,:!()]+|(?:^|\s)[-–—]+(?=\s)/).map((x) => x.trim().replace(/^(?:so|and|but|because|since|as|then|well|ok|okay|yes|yeah|sorry|unfortunately|sadly|honestly) (?=\S)/, "")).filter(Boolean);
  // Longer than anyone says it: not read, so it is no waiver.
  if (clauses.length > 6 || clauses.some((c) => c.split(" ").length > 24)) return null;
  const says = clauses.map(clause);
  if (!says.length || says.includes(null)) return null;
  return says.includes("past") ? "past" : says.includes("unnamed") ? "unnamed" : null;
}

const ASKS = /^(?:(?:ok|sorry|wait|hm+|um|and|so|but)[ ,]+)*(?:what|which|where|who|why|how|when|is there|are there|do (?:we|i|you)|does|did|can (?:we|i|you)|could|should|would|must)\b/;
/** Whether the words ask something, with or without the question mark. */
export const isQuestion = (text: string): boolean => /[?？]/.test(text) || ASKS.test(plain(text));

const NOT_WITHOUT = /^(?:no|nope|nah|never|cancel|reject(?:ed)?|not yet|do not)$|^(?:please )?(?:wait|stop|pause|hold (?:on|off|it|this|up))\b|\b(?:do not|never|can not|must not) (?:\w+ )?(?:go|proceed|continue|carry|move|start|build|run|approve|skip)\b|\bnot without\b/;
/** Whether a reason for missing data is a question, or a no or a wait to going on without it. Everything else is a reason, kept as typed. */
export const isNoReason = (text: string): "question" | "no" | null => (isPlaceholder(text) ? null : isQuestion(text) ? "question" : NOT_WITHOUT.test(plain(text).replace(/[.!]+$/, "")) ? "no" : null);

/** Whether words gw didn't take could be about data the person lacks, so the refusal says what to type if they are. */
export const couldBeWithout = (text: string): boolean => isQuestion(text) || /\b(?:without|list|data|results?|outcomes?|history|hold-?outs?|gold|examples?|records?|files?|csv|none|do not have|have no|has no)\b/.test(plain(oneLine(text)));
