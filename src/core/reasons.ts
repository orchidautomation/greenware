import { ownWords } from "./advice.ts";
import { FactoryError } from "./factory.ts";

/**
 * What a person typed, read by code and never by a model: the one place that decides whether a reply is a yes, takes
 * the default, leaves a question open or says something else. The CLI, the Herdr popup and the board all go through it,
 * so the same words do the same thing everywhere.
 */

/**
 * Every reply that approves, whole. gw never infers a yes (ORCHID-756): two rounds of rules that looked for agreeing
 * and refusing words inside a sentence were each beaten by the next sentence. A reply that isn't here, whatever its
 * language, emoji or spelling, is not a yes; approving past it takes `--as-is`. Add a reply only if nobody could mean
 * anything else by it.
 */
const YESES = new Set(
  `yes|y|yep|yeah|yup|yes...|yes please|yes, please|yes go ahead|yes, go ahead|yes, go|yes, proceed|yes, approved|yes, ship it|yes, thanks|sure|ok|okay|k|fine|good|great|perfect|excellent
approve|approve it|approve this|approved|i approve|i approve this|approved, thanks|tested and approved|reviewed and approved|confirm|confirmed|i confirm|agreed|correct|that's correct|that’s correct|that's right|that’s right|looks right|accepted
lgtm|looks good|looks great|looks fine|looks good to me|looks good, thanks|looks good, ship it|looks great, ship it|looks good to go|ok looks good|sounds good|sounds good to me|all good|great work|works for me|fine by me|+1
go|go ahead|go ahead and publish|go for it|go live|do it|proceed|please proceed|ship it|ship it now|publish|please publish|publish it|publish the draft|yes publish|yes publish it|yes ship it|let's do it|let’s do it|good to go|ready to go|no objections|no changes|no comments
👍|👍🏻|👍🏼|👍🏽|👍🏾|👍🏿|✅
sí|si|vale|de acuerdo|aprobado|oui|d'accord|d’accord|parfait|approuvé|ja|einverstanden|genehmigt|sì|sim|да|はい|是|好|네`.split(/[|\n]/),
);

/** A yes at Gate A only, where they mean the plan on screen. At Gate B "build it" could ask for another build. */
const PLAN_YESES = new Set(["build it", "approve the plan"]);

/** Yeses that say what their gate does, for a whole approval only: "build" never publishes, and "yes, publish it as it is" never builds. */
const GATE_SENTENCES = { A: new Set(["yes, build it", "yes, build it as it is", "yes, go ahead and build it"]), B: new Set(["yes, publish it as it is"]) };

/** `text` in lower case, as typed and without its closing full stop or exclamation marks. */
const asListed = (text: string): string[] => {
  const t = text.trim().toLowerCase();
  return [t, t.replace(/(?:(?<![.。])[.。]|[!！]+)$/, "")];
};

/** Whether `text` is one of YESES. Only case, the space around it and one closing full stop (or exclamation marks) are ignored. */
const isOneYes = (text: string, gate?: "A" | "B") => asListed(text).some((x) => YESES.has(x) || (gate === "A" && PLAN_YESES.has(x)));

/**
 * Whether the whole reply is a yes: one of YESES, or up to three of them on one line with a comma, a full stop or an
 * exclamation mark between them ("looks good, publish it"). Every part must be on the list, so nothing else gets in.
 */
export const isYes = (text: string): boolean => wholeYes(text);
/** The same for the words of a whole approval, which at Gate A can also name the plan, and at either gate be one of its own sentences. */
export const isGateYes = (text: string, gate: "A" | "B"): boolean => wholeYes(text, gate) || asListed(text).some((x) => GATE_SENTENCES[gate].has(x));

function wholeYes(text: string, gate?: "A" | "B"): boolean {
  if (isOneYes(text, gate)) return true;
  // Thanks, or one 🚀 or 🎉, after a yes adds nothing; on its own it is no yes.
  const parts = text.trim().replace(/ ?(?:🚀|🎉)$/u, "").replace(/, (thanks|thank you)[.!]?$/i, "").split(/, |[.!] /);
  return !/[\r\n\u2028\u2029]/.test(text) && parts.length <= 3 && parts.every((x) => isOneYes(x, gate));
}

