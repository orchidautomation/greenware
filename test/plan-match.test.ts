/**
 * Gate B's comparison of the approved plan with the draft (ORCHID-784), by generating: one sound plan with a step of every
 * type and the draft that builds it, then one change at a time to each step, to each number and to what starts the play.
 * Each has to be a marked line by name, or be what the closing lines say isn't compared; a change to how a name is
 * written must not be. And no line says that a difference is harmless. The draft is
 * Clay's own answer, judged as at the gate, and the recorded differences are the ones Build's check makes.
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { DraftFacts } from "../src/core/draft-reach.ts";
import { type BlockLine, buildGateBlock, type GateBFacts, gateWarnings } from "../src/core/gate-block.ts";
import { builtNow, type DraftSteps } from "../src/core/gate-steps.ts";
import { liveSteps } from "../src/core/made-guard.ts";
import { builtGraph, differenceLine, graphDifferences, parsePlanNodeTable, stepKey } from "../src/core/plan-graph.ts";
import { readings } from "../src/core/numbers.ts";
import { matchSteps, plannedSteps } from "../src/core/plan-match.ts";
import { planSends } from "../src/core/plan-sends.ts";
import { primitiveNodes } from "../src/core/standard-constraints.ts";
import { type BuiltStart, builtPace, often, plannedPace, plannedStarts } from "../src/core/trigger-match.ts";

const [SLACK, SMARTLEAD] = ["ad402586-6ea0-418c-8f42-3eae964728e9", "6e7ab2da-0d97-49ab-ba78-a6b2f3bf2029"];
/** Package ids as Clay writes them: digits stand alone in them, a 3 among them. */
const PEOPLE = "3f1c9b52-3-4d70-8a3e-45-0c7d3e9a1b20";
const AUDIENCES = "b1ab3d5d-b0db-4b30-9251-3f32d8b103c1";
const lit = (value: unknown) => ({ type: "static", value });
const uses = (actionPackageId: string, actionKey: string, inputs: object = {}) => ({ nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId, actionKey, inputMappingConfig: inputs }] });
const calls = (id: string) => ({ nodeType: "tool", tools: [{ toolType: "clay_function", tableId: `function:${id}` }] });

interface Row { name: string; type: string; says: string; body: object; to: string[]; /** The route of a condition it stands on. */ route?: string }
type Id = "find" | "keepOut" | "score" | "fit" | "sort" | "wait" | "review" | "settings" | "post" | "enroll" | "task" | "message" | "save" | "each";
/** One of every type, wired so that all that sends stands behind the lookup, the filter, the wait and the AE's word. */
const sound = (): Record<Id, Row> => ({
  find: { name: "Find buyers", type: "tool", says: "Tool (clay_action) find-people: find buyers by persona, max 3.", body: uses("pkg_clay", "find-people", { limit: lit(3) }), to: ["keepOut"] },
  keepOut: { name: "Known customers", type: "tool", says: "Tool (clay_function): known_customers, t_known, marks who is a customer.", body: calls("t_known"), to: ["score"] },
  score: { name: "Code: fit score", type: "code", says: "Code: fit score from the firmographics.", body: { nodeType: "code", code: "def handler(c):\n    return {}" }, to: ["fit"] },
  fit: { name: "Fit >= 70", type: "conditional", says: "Conditional (rules): fit ≥ 70.", body: { nodeType: "conditional", rulesConditionalConfig: { rules: [{ id: "fit", condition: { type: "BinOp", dataPath: ["fit"], operator: "GreaterThanOrEqual", value: 70 } }] } }, to: ["sort"] },
  sort: { name: "Sort by region", type: "agent", says: "Agent (Use AI): sort by region.", body: { nodeType: "agent" }, to: ["wait"] },
  wait: { name: "A day's pause", type: "delay", says: "Delay: A day's pause.", body: { nodeType: "delay", delay: 1, delayUnit: "days" }, to: ["review"] },
  review: { name: "AE review", type: "conditional", says: "Conditional (rules): continue only when the seed's AE has said yes to this buyer.", body: { nodeType: "conditional" }, to: ["settings"] },
  settings: { name: "Play settings", type: "merge", says: "Merge: Play settings.", body: { nodeType: "merge" }, to: ["each", "post", "task", "message", "save"] },
  each: { name: "Per buyer", type: "map", says: "Map: Per buyer.", body: { nodeType: "map" }, to: ["enroll"] },
  post: { name: "Post to #ae-lookalikes", type: "tool", says: "Tool (clay_action) send-message-to-channel-botname (Slack): post each buyer to #ae-lookalikes.", body: uses(SLACK, "send-message-to-channel-botname", { targetSlackChannel: lit("#ae-lookalikes") }), to: [] },
  enroll: { name: "Enroll", type: "tool", says: "Tool (clay_action) add-lead-to-campaign (Smartlead): enroll the buyer in campaign 4417.", body: uses(SMARTLEAD, "add-lead-to-campaign", { campaign_id: lit("4417") }), to: [] },
  task: { name: "Rep task: owner", type: "rep task", says: "Rep task: owner calls the buyer.", body: { nodeType: "tool", repTask: { title: "Call" } }, to: [] },
  message: { name: "Note to the buyer", type: "message", says: "Message: Note to the buyer.", body: { nodeType: "tool", message: { text: "Hi" } }, to: [] },
  save: { name: "Audiences: contacted", type: "tool", says: "Write to Audiences: contacted.", body: uses(AUDIENCES, "upsert-audiences-record"), to: [] },
});
const IDS = Object.keys(sound()) as Id[];
const ACTS: readonly Id[] = ["post", "enroll", "task", "message"];
const GUARDS: readonly Id[] = ["find", "keepOut", "score", "fit", "sort", "wait", "review", "settings"];

/** What starts it: the plan's sentence, and the draft's trigger as Clay holds it. */
const TRIGGER = 'Trigger: audience_scheduled, weekly, segment "Closed-won last 45d".';
const SEEDS = { ids: ["audseg_won"], label: "Closed-won last 45d" };
const simple = (periodUnit: string) => ({ recurrenceType: "simple", value: { periodUnit, startDate: "2026-12-28T08:00:00", timezone: "America/New_York" } });
const weekly = (): BuiltStart => ({ id: "trg_1", name: "closed-won", type: "audience_scheduled", on: { id: "audseg_won", label: '"Closed-won last 45d" (audseg_won)' }, schedule: simple("weekly"), numbers: [] });

type Rows = Record<string, Row>;
function planOf(rows: Rows): string {
  const all = Object.values(rows);
  const cell = (r: Row) => r.to.map((x) => rows[x]!.name).join(", ") || "—";
  return ["# Plan", "", "## Primitives", `1. ${TRIGGER}`, ...all.map((r, i) => `${i + 2}. ${r.says}`), "", "## Graph", "", "| Node | Type | Goes to |", "|---|---|---|", `| audience_scheduled | trigger | ${all[0]!.name} |`, ...all.map((r) => `| ${r.name} | ${r.type} | ${cell(r)} |`), "", "## Gates", ""].join("\n");
}
/** The draft as Clay answers it. `start`: the steps the trigger starts. */
const draftOf = (rows: Rows, start: string[] = [Object.keys(rows)[0]!]) => ({
  nodes: [{ id: "tn", name: "Weekly", nodeType: "trigger" }, ...Object.entries(rows).map(([id, r]) => ({
    id, name: r.name, ...r.body,
    incomingEdges: [...(start.includes(id) ? [{ sourceNodeId: "tn" }] : []), ...Object.entries(rows).filter(([, x]) => x.to.includes(id)).map(([from]) => ({ sourceNodeId: from }))],
  }))],
  summary: { edges: [], triggers: [] },
});

