/**
 * Audience resolution (ORCHID-418): before Spec, the client's saved audiences are ranked against the cut each role of
 * the play needs, in `<play>/audiences.json` plus the same rows in research.md.
 *
 * The agent writes its judgment (ORCHID-731): the roles, each one's target cut and expected count, the choice and why.
 * Everything else is computed here, from the saved filter ASTs in the client's workspace.json (the ORCHID-417
 * inventory): the candidates, which predicates each is missing or has extra, its verdict, count, delta, standards,
 * plays and signals, and its rank. Never from prose, and never from a model's score. `completeAudienceResolution`
 * writes them when Research's agent finishes, and `takeBackAudienceResolution` removes them before it runs again, so an
 * agent only ever reads its own words. The validator recomputes each candidate and refuses a file that disagrees.
 */
import { existsSync, lstatSync, readFileSync, renameSync, statSync, utimesSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";
import { filterLines, normalizeDates } from "./audience-filter.ts";
import { debtError, owedExclusions, refusedErrors } from "./audience-exclusions.ts";
import { entryOf, filterKey, usableEntries } from "./audience-roles.ts";
import { isSaved, savedIn } from "./large-filter.ts";
import { writeAtomic } from "./fsutil.ts";
import { oneLine } from "./reasons.ts";
import { canonical } from "./integrity.ts";
import { hideFilter } from "./kept-filter.ts";
import { hidePeople, holdsMarker } from "./private-data.ts";
import {
  AUDIENCE_VERDICTS,
  type AudienceCandidate,
  type AudienceMap,
  type AudienceResolution,
  AudienceResolutionSchema,
  type AudienceRole,
  LeftIn,
  type WorkspaceAudience,
  type WorkspaceFacts,
} from "./schemas.ts";
import type { Standard } from "./standards.ts";
import { REQUIRED_HEADINGS } from "./validate.ts";
import { normalizeFilterForComparison, summarizeAudienceFilter } from "./workspace.ts";

export const AUDIENCES_FILE = "audiences.json";

const NO_SOURCE = `${AUDIENCES_FILE} has no resolution block for the source role: resolve it against the inventory, or mark it notApplicable with the reason (records arrive with a webhook or CSV)`;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * One predicate of a filter: a comparison key (canonical, order- and relative-date-spelling-free) and a label for people.
 * The key is made from the values as Clay has them. The label is written to audiences.json and research.md, which are
 * committed, so it says which field is compared and how, and never with what.
 */
export interface Predicate {
  key: string;
  label: string;
}

/**
 * How a label is written: without its values, as before ORCHID-746, when only who is left out was hidden (`older`), or as
 * before ORCHID-765, when it listed them (`before`). An older play's files hold those.
 */
type Labels = "now" | "older" | "before";
const OLDER = ["older", "before"] as const;
/** Whether a role of a play says who it leaves out: `suppression`, or one for a group of the audience map (`suppression_customers`). */
export const leavesOut = (role: unknown): boolean => /^suppression(?:_|$)/i.test(String(role ?? ""));

function predicateLabel(node: unknown): string {
  if (isRecord(node) && typeof node.key === "string" && node.dataPath === undefined && node.type !== "GroupOp") return summarizeAudienceFilter(node);
  return filterLines(node).map((l) => l.trim()).join(" › ");
}
/** The most of one predicate that a play's files say: some saved audiences list thousands of records in one. */
const LABEL = 2_000;
const cutLabel = (label: string) => (label.length > LABEL ? `${label.slice(0, 200)}… (${label.length.toLocaleString("en-US")} characters in all)` : label);

/**
 * The predicates a filter ANDs together: the items of its top-level And group (nested And groups flattened), or the
 * whole filter when its root is anything else (an Or group, a single condition). An empty And group is all records: none.
 */
export function filterPredicates(filter: unknown, labels: Labels = "now"): Predicate[] {
  const out = new Map<string, Predicate>();
  const visit = (node: unknown) => {
    if (isRecord(node) && node.type === "GroupOp" && typeof node.combinationMode === "string" && node.combinationMode.toLowerCase() === "and" && Array.isArray(node.items)) {
      for (const item of node.items) visit(item);
      return;
    }
    const key = canonical(normalizeFilterForComparison(normalizeDates(node)) ?? null);
    if (!out.has(key)) out.set(key, { key, label: isSaved(node) ? `the filter of ${node.audience}` : labels === "before" ? predicateLabel(node) : labels === "older" ? predicateLabel(hideFilter(node, null, false, true)) : cutLabel(predicateLabel(hideFilter(node, null, true))) });
  };
  visit(filter);
  return [...out.values()].sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
}

/** The target's predicates the candidate lacks (`missing`) and the candidate's the target lacks (`extra`). */
export function predicateDiff(target: unknown, candidate: unknown, labels: Labels = "now"): { missing: string[]; extra: string[]; shared: number } {
  // A large filter is named by the audience that has it, and is that one or another.
  if (isSaved(target)) return filterKey(target) === filterKey(candidate) ? { missing: [], extra: [], shared: 1 } : { missing: [`the filter of ${target.audience}`], extra: [], shared: 0 };
  const t = filterPredicates(target, labels);
  const c = filterPredicates(candidate, labels);
  const tk = new Set(t.map((p) => p.key));
  const ck = new Set(c.map((p) => p.key));
  return {
    missing: t.filter((p) => !ck.has(p.key)).map((p) => p.label),
    extra: c.filter((p) => !tk.has(p.key)).map((p) => p.label),
    shared: t.filter((p) => ck.has(p.key)).length,
  };
}

/** `std:<key> v<n>` for each standard whose implementation names the audience id. */
export function audienceStandards(id: string, standards: readonly Standard[]): string[] {
  const named = new RegExp(`(^|[^A-Za-z0-9_])${id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}($|[^A-Za-z0-9_])`);
  return standards.filter((s) => named.test(s.implementation)).map((s) => `std:${s.key} v${s.version}`).sort();
}

/** Where an id sits in the inventory: its entity type and entry, or undefined when this client has no such audience. */
function findAudience(facts: WorkspaceFacts, id: string): { entityType: string; audience: WorkspaceAudience } | undefined {
  for (const [entityType, list] of Object.entries(facts.audiences)) {
    const audience = list.find((a) => a.id === id);
    if (audience) return { entityType, audience };
  }
  return undefined;
}

type Unranked = Omit<AudienceCandidate, "rank">;

/**
 * One saved audience as a candidate for a role, computed from the inventory. The entity type is checked first: an
 * audience of another entity type is refused before its count, filter or usage is read. `unrelated` marks the one
 * refusal that only says the audience is no candidate: it shares no predicate with the target.
 */
export function inventoryCandidate(
  facts: WorkspaceFacts,
  standards: readonly Standard[],
  role: { role: string; entityType: string; target: unknown; expected: number | null },
  id: string,
): { candidate: Unranked } | { error: string; unrelated?: true } {
  const found = findAudience(facts, id);
  if (!found) return { error: `${role.role} candidate ${id} isn't in this client's audience inventory (workspace.json); only this client's saved audiences can be candidates` };
  if (found.entityType !== role.entityType) {
    return { error: `${role.role} candidate ${id} ("${found.audience.name}") is a ${found.entityType} audience, but the ${role.role} role needs ${role.entityType}: refused before any count (an entity-type mismatch can't be reused or remixed)` };
  }
  const a = found.audience;
  if (a.filter === undefined || a.filter === null) return { error: `${role.role} candidate ${id} ("${a.name}") has no saved filter in workspace.json, so its predicates can't be compared; leave it out of the candidates. It counts again once a person has refreshed the workspace (gw client refresh)` };
  const { missing, extra, shared } = predicateDiff(role.target, a.filter);
  const verdict = !missing.length && !extra.length ? "reuse" : "remix";
  if (verdict === "remix" && shared === 0 && filterPredicates(role.target).length > 0) {
    return { error: `${role.role} candidate ${id} ("${a.name}") shares no predicate with the target cut, so it isn't a remix of it; drop it (the new row covers building the cut)`, unrelated: true };
  }
  const count = typeof a.count === "number" ? a.count : null;
  return {
    candidate: {
      id,
      // git takes this file.
      name: hidePeople(a.name),
      verdict,
      missing,
      extra,
      count,
      expected: role.expected,
      delta: count !== null && role.expected !== null ? count - role.expected : null,
      standards: audienceStandards(id, standards),
      usedBy: [...(a.usedBy ?? [])],
      pinnedBy: (a.pinnedBy ?? []).map(hidePeople),
    },
  };
}

/** The `new` row: build the target cut as a new audience at Gate A. Nothing is missing or extra; its size is the expected count. */
export function newCandidate(role: { expected: number | null }): Unranked {
  return { id: null, name: "new audience from the target cut", verdict: "new", missing: [], extra: [], count: null, expected: role.expected, delta: null, standards: [], usedBy: [], pinnedBy: [] };
}

const VERDICT_ORDER = new Map(AUDIENCE_VERDICTS.map((v, i) => [v, i]));

/**
 * The deterministic order: verdict (reuse, remix, new), then fewer missing+extra predicates, then more standards,
 * then more plays using it, then the smallest |count - expected| (unknown last), then the id.
 */
export function compareCandidates(a: Unranked, b: Unranked): number {
  return (
    VERDICT_ORDER.get(a.verdict)! - VERDICT_ORDER.get(b.verdict)! ||
    a.missing.length + a.extra.length - (b.missing.length + b.extra.length) ||
    b.standards.length - a.standards.length ||
    b.usedBy.length - a.usedBy.length ||
    (a.delta === null ? Number.POSITIVE_INFINITY : Math.abs(a.delta)) - (b.delta === null ? Number.POSITIVE_INFINITY : Math.abs(b.delta)) ||
    (a.id ?? "").localeCompare(b.id ?? "")
  );
}

export function rankCandidates(list: readonly Unranked[]): AudienceCandidate[] {
  return [...list].sort(compareCandidates).map((c, i) => ({ ...c, rank: i + 1 }));
}

/**
 * Why the client's audience map keeps this audience from a role, or null. Tests, controls and drafts are never a source; to
 * leave a control group or a hand-picked list out is what those are for. An empty filter holds everyone, so it is neither.
 */
function setAsideError(map: AudienceMap | null, role: string, id: string): string | null {
  const a = map?.setAside.find((x) => x.id === id);
  return a && (!isSuppression(role) || a.kind === "empty") ? `${role} candidate ${id} ("${a.name}") is set aside in the client's audience map: ${a.why.split(" (")[0]}. Choose another, or "new"` : null;
}

/** The suppression roles, however many the play needs: "suppression", "suppression_never_contact". */
export const isSuppression = (role: string): boolean => role.startsWith("suppression");

/**
 * Every exclusion of the client's map that a person confirmed needs a suppression role that holds everyone on it, or the
 * reason this play may reach them. Judged by the filters: what a role is called, or a "whyNotMap", covers nobody.
 */
function exclusionErrors(facts: WorkspaceFacts, map: AudienceMap | null, roles: readonly AudienceRole[], leftIn: readonly LeftIn[]): string[] {
  const filters = roles.filter((r) => isSuppression(r.role) && r.chosen !== undefined).map((r) => ({ entityType: r.entityType, filter: r.chosen === "new" ? (savedIn(r.target).length ? undefined : r.target) : findAudience(facts, r.chosen!)?.audience.filter }));
  const applied = { filters, lists: [], source: roles.find((r) => r.role === "source")?.mapEntry, leftIn };
  return [...refusedErrors(map, applied, "audiences.json"), ...owedExclusions(map, applied).map((d) => debtError(d, "research"))];
}

/** What a role owes the client's audience map: the entry its choice came from, or the reason none fits (ORCHID-746). */
function mapDebt(map: AudienceMap | null, r: { role: string; entityType: string; target?: unknown; chosen?: string; whyNotMap?: string }): { mapEntry?: string; owes?: string } {
  const entry = entryOf(map, r.entityType, r.target, r.chosen ?? "");
  if (entry) return { mapEntry: entry.key };
  const entries = usableEntries(map, r.entityType);
  // Leaving out more than the map says is always fine; what it does say is checked by itself (exclusionErrors).
  if (!entries.length || r.whyNotMap || isSuppression(r.role)) return {};
  return { owes: `chose none of the client's audience map entries for ${r.entityType} (audience-map.md: ${entries.map((e) => e.key).join(", ")}): use the one that fits, or say in whyNotMap why none does` };
}

/**
 * Every candidate the inventory offers a role: each saved audience of the role's entity type that is a reuse or a
 * remix of the target, plus the new row, ranked. Reads only the given client's facts, so no other client's audience
 * can appear.
 */
export function resolveRole(
  facts: WorkspaceFacts,
  standards: readonly Standard[],
  role: { role: string; entityType: string; target: unknown; expected: number | null },
  map: AudienceMap | null = null,
): AudienceCandidate[] {
  const out: Unranked[] = [];
  for (const a of facts.audiences[role.entityType] ?? []) {
    if (setAsideError(map, role.role, a.id)) continue;
    const r = inventoryCandidate(facts, standards, role, a.id);
    if ("candidate" in r) out.push(r.candidate);
  }
  out.push(newCandidate(role));
  return rankCandidates(out);
}

const n = (v: number) => v.toLocaleString("en-US");
const plural = (k: number, word: string) => `${k} ${word}${k === 1 ? "" : "s"}`;

/** One candidate as a research.md row. */
export function candidateLine(c: AudienceCandidate, chosen: boolean): string {
  const parts: string[] = [];
  if (c.verdict === "new") parts.push(`${c.rank}. new: ${c.name}${c.expected !== null ? ` · expected ${n(c.expected)}` : " · expected unknown"}`);
  else {
    const size = c.count === null ? "count unknown" : `${n(c.count)}${c.delta !== null ? ` (${c.delta >= 0 ? "+" : ""}${n(c.delta)} vs expected)` : ""}`;
    parts.push(`${c.rank}. ${c.verdict} ${c.name} (${c.id}) ${size}`);
  }
  if (c.standards.length) parts.push(c.standards.join(", "));
  if (c.usedBy.length) parts.push(`used by ${plural(c.usedBy.length, "play")}`);
  if (c.pinnedBy.length) parts.push(`pinned by ${plural(c.pinnedBy.length, "signal")}`);
  if (c.missing.length) parts.push(`missing: ${c.missing.join("; ")}`);
  if (c.extra.length) parts.push(`extra: ${c.extra.join("; ")}`);
  return `- ${chosen ? "**chosen** " : ""}${parts.join(" · ")}`;
}

/** The research.md block for one role. The engine writes it; the validator looks for every line. */
export function renderRole(r: AudienceRole, labels: Labels = "now"): string[] {
  // One row is one line, whatever a saved audience's name or the agent's reason holds.
  return roleLines(r, labels).map((l) => l.replace(/\s*[\r\n\u2028\u2029]+\s*/g, " "));
}

function roleLines(r: AudienceRole, labels: Labels): string[] {
  if (r.notApplicable !== undefined) return [`### Audience resolution: ${r.role} (${r.entityType})`, `- not applicable: ${r.notApplicable}`];
  const target = filterPredicates(r.target, labels).map((p) => p.label);
  const lines = [
    `### Audience resolution: ${r.role} (${r.entityType})`,
    `- target: ${target.length ? target.join(" AND ") : "all records"} · expected ${r.expected === null || r.expected === undefined ? "unknown" : n(r.expected)}`,
  ];
  const chosen = r.chosen === "new" ? r.candidates.find((c) => c.verdict === "new") : r.candidates.find((c) => c.id === r.chosen);
  for (const c of [...r.candidates].sort((a, b) => a.rank - b.rank)) {
    // A remix ranked first still isn't the cut: the reason belongs next to what it lacks or adds.
    const why = c === chosen && c.rank === 1 && c.verdict === "remix" && r.reason ? ` · why: ${r.reason}` : "";
    lines.push(candidateLine(c, c === chosen) + why);
  }
  if (r.reason && chosen?.rank !== 1) lines.push(`- why not rank 1: ${r.reason}`);
  if (r.mapEntry) lines.push(`- from the client's audience map: ${r.mapEntry}`);
  else if (r.whyNotMap) lines.push(`- not from the client's audience map: ${r.whyNotMap}`);
  return lines;
}

/** The whole research.md audience-resolution block. */
export function renderAudienceResolution(res: AudienceResolution, labels?: Labels): string {
  const reasons = (res.leftIn ?? []).map((x) => `- not left out: ${x.entry}: ${oneLine(x.why)}`);
  return [...res.roles.map((r) => renderRole(r, labels).join("\n")), ...(reasons.length ? [reasons.join("\n")] : [])].join("\n\n");
}

/** The block as research.md has it: an older play's lists what this version counts. */
function blockIn(text: string, res: AudienceResolution): string {
  const block = renderAudienceResolution(res);
  const has = (x: string) => findBlock(splitLines(text), x) >= 0;
  return has(block) ? block : (OLDER.map((labels) => renderAudienceResolution(res, labels)).find(has) ?? block);
}

// ---------------------------------------------------------------- the target cut, as the agent wrote it

/** The targets as the agent wrote them, beside the play's context: audiences.json is committed, so it counts the opt-outs in one. */
export const TARGETS_FILE = "audience-targets.json";
const targetsPath = (dir: string) => join(dir, ".greenware", TARGETS_FILE);
const rootOf = (dir: string) => dirname(dirname(dirname(resolve(dir))));

/** audiences.json's roles with each target as the committed file keeps it; the ones that hide something are kept whole beside the context. */
function shownRoles(dir: string, roles: AudienceRole[]): AudienceRole[] {
  const raw: Record<string, unknown> = {};
  const shown = roles.map((r) => {
    const target = r.target === undefined ? undefined : hideFilter(r.target, rootOf(dir), leavesOut(r.role));
    if (target === r.target) return r;
    raw[r.role] = r.target;
    return { ...r, target };
  });
  if (Object.keys(raw).length) writeAtomic(targetsPath(dir), `${JSON.stringify(raw)}\n`, 0o600);
  return shown;
}

/** The roles with the targets the agent wrote, so filters are compared on their own values. A target that isn't on this machine stays as it is, hidden. */
function rawRoles<T extends { role?: unknown; target?: unknown }>(dir: string, roles: T[]): T[] {
  if (!roles.some((r) => isHidden(r.target))) return roles;
  let raw: Record<string, unknown> = {};
  try {
    const read = JSON.parse(readFileSync(targetsPath(dir), "utf8")) as unknown;
    if (isRecord(read)) raw = read;
  } catch {
    return roles;
  }
  return roles.map((r) => (isHidden(r.target) && ([[leavesOut(r.role)], [false], [false, true]] as const).some(([every, older]) => canonical(hideFilter(raw[String(r.role)] ?? null, rootOf(dir), every, older)) === canonical(r.target)) ? { ...r, target: raw[String(r.role)] } : r));
}

/**
 * The roles with their whole targets, for a stage that writes a plan from them: audiences.json and research.md count
 * whom a target leaves out. `whole` is null when they hide nothing; `missing` says why this machine can't tell.
 */
export function wholeTargets(dir: string): { whole: { roles: unknown[] } | null; missing: string | null } {
  let roles: AudienceRole[];
  try {
    const read = JSON.parse(readFileSync(join(dir, AUDIENCES_FILE), "utf8")) as { roles?: unknown };
    roles = (Array.isArray(read.roles) ? read.roles.filter(isRecord) : []) as unknown as AudienceRole[];
  } catch {
    return { whole: null, missing: null }; // no such file, or one Research's own check refuses
  }
  if (!roles.some((r) => isHidden(r.target))) return { whole: null, missing: null };
  const whole = rawRoles(dir, roles);
  const lost = whole.filter((r) => isHidden(r.target)).map((r) => r.role);
  return lost.length
    ? { whole: null, missing: `${AUDIENCES_FILE} counts who the ${lost.join(" and ")} ${lost.length === 1 ? "audience leaves" : "audiences leave"} out, and this machine doesn't have the names, so a plan written here could reach someone who opted out` }
    : { whole: { roles: whole }, missing: null };
}

const isHidden = (target: unknown) => target !== undefined && holdsMarker(JSON.stringify(target));
const HIDDEN_TARGET = "has a target with values Greenware left out of the committed file, and the target itself isn't on this machine: write the values it leaves out again, or run Research again";

/** Whether the client has an audience inventory to resolve against: Audiences on, and at least one saved filter. */
export function hasAudienceInventory(facts: WorkspaceFacts | null): facts is WorkspaceFacts {
  return !!facts?.audiencesAvailable && Object.values(facts.audiences).some((list) => list.some((a) => a.filter !== undefined && a.filter !== null));
}

const FIELDS: Array<keyof AudienceCandidate> = ["name", "verdict", "rank", "missing", "extra", "count", "expected", "delta", "standards", "usedBy", "pinnedBy"];

/** Check one role against the inventory. Errors name the role, the candidate and the field. */
export function checkRole(facts: WorkspaceFacts, standards: readonly Standard[], r: AudienceRole, map: AudienceMap | null = null): string[] {
  const errors: string[] = [];
  const where = `${AUDIENCES_FILE}: ${r.role}`;
  if (r.notApplicable !== undefined) return errors;
  if (isHidden(r.target)) return [`${where} ${HIDDEN_TARGET}`];
  const role = { role: r.role, entityType: r.entityType, target: r.target, expected: r.expected ?? null };
  const computed: Unranked[] = [];
  const news = r.candidates.filter((c) => c.verdict === "new" || c.id === null);
  if (news.length !== 1) errors.push(`${where} needs exactly one new row (id null, verdict new), the trade-off of building the cut; it has ${news.length}`);
  const ids = r.candidates.map((c) => c.id).filter((id): id is string => id !== null);
  if (new Set(ids).size !== ids.length) errors.push(`${where} lists a candidate more than once`);
  let refused = false;
  for (const id of new Set(ids)) {
    const aside = setAsideError(map, r.role, id);
    const got = aside ? { error: aside } : inventoryCandidate(facts, standards, role, id);
    if ("error" in got) {
      errors.push(`${AUDIENCES_FILE}: ${got.error}`);
      refused = true;
    } else computed.push(got.candidate);
  }
  if (news.length === 1) computed.push(newCandidate(role));
  // A saved audience that already is the cut can't be left out: hiding a reuse costs a Gate A cycle.
  for (const c of resolveRole(facts, standards, role, map)) {
    if (c.verdict === "reuse" && !ids.includes(c.id!)) errors.push(`${where}: ${c.id} ("${c.name}") is a saved audience whose filter is exactly the target cut (reuse); list it as a candidate`);
  }
  if (refused || errors.length) return errors;
  const ranked = rankCandidates(computed);
  for (const want of ranked) {
    const have = r.candidates.find((c) => c.id === want.id)!;
    const label = want.id ?? "new";
    for (const k of FIELDS) {
      if (k === "name" && want.verdict === "new") continue;
      const saved = want.id === null ? undefined : findAudience(facts, want.id)?.audience;
      const older = !saved ? [] : k === "missing" || k === "extra" ? OLDER.map((labels) => predicateDiff(r.target, saved.filter, labels)[k]) : k === "pinnedBy" ? [saved.pinnedBy ?? []] : [];
      if (![want[k], ...older].some((x) => canonical(have[k]) === canonical(x))) {
        errors.push(`${where} candidate ${label} has ${k} ${JSON.stringify(have[k])}, but the inventory's saved filter and counts give ${JSON.stringify(want[k])}`);
      }
    }
  }
  const chosen = r.chosen === "new" ? ranked.find((c) => c.verdict === "new") : ranked.find((c) => c.id === r.chosen);
  if (!chosen) errors.push(`${where}: chosen "${r.chosen}" isn't one of its candidates (an id listed, or "new")`);
  else if (chosen.rank !== 1 && !r.reason) errors.push(`${where}: chosen ${r.chosen} is rank ${chosen.rank}; say why not rank 1 in reason`);
  const { mapEntry, owes } = mapDebt(map, r);
  if (owes) errors.push(`${where} ${owes}`);
  if (r.mapEntry !== mapEntry) errors.push(`${where} says its choice came from ${r.mapEntry ? `the audience map's ${r.mapEntry}` : "outside the audience map"}, but it ${mapEntry ? `is the map's ${mapEntry}` : "is none of the map's entries"}`);
  return errors;
}

/**
 * Research's audience-resolution check. Only when the client has an audience inventory: `audiences.json` must parse,
 * resolve a `source` role, agree with the inventory, and research.md must carry the rendered rows.
 */
export function validateAudienceResolution(dir: string, facts: WorkspaceFacts | null, standards: readonly Standard[], map: AudienceMap | null = null): string[] {
  if (!hasAudienceInventory(facts)) return [];
  const path = join(dir, AUDIENCES_FILE);
  if (!existsSync(path)) {
    return [`${AUDIENCES_FILE} is missing: this client has an audience inventory (workspace.json), so Research names each role the play needs (at least source), its target cut, its expected count and the audience chosen for it`];
  }
  let res: AudienceResolution;
  try {
    const parsed = AudienceResolutionSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (!parsed.success) return parsed.error.issues.map((i) => `${AUDIENCES_FILE}: ${i.path.join(".") || "root"}: ${i.message}`);
    res = { ...parsed.data, roles: rawRoles(dir, parsed.data.roles) };
  } catch {
    return [`${AUDIENCES_FILE} isn't valid JSON`];
  }
  const errors: string[] = [];
  const roles = res.roles.map((r) => r.role);
  if (new Set(roles).size !== roles.length) errors.push(`${AUDIENCES_FILE}: each role has one resolution block`);
  if (!roles.includes("source")) errors.push(NO_SOURCE);
  for (const r of res.roles) errors.push(...checkRole(facts, standards, r, map));
  errors.push(...exclusionErrors(facts, map, res.roles, res.leftIn ?? []));
  if (errors.length) return errors;
  const research = join(dir, "research.md");
  const text = existsSync(research) ? readFileSync(research, "utf8") : "";
  const present = new Set(text.split("\n").map((l) => l.trim()));
  const block = blockIn(text, res);
  const absent = block.split("\n").filter((l) => l.trim() && !present.has(l.trim()));
  if (absent.length) {
    errors.push(`research.md doesn't carry the audience resolution from ${AUDIENCES_FILE}. The engine writes it under "## Existing data" when Research finishes: keep that heading, outside any code fence, with your own findings under it. Not there: ${absent.slice(0, 4).map((l) => JSON.stringify(l)).join(", ")}${absent.length > 4 ? ` (+${absent.length - 4} more)` : ""}`);
    return errors;
  }
  const extra = unrenderedLines(text, block);
  if (extra.length) errors.push(`research.md has audience-resolution lines the engine didn't write: ${extra.slice(0, 4).map((l) => JSON.stringify(l)).join(", ")}${extra.length > 4 ? ` (+${extra.length - 4} more)` : ""}. Delete each one, with any rows under it: the engine adds its own when Research finishes`);
  return errors;
}

/** A stage agent's file, when it is a regular file in the play folder. The engine writes these back, so it never follows a link out of it. */
function regularFile(dir: string, name: string): "missing" | "regular" | "other" {
  const stat = lstatSync(join(dir, name), { throwIfNoEntry: false });
  return !stat ? "missing" : stat.isFile() ? "regular" : "other";
}

/** A field's text, or undefined when it is absent, null or blank. */
const textOf = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const given = (v: unknown) => v !== undefined && v !== null && v !== false && v !== "";

/** The saved audiences the agent named as candidates. The engine lists the candidates itself, so nothing else in them is read. */
function listedIds(candidates: unknown[]): string[] {
  const ids = candidates.map((c) => textOf(isRecord(c) ? c.id : c));
  return [...new Set(ids.filter((id): id is string => id !== undefined && id !== "new"))];
}

/** The verdict the agent gave the audience it chose, on the role or on that candidate, when it is one of the three. */
function claimedVerdict(raw: Record<string, unknown>, candidates: unknown[], chosen: string): string | undefined {
  const entry = candidates.find((c) => isRecord(c) && (textOf(c.id) ?? "new") === chosen);
  return [raw.verdict, isRecord(entry) ? entry.verdict : undefined]
    .map((v) => textOf(v)?.toLowerCase())
    .find((v) => AUDIENCE_VERDICTS.some((known) => known === v));
}

/** The node types of a saved-audience filter AST (`clay audiences create --help`). */
const FILTER_NODES = ["GroupOp", "BinOp", "ColOp", "AggOp"];

/** Where a target stops being a filter: the path of the first part of it that isn't a node Clay knows, or null. */
function brokenNode(node: unknown, path: string): string | null {
  if (isSaved(node)) return typeof node.audience === "string" ? null : path;
  if (!isRecord(node) || typeof node.type !== "string" || !FILTER_NODES.includes(node.type)) return path;
  if (node.type === "GroupOp" && !Array.isArray(node.items)) return `${path}.items`;
  const parts: Array<[string, unknown]> = Array.isArray(node.items) ? node.items.map((item, i) => [`${path}.items[${i}]`, item]) : [];
  for (const k of ["condition", "expression"]) if (node[k] !== undefined) parts.push([`${path}.${k}`, node[k]]);
  for (const [at, part] of parts) {
    const broken = brokenNode(part, at);
    if (broken) return broken;
  }
  return null;
}

/** Clay saves audiences of these two entity types only. */
const AUDIENCE_ENTITY_TYPES = ["companies", "people"];

/** One role's judgment as the agent wrote it, completed from the inventory. Every problem names the role and the fix. */
function completeRole(facts: WorkspaceFacts, standards: readonly Standard[], raw: unknown, i: number, errors: string[], map: AudienceMap | null): AudienceRole | null {
  const name = isRecord(raw) ? textOf(raw.role) : undefined;
  const where = `${AUDIENCES_FILE}: ${name ?? `roles[${i}]`}`;
  const problems: string[] = [];
  const refuse = (why: string) => void problems.push(`${where} ${why}`);
  const finish = (r: AudienceRole) => (errors.push(...problems), problems.length ? null : r);
  if (!isRecord(raw)) {
    errors.push(`${where} must be an object with role, entityType, target, expected and chosen`);
    return null;
  }
  const entityType = textOf(raw.entityType);
  if (!name) refuse('needs role: "source", "suppression" or another role the play uses');
  if (!entityType) refuse('needs entityType: "companies" or "people"');
  const base = { role: name ?? "", entityType: entityType ?? "" };
  const reason = textOf(raw.reason);
  const candidates = given(raw.candidates) ? raw.candidates : [];
  if (!Array.isArray(candidates)) refuse("has candidates that aren't a list; leave candidates out, the engine lists them");
  const listed = Array.isArray(candidates) ? listedIds(candidates) : [];

  if (given(raw.notApplicable)) {
    const notApplicable = textOf(raw.notApplicable);
    if (!notApplicable) refuse("needs notApplicable to say why in words");
    if (given(raw.target) || given(raw.chosen) || listed.length) refuse("is notApplicable, so it has no target, candidates or chosen: drop those, or drop notApplicable");
    return finish({ ...base, notApplicable, candidates: [], ...(reason ? { reason } : {}) });
  }

  if (entityType && !AUDIENCE_ENTITY_TYPES.includes(entityType)) refuse(`has entityType ${JSON.stringify(entityType)}, but saved audiences hold "companies" or "people"`);
  const target = raw.target;
  const broken = given(target) ? brokenNode(target, "target") : "target";
  const targetOk = !broken && !isHidden(target);
  if (!given(target)) refuse("needs target: the cut it runs on, as a saved-audience filter AST (or notApplicable with the reason)");
  else if (isHidden(target)) refuse(HIDDEN_TARGET);
  else if (!targetOk) refuse('needs target as a saved-audience filter AST (an object such as {"type":"GroupOp","combinationMode":"And","items":[…]}), not a DSL query or a description' + (broken === "target" ? "" : `: ${broken} isn't one`));
  const counted = typeof raw.expected === "number" && Number.isInteger(raw.expected) && raw.expected >= 0;
  if (raw.expected === undefined) refuse("needs expected: the target cut's count from search-count, or null when it couldn't be counted");
  else if (raw.expected !== null && !counted) refuse(`has expected ${JSON.stringify(raw.expected)}: write the target cut's count as a whole number, or null when it couldn't be counted`);
  const role = { ...base, target, expected: counted ? (raw.expected as number) : null };

  const chosen = textOf(raw.chosen);
  if (!chosen) refuse('needs chosen: a saved audience\'s id from workspace.json, or "new"');
  for (const id of new Set([...listed, ...(chosen && chosen !== "new" ? [chosen] : [])])) {
    if (!entityType) break;
    const aside = setAsideError(map, role.role, id);
    if (aside) {
      if (id === chosen) problems.push(`${AUDIENCES_FILE}: ${aside}`);
      continue;
    }
    const got = inventoryCandidate(facts, standards, role, id);
    // An audience that shares nothing with the target is no candidate: harmless when only listed, wrong when chosen.
    if ("error" in got && !(got.unrelated && (id !== chosen || !targetOk))) problems.push(`${AUDIENCES_FILE}: ${got.error}`);
  }
  if (problems.length) return finish({ ...role, candidates: [] });
  const ranked = resolveRole(facts, standards, role, map);
  const pick = ranked.find((c) => (chosen === "new" ? c.verdict === "new" : c.id === chosen));
  if (!pick) refuse(`has chosen "${chosen}", which isn't one of its candidates (${ranked.map((c) => c.id ?? '"new"').join(", ")})`);
  else if (pick.rank !== 1 && !reason) {
    const best = ranked[0]!;
    refuse(`has chosen ${chosen}, which is rank ${pick.rank}; rank 1 is ${best.id ? `${best.id} ("${best.name}", ${best.verdict})` : '"new"'}. Choose that, or say why not rank 1 in reason`);
  }
  // An omitted verdict is computed in silence; a wrong one means the choice was made on a wrong reading of the filter.
  const claimed = pick && claimedVerdict(raw, Array.isArray(candidates) ? candidates : [], chosen!);
  if (pick && claimed && claimed !== pick.verdict) {
    const differs = [pick.missing.length && `missing: ${pick.missing.join("; ")}`, pick.extra.length && `extra: ${pick.extra.join("; ")}`].filter(Boolean).join(" · ");
    refuse(`calls ${pick.id ? `${pick.id} ("${pick.name}")` : '"new"'} "${claimed}", but ${pick.id ? "its saved filter makes it" : "building the cut is"} "${pick.verdict}"${differs ? ` (${differs})` : ""}. Choose it knowing that and leave verdict out, or choose another`);
  }
  const whyNotMap = textOf(raw.whyNotMap);
  const { mapEntry, owes } = mapDebt(map, { ...role, chosen, whyNotMap });
  if (owes) refuse(owes);
  return finish({ ...role, candidates: ranked, chosen, ...(reason ? { reason } : {}), ...(mapEntry ? { mapEntry } : whyNotMap ? { whyNotMap } : {}) });
}

const splitLines = (text: string): string[] => text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
/** A code fence, alone on its line or opened on a list item or a quote. */
const FENCE = /^((?:\s|>|[-*+]\s|\d{1,9}[.)]\s)*)(`{3,}|~{3,})(.*)$/;

/**
 * Which lines are inside a code fence (its two ends included): a `#` there is no heading. A fence nobody closed is not
 * one, or it would hide the rest of the file. When pairing the ends in order would hide one of research.md's own
 * headings altogether, an end is missing somewhere: then no fence runs past such a heading or another one's opening.
 */
function fencedLines(lines: readonly string[]): boolean[] {
  const marks = lines.map((line) => {
    const m = FENCE.exec(line.trimEnd());
    if (!m || (m[2]![0] === "`" && m[3]!.includes("`"))) return null;
    return { char: m[2]![0], size: m[2]!.length, closes: !m[3]!.trim() && /^[\s>]*$/.test(m[1]!) };
  });
  const headings = REQUIRED_HEADINGS["research.md"]!; // read here, not at load: validate.ts imports this module too
  const own = lines.map((l) => headings.indexOf(l.trimEnd()));
  const pair = (careful: boolean): boolean[] => {
    const inside = lines.map(() => false);
    for (let i = 0; i < lines.length; i++) {
      const open = marks[i];
      if (!open) continue;
      for (let j = i + 1; j < lines.length && !(careful && own[j]! >= 0); j++) {
        const m = marks[j];
        if (!m || m.char !== open.char || m.size < open.size) continue;
        if (m.closes) {
          inside.fill(true, i, j + 1);
          i = j;
          break;
        }
        if (careful) break;
      }
    }
    return inside;
  };
  const inside = pair(false);
  const hidden = headings.some((_, h) => own.includes(h) && own.every((x, i) => x !== h || inside[i]));
  return hidden ? pair(true) : inside;
}

const withoutEol = (line: string) => line.replace(/\r?\n$/, "");

/** Where `block` stands in the lines, exactly as rendered and outside a code fence; -1 when it doesn't. */
function findBlock(lines: readonly string[], block: string): number {
  const rows = block.split("\n");
  const fenced = fencedLines(lines);
  return lines.findIndex((_, i) => rows.every((r, k) => i + k < lines.length && !fenced[i + k] && withoutEol(lines[i + k]!) === r));
}

/** The forms only the engine writes. An agent's own line in one of them would read as a second resolution. */
const ENGINE_FORM = /^\s*(?:### Audience resolution: [a-z][a-z0-9_-]* \([^()\s]+\)|[-*] \*\*chosen\*\* \d+\. (?:reuse|remix|new:) .*)\s*$/;

/** The resolution headings and choices in research.md beyond the rendered block's own. */
function unrenderedLines(text: string, block: string): string[] {
  const lines = splitLines(text);
  const fenced = fencedLines(lines);
  const left = block.split("\n").map((l) => l.trim());
  return lines.map((l) => l.trim()).filter((l, i) => {
    if (fenced[i] || !ENGINE_FORM.test(l)) return false;
    const at = left.indexOf(l);
    if (at >= 0) left.splice(at, 1);
    return at < 0;
  });
}

/**
 * research.md with the rendered block at the end of `## Existing data`; every byte of the agent's stays. Unchanged when
 * the block is already there. Null when there is nowhere to put it: no such heading, or a section with nothing of the
 * agent's in it, which the stage's heading check must still see as empty.
 */
export function placeResolutionBlock(text: string, block: string): string | null {
  const lines = splitLines(text);
  if (findBlock(lines, block) >= 0) return text;
  const fenced = fencedLines(lines);
  const start = lines.findIndex((l, i) => !fenced[i] && /^## Existing data\s*$/.test(l));
  if (start < 0) return null;
  const next = lines.findIndex((l, i) => i > start && !fenced[i] && /^#{1,2}\s/.test(l));
  let at = next < 0 ? lines.length : next;
  while (at > start + 1 && !lines[at - 1]!.trim()) at--;
  if (at === start + 1) return null;
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const body = block.split("\n").join(eol);
  // A file that ends without a line break still does, so removeResolutionBlock can give back the same bytes.
  lines.splice(at, 0, lines[at - 1]!.endsWith("\n") ? eol + body + eol : eol + eol + body);
  return lines.join("");
}

/** The exact reverse of placeResolutionBlock: the text without the block and the blank line put before it. */
export function removeResolutionBlock(text: string, block: string): string {
  const lines = splitLines(text);
  const at = findBlock(lines, block);
  if (at < 0) return text;
  const to = at + block.split("\n").length;
  const from = at > 0 && !withoutEol(lines[at - 1]!) ? at - 1 : at;
  const before = lines.slice(0, from).join("");
  return (from < at && !lines[to - 1]!.endsWith("\n") ? withoutEol(before) : before) + lines.slice(to).join("");
}

/**
 * Write a file of the agent's back with the engine's part added or removed. The file keeps its date, in the same step:
 * the date says when an agent last wrote it (engine.ts stampOutputs), which this must not change.
 */
function rewriteKeepingDate(path: string, content: string): void {
  const { atime, mtime } = statSync(path);
  const next = `${path}.engine.tmp`;
  writeAtomic(next, content);
  utimesSync(next, atime, mtime);
  renameSync(next, path);
}

/**
 * Before Research's agent runs again: take back what the engine added to its last run's files, so the agent finds its
 * own words and choices and nothing computed from an older target or inventory. The block goes from research.md where
 * it stands exactly as the kept audiences.json renders it; then the candidates go from that file. In that order, a run
 * killed in between is taken up here again. Anything that doesn't match (an older Greenware's files, a person's edit)
 * is left alone, for the validator to name.
 */
export function takeBackAudienceResolution(dir: string, facts: WorkspaceFacts | null): void {
  if (!hasAudienceInventory(facts) || regularFile(dir, AUDIENCES_FILE) !== "regular") return;
  const path = join(dir, AUDIENCES_FILE);
  let kept: AudienceResolution;
  try {
    kept = AudienceResolutionSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    kept = { ...kept, roles: rawRoles(dir, kept.roles) };
  } catch {
    return; // never completed: all of it is the agent's
  }
  if (regularFile(dir, "research.md") === "regular") {
    const file = join(dir, "research.md");
    const text = readFileSync(file, "utf8");
    const own = removeResolutionBlock(text, blockIn(text, kept));
    if (own !== text) rewriteKeepingDate(file, own);
  }
  rewriteKeepingDate(path, `${JSON.stringify({ roles: kept.roles.map(({ candidates: _, mapEntry: _entry, ...judgment }) => judgment), ...(kept.leftIn ? { leftIn: kept.leftIn } : {}) }, null, 2)}\n`);
}

/**
 * Finish Research's audience resolution once its agent has: read the judgment it wrote in audiences.json (an object
 * with `roles`, or the bare list; candidates may be missing, partial or wrong), replace the candidates with the ones the
 * inventory gives, and write the canonical file and its rows in research.md. Running it again changes nothing.
 *
 * Returns what only the agent can put right, and then writes nothing. A missing file, invalid JSON and a research.md
 * with no place for the rows are left as they are for the validator, which stays strict and judges the completed file.
 */
export function completeAudienceResolution(dir: string, facts: WorkspaceFacts | null, standards: readonly Standard[], map: AudienceMap | null = null, write = true): string[] {
  if (!hasAudienceInventory(facts)) return [];
  const found = regularFile(dir, AUDIENCES_FILE);
  if (found === "missing") return [];
  const research = regularFile(dir, "research.md");
  const links = [found === "other" && AUDIENCES_FILE, research === "other" && "research.md"].filter((x) => x !== false);
  if (links.length) return links.map((name) => `${name} must be a regular file in the play folder, not a link or a folder: write it there`);
  const path = join(dir, AUDIENCES_FILE);
  const before = readFileSync(path, "utf8");
  let raw: unknown;
  try {
    raw = JSON.parse(before);
  } catch {
    return [];
  }
  const written = Array.isArray(raw) ? raw : isRecord(raw) ? raw.roles : undefined;
  const list: unknown = Array.isArray(written) && written.every(isRecord) ? rawRoles(dir, written) : written;
  if (!Array.isArray(list)) return [`${AUDIENCES_FILE} must be {"roles": [ … ]}, one entry per audience role the play needs`];

  const errors: string[] = [];
  const names = list.map((r) => (isRecord(r) ? textOf(r.role) : undefined));
  const twice = [...new Set(names.filter((n, i) => n !== undefined && names.indexOf(n) !== i))];
  for (const name of twice) errors.push(`${AUDIENCES_FILE} has more than one block for the ${name} role: each role has one`);
  if (!names.includes("source")) errors.push(NO_SOURCE);
  const roles = list.map((r, i) => completeRole(facts, standards, r, i, errors, map)).filter((r) => r !== null);
  const leftIn = isRecord(raw) && given(raw.leftIn) ? z.array(LeftIn).safeParse(raw.leftIn) : null;
  if (leftIn && !leftIn.success) errors.push(`${AUDIENCES_FILE}: leftIn is a list of {"entry": "<audience map entry>", "why": "<one sentence>"}`);
  const reasons = leftIn?.success && leftIn.data.length ? { leftIn: leftIn.data } : {};
  errors.push(...exclusionErrors(facts, map, roles, reasons.leftIn ?? []));
  if (errors.length) return errors;
  const parsed = AudienceResolutionSchema.safeParse({ roles, ...reasons });
  if (!parsed.success) return parsed.error.issues.map((i) => `${AUDIENCES_FILE}: ${i.path.join(".") || "root"}: ${i.message}`);

  if (!write) return [];
  const after = `${JSON.stringify({ ...parsed.data, roles: shownRoles(dir, parsed.data.roles) }, null, 2)}\n`;
  if (after !== before) rewriteKeepingDate(path, after);
  if (research === "regular") {
    const file = join(dir, "research.md");
    const text = readFileSync(file, "utf8");
    const placed = placeResolutionBlock(text, blockIn(text, parsed.data));
    if (placed !== null && placed !== text) rewriteKeepingDate(file, placed);
  }
  return [];
}
