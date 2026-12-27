import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse, stringify } from "yaml";
import { z } from "zod";
import { clayText } from "./client-text.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { isSharedLedgerField } from "./field-budget.ts";
import { nowIso, readFile, removeFile, writeAtomic, zodIssues } from "./fsutil.ts";
import { canonical } from "./integrity.ts";
import { edgeSource, edgeTarget } from "./plan-graph.ts";
import { FieldConcept, type Prereqs } from "./schemas.ts";
import { conflictLine, confirmSaved, withClientLock } from "./standards.ts";
import { readElsewhere, readWorkspaceFacts } from "./workspace.ts";

/**
 * A client's field map (ORCHID-286): which of the client's own Audiences fields holds each concept, recorded once
 * by a person in clients/<id>/fields.yaml. Stages read the snapshot's copy; Plan refuses a `[GREENWARE]` field
 * that duplicates a mapped concept, Gate A binds the map, and the built draft's Audiences writes are checked
 * against it. A client with no fields.yaml is unaffected: every check here is a no-op.
 */

export const FIELD_ENTITIES = ["companies", "people", "deals"] as const;
export type FieldEntity = (typeof FIELD_ENTITIES)[number];

/** The concepts onboarding and `gw client status` ask about. An alias is a whole phrase, never one generic word like "stage". */
export const COMMON_CONCEPTS: ReadonlyArray<{ key: string; aliases: readonly string[] }> = [
  { key: "icp_score", aliases: ["icp score", "fit score", "icp fit", "icp fit score"] },
  { key: "tier", aliases: ["tier", "account tier"] },
  { key: "owner", aliases: ["owner", "account owner"] },
  { key: "lifecycle_stage", aliases: ["lifecycle stage"] },
  { key: "customer", aliases: ["customer", "is customer"] },
  { key: "do_not_contact", aliases: ["do not contact", "dnc"] },
];

/** The phrases that name a concept. A custom concept's alias is its own key, read as words. */
export function conceptAliases(concept: string): readonly string[] {
  return COMMON_CONCEPTS.find((c) => c.key === concept)?.aliases ?? [concept.replace(/[_-]+/g, " ")];
}

const who = { note: z.string().optional(), by: z.string().optional(), at: z.string().optional() };
const MappedField = z
  .object({ entityType: z.enum(FIELD_ENTITIES), id: z.string().min(1), name: z.string().min(1), dataType: z.string().min(1).default("text"), writable: z.boolean().default(false), ...who })
  .strict();
const NoField = z.object({ none: z.string().trim().min(1), ...who }).strict();
export type MappedField = z.infer<typeof MappedField>;
export type FieldEntry = MappedField | z.infer<typeof NoField>;
export type FieldMap = Record<string, FieldEntry>;

export function isMapped(e: FieldEntry | undefined): e is MappedField {
  return Boolean(e && "id" in e);
}

export function mappedFields(map: FieldMap): Array<[string, MappedField]> {
  return Object.entries(map)
    .filter((e): e is [string, MappedField] => isMapped(e[1]))
    .sort(([a], [b]) => a.localeCompare(b));
}

const FILE_HEADER = `# This client's own fields, by concept. Stages use these instead of guessing or creating a duplicate.
# Edit with: gw client decide <id> fields.<concept> "<field name or id>" [--writable] (or "none")
`;

/** Parse fields.yaml's text. An empty file is an empty map; anything else it can't read is a problem, never an empty map. */
export function parseFieldMap(text: string): { map: FieldMap; problem: string | null } {
  let raw: unknown;
  try {
    raw = parse(text);
  } catch (e) {
    const conflict = conflictLine(text);
    if (conflict !== null) return { map: {}, problem: `line ${conflict} has an unresolved git merge conflict` };
    return { map: {}, problem: `it isn't valid YAML (${(e as Error).message.split("\n")[0]})` };
  }
  const file = z.object({ fields: z.record(z.string(), z.unknown()).nullish() }).strict().safeParse(raw ?? {});
  if (!file.success) return { map: {}, problem: zodIssues(file.error) };
  const map: FieldMap = {};
  for (const [concept, value] of Object.entries(file.data.fields ?? {})) {
    if (!FieldConcept.safeParse(concept).success) return { map: {}, problem: `"${concept}" isn't a concept name (lowercase letters, digits, _ and -)` };
    const none = Boolean(value && typeof value === "object" && "none" in value);
    const entry = (none ? NoField : MappedField).safeParse(value);
    if (!entry.success) return { map: {}, problem: `fields.${concept}: ${zodIssues(entry.error)}` };
    map[concept] = entry.data;
  }
  return { map, problem: null };
}

