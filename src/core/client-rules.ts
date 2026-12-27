import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { z } from "zod";
import { type ClientPart, factsHash, MADE_FROM, madeFrom, type SheetFact, type SheetSection } from "./client-facts.ts";
import { emailsIn } from "./contact-details.ts";
import { clayText, namesSomebody, ruleShown } from "./client-text.ts";
import { currentDecisions, decide, isConstraintKey, parseConstraintValue } from "./decisions.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { readFile, removeFile, sha256, writeJson } from "./fsutil.ts";
import { ICP_STANDARD, readInClay } from "./icp.ts";
import { findSecrets, shownBack } from "./secrets.ts";
import { approvedFacts } from "./sheet-approvals.ts";
import { answeredSize, inQuotes, sizeQuestion, sizeTakes, WHICH } from "./size-question.ts";
import { impliedUses, loadStandards, parseClientJson, ProposedStandards, setStandard, shownRule, type Standard, switchLine, withClientLock } from "./standards.ts";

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

type Proposed = z.infer<typeof ProposedStandards>["standards"][number];

const GUESS = /\s*[*_]{0,2}\(confirm\)[*_]{0,2}/gi;
const withoutGuessMark = (s: string) => s.replace(GUESS, "").trim();
const isGuess = (s: string) => new RegExp(GUESS.source, "i").test(s);
/** Whether two rules are the same: the exact text, but for spaces around it and "(confirm)". A symbol can turn a rule around. */
const same = (a: string, b: string) => withoutGuessMark(a) === withoutGuessMark(b);
/** A rule no check runs is marked, so nobody takes it for one the engine holds a plan to. */
const PROSE = "prose: a person checks it at Gate A";
const ended = (s: string) => (/[.!?:]$/.test(s) ? s : `${s}.`);

/** What research proposed, word for word: what the sheet shows is made from it, and a yes saves it. */
export function loadProposed(f: Factory, clientId: string): Proposed[] {
  const p = join(clientDir(f, clientId), PROPOSED_FILE);
  return existsSync(p) ? parseClientJson(readFile(p), ProposedStandards, clientId, PROPOSED_FILE).standards : [];
}

/** What a page shows for a text that holds somebody's address, and what a person must not send back as a rule. */
const STAND_IN = /\((?:email|phone number) left out\)|\(not shown: [^)]*\)/;

/**
 * What a proposal seems to hold that a rule must not: a password or key (ORCHID-757). The page can't show such a rule, so
 * a yes to the page never saves it, and it waits in its file for a person who has read it there.
 */
const secretIn = (s: Pick<Proposed, "rule" | "implementation">) => findSecrets(`${s.rule}\n${s.implementation}`);

/** Whether a yes to the page leaves a proposal in its file: it holds a secret, or an email address, which no standard does. */
const staysBehind = (s: Pick<Proposed, "rule" | "implementation">) => secretIn(s).length > 0 || emailsIn(`${s.rule}\n${s.implementation}`).length > 0;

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
  return parts.length ? `a plan ${parts.join(", and ")}` : null;
}

/** A rule whose own words talk about checks, which a person could take for the engine's line after it. */
const TALKS_OF_CHECKS = /\bcheck(?:ed|s)?\b|\bplan (?:calls|passes|runs|starts)\b/i;

/** The engine's own line after a rule: what Plan is held to. Always there when the rule's words could pass for it. */
function status(rule: string, checks: string | null): string {
  if (!TALKS_OF_CHECKS.test(rule)) return checks ? `Checked: ${checks}.` : "";
  return checks ? `Checked by Plan, and only this: ${checks}.` : "No plan check holds a play to this.";
}

type Words = { rule: string; implementation: string };

/** Everything this part's page is made from, read once: what a yes saves comes from here, not from the files as they are by then. */
interface Source {
  inForce: Standard[];
  proposed: Proposed[];
  decisions: ReturnType<typeof currentDecisions>;
  /** The functions each proposal's words say apply it, by its key. */
  uses: Map<string, string[]>;
  /** The profile in the client's own words in Clay, where research may have read another size. */
  inClay: string | null;
}

