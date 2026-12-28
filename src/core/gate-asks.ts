import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { loadResources } from "../clay/resources.ts";
import { type AgreedAtGate, agreedAtGate } from "./agreed.ts";
import { type AgreedSays, agreedSays, notInPlan } from "./agreed-words.ts";
import { writeSignedRecord } from "./artifacts.ts";
import { consentsAtA } from "./consents.ts";
import { type CutCount, cutLine, emptyCuts, expectsNone, loadCutCounts } from "./cuts.ts";
import { type Factory, loadClient } from "./factory.ts";
import { type GateDecision, saidInClarify, settledInClarify } from "./gate-decisions.ts";
import { planFieldBudget } from "./field-budget.ts";
import { decisionLine, fieldMapToken, gateHash, keptTables, keptTodos, keptWaiver, missingGold, type OpenDecision, openDecisions, rejectCommand, withoutGold } from "./gates.ts";
import { holdoutsDecision, holdoutsDecisionLine } from "./decisions.ts";
import { sha256 } from "./fsutil.ts";
import { canonical, verifyRecord } from "./integrity.ts";
import { buildsFunction } from "./pipeline.ts";
import { NAMES_NO_RISK, planRisks, RISKS_UNSAID, risksSaid } from "./plan-risks.ts";
import { type PlayRef, playDir } from "./play.ts";
import { NO_REPS, nothingHandedOff, type RepShown, repsShown } from "./play-reps.ts";
import { changeCommand, loadQuestions, questionsPrint } from "./questions.ts";
import { oneLine, visible } from "./reasons.ts";
import { todoText } from "./review.ts";
import { passedOver, undecidedText } from "./saved-lists.ts";
import type { AcceptedByYes, Covered, PlayState } from "./schemas.ts";
import { applySetup, loadPrereqs, pendingBuildTodos, type SavedAudienceChange } from "./setup.ts";

/**
 * Everything Gate A needs from the person, in one place (ORCHID-739). A real play took six visits, because each
 * approval was refused for the next thing missing. `gw show`, the refusal of an approval, `next`, the popup and the
 * board all read this list, so the person sees all of it at once and one command answers all of it.
 *
 * Nothing here decides: `decideGate` does, and it asks for each consent by its own flag. What a yes covers with no flag
 * (`Covered`) goes into the hash the person approves with, so a yes never covers something they weren't shown.
 */

export type ConsentFlag = "--ack-todo" | "--allow-table" | "--waive-field-map" | "--update-audience" | "--without-list";

export interface GateAsk {
  kind: "decision" | "todo" | "table" | "field_map" | "audience" | "list";
  /** What saying yes means, on one line. */
  text: string;
  /** A decision: the number or key a ruling on it starts with, and whether "as recommended" answers it. */
  decision?: { name: string; recommended: boolean };
  /** A consent: the flag that gives it, and nothing else does. */
  flag?: { name: ConsentFlag; value: string };
  /** A saved audience: which filter the person was shown, and the one it is replaced with. The approval replaces no other. */
  change?: { saved: string; reviewed: string; reach?: string };
}

/** Something the person allowed before the play went back to Plan by itself, which their next approval gives again. */
export interface KeptConsent { kind: "gold" | "todo" | "table"; key: string; text: string }

export interface GateAList {
  /** What the plan itself says could leave the person with nothing: Build stopping, nothing sent, nothing found. One line saying so when the plan doesn't say. */
  risks: string[];
  /** Whether the plan names those risks, names none, or doesn't say. Absent for a kind of play that has none to name. */
  risksSaid?: ReturnType<typeof risksSaid>;
  /** Whether everything they asked for or agreed to is in the plan, and what isn't. `change` sends the plan back for it. Absent for a kind of play with no plan. */
  agreed?: AgreedAtGate & { change?: string };
  /** The same in words, ready to be read out. */
  agreedSays?: AgreedSays;
  /** What leaves every row with nobody until the person does it, in the words that lead the review (nothingHandedOff). Approving doesn't wait for it. */
  waits: { key: string; text: string }[];
  /** Who a yes saves as the client's reps, and who gets whose work, in full. On the list itself, so no command that approves it is printed without them. */
  reps: RepShown[];
  /** Whether a screen before this one is on record to compare them with. */
  repsSeen: boolean;
  /** What the approval must answer, one by one. */
  asks: GateAsk[];
  /** What approving accepts with no flag and no words. */
  accepts: AcceptedByYes[];
  /** What the plan says they decided in Clarify, so it isn't asked: each with their answer, and how to change them. */
  settled: { lines: string[]; change: string } | null;
  /** What they allowed before the play went back to Plan by itself, and approving gives again. */
  kept: KeptConsent[];
  /** The checks that need past results nobody has given, by id. */
  lacking?: string[];
  /** The client's standing decision to go ahead without them, where this approval rests on it. */
  standing?: string;
}