function mapPath(f: Factory, clientId: string): string {
  return join(clientDir(f, clientId), "fields.yaml");
}

/** The live map, `{}` when the client has none. A file that can't be read stops the command and says why. */
export function loadFieldMap(f: Factory, clientId: string): FieldMap {
  const path = mapPath(f, clientId);
  if (!existsSync(path)) return {};
  const { map, problem } = parseFieldMap(readFileSync(path, "utf8"));
  if (problem) throw new FactoryError(`clients/${clientId}/fields.yaml can't be read: ${problem}. Fix or remove the file.`);
  return map;
}

/** The map in a play's context snapshot. */
export function fieldMapIn(dir: string): { map: FieldMap; problem: string | null } {
  const path = join(dir, ".greenware", "context", "client", "fields.yaml");
  return existsSync(path) ? parseFieldMap(readFile(path)) : { map: {}, problem: null };
}

export function saveFieldMap(f: Factory, clientId: string, map: FieldMap): void {
  const fields = Object.fromEntries(Object.entries(map).sort(([a], [b]) => a.localeCompare(b)));
  writeAtomic(mapPath(f, clientId), FILE_HEADER + stringify({ fields }));
}

/** What a map means to a plan: the gate hash and the Gate A compare use this, never who or when. */
export function fieldMapFingerprint(map: FieldMap): Array<Record<string, unknown>> {
  return Object.entries(map)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([concept, e]) => (isMapped(e) ? { concept, entityType: e.entityType, id: e.id, name: e.name, dataType: e.dataType, writable: e.writable } : { concept, none: true }));
}

export interface FieldDecision {
  concept: string;
  /** A field's name or id in this workspace, or "none". */
  value: string;
  entity?: string;
  writable?: boolean;
  note?: string;
  by?: string;
  /** What to say when several entities have the field: how this caller's words name one. Unset: the `--entity` flag. */
  ambiguous?: (entities: FieldEntity[]) => string;
}

const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

/** `gw client decide <id> fields.<concept> <value>`: a person's decision, resolved against the workspace's own field list. */
export function decideField(f: Factory, clientId: string, d: FieldDecision): { concept: string; entry: FieldEntry } {
  loadClient(f, clientId);
  return withClientLock(f, clientId, () => decideFieldLocked(f, clientId, d));
}

