import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../clay/clayx.ts";
import { auditProblem, auditProblemLine } from "./audited.ts";
import { type Factory, loadClient } from "./factory.ts";
import { gateReplan } from "./gate-replan.ts";
import { sha256, writeAtomic } from "./fsutil.ts";
import { firstRuns, nothingBefore } from "./first-run.ts";
import { loadApproval } from "./gates.ts";
import { CONNECTIONS, holdsEveryRow, neededForGoLive, oneLineOf, openTodos, rawPrereqs } from "./open-settings.ts";
import { appendEvent, loadPlay, playDir, type PlayRef, readEvents, refString, savePlay } from "./play.ts";
import type { PlayState } from "./schemas.ts";
import { pipelineFor } from "./pipeline.ts";
import { doneWithoutValue, draftLacks, givenValues, loadPrereqs, loadSetup, type MissingValue, missingValues, missingWords, notNeededWhen, type PersonTodo, personTodos, rebuildCommand, recordTodoDone, uncheckedValues, uncheckedWords } from "./setup.ts";
import { noteDraftValues } from "./draft-values.ts";
import { readDraftFreeze } from "./freeze.ts";
import { recordAgain, recordProblem, snapshotOf } from "./snapshot.ts";
import { ANSWER, appName, type Brings, bringsOf, readProvesIt, SECRET_PLACE, UNSAID } from "./todo-values.ts";

/**
 * What a play still needs from a person after Gate A (ORCHID-739). Nothing between the gates stops on these, so
 * nothing else would mention them: Gate B lists every open one first, and gw show, the board, ops.md and the README go
 * on listing them after the play is published, until each is recorded done.
 *
 * Each also holds the publish, until it's recorded or the person approves Gate B with --ack-todo <key>. Only the plan's
 * data says one can wait (`neededBy` `after_launch`, `required` false), never its words or its key.
 *
 * Greenware records one done itself only when all it asks is what Clay showed: that a connection exists. Whatever else
 * it says is the person's to confirm, with what Clay showed beside it.
 */

export interface OwedTodo {
  key: string;
  what: string;
  /** What won't work until it's done. */
  without: string;
  /** Nothing publishes until it's done, or named in --ack-todo. */
  holds: boolean;
  /** The plan leaves it for after go-live. */
  afterGoLive: boolean;
  /** The workflow needs this value, so publishing without it isn't offered. */
  needsValue: boolean;
  /** What it brings back, as the plan declares it; `unsaid` for an older plan that doesn't. */
  brings: Brings;
  /** The last thing Clay said about it, in a sentence. */
  check?: string;
  /** The person published without it. */
  acknowledged: boolean;
  /** Records it done, or with `isNewPlay` starts the play that puts a recorded value into the live workflow. */
  command: string;
  isNewPlay?: true;
  /** For one of those: says that the live workflow doesn't need the value. */
  notNeeded?: string;
  /** When that is so, in words. */
  notNeededWhen?: string;
}

/** Who setup.json says recorded a to-do that Clay answered. */
export const CHECKED_BY = "greenware (read in Clay)";

const clause = (s: string) => oneLineOf(s).replace(/[.\s]+$/, "");
const appPattern = (app: string) => new RegExp(`\\b${appName(app)}\\b`, "i");

/** The app a to-do asks to connect: declared, or the one app its words name after "connect". */
function appOf(x: PersonTodo): string | null {
  if (x.connection) return x.connection;
  const asked = /\b(?:re)?connect(?:ing|ion)?\b(.*)/i.exec(x.what)?.[1];
  if (asked === undefined || /\bconfirm\b/i.test(x.what)) return null;
  const named = CONNECTIONS.filter((app) => appPattern(app).test(asked));
  return named.length === 1 ? named[0]! : null;
}

const LOADS = /\b(?:load|import|upload|sync|fill|add|put|enrol|enroll|save)\b[^.;]*\b(?:lists?|segments?|audiences?|records|people|contacts|companies|accounts|customers|leads|champions)\b/i;

