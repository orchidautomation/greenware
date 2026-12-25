/** What a person owes a play (ORCHID-739): valid reasons to stop Build, the settings step, and Gate A decisions. */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decisionErrors as errorsIn, renderDecisions, rulingText } from "../src/core/gate-decisions.ts";
import { dueBy, openPlanErrors, openTodos, type OwedSetting, owedSettings, SETTINGS_NODE, settingsCode, settingsGraphErrors, settingValueProblem } from "../src/core/open-settings.ts";
import { testCaseErrors } from "../src/core/test-rows.ts";

const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })));

const GRAPH = `## Graph\n\n| Node | Type | Goes to |\n|---|---|---|\n| webhook | trigger | ${SETTINGS_NODE} |\n| ${SETTINGS_NODE} | code | Pick owner |\n| Pick owner | code | — |\n`;
function play(prereqs: unknown, files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), "gw-open-"));
  dirs.push(dir);
  for (const [name, text] of Object.entries({ "prereqs.json": JSON.stringify(prereqs), "plan.md": GRAPH, ...files })) writeFileSync(join(dir, name), text);
  return dir;
}
const owner = { key: "owner.fallback", what: "The Salesforce User Id that gets leads with no owner", neededBy: "launch", setting: { name: "fallback_owner_id", where: "Salesforce > Setup > Users", kind: "id" } };
const setting = (over: Partial<OwedSetting> = {}): OwedSetting => ({ key: "owner.fallback", name: "fallback_owner_id", what: owner.what, where: "Salesforce > Setup > Users", kind: "id", required: true, value: null, by: null, at: null, ...over });

describe("a to-do before Build", () => {
  test("an invented reason, or none, is refused with what to write instead", () => {
    for (const reason of [undefined, "needs_owner", "Clay isn't set up", "connection-missing"]) {
      const [error, ...rest] = openPlanErrors(play({ external: [{ key: "owner.fallback", what: "Give the owner id", neededBy: "build", reason }] }));
      expect(rest).toEqual([]);
      expect(error).toContain(`to-do owner.fallback says neededBy "build"`);
      expect(error).toContain('Set neededBy "launch"');
      expect(error).toContain('"setting":{"name":"fallback_owner_id"');
      expect(error).toContain("connection_missing");
    }
  });

  test("connection_missing needs a real app; a named one passes", () => {
    const with_ = (connection?: string) => openPlanErrors(play({ external: [{ key: "crm", what: "Connect it", neededBy: "build", reason: "connection_missing", connection }] }));
    expect(with_()[0]).toContain('needs "connection"');
    expect(with_("the owner's id")[0]).toContain("isn't an app connection in Clay");
    expect(with_("HubSpot")).toEqual([]);
  });

  test("nothing in a new plan is due before Gate A, and a signal goes in signals", () => {
    expect(openPlanErrors(play({ external: [{ key: "list", what: "Load it", neededBy: "gate_a" }] }))[0]).toContain('says neededBy "gate_a"');
    expect(openPlanErrors(play({ triggers: [{ name: "s", type: "audience_signal" }], external: [{ key: "signal.news", what: "Create it", neededBy: "build" }] }))[0]).toContain('Add its create to "signals"');
  });

  test("a credential is never a setting: its value would be written into the workflow", () => {
    const named = (name: string) => openPlanErrors(play({ external: [{ ...owner, setting: { ...owner.setting, name } }] }));
    for (const name of ["hubspot_api_key", "slack_token", "client_secret", "apikey"]) expect(named(name).join()).toContain("is a credential");
    expect(named("secretary_owner_id")).toEqual([]);
  });

  test("an old plan's to-do is read as before go-live, and flagged as re-read", () => {
    const raw = { external: [{ key: "form.sample", what: "Send a sample", neededBy: "build" }, { key: "champion.list", what: "Load it", neededBy: "gate_a" }, { key: "crm", what: "x", neededBy: "build", reason: "connection_missing", connection: "hubspot" }] };
    expect(openTodos(raw).map((x) => dueBy(x, raw))).toEqual([{ neededBy: "launch", readAsLaunch: true }, { neededBy: "launch", readAsLaunch: true }, { neededBy: "build" }]);
  });
});

