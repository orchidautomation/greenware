import { expect, test } from "bun:test";
import { type ListPaths, listPaths } from "../src/core/list-use.ts";
import { suppressionCode } from "../src/core/suppression.ts";

// "Applies" at Gate B is a claim about every path of a draft (ORCHID-762). Here it is held against a walk of each path a
// person can take whom the list step doesn't clear: on the list, or with an address that is blank, missing or unreadable.
// And against where each message goes: an address the list never looked up may be anybody's.
// The walk is written without any of the code it checks: small random graphs, every start, every way an open question can go.

type Node = Record<string, unknown> & { id: string; name: string; nodeType: string; incomingEdges: Array<Record<string, unknown>> };
const KINDS = ["code", "gives", "reads", "stop", "stopkey", "list", "rule", "maybe", "send", "crm", "note", "call", "inner", "outer", "deep", "agent", "audience", "result", "finds", "passes"] as const;
type Kind = (typeof KINDS)[number];
type Address = "email" | "email2";
/** One field of one step or trigger. */
interface Ref {
  from: string;
  field: Address | "key";
}
const LISTS = ["customers", "partners"] as const;
type List = (typeof LISTS)[number];
/** How a rule step asks about the answer: `yes`, `no` and `none` are what each condition is for that answer; null: nobody can tell. */
const FORMS = {
  True: { on: "clear", items: [["listed", "True"]], mode: "And", yes: true, no: false, none: false },
  False: { on: "clear", items: [["listed", "False"]], mode: "And", yes: false, no: true, none: null },
  Equal: { on: "clear", items: [["listed", "Equal", "true"]], mode: "And", yes: null, no: null, none: null },
  "True and fit": { on: "clear", items: [["listed", "True"], ["fit", "True"]], mode: "And", yes: null, no: false, none: false },
  "True or fit": { on: "clear", items: [["listed", "True"], ["fit", "True"]], mode: "Or", yes: true, no: null, none: null },
  // As an earlier gw had it built: somebody who couldn't be looked up isn't on the list.
  older: { on: "suppressed", items: [["listed", "True"]], mode: "And", yes: true, no: false, none: false },
} as const;
interface Step {
  id: string;
  kind: Kind;
  from: Array<{ id: string; route?: "r" | "else" | "x" }>;
  /** What a list step takes its address from, or the list step a rule or a stop step reads. */
  reads?: string;
  address?: Address;
  /** Which of two lists a list step holds. */
  list?: List;
  /** Whom a step sends to, or what a step hands on as it is. */
  to?: Ref;
  form?: keyof typeof FORMS;
  /** Another rule, on something else, is asked first; its route is `x`. */
  first?: boolean;
}
interface Drawn {
  triggers: string[];
  steps: Step[];
  fn: boolean;
  /** What a function's outputs are bound to: a step or trigger, and whether that is only a list step's answer. */
  outputs: Array<{ from: string; answer: boolean }>;
}

/* What the list step says of each address: its own code, run. */

const VALUES = { clean: "Ann <ann@new.example>", listed: "Ann <Ann@old.example>", blank: "  ", missing: null, unreadable: "ann@old.example, bob@new.example" };
type State = keyof typeof VALUES;
type Said = { clear: boolean; suppressed: boolean };
const py = Bun.spawnSync(["python3", "-I", "-c", `${suppressionCode({ name: "customers", kind: "email", values: ["ann@old.example"], skipped: 0, source: "c.csv" })}\nimport json\nclass C:\n    def __init__(s, v): s.v = v\n    def get_input(s, k): return s.v\nprint(json.dumps({k: handler(C(v)) for k, v in json.loads(${JSON.stringify(JSON.stringify(VALUES))}).items()}))\n`]);
const SAID = JSON.parse(py.stdout.toString()) as Record<State, Said>;

