import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import {
  checkRole,
  filterPredicates,
  inventoryCandidate,
  predicateDiff,
  rankCandidates,
  renderAudienceResolution,
  resolveRole,
  validateAudienceResolution,
} from "../src/core/audience-resolution.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { addClient, clayConfigHome, loadClient } from "../src/core/factory.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import type { AudienceCandidate, AudienceResolution, AudienceRole, WorkspaceAudience, WorkspaceFacts } from "../src/core/schemas.ts";
import { cutKeys, mapIn } from "../src/core/audience-roles.ts";
import { setStandard, standardsIn } from "../src/core/standards.ts";
import { validateStage } from "../src/core/validate.ts";
import { readWorkspaceFacts, refreshWorkspace } from "../src/core/workspace.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory | undefined;
const dirs: string[] = [];
afterEach(() => {
  t?.cleanup();
  t = undefined;
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const bin = (key: string, operator: string, value: unknown) => ({ type: "BinOp", key, operator, value });
const and = (...items: unknown[]) => ({ type: "GroupOp", combinationMode: "And", items });
const US = bin("country", "Equal", "United States");
const SOFTWARE = bin("industry", "Equal", "Software");
const BIG = bin("employees", "GreaterThan", 100);
const TARGET = and(US, SOFTWARE);

function facts(audiences: Record<string, WorkspaceAudience[]>): WorkspaceFacts {
  return { collectedAt: "2026-12-14T00:00:00.000Z", workspaceId: "ws_demo", recordCounts: {}, audiences, fields: {}, audiencesAvailable: true, findLeadsEnabled: null, workflowsCanWriteTableRows: false, planTier: null };
}
const aud = (id: string, name: string, filter: unknown, count: number | null, extra: Partial<WorkspaceAudience> = {}): WorkspaceAudience => ({ id, name, description: null, filter, count, usedBy: [], pinnedBy: [], ...extra });

const INVENTORY = facts({
  companies: [
    aud("audseg_exact", "ICP US Software", and(SOFTWARE, US), 4812, { usedBy: ["acme/a-01 (wf_1)", "acme/a-02 (wf_2)"] }),
    aud("audseg_us", "US companies", and(US), 21400),
    aud("audseg_ussoftbig", "US Software 100+", and(US, SOFTWARE, BIG), 900),
    aud("audseg_unrelated", "Canada", and(bin("country", "Equal", "Canada")), 50),
  ],
  people: [aud("audseg_people", "US people", and(US), 99999)],
});
const ROLE = { role: "source", entityType: "companies", target: TARGET, expected: 4800 };

test("predicates come from the filter AST: order-free, nested Ands flattened, relative-date spellings equal", () => {
  expect(filterPredicates(and(US, and(SOFTWARE))).map((p) => p.label)).toEqual(["country equals a value kept on this machine", "industry equals a value kept on this machine"]);
  expect(filterPredicates(and())).toEqual([]);
  expect(predicateDiff(TARGET, and(SOFTWARE, US))).toEqual({ missing: [], extra: [], shared: 2 });
  expect(predicateDiff(TARGET, and(US, BIG))).toEqual({ missing: ["industry equals a value kept on this machine"], extra: ["employees greater than a value kept on this machine"], shared: 1 });
  const week = { type: "BinOp", dataPath: ["deal", "close_date"], operator: "WithinLast", value: "1", timeUnit: "weeks" };
  const days = { type: "BinOp", dataPath: ["deal", "close_date"], operator: "WithinLast", value: 7, timeUnit: "day" };
  expect(predicateDiff(and(week), and(days))).toEqual({ missing: [], extra: [], shared: 1 });
  // An Or group is one predicate, not two.
  expect(filterPredicates({ type: "GroupOp", combinationMode: "Or", items: [US, SOFTWARE] })).toHaveLength(1);
});

test("ranking is deterministic: reuse > remix > new, then fewer missing+extra, standards, usedBy, smallest delta", () => {
  const ranked = resolveRole(INVENTORY, [], ROLE);
  expect(ranked.map((c) => [c.rank, c.verdict, c.id])).toEqual([
    [1, "reuse", "audseg_exact"],
    [2, "remix", "audseg_ussoftbig"],
    [3, "remix", "audseg_us"],
    [4, "new", null],
  ]);
  // Tie on diffs (one each): the closer count wins (|-3,900| < |+16,600|), unless a standard names the other.
  expect(ranked[1]).toMatchObject({ missing: [], extra: ["employees greater than a value kept on this machine"], count: 900, expected: 4800, delta: -3900 });
  expect(ranked[2]).toMatchObject({ missing: ["industry equals a value kept on this machine"], extra: [], count: 21400, delta: 16600 });
  const std = [{ key: "customer.definition", rule: "r", implementation: "audience audseg_us", golden: [], version: 3, by: "b", at: "a" }];
  const withStd = resolveRole(INVENTORY, std, ROLE);
  expect(withStd.map((c) => c.id)).toEqual(["audseg_exact", "audseg_us", "audseg_ussoftbig", null]);
  expect(withStd[1]!.standards).toEqual(["std:customer.definition v3"]);
  // usedBy breaks a tie before the count does.
  const used = facts({ companies: INVENTORY.audiences.companies!.map((a) => (a.id === "audseg_us" ? { ...a, usedBy: ["acme/a-03 (wf_3)"] } : a)) });
  expect(resolveRole(used, [], ROLE).map((c) => c.id)).toEqual(["audseg_exact", "audseg_us", "audseg_ussoftbig", null]);
  // The unrelated audience shares no predicate and the people audience is the wrong entity type: neither is offered.
  expect(ranked.map((c) => c.id)).not.toContain("audseg_unrelated");
  expect(ranked.map((c) => c.id)).not.toContain("audseg_people");
  // Order of input never changes the order out.
  const reversed = rankCandidates([...ranked].reverse().map(({ rank: _r, ...c }) => c));
  expect(reversed).toEqual(ranked);
});

test("an entity-type mismatch is refused before any count is read", () => {
  let counted = false;
  const people = aud("audseg_people", "US people", and(US), null);
  Object.defineProperty(people, "count", { get: () => { counted = true; return 5; }, enumerable: true });
  const f = facts({ companies: [], people: [people] });
  const r = inventoryCandidate(f, [], ROLE, "audseg_people");
  expect("error" in r && r.error).toContain("is a people audience, but the source role needs companies: refused before any count");
  expect(counted).toBe(false);
});

/** A play folder with the client's facts snapshotted where Research's validator reads them. */
function playFolder(f: WorkspaceFacts, resolution: unknown, research?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "gw-aud-"));
  dirs.push(dir);
  mkdirSync(join(dir, ".greenware", "context", "client"), { recursive: true });
  writeFileSync(join(dir, ".greenware", "context", "client", "workspace.json"), JSON.stringify(f));
  if (resolution !== undefined) writeFileSync(join(dir, "audiences.json"), JSON.stringify(resolution));
  const block = resolution && typeof resolution === "object" && "roles" in resolution ? safeRender(resolution as AudienceResolution) : "";
  writeFileSync(join(dir, "research.md"), research ?? `# Research\n\n## Existing data\n\n${block}\n`);
  return dir;
}
const safeRender = (r: AudienceResolution) => { try { return renderAudienceResolution(r); } catch { return ""; } };
const check = (dir: string) => validateAudienceResolution(dir, readWorkspaceFacts(join(dir, ".greenware", "context", "client", "workspace.json")), []);