describe("the settings step", () => {
  test("the generated Python runs: an empty required value carries its reason, a supplied or optional one doesn't", () => {
    const code = settingsCode([
      setting(),
      setting({ key: "a", name: "channel", what: 'The "#ops" channel\nid', where: "Slack", kind: "text", value: 'C1 "x" \\ é' }),
      setting({ key: "b", name: "note", required: false }),
      setting({ key: "c", name: "live", kind: "yes_no", value: "YES" }),
      setting({ key: "d", name: "states", kind: "list", value: "TX, CA ,," }),
    ]);
    const r = Bun.spawnSync(["python3", "-I", "-c", `${code}\nimport json\nprint(json.dumps(handler(None)))`]);
    expect(r.stderr.toString()).toBe("");
    expect(JSON.parse(r.stdout.toString())).toEqual({
      fallback_owner_id: "", fallback_owner_id_missing: `held: setting fallback_owner_id is empty. ${owner.what} (Salesforce > Setup > Users)`,
      channel: 'C1 "x" \\ é', channel_missing: "", note: "", note_missing: "", live: "yes", live_missing: "", states: "TX,CA", states_missing: "",
    });
  });

  /** The hold the Build prompt shows, run on the generated step's output. */
  test("a row reaching an empty setting is held with a readable reason; once supplied it is routed", () => {
    const prompt = readFileSync(join(import.meta.dir, "../prompts/stages/build.md"), "utf8");
    const reader = /```python\n([\s\S]*?)```/.exec(prompt)![1]!;
    const run = (value: string | null) => {
      const script = `${settingsCode([setting({ value })])}\nsettings = handler(None)\n${reader}\nclass C:\n    def get_input(self, n):\n        return settings[n]\nimport json\nprint(json.dumps(handler(C())))`;
      return JSON.parse(Bun.spawnSync(["python3", "-I", "-c", script]).stdout.toString());
    };
    expect(run(null)).toEqual({ outcome: "held", reason: `held: setting fallback_owner_id is empty. ${owner.what} (Salesforce > Setup > Users)`, owner_id: "" });
    expect(run("005xx0000012345AAA")).toEqual({ outcome: "routed", reason: "", owner_id: "005xx0000012345AAA" });
  });

  const pin = (output: string) => ({ type: "string", sourceNodeId: "nd_s", sourcePath: `$.${output}` });
  const readerCode = 'def handler(context):\n    why = context.get_input("why")\n    return {"outcome": "held" if why else "routed"}';
  const nodes = (over: { settings?: object; reader?: object; more?: object[] } = {}) => ({
    nodes: [
      { id: "nd_s", name: SETTINGS_NODE, nodeType: "code", code: settingsCode([setting()]), ...over.settings },
      { id: "nd_r", name: "Pick owner", nodeType: "code", incomingEdges: [{ sourceNode: "nd_s" }], inputSchema: { properties: { fallback_owner_id: pin("fallback_owner_id"), why: pin("fallback_owner_id_missing") } }, code: readerCode, ...over.reader },
      ...(over.more ?? []),
    ],
  });
  const errors = (over?: Parameters<typeof nodes>[0]) => settingsGraphErrors(nodes(over), [setting()]).join("\n");

  test("a graph with the generated step and a held reader passes; nothing owed needs no step", () => {
    expect(errors()).toBe("");
    expect(settingsGraphErrors({ nodes: [] }, [])).toEqual([]);
  });

  test("a missing, renamed, retyped or doubled step fails", () => {
    expect(settingsGraphErrors({ nodes: [] }, [setting()])[0]).toContain(`exactly one code step named "${SETTINGS_NODE}"`);
    expect(errors({ settings: { name: "Routing settings" } })).toContain("fallback_owner_id");
    expect(errors({ settings: { nodeType: "agent" } })).toContain("(agent)");
    expect(errors({ more: [{ id: "nd_2", name: SETTINGS_NODE, nodeType: "code" }] })).toContain("it has 2");
  });

  test("a step missing an owed setting, or holding a made-up value, fails", () => {
    const both = [setting(), setting({ key: "b", name: "sla_hours", kind: "number" })];
    expect(settingsGraphErrors(nodes(), both).join("\n")).toContain("missing: sla_hours");
    expect(errors({ settings: { code: settingsCode([setting({ value: "005FAKE00001" })]) } })).toContain("doesn't hold settings.py as Greenware wrote it");
  });

  test("a made-up value in another step fails, however it is written", () => {
    const code = (line: string) => `def handler(context):\n    why = context.get_input("why")\n    ${line}\n    return {}`;
    for (const line of ['fallback_owner_id = "005FAKE"', 'x = context.get_input("fallback_owner_id") or "005FAKE"', "x = s.get('fallback_owner_id', '005FAKE')", 'x = {"fallback_owner_id": "005FAKE"}', 'fallback_owner_id = context.get_input("a") if a else None\n    fallback_owner_id = fallback_owner_id or "005FAKE"']) {
      expect(errors({ reader: { code: code(line) } })).toContain('gives fallback_owner_id the value "005FAKE"');
    }
    expect(errors({ more: [{ id: "nd_t", name: "Set owner", nodeType: "tool", tools: [{ inputMappingConfig: { "fields|fallback_owner_id": { type: "static", value: "005FAKE" } } }] }] })).toContain('"Set owner" gives fallback_owner_id');
  });

  test("an empty value must hold the row: unread, unguarded and ignored reasons all fail", () => {
    expect(errors({ reader: { inputSchema: {} } })).toContain("no step reads fallback_owner_id");
    expect(errors({ reader: { inputSchema: { properties: { fallback_owner_id: pin("fallback_owner_id") } } } })).toContain("nothing to hold a row");
    // Pinned but never looked at.
    expect(errors({ reader: { code: "def handler(context):\n    return {}" } })).toContain("nothing to hold a row");
    // A tool can't act on the reason: it needs a conditional in front.
    expect(errors({ reader: { nodeType: "tool" } })).toContain("put a conditional on it");
    const gate = { id: "nd_c", name: "Owner known?", nodeType: "conditional", incomingEdges: [{ sourceNode: "nd_s" }], inputSchema: { properties: { why: pin("fallback_owner_id_missing") } } };
    expect(errors({ reader: { nodeType: "tool", incomingEdges: [{ sourceNode: "nd_c" }] }, more: [gate] })).toBe("");
    // A second way round the conditional lets an empty value through.
    expect(errors({ reader: { nodeType: "tool", incomingEdges: [{ sourceNode: "nd_c" }, { sourceNode: "nd_s" }] }, more: [gate] })).toContain("nothing to hold a row");
  });

  test("a value counts as supplied only for the same to-do, with who and when; its kind is checked", () => {
    const raw = { external: [owner] };
    const done = { key: owner.key, what: owner.what, status: "done", value: "005x", doneBy: "dana", doneAt: "2026-12-24T00:00:00Z" };
    expect(owedSettings(raw, [done])[0]).toMatchObject({ key: owner.key, value: "005x", by: "dana", at: "2026-12-24T00:00:00Z", required: true });
    expect(owedSettings(raw, [{ ...done, what: "Something else" }])[0]!.value).toBeNull();
    expect(settingValueProblem("email", "not one")).toContain("isn't an email");
    expect(settingValueProblem("yes_no", "maybe")).toContain("isn't yes or no");
    expect(settingValueProblem("id", "005x")).toBeNull();
  });

  test("a plan can't fill a setting in, leave the step out, or edit it at go-live", () => {
    expect(openPlanErrors(play({ external: [{ ...owner, setting: { ...owner.setting, value: "005FAKE" } }] })).join()).toContain("Only the person supplies fallback_owner_id");
    expect(openPlanErrors(play({ external: [owner] }, { "plan.md": GRAPH.replaceAll(SETTINGS_NODE, "Routing settings") })).join()).toContain(`| ${SETTINGS_NODE} | code |`);
    expect(openPlanErrors(play({ external: [owner] }, { "golive.md": `- node "${SETTINGS_NODE}" code: "a" → "b"\n` })).join()).toContain("no edit may touch");
  });
});