function decideFieldLocked(f: Factory, clientId: string, d: FieldDecision): { concept: string; entry: FieldEntry } {
  const key = `fields.${d.concept}`;
  if (process.env.GW_STAGE || process.env.GW_PLAY) throw new FactoryError(`${key} needs a person at the terminal, outside a play stage.`);
  if (!FieldConcept.safeParse(d.concept).success) throw new FactoryError(`${key} must be fields.<concept>, like fields.icp_score`);
  const value = d.value.trim();
  if (!value) throw new FactoryError(`${key} needs a field name or id, or "none"`);
  const map = loadFieldMap(f, clientId);
  const stamp = { ...(d.note?.trim() ? { note: d.note.trim() } : {}), by: d.by ?? process.env.USER ?? "human", at: nowIso() };
  const save = (entry: FieldEntry) => {
    // The same decision again is no new one: when it was made is what says whether a play was planned with it (decided.ts).
    const { at: _, by: __, ...says } = entry;
    const had = map[d.concept];
    if (had && canonical({ ...had, at: undefined, by: undefined }) === canonical(says)) return { concept: d.concept, entry: had };
    saveFieldMap(f, clientId, { ...map, [d.concept]: entry });
    confirmSaved(clientId, "fields.yaml", key, entry, loadFieldMap(f, clientId)[d.concept]);
    return { concept: d.concept, entry };
  };
  if (value.toLowerCase() === "none") {
    if (d.writable || d.entity) throw new FactoryError(`${key} none records that there is no such field; drop --writable and --entity`);
    return save({ none: d.note?.trim() || "no field in this workspace", ...stamp });
  }
  if (d.entity !== undefined && !(FIELD_ENTITIES as readonly string[]).includes(d.entity)) throw new FactoryError(`--entity must be one of ${FIELD_ENTITIES.join(", ")}`);
  const file = join(clientDir(f, clientId), "workspace.json");
  const facts = readWorkspaceFacts(file);
  const elsewhere = readElsewhere(f, clientId, file);
  if (elsewhere) throw new FactoryError(`gw can't look up a field for ${clientId} in its workspace.json: ${elsewhere}. Run gw client refresh ${clientId}, then decide again.`);
  if (!facts) throw new FactoryError(`${clientId} has no readable workspace facts. Run gw client refresh ${clientId}, then decide again.`);
  const all = FIELD_ENTITIES.filter((t) => !d.entity || t === d.entity).flatMap((entityType) => (facts.fields[entityType] ?? []).map((field) => ({ entityType, ...field })));
  const byId = all.filter((x) => x.id === value);
  const found = byId.length ? byId : all.filter((x) => x.name.toLowerCase() === value.toLowerCase());
  if (!found.length) {
    // "account" is in too many field names to suggest one by.
    const wanted = new Set([...words(value), ...conceptAliases(d.concept).flatMap(words)].filter((w) => !["account", "is", "do", "not"].includes(w)));
    const close = all.filter((x) => !x.name.startsWith("[GREENWARE] ") && words(x.name).some((w) => wanted.has(w))).slice(0, 5);
    const hint = close.length ? ` Close matches: ${close.map((x) => `"${x.name}" (${x.entityType})`).join(", ")}.` : "";
    throw new FactoryError(`${clientId}'s workspace has no ${d.entity ? `${d.entity} ` : ""}field "${value}".${hint} If it is new, run gw client refresh ${clientId} and decide again.`);
  }
  if (found.length > 1) {
    const entities = [...new Set(found.map((x) => x.entityType))];
    if (entities.length > 1 && d.ambiguous) throw new FactoryError(d.ambiguous(entities));
    throw new FactoryError(
      entities.length > 1
        ? `"${value}" is a field of ${entities.join(" and ")}; add --entity ${entities.join("|")}`
        : `more than one ${entities[0]} field is named "${value}"; use its id: ${found.map((x) => x.id).join(", ")}`,
    );
  }
  const field = found[0]!;
  if (field.name.startsWith("[GREENWARE] ")) throw new FactoryError(`"${field.name}" is a field Greenware created; the map records the client's own fields.`);
  const other = mappedFields(map).find(([concept, e]) => concept !== d.concept && e.id === field.id && e.entityType === field.entityType);
  if (other) throw new FactoryError(`"${field.name}" is already mapped as fields.${other[0]}. Map it once, or set that entry to "none" first.`);
  return save({ entityType: field.entityType, id: field.id, name: clayText(field.name) || field.id, dataType: field.dataType, writable: Boolean(d.writable), ...stamp });
}

/**
 * A field name as a shell argument in a command gw suggests. Names come from the client's workspace or an agent's
 * draft, so anything the shell would expand inside double quotes goes in single quotes.
 */
