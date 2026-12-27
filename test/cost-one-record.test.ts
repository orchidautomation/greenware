import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { showJson } from "../src/cli/views.ts";
import { clayx } from "../src/clay/clayx.ts";
import { BRIEF_ROLES, renderBrief } from "../src/core/briefs.ts";
import { checkClient } from "../src/core/check.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { gateCreditWarning } from "../src/core/checks.ts";
import { costFigureErrors } from "../src/core/cost-figures.ts";
import { costDrivers, creditEstimate, measuredCredits, measuredLine, spentCredits } from "../src/core/credits.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { loadApproval } from "../src/core/gates.ts";
import { approvedCosts, blockLines, gateBlock, inShort, liveCostLinesOf, liveCostsOf } from "../src/core/gate-block.ts";
import { listInbox } from "../src/core/inbox.ts";
import { createPlay, loadPlay, playDir, type PlayRef } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { runCost } from "../src/core/run-cost.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { detailLines, loadBoard } from "../src/tui/model.ts";
import { decideShown, type TempFactory, tempFactory } from "./helpers.ts";
import { addRuns, editTwin, signSnapshot } from "./twin-post-publish.ts";

// What a play costs is reckoned once (live-cost.ts, liveCosts), and every place that writes it takes it from there
// (ORCHID-784): here one play is taken past Gate B, and all that gw says of its cost is held against that record.

type Snap = Parameters<Parameters<typeof signSnapshot>[2]>[0];
let t: TempFactory;
let ref: PlayRef;
const scripted = new ScriptedRunner("lookalikes");
beforeAll(async () => {
  t = tempFactory();
  ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "one" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  decideShown(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" });
  let pointed = false;
  const runner: Runner = { name: "one", runStage: async (ctx: StageContext) => {
    const r = await scripted.runStage(ctx);
    if (ctx.stage !== "build" || pointed) return r;
    pointed = true;
    const wf = JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8")).workflowId as string;
    const call = (stage: "human" | "build", args: string[]) => clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage, play: ctx.play, mode: "twin" });
    const graph = call("human", ["workflows", "graph", "get", wf, "--mode", "full"]).json as { summary: { triggers: { id: string }[] } };
    call("build", ["workflows", "triggers", "update", graph.summary.triggers[0]!.id, "--input", JSON.stringify({ segmentId: "audseg_closedwon45d" })]);
    editTwin(t.f, (s) => void (s.workflows[wf]!.triggers[0]!.settings.scheduleConfig = { recurrenceType: "simple", value: { periodUnit: "weekly", startDate: "2026-11-01", timezone: "UTC" } }));
    return r;
  } };
  await advance(t.f, ref, { runner, maxSteps: 20 });
  // As Spec writes a limit a person set: one that the month is over, and one on a run.
  editContract((c) => c.assertions.push(...[["A8", "cost:15/run"], ["A9", "cost:1000/month"]].map(([id, statement]) => ({ id: id!, statement: statement!, kind: "deterministic", tool: "none", evidence: "a person set it" }))));
  atGateB = gateTexts();
  editContract((c) => void (c.assertions = c.assertions.filter((a) => !["A8", "A9"].includes(a.id))));
  // As an older gw left the draft: nobody looked inside the function it calls. Then the command the gate prints is run.
  signSnapshot(t.f, ref, (s) => void delete s.waterfallsInFunctions);
  older = costAtB();
  decideShown(t.f, ref, { gate: "B", decision: "rejected", to: "build", comment: AGAIN });
  await advance(t.f, ref, { runner, maxSteps: 20 });
  builtAgain = [`${play().stage} ${play().status}`, ...costAtB()];
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "No holdout", ackNoStandards: true });
  // An agent writes the briefs. Its first one gives the plan's guess as what a month costs.
  const guessed: Runner = { name: "one", runStage: async (ctx: StageContext) => {
    const r = await scripted.runStage(ctx);
    const brief = join(ctx.dir, "deliverables", "briefs", "decision-maker.md");
    if (ctx.stage === "document" && ctx.attempt === 1) writeFileSync(brief, readFileSync(brief, "utf8").replace(/## Cost\n[\s\S]*?(?=\n## )/, "## Cost\nAbout 14 to 16 credits a deal, and 1,300 credits a month.\n"));
    return r;
  } };
  await advance(t.f, ref, { runner: guessed, maxSteps: 10 });
  addRuns(t.f, JSON.parse(read("published.json")).workflowId, Array.from({ length: 40 }, () => ({ status: "completed" as const, credits: 700 })));
}, 120_000);
afterAll(() => t?.cleanup());