test("a to-do left for after go-live is refused when its fields say the workflow needs it first, never for its words", () => {
  const later = (over: Record<string, unknown>) => openPlanErrors(play({ external: [{ key: "x.y", what: "Connect Slack before launch, or nothing works", neededBy: "after_launch", ...over }] })).join();
  expect(later({})).toBe("");
  expect(later({ without: { rows: "all", what: "Nothing is watched" } })).toBe("");
  expect(later({ setting: owner.setting })).toContain('to-do x.y says neededBy "after_launch", but the workflow reads fallback_owner_id on every run, so it is due before go-live. Set neededBy "launch"');
  expect(later({ connection: "slack" })).toContain("but the workflow uses the slack connection");
  expect(later({ reason: "clay_login" })).toContain("but its reason (clay_login) is one that stops Build");
  for (const over of [{ setting: owner.setting }, { connection: "slack" }]) expect(later({ ...over, required: false })).not.toContain("after_launch");
});

describe("Gate A decisions", () => {
  const decision = (action: string) => ({ decisions: [{ id: "watch-scope", question: "Who is watched?", recommended: "rec", options: [{ id: "rec", action, what: "Load the list first" }, { id: "all", action: "approve", what: "Watch everyone" }] }] });

  const decisionErrors = (prereqs: unknown) => errorsIn(play(prereqs), "workflow");

  test("a recommendation that means not approving this version is refused, by its action and not its words", () => {
    for (const action of ["reject", "replan", "wait", "later"]) expect(decisionErrors(decision(action)).join()).toContain(`whose action is ${action}`);
    expect(decisionErrors(decision("reject")).join()).toContain('keep "rec" as an option with action "later"');
    expect(decisionErrors(decision("approve"))).toEqual([]);
    expect(decisionErrors({ decisions: [{ ...decision("approve").decisions[0], recommended: "don't approve" }] }).join()).toContain("isn't one of its options");
    expect(decisionErrors(decision("postpone")).join()).toContain("action must be one of approve");
  });

  test("needs-ruling.md is rendered from the decisions; one written by hand is refused", () => {
    const dir = play(decision("approve"));
    renderDecisions(dir, "workflow", null);
    const text = readFileSync(join(dir, "needs-ruling.md"), "utf8");
    expect(text).toContain("1. Who is watched? (`watch-scope`)\n   - Recommended: `rec` Load the list first\n   - Or, in this version: `all` Watch everyone\n");
    expect(errorsIn(dir, "workflow")).toEqual([]);
    writeFileSync(join(dir, "prereqs.json"), JSON.stringify({}));
    renderDecisions(dir, "workflow", text);
    expect(existsSync(join(dir, "needs-ruling.md"))).toBe(false);
    expect(errorsIn(dir, "workflow")).toEqual([]);
    const byHand = play({}, { "needs-ruling.md": readFileSync(join(import.meta.dir, "../fixtures/plays/champion-change/needs-ruling.md"), "utf8") });
    expect(renderDecisions(byHand, "workflow", null)).toEqual([]);
    expect(errorsIn(byHand, "workflow")[0]).toContain('needs-ruling.md is written by Greenware from prereqs.json "decisions"');
  });

  test("a question the planner adds to needs-ruling.md itself is sent back, never dropped", () => {
    const asked = (text: string) => `${text}\n2. **May it mail EU contacts?**\n   **Recommended:** No\n`;
    const dir = play(decision("approve"));
    expect(renderDecisions(dir, "workflow", null)).toEqual([]);
    const file = join(dir, "needs-ruling.md");
    const made = readFileSync(file, "utf8");
    writeFileSync(file, asked(made));
    // It stays until the planner deals with it, on the retry too.
    for (const _ of [1, 2]) expect(renderDecisions(dir, "workflow", rulingText(dir, "workflow")).join()).toContain(`Put every question it asks in "decisions"`);
    expect(readFileSync(file, "utf8")).toBe(asked(made));
    // Dropping the decisions keeps the question as well, under the title Greenware uses.
    writeFileSync(join(dir, "prereqs.json"), JSON.stringify({}));
    expect(renderDecisions(dir, "workflow", made)).toEqual([]);
    expect(errorsIn(dir, "workflow")[0]).toContain("needs-ruling.md is written by Greenware");
  });
});

test("the example in the plan prompt passes every check it teaches", () => {
  const prompt = readFileSync(join(import.meta.dir, "../prompts/stages/plan.md"), "utf8");
  const example = JSON.parse(/One right example[^\n]*\n```json\n([\s\S]*?)```/.exec(prompt)![1]!);
  expect(openTodos(example)[0]!.setting?.name).toBe("fallback_owner_id");
  const contract = { schema: "greenware.contract/v1", play: "acme/x", assertions: [{ id: "A1", statement: "Customers go to their CSM", kind: "deterministic", evidence: "run", tool: "gw clay workflows test-data run", status: "pending" }] };
  const dir = play({ ...example, triggers: [{ name: "form", type: "webhook" }] }, { "contract.json": JSON.stringify(contract) });
  renderDecisions(dir, "workflow", null);
  expect([...openPlanErrors(dir), ...errorsIn(dir, "workflow"), ...testCaseErrors(dir)]).toEqual([]);
});
