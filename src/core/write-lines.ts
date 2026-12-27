import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { actionReach, packagesWith, WRITE_WORDS, writesAudiences } from "../clay/action-reach.ts";
import { BUILT_GRAPH } from "./built-graph.ts";
import { nodeKind } from "./contract-plan.ts";
import { isKnown, STAYS_IN_CLAY, stepsNow } from "./draft-reach.ts";
import type { Factory } from "./factory.ts";
import { type DraftSteps, draftSteps } from "./gate-steps.ts";
import { literal } from "./golive.ts";
import { buildsFunction } from "./pipeline.ts";
import { parsePlanNodeTable } from "./plan-graph.ts";
import { type PlayRef, playDir } from "./play.ts";
import { oneLine, visible } from "./reasons.ts";
import type { PlayState } from "./schemas.ts";
import { loadPrereqs, loadSetup } from "./setup.ts";
import { declaredWriteSwitches, type PlanNode, primitiveNodes } from "./standard-constraints.ts";
import { section } from "./validate.ts";

/**
 * What each step that writes or sends does, as one plain sentence a person can be read as it stands (ORCHID-764). At
 * Gate B the settings of the built steps say it, and what gw read in Clay for the review, steps it can't judge included.
 * Before the build only the plan can, so it covers the steps the plan itself says write or send. The names in brackets
 * are the steps', so nobody has to translate a status code or a step's name.
 */
export interface WriteSaid {
  /** The step's name in the plan or in the draft. "" for the line that says what the list can't. */
  step: string;
  /** `Marks the company as awaiting AE review (Write to Audiences: held:pending_ae_review)`. */
  says: string;
}

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
const list = (v: unknown): Raw[] => (Array.isArray(v) ? v.filter(isRecord) : []);
const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** Short forms a status code writes in lower case. */
const SHORT = new Set(["ae", "aes", "arr", "bdr", "ceo", "crm", "csm", "eu", "icp", "id", "sdr", "uk", "url", "us"]);
const plainWords = (code: string) => code.replace(/[_-]+/g, " ").trim().split(/\s+/).map((w) => (SHORT.has(w) ? w.toUpperCase().replace(/S$/, w === "aes" ? "s" : "S") : w)).join(" ");

/** `held:pending_ae_review` as `awaiting AE review`, `skipped:below_fit` as `skipped: below fit`; null for text that is no status code. */
export function statusSays(code: string): string | null {
  const m = /^(?:([a-z][a-z0-9_-]*):)?([a-z][a-z0-9_-]*)$/.exec(code.trim());
  if (!m) return null;
  const reason = plainWords(m[2]!);
  const waits = /^(?:pending|awaiting) (.+)$/.exec(reason)?.[1];
  return waits ? `awaiting ${waits}` : m[1] ? `${plainWords(m[1])}: ${reason}` : reason;
}

const and = (xs: readonly string[]) => (xs.length < 2 ? xs.join("") : `${xs.slice(0, -1).join(", ")} and ${xs.at(-1)}`);
const said = (step: string, does: string): WriteSaid => ({ step: visible(oneLine(step)), says: visible(oneLine(does.includes(`(${step})`) ? does : `${does.replace(/[.\s]+$/, "")} (${step})`)) });
const TASK = "Creates a task for the rep";
const MESSAGE = "Sends a message";

/** `[GREENWARE] <play>: Status` as `Status`: which play it is for is the play being read out. */
const fieldName = (name: string) => name.replace(/^\[GREENWARE\]\s*/i, "").replace(/^\S+:\s+/, "");
/** The play's own status, and not the receipt every play of the client overwrites. */
const isStatus = (name: string) => /:\s+Status$/i.test(name);

/** What one of a step's tools saves in Clay's Audiences, from its own settings. */
function savedWith(tool: Raw, fields: ReadonlyMap<string, string>): string {
  const config = isRecord(tool.inputMappingConfig) ? tool.inputMappingConfig : {};
  const entity = str(literal(config.entityType)).toLowerCase();
  const record = /^(account|compan)/.test(entity) ? "company" : /^(contact|people|person)/.test(entity) ? "person" : "record";
  if (/activity$/.test(str(tool.actionKey))) return `Adds an activity to the ${record} in Clay's Audiences`;
  const ids = Object.keys(config).filter((k) => /^recordFields\|/.test(k) && k !== "recordFields|selectedRecordFields").map((k) => k.slice("recordFields|".length));
  const named = ids.map((id) => ({ name: fields.get(id) ?? id, value: literal(config[`recordFields|${id}`]) }));
  const status = named.find((x) => isStatus(x.name) && typeof x.value === "string");
  const marks = status ? statusSays(String(status.value)) : null;
  const rest = named.filter((x) => !marks || x !== status).map((x) => fieldName(x.name));
  if (marks) return `Marks the ${record} as ${marks}${rest.length ? `, and saves ${and(rest)} on it` : ""}`;
  return rest.length ? `Saves ${and(rest)} on the ${record} in Clay's Audiences` : `Saves the ${record} in Clay's Audiences`;
}