export function quotedName(name: string): string {
  return /^[\p{L}\p{N}_ .,:;?()[\]{}<>|*/&+#%@=~^'-]*$/u.test(name) ? `"${name}"` : `'${name.replaceAll("'", `'\\''`)}'`;
}

/** One line for a mapping, as `gw client decide` and `status` print it. */
export function describeEntry(e: FieldEntry): string {
  return isMapped(e) ? `${e.name} (${e.entityType}, ${e.id}, ${e.dataType}, ${e.writable ? "writable" : "read-only"})` : `none (${e.none})`;
}

export interface FieldMapStatus {
  /** fields.yaml couldn't be read: why. The other lists are then empty. */
  problem: string | null;
  mapped: Array<[string, MappedField]>;
  /** Concepts a person recorded as having no field. */
  none: string[];
  /** Common concepts nobody has decided yet. */
  unmapped: string[];
  /** Entries whose field the workspace facts no longer have, or have renamed. */
  stale: Array<{ concept: string; why: string }>;
}

/** What `gw client status` says about the map, checked against the workspace facts gw last collected. */
export function fieldMapStatus(f: Factory, clientId: string): FieldMapStatus {
  const path = mapPath(f, clientId);
  const { map, problem } = existsSync(path) ? parseFieldMap(readFileSync(path, "utf8")) : { map: {} as FieldMap, problem: null };
  const facts = readWorkspaceFacts(join(clientDir(f, clientId), "workspace.json"));
  const mapped = mappedFields(map);
  return {
    problem,
    mapped,
    none: Object.keys(map).filter((c) => !isMapped(map[c])).sort(),
    unmapped: problem ? [] : COMMON_CONCEPTS.map((c) => c.key).filter((c) => !map[c]),
    stale: facts?.audiencesAvailable
      ? mapped.flatMap(([concept, m]) => {
          const now = facts.fields[m.entityType]?.find((x) => x.id === m.id);
          if (!now) return [{ concept, why: `"${m.name}" (${m.id}) is no longer in the workspace` }];
          return clayText(now.name) === clayText(m.name) ? [] : [{ concept, why: `"${m.name}" is now named "${now.name}"` }];
        })
      : [],
  };
}

/** A workspace field whose name holds one of the concept's phrases, to suggest in the decide command. */
export function suggestedField(f: Factory, clientId: string, concept: string): string | null {
  const facts = readWorkspaceFacts(join(clientDir(f, clientId), "workspace.json"));
  const taken = new Set(mappedFields(fieldMapStatus(f, clientId).problem ? {} : loadFieldMap(f, clientId)).map(([, m]) => m.id));
  const candidates = FIELD_ENTITIES.flatMap((t) => facts?.fields[t] ?? []).filter((x) => !x.name.startsWith("[GREENWARE] ") && !taken.has(x.id));
  return candidates.find((x) => conceptAliases(concept).some((alias) => ` ${words(x.name).join(" ")} `.includes(` ${alias} `)))?.name ?? null;
}

// Onboarding proposes a map; only a person's accept makes it the client's.

const ProposedInput = z.object({ fields: z.record(z.string(), z.object({ entityType: z.enum(FIELD_ENTITIES), id: z.string().min(1) })) });

function proposalPath(f: Factory, clientId: string): string {
  return join(clientDir(f, clientId), "fields.proposed.yaml");
}

function describeProposed(concept: string, e: MappedField): string {
  return `${concept} → ${describeEntry(e)}`;
}

/**
 * The research agent's fields.json, kept only where it names a real field of the client's for a concept nobody has
 * decided. Names and types come from the workspace facts, never from the agent; every proposal is read-only.
 */
export function proposeFieldMap(f: Factory, clientId: string, agentFile: string, factsFile: string, log: (m: string) => void = () => {}): string[] {
  if (!existsSync(agentFile) || !existsSync(factsFile)) return [];
  let proposed: z.infer<typeof ProposedInput>;
  let facts: Record<string, Array<{ id: string; name: string; dataType: string }>>;
  try {
    proposed = ProposedInput.parse(JSON.parse(readFileSync(agentFile, "utf8")));
    facts = (JSON.parse(readFileSync(factsFile, "utf8")) as { fields: typeof facts }).fields;
  } catch (e) {
    log(`  (fields.json from the research agent was not valid and was skipped: ${(e as Error).message.slice(0, 160)})`);
    return [];
  }
  const current = loadFieldMap(f, clientId);
  const taken = new Set(mappedFields(current).map(([, m]) => `${m.entityType}:${m.id}`));
  const map: FieldMap = {};
  for (const [concept, want] of Object.entries(proposed.fields)) {
    const field = facts[want.entityType]?.find((x) => x.id === want.id);
    const key = `${want.entityType}:${want.id}`;
    if (!FieldConcept.safeParse(concept).success || current[concept] || !field || field.name.startsWith("[GREENWARE] ") || taken.has(key)) continue;
    taken.add(key);
    map[concept] = { entityType: want.entityType, id: field.id, name: clayText(field.name) || field.id, dataType: field.dataType, writable: false, by: "onboarding", at: nowIso() };
  }
  if (!Object.keys(map).length) return [];
  withClientLock(f, clientId, () => writeAtomic(proposalPath(f, clientId), `# Onboarding's proposal. Review it, then: gw client research ${clientId} --accept-proposal\n${stringify({ fields: map })}`));
  return mappedFields(map).map(([concept, m]) => describeProposed(concept, m));
}

/** Adopt or discard fields.proposed.yaml. What a person already decided stands. `page`: the proposal as a person was shown it, and which concepts of it: what the file holds by then is not adopted unseen. */
export function resolveFieldProposal(f: Factory, clientId: string, action: "accept" | "discard", page?: { shown: FieldMap; only: (concept: string) => boolean }): string {
  return withClientLock(f, clientId, () => resolveFieldProposalLocked(f, clientId, action, page));
}

function resolveFieldProposalLocked(f: Factory, clientId: string, action: "accept" | "discard", page?: { shown: FieldMap; only: (concept: string) => boolean }): string {
  const path = proposalPath(f, clientId);
  if (!existsSync(path)) throw new FactoryError(`No fields.proposed.yaml to ${action}: run \`gw client research ${clientId}\` first.`);
  if (action === "discard") {
    removeFile(path);
    return "discarded fields.proposed.yaml; fields.yaml is unchanged";
  }
  if (process.env.GW_STAGE || process.env.GW_PLAY) throw new FactoryError("accepting a field map needs a person at the terminal, outside a play stage.");
  const { map: waiting, problem } = parseFieldMap(readFileSync(path, "utf8"));
  if (problem) throw new FactoryError(`clients/${clientId}/fields.proposed.yaml can't be read: ${problem}. Fix it or discard it.`);
  const map = loadFieldMap(f, clientId);
  const taken = new Set(mappedFields(map).map(([, m]) => `${m.entityType}:${m.id}`));
  const adopted: string[] = [];
  for (const [concept, e] of Object.entries(page?.shown ?? waiting)) {
    if ((page && !page.only(concept)) || map[concept] || (isMapped(e) && taken.has(`${e.entityType}:${e.id}`))) continue;
    map[concept] = { ...e, by: process.env.USER ?? "human", at: nowIso() };
    adopted.push(isMapped(e) ? describeProposed(concept, e) : `${concept} → no field`);
  }
  if (adopted.length) {
    saveFieldMap(f, clientId, map);
    confirmSaved(clientId, "fields.yaml", "the accepted proposal", map, loadFieldMap(f, clientId));
  }
  if (!page || Bun.deepEquals(page.shown, waiting)) removeFile(path); // a newer one waits to be shown
  return adopted.length ? `accepted fields.proposed.yaml into fields.yaml: ${adopted.join("; ")}` : "fields.yaml already decides everything proposed; removed fields.proposed.yaml";
}

// Plan: a new [GREENWARE] field must not duplicate a mapped concept.

/** `[GREENWARE] lookalikes: Fit Score (0-100)` → "fit score". */
function fieldPhrase(name: string): string {
  return words(name.replace(/^\[GREENWARE\]\s*/i, "").replace(/^[^:]*:\s*/, "").replace(/\([^)]*\)/g, " ")).join(" ");
}

