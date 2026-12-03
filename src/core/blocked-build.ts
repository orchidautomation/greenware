import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { Factory } from "./factory.ts";
import { playDir, refString } from "./play.ts";
import { BuildBlocked, type PlayState } from "./schemas.ts";
import { personTodos } from "./setup.ts";

/** How a Build that stopped on a person's to-do starts its status message; `next:` keys on it. */
export const BUILD_BLOCKED = "Build stopped on ";

export type BlockedBuildStop = { message: string; key: string | null } | { errors: string[] };

/**
 * A workflow Build that wrote `"blocked": true` in build.json stopped because something only a person can do isn't
 * done (a signal to create, an id only they have). That is a stop for the person, never a failed validation: the
 * play is blocked once, with the to-do and what to do, and the agent isn't run again until the person retries.
 * Null when build.json doesn't say blocked (normal validation applies), or when this attempt (started at
 * `startedAt`) didn't write it: a stub an earlier attempt left behind doesn't stop the play again. A malformed stub
 * returns errors, which go through normal validation so the agent fixes it.
 */
export function blockedBuildStop(f: Factory, play: PlayState, startedAt: string): BlockedBuildStop | null {
  if (play.stage !== "build" || play.deliverable !== "workflow") return null;
  const file = join(playDir(f, play), "build.json");
  if (!existsSync(file) || Math.floor(statSync(file).mtimeMs) < Date.parse(startedAt)) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null; // the schema check reports unreadable JSON
  }
  if (!raw || typeof raw !== "object" || (raw as { blocked?: unknown }).blocked !== true) return null;
  const parsed = BuildBlocked.safeParse(raw);
  if (!parsed.success) {
    return { errors: parsed.error.issues.map((i) => `build.json: a blocked stop needs ${i.path.join(".") || "its fields"}: ${i.message} (e.g. {"blocked": true, "prereq": "signal.news", "blockedReason": "the News signal doesn't exist yet"})`) };
  }
  const stub = parsed.data;
  const todos = personTodos(f, play);
  const todo = stub.prereq ? todos.find((x) => x.key === stub.prereq) : undefined;
  if (stub.prereq && !todo) {
    return {
      errors: [`build.json: prereq "${stub.prereq}" isn't a to-do in prereqs.json external (${todos.map((x) => x.key).join(", ") || "it lists none"}). Name one of those, or leave prereq out and say in blockedReason and personAction what a person must do.`],
    };
  }
  const reason = stub.blockedReason.replace(/\s+/g, " ").replace(/[.\s]+$/, "");
  const action = (stub.personAction ?? todo?.what ?? "").replace(/\s+/g, " ").replace(/[.\s]+$/, "");
  // The first part is the headline every view shows (its full stop ends the headline before the key's own dots
  // could); the rest are the details (what to do, why), then the way on.
  const head = todo ? `${BUILD_BLOCKED}your to-do ${todo.key}.` : `${BUILD_BLOCKED}something only a person can do.`;
  // A listed to-do is recorded first (gw todo done signs its value into setup.json, where Build reads it); then a retry.
  const wayOn = todo && todo.neededBy !== "gate_a"
    ? `once it's done, record it with gw todo done ${refString(play)} ${todo.key} --value "<its value, if it has one>", then gw retry ${refString(play)} runs Build again (build.md has the details)`
    : `once it's done, gw retry ${refString(play)} runs Build again (build.md has the details)`;
  const parts = [head, ...(action ? [`do this: ${action}`] : []), `Build says: ${reason}`, wayOn];
  return { message: parts.join(" · "), key: todo?.key ?? null };
}
