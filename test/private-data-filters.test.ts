import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { completeAudienceResolution, predicateDiff, renderAudienceResolution, resolveRole, validateAudienceResolution } from "../src/core/audience-resolution.ts";
import { loadRecipes, lostRecipes, recipesHere, recipesPath, saveRecipes } from "../src/core/audience-recipes.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { advance } from "../src/core/engine.ts";
import { clayConfigHome, clientDir, FACTORY_GITIGNORE, loadClient } from "../src/core/factory.ts";
import { draftDrift } from "../src/core/freeze.ts";
import { isGateApproved } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { hideFilter } from "../src/core/kept-filter.ts";
import { createPlay, loadPlay, type PlayRef, playDir, readEvents } from "../src/core/play.ts";
import { publishedApplies, savedNow } from "../src/core/leaves-out.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { loadSetup } from "../src/core/setup.ts";
import { standardsIn } from "../src/core/standards.ts";
import { readWorkspaceFacts, refreshWorkspace } from "../src/core/workspace.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { approveShown, decideRead as decideGate, decideShown, factoryAtGateA, readBy, type TempFactory, tempFactory } from "./helpers.ts";

/** Audience filters that list opt-outs: a person sees them at Gate A, gw compares them whole, and no committed file has them (ORCHID-765). */
setDefaultTimeout(120_000);

let t: TempFactory;
afterEach(() => t?.cleanup());
const scripted = new ScriptedRunner("lookalikes");
const ref: PlayRef = { client: "acme", id: "p-01" };

const leaf = (key: string, operator: string, value: unknown) => ({ type: "BinOp", dataPath: [key], key, operator, value, entityType: "ACCOUNT" });
const and = (...items: unknown[]) => ({ type: "GroupOp", combinationMode: "And", items });
const STOP = "stop-us.example";
const NEVER = "never-again.example";
const SAVED = and(leaf("employees", "GreaterThan", 200), leaf("domain", "NotEqual", STOP));
const REVIEWED = and(leaf("employees", "GreaterThanOrEqual", 100), leaf("domain", "NotEqual", STOP), leaf("domain", "NotEqual", NEVER));
const QUERY = `count from companies where employees >= 100 and domain != "${STOP}" and domain != "${NEVER}"`;

/** Clay as a person has it open. */
function inClay(...args: string[]): Record<string, unknown> {
  const c = loadClient(t.f, "acme");
  const r = new ClayTwin(t.f.root, { workspaceName: `${c.name} (twin)`, configHome: clayConfigHome(t.f, c) }).exec(args, t.f.root, "lookalikes")!;
  if (r.exitCode !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout) as Record<string, unknown>;
}
const saved = (name: string, filter: unknown) => inClay("audiences", "create", "--entity-type", "companies", "--name", name, "--description", "the client's own", "--filter", JSON.stringify(filter)).id as string;

/** What `git add -A` would take that holds one of `values`. prereqs.json and plan.md are the plan a person approves, cut included. */
function committedWith(...values: string[]): string[] {
  Bun.spawnSync(["git", "init", "-q"], { cwd: t.f.root });
  const files = Bun.spawnSync(["git", "ls-files", "--others", "--exclude-standard", "-z"], { cwd: t.f.root }).stdout.toString().split("\0").filter(Boolean);
  expect(files).toContain("clients/acme/client.yaml");
  return files.filter((path) => !/(?:prereqs\.json|plan\.md)$/.test(path) && values.some((v) => readFileSync(join(t.f.root, path), "utf8").includes(v)));
}