function namesConcept(name: string, concept: string): boolean {
  const phrase = fieldPhrase(name);
  // A one-word alias matches only the whole name, so "Play Owner Email" isn't an owner field.
  return conceptAliases(concept).some((alias) => phrase === alias || (alias.includes(" ") && phrase.endsWith(` ${alias}`)));
}

export interface FieldDuplicate {
  field: string;
  concept: string;
  mapped: MappedField;
}

/** The plan's new fields that duplicate a mapped one: by the `concept` the plan gives it, or by its name. */
export function fieldDuplicates(map: FieldMap, fields: Prereqs["fields"]): FieldDuplicate[] {
  return fields.flatMap((field) => {
    if (isSharedLedgerField(field.name)) return [];
    return mappedFields(map)
      .filter(([concept, m]) => m.entityType === field.entityType && (field.concept === concept || namesConcept(field.name, concept)))
      .map(([concept, mapped]) => ({ field: field.name, concept, mapped }));
  });
}

export function checkFieldMap(dir: string, prereqs: Pick<Prereqs, "fields" | "fieldMapRequest">): string[] {
  const { map, problem } = fieldMapIn(dir);
  if (problem) return [`prereqs.json: the client's field map can't be read (${problem}); a person fixes clients/<id>/fields.yaml before the plan can be checked`];
  const duplicates = fieldDuplicates(map, prereqs.fields);
  const requests = prereqs.fieldMapRequest ?? [];
  const same = (a: { field: string; concept: string }, b: { field: string; concept: string }) => a.field === b.field && a.concept === b.concept;
  return [
    ...duplicates
      .filter((d) => !requests.some((r) => same(r, d)))
      .map(
        (d) =>
          `prereqs.json: "${d.field}" duplicates the client's own field "${d.mapped.name}" (fields.${d.concept}, ${d.mapped.entityType}, ${d.mapped.id}). Use that field and drop this one. If the plan truly needs both, add "fieldMapRequest": [{"field": "${d.field}", "concept": "${d.concept}", "reason": "<why>"}] for a person to approve at Gate A.`,
      ),
    ...requests
      .filter((r) => !duplicates.some((d) => same(r, d)))
      .map((r) => `prereqs.json: fieldMapRequest names "${r.field}" for fields.${r.concept}, but no new field in "fields" duplicates that mapping; remove the entry`),
  ];
}