/** Every open to-do does, unless the plan's data says it can wait. What the workflow needs to run can't. */
const holdsPublish = (x: PersonTodo): boolean => x.required && (x.neededBy !== "after_launch" || !!neededForGoLive(x));

/**
 * What a to-do that itself starts the workflow says: it turns the workflow, its trigger or its schedule on, or sets the
 * start date. One that only names a trigger or a schedule ("check the trigger's filter", "schedule a call") starts
 * nothing, so when the first run comes is no answer to what happens without it.
 */
const ITS_OWN = "(?:(?:the|this|its|our|your) )?(?:(?:weekly|daily|hourly|monthly|scheduled|audience|clay) )*(?:workflow|play|trigger|schedule)s?";
const ITS_START = "(?:(?:the|this|its|our|your) )?(?:(?:workflow|play|trigger|schedule)(?:'s)? )?start date";
const TURNS_ON = new RegExp(`\\b(?:turn|switch)(?:s|es|ed|ing)? (?:on ${ITS_OWN}|${ITS_OWN} on|it on)\\b(?! (?:in|at) (?!clay\\b))|\\b(?:enable|activate|unpause|resume) ${ITS_OWN}\\b(?! (?:in|at) (?!clay\\b))|\\b(?:set|change|move|pick|choose|decide|bring forward) ${ITS_START}\\b`, "i");

/** `before`: the date before which no run starts, by the trigger's own settings. */
function withoutText(x: PersonTodo, planned: string | undefined, everyRow: string | null, before: () => string | null): string {
  if (planned) return clause(planned);
  if (everyRow && clause(everyRow) !== clause(x.what)) return clause(everyRow);
  if (x.setting) return x.required ? `every row that needs ${x.setting.name} is held` : `the workflow runs without ${x.setting.name}`;
  const app = appOf(x);
  if (app) return `no step that uses ${app} works`;
  if (/(^|[._-])resume$/.test(x.key)) return "nothing is watched, so the workflow never starts";
  if (/(^|[._-])webhook$/.test(x.key)) return "nothing reaches the workflow, so it never starts";
  if (x.neededBy === "verify") return "what it would prove stays unproven";
  if (LOADS.test(x.what)) return "whatever depends on those records has nothing to work on";
  const off = TURNS_ON.test(oneLineOf(x.what)) ? before() : null;
  return off ? `nothing runs before ${off}, by the start date in its trigger's settings` : "the plan doesn't say what depends on it";
}

/** What a check was about: a replan can keep the key and ask for something else. */
const checked = (x: Pick<PersonTodo, "key" | "what" | "connection">) => sha256([x.key, oneLineOf(x.what), x.connection ?? ""]).slice(0, 16);

/** What the last read in Clay said about each to-do it couldn't record done, while the plan still asks the same. */
function lastChecks(f: Factory, play: PlayRef): Map<string, string> {
  const now = new Map(personTodos(f, play).map((x) => [x.key, checked(x)]));
  const out = new Map<string, string>();
  for (const e of readEvents(f, play)) {
    const checks = e.type === "note" ? (e.data as { todoChecks?: unknown }).todoChecks : undefined;
    if (Array.isArray(checks)) for (const c of checks as { key?: unknown; said?: unknown; about?: unknown }[]) if (typeof c.key === "string" && typeof c.said === "string" && c.about === now.get(c.key)) out.set(c.key, c.said);
  }
  return out;
}

/** The values the live workflow of a published play isn't shown to hold, by to-do. */
export function notLiveYet(f: Factory, play: PlayRef): Map<string, MissingValue> {
  if (!existsSync(join(playDir(f, play), "published.json"))) return new Map();
  return new Map(missingValues(f, play).filter((x) => x.how !== "unread").map((x) => [x.key, x]));
}

