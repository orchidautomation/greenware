/**
 * The client's decisions as a gate holds them (ORCHID-766). Every stage goes by all of them, so a yes to a review is a
 * yes to them as they were then: the hash `--expect` names covers them, and one recorded since is named in the refusal.
 * What a yes can't do is put a decision into a play that was planned before it, so the refusal says what does.
 */
import { currentDecisions, HOLDOUTS_KEY } from "./decisions.ts";
import type { Factory } from "./factory.ts";
import { describeEntry, loadFieldMap } from "./fields.ts";
import { stageDef } from "./pipeline.ts";
import { changeCommand } from "./questions.ts";
import { oneLine } from "./reasons.ts";
import type { PlayState } from "./schemas.ts";
import type { TypedFlag } from "./typed-flags.ts";

/** Every decision in force by key, field mappings included, as the person reads it: never who made it or when. */
export function decidedNow(f: Factory, client: string): Record<string, string> {
  return Object.fromEntries([
    ...currentDecisions(f, client).map((d) => [d.key, d.value + (d.note ? ` (${d.note})` : "")]),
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

/** When the play's plan (or its contract, where it has no plan) was last written, and every later stage works from it. */
const plannedAt = (play: PlayState): string => play.attempts.filter((a) => a.stage === (play.deliverable === "workflow" ? "plan" : "spec")).at(-1)?.startedAt ?? play.createdAt;

/** When each decision was made; one that is gone has no time any more. */
function madeAt(f: Factory, client: string, key: string): string | undefined {
  return key.startsWith("fields.") ? loadFieldMap(f, client)[key.slice("fields.".length)]?.at : currentDecisions(f, client).find((d) => d.key === key)?.at;
}

/**
 * What makes decisions count that came after the play was planned: another yes only says the person has seen them. ""
 * when the plan was made with them, and for the one decision the gates themselves go by (`verify.holdouts`).
 */
export function howToCount(f: Factory, play: PlayState, gate: "A" | "B", keys: readonly string[], typed?: readonly TypedFlag[]): string {
  const late = keys.filter((k) => k !== HOLDOUTS_KEY && (madeAt(f, play.client, k) ?? play.updatedAt) >= plannedAt(play));
  if (!late.length) return "";
  const [it, that] = late.length === 1 ? ["it", "that decision"] : ["them", "those decisions"];
  const back = stageDef(play.deliverable === "workflow" ? "plan" : gate === "A" ? "spec" : "build", play.deliverable).title;
  const command = changeCommand(play, `Follow the client's ${late.length === 1 ? "decision" : "decisions"} ${late.join(", ")}`, { typed }).replace(/^To change it: /, "");
  return `This play was ${gate === "A" ? "planned" : "built"} before ${that}, and approving again does not put ${it} in the play. Only going back to ${back} does: ${command}`;
}
