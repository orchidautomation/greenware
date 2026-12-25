import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { loadResources } from "../clay/resources.ts";
import { writeSignedRecord } from "./artifacts.ts";
import { type CutCount, cutLine, emptyCuts, expectsNone, loadCutCounts } from "./cuts.ts";
import { type Factory, loadClient } from "./factory.ts";
import { type GateDecision, saidInClarify, settledInClarify } from "./gate-decisions.ts";
import { planFieldBudget } from "./field-budget.ts";
import { decisionLine, fieldMapToken, gateHash, keptTables, keptTodos, keptWaiver, missingGold, type OpenDecision, openDecisions } from "./gates.ts";
import { verifyRecord } from "./integrity.ts";
import { holdsEveryRow, openTodos, rawPrereqs } from "./open-settings.ts";
import { buildsFunction } from "./pipeline.ts";
import { planRisks } from "./plan-risks.ts";
import { type PlayRef, playDir } from "./play.ts";
import { changeCommand } from "./questions.ts";
import { oneLine } from "./reasons.ts";
import { todoText } from "./review.ts";
import type { AcceptedByYes, PlayState } from "./schemas.ts";
import { applySetup, loadPrereqs, pendingBuildTodos, personTodos } from "./setup.ts";

/**
 * Everything Gate A needs from the person, in one place (ORCHID-739). A real play took six visits, because each
 * approval was refused for the next thing missing. `gw show`, the refusal of an approval, `next`, the popup and the
 * board all read this list, so the person sees all of it at once and one command answers all of it.
 *
 * Nothing here decides: `decideGate` does, and it asks for each consent by its own flag.
 */

export type ConsentFlag = "--ack-todo" | "--allow-table" | "--waive-field-map" | "--update-audience";

export interface GateAsk {
  kind: "decision" | "todo" | "table" | "field_map" | "audience";
  /** What saying yes means, on one line. */
  text: string;
  /** A decision: the number or key a ruling on it starts with, and whether "as recommended" answers it. */
  decision?: { name: string; recommended: boolean };
  /** A consent: the flag that gives it, and nothing else does. */
  flag?: { name: ConsentFlag; value: string };
}

export interface GateAList {
  /** What the plan itself says could leave the person with nothing: Build stopping, nothing sent, nothing found. */
  risks: string[];
  /** To-dos that hold every row until the person does them. Shown first; approving doesn't wait for them. */
  waits: { key: string; text: string }[];
  /** What the approval must answer, one by one. */
  asks: GateAsk[];
  /** What approving accepts with no flag and no words. */
  accepts: AcceptedByYes[];
  /** What the plan says they decided in Clarify, so it isn't asked: each with their answer, and how to change them. */
  settled: { lines: string[]; change: string } | null;
}

// Nothing the person says yes to is cut short: a condition at its end is what they have to see.
const stop = (s: string) => oneLine(s).replace(/[.\s]+$/, "");

/**
 * What each consent the plan needs says yes to: to-dos Build needs, tables, duplicate fields, saved audiences. One the
 * person gave for this same to-do or table, before the play went back to Plan by itself, isn't asked again.
 */
