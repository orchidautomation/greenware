/** Audience recipes written at Gate B and reused by the next play (ORCHID-421; ORCHID-408's two-play and two-client criteria). */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { personActionDenial } from "../src/clay/actions.ts";
import { addResource } from "../src/clay/resources.ts";
import { loadRecipes, RECIPE_COUNT_DRIFT, recipesPath, saveRecipes } from "../src/core/audience-recipes.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { advance } from "../src/core/engine.ts";
import { addClient, clientDir, loadClient } from "../src/core/factory.ts";
import { decideGate, isGateApproved } from "../src/core/gates.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { createPlay, loadPlay, type PlayRef, playDir, readEvents } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import type { AudienceRecipe } from "../src/core/schemas.ts";
import { loadSetup } from "../src/core/setup.ts";
import { validateStage } from "../src/core/validate.ts";
import { refreshWorkspace } from "../src/core/workspace.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideShown, type TempFactory, tempFactory, wsFacts } from "./helpers.ts";

setDefaultTimeout(120_000);

let t: TempFactory;
// test/preload.ts seeds the twin (GW_TWIN_WORKSPACE=seeded): the client's own saved closed-won audience
// (audseg_closedwon45d), which the lookalikes plan reuses as existing.
afterEach(() => t?.cleanup());

const scripted = new ScriptedRunner("lookalikes");
const KEY = "audience.source.closed-won-45d";
const SEEDED = "audseg_closedwon45d";
const ALL = { type: "GroupOp", combinationMode: "And", items: [] };
const BIG = { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["account", "field", "employees"], key: "employees", operator: "GreaterThan", value: 200, entityType: "ACCOUNT" }] };

async function atGateA(client: string, id: string): Promise<PlayRef> {
  const ref = createPlay(t.f, client, "lookalikes off last 45 days of closed-won", { id });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  return ref;
}
const approveA = (ref: PlayRef, lines: string[] = [], updateAudiences?: string[]) =>
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data", updateAudiences, report: (l) => lines.push(l) });

async function atGateB(client: string, id: string): Promise<PlayRef> {
  const ref = await atGateA(client, id);
  approveA(ref);
  expect((await advance(t.f, ref, { runner: scripted })).stage).toBe("gate_b");
  return ref;
}
const approveB = (ref: PlayRef) => decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data", ackNoStandards: true });
const recipes = (client = "acme") => loadRecipes(t.f, client).recipes;
const audiencesMd = (client = "acme") => readFileSync(join(clientDir(t.f, client), "audiences.md"), "utf8");
/** Re-sign the recipe store with one recipe changed: what a later Gate B would have recorded. */
const rewrite = (change: Partial<AudienceRecipe>, client = "acme") => saveRecipes(t.f, client, recipes(client).map((r) => ({ ...r, ...change })));
/** The plan-stage errors of a play, against its client's files as they are now (a fresh context snapshot). */
function planErrors(ref: PlayRef): string[] {
  prepareStageContext(t.f, loadPlay(t.f, ref));
  return validateStage("plan", playDir(t.f, ref), t.f.config);
}

