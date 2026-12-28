/**
 * The client's decisions as a gate holds them (ORCHID-766). Every stage goes by all of them, so a yes to a review is a
 * yes to them as they were then: the hash `--expect` names covers them, and one recorded since is named in the refusal.
 * What a yes can't do is put a decision into a play that was planned before it, so the refusal says what does.
 */
import { type Decision, currentDecisions, decisionLog, HOLDOUTS_KEY } from "./decisions.ts";
import type { Factory } from "./factory.ts";
import { describeEntry, type FieldEntry, loadFieldMap } from "./fields.ts";
import { stageDef } from "./pipeline.ts";
import { movedAudienceLines } from "./plan-audiences.ts";
import { changeCommand } from "./questions.ts";
import { oneLine } from "./reasons.ts";
import type { ReviewLine } from "./review.ts";
import type { PlayState } from "./schemas.ts";
import type { TypedFlag } from "./typed-flags.ts";

const worded = (d: Decision): string => d.value + (d.note ? ` (${d.note})` : "");
/** A field mapping with all of it that a stage reads: a note can change what to do with the field. "none" has its note as the reason already. */
const wordedEntry = (e: FieldEntry): string => describeEntry(e) + (e.note && !("none" in e && e.none === e.note) ? ` (${e.note})` : "");

