import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import { type ClientPart, factsHash, type SheetFact, type SheetSection } from "./client-facts.ts";
import { clayText, namesSomebody, ruleText } from "./client-text.ts";
import { withoutContactDetails } from "./contact-details.ts";
import { currentDecisions, decide, isConstraintKey, parseConstraintValue } from "./decisions.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { oneLine } from "./reasons.ts";
import { approvedFacts } from "./sheet-approvals.ts";
import { impliedUses, loadStandards, parseClientJson, ProposedStandards, setStandard, type Standard, switchLine, withClientLock } from "./standards.ts";

/**
 * The rules every play for a client follows, as the client sheet's `rules` part (ORCHID-763). The facts live where they
 * always have: standards in standards.json, decisions in decisions.jsonl. This part shows them, says which ones the
 * engine checks and which stay prose, and hands a person's yes or correction to the functions that own those files.
 */

const PROPOSED_FILE = "standards.proposed.json";
/** Fact keys of client decisions, so they can't be taken for a standard's. */
const DECISION = "decision.";

/** What a rule is about, for the ones every client should have, when it has none yet. */
const CORE_RULES: Record<string, string> = {
  "customer.definition": "who counts as a customer",
  "reach.company.exclude": "which companies must never be contacted",
  "reach.person.exclude": "which people must never be contacted",
  "persona.default": "who plays look for at a company",
  "icp.company.default": "which companies are a fit",
};

/** `leftOut`: the proposal named somebody by address or number, which the rule no longer does. */
type Proposed = z.infer<typeof ProposedStandards>["standards"][number] & { leftOut: boolean };

