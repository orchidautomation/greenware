import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { clayx, loginRejected } from "../clay/clayx.ts";
import { auditFixLine } from "./checks.ts";
import { type Factory, loadClient } from "./factory.ts";
import { sha256 } from "./fsutil.ts";
import { isGateApproved, loadApproval, ruledAtGateA } from "./gates.ts";
import { type BuildReason, BUILD_REASONS, decisions, oneLineOf, openTodos, rawPrereqs, reasonProblem } from "./open-settings.ts";
import { CHECKED_BY, connectionIn, hasConnection, noteChecks, readProvesIt } from "./owed.ts";
import { playDir, refString } from "./play.ts";
import { blockedRequirements } from "./requirements.ts";
import { type AuditRecord, BuildBlocked, type PlayState, type Ruling } from "./schemas.ts";
import { type PersonTodo, personTodos, recordTodoDone } from "./setup.ts";

/**
 * What may stop a play between Gate A and Gate B (ORCHID-739): a Build only for a reason the engine can read in Clay,
 * and Verify or Audit never for something a person already ruled on, unless the facts changed.
 */

/** How a Build that stopped on a person's to-do starts its status message; `next:` keys on it. */
export const BUILD_BLOCKED = "Build stopped on ";

export type BlockedBuildStop = { message: string; key: string | null } | { errors: string[] };

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const clause = (s: string) => oneLineOf(s).replace(/[.\s]+$/, "");

type Reason = { reason?: string; connection?: string };

/**
 * Whether a reason to stop Build is true in Clay right now: false when the connection exists or Clay is logged in,
 * null when Clay didn't say.
 */
export function reasonHolds(f: Factory, play: PlayState, r: Reason, stage: "plan" | "build"): boolean | null {
  const call = (args: string[]) => clayx(args, { factory: f, client: loadClient(f, play.client), stage, play, mode: f.config.clay });
  if (r.reason === "clay_login") {
    const who = call(["whoami"]);
    return who.exitCode === 0 ? false : loginRejected(who) ? true : null;
  }
  if (r.reason !== "connection_missing" || !r.connection) return null;
  const there = connectionIn(call, r.connection);
  return typeof there === "string" ? null : !there;
}

const reasonText = (r: Reason) => (r.reason === "connection_missing" ? `Clay has no ${r.connection} connection` : BUILD_REASONS[r.reason as BuildReason]);

function stopMessage(play: PlayState, todo: PersonTodo | undefined, action: string, why: string): string {
  const ref = refString(play);
  // The first part is the headline every view shows (its full stop ends the headline before the key's own dots
  // could); the rest are the details (what to do, why), then the way on.
  const head = todo ? `${BUILD_BLOCKED}your to-do ${todo.key}.` : `${BUILD_BLOCKED}something only a person can do.`;
  // A listed to-do is recorded first (gw todo done signs its value into setup.json, where Build reads it); then a retry.
  const wayOn = todo
    ? `once it's done, record it with gw todo done ${ref} ${todo.key} --value "<its value, if it has one>", then gw retry ${ref} runs Build again`
    : `once it's done, gw retry ${ref} runs Build again`;
  return [head, ...(action ? [`do this: ${clause(action)}`] : []), clause(why), wayOn].join(" · ");
}

function readStub(dir: string): Record<string, unknown> | null {
  const file = join(dir, "build.json");
  if (!existsSync(file)) return null;
  try {
    const raw: unknown = JSON.parse(readFileSync(file, "utf8"));
    return raw && typeof raw === "object" && (raw as { blocked?: unknown }).blocked === true ? (raw as Record<string, unknown>) : null;
  } catch {
    return null; // the schema check reports unreadable JSON
  }
}

const reasonOf = (raw: Record<string, unknown>): Reason => ({
  ...(typeof raw.reason === "string" ? { reason: raw.reason.trim() } : {}),
  ...(typeof raw.connection === "string" ? { connection: raw.connection.trim().toLowerCase() } : {}),
});