/** Every decision in force by key, field mappings included, as the person reads it: never who made it or when. */
export function decidedNow(f: Factory, client: string): Record<string, string> {
  return Object.fromEntries([
    ...currentDecisions(f, client).map((d) => [d.key, worded(d)]),
    ...Object.entries(loadFieldMap(f, client)).map(([concept, e]) => [`fields.${concept}`, wordedEntry(e)]),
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

/** The stages that write what every later one works from, and so go by the client's decisions as they are when they start. */
const KEPT_AT: readonly string[] = ["spec", "plan"];

/** The client's decisions, kept with the play as this stage's agent is about to read them. An attempt that only checks the files again keeps the ones they were written by. */
export const decidedAtStart = (f: Factory, play: PlayState, checksOnly: boolean): Pick<PlayState, "decidedThen"> =>
  checksOnly || !KEPT_AT.includes(play.stage) ? {} : { decidedThen: { ...play.decidedThen, [play.stage]: decidedNow(f, play.client) } };

/** The stage whose files every later one works from. */
const planner = (play: PlayState): "plan" | "spec" => (play.deliverable === "workflow" ? "plan" : "spec");

/** The decisions a gate goes by: not the one it reads itself (`verify.holdouts`), which counts from the moment it is made. */
const forStages = (d: Record<string, string>): Record<string, string> => Object.fromEntries(Object.entries(d).filter(([k]) => k !== HOLDOUTS_KEY));

/**
 * For a play whose plan an older gw started, which kept no decisions: from when one came too late, by the clock of
 * whoever made it. That is when the attempt that wrote the plan began; one that only checked the files again read no decision.
 */
function plannedAt(play: PlayState): string {
  const wrote = play.attempts.filter((a) => a.stage === planner(play)).at(-1);
  return wrote?.wroteFrom ?? wrote?.startedAt ?? play.createdAt;
}
function lateByTime(f: Factory, play: PlayState): LateDecision[] {
  const since = plannedAt(play);
  const then = new Map(decisionLog(f, play.client).filter((d) => d.at < since).map((d) => [d.key, worded(d)]));
  return [
    ...currentDecisions(f, play.client).filter((d) => d.key !== HOLDOUTS_KEY && d.at >= since && then.get(d.key) !== worded(d)).map((d) => ({ key: d.key, value: worded(d), ...(then.has(d.key) ? { was: then.get(d.key)! } : {}) })),
    // The field map keeps no history: only when an entry was last decided.
    ...Object.entries(loadFieldMap(f, play.client)).filter(([, e]) => (e.at ?? "") >= since).map(([concept, e]) => ({ key: `fields.${concept}`, value: wordedEntry(e) })),
  ];
}

/**
 * A client decision the play was made without. `value`: what it says, none when it is gone. `was`: what it said when the
 * plan (or the contract) was written, where it said anything. `contractOnly`: the plan was written with it, and the
 * contract, which Spec wrote before, maybe not.
 */
export interface LateDecision { key: string; value?: string; was?: string; contractOnly?: true }
/** `reject`: the command that goes back to where the play takes them in, "" when there are none. */
export interface DecidedSincePlan { decisions: LateDecision[]; reject: string }

/**
 * The client's decisions this play was made without, for a gate to show before anybody says yes: what they say now
 * against what they said when the plan was started, whatever their dates are. One can reach this checkout long after it
 * was made (a merged branch), or be dated by a clock that is wrong. One set back to what it said then isn't among them.
 */
export function decidedSincePlan(f: Factory, play: PlayState, gate: "A" | "B"): DecidedSincePlan {
  const now = forStages(decidedNow(f, play.client));
  const against = (then: Record<string, string>): LateDecision[] => decidedKeys(forStages(then), now).map((key) => ({ key, ...(now[key] === undefined ? {} : { value: now[key] }), ...(then[key] === undefined ? {} : { was: then[key] }) }));
  const atPlan = play.decidedThen?.[planner(play)];
  const late = atPlan ? against(atPlan) : lateByTime(f, play);
  const atSpec = play.deliverable === "workflow" ? play.decidedThen?.spec : undefined;
  const contract = atSpec ? against(atSpec).filter((d) => !late.some((x) => x.key === d.key)).map((d): LateDecision => ({ ...d, contractOnly: true })) : [];
  const decisions = [...late, ...contract];
  return { decisions, reject: goBack(f, play, gate, decisions.map((d) => d.key)) };
}

/** Whether only Spec takes all of these in: it wrote the contract, which says what Verify checks, without one of them. */
function needsSpec(f: Factory, play: PlayState, keys: readonly string[]): boolean {
  const then = play.deliverable === "workflow" ? play.decidedThen?.spec : undefined;
  if (!then) return false;
  const now = decidedNow(f, play.client);
  return keys.some((k) => then[k] !== now[k]);
}

/** The command that sends the play back to go by these decisions. */
export function goBack(f: Factory, play: PlayState, gate: "A" | "B", keys: readonly string[], typed?: readonly TypedFlag[]): string {
  if (!keys.length) return "";
  const command = changeCommand(f, play, `Follow the client's ${keys.length === 1 ? "decision" : "decisions"} ${keys.join(", ")}`, { typed }).replace(/^To change it: /, "");
  return needsSpec(f, play, keys) ? command.replace(/^(gw reject \S+ --gate [AB])(?: --to plan)?/, "$1 --to spec") : command;
}

/** The stage that goes by the client's decisions. */
const backTo = (f: Factory, play: PlayState, gate: "A" | "B", keys: readonly string[]): string => stageDef(needsSpec(f, play, keys) ? "spec" : play.deliverable === "workflow" ? "plan" : gate === "A" ? "spec" : "build", play.deliverable).title;

export function notInPlay(d: LateDecision): string {
  const what = `the client's decision ${d.key}`;
  if (d.value === undefined) return `STILL IN THIS PLAY: ${what}, which is gone since the ${d.contractOnly ? "contract" : "plan"} was written. It said ${said(d.was!)}`;
  const value = `"${oneLine(d.value)}"`;
  if (d.contractOnly) return `MAYBE NOT IN THE CONTRACT: ${what}: ${value}, which wasn't there when Spec started to write it${d.was === undefined ? "" : ` (it said ${said(d.was, d.value)} then)`}. The plan was made with it`;
  return `NOT IN THIS PLAY: ${what}: ${value}, which the plan was made without${d.was === undefined ? "" : ` (it went by ${said(d.was, d.value)})`}`;
}

/** decidedSincePlan as the gate says it: a line for each decision, in full, and what puts them into the play. */
export function decidedSinceLines(f: Factory, play: PlayState, gate: "A" | "B"): ReviewLine[] {
  const { decisions, reject } = decidedSincePlan(f, play, gate);
  if (!decisions.length) return [];
  const that = decisions.length === 1 ? "that decision" : "those decisions";
  const plan = decisions.filter((d) => !d.contractOnly);
  const keys = decisions.map((d) => d.key);
  const only = plan.length && needsSpec(f, play, keys) ? `The contract was written without ${decisions.length === 1 ? "it" : "them"} too, so only` : "Only";
  return [
    ...plan.map((d): ReviewLine => ({ text: notInPlay(d), tone: "bad" })),
    ...decisions.filter((d) => d.contractOnly).map((d): ReviewLine => ({ text: notInPlay(d), tone: "warn" })),
    { text: `  Approving goes ahead with the ${plan.length ? "plan" : "contract"} as it is. ${only} going back to ${backTo(f, play, gate, keys)} makes the play follow ${that}: ${reject}`, tone: "warn" },
  ];
}

/** What nobody can tell of a play whose plan or contract an older gw wrote, which kept no decisions: said, never left out. */
function olderGw(play: PlayState): ReviewLine[] {
  const text = !play.decidedThen?.[planner(play)] ? "Planned by an older gw: a decision merged in later may not be named here."
    : play.deliverable === "workflow" && !play.decidedThen.spec ? "The contract was written by an older gw: a decision made since may not be in it, and isn't named here."
    : null;
  return text ? [{ text, tone: "warn" }] : [];
}

/**
 * All a gate says of what is newer than the plan, finished lines with their tone, for any screen to print whole and
 * first: the client's decisions the play was made without and, at Gate B, the plan's audiences that hold another number
 * than at Gate A. None of it is in `shownAtGate`'s "warnings", which has the decisions and the numbers by name.
 */
export const sincePlanLines = (f: Factory, play: PlayState, gate: "A" | "B"): ReviewLine[] => [...decidedSinceLines(f, play, gate), ...otherSinceLines(f, play, gate)];
/** Those that are about no decision. */
export const otherSinceLines = (f: Factory, play: PlayState, gate: "A" | "B"): ReviewLine[] => [...olderGw(play), ...(gate === "B" ? movedAudienceLines(f, play) : [])];

/**
 * What makes decisions count that came after the play was planned: another yes only says the person has seen them. ""
 * when the plan was made with them, and for the one decision the gates themselves go by.
 */
export function howToCount(f: Factory, play: PlayState, gate: "A" | "B", keys: readonly string[], typed?: readonly TypedFlag[]): string {
  const { decisions } = decidedSincePlan(f, play, gate);
  // A play whose plan an older gw started: one that is gone has no time any more, so nobody can tell that the plan was made without it.
  const byTime = !play.decidedThen?.[planner(play)];
  const inForce = decidedNow(f, play.client);
  const late = keys.filter((k) => k !== HOLDOUTS_KEY && (decisions.some((d) => d.key === k && !d.contractOnly) || (byTime && inForce[k] === undefined)));
  if (!late.length) return "";
  const [it, that] = late.length === 1 ? ["it", "that decision"] : ["them", "those decisions"];
  return `This play was ${gate === "A" ? "planned" : "built"} without ${that}, and approving again does not put ${it} in the play. Only going back to ${backTo(f, play, gate, late)} does: ${goBack(f, play, gate, late, typed)}`;
}