function readSource(f: Factory, clientId: string): Source {
  const proposed = loadProposed(f, clientId);
  let inClay: string | null = null;
  try {
    inClay = readInClay(f, clientId);
  } catch {
    // The profile's own part of the page says why its reading can't be read. The rules are shown all the same.
  }
  return { inForce: loadStandards(f, clientId), proposed, decisions: currentDecisions(f, clientId), uses: new Map(proposed.map((s) => [s.key, impliedUses(f, clientId, s.implementation)])), inClay };
}

function rulesSection(f: Factory, clientId: string): SheetSection {
  const source = readSource(f, clientId);
  const { inForce, proposed, decisions } = source;
  const names = functionNames(f, clientId);
  const read = proposed.length ? (statSync(join(clientDir(f, clientId), PROPOSED_FILE), { throwIfNoEntry: false })?.mtime.toISOString() ?? "") : (inForce[0]?.at ?? decisions[0]?.at ?? "");
  const said = approvedFacts(f, clientId, "rules");
  const { domain } = loadClient(f, clientId);
  const own = domain ? [domain] : [];
  const shown = (s: string) => shownRule(ruleShown(withoutGuessMark(s), own));
  // A text that looks like a password isn't covered by its fingerprint, which is committed: its rule's version stands for it.
  const lossy = (s: string) => !findSecrets(s).length && shown(s) !== withoutGuessMark(s);
  /** The page's code covers the exact words of a rule it can't show word for word. */
  const covered = (...all: Array<string | undefined>) => {
    const texts = all.filter((x) => x !== undefined);
    return texts.some(lossy) ? { words: sha256(texts.map(withoutGuessMark)).slice(0, 12) } : {};
  };
  const kept = (s: string, where: string) => (findSecrets(s).length ? `; read it in clients/${clientId}/standards.json` : namesSomebody(s, own) ? `; it names somebody by address or number, which isn't shown here and ${where} (not kept out of git): a list is a better place, gw client suppression ${clientId}` : "");

  const ruleFact = (key: string, w: Words, checks: Checks, from: string, where: string): Pick<SheetFact, "key" | "says" | "evidence" | "words"> => {
    const checked = checksInWords(checks, names);
    const evidence = ruleShown(`${from}${appliedBy(shownRule(w.implementation))}${kept(w.rule, where)}`, own);
    return { key, says: [ended(shown(w.rule)), status(w.rule, checked && shown(checked))].filter(Boolean).join(" "), evidence: checked ? evidence : `${evidence}; ${PROSE}`, ...covered(w.rule, w.implementation) };
  };

  const keys = [...new Set([...Object.keys(CORE_RULES), ...inForce.map((s) => s.key).sort(), ...proposed.map((s) => s.key).sort()])];
  const rules = keys.map((key): SheetFact => {
    const now = inForce.find((s) => s.key === key);
    const next = proposed.find((s) => s.key === key);
    if (!now && !next) return { key, says: `Not set: ${CORE_RULES[key]}.`, evidence: "nobody has said, and research proposed nothing", state: "gap", asOf: read };
    const held = next ? secretIn(next) : [];
    // Its text is neither shown nor saved by a yes to this page (ORCHID-757): a person reads it in its file.
    const keptBack = held.length ? `Research's ${now ? "newer wording" : "proposal"} looks like it holds ${[...new Set(held.map((x) => x.kind))].join(" and ")}, so it isn't shown, and approving doesn't save it.`
      : next && staysBehind(next) ? `Research's ${now ? "newer wording" : "proposal"} holds an email address, so approving doesn't save it.` : "";
    const wayOn = held.length ? `take that out of clients/${clientId}/${PROPOSED_FILE}${held.some((x) => x.certain) ? "" : `, or, if you have read it there and it is no secret: gw client standards ${clientId} --accept --not-a-secret`}`
      : keptBack ? `correct this line to the rule without it, or take it out of clients/${clientId}/${PROPOSED_FILE}. Reps go on the rep list: gw client reps ${clientId}` : "";
    if (!now && keptBack) return { key, says: `Not set: ${CORE_RULES[key] ?? key}. ${keptBack}`, evidence: wayOn, state: "gap", asOf: read };
    if (!now) {
      const ask = key === ICP_STANDARD && source.inClay !== null ? sizeQuestion(source.inClay, withoutGuessMark(next!.rule), shown) : null;
      return { ...ruleFact(key, next!, { uses: source.uses.get(key) }, "from research", "standards.json keeps"), state: "proposed", asOf: read, ...(ask ? { ask: { ...ask, ...covered(source.inClay!) } } : {}) };
    }
    const golden = now.golden.length ? `; ${now.golden.length} golden ${now.golden.length === 1 ? "record" : "records"}` : "";
    const fact = { ...ruleFact(key, now, now, `set by ${now.by}, v${now.version}${golden}`, "standards.json keeps"), asOf: now.at };
    if (keptBack) fact.evidence = `${fact.evidence}. ${keptBack} To settle it, ${wayOn}`;
    if (next && !keptBack && !same(next.rule, now.rule)) {
      const [keep, take] = [`Keep: ${shown(now.rule)}`, `Research: ${shown(next.rule)}`];
      const alike = shown(now.rule) === shown(next.rule) ? ` in words this page doesn't show (an address, or a line break): compare clients/${clientId}/standards.json with ${PROPOSED_FILE}` : "";
      const checked = checksInWords(now, names);
      return {
        ...fact,
        evidence: `${fact.evidence}; research now reads it differently`,
        state: "proposed",
        ask: { question: `The rule in force and the latest research differ${alike}.${checked ? ` Either way, ${shown(checked)}.` : ""}`, options: [keep, take], recommended: keep, ...covered(next.rule) },
      };
    }
    // A rule accepted before the sheet existed may still say "(confirm)": a guess, until a sheet showing it is approved.
    return { ...fact, state: isGuess(now.rule) && said.get(key) !== fact.says ? "proposed" : "confirmed" };
  });

  const decided = decisions.map((d): SheetFact => {
    const parsed = isConstraintKey(d.key) ? parseConstraintValue(d.key, d.value) : null;
    const checks = parsed?.ok ? checksInWords(parsed.constraint, names) : null;
    return {
      key: `${DECISION}${d.key}`,
      says: checks ? `Checked: ${shown(checks)}.` : [ended(`${d.key}: ${shown(d.value)}`), status(d.value, null)].filter(Boolean).join(" "),
      evidence: ruleShown([`decided by ${d.by}`, d.note ?? "", checks ? "" : PROSE].filter(Boolean).join("; "), own),
      state: "confirmed",
      asOf: d.at,
      ...covered(d.value),
    };
  });

  const facts = [...rules, ...decided];
  return madeFrom({ id: "rules", title: "The rules every play follows", facts, hash: factsHash(facts) }, source);
}