describe("a saved audience the plan changes", () => {
  async function planned(): Promise<string> {
    t = await factoryAtGateA();
    const id = saved("Closed won", SAVED);
    const path = join(playDir(t.f, ref), "prereqs.json");
    const prereqs = JSON.parse(readFileSync(path, "utf8")) as { audiences: unknown[] };
    writeFileSync(path, JSON.stringify({ ...prereqs, audiences: [...prereqs.audiences, { id, entityType: "companies", name: "Closed won", description: "the client's own", query: QUERY, filter: REVIEWED }] }));
    return id;
  }
  const approveA = () => decideGate(t.f, ref, { gate: "A", decision: "approved" });

  test("Gate A shows a person every value; setup.json and the event log keep a count; Gate B still catches one opt-out that went", async () => {
    const id = await planned();
    expect(() => approveA()).toThrow(new RegExp(`\\+ .*${NEVER.replace(".", "\\.")}`));
    approveShown(t.f, ref, { updateAudiences: [id] });
    const setup = loadSetup(t.f, ref)!;
    expect(JSON.stringify(setup.audienceFilters["Closed won"])).toContain("[hidden-by-greenware: 1 opt-out value");
    expect(setup.audienceFilterHashes!["Closed won"]).toMatch(/^[0-9a-f]{64}$/);
    const event = readEvents(t.f, ref).find((e) => (e.data as { audienceUpdate?: unknown }).audienceUpdate)!.data as { audienceUpdate: { from: unknown; toHash: string } };
    // The filter a person would restore is on this machine, whole.
    expect(JSON.parse(readFileSync(join(t.f.root, ".greenware", "filters", `${event.audienceUpdate.toHash}.json`), "utf8"))).toEqual(REVIEWED);
    await refreshWorkspace(t.f, "acme");
    expect(committedWith(STOP, NEVER)).toEqual([]);

    expect((await advance(t.f, ref, { runner: scripted })).stage).toBe("gate_b");
    expect(draftDrift(t.f, ref, "human")).toEqual([]);
    // Same number of opt-outs, another company: the marks may read alike, the filter isn't the one approved.
    inClay("audiences", "update", id, "--filter", JSON.stringify(and(leaf("employees", "GreaterThanOrEqual", 100), leaf("domain", "NotEqual", STOP), leaf("domain", "NotEqual", "other-co.example"))));
    const drift = draftDrift(t.f, ref, "human").join("\n");
    expect(drift).toContain("no longer matches the cut Gate A approved");
    expect(drift).toContain(join(".greenware", "filters"));
    for (const value of [STOP, NEVER]) expect(drift).not.toContain(value);
    inClay("audiences", "update", id, "--filter", JSON.stringify(REVIEWED));
    expect(draftDrift(t.f, ref, "human")).toEqual([]);
  });

  test("what Publish records of a new audience of opt-outs counts them, and the whole of it is on this machine", async () => {
    t = await factoryAtGateA();
    const path = join(playDir(t.f, ref), "prereqs.json");
    const prereqs = JSON.parse(readFileSync(path, "utf8")) as { audiences: unknown[] };
    const said = and(leaf("domain", "Equal", STOP));
    writeFileSync(path, JSON.stringify({ ...prereqs, audiences: [...prereqs.audiences, { entityType: "companies", name: "[GREENWARE] Said no", role: "suppression", description: "who said no", query: `count from companies where domain = "${STOP}"`, filter: said }] }));
    const plan = join(playDir(t.f, ref), "plan.md");
    writeFileSync(plan, readFileSync(plan, "utf8").replace(/(\n## Audiences\n[\s\S]*?\|[-| ]+\|\n)/, "$1| suppression | `[GREENWARE] Said no` | audience.suppression.said-no | new | who said no | no candidate fits: nothing saved holds who said no | 1 |\n"));
    expect(() => readBy(approveA)).toThrow("0 records");
    decideGate(t.f, ref, { gate: "A", decision: "approved", comment: "[GREENWARE] Said no: ok", asIs: true });
    expect((await advance(t.f, ref, { runner: scripted })).stage).toBe("gate_b");
    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
    await advance(t.f, ref, { runner: scripted });
    const published = readFileSync(join(playDir(t.f, ref), "published.json"), "utf8");
    expect(published).toContain("[hidden-by-greenware: 1 value");
    expect(committedWith(STOP)).toEqual([]);
    expect(JSON.stringify(publishedApplies(playDir(t.f, ref), savedNow(t.f, "acme")))).toContain(STOP);
  });

  test("a setup.json an older gw wrote, with the filter in it, is compared as it stands", async () => {
    const id = await planned();
    expect(() => approveA()).toThrow("won't change a saved audience");
    approveShown(t.f, ref, { updateAudiences: [id] });
    expect((await advance(t.f, ref, { runner: scripted })).stage).toBe("gate_b");
    const path = join(playDir(t.f, ref), "setup.json");
    const { mac: _, audienceFilterHashes: __, ...rest } = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown> & { audienceFilters: Record<string, unknown> };
    writeFileSync(path, JSON.stringify(signRecord(t.f.root, { ...rest, audienceFilters: { ...rest.audienceFilters, "Closed won": REVIEWED } })));
    expect(draftDrift(t.f, ref, "human")).toEqual([]);
    inClay("audiences", "update", id, "--filter", JSON.stringify(SAVED));
    expect(draftDrift(t.f, ref, "human").join("\n")).toContain("no longer matches the cut Gate A approved");
  });
});

describe("a recipe whose cut lists opt-outs", () => {
  test("the committed file counts them; a refresh and Gate A read the whole cut, and Gate A refuses one that isn't on this machine", async () => {
    t = await factoryAtGateA();
    decideGate(t.f, ref, { gate: "A", decision: "approved" });
    expect((await advance(t.f, ref, { runner: scripted })).stage).toBe("gate_b");
    decideShown(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true });
    // The next play waits at Gate A with a plan that cites the recipe.
    const two = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "p-02" });
    await advance(t.f, two, { runner: scripted });
    acceptAllDefaults(t.f, two);
    await advance(t.f, two, { runner: scripted });
    expect(loadPlay(t.f, two)).toMatchObject({ stage: "gate_a", status: "gate" });

    const recipe = loadRecipes(t.f, "acme").recipes[0]!;
    const other = saved("Mid-market, less opt-outs", REVIEWED);
    saveRecipes(t.f, "acme", [recipe, { ...recipe, key: `${recipe.key}-mid`, audienceId: other, filter: REVIEWED, dsl: QUERY }]);
    expect(readFileSync(recipesPath(t.f, "acme"), "utf8")).toContain("cutHash");
    await refreshWorkspace(t.f, "acme");
    const read = loadRecipes(t.f, "acme");
    expect(read.problem).toBeNull();
    expect(read.recipes.find((r) => r.audienceId === other)).toMatchObject({ filter: REVIEWED, dsl: QUERY, status: "active" }); // compared whole, so not superseded
    expect(readFileSync(join(clientDir(t.f, "acme"), "audiences.md"), "utf8")).toContain("opt-out value");
    expect(committedWith(STOP, NEVER)).toEqual([]);
    // Without .greenware/filters, the saved audience in Clay has the values, as long as it is the filter recorded.
    const filters = join(t.f.root, ".greenware", "filters");
    renameSync(filters, `${filters}.away`);
    expect(loadRecipes(t.f, "acme").recipes.find((r) => r.audienceId === other)!.cutHash).toBeDefined();
    expect(recipesHere(t.f, "acme").recipes.find((r) => r.audienceId === other)).toMatchObject({ filter: REVIEWED, status: "active" });
    expect(lostRecipes(t.f, "acme")).toBeNull();
    renameSync(`${filters}.away`, filters);

    // Gate A holds the saved audience to the recipe's own values, and shows them.
    saveRecipes(t.f, "acme", [{ ...recipe, filter: REVIEWED, dsl: QUERY }]);
    const approve = () => decideGate(t.f, two, { gate: "A", decision: "approved" });
    expect(approve).toThrow(new RegExp(`saved filter differs from the reviewed AST[\\s\\S]*${NEVER.replace(".", "\\.")}`));
    // On a clone without .greenware/filters the cut can't be reviewed, and nothing reads the count as the filter.
    // The change to the saved audience is agreed to here, as the gate asks, so the refusal is about the recipe.
    const agreed = () => approveShown(t.f, two, { updateAudiences: [recipe.audienceId] });
    rmSync(filters, { recursive: true });
    expect(agreed).toThrow(/saved filter of audseg_\w+ changed since acme\/p-01 recorded it/);
    rmSync(join(clientDir(t.f, "acme"), "workspace.json"));
    expect(agreed).toThrow(/can't review recipe .* isn't on this machine/);
    expect(isGateApproved(t.f, two, "A")).toBe(false);
  });
});

