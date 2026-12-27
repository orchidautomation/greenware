/**
 * The client's decisions as a gate holds them (ORCHID-766). Every stage goes by all of them, so a yes to a review is a
 * yes to them as they were then: the hash `--expect` names covers them, and one recorded since is named in the refusal.
 * What a yes can't do is put a decision into a play that was planned before it, so the refusal says what does.
 */
import { type Decision, currentDecisions, decisionLog, HOLDOUTS_KEY } from "./decisions.ts";
import type { Factory } from "./factory.ts";
import { describeEntry, loadFieldMap } from "./fields.ts";
import { stageDef } from "./pipeline.ts";
import { movedAudienceLines } from "./plan-audiences.ts";
import { changeCommand } from "./questions.ts";
import { oneLine } from "./reasons.ts";
import type { ReviewLine } from "./review.ts";
import type { PlayState } from "./schemas.ts";
import type { TypedFlag } from "./typed-flags.ts";

const worded = (d: Decision): string => d.value + (d.note ? ` (${d.note})` : "");

/** Every decision in force by key, field mappings included, as the person reads it: never who made it or when. */
export function decidedNow(f: Factory, client: string): Record<string, string> {
  return Object.fromEntries([
    ...currentDecisions(f, client).map((d) => [d.key, worded(d)]),
    ...Object.entries(loadFieldMap(f, client)).map(([concept, e]) => [`fields.${concept}`, describeEntry(e)]),
  ]);
}

/** The keys that differ between two readings. */
export const decidedKeys = (then: Record<string, string>, now: Record<string, string>): string[] => [...new Set([...Object.keys(then), ...Object.keys(now)])].filter((k) => then[k] !== now[k]).sort();

const MOST = 160;
/** A value on one line. One of two long values starts just before they part, so the difference is never cut off. */
function said(value: string, other = ""): string {
  const [a, b] = [oneLine(value), oneLine(other)];
  let same = 0;
  while (same < a.length && a[same] === b[same]) same++;
  const from = a.length > MOST && same > 40 ? same - 20 : 0;
  return `"${from ? "…" : ""}${a.slice(from, from + MOST)}${a.length > from + MOST ? "…" : ""}"`;
}

/** What is different about the client's decisions, each by its key, or "" when nothing is. */
export function decidedChanges(then: Record<string, string>, now: Record<string, string>): string {
  return decidedKeys(then, now).map((k) => (now[k] === undefined ? `${k} is gone (it said ${said(then[k]!)})` : then[k] === undefined ? `${k} is new: ${said(now[k])}` : `${k} said ${said(then[k], now[k])} and says ${said(now[k], then[k])} now`)).join("; ");
}

/**
 * From when a decision came too late for the play's plan (or its contract, where it has no plan), which every later
 * stage works from: when the attempt that wrote it began. One that only checked the files again read no decision.
 */
function plannedAt(play: PlayState): string {
  const wrote = play.attempts.filter((a) => a.stage === (play.deliverable === "workflow" ? "plan" : "spec")).at(-1);
  return wrote?.wroteFrom ?? wrote?.startedAt ?? play.createdAt;
}

/** A client decision that came after the play was planned: what it says, and what it said when the plan was made, where it said anything. */
export interface LateDecision { key: string; value: string; was?: string }
/** `reject`: the command that goes back to where the play takes them in, "" when there are none. */
export interface DecidedSincePlan { decisions: LateDecision[]; reject: string }

/**
 * The client's decisions this play was made without, for a gate to show before anybody says yes. One set back to what
 * it said when the play was planned isn't among them, nor is the one the gates themselves go by (`verify.holdouts`).
 */
export function decidedSincePlan(f: Factory, play: PlayState, gate: "A" | "B"): DecidedSincePlan {
  const since = plannedAt(play);
  const then = new Map(decisionLog(f, play.client).filter((d) => d.at < since).map((d) => [d.key, worded(d)]));
  const decisions = [
    ...currentDecisions(f, play.client).filter((d) => d.key !== HOLDOUTS_KEY && d.at >= since && then.get(d.key) !== worded(d)).map((d) => ({ key: d.key, value: worded(d), ...(then.has(d.key) ? { was: then.get(d.key)! } : {}) })),
    // The field map keeps no history: only when an entry was last decided.
    ...Object.entries(loadFieldMap(f, play.client)).filter(([, e]) => (e.at ?? "") >= since).map(([concept, e]) => ({ key: `fields.${concept}`, value: describeEntry(e) })),
  ];
  return { decisions, reject: goBack(play, decisions.map((d) => d.key)) };
}

/** The command that sends the play back to go by these decisions. */
export function goBack(play: PlayState, keys: readonly string[], typed?: readonly TypedFlag[]): string {
  return keys.length ? changeCommand(play, `Follow the client's ${keys.length === 1 ? "decision" : "decisions"} ${keys.join(", ")}`, { typed }).replace(/^To change it: /, "") : "";
}

/** The stage that goes by the client's decisions. */
const backTo = (play: PlayState, gate: "A" | "B"): string => stageDef(play.deliverable === "workflow" ? "plan" : gate === "A" ? "spec" : "build", play.deliverable).title;

export const notInPlay = (d: LateDecision): string => `NOT IN THIS PLAY: the client's decision ${d.key}: "${oneLine(d.value)}", made after the plan${d.was === undefined ? "" : `, which went by ${said(d.was, d.value)}`}`;

/** decidedSincePlan as the gate says it: a line for each decision, in full, and what puts them into the play. */
export function decidedSinceLines(f: Factory, play: PlayState, gate: "A" | "B"): ReviewLine[] {
  const { decisions, reject } = decidedSincePlan(f, play, gate);
  if (!decisions.length) return [];
  return [
    ...decisions.map((d): ReviewLine => ({ text: notInPlay(d), tone: "bad" })),
    { text: `  Approving goes ahead without ${decisions.length === 1 ? "it" : "them"}. Only going back to ${backTo(play, gate)} puts ${decisions.length === 1 ? "it" : "them"} in: ${reject}`, tone: "warn" },
  ];
}

/**
 * All a gate says of what is newer than the plan, finished lines with their tone, for any screen to print whole and
 * first: the client's decisions the play was made without and, at Gate B, the plan's audiences that hold another number
 * than at Gate A. None of it is in `shownAtGate`'s "warnings", which has the decisions and the numbers by name.
 */
export const sincePlanLines = (f: Factory, play: PlayState, gate: "A" | "B"): ReviewLine[] => [...decidedSinceLines(f, play, gate), ...(gate === "B" ? movedAudienceLines(f, play) : [])];

/**
 * What makes decisions count that came after the play was planned: another yes only says the person has seen them. ""
 * when the plan was made with them, and for the one decision the gates themselves go by.
 */
export function howToCount(f: Factory, play: PlayState, gate: "A" | "B", keys: readonly string[], typed?: readonly TypedFlag[]): string {
  const since = decidedSincePlan(f, play, gate).decisions.map((d) => d.key);
  const inForce = decidedNow(f, play.client);
  // One that is gone has no time any more, so nobody can tell that the plan was made without it.
  const late = keys.filter((k) => k !== HOLDOUTS_KEY && (since.includes(k) || inForce[k] === undefined));
  if (!late.length) return "";
  const [it, that] = late.length === 1 ? ["it", "that decision"] : ["them", "those decisions"];
  return `This play was ${gate === "A" ? "planned" : "built"} before ${that}, and approving again does not put ${it} in the play. Only going back to ${backTo(play, gate)} does: ${goBack(play, late, typed)}`;
}