export const coveredBy = (list: GateAList): Covered => ({
  risks: list.risks,
  waits: list.waits.map((x) => x.text),
  // Only when there is some, so the hash of a gate without any stays what an older gw showed.
  ...(notInPlan(list.agreedSays).length ? { leftOut: notInPlan(list.agreedSays) } : {}),
  settled: list.settled?.lines ?? [],
  accepts: list.accepts,
  kept: list.kept,
  audiences: list.asks.flatMap((a) => (a.change ? [{ id: a.flag!.value, ...a.change }] : [])),
});
export const coversNothing = (c: Covered): boolean => Object.values(c).every((x) => !x.length);

// Nothing the person says yes to is cut short: a condition at its end is what they have to see.
const stop = (s: string) => oneLine(s).replace(/[.\s]+$/, "");

/** The planner's words reach a terminal from here, in a view or a refusal, so no line on the list can carry a control character. */
const clean = <T extends object>(items: readonly T[], key: keyof T): T[] => items.map((x) => ({ ...x, [key]: visible(String(x[key])) }));

/**
 * What each consent the plan needs says yes to: to-dos Build needs, tables, duplicate fields, saved audiences, opt-out lists it leaves out. One the
 * person gave for this same to-do or table, before the play went back to Plan by itself, isn't asked again.
 */
export function consentAsks(f: Factory, play: PlayState): GateAsk[] {
  if (play.deliverable !== "workflow") return [];
  const prereqs = loadPrereqs(playDir(f, play));
  const map = prereqs?.fieldMapRequest ?? [];
  const whole = todoText(f, play);
  const todos = pendingBuildTodos(f, play);
  const [seen, allowed] = [keptTodos(play, todos), keptTables(f, play)];
  return clean<GateAsk>([
    ...todos.filter((x) => !seen.includes(x.key)).map((x): GateAsk => ({ kind: "todo", flag: { name: "--ack-todo", value: x.key }, text: `${x.key}: Build stops until you do this: ${whole(x.what)}` })),
    ...(prereqs?.existingTables ?? []).filter((use) => !allowed.includes(use)).map((use): GateAsk => ({ kind: "table", flag: { name: "--allow-table", value: use }, text: `${use}: ${use.startsWith("source:") ? "the workflow reads this table's rows" : "you import a CSV into this table by hand"}` })),
    ...(map.length ? [{ kind: "field_map", flag: { name: "--waive-field-map", value: fieldMapToken(f, play, gateHash(f, play, "A"), map) }, text: `approving creates new fields that duplicate ones the client has: ${map.map((r) => `"${oneLine(r.field)}" (fields.${r.concept}: ${stop(r.reason)})`).join("; ")}` } satisfies GateAsk] : []),
    ...loadAudienceChanges(f, play).map((c): GateAsk => ({ kind: "audience", flag: { name: "--update-audience", value: c.id }, change: { saved: c.saved, reviewed: c.reviewed, ...(c.reach ? { reach: c.reach } : {}) }, text: `approving changes a saved audience: ${c.lines.map((l) => oneLine(l)).join("; ")}` })),
    ...passedOver(f, play).undecided.map((x): GateAsk => ({ kind: "list", flag: { name: "--without-list", value: x.list }, text: undecidedText(f, play, x) })),
  ], "text");
}

const decisionAsk = (d: OpenDecision): GateAsk => ({ kind: "decision", decision: { name: d.name, recommended: d.follow }, text: `${decisionLine(d)}${d.earlier ? `. ${d.earlier}` : ""}` });

const settledLine = (d: GateDecision) => `${/[.?!"]$/.test(d.question) ? d.question : `${d.question}.`} ${saidInClarify(d.clarify!).replace(/^y/, "Y")}. The plan: ${stop(d.pick!.what)}`;