const lower = (s: string) => s.replace(/^[A-Z](?![A-Z])/, (c) => c.toLowerCase());
const upper = (s: string) => s.replace(/^./, (c) => c.toUpperCase());
/** draft-reach.ts's words for what a step does, whole, without how gw counts it or what a person may do about it. */
const inWords = (why: string): string =>
  oneLine(why).replace(/, so it counts as a write/g, "").replace(/\. If it only reads, say so with .*?(?=\. |, and |$)/g, "").replace(/creates a rep task/g, "creates a task for the rep").replace(/[.\s]+$/, "");
/** Several things one step does, as sentences: the first says it, each other one says that the step does that too. */
const each = (does: readonly string[]): string => [...new Set(does)].map((x, i) => (i ? `It also ${lower(x)}` : upper(x))).join(". ");

/** What the draft shown at Gate B writes: its own settings, and what gw read in Clay for that review. */
function builtWrites(f: Factory, play: PlayState, opened?: DraftSteps): WriteSaid[] {
  const dir = playDir(f, play);
  let graph: Raw = {};
  let fields: Record<string, string> = {};
  try {
    graph = JSON.parse(readFileSync(join(dir, BUILT_GRAPH), "utf8")) as Raw;
    fields = loadSetup(f, play)?.fields ?? {};
  } catch {
    // What gw read in Clay is still told, below.
  }
  const names = new Map(Object.entries(fields).map(([name, id]) => [id, name]));
  const nodes = new Map(list(graph.nodes).map((n) => [str(n.id), n]));
  const seen = opened ?? draftSteps(f, play);
  /** Whether Clay showed the draft just now: only then is it known what stays off, and what a call behind a step does. */
  const fresh = !!opened && !opened.unread && !opened.notRead;
  const shown = new Map(seen.steps.filter((s) => s.why && !s.gone).map((s) => [s.id, s]));
  // Only what the draft itself shows is judged here. What a function or an agent does was read in Clay for the review.
  const own = stepsNow(graph, { switches: [], readOnly: [], client: play.client, play: play.id, twin: f.config.clay === "twin", read: () => undefined });
  const out = own.flatMap(({ id, name, writes }): { id: string; step: string; does: string }[] => {
    const known = writes.filter(isKnown);
    if (!known.length) return [];
    const saves = known.some((w) => STAYS_IN_CLAY.has(w.kind)) ? list(nodes.get(id)?.tools).filter((t) => writesAudiences(str(t.actionPackageId), str(t.actionKey))).map((t) => savedWith(t, names)) : [];
    const does = each([...saves, ...known.filter((w) => !STAYS_IN_CLAY.has(w.kind)).map((w) => inWords(w.why))]);
    // What gw can't judge is told beside it. A call this reading of the file couldn't follow is told as Clay showed it, if it did.
    const doubts = writes.filter((w) => !isKnown(w) && !w.failed).map((w) => inWords(w.bare ?? w.why));
    const live = shown.get(id);
    if (writes.some((w) => w.failed)) doubts.push(...(live ? (live.audiences ? [] : [inWords(live.why!)]) : fresh ? [] : ["calls something Greenware couldn't read just now"]));
    return [{ id, step: name, does: doubts.length ? `${does}. It may do more: it ${[...new Set(doubts)].join(", and ")}` : does }];
  });
  const told = new Set(out.map((x) => x.id));
  const others = [...shown.values()].filter((s) => !told.has(s.id)).map((s) => ({ id: s.id, step: s.name, does: upper(inWords(s.why!)) }));
  // Read out as it stands, "Creates a task for the rep" would promise what a step that stays off never does. A function's steps run when something calls it.
  const off = new Set((seen.off ?? []).filter((s) => !s.inside).map((s) => s.id));
  const after = (id: string) => (seen.function ? "" : !fresh ? ". Whether it runs after publishing isn't known: Greenware couldn't read the draft just now" : off.has(id) ? ", but not after publishing: this step stays off" : "");
  return [...out, ...others].map(({ id, step, does }) => said(step, `${does}${after(id)}`));
}