describe("Research's target cut", () => {
  test("audiences.json and research.md count the opt-outs; the check still reads the target the agent wrote", async () => {
    t = tempFactory();
    const id = saved("ICP", REVIEWED);
    const near = saved("ICP, one less", and(leaf("employees", "GreaterThanOrEqual", 100), leaf("domain", "NotEqual", STOP)));
    await refreshWorkspace(t.f, "acme");
    const play = createPlay(t.f, "acme", "route accounts", { id: "p-01" });
    prepareStageContext(t.f, loadPlay(t.f, play));
    const dir = playDir(t.f, play);
    const facts = readWorkspaceFacts(join(dir, ".greenware", "context", "client", "workspace.json"))!;
    expect(facts.audiences.companies!.find((a) => a.id === id)!.filter).toEqual(REVIEWED); // a stage works on Clay's own
    const role = { role: "source", entityType: "companies", target: REVIEWED, expected: null };
    const candidates = resolveRole(facts, standardsIn(dir), role);
    expect(candidates[0]).toMatchObject({ id, verdict: "reuse" });
    writeFileSync(join(dir, "audiences.json"), JSON.stringify({ roles: [{ ...role, candidates, chosen: id }] }));
    writeFileSync(join(dir, "research.md"), "# Research\n\n## Existing data\n\nTwo saved audiences fit.\n");
    expect(completeAudienceResolution(dir, facts, standardsIn(dir))).toEqual([]);
    expect(validateAudienceResolution(dir, facts, standardsIn(dir))).toEqual([]);
    expect(readFileSync(join(dir, "research.md"), "utf8")).toContain(near);
    expect(committedWith(STOP, NEVER)).toEqual([]);
    // Run again, on the committed form: the same answer.
    expect(completeAudienceResolution(dir, facts, standardsIn(dir))).toEqual([]);
    expect(validateAudienceResolution(dir, facts, standardsIn(dir))).toEqual([]);

    // An older play's files list the values. They pass as they are.
    const older = { roles: [{ ...role, candidates, chosen: id }] };
    writeFileSync(join(dir, "audiences.json"), JSON.stringify(older));
    writeFileSync(join(dir, "research.md"), `# Research\n\n## Existing data\n\n${renderAudienceResolution(older, "before")}\n`);
    expect(validateAudienceResolution(dir, facts, standardsIn(dir))).toEqual([]);
  });
});