const tool = (actionPackageId: string, actionKey: string) => ({ nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId, actionKey }] });
const calls = (subworkflowId: string) => ({ nodeType: "subworkflow_call", subworkflowId });
const pin = (sourceNodeId: string, sourcePath: string, type = "string") => ({ type, sourceNodeId, sourcePath });
const REFERS = (to: Ref) => ({ type: "reference", expression: "{{who}}", sourceBindings: { who: { sourceNodeId: to.from, sourcePath: `$.${to.field}` } } });
const given = (n: ReturnType<typeof tool>, inputMappingConfig: Record<string, unknown>) => ({ ...n, tools: n.tools.map((x) => ({ ...x, inputMappingConfig })) });
const HANDLER = "def handler(context):\n    return {}\n";
const BODY: Record<Kind, (s: Step) => Record<string, unknown>> = {
  code: () => ({ nodeType: "code", code: HANDLER }),
  gives: () => ({ nodeType: "code", code: HANDLER, inputSchema: { email: pin("t1", "$.email") } }),
  // Nothing is pinned, and Clay gives a code step what ran before it all the same.
  reads: () => ({ nodeType: "code", code: 'def handler(context):\n    return {"who": context.get_input("email")}\n' }),
  stop: (s) => ({ nodeType: "code", code: 'def handler(context):\n    return {"clear": False, "reason": context.get_input("reason")}\n', inputSchema: { reason: pin(s.reads!, "$.reason") } }),
  stopkey: (s) => ({ nodeType: "code", code: 'def handler(context):\n    return {"who": context.get_input("key")}\n', inputSchema: { key: pin(s.reads!, "$.key") } }),
  list: (s) => ({ nodeType: "code", code: "", inputSchema: { email: pin(s.reads!, `$.${s.address}`) } }),
  rule: (s) => ({ nodeType: "conditional", conditionalMode: "rules", inputSchema: { listed: pin(s.reads!, `$.${FORMS[s.form!].on}`, "boolean"), fit: pin("t1", "$.fit", "boolean") },
    rulesConditionalConfig: { rules: [...(s.first ? [{ id: "x", condition: { type: "BinOp", dataPath: ["fit"], operator: "True" } }] : []), { id: "r", condition: { type: "GroupOp", combinationMode: FORMS[s.form!].mode, items: FORMS[s.form!].items.map(([path, operator, value]) => ({ type: "BinOp", dataPath: [path], operator, value })) } }] } }),
  maybe: () => ({ nodeType: "conditional", conditionalMode: "rules", inputSchema: { fit: pin("t1", "$.fit", "boolean") }, rulesConditionalConfig: { rules: [{ id: "r", condition: { type: "BinOp", dataPath: ["fit"], operator: "True" } }] } }),
  send: (s) => given(tool("pkg_x", "send-email"), { to: REFERS(s.to!), subject: { type: "static", value: "Hi" } }),
  crm: () => tool("d0c0a70d-7c1e-40de-b214-9d8d82672770", "create-object"),
  note: () => tool("pkg_clay", "slack-send-message-to-dm"),
  call: () => calls("wf_hidden"),
  inner: () => calls("wf_inner"),
  outer: () => calls("wf_outer"),
  deep: () => calls("wf_deep"),
  agent: () => ({ nodeType: "agent", agentPrompt: "Look the company up" }),
  audience: (s) => given(tool("b1ab3d5d-b0db-4b30-9251-3f32d8b103c1", "upsert-audiences-record"), { "lookupFields|email": REFERS(s.to!) }),
  result: () => ({ nodeType: "code", code: HANDLER }),
  // It returns an address of its own: whose, nobody can say.
  finds: () => ({ nodeType: "code", code: 'def handler(context):\n    return {"email": look(context)}\n' }),
  passes: (s) => ({ nodeType: "code", code: 'def handler(context):\n    return {"email": context.get_input("who")}\n', inputSchema: { who: pin(s.to!.from, `$.${s.to!.field}`) } }),
};
/** The functions whose steps can be read. `wf_hidden` can't. */
const PUBLISHED: Record<string, unknown> = {
  wf_inner: { nodes: [{ id: "a", name: "Tidy", nodeType: "code" }] },
  wf_outer: { nodes: [{ id: "a", name: "Tidy", nodeType: "code" }, { id: "b", name: "Mail", ...tool("pkg_x", "send-email") }] },
  wf_deep: { nodes: [{ id: "a", name: "Next", ...calls("wf_outer") }] },
};
const nameOf = (s: Step) => (s.kind === "result" ? `[GREENWARE] result ${s.id}` : s.id);
const graphOf = (d: Drawn) => ({
  nodes: d.steps.map((s): Node => ({
    id: s.id, name: nameOf(s), ...(BODY[s.kind](s) as { nodeType: string }),
    incomingEdges: s.from.map(({ id, route }) => ({ sourceNode: id, ...(route === "else" ? { isDefaultRoute: true } : route ? { ruleId: route } : {}) })),
  })),
  ...(d.outputs.length ? { outputRefs: Object.fromEntries(d.outputs.map((o, i) => [`out${i}`, { sourceNodeId: o.from, path: o.answer ? "$.clear" : "$.email" }])) } : {}),
});

