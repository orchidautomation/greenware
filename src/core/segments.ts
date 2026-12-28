import { writeSignedRecord } from "./artifacts.ts";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { notOurs, resourcesNow, saidOfNamed } from "../clay/answers.ts";
import { CALL_RUNS_MS, clayx, type ClayCallOptions, ClayUnavailableError, definitelyNotAccepted, notFound, pendingCreate, throwIfClayUnavailable } from "../clay/clayx.ts";
import { canBeMadeBy, confirmable, sinceSent, whyNot } from "../clay/made-by.ts";
import { addResource, loadResources } from "../clay/resources.ts";
import { SETTLE_S } from "./draft-lock.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { listConditions, listError } from "./filter-lists.ts";
import { badFileError, nowIso, readFile, readJson, sha256, writeJson } from "./fsutil.ts";
import { canonical, signRecord, verifyRecord } from "./integrity.ts";
import { acquireLease, createExclusive, holderName, newRunId } from "./lease.ts";
import { type LedgerResolution, type LedgerStart, readLedger, unanswered } from "./ledger.ts";
import { loadPlay, type PlayRef, playDir, refString } from "./play.ts";
import { SegmentContract, SegmentCount } from "./schemas.ts";
import { verifyDslAstCut } from "./setup.ts";
import { clockTime } from "./wait-out.ts";
import { loadStandards, standardApplies, standardsIn } from "./standards.ts";

function readContract(dir: string) {
  const path = join(dir, "segment.json");
  try {
    const text = readFileSync(path, "utf8");
    return { text, contract: SegmentContract.parse(JSON.parse(text)) };
  } catch (e) {
    throw badFileError(path, e, "Write the segment contract before requesting a count.");
  }
}

/** The filter's conditions that compare with a list Clay may not read as one. `own`: with the values, for what is shown and not saved. */
const listErrors = (dir: string, own: boolean) => listConditions(readContract(dir).contract.filter).map((c) => listError("segment.json: the filter", c, own));

/** The same for a segment waiting at Gate A. A contract that can't be read has a refusal of its own when it is saved. */
export function segmentListErrors(dir: string): string[] {
  try {
    return listErrors(dir, true);
  } catch {
    return [];
  }
}

export function validateSegmentContract(dir: string): string[] {
  try {
    return listErrors(dir, false);
  } catch (e) {
    return [(e as Error).message];
  }
}

function inputs(f: Factory, ref: PlayRef, stage: "spec" | "gate_a") {
  const state = loadPlay(f, ref);
  if (state.deliverable !== "segment" || state.stage !== stage || state.status !== (stage === "spec" ? "running" : "gate")) {
    throw new FactoryError(`The segment ${stage === "spec" ? "count" : "save"} must run at ${stage} of a segment play.`);
  }
  const specRun = state.attempts.filter((a) => a.stage === "spec").at(-1)?.runId;
  if (!specRun) throw new FactoryError("No signed segment spec attempt to bind the count to.");
  const dir = playDir(f, ref);
  const { text, contract } = readContract(dir);
  const spec = readFileSync(join(dir, "spec.md"), "utf8");
  const standards = loadStandards(f, ref.client);
  if (canonical(standards) !== canonical(standardsIn(dir))) throw new FactoryError("Client standards have changed; run Spec again.");
  const required = new Set(standards.filter((s) => standardApplies(spec, s.key)).flatMap((s) =>
    s.golden.filter((g) => g.entityType === contract.entityType).map((g) => `${s.key}:${g.recordId}`)));
  for (const g of contract.golden) {
    if (!required.delete(`${g.standard}:${g.recordId}`)) throw new FactoryError(`segment.json: unexpected or duplicate golden ${g.standard}:${g.recordId}`);
  }
  if (required.size) throw new FactoryError(`segment.json: missing golden membership expectations for ${[...required].join(", ")}`);
  const client = loadClient(f, ref.client);
  if (!client.clayWorkspaceId) throw new FactoryError("Pin the client's Clay workspace before counting a segment.");
  const binding = {
    play: refString(ref), workspace: client.clayWorkspaceId, mode: f.config.clay, specRun,
    contractHash: sha256([spec, text, canonical(standards)]),
  };
  const options: ClayCallOptions = { factory: f, client, stage, play: ref, mode: f.config.clay };
  return { dir, contract, binding, options };
}