/** Whether two names are the same step in other words: `Rep task to seed AE` and `Rep task: seed AE`. */
const COMMON = new Set(["rep", "task", "to", "the", "write", "update", "audiences", "audience", "message", "tool", "clay"]);
const wordsIn = (s: string) => new Set((s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => !COMMON.has(w)));
const sameStep = (a: string, b: string) => {
  const of = wordsIn(b);
  return [...wordsIn(a)].some((w) => of.has(w));
};

type Kind = "audiences" | "task" | "message" | "outside" | "web" | "function" | "agent";
/** The action a tool step names, when it writes: `clay_action pkg_salesforce / create-task`. */
function actionIn(text: string): { key: string; kind: Kind } | null {
  for (const [quoted] of oneLine(text).matchAll(/`[^`]+`/g)) {
    const key = /(?:^|[\s/])([a-z0-9]+(?:-[a-z0-9]+)+)$/.exec(quoted.slice(1, -1))?.[1];
    if (!key) continue;
    const packages = packagesWith(key);
    // One Clay's list doesn't have is told by its name.
    if (!packages.length && WRITE_WORDS.test(key)) return { key, kind: "outside" };
    if (packages.some((p) => writesAudiences(p, key))) return { key, kind: "audiences" };
    if (WRITE_WORDS.test(key) && packages.some((p) => actionReach(p, key).reach === "outside")) return { key, kind: "outside" };
  }
  return null;
}
/** The name a numbered step gives itself, after its type and what is in brackets there: ``Tool (…): `Create AE task`; …``. */
const nameOf = (item: PlanNode): string | undefined => /`([^`$]+)`/.exec(oneLine(item.text).replace(/\([^)]*\)/g, ""))?.[1];
/** What a step without a name of its own is called: its first words, after a type that says only what kind it is. */
const unnamed = ({ text }: PlanNode): string => {
  const [first = "", second] = text.split(/[.;:]\s/);
  return second && /^[\w ]+\([^)]*\)$/.test(first.trim()) ? second : first;
};
const WRITE_VERB = "(?:writes?|saves?|stores?|sends?|posts?|emails|messages|notif(?:y|ies)|updates?|upserts?|syncs|push(?:es)?|enrolls?|deletes?|logs?|creates? (?:an? |the |one )?(?:[\\w-]+ )?(?:task|record|lead|contact|account|deal|opportunity|ticket|note|message|event|row))";
const WRITES = new RegExp(`\\b${WRITE_VERB}\\b`, "i");
/** What a text says is not written: "no external writes", "doesn't write or send", "posts nothing". Only that is left out, so what the same sentence does say still counts. */
const DENIED = new RegExp(`(?:\\b(?:no|not|never|without|nor|cannot)|n't)(?:\\s+[\\w-]+){0,2}?\\s+${WRITE_VERB}\\b(?:(?:,|\\s+(?:or|and|nor))+\\s+${WRITE_VERB}\\b)*|\\b${WRITE_VERB}\\s+(?:nothing|no)\\b`, "gi");
/** The sentences of a text that say it writes or sends. Names, paths and addresses in backticks say nothing by themselves. */
const saysWrites = (text: string): string[] =>
  oneLine(text).split(/(?<=[.;!?])\s+|\s+\|\s+/).filter((x) => !/^\W*(?:inputs?|outputs?)\s*:/i.test(x) && WRITES.test(x.replace(/`[^`]*`/g, "").replace(DENIED, ""))).map((x) => x.replace(/[`*]/g, "").replace(/[.;|\s]+$/, ""));

/** The web address a planned step calls: where, and whether the plan says that the call only reads. Null for any other step. */
function webCall(item: PlanNode): { to: string; does: "sends" | "deletes" | "unsaid" } | null {
  if (["trigger", "conditional", "code", "delay", "audiences", "message", "rep_task", "function_call"].includes(nodeKind(item.text))) return null;
  const text = oneLine(item.text);
  const address = /\bhttps?:\/\/[^\s`"')]+/i.exec(text)?.[0];
  const method = /\b(POST|PUT|PATCH|DELETE)\b/.exec(text)?.[1];
  if (!/(?:^|[^a-z0-9])https?(?:$|[^a-z0-9:])/i.test(text) && !(address && (method || saysWrites(text).length)) && !(method && /\b(?:web address|webhook|endpoint|url|api)\b/i.test(text))) return null;
  const host = /^https?:\/\/([^/?#{}]+)/i.exec(address ?? "")?.[1]?.replace(/^.*@/, "");
  const to = host ? `the web address ${host}` : "a web address";
  if (method) return { to, does: method === "DELETE" ? "deletes" : "sends" };
  if (/\bGET\b/.test(text)) return null;
  return { to, does: saysWrites(text).length ? "sends" : "unsaid" };
}

/** Whether a planned step is an agent the plan gives tools. */
const hasTools = (text: string): boolean => nodeKind(text) === "agent" && /\b(?:tools?|MCP)\b/i.test(oneLine(text).replace(/\b(?:no|without)(?: any)? (?:tools?|MCP)\b/gi, ""));
const REACHES = /\b(?:sends?|posts?|emails|messages|notif(?:y|ies))\b/i;
const CHANGES = /\b(?:writes?|saves?|stores?|updates?|upserts?|deletes?|creates?)\b/i;
/** Whether a text says for itself that a step only reads. That it sends nothing says nothing about what it changes, nor the other way round: both have to be denied. */
const saysReads = (text: string): boolean => {
  const denied = (oneLine(text).match(DENIED) ?? []).join(" ");
  return /\b(?:read-only|only reads)\b/i.test(text) || (REACHES.test(denied) && CHANGES.test(denied));
};
const UNSAID = "the plan doesn't say whether it only reads";

/** Whether a planned step calls a function. */
const callsFunction = (text: string): boolean => nodeKind(text) === "function_call" || (nodeKind(text) === "tool" && /\bclay_function\b/.test(text.split(";")[0]!));

function kindOf(item: PlanNode): Kind | null {
  const kind = nodeKind(item.text);
  if (callsFunction(item.text)) return "function";
  if (hasTools(item.text)) return "agent";
  if (webCall(item)) return "web";
  if (kind === "audiences") return /^\W*look up/i.test(item.text) ? null : "audiences";
  return kind === "rep_task" ? "task" : kind === "message" ? "message" : kind === "tool" ? (actionIn(item.text)?.kind ?? null) : null;
}

/** What the plan will write, by its own steps. Its table names them and its numbered steps say what they do. */
function plannedWrites(f: Factory, play: PlayRef): WriteSaid[] {
  const dir = playDir(f, play);
  if (!existsSync(join(dir, "plan.md"))) return [];
  const plan = readFileSync(join(dir, "plan.md"), "utf8");
  let kinds: string[] = [];
  try {
    kinds = [...new Set((loadPrereqs(dir)?.fields ?? []).map((x) => x.entityType))];
  } catch {
    // The gate says that prereqs.json can't be read; the steps are told without which record they change.
  }
  const only = kinds.length === 1 ? (kinds[0] === "companies" ? "company" : "person") : "record";
  const items = primitiveNodes(plan);
  const taken = new Set<PlanNode>();
  const reuse = plan.split("\n").filter((line) => /^\s*\|/.test(line));
  const switches = new Set(declaredWriteSwitches(dir).map((w) => w.function));
  /** What a function writes or sends, by the plan's words in its step and its row under "Function reuse", or that the plan doesn't say. Null when it says that it only reads. */
  const functionSaid = (name: string, item?: PlanNode): string | null => {
    const text = `${name}\n${item?.text ?? ""}`;
    const called = (item && nameOf(item)) ?? name;
    const rows = reuse.filter((row) => row.split("|").some((cell) => cell.replace(/[`*]/g, "").trim().toLowerCase() === called.toLowerCase()) && /\|[^|]*\s[^|]*\|/.test(row));
    // The step's own name and type aren't the plan's word on what it does.
    const own = [...saysWrites((item?.text ?? "").split(/[;.]\s/).slice(1).join(". ")), ...rows.flatMap(saysWrites)];
    if (own.length) return `Calls a function that writes or sends. The plan says: ${[...new Set(own)].join("; ")}`;
    if ([...switches].some((id) => text.includes(id)) || WRITE_WORDS.test(called.toLowerCase().replace(/[^a-z0-9]+/g, "-"))) return "Calls a function that writes or sends";
    return saysReads([item?.text ?? "", ...rows].join("\n")) ? null : `Calls a function, and ${UNSAID}`;
  };
  const does = (kind: Kind, name: string, item?: PlanNode): WriteSaid | null => {
    if (kind === "function") {
      const says = functionSaid(name, item);
      return says === null ? null : said(name, says);
    }
    if (kind === "agent") {
      const own = saysWrites(item!.text.split(/[;.]\s/).slice(1).join(". "));
      if (own.length) return said(name, `Runs an agent with tools that writes or sends. The plan says: ${own.join("; ")}`);
      return saysReads(item!.text) ? null : said(name, `Runs an agent with tools, and ${UNSAID}`);
    }
    if (kind === "web") {
      const { to, does: how } = webCall(item!)!;
      return said(name, how === "sends" ? `Sends data to ${to}` : how === "deletes" ? `Deletes something at ${to}` : `Calls ${to}, and ${UNSAID}`);
    }
    if (kind === "task") return said(name, TASK);
    if (kind === "message") return said(name, MESSAGE);
    const text = item?.text ?? "";
    if (kind === "outside") return said(name, `Writes or sends outside Clay with ${actionIn(text)!.key}`);
    const record = /\bACCOUNT\b|\bcompan(?:y|ies)\b/.test(text) ? "company" : /\bCONTACT\b|\bpe(?:ople|rson)\b/.test(text) ? "person" : only;
    const code = statusSays(/^(?:(?:write|update)(?: to)? )?audiences?:\s*(.+)$/i.exec(name)?.[1] ?? "") ?? statusSays(/\bStatus\s*=\s*([a-z][a-z0-9_:-]*)/.exec(text)?.[1] ?? "");
    if (code) return said(name, `Marks the ${record} as ${code}`);
    // What the plan says it saves, without the paths it reads.
    const own = text.split("\n").join(" ").split(/(?<=[.;])\s+/).slice(1).filter((x) => !/\b(?:inputs?|outputs?)\s*:|`\$/i.test(x)).join(" ").replace(/[`*]/g, "").replace(/[.;\s]+$/, "");
    return said(name, `Saves to the ${record} in Clay's Audiences${own ? `. The plan says: ${own}` : ""}`);
  };
  const out: WriteSaid[] = [];
  const tell = (x: WriteSaid | null) => void (x && out.push(x));
  const kindsTold = new Map<Kind, string[]>();
  for (const { name, type } of parsePlanNodeTable(plan)?.nodes ?? []) {
    // A step before it may name it too, as where it goes on.
    const item = items.find((x) => nameOf(x)?.toLowerCase() === name.toLowerCase()) ?? items.find((x) => nodeKind(x.text) !== "conditional" && x.text.toLowerCase().includes(name.toLowerCase()));
    const kind = /rep task/i.test(type ?? "") ? "task" : /^message/i.test(type ?? "") ? "message" : ((item && kindOf(item)) ?? (/^(?:(?:write|update)(?: to)? )?audiences?:/i.test(name) ? "audiences" : /subworkflow|function/i.test(type ?? "") ? "function" : null));
    if (!kind) continue;
    if (item) taken.add(item);
    kindsTold.set(kind, [...(kindsTold.get(kind) ?? []), name]);
    tell(does(kind, name, item));
  }
  for (const item of items) {
    const kind = taken.has(item) ? null : kindOf(item);
    if (!kind || (kindsTold.get(kind) ?? []).some((name) => sameStep(name, item.text))) continue;
    tell(does(kind, oneLine(nameOf(item) ?? unnamed(item)).slice(0, 80), item));
  }
  return out;
}

