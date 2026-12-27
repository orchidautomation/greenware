import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { clientDir, PACKAGE_ROOT } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { AudienceResolutionSchema, type PlayState } from "../src/core/schemas.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { rewriteOutputs, type TempFactory, tempFactory, wsFacts } from "./helpers.ts";

// Research through the engine, with an agent that writes audiences.json the ways real models did (ORCHID-731). This file
// imports nothing the fix added, so it also runs on an older checkout: there, each of these plays fails Research.
setDefaultTimeout(30_000);

let t: TempFactory;
afterEach(() => t?.cleanup());
const scripted = new ScriptedRunner("lookalikes");

const field = (id: string, value: unknown) => ({ type: "BinOp", key: id, dataPath: ["account_entity_field_values", "field", id], operator: "Equal", value, entityType: "ACCOUNT" });
const WON = { type: "BinOp", key: "stage", dataPath: ["opportunity", "field", "stage"], operator: "Equal", value: "Closed Won", entityType: "CUSTOM" };
const and = (...items: unknown[]) => ({ type: "GroupOp", combinationMode: "And", items });
const US = field("country", "United States");
const TARGET = and(US, WON);
const saved = (id: string, name: string, filter: unknown, count: number) => ({ id, name, description: null, filter, count, usedBy: [], pinnedBy: [] });
const AUDIENCES = {
  companies: [saved("audseg_won", "US wins", and(WON, US), 40), saved("audseg_us", "US companies", and(US), 900), saved("audseg_closedwon45d", "Canada", and(field("country", "Canada")), 12)], // the audience the scripted plan reuses
  people: [saved("audseg_people", "People", and(), 70)],
};
const SOURCE = { role: "source", entityType: "companies", target: TARGET, expected: 41, chosen: "audseg_won" };

const NESTED = 'opportunity.field.stage equals a value kept on this machine entityType="CUSTOM"';
/** SOURCE's candidates as the engine computes them, but for the words of what the near miss lacks. */
const candidates = (missing: string[]) => [
  { id: "audseg_won", name: "US wins", verdict: "reuse", rank: 1, missing: [], extra: [], count: 40, expected: 41, delta: -1, standards: [], usedBy: [], pinnedBy: [] },
  { id: "audseg_us", name: "US companies", verdict: "remix", rank: 2, missing, extra: [], count: 900, expected: 41, delta: 859, standards: [], usedBy: [], pinnedBy: [] },
  { id: null, name: "new audience from the target cut", verdict: "new", rank: 3, missing: [], extra: [], count: null, expected: 41, delta: null, standards: [], usedBy: [], pinnedBy: [] },
];

/** A play ready to run Research, for a client with saved audiences. */
async function atResearch(): Promise<PlayRef> {
  t = tempFactory({ gold: true });
  writeFileSync(join(clientDir(t.f, "acme"), "workspace.json"), JSON.stringify(wsFacts({ audiences: AUDIENCES })));
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "res" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  expect(loadPlay(t.f, ref).stage).toBe("clarify");
  await advance(t.f, ref, { runner: scripted, maxSteps: 1 });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "research", status: "ready" });
  return ref;
}

/** The scripted Research agent, with its audiences.json (a value, or the file's text) replaced by one a model wrote. */
function writes(audiences: unknown): Runner {
  return {
    name: "model",
    runStage: async (ctx) => {
      const r = await scripted.runStage(ctx);
      writeFileSync(join(ctx.dir, "audiences.json"), typeof audiences === "string" ? audiences : JSON.stringify(audiences));
      return r;
    },
  };
}

const errorsOf = (p: PlayState) => p.attempts.filter((a) => a.stage === "research").at(-1)!.errors;

async function passes(audiences: unknown): Promise<{ dir: string; research: string }> {
  const ref = await atResearch();
  const p = await advance(t.f, ref, { runner: writes(audiences), maxSteps: 1 });
  expect(errorsOf(p)).toEqual([]);
  expect(p).toMatchObject({ stage: "spec", status: "ready" });
  const dir = playDir(t.f, ref);
  const file = AudienceResolutionSchema.parse(JSON.parse(readFileSync(join(dir, "audiences.json"), "utf8")));
  expect(file.roles[0]!.candidates.map((c) => [c.rank, c.verdict, c.id, c.expected])).toEqual([[1, "reuse", "audseg_won", 41], [2, "remix", "audseg_us", 41], [3, "new", null, 41]]);
  return { dir, research: readFileSync(join(dir, "research.md"), "utf8") };
}

test("failure 1: a bare list of roles is completed, not refused as an array", async () => {
  await passes([SOURCE]);
});