function call(options: ClayCallOptions, args: string[]) {
  const r = clayx(args, options);
  if (r.exitCode !== 0) throwIfClayUnavailable(r);
  if (r.exitCode !== 0) throw new FactoryError(`clay ${r.classified.path.join(" ")} failed (exit ${r.exitCode}): ${r.stderr.trim()}`);
  return r.json;
}

const Cursor = z.string().min(1).optional();
const IdsPage = z.object({ data: z.array(z.number().int().positive()), cursor: Cursor });
const ListPage = z.object({ data: z.array(z.object({ id: z.string().min(1), name: z.string() })), cursor: Cursor });

function* pages<T>(read: (cursor: string[]) => { data: T[]; cursor?: string }) {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = read(cursor ? ["--cursor", cursor] : []);
    yield page.data;
    cursor = page.cursor;
    if (cursor) {
      if (seen.has(cursor) || !page.data.length) throw new FactoryError("Clay returned an incomplete or repeated page; cannot verify this segment.");
      seen.add(cursor);
    }
  } while (cursor);
}

/** Validation problems with the counted segment. Throws ClayUnavailableError when Clay could not be read, which says nothing about the contract. */
export function checkSegmentCount(f: Factory, ref: PlayRef): string[] {
  try {
    const { dir, contract, binding, options } = inputs(f, ref, "spec");
    const path = join(dir, "segment-count.json");
    rmSync(path, { force: true });
    const filter = ["--entity-type", contract.entityType, "--filter", JSON.stringify(contract.filter)];
    const { count } = verifyDslAstCut(contract, (args) => call(options, args), (why) => {
      throw new FactoryError(why + ". Fix the DSL query or its AST filter in segment.json so both describe the same records");
    });
    if (count < contract.count.min || count > contract.count.max) {
      return [`Segment count ${count} is outside the inclusive contract bounds ${contract.count.min}–${contract.count.max}.`];
    }
    if (contract.golden.length) {
      if (count > 100_000) return ["Golden membership cannot be verified within ten 10,000-ID pages; narrow the segment or request a ruling."];
      const ids = new Set<number>();
      const limit = String(Math.min(10_000, Math.max(100, Math.ceil(count / 10))));
      let requests = 0;
      for (const data of pages((cursor) => {
        if (++requests > 10) throw new FactoryError("Golden membership could not be verified in ten pages.");
        return IdsPage.parse(call(options, ["audiences", "records", "search-ids", ...filter, "--limit", limit, ...cursor]));
      })) {
        for (const id of data) ids.add(id);
      }
      if (ids.size !== count) return [`Clay returned ${ids.size} distinct member IDs for a count of ${count}; cannot verify golden membership.`];
      const wrong = contract.golden.filter((g) => ids.has(g.recordId) !== (g.membership === "include"));
      if (wrong.length) return wrong.map((g) => `Golden ${g.standard}: expected to ${g.membership} ${contract.entityType} ${g.recordId}, but the counted filter did not.`);
    }
    writeSignedRecord(f, path, "segment-count.json", { ...binding, countedAt: nowIso(), count, golden: contract.golden });
    return [];
  } catch (e) {
    if (e instanceof ClayUnavailableError) throw e;
    return [`Segment count: ${(e as Error).message}`];
  }
}

/** Every audience of one entity type whose trimmed, case-folded name is nameKey. */
function audiencesNamed(options: ClayCallOptions, entity: string, nameKey: string) {
  const found: { id: string; name: string }[] = [];
  for (const data of pages((cursor) => {
    const page = ListPage.safeParse(call(options, ["audiences", "list", "--entity-type", entity, ...cursor]));
    if (!page.success) throw new FactoryError("Clay did not return a valid audiences list; cannot check for duplicate segment names.");
    return page.data;
  })) {
    found.push(...data.filter((a) => a.name.trim().toLowerCase() === nameKey));
  }
  return found;
}

/** The filter keys that decide which records match. Clay may add others (ids and labels for its UI) on create. */
const FILTER_GRAMMAR = new Set(["type", "combinationMode", "items", "dataPath", "operator", "value", "subFieldKey", "timeUnit", "companyRole", "condition", "expression", "aggregation", "groupByPath"]);
const FILTER_ENTITY = { companies: "ACCOUNT", people: "CONTACT" } as const;