const RUNS_ON_NONE = { source: "the workflow runs on nobody until it has some", suppression: "it excludes nobody" } as Record<string, string>;
const emptyMeans = (c: CutCount) => RUNS_ON_NONE[c.role] ?? "it holds nobody";

/** The new fields the plan's field-budget request is for, as the gate shows them: none when it asks for none, or needs none. */
export function shownFields(f: Factory, play: PlayState): string[] {
  const dir = playDir(f, play);
  const prereqs = play.deliverable === "workflow" ? loadPrereqs(dir) : null;
  if (!prereqs?.fieldBudgetRequest) return [];
  const { total } = planFieldBudget(dir, prereqs.fields, `${play.client}/${play.id}`);
  return total.length > f.config.maxNewFieldsPerPlay ? total : [];
}

/** What approving accepts by itself: each is shown before the person approves, and recorded as shown, never as their words. */
export function acceptedByYes(f: Factory, play: PlayState): AcceptedByYes[] {
  const dir = playDir(f, play);
  const out: AcceptedByYes[] = [];
  if ((play.deliverable === "workflow" || buildsFunction(play.deliverable)) && existsSync(join(dir, "contract.json"))) {
    // Their own earlier reason stands for the same gap, and is shown as theirs.
    const gold = keptWaiver(f, play) ? [] : missingGold(f, play);
    if (gold.length) out.push({ kind: "gold", what: `no gold data: ${gold.join("; ")}. Verify can't prove ${gold.length === 1 ? "it" : "them"}, and Gate B asks you for a reason` });
  }
  if (play.deliverable !== "workflow") return out;
  const fields = shownFields(f, play);
  if (fields.length) out.push({ kind: "field_budget", what: `${fields.length} new fields, over this factory's limit of ${f.config.maxNewFieldsPerPlay}: ${fields.map(oneLine).join(", ")}. The plan's reason: ${stop(loadPrereqs(dir)!.fieldBudgetRequest!)}` });
  for (const c of emptyCuts(loadCutCounts(dir)).filter(expectsNone)) out.push({ kind: "empty_cut", what: `${cutLine(c)}: ${emptyMeans(c)}` });
  return out;
}

/** What the person's earlier approval still gives. Each is on the list, because the next yes gives it again. */
function keptConsents(f: Factory, play: PlayState): KeptConsent[] {
  if (play.deliverable !== "workflow") return [];
  const waiver = keptWaiver(f, play);
  return [
    ...(waiver ? [{ kind: "gold" as const, key: "gold", text: `no gold data (your reason: ${oneLine(waiver)})` }] : []),
    ...keptTodos(play, pendingBuildTodos(f, play)).map((key) => ({ kind: "todo" as const, key, text: `you have seen the to-do ${key}` })),
    ...keptTables(f, play).map((key) => ({ kind: "table" as const, key, text: `the table use ${key}` })),
  ];
}

/** The same with every text in it safe to show. */
const allVisible = <T>(x: T): T => (typeof x === "string" ? visible(x) : Array.isArray(x) ? x.map(allVisible) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).map(([k, v]) => [k, allVisible(v)])) : x) as T;

function agreedNow(f: Factory, play: PlayState, dir: string): Pick<GateAList, "agreed" | "agreedSays"> {
  const agreed = allVisible(agreedAtGate(dir, play.idea));
  const says = agreedSays(agreed);
  return { agreed: says.marked.length ? { ...agreed, change: rejectCommand(f, play, "A", "", {}) } : agreed, agreedSays: says };
}