export function consentAsks(f: Factory, play: PlayState): GateAsk[] {
  if (play.deliverable !== "workflow") return [];
  const prereqs = loadPrereqs(playDir(f, play));
  const map = prereqs?.fieldMapRequest ?? [];
  const whole = todoText(f, play);
  const todos = pendingBuildTodos(f, play);
  const [seen, allowed] = [keptTodos(play, todos), keptTables(f, play)];
  return [
    ...todos.filter((x) => !seen.includes(x.key)).map((x): GateAsk => ({ kind: "todo", flag: { name: "--ack-todo", value: x.key }, text: `${x.key}: Build stops until you do this: ${whole(x.what)}` })),
    ...(prereqs?.existingTables ?? []).filter((use) => !allowed.includes(use)).map((use): GateAsk => ({ kind: "table", flag: { name: "--allow-table", value: use }, text: `${use}: ${use.startsWith("source:") ? "the workflow reads this table's rows" : "you import a CSV into this table by hand"}` })),
    ...(map.length ? [{ kind: "field_map", flag: { name: "--waive-field-map", value: fieldMapToken(f, play, gateHash(f, play, "A"), map) }, text: `approving creates new fields that duplicate ones the client has: ${map.map((r) => `"${oneLine(r.field)}" (fields.${r.concept}: ${stop(r.reason)})`).join("; ")}` } satisfies GateAsk] : []),
    ...loadAudienceChanges(f, play).map((c): GateAsk => ({ kind: "audience", flag: { name: "--update-audience", value: c.id }, text: `approving changes a saved audience: ${c.lines.map((l) => oneLine(l)).join("; ")}` })),
  ];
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

export function gateAList(f: Factory, play: PlayState): GateAList {
  const asks = [...openDecisions(f, play).filter((d) => d.asked).map(decisionAsk), ...consentAsks(f, play)];
  const named = new Set(asks.flatMap((a) => (a.kind === "todo" ? [a.flag!.value] : [])));
  const planned = play.deliverable === "workflow" ? new Map(openTodos(rawPrereqs(playDir(f, play))).map((x) => [x.key, x])) : new Map();
  const whole = todoText(f, play);
  const waits = (play.deliverable === "workflow" ? personTodos(f, play) : []).flatMap((x) => {
    const holds = x.done || x.engine || named.has(x.key) ? null : holdsEveryRow(planned.get(x.key) ?? x);
    return holds ? [{ key: x.key, text: `${x.key}: ${stop(whole(x.what))}. Until then: ${stop(whole(holds))}` }] : [];
  });
  const kept = settledInClarify(playDir(f, play), play.deliverable);
  const settled = kept.length ? { lines: kept.map(settledLine), change: changeCommand(play, `${kept[0]!.clarify!.id}: <your answer>`, { answers: true }) } : null;
  return { risks: planRisks(playDir(f, play)), waits, asks, accepts: acceptedByYes(f, play), settled };
}

export interface AskLine { text: string; tone?: "heading" | "warn" | "dim" }

/** The plan's own risks, for the top of the review. */
export const riskLines = (risks: readonly string[]): AskLine[] => (risks.length ? [{ text: "Before you approve, the plan itself says:", tone: "heading" }, ...risks.map((x): AskLine => ({ text: `  ${x}`, tone: "warn" }))] : []);

/** The list as every view shows it. */
export function askLines({ risks, waits, asks, accepts, settled }: GateAList): AskLine[] {
  const lines: AskLine[] = riskLines(risks);
  const n = asks.length;
  if (waits.length) lines.push({ text: `Nothing gets through this play until you do ${waits.length === 1 ? "this" : "these"}. You can approve first:`, tone: "heading" }, ...waits.map((x): AskLine => ({ text: `  ${x.text}`, tone: "warn" })));
  lines.push({ text: n ? `Gate A needs your yes to ${n === 1 ? "this" : `these ${n}`}:` : "Gate A needs nothing from you but your approval.", tone: "heading" });
  for (const a of asks) lines.push({ text: `  ${a.text}`, tone: a.kind === "decision" ? undefined : "warn" });
  if (settled) lines.push({ text: "Not asked, because the plan keeps your answer from Clarify:", tone: "heading" }, ...settled.lines.map((x): AskLine => ({ text: `  ${x}` })), { text: `  ${settled.change}`, tone: "dim" });
  if (accepts.length) lines.push({ text: "Approving also accepts:", tone: "heading" }, ...accepts.map((x): AskLine => ({ text: `  ${x.what}` })));
  return lines;
}

/** The --comment that answers every decision: their recommendation, or a place for the person's own ruling where there is none. */
export function rulingsFor(asks: readonly GateAsk[]): string {
  const open = asks.flatMap((a) => a.decision ?? []);
  const own = open.filter((d) => !d.recommended);
  return [...own.map((d) => `${d.name}: <your ruling>`), ...(open.length > own.length ? [own.length ? "rest as recommended" : "all as recommended"] : [])].join("\n");
}

/** The consents an approval was given, by flag. */
export interface Consents { ackTodos?: string[]; allowTables?: string[]; updateAudiences?: string[]; waiveFieldMap?: string }

const LISTS = { "--ack-todo": "ackTodos", "--allow-table": "allowTables", "--update-audience": "updateAudiences" } as const;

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

export const AUDIENCE_CHANGES = "audience-changes.json";
export const AudienceChanges = z.object({
  /** The reviewed artifacts these were read for: a changed plan has none until the gate reads them again. */
  hash: z.string(),
  changes: z.array(z.object({ id: z.string(), lines: z.array(z.string()) })),
  mac: z.string().optional(),
});

/** Signed, because the person says yes to what it says. The approval reads Clay again before it changes anything. */
function loadAudienceChanges(f: Factory, play: PlayState): z.infer<typeof AudienceChanges>["changes"] {
  const p = join(playDir(f, play), AUDIENCE_CHANGES);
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
  rmSync(join(dir, AUDIENCE_CHANGES), { force: true });
  const planned = loadPrereqs(dir)?.audiences ?? [];
  if (!planned.length) return;
  const known = loadResources(f, loadClient(f, play.client)).filter((r) => r.kind === "audience");
  if (!planned.some((a) => a.id || known.some((k) => k.name === a.name))) return;
  try {
    const hash = gateHash(f, play, "A");
    applySetup(f, play, hash, undefined, [], {
      preview: (changes) => {
        if (changes.length) writeSignedRecord(f, join(dir, AUDIENCE_CHANGES), AUDIENCE_CHANGES, { hash, changes });
      },
    });
  } catch {
    // The approval reads it again, and refuses with the reason.
  }
}
