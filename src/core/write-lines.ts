import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { actionReach, packagesWith, WRITE_WORDS, writesAudiences } from "../clay/action-reach.ts";
import { BUILT_GRAPH } from "./built-graph.ts";
import { nodeKind } from "./contract-plan.ts";
import { isKnown, STAYS_IN_CLAY, stepsNow } from "./draft-reach.ts";
import type { Factory } from "./factory.ts";
import { type DraftSteps, draftSteps } from "./gate-steps.ts";
import { literal } from "./golive.ts";
import { parsePlanNodeTable } from "./plan-graph.ts";
import { type PlayRef, playDir } from "./play.ts";
import { oneLine, visible } from "./reasons.ts";
import type { PlayState } from "./schemas.ts";
import { loadPrereqs, loadSetup } from "./setup.ts";
import { type PlanNode, primitiveNodes } from "./standard-constraints.ts";

/**
 * What each step that writes or sends does, as one plain sentence a person can be read as it stands (ORCHID-764). At
 * Gate B the settings of the built steps say it, and what gw read in Clay for the review, steps it can't judge included.
 * Before the build only the plan can, so it covers the steps the plan itself says write or send. The names in brackets
 * are the steps', so nobody has to translate a status code or a step's name.
 */
export interface WriteSaid {
  /** The step's name in the plan or in the draft. */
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

/** What a step saves in Clay's Audiences, from its own settings. */
function savedBy(node: Raw, fields: ReadonlyMap<string, string>): string {
  const tool = list(node.tools).find((t) => writesAudiences(str(t.actionPackageId), str(t.actionKey)));
  const config = isRecord(tool?.inputMappingConfig) ? tool.inputMappingConfig : {};
  const entity = str(literal(config.entityType)).toLowerCase();
  const record = /^(account|compan)/.test(entity) ? "company" : /^(contact|people|person)/.test(entity) ? "person" : "record";
  if (/activity$/.test(str(tool?.actionKey))) return `Adds an activity to the ${record} in Clay's Audiences`;
  const ids = Object.keys(config).filter((k) => /^recordFields\|/.test(k) && k !== "recordFields|selectedRecordFields").map((k) => k.slice("recordFields|".length));
  const named = ids.map((id) => ({ name: fields.get(id) ?? id, value: literal(config[`recordFields|${id}`]) }));
  const status = named.find((x) => isStatus(x.name) && typeof x.value === "string");
  const marks = status ? statusSays(String(status.value)) : null;
  const rest = named.filter((x) => !marks || x !== status).map((x) => fieldName(x.name));
  if (marks) return `Marks the ${record} as ${marks}${rest.length ? `, and saves ${and(rest)} on it` : ""}`;
  return rest.length ? `Saves ${and(rest)} on the ${record} in Clay's Audiences` : `Saves the ${record} in Clay's Audiences`;
}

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
  // Only what the draft itself shows is judged here. What a function or an agent does was read in Clay for the review.
  const own = stepsNow(graph, { switches: [], readOnly: [], client: play.client, play: play.id, twin: f.config.clay === "twin", read: () => undefined });
  const out = own.flatMap(({ id, name, writes }): { id: string; step: string; does: string }[] => {
    const known = writes.filter(isKnown);
    if (!known.length) return [];
    const does = known.every((w) => STAYS_IN_CLAY.has(w.kind)) ? savedBy(nodes.get(id)!, names) : and([...new Set(known.filter((w) => !STAYS_IN_CLAY.has(w.kind)).map((w) => outward(w.why)))]);
    return [{ id, step: name, does }];
  });
  const told = new Set(out.map((x) => x.id));
  const seen = opened ?? draftSteps(f, play);
  const others = seen.steps.filter((s) => s.why && !s.gone && !told.has(s.id)).map((s) => ({ id: s.id, step: s.name, does: outward(s.why!) }));
  // Read out as it stands, "Creates a task for the rep" would promise what a step that stays off never does.
  const off = new Set((seen.off ?? []).filter((s) => !s.inside).map((s) => s.id));
  return [...out, ...others].map(({ id, step, does }) => said(step, off.has(id) ? `${does}, but not after publishing: this step stays off` : does));
}

/** draft-reach.ts's words for what a step does, as a sentence of its own, without what to do about it. */
const outward = (why: string): string => (why === "creates a rep task" ? TASK : why === "sends a message" ? MESSAGE : oneLine(why).split(/\. |, so it counts as a write/)[0]!.replace(/^./, (c) => c.toUpperCase()));

/** Whether two names are the same step in other words: `Rep task to seed AE` and `Rep task: seed AE`. */
const COMMON = new Set(["rep", "task", "to", "the", "write", "update", "audiences", "audience", "message", "tool", "clay"]);
const wordsIn = (s: string) => new Set((s.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter((w) => !COMMON.has(w)));
const sameStep = (a: string, b: string) => {
  const of = wordsIn(b);
  return [...wordsIn(a)].some((w) => of.has(w));
};

type Kind = "audiences" | "task" | "message" | "outside";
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
function kindOf(item: PlanNode): Kind | null {
  const kind = nodeKind(item.text);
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
  const does = (kind: Kind, name: string, item?: PlanNode): WriteSaid => {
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
  const kindsTold = new Map<Kind, string[]>();
  for (const { name, type } of parsePlanNodeTable(plan)?.nodes ?? []) {
    // A step before it may name it too, as where it goes on.
    const item = items.find((x) => nameOf(x)?.toLowerCase() === name.toLowerCase()) ?? items.find((x) => nodeKind(x.text) !== "conditional" && x.text.toLowerCase().includes(name.toLowerCase()));
    const kind = /rep task/i.test(type ?? "") ? "task" : /^message/i.test(type ?? "") ? "message" : ((item && kindOf(item)) ?? (/^(?:(?:write|update)(?: to)? )?audiences?:/i.test(name) ? "audiences" : null));
    if (!kind) continue;
    if (item) taken.add(item);
    kindsTold.set(kind, [...(kindsTold.get(kind) ?? []), name]);
    out.push(does(kind, name, item));
  }
  for (const item of items) {
    const kind = taken.has(item) ? null : kindOf(item);
    if (!kind || (kindsTold.get(kind) ?? []).some((name) => sameStep(name, item.text))) continue;
    out.push(does(kind, oneLine(nameOf(item) ?? item.text.split(/[.;:]\s/)[0]!).slice(0, 80), item));
  }
  return out;
}

/** Every step that writes or sends, for the gate the play is at, each as one sentence ready to be read out. */
export const writesSaid = (f: Factory, play: PlayState, gate: "A" | "B", opened?: DraftSteps): WriteSaid[] =>
  play.deliverable !== "workflow" ? [] : gate === "A" ? plannedWrites(f, play) : builtWrites(f, play, opened);
