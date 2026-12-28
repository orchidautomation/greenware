import type { GateAList } from "./gate-asks.ts";
import { oneLine } from "./reasons.ts";
import type { AcceptedByYes, Approval } from "./schemas.ts";

/**
 * What an approval takes on, one by one, as its signed record holds it (ORCHID-793). There is one list of it: `decideGate`
 * writes the record from it, the gate's YOUR ANSWER section shows it for an approval that says yes to everything, and the
 * question at a terminal names it for the approval as it was typed. So neither can leave out something that gets signed.
 */
export interface Consent {
  /** The field of the signed approval that holds it. */
  in: keyof Approval;
  id: string;
  /** In a few words, for the question that takes the yes. */
  short: string;
  /** As the gate shows it. */
  text: string;
  /** Said yes to before the play went back to Plan by itself, and given again. */
  kept?: true;
  accepted?: AcceptedByYes;
  off?: StepOff;
}
interface StepOff { id: string; name: string; why: string }

/** What the approval was given, by the names decideGate knows it by. */
export interface Given {
  waiveGold?: string; waiveFieldBudget?: string; waiveFieldMap?: string; ackTodos?: string[]; allowTables?: string[]; updateAudiences?: string[]; withoutLists?: string[];
  acceptFailed?: string; acceptUnverified?: string; ackLive?: string[]; ackNoStandards?: boolean;
}

const gave = (given: Given | "all", list: string[] | undefined, id: string): boolean => given === "all" || !!list?.some((x) => x.trim() === id);
const said = (given: Given | "all", words: string | undefined): boolean => given === "all" || !!words?.trim();
const without = (ids: readonly string[] = []): string => `${ids.length ? ids.join(", ") : "the checks that need them"} without past results`;

/** Gate A. `given`: "all" for an approval that says yes to everything the list asks. */
export function consentsAtA(list: GateAList, given: Given | "all"): Consent[] {
  const d: Given = given === "all" ? {} : given;
  const gold = without(list.lacking);
  const waived = d.waiveGold?.trim();
  const todo = (id: string, text: string, kept?: true): Consent => ({ in: "acknowledgedTodos", id, short: `${id} not done`, text, ...(kept ? { kept } : {}) });
  const table = (id: string, text: string, kept?: true): Consent => ({ in: "tableConsent", id, short: `the use of ${id}`, text, ...(kept ? { kept } : {}) });
  const audience = (id: string, text: string): Consent => ({ in: "updatedAudiences", id, short: `a change to the saved audience ${id}`, text });
  const listOut = (id: string, text: string): Consent => ({ in: "withoutLists", id, short: `the opt-out list ${id} not applied`, text });
  const asked = list.asks.flatMap((a): Consent[] => {
    const id = a.flag?.value;
    if (id === undefined) return [];
    if (a.kind === "todo") return gave(given, d.ackTodos, id) ? [todo(id, a.text)] : [];
    if (a.kind === "table") return gave(given, d.allowTables, id) ? [table(id, a.text)] : [];
    if (a.kind === "audience") return gave(given, d.updateAudiences, id) ? [audience(id, a.text)] : [];
    if (a.kind === "list") return gave(given, d.withoutLists, id) ? [listOut(id, a.text)] : [];
    return given === "all" || d.waiveFieldMap === id ? [{ in: "fieldMapWaiver", id, short: "new fields that duplicate ones the client has", text: a.text }] : [];
  });
  return [
    ...(waived && list.lacking?.length ? [{ in: "waiveGold" as const, id: "gold", short: gold, text: `no gold data (your reason: ${oneLine(waived)})` }] : []),
    ...asked,
    // One named that the list doesn't ask about has the reviewed filter already. The record keeps that it was named.
    ...(d.updateAudiences ?? []).filter((id) => !asked.some((x) => x.in === "updatedAudiences" && x.id === id.trim())).map((id) => audience(id, `the saved audience ${id}`)),
    // One they decided about before, and named again.
    ...(d.withoutLists ?? []).filter((id) => !asked.some((x) => x.in === "withoutLists" && x.id === id.trim())).map((id) => listOut(id, `the saved opt-out list ${id} doesn't apply to this play`)),
    ...list.kept.flatMap((x): Consent[] => (x.kind === "todo" ? [todo(x.key, x.text, true)] : x.kind === "table" ? [table(x.key, x.text, true)] : waived ? [] : [{ in: "waiveGold", id: "gold", short: gold, text: x.text, kept: true }])),
    ...list.accepts.flatMap((accepted): Consent[] => {
      const { kind, what } = accepted;
      if (kind === "gold") return waived ? [] : [{ in: "acceptedByYes", id: kind, short: gold, text: what, accepted }];
      if (kind === "field_budget") return [{ in: d.waiveFieldBudget ? "fieldBudgetWaiver" : "acceptedByYes", id: kind, short: what.split(": ")[0]!, text: what, accepted }];
      return [{ in: "acceptedByYes", id: what, short: what, text: what, accepted }];
    }),
    ...(list.standing && !waived ? [{ in: "holdoutsDecision" as const, id: "gold", short: `${gold}, by the client's standing decision`, text: `${gold}. ${list.standing}` }] : []),
  ];
}