/**
 * Whether Clay's saved filter is the counted one, as Clay normalizes it (ORCHID-604): everything counted is there
 * unchanged (`entityType` in any casing), and whatever Clay added changes no match. An added `entityType` must be
 * the segment's own.
 */
function sameFilter(counted: unknown, saved: unknown, entity: keyof typeof FILTER_ENTITY, key = ""): boolean {
  if (key === "entityType" && typeof counted === "string") return typeof saved === "string" && saved.toUpperCase() === counted.toUpperCase();
  // A compared value is data, not grammar: it must be exactly what was counted.
  if (key === "value" || !counted || typeof counted !== "object") return canonical(counted) === canonical(saved);
  if (Array.isArray(counted)) return Array.isArray(saved) && saved.length === counted.length && counted.every((c, i) => sameFilter(c, saved[i], entity));
  if (!saved || typeof saved !== "object" || Array.isArray(saved)) return false;
  const had = counted as Record<string, unknown>;
  const has = saved as Record<string, unknown>;
  return Object.entries(had).every(([k, v]) => sameFilter(v, has[k], entity, k)) &&
    Object.entries(has).every(([k, v]) => k in had || v === null ||
      (k === "entityType" ? String(v).toUpperCase() === FILTER_ENTITY[entity] : !FILTER_GRAMMAR.has(k)));
}

/** The filter segment.json has for the audience of that name, and whether one Clay shows is that cut. Null when the play has none of that name. */
export function segmentFilter(dir: string, name: string): { filter: unknown; same: (saved: unknown) => boolean } | null {
  if (!existsSync(join(dir, "segment.json"))) return null;
  const { contract } = readContract(dir);
  return contract.name === name ? { filter: contract.filter, same: (saved) => sameFilter(contract.filter, saved, contract.entityType) } : null;
}

function isCountedAudience(saved: z.infer<typeof SavedAudience>, contract: SegmentContract): boolean {
  return saved.name === contract.name && saved.entityType.toLowerCase() === contract.entityType && sameFilter(contract.filter, saved.filter, contract.entityType);
}

const SavedAudience = z.object({ id: z.string().min(1), name: z.string(), entityType: z.string(), filter: z.record(z.string(), z.unknown()), createdAt: z.string().optional().catch(undefined) });
type SavedAudience = z.infer<typeof SavedAudience>;
const Claim = z.object({ play: z.string().optional(), id: z.string().min(1).optional() });

/** The claim on a segment name: who sent a create for it, and the audience once Clay confirmed it. One cut short names nobody. */
function readClaim(path: string): z.infer<typeof Claim> | null {
  if (!existsSync(path)) return null;
  const text = readFile(path);
  try {
    return Claim.parse(JSON.parse(text));
  } catch {
    return {};
  }
}

/**
 * A create under a name that Clay may have acted on. It was sent at `since` and had ended by `until`: when its answer came,
 * or its deadline when none did. `use`: what it made, as a person named it (`gw client resolve-call … happened --use`).
 * `call`: its id in the ledger. `cutOff`: gw was killed before it saw an answer.
 */
interface SentCreate { play: string | null; since?: string; until: string; use?: string; call?: string; cutOff?: boolean }

/** Those the ledger has, the latest last. One Clay refused, or a person recorded as did-not-happen, made nothing. */
function sentCreates(f: Factory, options: ClayCallOptions, nameKey: string): SentCreate[] {
  const { calls, interrupted, inFlight, resolved } = readLedger(f, options.client.id);
  const same = (c: { mode: string; args: string[] }) => c.mode === options.mode && c.args?.[0] === "audiences" && c.args[1] === "create" &&
    c.args[c.args.indexOf("--name") + 1]?.trim().toLowerCase() === nameKey;
  return [
    ...calls.filter((c) => same(c) && !c.denied && (c.exitCode === 0 || unanswered(c)) && c.resolution?.outcome !== "did-not-happen")
      .map((c) => ({ play: c.play, since: c.began, until: c.ts, use: c.resolution?.use, call: c.callId })),
    // The `clay` process outlives a gw that was killed, so only the call's own deadline says when it is over.
    ...[...interrupted, ...inFlight, ...resolved.filter((c) => c.resolution.outcome === "happened")].filter(same)
      .map((c: LedgerStart & { resolution?: LedgerResolution }) => ({ play: c.play, since: c.ts, until: c.deadline, use: c.resolution?.use, call: c.callId, cutOff: !inFlight.includes(c) })),
  ].sort((a, b) => Date.parse(a.since ?? a.until) - Date.parse(b.since ?? b.until));
}

