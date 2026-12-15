/**
 * Audience resolution (ORCHID-418): before Spec, Research ranks the client's saved audiences against the cut each role
 * of the play needs, and writes `<play>/audiences.json` plus the same rows in research.md.
 *
 * Everything but the target cut and the candidate ids is computed here, from the saved filter ASTs in the client's
 * workspace.json (the ORCHID-417 inventory): which predicates a candidate is missing or has extra, its verdict, count,
 * delta, standards, plays and signals, and its rank. Never from prose, and never from a model's score. The validator
 * recomputes each candidate and refuses one that disagrees.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { filterLines, normalizeRelativeDates } from "./audience-filter.ts";
import { canonical } from "./integrity.ts";
import {
  AUDIENCE_VERDICTS,
  type AudienceCandidate,
  type AudienceResolution,
  AudienceResolutionSchema,
  type AudienceRole,
  type WorkspaceAudience,
  type WorkspaceFacts,
} from "./schemas.ts";
import type { Standard } from "./standards.ts";
import { normalizeFilterForComparison, summarizeAudienceFilter } from "./workspace.ts";

export const AUDIENCES_FILE = "audiences.json";

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** One predicate of a filter: a comparison key (canonical, order- and relative-date-spelling-free) and a label for people. */
export interface Predicate {
  key: string;
  label: string;
}

function predicateLabel(node: unknown): string {
  if (isRecord(node) && typeof node.key === "string" && node.dataPath === undefined && node.type !== "GroupOp") return summarizeAudienceFilter(node);
  return filterLines(node).map((l) => l.trim()).join(" › ");
}

/**
 * The predicates a filter ANDs together: the items of its top-level And group (nested And groups flattened), or the
 * whole filter when its root is anything else (an Or group, a single condition). An empty And group is all records: none.
 */
export function filterPredicates(filter: unknown): Predicate[] {
  const out = new Map<string, Predicate>();
  const visit = (node: unknown) => {
    if (isRecord(node) && node.type === "GroupOp" && typeof node.combinationMode === "string" && node.combinationMode.toLowerCase() === "and" && Array.isArray(node.items)) {
      for (const item of node.items) visit(item);
      return;
    }
    const key = canonical(normalizeFilterForComparison(normalizeRelativeDates(node)) ?? null);
    if (!out.has(key)) out.set(key, { key, label: predicateLabel(node) });
  };
  visit(filter);
  return [...out.values()].sort((a, b) => a.label.localeCompare(b.label) || a.key.localeCompare(b.key));
}

