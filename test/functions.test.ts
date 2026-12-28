import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { anyCase, BUN_PATH_CONFIGS, clientDir, loadClient } from "../src/core/factory.ts";
import { catalogPath, collectFunctions, type FunctionCatalog, functionRef, shortlistArgs, shortlistFunctions, validateShortlist } from "../src/core/functions.ts";
import { validateStage } from "../src/core/validate.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { AGENT_CONFIG_FILES, BUN_PLANT_FILES } from "../src/runner/stage-policy.ts";
import { fakeClayBin, type TempFactory, tempFactory, callRecord } from "./helpers.ts";

// The live-mode tests below run a fake `clay` subprocess; bun's 5 s default is tight on a busy machine.
setDefaultTimeout(30_000);

let t: TempFactory;
const originalBin = process.env.GW_CLAY_BIN;
afterEach(() => {
  t?.cleanup();
  delete process.env.GW_FUNCTIONS_SCENARIO;
  if (originalBin === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = originalBin;
});

/** The `functions get` references the client's ledger recorded, in call order. */
const getsInLedger = (): string[] =>
  readFileSync(join(clientDir(t.f, "acme"), "ledger.jsonl"), "utf8")
    .trim()
    .split("\n").filter(callRecord)
    .map((l) => JSON.parse(l) as { args: string[] })
    .filter((e) => e.args[0] === "functions" && e.args[1] === "get")
    .map((e) => e.args[2]!)
    .sort();

const catalog = (ids: string[]): FunctionCatalog => ({
  collectedAt: "2026-11-27T00:00:00Z",
  workspaceId: "ws_demo",
  functions: ids.map((id) => ({ id, name: id, kind: "table_function", source: "custom", description: null, createdAt: null, inputs: [], outputs: [] })),
});

const entry = (title: string, id: string) => `### ${title}\n- Id: \`${id}\`\n- Does: x\n- Use when: y\n- Covers: company resolution\n`;
const shortlist = (use: string, dont = "None.") =>
  `# X: function shortlist\n\n## Use these\n${use}\n## Candidates\nNone.\n\n## Don't use\n${dont}\n\n## Gaps\n- none\n\n## Sources\n- clay functions list\n`;

test("collectFunctions reads the catalog with inputs (required marked) and outputs, ids bare", async () => {
  t = tempFactory();
  const c = await collectFunctions(t.f, loadClient(t.f, "acme"), join(t.f.root, "detail"));
  expect(c.functions).toEqual([
    expect.objectContaining({ id: "t_suppress", name: "suppression_check", source: "custom", inputs: ["domain*"], outputs: ["suppressed", "reason"] }),
    expect.objectContaining({ id: "wf_twinfn_route", kind: "workflow_function", name: "route_to_owner", inputs: ["domain*"], outputs: ["owner_email", "owner_name", "territory"] }),
  ]);
  expect(c.functions.filter((x) => x.error)).toEqual([]);
  expect(JSON.parse(readFileSync(join(t.f.root, "detail", "t_suppress.json"), "utf8")).id).toBe("t_suppress");
  expect(JSON.parse(readFileSync(join(t.f.root, "detail", "wf_twinfn_route.json"), "utf8")).outputs).toEqual(["owner_email", "owner_name", "territory"]);
  // GitHub #152: a workflow function is read as workflow:<id>; a table function keeps its bare id.
  expect(getsInLedger()).toEqual(["t_suppress", "workflow:wf_twinfn_route"]);
});

test("functionRef: workflow functions read as workflow:<id>, table functions by their bare id", () => {
  expect(functionRef({ id: "wf_abc123", kind: "workflow_function" })).toBe("workflow:wf_abc123");
  expect(functionRef({ id: "wf_abc123", kind: "unknown" })).toBe("workflow:wf_abc123"); // the wf_ prefix alone is enough
  expect(functionRef({ id: "x_abc123", kind: "workflow_function" })).toBe("workflow:x_abc123"); // so is the kind
  expect(functionRef({ id: "workflow:wf_abc123" })).toBe("workflow:wf_abc123"); // never doubled
  expect(functionRef({ id: "t_abc123", kind: "table_function" })).toBe("t_abc123");
  expect(functionRef({ id: "function:t_abc123", kind: "table_function" })).toBe("t_abc123");
});

test("the twin reads a workflow function only as workflow:<id>, like Clay CLI 1.23.0", () => {
  t = tempFactory();
  const get = (ref: string) => clayx(["functions", "get", ref], { factory: t.f, client: loadClient(t.f, "acme"), stage: "human", mode: "twin" });
  const wf = get("workflow:wf_twinfn_route");
  expect(wf.exitCode).toBe(0);
  expect(Object.keys((wf.json as { outputSchema: { properties: object } }).outputSchema.properties)).toEqual(["owner_email", "owner_name", "territory"]);
  expect(get("wf_twinfn_route").exitCode).toBe(6); // the bare id is not_found
  expect(get("workflow:t_suppress").exitCode).toBe(6); // workflow: never reads a table function
  expect(get("t_suppress").exitCode).toBe(0);
  expect(get("function:t_suppress").exitCode).toBe(0);
});

test("a workflow function whose workflow:<id> read fails is still listed, with its error and no contract", async () => {
  t = tempFactory();
  t.f.config.clay = "live";
  const list = JSON.stringify({ workspace: { id: "ws_demo" }, data: [{ id: "wf_live1", name: "enrich_account", kind: "workflow_function" }, { id: "function:t_live2", name: "suppress", kind: "table_function" }] });
  const table = JSON.stringify({ workspace: { id: "ws_demo" }, id: "function:t_live2", inputSchema: { properties: { domain: {} }, required: ["domain"] }, outputSchema: { properties: { suppressed: {} } } });
  const notFound = JSON.stringify({ error: { code: "not_found", message: "Function workflow:wf_live1 does not exist" } });
  process.env.GW_CLAY_BIN = fakeClayBin(
    t.f.root,
    `  "functions list") echo '${list}';;\n  "functions get") if [ "$3" = "t_live2" ]; then echo '${table}'; else echo '${notFound}' >&2; exit 6; fi;;`,
  );
  const c = await collectFunctions(t.f, loadClient(t.f, "acme"));
  expect(c.functions).toEqual([
    expect.objectContaining({ id: "wf_live1", kind: "workflow_function", inputs: [], outputs: [], error: "functions get failed (exit 6)" }),
    expect.objectContaining({ id: "t_live2", inputs: ["domain*"], outputs: ["suppressed"] }),
  ]);
  expect(c.functions[1]!.error).toBeUndefined();
  const gets = readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").split("\n").filter((l) => l.startsWith("functions get")).sort();
  expect(gets).toEqual(["functions get t_live2", "functions get workflow:wf_live1"]);
});

test("functions.json, which git takes, has no address and no phone number in what a function is described as", async () => {
  t = tempFactory();
  t.f.config.clay = "live";
  const say = (x: object) => `echo '${JSON.stringify({ workspace: { id: "ws_demo" }, ...x })}'`;
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `  "functions list") ${say({ data: [{ id: "t_1", name: "score", kind: "table_function", description: "Ask jo@northwind.example or 415-555-0132 first" }, { id: "t_2", name: "route", kind: "table_function" }] })};;\n  "functions get") ${say({ description: "Kept by jo@northwind.example" })};;`);
  const c = await collectFunctions(t.f, loadClient(t.f, "acme"));
  expect(c.functions.map((x) => x.description)).toEqual(["Ask [hidden-by-greenware: email] or [hidden-by-greenware: phone number] first", "Kept by [hidden-by-greenware: email]"]);
});