const GUESS = /\s*[*_]{0,2}\(confirm\)[*_]{0,2}/gi;
const withoutGuessMark = (s: string) => s.replace(GUESS, "").trim();
const isGuess = (s: string) => new RegExp(GUESS.source, "i").test(s);
const plain = (s: string) => withoutGuessMark(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
/** A rule no check runs is marked, so nobody takes it for one the engine holds a plan to. */
const PROSE = "prose: a person checks it at Gate A";
const ended = (s: string) => (/[.!?:]$/.test(s) ? s : `${s}.`);

/** What research proposed, in the words the sheet shows and a yes saves: one reading for both. */
function loadProposed(f: Factory, clientId: string): Proposed[] {
  const p = join(clientDir(f, clientId), PROPOSED_FILE);
  if (!existsSync(p)) return [];
  const { domain } = loadClient(f, clientId);
  const own = domain ? [domain] : [];
  return parseClientJson(readFileSync(p, "utf8"), ProposedStandards, clientId, PROPOSED_FILE).standards.map((s) => ({
    key: s.key,
    rule: ruleText(s.rule, own),
    implementation: ruleText(s.implementation, own),
    leftOut: namesSomebody(s.rule, own),
  }));
}

function functionNames(f: Factory, clientId: string): Map<string, string> {
  try {
    const catalog = JSON.parse(readFileSync(join(clientDir(f, clientId), "functions.json"), "utf8")) as { functions?: Array<{ id?: unknown; name?: unknown }> };
    return new Map((catalog.functions ?? []).flatMap((x) => (typeof x.id === "string" && typeof x.name === "string" ? [[x.id.replace(/^(?:function|workflow):/, ""), clayText(x.name) || x.id] as [string, string]] : [])));
  } catch {
    return new Map();
  }
}

/** How a rule is applied, or that nothing applies it, which a person should know before approving it. */
function appliedBy(implementation: string): string {
  const how = withoutGuessMark(implementation);
  const none = /^(?:unknown|none|nothing)\b[\s:,-]*/i;
  return !how ? "" : none.test(how) ? `; nothing applies it yet (${how.replace(none, "") || "unknown"})` : `; applied by ${how}`;
}

type Checks = Pick<Standard, "uses" | "requiresInput" | "precedes" | "writeSwitch">;

/** What the engine holds a plan to, in one line, or null for a prose rule. */
export function checksInWords(s: Checks, names: Map<string, string> = new Map()): string | null {
  const fn = (id: string) => (names.has(id) ? `${names.get(id)} (${id})` : id);
  const parts = [
    ...(s.uses ?? []).map((id) => `calls ${fn(id)}`),
    ...(s.requiresInput ?? []).map((c) => `passes "${c.input}: ${c.regex ? `/${c.matches}/` : c.matches}" to ${fn(c.function)}`),
    ...(s.precedes ?? []).map((c) => `runs ${fn(c.first)} before ${fn(c.then)}`),
    ...(s.writeSwitch ?? []).map((w) => `starts ${fn(w.function)} in dry run (${switchLine(w, false).replaceAll("`", "")})`),
  ];
  return parts.length ? `Checked: a plan ${parts.join(", and ")}.` : null;
}

function ruleFact(key: string, rule: string, checks: Checks, from: string, names: Map<string, string>): Pick<SheetFact, "key" | "says" | "evidence"> {
  const checked = checksInWords(checks, names);
  return { key, says: [ended(withoutGuessMark(rule)), checked].filter(Boolean).join(" "), evidence: checked ? from : `${from}; ${PROSE}` };
}

function rulesSection(f: Factory, clientId: string): SheetSection | null {
  const inForce = loadStandards(f, clientId);
  const proposed = loadProposed(f, clientId);
  const decisions = currentDecisions(f, clientId);
  if (!inForce.length && !proposed.length && !decisions.length) return null;
  const names = functionNames(f, clientId);
  const read = proposed.length ? statSync(join(clientDir(f, clientId), PROPOSED_FILE)).mtime.toISOString() : (inForce[0]?.at ?? decisions[0]!.at);
  const said = approvedFacts(f, clientId, "rules");
  const { domain } = loadClient(f, clientId);
  const clean = (s: string) => withoutContactDetails(s, domain ? [domain] : []);

  const keys = [...new Set([...Object.keys(CORE_RULES), ...inForce.map((s) => s.key).sort(), ...proposed.map((s) => s.key).sort()])];
  const rules = keys.map((key): SheetFact => {
    const now = inForce.find((s) => s.key === key);
    const next = proposed.find((s) => s.key === key);
    if (!now && !next) return { key, says: `Not set: ${CORE_RULES[key]}.`, evidence: "research found nothing to propose", state: "gap", asOf: read };
    if (!now) {
      const uses = impliedUses(f, clientId, next!.implementation);
      return { ...ruleFact(key, next!.rule, { uses }, `from research${appliedBy(next!.implementation)}${next!.leftOut ? `; it named somebody by address or number, which is left out here: put them on a list with gw client suppression ${clientId}` : ""}`, names), state: "proposed", asOf: read };
    }
    const golden = now.golden.length ? `; ${now.golden.length} golden ${now.golden.length === 1 ? "record" : "records"}` : "";
    const fact = { ...ruleFact(key, now.rule, now, `set by ${now.by}, v${now.version}${golden}${appliedBy(now.implementation)}`, names), asOf: now.at };
    if (next && plain(next.rule) !== plain(now.rule)) {
      const [keep, take] = [withoutGuessMark(now.rule), withoutGuessMark(next.rule)];
      return { ...fact, evidence: `${fact.evidence}; research now reads it differently`, state: "proposed", ask: { question: `The rule in force and the latest research differ. Research says: ${take}`, options: [keep, take], recommended: keep } };
    }
    // A rule accepted before the sheet existed may still say "(confirm)": a guess, until a sheet showing it is approved.
    return { ...fact, state: isGuess(now.rule) && said.get(key) !== clean(fact.says) ? "proposed" : "confirmed" };
  });

  const decided = decisions.map((d): SheetFact => {
    const parsed = isConstraintKey(d.key) ? parseConstraintValue(d.key, d.value) : null;
    const checks = parsed?.ok ? parsed.constraint : null;
    const says = checks ? (checksInWords(checks, names) ?? d.value) : ended(`${d.key}: ${d.value}`);
    return {
      key: `${DECISION}${d.key}`,
      says,
      evidence: [`decided by ${d.by}`, d.note ?? "", checks ? "" : PROSE].filter(Boolean).join("; "),
      state: "confirmed",
      asOf: d.at,
    };
  });

  const facts = [...rules, ...decided].map((x) => ({
    ...x,
    says: clean(x.says),
    evidence: clean(x.evidence),
    ...(x.ask ? { ask: { question: clean(x.ask.question), options: x.ask.options.map(clean), recommended: clean(x.ask.recommended) } } : {}),
  }));
  return { id: "rules", title: "The rules every play follows", facts, hash: factsHash(facts) };
}

function acceptRules(f: Factory, clientId: string, corrections: Record<string, string>, by: string): void {
  const section = rulesSection(f, clientId);
  for (const key of Object.keys(corrections)) if (!section?.facts.some((x) => x.key === key)) throw new FactoryError(`the sheet has no fact rules.${key}`);
  withClientLock(f, clientId, () => {
    const proposed = loadProposed(f, clientId);
    const inForce = loadStandards(f, clientId);
    for (const [key, typed] of Object.entries(corrections)) {
      if (!key.startsWith(DECISION)) continue;
      const was = currentDecisions(f, clientId).find((d) => `${DECISION}${d.key}` === key)!;
      if (typed.trim() !== was.value) decide(f, clientId, { key: was.key, value: typed, by, vouched: { notASecret: true } });
    }
    const keys = new Set([...proposed.map((s) => s.key), ...Object.keys(corrections).filter((k) => !k.startsWith(DECISION))]);
    for (const key of keys) {
      const now = inForce.find((s) => s.key === key);
      const next = proposed.find((s) => s.key === key);
      const typed = corrections[key]?.trim();
      // Research never replaces a rule in force on its own: a person takes its wording by saying so.
      if (typed === undefined && now) continue;
      const taken = next && (typed === undefined || plain(typed) === plain(next.rule)) ? next : null;
      const rule = withoutGuessMark(taken ? taken.rule : oneLine(typed!));
      if (now && rule === now.rule) continue;
      const implementation = now ? undefined : withoutGuessMark(next?.implementation ?? "");
      setStandard(f, clientId, { key, rule, implementation, ...(now ? {} : { uses: impliedUses(f, clientId, implementation!) }), by });
    }
    rmSync(join(clientDir(f, clientId), PROPOSED_FILE), { force: true });
  });
}

/** Nothing to read in Clay: research writes what is proposed, and people record the rest. */
export const rulesPart: ClientPart = { id: "rules", collect: async () => [], section: rulesSection, accept: acceptRules };