/** What a published play's live workflow lacks of the values a person gave, or that nobody knows it: for gw recheck and the inbox. */
export function liveValuesNeed(f: Factory, play: PlayState): { summary: string; problem: string; command: string; unknown?: true } | null {
  if (play.status !== "done" || play.deliverable !== "workflow") return null;
  // It is live, and a value the person gave isn't in it: only a new play puts it there.
  const late = [...notLiveYet(f, play).values()];
  const command = late.length ? owedTodos(f, play).find((x) => x.isNewPlay)?.command : undefined;
  if (command) return { summary: "live without a value you gave", problem: missingWords(late, "live workflow").join(". Also, "), command };
  const unchecked = uncheckedWords(f, play);
  if (!unchecked) return null;
  return uncheckedValues(f, play)[0]!.why ? { summary: "can't tell whether it holds a value you gave", problem: unchecked, command: `gw show ${refString(play)}`, unknown: true } : { summary: "not checked yet", problem: unchecked, command: `gw check ${play.client}`, unknown: true };
}

/**
 * Look for the values a person gave in the draft, in Clay, where no read has yet: a play an older gw built, or a value
 * recorded since. Returns why it couldn't be read, or null. `keep` runs what records the values that were found.
 */
export function readDraftValues(f: Factory, play: PlayState, stage: "human" | "publish", keep = (note: () => void) => note()): string | null {
  const snap = snapshotOf(f, play);
  if (play.deliverable !== "workflow" || !snap || !missingValues(f, play).length) return null;
  const draft = readDraftFreeze(f, play, snap.workflowId, stage);
  if (typeof draft === "string") return draft;
  keep(() => noteDraftValues(f, play, snap.snapshotId, draft.graph, givenValues(f, play), Object.values(draft.rawTriggers)));
  return null;
}

/** Every to-do still open, the ones that hold the publish first. `x.engine` ones are Greenware's own. */
export function owedTodos(f: Factory, play: PlayRef): OwedTodo[] {
  const late = notLiveYet(f, play);
  const todos = personTodos(f, play).filter((x) => (!x.done || late.has(x.key)) && !x.engine);
  if (!todos.length) return [];
  const planned = new Map(openTodos(rawPrereqs(playDir(f, play))).map((x) => [x.key, x]));
  const checks = lastChecks(f, play);
  // An approval of an earlier draft acknowledged that one: at Gate B or before it, nothing is acknowledged yet.
  const { stage, deliverable } = loadPlay(f, play);
  const order = pipelineFor(deliverable).map((s) => s.id);
  const gateB = order.indexOf(stage) > order.indexOf("gate_b") ? loadApproval(f, play, "B") : null;
  const acked = new Set(gateB?.decision === "approved" ? gateB.acknowledgedTodos ?? [] : []);
  const before = () => nothingBefore(firstRuns(f, play) ?? []);
  const owed = todos.map((x): OwedTodo => {
    const plan = planned.get(x.key);
    const everyRow = plan ? holdsEveryRow(plan) : null;
    const recorded = late.get(x.key);
    const app = appOf(x);
    const connected = !!app && checks.get(x.key) === hasConnection(app);
    if (recorded) {
      return {
        key: x.key, what: clause(x.what), holds: false, afterGoLive: false, needsValue: false, acknowledged: false, brings: bringsOf(x),
        without: recorded.how === "late" ? `the live workflow doesn't have the value: it was recorded on ${recorded.at.slice(0, 10)}, after the draft it was published from was built` : missingWords([recorded], "live workflow")[0]!,
        command: `gw idea ${play.client} "change ${refString(play)}: use the value recorded for ${x.key}"`, isNewPlay: true,
        ...(recorded.notNeeded ? { notNeeded: recorded.notNeeded, notNeededWhen: notNeededWhen(recorded) } : {}),
      };
    }
    return {
      key: x.key, what: clause(x.what), without: connected && !plan?.without?.what ? "nobody has confirmed what it asks beyond the connection" : withoutText(x, plan?.without?.what, everyRow, before), holds: holdsPublish(x), afterGoLive: x.neededBy === "after_launch", needsValue: !!x.setting && x.required,
      ...(checks.has(x.key) ? { check: checks.get(x.key)! } : {}), acknowledged: acked.has(x.key),
      brings: bringsOf(x),
      command: `gw todo done ${refString(play)} ${x.key}${x.setting ? ' --value "<value>"' : ""}`,
    };
  });
  return [...owed.filter((x) => x.holds), ...owed.filter((x) => !x.holds)];
}

