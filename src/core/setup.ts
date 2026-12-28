import { writeSignedRecord } from "./artifacts.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { allPages, ClayUnavailableError, clayx, isClayUnavailableExit, lookAtPending, reconcilePending } from "../clay/clayx.ts";
import { carryOut, saidOfNamed } from "../clay/answers.ts";
import { foundLine } from "../clay/made-by.ts";
import { loadResources, pendingResource } from "../clay/resources.ts";
import { hasApprovedCopy } from "./approved-files.ts";
import { filterDiff, sameFilter } from "./audience-filter.ts";
import { assessFieldBudget, fieldKey, sharedFilterErrors } from "./field-budget.ts";
import { fieldConditions, fieldFilter, fieldFilterErrors } from "./field-filter.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { nowIso, readFile, readJson, sha256, StepNeeded, zodIssues } from "./fsutil.ts";
import { canonical, hasFactorySecret, unverifiedRecordProblem, verifyRecord } from "./integrity.ts";
import { addressRule, refuseAddresses } from "./kept-addresses.ts";
import { keepFilter, keptAt } from "./kept-filter.ts";
import { inspectRun, withPlayLease } from "./lease.ts";
import { audienceReach } from "./live-lists.ts";
import { appendEvent, assertNotRetired, loadPlay, type PlayRef, playDir, playDirs, refString } from "./play.ts";
import { visible } from "./reasons.ts";
import { refuseSecrets, type Vouched } from "./secrets.ts";
import { planListsMissing } from "./suppression.ts";
import { recipeReviewEntries } from "./audience-recipes.ts";
import { dueBy, oneLineOf, openTodos, type OpenTodo, type OwedSetting, owedSettings, rawPrereqs, settingLine, settingValueProblem } from "./open-settings.ts";
import { ENGINE_SIGNAL_BY, forgetSignalClaim, keptForPlan, keptSignal, leftoverSignals, readSignalClaim, signalNow, stillLeft, unsettledSignal } from "./engine-signals.ts";
import { type GivenValue, seenInDraft } from "./draft-values.ts";
import { type GateDecision, loadApproval, reasonOnRecord, stillShown } from "./gates.ts";
import { CHECKED_BY, type OwedTodo, owedTodos, refreshOwedDocs } from "./owed.ts";
import { pipelineFor } from "./pipeline.ts";
import { printable } from "./printable.ts";
import { type Approval, AUDIENCE_COUNT_QUERY, ClayRecordIds, type PlayState, Prereqs, SetupRecord, type SignalPrereq, type TodoAsks } from "./schemas.ts";
import { recordProblem, shownSnapshot, snapshotWayBack } from "./snapshot.ts";
import { ANSWER, bringsOf, SECRET_PLACE, UNSAID } from "./todo-values.ts";
import { planExistingAudienceIds, tablePlanErrors } from "./validate.ts";

/**
 * Applying a play's approved prerequisites (prereqs.json → setup.json). Runs inside the Gate A approval,
 * as the `gate_a` pseudo-stage, so the person's approval is what authorizes each write. It is idempotent:
 * a field or audience that already exists by name is reused, never duplicated. If anything fails, the
 * approval is not recorded and the error says what to fix.
 */

export function loadPrereqs(dir: string): Prereqs | null {
  const p = join(dir, "prereqs.json");
  return existsSync(p) ? readJson(p, Prereqs, isJson(readFile(p)) ? "Replan with a canonical DSL query and AST for each saved cut, then approve again." : againFrom(dir)) : null;
}

function isJson(text: string): boolean {
  try {
    JSON.parse(text);
    return true;
  } catch {
    return false;
  }
}

/** How to get a cut-short file of the plan back: from git, or by planning again, with the command gw takes from where the play is now. */
function againFrom(dir: string): string {
  let state: { client?: unknown; id?: unknown; stage?: unknown; status?: unknown } = {};
  try {
    state = JSON.parse(readFileSync(join(dir, "state.json"), "utf8")) as typeof state;
  } catch {}
  const { stage, status } = state;
  const ref = `${String(state.client)}/${String(state.id)}`;
  // A published play is never planned again: that would only build a second workflow (gw reopen refuses it).
  const over = status === "done" ? "finished" : status === "retired" ? "retired" : null;
  if (over || stage === "document" || existsSync(join(dir, "published.json"))) {
    const why = `${ref} is ${over ?? "already published"}, so gw doesn't plan it again`;
    if (over) return `Restore it from git. ${why}`;
    return hasApprovedCopy(dir, "prereqs.json")
      ? `To put back the copy kept when Gate A was approved: gw retry ${ref}. If it stops here again, restore the file from git or a backup first. ${why}`
      : `Restore it from git or a backup, then gw retry ${ref}. ${why}. With neither, leave the play as it is: its workflow stays in Clay as published, and only the play's write-up is missing`;
  }
  const again = '--comment "write the damaged file again"';
  // What gw retry and gw reopen take is a play that has stopped.
  const stop = ["blocked", "manual", "stopped"].includes(String(status)) ? "" : `gw stop ${ref}${status === "running" ? " --force" : ""} --comment "a file of the plan is damaged" && `;
  const way = stage === "gate_a" && status === "gate" ? `gw reject ${ref} --gate A --to plan ${again}`
    : stage === "gate_b" && status === "gate" ? `gw reject ${ref} --gate B --to plan ${again}`
    : stage === "gate_a" ? `${stop}gw retry ${ref} --from plan`
    : ["build", "verify", "audit", "gate_b", "publish"].includes(String(stage)) ? `${stop}gw reopen ${ref} --gate A ${again}`
    : status === "running" ? `${stop}gw retry ${ref}`
    // One that waits for answers to its questions hasn't stopped, so there is nothing to retry.
    : `gw ${status === "ready" || status === "waiting_human" ? "run" : "retry"} ${ref}`;
  return `Restore it from git, or have it written again: ${way}`;
}

/**
 * A person-owned to-do from prereqs.json `external`, with whether the engine's signed record says it's done.
 * `engine`: a signal in prereqs.json `signals` satisfies it, which the engine creates paused before Build.
 * `neededBy` is when it is really due (dueBy); `readAsLaunch` says the plan put it before Build or Gate A with no
 * reason the engine takes, so it is due before go-live and stops nothing until Publish.
 */
export type PersonTodo = Prereqs["external"][number] & {
  done: boolean; engine?: Prereqs["signals"][number]; savedLists?: string[]; readAsLaunch?: true;
  required: boolean; reason?: string; connection?: string; setting?: OpenTodo["setting"]; brings?: OpenTodo["brings"];
};

/**
 * To-do keys a planner uses for "save the suppression lists": the engine already waits for each list before Gate A.
 * Not the bare `suppression`: that could name any suppression task (a do-not-contact sync), and a key alone can't tell.
 */
const SAVE_ALL_LISTS = new Set(["suppression.save", "suppression.lists"]);

/**
 * The lists that satisfy a to-do about saving suppression lists, when they are all saved: `suppression.save`
 * and `suppression.lists` name every list the plan applies, `suppression.<name>` that one, and its text can name more.
 * Anything else (`suppression`, `suppression.dnc-sync`) is a person's own task. Null when the key isn't one, a plan without
 * saved lists applies none, its text asks for more than saving, or a list it names is not saved yet.
 */
function listsSavedFor({ key, what }: Pick<Prereqs["external"][number], "key" | "what">, lists: { needed: string[]; missing: string[] }): string[] | null {
  const byKey = SAVE_ALL_LISTS.has(key) ? lists.needed : lists.needed.filter((n) => key === `suppression.${n}`);
  const byText = byKey.length ? listsToSave(what, lists.needed) : null;
  if (!byText) return null;
  const named = lists.needed.filter((n) => byKey.includes(n) || byText.includes(n));
  return named.every((n) => !lists.missing.includes(n)) ? named : null;
}

/**
 * The lists a to-do asks to save, when saving them is all it asks: that they are saved proves only that (as readProvesIt,
 * owed.ts). Read as one whole sentence, "Save <these lists> [as CSV] [for this client]". Null for any other: one more
 * word, in any script, may ask for something the engine can't see.
 */