/**
 * Where an address was first given, by the graph as it was drawn: a step that hands one on, and the key of a list step,
 * hold the address they took.
 */
function whose(d: Drawn, ref: Ref): string {
  const s = d.steps.find((x) => x.id === ref.from);
  if (s?.kind === "passes" && ref.field === "email") return whose(d, s.to!);
  return s?.kind === "list" && ref.field === "key" ? looksUp(d, s) : `${ref.from}.${ref.field}`;
}
const looksUp = (d: Drawn, list: Step): string => whose(d, { from: list.reads!, field: list.address! });
/** What a list step finds of the address it looks up. */
type Person = (list: Step) => State;

/**
 * Every path a run can take, for one person: the steps on it, in order. Only what is on the path has surely run. Steps
 * next to it may be later, so an answer that comes from one of those may be there or not.
 */
function* walks(d: Drawn, person: Person): Generator<Set<string>> {
  const steps = new Map(d.steps.map((s) => [s.id, s]));
  /** What a rule can find in the field it reads: the values possible, undefined for none. */
  const answers = (at: Step, path: string[]): Array<boolean | undefined> => {
    const ranList = path.lastIndexOf(at.reads!);
    const list = steps.get(at.reads!)!;
    const of = (state: State) => SAID[state][FORMS[at.form!].on];
    if (ranList < 0) return [of(person(list)), of("missing"), undefined];
    return path.slice(0, ranList).includes(list.reads!) ? [of(person(list))] : [of(person(list)), of("missing")];
  };
  const next = (from: string) => d.steps.flatMap((s) => s.from.filter((e) => e.id === from).map((e) => ({ to: s.id, route: e.route })));
  for (const start of d.triggers) yield* go([start]);
  function* go(path: string[]): Generator<Set<string>> {
    yield new Set(path);
    const at = steps.get(path.at(-1)!);
    const ways = new Set<string>(at?.kind === "rule" ? [] : ["r", "else"]);
    if (at?.kind === "rule") for (const a of answers(at, path)) {
      const { yes, no, none } = FORMS[at.form!];
      const holds = a === undefined ? none : a ? yes : no;
      if (holds !== false) ways.add("r");
      if (holds !== true) ways.add("else");
    }
    if (at?.first) ways.add("x");
    for (const e of next(path.at(-1)!)) {
      // Round a loop once more at most: a second time adds nothing new.
      if ((e.route === undefined || ways.has(e.route)) && path.filter((x) => x === e.to).length < 2) yield* go([...path, e.to]);
    }
  }
}