// Build and Verify: what the draft writes to Audiences.

/** The Clay actions that write an Audiences record's fields. */
const AUDIENCE_WRITE = /^(upsert|update|create)-audiences?-records?$/;

interface AudienceWrite {
  keys: string[];
  entity?: FieldEntity;
  /** Why the written fields can't be listed, when they can't. */
  opaque?: string;
}

/** Every object in a node body that calls an Audiences write, wherever Clay nests it. */
function writeCalls(value: unknown, out: Array<Record<string, unknown>> = []): Array<Record<string, unknown>> {
  if (Array.isArray(value)) for (const v of value) writeCalls(v, out);
  else if (value && typeof value === "object") {
    const o = value as Record<string, unknown>;
    if (typeof o.actionKey === "string" && AUDIENCE_WRITE.test(o.actionKey)) out.push(o);
    for (const v of Object.values(o)) writeCalls(v, out);
  }
  return out;
}

const fixed = (mapping: unknown): unknown => {
  const m = mapping as { type?: unknown; value?: unknown } | undefined;
  return m && typeof m === "object" && m.type === "static" ? m.value : undefined;
};

const ENTITY_WORDS: Record<string, FieldEntity> = { companies: "companies", company: "companies", account: "companies", accounts: "companies", people: "people", person: "people", contact: "people", contacts: "people", deals: "deals", deal: "deals", opportunity: "deals" };