const play = () => loadPlay(t.f, ref);
/** The approval as a gw signed it that didn't keep what Gate B said of the cost. Returns what puts it back. */
function forgetCosts(): () => void {
  const path = join(playDir(t.f, ref), "approvals", "B.json");
  const was = readFileSync(path, "utf8");
  const { mac: _, costs, ...older } = JSON.parse(was);
  expect(costs).toBeDefined();
  writeSignedRecord(t.f, path, "approval", older);
  return () => writeFileSync(path, was);
}
const read = (file: string) => readFileSync(join(playDir(t.f, ref), file), "utf8");
function editContract(change: (c: { assertions: { id: string; statement: string; kind: string; tool: string; evidence: string }[] }) => void): void {
  const c = JSON.parse(read("contract.json"));
  change(c);
  writeFileSync(join(playDir(t.f, ref), "contract.json"), JSON.stringify(c));
}

const AGAIN = "build it again to look inside the functions it calls";
const costAtB = () => gateBlock(t.f, play(), "B").sections.find((s) => s.id === "cost")!.lines.map((l) => l.text);
let older: string[];
let builtAgain: string[];
/** What Gate B's screens say: its block with the details, the line beside the prompt, and the warning beside its status. */
let atGateB: [string, string][];
const gateTexts = (): [string, string][] => {
  const b = gateBlock(t.f, play(), "B");
  return [["Gate B", [...blockLines(b), ...b.details.flatMap((s) => s.lines)].map((l) => l.text).join("\n")], ["beside Gate B's prompt", inShort(b).costs.join("\n")], ["the warning", gateCreditWarning(t.f, ref, "B") ?? ""]];
};
/** What gw says of a published play's cost, one text for each place. */
function texts(): [string, string][] {
  const board = loadBoard(t.f);
  checkClient(t.f, "acme");
  return [
    ["the board's header", board.creditsPerRun!],
    ["the Cost tab", detailLines(t.f, play(), "Cost", 100).map((l) => l.text).join("\n")],
    ["credits: in gw show --details", `credits: ${runCost(creditEstimate(t.f, ref))}`],
    ...BRIEF_ROLES.map((role): [string, string] => [`the ${role} brief`, renderBrief(t.f, play(), role)]),
    ["the lines ops.md and the handoff write", liveCostLinesOf(t.f, play()).map((l) => l.text).join("\n")],
    ["gw check", listInbox(t.f).map((x) => x.title).join("\n")],
  ];
}

const plain = (n: number) => String(Math.round(n * 10) / 10);
/** Every figure of the one record, as it may be written. */
function figures(): Set<string> {
  const { record, pass, month } = liveCostsOf(t.f, play());
  const m = measuredCredits(t.f, ref)!;
  const spent = spentCredits(t.f, ref);
  const known = [m.total, m.data, m.action ?? 0, m.highest, spent.total, t.f.config.maxCreditsPerPlay, record!.low, record!.high];
  const priced = [pass, month].flatMap((x) => (x && "cost" in x ? [x.cost.low, x.cost.high] : [])).map(Math.round);
  return new Set([...known, ...priced].map(plain));
}
const NUM = "(\\d[\\d,]*(?:\\.\\d+)?)";
/** The numbers a text gives as credits: `14 to 16 credits`, `~14 cr/run`, `16 a record`, `14/run`. */
const priced = (text: string): string[] =>
  [new RegExp(`${NUM}(?: to ${NUM})? (?:data |action |metered )?credits?\\b`, "g"), new RegExp(`${NUM} (?:cr/run|a record|data|action)\\b`, "g"), new RegExp(`${NUM}/(?:run|month)\\b`, "g"), new RegExp(`${NUM} credits? a month`, "g")]
    .flatMap((re) => [...text.matchAll(re)].flatMap((x) => [x[1], x[2]].flatMap((n) => (n ? [n.replaceAll(",", "")] : []))));

test("no text gw writes about a play's cost has a figure that isn't in the one record", () => {
  const known = figures();
  expect([...known]).toEqual(expect.arrayContaining(["14", "16", "560", "640", "2433", "2781"]));
  // The person's own limits, and what the runs since publish did cost.
  const others: Record<string, string[]> = { "Gate B": ["15", "1000"], "the warning": ["15", "1000"], "gw check": ["28000"] };
  for (const [where, text] of [...atGateB, ...texts(), ["ops.md", read("ops.md")] as [string, string]]) {
    const own = text.split("\n").filter((l) => !/^Audit /.test(l.trim())).join("\n");
    expect([where, priced(own).filter((n) => !known.has(n) && !others[where]?.includes(n))]).toEqual([where, []]);
  }
  const of = Object.fromEntries([...atGateB, ...texts(), ["ops.md", read("ops.md")]]) as Record<string, string>;
  for (const where of ["Gate B", "beside Gate B's prompt", "the warning", "the decision-maker brief", "ops.md", "the lines ops.md and the handoff write"]) expect([where, of[where]]).toEqual([where, expect.stringMatching(/bout 2,433 to 2,781 credits/)]);
  expect(of["the decision-maker brief"]).not.toMatch(/1,?300/); // the plan's guess
  expect(of["the board's header"]).toBe("~14 cr/run, average of the tests");
  expect(of["gw check"]).toMatch(/^40 runs cost ~28000 credits, 44× what Gate B said: about 14 to 16 credits a run$/);
  const { measured, live } = showJson(t.f, play()).credits;
  expect([measured!.perRun, measured!.perMonth, live!.month]).toEqual([14, 2781, expect.objectContaining({ average: 2433.3, most: 2781, atLeast: [] })]);
});