/** Lower case, apostrophes dropped ("that's" is one word), then every run of letters and numbers in any script. */
function wordsOf(text: string): string[] {
  return text.normalize("NFC").toLowerCase().replace(/n\/a/g, "na").replace(/['’`]/g, "").match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
}

const phrase = (text: string) => wordsOf(text).join(" ");

/** Says nothing, and isn't a yes either: politeness, "none", a stray letter. */
const EMPTY_WORDS = /^(|a|na|none|nothing|nothing (to (add|change)|else)|noted|done|skip|(ok |many )?(thanks|thank you|thx)|please|pls)$/;

/** True for text that says nothing a stage could act on: "ok", "yes, fine", "n/a", "👍", no words at all. A ruling, waiver or acceptance reason must be more; how short it is, or its script, doesn't matter. Only ever a reason to refuse: what approves is isYes. */
export function isBareAcknowledgement(text: string): boolean {
  return isYes(text) || text.split(/[.,;:!?\n—–]+| - /).every((clause) => isYes(clause) || EMPTY_WORDS.test(phrase(clause)));
}

/** Refused for the words themselves: whoever asked for them gives them back to be edited. */
export class WordsError extends FactoryError {}

/** Any quote a blank may be pasted in: a chat app turns "<why>" into “<why>”. */
const QUOTE = "[\"'`“”„‟«»‘’‚‛]*";
/** gw's blanks start with a word: `<the same words>`. `<50 people>` and `<$5k a year>` are somebody's answer. */
const BLANK = "<\\s*(?:[\\p{L}…][^<>]*)?>";
const ONLY_BLANK = new RegExp(`^\\s*${QUOTE}\\s*(?:${BLANK}|…|\\.{3})\\s*${QUOTE}\\s*$`, "u");
const CURLY_BLANK = new RegExp(`[“„«]\\s*${BLANK}\\s*[”“»]`, "gu");
/** The blanks gw prints as part of a longer text, in place of words it left out. */
const OWN = "<\\s*(?:the same [\\p{L} ]+|your (?:answer|ruling))\\s*>";
const OWN_BLANK = new RegExp(OWN, "iu");

/** Text that is one `<…>` placeholder, or only an ellipsis, and nothing else but quotes around it: a printed command pasted without filling it in. */
export function isPlaceholder(text: string): boolean {
  return ONLY_BLANK.test(text) || holdsOnlyKeys(text);
}

/** Whether `text` has a blank in it that only gw prints: `<your answer>`, `<the same words>`. */
export const ownBlank = (text: string): boolean => OWN_BLANK.test(text);

/** A blank only gw prints that `text` still holds: one of those, or the `<what to change>` in a command for a new play. */
export const holdsBlank = (text: string): string | undefined => (OWN_BLANK.exec(text) ?? /<\s*what to change\s*>/iu.exec(text))?.[0];

/** Text made only of what a key leaves behind (Esc, an arrow) or can't be seen: nobody's words. */
export const holdsOnlyKeys = (text: string): boolean => text.trim() !== "" && !visible(text).replace(/[\u200c\u200d]/g, "").trim();

/**
 * An unfilled blank in curly quotes somewhere in `args`: one the shell split at its spaces, or one only gw prints. Any
 * other in the middle of one argument is somebody's own: "Greet leads with “<First name>”".
 */
export function curlyBlank(args: readonly string[]): string | undefined {
  const text = args.join(" ");
  const ends = args.map((_, i) => args.slice(0, i + 1).join(" ").length);
  for (const m of text.matchAll(CURLY_BLANK)) if (ownBlank(m[0]) || ends.some((at) => at > m.index && at < m.index + m[0].length)) return m[0];
  return undefined;
}

const IS = "[*_]{0,2}\\s*[:=][*_]{0,2}\\s*";
/**
 * `1: <your ruling>` anywhere. And at the start of a clause, the id of a question or decision (`Q1`, `D2`, or `Qn` as gw
 * writes "any of them") with any blank and nothing else: what stands behind an id is its answer. Behind anything but an
 * id it is a person's words about an email: `Email 2: <First name>`, `In email 1: “<First name>, saw your post” is too casual`.
 */
const NUMBERED_BLANKS = [
  new RegExp(`(?<![\\p{L}\\p{N}_])(\\p{L}{0,2})\\d{1,3}${IS}(${QUOTE}\\s*${OWN}\\s*${QUOTE})(?=[ \\t.]*(?:$|[;,\\n]))`, "imu"),
  new RegExp(`(?<=^|[;\\n])[ \\t*_]*([QD])(?:\\d{1,3}|n)${IS}(${QUOTE}\\s*${BLANK}\\s*${QUOTE})(?=[ \\t.]*(?:$|[;\\n]|,[ \\t]*\\p{L}{0,2}\\d{1,3}[ \\t]*[:=]))`, "imu"),
];

/**
 * A numbered question or decision whose whole answer is a blank, in any quotes: `D1: “<your ruling>”`. `asked`: leaves
 * out a plain `1: <your ruling>`, which an approval refuses itself, naming the question that is still open.
 */
export function numberedBlank(text: string, asked = false): string | undefined {
  for (const rule of NUMBERED_BLANKS) {
    const [, letters, blank] = rule.exec(text) ?? [];
    if (blank && !(asked && !letters && blank.startsWith("<"))) return blank.trim();
  }
  return undefined;
}

/** Refuses a `<…>` placeholder passed as real text. `what` names the flag or field for the message, `by` what goes there. */
export function rejectPlaceholder(text: string | undefined, what: string, by = "your reason"): void {
  if (text !== undefined && holdsOnlyKeys(text)) throw new WordsError(`${what} must be real text, so nothing was recorded. It holds only control characters, which a key such as Esc or an arrow types. Give ${by}.`);
  if (text !== undefined && isPlaceholder(text)) throw new WordsError(`${what} must be real text, so nothing was recorded. Replace ${oneLine(text)} with ${by}.`);
}

/**
 * Refuses a question or decision answered with only a blank (numberedBlank). `D1: <First name>` can also be the first
 * email of a schedule somebody quotes, and with words after it gw knows it for theirs.
 */
export function rejectNumberedBlank(text: string, what: string, by = "your reason", asked = false): void {
  const blank = numberedBlank(text, asked);
  rejectPlaceholder(blank, what, blank && !ownBlank(blank) ? `${by}, or add words after it` : by);
}

/** Refuses a person's justification that is only an acknowledgement or an unfilled placeholder. `what` names the flag or field for the message. */
export function requireSubstance(text: string, what: string): void {
  rejectPlaceholder(text, what);
  if (isBareAcknowledgement(text)) throw new WordsError(`${what} needs more than an acknowledgement (got "${text.trim()}"): say what you decide, or the reason, in words a later stage can act on.`);
}

/**
 * - `confirm`: only an acknowledgement ("yes", "looks right", "👍"). It confirms a reading, where nothing runs; what approves a gate is isYes.
 * - `default`: the person leaves it to the default ("-", "you decide", "whatever you think").
 * - `open`: no answer yet ("idk", "ask the client", "?").
 * - `earlier`: what was said before ("same as last time").
 * - `vague`: says something is wrong and not what ("not quite right").
 * - `change`: everything else, taken as they typed it.
 */
export type ReplyKind = "confirm" | "default" | "open" | "earlier" | "vague" | "change";

const DEFAULTS = [
  /^((take|use|go with|accept|keep) )?(the |your |its )?(defaults?|recommendations?|recommended( one)?)$/,
  /^skip$/,
  /^as (you )?recommend(ed)?$/,
  /^whatever( you (think|want|like|prefer|recommend|suggest|say))?( is| works)?( best| right| fine)?$/,
  /^(whichever|what) you (think|prefer|recommend|suggest)( is)?( best| right)?$/,
  /^(you|u) (decide|choose|pick)$/,
  /^(its |thats )?(your (call|choice|pick)|up to you)$/,
  /^(i have |ive )?no preference$/,
  /^(i )?(dont|do not) (care|mind)$/,
  /^(it )?(doesnt|does not) matter$/,
  /^either( one)?( is| works)?( fine| ok| okay)?$/,
];

const OPENS = [
  /^(idk|dunno|tbd|unsure|unknown yet|no (idea|clue))$/,
  /^(i )?(really |honestly )?(dont|do not) know( yet)?$/,
  /^(im |i am )?not (really |entirely |100 )?(sure|certain)( yet| about (this|that)( one)?)?$/,
  /^(ill |i will |lets |we should |you should |need to |i need to |i have to |have to |let me |please )?(ask|check|check with|confirm with|ask with)( the| my| our)? (client|customer|them|team)( first| about (it|this|that))?$/,
  /^(ill |i will |let me |need to |i need to )(ask|check|find out|get back to you|confirm)( first| later)?$/,
  /^(the )?client (knows|needs to (say|decide|confirm))$/,
];

const EARLIERS = [/^(the |do the )?(same|like|as|same thing)( as| like)? (last time|before|previously|the last (one|time|play)|last play|the previous (one|play)|always|usual)$/, /^the usual$/];

const VAGUES = [
  /^(no|nope|nah|wrong|incorrect|bad|off|not good|not great|hmm+)$/,
  /^(this |that |it |its |thats |the (plan|reading|idea) )?(is |are |looks |look |feels |feel |seems |seem |sounds )?(still )?(a bit |a little |slightly |somewhat |all |completely |totally )?(wrong|off|incorrect|bad)$/,
  /^(this |that |it |its |thats |the (plan|reading|idea) )?(is |are |looks |look |feels |feel |seems |seem |sounds )?(still )?(not|isnt|doesnt (look|feel|seem|sound)|dont (look|feel|seem|sound))( quite| really| entirely| exactly| totally| yet)?( all)? (right|correct|good|it|there|great|what i (want|wanted|meant|mean|asked for|had in mind))$/,
  /^i (dont|do not) (like|love) (it|this|that|the plan)$/,
  /^(?!(nothing|none)$)(nothing|none)( here| of (it|this|that|them|these|those))?( (looks?|is|are|seems?|sounds?|feels?|works?))?( (right|correct|good|ok|okay|fine|great|working))?( (here|about (it|this|that)))?$/,
  /^(something|somethings)( is|s)? (wrong|off|not right|missing)$/,
  /^(it )?needs (more )?work$/,
];

const matches = (rules: RegExp[], p: string) => rules.some((r) => r.test(p));

/** "ok, you decide" and "yeah idk" mean what follows the first words. */
const LEAD_IN = /^((ok|okay|yes|yeah|well|um|uh|hmm|just|honestly|sorry|please|no) )+(?=\S)/;
/** Politeness after the point: "you decide, thanks". */
const LEAD_OUT = /( (please|pls|thanks|thx|thank you|sorry))+$/;

export function classifyReply(text: string): ReplyKind {
  const t = text.trim();
  if (t === "-") return "default";
  if (/^[?？¿\s]+$/.test(t) && t) return "open";
  const kinds = t
    .split(/[.,;!?\n—–]+| - /)
    .filter((clause) => phrase(clause))
    .map((clause): ReplyKind => {
      const p = phrase(clause);
      for (const c of [p, p.replace(LEAD_IN, "").replace(LEAD_OUT, "")]) {
        if (matches(DEFAULTS, c)) return "default";
        if (matches(OPENS, c)) return "open";
        if (matches(EARLIERS, c)) return "earlier";
        if (matches(VAGUES, c)) return "vague";
      }
      return isBareAcknowledgement(clause) || isYes(clause.trim().toLowerCase().replace(LEAD_IN, "")) ? "confirm" : "change";
    });
  // One clause with content makes the whole reply content: "not sure, maybe EMEA" is recorded as typed.
  if (kinds.includes("change")) return "change";
  for (const k of ["default", "earlier", "open", "vague"] as const) if (kinds.includes(k)) return k;
  return "confirm";
}

/** Decides nothing as a ruling, though it can answer a question ("Is it live?" "not yet"). */
const UNDECIDED = [
  /^(x+|tbc|tbd .+|to ?do|to be (decided|determined|confirmed)|maybe|perhaps|undecided|pending|not (yet|decided|decided yet)|no decision( yet)?|later|(ask|check with) \S+|noch nicht|pas encore|(todavía|aún) no)$/,
  /^((i|we) )?((have not|havent) decided|(still|im still|we are still|were still|i am still) (thinking|deciding))( yet| about (it|this|that))?$/,
  /^(ill |i will |lets |please |well |we will )?(come|get) back to (me|you|us|it|this|that)( .*)?$/,
  /^(?!(you|u) )(\S+ ){1,3}(decides|will decide|to decide|has to decide)$/,
  /^((it|this|that) )?depends( on .+)?$/,
];
/** A no to the whole play, typed as the ruling on one question. */
const STOPS = /^(not approved|(cancel|stop|kill|scrap|drop|abandon) (this|the|the whole|this whole) (play|plan|workflow))$/;

/**
 * Why a ruling's text settles nothing, or null when it does. `open`: a placeholder, no words or numbers, a question, or
 * any part that says it isn't decided ("tbd", "25, ask the client"). `script`: letters gw's word lists can't read, which
 * could say any of that. `stop`: a no to the whole play. gw never guesses which, so none of them is a ruling.
 */
export function unsettled(ruling: string): "open" | "script" | "stop" | null {
  const text = ruling.replaceAll("\u02bc", "'"); // an apostrophe some keyboards type, in no script of its own
  if (isYes(text)) return null;
  if (OTHER_SCRIPT.test(text)) return "script";
  if (isPlaceholder(text) || /[<[]your [^<>[\]]*[>\]]/i.test(text) || !/[\p{L}\p{N}]/u.test(text) || /\?\W*$/.test(text)) return "open";
  const parts = text.split(/[.,:=;!?\n—–]+| - /);
  if (parts.some((part) => STOPS.test(phrase(part)))) return "stop";
  // "?, 7: yes" starts with no answer.
  if (!/[\p{L}\p{N}]/u.test(text.split(",")[0]!)) return "open";
  return parts.some((part) => classifyReply(part) === "open" || matches(UNDECIDED, phrase(part))) ? "open" : null;
}

/** What a vague "it's wrong" is answered with, once: the four things a play can have wrong. */
export const WHAT_IS_WRONG = "What is wrong: who it targets, what starts it, where results go, or what it costs?";

/** Refuses a change request that doesn't say what to change, instead of spending a run on it. */
export function requireSpecific(text: string, retry: string): void {
  if (classifyReply(text) === "vague") throw new FactoryError(`"${oneLine(text)}" doesn't say what to change, so nothing was recorded. ${WHAT_IS_WRONG} Say it in the same command: ${retry}`);
}

const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c\r\n]*(?:\x07|\x1b\\|\x9c)|\x1b[ -/]*[0-~]/g;
/** Characters that move the cursor, reorder the line or can't be seen. The joiners emoji and some scripts need (U+200C, U+200D) stay. */
const UNSEEN = /[\p{Cc}\u00ad\u061c\u115f\u1160\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\u2800\u3164\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;

/** Text as one line a terminal can be given: without escape codes, control characters or bidi controls; a line break or tab in it is a space. */
export const visible = (line: string): string => line.replace(ESCAPES, "").replace(/[\t\n\v\f\r\u0085\u2028\u2029]+/g, " ").replace(UNSEEN, "").replace(/[^\S ]/g, " ");

/** Text on one line, for a sentence or a command a person copies. It may be an agent's (a question, a default), so it is `visible` too. */
export function oneLine(text: string): string {
  return visible(text).replace(/\s+/g, " ").trim();
}

/** The lines of what a person typed, each on its own and clean. `;` ends one too, so words printed in a one-line command read the same way when it is run. */
export function linesOf(text: string): string[] {
  return text.split(/[\n;]/).map(oneLine).filter(Boolean);
}

/** A person's words as one shell argument: in double quotes when that is safe, else in single quotes. */
export function quoteArg(text: string): string {
  return /["$`\\!]/.test(text) ? `'${text.replaceAll("'", "'\\''")}'` : `"${text}"`;
}

// ---------------------------------------------------------------------------------------------------------
// A reason given to approve past a gap (--accept-unverified, --waive-gold): free text, so it can't be on a closed list

/** Letters outside the Latin script: gw's word lists can't read them. */
const OTHER_SCRIPT = /(?!\p{Script=Latin})\p{L}/u;

/** Asks for a wait. Also looked for in a ruling, which may set a limit but can't hold the approval it comes with. */
const HOLDS =
  /\b(wait(s|ing)?|hold(s|ing)?|stop(s|ped|ping)?|paus(e|ed|ing)|halt|delay(ed)?|postponed?|until|untill|till?|once|pending|yet)\b|\b(do not|never|don\W?t) (\w+ )?(build|start|run|go|publish|ship|launch|approve|proceed)\b/;
/** Short month names count only beside a day: "may" and "mar" are words too. */
const MONTH = "(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sept?(?:ember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)";
/** Sets a time, a condition or a limit, says who decides or where else to publish, or says no. */
const LIMITS = new RegExp(
  `\\b(if|unless|when|whenever|while|after|before|first|assuming|provid(ed|ing)|depend(s|ing)|subject to|condition(al|ally|s)?|only|just|except|exclud(e|es|ing)|limit|limited to|minus|skip|drop|remove|add|change|fix|but|instead|rather|rest|no|without|not|cannot|never|nobody|nothing (?:goes|gets|is|should|may|must|can)|nope|nah|reject(ed)?|unapproved|disapproved?|disagree|decline[ds]?|cancel(led)?|abort|refused?|wrong|maybe|might|may|should|must|needs?|still|next|later|soon|den(y|ied|ies)|ha(s|ve|d) (to|it)|legal|staging|ask|check(ing)?|review(ing)?|sign(s|ed|off)?|today|tonight|tomorrow|(mon|tues|wednes|thurs|fri|satur|sun)day|weeks?|weekend|months?|quarter|eod|eow|\\d+ ?[ap]m|(publish|send|ship|launch|release|deploy|go live)( (it|this|that))? (to|for|in|on|with)|\\d+(st|nd|rd|th)?( of)?[ .-]*(${MONTH})|(${MONTH})[ .-]*\\d+(st|nd|rd|th)?|january|february|march|april|june|july|august|september|october|november|december|nicht|noch|nein|nur|aber|erst|wenn|pas|seulement|sauf|mais|quand|solo|sólo|pero|todavía|aún|hasta|cuando)\\b|n\\Wt\\b|\\b(ca|wo|do|is|are|does|did|was|has|have|should|could|would)nt\\b`,
);
/** Says something is lacking, which a bare "no" doesn't: "no deals" could mean "leave the deals out". */
const LACKS = String.raw`do not have|don\W?t have|does not have|doesn\W?t have|have no|has no|there (?:is|are) no|there\W?s no|not enough`;
const AMOUNT = "any|a|enough|real|usable|clean|good";
const ABOUT = `${AMOUNT}|existing|client|customer|crm|deal|sample`;
/** Marks data as test data. */
const MARKS = "past|previous|historical|known|closed[- ]won|closed[- ]lost|won|labell?ed|test|gold|golden|holdout|backtest|outcome";
const FOR_THIS = "(?: for this (?:play|pilot|client|demo))?";
const LABELS = "(?:holdouts?|labels?|examples?|backtests?|gold|ground truth|history)";
const GENERAL = "(?:data|samples?|records?|deals|domains)(?: set)?";
const TAIL = `(?: exists?| available)?(?: to test (?:on|with|against))?${FOR_THIS}(?: yet)?`;
/**
 * Which test data is missing ("no closed-won data yet", "we don't have labelled examples"): what these flags are for, so
 * it isn't a wait or a no. A word for test labels is enough. A general one ("deals", "records") also needs to be said as
 * lacking: by LACKS in front, by one of MARKS, or by "yet", "to test on", "exist" or "available" after it. "without" never
 * does that ("publish without customer data"), so it goes only with test labels, and not with whose they are. Every word in
 * between is on a list, and the sentence or its clause must end there ("no records to EMEA", "no labels in the CRM - EMEA"
 * are limits); the rest of the reason is still read.
 */
const NO_TEST_DATA = new RegExp(
  `\\b(?:${[
    `without(?: (?:${AMOUNT}|${MARKS}))* ${LABELS}(?: (?:rows?|labels?|data|set))?${FOR_THIS}`,
    `(?:${LACKS}|no)(?: (?:${ABOUT}|${MARKS}))* ${LABELS}(?: (?:rows?|labels?|data|set))?(?: exists?| available)?(?: in (?:the|this|our|your|their) (?:crm|fixture|export|sample|workspace))?(?: to test (?:on|with|against))?${FOR_THIS}(?: yet)?`,
    `(?:${LACKS})(?: (?:${ABOUT}|${MARKS}))* ${GENERAL}${TAIL}`,
    `no(?: (?:${ABOUT}))* (?:${MARKS})(?: (?:${ABOUT}|${MARKS}))* ${GENERAL}${TAIL}`,
    `no(?: (?:${ABOUT}))* ${GENERAL} (?:exists?|available)${FOR_THIS}(?: yet)?`,
    `no(?: (?:${AMOUNT}))* ${GENERAL}(?= to test (?:on|with|against)\\b|${FOR_THIS} yet\\b)${TAIL}`,
  ].join("|")})(?= *(?:$|[.,;)]))`,
  "gm",
);
const DEALS = "(?:deals|accounts|customers|records|wins)";
/**
 * The other everyday ways to say there is nothing to test on, or that this run doesn't need it. Each counts only as a
 * whole sentence or clause: "no events yet" says what is missing, and "no events in EMEA" or "hold out for legal" says
 * something else.
 */
const NOTHING_TO_TEST = new RegExp(
  `^(?:${[
    `(?:(?:there is|there\\Ws) )?(?:no history|nothing|no data|no past ${DEALS}) to hold[ -]?out`,
    "no hold[ -]out(?: (?:set|data|rows|file))?",
    "no (?:job[ -](?:change|move) |event |signal |deal )?history(?: with this signal)?",
    "no (?:past |previous )?(?:job[ -](?:moves|changes)|outcomes|events) (?:(?:recorded|on record)(?: yet)?|yet)",
    "no backtest(?: is)? possible", "no answer key",
    "no (?:past )?(?:closed[- ]won|closed[- ]lost|labell?ed|gold|holdout) (?:list|file|export|deals|data) (?:to|on|at) hand",
    "no gold (?:history|data|records) for a\\d+",
    "(?:the )?(?:client|twin) (?:has|holds) no (?:history|outcomes|past deals)(?: with this signal)?",
    `only \\d+ (?:closed[- ]won|closed[- ]lost|past|labell?ed) ${DEALS}(?: so far)?`,
    "(?:this is )?(?:the )?first (?:run|play) for this client",
    "not needed (?:for|in) (?:a|this) (?:demo|pilot|practice run)",
  ].join("|")})$`,
);
const withoutKnown = (t: string): string => t.split(/([.,;\n]+)/).map((x) => (NOTHING_TO_TEST.test(x.trim()) ? " data" : x)).join("");

/** The characters a reason may use. Anything else (a question, an emoji, another script, strikethrough, a hidden character) is one gw can't vouch for. */
const PLAIN_REASON = /^[A-Za-z\u00c0-\u024f0-9\s.,;:!'"’‘“”()&%+/#@_$€£·–—-]*$/;

/** Whether a ruling's words ask to hold the approval off. */
export const asksToWait = (text: string): boolean => HOLDS.test(text.normalize("NFKC").toLowerCase());

/**
 * Whether a reason to approve could mean anything but "go ahead". It leans towards yes: a false alarm costs one
 * `--as-is`, and a miss would publish on "once Sam is back".
 */
export function reasonInDoubt(text: string): boolean {
  const t = withoutKnown(text.normalize("NFKC").toLowerCase()).replace(NO_TEST_DATA, "data");
  return !PLAIN_REASON.test(t) || MARKET.test(text) || HOLDS.test(t) || LIMITS.test(t) || ["open", "vague"].includes(classifyReply(t));
}

/** Region codes, matched as typed: "US" is a market, "tell us" isn't. */
const MARKET = /\b(US|USA|UK|EU|EEA|EMEA|APAC|LATAM|DACH|ANZ|NAMER|AMER|MEA|GCC)\b/;
const WHO =
  /\b(who|geo|geos|geography|region|regions|country|countries|europe|america|canada|germany|france|asia|companies|accounts|customers|contacts|people|leads|prospects|personas?|titles?|vps?|c[a-z]os?|directors?|managers?|industry|industries|segments?|audiences?|icp|employees|headcount|smbs?|mid market|enterprise|enterprises|startups?|competitors?|agencies|partners|saas)\b/;
const RESTRICTS = /\b(only|just|except|excluding|exclude|unless|without|limit to|not|no|solo|sólo|seulement|sauf|nur|excepto)\b/;
const HOW = /\b(slack|email|emails|sequences?|sequencer|salesforce|hubspot|crm|tasks?|webhook|http|credits?|costs?|budget|cheaper|spend|hourly|daily|weekly|monthly|schedule|triggers?|runs?|per day|batch|steps?|nodes?|branch|fields?|columns?|owners?|routing|route|scor(e|es|ing)|prompt|waterfall|enrich|enrichment|caps?|per seed)\b/;

/** Whether a change is about who the play targets, which Research settles, rather than how the plan does it. Text gw can't read counts: Research is the earliest stage that could need it. */
export function changesWho(text: string): boolean {
  if (rulingAnswers(text).answers.length || OTHER_SCRIPT.test(text)) return true;
  const p = phrase(text);
  return MARKET.test(text) || WHO.test(p) || (RESTRICTS.test(p) && !HOW.test(p));
}

// ---------------------------------------------------------------------------------------------------------
// Answers inside a comment: "Q1: EMEA only; Q2: yes add competitors"

export interface RulingAnswers {
  /** Each `Qn: …`, in the order typed. The last one wins when a question is named twice. */
  answers: { id: string; text: string }[];
  /** Questions named with no `Qn: …` of their own. */
  mentioned: string[];
}

/** Every `Qn: …` or `Qn = …` in a comment, wherever it stands on the line. An answer ends at the next one, or at the line's end. */
export function rulingAnswers(said: string): RulingAnswers {
  // An assistant's advice the person agreed to may name a question; the answer to it is still theirs to give.
  const comment = ownWords(said);
  const found = new Map<string, string>();
  for (const line of comment.split("\n")) {
    const heads = [...line.matchAll(/(?<![\p{L}\p{N}_])Q(\d+)\s*[:=]\s*/giu)];
    heads.forEach((h, i) => {
      const text = line.slice(h.index + h[0].length, heads[i + 1]?.index).replace(/([\s;,]+(and|&))?[\s;,]*$/i, "").trim();
      if (text) found.set(`Q${Number(h[1])}`, text);
    });
  }
  const named = [...comment.matchAll(/(?<![\p{L}\p{N}_])Q(\d+)(?![\p{L}\p{N}_])/giu)].map((m) => `Q${Number(m[1])}`);
  return { answers: [...found].map(([id, text]) => ({ id, text })), mentioned: [...new Set(named)].filter((id) => !found.has(id)) };
}

const SET_ASIDE = "Typed at the gate and set aside before approving: ";
const ASIDE_BETWEEN = " / ";
/** The record of words a person typed at a gate and then approved past by typing approve: they changed nothing, and nobody has to wonder where they went. */
export const setAside = (words: string): string => `${SET_ASIDE}${linesOf(words).join(ASIDE_BETWEEN)}`;
export const isSetAside = (line: string): boolean => line.startsWith(SET_ASIDE);
/** The words such a line keeps; null for any other line. */
export const wordsSetAside = (line: string): string | null => (isSetAside(line) ? line.slice(SET_ASIDE.length) : null);
/**
 * That line with some of its words left out, and `instead` in their place. A slash in the words themselves looks like the
 * end of them, so what follows goes too, up to the next words that `starts` says begin on their own.
 */
export function setAsideWithout(line: string, out: (words: string) => boolean, starts: (words: string) => boolean, instead: string): string {
  const all = line.slice(SET_ASIDE.length).split(ASIDE_BETWEEN);
  let leaving = false;
  const kept = all.filter((w) => !(leaving = out(w) || (leaving && !starts(w))));
  return kept.length === all.length ? line : `${SET_ASIDE}${[...kept, instead].join(ASIDE_BETWEEN)}`;
}
