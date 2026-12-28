import { agentWords, partsChanged, saysSomething, stepNamesChanged } from "./draft-parts.ts";
import { oneLine } from "./reasons.ts";
import type { ReviewLine } from "./review.ts";
import type { DraftParts, KeptDraft, PersonWords, PlayState } from "./schemas.ts";

/**
 * What became of each change a person asked for (a reopened Gate A, a rejected Gate B) until a draft is published. gw
 * can't tell whether a change answers their words, and doesn't try: Gate B shows the words, and beside them what Build
 * changed in the draft after they were said. The play's signed state keeps the words (`asked`) and the draft as it was
 * when Build first started after them (`buildStarts`). The signed snapshot keeps what became of them, which Gate B's
 * hash covers. `gateBReport(…).keptDraft` is that record; `keptDraftLines` and `keptDraftShort` are how every gate screen says it.
 */

type Asked = NonNullable<PlayState["asked"]>;

/** The person's words, kept with the ones before. At Gate A a draft exists only once something was asked of it; before, the words are about the plan. */
export function askedWith(state: PlayState, words: Omit<PersonWords, "text"> & { text?: string }): Asked | undefined {
  const text = words.text?.trim();
  if (!text || (words.gate === "A" && words.did !== "reopened" && !state.asked?.length)) return state.asked;
  return [...(state.asked ?? []), { ...words, text }];
}

/** Whether something was asked since Build last started, so that the draft has to be read before it starts again. */
export const startOwed = (play: PlayState): boolean => (play.asked ?? []).some((x) => x.start === undefined);

/** The state with the draft each workflow holds now, for everything asked since Build last started. */
export function withBuildStart(play: PlayState, drafts: Record<string, DraftParts | null>): PlayState {
  const starts = play.buildStarts ?? [];
  return { ...play, buildStarts: [...starts, drafts], asked: play.asked?.map((x) => (x.start === undefined ? { ...x, start: starts.length } : x)) };
}

/** Who says what of a draft that is as it was: Build with a reason or without one, the person, or nobody as Build didn't run. */
export type Answer = { by: KeptDraft["by"]; reason?: string };

/** The record for the new snapshot: one entry for each thing asked, against the draft as it is now. */
export function keptDraftNow(play: PlayState, earlier: KeptDraft[] = [], now: { workflowId: string; parts: DraftParts; wroteSince: (at: string) => boolean } | null, answer: Answer): KeptDraft[] {
  return (play.asked ?? []).map(({ start, ...words }): KeptDraft => {
    const drafts = start === undefined ? undefined : play.buildStarts?.[start];
    const before = earlier.find((x) => x.at === words.at && x.gate === words.gate);
    if (!now) return before ?? { ...words, ...answer, changed: [] };
    const wrote = now.wroteSince(words.at);
    const was = drafts?.[now.workflowId];
    const changed = was ? partsChanged(was, now.parts) : [];
    if (drafts && was === undefined && wrote) {
      const old = Object.values(drafts);
      if (!old.length) return { ...words, by: "build", changed: [], made: "first" };
      return old[0] ? { ...words, by: "build", changed: stepNamesChanged(old[0], now.parts), made: "anew" } : { ...words, by: "build", changed: [], unread: true };
    }
    if (was == null && wrote) return { ...words, by: "build", changed: [], unread: true };
    if (changed.length && wrote) return { ...words, by: "build", changed };
    // As it was. What was said of that at the time stays, unless Build hadn't run for it yet or had changed something then.
    const same = before && before.by !== "verify" && !before.changed.length && !before.made && !before.unread ? { by: before.by, ...(before.reason ? { reason: before.reason } : {}) } : answer;
    return { ...words, by: same.by, ...(same.by === "build" && saysSomething(same.reason) ? { reason: same.reason } : {}), changed: [], ...(wrote ? { wrote: true as const } : {}), ...(changed.length ? { elsewhere: changed } : {}) };
  });
}

const DID = { reopened: "when you reopened Gate", rejected: "when you rejected Gate", approved: "when you approved Gate" } as const;
const saidLine = (x: PersonWords) => `You said ${DID[x.did]} ${x.gate} (${x.at.slice(0, 10)}): "${oneLine(x.text)}"`;

