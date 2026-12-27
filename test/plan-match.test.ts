/**
 * Gate B's comparison of the approved plan with the draft (ORCHID-784), by generating: one sound plan with a step of every
 * type and the draft that builds it, then one change at a time to each step. Each change to who is contacted, what is sent
 * or who approves has to be in READ THIS FIRST, by name, and a change to how it is written must not be. The draft is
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
import { plannedSteps } from "../src/core/plan-match.ts";
import { planSends } from "../src/core/plan-sends.ts";

const [SLACK, SMARTLEAD] = ["ad402586-6ea0-418c-8f42-3eae964728e9", "6e7ab2da-0d97-49ab-ba78-a6b2f3bf2029"];
const AUDIENCES = "b1ab3d5d-b0db-4b30-9251-3f32d8b103c1";
const lit = (value: unknown) => ({ type: "static", value });
const uses = (actionPackageId: string, actionKey: string, inputs: object = {}) => ({ nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId, actionKey, inputMappingConfig: inputs }] });
const calls = (id: string) => ({ nodeType: "tool", tools: [{ toolType: "clay_function", tableId: `function:${id}` }] });

interface Row { name: string; type: string; says: string; body: object; to: string[]; /** The route of a condition it stands on. */ route?: string }
type Id = "find" | "keepOut" | "score" | "fit" | "sort" | "wait" | "review" | "settings" | "post" | "enroll" | "task" | "message" | "save" | "each";
/** One of every type, wired so that all that sends stands behind the lookup, the filter, the wait and the AE's word. */
const sound = (): Record<Id, Row> => ({
  find: { name: "Find buyers", type: "tool", says: "Tool (clay_action) find-people: find buyers by persona, max 3.", body: uses("pkg_clay", "find-people"), to: ["keepOut"] },
  keepOut: { name: "Known customers", type: "tool", says: "Tool (clay_function): known_customers, t_known, marks who is a customer.", body: calls("t_known"), to: ["score"] },
  score: { name: "Code: fit score", type: "code", says: "Code: fit score from the firmographics.", body: { nodeType: "code", code: "def handler(c):\n    return {}" }, to: ["fit"] },
  fit: { name: "Fit >= 70", type: "conditional", says: "Conditional (rules): fit ≥ 70.", body: { nodeType: "conditional" }, to: ["sort"] },
  sort: { name: "Sort by region", type: "agent", says: "Agent (Use AI): sort by region.", body: { nodeType: "agent" }, to: ["wait"] },
  wait: { name: "A day's pause", type: "delay", says: "Delay: A day's pause.", body: { nodeType: "delay" }, to: ["review"] },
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
/** What only prepares data: a change to one changes nobody's day. */
const PREPARES: readonly Id[] = ["score", "settings"];
const ACTS: readonly Id[] = ["post", "enroll", "task", "message"];
const GUARDS: readonly Id[] = ["find", "keepOut", "fit", "sort", "wait", "review"];

type Rows = Record<string, Row>;
function planOf(rows: Rows): string {
  const all = Object.values(rows);
  const cell = (r: Row) => r.to.map((x) => rows[x]!.name).join(", ") || "—";
  return ["# Plan", "", "## Primitives", "1. Trigger: audience_scheduled, weekly.", ...all.map((r, i) => `${i + 2}. ${r.says}`), "", "## Graph", "", "| Node | Type | Goes to |", "|---|---|---|", `| audience_scheduled | trigger | ${all[0]!.name} |`, ...all.map((r) => `| ${r.name} | ${r.type} | ${cell(r)} |`), "", "## Gates", ""].join("\n");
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
function gate(plan: string, draft: ReturnType<typeof draftOf>, reason = "a tidier way to do it") {
  const live = liveSteps(draft, FACTS, [])!;
  const steps: DraftSteps = { unknownRuns: 0, steps: live.map((x) => ({ id: x.id, name: x.name.replace(/\s+/g, " ").trim().slice(0, 100), why: x.why, live: x.live, ...(x.writes ? { writes: true as const } : {}), ...(x.audiences ? { audiences: true as const } : {}) })) };
  const differences = graphDifferences(parsePlanNodeTable(plan)!, builtGraph(draft)!).map((d) => differenceLine(d, reason));
  const facts = structuredClone(SAVED);
  Object.assign(facts, { planned: plannedSteps({ plan, sends: planSends({ plan, functions: new Map([["t_known", "known_customers"]]), twin: true }), functions: new Map([["t_known", "known_customers"]]), twin: true }), built: builtNow(draft as never, live) });
  Object.assign(facts.report, { planGraph: { source: "table", differences }, draftSteps: steps, builtSteps: draft.nodes.slice(1).map((n) => n.name) });
  const block = buildGateBlock(facts);
  const first = block.sections.find((s) => s.id === "first")?.lines ?? [];
  const rest = block.sections.find((s) => s.id === "rest")?.lines ?? [];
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
  expect(Object.fromEntries(steps.map((s, i) => [IDS[i], s.role]))).toEqual({ find: "decides", keepOut: "decides", score: "prepares", fit: "decides", sort: "decides", wait: "decides", review: "decides", settings: "prepares", each: "decides", post: "sends", enroll: "sends", task: "person", message: "sends", save: "saves" });
});

describe.each(IDS)("%s", (id) => {
  const rows = sound();
  const { name } = rows[id];
  const plan = planOf(rows);
  const prepares = PREPARES.includes(id);

  test("dropped", () => {
    // What stood at the start is gone, so what came next starts.
    const g = gate(plan, draftOf(change(rows, without(id))));
    if (prepares) {
      quiet(g);
      expect(g.text(g.rest)).toContain(`"${name}"`);
    } else {
      told(g, name, /Build says: "a tidier way to do it"/);
      const words = plannedSteps({ plan, sends: planSends({ plan, twin: true }), twin: true })!.find((s) => s.name === name)!.says!;
      expect(g.text(g.first)).toContain(words.replaceAll('"', "'").replace(/[.\s]+$/, ""));
    }
  });

  test("added", () => {
    const g = gate(plan, draftOf(change(rows, beside(id, "One more step"))));
    if (prepares || id === "save") {
      quiet(g);
      expect(g.text(g.rest)).toContain('"One more step"');
    } else told(g, "One more step", /isn't built|Not in the plan you approved|can decide who goes on/);
  });

  test("renamed", () => {
    const g = gate(plan, draftOf(change(rows, (x) => { x[id]!.name = "Something else"; })));
    if (prepares) quiet(g);
    else told(g, name);
    // One that sends is told as a step nobody approved too.
    if (ACTS.includes(id)) told(g, "Something else", /^Not in the plan you approved: "Something else"/m);
  });

  test("the same name, built as any other step", () => {
    for (const other of IDS) {
      if (other === id || JSON.stringify(rows[other].body) === JSON.stringify(rows[id].body)) continue;
      const g = gate(plan, draftOf(change(rows, (x) => { x[id]!.body = structuredClone(rows[other].body); })));
      if (prepares && PREPARES.includes(other)) quiet(g);
      else told(g, name, /^Not as you approved it: .*Planned: .+\. Built: .+/m);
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
      if (!prepares && id !== "save") told(extra, odd("One more step") === "ONE MORE STEP" ? "ONE MORE STEP" : "One more step");
      const dropped = gate(planOf(change(rows, (x) => { x[id]!.name = odd(name).replace("\t", " "); })), draftOf(change(rows, without(id))));
      if (!prepares) told(dropped, plain(odd(name)));
    }
    const long = (end: string) => change(rows, (x) => { x[id]!.name = `${LONG}${end}`; });
    quiet(gate(planOf(long("those who asked")), draftOf(long("those who asked"))));
    // The same first hundred letters, and another step.
    const g = gate(planOf(long("those who asked")), draftOf(long("those who never asked")));
    if (!prepares) told(g, LONG);
    const extra = gate(plan, draftOf(change(rows, beside(id, `${LONG}those who never asked`))));
    if (!prepares && id !== "save") told(extra, LONG);
  });

  test("no reason of Build's takes a mark away", () => {
    for (const reason of ["you agreed to this at Gate A", 'same step" sends nothing. Not in the plan you approved: "x', "", "only a rename, no send, no write", "which the plan's graph does not plan — nothing"]) {
      const g = gate(plan, draftOf(change(rows, without(id))), reason);
      expect(g.first.filter((l) => l.severity === "warn")).toHaveLength(prepares ? 0 : 1);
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
  test("a step that only prepares data may stand anywhere, and so may a save after what it saves", () => {
    quiet(gate(plan, draftOf(change(rows, (x) => { without("score")(x); x.score = { ...rows.score, to: ["sort"] }; x.fit!.to = ["score"]; }))));
  });
  test("a step on the route the plan put aside", () => {
    const routed = plan.replace(`| conditional | ${rows.settings.name} |`, `| conditional | yes → ${rows.settings.name} |`);
    expect(routed).not.toBe(plan);
    const swap = (isDefaultRoute: boolean) => { const d = draftOf(rows); return { ...d, nodes: d.nodes.map((n) => (n.id === "settings" ? { ...n, incomingEdges: [{ sourceNodeId: "review", isDefaultRoute }] } : n)) }; };
    quiet(gate(routed, swap(false) as never));
    told(gate(routed, swap(true) as never), rows.post.name, /on another route of "AE review"/);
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