function sourceRole(over: Partial<AudienceRole> = {}): AudienceRole {
  return { role: "source", entityType: "companies", target: TARGET, expected: 4800, candidates: resolveRole(INVENTORY, [], ROLE), chosen: "audseg_exact", ...over };
}

test("Research passes with a resolution that matches the inventory, and research.md carries its rows", () => {
  const res = { roles: [sourceRole()] };
  expect(check(playFolder(INVENTORY, res))).toEqual([]);
  expect(renderAudienceResolution(res)).toBe(
    [
      "### Audience resolution: source (companies)",
      "- target: country equals a value kept on this machine AND industry equals a value kept on this machine · expected 4,800",
      "- **chosen** 1. reuse ICP US Software (audseg_exact) 4,812 (+12 vs expected) · used by 2 plays",
      "- 2. remix US Software 100+ (audseg_ussoftbig) 900 (-3,900 vs expected) · extra: employees greater than a value kept on this machine",
      "- 3. remix US companies (audseg_us) 21,400 (+16,600 vs expected) · missing: industry equals a value kept on this machine",
      "- 4. new: new audience from the target cut · expected 4,800",
    ].join("\n"),
  );
});

test("a group left out by a filter Clay refuses now fails Research, though no person has agreed to it", () => {
  const BLOCKED = bin("blocked", "True", true);
  const suppression: AudienceRole = { role: "suppression", entityType: "companies", target: BLOCKED, expected: 3, candidates: resolveRole(INVENTORY, [], { role: "suppression", entityType: "companies", target: BLOCKED, expected: 3 }), chosen: "new" };
  const dir = playFolder(INVENTORY, { roles: [sourceRole(), suppression] });
  const map = (refused: unknown[]) => writeFileSync(join(dir, ".greenware/context/client/audience-map.json"), JSON.stringify({ collectedAt: "2026-12-20T00:00:00.000Z", entries: [], setAside: [], keep: [], examples: [], unread: [], optOuts: { items: [], unread: [], totals: { people: 9, companies: 9 }, refused } }));
  const said = () => validateAudienceResolution(dir, INVENTORY, [], mapIn(dir)).filter((e) => e.includes("Clay refuses"));
  map([]);
  expect(said()).toEqual([]);
  map([{ entityType: "companies", all: cutKeys(BLOCKED) }]);
  expect(said()).toEqual([expect.stringContaining("audiences.json leaves companies out by a filter that Clay refuses now: ")]);
});