/**
 * What Build would stop on, asked before its agent runs, so an unfinished to-do costs no model call the first time or
 * on any retry. A to-do recorded done is taken at the person's word. Null: nothing stops it, run the agent.
 */
export function buildStopBeforeAgent(f: Factory, play: PlayState): { message: string; key: string | null } | null {
  if (play.stage !== "build" || play.deliverable !== "workflow") return null;
  for (const todo of personTodos(f, play)) {
    if (todo.neededBy !== "build" || todo.done || todo.engine) continue;
    if (todo.reason) {
      const holds = reasonHolds(f, play, todo, "build");
      // Build goes on either way. What Clay couldn't say stays open, and Gate B lists it with that.
      if (holds === null) noteChecks(f, play, [{ key: todo.key, done: false, said: `Greenware couldn't check Clay for ${todo.connection ? `a ${todo.connection} connection` : "its login"} before Build` }]);
      if (holds === false && readProvesIt(todo, todo.connection ?? null)) recordTodoDone(f, play, todo.key, { by: CHECKED_BY });
      // Build has what it needed. Whatever else the to-do asks is the person's to confirm, at Gate B.
      else if (holds === false && !todo.setting) noteChecks(f, play, [{ key: todo.key, done: false, said: todo.connection ? hasConnection(todo.connection) : "Clay is logged in; the rest is yours to confirm" }]);
      if (holds !== true) continue;
      return { message: stopMessage(play, todo, todo.what, `still missing: ${reasonText(todo)}`), key: todo.key };
    }
    return { message: stopMessage(play, todo, todo.what, `still missing: setup.json doesn't record ${todo.key} done, and the workflow can't listen to a signal without its id`), key: todo.key };
  }
  // A stop on something the plan didn't list: the last Build named the reason, and Clay still says so.
  // A Build of an earlier plan says nothing about what this one needs.
  const stub = readStub(playDir(f, play));
  if (!stub || stub.prereq || statSync(join(playDir(f, play), "build.json")).mtimeMs < Date.parse(loadApproval(f, play, "A")?.at ?? "")) return null;
  const why = reasonOf(stub);
  if (reasonProblem(why.reason, why.connection) || reasonHolds(f, play, why, "build") !== true) return null;
  return { message: stopMessage(play, undefined, String(stub.personAction ?? stub.blockedReason ?? ""), `still missing: ${reasonText(why)}`), key: null };
}

const BUILD_ON = "Build the workflow without it: a value a person owes stays empty in the settings step, a row that needs it ends held with a reason, and build.json describes the real workflow";

/**
 * A workflow Build that wrote `"blocked": true` in build.json says only a person can unblock it. The stop stands for
 * a reason the engine finds true in Clay; anything else comes back as errors, so the agent builds on without it.
 * Null when build.json doesn't say blocked (normal validation applies), or when this attempt (started at
 * `startedAt`) didn't write it: a stub an earlier attempt left behind doesn't stop the play again.
 */
