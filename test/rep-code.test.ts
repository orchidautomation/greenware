import { afterEach, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hiddenInWrite } from "../src/core/private-data.ts";
import { BUILT_GRAPH, writeBuiltGraph } from "../src/core/built-graph.ts";
import { contentChanges } from "../src/core/graph-diff.ts";
import { clientDir } from "../src/core/factory.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { REP_CODE_LEFT_OUT, REP_STEPS, repsOf, withoutRepCode } from "../src/core/rep-code.ts";
import { FIND_NODE, type Rep, WHO_NODE, whoCode } from "../src/core/reps.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// A made-up rep list, as the code step core/reps.ts makes of one.
const REPS = ["Riley Novak", "riley@acme.example", "Sam Idris", "sam.idris@acme.example", "0055g00000AbCdE"];
const CODE = `# [GREENWARE] who gets this\nCRM = True\nREPS = {\n    # owner ID: who gets it\n    "0055g00000AbCdE": ("0055g00000AbCdE", "riley@acme.example", "Riley Novak", "Sam Idris", ""),\n    "71": ("71", "sam.idris@acme.example", "Sam Idris", "", ""),\n}\n\ndef handler(context):\n    return {}\n`;
const none = (text: string) => expect(REPS.filter((x) => text.includes(x))).toEqual([]);

const nobody = () => false;

let t: TempFactory;
afterEach(() => t?.cleanup());

test("the record of what was built has the rep steps and their wiring, and says their code comes from the rep list", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "route to reps", { id: "p-01" });
  const step = (id: string, name: string, more: object = { code: CODE }) => ({ id, name, nodeType: "code", inputSchema: { properties: { owner_id: { sourcePath: "$.owner_id" } } }, ...more });
  const plain = step("wfn_5", "Score", { code: "def handler(context):\n    return {'who': '[GREENWARE] who gets this'}\n" });
  const nodes = [
    step("wfn_1", REP_STEPS[1]),
    step("wfn_2", REP_STEPS[0]),
    step("wfn_3", `${REP_STEPS[0]}: renewals`, { config: { code: CODE.split("\n").slice(1).join("\n") } }), // without its first line, one level in
    step("wfn_4", "Who?"), // renamed
    plain,
  ];
  writeBuiltGraph(t.f, ref, { workflowId: "wf_1", snapshotId: "snap_1" }, { summary: { edges: [{ id: "wfe_1", sourceNodeId: "wfn_1", targetNodeId: "wfn_2" }] }, nodes });
  const text = readFileSync(join(playDir(t.f, ref), BUILT_GRAPH), "utf8");
  none(text);
  const built = JSON.parse(text) as { nodes: Record<string, unknown>[]; edges: unknown[] };
  expect(built.nodes.map((n) => n.name)).toEqual(nodes.map((n) => n.name));
  expect(built.nodes[1]).toMatchObject({ id: "wfn_2", code: REP_CODE_LEFT_OUT, inputSchema: { properties: { owner_id: { sourcePath: "$.owner_id" } } } });
  expect(built.nodes[2]).toMatchObject({ config: { code: REP_CODE_LEFT_OUT } });
  expect(built.nodes[4]).toEqual(plain);
  expect(built.edges).toHaveLength(1);
  expect(REP_CODE_LEFT_OUT).toContain("code left out, because it may name people");
  // Copied back into Clay by mistake, it is refused.
  expect(hiddenInWrite(["workflows", "nodes", "update", "--code", REP_CODE_LEFT_OUT], t.f.root)).toBe("--code");
});

test("a change to a rep step is told without its code", () => {
  const node = (code: string) => ({ id: "wfn_2", name: REP_STEPS[1], code });
  // The list first, so that a cut after 80 characters would still show it.
  const changes = (a: object, b: object, reps = nobody) => contentChanges(a as never, b as never, reps);
  expect(changes(node(`REPS = ["Riley Novak", "riley@acme.example"]`), node(`REPS = ["Sam Idris", "sam.idris@acme.example"]`))).toEqual(["a hidden value in `code` changed"]);
  none(changes({ ...node(CODE), name: "Who?" }, { ...node("x"), name: "Who?" }).join());
  // One side is enough: renamed since, its first line taken out, or its code changed to something gw doesn't know.
  const bare = CODE.split("\n").slice(1).join("\n").replace("REPS = {", "PEOPLE = {").replaceAll("005", "X05").replaceAll("@acme.example", " at acme");
  for (const [a, b] of [[node(CODE), { ...node(bare), name: "Who?" }], [{ ...node(bare), name: "Who?" }, node(CODE)], [{ ...node(CODE), name: "Who?" }, { ...node(bare), name: "Who?" }]] as const) {
    expect(changes(a, b).filter((x) => x.includes("code"))).toEqual(["a hidden value in `code` changed"]);
    none(changes(a, b).join());
  }
});