/**
 * Save the approved segment as an audience, once. The claim is written before Clay is asked to create anything and stays
 * until Clay's answer is known, so an approval after a kill, a timeout or an unreadable answer looks the name up first.
 * Only an audience gw's own record shows to be this play's is used: the id Clay confirmed, or, when no answer came, the
 * one a person named as what the create made, else the exact approved segment made while a create of this play could have
 * been running. Every other audience of that name is named and left alone. A create is sent only when no audience has the
 * name and no earlier one can still arrive.
 * `settleMs`: how long after a call is over what it made may take to show in Clay.
 */
export function saveSegment(f: Factory, ref: PlayRef, report?: (line: string) => void, settleMs = SETTLE_S * 1000): string {
  const { dir, contract, binding, options } = inputs(f, ref, "gate_a");
  const countFile = join(dir, "segment-count.json");
  if (!existsSync(countFile)) throw new FactoryError("No signed segment-count.json; run Spec again.");
  const evidence = readJson(countFile, SegmentCount, "Run Spec again to count this segment.");
  if (!verifyRecord(f.root, evidence) || Object.entries(binding).some(([k, v]) => evidence[k as keyof typeof binding] !== v) ||
    evidence.count < contract.count.min || evidence.count > contract.count.max || canonical(evidence.golden) !== canonical(contract.golden)) {
    throw new FactoryError("The signed segment count does not match this play, workspace, spec or contract. Run Spec again.");
  }
  const { count: live, tolerance } = verifyDslAstCut(contract, (args) => call(options, args), (why) => {
    throw new FactoryError(`Gate A can't save "${contract.name}": ${why}. Nothing was saved; reject Gate A to revise the DSL/AST pair.`);
  });
  if (tolerance) report?.(`${JSON.stringify(contract.name)}: ${tolerance}`);
  if (live < contract.count.min || live > contract.count.max) {
    throw new FactoryError(`Gate A can't save "${contract.name}": the filter now matches ${live} records, outside the contract bounds ${contract.count.min}–${contract.count.max}. Nothing was saved; reject Gate A to revise.`);
  }
  // One at a time for a client: two approvals that both find no audience would each create one.
  const turn = acquireLease(f, { client: ref.client, id: ".segment-save" }, newRunId());
  if ("busy" in turn) throw new FactoryError(`Another approval is saving a segment for ${ref.client} (${holderName(turn.busy)}). Nothing was created; approve again once it's done.`);
  try {
    const saved = createOrFind(f, contract, binding, options, evidence.mac, settleMs, report);
    writeJson(join(dir, "segment-saved.json"), signRecord(f.root, { play: binding.play, id: saved.id, name: contract.name, entityType: contract.entityType, count: evidence.count, countMac: evidence.mac }));
    return saved.id;
  } finally {
    turn.release();
  }
}

