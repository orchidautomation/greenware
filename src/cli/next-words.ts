/**
 * src/core/next.ts words its steps for an agent that speaks for a person ("the user answers these; record their
 * words"), and `--json` and the maestro keep that. At a terminal the reader is the person, so the text views pass each
 * step through here first (ORCHID-757). Only phrases next.ts writes itself are matched, so a message or a name inside a
 * reason stays as it was. test/raw-asks.test.ts reads next.ts and fails when it gains agent wording with no line here.
 */
import type { Next } from "../core/next.ts";

const REASONS: readonly [RegExp, string][] = [
  [/the user answers these; record their words with (gw answer \S+ Qn(?: --expect <print>)?) "…" \(- accepts a default they chose\)/, 'answer each one with $1 "…" (- takes its default)'],
  [/: the user reopens Gate A (to rerun .*?|so Plan .*?), then approves again/, ": reopen Gate A $1, then approve again"],
  [/( needs it): the user signs in again in their own terminal first$/, "$1: sign in again first"],
  [/'s agent needs the user: /, "'s agent needs you: "],
  [/; ask the user for each CSV, then have them run the command in their own terminal and confirm it \(the prompt, not --yes; an agent never confirms\); /, "; save each CSV with this command and confirm it; "],
  [/^the user wants changes: /, "if you want changes: "],
  [/; tell the user before they review it, and pass any rulings they've already given in --comment/, "; do that before reviewing it, and put any rulings you've already made in --comment"],
  [/"Qn: <their answer>"/, '"Qn: <your answer>"'],
  [/\(a CSV they import by hand\)/g, "(a CSV you import by hand)"],
  [/: ask the user about each exact use, and put only the ones they approve in --allow-table/, ": put only the uses you approve in --allow-table"],
  [/, which only the user can do: show them, and put each in --ack-todo only once they've seen it/, ", which only you can do: put each in --ack-todo once you've read it"],
  [/: ask the user for the most items one input fans out to and pass it as --max-fanout <N>/, ": pass the most items one input fans out to as --max-fanout <N>"],
  [/: ask the user which saved audience to use instead and reject with their words so Plan replans \(if they restore it in Clay instead/, ": reject it and say which saved audience to use instead, so Plan replans (if you restore it in Clay instead"],
  [/^Gate A needs the user's rulings on (.*?): show them, then pass their words/, "Gate A needs your rulings on $1: read them, then put your rulings in --comment"],
  [/; tell the user first what the plan itself says: /, "; the plan itself says: "],
  [/; tell the user first: This plan doesn't say whether it leaves out anything they asked for or agreed to/, "; this plan doesn't say whether it leaves out anything you asked for or agreed to"],
  [/; not everything the user asked for or agreed to has a place in the plan, so tell them each before they decide: /, "; not everything you asked for or agreed to has a place in the plan: "],
  [/; tell the user once, as a plain fact: /, "; "],
  [/; tell the user first: This plan doesn't say/, "; this plan doesn't say"],
  [/; kept from the user's earlier approval, and given again by the next one, so tell them: /, "; kept from your earlier approval, and given again by the next one: "],
  [/; approving also accepts, so tell the user first: /, "; approving also accepts: "],
  [/ only if the user approves it(?=;|$)/g, " only if you approve it"],
  [/ only if the user says that it doesn't apply, else reject so that the plan applies it(?=;|$)/g, " only if it doesn't apply, else reject so that the plan applies it"],
  [/Gate A is the user's decision: show them /, "Gate A is your decision: review "],
  [/, and they stop for the user's ruling/, ", and they stop for your ruling"],
  [/: the user sends it back to Verify for a fresh run/, ": send it back to Verify for a fresh run"],
  [/: ask the user whether they have that signal in Clay\. If not, /, ": look in Clay for that signal. If you don't have it, "],
  [/^if they have one: /, "if you have one: "],
  [/: show the user both \(gw show\), and run this only if they keep the old one for this plan\. To have the new one created instead, they delete the old one \(/, ": look at both (gw show), and run this only to keep the old one for this plan. To have the new one created instead, delete the old one ("],
  [/\. The user restores it, and then (Gate \w) can be approved; only if they can't is the play planned again with this, and then they approve both gates again$/, ". Restore it, and then you can approve $1; only if you can't, have the play planned again with this, and then approve both gates again"],
  [/\. Publish needs this from the user too: /, ". Publish needs this from you too: "],
  [/^what Publish still needs from the user, before or after they sign in$/, "what Publish still needs from you, before or after you sign in"],
  [/^tell the user what still needs them, because /, "what still needs you, because "],
  [/, and which one is the user's choice: gw recommends neither$/, ", and which one is your choice: gw recommends neither"],
  [/: the user gives the value of each, and then Build/, ": give the value of each, and then Build"],
  [/Gate B is the user's decision \((.*?)\): show them the engine's verdicts/, "Gate B is your decision ($1): review the engine's verdicts"],
  [/; tell them (.*?) didn't stop the play because an earlier ruling of theirs covers (\S+) \(gw show has each with that ruling\), and ask whether it still holds/, "; $1 didn't stop the play because an earlier ruling of yours covers $2 (gw show has each with that ruling): check that it still holds"],
  [/^only if the user says to publish without /, "only to publish without "],
  [/\. Only the user records that nothing went live, once they have looked; then gw retry publishes$/, ". Once you have looked and nothing went live, record that; then gw retry publishes"],
  [/\. Once the user has settled that, retry publishes /, ". Once you have settled that, retry publishes "],
  [/^only if the user says that no step needs /, "only if no step needs "],
  [/^only if the user says that /, "only if "],
  [/ is a value only the user can give\. /, " is a value only you can give. "],
  [/\. Gate B can't be approved on this draft: with the user's OK, Build puts (.*?) in and Verify tests /, ". Gate B can't be approved on this draft: this has Build put $1 in and Verify test "],
  [/; the plan doesn't say whether it brings a value back, so ask them: --value '<their answer>' if it does/g, "; the plan doesn't say whether it brings a value back: add --value '<your answer>' if it does"],
  [/publishing requires the user's explicit --ack-no-standards/, "publishing requires your explicit --ack-no-standards"],
  [/; also tell them (.*?) stays published next to the new workflow \(Greenware can't unpublish\): they unpublish in Clay first, or keep it, which --ack-live records \(never on their behalf\)/, "; $1 stays published next to the new workflow (Greenware can't unpublish): unpublish it in Clay first, or keep it, which --ack-live records"],
  [/^revise the contract with their ruling/, "revise the contract with your ruling"],
  [/\. The user decides whether to give Build/, ". You decide whether to give Build"],
  [/\. The user decides which: /, ". You decide which: "],
  [/^the user rules that every needs-a-human finding must be fixed/, "rule that every needs-a-human finding must be fixed"],
  [/ stopped for the user \(/, " stopped for you ("],
  [/; accepting is their call/, "; accepting is your call"],
  [/; ask the user to reword it as a workflow/, "; reword it as a workflow"],
  [/: the user reviews them again; reopening replans/, ": review them again; reopening replans"],
  [/, so the user restores it with the gw clay command in that message \(or reopens Gate A for a new cut\), then retries Publish/, ", so restore it with the gw clay command in that message (or reopen Gate A for a new cut), then retry Publish"],
  [/, so the user reopens Gate B: (.*?), and they approve again/, ", so reopen Gate B: $1, and you approve again"],
  [/: the user reopens Gate B, Build makes it again, and they approve again/, ": reopen Gate B, Build makes it again, and you approve again"],
  [/^when they can't tell what became of it: /, "when you can't tell what became of it: "],
  [/: only the user can delete (it|them), in Clay, if /, ": delete $1 in Clay if "],
  [/, so the user ends it: the way on is a new play/, ", so end it: the way on is a new play"],
  [/: the user reopens Gate B, and Build, Verify and Audit lead back to it/, ": reopen Gate B, and Build, Verify and Audit lead back to it"],
  [/: once the user knows it no longer runs, they delete (.+?), then retry publishes/, ": once you know it no longer runs, delete $1, then retry publishes"],
  [/, and if it isn't there the user reopens Gate (\S+) and re-approves to send it/, ", and if it isn't there reopen Gate $1 and approve again to send it"],
  [/\. Only the user can do this: once they have, retry runs Build again/, ". Only you can do this: once you have, retry runs Build again"],
  [/\. Only the user can do this: once they have, they record it/, ". Only you can do this: once you have, record it"],
  [/\. Only the user adds them, from events/, ". Only you can add them, from events"],
  [/\. Retry once the user has done what it says/, ". Retry once you have done what it says"],
  [/: the user undoes the edit \(restores the values that were changed\), then retries;/, ": undo the edit (restore the values that were changed), then retry;"],
  [/: nothing starts it until the user resumes it/, ": nothing starts it until you resume it"],
  [/^once the user has unpublished it in Clay: Build makes it again, and they approve again$/, "once you have unpublished it in Clay: Build makes it again, and you approve again"],
  [/\. Only the user can unpublish it, in Clay: once they have, they reopen Gate B, Build makes it again, and they approve again/, ". Only you can unpublish it, in Clay: once you have, reopen Gate B, Build makes it again, and you approve again"],
  [/\. Only the user can unpublish it, in Clay, or put it right there: once they have, retry goes on/, ". Only you can unpublish it, in Clay, or put it right there: once you have, retry goes on"],
  [/: the user reopens Gate B, Build makes it again, and they approve again/, ": reopen Gate B, Build makes it again, and you approve again"],
  [/^when what they made of it in Clay should stay: /, "when what you made of it in Clay should stay: "],
  [/\. Only the user can unpublish it, in Clay: once they have, retry goes on/, ". Only you can unpublish it, in Clay: once you have, retry goes on"],
  [/\. Only the user records that nothing went live, once they have looked; then gw retry goes on/, ". Record that nothing went live once you have looked; then gw retry goes on"],
  [/\. Only the user records that nothing went live, once they have looked; then gw retry publishes/, ". Record that nothing went live once you have looked; then gw retry publishes"],
  [/\. Once the user has settled that, retry publishes what Gate B approved/, ". Once you have settled that, retry publishes what Gate B approved"],
  [/\. Only the user records that nothing went live, once they have looked; then they reopen Gate B/, ". Record that nothing went live once you have looked; then reopen Gate B"],
  [/\. Only the user records that nothing went live, once they have looked; then gw retry publishes/, ". Record that nothing went live once you have looked; then gw retry publishes"],
  [/\. Once the user has settled that, retry publishes/, ". Once you have settled that, retry publishes"],
  [/\. Only the user can decide it, in Clay: once they have, retry goes on/, ". Only you can decide it, in Clay: once you have, retry goes on"],
  [/\. Only the user can delete it, in Clay, when it shouldn't be used: once they have, retry goes on/, ". Only you can delete it, in Clay, when it shouldn't be used: once you have, retry goes on"],
  [/\. Only the user says so, once they have looked in Clay; then gw retry records it/, ". Say so once you have looked in Clay; then gw retry records it"],
  [/, so the user pauses it first/, ", so pause it first"],
  [/\. Once the user has looked at it in Clay, retry reads it again/, ". Once you have looked at it in Clay, retry reads it again"],
  [/^once the user has unpublished it in Clay, or put it right there: /, "once you have unpublished it in Clay, or put it right there: "],
  [/\. Only the user can deny it\./, ". Only you can deny it."],
  [/: the user fixes that in Clay first, then retry publishes/, ": fix that in Clay first, then retry publishes"],
  [/, and the user is asked at Gate B again/, ", and you're asked at Gate B again"],
  [/and a retry stops here again: the user reopens Gate B, and /, "and a retry stops here again: reopen Gate B, and "],
  [/: once the user knows it no longer runs, they delete (\S+), then retry publishes/, ": once you know it no longer runs, delete $1, then retry publishes"],
  [/; starting a fresh loop budget is the user's call/, "; starting a fresh loop budget is your call"],
  [/: ask which client it is for before running it$/, ": settle which client it is for"],
  [/^a person stopped it /, "it was stopped "],
  [/ first: only the user says what they found, and gw retry goes on once it is recorded\. If they can't tell, /, " first: record what you found, and gw retry goes on. If you can't tell, "],
  [/\. Only the user says that they looked\. If they can't tell, /, ". The code says that you looked. If you can't tell, "],
  [/\. The user looks in Clay and answers again, with --use and the id when Clay shows what it made; then gw retry goes on/, ". Look in Clay and answer again, with --use and the id when Clay shows what it made; then gw retry goes on"],
  [/; resume only with their OK$/, "; resume it when you're ready"],
  [/\. A person signs in once with `(gw client login \S+)` in their own terminal; /, ". Sign in once with `$1`; "],
];

const COMMANDS: readonly [RegExp, string][] = [
  [/<(?:the user's|their) /g, "<your "],
  [/<the user's>/g, "<yours>"],
  [/, only if the user approved it>/g, ", only if you approve it>"],
  [/, only if the user says that it doesn't apply>/g, ", only if it doesn't apply>"],
  [/, once the user has seen it>/g, ", once you have read it>"],
];

const reword = (text: string, rules: readonly [RegExp, string][]) => rules.reduce((t, [from, to]) => t.replace(from, to), text);

/** A command as the person at the terminal reads it: placeholders written for agents ("<their words>") are the person's own. */
export const commandForReader = (command: string): string => reword(command, COMMANDS);
/** Gate B's opening line, which next.ts writes as a JSON string because Clay's own words are in it. */
const OPENING = /^tell the user this before anything else, word for word: ("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*") Then /;

/** A step's reason as the person reads it, for a view that shows it without the step. Clay's own words are shown as they are; only what next.ts says after them is reworded. */
export function reasonFor(reason: string): string {
  const opening = OPENING.exec(reason);
  return opening ? `${JSON.parse(opening[1]!) as string} Then: ${reword(reason.slice(opening[0].length), REASONS)}` : reword(reason, REASONS);
}

/** A step as the person at the terminal reads it. Rewording twice changes nothing. */
export function forReader(n: Next): Next {
  return {
    ...n,
    command: n.command === null ? null : commandForReader(n.command),
    reason: reasonFor(n.reason),
    ...(n.alternatives ? { alternatives: n.alternatives.map(forReader) } : {}),
  };
}
