import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { answerOf, clayx } from "../clay/clayx.ts";
import { SIGNAL_EVENT_TRIGGER } from "../clay/triggers.ts";
import { claygentWrites, draftFacts, tableWrites } from "./draft-reach.ts";
import { type Factory, loadClient } from "./factory.ts";
import { isAddress, plannedLookups } from "./lookup-address.ts";
import { appendEvent, playDir, type PlayRef, readEvents } from "./play.ts";
import { covers, loadReadOnly, namesOf, noAnswer, type Shown, whatClayShows, whyEnded } from "./read-only-functions.ts";
import type { PlayState } from "./schemas.ts";
import { rawPrereqs } from "./open-settings.ts";
import { loadPrereqs } from "./setup.ts";
import { testCases } from "./test-rows.ts";

/**
 * What a person can settle at Gate A about the functions and agents a plan reuses, and the web addresses it only looks
 * something up at, which the plan writes as `GET https://…` (ORCHID-739). For a function or an agent Greenware asks Clay
 * first, when the play reaches the gate, and the gate lists only the ones that doesn't settle: each counts as a write
 * until a person says that it only reads, as it is now (read-only-functions.ts).
 *
 * A suggestion, never a stop: without the answer, what needs a test through it reaches Gate B unproven.
 */

export interface Declaration {
  id: string;
  name: string;
  /** What the person vouches for, and whether it holds for every play. Absent until Clay has answered. */
  shown?: Shown;
  /** What became of the word given about it before, when Clay has shown something else since. */
  ended?: string;
}

/** The table functions, saved Claygents and lookup addresses a plan names, for a play that is tested on made events or made rows. */
function reused(f: Factory, play: PlayRef): string[] {
  const dir = playDir(f, play);
  const file = join(dir, "plan.md");
  try {
    const prereqs = existsSync(file) ? loadPrereqs(dir) : null;
    if (!testCases(rawPrereqs(dir)).length && !prereqs?.triggers.some((x) => x.type === SIGNAL_EVENT_TRIGGER)) return [];
  } catch {
    return []; // an unreadable prereqs.json is reported by its own gate line
  }
  const plan = readFileSync(file, "utf8");
  const ids = (text: string, prefix: string) => [...text.matchAll(new RegExp(`(?<![A-Za-z0-9_])${prefix}_[A-Za-z0-9][A-Za-z0-9_-]*`, "g"))].map((m) => m[0]);
  const reuse = plan.split(/^## /m).find((x) => x.startsWith("Function reuse")) ?? "";
  return [...new Set([...ids(reuse.split("\n").filter((x) => !/\bnot used\b/i.test(x)).join("\n"), "t"), ...plan.split("\n").filter((x) => /claygent/i.test(x)).flatMap((x) => ids(x, "c")), ...plannedLookups(plan)])];
}

/**
 * Reads Clay for a person's declaration. That Clay itself says it doesn't show this is an answer. Any other failure
 * refuses the declaration: what a moment's outage hides isn't what the person vouches for.
 */
export const readToDeclare = (f: Factory, client: string, id: string, play?: PlayState) => (args: string[]): unknown => {
  const r = clayx(args, { factory: f, client: loadClient(f, client), stage: "human", ...(play ? { play } : {}), mode: f.config.clay });
  const answer = answerOf(r);
  if (answer === undefined) throw noAnswer(id);
  return answer;
};

/** Ask Clay what each does, and keep the ones it doesn't show in full. Called when a play reaches Gate A. */
export function checkDeclarations(f: Factory, play: PlayState): void {
  if (play.deliverable !== "workflow") return;
  const ids = reused(f, play);
  if (!ids.length) return;
  const facts = draftFacts(f, play, (args) => {
    try {
      const r = clayx(args, { factory: f, client: loadClient(f, play.client), stage: "human", play, mode: f.config.clay });
      return answerOf(r);
    } catch {
      return undefined; // unread, so it is asked about
    }
  });
  const names = namesOf(f, play.client);
  const open = ids.flatMap((id): Declaration[] => {
    // A declared write switch says what turns its writes on, and the draft holds it at dry run.
    if (facts.switches.some((s) => s.function === id)) return [];
    if (isAddress(id)) {
      const shown = whatClayShows(id, facts.read);
      return covers(facts.readOnly, id, shown, play.id) ? [] : [{ id, name: id, shown }];
    }
    const agent = id.startsWith("c_");
    if (!(agent ? claygentWrites(id, facts) : tableWrites(id, facts)).some((x) => x.declare === id)) return [];
    const shown = agent ? (facts.read(["claygents", "get", id]) as { name?: unknown } | undefined)?.name : names?.get(id);
    const now = whatClayShows(id, facts.read);
    return [{ id, name: typeof shown === "string" && shown.trim() ? shown.replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, 100) : id, ...(now.unread ? {} : { shown: now }) }];
  });
  appendEvent(f, play, "note", { declarations: open });
}

/** The ones a person hasn't answered yet. Before Greenware has asked Clay, every one the plan reuses. */
export function openDeclarations(f: Factory, play: PlayState): Declaration[] {
  if (play.deliverable !== "workflow") return [];
  const ids = reused(f, play);
  if (!ids.length) return [];
  const names = namesOf(f, play.client);
  let open: Declaration[] = ids.map((id) => ({ id, name: names?.get(id) ?? id }));
  let asked = "";
  for (const e of readEvents(f, play)) {
    const noted = e.type === "note" ? (e.data as { declarations?: unknown }).declarations : undefined;
    if (!Array.isArray(noted)) continue;
    asked = e.ts;
    open = (noted as Partial<Declaration>[]).flatMap((x) => (typeof x.id === "string" && ids.includes(x.id) ? [{ id: x.id, name: typeof x.name === "string" ? x.name : x.id, ...(x.shown ? { shown: x.shown } : {}) }] : []));
  }
  const { functions } = loadReadOnly(f, play.client);
  // An answer given since fits what Clay showed then, and one Clay gave no answer about at the gate may still fit.
  // Whether it does is read again before every test.
  const stands = (x: Declaration) => (x.shown && covers(functions, x.id, x.shown, play.id)) || functions.some((d) => d.id === x.id && !d.ended && (!d.play || d.play === play.id) && (!x.shown || d.at >= asked));
  return open.filter((x) => !stands(x)).map((x) => {
    const ended = whyEnded(functions, x.id, play.id);
    return { ...x, ...(ended ? { ended } : {}) };
  });
}