export function blockedBuildStop(f: Factory, play: PlayState, startedAt: string): BlockedBuildStop | null {
  if (play.stage !== "build" || play.deliverable !== "workflow") return null;
  const file = join(playDir(f, play), "build.json");
  if (!existsSync(file) || Math.floor(statSync(file).mtimeMs) < Date.parse(startedAt)) return null;
  const raw = readStub(playDir(f, play));
  if (!raw) return null;
  const parsed = BuildBlocked.safeParse(raw);
  if (!parsed.success) {
    return { errors: parsed.error.issues.map((i) => `build.json: a blocked stop needs ${i.path.join(".") || "its fields"}: ${i.message} (e.g. {"blocked": true, "reason": "connection_missing", "connection": "hubspot", "blockedReason": "the workflow writes to HubSpot, which isn't connected"})`) };
  }
  const stub = parsed.data;
  const todos = personTodos(f, play);
  const todo = stub.prereq ? todos.find((x) => x.key === stub.prereq) : undefined;
  if (stub.prereq && !todo) {
    return { errors: [`build.json: prereq "${stub.prereq}" isn't a to-do in prereqs.json external (${todos.map((x) => x.key).join(", ") || "it lists none"}). ${BUILD_ON}.`] };
  }
  if (todo) {
    const refused = todoCannotStop(todo);
    if (refused) return { errors: [`build.json: ${refused}`] };
  }
  const why: Reason = todo ?? reasonOf(raw);
  if (!todo || todo.reason) {
    const problem = reasonProblem(why.reason, why.connection);
    if (problem) {
      return { errors: [`build.json: Build can't stop here: ${problem}. Only these stop it, as "reason": ${Object.entries(BUILD_REASONS).map(([k, v]) => `${k} (${v})`).join("; ")}. ${BUILD_ON}.`] };
    }
    if (reasonHolds(f, play, why, "build") === false) {
      return { errors: [`build.json: ${why.reason === "clay_login" ? "Clay is logged in" : `Clay has a ${why.connection} connection`}, so Build isn't blocked on it. Finish the build.`] };
    }
  }
  return { message: stopMessage(play, todo, stub.personAction ?? todo?.what ?? "", `Build says: ${stub.blockedReason}`), key: todo?.key ?? null };
}

/** Why a listed to-do can't stop Build, or null when it can. */
export function todoCannotStop(todo: PersonTodo): string | null {
  if (todo.done) return `${todo.key} is recorded done, so Build isn't blocked on it. Finish the build with what setup.json holds`;
  if (todo.neededBy === "build") return null;
  return `${todo.key} is due before go-live, not before Build, so Build doesn't stop on it. ${BUILD_ON}.`;
}

/** A to-do Build's own words name as what stops it, though it isn't due yet: a stop by another name. */
export function todoNamedIn(f: Factory, play: PlayState, text: string): PersonTodo | undefined {
  const names = (x: PersonTodo) => [x.key, ...(x.setting ? [x.setting.name] : [])];
  return personTodos(f, play).find((x) => x.neededBy !== "build" && !x.done && names(x).some((n) => new RegExp(`(?<![\\w.])${n.replace(/\./g, "\\.")}(?![\\w])`, "i").test(text)));
}

/** Something a person has settled, which Verify and Audit don't stop the play on again. */
export interface Settled {
  /** Stable: from what was ruled on, never from its place in a report. */
  id: string;
  what: string;
  by: string;
  /** The finding they ruled on having seen it, as Verify or Audit worded it. Absent on what they said at Gate A, before there was a draft to find it in. */
  on?: { stage: Ruling["stage"]; finding: string; text: string };
}

/**
 * Every ruling, accepted recommendation and accepted gap that stands on this play, with its id. Each is bound to the plan
 * it was given under, by the hash of Gate A's approval: after a replan, A3 and F1 are other things.
 */