test("a valid shortlist places every catalog function, alone or grouped", () => {
  const text = shortlist(entry("Resolve", "t_aaaaaaaa"), "### Old copies\n- Ids: `t_bbbbbbbb`, `function:t_cccccccc`\n- Why not: superseded by Resolve\n");
  expect(validateShortlist(text, catalog(["t_aaaaaaaa", "t_bbbbbbbb", "t_cccccccc"]))).toEqual([]);
});

test("the shortlist validator catches left-out, invented and under-specified entries", () => {
  const errs = validateShortlist(
    shortlist(`${entry("Resolve", "t_aaaaaaaa")}### Made up\n- Id: \`t_zzzzzzzz\`\n- Does: x\n- Use when: y\n- Covers: z\n### Thin\n- Id: \`t_bbbbbbbb\`\n- Does: x\n`),
    catalog(["t_aaaaaaaa", "t_bbbbbbbb", "t_cccccccc"]),
  );
  expect(errs).toContain('functions.md: "Made up" names t_zzzzzzzz, which is not in the workspace\'s function catalog');
  expect(errs).toContain('functions.md: "Thin" (Use these) needs a "- Use when:" line');
  expect(errs.some((e) => e.includes("leaves out 1 catalog function") && e.includes("t_cccccccc"))).toBe(true);
  expect(validateShortlist("# x\n", catalog([])).length).toBe(5); // every heading missing
});