test("failure 2: candidates with no name are completed from the inventory", async () => {
  await passes({ roles: [{ ...SOURCE, candidates: [{ id: "audseg_won", verdict: "reuse", rank: 1, missing: [], extra: [], count: 40, expected: 41, delta: -1, standards: [], usedBy: [], pinnedBy: [] }] }] });
});

test("failure 3: candidates with no expected are completed from the role's", async () => {
  await passes({ roles: [{ ...SOURCE, candidates: [{ id: "audseg_won", name: "US wins", verdict: "reuse", rank: 1, missing: [], extra: [], count: 40, delta: -1, standards: [], usedBy: [], pinnedBy: [] }] }] });
});

test("failure 4: missing and extra are the engine's words for a nested field, whatever the agent wrote", async () => {
  // Every other field is right, and the words are the ones the prompt asked for.
  const { dir } = await passes({ roles: [{ ...SOURCE, candidates: candidates(['stage Equal "Closed Won"']) }] });
  const file = JSON.parse(readFileSync(join(dir, "audiences.json"), "utf8"));
  expect(file.roles[0].candidates[1].missing).toEqual([NESTED]);
});

test("failure 5: research.md gets the resolution's rows without the agent pasting them", async () => {
  // audiences.json is complete and right here: the missing rows are all that's wrong.
  const { research } = await passes({ roles: [{ ...SOURCE, candidates: candidates([NESTED]) }] });
  const rows = [
    "### Audience resolution: source (companies)",
    '- target: account_entity_field_values.field.country equals a value kept on this machine entityType="ACCOUNT" AND opportunity.field.stage equals a value kept on this machine entityType="CUSTOM" · expected 41',
    "- **chosen** 1. reuse US wins (audseg_won) 40 (-1 vs expected)",
    '- 2. remix US companies (audseg_us) 900 (+859 vs expected) · missing: opportunity.field.stage equals a value kept on this machine entityType="CUSTOM"',
    "- 3. new: new audience from the target cut · expected 41",
  ].join("\n");
  const agents = readFileSync(join(PACKAGE_ROOT, "fixtures/scripted/lookalikes/research/research.md"), "utf8");
  expect(research).toBe(agents.replace("\n\n## Decision field profiles", `\n\n${rows}\n\n## Decision field profiles`));
});

test("the judgment alone is enough: no candidates at all", async () => {
  await passes({ roles: [SOURCE] });
});

test("what only the agent can put right still fails Research, in words, next to the stage's other errors", async () => {
  const ref = await atResearch();
  const { expected: _, ...uncounted } = SOURCE;
  const agent = writes({ roles: [uncounted] });
  const p = await advance(t.f, ref, {
    maxSteps: 1,
    runner: { name: "model", runStage: async (ctx) => {
      const r = await agent.runStage(ctx);
      const file = join(ctx.dir, "research.md");
      writeFileSync(file, readFileSync(file, "utf8").replace("## Risks", "## Dangers"));
      return r;
    } },
  });
  expect(p).toMatchObject({ stage: "research", status: "ready" });
  expect(errorsOf(p)).toEqual([
    "audiences.json: source needs expected: the target cut's count from search-count, or null when it couldn't be counted",
    'research.md is missing the heading "## Risks"',
  ]);
  // The next attempt fixes only that; the play goes on.
  expect(await advance(t.f, ref, { runner: writes({ roles: [SOURCE] }), maxSteps: 1 })).toMatchObject({ stage: "spec", status: "ready" });
});

test("invalid JSON fails Research and stays as the agent left it", async () => {
  const ref = await atResearch();
  const p = await advance(t.f, ref, { runner: writes("{roles: ["), maxSteps: 1 });
  expect(errorsOf(p)).toEqual(["audiences.json isn't valid JSON"]);
  expect(readFileSync(join(playDir(t.f, ref), "audiences.json"), "utf8")).toBe("{roles: [");
});