/** The open to-dos that hold the publish and that the person may publish without. */
export const ackableTodos = (f: Factory, play: PlayRef): OwedTodo[] => owedTodos(f, play).filter((x) => x.holds && !x.needsValue && !x.acknowledged);

/**
 * What a person has to do before Gate B can be approved, or null: Build's record of the draft can't be used, a value the workflow needs, one the draft doesn't show,
 * or a to-do that holds the publish until it is done or they say to publish without it. The first of them comes first.
 */
export function gateBNeeds(f: Factory, play: PlayState): { short: string; problem: string; command: string; value: boolean } | null {
  if (play.stage !== "gate_b" || play.status !== "gate") return null;
  const problem = recordProblem(f, play);
  if (problem) {
    const { does, command } = recordAgain(f, play);
    // A file that is gone is told with the rest of what Audit passed on.
    const lost = gateReplan(f, play) ? null : auditProblem(f, play);
    if (lost) return { short: "needs Build to record the draft again", problem: `Gate B can't be approved: ${auditProblemLine(lost)}`, command: lost.command, value: true };
    return { short: "needs Build to record the draft again", problem: `Gate B can't be approved: ${problem}. ${does}, and Verify tests that draft`, command, value: true };
  }
  if (play.deliverable !== "workflow") {
    const tested = gateReplan(f, play) ? null : auditProblem(f, play);
    return tested && { short: "needs Build and Verify again first", problem: `Gate B can't be approved: ${auditProblemLine(tested)}`, command: tested.command, value: true };
  }
  const holding = owedTodos(f, play).filter((x) => x.holds);
  const lacks = draftLacks(f, play);
  const settings = new Map(personTodos(f, play).map((x) => [x.key, x.setting?.name ?? x.key]));
  const value = holding.find((x) => x.needsValue);
  if (value) return { short: `needs ${settings.get(value.key)} from you first`, problem: `the workflow needs ${settings.get(value.key)} (${value.what}), and only you can give it. Then Build puts it in: ${rebuildCommand(play)}`, command: value.command, value: true };
  if (lacks.length) return { short: "needs one more build first", problem: `${missingWords(lacks, "draft").join(". Also, ")}. Build puts ${lacks.length === 1 ? "it" : "them"} in: ${rebuildCommand(play)}`, command: rebuildCommand(play), value: true };
  const open = holding[0];
  return open ? { short: `${open.key} is still open`, problem: `still needs you: ${holding.map((x) => `${x.key} (${x.what})`).join("; ")}. To publish without ${holding.length === 1 ? "it" : "them"}, approve with ${holding.map((x) => `--ack-todo ${x.key}`).join(" ")}`, command: open.command, value: false } : null;
}

/** Why approving Gate B is refused until a value is in the draft, and each command that gets there. */
export interface GateBRefusal { short: string; why: string; ways: { does: string; command: string }[] }