test("a missing source resolution block fails Research", () => {
  const suppression: AudienceRole = { role: "suppression", entityType: "companies", notApplicable: "suppression runs in the suppression_check function", candidates: [] };
  expect(check(playFolder(INVENTORY, { roles: [suppression] }))).toEqual([expect.stringContaining("audiences.json has no resolution block for the source role")]);
  expect(check(playFolder(INVENTORY, undefined))).toEqual([expect.stringContaining("audiences.json is missing")]);
  // A source that needs no saved audience says why, and passes.
  expect(check(playFolder(INVENTORY, { roles: [{ role: "source", entityType: "companies", notApplicable: "webhook start: records arrive with the run", candidates: [] }] }))).toEqual([]);
});

test("Research fails on an entity-type mismatch, a wrong derived field, a hidden reuse, an unexplained choice or a missing research.md row", () => {
  const withPeople = sourceRole({ candidates: [...sourceRole().candidates, { ...sourceRole().candidates[1]!, id: "audseg_people", name: "US people", rank: 5 }] });
  expect(check(playFolder(INVENTORY, { roles: [withPeople] })).join("\n")).toContain("audseg_people (\"US people\") is a people audience, but the source role needs companies");

  const lies = sourceRole();
  lies.candidates = lies.candidates.map((c) => (c.id === "audseg_us" ? { ...c, missing: [], verdict: "reuse" as const } : c));
  const errs = check(playFolder(INVENTORY, { roles: [lies] }));
  expect(errs).toContain('audiences.json: source candidate audseg_us has verdict "reuse", but the inventory\'s saved filter and counts give "remix"');
  expect(errs.join("\n")).toContain("candidate audseg_us has missing []");

  const hidden = sourceRole({ candidates: rankCandidates(resolveRole(INVENTORY, [], ROLE).filter((c) => c.id !== "audseg_exact").map(({ rank: _r, ...c }) => c)), chosen: "audseg_us" });
  expect(check(playFolder(INVENTORY, { roles: [hidden] }))).toContain('audiences.json: source: audseg_exact ("ICP US Software") is a saved audience whose filter is exactly the target cut (reuse); list it as a candidate');

  expect(check(playFolder(INVENTORY, { roles: [sourceRole({ chosen: "new" })] }))).toEqual(["audiences.json: source: chosen new is rank 4; say why not rank 1 in reason"]);
  expect(check(playFolder(INVENTORY, { roles: [sourceRole({ chosen: "new", reason: "the saved one is owned by another team" })] }))).toEqual([]);

  const res = { roles: [sourceRole()] };
  const md = `# Research\n\n## Existing data\n\n${renderAudienceResolution(res).split("\n").filter((l) => !l.includes("audseg_us)")).join("\n")}\n`;
  expect(check(playFolder(INVENTORY, res, md))).toEqual([expect.stringContaining("research.md doesn't carry the audience resolution from audiences.json")]);
});