/** SOURCE's agent, with research.md changed before the engine reads it. */
const withResearch = (change: (text: string) => string, audiences: unknown = { roles: [SOURCE] }): Runner => ({
  name: "model",
  runStage: async (ctx) => {
    const r = await writes(audiences).runStage(ctx);
    const file = join(ctx.dir, "research.md");
    writeFileSync(file, change(readFileSync(file, "utf8")));
    return r;
  },
});
/** An agent that works on the files it finds: it writes research.md and requirements.json again as they are, then edits. */
const edits = (edit: (dir: string) => void): Runner => ({
  name: "model",
  runStage: async (ctx) => {
    rewriteOutputs(ctx.dir, ["research.md", "requirements.json"]);
    edit(ctx.dir);
    return { ok: true };
  },
});
const count = (text: string, part: string) => text.split(part).length - 1;
/** The lines from a `## ` heading to the next one. */
const sectionOf = (text: string, heading: string) => text.split(/^(?=## )/m).find((s) => s.startsWith(`${heading}\n`)) ?? "";

const LIST_FENCE = "- ```bash\n  gw clay audiences list\n  ```\n";
const QUOTE_FENCE = "> ```bash\n> # size it\n> ```\n";
const UNCLOSED = "```bash\ngw clay audiences list\n";
for (const [kind, fence] of [["a fence on a list line", LIST_FENCE], ["a fence in a quote", QUOTE_FENCE], ["an unclosed fence", UNCLOSED]] as const) {
  for (const where of ["## Client context", "## Existing data"]) {
    test(`${kind} in ${where}: the rows go under Existing data, and a rejection's rerun replaces them`, async () => {
      const ref = await atResearch();
      const fenced = (text: string) => text.replace(`${where}\n`, `${where}\n${fence}`);
      let p = await advance(t.f, ref, { runner: withResearch(fenced), maxSteps: 1 });
      expect(errorsOf(p)).toEqual([]);
      const file = join(playDir(t.f, ref), "research.md");
      expect(count(sectionOf(readFileSync(file, "utf8"), "## Existing data"), "**chosen** 1. reuse US wins")).toBe(1);
      p = await advance(t.f, ref, { runner: scripted });
      expect(p).toMatchObject({ stage: "gate_a", status: "gate" });
      decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "research", comment: "Build a new audience, the saved one belongs to another team" });
      // The agent keeps its file as it finds it, and changes its choice.
      const rechoose = edits((dir) => writeFileSync(join(dir, "audiences.json"), JSON.stringify({ roles: [{ ...SOURCE, chosen: "new", reason: "another team owns it" }] })));
      p = await advance(t.f, ref, { runner: rechoose, maxSteps: 1 });
      expect(errorsOf(p)).toEqual([]);
      const after = readFileSync(file, "utf8");
      expect(count(after, "### Audience resolution: source (companies)")).toBe(1);
      expect(count(after, "**chosen**")).toBe(1);
      expect(sectionOf(after, "## Existing data")).toContain("- **chosen** 3. new: ");
    });
  }
}

test("a verdict the inventory contradicts goes back to the agent once, naming what is missing", async () => {
  const ref = await atResearch();
  const claim = { ...SOURCE, chosen: "audseg_us", reason: "close enough", candidates: [{ id: "audseg_us", verdict: "reuse" }] };
  let p = await advance(t.f, ref, { runner: writes({ roles: [claim] }), maxSteps: 1 });
  expect(errorsOf(p)).toEqual([`audiences.json: source calls audseg_us ("US companies") "reuse", but its saved filter makes it "remix" (missing: ${NESTED}). Choose it knowing that and leave verdict out, or choose another`]);
  const { candidates: _, ...without } = claim;
  p = await advance(t.f, ref, { runner: writes({ roles: [without] }), maxSteps: 1 });
  expect(errorsOf(p)).toEqual([]);
});

const files = (ref: PlayRef) => ["audiences.json", "research.md"].map((n) => readFileSync(join(playDir(t.f, ref), n), "utf8")) as [string, string];
const crash: Runner = { name: "crash", runStage: async () => ({ ok: false, error: "claude exited 1" }) };
const nothing: Runner = { name: "writes-nothing", runStage: async () => ({ ok: true }) };

/** Research finished on SOURCE's `reuse`, and a person rejected Gate A back to it. */
async function rejected(): Promise<PlayRef> {
  const ref = await atResearch();
  await advance(t.f, ref, { runner: writes({ roles: [SOURCE] }), maxSteps: 1 });
  expect(await advance(t.f, ref, { runner: scripted })).toMatchObject({ stage: "gate_a", status: "gate" });
  decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "research", comment: "Only software companies" });
  return ref;
}

test("the agent runs on its own words: no engine rows, candidates or verdicts", async () => {
  const ref = await rejected();
  let seen: [string, string] | undefined;
  const p = await advance(t.f, ref, { runner: edits(() => void (seen = files(ref))), maxSteps: 1 });
  expect(JSON.parse(seen![0])).toEqual({ roles: [SOURCE] });
  expect(seen![1]).toBe(readFileSync(join(PACKAGE_ROOT, "fixtures/scripted/lookalikes/research/research.md"), "utf8"));
  expect(errorsOf(p)).toEqual([]);
});

test("after a rejection, an agent that edits only the target passes on that attempt", async () => {
  const ref = await rejected();
  const p = await advance(t.f, ref, { maxSteps: 1, runner: edits((dir) => {
    const file = JSON.parse(readFileSync(join(dir, "audiences.json"), "utf8"));
    file.roles[0].target = and(US, WON, field("industry", "Software"));
    writeFileSync(join(dir, "audiences.json"), JSON.stringify(file));
  }) });
  expect(errorsOf(p)).toEqual([]);
  expect(files(ref)[1]).toContain('- **chosen** 1. remix US wins (audseg_won) 40 (-1 vs expected) · missing: account_entity_field_values.field.industry equals a value kept on this machine');
});

