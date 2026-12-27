import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AUDIENCES_FILE, TARGETS_FILE } from "../src/core/audience-resolution.ts";
import { lostRecipes, recipesPath, saveRecipes } from "../src/core/audience-recipes.ts";
import { advance } from "../src/core/engine.ts";
import { decideGate, gateHash, isGateApproved } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { hideFilter, namedIn } from "../src/core/kept-filter.ts";
import { loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { markedPlanErrors } from "../src/core/validate.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { factoryAtGateA, type TempFactory } from "./helpers.ts";

/** The plan a person approves holds the exact people it reaches and leaves out, and a placeholder never stands in for one (ORCHID-765). */
setDefaultTimeout(120_000);

const ref: PlayRef = { client: "acme", id: "p-01" };
const OUT = ["stop@globex.example", "never@initech.example"];
const MARK = "[hidden-by-greenware: 2 opt-out values, 3f9c0d1e2a4b5c6d]";
let t: TempFactory;
afterEach(() => t?.cleanup());

const leaf = (key: string, operator: string, value: unknown) => ({ type: "BinOp", key, dataPath: [key], operator, value });
const group = (...items: unknown[]) => ({ type: "GroupOp", combinationMode: "And", items });
const audience = (name: string, role: string | undefined, filter: unknown) => ({ entityType: "people", name: `[GREENWARE] ${name}`, description: "x", role, query: `count from people where country = "United States" and ${OUT.map((who) => `email != "${who}"`).join(" and ")}`, filter });
const path = (name: string) => join(playDir(t.f, ref), name);
const read = (name: string) => readFileSync(path(name), "utf8");
/** The approved play's plan with these audiences too. */
const withAudiences = (...audiences: unknown[]) => {
  const prereqs = JSON.parse(read("prereqs.json")) as { audiences: unknown[] };
  writeFileSync(path("prereqs.json"), JSON.stringify({ ...prereqs, audiences: [...prereqs.audiences, ...audiences] }, null, 2));
};
const scripted = new ScriptedRunner("lookalikes");
/** The scripted runner, with each stage's prompt and files looked at as its agent starts. */
const watching = (look: (stage: string, prompt: string, dir: string) => void): Runner => ({ name: "watching", runStage: async (ctx) => (look(ctx.stage, ctx.prompt, ctx.dir), scripted.runStage(ctx)) });

test("plan.md and prereqs.json keep every person, through Gate A and Build, with nothing of this machine's beside them", async () => {
  t = await factoryAtGateA();
  withAudiences(audience("fit", "source", group(leaf("country", "Equal", "United States"), ...OUT.map((who) => leaf("email", "NotEqual", who)))));
  writeFileSync(path("plan.md"), `${read("plan.md")}\nLeaves out ${OUT.join(" and ")}.\n`);
  const before = [read("plan.md"), read("prereqs.json")];
  rmSync(path(".greenware"), { recursive: true, force: true }); // as on another machine
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  const seen: string[] = [];
  expect((await advance(t.f, ref, { runner: watching((stage, prompt, dir) => stage === "build" && seen.push(prompt, readFileSync(join(dir, "prereqs.json"), "utf8"), readFileSync(join(dir, "plan.md"), "utf8"))) })).stage).toBe("gate_b");
  expect([read("plan.md"), read("prereqs.json")]).toEqual(before);
  expect(seen).toHaveLength(3);
  for (const text of seen.slice(1)) for (const who of OUT) expect(text).toContain(who);
  expect(seen.join("\n")).not.toContain(MARK);
});

describe("gw show says who each audience reaches and leaves out", () => {
  const lines = () => gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text.trim());

  test("by audience and by its role, whole", async () => {
    t = await factoryAtGateA();
    const many = Array.from({ length: 40 }, (_, i) => `person${i}@northwind.example`);
    withAudiences(
      audience("fit", "source", group(leaf("industry", "Equal", "Software"), leaf("company_size", "NotEqual", "1-10"), leaf("email", "Equal", "jo@acme.example"), leaf("email", "NotContain", OUT), leaf("company_name", "NotEqual", "Globex"))),
      audience("said no", "suppression", group(leaf("email", "Contain", many))),
      { ...audience("no role", undefined, group(leaf("domain", "Equal", "initech.example"))), key: "audience.suppression.no-role" },
      audience("waiting", "held", group(leaf("email", "Equal", "wait@acme.example"))),
    );
    const said = lines();
    expect(said).toContain("[GREENWARE] fit (source), reached: jo@acme.example");
    expect(said).toContain(`[GREENWARE] fit (source), left out: ${OUT.join(", ")}, Globex`);
    expect(said).toContain(`[GREENWARE] said no (suppression), left out: ${many.join(", ")}`);
    expect(said).toContain("[GREENWARE] no role (suppression), left out: initech.example");
    expect(said).toContain("[GREENWARE] waiting (held), held, not reached: wait@acme.example");
    expect(said.filter((l) => /, (?:reached|left out|held, not reached|not held|not left out by it): /.test(l))).toHaveLength(5);
  });

  test("a negated group turns its conditions around, twice is back", () => {
    const not = (...items: unknown[]) => ({ type: "GroupOp", operator: "Not", items });
    expect(namedIn(not(leaf("email", "Equal", "a@x.example")))).toEqual({ reached: [], leftOut: ["a@x.example"] });
    expect(namedIn(not(leaf("email", "NotEqual", "a@x.example")))).toEqual({ reached: ["a@x.example"], leftOut: [] });
    expect(namedIn(not(not(leaf("domain", "Equal", "x.example"))))).toEqual({ reached: ["x.example"], leftOut: [] });
    expect(namedIn(leaf("domain", "NotEqual", "x.example, y.example"))).toEqual({ reached: [], leftOut: ["x.example", "y.example"] });
    expect(namedIn("field:Owner email=jo@acme.example")).toEqual({ reached: ["jo@acme.example"], leftOut: [] });
    expect(namedIn("field:Status=held:pending_ae_review")).toEqual({ reached: [], leftOut: [] });
  });
});