test("a rep step is known by its name, its first line, its REPS, or anyone on the client's list", () => {
  t = tempFactory();
  const dir = join(clientDir(t.f, "acme"), "reps");
  mkdirSync(dir, { recursive: true });
  const list = (text: string) => writeFileSync(join(dir, "reps.json"), text);
  const reps = [{ ownerId: "0055g00000AbCdEAAX", name: "Riley Novak", email: "riley@acme.example", status: "active" }, { ownerId: "71", name: "Sam Idris", email: null, status: "left" }];
  const kept = (node: object) => withoutRepCode([node as Record<string, unknown>], repsOf(t.f, "acme"))[0]!.code !== REP_CODE_LEFT_OUT;
  const plain = "def handler(context):\n    return {'score': 71000, 'by': 'Grace Sample'}";

  // With no list on this computer.
  for (const name of [`${REP_STEPS[0]} (copy)`, `Copy of ${REP_STEPS[1]}`, `${REP_STEPS[0].toUpperCase()}: renewals`]) expect(kept({ name, code: plain })).toBe(false);
  for (const code of [`# ${REP_STEPS[0]}\npass`, 'REPS = {\n "a": 1}', 'REPS: dict = {"a": 1}', "REPS = dict(a=1)", "who = '0055g00000ZyXwV'", "send_to = 'pat@acme.example'"]) expect(kept({ name: "Who?", code })).toBe(false);
  expect(kept({ name: "Score", code: plain })).toBe(true);

  list(JSON.stringify({ reps }));
  for (const code of ["x = 'Riley Novak'", "x = 'NOVAK, RILEY'", "first, last = 'Riley', 'Novak'", "x = 'Riley\\u0020Novak'", "x = 'riley at acme'; y = '0055g00000AbCdE'", 'owners = {"71": 1}', "# Sam  Idris left"]) expect([code, kept({ name: "Who?", code })]).toEqual([code, false]);
  expect(kept({ name: "Score", code: plain })).toBe(true);
  // What a person wrote about a step stays, in a rep step too.
  expect(withoutRepCode([{ name: REP_STEPS[0], description: "asks Riley Novak", code: CODE }], repsOf(t.f, "acme"))[0]).toEqual({ name: REP_STEPS[0], description: "asks Riley Novak", code: REP_CODE_LEFT_OUT });

  // A list nobody can read could name anyone.
  list("{ cut short");
  expect(kept({ name: "Score", code: plain })).toBe(false);
  // That is a reason to leave out code, not what else the step says; and no reason in a play that hands nothing to reps.
  const score = { name: "Score", code: plain, prompt: "Score the company, or ask ops@acme.example", description: "scores" };
  expect(withoutRepCode([score], repsOf(t.f, "acme"))[0]).toEqual({ ...score, code: REP_CODE_LEFT_OUT });
  const ref = createPlay(t.f, "acme", "score the companies", { id: "p-01" });
  writeBuiltGraph(t.f, ref, { workflowId: "wf_1", snapshotId: "snap_1" }, { nodes: [{ id: "wfn_1", ...score, prompt: "Score the company" }] });
  expect(JSON.parse(readFileSync(join(playDir(t.f, ref), BUILT_GRAPH), "utf8"))).toEqual({ workflowId: "wf_1", snapshotId: "snap_1", triggers: [], nodes: [{ id: "wfn_1", ...score, prompt: "Score the company" }], edges: [] });
});

test("the steps are the ones core/reps.ts names, and none of its code is kept", () => {
  expect([...REP_STEPS]).toEqual([WHO_NODE, FIND_NODE]);
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "route to reps", { id: "p-01" });
  const rep = { ownerId: "0055g00000AbCdE", name: "Riley Novak", email: "riley@acme.example", status: "active", by: "sam", at: "2026-01-01T00:00:00.000Z" };
  const nodes = [WHO_NODE, FIND_NODE, "Who?"].flatMap((name) => [true, false].map((crm) => ({ id: `${name}${crm}`, name, code: whoCode([rep as unknown as Rep], crm) })));
  writeBuiltGraph(t.f, ref, { workflowId: "wf_1", snapshotId: "snap_1" }, { nodes });
  none(readFileSync(join(playDir(t.f, ref), BUILT_GRAPH), "utf8"));
});