/** Steps that hand on something of the person, when they are the last one or an output is bound to them. */
const HOLDS: readonly Kind[] = ["gives", "reads", "stopkey", "list", "maybe", "rule", "finds", "passes"];
/** Steps that contact somebody. */
const REACHES: readonly Kind[] = ["send", "crm", "call", "outer", "deep", "agent", "audience"];
/** What reaches somebody on one path, and what gives the person back to whoever reads the results. */
function reached(d: Drawn, ran: Set<string>, notes: readonly string[]): string[] {
  const steps = d.steps.filter((s) => ran.has(s.id));
  const last = (s: Step) => d.fn && !d.steps.some((x) => x.from.some((e) => e.id === s.id));
  return [
    ...steps.filter((s) => REACHES.includes(s.kind) || (s.kind === "note" && !notes.includes(s.id)) || (s.kind === "result" && !d.fn) || (HOLDS.includes(s.kind) && last(s))).map((s) => s.id),
    ...d.outputs.filter((o) => !o.answer && (o.from.startsWith("t") || steps.some((s) => s.id === o.from && HOLDS.includes(s.kind)))).map((o) => `output of ${o.from}`),
  ];
}

/** What contacts somebody on one path at an address none of these list steps looked up, or at one nobody can tell. */
function strangers(d: Drawn, ran: Set<string>, lists: readonly Step[]): string[] {
  const known = new Set(lists.map((s) => looksUp(d, s)));
  return d.steps.filter((s) => ran.has(s.id) && REACHES.includes(s.kind) && !(s.to && known.has(whose(d, s.to)))).map((s) => `${s.id} (${s.to ? whose(d, s.to) : "somebody"})`);
}

const seeded = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const MORE: readonly Kind[] = ["code", "code", "finds", "passes", "gives", "reads", "stop", "stop", "stopkey", "maybe", "send", "send", "crm", "note", "note", "call", "inner", "inner", "outer", "deep", "agent", "audience", "result", "list", "rule"];
function draw(random: () => number): Drawn {
  const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(random() * xs.length)]!;
  const triggers = random() < 0.3 ? ["t1", "t2"] : ["t1"];
  const fn = random() < 0.4;
  const size = 3 + Math.floor(random() * 6);
  const steps: Step[] = [];
  const listAt = Math.floor(random() * Math.min(3, size - 2));
  const ruleAt = listAt + 1 + (random() < 0.25 ? 1 : 0);
  // One in five looks up a second address after the first, with a rule of its own.
  const second = random() < 0.2 ? ruleAt + 1 : NaN;
  for (let i = 0; i < size; i++) {
    const earlier = [...triggers, ...steps.map((s) => s.id)];
    const lists = steps.filter((s) => s.kind === "list").map((s) => s.id);
    // Before the list step mostly what stays inside Clay: anything else decides the graph by itself.
    const kind: Kind = i === listAt || i === second ? "list" : i === ruleAt || i === second + 1 ? "rule" : i < listAt && random() < 0.7 ? pick(["code", "gives", "inner", "maybe", "finds", "passes"] as const) : pick(MORE);
    if (["rule", "stop", "stopkey"].includes(kind) && !lists.length) continue;
    const reads = kind === "list" ? (random() < 0.7 ? "t1" : pick(earlier)) : ["rule", "stop", "stopkey"].includes(kind) ? (i === second + 1 ? lists.at(-1)! : pick(lists)) : undefined;
    // A message goes mostly to what a list step looked up, or to a copy of it; now and then to something else.
    const looked = steps.filter((s) => s.kind === "list");
    const copies = steps.filter((s) => s.kind === "passes" || s.kind === "finds");
    const some = looked.length ? pick(looked) : undefined;
    const to: Ref = copies.length && random() < 0.35 ? { from: pick(copies).id, field: "email" } : some && random() < 0.85 ? (random() < 0.3 ? { from: some.id, field: "key" } : { from: some.reads!, field: some.address! }) : { from: random() < 0.6 ? "t1" : pick(earlier), field: random() < 0.6 ? "email" : "email2" };
    // Mostly a chain, so that many graphs hold what they promise; sometimes a branch, a join or a second way in.
    const decides = steps.filter((s) => s.kind === "rule").at(-1)?.id;
    const from = new Set([kind === "rule" && random() < 0.8 ? reads! : ["note", "stop"].includes(kind) && decides && random() < 0.6 ? decides : random() < 0.6 ? earlier.at(-1)! : pick(earlier)]);
    while (random() < 0.25) from.add(pick(earlier));
    steps.push({ id: `n${i}`, kind, ...(reads ? { reads } : {}), ...(["send", "audience", "passes"].includes(kind) ? { to } : {}), ...(kind === "list" ? { list: random() < (i === second ? 0.5 : 0.85) ? "customers" as const : "partners" as const, address: random() < (i === second ? 0.2 : 0.8) ? "email" as const : "email2" as const } : {}),
      ...(kind === "rule" ? { form: random() < 0.75 ? "True" as const : pick(Object.keys(FORMS) as Array<keyof typeof FORMS>), first: random() < 0.1 } : {}),
      from: [...from].map((id) => {
        const before = steps.find((s) => s.id === id);
        return before && ["rule", "maybe"].includes(before.kind) && random() < 0.95 ? { id, route: before.first && random() < 0.4 ? "x" as const : (kind === "note" || kind === "stop") && random() < 0.7 ? "else" as const : i === second ? "r" as const : pick(["r", "else"] as const) } : { id };
      }) });
  }
  // Now and then a way back up.
  if (random() < 0.05 && steps.length > 2) steps[Math.floor(random() * (steps.length - 1))]!.from.push({ id: steps.at(-1)!.id });
  const outputs = fn && random() < 0.35 ? [...Array(1 + Math.floor(random() * 2))].map(() => {
    const lists = steps.filter((s) => s.kind === "list").map((s) => s.id);
    return random() < 0.5 ? { from: pick(lists), answer: true } : { from: pick([...steps.map((s) => s.id), "t1"]), answer: false };
  }) : [];
  return { triggers, steps, fn, outputs };
}

