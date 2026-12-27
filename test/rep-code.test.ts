import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { hiddenInWrite } from "../src/core/private-data.ts";
import { BUILT_GRAPH, writeBuiltGraph } from "../src/core/built-graph.ts";
import { contentChanges } from "../src/core/graph-diff.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { REP_CODE_LEFT_OUT, REP_STEPS } from "../src/core/rep-code.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// A made-up rep list, as the code step core/reps.ts makes of one.
const REPS = ["Riley Novak", "riley@acme.example", "Sam Idris", "sam.idris@acme.example", "0055g00000AbCdE"];
const CODE = `# [GREENWARE] who gets this\nCRM = True\nREPS = {\n    # owner ID: who gets it\n    "0055g00000AbCdE": ("0055g00000AbCdE", "riley@acme.example", "Riley Novak", "Sam Idris", ""),\n    "71": ("71", "sam.idris@acme.example", "Sam Idris", "", ""),\n}\n\ndef handler(context):\n    return {}\n`;
const none = (text: string) => expect(REPS.filter((x) => text.includes(x))).toEqual([]);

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
  expect(REP_CODE_LEFT_OUT).toContain("code left out: it holds the client's rep list, and Greenware writes this step again from that list");
  // Copied back into Clay by mistake, it is refused.
  expect(hiddenInWrite(["workflows", "nodes", "update", "--code", REP_CODE_LEFT_OUT], t.f.root)).toBe("--code");
});

test("a change to a rep step is told without its code", () => {
  const node = (code: string) => ({ id: "wfn_2", name: REP_STEPS[1], code });
  // The list first, so that a cut after 80 characters would still show it.
  expect(contentChanges(node(`REPS = ["Riley Novak", "riley@acme.example"]`), node(`REPS = ["Sam Idris", "sam.idris@acme.example"]`))).toEqual(["a hidden value in `code` changed"]);
  none(contentChanges({ ...node(CODE), name: "Who?" }, { ...node("x"), name: "Who?" }).join());
});

// core/reps.ts comes with ORCHID-772 (#369). Once both are in one branch this runs, on the names and the code it really has.
const reps = join(import.meta.dir, "../src/core/reps.ts");
test.skipIf(!existsSync(reps))("the steps are the ones core/reps.ts names, and none of its code is kept", async () => {
  const { WHO_NODE, FIND_NODE, whoCode } = (await import(reps)) as { WHO_NODE: string; FIND_NODE: string; whoCode: (reps: unknown[], asksCrm?: boolean) => string };
  expect([...REP_STEPS]).toEqual([WHO_NODE, FIND_NODE] as never);
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "route to reps", { id: "p-01" });
  const rep = { ownerId: "0055g00000AbCdE", name: "Riley Novak", email: "riley@acme.example", status: "active", by: "sam", at: "2026-01-01T00:00:00.000Z" };
  const nodes = [WHO_NODE, FIND_NODE, "Who?"].flatMap((name) => [true, false].map((crm) => ({ id: `${name}${crm}`, name, code: whoCode([rep], crm) })));
  writeBuiltGraph(t.f, ref, { workflowId: "wf_1", snapshotId: "snap_1" }, { nodes });
  none(readFileSync(join(playDir(t.f, ref), BUILT_GRAPH), "utf8"));
});