/** What Gate B's approval can be about, as the gate has it now. */
export interface OpenAtB {
  failed: readonly string[];
  unverified: readonly string[];
  /** The checks that didn't pass and that the client's standing decision covers, and that decision. */
  standing: { ids: readonly string[]; line: string } | null;
  /** No client rule applies to the plan. */
  noStandards: boolean;
  siblings: readonly { id: string }[];
  /** The open to-dos somebody may publish without. */
  todos: readonly { key: string; holds?: boolean }[];
  /** The saved opt-out lists it doesn't apply and nobody decided about, with what a yes says of each. */
  lists: readonly { list: string; text: string }[];
  /** The steps that stay off after publishing. */
  off: readonly StepOff[];
}

/** Gate B. */
export function consentsAtB(open: OpenAtB, given: Given | "all"): Consent[] {
  const d: Given = given === "all" ? {} : given;
  const live = given === "all" ? open.siblings.map((s) => s.id) : d.ackLive ?? [];
  const todos = given === "all" ? open.todos.filter((x) => x.holds !== false) : [...new Set((d.ackTodos ?? []).map((x) => x.trim()))].flatMap((key) => open.todos.filter((x) => x.key === key));
  return [
    ...(said(given, d.acceptFailed) ? open.failed.map((id): Consent => ({ in: "acceptFailed", id, short: `${id} failed`, text: `${id} failed` })) : []),
    ...(said(given, d.acceptUnverified) ? open.unverified.map((id): Consent => ({ in: "acceptUnverified", id, short: `${id} not confirmed`, text: `${id} not confirmed on real records` })) : []),
    ...((given === "all" ? open.noStandards : d.ackNoStandards) ? [{ in: "acknowledgedNoStandards" as const, id: "standards", short: "no client standards", text: "no client rules checked" }] : []),
    ...live.map((id): Consent => ({ in: "acknowledgedLive", id, short: `${id} staying live too`, text: `${id} stays live too` })),
    ...todos.map(({ key }): Consent => ({ in: "acknowledgedTodos", id: key, short: `${key} not done`, text: `${key} isn't done` })),
    ...(open.standing ? [{ in: "holdoutsDecision" as const, id: "gold", short: `${open.standing.ids.join(", ")} not passed, by the client's standing decision`, text: `${open.standing.ids.join(", ")} not passed. ${open.standing.line}` }] : []),
    ...open.lists.map(({ list, text }): Consent => ({ in: "savedLists", id: list, short: `the opt-out list ${list} not applied`, text })),
    ...open.off.map(({ id, name, why }): Consent => ({ in: "staysOff", id, short: `"${oneLine(name)}" staying off`, text: `"${oneLine(name)}" stays off after publishing: ${oneLine(why)}`, off: { id, name, why } })),
  ];
}
