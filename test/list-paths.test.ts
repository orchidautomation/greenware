import { expect, test } from "bun:test";
import { type ListPaths, listPaths } from "../src/core/list-use.ts";

// "Applies" at Gate B is a claim about every path of a draft (ORCHID-762). Here it is held against a walk of each path a
// person on the list can take, written without any of the code it checks: small random graphs, every start, every way an
// open question can go.

type Node = Record<string, unknown> & { id: string; name: string; nodeType: string; incomingEdges: Array<Record<string, unknown>> };
type Kind = "code" | "gives" | "list" | "rule" | "maybe" | "send" | "note" | "call" | "audience";
/** How a rule step asks about the answer, and what that is for a yes and a no; null: it also depends on something else. */
const FORMS = {
  True: { items: [["listed", "True"]], mode: "And", yes: true, no: false },
  False: { items: [["listed", "False"]], mode: "And", yes: false, no: true },
  Equal: { items: [["listed", "Equal", "true"]], mode: "And", yes: true, no: false },
  "True and fit": { items: [["listed", "True"], ["fit", "True"]], mode: "And", yes: null, no: false },
  "True or fit": { items: [["listed", "True"], ["fit", "True"]], mode: "Or", yes: true, no: null },
} as const;
interface Step {
  id: string;
  kind: Kind;
  from: Array<{ id: string; route?: "r" | "else" | "x" }>;
  /** What the list step looks people up by, or the list step a rule reads. */
  reads?: string;
  form?: keyof typeof FORMS;
  /** Another rule, on something else, is asked first; its route is `x`. */
  first?: boolean;
}
interface Drawn {
  triggers: string[];
  steps: Step[];
  fn: boolean;
}

const tool = (actionPackageId: string, actionKey: string) => ({ nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId, actionKey }] });
const BODY: Record<Kind, (s: Step) => Record<string, unknown>> = {
  code: () => ({ nodeType: "code", code: "" }),
  gives: () => ({ nodeType: "code", code: "", inputSchema: { email: { type: "string", sourceNodeId: "t1", sourcePath: "$.email" } } }),
  list: (s) => ({ nodeType: "code", code: "", inputSchema: { email: { type: "string", sourceNodeId: s.reads, sourcePath: "$.email" } } }),
  rule: (s) => ({ nodeType: "conditional", conditionalMode: "rules", inputSchema: { listed: { type: "boolean", sourceNodeId: s.reads, sourcePath: "$.suppressed" }, fit: { type: "boolean", sourceNodeId: "t1", sourcePath: "$.fit" } },
    rulesConditionalConfig: { rules: [...(s.first ? [{ id: "x", condition: { type: "BinOp", dataPath: ["fit"], operator: "True" } }] : []), { id: "r", condition: { type: "GroupOp", combinationMode: FORMS[s.form!].mode, items: FORMS[s.form!].items.map(([path, operator, value]) => ({ type: "BinOp", dataPath: [path], operator, value })) } }] } }),
  maybe: () => ({ nodeType: "conditional", conditionalMode: "rules", inputSchema: { fit: { type: "boolean", sourceNodeId: "t1", sourcePath: "$.fit" } }, rulesConditionalConfig: { rules: [{ id: "r", condition: { type: "BinOp", dataPath: ["fit"], operator: "True" } }] } }),
  send: () => tool("pkg_x", "send-email"),
  note: () => tool("pkg_clay", "slack-send-message-to-dm"),
  call: () => ({ nodeType: "subworkflow_call", subworkflowId: "wf_lookup" }),
  audience: () => tool("b1ab3d5d-b0db-4b30-9251-3f32d8b103c1", "upsert-audiences-record"),
};
const graphOf = (d: Drawn) => ({ nodes: d.steps.map((s): Node => ({
  id: s.id, name: s.id, ...(BODY[s.kind](s) as { nodeType: string }),
  incomingEdges: s.from.map(({ id, route }) => ({ sourceNode: id, ...(route === "else" ? { isDefaultRoute: true } : route ? { ruleId: route } : {}) })),
})) });

/**
 * Every path a run can take, for a person who is on the list or not: the steps on it, in order. Only what is on the path
 * has surely run. Steps next to it may be later, so a rule whose list step isn't on the path may go either way.
 */
function* walks(d: Drawn, onTheList: boolean): Generator<Set<string>> {
  const kinds = new Map(d.steps.map((s) => [s.id, s]));
  for (const start of d.triggers) yield* from([start]);
  function* from(path: string[]): Generator<Set<string>> {
    yield new Set(path);
    const at = kinds.get(path.at(-1)!);
    let ways: string[] = ["r", "else"];
    if (at?.kind === "rule" && path.includes(at.reads!)) {
      // Without the step its input comes from, the list step looks up nobody, and finds nobody.
      const finds = onTheList && path.slice(0, path.indexOf(at.reads!)).includes(kinds.get(at.reads!)!.reads!);
      const holds = FORMS[at.form!][finds ? "yes" : "no"];
      if (holds !== null) ways = [holds ? "r" : "else"];
    }
    if (at?.first) ways.push("x");
    for (const s of d.steps) for (const e of s.from) if (e.id === path.at(-1) && (e.route === undefined || ways.includes(e.route))) yield* from([...path, s.id]);
  }
}