/**
 * Research's proposals, without the ones settled now: `shown` is how each read then, and one that reads differently by
 * now waits to be shown. Another part's standard stays until that part writes it.
 */
export function dropProposed(f: Factory, clientId: string, keys: readonly string[], shown: readonly Proposed[]): void {
  const p = join(clientDir(f, clientId), PROPOSED_FILE);
  if (!keys.length || !existsSync(p)) return;
  const left = loadProposed(f, clientId).filter((s) => !keys.includes(s.key) || !shown.some((x) => Bun.deepEquals(x, s)));
  if (left.length) writeJson(p, { standards: left });
  else removeFile(p);
}

function refuseStandIn(key: string, text: string): void {
  const found = STAND_IN.exec(text)?.[0];
  if (found) throw new FactoryError(`rules.${key}: "${found}" stands for an address this page doesn't show, so it can't be part of a rule. Leave the line as it is, or write the rule without it`);
}

/** The rule a person's words stand for: null when they keep the one in force. Double quotes around all of them mean these exact words, and aren't part of the rule. */
function taken(key: string, typed: string, now: Standard | undefined, next: Proposed | undefined, fact: SheetFact, shown: (s: string) => string): string | null {
  const text = typed.trim();
  if (fact.ask && text === fact.ask.options[0]) return null;
  if (fact.ask && next && text === fact.ask.options[1]) return withoutGuessMark(next.rule);
  if (now && (same(text, now.rule) || text === shown(now.rule))) return null;
  if (next && text === shown(next.rule)) return withoutGuessMark(next.rule);
  const exact = inQuotes(text);
  if (exact !== null) return now && same(exact, now.rule) ? null : (refuseStandIn(key, exact), exact);
  refuseStandIn(key, text);
  return text;
}

