import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../clay/clayx.ts";
import { type Factory, loadClient } from "./factory.ts";
import { writeAtomic } from "./fsutil.ts";
import { loadApproval } from "./gates.ts";
import { CONNECTIONS, holdsEveryRow, oneLineOf, openTodos, rawPrereqs } from "./open-settings.ts";
import { appendEvent, loadPlay, playDir, type PlayRef, readEvents, refString, savePlay } from "./play.ts";
import type { PlayState } from "./schemas.ts";
import { loadPrereqs, loadSetup, type PersonTodo, personTodos, recordTodoDone } from "./setup.ts";

/**
 * What a play still needs from a person after Gate A (ORCHID-739). Nothing between the gates stops on these, so
 * nothing else would mention them: Gate B lists every open one first, and gw show, the board, ops.md and the README go
 * on listing them after the play is published, until each is recorded done.
 *
 * A connection, a list or an account the live workflow can't work without also holds the publish, until it's recorded
 * or the person approves Gate B with --ack-todo <key>. What Clay can answer, Greenware reads there and records itself;
 * what it couldn't read, it says it couldn't check.
 */

export interface OwedTodo {
  key: string;
  what: string;
  /** What won't work until it's done. */
  without: string;
  /** Nothing publishes until it's done, or named in --ack-todo. */
  holds: boolean;
  /** The workflow needs this value, so publishing without it isn't offered. */
  needsValue: boolean;
  /** The last thing Clay said about it, in a sentence. */
  check?: string;
  /** The person published without it. */
  acknowledged: boolean;
  /** Records it done. */
  command: string;
}

/** Who setup.json says recorded a to-do that Clay answered. */
export const CHECKED_BY = "greenware (read in Clay)";

const clause = (s: string) => oneLineOf(s).replace(/[.\s]+$/, "");
/** Asks for more than the one thing a lookup answers. */
const compound = (what: string) => /\band\b|;|:|[.!?]\s+\S/i.test(clause(what));
const appPattern = (app: string) => new RegExp(`\\b${app.replace(/-key-pair$/, "").replace(/-/g, "[ -]?")}\\b`, "i");

/** The app a to-do asks to connect: declared, or the one app its words name after "connect". */
function appOf(x: PersonTodo): string | null {
  if (x.connection) return x.connection;
  const asked = /\b(?:re)?connect(?:ing|ion)?\b(.*)/i.exec(x.what)?.[1];
  if (asked === undefined || /\bconfirm\b/i.test(x.what)) return null;
  const named = CONNECTIONS.filter((app) => appPattern(app).test(asked));
  return named.length === 1 ? named[0]! : null;
}

const LOADS = /\b(?:load|import|upload|sync|fill|add|put|enrol|enroll|save)\b[^.;]*\b(?:lists?|segments?|audiences?|records|people|contacts|companies|accounts|customers|leads|champions)\b/i;
const CONFIRMS = /\b(?:confirm|check|choose|pick)\b[^.;]*\b(?:org|organi[sz]ation|account|workspace|tenant|connection|instance)\b/i;
/** Turning the finished workflow on, or pointing something at it: it can only follow the publish. */
const AFTER_PUBLISH = /(^|[._-])(resume|go-?live|switch|launch|turn-?on|webhook)$/;
/** A table the results go into is made after there are results. */
const RESULT_TABLE = /^table\./;

function holdsPublish(x: PersonTodo, everyRow: string | null): boolean {
  if (!x.required || AFTER_PUBLISH.test(x.key) || RESULT_TABLE.test(x.key)) return false;
  if (x.setting || x.readAsLaunch || x.neededBy === "build" || x.neededBy === "gate_b") return true;
  if (x.neededBy === "verify") return false; // evidence: Gate B already asks about what isn't proven
  return !!appOf(x) || !!everyRow || LOADS.test(x.what) || CONFIRMS.test(x.what);
}

function withoutText(x: PersonTodo, planned: string | undefined, everyRow: string | null): string {
  if (planned) return clause(planned);
  if (everyRow && clause(everyRow) !== clause(x.what)) return clause(everyRow);
  if (x.setting) return x.required ? `every row that needs ${x.setting.name} is held` : `the workflow runs without ${x.setting.name}`;
  const app = appOf(x);
  if (app) return `no step that uses ${app} works`;
  if (/(^|[._-])resume$/.test(x.key)) return "nothing is watched, so the workflow never starts";
  if (/(^|[._-])webhook$/.test(x.key)) return "nothing reaches the workflow, so it never starts";
  if (x.neededBy === "verify") return "what it would prove stays unproven";
  if (LOADS.test(x.what)) return "whatever depends on those records has nothing to work on";
  return "the plan doesn't say what depends on it";
}

/** What the last read in Clay said about each to-do it couldn't record done. */
function lastChecks(f: Factory, play: PlayRef): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of readEvents(f, play)) {
    const checks = e.type === "note" ? (e.data as { todoChecks?: unknown }).todoChecks : undefined;
    if (Array.isArray(checks)) for (const c of checks as { key?: unknown; said?: unknown }[]) if (typeof c.key === "string" && typeof c.said === "string") out.set(c.key, c.said);
  }
  return out;
}