test("records an older gw wrote, which hid by a field's name, still count as the same filter (ORCHID-798)", async () => {
  t = tempFactory();
  signRecord(t.f.root, {}); // the factory's secret, which hashes what is hidden
  const industry = { ...leaf("industry", "NotEqual", "Retail"), dataPath: ["account_entity_field_values", "field", "industry"] };
  const cut = and(leaf("employees", "GreaterThan", 100), leaf("domain", "NotEqual", STOP), leaf("audf_status", "NotEqual", "Northwind"), industry);
  const less = and(leaf("employees", "GreaterThan", 100));
  // Then the industry was hidden and the customer's name wasn't. Now it is the other way round.
  const [then, now] = [true, false].map((older) => JSON.stringify(hideFilter(cut, t.f.root, false, older)));
  expect([then!.includes("Northwind"), then!.includes("Retail"), now!.includes("Northwind"), now!.includes("Retail")]).toEqual([true, false, false, true]);
  const [id, near] = [saved("ICP", cut), saved("Everyone over 100", less)];
  await refreshWorkspace(t.f, "acme");

  saveRecipes(t.f, "acme", [{ key: "audience.source.fit", name: "ICP", audienceId: id, entityType: "companies", filter: cut, dsl: null, countAt: null, countOn: null, role: "source", standards: [], functions: [], why: "x", play: "acme/p-00", at: "2026-12-01", status: "active" } as unknown as Parameters<typeof saveRecipes>[2][number]]);
  const file = recipesPath(t.f, "acme");
  const wrote = JSON.parse(readFileSync(file, "utf8")) as { recipes: Array<{ filter: unknown }> };
  expect(JSON.stringify(wrote.recipes[0]!.filter)).toBe(now!);
  writeFileSync(file, JSON.stringify({ ...wrote, recipes: wrote.recipes.map((r) => ({ ...r, filter: JSON.parse(then!) as unknown })) }));
  rmSync(join(t.f.root, ".greenware", "filters"), { recursive: true });
  expect(recipesHere(t.f, "acme").recipes[0]).toMatchObject({ filter: cut, status: "active" });

  const play = createPlay(t.f, "acme", "route accounts", { id: "p-01" });
  prepareStageContext(t.f, loadPlay(t.f, play));
  const dir = playDir(t.f, play);
  const facts = readWorkspaceFacts(join(dir, ".greenware", "context", "client", "workspace.json"))!;
  const role = { role: "source", entityType: "companies", target: cut, expected: null };
  const candidates = resolveRole(facts, standardsIn(dir), role).map((c) => (c.id === near ? { ...c, ...(({ missing, extra }) => ({ missing, extra }))(predicateDiff(cut, less, "older")) } : c));
  expect(candidates.find((c) => c.id === near)!.missing.join()).toContain("Northwind");
  const roles = (target: unknown) => ({ roles: [{ ...role, target, candidates, chosen: id }] });
  writeFileSync(join(dir, "audiences.json"), JSON.stringify(roles(JSON.parse(then!))));
  writeFileSync(join(dir, ".greenware", "audience-targets.json"), JSON.stringify({ source: cut }));
  writeFileSync(join(dir, "research.md"), `# Research\n\n## Existing data\n\n${renderAudienceResolution(roles(cut) as Parameters<typeof renderAudienceResolution>[0], "older")}\n`);
  expect(validateAudienceResolution(dir, facts, standardsIn(dir))).toEqual([]);
});

test("the raw filters are kept where git doesn't look and nobody else can read", async () => {
  t = tempFactory();
  saved("ICP", REVIEWED);
  await refreshWorkspace(t.f, "acme");
  expect(FACTORY_GITIGNORE).toContain(".greenware/");
  const under = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? under(join(dir, n)) : [join(dir, n)]));
  const raw = under(join(t.f.root, ".greenware")).filter((path) => readFileSync(path, "utf8").includes(STOP));
  expect(raw.map((path) => relative(t.f.root, path))).toContain(".greenware/workspace/acme.json");
  for (const path of raw.filter((p) => /\/(?:workspace|filters)\//.test(p))) expect(statSync(path).mode & 0o077).toBe(0);
});