function writeOf(call: Record<string, unknown>): AudienceWrite {
  const config = (call.inputMappingConfig ?? {}) as Record<string, unknown>;
  const keys = new Set<string>();
  let opaque: string | undefined;
  for (const [input, mapping] of Object.entries(config)) {
    const [group, first, second] = input.split("|");
    if (group !== "recordFields") continue;
    if (first === undefined) {
      const value = fixed(mapping);
      if (value && typeof value === "object" && !Array.isArray(value)) for (const k of Object.keys(value)) keys.add(k);
      else opaque = "recordFields is filled at run time";
    } else if (first === "selectedRecordFields") {
      let value = fixed(mapping);
      if (typeof value === "string") {
        try {
          value = JSON.parse(value);
        } catch {
          value = undefined;
        }
      }
      if (Array.isArray(value) && value.every((v) => typeof v === "string")) for (const k of value) keys.add(k);
      else opaque = "recordFields|selectedRecordFields isn't a fixed list of field ids";
    } else if (first === "writeMode") {
      if (second) keys.add(second);
    } else keys.add(first);
  }
  if (!keys.size) opaque ??= "it maps no recordFields";
  const entity = ENTITY_WORDS[String(fixed(config.entity_type ?? config.entityType) ?? "").toLowerCase()];
  return { keys: [...keys], ...(entity ? { entity } : {}), ...(opaque ? { opaque } : {}) };
}

export interface DraftNode {
  id: string;
  name: string;
  body: Record<string, unknown>;
}

interface RouteEdge {
  from: string;
  to: string;
  ruleId?: string;
  isDefault: boolean;
}

type RawEdge = { ruleId?: unknown; routeId?: unknown; isDefaultRoute?: unknown; routingCriteria?: unknown };

function routeEdge(e: RawEdge, from: string | null, to: string | null): RouteEdge[] {
  if (!from || !to) return [];
  const rule = e.ruleId ?? e.routeId ?? (e.routingCriteria === "default" ? undefined : e.routingCriteria);
  return [{ from, to, ...(typeof rule === "string" ? { ruleId: rule } : {}), isDefault: e.isDefaultRoute === true || e.routingCriteria === "default" }];
}

/**
 * The draft's edges with their routes. A node's incoming edges carry the route; a link Clay lists only as outgoing
 * or in the summary is added too, so no way into a write goes unseen.
 */
function routeEdges(nodes: DraftNode[], summaryEdges: unknown): RouteEdge[] {
  const list = (v: unknown): RawEdge[] => (Array.isArray(v) ? (v as RawEdge[]) : []);
  const incoming = nodes.flatMap((n) => list(n.body.incomingEdges).flatMap((e) => routeEdge(e, edgeSource(e), n.id)));
  const listed = new Set(incoming.map((e) => `${e.from}\n${e.to}`));
  const elsewhere = [
    ...nodes.flatMap((n) => list(n.body.outgoingEdges).flatMap((e) => routeEdge(e, n.id, edgeTarget(e)))),
    ...list(summaryEdges).flatMap((e) => routeEdge(e, edgeSource(e), edgeTarget(e))),
  ];
  return [...incoming, ...elsewhere.filter((e) => !listed.has(`${e.from}\n${e.to}`))];
}

export interface WriteSwitchInput {
  writesWhen: Record<string, boolean>;
}

/** Whether a rules condition can only be true when the run is live: run_mode = live, or a write switch at its writes-on value. */
function requiresLive(condition: unknown, switches: readonly WriteSwitchInput[]): boolean {
  const c = condition as { type?: unknown; combinationMode?: unknown; items?: unknown; dataPath?: unknown; operator?: unknown; value?: unknown } | undefined;
  if (!c || typeof c !== "object") return false;
  if (c.type === "GroupOp") {
    const items = Array.isArray(c.items) ? c.items : [];
    if (!items.length) return false;
    return c.combinationMode === "Or" ? items.every((i) => requiresLive(i, switches)) : c.combinationMode === "And" && items.some((i) => requiresLive(i, switches));
  }
  if (c.type !== "BinOp" || !Array.isArray(c.dataPath) || c.dataPath.length !== 1) return false;
  const input = String(c.dataPath[0]);
  if (input === "run_mode") return c.operator === "Equal" && c.value === "live";
  return switches.some((s) => {
    if (!Object.hasOwn(s.writesWhen, input)) return false;
    const on = s.writesWhen[input]!;
    return c.operator === (on ? "True" : "False") || (c.operator === "Equal" && (c.value === on || c.value === String(on)));
  });
}