/** `repsBefore`: who the last screen said the reps are, by owner ID, to mark what is another way now. */
export function gateAList(f: Factory, play: PlayState, repsBefore?: Readonly<Record<string, string>>): GateAList {
  const asks = [...openDecisions(f, play).filter((d) => d.asked).map(decisionAsk), ...consentAsks(f, play)];
  const named = new Set(asks.flatMap((a) => (a.kind === "todo" ? [a.flag!.value] : [])));
  // One that Build needs is asked for by name, so it isn't said twice.
  const waits = nothingHandedOff(f, play).filter((x) => !named.has(x.key));
  const kept = settledInClarify(playDir(f, play), play.deliverable);
  const settled = kept.length ? { lines: kept.map(settledLine), change: changeCommand(f, play, `${kept[0]!.clarify!.id}: <your answer>`, { answers: true, from: { print: questionsPrint(loadQuestions(f, play)) } }) } : null;
  const dir = playDir(f, play);
  const lacking = play.deliverable === "workflow" || buildsFunction(play.deliverable) ? withoutGold(f, play) : [];
  const standing = lacking.length && !keptWaiver(f, play) ? holdoutsDecision(f, play.client) : null;
  return {
    ...(lacking.length ? { lacking } : {}),
    ...(standing ? { standing: visible(holdoutsDecisionLine(standing)) } : {}),
    ...(play.deliverable === "workflow" ? { risks: planRisks(dir).map(visible), risksSaid: risksSaid(dir), ...agreedNow(f, play, dir) } : { risks: [] }),
    waits: clean(waits, "text"), reps: clean(repsShown(f, play, repsBefore), "text"), repsSeen: repsBefore !== undefined, asks: clean(asks, "text"), accepts: clean(acceptedByYes(f, play), "what"), kept: clean(keptConsents(f, play), "text"),
    settled: settled && { ...settled, lines: settled.lines.map(visible) },
  };
}

const NEEDS_NOTHING = "Gate A needs nothing from you but your approval.";

export interface AskLine { text: string; tone?: "heading" | "warn" | "dim" }

/** The plan's own risks, for the top of the review. */
export function riskLines({ risks, risksSaid }: Pick<GateAList, "risks" | "risksSaid">): AskLine[] {
  if (risksSaid === "none") return [{ text: NAMES_NO_RISK, tone: "dim" }];
  if (risksSaid === "unsaid") return [{ text: `${RISKS_UNSAID}.`, tone: "warn" }];
  return risks.length ? [{ text: "Before you approve, the plan itself says:", tone: "heading" }, ...risks.map((x): AskLine => ({ text: `  ${x}`, tone: "warn" }))] : [];
}

/** What of theirs isn't in the plan, or that everything is named there: no more than was checked, which is that the plan names a place. */
export function agreedLines({ agreed, agreedSays: says }: Pick<GateAList, "agreed" | "agreedSays">): AskLine[] {
  if (!agreed || !says) return [];
  return [
    { text: says.count, tone: { unchecked: "warn", all: "dim", some: "heading" }[agreed.state] as AskLine["tone"] },
    ...says.marked.map((x): AskLine => ({ text: `  ${x}`, tone: "warn" })),
    // Nothing anybody could change in the plan, so it is said and not marked.
    ...says.facts.map((x): AskLine => ({ text: `  ${x}` })),
    ...(agreed.change ? [{ text: `  To have one of these in the plan, send it back and name it: ${agreed.change}`, tone: "dim" as const }] : []),
  ];
}

const keptLine = (kept: readonly KeptConsent[]): AskLine[] => (kept.length ? [{ text: `Kept from your earlier approval: ${kept.map((x) => x.text).join("; ")}` }] : []);

/** Who a yes saves and who gets whose work. Those a person confirmed and who get their own are left out only where the last screen said the same. */
const repLines = (reps: readonly RepShown[], seen: boolean): AskLine[] => {
  const told = reps.filter((x) => x.kind !== "listed" || x.changed || !seen);
  return told.length ? [{ text: "Who gets the work, and whom a yes saves:", tone: "heading" }, ...told.map((x): AskLine => ({ text: `  ${x.text}`, tone: x.kind === "listed" && !x.changed ? undefined : "warn" }))] : [];
};