function acceptRules(f: Factory, clientId: string, corrections: Record<string, string>, by: string, page?: SheetSection): void {
  const section = page ?? rulesSection(f, clientId);
  for (const key of Object.keys(corrections)) if (!section.facts.some((x) => x.key === key)) throw new FactoryError(`the sheet has no fact rules.${key}`);
  const { domain } = loadClient(f, clientId);
  const shown = (s: string) => shownRule(ruleShown(withoutGuessMark(s), domain ? [domain] : []));
  withClientLock(f, clientId, () => {
    // What the page was made from, not what the files hold by now.
    const { inForce, proposed, decisions, uses, inClay } = section[MADE_FROM] as Source;
    const settled: string[] = [];
    // Only what the person saw: a proposal the page left out stays where it is, whoever left it out.
    for (const fact of section.facts) {
      const { key } = fact;
      const typed = corrections[key];
      if (key.startsWith(DECISION)) {
        const was = decisions.find((d) => `${DECISION}${d.key}` === key);
        if (typed === undefined || !was || typed.trim() === was.value || typed.trim() === shown(was.value)) continue;
        const value = inQuotes(typed) ?? typed;
        refuseStandIn(key, value);
        decide(f, clientId, { key: was.key, value, by, vouched: { notASecret: true } });
        continue;
      }
      const now = inForce.find((s) => s.key === key);
      const found = proposed.find((s) => s.key === key);
      const next = found && !staysBehind(found) ? found : undefined;
      if (fact.ask && fact.ask.recommended === undefined && next && inClay !== null) {
        // Two sources, two sizes. A preview may come here without the answer: it saves neither.
        if (typed === undefined) continue;
        const said = answeredSize(typed, fact.ask.options, inClay, withoutGuessMark(next.rule));
        if (!said) throw new FactoryError(`rules.${key}: "${shownBack(typed)}" doesn't answer this. ${fact.ask.question} ${sizeTakes(inClay)}`);
        if ("alone" in said) throw new FactoryError(`rules.${key}: "${shownBack(typed)}" says only a size, and this rule says who the client sells to. ${fact.ask.question} Answer 1 or 2, or write all of it in double quotes, for example: "${shown(said.alone)}"`);
        if ("worded" in said) throw new FactoryError(`rules.${key}: "${shownBack(typed)}" has other words around the size, and what is saved here is the rule every play targets by. ${fact.ask.question} ${sizeTakes(inClay)}. If your words are the rule, put them in double quotes`);
        // The client's own text may hold a stand-in: its address was left out when it was read. A person's may not.
        if (![inClay, withoutGuessMark(next.rule)].includes(said.rule)) refuseStandIn(key, said.rule);
        setStandard(f, clientId, { key, rule: said.rule, implementation: said.clays ? "" : withoutGuessMark(next.implementation), uses: said.clays ? [] : uses.get(key) ?? [], by, vouched: { notASecret: true } });
        settled.push(key);
        continue;
      }
      if (found && !next && typed !== undefined) settled.push(key); // the person's own words answer it
      if (next && (!now || fact.ask || same(next.rule, now.rule))) settled.push(key);
      // Research never replaces a rule in force on its own: a person takes its wording by saying so.
      const rule = typed !== undefined ? taken(key, typed, now, next, fact, shown) : now || !next ? null : withoutGuessMark(next.rule);
      if (rule === null) continue;
      const implementation = now ? undefined : withoutGuessMark(next?.implementation ?? "");
      setStandard(f, clientId, { key, rule, implementation, ...(now ? {} : { uses: (next && uses.get(key)) ?? [] }), by, vouched: { notASecret: true } }); // the words typed were checked when they came in, research's above
    }
    dropProposed(f, clientId, settled, proposed);
  });
}

/** What the two sources of a company size say while that question is open, with Clay's text, for a yes that settles it without showing the page (`gw client standards --accept`). */
export function openSizes(f: Factory, clientId: string): { says: string; clay: string } | null {
  const fact = rulesSection(f, clientId).facts.find((x) => x.key === ICP_STANDARD);
  return fact?.ask && fact.ask.recommended === undefined ? { says: fact.ask.question.slice(WHICH.length), clay: readInClay(f, clientId)! } : null;
}

/** Nothing to read in Clay: research writes what is proposed, and people record the rest. */
export const rulesPart: ClientPart = { id: "rules", collect: async () => [], section: rulesSection, accept: acceptRules };