function listsToSave(what: string, needed: readonly string[]): string[] | null {
  const text = what.toLowerCase().replaceAll("’", "'").replace(/\s+/g, " ").replace(/\.$/, "").trim();
  const m = /^save ((?:(?:the|your|this|all|both|a) )*)((?:client's|play's|plan's) )?(.*?)(?: as (?:a )?csv(?: files?)?)?(?: for (?:the|this|your) (?:client|play|plan))?$/.exec(text);
  if (!m) return null;
  const said = m[3]!.replace(/ ?\b(?:csv )?(?:lists?|files?)$/, "").replace(/ ?\bsuppression$/, "").replace(/^suppression\b ?/, "");
  const named = said ? said.split(/, and |, | and /).map((n) => n.replace(/^the /, "")) : [];
  if (!named.every((n) => needed.includes(n))) return null;
  if (named.length) return / both /.test(` ${m[1]}`) && named.length !== 2 ? null : named;
  // "the lists" is every list. What names none of them has to say "lists": "Save the file" could be any file.
  if (!/\blists?$/.test(m[3]!) && !/\bsuppression (?:csv )?files?$/.test(m[3]!)) return null;
  if (/ both /.test(` ${m[1]}`) && needed.length !== 2) return null;
  // One list, named by nothing but the to-do's key.
  return /\b(?:lists|files)$/.test(m[3]!) || / (?:all|both) /.test(` ${m[1]}`) ? [...needed] : [];
}

type Recorded = SetupRecord["external"][number];
type Asked = Pick<Prereqs["external"][number], "key" | "what">;

/** What each of the plan's to-dos asks right now, for the Clay mode and workspace the play runs against. */
function asksNow(f: Factory, ref: PlayRef): (x: Asked) => TodoAsks {
  const raw = rawPrereqs(playDir(f, ref));
  const open = openTodos(raw);
  const signals = Array.isArray(raw?.signals) ? (raw.signals as Record<string, unknown>[]) : [];
  const here = { mode: f.config.clay, workspace: loadClient(f, ref.client).clayWorkspaceId ?? "" };
  return (x) => {
    const todo = open.find((o) => o.key === x.key);
    const signal = signals.find((s) => s?.key === x.key);
    return {
      ...here, required: todo?.required ?? true,
      ...(todo?.reason ? { reason: todo.reason } : {}), ...(todo?.connection ? { connection: todo.connection } : {}),
      ...(todo?.setting ? { setting: todo.setting } : {}), ...(signal ? { signal } : {}),
    };
  };
}

/**
 * Whether what setup.json records for a to-do still answers it. `same`: nothing it asks has changed. `changed`: something
 * has. `elsewhere`: it was recorded for another workspace, or for simulated Clay and not live. `unknown`: an older record,
 * which doesn't say what it answered. A signal's to-do asks for one exact signal, however the plan words it.
 */
export type Standing = "same" | "changed" | "elsewhere" | "unknown";
export function standing(b: Recorded, x: Asked, now: TodoAsks): Standing {
  const sameWords = oneLineOf(b.what) === oneLineOf(x.what);
  if (!b.asks) return sameWords || now.signal ? "unknown" : "changed";
  if (b.asks.mode !== now.mode || b.asks.workspace !== now.workspace) return "elsewhere";
  if (b.asks.signal || now.signal) return canonical(b.asks.signal ?? null) === canonical(now.signal ?? null) ? "same" : "changed";
  return sameWords && canonical(b.asks) === canonical(now) ? "same" : "changed";
}

/** Whether Gate A's approval of the current plan wrote setup.json. Until then it holds what an earlier plan recorded. */
function pastGateA(f: Factory, ref: PlayRef): boolean {
  const play = loadPlay(f, ref);
  const order = pipelineFor(play.deliverable).map((s) => s.id);
  return order.indexOf(play.stage) > order.indexOf("gate_a");
}

/** A to-do a person recorded done for an earlier plan, or elsewhere, which this plan leaves open again. */
export interface ReopenedTodo {
  key: string;
  what: string;
  value: string | null;
  at?: string;
  /** What is different now. */
  why: string;
}

function whyReopened(b: Recorded, x: Asked, now: TodoAsks, s: Standing): string {
  const was = b.asks;
  if (s === "unknown" || !was) return s === "changed" ? `it asked "${oneLineOf(b.what)}"` : "an older gw recorded it, without what the plan asked then";
  if (s === "elsewhere") return was.mode === now.mode ? "it was recorded for another Clay workspace" : was.mode === "twin" ? "it was recorded on simulated Clay" : "it was recorded on live Clay";
  const from = (what: string, a: string | undefined, z: string | undefined) => (a === z ? [] : [`${what} was ${a || "not given"} and is now ${z || "not given"}`]);
  return [
    ...(oneLineOf(b.what) === oneLineOf(x.what) ? [] : [`it asked "${oneLineOf(b.what)}"`]),
    ...from("its setting", was.setting?.name, now.setting?.name), ...from("where to find it", was.setting?.where, now.setting?.where), ...from("its kind", was.setting?.kind, now.setting?.kind),
    ...(was.required === now.required ? [] : [now.required ? "it was optional and is now needed" : "it was needed and is now optional"]),
    ...from("its connection", was.connection, now.connection), ...from("its reason", was.reason, now.reason),
  ].map(oneLineOf).join("; ");
}

/** What a replan opened again, for Gate A to show with the command that keeps it. Signals have their own lines there. */
export function reopenedTodos(f: Factory, ref: PlayRef): ReopenedTodo[] {
  if (pastGateA(f, ref)) return [];
  const recorded = loadSetup(f, ref)?.external ?? [];
  const now = asksNow(f, ref);
  return personTodos(f, ref).flatMap((x) => {
    const b = recorded.find((r) => r.key === x.key && r.status === "done" && r.doneBy && r.doneBy !== CHECKED_BY);
    if (!b || x.done || x.engine) return [];
    return [{ key: x.key, what: x.what, value: b.value, ...(b.doneAt ? { at: b.doneAt } : {}), why: whyReopened(b, x, now(x), standing(b, x, now(x))) }];
  });
}

/**
 * Every person-owned to-do the plan lists. One counts as done only when the signed setup.json records it done
 * for what the plan asks now (`standing`: `gw todo done`; before ORCHID-739, approving Gate A confirmed a gate_a one); an edited or unsigned setup.json is ignored, so nothing marks a to-do done but the engine. The one other
 * way: a to-do about saving the plan's suppression lists is done once the engine finds them saved (`savedLists`), when it asks for nothing else.
 */
export function personTodos(f: Factory, ref: PlayRef): PersonTodo[] {
  const prereqs = loadPrereqs(playDir(f, ref));
  if (!prereqs) return [];
  const setup = loadSetup(f, ref);
  const raw = rawPrereqs(playDir(f, ref));
  const open = openTodos(raw);
  const lists = prereqs.external.some((x) => x.key.startsWith("suppression")) ? planListsMissing(f, ref) : { needed: [], missing: [] };
  const recorded = setup?.external.filter((s) => s.status === "done") ?? [];
  const now = recorded.length ? asksNow(f, ref) : null;
  const past = !now || pastGateA(f, ref);
  const answered = (x: Asked, engine: SignalPrereq | undefined): boolean => {
    if (engine && !past) return ["same", "kept"].includes(signalNow(f, ref, engine).state);
    const b = recorded.find((s) => s.key === x.key);
    const s = b && now ? standing(b, x, now(x)) : null;
    // An older record says no more than its wording: it stands for the plan it was made under, not for a later one.
    return s === "same" || (s === "unknown" && past);
  };
  return prereqs.external.map((x) => {
    const engine = prereqs.signals.find((s) => s.key === x.key);
    const todo = open.find((o) => o.key === x.key) ?? { ...x, required: true };
    const savedLists = todo.setting ? null : listsSavedFor(x, lists);
    const due = dueBy(todo, raw);
    const { reason, connection, setting, required, brings } = todo;
    return { ...x, neededBy: due.neededBy as PersonTodo["neededBy"], ...(due.readAsLaunch ? { readAsLaunch: true as const } : {}), required, ...(reason ? { reason } : {}), ...(connection ? { connection } : {}), ...(setting ? { setting } : {}), ...(brings ? { brings } : {}), done: !!savedLists || answered(x, engine), ...(engine ? { engine } : {}), ...(savedLists ? { savedLists } : {}) };
  });
}

/**
 * The to-dos Build can't start without that aren't done: only those with a reason the engine takes (dueBy).
 * Approving Gate A is refused until the person names each in --ack-todo. A signal the engine creates is not among
 * them: approving Gate A is what authorizes it.
 */
export function pendingBuildTodos(f: Factory, ref: PlayRef): PersonTodo[] {
  return personTodos(f, ref).filter((x) => x.neededBy === "build" && !x.done && !x.engine);
}

/** Every value the play's plan leaves to a person, with what the signed setup.json records as supplied. */
export function playSettings(f: Factory, ref: PlayRef): OwedSetting[] {
  const done = new Set(personTodos(f, ref).filter((x) => x.done).map((x) => x.key));
  return owedSettings(rawPrereqs(playDir(f, ref)), (loadSetup(f, ref)?.external ?? []).filter((x) => done.has(x.key)));
}

/**
 * What keeps a play from going live complete: a required value nobody supplied, one supplied after Build took its
 * snapshot, which the draft doesn't hold, or a connection, a list or an account the live workflow can't work without
 * (owed.ts). Gate B and Publish both refuse on it, naming all of it at once. The person may publish without the last
 * kind: `acked` holds the keys they named in --ack-todo. `after` is the way on when the draft must be built again,
 * `again` when it needn't be. `without` says how to publish without the last kind where --ack-todo can't be given.
 */
export function goLiveProblem(f: Factory, ref: PlayRef, after: string, opts: { acked?: readonly string[]; again?: string; without?: (keys: string[]) => string; read?: string | null } = {}): string | null {
  const todos = new Map(personTodos(f, ref).map((x) => [x.key, x]));
  const open = owedTodos(f, ref).filter((x) => x.holds && (x.needsValue || !opts.acked?.includes(x.key)));
  const lacking = missingValues(f, ref);
  const missing = lacking.filter((x) => x.how !== "unread");
  const unread = opts.read === undefined ? [] : lacking.filter((x) => x.how === "unread");
  const again = opts.again ?? "approve again";
  if (!open.length && !missing.length) return unread.length ? `gw couldn't read the draft in Clay to see whether it holds ${unread.map((x) => x.name).join(" and ")}${opts.read ? ` (${opts.read})` : ""}. Once Clay answers, ${again}` : null;
  const line = (x: OwedTodo) => {
    const s = todos.get(x.key)?.setting;
    return `${s?.name ?? x.key} (${x.what}${s?.where ? `; find it in ${oneLineOf(s.where)}` : ""}${x.check ? `; ${x.check}` : ""}${x.brings === "unsaid" ? `; ${UNSAID}` : x.brings === "secret" ? `; ${SECRET_PLACE}` : ""}): ${x.command}${x.needsValue || opts.without ? "" : `, or publish without it: --ack-todo ${x.key}`}`;
  };
  const rebuild = missing.length > 0 || open.some((x) => x.needsValue);
  const way = rebuild ? after : again;
  const parts = [
    open.length && `${open.length === 1 ? "one thing only you can supply is" : `${open.length} things only you can supply are`} still missing: ${open.map(line).join("; ")}`,
    ...missingWords(missing, "draft"),
  ].filter(Boolean);
  const free = opts.without ? open.filter((x) => !x.needsValue).map((x) => x.key) : [];
  return `${parts.join(". Also, ")}. ${open.length ? `Then ${way}` : `${way[0]!.toUpperCase()}${way.slice(1)}`}${missing.filter((x) => x.notNeeded).map((x) => `. If ${notNeededWhen(x)}: ${x.notNeeded}, then ${again}`).join("")}${free.length ? `. ${opts.without!(free)}` : ""}`;
}

/** A value a person gave that the workflow doesn't show it holds. */
export interface MissingValue {
  key: string;
  /** Its setting's name, else its key. */
  name: string;
  value: string;
  /** When it was recorded. */
  at: string;
  /** `late`: recorded after the draft was built, and not found in it. `unseen`: looked for, and not found. `unread`: nobody has looked yet. */
  how: "late" | "unseen" | "unread";
  /** For `unread`: why gw can't look, when Build's record of the draft can't be used. */
  why?: string;
  /** Says that no step has to hold it. Null for a setting: the workflow reads that one from its settings step. */
  notNeeded: string | null;
}

/** Every value a person gave, as a step would hold it. One they said the workflow doesn't need isn't looked for. */
export function givenValues(f: Factory, ref: PlayRef): GivenValue[] {
  const lines = new Map(playSettings(f, ref).map((s) => [s.key, settingLine(s)]));
  const recorded = loadSetup(f, ref)?.external ?? [];
  return personTodos(f, ref).flatMap((x) => {
    const r = recorded.find((s) => s.key === x.key);
    return x.engine || !x.done || !r?.value || r.noValue ? [] : [{ key: x.key, value: r.value, ...(lines.has(x.key) ? { line: lines.get(x.key)! } : {}) }];
  });
}

/**
 * The values the tested draft, or the workflow published from it, isn't shown to hold. Only a value found in its steps
 * counts as held (draft-values.ts). The time it was recorded can say that it came too late, never that it is there.
 */
export function missingValues(f: Factory, ref: PlayRef): MissingValue[] {
  const snap = shownSnapshot(f, ref);
  const problem = snap ? undefined : recordProblem(f, loadPlay(f, ref)); // none before Build: there is no draft to look in yet
  if (!snap && !problem) return [];
  const recorded = loadSetup(f, ref)?.external ?? [];
  const todos = new Map(personTodos(f, ref).map((x) => [x.key, x]));
  return givenValues(f, ref).flatMap((g) => {
    if (!snap) return [{ key: g.key, name: todos.get(g.key)!.setting?.name ?? g.key, value: g.value, at: recorded.find((s) => s.key === g.key)!.doneAt ?? "", how: "unread" as const, why: problem!, notNeeded: null }];
    const seen = seenInDraft(f, ref, snap.snapshotId, g);
    if (seen) return [];
    const at = recorded.find((s) => s.key === g.key)!.doneAt ?? "";
    const setting = todos.get(g.key)!.setting;
    return [{ key: g.key, name: setting?.name ?? g.key, value: g.value, at, how: Date.parse(at) >= Date.parse(snap.takenAt) ? "late" as const : seen === false ? "unseen" as const : "unread" as const, notNeeded: setting ? null : `gw todo done ${refString(ref)} ${g.key} --no-value` }];
  });
}

const them = (xs: readonly unknown[]) => (xs.length === 1 ? "it" : "them");

/** What is wrong with these values, one sentence for each way: they came too late, or gw can't find them. */
export function missingWords(missing: readonly MissingValue[], where: "draft" | "live workflow"): string[] {
  const late = missing.filter((x) => x.how === "late");
  const unseen = missing.filter((x) => x.how === "unseen");
  const names = (xs: readonly MissingValue[]) => xs.map((x) => x.name).join(", ");
  return [
    ...(late.length ? [`${names(late)} ${late.length === 1 ? "was" : "were"} supplied after this draft was built, so the ${where} doesn't hold ${them(late)}`] : []),
    ...(unseen.length ? [`gw can't see ${names(unseen)} in the ${where}: no step holds ${unseen.map((x) => `"${x.value}"`).join(" or ")} as you gave ${them(unseen)}`] : []),
  ];
}

/**
 * The values nobody has looked for yet in the draft waiting at Gate B, or in the live workflow: an older gw built it and
 * kept no note of them, or Build's record of it can't be used. Said, so that nothing reads as "all is well".
 */
export function uncheckedValues(f: Factory, play: PlayState): MissingValue[] {
  if (play.deliverable !== "workflow" || !(play.stage === "gate_b" || (play.status === "done" && existsSync(join(playDir(f, play), "published.json"))))) return [];
  return missingValues(f, play).filter((x) => x.how === "unread");
}

/** The same in words, or null when there are none. `look`: what has gw look. */
export function uncheckedWords(f: Factory, play: PlayState): string | null {
  const xs = uncheckedValues(f, play);
  if (!xs.length) return null;
  const live = play.status === "done";
  const holds = `whether the ${live ? "live workflow" : "draft"} holds ${xs.map((x) => x.name).join(", ")}, which you gave`;
  const why = xs[0]!.why;
  if (why) return `gw can't tell ${holds}: ${why}. ${snapshotWayBack(f, play)}`;
  return `not checked yet: ${holds}. ${live ? `To have Greenware look in Clay: gw check ${play.client}` : `Greenware looks in Clay when you approve, and stops there if ${xs.length === 1 ? "it isn't" : "they aren't"} in it`}`;
}

/** When a person may say that no step has to hold the value. */
export const notNeededWhen = (x: MissingValue): string =>
  x.how === "unseen" ? `a step holds ${x.name} in another form, or the workflow doesn't need it` : `the workflow doesn't need ${x.name}, because you did it in Clay yourself`;

/** Sends the draft back to Build for the values recorded since: from Gate B a rejection, once that gate is approved a reopening. */
export const rebuildCommand = (play: PlayState): string => play.stage === "publish" ? `gw reopen ${refString(play)} --gate B --comment "use the values I supplied"` : `gw reject ${refString(play)} --gate B --to build --comment "use the values I supplied"`;

/** The values the draft waiting at Gate B or Publish isn't shown to hold. A play that goes to Build again gets them there. */
export function draftLacks(f: Factory, play: PlayState): MissingValue[] {
  return play.deliverable === "workflow" && ["verify", "audit", "gate_b", "publish"].includes(play.stage) ? missingValues(f, play).filter((x) => x.how !== "unread") : [];
}

/** To-dos an older gw recorded done without a value, whose plan doesn't say whether they bring one back: nobody was asked. */
export function doneWithoutValue(f: Factory, ref: PlayRef): PersonTodo[] {
  const recorded = loadSetup(f, ref)?.external ?? [];
  return personTodos(f, ref).filter((x) => {
    const r = recorded.find((s) => s.key === x.key);
    return x.done && bringsOf(x) === "unsaid" && !!r?.doneBy && r.doneBy !== CHECKED_BY && r.value === null && !r.noValue;
  });
}

/** How a stop at Publish on what a person owes reads. */
export const OWED_STOP = /^Publish: .*(?:only you can supply|supplied after this draft was built|gw can't see .* in the draft)/;

/** Why Publish stops on what only a person can supply, and the commands that work there. */
export interface PublishStop {
  problem: string;
  /** Records the first thing still missing. Null when all of it is recorded and only the draft doesn't hold it. */
  record: string | null;
  /** Puts the values recorded since the draft was built into it. Null when a retry is enough. */
  rebuild: string | null;
  /** Says that a value recorded since then needn't be in the draft: one per value, for those that aren't settings. */
  notNeeded: string[];
  /** Goes back to Gate B, the one place where a person can say to publish without these. Null when none may stay open. */
  without: { keys: string[]; command: string } | null;
}

/**
 * What stops an approved workflow at Publish: something the person still owes, which they didn't say at Gate B to publish
 * without. An approval given under an older gw, whose Gate B didn't ask, stops here too. It is never taken as that yes.
 */
export function publishStop(f: Factory, play: PlayState): PublishStop | null {
  if (play.deliverable !== "workflow" || play.stage !== "publish") return null;
  const ref = refString(play);
  const acked = loadApproval(f, play, "B")?.acknowledgedTodos ?? [];
  const reopen = (words: string) => `gw reopen ${ref} --gate B --comment "${words}"`;
  const rebuild = rebuildCommand(play);
  const around = (keys: string[]) => reopen(`publish without ${keys.join(" and ")}`);
  const problem = goLiveProblem(f, play, `run ${rebuild}: Build puts them in, and Verify tests that draft`, {
    acked, again: `gw retry ${ref}`,
    without: (keys) => `To publish without ${keys.join(" and ")} instead, go back to Gate B and approve there with ${keys.map((k) => `--ack-todo ${k}`).join(" ")}: ${around(keys)}`,
  });
  if (!problem) return null;
  const open = owedTodos(f, play).filter((x) => x.holds && (x.needsValue || !acked.includes(x.key)));
  const free = open.filter((x) => !x.needsValue).map((x) => x.key);
  return { problem, record: open[0]?.command ?? null, rebuild: problem.includes(rebuild) ? rebuild : null, notNeeded: draftLacks(f, play).flatMap((x) => x.notNeeded ?? []), without: free.length ? { keys: free, command: around(free) } : null };
}

/**
 * The engine-signed setup record for a play; an unsigned or edited one is ignored. One that isn't JSON throws: read as
 * "nothing made", it would have gw make a second signal beside the one a person recorded there. So does a signed one this
 * gw can't read, or another play's.
 */
export function loadSetup(f: Factory, ref: PlayRef): SetupRecord | null {
  const p = join(playDir(f, ref), "setup.json");
  if (!existsSync(p)) return null;
  const text = readFile(p);
  if (!isJson(text)) throw new FactoryError(unsettledSetup(p, ref, NOT_JSON));
  const raw = JSON.parse(text) as Record<string, unknown>;
  if (!raw || !verifyRecord(f.root, raw)) return null;
  const r = readSetup(raw, ref);
  if (typeof r === "string") throw new FactoryError(unsettledSetup(p, ref, r));
  return r;
}

const unsettledSetup = (path: string, ref: PlayRef, problem: string) =>
  `${path}${problem.replace(/^setup\.json/, "")}, so gw can't know any more which signals ${refString(ref)} already has in Clay, or which of its to-dos are done. Nothing is approved or created until that is settled. Restore it from git`;

/**
 * Throws for a setup.json the engine won't read, however it was damaged. Gate A writes it anew from what the last one says
 * the play has in Clay: read as "nothing made", approving would make a second signal. After Gate A the next run stops on
 * it, so every view says so first. Only for a play whose Gate A was approved before: until then nothing is recorded in it.
 */
export function requireSetup(f: Factory, ref: PlayRef): void {
  const problem = hasFactorySecret(f.root) ? setupProblem(f, ref) : null; // without the secret no record can be read, and the gate says so
  if (problem) throw new FactoryError(unsettledSetup(join(playDir(f, ref), "setup.json"), ref, problem));
}

/**
 * Why a play's setup.json, which exists, isn't one the engine will read: it fails its signature (edited by hand,
 * or another factory's secret signed it) or isn't a setup record. Null when there is none or it verifies.
 */
export function setupProblem(f: Factory, ref: PlayRef): string | null {
  const p = join(playDir(f, ref), "setup.json");
  return existsSync(p) ? setupTextProblem(f, ref, readFileSync(p, "utf8")) : null;
}

/**
 * What the approved setup uses because it has the name the plan asks for, or was created with it. Not a saved audience the
 * plan names by its id: that one was chosen for what it is, and reviewed as such at Gate A.
 */
export function namedInSetup(f: Factory, ref: PlayRef): { kind: "field" | "audience"; id: string; name: string }[] {
  const setup = loadSetup(f, ref);
  if (!setup) return [];
  const planned = (rawPrereqs(playDir(f, ref)) as { audiences?: unknown } | null)?.audiences;
  const byId = new Set([...setup.existingAudiences, ...(Array.isArray(planned) ? planned : []).map((a) => (a as { id?: unknown } | null)?.id)]);
  const named = (kind: "field" | "audience", of: Record<string, string>) => Object.entries(of).map(([key, id]) => ({ kind, id, name: key.replace(/^(people|companies):/, "") }));
  return [...named("field", setup.fields), ...named("audience", setup.audiences).filter((a) => !byId.has(a.id))];
}

const NO_JSON = "isn't valid JSON (cut short, or edited by hand?)";
/** What every message about a setup.json that isn't JSON says. */
const NOT_JSON = `setup.json ${NO_JSON}`;

/** Signed, with something in it of a type this gw doesn't take, as when a newer gw wrote it: `NOT_READ`, and what it is. */
const NOT_READ = "setup.json isn't a setup record this version of gw reads";
/** Signed for another play, whose folder it was copied from. */
const NOT_OURS = "setup.json is another play's record";
/** Whether a message names a setup.json whose content can't be put right by hand: only the file itself, from git, helps. */
export const setupLost = (message: string): boolean => [NOT_JSON, NOT_READ, NOT_OURS].some((x) => message.includes(x));

/** A record whose signature holds, or what is wrong with it for this play. */
function readSetup(signed: unknown, ref: PlayRef): SetupRecord | string {
  const r = SetupRecord.safeParse(signed);
  if (!r.success) return `${NOT_READ} (${printable(zodIssues(r.error))})`;
  return r.data.play === undefined || r.data.play === refString(ref) ? r.data : `${NOT_OURS} (${printable(r.data.play)})`;
}

/** `setupProblem` for setup.json's text as read: a writer checks the very bytes it is about to re-sign. */
function setupTextProblem(f: Factory, ref: PlayRef, text: string): string | null {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return NOT_JSON;
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return `setup.json isn't a setup record (edited by hand?)`;
  if (!verifyRecord(f.root, raw as Record<string, unknown>)) return unverifiedRecordProblem(f.root, "setup.json");
  const r = readSetup(raw, ref);
  return typeof r === "string" ? r : null;
}

/** The longest value `gw todo done --value` takes: an id or a short name, never a document. */
export const TODO_VALUE_MAX = 500;

export interface TodoDone {
  key: string;
  value: string | null;
  by: string;
  at: string;
  /** The value recorded before, when the to-do was already done (a re-record replaces it). */
  previous?: string | null;
  /** The person said that no step has to hold the value, which stays on record, or that there is none. */
  noValue?: true;
}

/**
 * Record a person's to-do as done in the engine-signed setup.json: its value (a `sig_…` id, a channel name, or none),
 * who and when; the file is re-signed so Build and the gates read it. The engine's writer: it trusts its caller to be
 * the engine or a person (`recordPersonTodoDone` is the person's path). Refuses a play Gate A hasn't set up, a
 * setup.json whose signature fails (a forged file is never re-signed), a key the record doesn't list, and a gate_a
 * to-do (approving Gate A is what confirms those).
 */
export function recordTodoDone(f: Factory, ref: PlayRef, key: string, opts: { value?: string | null; by: string; vouched?: Vouched; noValue?: boolean }): TodoDone {
  const where = refString(ref);
  refuseSecrets(opts.value, "--value", opts.vouched);
  const p = join(playDir(f, ref), "setup.json");
  if (!existsSync(p)) {
    const listed = loadPrereqs(playDir(f, ref))?.external ?? [];
    const todo = listed.find((x) => x.key === key);
    if (!todo) throw new FactoryError(`${where} has no to-do ${key}. ${listed.length ? `Its to-dos: ${listed.map((x) => x.key).join(", ")}.` : "Its plan lists none."}`);
    const ack = pendingBuildTodos(f, ref).some((x) => x.key === key) ? ` with --ack-todo ${key}` : "";
    throw new FactoryError(`${where} has no setup.json yet: Gate A writes it when it's approved. Approve Gate A first (gw approve ${where} --gate A${ack}), then record the to-do.`);
  }
  const text = readFileSync(p, "utf8");
  const problem = setupTextProblem(f, ref, text);
  if (problem) throw new FactoryError(`${problem}, so the engine ignores it and nothing can be recorded in it. ${hasFactorySecret(f.root) ? SETUP_REPAIR(where, problem) : `Copy the original .greenware/secret in (see above), then run the command again.`}`);
  const raw = JSON.parse(text) as Record<string, unknown> & { external: Array<Record<string, unknown>> };
  const setup = SetupRecord.parse(raw);
  const entry = setup.external.find((x) => x.key === key);
  if (!entry) {
    const keys = setup.external.filter((x) => x.neededBy !== "gate_a").map((x) => x.key);
    throw new FactoryError(`${where} has no to-do ${key}. ${keys.length ? `Its to-dos: ${keys.join(", ")}.` : "It lists no to-dos a person records after Gate A."}`);
  }
  if (entry.neededBy === "gate_a") throw new FactoryError(`${key} is a Gate A to-do: approving Gate A is what records it done, so there's nothing to record.`);
  // Recorded for what the plan asks now, which after a replan can differ from what this record was opened for.
  const asked = openTodos(rawPrereqs(playDir(f, ref))).find((x) => x.key === key);
  const asks = asked ? asksNow(f, ref)(asked) : undefined;
  const answers = entry.status === "done" && !!asked && !!asks && ["same", "unknown"].includes(standing(entry, asked, asks));
  // A value on record stays there: --no-value only says that no step has to hold it, and a later Build still gets it.
  const value = opts.value != null ? opts.value.trim() : answers && !asks?.signal ? entry.value : null;
  if (opts.value != null && value !== null) {
    if (!value) throw new FactoryError("--value is empty; leave it out when the to-do has no value.");
    if (/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(value)) throw new FactoryError("--value must be one line of plain text (an id, a name or a URL).");
    if (value.length > TODO_VALUE_MAX) throw new FactoryError(`--value is ${value.length} characters; it takes at most ${TODO_VALUE_MAX} (an id, a name or a URL).`);
  }
  const setting = asked?.setting;
  if (setting) {
    if (opts.value == null || value === null) throw new FactoryError(`${key} is a value the workflow needs (${setting.name}), so it needs --value: ${entry.what}${setting.where ? ` (${setting.where})` : ""}. Nothing was recorded.`);
    const bad = settingValueProblem(setting.kind, value);
    if (bad) throw new FactoryError(`${key}: ${bad}. ${setting.name} is ${entry.what}${setting.where ? ` (${setting.where})` : ""}. Nothing was recorded.`);
  }
  if (asks?.signal && value === null) throw new FactoryError(`${key} stands for a signal, so it needs --value "<its sig_ id>": the workflow listens to that id. Nothing was recorded.`);
  const engine = asks?.signal && value !== null ? loadPrereqs(playDir(f, ref))?.signals.find((s) => s.key === key) : undefined;
  const kept = engine && opts.by !== ENGINE_SIGNAL_BY ? keptSignal(f, ref, engine, value!, !pastGateA(f, ref)) : undefined;
  // The signal this one takes the place of stays in Clay, so it stays on file.
  const replaced = engine && entry.status === "done" && entry.value && entry.value !== value ? [{ key, id: entry.value }] : [];
  const oldSignals = [...(setup.oldSignals ?? []), ...replaced].filter((x) => x.id !== value);
  // The same value again is the record there already is: it wasn't given later than it was.
  const again = answers && value !== null && value === entry.value && !!entry.doneBy && !!entry.doneAt;
  const by = again ? entry.doneBy! : opts.by.trim() || "human";
  const at = again ? entry.doneAt! : nowIso();
  const done: TodoDone = { key, value, by, at, ...(entry.status === "done" ? { previous: entry.value } : {}), ...(opts.noValue ? { noValue: true as const } : {}) };
  // Under the play's lease (re-entrant for an engine caller that holds it), so no run starts and rewrites setup.json
  // between the read above and this write. Every other field stays exactly as the engine signed it.
  const record = () => {
    const current = readFileSync(p, "utf8");
    if (current !== text) throw new FactoryError(`${where}'s setup.json changed while the to-do was being recorded; run it again.`);
    const external = raw.external.map(({ kept: was, noValue: _n, ...x }) => (x.key === key ? { ...x, ...(asked ? { what: asked.what, asks } : {}), status: "done", value, doneBy: by, doneAt: at, ...(opts.noValue ? { noValue: true } : {}), ...(kept ? { kept } : {}) } : { ...x, ...(was ? { kept: was } : {}), ...(_n ? { noValue: _n } : {}) }));
    const { oldSignals: _, ...rest } = raw;
    writeSignedRecord(f, p, "setup.json", { ...rest, external, ...(oldSignals.length ? { oldSignals } : {}) });
    appendEvent(f, ref, "note", { todoDone: done });
    refreshOwedDocs(f, ref);
  };
  // A to-do done, with nothing to give, leaves the review they read as it was. A value is news to it.
  withPlayLease(f, ref, () => (value === null ? stillShown(f, ref, record) : record()));
  return done;
}

/** Forget what setup.json records for a signal's to-do, so the engine creates the signal again (recreateSignal, which holds the play's lease). */
export function reopenSignalTodo(f: Factory, ref: PlayRef, key: string): void {
  const problem = setupProblem(f, ref);
  if (problem) throw new FactoryError(`${problem}, so nothing can be recorded in it. ${hasFactorySecret(f.root) ? SETUP_REPAIR(refString(ref), problem) : "Copy the original .greenware/secret in, then run the command again."}`);
  const setup = loadSetup(f, ref);
  if (!setup) return;
  const external = setup.external.map((x) => (x.key === key ? { key: x.key, what: x.what, neededBy: x.neededBy, status: "pending" as const, value: null } : x));
  writeSignedRecord(f, join(playDir(f, ref), "setup.json"), "setup.json", { ...setup, external } as unknown as Record<string, unknown>);
}

/** An agent may read this, so it doesn't ask for the file to be moved: a person's steps are in the docs. */
export const SETUP_WITHOUT_COPY = 'Without a copy, a person first looks in Clay for the signals this play already has, because which ones they are and what was recorded with gw todo done are lost with the file (answers given with gw client resolve-call are in the ledger and still count): the steps are under "setup.json isn\'t valid JSON" at https://docs.greenware.sh/reference/troubleshooting';

/** How to recover a setup.json `setupProblem` says the engine ignores: `problem` is what it said. */
export const SETUP_REPAIR = (where: string, problem: string) =>
  setupLost(problem)
    ? `Restore it from git, then gw retry ${where}. ${SETUP_WITHOUT_COPY}`
    : `Undo the edit (restore the values that were changed; the signature covers the content, not the file's date), then gw retry ${where}. To record a person's to-do, use gw todo done ${where} <key> --value "<value>", never a hand edit.`;

/**
 * `gw todo done`: a person at the terminal records their to-do done. Refused inside a play stage (an agent never
 * marks a person's to-do done), on a retired play, and while the play's run is live (Build reads and rewrites
 * setup.json).
 */
export function recordPersonTodoDone(f: Factory, ref: PlayRef, key: string, opts: { value?: string | null; by?: string; vouched?: Vouched; noValue?: boolean }): TodoDone {
  if (process.env.GW_STAGE || process.env.GW_PLAY || process.env.GW_STAGE_PROOF) {
    throw new FactoryError("gw todo done is the person's word that they did their to-do: it requires a person at the terminal, outside a play stage.");
  }
  const play = loadPlay(f, ref);
  assertNotRetired(play, "record a to-do");
  const run = inspectRun(f, play);
  if (run.state === "live") throw new FactoryError(`${refString(ref)} has a live run (${run.reason}); record the to-do once it stops: gw wait ${refString(ref)}.`);
  // "--value --no-value" is a value left out, not one that reads like a flag.
  if (/^--(?:value|no-value|not-a-secret|json)\b/.test(opts.value?.trim() ?? "")) throw new FactoryError(`--value has no value: "${opts.value!.trim()}" is a flag. Give the value, or say there is none with --no-value. Nothing was recorded.`);
  if (opts.value != null && opts.noValue) throw new FactoryError("--value and --no-value say opposite things: give the value, or say there is none. Nothing was recorded.");
  const todo = loadSetup(f, ref) ? personTodos(f, ref).find((x) => x.key === key) : undefined;
  // Asked once, never taken in silence: a value nobody gave would be missing from the workflow without a word.
  const again = `gw todo done ${refString(ref)} ${key}`;
  // Closed with an answer already: the same command again is that answer, not a new question.
  const before = loadSetup(f, ref)?.external.find((x) => x.key === key);
  const answered = todo?.done && opts.value == null && !opts.noValue && !!before && (before.value !== null || !!before.noValue);
  if (todo && !answered && opts.value == null && !opts.noValue && bringsOf(todo) === "unsaid") {
    throw new FactoryError(`${key}: is there a value to give? It asks: "${oneLineOf(todo.what)}". Nothing was recorded. With the value: ${again} ${ANSWER}. If there is none, because you did it in Clay yourself: ${again} --no-value. ${SECRET_PLACE[0]!.toUpperCase()}${SECRET_PLACE.slice(1)}`);
  }
  if (todo && opts.value != null && bringsOf(todo) === "secret") {
    throw new FactoryError(`${key} asks for a secret, and gw keeps none: ${SECRET_PLACE}. Nothing was recorded. Once it is in Clay: ${again}`);
  }
  // It goes into setup.json and the play's history. A value may well be an address, so one yes keeps it.
  refuseSecrets(opts.value, "--value", opts.vouched);
  refuseAddresses(f, play, addressRule(f, play), [opts.value], { nothing: `${key} wasn't recorded`, again: `${again} --value "<the same value>"`, vouched: opts.vouched });
  return recordTodoDone(f, ref, key, { value: opts.value, by: opts.by ?? process.env.USER ?? "human", vouched: opts.vouched, noValue: opts.noValue || (answered && !!before.noValue) });
}

/** A short filter (`field:Tier=A`) as Clay takes it, once its field is there. */
function fullFilter(entityType: "people" | "companies", value: string, type: Prereqs["fields"][number]["dataType"], fieldId?: string): unknown {
  const dp = DATA_PATH[entityType];
  return {
    type: "GroupOp",
    combinationMode: "And",
    items: fieldConditions(type, value)!.map((c) => ({ type: "BinOp", key: fieldId, dataPath: [dp.path, "field", fieldId], ...c, entityType: dp.entity })),
  };
}

/** The filter the plan has for the audience of that name, as its create asks for it. Undefined when the plan has none, or its field isn't on record. */
export function plannedFilter(f: Factory, ref: PlayRef, name: string, entityType: string | undefined): unknown {
  const prereqs = loadPrereqs(playDir(f, ref));
  const a = prereqs?.audiences.find((x) => x.name === name && (!entityType || x.entityType === entityType));
  if (!prereqs || !a) return undefined;
  const short = fieldFilter(a.filter);
  if (!short) return a.filter;
  const type = prereqs.fields.find((x) => x.entityType === a.entityType && x.name === short.field)?.dataType;
  const field = loadResources(f, loadClient(f, ref.client)).filter((r) => r.kind === "field" && !r.pending && !r.retiredAt && r.name === short.field && r.entityType === a.entityType);
  return type && field.length === 1 ? fullFilter(a.entityType, short.value, type, field[0]!.id) : undefined;
}

const DATA_PATH: Record<"people" | "companies", { path: string; entity: string }> = {
  people: { path: "contact_entity_field_values", entity: "CONTACT" },
  companies: { path: "account_entity_field_values", entity: "ACCOUNT" },
};

const CUT_SAMPLE_SIZE = 10;
/** A relative date's boundary day can put one record in the DSL cut and not the saved one, or the reverse (ORCHID-444). */
const BOUNDARY_TOLERANCE = 1;

export interface DslAstCut {
  entityType: "people" | "companies";
  query: string;
  filter: Record<string, unknown>;
}

export interface CutProof {
  /** The AST filter's count: what the saved audience holds. */
  count: number;
  /** Says the tolerance was used, with both counts; null when the counts are equal. */
  tolerance: string | null;
}

/**
 * The canonical DSL cut and its savable AST twin must describe the same records: equal counts (at most one apart when
 * the cut is a relative date window, `today()` in the DSL and a `(Not)Within(Last|Next)` node in the AST), and every
 * sampled AST record ID matched by the DSL. An empty side leaves nothing to sample, so then the counts must be equal.
 * `fail` says what to fix and must throw.
 */
export function verifyDslAstCut(a: DslAstCut, call: (args: string[]) => unknown, fail: (why: string) => never): CutProof {
  const scope = ["--entity-type", a.entityType, "--filter", JSON.stringify(a.filter)];
  const count = (args: string[]) => {
    const n = (call(["audiences", "records", "search-count", ...args]) as { count?: unknown } | undefined)?.count;
    return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : fail("Clay did not return a valid count");
  };
  const dslCount = count(["--query", a.query]);
  const astCount = count(scope);
  const counts = "DSL count " + dslCount + ", AST count " + astCount;
  const apart = Math.abs(dslCount - astCount);
  // Documented Clay behaviour: the DSL's today() is midnight UTC, the AST's relative window rolls from the current time.
  const relative = /today\(\)/i.test(a.query) && /"(?:Not)?Within(?:Last|Next)"/.test(scope[3]!);
  if (apart > (relative ? BOUNDARY_TOLERANCE : 0) || (apart && (!dslCount || !astCount))) {
    fail("DSL count " + dslCount + " differs from AST count " + astCount + (relative ? " (the DSL's today() starts at midnight UTC and the AST's relative window at the current time, so records on the boundary day fall on one side only)" : ""));
  }
  if (!astCount) return { count: astCount, tolerance: null };

  const limit = Math.min(astCount, CUT_SAMPLE_SIZE);
  const sample = ClayRecordIds.safeParse(call(["audiences", "records", "search-ids", ...scope, "--limit", String(limit)]));
  const ids = sample.success ? sample.data.data : fail("Clay did not return a valid AST record ID sample");
  if (ids.length !== limit || new Set(ids).size !== limit) fail("Clay did not return a valid AST record ID sample");
  const [, , predicate] = AUDIENCE_COUNT_QUERY.exec(a.query) ?? [];
  const samplePredicate = "id in (" + ids.join(", ") + ")";
  const sampleQuery = "count from " + a.entityType + " where " + (predicate ? "(\n" + predicate + "\n) and " : "") + samplePredicate;
  if (count(["--query", sampleQuery]) !== ids.length) fail("the DSL does not match all sampled AST record IDs (" + counts + ")");
  return { count: astCount, tolerance: apart ? "1 record boundary tolerance: " + counts + ", and the DSL matches all " + ids.length + " sampled AST record IDs" : null };
}

function verifyAudienceCut(a: Prereqs["audiences"][number], call: (args: string[]) => unknown): string | null {
  if (!a.query) return null;
  return verifyDslAstCut({ entityType: a.entityType, query: a.query, filter: a.filter as Record<string, unknown> }, call, (why) => {
    throw new FactoryError("Gate A can't approve " + JSON.stringify(a.name) + ": " + why + ". Fix the DSL/AST pair in Plan, then approve again.");
  }).tolerance;
}

const FieldId = z.string().regex(/\S/);
const ListedFields = z.object({ data: z.array(z.object({ id: FieldId, name: z.string(), dataType: z.string().optional(), entityType: z.string().optional(), createdAt: z.unknown().optional() })) });
const CreatedField = z.object({ id: FieldId, name: z.string().optional(), dataType: z.string().optional(), entityType: z.string().optional() });

const CreatedAudience = z.object({ id: FieldId, name: z.string().optional(), entityType: z.string().optional() });

/** One thing an approval needs the person to take on, given by typing its word, or a reason when there is no word. */
export interface ApprovalStep {
  key: string;
  /** What it means for them, before they are asked. */
  lines: string[];
  ask: string;
  word: string | null;
  /** The reason gw writes itself, naming exactly what is accepted: typing accept gives it. */
  ready?: string;
  /** What to say of an email address in a reason of their own, where one is asked about before it is saved. */
  address?: (words: string) => string | null;
  /** What it adds to the approval. */
  gives: (typed: string) => Pick<GateDecision, "waiveGold" | "waiveFieldMap" | "waiveFieldBudget" | "updateAudiences" | "ackTodos" | "allowTables" | "acceptFailed" | "acceptUnverified" | "confirmed" | "ackLive" | "ackNoStandards">;
}

export class FieldBudgetError extends StepNeeded {}

/** A saved audience whose filter differs from the one the play's plan reviewed. */
interface AudienceChange {
  id: string;
  name: string;
  entityType: "people" | "companies";
  saved: unknown;
  reviewed: unknown;
  /** The saved filter is the same short filter as an older gw wrote it, with text for a value of another type. */
  textForm?: boolean;
}

/** Gate A shows something else than what the person said yes to: nothing was approved, and `why` says what changed, without the new list. */
export class ListChanged extends FactoryError {
  /** `command` approves the gate as it is now, where the refusal prints one. */
  constructor(readonly why: string, message: string, readonly command?: string) {
    super(message);
  }
}

/** A saved audience approving would change, as Clay holds it now, and the lines that show the change. */
export interface SavedAudienceChange extends AudienceChange {
  lines: string[];
  /** Of those lines, what says which live plays it starts or feeds, and what nobody could check about them. */
  reach: string[];
}

/** Other plays of the client that run on an audience: changing its filter changes theirs too. */
function otherPlaysUsing(f: Factory, ref: PlayRef, id: string): string[] {
  const made = loadResources(f, loadClient(f, ref.client)).find((r) => r.kind === "audience" && r.id === id)?.play;
  const using = playDirs(f, ref.client).filter((other) => {
    if (!existsSync(join(playDir(f, other), "setup.json"))) return false;
    const setup = loadSetup(f, other);
    return !!setup && [...Object.values(setup.audiences), ...setup.existingAudiences].includes(id);
  }).map(refString);
  return [...new Set([...(made ? [made] : []), ...using])].filter((p) => p !== refString(ref)).sort();
}

export interface AudienceConsent {
  /** `--update-audience`: the saved audiences the person lets this approval change to the reviewed filter. */
  updateAudiences?: string[];
  /** The new fields the gate's list showed for the plan's field-budget request. Approving accepts exactly those; a token typed with --waive-field-budget works as before. */
  shownFields?: readonly string[];
  /** Whether the person was shown this change as Clay holds it now. A filter someone edited since is never replaced on a yes to the old one. */
  wasShown?: (change: SavedAudienceChange) => boolean | "reach";
  /** Put these changes on the gate's list, and give the command that approves with them: a refusal shows both. */
  showInstead?: (changes: SavedAudienceChange[]) => { /** The review as it is now, which the refusal prints with the command. */ review: string[]; command: string };
  /** Only read what approving would change in saved audiences, for the gate to ask about. Nothing is written. */
  preview?: (changes: SavedAudienceChange[]) => void;
  /** Lines for the person approving: what a change replaces, and a tolerance the DSL/AST proof used. */
  report?: (line: string) => void;
}

export interface Setup {
  fieldBudgetWaiver: Approval["fieldBudgetWaiver"];
  tableConsent: Approval["tableConsent"];
  /**
   * Puts back every saved filter this setup replaced, for a caller that can't record the approval: the update and the
   * decision land together or neither does. Returns what a person must restore by hand, or null.
   */
  undoAudienceUpdates: () => string | null;
}

export function applySetup(
  f: Factory, ref: PlayRef, artifactHash: string, waiveFieldBudget?: string, allowTables: string[] = [], consent: AudienceConsent = {},
): Setup {
  const dir = playDir(f, ref);
  const planned = loadPrereqs(dir);
  if (!planned) throw new FactoryError("Gate A needs prereqs.json, even when no prerequisites are needed. Replan and approve again.");
  // A recipe the plan reuses is reviewed like a prereqs.json entry with its id (ORCHID-421): its DSL and AST come from
  // the recipe, so the planner never re-types them and the saved audience is held to the cut a person approved before.
  const fromRecipes = new Set(recipeReviewEntries(f, ref, planned, consent.report));
  const prereqs: Prereqs = fromRecipes.size ? { ...planned, audiences: [...planned.audiences, ...fromRecipes] } : planned;
  const play = loadPlay(f, ref);
  const client = loadClient(f, play.client);
  const o = { factory: f, client, stage: "gate_a" as const, play: ref, mode: f.config.clay };
  if (!consent.preview) carryOut(f, client);
  // A Clay call that did not succeed stops Gate A before anything is approved.
  const failed = (args: string[], r: { exitCode: number; stderr: string }): never => {
    let msg = r.stderr.trim();
    try {
      msg = (JSON.parse(msg.split("\n").at(-1)!) as { error: { message: string } }).error.message;
    } catch {}
    const failure = isClayUnavailableExit(r.exitCode) ? ClayUnavailableError : FactoryError;
    throw new failure(`Gate A setup failed on \`clay ${args.slice(0, 3).join(" ")}\` (exit ${r.exitCode}): ${msg}. Nothing was approved; fix it and approve again (existing items are reused).`);
  };
  const call = (args: string[]) => {
    const r = clayx(args, o);
    if (r.exitCode !== 0) failed(args, r);
    return r.json;
  };

  // Read-only checks first: nothing below the "Writes" marker runs until every one of these has passed, so a
  // refused approval leaves Clay as it found it.
  const ids = new Map<string, string>();
  const idOwners = new Map<string, string>();
  const register = (key: string, id: string) => {
    if (idOwners.has(id) && idOwners.get(id) !== key) throw new FactoryError(`Clay returned field id ${id} for both ${idOwners.get(id)} and ${key}; Gate A is not approved.`);
    ids.set(key, id);
    idOwners.set(id, key);
  };
  const wanted = new Map(prereqs.fields.map((f) => [fieldKey(f.entityType, f.name), f]));
  const shared = sharedFilterErrors(planned, refString(ref));
  if (shared.length) throw new FactoryError(`${[...new Set(shared)].join(" ")} Reject and replan. No prerequisites were created.`);
  const mistyped = fieldFilterErrors(planned);
  if (mistyped.length) throw new FactoryError(`${mistyped.join(" ")} Reject and replan. No prerequisites were created.`);
  /** A name isn't enough to use something that a person said isn't the play's: the play would write into it, or change it. */
  const refuseTheirs = (kind: "field" | "audience", row: { id: string; name: string; createdAt?: unknown }) => {
    const why = saidOfNamed(f, client, ref, kind, row);
    if (why) throw new FactoryError(`${why}. So Gate A doesn't use it for the ${kind} of that name in the plan. No prerequisites were created. Have Plan use another name: gw reject ${refString(ref)} --gate A --to plan --comment "give the ${kind} another name"`);
  };
  const symbolicFilter = (a: Prereqs["audiences"][number]) => fieldFilter(a.filter);
  /** The filter Clay gets. `asText` is how a short filter was written before ORCHID-747, whatever the field's type. */
  const filterFor = (a: Prereqs["audiences"][number], fieldId?: string, asText = false): unknown => {
    const symbolic = symbolicFilter(a);
    return symbolic ? fullFilter(a.entityType, symbolic.value, asText ? "text" : wanted.get(fieldKey(a.entityType, symbolic.field))!.dataType, fieldId) : a.filter;
  };

  // Audiences: every DSL/AST pair is proved, and a saved audience this play reuses (by its "id", or by name) is
  // compared with the reviewed filter, before anything is created. A symbolic filter is built from its field's id, so
  // it is compared once the fields are known.
  const saved = new Map<string, string>();
  const symbolicReuse: Array<{ a: Prereqs["audiences"][number]; id: string }> = [];
  const reused: AudienceChange[] = [];
  const reuse = (a: Prereqs["audiences"][number], id: string, live: unknown, reviewed: unknown, textForm = false) => {
    if (!live || typeof live !== "object") throw new FactoryError(`Gate A can't reuse ${JSON.stringify(a.name)}: Clay returned no filter for audience ${id}. No prerequisites were created.`);
    if (reused.some((r) => r.id === id && !sameFilter(r.reviewed, reviewed))) throw new FactoryError(`prereqs.json: two entries give audience ${id} different filters; it has one. No prerequisites were created.`);
    if (!reused.some((r) => r.id === id)) reused.push({ id, name: a.name, entityType: a.entityType, saved: live, reviewed, textForm });
    saved.set(a.entityType + ":" + a.name, id);
  };
  for (const entityType of ["people", "companies"] as const) {
    const wantedAudiences = prereqs.audiences.filter((a) => a.entityType === entityType);
    if (!wantedAudiences.length) continue;
    const existing = allPages<{ id: string; name: string }>((cursor) => call(["audiences", "list", "--entity-type", entityType, ...cursor]));
    if (!existing) throw new FactoryError(`Cannot list every ${entityType} audience; no prerequisites were created.`);
    for (const a of wantedAudiences) {
      const tolerance = verifyAudienceCut(a, call);
      if (tolerance) {
        consent.report?.(`${JSON.stringify(a.name)}: ${tolerance}`);
        if (!consent.preview) appendEvent(f, ref, "note", { boundaryTolerance: { audience: a.name, detail: tolerance } }, "gate_a");
      }
      const symbolic = symbolicFilter(a);
      if (symbolic && !wanted.has(fieldKey(entityType, symbolic.field))) {
        throw new FactoryError(`prereqs.json: audience "${a.name}" filters on field "${symbolic.field}", which isn't one of this play's fields. No prerequisites were created.`);
      }
      const match = a.id ? { id: a.id } : existing.find((candidate) => candidate.name === a.name);
      if (!match) continue;
      // One the plan names by its id was chosen for what it is, and is reviewed as such.
      if (!a.id) refuseTheirs("audience", { createdAt: undefined, ...match, name: a.name });
      if (symbolic) {
        symbolicReuse.push({ a, id: match.id });
        continue;
      }
      const result = call(["audiences", "get", match.id]) as { name?: unknown; entityType?: unknown; filter?: unknown } | undefined;
      // Clay may have renamed a recipe's audience since: the id and the filter are the recipe, not the name.
      if (a.id && ((result?.name !== a.name && !fromRecipes.has(a)) || result?.entityType !== entityType)) {
        throw new FactoryError(`prereqs.json: audience ${a.id} is ${JSON.stringify(result?.name)} (${String(result?.entityType)}) in Clay, not ${JSON.stringify(a.name)} (${entityType}). No prerequisites were created.`);
      }
      reuse(a, match.id, result?.filter, a.filter);
    }
  }

  for (const fld of prereqs.fields) {
    const pending = pendingResource(f, client, "field", fld.name, refString(ref));
    if (!pending || pending.entityType !== fld.entityType) continue;
    const read = consent.preview ? lookAtPending(o, pending) : reconcilePending(o, pending);
    if (read.state === "refused") failed(["audiences", "fields", "list"], read.result);
    if (read.state === "ambiguous") throw new FactoryError(`Clay holds several fields named ${JSON.stringify(fld.name)} (${read.found.map(foundLine).join("; ")}) after an earlier create got no clear answer. No prerequisites were created. ${read.ask}.`);
    if (read.state === "unreadable") throw new FactoryError(`An earlier create of field ${JSON.stringify(fld.name)} failed and Clay can't settle it: ${read.reason}. No prerequisites were created.${read.ask ? ` ${read.ask}.` : ""}`);
  }

  for (const entityType of ["people", "companies"] as const) {
    if (!prereqs.fields.some((x) => x.entityType === entityType)) continue;
    const result = call(["audiences", "fields", "list", "--entity-type", entityType, "--include-system"]);
    const list = ListedFields.safeParse(result);
    if (!list.success) throw new FactoryError(`Cannot verify existing ${entityType} fields; no prerequisites were created.`);
    for (const row of list.data.data) {
      if (row.entityType && row.entityType !== entityType) continue;
      const key = fieldKey(entityType, row.name);
      const field = wanted.get(key);
      if (!field) continue;
      refuseTheirs("field", row);
      if (row.dataType !== field.dataType || (ids.has(key) && ids.get(key) !== row.id)) {
        throw new FactoryError(`Cannot reuse ${key}: expected a single ${field.dataType} field. No prerequisites were created.`);
      }
      register(key, row.id);
    }
  }

  const limit = f.config.maxNewFieldsPerPlay;
  const { fresh, total } = assessFieldBudget(prereqs.fields, new Set(ids.keys()), wanted.size ? loadResources(f, client) : [], refString(ref));
  let waiver: Approval["fieldBudgetWaiver"];
  // The budget counts what this play already created (an earlier attempt, or a replan) plus what it creates now,
  // so a retry after a failed approval still needs, and still records, the waiver.
  if (total.length > limit && !consent.preview) {
    const why = `Field budget ${total.length}/${limit} for ${refString(ref)}; fields: ${total.join(", ")}${fresh.length ? ` (new: ${fresh.join(", ")})` : ""}.`;
    if (!prereqs.fieldBudgetRequest) throw new FieldBudgetError(`${why} Reject and replan: reuse fields or include a fieldBudgetRequest in prereqs.json. No prerequisites were created.`);
    const token = sha256([refString(ref), client.clayWorkspaceId ?? "", artifactHash, JSON.stringify({ limit, total })]);
    const shown = waiveFieldBudget === undefined && total.every((x) => consent.shownFields?.includes(x));
    if (waiveFieldBudget !== token && !shown) {
      throw new FieldBudgetError(`${why} Request: ${prereqs.fieldBudgetRequest}. To waive this exact proposal, approve with --waive-field-budget ${token}. No prerequisites were created.`, {
        key: "field-budget",
        lines: [`This play would have ${total.length} new fields in Clay (${total.join(", ")}); the limit is ${limit} a play. The plan's reason: ${prereqs.fieldBudgetRequest}`],
        ask: `Type over limit to create ${total.length} fields`,
        word: "over limit",
        gives: () => ({ waiveFieldBudget: token }),
      });
    }
    waiver = { limit, newFields: total, playFields: total, token };
  } else if (waiveFieldBudget !== undefined) {
    throw new FieldBudgetError("No field budget waiver is needed for the current proposal; approve again without --waive-field-budget.");
  }

  for (const { a, id } of symbolicReuse) {
    const symbolic = symbolicFilter(a)!;
    const fieldId = ids.get(fieldKey(a.entityType, symbolic.field));
    // No field id means no filter to compare or update to.
    if (!fieldId) throw new FactoryError(`Gate A can't reuse ${JSON.stringify(a.name)}: it already exists, but this play hasn't created the field "${symbolic.field}" it filters on. Choose a new audience name in Plan. No prerequisites were created.`);
    const live = (call(["audiences", "get", id]) as { filter?: unknown } | undefined)?.filter;
    reuse(a, id, live, filterFor(a, fieldId), sameFilter(live, filterFor(a, fieldId, true)));
  }

  // A saved audience changes only when the person names it: show what would be replaced, and both sizes, first.
  const consented = new Set(consent.updateAudiences ?? []);
  const unnamed = [...consented].filter((id) => !reused.some((r) => r.id === id));
  if (unnamed.length) {
    throw new FactoryError(`--update-audience ${unnamed.join(", ")}: the plan of ${refString(ref)} names no saved audience with that id and a reviewed filter (prereqs.json "audiences", by "id" or by name). ${reused.length ? `It reuses: ${reused.map((r) => `${r.id} ${JSON.stringify(r.name)}`).join(", ")}.` : "It reuses none."} No prerequisites were created.`);
  }
  for (const r of reused) {
    if (consented.has(r.id) && sameFilter(r.saved, r.reviewed)) consent.report?.(`audience ${JSON.stringify(r.name)} (${r.id}) already has the reviewed filter; nothing to update`);
  }
  const withLines = (c: AudienceChange) => {
    const size = (scope: string[]) => {
      const n = (call(["audiences", "records", "search-count", "--entity-type", c.entityType, ...scope]) as { count?: unknown } | undefined)?.count;
      if (typeof n !== "number") throw new FactoryError(`Gate A can't count audience ${c.id} (${c.name}), so it can't show what the change does. No prerequisites were created.`);
      return n;
    };
    // Clay may not count text against a field of another type. The change only corrects that, so the count isn't needed to judge it.
    const uncounted = c.textForm && clayx(["audiences", "records", "search-count", "--entity-type", c.entityType, "--audience-id", c.id], o).exitCode !== 0;
    const savedCount = uncounted ? null : size(["--audience-id", c.id]);
    const reviewedCount = size(["--filter", JSON.stringify(c.reviewed)]);
    const others = otherPlaysUsing(f, ref, c.id);
    const reach = audienceReach(f, ref.client, "Gate A", ["audiences", "update", c.id, "--filter", JSON.stringify(c.reviewed)]).lines.map(visible);
    const lines = [
      `audience ${JSON.stringify(c.name)} (${c.id}, ${c.entityType}): saved ${savedCount === null ? "(can't be counted)" : savedCount.toLocaleString("en-US")} → reviewed ${reviewedCount.toLocaleString("en-US")} records`,
      ...(c.textForm ? ["  the same cut, which an older Greenware saved with its value as text: the reviewed filter gives it in the field's own type"] : []),
      ...filterDiff(c.saved, c.reviewed),
      ...(others.length ? [`  also used by ${others.join(", ")}: the change reaches ${others.length === 1 ? "it" : "them"} too`] : []),
      ...reach.map((l) => `  ${l}`),
    ].map(visible);
    return { ...c, savedCount, reviewedCount, lines, reach };
  };
  const changes = reused.filter((r) => !sameFilter(r.saved, r.reviewed)).map(withLines);
  if (consent.preview) {
    consent.preview(changes);
    return { fieldBudgetWaiver: undefined, tableConsent: undefined, undoAudienceUpdates: () => null };
  }
  /** The refusal to change a saved audience the person hasn't said yes to as it is now: `why`, the change as it is now, and the command that agrees to it. */
  const ask = (why: string, now: SavedAudienceChange[]) => {
    const instead = consent.showInstead?.(now);
    const command = instead?.command;
    // A short place shows the reason alone, so it leaves out the words that lead in to the change.
    return new ListChanged(why.replace(/ [^.]*:$/, ""), `${why}\n${now.flatMap((c) => c.lines).join("\n")}${instead ? `\n${instead.review.join("\n")}` : ""}\nTo apply the reviewed filter, ${command ? `this approves with it: ${command}\n` : `approve again with ${now.map((c) => `--update-audience ${c.id}`).join(" ")}. `}Or reject Gate A to change the plan (a new audience name leaves any signal pinned to this id watching the old cut).`, command);
  };
  const reachMoved = (c: AudienceChange) => `The live plays that the saved audience ${visible(JSON.stringify(c.name))} (${c.id}) starts or feeds changed after you were shown them, so its filter wasn't replaced and nothing was approved. This is the change now:`;
  const movedSince = (c: AudienceChange) => `Someone changed the saved audience ${visible(JSON.stringify(c.name))} (${c.id}) in Clay after you were shown it, so its filter wasn't replaced and nothing was approved. This is the change now:`;
  if (changes.some((c) => !consented.has(c.id))) throw ask("Gate A won't change a saved audience without your consent. No prerequisites were created. The saved filter differs from the reviewed AST:", changes);
  const moved = changes.find((c) => consent.wasShown && consent.wasShown(c) !== true);
  if (moved) throw ask(consent.wasShown!(moved) === "reach" ? reachMoved(moved) : movedSince(moved), changes);

  // Existing tables.
  const uses = prereqs.existingTables;
  const tableErrors = tablePlanErrors(dir, uses);
  if (tableErrors.length) throw new FactoryError(tableErrors.join("; "));
  if (allowTables.length !== uses.length || !uses.every((u) => allowTables.includes(u))) {
    throw new FactoryError(uses.length ? "Gate A needs explicit consent to exactly these existing tables: " + uses.map((u) => "--allow-table " + u).join(" ") : "prereqs.json declares no existing tables; omit --allow-table.");
  }
  let tableConsent: Approval["tableConsent"];
  if (uses.length) {
    if (!client.clayWorkspaceId) throw new FactoryError("Gate A: pin the client's Clay workspace before approving existing tables.");
    for (const id of new Set(uses.map((use) => use.split(":")[1]!))) {
      const table = call(["tables", "get", id]) as { id?: string; type?: string; workspace?: { id?: string } } | undefined;
      if (table?.id !== id || table.workspace?.id !== client.clayWorkspaceId) throw new FactoryError("Gate A could not confirm existing table " + id + " in the client's workspace. Nothing was approved.");
      if (uses.includes("destination:" + id) && table.type !== "regular") throw new FactoryError("Gate A: manual import needs an existing regular table; " + id + " is not one.");
    }
    tableConsent = { play: refString(ref), mode: f.config.clay, workspaceId: client.clayWorkspaceId, uses };
  }

  // Records: confirm each named record exists.
  const records: Record<string, number> = {};
  for (const r of prereqs.records) {
    const got = (call(["audiences", "records", "get", "--entity-type", r.entityType, "--ids", String(r.recordId)]) as { data?: Array<{ recordId: number }> }).data ?? [];
    if (!got.some((x) => x.recordId === r.recordId)) throw new FactoryError(`prereqs.json: record ${r.key} (${r.entityType} ${r.recordId}) doesn't exist in this workspace. No prerequisites were created.`);
    records[r.key] = r.recordId;
  }

  const before = loadSetup(f, ref);
  // A signal this play already has in Clay, which the plan now describes differently: the person settles it first, so
  // nothing listens to one nobody approved and nothing is created twice.
  const existingAudiences = planExistingAudienceIds(existsSync(join(dir, "plan.md")) ? readFileSync(join(dir, "plan.md"), "utf8") : "");
  const notCreated = new Set<string>();
  for (const s of prereqs.signals) {
    const watched = { audiences: Object.fromEntries(saved), existingAudiences };
    const { state } = signalNow(f, ref, s, watched);
    if (state !== "same" && state !== "kept") notCreated.add(s.key);
    const stop = unsettledSignal(f, ref, s, watched, call, (args) => clayx(args, o));
    if (stop) throw new FactoryError(`Gate A: ${stop} Nothing was approved or created.`);
    if (state === "changed" || state === "unknown") forgetSignalClaim(f, ref, s.key);
  }

  // Read before the new setup.json replaces what the last one knew.
  const oldSignals = stillLeft(leftoverSignals(f, ref, prereqs.signals), call, (args) => clayx(args, o)).flatMap((x) => (x.id ? [{ key: x.key, id: x.id }] : []));

  for (const line of changes.flatMap((c) => c.lines)) consent.report?.(line);

  // Writes. A failure here leaves what was already created in the client's Clay, so name it; a replaced filter is put back.
  const updated: typeof changes = [];
  const updateFilter = (id: string, filter: unknown) => {
    const json = JSON.stringify(filter);
    const args = ["audiences", "update", id, "--filter", json];
    return { args, result: clayx(args, { ...o, consentedAudienceUpdate: { id, filter: json } }) };
  };
  const readFilter = (id: string) => {
    const r = clayx(["audiences", "get", id], o);
    return r.exitCode === 0 ? (r.json as { filter?: unknown } | undefined)?.filter : undefined;
  };
  /** A filter in a message or the play's history: itself, or the file on this machine that has it when it lists opt-outs. */
  const leavesOut = (id: string) => prereqs.audiences.some((a) => a.id === id && a.role === "suppression");
  const filterSaid = (filter: unknown, out = false): string => {
    const kept = keepFilter(f.root, filter, out);
    return kept.hash ? `the filter in ${keptAt(f.root, kept.hash)}` : JSON.stringify(filter);
  };
  const undoAudienceUpdates = (): string | null => {
    const stuck = updated.splice(0).filter((c) => {
      // An update that failed may still have landed, and one Clay refused changed nothing: read before writing back.
      let live = readFilter(c.id);
      if (live === undefined || canonical(live) !== canonical(c.saved)) {
        updateFilter(c.id, c.saved);
        live = readFilter(c.id);
      }
      const restored = live !== undefined && sameFilter(live, c.saved);
      appendEvent(f, ref, "note", { audienceUpdateUndone: { id: c.id, restored } }, "gate_a");
      return !restored;
    });
    if (!stuck.length) return null;
    return stuck.map((c) => `Audience ${c.id} (${JSON.stringify(c.name)}) may still hold the reviewed filter although Gate A is not approved: restore it in Clay to ${filterSaid(c.saved, leavesOut(c.id))}, or approve Gate A again to finish the change.`).join(" ");
  };
  const created: string[] = [];
  const fields: Record<string, string> = {};
  const audiences: Record<string, string> = {};
  const audienceCounts: Record<string, number | null> = {};
  const audienceFilters: Record<string, unknown> = {};
  const audienceFilterHashes: Record<string, string> = {};
  const audienceKey = (a: Prereqs["audiences"][number]) =>
    prereqs.audiences.some((other) => other.entityType !== a.entityType && other.name === a.name) ? fieldKey(a.entityType, a.name) : a.name;
  try {
    for (const [key, fld] of wanted) {
      if (!ids.has(key)) {
        const result = call(["audiences", "fields", "create", "--entity-type", fld.entityType, "--name", fld.name, "--data-type", fld.dataType]);
        const created_ = CreatedField.safeParse(result);
        if (!created_.success) throw new FactoryError(`Clay returned an invalid field for ${key}; Gate A is not approved.`);
        const { id, name, entityType, dataType } = created_.data;
        created.push(`field ${key} (${id})`);
        if ((name !== undefined && name !== fld.name) || (entityType !== undefined && entityType !== fld.entityType) || (dataType !== undefined && dataType !== fld.dataType)) {
          throw new FactoryError(`Clay's created field did not match ${key} (${fld.dataType}); Gate A is not approved.`);
        }
        register(key, id);
      }
      const other = fld.entityType === "people" ? "companies" : "people";
      fields[wanted.has(fieldKey(other, fld.name)) ? key : fld.name] = ids.get(key)!;
    }

    // Audiences: reuse by exact name (checked above), otherwise save.
    for (const a of prereqs.audiences) {
      const savedKey = a.entityType + ":" + a.name;
      if (!saved.has(savedKey)) {
        const symbolic = symbolicFilter(a);
        const filter = filterFor(a, symbolic ? ids.get(fieldKey(a.entityType, symbolic.field)) : undefined);
        const made = CreatedAudience.safeParse(call(["audiences", "create", "--entity-type", a.entityType, "--name", a.name, "--description", a.description, "--filter", JSON.stringify(filter)]));
        if (!made.success) throw new FactoryError(`Clay returned an invalid audience for ${JSON.stringify(a.name)}; Gate A is not approved. The create may have gone through: approve again to reuse it by name, or look for it in Clay.`);
        if ((made.data.name !== undefined && made.data.name !== a.name) || (made.data.entityType !== undefined && made.data.entityType !== a.entityType)) {
          throw new FactoryError(`Clay's created audience did not match ${JSON.stringify(a.name)} (${a.entityType}); Gate A is not approved.`);
        }
        const id = made.data.id;
        created.push(`audience ${JSON.stringify(a.name)} (${id})`);
        saved.set(savedKey, id);
      }
      audiences[audienceKey(a)] = saved.get(savedKey)!;
    }

    // Consented updates come after every create, so the least can fail once a saved filter has changed.
    for (const c of changes) {
      // Read once more right before the write: a colleague's edit made since is theirs, and the person hasn't seen it.
      const fresh = readFilter(c.id);
      if (!fresh || typeof fresh !== "object") throw new FactoryError(`Clay didn't show the saved filter of audience ${JSON.stringify(c.name)} (${c.id}) right before it was to be replaced, so it was left as it is and nothing was approved. Approve again in a moment.`);
      if (sameFilter(fresh, c.reviewed)) continue; // someone already made the same change
      if (canonical(fresh) !== canonical(c.saved)) throw ask(movedSince(c), changes.map((x) => (x.id === c.id ? withLines({ ...x, saved: fresh }) : x)));
      // Written ahead, so the replaced filter is on record even if gw is stopped mid-approval.
      const [from, to] = [keepFilter(f.root, c.saved, leavesOut(c.id)), keepFilter(f.root, c.reviewed, leavesOut(c.id))];
      appendEvent(f, ref, "note", { audienceUpdate: { id: c.id, name: c.name, from: from.shown, to: to.shown, ...(from.hash ? { fromHash: from.hash } : {}), ...(to.hash ? { toHash: to.hash } : {}), savedCount: c.savedCount, reviewedCount: c.reviewedCount } }, "gate_a");
      updated.push(c);
      const { args, result } = updateFilter(c.id, c.reviewed);
      if (result.exitCode !== 0) failed(args, result);
      const live = readFilter(c.id);
      if (live === undefined || !sameFilter(live, c.reviewed)) throw new FactoryError(`Clay did not confirm the reviewed filter on audience ${c.id} (${c.name}): it reads ${filterSaid(live ?? null, leavesOut(c.id))}. Gate A is not approved.`);
    }

    // The real size of each audience, next to what Plan expected (counts are free reads).
    for (const a of prereqs.audiences) {
      const id = audiences[audienceKey(a)];
      if (!id) continue;
      const savedAudience = call(["audiences", "get", id]) as { filter?: unknown } | undefined;
      if (!savedAudience?.filter || typeof savedAudience.filter !== "object") throw new FactoryError(`Clay returned no filter for audience ${id} (${a.name}); Gate A is not approved.`);
      const kept = keepFilter(f.root, savedAudience.filter, a.role === "suppression");
      audienceFilters[audienceKey(a)] = kept.shown;
      if (kept.hash) audienceFilterHashes[audienceKey(a)] = kept.hash;
      const r = clayx(["audiences", "records", "search-count", "--entity-type", a.entityType, "--audience-id", id], o);
      const n = (r.json as { count?: unknown } | undefined)?.count;
      audienceCounts[audienceKey(a)] = r.exitCode === 0 && typeof n === "number" ? n : null;
    }

    const raw = rawPrereqs(dir);
    const open = openTodos(raw);
    const due = (x: Prereqs["external"][number]) => dueBy(open.find((o) => o.key === x.key) ?? { ...x, required: true }, raw).neededBy;
    // What a person recorded stays recorded while the plan asks the same: they supply a value once. What the engine
    // recorded is read in Clay again instead: a connection, or through its claim a signal it created.
    const now = asksNow(f, ref);
    const keep = (x: Asked): Recorded | undefined => {
      const b = before?.external.find((r) => r.key === x.key && r.status === "done" && r.doneBy && r.doneBy !== CHECKED_BY);
      if (!b || notCreated.has(x.key) || standing(b, x, now(x)) !== "same") return undefined;
      return b.doneBy === ENGINE_SIGNAL_BY && readSignalClaim(f, ref, x.key)?.triggerId ? undefined : b;
    };
    const setup = SetupRecord.parse({
      play: refString(ref),
      appliedAt: nowIso(),
      mode: f.config.clay,
      workspaceId: client.clayWorkspaceId ?? null,
      fields,
      audiences,
      audienceFilters,
      ...(Object.keys(audienceFilterHashes).length ? { audienceFilterHashes } : {}),
      existingAudiences,
      audienceCounts,
      records,
      external: prereqs.external.map((x) => {
        const kept = keep(x);
        const signal = prereqs.signals.find((s) => s.key === x.key);
        const { kept: was, ...record } = kept ?? { kept: undefined };
        const mine = signal && keptForPlan(was, signal, { audiences, existingAudiences });
        return kept ? { ...(record as Recorded), what: x.what, neededBy: due(x), ...(mine ? { kept: mine } : {}) } : { key: x.key, what: x.what, neededBy: due(x), status: "pending" as const, value: null };
      }),
      ...(oldSignals.length ? { oldSignals } : {}),
    });
    writeSignedRecord(f, join(dir, "setup.json"), "setup.json", setup as unknown as Record<string, unknown>);
    appendEvent(f, ref, "note", { setup: { fields: Object.keys(fields).length, audiences: Object.keys(audiences).length, records: Object.keys(records).length, external: setup.external.length } }, "gate_a");
  } catch (e) {
    const stuck = undoAudienceUpdates();
    if (!created.length && !stuck) throw e;
    const why = e instanceof Error ? e.message : String(e);
    if (created.length) appendEvent(f, ref, "note", { setupPartial: { created, error: reasonOnRecord(why) } }, "gate_a");
    const left = created.length ? ` Already created in Clay before it failed (nothing is approved; the next approval reuses them): ${created.join("; ")}.` : "";
    const whole = `${why}${left}${stuck ? ` ${stuck}` : ""}`;
    if (e instanceof ListChanged) throw new ListChanged(e.why, whole, e.command);
    throw new (e instanceof ClayUnavailableError ? ClayUnavailableError : FactoryError)(whole);
  }
  return { fieldBudgetWaiver: waiver, tableConsent, undoAudienceUpdates };
}
