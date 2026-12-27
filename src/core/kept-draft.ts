import type { ReviewLine } from "./review.ts";
import type { KeptDraft, PersonWords, PlayState, SnapshotRecord } from "./schemas.ts";

/**
 * A draft that went on to Verify as it was after a person sent the play back with words for Build. Nobody checks that
 * the draft does what they asked: Build says so, or the person kept it. So the signed snapshot holds it with those
 * words, and Gate B puts it in front of them. Gate B's hash covers the snapshot. `gateBReport(…).keptDraft` is the
 * record; `keptDraftLines` and `keptDraftShort` are how every gate screen says it.
 */

/**
 * What the new snapshot records, from the one before it. An entry stays while the draft isn't changed. When it is, an
 * entry stays too, marked, until the change answers a Gate B rejection: that is where the person could read it.
 */
export function keptDraftNow(before: SnapshotRecord | null, feedback: PlayState["gateFeedback"], changed: boolean, by: { person: boolean; reason?: string }, at: string): KeptDraft[] {
  const earlier = before?.keptDraft ?? [];
  const pending = feedback?.buildPending && !feedback.loop ? feedback : undefined;
  if (changed) return pending?.gate === "B" ? [] : earlier.map((x) => ({ ...x, changedSince: true as const }));
  if (!pending) return earlier;
  return [...earlier, { by: by.person ? "person" : "build", ...(!by.person && by.reason ? { reason: by.reason } : {}), ruledAt: pending.at, at, said: pending.said ?? [] }];
}

const day = (iso: string) => iso.slice(0, 10);
const flat = (text: string) => text.replace(/\s+/g, " ").trim();
/** An agent's words inside quotes: a quote mark of its own can't end them. */
const agentWords = (text: string, max: number) => {
  const t = flat(text).replace(/["“”]/g, "'");
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
};
const DID = { reopened: "when you reopened Gate", rejected: "when you rejected Gate", approved: "when you approved Gate" } as const;
const saidLine = (x: PersonWords) => `You said ${DID[x.did]} ${x.gate} (${day(x.at)}): "${flat(x.text)}"`;

/** Gate B's lines: the person's words, whole, and right under them what became of the draft. */
export function keptDraftLines(kept: KeptDraft[] = []): ReviewLine[] {
  return kept.flatMap((x): ReviewLine[] => {
    const since = x.said.length ? "you said this" : "that ruling";
    const claim = x.reason ? `Its reason: "${agentWords(x.reason, 400)}" (Build says so; nothing has checked it)` : "It gave no reason";
    const what = x.by === "person"
      ? `You kept the draft as it is after ${since}.`
      : `Build changed nothing in the draft since ${since}. ${claim}.`;
    const later = x.by === "person" ? "You kept the draft as it was then" : `Build changed nothing in the draft then. ${claim}`;
    return [
      ...(x.said.length ? x.said.map((s) => ({ text: saidLine(s), tone: "warn" as const })) : [{ text: `Your ruling of ${day(x.ruledAt)} sent this back to Build`, tone: "warn" as const }]),
      { text: `  ${x.changedSince ? `${later}. The draft has changed since: look whether it does this now.` : what}`, tone: "bad" },
    ];
  });
}

/** The same in a few words, for a line that has room for one: the newest words, and how many more there are. */
export function keptDraftShort(kept: KeptDraft[] = []): string | null {
  const last = kept.at(-1);
  if (!last) return null;
  const words = last.said.at(-1);
  const after = words ? `you said "${agentWords(words.text, 80)}"` : `your ruling of ${day(last.ruledAt)}`;
  const more = kept.flatMap((x) => (x.said.length ? x.said : [null])).length - 1;
  const what = last.by === "person"
    ? `you kept the draft as it ${last.changedSince ? "was" : "is"} after ${after}`
    : last.changedSince ? `Build changed nothing in the draft when ${after}` : `Build changed nothing in the draft since ${after}`;
  return `${what}${more ? ` (and ${more} more)` : ""}`;
}