describe("a placeholder where a value belongs stops the play", () => {
  test("Gate A refuses a plan that holds one, and Build doesn't start on one", async () => {
    t = await factoryAtGateA();
    const plain = read("prereqs.json");
    withAudiences(audience("fit", "source", group(leaf("email", "NotContain", [MARK]))));
    expect(markedPlanErrors(playDir(t.f, ref)).map((e) => e.split(" ")[0])).toEqual(["prereqs.json"]);
    expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow('prereqs.json holds "[hidden-by-greenware: …]"');
    expect(isGateApproved(t.f, ref, "A")).toBe(false);
    writeFileSync(path("prereqs.json"), plain);

    // A plan approved by a gw that let one through.
    decideGate(t.f, ref, { gate: "A", decision: "approved" });
    writeFileSync(path("plan.md"), `${read("plan.md")}\nskips [hidden-by-greenware: 1 email address]\n`);
    const approval = JSON.parse(read("approvals/A.json")) as Record<string, unknown>;
    writeFileSync(path("approvals/A.json"), JSON.stringify(signRecord(t.f.root, { ...approval, artifactHash: gateHash(t.f, ref, "A") })));
    expect(isGateApproved(t.f, ref, "A")).toBe(true);
    let ran = false;
    const play = await advance(t.f, ref, { runner: watching(() => (ran = true)) });
    expect(ran).toBe(false);
    expect(play).toMatchObject({ stage: "build", status: "blocked" });
    expect(play.statusMessage).toContain("plan.md holds");
    expect(play.statusMessage).toContain("gw reopen acme/p-01 --gate A");
  });

  test("a folder where a plan file should be is left to that file's own check", async () => {
    t = await factoryAtGateA();
    rmSync(path("golive.md"), { recursive: true, force: true });
    mkdirSync(path("golive.md"));
    expect(markedPlanErrors(playDir(t.f, ref))).toEqual([]);
  });

  /** The play back at a stage, as its state says after Research counted two opt-outs in the target. */
  const at = (stage: "spec" | "plan") => savePlay(t.f, { ...loadPlay(t.f, ref), stage, status: "ready" });
  const blockedAt = async (stage: "spec" | "plan") => {
    at(stage);
    let ran = false;
    const play = await advance(t.f, ref, { runner: watching(() => (ran = true)) });
    expect(ran).toBe(false);
    expect(play).toMatchObject({ stage, status: "blocked" });
    return play.statusMessage;
  };
  const CUT = group(leaf("employees", "GreaterThan", 100), leaf("email", "NotContain", OUT));

  test("Plan is told where the whole targets are; without them neither Spec nor Plan runs", async () => {
    t = await factoryAtGateA();
    const file = JSON.parse(read(AUDIENCES_FILE)) as { roles: Array<Record<string, unknown>> };
    writeFileSync(path(AUDIENCES_FILE), JSON.stringify({ roles: [{ ...file.roles[0], role: "source", target: hideFilter(CUT, t.f.root) }] }));
    mkdirSync(path(".greenware"), { recursive: true });
    writeFileSync(path(`.greenware/${TARGETS_FILE}`), JSON.stringify({ source: CUT }));
    expect(read(AUDIENCES_FILE)).not.toContain(OUT[0]!);
    const seen: string[] = [];
    at("plan");
    await advance(t.f, ref, { runner: watching((stage, prompt, dir) => stage === "plan" && !seen.length && seen.push(prompt, readFileSync(join(dir, ".greenware", "context", "research", AUDIENCES_FILE), "utf8"))) });
    expect(seen[0]).toContain(`.greenware/context/research/${AUDIENCES_FILE}`);
    expect((JSON.parse(seen[1]!) as { roles: Array<{ target: unknown }> }).roles[0]!.target).toEqual(CUT);

    rmSync(path(`.greenware/${TARGETS_FILE}`));
    for (const stage of ["spec", "plan"] as const) expect(await blockedAt(stage)).toContain("gw retry acme/p-01 --from research");
  });

  test("a recipe that counts opt-outs this machine can't name stops Plan until Clay is read again", async () => {
    t = await factoryAtGateA();
    saveRecipes(t.f, "acme", [{ key: "audience.source.fit", name: "Fit", audienceId: "audseg_gone1234", entityType: "people", filter: CUT, dsl: null, countAt: null, countOn: null, role: "source", standards: [], functions: [], why: "x", play: "acme/p-00", at: "2026-12-01", status: "active" }]);
    expect(readFileSync(recipesPath(t.f, "acme"), "utf8")).not.toContain(OUT[0]!);
    expect(lostRecipes(t.f, "acme")).toBeNull();
    rmSync(join(t.f.root, ".greenware", "filters"), { recursive: true });
    expect(await blockedAt("plan")).toContain("gw client refresh acme");
  });
});