/** Node ids a run can reach without ever taking an approval route: a non-default rule that requires a live run. */
function reachableWithoutApproval(nodes: DraftNode[], edges: RouteEdge[], switches: readonly WriteSwitchInput[]): Set<string> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const approves = (e: RouteEdge): boolean => {
    const source = byId.get(e.from)?.body;
    if (!source || e.isDefault || !e.ruleId || source.nodeType !== "conditional" || source.conditionalMode !== "rules") return false;
    const rules = (source.rulesConditionalConfig as { rules?: unknown } | undefined)?.rules;
    const rule = Array.isArray(rules) ? (rules as Array<{ id?: unknown; condition?: unknown }>).find((r) => r.id === e.ruleId) : undefined;
    return requiresLive(rule?.condition, switches);
  };
  const open = new Set(nodes.filter((n) => !edges.some((e) => e.to === n.id)).map((n) => n.id));
  // An edge from something that isn't a node (a trigger) starts a path too.
  for (const e of edges) if (!byId.has(e.from)) open.add(e.to);
  // A node no entry leads to (a loop with no way in listed) counts as open too.
  const reached = new Set(open);
  for (const id of reached) for (const e of edges) if (e.from === id) reached.add(e.to);
  for (const n of nodes) if (!reached.has(n.id)) open.add(n.id);
  for (const id of open) for (const e of edges) if (e.from === id && !approves(e)) open.add(e.to);
  return open;
}

export interface FieldWriteInput {
  client: string;
  map: FieldMap;
  nodes: DraftNode[];
  /** `summary.edges` from `graph get`, used when no node lists incoming edges. */
  summaryEdges?: unknown;
  switches: readonly WriteSwitchInput[];
  /** Ids and names of fields Greenware created: always writable by a play. */
  own: ReadonlySet<string>;
  /** The workspace's field names by id, so a message can name an unmapped field. */
  names?: ReadonlyMap<string, string>;
}

/**
 * Every Audiences write in a built draft, against the client's map: a read-only field is never written, a writable
 * one only behind an approval route, and a client field the map doesn't hold isn't written at all.
 */
export function fieldWriteErrors({ client, map, nodes, summaryEdges, switches, own, names = new Map() }: FieldWriteInput): string[] {
  if (!Object.keys(map).length) return [];
  const open = reachableWithoutApproval(nodes, routeEdges(nodes, summaryEdges), switches);
  const errors: string[] = [];
  for (const node of nodes) {
    const label = `node "${node.name || node.id}"`;
    for (const write of writeCalls(node.body).map(writeOf)) {
      if (write.opaque) errors.push(`${label} writes Audiences records without a fixed list of fields: ${write.opaque}. Write from a tool node with a fixed recordFields|selectedRecordFields list.`);
      for (const key of write.keys) {
        const mapped = mappedFields(map).filter(([, m]) => (m.id === key || m.name.toLowerCase() === key.toLowerCase()) && (!write.entity || m.entityType === write.entity));
        const readOnly = mapped.find(([, m]) => !m.writable);
        if (readOnly) {
          const [concept, m] = readOnly;
          errors.push(`${label} writes "${m.name}" (fields.${concept}), which ${client}'s field map marks read-only. Remove that write, or a person allows it: gw client decide ${client} fields.${concept} ${quotedName(m.name)} --writable`);
        } else if (mapped.length) {
          const [concept, m] = mapped[0]!;
          if (open.has(node.id)) {
            errors.push(`${label} writes "${m.name}" (fields.${concept}) without an approval branch. Reach it only through a rules conditional's non-default route that tests run_mode Equal "live" (or a declared write switch at its writes-on value).`);
          }
        } else if (!own.has(key) && !key.startsWith("[GREENWARE] ")) {
          const name = names.get(key) ?? key;
          errors.push(`${label} writes "${name}"${name === key ? "" : ` (${key})`}, a client field that isn't in ${client}'s field map. Write a [GREENWARE] field instead, or a person maps it: gw client decide ${client} fields.<concept> ${quotedName(name)} --writable`);
        }
      }
    }
  }
  return [...new Set(errors)];
}