/** What Gate B's block says under YOUR ANSWER while a value is missing: no flag gets past it. Null when none is. */
export function gateBRefusal(f: Factory, play: PlayState): GateBRefusal | null {
  const needs = gateBNeeds(f, play);
  if (!needs?.value) return null;
  const tested = play.deliverable === "workflow" ? null : auditProblem(f, play);
  if (tested) return { short: needs.short, why: tested.why, ways: [{ does: "Have it recorded and tested again", command: tested.command }] };
  if (recordProblem(f, play)) return { short: needs.short, why: needs.problem.replace(/^Gate B can't be approved: /, ""), ways: [{ does: "Go back", command: needs.command }] };
  const settings = new Map(personTodos(f, play).map((x) => [x.key, x.setting?.name ?? x.key]));
  const open = owedTodos(f, play).filter((x) => x.holds && x.needsValue);
  const lacks = draftLacks(f, play);
  const one = open.length + lacks.length === 1;
  return {
    short: needs.short,
    why: [...open.map((x) => `the workflow needs ${settings.get(x.key)}, and only you can give it`), ...missingWords(lacks, "draft")].join(". Also, "),
    ways: [
      ...open.map((x) => ({ does: `Give ${settings.get(x.key)}`, command: x.command })),
      { does: `${open.length ? "Then have" : "Have"} Build put ${one ? "it" : "them"} in, and Verify test that draft`, command: rebuildCommand(play) },
      ...lacks.flatMap((x) => (x.notNeeded ? [{ does: `Or, if ${notNeededWhen(x)}`, command: x.notNeeded }] : [])),
    ],
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// What Clay can answer

type Read = (args: string[]) => { exitCode: number; json?: unknown };

/** Said beside a to-do that asks for more than the connection Clay showed. */
export const hasConnection = (app: string) => `Clay has a ${app} connection; the rest is yours to confirm`;

/** Whether Clay has a connection to an app: yes, no, or why it couldn't be read. */
export function connectionIn(read: Read, app: string): boolean | string {
  const answer = read(["app-accounts", "list", "--filter", `type=${app}`]);
  const rows = (answer.json as { data?: { type?: unknown; app?: unknown }[] } | undefined)?.data;
  if (answer.exitCode !== 0) return `app-accounts list failed, exit ${answer.exitCode}`;
  if (!Array.isArray(rows)) return "app-accounts list gave no list";
  return rows.some((x) => [x.type, x.app].some((v) => typeof v === "string" && v.toLowerCase() === app));
}

/** The plan's audience a "load this list" to-do names, by its name or id. */
function audienceOf(f: Factory, play: PlayRef, x: PersonTodo): { id: string; name: string; entityType: string } | null {
  if (!LOADS.test(x.what)) return null;
  const setup = loadSetup(f, play);
  const named = (loadPrereqs(playDir(f, play))?.audiences ?? []).flatMap((a) => {
    const id = a.id ?? setup?.audiences[`${a.entityType}:${a.name}`] ?? setup?.audiences[a.name];
    return id && (x.what.includes(id) || x.what.toLowerCase().includes(a.name.toLowerCase())) ? [{ id, name: a.name, entityType: a.entityType }] : [];
  });
  return named.length === 1 ? named[0]! : null;
}

/** Ask Clay about one to-do. Null when nothing there can answer it. */
function ask(f: Factory, play: PlayRef, x: PersonTodo, read: Read): { done: boolean; said: string } | null {
  if (x.setting) return null;
  const app = appOf(x);
  if (app) {
    const there = connectionIn(read, app);
    if (typeof there === "string") return { done: false, said: `Greenware couldn't check Clay for a ${app} connection (${there})` };
    if (!there) return { done: false, said: `Clay has no ${app} connection` };
    return readProvesIt(x, app) ? { done: true, said: `Clay has a ${app} connection` } : { done: false, said: hasConnection(app) };
  }
  const list = audienceOf(f, play, x);
  if (!list) return null;
  const answer = read(["audiences", "records", "search-count", "--entity-type", list.entityType, "--audience-id", list.id]);
  const n = (answer.json as { count?: unknown } | undefined)?.count;
  if (answer.exitCode !== 0 || typeof n !== "number") return { done: false, said: `Greenware couldn't count "${list.name}" in Clay (exit ${answer.exitCode})` };
  if (!n) return { done: false, said: `"${list.name}" has no members in Clay` };
  // Members don't show that the right ones were loaded, or all of them.
  return { done: false, said: `"${list.name}" has ${n} member${n === 1 ? "" : "s"} in Clay; whether that is all of them is yours to confirm` };
}

/**
 * Ask Clay about every open to-do it can answer, and record done the ones that ask nothing more. A read that fails is kept as
 * that, never as an answer. Called when a play reaches Gate B, and again when the person approves it.
 */
export function checkOwedTodos(f: Factory, play: PlayState): void {
  if (play.deliverable !== "workflow" || !loadSetup(f, play)) return;
  const read: Read = (args) => clayx(args, { factory: f, client: loadClient(f, play.client), stage: "human", play, mode: f.config.clay });
  const said = personTodos(f, play).filter((x) => !x.done && !x.engine).flatMap((x) => {
    let r: ReturnType<typeof ask>;
    try {
      r = ask(f, play, x, read);
    } catch (e) {
      r = { done: false, said: `Greenware couldn't check it in Clay (${oneLineOf((e as Error).message).slice(0, 120)})` };
    }
    if (r?.done) recordTodoDone(f, play, x.key, { by: CHECKED_BY });
    return r ? [{ key: x.key, ...r }] : [];
  });
  noteChecks(f, play, said);
}

/** Keep what Clay said, for every view that lists the to-do. The same answer twice is kept once. */
export function noteChecks(f: Factory, play: PlayRef, checks: { key: string; said: string; done: boolean }[]): void {
  const before = lastChecks(f, play);
  const fresh = checks.filter((c) => before.get(c.key) !== c.said);
  if (!fresh.length) return;
  const about = new Map(personTodos(f, play).map((x) => [x.key, checked(x)]));
  appendEvent(f, play, "note", { todoChecks: fresh.map((c) => ({ ...c, about: about.get(c.key) })) });
}

// ---------------------------------------------------------------------------------------------------------------------
// Where they are shown

const count = (n: number) => `${n} thing${n === 1 ? "" : "s"}`;

export interface OwedLine { text: string; tone?: "heading" | "warn" | "dim" }

/** The list every view shows: at Gate B before anything else, and wherever a published play is shown. */
export function owedLines(f: Factory, play: PlayState): OwedLine[] {
  if (play.deliverable !== "workflow") return [];
  const owed = owedTodos(f, play);
  if (!owed.length) return valueLines(f, play);
  const atGate = play.stage === "gate_b";
  const holding = atGate ? owed.filter((x) => x.holds) : [];
  return [
    { text: `Still needs you: ${count(owed.length)}${holding.length ? `, and ${holding.length === owed.length ? (owed.length === 1 ? "it holds" : "they hold") : `${holding.length} hold${holding.length === 1 ? "s" : ""}`} the publish` : ""}`, tone: "heading" },
    ...owed.flatMap((x): OwedLine[] => [
      { text: `  ${x.key}${play.status !== "done" && x.afterGoLive ? ` (after go-live${x.holds ? ", says the plan, but the workflow needs it to run" : ""})` : ""}: ${x.what}`, tone: "warn" },
      { text: `    until then: ${x.without}${x.check ? `. ${x.check}` : ""}${x.acknowledged ? ". Published without it, on your say" : ""}${x.isNewPlay ? "" : x.brings === "unsaid" ? `. ${UNSAID[0]!.toUpperCase()}${UNSAID.slice(1)}` : x.brings === "secret" ? `. ${SECRET_PLACE[0]!.toUpperCase()}${SECRET_PLACE.slice(1)}` : ""}` },
      // The command ends its line, so it works when the line is copied.
      { text: `    ${x.isNewPlay ? "to put it in" : "once it's done"}: ${x.command}`, tone: "dim" },
      ...(x.notNeeded ? [{ text: `    if ${x.notNeededWhen}: ${x.notNeeded}`, tone: "dim" as const }] : []),
      ...(atGate && x.holds ? [{ text: x.needsValue ? "    nothing publishes without it" : `    to publish without it, approve with --ack-todo ${x.key}`, tone: "dim" as const }] : []),
    ]),
    ...valueLines(f, play),
  ];
}

/** What was recorded and still isn't in the workflow: a value that came after the draft was built, or one the to-do asks for and nobody gave. */
function valueLines(f: Factory, play: PlayState): OwedLine[] {
  const ref = refString(play);
  const built = ["verify", "audit", "gate_b", "publish", "document"].includes(play.stage);
  const unchecked = uncheckedWords(f, play);
  return [
    ...(unchecked ? [{ text: `${unchecked[0]!.toUpperCase()}${unchecked.slice(1)}`, tone: "warn" as const }] : []),
    ...(play.stage === "gate_b" || play.stage === "publish" ? draftLacks(f, play) : []).flatMap((x): OwedLine[] => [
      { text: x.how === "late" ? `The draft doesn't hold ${x.name}: it was recorded on ${x.at.slice(0, 10)}, after the draft was built` : missingWords([x], "draft")[0]!, tone: "warn" },
      { text: `    to put it in: ${rebuildCommand(play)}`, tone: "dim" },
      ...(x.notNeeded ? [{ text: `    if ${notNeededWhen(x)}: ${x.notNeeded}`, tone: "dim" as const }] : []),
    ]),
    ...(built ? doneWithoutValue(f, play) : []).flatMap((x): OwedLine[] => [
      { text: `${x.key} was recorded done without a value, and nobody was asked whether there is one: ${clause(x.what)}`, tone: "warn" },
      { text: `    if there is one: gw todo done ${ref} ${x.key} ${ANSWER}`, tone: "dim" },
      { text: `    if there is none to give: gw todo done ${ref} ${x.key} --no-value`, tone: "dim" },
    ]),
  ];
}

/** The same in one line, for a status message. */
export function owedSummary(f: Factory, play: PlayState): string {
  const owed = play.deliverable === "workflow" ? owedTodos(f, play) : [];
  return owed.length ? `still needs you: ${owed.map((x) => x.key).join(", ")}` : "";
}

const OPEN = "<!-- greenware:open-todos -->";
const CLOSE = "<!-- /greenware:open-todos -->";
const SECTION = new RegExp(`\\n*${OPEN}[\\s\\S]*?${CLOSE}\\n*`);

/** A Markdown text with the open to-dos as its own section, replacing the one it had; without one when nothing is open. */
export function withOwedSection(text: string, owed: readonly OwedTodo[]): string {
  const rest = `${text.replace(SECTION, "\n").replace(/\s+$/, "")}\n`;
  if (!owed.length) return rest;
  const items = owed.map((x) => `- **${x.key}**: ${x.what}. Until then: ${x.without}.${x.check ? ` ${x.check}.` : ""}${x.acknowledged ? " It was published without this." : ""} ${x.isNewPlay ? "To put it in" : "Once it's done"}: \`${x.command}\``);
  return `${rest}\n${OPEN}\n## Still to do, by a person\n\n${items.join("\n")}\n${CLOSE}\n`;
}

/** Keep a published play's ops.md, README and status message in step with what is still open. */
export function refreshOwedDocs(f: Factory, ref: PlayRef): void {
  const play = loadPlay(f, ref);
  const dir = playDir(f, ref);
  if (play.deliverable !== "workflow" || !existsSync(join(dir, "published.json"))) return;
  const owed = owedTodos(f, ref);
  for (const file of ["ops.md", join("deliverables", "README.md")]) {
    const p = join(dir, file);
    if (!existsSync(p)) continue;
    const was = readFileSync(p, "utf8");
    const now = withOwedSection(was, owed);
    if (now !== was && (owed.length || was.includes(OPEN))) writeAtomic(p, now);
  }
  if (play.status === "done") savePlay(f, { ...play, statusMessage: owedSummary(f, play) || undefined });
}