test("when the client's saved filter changed, an agent that leaves audiences.json alone passes on that attempt", async () => {
  const ref = await rejected();
  const changed = { ...AUDIENCES, companies: AUDIENCES.companies.map((a) => (a.id === "audseg_won" ? { ...a, filter: and(WON, US, field("tier", "A")) } : a.id === "audseg_us" ? { ...a, filter: and(field("country", "Canada")) } : a)) };
  writeFileSync(join(clientDir(t.f, "acme"), "workspace.json"), JSON.stringify(wsFacts({ audiences: changed })));
  const p = await advance(t.f, ref, { runner: edits(() => {}), maxSteps: 1 });
  expect(errorsOf(p)).toEqual([]);
  expect(files(ref)[1]).toContain("- **chosen** 1. remix US wins (audseg_won) 40 (-1 vs expected) · extra: account_entity_field_values.field.tier");
  expect(count(files(ref)[1], "### Audience resolution:")).toBe(1);
});

test("a run that dies before or after its agent leaves files the next attempt finishes, never ones a later stage takes", async () => {
  const ref = await atResearch();
  // The agent finished, but the engine stopped before completing its files.
  const diesAfter: Runner = { name: "dies", runStage: async (ctx) => (await writes({ roles: [SOURCE] }).runStage(ctx), { ok: false, error: "killed" }) };
  expect(await advance(t.f, ref, { runner: diesAfter })).toMatchObject({ stage: "research", status: "blocked" });
  expect(AudienceResolutionSchema.safeParse(JSON.parse(files(ref)[0])).success).toBe(false); // no reader takes it as finished
  resetForRetry(t.f, ref);
  expect(await advance(t.f, ref, { runner: nothing, maxSteps: 1 })).toMatchObject({ stage: "spec", status: "ready" });
  const done = files(ref);
  // Research again, and the run dies with the engine's part taken back and the agent not yet started.
  await advance(t.f, ref, { runner: nothing });
  resetForRetry(t.f, ref, "research");
  const p = await advance(t.f, ref, { runner: crash });
  expect(p).toMatchObject({ stage: "research", status: "blocked" });
  expect(files(ref)[1]).not.toContain("### Audience resolution:");
  expect(AudienceResolutionSchema.safeParse(JSON.parse(files(ref)[0])).success).toBe(false);
  resetForRetry(t.f, ref);
  // What was owed is still owed: the engine's change to the files doesn't count as writing them.
  let next = await advance(t.f, ref, { runner: nothing, maxSteps: 1 });
  expect(errorsOf(next).join("\n")).toContain("research.md was not rewritten by this run");
  next = await advance(t.f, ref, { runner: edits(() => {}), maxSteps: 1 });
  expect(next).toMatchObject({ stage: "spec", status: "ready" });
  expect(files(ref)).toEqual(done);
});

test("files an older Greenware left: exact rows are taken back, others cost one retry that quotes them", async () => {
  // As an agent wrote them under 0.21.0: every candidate field, and the rows pasted into research.md.
  const ref = await rejected();
  const [json, md] = files(ref);
  writeFileSync(join(playDir(t.f, ref), "audiences.json"), JSON.stringify(JSON.parse(json)));
  let p = await advance(t.f, ref, { runner: edits(() => {}), maxSteps: 1 });
  expect(errorsOf(p)).toEqual([]);
  expect(files(ref)).toEqual([json, md]);

  t.cleanup();
  const other = await rejected();
  const file = join(playDir(t.f, other), "research.md");
  writeFileSync(file, readFileSync(file, "utf8").replace("- 2. remix US companies", "- 2. remix US  companies"));
  p = await advance(t.f, other, { runner: edits(() => {}), maxSteps: 1 });
  const heading = "### Audience resolution: source (companies)";
  const chosen = "- **chosen** 1. reuse US wins (audseg_won) 40 (-1 vs expected)";
  expect(errorsOf(p)).toEqual([`research.md has audience-resolution lines the engine didn't write: ${JSON.stringify(heading)}, ${JSON.stringify(chosen)}. Delete each one, with any rows under it: the engine adds its own when Research finishes`]);
  p = await advance(t.f, other, { maxSteps: 1, runner: edits((dir) => {
    const text = readFileSync(join(dir, "research.md"), "utf8");
    expect(count(text, heading)).toBe(1); // only the old one: the engine's fresh rows are out of the agent's way
    writeFileSync(join(dir, "research.md"), text.replace(`${heading}\n`, "").replace(`${chosen}\n`, ""));
  }) });
  expect(errorsOf(p)).toEqual([]);
  expect(p).toMatchObject({ stage: "spec", status: "ready" });
});
