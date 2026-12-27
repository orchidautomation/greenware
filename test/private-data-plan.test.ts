import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { loadFactory } from "../src/core/factory.ts";
import { sha256 } from "../src/core/fsutil.ts";
import { decideGate } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { rawPrereqs } from "../src/core/open-settings.ts";
import { copiedMarkErrors, hidePeopleInPlan, readPlan, showPeopleInPlan, wholePlan } from "../src/core/plan-people.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { expectedReplan, replanScopeIssue } from "../src/core/replan.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { loadPrereqs, loadSetup } from "../src/core/setup.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** People's addresses and numbers in the plan a person approves: counted in the committed files, whole for gw and for the person (ORCHID-765). */
setDefaultTimeout(120_000);

const ref = { client: "acme", id: "p-01" };
const PEOPLE = ["stop@globex.example", "never@initech.example"];
const PHONE = "+1 415 555 0132";
let t: TempFactory;
afterEach(() => t?.cleanup());

const leaf = (key: string, operator: string, value: unknown) => ({ type: "BinOp", key, dataPath: [key], operator, value });
const FILTER = { type: "GroupOp", combinationMode: "And", items: [leaf("industry", "Equal", "Software"), leaf("domain", "NotEqual", "globex.example"), leaf("email", "NotContain", PEOPLE), leaf("phone", "NotEqual", "4155550199")] };
const QUERY = `count from people where industry = "Software" and email not in ("${PEOPLE[0]}", "${PEOPLE[1]}") and phone not in ("4155550199", "4155550198")`;
const PREREQS = { audiences: [{ entityType: "people", name: "Fit, less opt-outs", query: QUERY, filter: FILTER }], testCases: [{ id: "a", inputs: { email: "dana@customer.example" } }], external: [{ key: "x", what: `Ask ${PEOPLE[0]}`, phone: 4155550197 }], existingTables: [] };
const PLAN = `# Plan\n\n| suppression | less opt-outs | new | ~40 |\n\nLeaves out Globex:\n- ${PEOPLE[0]}\n- ${PEOPLE[1]}\n\nCall ${PHONE}. The test row is dana@customer.example. Runs 1200 rows at 09:00 on 2026-12-25.\n`;

/** A play folder with a plan in it, in a factory that has its secret. */
function planned(prereqs: string = JSON.stringify(PREREQS, null, 2), plan = PLAN): string {
  t = tempFactory();
  createPlay(t.f, "acme", "lookalikes off closed won", { id: "p-01" });
  signRecord(t.f.root, {});
  const dir = playDir(t.f, ref);
  writeFileSync(join(dir, "prereqs.json"), prereqs);
  writeFileSync(join(dir, "plan.md"), plan);
  return dir;
}
const files = (dir: string) => ["plan.md", "prereqs.json"].map((name) => readFileSync(join(dir, name), "utf8"));
const GONE = [...PEOPLE, "globex.example\",\"never", "555 0132", "4155550199", "4155550198", "4155550197"];