test("shortlisting installs functions.md and the catalog; a hand-edited shortlist is never overwritten", async () => {
  t = tempFactory();
  const r = await shortlistFunctions(t.f, "acme");
  expect(r.installed).toBe("functions.md");
  expect(readFileSync(r.path, "utf8")).toBe(readFileSync(join(SCRIPTED_DIR, "functions", "functions.md"), "utf8"));
  expect(JSON.parse(readFileSync(catalogPath(t.f, "acme"), "utf8")).functions[0].id).toBe("t_suppress");
  // Same catalog, untouched shortlist: the agent is skipped. --force rewrites it in place.
  expect((await shortlistFunctions(t.f, "acme")).installed).toBe("unchanged");
  expect((await shortlistFunctions(t.f, "acme", { force: true })).installed).toBe("functions.md");
  // Once a human edits it, the next run proposes instead.
  writeFileSync(r.path, `${readFileSync(r.path, "utf8")}\n<!-- never call the Octave copy -->\n`);
  const again = await shortlistFunctions(t.f, "acme");
  expect(again.installed).toBe("functions.proposed.md");
  expect(readFileSync(r.path, "utf8")).toContain("never call the Octave copy");
});

test("an invalid shortlist fails after one retry and installs nothing", async () => {
  t = tempFactory();
  process.env.GW_FUNCTIONS_SCENARIO = "functions-invalid"; // names an id the workspace doesn't have
  await expect(shortlistFunctions(t.f, "acme")).rejects.toThrow("t_madeup123, which is not in the workspace's function catalog");
  expect(existsSync(join(clientDir(t.f, "acme"), "functions.md"))).toBe(false);
  expect(existsSync(catalogPath(t.f, "acme"))).toBe(false);
});

test("the shortlist agent gets files only: no shell, no web, no MCP", () => {
  t = tempFactory();
  const args = shortlistArgs(t.f, "sonnet");
  expect(args[args.indexOf("--tools") + 1]).toBe("Read,Write,Edit,Glob,Grep");
  expect(args).toContain("--restricted");
  expect(args).toContain("--strict-mcp-config");
  expect(args.join(" ")).not.toContain("WebFetch");
  const denied = args[args.indexOf("--disallowedTools") + 1]!.split(",");
  for (const p of ["clients/**", ".greenware/**", "factory.yaml", "plays/**"]) {
    expect(denied).toContain(`Read(/${t.f.root}/${p})`);
    expect(denied).toContain(`Edit(/${t.f.root}/${p})`);
  }
  expect(denied.some((x) => x.startsWith("Write("))).toBe(false);
  // Its work folder is under onboarding/: nothing there may change what Bun runs (any letter case) or steer a later agent.
  const work = (p: string) => `Edit(/${t.f.root}/onboarding/**/${p})`;
  for (const p of [...BUN_PLANT_FILES, ...BUN_PATH_CONFIGS.map(anyCase), "factory.yaml", ...AGENT_CONFIG_FILES]) expect(denied).toContain(work(p));
});