/** The list as every view shows it. `below`: the risks, what isn't in the plan, what holds every row and the reps stand at the top of the review, so they aren't said twice. */
export function askLines(list: GateAList, below = false): AskLine[] {
  const { waits, asks, accepts, settled, kept, standing } = list;
  const lines: AskLine[] = below ? [] : [...waits.map((x): AskLine => ({ text: x.text, tone: "warn" })), ...repLines(list.reps, list.repsSeen), ...riskLines(list), ...agreedLines(list)];
  const n = asks.length;
  lines.push({ text: n ? `Gate A needs your yes to ${n === 1 ? "this" : `these ${n}`}:` : NEEDS_NOTHING, tone: "heading" });
  for (const a of asks) lines.push({ text: `  ${a.text}`, tone: a.kind === "decision" ? undefined : "warn" });
  if (settled) lines.push({ text: "Not asked, because the plan keeps your answer from Clarify:", tone: "heading" }, ...settled.lines.map((x): AskLine => ({ text: `  ${x}` })), { text: `  ${settled.change}`, tone: "dim" });
  lines.push(...keptLine(kept));
  const also = [...accepts.map((x) => x.what), ...(standing ? consentsAtA(list, "all").filter((x) => x.in === "holdoutsDecision").map((x) => x.text) : [])];
  if (also.length) lines.push({ text: "Approving also accepts:", tone: "heading" }, ...also.map((text): AskLine => ({ text: `  ${text}` })));
  return lines;
}

/** What a yes would cover that the person hasn't said themselves, as lines for a refusal: the same words as the list. */
export function coveredLines(list: GateAList, given: { waiveGold?: string; waiveFieldBudget?: string; ackTodos?: string[]; allowTables?: string[]; repsNamed?: boolean; savesReps?: boolean }): string[] {
  const said = (xs: string[] | undefined, key: string) => Boolean(xs?.some((x) => x.trim() === key));
  const kept = list.kept.filter((x) => !(x.kind === "gold" ? given.waiveGold?.trim() : said(x.kind === "todo" ? given.ackTodos : given.allowTables, x.key)));
  const accepts = list.accepts.filter((x) => !(x.kind === "gold" ? given.waiveGold?.trim() : x.kind === "field_budget" && given.waiveFieldBudget));
  // Naming the reps in this very approval, or taking the names Clay gave, is what that line asks for.
  const waits = list.waits.filter((x) => !(x.key === NO_REPS && (given.repsNamed || given.savesReps)));
  // Whom Clay names is saved by this yes, unless their own answer says otherwise.
  const saves = !given.repsNamed && given.savesReps !== false;
  const reps = list.reps.filter((x) => (x.kind === "saves" ? saves : x.changed || (x.kind === "left" && !list.repsSeen)));
  const theirs = notInPlan(list.agreedSays).length ? { agreed: list.agreed, agreedSays: list.agreedSays } : null;
  if (!list.risks.length && !theirs && !waits.length && !reps.length && !list.settled && !kept.length && !accepts.length) return [];
  return askLines({ risks: list.risks, risksSaid: list.risks.length ? list.risksSaid : undefined, ...theirs, waits, reps, repsSeen: list.repsSeen, asks: [], settled: list.settled, kept, accepts }).filter((l) => l.text !== NEEDS_NOTHING).map((l) => l.text);
}

/** The --comment that answers every decision: their recommendation, or a place for the person's own ruling where there is none. */
export function rulingsFor(asks: readonly GateAsk[]): string {
  const open = asks.flatMap((a) => a.decision ?? []);
  const own = open.filter((d) => !d.recommended);
  return [...own.map((d) => `${d.name}: <your ruling>`), ...(open.length > own.length ? [own.length ? "rest as recommended" : "all as recommended"] : [])].join("\n");
}

/** The consents an approval was given, by flag. */
export interface Consents { ackTodos?: string[]; allowTables?: string[]; updateAudiences?: string[]; withoutLists?: string[]; waiveFieldMap?: string }

const LISTS = { "--ack-todo": "ackTodos", "--allow-table": "allowTables", "--update-audience": "updateAudiences", "--without-list": "withoutLists" } as const;

/** The consents a list asks for that `given` lacks. */
export const missingConsents = (asks: readonly GateAsk[], given: Consents): GateAsk[] =>
  asks.filter(({ flag }) => flag && (flag.name === "--waive-field-map" ? given.waiveFieldMap !== flag.value : !given[LISTS[flag.name]]?.some((v) => v.trim() === flag.value)));

/** `given` with a yes to each of `asks`: only for a command that is printed beside them, or after the person said yes to them on screen. */
export function withConsents(asks: readonly GateAsk[], given: Consents = {}): Consents {
  const out: Consents = {};
  for (const [name, key] of Object.entries(LISTS) as [ConsentFlag, (typeof LISTS)[keyof typeof LISTS]][]) {
    const values = [...new Set([...(given[key] ?? []), ...asks.flatMap((a) => (a.flag?.name === name ? [a.flag.value] : []))])];
    if (values.length) out[key] = values;
  }
  const token = asks.find((a) => a.flag?.name === "--waive-field-map")?.flag!.value ?? given.waiveFieldMap;
  return token === undefined ? out : { ...out, waiveFieldMap: token };
}