describe("the plan's two files", () => {
  test("each list of people is one count; companies, test rows and everything else stay; gw reads the planner's own text", () => {
    const dir = planned();
    const [plan, prereqs] = files(dir);
    hidePeopleInPlan(dir);
    const [shown, json] = files(dir);
    for (const gone of GONE) expect([gone, (shown! + json!).includes(gone)]).toEqual([gone, false]);
    expect(shown).toMatch(/Leaves out Globex:\n- \[hidden-by-greenware: 2 email addresses, [0-9a-f]{16}\]\n\nCall \[hidden-by-greenware: 1 phone number, [0-9a-f]{16}\]\. The test row is dana@customer\.example\. Runs 1200 rows at 09:00 on 2026-12-25\./);
    const read = JSON.parse(json!) as typeof PREREQS; // still JSON
    expect(read.audiences[0]!.query).toMatch(/email not in \("\[hidden-by-greenware: 2 email addresses, [0-9a-f]{16}\]"\) and phone not in \("\[hidden-by-greenware: 2 phone numbers, /);
    expect(read.audiences[0]!.filter.items[1]).toEqual(FILTER.items[1]!);
    expect(read.testCases).toEqual(PREREQS.testCases);
    // Read back exactly, by every way gw reads them.
    expect([readPlan(join(dir, "plan.md")), readPlan(join(dir, "prereqs.json"))]).toEqual([plan!, prereqs!]);
    expect(rawPrereqs(dir)).toEqual(PREREQS as unknown as Record<string, unknown>);
    expect(wholePlan(dir).map((x) => x.name)).toEqual(["plan.md", "prereqs.json"]);
    // Again changes nothing; the planner's next attempt finds its own words, and hiding them gives the same files.
    hidePeopleInPlan(dir);
    expect(files(dir)).toEqual([shown!, json!]);
    showPeopleInPlan(dir);
    expect(files(dir)).toEqual([plan!, prereqs!]);
    hidePeopleInPlan(dir);
    expect(files(dir)).toEqual([shown!, json!]);
    // The hash is keyed: nobody can try a guess on it.
    for (const guess of [PEOPLE[0]!, JSON.stringify(PEOPLE), `people:${PEOPLE[0]}`]) expect(json).not.toContain(sha256([guess]).slice(0, 16));
  });

  test("a plan that names nobody keeps its bytes, and two values side by side are not one list", () => {
    const plain = JSON.stringify({ ...PREREQS, audiences: [], external: [] }, null, 2);
    let dir = planned(plain, "# Plan\n\nRow for dana@customer.example\n");
    hidePeopleInPlan(dir);
    expect(files(dir)).toEqual(["# Plan\n\nRow for dana@customer.example\n", plain]);
    expect(existsSync(join(dir, ".greenware", "people.json"))).toBe(false);
    t.cleanup();
    const beside = JSON.stringify({ "a@globex.example": "b@globex.example", "c@globex.example": 1 });
    dir = planned(beside);
    hidePeopleInPlan(dir);
    expect(Object.keys(JSON.parse(files(dir)[1]!) as object)).toHaveLength(2);
    expect(readPlan(join(dir, "prereqs.json"))).toBe(beside);
  });

  test("a text changed on this machine is not put back, and a planner that only sees marks is told to write the values", () => {
    const dir = planned();
    hidePeopleInPlan(dir);
    const store = join(dir, ".greenware", "people.json");
    writeFileSync(store, readFileSync(store, "utf8").replaceAll("stop@globex", "other@globex"));
    expect(readPlan(join(dir, "prereqs.json"))).not.toContain("other@globex");
    expect(copiedMarkErrors(dir).join("\n")).toContain('prereqs.json holds "[hidden-by-greenware: …]"');
  });

  test("a folder where prereqs.json should be is left for the plan's checks to refuse", () => {
    const dir = planned();
    rmSync(join(dir, "prereqs.json"));
    mkdirSync(join(dir, "prereqs.json"));
    hidePeopleInPlan(dir);
    expect(readFileSync(join(dir, "plan.md"), "utf8")).not.toContain(PEOPLE[0]!);
    showPeopleInPlan(dir);
    expect(readFileSync(join(dir, "plan.md"), "utf8")).toBe(PLAN);
  });

  test("a ruling's scope is judged on the same plan, also one an older gw recorded from the whole text", () => {
    const dir = planned();
    for (const name of ["spec.md", "contract.json"]) writeFileSync(join(dir, name), "{}");
    const covered = ["plan.md", "prereqs.json?"];
    const older = expectedReplan(dir, covered, "");
    hidePeopleInPlan(dir);
    const now = expectedReplan(dir, covered, "");
    for (const expected of [older, now]) expect(replanScopeIssue(dir, covered, expected)).toBeNull();
    showPeopleInPlan(dir);
    writeFileSync(join(dir, "plan.md"), readFileSync(join(dir, "plan.md"), "utf8").replace("never@", "other@"));
    hidePeopleInPlan(dir);
    for (const expected of [older, now]) expect(replanScopeIssue(dir, covered, expected)).toContain("plan.md");
  });
});

describe("a play whose plan leaves people out", () => {
  const scripted = new ScriptedRunner("lookalikes");
  const seen: string[] = [];
  const CUT = { type: "GroupOp", combinationMode: "And", items: [leaf("country", "Equal", "United States"), ...PEOPLE.map((p) => leaf("email", "NotEqual", p))] };
  const COUNT = `count from people where country = "United States" and ${PEOPLE.map((p) => `email != "${p}"`).join(" and ")}`;
  /** The scripted play, with a planner that names people and a builder that looks for them. */
  const runner: Runner = {
    name: "planning",
    runStage: async (ctx) => {
      const r = await scripted.runStage(ctx);
      if (ctx.stage === "plan") {
        const path = join(ctx.dir, "prereqs.json");
        const prereqs = JSON.parse(readFileSync(path, "utf8")) as { audiences: unknown[] };
        writeFileSync(path, JSON.stringify({ ...prereqs, audiences: [...prereqs.audiences, { entityType: "people", name: "[GREENWARE] fit less opt-outs", description: "x", role: "suppression", expectedCount: "~40", query: COUNT, filter: CUT }] }, null, 2));
        writeFileSync(join(ctx.dir, "plan.md"), `${readFileSync(join(ctx.dir, "plan.md"), "utf8")}\nLeaves out ${PEOPLE.join(" and ")}.\n`);
      }
      if (ctx.stage === "build") seen.push(ctx.prompt, readFileSync(join(ctx.dir, ".greenware", "context", "plan", "prereqs.json"), "utf8"));
      return r;
    },
  };
  async function atGateA(): Promise<string> {
    t = tempFactory({ gold: true });
    createPlay(t.f, "acme", "lookalikes off the last 45 days of closed-won", { id: "p-01" });
    await advance(t.f, ref, { runner });
    acceptAllDefaults(t.f, ref);
    const play = await advance(t.f, ref, { runner });
    expect([play.stage, play.statusMessage]).toEqual(["gate_a", play.statusMessage]);
    return playDir(t.f, ref);
  }

  test("git gets the count, the person sees the values, Clay gets the whole filter, and Build is told where to read them", async () => {
    const dir = await atGateA();
    const committed = () => {
      Bun.spawnSync(["git", "init", "-q"], { cwd: t.f.root });
      const list = Bun.spawnSync(["git", "ls-files", "--others", "--exclude-standard", "-z"], { cwd: t.f.root }).stdout.toString().split("\0").filter(Boolean);
      expect(list).toContain("plays/acme/p-01/prereqs.json");
      return list.filter((path) => PEOPLE.some((p) => readFileSync(join(t.f.root, path), "utf8").includes(p)));
    };
    expect(committed()).toEqual([]);
    // The files count them, so what a person reads at the gate says who they are.
    const review = gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text);
    for (const line of [`    plan.md, 2 email addresses: ${PEOPLE.join(" and ")}`, ...PEOPLE.map((p) => `    prereqs.json, 1 email address: ${p}`)]) expect(review).toContain(line);
    decideGate(t.f, ref, { gate: "A", decision: "approved" });
    const id = loadSetup(t.f, ref)!.audiences["[GREENWARE] fit less opt-outs"]!;
    expect(id).toStartWith("audseg_");
    expect(readFileSync(join(t.f.root, ".greenware", "twin", "state.json"), "utf8")).toContain(PEOPLE[1]!);
    expect((await advance(t.f, ref, { runner })).stage).toBe("gate_b");
    expect(seen[0]).toContain(".greenware/context/plan/");
    expect(seen[1]).toContain(PEOPLE[1]!);
    expect(committed()).toEqual([]);
    expect(loadPrereqs(dir)!.audiences.at(-1)!.filter as unknown).toEqual(CUT);
  });

  test("on a machine without the values Gate A refuses and creates nothing", async () => {
    const dir = await atGateA();
    rmSync(join(dir, ".greenware", "people.json"));
    expect(() => decideGate(loadFactory(t.f.root), ref, { gate: "A", decision: "approved" })).toThrow(/this machine doesn't have them\. Copy \.greenware\/people\.json/);
    expect(gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text).join("\n")).toContain("prereqs.json, 1 email address: not on this machine");
    expect(existsSync(join(dir, "setup.json"))).toBe(false);
  });
});