/** The target's predicates the candidate lacks (`missing`) and the candidate's the target lacks (`extra`). */
export function predicateDiff(target: unknown, candidate: unknown): { missing: string[]; extra: string[]; shared: number } {
  const t = filterPredicates(target);
  const c = filterPredicates(candidate);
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
 * audience of another entity type is refused before its count, filter or usage is read.
 */
export function inventoryCandidate(
  facts: WorkspaceFacts,
  standards: readonly Standard[],
  role: { role: string; entityType: string; target: unknown; expected: number | null },
  id: string,
): { candidate: Unranked } | { error: string } {
  const found = findAudience(facts, id);
  if (!found) return { error: `${role.role} candidate ${id} isn't in this client's audience inventory (workspace.json); only this client's saved audiences can be candidates` };
  if (found.entityType !== role.entityType) {
    return { error: `${role.role} candidate ${id} ("${found.audience.name}") is a ${found.entityType} audience, but the ${role.role} role needs ${role.entityType}: refused before any count (an entity-type mismatch can't be reused or remixed)` };
  }
  const a = found.audience;
  if (a.filter === undefined || a.filter === null) return { error: `${role.role} candidate ${id} ("${a.name}") has no saved filter in workspace.json, so its predicates can't be compared; run gw client refresh` };
  const { missing, extra, shared } = predicateDiff(role.target, a.filter);
  const verdict = !missing.length && !extra.length ? "reuse" : "remix";
  if (verdict === "remix" && shared === 0 && filterPredicates(role.target).length > 0) {
    return { error: `${role.role} candidate ${id} ("${a.name}") shares no predicate with the target cut, so it isn't a remix of it; drop it (the new row covers building the cut)` };
  }
  const count = typeof a.count === "number" ? a.count : null;
  return {
    candidate: {
      id,
      name: a.name,
      verdict,
      missing,
      extra,
      count,
      expected: role.expected,
      delta: count !== null && role.expected !== null ? count - role.expected : null,
      standards: audienceStandards(id, standards),
      usedBy: [...(a.usedBy ?? [])],
      pinnedBy: [...(a.pinnedBy ?? [])],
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
 * Every candidate the inventory offers a role: each saved audience of the role's entity type that is a reuse or a
 * remix of the target, plus the new row, ranked. Reads only the given client's facts, so no other client's audience
 * can appear.
 */
export function resolveRole(
  facts: WorkspaceFacts,
  standards: readonly Standard[],
  role: { role: string; entityType: string; target: unknown; expected: number | null },
): AudienceCandidate[] {
  const out: Unranked[] = [];
  for (const a of facts.audiences[role.entityType] ?? []) {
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

/** The research.md block for one role. Research pastes it as is; the validator looks for every line. */
export function renderRole(r: AudienceRole): string[] {
  if (r.notApplicable !== undefined) return [`### Audience resolution: ${r.role} (${r.entityType})`, `- not applicable: ${r.notApplicable}`];
  const target = filterPredicates(r.target).map((p) => p.label);
  const lines = [
    `### Audience resolution: ${r.role} (${r.entityType})`,
    `- target: ${target.length ? target.join(" AND ") : "all records"} · expected ${r.expected === null || r.expected === undefined ? "unknown" : n(r.expected)}`,
  ];
  const chosen = r.chosen === "new" ? r.candidates.find((c) => c.verdict === "new") : r.candidates.find((c) => c.id === r.chosen);
  for (const c of [...r.candidates].sort((a, b) => a.rank - b.rank)) lines.push(candidateLine(c, c === chosen));
  if (r.reason) lines.push(`- why not rank 1: ${r.reason}`);
  return lines;
}

/** The whole research.md audience-resolution block. */
export function renderAudienceResolution(res: AudienceResolution): string {
  return res.roles.map((r) => renderRole(r).join("\n")).join("\n\n");
}

/** Whether the client has an audience inventory to resolve against: Audiences on, and at least one saved filter. */
export function hasAudienceInventory(facts: WorkspaceFacts | null): facts is WorkspaceFacts {
  return !!facts?.audiencesAvailable && Object.values(facts.audiences).some((list) => list.some((a) => a.filter !== undefined && a.filter !== null));
}

const FIELDS: Array<keyof AudienceCandidate> = ["name", "verdict", "rank", "missing", "extra", "count", "expected", "delta", "standards", "usedBy", "pinnedBy"];

/** Check one role against the inventory. Errors name the role, the candidate and the field. */
export function checkRole(facts: WorkspaceFacts, standards: readonly Standard[], r: AudienceRole): string[] {
  const errors: string[] = [];
  const where = `${AUDIENCES_FILE}: ${r.role}`;
  if (r.notApplicable !== undefined) return errors;
  const role = { role: r.role, entityType: r.entityType, target: r.target, expected: r.expected ?? null };
  const computed: Unranked[] = [];
  const news = r.candidates.filter((c) => c.verdict === "new" || c.id === null);
  if (news.length !== 1) errors.push(`${where} needs exactly one new row (id null, verdict new), the trade-off of building the cut; it has ${news.length}`);
  const ids = r.candidates.map((c) => c.id).filter((id): id is string => id !== null);
  if (new Set(ids).size !== ids.length) errors.push(`${where} lists a candidate more than once`);
  let refused = false;
  for (const id of new Set(ids)) {
    const got = inventoryCandidate(facts, standards, role, id);
    if ("error" in got) {
      errors.push(`${AUDIENCES_FILE}: ${got.error}`);
      refused = true;
    } else computed.push(got.candidate);
  }
  if (news.length === 1) computed.push(newCandidate(role));
  // A saved audience that already is the cut can't be left out: hiding a reuse costs a Gate A cycle.
  for (const c of resolveRole(facts, standards, role)) {
    if (c.verdict === "reuse" && !ids.includes(c.id!)) errors.push(`${where}: ${c.id} ("${c.name}") is a saved audience whose filter is exactly the target cut (reuse); list it as a candidate`);
  }
  if (refused || errors.length) return errors;
  const ranked = rankCandidates(computed);
  for (const want of ranked) {
    const have = r.candidates.find((c) => c.id === want.id)!;
    const label = want.id ?? "new";
    for (const k of FIELDS) {
      if (k === "name" && want.verdict === "new") continue;
      if (canonical(have[k]) !== canonical(want[k])) {
        errors.push(`${where} candidate ${label} has ${k} ${JSON.stringify(have[k])}, but the inventory's saved filter and counts give ${JSON.stringify(want[k])}`);
      }
    }
  }
  const chosen = r.chosen === "new" ? ranked.find((c) => c.verdict === "new") : ranked.find((c) => c.id === r.chosen);
  if (!chosen) errors.push(`${where}: chosen "${r.chosen}" isn't one of its candidates (an id listed, or "new")`);
  else if (chosen.rank !== 1 && !r.reason) errors.push(`${where}: chosen ${r.chosen} is rank ${chosen.rank}; say why not rank 1 in reason`);
  return errors;
}

/**
 * Research's audience-resolution check. Only when the client has an audience inventory: `audiences.json` must parse,
 * resolve a `source` role, agree with the inventory, and research.md must carry the rendered rows.
 */
export function validateAudienceResolution(dir: string, facts: WorkspaceFacts | null, standards: readonly Standard[]): string[] {
  if (!hasAudienceInventory(facts)) return [];
  const path = join(dir, AUDIENCES_FILE);
  if (!existsSync(path)) {
    return [`${AUDIENCES_FILE} is missing: this client has an audience inventory (workspace.json), so Research resolves each role the play needs (at least source) against it, with reuse / remix / new candidates`];
  }
  let res: AudienceResolution;
  try {
    const parsed = AudienceResolutionSchema.safeParse(JSON.parse(readFileSync(path, "utf8")));
    if (!parsed.success) return parsed.error.issues.map((i) => `${AUDIENCES_FILE}: ${i.path.join(".") || "root"}: ${i.message}`);
    res = parsed.data;
  } catch {
    return [`${AUDIENCES_FILE} isn't valid JSON`];
  }
  const errors: string[] = [];
  const roles = res.roles.map((r) => r.role);
  if (new Set(roles).size !== roles.length) errors.push(`${AUDIENCES_FILE}: each role has one resolution block`);
  if (!roles.includes("source")) errors.push(`${AUDIENCES_FILE} has no resolution block for the source role: resolve it against the inventory, or mark it notApplicable with the reason (records arrive with a webhook or CSV)`);
  for (const r of res.roles) errors.push(...checkRole(facts, standards, r));
  if (errors.length) return errors;
  const research = join(dir, "research.md");
  const text = existsSync(research) ? readFileSync(research, "utf8") : "";
  const present = new Set(text.split("\n").map((l) => l.trim()));
  const absent = renderAudienceResolution(res).split("\n").filter((l) => l.trim() && !present.has(l.trim()));
  if (absent.length) {
    errors.push(`research.md doesn't carry the audience resolution from ${AUDIENCES_FILE}; put these lines under "## Existing data", as written: ${absent.slice(0, 4).map((l) => JSON.stringify(l)).join(", ")}${absent.length > 4 ? ` (+${absent.length - 4} more)` : ""}`);
  }
  return errors;
}