export function settledItems(f: Factory, play: PlayState): Settled[] {
  const out: Settled[] = [];
  const dir = playDir(f, play);
  const a = isGateApproved(f, play, "A") ? loadApproval(f, play, "A") : null;
  if (a) {
    const ruled = ruledAtGateA(f, play);
    const matched = decisions(rawPrereqs(dir)).some((d) => ruled.has(`decision.${d.id}`));
    decisions(rawPrereqs(dir)).forEach((d) => {
      const said = ruled.get(`decision.${d.id}`);
      // They ruled, but which question each ruling is on can't be told: their words are given as they are, below.
      if (!said && !matched && ruled.size) return;
      const pick = d.options.find((o) => o.id === d.recommended);
      if (said || pick) out.push({ id: `decision.${d.id}`, what: `${clause(d.question)}: ${said ? clause(said) : `${clause(pick!.what)} (the recommendation${a.comment ? ", unless their words in gate-a say otherwise" : ""})`}`, by: a.by });
    });
    for (const r of blockedRequirements(dir)) {
      const said = ruled.get(r.key);
      out.push({ id: `requirement.${r.key}`, what: said ? `${r.key}: ${clause(said)}` : `${r.key} stays unanswered, and they approved the plan with it open`, by: a.by });
    }
    if (a.waiveGold) out.push({ id: "gold-waived", what: `no gold data: ${clause(a.waiveGold)}`, by: a.by });
    if (a.comment?.trim()) out.push({ id: "gate-a", what: `their words at Gate A: "${clause(a.comment)}"`, by: a.by });
  }
  for (const r of play.accepted ?? []) {
    if (!a || r.plan !== a.artifactHash) continue;
    const id = !r.finding || !r.findingText ? `${r.stage}.${sha256([r.text]).slice(0, 8)}` : r.stage === "verify" ? `verify.${r.finding}` : `audit.${sha256([r.findingText]).slice(0, 8)}`;
    if (!out.some((x) => x.id === id)) out.push({ id, what: `accepted as it is: ${clause(r.text)}`, by: "a person", ...(r.finding && r.findingText ? { on: { stage: r.stage, finding: r.finding, text: r.findingText } } : {}) });
  }
  return out;
}

const SETTLED_EXAMPLE = {
  verify: '{"id":"A3","status":"failed","needsHuman":true,"evidence":"…","fix":"…","ruling":"verify.A3"}',
  audit: '{"area":"simplify","severity":"needs_human","finding":"…","ruling":"decision.watch-scope","changed":"the plan watched 40 people; the audience now holds 4,100"}',
};

/** What Verify and Audit are told a person already settled, appended to their prompt. */
export function settledPrompt(items: readonly Settled[], stage: "verify" | "audit"): string {
  if (!items.length) return "";
  return `\n\n## Already settled by a person\n\n${items.map((x) => `- \`${x.id}\`: ${cut(x.what, 400)} (${x.by})`).join("\n")}\n
Don't stop the play on one of these again. On every ${stage === "verify" ? "failed verdict with `needsHuman`" : "`needs_human` finding"}, say which one covers it:
- \`"ruling": "<id>"\` alone: it is recorded for Gate B and the play goes on.
- with \`"changed": "<what is different now, and the evidence>"\`: the facts changed since the ruling, so the play stops and the person sees the ruling and the change.
- \`"ruling": "none"\`: nobody has ruled on it.
A new safety problem is always \`"none"\`${stage === "verify" ? ", and a ruling on one assertion says nothing about another" : ". A ruling covers a safety finding or a blocker only when you raise it again in the very words they accepted"}. Example: \`${SETTLED_EXAMPLE[stage]}\`\n`;
}

interface Raised {
  stage: Ruling["stage"];
  id: string;
  text: string;
  /** The words a ruling on it is recorded with (Ruling.findingText). */
  recorded: string;
  human: boolean;
  safety: boolean;
  ruling?: string;
  changed?: string;
}

/** What the stage's report raises that would stop or loop the play, with the rulings it cites (the shared schemas pass over those keys). */
function raisedBy(f: Factory, play: PlayState): Raised[] {
  const word = (v: unknown) => (typeof v === "string" && v.trim() ? oneLineOf(v) : undefined);
  const read = (file: string, key: string): Record<string, unknown>[] => {
    try {
      const v = (JSON.parse(readFileSync(join(playDir(f, play), file), "utf8")) as Record<string, unknown>)[key];
      return Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : [];
    } catch {
      return []; // the report's own validation says so
    }
  };
  const cites = (x: Record<string, unknown>) => ({ ...(word(x.ruling) ? { ruling: word(x.ruling) } : {}), ...(word(x.changed) ? { changed: word(x.changed) } : {}) });
  const rows: Raised[] = [
    ...(play.stage === "audit" ? [] : read("verification.json", "verdicts").flatMap((x) => (x.status === "failed" ? [{ stage: "verify" as const, id: String(x.id), text: word(x.fix) ?? word(x.evidence) ?? "", recorded: String(x.fix ?? x.evidence), human: x.needsHuman === true, safety: false, ...cites(x) }] : []))),
    ...(play.stage === "verify" ? [] : read("audit.json", "findings").flatMap((x, i) => (x.severity === "needs_human" || x.severity === "blocker" ? [{ stage: "audit" as const, id: `F${i + 1}`, text: word(x.finding) ?? "", recorded: auditFixLine(x as unknown as AuditRecord["findings"][number]), human: x.severity === "needs_human", safety: x.area === "safety", ...cites(x) }] : []))),
  ];
  return rows;
}