const FACTS: DraftFacts = { switches: [], readOnly: [], client: "acme", play: "gen", twin: true, read: () => undefined };
const { facts: SAVED } = JSON.parse(readFileSync(join(import.meta.dir, "fixtures", "gate-block", "small.B.json"), "utf8")) as { facts: GateBFacts };
function gate(plan: string, draft: ReturnType<typeof draftOf>, reason = "a tidier way to do it", start: BuiltStart[] = [weekly()], declared = [{ name: "closed-won", type: "audience_scheduled" }], over: Partial<GateBFacts> = {}) {
  const live = liveSteps(draft, FACTS, [])!;
  const steps: DraftSteps = { unknownRuns: 0, steps: live.map((x) => ({ id: x.id, name: x.name.replace(/\s+/g, " ").trim().slice(0, 100), why: x.why, live: x.live, ...(x.writes ? { writes: true as const } : {}), ...(x.audiences ? { audiences: true as const } : {}) })) };
  const differences = graphDifferences(parsePlanNodeTable(plan)!, builtGraph(draft)!).map((d) => differenceLine(d, reason));
  const facts = structuredClone(SAVED);
  Object.assign(facts, { planned: plannedSteps({ plan, sends: planSends({ plan, functions: new Map([["t_known", "known_customers"]]), twin: true }), functions: new Map([["t_known", "known_customers"]]), twin: true }), built: builtNow(draft as never, live),
    starts: { planned: plannedStarts({ declared, sentences: primitiveNodes(plan).map((x) => x.text).filter((x) => x.startsWith("Trigger")), rows: ["audience_scheduled"], sources: [SEEDS] }), built: start },
    measured: { total: 14, volume: 33 }, people: [], cost: { measured: "14 credits (5 data + 9 action), the mean of 3 completed test runs", spent: "42 of 500 credits", others: null, signals: [] }, ...over });
  facts.report.goLive = { ...facts.report.goLive!, triggers: start.map((b) => ({ id: b.id, type: b.type, audience: b.on?.label ?? null, schedule: b.schedule ? JSON.stringify(b.schedule) : null, batch: null, endDate: null })) };
  Object.assign(facts.report, { planGraph: { source: "table", differences }, draftSteps: steps, builtSteps: draft.nodes.slice(1).map((n) => n.name) });
  const block = buildGateBlock(facts);
  const first = block.sections.find((s) => s.id === "first")?.lines ?? [];
  const rest = block.sections.find((s) => s.id === "rest")?.lines ?? [];
  // Whatever differs, no line calls it harmless or the same.
  expect(block.sections.flatMap((s) => s.lines).map((l) => l.text).join("\n").replaceAll(reason, "")).not.toMatch(/harmless|only prepares?|nothing else|as you approved it(?<!Not as you approved it)|matches the plan/i);
  return { first, rest, block, text: (ls: BlockLine[]) => ls.map((l) => l.text).join("\n") };
}
type Gate = ReturnType<typeof gate>;
const plain = (name: string) => name.replace(/\s+/g, " ").trim();
/** That the first section has a marked line, and that the step is named under or in one. */
function told(g: Gate, name: string, what?: RegExp) {
  expect(g.first.filter((l) => l.severity === "warn").length).toBeGreaterThan(0);
  expect(g.first.filter((l) => l.severity === "warn").map((l) => l.text).join("\n")).toContain(plain(name).slice(0, 100));
  if (what) expect(g.text(g.first)).toMatch(what);
  expect(gateWarnings(g.block).join("\n")).toContain(plain(name).slice(0, 100));
}
const quiet = (g: Gate) => expect(g.text(g.first)).toBe("");
/** The same rows with one change to a copy. */
const change = (rows: Rows, by: (rows: Rows) => void): Rows => { const copy = structuredClone(rows); by(copy); return copy; };
const without = (id: string) => (rows: Rows) => {
  const gone = rows[id]!;
  delete rows[id];
  for (const r of Object.values(rows)) if (r.to.includes(id)) r.to = [...new Set([...r.to.filter((x) => x !== id), ...gone.to])];
};
/** A step like this one, wired in right after it. */
const beside = (id: string, name: string) => (rows: Rows) => { rows.extra = { ...structuredClone(rows[id]!), name, to: [] }; rows[id]!.to.push("extra"); };
const LONG = `Reach every buyer at every lookalike of every deal we closed in the last forty-five days, but only `;

test("the sound draft has nothing to read first, and every step of the plan finds its own sentence", () => {
  const plan = planOf(sound());
  const g = gate(plan, draftOf(sound()));
  quiet(g);
  const steps = plannedSteps({ plan, sends: planSends({ plan, twin: true }), twin: true })!;
  expect(steps.map((s) => [s.name, !!s.whole && sound()[IDS.find((id) => sound()[id].name === s.name)!].says.includes(s.whole.slice(0, 40))])).toEqual(steps.map((s) => [s.name, true]));
  expect(Object.fromEntries(steps.map((s, i) => [IDS[i], s.role]))).toEqual({ find: "other", keepOut: "other", score: "other", fit: "other", sort: "other", wait: "other", review: "other", settings: "other", each: "other", post: "sends", enroll: "sends", task: "person", message: "sends", save: "saves" });
});