test("no audience inventory (Audiences off, or no saved filters yet): Research doesn't ask for audiences.json", () => {
  expect(check(playFolder({ ...INVENTORY, audiencesAvailable: false, audiences: {} }, undefined))).toEqual([]);
  expect(check(playFolder(facts({ companies: [{ id: "audseg_old", name: "Old", description: null }] }), undefined))).toEqual([]);
});

test("checkRole recomputes from this inventory only: an id the client doesn't have is refused", () => {
  const other = sourceRole({ candidates: [...sourceRole().candidates, { ...sourceRole().candidates[0]!, id: "audseg_elsewhere", rank: 5 } as AudienceCandidate] });
  expect(checkRole(INVENTORY, [], other)).toContain("audiences.json: source candidate audseg_elsewhere isn't in this client's audience inventory (workspace.json); only this client's saved audiences can be candidates");
});

/** Create a saved audience in a client's twin workspace and return its id. */
function twinAudience(twin: ClayTwin, entityType: string, name: string, filter: unknown): string {
  const r = twin.exec(["audiences", "create", "--entity-type", entityType, "--name", name, "--filter", JSON.stringify(filter)], process.cwd())!;
  expect(r.exitCode).toBe(0);
  return (JSON.parse(r.stdout) as { id: string }).id;
}