/** Every to-do still open, the ones that hold the publish first. `x.engine` ones are Greenware's own. */
export function owedTodos(f: Factory, play: PlayRef): OwedTodo[] {
  const todos = personTodos(f, play).filter((x) => !x.done && !x.engine);
  if (!todos.length) return [];
  const planned = new Map(openTodos(rawPrereqs(playDir(f, play))).map((x) => [x.key, x]));
  const checks = lastChecks(f, play);
  const gateB = loadApproval(f, play, "B");
  const acked = new Set(gateB?.decision === "approved" ? gateB.acknowledgedTodos ?? [] : []);
  const owed = todos.map((x): OwedTodo => {
    const plan = planned.get(x.key);
    const everyRow = plan ? holdsEveryRow(plan) : null;
    return {
      key: x.key, what: clause(x.what), without: withoutText(x, plan?.without?.what, everyRow), holds: holdsPublish(x, everyRow), needsValue: !!x.setting && x.required,
      ...(checks.has(x.key) ? { check: checks.get(x.key)! } : {}), acknowledged: acked.has(x.key),
      command: `gw todo done ${refString(play)} ${x.key}${x.setting ? ' --value "<value>"' : ""}`,
    };
  });
  return [...owed.filter((x) => x.holds), ...owed.filter((x) => !x.holds)];
}

/** The open to-dos that hold the publish and that the person may publish without. */
export const ackableTodos = (f: Factory, play: PlayRef): OwedTodo[] => owedTodos(f, play).filter((x) => x.holds && !x.needsValue && !x.acknowledged);

// ---------------------------------------------------------------------------------------------------------------------
// What Clay can answer

type Read = (args: string[]) => { exitCode: number; json?: unknown };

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
    return compound(x.what) && !x.connection ? { done: false, said: `Clay has a ${app} connection; the rest is yours to confirm` } : { done: true, said: `Clay has a ${app} connection` };
  }
  const list = audienceOf(f, play, x);
  if (!list) return null;
  const answer = read(["audiences", "records", "search-count", "--entity-type", list.entityType, "--audience-id", list.id]);
  const n = (answer.json as { count?: unknown } | undefined)?.count;
  if (answer.exitCode !== 0 || typeof n !== "number") return { done: false, said: `Greenware couldn't count "${list.name}" in Clay (exit ${answer.exitCode})` };
  if (!n) return { done: false, said: `"${list.name}" has no members in Clay` };
  return compound(x.what.replace(list.name, "")) ? { done: false, said: `"${list.name}" has ${n} member${n === 1 ? "" : "s"} in Clay; the rest is yours to confirm` } : { done: true, said: `"${list.name}" has ${n} member${n === 1 ? "" : "s"} in Clay` };
}

/**
 * Ask Clay about every open to-do it can answer, and record done the ones it says are. A read that fails is kept as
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
  if (fresh.length) appendEvent(f, play, "note", { todoChecks: fresh });
}

// ---------------------------------------------------------------------------------------------------------------------
// Where they are shown

const count = (n: number) => `${n} thing${n === 1 ? "" : "s"}`;

export interface OwedLine { text: string; tone?: "heading" | "warn" | "dim" }

/** The list every view shows: at Gate B before anything else, and wherever a published play is shown. */
export function owedLines(f: Factory, play: PlayState): OwedLine[] {
  if (play.deliverable !== "workflow") return [];
  const owed = owedTodos(f, play);
  if (!owed.length) return [];
  const atGate = play.stage === "gate_b";
  const holding = atGate ? owed.filter((x) => x.holds) : [];
  return [
    { text: `Still needs you: ${count(owed.length)}${holding.length ? `, and ${holding.length === owed.length ? (owed.length === 1 ? "it holds" : "they hold") : `${holding.length} hold${holding.length === 1 ? "s" : ""}`} the publish` : ""}`, tone: "heading" },
    ...owed.flatMap((x): OwedLine[] => [
      { text: `  ${x.key}: ${x.what}`, tone: "warn" },
      { text: `    until then: ${x.without}${x.check ? `. ${x.check}` : ""}${x.acknowledged ? ". Published without it, on your say" : ""}` },
      // The command ends its line, so it works when the line is copied.
      { text: `    once it's done: ${x.command}`, tone: "dim" },
      ...(atGate && x.holds ? [{ text: x.needsValue ? "    nothing publishes without it" : `    to publish without it, approve with --ack-todo ${x.key}`, tone: "dim" as const }] : []),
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
  const items = owed.map((x) => `- **${x.key}**: ${x.what}. Until then: ${x.without}.${x.check ? ` ${x.check}.` : ""}${x.acknowledged ? " It was published without this." : ""} Once it's done: \`${x.command}\``);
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
