import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../clay/clayx.ts";
import { claygentWrites, draftFacts, tableWrites } from "./draft-reach.ts";
import { type Factory, loadClient } from "./factory.ts";
import { appendEvent, playDir, type PlayRef, readEvents } from "./play.ts";
import { covers, loadReadOnly, namesOf, type Shown, whatClayShows } from "./read-only-functions.ts";
import type { PlayState } from "./schemas.ts";

/**
 * What a person can settle at Gate A about the functions and agents a plan reuses (ORCHID-739). No test of any play runs
 * through one that may write (ORCHID-752). Greenware asks Clay first, when the play reaches the gate, and the gate lists
 * only the ones that doesn't settle: each counts as a write until a person says that it only reads, as it is now
 * (read-only-functions.ts).
 *
 * A suggestion, never a stop: without the answer, what needs a test through it reaches Gate B unproven.
 */

export interface Declaration {
  id: string;
  name: string;
  /** What the person vouches for, and whether it holds for every play. Absent until Greenware has asked Clay. */
  shown?: Shown;
}

/** The table functions and saved Claygents a plan names. */
function reused(f: Factory, play: PlayRef): string[] {
  const file = join(playDir(f, play), "plan.md");
  if (!existsSync(file)) return [];
  const plan = readFileSync(file, "utf8");
  const ids = (text: string, prefix: string) => [...text.matchAll(new RegExp(`(?<![A-Za-z0-9_])${prefix}_[A-Za-z0-9][A-Za-z0-9_-]*`, "g"))].map((m) => m[0]);
  const reuse = plan.split(/^## /m).find((x) => x.startsWith("Function reuse")) ?? "";
  return [...new Set([...ids(reuse.split("\n").filter((x) => !/\bnot used\b/i.test(x)).join("\n"), "t"), ...plan.split("\n").filter((x) => /claygent/i.test(x)).flatMap((x) => ids(x, "c"))])];
}

/** Ask Clay what each does, and keep the ones it doesn't show in full. Called when a play reaches Gate A. */
export function checkDeclarations(f: Factory, play: PlayState): void {
  if (play.deliverable !== "workflow") return;
  const ids = reused(f, play);
  if (!ids.length) return;
  const facts = draftFacts(f, play, (args) => {
    try {
      const r = clayx(args, { factory: f, client: loadClient(f, play.client), stage: "human", play, mode: f.config.clay });
      return r.exitCode === 0 ? r.json : undefined;
    } catch {
      return undefined; // unread, so it is asked about
    }
  });
  const names = namesOf(f, play.client);
  const open = ids.flatMap((id): Declaration[] => {
    // A declared write switch says what turns its writes on, and the draft holds it at dry run.
    if (facts.switches.some((s) => s.function === id)) return [];
    const agent = id.startsWith("c_");
    if (!(agent ? claygentWrites(id, facts) : tableWrites(id, facts)).some((x) => x.declare === id)) return [];
    const shown = agent ? (facts.read(["claygents", "get", id]) as { name?: unknown } | undefined)?.name : names?.get(id);
    return [{ id, name: typeof shown === "string" && shown.trim() ? shown.replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, 100) : id, shown: whatClayShows(id, facts.read) }];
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
  // An answer given since fits what Clay showed then; whether it still does is read again before every test.
  return open.filter((x) => !(x.shown && covers(functions, x.id, x.shown, play.id)) && !functions.some((d) => d.id === x.id && (!d.play || d.play === play.id) && d.at >= asked));
}
