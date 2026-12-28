import type { Factory } from "./factory.ts";
import type { PlayRef } from "./play.ts";
import { type Answer, readAnswers, standingKey } from "./requirements.ts";
import { oneLine } from "./reasons.ts";
import type { Question, QuestionsFile } from "./schemas.ts";

/**
 * The client's standing answers against what a play asks: the person's own rules for every play (`gw answer … --standing`,
 * recorded at Gate B). Which question one belongs to is never read from its words. A question names the keys of those it
 * is about (`standingAnswers`, which Clarify writes), or it is the very question the answer was given to. So gw can't say
 * of any other question that it goes against none, and where defaults are taken, and at Gate A, every answer that no
 * question names is listed.
 */

/** The client's standing answers in force: the latest of each key, without those a person had forgotten. */
export const standingAnswers = (f: Factory, client: string): Answer[] => readAnswers(f, client).answers.filter((a) => a.source === "standing");

type Asks = Pick<Question, "question" | "standingAnswers">;
const isAbout = (q: Asks, a: Pick<Answer, "key">): boolean => (q.standingAnswers ?? []).includes(a.key) || standingKey(q.question) === a.key;
/** Those of `all` that this question is about. */
export const standingFor = (all: readonly Answer[], q: Asks): Answer[] => all.filter((a) => isAbout(q, a));
/** Those of `all` that none of the play's questions is about. */
export const standingUnnamed = (all: readonly Answer[], q: QuestionsFile | null): Answer[] => all.filter((a) => !(q?.questions ?? []).some((x) => isAbout(x, a)));

/** One as a person gave it, and where: `"Only companies in the United States" (acme/jobchange-01)`. */
export const standingSaid = (a: Pick<Answer, "answer" | "play">): string => `"${oneLine(a.answer)}" (${a.play})`;
/** Beside a question: what the person has already said about it, for every play. Null when there is nothing. */
export function standingLine(f: Factory, ref: PlayRef, q: Asks): string | null {
  const own = standingFor(standingAnswers(f, ref.client), q);
  return own.length ? own.map(standingSaid).join("; ") : null;
}

/** What is wrong with the standing answers that Clarify's questions name. `before`: the questions a person settled in an earlier round, which stay as they are. */
export function standingErrors(f: Factory, client: string, q: QuestionsFile, before: QuestionsFile | null): string[] {
  const all = standingAnswers(f, client);
  const known = all.map((a) => a.key);
  return q.questions.flatMap((x) => {
    if (before?.questions.some((b) => b.id === x.id && b.status !== "open")) return [];
    const none = (x.standingAnswers ?? []).filter((k) => !known.includes(k));
    return [
      ...(none.length ? [`questions.json: ${x.id} names ${none.join(", ")} in "standingAnswers", and answers.md has no such standing answer (${known.length ? `it has ${known.join(", ")}` : "it has none"}). Name a key as it stands there, or leave it out`] : []),
      ...(x.source === "auto" && x.status === "assumed" && standingFor(all, x).length ? [`questions.json: ${x.id} is about a standing answer of the client's, ${standingFor(all, x).map(standingSaid).join("; ")}, and takes a default instead. Answer it from that answer (status answered, answeredBy agent), or, when you think that it doesn't fit this play, ask the person (source human, status open)`] : []),
    ];
  });
}