function becameOf(x: KeptDraft): string {
  if (x.unread) return "Nobody can say what Build changed since: the draft couldn't be read before Build started on this.";
  if (x.made === "first") return "Build made this draft after you said this.";
  if (x.made) return `Since you said this, Build made the draft anew, in another workflow. ${x.changed.length ? `Its steps by name: ${x.changed.join(", ")}` : "Its steps have the same names as before"}.`;
  if (x.changed.length) return `Since you said this, Build changed: ${x.changed.join(", ")}.`;
  const other = x.elsewhere ? ` The draft is different all the same, by no command of Build's: ${x.elsewhere.join(", ")}.` : "";
  if (x.by === "person") return `You kept the draft as it is after you said this.${other}`;
  if (x.by === "verify") return `Build changed nothing since you said this: you sent it to Verify, not to Build.${other}`;
  const claim = saysSomething(x.reason) ? `Its reason: "${agentWords(x.reason, 400)}" (Build says so; nothing has checked it).` : "It gave no reason.";
  return `Build changed nothing since you said this${x.wrote ? ": it sent Clay changes, and gw sees nothing different in the draft" : ""}. ${claim}${other}`;
}

const isKept = (x: KeptDraft) => !x.changed.length && x.made !== "first";
const NEWEST = 3;

/** How a person sees all of them. */
export const requestsCommand = (play: string): string => `gw show ${play} --requests`;

/** The person's words, whole, and under them what became of the draft. */
export const requestLines = (x: KeptDraft): ReviewLine[] => [
  { text: saidLine(x), tone: "warn" },
  { text: `  ${becameOf(x)}`, tone: isKept(x) ? "bad" : undefined },
];

/**
 * Gate B's lines, the newest first. The ones Build changed nothing after come before the others and are never left out;
 * of the others, those among the newest three are shown, and one line says how many more there are and how to see them.
 */
export function keptDraftLines(kept: KeptDraft[] = [], play: string): ReviewLine[] {
  const newest = [...kept].reverse();
  const shown = [...newest.filter(isKept), ...newest.slice(0, NEWEST).filter((x) => !isKept(x))];
  const more = kept.length - shown.length;
  return [...shown.flatMap(requestLines), ...(more ? [{ text: `Before that you asked for ${more} more change${more === 1 ? "" : "s"}, and Build changed the draft after ${more === 1 ? "it" : "each"}: ${requestsCommand(play)}` }] : [])];
}

/** The same in a few words, for a line that has room for one: the newest one Build changed nothing after, else the newest. */
export function keptDraftShort(kept: KeptDraft[] = []): string | null {
  const same = kept.filter(isKept);
  const x = same.at(-1) ?? kept.at(-1);
  if (!x) return null;
  const said = `you said "${agentWords(x.text, 80)}"`;
  if (x.made) return `Build made this draft${x.made === "anew" ? " anew" : ""} after ${said}`;
  if (x.changed.length) return `Build changed ${x.changed.length} thing${x.changed.length === 1 ? "" : "s"} in the draft since ${said}`;
  const more = same.length > 1 ? ` (and ${same.length - 1} more)` : "";
  if (x.unread) return `nobody can say what Build changed since ${said}${more}`;
  return x.by === "person" ? `you kept the draft as it is after ${said}${more}` : `Build changed nothing in the draft since ${said}${more}`;
}

/** Every request with what became of it, also the ones no finished Build or Verify has answered yet (`gw show --requests`). */
export function allRequests(play: PlayState, kept: KeptDraft[] = []): { words: PersonWords; became: KeptDraft | null }[] {
  return (play.asked ?? []).map(({ start: _, ...words }) => ({ words, became: kept.find((x) => x.at === words.at && x.gate === words.gate) ?? null })).reverse();
}

export const allRequestLines = (play: PlayState, kept: KeptDraft[] = []): ReviewLine[] =>
  allRequests(play, kept).flatMap(({ words, became }) => (became ? requestLines(became) : [{ text: saidLine(words), tone: "warn" as const }, { text: "  Build hasn't finished since you said this." }]));