/** What reaches somebody on one path, and the function results that hold the person. */
function reached(d: Drawn, ran: Set<string>, said: Pick<ListPaths, "before" | "reaches">): string[] {
  const last = (s: Step) => d.fn && !d.steps.some((x) => x.from.some((e) => e.id === s.id));
  return d.steps.filter((s) => ran.has(s.id) && (
    s.kind === "send" || s.kind === "audience" || (s.kind === "call" && !said.before.includes(s.id)) || (s.kind === "note" && !said.reaches.includes(s.id)) ||
    (["gives", "list", "maybe", "rule"].includes(s.kind) && last(s)) // each holds something of the person
  )).map((s) => s.id);
}

const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
function draw(random: () => number): Drawn {
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;
  const triggers = random() < 0.3 ? ["t1", "t2"] : ["t1"];
  const size = 3 + Math.floor(random() * 6);
  const steps: Step[] = [];
  const listAt = Math.floor(random() * Math.min(3, size - 2));
  const ruleAt = listAt + 1 + (random() < 0.25 ? 1 : 0);
  for (let i = 0; i < size; i++) {
    const earlier = [...triggers, ...steps.map((s) => s.id)];
    const kind: Kind = i === listAt ? "list" : i === ruleAt ? "rule" : pick(["code", "code", "gives", "maybe", "send", "send", "note", "note", "call", "audience", "list", "rule"] as const);
    const lists = steps.filter((s) => s.kind === "list").map((s) => s.id);
    if (kind === "rule" && !lists.length) continue;
    const reads = kind === "rule" ? pick(lists) : kind === "list" ? (random() < 0.7 ? "t1" : pick(earlier)) : undefined;
    // Mostly a chain, so that many graphs hold what they promise; sometimes a branch, a join or a second way in.
    const from = new Set([kind === "rule" && random() < 0.8 ? reads! : random() < 0.6 ? earlier.at(-1)! : pick(earlier)]);
    while (random() < 0.25) from.add(pick(earlier));
    steps.push({ id: `n${i}`, kind, ...(reads ? { reads } : {}), ...(kind === "rule" ? { form: random() < 0.75 ? pick(["True", "False", "Equal"] as const) : pick(Object.keys(FORMS) as Array<keyof typeof FORMS>), first: random() < 0.15 } : {}),
      from: [...from].map((id) => {
        const before = steps.find((s) => s.id === id);
        return before && ["rule", "maybe"].includes(before.kind) && random() < 0.95 ? { id, route: before.first && random() < 0.4 ? "x" as const : pick(["r", "else"] as const) } : { id };
      }) });
  }
  return { triggers, steps, fn: random() < 0.4 };
}

test("applies is never said of a random graph in which any path of a person on the list reaches somebody", () => {
  const random = seeded(762);
  const seen = { applies: 0, functions: 0, before: 0, reaches: 0, twoTriggers: 0, missed: 0, kept: 0 };
  for (let i = 0; i < 60_000; i++) {
    const d = draw(random);
    const lists = d.steps.filter((s) => s.kind === "list");
    const said = listPaths(graphOf(d), lists.map((s) => ({ id: s.id, fields: ["email"] })), d.fn ? d.steps.map((s) => s.id) : undefined);
    const theirs = [...walks(d, true)];
    if (said.applies) {
      const wrong = theirs.flatMap((ran) => reached(d, ran, said));
      if (wrong.length) throw new Error(`graph ${i}: "applies", and a path of somebody on the list gets to ${[...new Set(wrong)].join(", ")}: ${JSON.stringify(d)}`);
      // What it names is so: a call before a list step, and a note no one else's run gets to.
      for (const id of said.before) expect([i, id, d.steps.find((s) => s.id === id)?.kind, theirs.some((ran) => lists.some((l) => [...ran].indexOf(l.id) > [...ran].indexOf(id) && ran.has(id)))]).toEqual([i, id, "call", true]);
      const others = new Set(said.reaches.length ? [...walks(d, false)].flatMap((ran) => [...ran]) : []);
      for (const id of said.reaches) expect([i, id, others.has(id)]).toEqual([i, id, false]);
      seen.applies++;
      if (d.fn) seen.functions++;
      if (said.before.length) seen.before++;
      if (said.reaches.length) seen.reaches++;
      if (d.triggers.length > 1 && d.steps.some((s) => s.from.some((e) => e.id === "t2"))) seen.twoTriggers++;
    }
    const none = { before: [], reaches: [] };
    if (!theirs.some((ran) => reached(d, ran, none).length) && [...walks(d, false)].some((ran) => reached(d, ran, none).length)) seen[said.applies ? "kept" : "missed"]++;
  }
  // It isn't right by saying no to everything: of the graphs that keep them all out, and let others through, most apply.
  expect(seen.applies).toBeGreaterThan(1000);
  expect(Math.min(seen.functions, seen.before, seen.reaches, seen.twoTriggers)).toBeGreaterThan(50);
  expect(seen.kept / (seen.kept + seen.missed)).toBeGreaterThan(0.95);
}, 60_000);