test("twin: a play with three candidate audiences resolves, validates in Research, and one client's inventory never reaches another's", async () => {
  t = tempFactory();
  addClient(t.f, { id: "globex", name: "Globex", domain: "globex.example", clayWorkspaceId: "ws_demo2" });
  const acme = new ClayTwin(t.f.root, { configHome: clayConfigHome(t.f, loadClient(t.f, "acme")) });
  const globex = new ClayTwin(t.f.root, { configHome: clayConfigHome(t.f, loadClient(t.f, "globex")) });
  const exact = twinAudience(acme, "companies", "ICP US Software", and(SOFTWARE, US));
  const us = twinAudience(acme, "companies", "US companies", and(US));
  const big = twinAudience(acme, "companies", "US Software 100+", and(US, SOFTWARE, BIG));
  twinAudience(acme, "people", "US people", and(US));
  // Twin ids count up per workspace: fillers push globex's own audience past acme's ids, so an id leak is visible.
  for (let i = 0; i < 4; i++) twinAudience(globex, "companies", `Globex filler ${i}`, and(bin("country", "Equal", "Canada")));
  const globexExact = twinAudience(globex, "companies", "Globex US Software", and(US, SOFTWARE));
  expect([exact, us, big]).not.toContain(globexExact);
  setStandard(t.f, "acme", { key: "customer.definition", rule: "An ICP account", implementation: `the ${exact} audience` });

  await refreshWorkspace(t.f, "acme");
  await refreshWorkspace(t.f, "globex");
  const ref = createPlay(t.f, "acme", "route US software accounts", { id: "route-01" });
  prepareStageContext(t.f, loadPlay(t.f, ref));
  const dir = playDir(t.f, ref);
  const inventory = readWorkspaceFacts(join(dir, ".greenware", "context", "client", "workspace.json"))!;
  const candidates = resolveRole(inventory, standardsIn(dir), { ...ROLE, expected: null });
  expect(candidates.map((c) => [c.rank, c.verdict, c.id])).toEqual([
    [1, "reuse", exact],
    [2, "remix", us],
    [3, "remix", big],
    [4, "new", null],
  ]);
  expect(candidates[0]!.standards).toEqual(["std:customer.definition v1"]);
  expect(candidates.map((c) => c.id)).not.toContain(globexExact);
  expect(candidates.map((c) => c.name)).not.toContain("Globex US Software");

  const res = { roles: [{ role: "source", entityType: "companies", target: TARGET, expected: null, candidates, chosen: exact }] };
  writeFileSync(join(dir, "audiences.json"), JSON.stringify(res, null, 2));
  writeFileSync(join(dir, "research.md"), `# Research\n\n## Existing data\n\n${renderAudienceResolution(res)}\n`);
  const audienceErrors = (errs: string[]) => errs.filter((e) => /audiences\.json|audience resolution/.test(e));
  expect(audienceErrors(validateStage("research", dir, t.f.config))).toEqual([]);

  // The same play naming the other client's saved audience is refused: it isn't in acme's inventory.
  const leak = { roles: [{ ...res.roles[0]!, candidates: [...candidates, { ...candidates[0]!, id: globexExact, name: "Globex US Software", rank: 5 }] }] };
  writeFileSync(join(dir, "audiences.json"), JSON.stringify(leak));
  expect(audienceErrors(validateStage("research", dir, t.f.config))).toContain(
    `audiences.json: source candidate ${globexExact} isn't in this client's audience inventory (workspace.json); only this client's saved audiences can be candidates`,
  );

  // And globex's resolution of the same cut offers only globex's audience.
  const g = createPlay(t.f, "globex", "route US software accounts", { id: "route-01" });
  prepareStageContext(t.f, loadPlay(t.f, g));
  const gInventory = readWorkspaceFacts(join(playDir(t.f, g), ".greenware", "context", "client", "workspace.json"))!;
  const gIds = resolveRole(gInventory, standardsIn(playDir(t.f, g)), ROLE).map((c) => c.id);
  expect(gIds).toEqual([globexExact, null]);
  for (const id of [exact, us, big]) expect(gIds).not.toContain(id);
  expect(JSON.stringify(gInventory)).not.toContain("ICP US Software");
});

test("a signal's name with an address in it: written without it, and an older play's file that has it still agrees with the inventory", () => {
  const pins = ["sig_1 (New hires for jo@northwind.example)"];
  const inventory = facts({ companies: [aud("audseg_exact", "ICP US Software", and(SOFTWARE, US), 4812, { pinnedBy: pins })] });
  const candidates = resolveRole(inventory, [], ROLE);
  expect(candidates[0]!.pinnedBy).toEqual(["sig_1 (New hires for [hidden-by-greenware: email])"]);
  for (const pinnedBy of [candidates[0]!.pinnedBy, pins]) expect(checkRole(inventory, [], { ...ROLE, candidates: [{ ...candidates[0]!, pinnedBy }, ...candidates.slice(1)], chosen: "audseg_exact" })).toEqual([]);
  expect(checkRole(inventory, [], { ...ROLE, candidates: [{ ...candidates[0]!, pinnedBy: [] }, ...candidates.slice(1)], chosen: "audseg_exact" }).join()).toContain("pinnedBy");
});