/** What a function or a routine will write, by its spec: it has no plan to name its steps, so the spec's own sentences stand for them. */
function specWrites(f: Factory, play: PlayRef): WriteSaid[] {
  const spec = join(playDir(f, play), "spec.md");
  if (!existsSync(spec)) return [];
  const text = readFileSync(spec, "utf8");
  const told = ["## Goal", "## Scope"].flatMap((h) => section(text, h).split("\n").flatMap(saysWrites));
  return [...new Set(told)].map((x) => said("the function", `Writes or sends. The spec says: ${x}`));
}

/**
 * What a list read from an agent's words can't promise. Always there before the build, so "nothing listed" never reads as
 * "nothing is written": no list of words finds every way to say that a step sends something.
 */
const mayMiss = (what: string): WriteSaid => ({ step: "", says: `This list is read from the words of the ${what} and can miss a step that writes or sends. A step that isn't on it may still do so.` });

/** Every step that writes or sends, for the gate the play is at, each as one sentence ready to be read out. At Gate A the last line says what the list can miss. */
export function writesSaid(f: Factory, play: PlayState, gate: "A" | "B", opened?: DraftSteps): WriteSaid[] {
  if (gate === "B") return play.deliverable === "workflow" || buildsFunction(play.deliverable) ? builtWrites(f, play, opened) : [];
  if (play.deliverable === "workflow") return [...plannedWrites(f, play), mayMiss("plan")];
  // A segment's or a one-off search's spec has no steps to list: approving saves the audience, or runs the search.
  return [...(buildsFunction(play.deliverable) ? specWrites(f, play) : []), mayMiss("spec")];
}
