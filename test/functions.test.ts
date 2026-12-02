import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clientDir, loadClient } from "../src/core/factory.ts";
import { catalogPath, collectFunctions, type FunctionCatalog, shortlistArgs, shortlistFunctions, validateShortlist } from "../src/core/functions.ts";
import { validateStage } from "../src/core/validate.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => {
  t?.cleanup();
  delete process.env.GW_FUNCTIONS_SCENARIO;
});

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
  ]);
  expect(c.functions[0]!.error).toBeUndefined();
  expect(JSON.parse(readFileSync(join(t.f.root, "detail", "t_suppress.json"), "utf8")).id).toBe("t_suppress");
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
    `plan.md: "## Function reuse" names ${id}, which is not a callable workflow function in the client's function catalog (functions.json). Refresh the catalog with \`gw client functions <client>\`; if the workflow exists but isn't published as a function, publish it with \`clay workflows groups publish-as-function\` (a published workflow alone isn't callable)`;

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