// ---------------------------------------------------------------------------------------------------------------------
// Saved audiences approving would change, read in Clay when the play reaches the gate

const AUDIENCE_CHANGES = "audience-changes.json";
export const AudienceChanges = z.object({
  /** The reviewed artifacts these were read for: a changed plan has none until the gate reads them again. */
  hash: z.string(),
  changes: z.array(z.object({ id: z.string(), lines: z.array(z.string()), /** Fingerprints of the saved filter these lines show, and of the one that replaces it. */ saved: z.string(), reviewed: z.string(), /** And of the live plays they name, when there are any. */ reach: z.string().optional() })),
  mac: z.string().optional(),
});

/**
 * The filters can list who opted out, so these lines stay in `.greenware/`, which git ignores and no stage reads, like
 * the filters themselves (kept-filter.ts). Another machine has none: its approval reads Clay, and is refused with the list.
 */
export const audienceChangesPath = (f: Factory, ref: PlayRef): string => join(f.root, ".greenware", "audience-changes", ref.client, `${ref.id}.json`);

/** What a filter is, for telling whether it is still the one the person was shown. */
export const filterMark = (filter: unknown): string => sha256([canonical(filter ?? null)]);

/** The same for the live plays a change reaches; none when it reaches none. */
export const reachMark = (reach: readonly string[]): string | undefined => (reach.length ? sha256([canonical(reach)]) : undefined);

/** Keep what approving would change in saved audiences, read just now, for the list to show. */
export function noteAudienceChanges(f: Factory, play: PlayState, changes: readonly SavedAudienceChange[]): void {
  writeSignedRecord(f, audienceChangesPath(f, play), AUDIENCE_CHANGES, { hash: gateHash(f, play, "A"), changes: changes.map(({ id, lines, saved, reviewed, reach }) => ({ id, lines, saved: filterMark(saved), reviewed: filterMark(reviewed), ...(reach.length ? { reach: reachMark(reach) } : {}) })) });
}

/** The same changes, for a gate whose own words changed and nothing the filters are in. */
export function moveAudienceChanges(f: Factory, play: PlayState, before: string, after: string): void {
  const p = audienceChangesPath(f, play);
  if (!existsSync(p) || before === after) return;
  const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
  const parsed = AudienceChanges.safeParse(raw);
  if (parsed.success && verifyRecord(f.root, raw) && parsed.data.hash === before) writeSignedRecord(f, p, AUDIENCE_CHANGES, { hash: after, changes: parsed.data.changes });
}

/** Signed, because the person says yes to what it says. The approval reads Clay again before it changes anything. */
function loadAudienceChanges(f: Factory, play: PlayState): z.infer<typeof AudienceChanges>["changes"] {
  const p = audienceChangesPath(f, play);
  if (!existsSync(p)) return [];
  try {
    const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
    const parsed = AudienceChanges.safeParse(raw);
    return parsed.success && verifyRecord(f.root, raw) && parsed.data.hash === gateHash(f, play, "A") ? parsed.data.changes : [];
  } catch {
    return [];
  }
}

/**
 * Read what approving would change in saved audiences, so the gate asks about it with everything else. No call to Clay
 * when the plan reuses none this client has. What can't be read now is left for the approval, which says why.
 */
export function previewAudienceChanges(f: Factory, play: PlayState & PlayRef): void {
  const dir = playDir(f, play);
  rmSync(audienceChangesPath(f, play), { force: true });
  const planned = loadPrereqs(dir)?.audiences ?? [];
  if (!planned.length) return;
  const known = loadResources(f, loadClient(f, play.client)).filter((r) => r.kind === "audience");
  if (!planned.some((a) => a.id || known.some((k) => k.name === a.name))) return;
  try {
    const hash = gateHash(f, play, "A");
    applySetup(f, play, hash, undefined, [], {
      preview: (changes) => {
        if (changes.length) noteAudienceChanges(f, play, changes);
      },
    });
  } catch {
    // The approval reads it again, and refuses with the reason.
  }
}