test("plan validation rejects function ids that aren't in the client's catalog", () => {
  t = tempFactory();
  const dir = join(t.f.root, "play");
  mkdirSync(join(dir, ".greenware", "context", "client"), { recursive: true });
  const plan = readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "plan.md"), "utf8");
  writeFileSync(join(dir, "plan.md"), plan);
  writeFileSync(join(dir, "workflow.mmd"), "flowchart LR\n a --> b\n");
  writeFileSync(join(dir, "prereqs.json"), readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "prereqs.json")));
  // Without a catalog, there are no known IDs to check against.
  expect(validateStage("plan", dir, t.f.config)).toEqual([]);
  writeFileSync(join(dir, ".greenware", "context", "client", "functions.json"), JSON.stringify(catalog(["t_suppress"])));
  expect(validateStage("plan", dir, t.f.config)).toEqual([]);
  writeFileSync(join(dir, "plan.md"), plan.replace("`t_suppress`", "`t_invented123`"));
  expect(validateStage("plan", dir, t.f.config)).toEqual([
    'plan.md: "## Function reuse" names t_invented123, which is not in the client\'s function catalog (functions.json)',
  ]);
  writeFileSync(join(dir, "plan.md"), plan.replace(/## Function reuse[\s\S]*?(?=## Primitives)/, ""));
  expect(validateStage("plan", dir, t.f.config)).toContain('plan.md is missing the heading "## Function reuse"');
});

test("plan validation checks workflow function ids (wf_) against the catalog, in every written form", () => {
  t = tempFactory();
  const dir = join(t.f.root, "play");
  mkdirSync(join(dir, ".greenware", "context", "client"), { recursive: true });
  const plan = readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "plan.md"), "utf8");
  writeFileSync(join(dir, "workflow.mmd"), "flowchart LR\n a --> b\n");
  writeFileSync(join(dir, "prereqs.json"), readFileSync(join(SCRIPTED_DIR, "lookalikes", "plan", "prereqs.json")));
  const withRow = (cell: string) => plan.replace("| suppression_check (`t_suppress`)", `| save_to_crm (${cell}) | node 5 | the client's CRM save |\n| suppression_check (\`t_suppress\`)`);
  const missing = (id: string) =>
    `plan.md: "## Function reuse" names ${id}, which is not a callable workflow function in the client's function catalog (functions.json). Reuse one the catalog lists, or plan the step without it. A published workflow alone isn't callable: if it is new, a person publishes it as a function in Clay and refreshes the catalog with \`gw client functions <client>\`, then runs gw retry`;

  // No catalog: nothing to check against, as for t_ ids.
  writeFileSync(join(dir, "plan.md"), withRow("`wf_missing123`"));
  expect(validateStage("plan", dir, t.f.config)).toEqual([]);

  const cat = catalog(["t_suppress"]);
  cat.functions.push({ id: "wf_crmsave01", name: "save_to_crm", kind: "workflow_function", source: "custom", description: null, createdAt: null, inputs: [], outputs: [] });
  writeFileSync(join(dir, ".greenware", "context", "client", "functions.json"), JSON.stringify(cat));
  for (const cell of ["`wf_crmsave01`", "`function:wf_crmsave01`", "`workflow:wf_crmsave01`"]) {
    writeFileSync(join(dir, "plan.md"), withRow(cell));
    expect(validateStage("plan", dir, t.f.config)).toEqual([]);
  }
  for (const [cell, id] of [["`wf_missing123`", "wf_missing123"], ["`function:wf_missing456`", "wf_missing456"], ["`workflow:wf_missing789`", "wf_missing789"]] as const) {
    writeFileSync(join(dir, "plan.md"), withRow(cell));
    expect(validateStage("plan", dir, t.f.config)).toEqual([missing(id)]);
  }
  // A t_ id and a wf_ id both unknown: each gets its own message (in plan order), the t_ one unchanged.
  writeFileSync(join(dir, "plan.md"), withRow("`wf_missing123`").replace("`t_suppress`", "`t_invented123`"));
  expect(validateStage("plan", dir, t.f.config)).toEqual([
    missing("wf_missing123"),
    'plan.md: "## Function reuse" names t_invented123, which is not in the client\'s function catalog (functions.json)',
  ]);
  // A catalog written with prefixed ids still matches a bare id in the plan.
  cat.functions[1]!.id = "workflow:wf_crmsave01";
  cat.functions[0]!.id = "function:t_suppress";
  writeFileSync(join(dir, ".greenware", "context", "client", "functions.json"), JSON.stringify(cat));
  writeFileSync(join(dir, "plan.md"), withRow("`wf_crmsave01`"));
  expect(validateStage("plan", dir, t.f.config)).toEqual([]);
});