function createOrFind(
  f: Factory, contract: SegmentContract, binding: ReturnType<typeof inputs>["binding"], options: ClayCallOptions, intent: string, settleMs: number, report?: (line: string) => void,
): SavedAudience {
  const claims = join(f.root, ".greenware", "segment-saves");
  const nameKey = contract.name.trim().toLowerCase();
  const path = join(claims, sha256([binding.mode, binding.workspace, nameKey]) + ".json");
  const reservation = { play: binding.play, workspace: binding.workspace, mode: binding.mode, name: contract.name, intent };
  const newName = `Choose a new segment name: gw reject ${binding.play} --gate A --comment "<the new name>"`;
  const look = () => ["companies", "people"].flatMap((entity) => audiencesNamed(options, entity, nameKey));
  const read = (id: string) => SavedAudience.safeParse(call(options, ["audiences", "get", id])).data;
  /** `by`: the create gw judged to have made it, or a person named it for. The entry names that call, so a person can still say no. */
  const keep = (a: SavedAudience, by?: SentCreate): SavedAudience => {
    // A create cut short was never registered, and gw retire goes by the registry.
    if (!loadResources(f, options.client).some((x) => x.kind === "audience" && x.id === a.id)) {
      addResource(f, options.client, { kind: "audience", id: a.id, name: contract.name, entityType: contract.entityType, createdAt: nowIso(), stage: "gate_a", play: binding.play, workspaceId: binding.workspace, mode: binding.mode, ...(by?.call ? { fromCall: by.call, takenAt: nowIso(), ...(by.since ? { since: by.since } : {}) } : {}) });
    }
    writeJson(path, { ...reservation, id: a.id });
    return a;
  };
  /** Whether a person said that it isn't this play's. What Greenware has on record for the client is no longer in question. */
  const notThisPlays = (id: string) => notOurs(f, options.client.id, { kind: "audience", name: contract.name, play: binding.play }).ids.has(id) &&
    !resourcesNow(f, options.client).some((r) => !r.pending && r.kind === "audience" && r.id === id);
  const sentByPlay = () => sentCreates(f, options, nameKey).filter((c) => c.play === binding.play);
  /** The audience a create of this play left under the name, or null when there is none. Throws when what is there isn't known to be it. */
  const ownAudience = (found: { id: string }[], confirmed?: string, before = ""): { audience: SavedAudience; by?: SentCreate } | null => {
    if (!found.length) return null;
    // Beside one that a person said isn't this play's, another of that name can still be.
    const theirs = found.filter((a) => notThisPlays(a.id));
    if (confirmed) found = found.filter((a) => a.id === confirmed);
    else if (theirs.length < found.length) found = found.filter((a) => !theirs.includes(a));
    if (found.length > 1) throw new FactoryError(`${before}Clay holds ${found.length} audiences named "${contract.name}" (${found.map((a) => a.id).join(", ")}). gw can't tell which one is this play's. Remove the extras in Clay, then approve again. No other was created.`);
    const audience = read(found[0]!.id);
    if (!audience || !isCountedAudience(audience, contract)) throw new FactoryError(`${before}An audience named "${contract.name}" (${found[0]!.id}) exists in Clay but isn't the approved segment; it wasn't changed. ${newName}`);
    if (confirmed) return { audience, by: sentByPlay().filter((c) => c.use === confirmed).at(-1) };
    // Whether a create of this play can have made it is the shared rule's to say. Anything but a clear yes is the person's to settle.
    // A create whose audience a person has named made that one and no other.
    const mine = sentByPlay().filter((c) => !c.use);
    const fits = (c?: SentCreate) => canBeMadeBy({ kind: "audience", row: audience, since: c?.since, until: c?.until, read: (args) => { const r = clayx(args, options); return r.exitCode === 0 ? r.json : undefined; } });
    const judged = mine.map((c) => ({ c, j: fits(c) }));
    const said = saidOfNamed(f, options.client, options.play!, "audience", audience);
    const maker = judged.filter(({ j }) => "found" in j && !j.found.why).at(-1)?.c;
    if (maker && !said) return { audience, by: maker };
    const last = judged.at(-1)?.j;
    const why = notThisPlays(audience.id) ? whyNot({ ...audience, createdAt: null, why: "said not ours" }) : !last ? "there is no record that this play made it"
      : maker ? whyNot({ ...audience, createdAt: null, why: "may be said not ours" }) : "unread" in last ? last.unread : `${whyNot(last.found)}${sinceSent(last.found.createdAt, judged.at(-1)!.c.since)}`;
    // Only what a person alone can tell is theirs to say, and only of a create that has no answer yet.
    const ask = notThisPlays(audience.id) ? undefined : judged.filter(({ c, j }) => c.call && "found" in j && (!j.found.why || confirmable(j.found.why)) && (c.cutOff || pendingCreate(options, c.call))).at(-1)?.c.call;
    throw new FactoryError(`${before}An audience named "${contract.name}" (${audience.id}) already exists, and gw doesn't take it for what this play's save made: ${why}. It wasn't changed. ${newName}${ask ? `. If you know that this play's save made it, say so, then approve again: gw client resolve-call ${options.client.id} ${ask} happened --use ${audience.id}` : ""}`);
  };

  const claim = readClaim(path);
  // A person's word on the last create comes before what gw took for it. After it, only that one is this play's.
  const named = sentByPlay().at(-1)?.use;
  // What gw took for it stops counting once a person has said that it isn't this play's.
  const id = named ?? (claim?.id && !notThisPlays(claim.id) ? claim.id : undefined);
  const ours = claim?.play === binding.play || (named !== undefined && !claim?.play);
  let found = look();
  if (ours && id && !found.some((a) => a.id === id)) {
    const r = clayx(["audiences", "get", id], options);
    if (r.exitCode === 0) {
      const audience = SavedAudience.safeParse(r.json).data;
      if (!found.length && audience?.id === id && isCountedAudience(audience, contract)) return keep(audience, named ? sentByPlay().at(-1) : undefined);
      throw new FactoryError(`The audience this play saved (${id}) was changed in Clay and is no longer "${contract.name}" as approved. No other was created. Change it back in Clay and approve again, or save another. ${newName}`);
    }
    if (!notFound(r)) call(options, ["audiences", "get", id]);
    if (found.length) throw new FactoryError(`The audience this play saved (${id}) is no longer in Clay, and another one named "${contract.name}" already exists (${found.map((a) => a.id).join(", ")}). It isn't this play's, so it wasn't changed. ${newName}`);
  }
  // A create that got no answer may still be on its way.
  if (!found.length && claim && !id) {
    // The claim is written just before its create is sent. Without the ledger's line for it, it counts as sent then.
    const claimed = statSync(path).mtimeMs;
    const sent = sentCreates(f, options, nameKey).flatMap((c) => (Date.parse(c.since ?? "") >= Math.floor(claimed) && Number.isFinite(Date.parse(c.until)) ? [Date.parse(c.until)] : []));
    const by = (sent.length ? Math.max(...sent) : claimed + CALL_RUNS_MS) + settleMs;
    const left = () => by - Date.now();
    if (left() > 0) {
      report?.(`An earlier save of "${contract.name}" got no answer from Clay, and what it made may still show up there for up to ${Math.ceil(left() / 1000)} seconds. Looking for it until then (about ${clockTime(by, Date.now())}) before creating one. You can stop this and approve again later: nothing is lost, and nothing is created twice.`);
    }
    while (!found.length && left() > 0) {
      Bun.sleepSync(Math.min(left() > 60_000 ? 15_000 : 5_000, left()));
      found = look();
    }
  }
  if (found.length && !ours) throw new FactoryError(`An audience named "${contract.name}" already exists (${found.map((a) => a.id).join(", ")}); it wasn't changed. ${newName}`);
  const left = ownAudience(found, id);
  if (left) {
    report?.(`Clay already has "${contract.name}" (${left.audience.id}) exactly as approved, from an earlier save of this play: used as it is, and no other was created.`);
    return keep(left.audience, left.by);
  }

  mkdirSync(claims, { recursive: true });
  if (claim) writeJson(path, reservation);
  else if (!createExclusive(path, JSON.stringify(reservation))) throw new FactoryError(`Another approval reserved segment "${contract.name}". No create was sent.`);
  const r = clayx(["audiences", "create", "--entity-type", contract.entityType, "--name", contract.name, "--filter", JSON.stringify(contract.filter)], { ...options, engineSegmentSave: true });
  const made = r.exitCode === 0 ? SavedAudience.safeParse(r.json).data : undefined;
  if (made && isCountedAudience(made, contract)) return keep(made);
  const why = r.exitCode === 0 ? `Clay did not confirm the exact counted segment. ` : `Segment creation failed (exit ${r.exitCode}): ${r.stderr.trim()}. `;
  if (definitelyNotAccepted(r)) {
    rmSync(path, { force: true });
    throw new FactoryError(`${why}Nothing was approved.`);
  }
  const now = ownAudience(look(), undefined, why);
  if (now) return keep(now.audience, now.by);
  throw new FactoryError(`${why}Clay shows no audience named "${contract.name}" yet, and nothing was approved. Approve again: gw looks for it first and creates it only if it still isn't there.`);
}