test("applies is never said of a random graph in which any path of a person the list doesn't clear reaches somebody", () => {
  // The step's own code clears one of these people.
  expect(Object.entries(SAID).filter(([, x]) => x.clear).map(([state]) => state)).toEqual(["clean"]);
  expect(Object.entries(SAID).filter(([, x]) => x.suppressed).map(([state]) => state)).toEqual(["listed"]);
  const random = seeded(762);
  // How many of each kind of graph it was said of, and of the ones it should be, how many it was.
  const seen = { applies: 0, functions: 0, readable: 0, reaches: 0, twoTriggers: 0, twoAddresses: 0, twoLists: 0, copied: 0, stranger: 0, aside: 0, bound: 0, results: 0, loops: 0, missed: 0, kept: 0 };
  for (let i = 0; i < 60_000; i++) {
    const d = draw(random);
    const graph = graphOf(d);
    const steps = d.steps.filter((s) => s.kind === "list");
    const as = (s: Step) => ({ id: s.id, fields: ["email"] });
    const loop = d.steps.some((s) => s.from.some((e) => d.steps.findIndex((x) => x.id === e.id) >= d.steps.indexOf(s)));
    if (loop) seen.loops++;
    for (const name of LISTS) {
      const lists = steps.filter((s) => s.list === name);
      if (!lists.length) continue;
      const said: ListPaths = listPaths(graph, lists.map(as), { ...(d.fn ? { members: d.steps.map((s) => s.id) } : {}), called: (id) => PUBLISHED[id] ?? null, every: steps.map(as) });
      const bad = (["blank", "missing", "unreadable"] as const)[i % 3]!;
      const looked = [...new Set(lists.map((s) => looksUp(d, s)))];
      // The other list clears everybody, or nobody.
      const others: State[] = lists.length < steps.length ? ["clean", bad] : ["clean"];
      const cleared: Person[] = others.map((other) => (s) => (s.list === name ? "clean" : other));
      // Everyone with one address that this list looks up and doesn't clear, whatever the others are.
      const people: Array<[string, Person]> = looked.flatMap((address) => (["listed", bad] as const).flatMap((state) => others.map((other): [string, Person] => [`${address} ${state}, ${other} on the other list`, (s) => (s.list !== name ? other : looksUp(d, s) === address ? state : "clean")])));
      // What Verify needs no test run of: nobody gets there whom every list clears, and it reaches nobody. Whatever it says of the list.
      if (said.aside.length) {
        for (const ran of walks(d, () => "clean")) for (const id of said.aside) if (ran.has(id)) throw new Error(`graph ${i}: "${name}" leaves ${id} untested, and somebody it clears gets there: ${JSON.stringify(d)}`);
        const contacts = reached(d, new Set(said.aside), d.steps.filter((s) => s.kind === "note").map((s) => s.id)).filter((x) => !x.startsWith("output of t"));
        if (contacts.length) throw new Error(`graph ${i}: "${name}" leaves ${contacts.join(", ")} untested, which reaches somebody: ${JSON.stringify(d)}`);
        if (!said.applies) seen.aside++;
      }
      const strange = () => cleared.flatMap((p) => [...walks(d, p)].flatMap((ran) => strangers(d, ran, lists)));
      if (said.applies) {
        for (const [who, person] of people) for (const ran of walks(d, person)) {
          const wrong = reached(d, ran, said.reaches);
          if (wrong.length) throw new Error(`graph ${i}: "${name}" applies, and a path of ${who} gets to ${wrong.join(", ")}: ${JSON.stringify(d)}`);
        }
        const wrong = strange();
        if (wrong.length) throw new Error(`graph ${i}: "${name}" applies, and ${wrong[0]} is contacted, whom it never looked up: ${JSON.stringify(d)}`);
        // A note it names is one that nobody gets to who was cleared.
        const go = new Set(said.reaches.length ? [...walks(d, () => "clean")].flatMap((ran) => [...ran]) : []);
        for (const id of said.reaches) expect([i, id, go.has(id)]).toEqual([i, id, false]);
        seen.applies++;
        if (d.fn) seen.functions++;
        if (d.steps.some((s) => s.kind === "inner")) seen.readable++;
        if (said.reaches.length) seen.reaches++;
        if (d.outputs.length) seen.bound++;
        if (d.steps.some((s) => s.kind === "result") && !d.fn) seen.results++;
        if (looked.length > 1) seen.twoAddresses++;
        if (lists.length < steps.length) seen.twoLists++;
        if (d.steps.some((s) => ["send", "audience"].includes(s.kind) && (s.to!.field === "key" || d.steps.some((x) => x.id === s.to!.from && x.kind === "passes")))) seen.copied++;
        if (d.triggers.length > 1 && d.steps.some((s) => s.from.some((e) => e.id === "t2"))) seen.twoTriggers++;
      }
      // A list step without its address, or a rule without its list, stops people for no reason: Gate B says to look at that too.
      const clean = [...walks(d, () => "clean")];
      const starved = loop || clean.some((ran) => d.steps.some((s) => ["list", "rule"].includes(s.kind) && ran.has(s.id) && !ran.has(s.reads!)));
      const asked = d.steps.every((s) => s.kind !== "rule" || s.form === "True"); // the one way that also stops a missing answer
      if (starved || !asked || people.some(([, p]) => [...walks(d, p)].some((ran) => reached(d, ran, []).length)) || !clean.some((ran) => reached(d, ran, []).length)) continue;
      // Everyone it doesn't clear is kept out. The one question left is whom the others' messages go to.
      if (strange().length) seen.stranger++;
      else seen[said.applies ? "kept" : "missed"]++;
    }
  }
  // It isn't right by saying no to everything: of the graphs that keep them all out, and let others through, most apply.
  expect(seen.applies).toBeGreaterThan(1000);
  expect(Math.min(seen.functions, seen.readable, seen.reaches, seen.twoTriggers, seen.bound, seen.results, seen.loops, seen.twoLists, seen.copied, seen.stranger, seen.aside)).toBeGreaterThan(50);
  expect(seen.twoAddresses).toBeGreaterThan(20);
  expect(seen.kept / (seen.kept + seen.missed)).toBeGreaterThan(0.95);
}, 120_000);
