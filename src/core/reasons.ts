import { FactoryError } from "./factory.ts";

/**
 * What a person typed, read by code and never by a model: the one place that decides whether a reply confirms,
 * changes, defers to the default, leaves a question open or is only a note. The CLI, the Herdr popup and the board
 * all go through it, so the same words do the same thing everywhere.
 */

const ACKNOWLEDGEMENTS = new Set([
  "ok", "okay", "k", "kk", "yes", "y", "yep", "yeah", "yup", "sure", "fine", "good", "great", "right", "correct", "approve", "approved", "agree", "agreed", "accept", "accepted",
  "lgtm", "ack", "acknowledged", "noted", "proceed", "go", "ahead", "ship", "it", "looks", "sounds", "all", "as", "is", "done", "na", "waive", "waived", "please", "pls", "thanks", "thx", "thank", "you",
  "a", "perfect", "exactly", "absolutely", "nice", "cool", "very", "that", "thats", "this", "its", "look", "sound", "seems", "to", "me", "confirm", "confirmed",
  "the", "reading", "plan", "everything", "i", "im", "am", "happy", "with", "spot", "on",
  "si", "sí", "oui", "ja", "да", "はい", "是", "好", "네",
]);

/** Lower case, apostrophes dropped ("that's" is one word), then every run of letters and numbers in any script. */
function wordsOf(text: string): string[] {
  return text.normalize("NFC").toLowerCase().replace(/n\/a/g, "na").replace(/['’`]/g, "").match(/[\p{L}\p{N}\p{M}]+/gu) ?? [];
}

const phrase = (text: string) => wordsOf(text).join(" ");

/** "Nothing", "none" and "skip" agree only in these phrases: "nothing looks right" and "skip this" say the opposite. */
const NOTHING_MORE = /\b(nothing (to (add|change|report)|else|more|further|(id|i would|id like to) change)|(none|nothing|skip)$)/;

/** True for text that says nothing a stage could act on: "ok", "yes", "fine", "looks good", "n/a", "👍", no words at all. A ruling, waiver or acceptance reason must be more; how short it is, or its script, doesn't matter. */
export function isBareAcknowledgement(text: string): boolean {
  return text.split(/[.,;:!?\n—–]+| - /).every((clause) => {
    const words = phrase(clause);
    if (/^(none|nothing|skip)$/.test(words) || wordsOf(clause).every((w) => ACKNOWLEDGEMENTS.has(w))) return true;
    const rest = words.replace(NOTHING_MORE, "");
    return rest !== words && !/\b(none|nothing|skip)$/.test(words) && rest.split(" ").every((w) => !w || ACKNOWLEDGEMENTS.has(w));
  });
}

/** Text that is one `<…>` placeholder and nothing else: gw's own printed command, pasted without filling it in. */
export function isPlaceholder(text: string): boolean {
  return /^\s*<[^<>]*>\s*$/.test(text);
}

/** Refuses a `<…>` placeholder passed as real text. `what` names the flag or field for the message. */
export function rejectPlaceholder(text: string | undefined, what: string): void {
  if (text !== undefined && isPlaceholder(text)) throw new FactoryError(`${what} must be real text, so nothing was recorded. Replace ${text.trim()} with your reason.`);
}

/** Refuses a person's justification that is only an acknowledgement or an unfilled placeholder. `what` names the flag or field for the message. */
export function requireSubstance(text: string, what: string): void {
  rejectPlaceholder(text, what);
  if (isBareAcknowledgement(text)) throw new FactoryError(`${what} needs more than an acknowledgement (got "${text.trim()}"): say what you decide, or the reason, in words a later stage can act on.`);
}

/**
 * - `confirm`: only an acknowledgement ("yes", "looks right", "👍").
 * - `default`: the person leaves it to the default ("-", "you decide", "whatever you think").
 * - `open`: no answer yet ("idk", "ask the client", "?").
 * - `earlier`: what was said before ("same as last time").
 * - `vague`: says something is wrong and not what ("not quite right").
 * - `note`: starts with `note:`, the person's way to say it changes nothing.
 * - `change`: everything else, taken as they typed it.
 */
export type ReplyKind = "confirm" | "default" | "open" | "earlier" | "vague" | "note" | "change";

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
  if (/^note\s*:/i.test(t)) return "note";
  if (t === "-") return "default";
  if (/^[?？¿\s]+$/.test(t) && t) return "open";
  const kinds = t
    .split(/[.,;!?\n—–]+| - /)
    .map(phrase)
    .filter(Boolean)
    .map((p): ReplyKind => {
      for (const c of [p, p.replace(LEAD_IN, "").replace(LEAD_OUT, "")]) {
        if (matches(DEFAULTS, c)) return "default";
        if (matches(OPENS, c)) return "open";
        if (matches(EARLIERS, c)) return "earlier";
        if (matches(VAGUES, c)) return "vague";
      }
      return isBareAcknowledgement(p) ? "confirm" : "change";
    });
  // One clause with content makes the whole reply content: "not sure, maybe EMEA" is recorded as typed.
  if (kinds.includes("change")) return "change";
  for (const k of ["default", "earlier", "open", "vague"] as const) if (kinds.includes(k)) return k;
  return "confirm";
}

/** What a vague "it's wrong" is answered with, once: the four things a play can have wrong. */
export const WHAT_IS_WRONG = "What is wrong: who it targets, what starts it, where results go, or what it costs?";

/** Refuses a change request that doesn't say what to change, instead of spending a run on it. */
export function requireSpecific(text: string, retry: string): void {
  if (classifyReply(text) === "vague") throw new FactoryError(`"${oneLine(text)}" doesn't say what to change, so nothing was recorded. ${WHAT_IS_WRONG} Say it in the same command: ${retry}`);
}

const ESCAPES = /\x1b\[[0-?]*[ -/]*[@-~]|\x9b[0-?]*[ -/]*[@-~]|(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])[^\x07\x1b\x9c\r\n]*(?:\x07|\x1b\\|\x9c)|\x1b[ -/]*[0-~]/g;
/** Characters that move the cursor, reorder the line or can't be seen. The joiners emoji and some scripts need (U+200C, U+200D) stay. */
const UNSEEN = /[\p{Cc}\u00ad\u061c\u180e\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff\ufff9-\ufffb\u{e0000}-\u{e007f}]/gu;

/** Text as one line a terminal can be given: without escape codes, control characters or bidi controls; a line break or tab in it is a space. */
export const visible = (line: string): string => line.replace(ESCAPES, "").replace(/[\t\n\v\f\r\u0085\u2028\u2029]+/g, " ").replace(UNSEEN, "").replace(/[^\S ]/g, " ");

/** Text on one line, for a sentence or a command a person copies. It may be an agent's (a question, a default), so it is `visible` too. */
export function oneLine(text: string): string {
  return visible(text).replace(/\s+/g, " ").trim();
}

/** A person's words as one shell argument: in double quotes when that is safe, else in single quotes. */
export function quoteArg(text: string): string {
  return /["$`\\!]/.test(text) ? `'${text.replaceAll("'", "'\\''")}'` : `"${text}"`;
}

// ---------------------------------------------------------------------------------------------------------
// A condition inside an approval

/** Words that look like a condition and aren't one, removed before looking for a real one. */
const HARMLESS = [
  /\bonly (took|needed|spent|skimmed|glanced|had a (minute|sec|second|moment|look|quick look))\b/g,
  /\bbut (please )?(watch|keep an eye|mind the|be careful|careful|let me know|ping me|tell me|ill|i will|well|we will|thanks|thank you|good|great|fine|ok|okay|nice|it looks|looking forward)\b/g,
  /\bjust (watch|keep an eye|checking|checked|saying|fyi|a note|great|fine|perfect|right|what i (wanted|needed|meant|asked for)|do it|go|ship|run it|approve|approving|as|in time|(read|reviewed) (it|this|the plan|everything))\b/g,
  /\b(without|no|zero) (any )?(further |more |other )?(changes?|comments?|issues?|problems?|reservations?|hesitation|edits?|notes?|concerns?)( needed| required| from me)?\b/g,
  /\b(dont|do not|wouldnt|would not) change (a thing|anything|it)\b/g,
  /\bnothing (to|i would|id|id like to) change\b/g,
  /\bnothing (to (add|report)|else|more|further|wrong|but (good|praise))\b/g,
  /\b(love|like) (the|this|that|these|your) (\w+ )?changes?\b/g,
  /\b(the|your|these|those) (\w+ )?changes? (look|looks|are|is|seem|seems|work|works|make|makes)\b/g,
  /\bnot (bad|a (blocker|problem|big deal|concern))\b/g,
  /\bwhy not\b/g,
  /\b(dont|do not) (see|have) (any|a|an)\b/g,
  /\b(dont|do not) worry\b/g,
  /\bshould (be (good|fine|great|ok|okay|enough)|work|do)\b/g,
  /\bi must say\b/g,
  /\balso (looks?|great|good|fine|nice|happy|agree|like|love|liked|read|checked|reviewed|thanks|thank you)\b/g,
  /\b(can|could|would) (you|we) (please )?(let me know|ping me|tell me|keep me (posted|updated)|send me (an? )?(update|note|link)|notify me)\b/g,
  /\b(can|could) (you|we) (please )?(go( ahead)?|start( it| now)?|proceed|ship( it)?|run it|build it|begin|kick (it|this) off)( now| today| please)?$/g,
  /\b(happy|fine|ok|okay|good|comfortable|cool|satisfied|pleased|agree|agreed) with (the|your|this|that)\b/g,
  /\b(would |id )?prefer(red)? (this|it|that|the plan)( (one|plan|version|design|way|approach))*( too| as well| (to|over) (the|my) (last|old|previous|first) (one|plan|version|design))?$/g,
  /\b(send|make|run|use) (it|this|that)( so)?$/g,
];

const CONDITION = /\b(nothing|none|skip|but|only|except|excepting|excluding|exclude|excludes|unless|without|instead|rather than|just|change|changes|changed|however|although|as long as|provided|on condition|pero|solo|sólo|mais|seulement|sauf|aber|nur|excepto|swap|replace|remove|drop|dont|do not|never|not|should|must|needs? to|limit to)\b/;
/** Asks that carry no word from CONDITION: "can you add …", "I'd rather …", "with a 100 credit cap". */
const REQUESTS = [
  /\b(can|could|would) (you|we|u|it|this|that)\b/,
  /\b((id|i would|we would|wed|would) (much )?rather|prefer|preferably|ideally)\b/,
  /\bwith (an?|the|some|\d).*\b(caps?|limits?|max|maximum|min|minimum|ceiling|budget|threshold|quota)\b/,
  /\bwith .*\b(at most|no more than|up to|or less|or fewer)\b/,
];
/** "also …" opening a clause adds something; so does "also" before an order further in ("and maybe also send …"). */
const ALSO = /^also \S|\balso (use|add|include|send|route|make|cap|limit|move|set|target|put|post|sync|notify|enrich|run|cover|exclude|push|write|email|create)\b/;
const ORDER = /^(use|add|include|send|route|make|cap|limit|move|switch|set|lower|raise|reduce|increase|target|put|post|skip) \S/;

/** Letters outside the Latin script: gw's word lists can't read them, so it can't say the text changes nothing. */
const OTHER_SCRIPT = /(?!\p{Script=Latin})\p{L}/u;

/**
 * Whether an approval's comment asks for something the approved plan may not do. A comment gw can't read (another
 * script) counts, because approving past it would drop it silently. `note:` in front says it changes nothing.
 */
export function addsCondition(text: string): boolean {
  const kind = classifyReply(text);
  if (kind === "note" || kind === "confirm") return false;
  if (kind === "vague" || rulingAnswers(text).answers.length) return true;
  if (OTHER_SCRIPT.test(text)) return true;
  // "a 1,000 credit cap" is one clause.
  return text.replace(/(\d)[.,](?=\d)/g, "$1").split(/[.,;:!?\n—–]+/).some((clause) => {
    const rest = HARMLESS.reduce((s, r) => s.replace(r, " "), phrase(clause)).replace(/\s+/g, " ").trim();
    if (CONDITION.test(rest) || matches(REQUESTS, rest)) return true;
    const words = rest.split(" ");
    while (words.length && (ACKNOWLEDGEMENTS.has(words[0]!) || words[0] === "and" || words[0] === "then")) words.shift();
    const asked = words.join(" ");
    return ORDER.test(asked) || ALSO.test(asked);
  });
}

// ---------------------------------------------------------------------------------------------------------
// "Not yet": words that say to wait, inside an approval

/** What a person says before the point: "yes but please can we hold off", "the client wants us to wait". */
const BEFORE_HOLD = new RegExp(
  `^((${[...ACKNOWLEDGEMENTS].filter((w) => /^[a-z]+$/.test(w) && w !== "skip").join("|")}|but|and|then|so|lets|let|us|we|id|ill|youd|youll|better|should|need|needs|want|wants|would|like|rather|prefer|must|have|has|got|can|could|just|also|maybe|actually|really|sorry|gw|client|customer|says|said|asked|they|everyone|only|build|publish|launch|run|start) )+(?=\\S)`,
);
const HOLDING = [
  /^(hold|holding|wait|stop|pause|halt|hang|freeze|park|delay|postpone|defer|cancel|abort|sit tight|stand by|standby|hold fire)( (off|on|up|tight|please|it|this|that|here|now|thanks|everything|publishing|building|the (launch|publish|release|play|workflow|build|plan)))*( (until|till|til|before|for|because|while|unless|pending) .*| (a|one) (sec|second|min|minute|moment|bit|hour|day|week))?$/,
  /^(no )?not (yet|now|until|till|til)\b/,
  /\b(but|just|though) not (yet|now|today)$/,
  /\b(dont|do not|never|cant|cannot|should not|shouldnt|must not|mustnt|not) (want (it |this |us |you )?to )?(be )?(publish|published|ship|shipped|launch|launched|go live|go|build|start|run|approve|release|deploy|proceed|push|turn (it|this) on|do (it|this|anything))( (it|this|that|anything|the (plan|draft|workflow|play)))?( (yet|now|today|tonight|this week|for now|until .*|till .*|before .*))?$/,
  /^((not )?before|until|till|til|once|after|when|whenever|as soon as|pending|subject to|if) .*\b(signs?|signed|signature|sign off|signoff|approves?|approved|approval|agrees?|confirms?|confirmed|okays?|pays|paid|contract|says (yes|ok|okay|go))\b/,
  /^(too (early|soon)|hold)$/,
];

/**
 * Whether the words say to hold off: "wait", "not yet", "don't publish", "once the client signs". Only a clause that says
 * so itself counts, so a ruling that uses the word ("stop on empty rows", "1: wait for enrichment") is still a ruling.
 */
export function saysToHold(text: string): boolean {
  return text.split(/[.,;!?\n—–]+| - /).map(phrase).some((p) => p && (matches(HOLDING, p) || matches(HOLDING, p.replace(BEFORE_HOLD, ""))));
}

/** Everyday remarks that name a time or an "if" and ask for no wait, removed before looking for one. */
const NO_WAIT = [
  /\b((can|could|would|will) you |please )?(let me know|ping me|tell me|notify me|keep me (posted|updated)|message me|email me|slack me)\b(?!.*\b(before|first|until|till)\b).*$/,
  /\b(after|since|now that) (the|your|these|those|that|this) (\w+ )?(changes?|fix(es)?|edits?|updates?|rework|replan|revision)\b/,
  /\b(better|clearer|cheaper|simpler|nicer|same|as) (than )?before\b/,
  /\bfirst (rate|class|pass|version|time)\b/,
  /\b(talk|speak|see you|chat|catch up)\b.*$/,
];
const WAITING =
  /\b(until|till|til|once|after|when|whenever|as soon as|before|first|later|soon|eventually|yet|tomorrow|tonight|mon|monday|tuesday|wednesday|thursday|friday|saturday|sunday|weekend|next (week|month|sprint|quarter|year)|end of (the )?(day|week|month)|eod|eow|if|pending|subject to|assuming|contingent|depending|depends|conditional|conditionally|on hold|wait|waits|waiting|pause|paused|postpone|postponed|delay|delayed|hold (off|on|it|this|that))\b/;

/**
 * Whether an approval's comment asks for a wait gw can't keep: saysToHold, or any time or "if" the approval is tied to
 * ("ship it monday", "lgtm once legal signs"). Approving starts the next stage at once, so none of them can be honored.
 */
export function asksToWait(text: string): boolean {
  if (classifyReply(text) === "note") return false;
  return saysToHold(text) || text.split(/[.,;:!?\n—–]+/).some((clause) => WAITING.test(NO_WAIT.reduce((s, r) => s.replace(r, " "), phrase(clause))));
}

// ---------------------------------------------------------------------------------------------------------
// A plain yes, for the approvals that act on the outside world at once

/** Every word a plain yes may use. None of them can say when, who, only, not or unless, in any order. */
const YES_WORDS = new Set(
  `yes yep yeah yup y sure ok okay k kk fine good great nice cool perfect excellent awesome amazing wonderful fantastic brilliant lovely beautiful solid correct right exactly absolutely definitely totally
  agree agreed accept accepted approve approved approving confirmed lgtm sgtm go ahead proceed ship publish launch it this that thats its all alright everything workflow play look looks sound sounds seem seems is are as to me i im am ive we
  happy pleased satisfied with very really so thanks thank thx please pls and love like a lets now just work job the reviewed checked live`.split(/\s+/),
);
/** A clause needs one of these: the words around them ("it", "is", "to me") agree to nothing by themselves. */
const YES = /\b(yes|yep|yeah|yup|y|sure|ok|okay|k|kk|fine|good|great|nice|cool|perfect|excellent|awesome|amazing|wonderful|fantastic|brilliant|lovely|beautiful|solid|correct|right|exactly|absolutely|definitely|totally|agree|agreed|accept|accepted|approve|approved|approving|confirmed|lgtm|sgtm|go|proceed|ship|publish|launch|happy|pleased|satisfied|love|alright)\b/;
/** What a yes may stand next to: "reviewed, looks good". */
const READ_IT = /^((i|we|ive) )?(reviewed|checked)( (it|this|all|everything|the (workflow|play)))?$/;
/** Whole phrases that mean yes and use a word YES_WORDS can't have on its own. */
const YES_PHRASES: [RegExp, string][] = [
  [/( |^)((with|and) )?(no|zero|without)( any)?( further| other| more)? (changes?|comments?|notes?|issues?|problems?|concerns?|reservations?|edits?)( needed| required)?( from (me|us|my side|our side))?$/, " ok"],
  [/^nothing to (add|change)$/, "ok"],
  [/^(the |all the )?(draft|results?|tests?|routing|copy|build|audit|numbers|output|verification|steps|client|customer|team)( and (the )?(draft|results?|tests?|routing|copy|build|audit|numbers|output|verification|steps))? (looks?|sounds?|seems?|is|are) /, "it looks "],
  [/^(i|we) (really )?like (it|this|that|the workflow)$/, "ok"],
  [/^(i|we) confirm$/, "ok"],
  [/\b(fine|good|great|ok|okay) (by|with|for|from) (me|us|my side|our side)\b/, "good"],
  [/\b(thanks|thank you|thx)( (so|very) much| a lot)?\b/, "thanks"],
  [/\bgo for it\b/, "go"],
  [/^((just|lets|please) )*do it( now| please)?$/, "go"],
  [/\b(spot on|good enough|signed off|send it|turn it on|make it live|of course|well done|100 yes)\b/, "ok"],
];
/** A yes on its own in another language, or no comment at all. */
const YES_ALONE = new Set(["si", "sí", "oui", "ja", "да", "はい", "是", "好", "네", "na", "none", "no comment", "no comments"]);
const YES_EMOJI = /(👍|👌|🚀|✅|✔|🎉|💯|🙌|🙏|🔥|❤|💚|😀|😃|😄|😊|🙂|😍|👏|💪|🥳|🤝)[\u{1F3FB}-\u{1F3FF}]?\uFE0F?/gu;

/**
 * Whether a comment is only agreement. An allow-list: gw's lists of refusing words always miss some way to say "not yet",
 * so before Publish anything not recognised as a yes counts as something else, a typo and another script included.
 */
export function isAgreement(text: string): boolean {
  const said = text.trim().replace(/^note\s*:/i, "");
  const plain = said.replace(YES_EMOJI, " ").replace(/\bwe['’]re\b/gi, "we are").replace(/\b100%/g, "100 ");
  // Letters, digits and plain punctuation only: a stop sign, a hidden character or a question isn't a yes.
  if (/[^\p{L}\p{M}\p{N}\s.,;:!'"’‘“”()&/*_~+–—…-]/u.test(plain) || /[:;]-?\(/.test(plain)) return false;
  // "ok for US" names a market; "ok for us" doesn't.
  if (MARKET.test(plain)) return false;
  const clauses = plain.split(/[.,;:!()\n–—…]+| - /).map(phrase).filter(Boolean);
  if (!clauses.length) return plain !== said;
  const kinds = clauses.map((c): "yes" | "read" | null => {
    if (YES_ALONE.has(c)) return "yes";
    if (READ_IT.test(c)) return "read";
    const p = YES_PHRASES.reduce((x, [r, as]) => x.replace(r, as), c).trim();
    // Thanks alone agrees to nothing; next to a yes it's polite.
    if (p === "thanks") return "read";
    // "is it good to go" asks.
    return !/^(is|are|am)\b/.test(p) && p.split(" ").every((w) => YES_WORDS.has(w)) && YES.test(p) ? "yes" : null;
  });
  return !kinds.includes(null) && kinds.includes("yes");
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
export function rulingAnswers(comment: string): RulingAnswers {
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