/**
 * What of a report a person's earlier ruling covers, by finding id. `changed` set: the facts moved, so it stops after
 * all. A finding that cites nothing, or a ruling that doesn't exist, is new and stops the play: it is never sent back
 * for a citation, because the rerun could leave the finding out.
 */
export function underRuling(f: Factory, play: PlayState): Map<string, { ruling: Settled; changed?: string; text: string }> {
  const items = settledItems(f, play);
  return new Map(raisedBy(f, play).flatMap((x) => {
    const ruling = items.find((i) => i.id === x.ruling);
    if (!ruling) return [];
    // The stage picks what it cites, so its word alone settles neither a safety problem nor something Build can fix:
    // only the very words the person accepted do. And what they said of one assertion says nothing about another.
    const same = ruling.on?.stage === x.stage && ruling.on.text === x.recorded;
    const other = x.stage === "verify" && ruling.on?.stage === "verify" && ruling.on.finding !== x.id;
    if (!x.changed && (other || (!same && (x.safety || !x.human)))) return [];
    return [[x.id, { ruling, text: x.text, ...(x.changed ? { changed: x.changed } : {}) }] as const];
  }));
}

/** The ids `underRuling` settles: covered by a ruling, with nothing changed. */
export const settledIds = (f: Factory, play: PlayState): Set<string> => new Set([...underRuling(f, play)].filter(([, x]) => !x.changed).map(([id]) => id));

/** How a finding that reopens a ruling reads in the stop message. */
export function reopenedLine(id: string, x: { ruling: Settled; changed?: string }): string {
  return `${id} reopens your ruling ${x.ruling.id} (${cut(x.ruling.what, 110)}). What changed: ${cut(x.changed ?? "", 140)}`;
}

/** For an assertion a person accepted before that fails again in other words, with no ruling cited: what they said then. */
export function ruledBefore(f: Factory, play: PlayState, id: string): string {
  const was = play.stage === "verify" ? settledItems(f, play).find((x) => x.id === `verify.${id}`) : undefined;
  return was ? ` (you ruled on ${id} before, ${cut(was.what, 110)}; Verify words it differently now and doesn't say it is the same)` : "";
}

/** The to-dos the plan puts before Build or Gate A with no reason the engine takes: due before go-live instead. */
export const readAsLaunch = (f: Factory, play: PlayState): PersonTodo[] => personTodos(f, play).filter((x) => x.readAsLaunch);

/** Reasons a new plan gives for stopping Build that aren't true in Clay today. */
export function untrueReasons(f: Factory, play: PlayState): string[] {
  return openTodos(rawPrereqs(playDir(f, play))).flatMap((x) => {
    if (x.neededBy !== "build" || !x.reason || reasonProblem(x.reason, x.connection) || reasonHolds(f, play, x, "plan") !== false) return [];
    return [`prereqs.json: to-do ${x.key} stops Build because ${x.reason === "clay_login" ? "Clay isn't logged in, but it is" : `${x.connection} isn't connected, but Clay has a ${x.connection} connection (gw clay app-accounts list --filter type=${x.connection})`}. Remove the to-do and use it; if the person must still confirm something about it, ask only that, with neededBy "launch"`];
  });
}
