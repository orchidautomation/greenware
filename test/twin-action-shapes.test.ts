import { afterEach, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin, twinCatalog } from "../src/clay/twin.ts";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** The twin's action schemas against the real shapes this repository records (ORCHID-737): the next drift fails here. */

let t: TempFactory;
beforeEach(() => { t = tempFactory(); });
afterEach(() => t.cleanup());

interface Shape { required: string[]; optional: string[]; refused: string[] }
const recorded = JSON.parse(readFileSync(join(PACKAGE_ROOT, "fixtures", "twin", "recorded-action-shapes.json"), "utf8")) as { source: string; actions: Record<string, Shape>; unrecorded: Record<string, string> };
type Mapping = Record<string, { type: string; value?: unknown }>;

/** `lookupFields|domain` → `lookupFields|<field>`; the lists of fields keep their names. */
const generic = (key: string) => (/^(\w+)\|(?!selected|fieldsToFilterBy$|segmentIds$)/.test(key) ? key.replace(/\|.*/, "|<field>") : key);

interface Param { name: string; type?: string; required?: boolean; typeSettings?: { elements?: Param[] } }
function inputsOf(params: Param[]): { required: string[]; optional: string[] } {
  const all = params.flatMap((p) => (p.type === "grouped" ? [...(p.typeSettings?.elements ?? []), { name: `${p.name}|<field>`, required: false }] : [p]));
  return { required: all.filter((p) => p.required).map((p) => p.name).sort(), optional: all.filter((p) => !p.required).map((p) => p.name).sort() };
}

/** Every `inputMappingConfig` the recorded source gives an action, from its JSON blocks. */
function examples(actionKey: string): Mapping[] {
  const blocks = [...readFileSync(join(PACKAGE_ROOT, recorded.source), "utf8").matchAll(/```json\n([\s\S]*?)```/g)].map((m) => m[1]!);
  const found: Mapping[] = [];
  const walk = (v: unknown): void => {
    if (typeof v !== "object" || v === null) return;
    const o = v as Record<string, unknown>;
    if (o.actionKey === actionKey && o.inputMappingConfig) found.push(o.inputMappingConfig as Mapping);
    Object.values(o).forEach(walk);
  };
  for (const block of blocks) {
    try {
      walk(JSON.parse(block));
    } catch {
      // A block with several objects or an ellipsis isn't one example.
    }
  }
  return found;
}

function clay(...args: string[]) {
  const r = new ClayTwin(t.f.root).exec(args, t.f.root)!;
  return { code: r.exitCode, json: r.stdout ? JSON.parse(r.stdout) : undefined, error: r.stderr ? (JSON.parse(r.stderr).error as { code: string; message: string }) : undefined };
}

/** What `graph validate` says of a one-node workflow calling the action with this mapping. */
function problems(actionKey: string, inputMappingConfig: object): string[] {
  const wf = clay("workflows", "create", "--name", "Shapes").json.id as string;
  const trigger = clay("workflows", "triggers", "create", wf, "--input", '{"triggerType":"manual"}').json;
  clay("workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "tool", name: "Step", tools: [{ toolType: "clay_action", actionKey, actionPackageId: "pkg_clay", inputMappingConfig }], incomingEdges: [{ sourceNode: trigger.workflowNodeId }] }));
  return (clay("workflows", "graph", "validate", wf).json.errors as { message: string }[]).map((e) => e.message);
}

test("every action in the twin's catalog has a recorded shape or says it has none", () => {
  const known = [...Object.keys(recorded.actions), ...Object.keys(recorded.unrecorded)];
  expect(twinCatalog().actions.filter((a) => !a.recorded).map((a) => a.actionKey).filter((k) => !known.includes(k))).toEqual([]);
});

for (const [actionKey, shape] of Object.entries(recorded.actions)) {
  test(`${actionKey}: the twin's schema has the recorded inputs, and the recording has its source's`, () => {
    const schema = clay("workflows", "actions", "schema", "pkg_clay", actionKey).json;
    expect(inputsOf(schema.inputParameters)).toEqual({ required: [...shape.required].sort(), optional: [...shape.optional].sort() });
    const found = examples(actionKey);
    expect(found.length).toBeGreaterThan(0);
    for (const mapping of found) {
      const keys = [...new Set(Object.keys(mapping).map(generic))];
      expect(keys.filter((k) => ![...shape.required, ...shape.optional].includes(k))).toEqual([]);
      expect(shape.required.filter((k) => !keys.includes(k))).toEqual([]);
      expect(problems(actionKey, mapping)).toEqual([]);
    }
  });

  if (shape.refused.length) test(`${actionKey}: the twin refuses a node with an input Clay doesn't have, by name`, () => {
    for (const name of shape.refused) {
      expect(problems(actionKey, { ...examples(actionKey)[0], [name]: { type: "static", value: "domain" } }).join()).toContain(`"${name}"`);
    }
  });
}

test("a Write to Audiences node with match_key says which inputs to use instead", () => {
  const said = problems("upsert-audiences-record", { entity_type: { type: "static", value: "companies" }, match_key: { type: "static", value: "domain" } }).join("\n");
  expect(said).toContain('maps "match_key", an input Clay does not have');
  expect(said).toContain("lookupFields|selectedLookupFields");
  expect(said).toContain('does not map required input "recordFields|selectedRecordFields"');
});

test("every selected field needs its binding, entityType is Clay's word, and writeMode is accepted", () => {
  const good = examples("upsert-audiences-record")[0]!;
  const { "lookupFields|domain": _domain, ...unbound } = good;
  expect(problems("upsert-audiences-record", unbound)).toEqual([expect.stringContaining('selects "domain" in lookupFields|selectedLookupFields without binding lookupFields|domain')]);
  expect(problems("upsert-audiences-record", { ...good, entityType: { type: "static", value: "companies" } })).toEqual([expect.stringContaining('"ACCOUNT" or "CONTACT"')]);
  expect(problems("upsert-audiences-record", { ...good, "recordFields|writeMode|icp_category": { type: "static", value: "always_write_including_blanks" } })).toEqual([]);
});

test("update-audiences-record has no recorded inputs: its schema is twin_unsupported, and match_key on it is still refused by name", () => {
  expect(clay("workflows", "actions", "schema", "pkg_clay", "update-audiences-record")).toMatchObject({ code: 80, error: { code: "twin_unsupported" } });
  const said = problems("update-audiences-record", { match_key: { type: "static", value: "domain" } }).join("\n");
  expect(said).toContain('"match_key"');
  expect(said).toContain("does not model update-audiences-record");
});