describe("Gate B writes a recipe; the next play reuses it (ORCHID-421)", () => {
  test("a recipes file somebody edited takes no new recipe: Gate B says so before and after, and is approved all the same", async () => {
    t = tempFactory();
    const one = await atGateB("acme", "one");
    writeFileSync(recipesPath(t.f, "acme"), '{"recipes":[]}');
    const why = "audience-recipes.json failed signature verification (edited by hand?)";
    const before = gateReviewLines(t.f, loadPlay(t.f, one), "B").map((x) => x.text).join("\n");
    expect(before).toContain(`No audience is recorded as a recipe: ${why}`);
    expect(before).toMatch(/recipe closed-won-45d[^\n]*, not recorded as a recipe {2}\[lessons\/one\.md\]/);
    expect(before).not.toContain("[audiences.md]");
    const said: string[] = [];
    decideGate(t.f, one, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data", ackNoStandards: true, report: (l) => said.push(l) });
    expect(isGateApproved(t.f, one, "B")).toBe(true);
    expect(said.join("\n")).toContain(`Gate B is approved, but not every audience of this play is kept as a recipe for acme's later plays: ${why}. Restore that file from git, or delete it`);
    expect(readFileSync(recipesPath(t.f, "acme"), "utf8")).toBe('{"recipes":[]}');
  });

  test("play 1's approved Gate B records the source cut; play 2 cites it and Gate A reviews it without a re-typed AST", async () => {
    t = tempFactory();
    const one = await atGateB("acme", "one");
    expect(existsSync(recipesPath(t.f, "acme"))).toBe(false);
    const decided = approveB(one);
    expect(decided.decision).toBe("approved");
    expect(loadPlay(t.f, one).statusMessage).toContain(`audience recipes: ${KEY}`);

    const [recipe, ...rest] = recipes();
    expect(rest).toEqual([]);
    expect(loadRecipes(t.f, "acme").problem).toBeNull();
    expect(recipe).toMatchObject({
      key: KEY, name: "Closed-won last 45d", audienceId: SEEDED, entityType: "companies", role: "source", filter: ALL,
      dsl: null, countAt: 3, play: "acme/one", status: "active", functions: ["suppression_check"],
    });
    expect(recipe!.why).toContain("recipe closed-won-45d");
    expect(recipe!.countOn).toBe(recipe!.at.slice(0, 10));
    // The output audience is the play's own plumbing, not a recipe.
    expect(audiencesMd()).toContain(`\`${KEY}\` (cite \`recipe closed-won-45d\`): Closed-won last 45d (${SEEDED}, companies), 3 records`);

    // Play 2: its context carries the client's recipes, and the plan's citation resolves.
    const two = await atGateA("acme", "two");
    const context = join(playDir(t.f, two), ".greenware", "context", "client");
    expect(readFileSync(join(context, "audiences.md"), "utf8")).toContain(KEY);
    expect(planErrors(two)).toEqual([]);
    const prereqs = JSON.parse(readFileSync(join(playDir(t.f, two), "prereqs.json"), "utf8"));
    expect(prereqs.audiences.some((a: { id?: string }) => a.id === SEEDED)).toBe(false); // nothing re-typed

    const lines: string[] = [];
    approveA(two, lines);
    expect(isGateApproved(t.f, two, "A")).toBe(true);
    expect(lines.join("\n")).toContain(`recipe ${KEY}: reviewing ${SEEDED} (Closed-won last 45d) against the recipe's filter, recorded by acme/one`);
    // Gate A read the saved audience and held it to the recipe's AST: setup.json now records it, so Gate B re-reads it.
    const setup = loadSetup(t.f, two)!;
    expect(setup.audiences["Closed-won last 45d"]).toBe(SEEDED);
    expect(setup.audienceFilters["Closed-won last 45d"]).toEqual(ALL);
    const gets = readEvents(t.f, two).filter((e) => e.type === "clay.call" && (e.data as { args: string[] }).args.join(" ") === `audiences get ${SEEDED}`);
    expect(gets.length).toBeGreaterThan(0);
    // Reviewing the client's audience at Gate A doesn't make it the factory's.
    const facts = await refreshWorkspace(t.f, "acme");
    expect(facts.audiences.companies!.find((a) => a.id === SEEDED)).toMatchObject({ owner: "client", usedBy: ["acme/one", "acme/two"] });
  });

  test("a play planned while the recipes file is bad hears that the file is, not that the client has no such recipe", async () => {
    t = tempFactory();
    approveB(await atGateB("acme", "one"));
    const two = await atGateA("acme", "two");
    const signed = readFileSync(recipesPath(t.f, "acme"), "utf8");
    writeFileSync(recipesPath(t.f, "acme"), JSON.stringify({ ...JSON.parse(signed), recipes: [] }));
    const wayOut = "Restore that file from git, or delete it and plan again the plays that reuse its audiences";
    const edited = planErrors(two).join("\n");
    expect(edited).toContain(`cites recipe closed-won-45d, which can't be looked up: the client's audience-recipes.json failed signature verification (edited by hand?). ${wayOut}`);
    expect(edited).not.toContain("isn't one of this client's audience recipes");
    writeFileSync(recipesPath(t.f, "acme"), "{ broken");
    expect(planErrors(two).join("\n")).toContain(`cites a recipe, but the client's audience-recipes.json isn't valid JSON (edited by hand?). ${wayOut}`);
    writeFileSync(recipesPath(t.f, "acme"), signed);
    expect(planErrors(two)).toEqual([]);
  });

  test("a play whose Gate B is rejected writes no recipe", async () => {
    t = tempFactory();
    const one = await atGateB("acme", "rejected");
    decideGate(t.f, one, { gate: "B", decision: "rejected", to: "build", comment: "the review card is wrong" });
    expect(existsSync(recipesPath(t.f, "acme"))).toBe(false);
    expect(existsSync(join(clientDir(t.f, "acme"), "audiences.md"))).toBe(false);
  });

  test("a saved filter that no longer matches the recipe: Gate A shows the diff, and a refresh supersedes it", async () => {
    t = tempFactory();
    approveB(await atGateB("acme", "one"));
    const two = await atGateA("acme", "two");
    // The cut the recipe recorded is not the one Clay holds now.
    rewrite({ filter: BIG });

    // Gate A's existing-filter equality check runs on the recipe's AST: it shows the change and needs consent.
    expect(() => approveA(two)).toThrow(new RegExp(`saved filter differs from the reviewed AST[\\s\\S]*\\+   account\\.field\\.employees GreaterThan 200[\\s\\S]*--update-audience ${SEEDED}`));
    expect(isGateApproved(t.f, two, "A")).toBe(false);

    // A refresh marks it superseded; audiences.md says don't reuse it, Plan refuses it, and so does Gate A.
    await refreshWorkspace(t.f, "acme");
    expect(recipes()[0]).toMatchObject({ key: KEY, status: "superseded", supersededWhy: `the saved filter of ${SEEDED} changed since acme/one recorded it` });
    expect(audiencesMd()).toContain("## Superseded (don't reuse)");
    expect(planErrors(two).join("\n")).toContain(`cites recipe closed-won-45d (${KEY}), which is superseded: the saved filter of ${SEEDED} changed since acme/one recorded it`);
    // Gate A re-checks the plan against the client's files as they are now, so it refuses the stale cut too.
    expect(() => approveA(two)).toThrow(`cites recipe closed-won-45d (${KEY}), which is superseded`);
  });

  test("a recipe whose count moved past the threshold shows both counts, and reusing it must say so", async () => {
    t = tempFactory();
    approveB(await atGateB("acme", "one"));
    const two = await atGateA("acme", "two");
    expect(RECIPE_COUNT_DRIFT).toBe(0.2);
    rewrite({ countAt: 2 }); // the twin holds 3 now: +50%
    await refreshWorkspace(t.f, "acme");
    expect(recipes()[0]!.status).toBe("active");
    expect(audiencesMd()).toContain("**count moved: count 2 → 3 (+50%)**");
    expect(planErrors(two).join("\n")).toContain('reuses recipe closed-won-45d, whose count moved from 2');
    expect(planErrors(two).join("\n")).toContain('write "count 2 → 3" in the Justification');

    // Writing both counts makes it the plan's decision, shown at Gate A.
    const plan = join(playDir(t.f, two), "plan.md");
    writeFileSync(plan, readFileSync(plan, "utf8").replace("recipe closed-won-45d:", "recipe closed-won-45d (count 2 → 3, still the right cut):"));
    expect(planErrors(two)).toEqual([]);
    const lines: string[] = [];
    approveA(two, lines);
    expect(lines.join("\n")).toContain(`recipe ${KEY}: reviewing ${SEEDED} (Closed-won last 45d) against the recipe's filter, recorded by acme/one; count 2 → 3 since then (+50%)`);

    // A move inside the threshold is no decision.
    rewrite({ countAt: 3 });
    expect(audiencesMd()).not.toContain("count moved");
  });

  test("a citation the store doesn't hold, or for another role, is refused once the client has recipes", async () => {
    t = tempFactory();
    approveB(await atGateB("acme", "one"));
    const two = await atGateA("acme", "two");
    const plan = join(playDir(t.f, two), "plan.md");
    const original = readFileSync(plan, "utf8");
    writeFileSync(plan, original.replace("recipe closed-won-45d:", "recipe customers.active:"));
    expect(planErrors(two).join("\n")).toContain(`cites recipe customers.active, which isn't one of this client's audience recipes (audiences.md: recipe closed-won-45d (${KEY}))`);
    writeFileSync(plan, original.replace("| audience.source.closed-won-45d |", "| audience.source.closed-won |"));
    expect(planErrors(two).join("\n")).toContain(`reuses recipe closed-won-45d under Key "audience.source.closed-won"; the recipe's cut keeps its key, ${KEY}`);
    // An edited store is not trusted at Gate A.
    writeFileSync(plan, original);
    const path = recipesPath(t.f, "acme");
    writeFileSync(path, readFileSync(path, "utf8").replace('"countAt": 3', '"countAt": 4'));
    expect(loadRecipes(t.f, "acme").problem).toContain("audience-recipes.json");
    expect(() => approveA(two)).toThrow("Gate A can't reuse the recipes the plan cites");
  });
});

describe("archiving a recipe's audience (ORCHID-421)", () => {
  const recipe = (over: Partial<AudienceRecipe> = {}): AudienceRecipe => ({
    key: "audience.source.mine", name: "[GREENWARE] mine", audienceId: "audseg_mine1", entityType: "companies", filter: ALL, dsl: null,
    countAt: 3, countOn: "2026-12-01", role: "source", standards: [], functions: [], why: "no candidate fits: new", play: "acme/p1",
    at: "2026-12-01T00:00:00.000Z", status: "active", ...over,
  });
  const archive = (ref: PlayRef) => personActionDenial(t.f, ref, ["audiences", "archive"], ["audiences", "archive", "audseg_mine1"]);

  test("refused while another play cites the recipe or a signal watches it, naming them; allowed once nothing does", () => {
    t = tempFactory();
    const p1 = createPlay(t.f, "acme", "made the cut", { id: "p1" });
    const p2 = createPlay(t.f, "acme", "reuses the cut", { id: "p2" });
    addResource(t.f, loadClient(t.f, "acme"), { kind: "audience", id: "audseg_mine1", name: "[GREENWARE] mine", entityType: "companies", createdAt: "2026-12-01T00:00:00.000Z", stage: "gate_a", play: "acme/p1" });
    expect(archive(p1)).toBeNull(); // no recipe yet: the play's own audience

    saveRecipes(t.f, "acme", [recipe()]);
    writeFileSync(join(playDir(t.f, p2), "plan.md"), "# Plan\n\n## Audiences\n| Role | Audience | Key | Origin | Expected count | Justification |\n|---|---|---|---|---|---|\n| source | [GREENWARE] mine (audseg_mine1) | audience.source.mine | existing | 3 | recipe mine |\n");
    expect(archive(p1)).toBe("Refusing to change audience audseg_mine1: it is recipe audience.source.mine's saved audience, still used by play acme/p2 (cites recipe mine); retire or replan it first (pause or delete a signal with gw action), or forget the recipe (gw client audience forget acme audience.source.mine) if no play should reuse it.");

    // A paused signal pinned to it, from the last refresh.
    rmSync(join(playDir(t.f, p2), "plan.md"));
    const pinned = { id: "audseg_mine1", name: "[GREENWARE] mine", description: null, filter: ALL, count: 3, countedAt: "2026-12-01T00:00:00.000Z", owner: "factory", usedBy: [], pinnedBy: ["sig_jobs (Job changes, paused)"] };
    writeFileSync(join(clientDir(t.f, "acme"), "workspace.json"), JSON.stringify(wsFacts({ audiences: { companies: [pinned] } })));
    expect(archive(p1)).toContain("still used by signal sig_jobs (Job changes, paused)");

    writeFileSync(join(clientDir(t.f, "acme"), "workspace.json"), JSON.stringify(wsFacts({ audiences: { companies: [{ ...pinned, pinnedBy: [] }] } })));
    expect(archive(p1)).toBeNull();
    // A forgotten or superseded recipe guards nothing.
    saveRecipes(t.f, "acme", [recipe({ status: "superseded", supersededWhy: "gone" })]);
    expect(archive(p1)).toBeNull();
  });
});

describe("gw client audience list / forget (ORCHID-421)", () => {
  const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
  const gw = (...args: string[]) => {
    const r = Bun.spawnSync(["bun", MAIN, ...args], { env: { ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", COLUMNS: "160" } });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };

  test("list shows recipes (text and --json); forget removes one and re-renders audiences.md", () => {
    t = tempFactory();
    const r: AudienceRecipe = {
      key: "audience.source.active-customers", name: "Active customers", audienceId: "audseg_real1", entityType: "companies", filter: ALL,
      dsl: "count from companies", countAt: 4812, countOn: "2026-12-01", role: "source", standards: ["customer.definition"], functions: [],
      why: "std:customer.definition", play: "acme/p1", at: "2026-12-01T00:00:00.000Z", status: "active",
    };
    saveRecipes(t.f, "acme", [r]);
    const text = gw("client", "audience", "list", "acme");
    expect(text.code).toBe(0);
    expect(text.out).toContain("1 audience recipe (from approved plays; Plan cites one as recipe <slug>):");
    expect(text.out).toMatch(/audience\.source\.active-customers\s+Active customers \(audseg_real1\)\s+4812\s+active\s+acme\/p1/);
    const json = JSON.parse(gw("client", "audience", "list", "acme", "--json").out);
    expect(json.recipes).toEqual([expect.objectContaining({ key: r.key, audienceId: "audseg_real1", status: "active", countAt: 4812, liveCount: null, countMoved: false, stale: null })]);

    const forget = gw("client", "audience", "forget", "acme", r.key);
    expect(forget.code).toBe(0);
    expect(forget.out).toContain("Forgot acme's audience recipe audience.source.active-customers (Active customers, audseg_real1)");
    expect(recipes()).toEqual([]);
    expect(audiencesMd()).toContain("- none yet");
    const again = gw("client", "audience", "forget", "acme", r.key);
    expect(again.code).not.toBe(0);
    expect(again.out + again.err).toContain("acme has no audience recipe audience.source.active-customers; it has none");
  });
});

describe("two clients never see each other's inventory or recipes (ORCHID-408)", () => {
  test("acme's recipe and audiences stay out of beta's play: its context, its plan check and its Gate A", async () => {
    t = tempFactory();
    addClient(t.f, { id: "beta", name: "Beta", clayWorkspaceId: "ws_demo2" });
    approveB(await atGateB("acme", "one"));
    expect(recipes("acme").map((r) => r.key)).toEqual([KEY]);
    await refreshWorkspace(t.f, "acme");

    const b = await atGateA("beta", "b1");
    const context = join(playDir(t.f, b), ".greenware", "context", "client");
    expect(existsSync(join(context, "audience-recipes.json"))).toBe(false);
    expect(existsSync(join(context, "audiences.md"))).toBe(false);
    // Beta's inventory is its own workspace's, never acme's file.
    const betaFacts = JSON.parse(readFileSync(join(context, "workspace.json"), "utf8"));
    expect(betaFacts.workspaceId).toBe("ws_demo2");

    // With a recipe store of its own, beta's citation of acme's recipe slug resolves to nothing.
    saveRecipes(t.f, "beta", []);
    expect(planErrors(b).join("\n")).toContain("cites recipe closed-won-45d, which isn't one of this client's audience recipes (audiences.md, which lists none active)");
    rmSync(recipesPath(t.f, "beta"));
    rmSync(join(clientDir(t.f, "beta"), "audiences.md"));
    prepareStageContext(t.f, loadPlay(t.f, b));

    // Beta's Gate A reviews nothing from acme's recipes.
    const lines: string[] = [];
    approveA(b, lines);
    expect(lines.join("\n")).not.toContain("recipe audience.");
    expect(Object.keys(loadSetup(t.f, b)!.audienceFilters)).not.toContain("Closed-won last 45d");
    expect(existsSync(recipesPath(t.f, "beta"))).toBe(false);
  });
});