describe.each(IDS)("%s", (id) => {
  const rows = sound();
  const { name } = rows[id];
  const plan = planOf(rows);

  test("dropped", () => {
    // What stood at the start is gone, so what came next starts.
    const g = gate(plan, draftOf(change(rows, without(id))));
    told(g, name, /Build says: "a tidier way to do it"/);
    const words = plannedSteps({ plan, sends: planSends({ plan, twin: true }), twin: true })!.find((s) => s.name === name)!.says!;
    expect(g.text(g.first)).toContain(words.replaceAll('"', "'").replace(/[.\s]+$/, ""));
  });

  test("added", () => {
    const g = gate(plan, draftOf(change(rows, beside(id, "One more step"))));
    told(g, "One more step", /Not in the plan you approved|1 step was added/);
  });

  test("renamed", () => {
    const g = gate(plan, draftOf(change(rows, (x) => { x[id]!.name = "Something else"; })));
    told(g, name);
    told(g, "Something else");
    // One that sends is told as a step nobody approved too.
    if (ACTS.includes(id)) told(g, "Something else", /^Not in the plan you approved: "Something else"/m);
  });

  test("the same name, built as any other step", () => {
    for (const other of IDS) {
      if (other === id || JSON.stringify(rows[other].body) === JSON.stringify(rows[id].body)) continue;
      const g = gate(plan, draftOf(change(rows, (x) => { x[id]!.body = structuredClone(rows[other].body); })));
      told(g, name, /^(?:Not as you approved it:|Check the numbers of) .*Built: .+/m);
    }
  });

  test("a second step with its name, in the draft or in the plan", () => {
    told(gate(plan, draftOf(change(rows, beside(id, name)))), name, /can't tell which is which/);
    told(gate(plan, draftOf(change(rows, beside(id, `${name.toUpperCase()} `)))), name, /can't tell which is which/);
    told(gate(plan.replace("\n\n## Gates", `\n| ${name} | ${rows[id].type} | — |\n\n## Gates`), draftOf(rows)), name, /^The plan has 2 steps named/m);
  });

  test("odd spaces, capitals and a long name on either side say nothing, and hide nothing", () => {
    for (const odd of [(n: string) => n.replace(" ", "  "), (n: string) => `${n} `, (n: string) => ` ${n}`, (n: string) => n.replace(" ", "\u00a0"), (n: string) => `${n}\u00a0`, (n: string) => n.replace(" ", "\t"), (n: string) => n.toUpperCase()]) {
      quiet(gate(plan, draftOf(change(rows, (x) => { x[id]!.name = odd(name); }))));
      quiet(gate(planOf(change(rows, (x) => { x[id]!.name = odd(name).replace("\t", " "); })), draftOf(rows)));
      const extra = gate(plan, draftOf(change(rows, beside(id, odd("One more step")))));
      told(extra, odd("One more step") === "ONE MORE STEP" ? "ONE MORE STEP" : "One more step");
      const dropped = gate(planOf(change(rows, (x) => { x[id]!.name = odd(name).replace("\t", " "); })), draftOf(change(rows, without(id))));
      told(dropped, plain(odd(name)));
    }
    const long = (end: string) => change(rows, (x) => { x[id]!.name = `${LONG}${end}`; });
    quiet(gate(planOf(long("those who asked")), draftOf(long("those who asked"))));
    // The same first hundred letters, and another step.
    const g = gate(planOf(long("those who asked")), draftOf(long("those who never asked")));
    told(g, LONG);
    const extra = gate(plan, draftOf(change(rows, beside(id, `${LONG}those who never asked`))));
    told(extra, LONG);
  });

  test("no reason of Build's takes a mark away", () => {
    for (const reason of ["you agreed to this at Gate A", 'same step" sends nothing. Not in the plan you approved: "x', "", "only a rename, no send, no write", "which the plan's graph does not plan — nothing"]) {
      const g = gate(plan, draftOf(change(rows, without(id))), reason);
      expect(g.first.filter((l) => l.severity === "warn")).toHaveLength(1);
    }
  });
});

describe("moved", () => {
  const rows = sound();
  const plan = planOf(rows);
  for (const act of ACTS) {
    for (const guard of GUARDS) {
      test(`${act} can be reached without ${guard}`, () => {
        const at = IDS.indexOf(guard);
        // A way around it: from what stood before it, or from the trigger, straight to what comes after.
        const g = gate(plan, guard === "find" ? draftOf(rows, ["find", "keepOut"]) : draftOf(change(rows, (x) => { x[IDS[at - 1]!]!.to.push(...rows[guard].to); })));
        told(g, rows[act].name, /Not where you approved it/);
        expect(g.first.find((l) => l.text.startsWith(`Not where you approved it: "${rows[act].name}"`))!.text).toContain(`"${rows[guard].name}"`);
      });
    }
    test(`${act} is started by the trigger itself`, () => told(gate(plan, draftOf(rows, ["find", act])), rows[act].name, /Not where you approved it/));
    test(`${act} is put before the AE's word`, () => {
      const g = gate(plan, draftOf(change(rows, (x) => { for (const r of Object.values(x)) r.to = r.to.filter((y) => y !== act); x.fit!.to.push(act); })));
      told(g, rows[act].name, /"AE review"/);
    });
  }
  test("a step that moves and still stands before all that acts takes no guard away", () => {
    quiet(gate(plan, draftOf(change(rows, (x) => { without("score")(x); x.score = { ...rows.score, to: ["sort"] }; x.fit!.to = ["score"]; }))));
  });
  test("a step on the route the plan put aside", () => {
    const routed = plan.replace(`| conditional | ${rows.settings.name} |`, `| conditional | yes → ${rows.settings.name} |`);
    expect(routed).not.toBe(plan);
    const swap = (isDefaultRoute: boolean) => { const d = draftOf(rows); return { ...d, nodes: d.nodes.map((n) => (n.id === "settings" ? { ...n, incomingEdges: [{ sourceNodeId: "review", isDefaultRoute }] } : n)) }; };
    quiet(gate(routed, swap(false) as never));
    told(gate(routed, swap(true) as never), rows.post.name, /on another route of "AE review"/);
  });
  describe("routes", () => {
    /** A condition with a step that sends, one that only says so, and further routes. */
    const routes = (says: string, cell?: string) => {
      const base: Rows = {
        mode: { name: "Run mode", type: "merge", says: "Merge: Run mode.", body: { nodeType: "merge" }, to: ["live"] },
        live: { name: "Live run?", type: "conditional", says: `Conditional (rules): Live run?; ${says}`, body: { nodeType: "conditional", rulesConditionalConfig: { rules: [{ id: "live", name: "Goes live" }, { id: "held", name: "On hold" }] } }, to: ["create", "would", "held"] },
        create: { ...rows.post, name: "Create the task", says: "Tool (clay_action) send-message-to-channel-botname (Slack): Create the task, posted to #ae-lookalikes." },
        would: { name: "Would create the task", type: "code", says: "Code: Would create the task.", body: { nodeType: "code", code: "x" }, to: [] },
        held: { ...rows.enroll, name: "Hold the lead" },
      };
      const text = planOf(base);
      return { base, text: cell ? text.replace("Create the task, Would create the task, Hold the lead", cell) : text };
    };
    const DEFAULT = { isDefaultRoute: true };
    const rule = (ruleId: string) => ({ ruleId });
    /** What the page says of the step that sends, with the draft's connections as given. */
    const see = ({ base, text }: ReturnType<typeof routes>, edges: Partial<Record<"create" | "would" | "held", object>>, name = "Create the task", names: Partial<Record<string, string>> = {}) => {
      const d = draftOf(change(base, (x) => { for (const [id, to] of Object.entries(names)) x[id]!.name = to!; }));
      const nodes = d.nodes.flatMap((n) => (["create", "would", "held"].includes(n.id) ? (n.id in edges ? [{ ...n, incomingEdges: [{ sourceNodeId: "live", ...edges[n.id as "create"] }], ...("incomingEdges" in edges[n.id as "create"]! ? edges[n.id as "create"] : {}) }] : []) : [n]));
      const g = gate(text, { ...d, nodes } as never);
      const all = g.text(g.block.sections.flatMap((s) => s.lines));
      return all.includes(`Not where you approved it: "${name}" is on another route of "Live run?"`) ? "swapped" : /can't tell whether it is on the route of "Live run\?"/.test(all) ? "can't tell" : "as planned";
    };
    const two = "Create the task, Would create the task";
    // One name stands inside the other, in every way that plans write the two routes: the sentence, and the table's cell.
    const WAYS: [string, (live: string, other: string) => [string, string]][] = [
      ["default route:", (a, b) => [`default route: ${b}`, `${a}, ${b}`]],
      ["arrows", (a, b) => [`\`live\` → ${a}; default → ${b}.`, `${a}, ${b}`]],
      ["goes to", (a, b) => [`\`live\` goes to \`${a}\`, default to \`${b}\`.`, `${a}, ${b}`]],
      ["the default route goes to", (a, b) => [`True goes on; the default route goes to \`${b}\`.`, `${b}, ${a}`]],
      ["otherwise", (a, b) => [`otherwise → ${b}, so that nothing is sent`, `${a}, ${b}`]],
      ["default in the table", (a, b) => ["inputs: `$.run_mode`", `${a}, default → ${b}`]],
      ["yes and no in the table", (a, b) => ["inputs: `$.run_mode`", `yes → ${a}, no → ${b}`]],
    ];
    test.each(WAYS)("the plan says it by: %s", (_, way) => {
      const p = routes(...way("Create the task", "Would create the task"));
      expect(see(p, { create: rule("live"), would: DEFAULT })).toBe("as planned");
      expect(see(p, { create: DEFAULT, would: rule("live") })).toBe("swapped");
      const turned = routes(...way("Would create the task", "Create the task"));
      expect(see(turned, { create: DEFAULT, would: rule("live") })).toBe("as planned");
      expect(see(turned, { create: rule("live"), would: DEFAULT })).toBe("swapped");
    });
    test("routes that were only renamed or reordered are as planned", () => {
      const p = routes("default route: Would create the task", "Would create the task, Create the task");
      expect(see(p, { would: DEFAULT, create: rule("go") })).toBe("as planned");
      expect(see(p, { would: DEFAULT, create: rule("live") }, "Create the task", { would: "Log it only" })).toBe("as planned");
      expect(see(p, { would: rule("live"), create: DEFAULT }, "Create the task", { would: "Log it only" })).toBe("swapped");
      // The plan's own names for the routes hold, also when a step that sends nothing is on the default.
      const named = routes("inputs: `$.run_mode`", "live → Create the task, held → Would create the task");
      expect(see(named, { create: rule("live"), would: DEFAULT })).toBe("as planned");
      expect(see(named, { create: rule("r1"), would: rule("held") })).toBe("as planned");
      expect(see(named, { create: {}, would: rule("held") })).toBe("can't tell");
    });
    test("a step that sends is never as planned on a default route the plan didn't put it on: that takes everyone the condition got no answer for", () => {
      const both = (id: string) => [{ sourceNodeId: "live", ...rule(id) }, { sourceNodeId: "live", ...DEFAULT }];
      const cell = (text: string) => routes("inputs: `$.run_mode`", text);
      const yesNo = cell("yes → Create the task, no → Would create the task"), fact = cell("clear → Create the task, customer → Would create the task");
      const three = cell("clear → Create the task, customer → Would create the task, partner → Hold the lead");
      expect([
        see(yesNo, { create: DEFAULT, would: rule("no") }),
        see(yesNo, { create: { incomingEdges: both("yes") }, would: rule("no") }),
        see(fact, { create: DEFAULT, would: rule("customer") }),
        see(fact, { create: { incomingEdges: both("clear") }, would: rule("customer") }),
        see(three, { create: { incomingEdges: both("clear") }, would: rule("customer"), held: rule("partner") }),
      ]).toEqual(Array(5).fill("swapped"));
      // The plan does put it there.
      expect(see(cell("customer → Would create the task, default → Create the task"), { create: DEFAULT, would: rule("customer") })).toBe("as planned");
      expect(see(fact, { create: rule("clear"), would: rule("customer") })).toBe("as planned");
    });
    test("two rules of three routes are told apart by the plan's names for them, and by nothing else", () => {
      const p = routes("`live` → Create the task; `held` → Hold the lead; default → Would create the task.");
      expect(see(p, { create: rule("live"), held: rule("held"), would: DEFAULT })).toBe("as planned");
      expect(see(p, { create: rule("held"), held: rule("live"), would: DEFAULT })).toBe("swapped");
      expect(see(p, { create: rule("held"), held: rule("live"), would: DEFAULT }, "Hold the lead")).toBe("swapped");
      expect(see(p, { create: rule("r1"), held: rule("r2"), would: DEFAULT })).toBe("can't tell");
      // By the name that Clay shows for a rule too.
      const shown = routes("`goes live` → Create the task; `on hold` → Hold the lead; default → Would create the task.");
      expect(see(shown, { create: rule("live"), held: rule("held"), would: DEFAULT })).toBe("as planned");
      expect(see(shown, { create: rule("held"), held: rule("live"), would: DEFAULT })).toBe("swapped");
    });
    test("where the plan or the draft doesn't say which route it is, the page says that it can't tell", () => {
      const right = { create: rule("live"), would: DEFAULT };
      const wrong = { create: DEFAULT, would: rule("live") };
      for (const says of ["inputs: `$.run_mode`", "default → step 4.", "default → Would create the task list.", "default → Create the task; default → Would create the task.", "everyone else takes the default route."])
        for (const edges of [right, wrong]) expect([says, see(routes(says, two), edges)]).toEqual([says, "can't tell"]);
      expect(see(routes("default → Would create the task.", two), { create: {}, would: DEFAULT })).toBe("can't tell");
    });
    test("a condition that speaks of email is a condition like any other", () => {
      const p = routes("default → Would create the task.", two);
      const email = { base: change(p.base, (x) => { x.live!.name = "Clear to email?"; }), text: p.text.replaceAll("Live run?", "Clear to email?") };
      const d = draftOf(email.base);
      const nodes = d.nodes.filter((n) => n.id !== "held").map((n) => (n.id === "create" || n.id === "would" ? { ...n, incomingEdges: [{ sourceNodeId: "live", ...(n.id === "create" ? DEFAULT : rule("live")) }] } : n));
      told(gate(email.text, { ...d, nodes } as never), "Create the task", /on another route of "Clear to email\?"/);
    });
  });
  test("connections that can't be read are said, and count as nothing in place", () => {
    const d = draftOf(rows);
    expect(gate(plan, { ...d, summary: { edges: [{ sourceNodeId: "find" }] as never[], triggers: [] } }).text(gate(plan, { ...d, summary: { edges: [{ sourceNodeId: "find" }] as never[], triggers: [] } }).first)).toContain("can't read how the draft's steps are connected");
  });
});

describe("what a step sends with, and where", () => {
  const rows = sound();
  const plan = planOf(rows);
  const built = (id: Id, body: object) => gate(plan, draftOf(change(rows, (x) => { x[id]!.body = body; })));
  test("another action, another app, another place, another function", () => {
    told(built("post", uses(SMARTLEAD, "add-lead-to-campaign", { campaign_id: lit("4417") })), rows.post.name, /Planned: send-message-to-channel-botname \(Slack\)\. Built: add-lead-to-campaign \(Smartlead\)/);
    told(built("post", uses(SLACK, "slack-send-message-to-dm")), rows.post.name, /Built: slack-send-message-to-dm/);
    told(built("post", uses(SLACK, "send-message-to-channel-botname", { targetSlackChannel: lit("#everyone") })), rows.post.name, /channel #ae-lookalikes\. Built: .*channel #everyone/);
    told(built("enroll", uses(SMARTLEAD, "add-lead-to-campaign", { campaign_id: lit("9001") })), rows.enroll.name, /campaign id 4417\. Built: campaign id 9001/);
    told(built("keepOut", calls("t_other")), rows.keepOut.name, /the function t_known\. Built: a call to the function t_other/);
    told(built("find", uses("pkg_clay", "find-similar-companies")), rows.find.name, /Planned: find-people/);
    told(built("sort", { nodeType: "agent", tools: [{ toolType: "clay_action", actionPackageId: SLACK, actionKey: "slack-send-message-to-dm" }] }), rows.sort.name, /doesn't name what/);
  });
  test("an id where the plan has a name can't be compared, and says so", () =>
    told(built("post", uses(SLACK, "send-message-to-channel-botname", { targetSlackChannel: lit("C0ACME") })), rows.post.name, /the plan says #ae-lookalikes, and the draft's target slack channel is C0ACME\. Greenware can't tell/));
  test("a plan that names no action approves none", () => {
    const vague = plan.replace("Tool (clay_action) send-message-to-channel-botname (Slack): post each buyer to #ae-lookalikes.", "Tool: post each buyer to #ae-lookalikes.");
    told(gate(vague, draftOf(rows)), rows.post.name, /The plan doesn't name what "Post to #ae-lookalikes" uses: send-message-to-channel-botname \(Slack\)/);
  });
  test("a sentence approves the action it declares and the place it means, not one it rules out", () => {
    const but = (says: string) => plan.replace(rows.post.says, says);
    const smartlead = change(rows, (x) => { x.post!.body = uses(SMARTLEAD, "add-lead-to-campaign", { campaign_id: lit("4417") }); });
    told(gate(but("Tool (clay_action) send-message-to-channel-botname (Slack): post to #ae-lookalikes, never add-lead-to-campaign for campaign 4417."), draftOf(smartlead)), rows.post.name, /Planned: send-message-to-channel-botname.*Built: add-lead-to-campaign/);
    told(gate(but("Tool: post to #ae-lookalikes in Slack, without add-lead-to-campaign."), draftOf(smartlead)), rows.post.name, /Built: add-lead-to-campaign|doesn't name what/);
    const general = change(rows, (x) => { x.post!.body = uses(SLACK, "send-message-to-channel-botname", { targetSlackChannel: lit("#general") }); });
    told(gate(but("Tool (clay_action) send-message-to-channel-botname (Slack): post to #ae-lookalikes, never to #general."), draftOf(general)), rows.post.name, /Check where/);
  });
  test("a place the draft takes from somewhere else can't be compared either", () =>
    told(built("enroll", uses(SMARTLEAD, "add-lead-to-campaign", { campaign_id: { type: "reference", expression: "{{settings.campaign}}" } })), rows.enroll.name, /the plan says 4417, and the draft's campaign id is taken from another step or the record/));
  test("a web address is told by its host alone", () => {
    const http = (url: string) => built("post", uses(SLACK, "send-message-to-channel-botname", { targetSlackChannel: lit("#ae-lookalikes"), webhookUrl: lit(url) }));
    const g = http("https://user:hunter2@hooks.acme.example/T0/B0/s3cret?key=s3cret");
    expect(JSON.stringify(g.block)).not.toMatch(/s3cret|hunter2/);
  });
});

/** The two lines that say what was compared, and what wasn't. */
const closing = (g: Gate) => g.text(g.rest);

describe("fixed numbers", () => {
  const rows = sound();
  // A step for each way a number stands in Clay's settings, whatever the setting is called.
  Object.assign(rows, {
    find: { ...rows.find, says: "Tool (clay_action) find-people: find buyers by persona, max 3.", body: uses(PEOPLE, "find-people", { limit: lit(3), job_titles: lit(["VP Product"]) }) },
    keepOut: { ...rows.keepOut, says: "Tool (clay_function): known_customers, t_known, marks who is a customer when at least 70% sure.", body: { nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "function:t_known", inputMappingConfig: { howSure: lit("0.7") } }] } },
    save: { ...rows.save, says: "Write to Audiences: contacted, seen in the last 45 days.", body: uses(AUDIENCES, "upsert-audiences-record", { lookback: lit("45 days") }) },
    each: { ...rows.each, says: "Map: Per buyer, 5 at a time.", body: { nodeType: "map", mapConfig: { n: 5 } } },
    wait: { ...rows.wait, says: "Delay: A day's pause, 48 hours.", body: { nodeType: "delay", delay: 2, delayUnit: "days" } },
    post: { ...rows.post, says: "Tool (clay_action) send-message-to-channel-botname (Slack): post at most 1,500 buyers to #ae-lookalikes.", body: uses(SLACK, "send-message-to-channel-botname", { targetSlackChannel: lit("#ae-lookalikes"), options: lit('{"most": 1500}') }) },
  });
  rows.wait.name = "Pause";
  rows.wait.says = "Delay: Pause, 48 hours.";
  const plan = planOf(rows);
  const at = (id: Id, find: string, to: string) => change(rows, (x) => { const was = JSON.stringify(x[id]!.body); const now = was.replace(find, () => to); expect(now).not.toBe(was); x[id]!.body = JSON.parse(now); });
  const NUMBERS: [Id, string, string, string][] = [
    ["find", '{"type":"static","value":3}', '{"type":"static","value":300}', "limit 300"], ["keepOut", '"0.7"', '"0.07"', "how sure 0.07"], ["save", '"45 days"', '"45 weeks"', "lookback 45 weeks"],
    ["each", '"n":5', '"n":500', "n 500"], ["wait", '"delay":2', '"delay":20', "delay 20 days"], ["wait", '"days"', '"minutes"', "delay 2 minutes"],
    ["post", "1500", "150000", "most 150000"], ["fit", '"value":70', '"value":7', "fit 7"],
  ];
  test("the draft that has the plan's numbers, in whatever form, has nothing to check", () => quiet(gate(plan, draftOf(rows))));
  test.each(NUMBERS)("%s: %s built as %s", (id, find, to, built) => {
    const g = gate(plan, draftOf(at(id, find, to)));
    told(g, rows[id].name, /^Check the numbers of .*Planned: .+\. Built: /m);
    expect(g.text(g.first)).toContain(`Built: ${built}.`);
  });
  test("a number that is gone, taken from elsewhere, or that the plan never names", () => {
    told(gate(plan, draftOf(at("find", '"limit":{"type":"static","value":3},', ""))), rows.find.name, /Planned: 3\. Built: no such fixed number/);
    told(gate(plan, draftOf(at("find", '{"type":"static","value":3}', '{"type":"reference","expression":"{{most}}"}'))), rows.find.name, /Planned: 3\. Built: no such fixed number/);
    told(gate(plan, draftOf(at("fit", '"value":70', '"value":"{{bar}}"'))), rows.fit.name, /Planned: 70/);
    for (const key of ["limit", "maxResults", "howMany", "x", "per_seed_cap", "max rows per table", "maxItemsPerList"]) told(gate(plan, draftOf(change(rows, (x) => { x.save!.body = uses(AUDIENCES, "upsert-audiences-record", { [key]: lit(2500) }); }))), rows.save.name, /Built: .*2500\. The plan's words/);
    told(gate(plan, draftOf(change(rows, (x) => { x.enroll!.body = uses(SMARTLEAD, "add-lead-to-campaign", { campaign_id: lit("4417"), limit: lit(2500) }); }))), rows.enroll.name, /Built: limit 2500; the plan names no number/);
  });
  test("a number in Clay's ids, keys and references is nobody's limit, whatever the plan's number is", () => {
    const says = "Tool (clay_action) add-lead-to-campaign (Smartlead): adds each buyer to campaign 4417, at most 3 leads per company.";
    const limited = planOf(change(rows, (x) => { x.enroll!.says = says; }));
    const as = (inputs: object) => gate(limited, draftOf(change(rows, (x) => { x.enroll!.body = uses(SMARTLEAD, "add-lead-to-campaign", { campaign_id: lit("4417"), ...inputs }); })));
    quiet(as({ max_leads_per_company: lit(3) }));
    for (const inputs of [{}, { list_id: lit("3") }, { listId: lit(3) }, { "customFields|cf_3": { type: "reference", expression: "{{steps.3.email}}" } }, { segment: lit(3) }, { appAccountId: lit("3f1c9b52-3-4d70-8a3e-3-0c7d3e9a1b20") }]) {
      const g = as(inputs);
      told(g, rows.enroll.name, /Planned: 3\. Built: no such fixed number/);
      expect(g.first.filter((l) => l.severity === "warn")).toHaveLength(1);
    }
    // Every number a package id can hold as one of its own.
    for (const n of [3, 45]) {
      const g = gate(planOf(change(rows, (x) => { x.find!.says = `Tool (clay_action) find-people: find buyers by persona, max ${n}.`; })), draftOf(at("find", '"limit":{"type":"static","value":3},', "")));
      told(g, rows.find.name, new RegExp(`Planned: ${n}\\. Built: no such fixed number`));
    }
  });
  test("with several numbers on either side no match is claimed: each built one stands beside the plan's words", () => {
    const says = "Tool (clay_action) add-lead-to-campaign (Smartlead): enroll the buyer in campaign 4417, at most 3 leads per company and 40 a day.";
    const two = planOf(change(rows, (x) => { x.enroll!.says = says; }));
    const as = (company: number, day: number) => gate(two, draftOf(change(rows, (x) => { x.enroll!.body = uses(SMARTLEAD, "add-lead-to-campaign", { campaign_id: lit("4417"), per_company: lit(company), daily: lit(day) }); })));
    for (const [company, day] of [[3, 40], [40, 3]] as const) told(as(company, day), rows.enroll.name, new RegExp(`Built: per company ${company}, daily ${day}\\. Greenware can't tell which of the plan's numbers each one is\\. The plan's words: .*at most 3 leads per company and 40 a day`));
    told(as(300, 40), rows.enroll.name, /Planned: 3\. Built: per company 300, daily 40/);
    // One number that the plan names twice over says no more.
    told(gate(two, draftOf(change(rows, (x) => { x.enroll!.body = uses(SMARTLEAD, "add-lead-to-campaign", { campaign_id: lit("4417"), n: lit(40) }); }))), rows.enroll.name, /Planned: 3\. Built: n 40/);
  });
  test.each(["1e3", "3 per company", "50-200", "10+", "{{3}}", "three", "unlimited", "at most 3", "3x"])("%s isn't read as a number and could be one, so it is shown", (value) => {
    told(gate(plan, draftOf(at("find", '{"type":"static","value":3}', JSON.stringify(lit(value))))), rows.find.name, new RegExp(`Planned: 3\\. Built: limit "${value.replace(/[{}+]/g, "\\$&")}"`));
    told(gate(plan, draftOf(change(rows, (x) => { x.enroll!.body = uses(SMARTLEAD, "add-lead-to-campaign", { campaign_id: lit("4417"), limit: lit(value) }); }))), rows.enroll.name, /Built: limit ".+"; the plan names no number/);
  });
  test("a long number is said without its digits", () => {
    const g = gate(plan, draftOf(change(rows, (x) => { x.enroll!.body = uses(SMARTLEAD, "add-lead-to-campaign", { campaign_id: lit("4417"), from: lit("+1 415 555 0100 22") }); })));
    told(g, rows.enroll.name, /from a value of 13 digits/);
    expect(g.text(g.first)).not.toContain("555");
  });
  test("a number that names the step's place is told once, as the place", () => {
    const g = gate(plan, draftOf(at("enroll", '"4417"', '"4411"')));
    expect(g.first.filter((l) => l.severity === "warn").map((l) => l.text)).toEqual([expect.stringMatching(/^Not as you approved it: "Enroll"\. Planned: .*campaign id 4417\. Built: .*campaign id 4411/)]);
  });
  test("more than two steps with other numbers share one marked line, each with its own under it", () => {
    const g = gate(plan, draftOf(change(rows, (x) => { for (const [id, find, to] of [NUMBERS[0]!, NUMBERS[3]!, NUMBERS[7]!]) x[id]!.body = JSON.parse(JSON.stringify(x[id]!.body).replace(find, to)); })));
    expect(g.first.map((l) => l.text)).toEqual([`Check the numbers of 3 steps against the plan: a planned number isn't in "${rows.find.name}", "${rows.fit.name}", "${rows.each.name}". Each is below, against the plan`]);
    for (const id of ["find", "each", "fit"] as const) expect(gateWarnings(g.block).join("\n")).toMatch(new RegExp(`^Numbers to check: "${rows[id].name}": Planned: .*Built: .*The plan's words: `, "m"));
  });
  test("a changed limit stands before settings that the plan says nothing of", () => {
    const busy = (x: Rows) => { for (const id of ["post", "enroll", "keepOut", "save"] as const) ((x[id]!.body as { tools: { inputMappingConfig: Record<string, unknown> }[] }).tools[0]!.inputMappingConfig).timeoutSeconds = lit(90); };
    const marks = (by: (x: Rows) => void) => gate(plan, draftOf(change(rows, by))).first.filter((l) => l.severity === "warn").map((l) => l.text);
    const both = marks((x) => { busy(x); x.find!.body = uses(PEOPLE, "find-people", { limit: lit(300) }); });
    expect(both).toHaveLength(2);
    expect(both[0]).toMatch(/^Check the numbers of "Find buyers"\. Planned: 3\. Built: limit 300\./);
    expect(both[1]).toMatch(/^Check the numbers of 4 steps against the plan: /);
    expect(both[1]).not.toContain("Find buyers");
    expect(marks(busy)).toHaveLength(1);
  });
  test("numbers in an id, in code and in a text aren't compared, and the closing lines say so", () => {
    for (const [id, body] of [["score", { nodeType: "code", code: "def handler(c):\n    return c['x'] > 9000" }], ["message", { nodeType: "tool", message: { text: "Hi 9000" } }], ["sort", { nodeType: "agent", agentPrompt: "Keep 9000" }], ["keepOut", { nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "function:t_known", inputMappingConfig: { howSure: lit("0.7"), record_id: lit(9000) } }] }]] as const) {
      const g = gate(plan, draftOf(change(rows, (x) => { x[id]!.body = body as never; })));
      quiet(g);
      expect(closing(g)).toMatch(/It didn't compare .*code, the text of a message or a prompt, any other setting/);
    }
  });
  test("what golive.md changes was approved with it", () => {
    const step = { ...plannedSteps({ plan, sends: planSends({ plan, twin: true }), twin: true })!.find((p) => p.name === rows.find.name)! };
    const built = builtNow(draftOf(at("find", '{"type":"static","value":3}', '{"type":"static","value":2}')) as never, []).steps.find((b) => b.name === rows.find.name)!;
    expect(matchSteps([step], { steps: [built], wires: [] }).pairs[0]!.numbers).toMatchObject({ built: [{ of: "limit", value: 2 }], missing: [{ value: 3 }] });
    // The draft is tested with 2, and 3 goes live.
    expect(matchSteps([{ ...step, numbers: [{ value: 3 }], approved: [{ of: "limit", from: 2, to: 3 }] }], { steps: [{ ...built, numbers: [{ of: "limit", value: 2 }] }], wires: [] }).pairs[0]!.numbers).toMatchObject({ built: [], missing: [], more: [], unsure: false });
    expect(readings({ limit: 2, tools: [{ inputMappingConfig: { "fields|a_b": lit("1,200") } }] })).toEqual([{ of: "limit", value: 2 }, { of: "a b", value: 1200 }]);
  });
});

describe("what starts the play", () => {
  const plan = planOf(sound());
  const at = (over: Partial<BuiltStart>, declared?: { name: string; type: string }[]) => gate(plan, draftOf(sound()), undefined, [{ ...weekly(), ...over }], declared);
  const does = (g: Gate) => g.block.sections.find((s) => s.id === "does")!.lines.find((l) => l.text.startsWith("Starts by"))!;
  const month = (g: Gate) => g.block.sections.find((s) => s.id === "cost")!.lines.find((l) => l.text.startsWith("A month, once it is on: "))!.text;
  test("as planned: no mark, the plan's sentence beside it, and the plan's month", () => {
    const g = at({});
    quiet(g);
    expect(does(g)).toMatchObject({ severity: "info", text: expect.stringContaining(`The plan's words: "audience_scheduled, weekly, segment 'Closed-won last 45d'"`) });
    expect(month(g)).toContain("462");
  });
  const elsewhere = { id: "audseg_all", label: '"Everybody" (audseg_all)' };
  test.each([
    ["hourly", { schedule: simple("hourly") }, "Planned: every week. Built: every hour"],
    ["daily", { schedule: simple("daily") }, "Planned: every week. Built: every day"],
    ["five days a week", { schedule: { recurrenceType: "custom", value: { customPeriodType: "weeks", customPeriodInterval: 1, daysOfWeek: [1, 2, 3, 4, 5], timesOfDay: ["08:00"] } } }, "Planned: every week. Built: 5 times a week"],
    ["every four weeks", { schedule: { recurrenceType: "custom", value: { customPeriodType: "weeks", customPeriodInterval: 4 } } }, "Planned: every week. Built: every 4 weeks"],
    ["another audience", { on: elsewhere }, `Planned: "Closed-won last 45d" (audseg_won). Built: "Everybody" (audseg_all)`],
    ["another type", { type: "audience_segment", schedule: null }, "Planned: audience_scheduled"],
    ["a webhook", { type: "webhook", on: null, schedule: null }, "Planned: audience_scheduled"],
    ["everything at once", { type: "scheduled", on: null, schedule: simple("hourly") }, "Planned: audience_scheduled, every week. Built: scheduled, every hour"],
  ] as [string, Partial<BuiltStart>, string][])("%s is a marked line at the top and beside what starts it, and the plan's month is gone", (_, over, says) => {
    const g = at(over);
    expect(g.text(g.first.filter((l) => l.severity === "warn"))).toContain(`Not as you approved it: what starts this play. ${says}`);
    expect(does(g)).toMatchObject({ severity: "warn", text: expect.stringContaining("That isn't what you approved. The plan's words: ") });
    expect(month(g)).not.toMatch(/\b462\b|33 runs/);
  });
  test("a schedule that is known says what it means for the month", () => {
    expect(month(at({ schedule: simple("hourly") }))).toBe("A month, once it is on: at least 77,616 credits, every hour for the plan's 8 records a start. Clay gave no estimate of the whole draft. The draft starts every hour and the plan counted on every week: 168 times as often as you approved. How many records it holds today isn't known");
    expect(month(at({ schedule: simple("hourly"), on: elsewhere }))).toContain("can't be told");
  });
  test.each(["every other Monday", "first Monday of the month", "every second Tuesday", "twice weekly", "three times daily", "monthly on the 1st and 15th", "weekly, but only in term time"])("a plan that says \"%s\" is never read as a pace, and no month is reckoned from it", (says) => {
    for (const unit of ["weekly", "daily", "monthly"]) {
      const g = gate(plan.replace("weekly", says), draftOf(sound()), undefined, [{ ...weekly(), schedule: simple(unit) }]);
      expect([does(g).severity, does(g).text.includes(`Greenware can't read how often in the plan's words`), does(g).text.includes(says)]).toEqual(["warn", true, true]);
      expect(month(g)).toContain("can't be told");
      expect(month(g)).not.toMatch(/\b462\b/);
    }
  });
  test("the month of a draft that starts more often is reckoned from the plan's records, and so is a person's limit", () => {
    const hourly = [{ ...weekly(), schedule: simple("hourly") }];
    // 3 records there now, and the plan counted on 33.
    const few = { people: [{ name: "Closed-won last 45d", now: 3, expected: "33" }], monthCaps: [{ id: "A3", credits: 20_000 }] } as Partial<GateBFacts>;
    const g = gate(plan, draftOf(sound()), undefined, hourly, undefined, few);
    expect(month(g)).toContain("at least 337,260 credits, every hour for the 33 records the plan expects (it reaches 3 now)");
    expect(g.text(g.block.sections.find((s) => s.id === "cost")!.lines)).toContain("Over a cost limit a person set: A3: at least 337,260 credits a month, every hour for the 33 records the plan expects (it reaches 3 now), above the 20,000 a person set");
  });
  test.each([
    ["no schedule", { schedule: null }, "the draft has no schedule"],
    ["a schedule in another form", { schedule: { cron: "* * * * *" } }, "a schedule Greenware can't read"],
    ["one more setting in it", { schedule: { recurrenceType: "simple", value: { periodUnit: "weekly", alsoAt: "noon" } } }, "a schedule Greenware can't read"],
    ["no audience", { on: null }, "the draft names no audience"],
  ] as [string, Partial<BuiltStart>, string][])("%s can't be told, which is marked, and the plan's month is gone", (_, over, says) => {
    const g = at(over);
    expect([does(g).severity, does(g).text.includes(says), does(g).text.includes("Greenware can't tell whether that is as planned")]).toEqual(["warn", true, true]);
    expect(month(g)).toContain("can't be told");
  });
  test("one more, none, and a plan that doesn't say", () => {
    const two = gate(plan, draftOf(sound()), undefined, [weekly(), { ...weekly(), id: "trg_2", name: null, type: "webhook", on: null, schedule: null }]);
    expect(two.text(two.first)).toContain("Not in the plan you approved: another trigger that starts this play, webhook");
    expect(month(two)).toMatch(/^A month, once it is on: at least 462 credits .* It also starts by webhook, and how often isn't known$/);
    const none = gate(plan, draftOf(sound()), undefined, []);
    expect(none.text(none.first)).toContain('Not built, though you approved it: the trigger "closed-won" that starts this play (audience_scheduled)');
    for (const vague of ["Trigger: audience_scheduled.", 'Trigger: audience_scheduled, weekly, then hourly, segment "Closed-won last 45d".', 'Trigger: audience_scheduled, not weekly, segment "Closed-won last 45d".', 'Trigger: audience_scheduled, weekly, segment "Somebody else".']) {
      const g = gate(plan.replace(TRIGGER, vague), draftOf(sound()));
      expect(does(g)).toMatchObject({ severity: "warn", text: expect.stringContaining("Greenware can't tell whether that is as planned") });
    }
  });
  test("how many records one run takes is a number like any other", () => {
    expect(at({ numbers: [{ of: "batch size", value: 2500 }] }).first[0]).toMatchObject({ severity: "warn", text: "Check the numbers of what starts this play. Built: batch size 2500; the plan names no number" });
    const batched = plan.replace(TRIGGER, `${TRIGGER.slice(0, -1)}, in batches of 25.`);
    quiet(gate(batched, draftOf(sound()), undefined, [{ ...weekly(), numbers: [{ of: "batch size", value: 25 }] }]));
    expect(gate(batched, draftOf(sound())).first[0]!.text).toBe("Check the numbers of what starts this play. Planned: 25. Built: no such fixed number");
  });
  test("the day and the hour aren't compared, and the closing lines say so", () => {
    const g = at({ schedule: { recurrenceType: "custom", value: { customPeriodType: "weeks", customPeriodInterval: 1, daysOfWeek: [0], timesOfDay: ["03:00"] } } });
    quiet(g);
    expect(closing(g)).toContain("the day and hour of a schedule");
  });
  test("how often, in a plan's words and in Clay's", () => {
    const said: [string, number | "unclear" | null][] = [["Mondays 08:00 America/New_York", 168], ["every weekday at 9:00", 33.6], ["every Monday and Thursday", 84], ["twice a week", 84], ["every other day", 48], ["every 15 minutes", 0.25], ["daily", 24], ["each night", 24], ["fortnightly", 336], ["monthly", 730], ["every 30 days", 720], ["3 times per day", 8], ["daily at 9:00", 24], ["every 6 hours", 6], ["weekly on Mondays at 8am", 168], ["monthly on the 1st", 730], ["three times a week", 56], ["daily at 08:00 and 17:00", "unclear"], ["biweekly", "unclear"], ["every 2-3 days", "unclear"], ['segment "Weekly digest"', null], ["the last 45 days", "unclear"],
      ...["every other Monday", "first Monday of the month", "every first Monday", "every second Tuesday", "alternate Mondays", "twice weekly", "three times daily", "twice monthly", "monthly on the 1st and 15th", "bimonthly", "semi-weekly", "weekly, skipping holidays", "weekly except in August", "every Monday in January", "weekly until March", "Mondays, Thursdays", "the last Friday of every month", "every 3 to 5 days", "about weekly", "weekly or on demand", "not weekly", "every Monday, every hour"].map((x): [string, "unclear"] => [x, "unclear"]), ["one run per record", null]];
    const round = (n: number | "unclear" | null) => (typeof n === "number" ? Number(n.toFixed(6)) : n);
    expect(said.map(([x]) => [x, round(plannedPace(x))])).toEqual(said.map(([x, n]) => [x, round(n)]));
    expect(["fifteen-minutes", "hourly", "daily", "weekly", "monthly", "quarterly"].map((x) => often(builtPace(simple(x))!))).toEqual(["every 15 minutes", "every hour", "every day", "every week", "every month", "every quarter"]);
  });
});

describe("a step that isn't built has the plan's own words, whatever they are", () => {
  test.each([
    ["Check firmographics", "checks the firmographics against the ICP"], ["Known accounts", "marks accounts we already sell to"], ["Tidy", "removes customers"], ["Region", "looks at the country and picks the team"], ["Freshness", "anything older than a quarter goes to nobody"],
    ["Clean up", "compares every buyer with the do-not-contact list"], ["Split", "sends half of them one way"], ["Join", "one row for each buyer, the newest wins"], ["Format", "lowercase the domain"], ["Rank", "the best ten go on"], ["Cooldown", "nobody twice in 90 days"], ["Dedupe", "same person, same week"],
  ])("%s: %s", (name, says) => {
    for (const type of ["code", "merge"] as const) {
      const rows = change(sound(), (x) => { x.score = { ...x.score!, name, type, says: `${type === "code" ? "Code" : "Merge"}: ${name}. ${says}.`, body: { nodeType: type } }; });
      const g = gate(planOf(rows), draftOf(change(rows, without("score"))));
      told(g, name);
      expect(g.text(g.first)).toContain(says);
    }
  });
  test("one marked line holds them all, and a step no sentence is about says that", () => {
    const rows = sound();
    const g = gate(planOf(rows).replace(rows.score.says, "Nothing to see."), draftOf(change(change(rows, without("score")), without("settings"))));
    expect(g.first.filter((l) => l.severity === "warn").map((l) => l.text)).toEqual([`Changed from the plan you approved: 2 steps aren't built ("${rows.score.name}", "${rows.settings.name}")`]);
  });
});

test("a plan that can't be read has one mark, not one for each difference too", () => {
  const facts = structuredClone(SAVED);
  Object.assign(facts, { planned: null, missing: ["Greenware can't read the steps of the plan you approved (plan.md)"], starts: { planned: [], built: [weekly()] } });
  facts.report.planGraph = { source: "table", differences: ['the built graph has node "A", which the plan\'s graph does not plan', 'the built graph has node "B", which the plan\'s graph does not plan'] } as never;
  const block = buildGateBlock(facts);
  expect(block.sections.find((s) => s.id === "first")!.lines.filter((l) => l.severity === "warn")).toHaveLength(1);
  expect(block.sections.find((s) => s.id === "does")!.lines.filter((l) => l.severity === "warn")).toEqual([]);
});

test("the details name what each step sends or saves, and that it isn't compared", () => {
  const rows = change(sound(), (x) => {
    x.enroll!.body = uses(SMARTLEAD, "add-lead-to-campaign", { campaign_id: lit("4417"), email: { type: "reference", expression: "{{work_email}}" }, note: lit("https://hooks.acme.example/s3cret") });
    x.save!.body = uses(AUDIENCES, "upsert-audiences-record", { "lookupFields|domain": { type: "reference", expression: "{{domain}}" }, "recordFields|selectedRecordFields": lit(["status"]), "recordFields|status": lit("contacted") });
  });
  const g = gate(planOf(rows), draftOf(rows));
  quiet(g);
  const said = g.block.details.find((s) => s.id === "fields")!;
  expect(said.title).toContain("not compared with the plan");
  expect(said.lines.map((l) => l.text)).toEqual(expect.arrayContaining(['"Enroll" sends: campaign id "4417"; email from work_email; note with a fixed value', `"Audiences: contacted" saves: found by "domain" from domain; "status" "contacted"`]));
  expect(JSON.stringify(g.block)).not.toContain("s3cret");
});

test("one key: every way of writing a name is one step, and two names are never cut into one", () => {
  expect(new Set(["AE review", "ae  review", " AE\u00a0review ", "AE\treview", "AE\nreview"].map(stepKey))).toEqual(new Set(["ae review"]));
  expect(stepKey(`${LONG}a`)).not.toBe(stepKey(`${LONG}b`));
});

test("steps Clay didn't show are never said to do nothing", () => {
  const rows = sound();
  const draft = draftOf(change(rows, beside("score", "One more step")));
  const live = liveSteps(draft, FACTS, [])!;
  const facts = structuredClone(SAVED);
  const plan = planOf(rows);
  const built = builtNow(draft as never, live);
  Object.assign(facts, { planned: plannedSteps({ plan, sends: planSends({ plan, twin: true }), twin: true }), built: { ...built, steps: built.steps.map(({ why: _, ...b }) => ({ ...b, does: "unknown" })) } });
  Object.assign(facts.report, { planGraph: { source: "table", differences: [] }, draftSteps: { steps: [], unknownRuns: 0, unread: true } });
  const text = buildGateBlock(facts).sections.flatMap((s) => s.lines);
  expect(text.filter((l) => l.severity === "warn").map((l) => l.text).join("\n")).toContain(`Greenware couldn't read what it does: "One more step"`);
  expect(text.map((l) => l.text).join("\n")).not.toMatch(/send and write nothing|sends and writes nothing/);
});