test("a brief whose cost isn't in ops.md goes back to the agent with the figure and ops.md's own line, and the next one passes", () => {
  const tries = play().attempts.filter((a) => a.stage === "document");
  expect(tries.map((a) => a.outcome)).toEqual(["flawed", "success"]);
  expect(tries[0]!.errors).toEqual([expect.stringMatching(/^deliverables\/briefs\/decision-maker\.md: "About 14 to 16 credits a deal, and 1,300 credits a month" says 1,300 credits, and ops\.md has no such figure\. It has "A month, once it is on: about 2,433 to 2,781 credits/)]);
  expect(read("deliverables/briefs/decision-maker.md")).toContain("- A month, once it is on: about 2,433 to 2,781 credits");
  expect(play().status).toBe("done");
});

/** ops.md's cost lines as publish would write them now. */
const opsNow = () => `- Measured credits per run: ${measuredLine(t.f, ref)}\n- What it costs once live:\n${liveCostLinesOf(t.f, play()).map((l) => `  - ${l.text}\n`).join("")}`;
const refused = () => BRIEF_ROLES.flatMap((role) => costFigureErrors(role, renderBrief(t.f, play(), role), opsNow()));
test("the briefs gw writes itself pass the check an agent's are held to", () => {
  expect(costFigureErrors("x", renderBrief(t.f, play(), "decision-maker"), read("ops.md"))).toEqual([]);
  expect(refused()).toEqual([]);
});

test("with one thing unsure, every text of a month, a pass or a record says at least", () => {
  // A waterfall inside a function that the draft calls: Clay's estimate takes the average of its providers.
  const was = read("snapshot.json");
  const putBack = forgetCosts();
  signSnapshot(t.f, ref, (s) => void (s.waterfallsInFunctions = { holds: ["t_suppress"], unsure: [] }));
  try {
    for (const [where, text] of [...gateTexts(), ...texts()]) {
      for (const line of text.split("\n").filter((l) => /(?:2,433|2,781|560|640) (?:to|credits)|14 to 16/.test(l))) expect([where, line]).toEqual([where, expect.stringMatching(/at least (?:2,781|640|16) credits/i)]);
      expect([where, text]).toEqual([where, expect.not.stringMatching(/about (?:2,433|560|14 to)/i)]);
    }
    expect(liveCostLinesOf(t.f, play())[0]!.short).toBe("At least 16 credits a record. Clay's estimate of the whole draft, 16 a record, takes the average of a waterfall's providers, in the function t_suppress it calls, so a record can cost more");
    expect(refused()).toEqual([]);
    expect(showJson(t.f, play()).credits.measured).toMatchObject({ perMonth: 2781, perMonthAtLeast: true });
    expect(listInbox(t.f)[0]!.title).toContain("what its tests come to: at least 16 credits a run");
    // An older Build didn't look inside the functions, so that is said.
    signSnapshot(t.f, ref, (s) => void delete s.waterfallsInFunctions);
    expect(liveCostsOf(t.f, play()).record!.atLeast).toEqual([expect.stringContaining("it isn't known whether the function t_suppress it calls has one")]);
  } finally {
    putBack();
    writeFileSync(join(playDir(t.f, ref), "snapshot.json"), was);
  }
});

test("where only an older gw's Build makes the cost at least, Gate B says that building it again gives an exact figure, and it does", () => {
  const says = `An older gw built this draft and didn't look inside the function t_suppress. Building it again does, and tests it again: unless it has a waterfall, or Clay doesn't show it, what a record costs is then an exact figure: gw reject acme/one --gate B --to build --comment "${AGAIN}"`;
  expect(older).toContain(says);
  expect(older.join("\n")).toContain("at least 16");
  expect(builtAgain[0]).toBe("gate_b gate");
  expect(builtAgain.join("\n")).not.toMatch(/at least|An older gw/);
  expect(builtAgain.join("\n")).toContain("about 2,433 to 2,781 credits");
  // Not where another reason would leave it "at least" anyway, and not where Build did look.
  const was = read("snapshot.json");
  const shown = (change: (s: Snap) => void) => { signSnapshot(t.f, ref, change); try { return costAtB().filter((l) => l.startsWith("An older gw")); } finally { writeFileSync(join(playDir(t.f, ref), "snapshot.json"), was); } };
  expect(shown((s) => void delete s.waterfallsInFunctions)).toEqual([says]);
  expect(shown((s) => { delete s.waterfallsInFunctions; s.estimatedCredits!.hasFanOut = true; })).toEqual([]);
  expect(shown((s) => { delete s.waterfallsInFunctions; s.estimatedCredits!.data = null; })).toEqual([]);
  expect(shown((s) => void (s.waterfallsInFunctions = { holds: [], unsure: ["t_suppress"] }))).toEqual([]);
});

test("a month that isn't known is said so in the brief and in ops.md, with what to do, and gw check holds the runs against the plan's", () => {
  const was = read("snapshot.json");
  const putBack = forgetCosts();
  signSnapshot(t.f, ref, (s) => Object.values(s.triggerSettings!).forEach((x) => void delete x.segmentId));
  try {
    const why = "the draft doesn't say which audience it takes them from";
    const lines = liveCostLinesOf(t.f, play());
    expect(lines.map((l) => l.text)).toEqual([expect.stringContaining("One record: about 14 to 16 credits"), `One scheduled pass: not known, because ${why}. Open its trigger in Clay to see which audience it runs on and how many records that holds. One pass costs that many times what one record does`, expect.stringMatching(/^A month, once it is on: (?:not known|can't be told), because /)]);
    const brief = renderBrief(t.f, play(), "decision-maker");
    expect(brief).toContain(`What one scheduled pass costs isn't known, because ${why}.`);
    expect(brief).toContain("What a month costs isn't known, because ");
    expect(brief).not.toMatch(/credits a month/);
    expect(refused()).toEqual([]);
  } finally {
    putBack();
    writeFileSync(join(playDir(t.f, ref), "snapshot.json"), was);
  }
});

/** The audience holds more people than when Gate B was approved, as Document counts it again. */
function counted(now: number): () => void {
  const path = join(playDir(t.f, ref), "audience-live.json");
  const was = readFileSync(path, "utf8");
  const x = JSON.parse(was);
  writeFileSync(path, JSON.stringify({ ...x, at: "gate_b", audiences: x.audiences.map((a: object) => ({ ...a, count: now })) }));
  return () => writeFileSync(path, was);
}

test("what Gate B said stays what it said when its audience is counted again, and an approval without it is said to be worked out now", () => {
  const month = () => (liveCostsOf(t.f, play()).month as { cost: { low: number; high: number } }).cost;
  const spend = () => { checkClient(t.f, "acme"); return listInbox(t.f).find((x) => x.kind === "spend")!.title; };
  const said = [month(), liveCostLinesOf(t.f, play()), renderBrief(t.f, play(), "decision-maker")];
  expect([Math.round(month().low), Math.round(month().high)]).toEqual([2433, 2781]);
  expect(loadApproval(t.f, ref, "B")!.costs).toEqual(approvedCosts(t.f, play())!);
  const undo = counted(400);
  try {
    expect([month(), liveCostLinesOf(t.f, play()), renderBrief(t.f, play(), "decision-maker")]).toEqual(said);
    // ops.md was written at publish, and says the same.
    for (const l of liveCostLinesOf(t.f, play())) expect(read("ops.md")).toContain(`  - ${l.text}\n`);
    expect(spend()).toEndWith("what Gate B said: about 14 to 16 credits a run");
    const putBack = forgetCosts();
    try {
      expect(approvedCosts(t.f, play())).toBeNull();
      expect(Math.round(month().high)).toBe(27810);
      expect(spend()).toEndWith("what its tests come to: about 14 to 16 credits a run");
      expect(spend()).not.toContain("Gate B");
    } finally {
      putBack();
    }
  } finally {
    undo();
    checkClient(t.f, "acme");
  }
});

test("the plan's words on cost keep what drives it, and lose its prices once a run was measured", () => {
  const plan = "## Cost estimate\n\nEstimate: 40 credits/run; 1300 credits/month\n\n- Volume: 33 runs/month\n- Find contacts: once per qualified account, ~2 credits each\n- Most of it is the contact lookup\n- so ~1,300/month\n\n## Risks\nnone";
  expect(costDrivers(plan, false)).toContain("1300 credits/month");
  expect(costDrivers(plan, true)).toBe("- Volume: 33 runs/month\n- Most of it is the contact lookup");
});
