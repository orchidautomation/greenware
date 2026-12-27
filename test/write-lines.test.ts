/** What each step writes, as a sentence to read out, and the steps that differ from the plan, by name (ORCHID-764). */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { BUILT_GRAPH } from "../src/core/built-graph.ts";
import type { DraftSteps } from "../src/core/gate-steps.ts";
import { decideGate } from "../src/core/gates.ts";
import { differencesReadOut } from "../src/core/plan-graph.ts";
import { loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { gateBReport } from "../src/core/review.ts";
import { statusSays, writesSaid } from "../src/core/write-lines.ts";
import { showJson } from "../src/cli/views.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { factoryAtGateA, type TempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
afterEach(() => t?.cleanup());
const REF: PlayRef = { client: "acme", id: "p-01" };

/** What every list before the build ends with, so that one with nothing on it never reads as "writes nothing". */
const mayMiss = (what: "plan" | "spec") => `This list is read from the words of the ${what} and can miss a step that writes or sends. A step that isn't on it may still do so.`;

test("a status code reads as words", () => {
  expect(["held:pending_ae_review", "skipped:below_fit", "pending_ae_review", "rejected", "held:not_icp"].map(statusSays)).toEqual(["awaiting AE review", "skipped: below fit", "awaiting AE review", "rejected", "held: not ICP"]);
  expect(statusSays("Review queue")).toBeNull();
});

test("each step that writes gets one sentence at both gates, with what happens to the record and the step's name", async () => {
  t = await factoryAtGateA();
  expect(writesSaid(t.f, loadPlay(t.f, REF), "A").map((w) => w.says)).toEqual([
    "Marks the company as awaiting AE review (Audiences: pending_ae_review)",
    "Creates a task for the rep (Rep task: seed AE)",
    "Marks the company as rejected (Audiences: rejected)",
    "Calls a function, and the plan doesn't say whether it only reads (suppression_check)",
    mayMiss("plan"),
  ]);
  decideGate(t.f, REF, { gate: "A", decision: "approved" });
  const play = await advance(t.f, REF, { runner: new ScriptedRunner("lookalikes") });
  expect(play.stage).toBe("gate_b");
  /** What `gw show` opens for a person at the gate: a reading of the draft made just now. */
  const now: DraftSteps = { steps: [], off: [], unknownRuns: 0 };
  const writes = writesSaid(t.f, play, "B", now);
  expect(writes.map((w) => w.step)).toEqual(["Write to Audiences: skipped:below_fit", "Write to Audiences: held:pending_ae_review"]);
  expect(writes[1]!.says).toStartWith("Marks the company as awaiting AE review, and saves ");
  expect(writes[1]!.says).toEndWith("on it (Write to Audiences: held:pending_ae_review)");
  expect(showJson(t.f, play).gate!.writes).toEqual(writes);
  // One that stays off once live isn't promised, whether the draft's settings or Clay said what it does.
  const off = (id: string, name: string) => ({ id, name, why: "`handoff` is false" });
  const held = (JSON.parse(readFileSync(join(playDir(t.f, REF), "build", "graph.json"), "utf8")) as { nodes: { id: string; name: string }[] }).nodes.find((n) => n.name === writes[1]!.step)!;
  const shut = writesSaid(t.f, play, "B", { steps: [{ id: "n9", name: "Tell the AE", why: "sends a message", off: true }], off: [off(held.id, held.name), off("n9", "Tell the AE")], unknownRuns: 0 });
  expect(shut[0]).toEqual(writes[0]!);
  expect(shut[1]!.says).toEndWith("on it, but not after publishing: this step stays off (Write to Audiences: held:pending_ae_review)");
  expect(shut[2]!.says).toBe("Sends a message, but not after publishing: this step stays off (Tell the AE)");
  // Said only when the draft was read just now. A pane that reads nothing, or a Clay that shows nothing, doesn't know it.
  const unknown = "Whether it runs after publishing isn't known: Greenware couldn't read the draft just now";
  for (const opened of [undefined, { ...now, off: [off(held.id, held.name)], unread: true as const }, { ...now, notRead: true as const }]) {
    const says = writesSaid(t.f, play, "B", opened).map((w) => w.says);
    expect(says.length).toBeGreaterThan(1);
    for (const x of says) expect(x).toContain(unknown);
    expect(says.join()).not.toContain("stays off");
  }
  // Every step the draft doesn't have, or has besides the plan, is named in what gw gives to read out.
  const { differences, readOut } = gateBReport(t.f, play).planGraph!;
  const named = differences.flatMap((d) => /node "(.+?)"/.exec(d)?.[1] ?? []);
  expect(named.length).toBeGreaterThan(5);
  for (const name of named) expect(readOut.join(" ")).toContain(`"${name}"`);
});

test("a plan's own words say what a write without a status code saves, and what leaves Clay is told", async () => {
  t = await factoryAtGateA();
  const plan = join(import.meta.dir, "..", "fixtures", "real-plans", "job-change", "play");
  for (const n of ["plan.md", "prereqs.json"]) {
    rmSync(join(playDir(t.f, REF), n), { force: true });
    cpSync(join(plan, n), join(playDir(t.f, REF), n));
  }
  const says = writesSaid(t.f, loadPlay(t.f, REF), "A").map((w) => w.says);
  expect(says).toContain("Writes or sends outside Clay with create-task (Create AE task)");
  expect(says).toContain("Saves to the person in Clay's Audiences. The plan says: Stores the existing domains plus the new one (Write person history)");
  expect(says.some((x) => x.startsWith("Saves to the company in Clay's Audiences") && x.endsWith("(Write company cooldown)"))).toBe(true);
  expect(says.join("\n")).not.toContain("Look up new company");
});

test("differences read out by kind; how steps are wired names none", () => {
  expect(differencesReadOut([
    `the plan's graph has node "Rep task: seed AE", which the draft does not build — deferred`,
    `the built graph has node "Play settings", which the plan's graph does not plan`,
    `node "Fit" is a code in the draft but a conditional in the plan — simpler`,
    `the draft wires "A" → "B", which the plan's graph does not`,
  ])).toEqual(['Planned and not built: "Rep task: seed AE".', 'Built and not in the plan: "Play settings".', 'Built as another kind of step: "Fit".']);
});

/** A step as `gw clay workflows graph get --mode full` shows it, with these tools. */
const step = (nodeType: string, name: string, ...tools: Record<string, unknown>[]) => ({ id: name.toLowerCase().replaceAll(" ", "_"), name, nodeType, tools });
const action = (actionPackageId: string, actionKey: string, set: Record<string, string> = {}) => ({ toolType: "clay_action", type: "clay_action", actionPackageId, actionKey, inputMappingConfig: Object.fromEntries(Object.entries(set).map(([k, value]) => [k, { type: "static", value }])) });
const saves = action("pkg_clay", "upsert-audiences-record", { entityType: "ACCOUNT" });
/** What Gate B reads out of a draft with these steps, and of what Clay showed of them. */
async function builtSays(nodes: unknown[], steps: DraftSteps["steps"] = [], deliverable: PlayState["deliverable"] = "workflow") {
  t = await factoryAtGateA();
  const path = join(playDir(t.f, REF), BUILT_GRAPH);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, JSON.stringify({ nodes, edges: [] }));
  const play = { ...loadPlay(t.f, REF), deliverable } as PlayState;
  return writesSaid(t.f, play, "B", { steps, unknownRuns: 0, ...(deliverable === "workflow" ? { off: [] } : { function: true as const }) }).map((w) => w.says);
}

test("a step that does more than one thing names each, and what gw can't judge", async () => {
  // An agent that saves to Audiences and holds a tool gw can't tell.
  const [agent] = await builtSays([step("agent", "Research and save", saves, { toolType: "mcp", name: "crm_helper", actionKey: "crm_helper" })]);
  expect(agent).toStartWith("Saves the company in Clay's Audiences. It may do more: it is an agent that can use ");
  expect(agent).toContain("crm_helper");
  expect(agent).toContain("Greenware can't tell what that does");
  expect(agent).not.toContain("counts as a write");
  t.cleanup();
  // A save and an outside write, on one step.
  const [both] = await builtSays([step("tool", "Save and tell", saves, action("pkg_salesforce", "create-task"))]);
  expect(both).toBe("Saves the company in Clay's Audiences. It also writes or sends outside Clay (create-task) (Save and tell)");
  t.cleanup();
  // A call the file alone doesn't explain is told as Clay showed it, whole.
  const seen = 'calls a function that runs "Post", which sends a message. It also calls a web address, and Greenware can\'t prove that it only reads, so it counts as a write. If it only reads, say so with gw client read-only acme t_1';
  const [only] = await builtSays([], [{ id: "n1", name: "Hand over", why: seen }]);
  expect(only).toBe('Calls a function that runs "Post", which sends a message. It also calls a web address, and Greenware can\'t prove that it only reads (Hand over)');
});

test("a function's steps are told too: from its spec at Gate A, from the built steps at Gate B", async () => {
  expect(await builtSays([step("tool", "Tell the rep", action("pkg_salesforce", "create-task"))], [], "function")).toEqual(["Writes or sends outside Clay (create-task) (Tell the rep)"]);
  const play = { ...loadPlay(t.f, REF), deliverable: "function" } as PlayState;
  const spec = (scope: string) => {
    writeFileSync(join(playDir(t.f, REF), "spec.md"), `## Goal\nLet workflows share one rule.\n\n## Scope\n${scope}\n\n## Out of scope\nIt never emails anybody. It sends reports elsewhere.\n`);
    return writesSaid(t.f, play, "A").map((w) => w.says);
  };
  expect(spec("Trim the domain. No external writes. It doesn't save or send anything, and posts nothing.")).toEqual([mayMiss("spec")]);
  expect(spec("Trim the domain. Posts it to the sales channel, with no retries.")).toEqual(["Writes or sends. The spec says: Posts it to the sales channel, with no retries (the function)", mayMiss("spec")]);
  // No steps are read from these, so the line is all there is.
  for (const deliverable of ["segment", "one_off_search"] as const) expect(writesSaid(t.f, { ...play, deliverable }, "A").map((w) => w.says)).toEqual([mayMiss("spec")]);
});

test("at Gate A a planned call to a web address and a function that writes are told, and one that only reads is not", async () => {
  t = await factoryAtGateA();
  const path = join(playDir(t.f, REF), "plan.md");
  const plan = (reuse: string, ...items: string[]) => {
    writeFileSync(path, `# Plan\n\n## Function reuse\n| Function | Id | Why |\n|---|---|---|\n${reuse}\n\n## Primitives\n${items.map((x, i) => `${i + 1}. ${x}`).join("\n")}\n`);
    return writesSaid(t.f, loadPlay(t.f, REF), "A").map((w) => w.says);
  };
  expect(plan("| push_owner | t_2 | Writes the owner to the CRM |",
    "Trigger (webhook, POST): `Start`; outputs: `$.domain`.",
    "Tool (clay_action `pkg_http` / `http-api-v2`): `Post to CRM`; POST https://hooks.example.com/in?key=1; inputs: `$.domain`.",
    "Tool (clay_action `pkg_http` / `http-api-v2`): `Look up score`; GET https://api.example.com/score; inputs: `$.domain`.",
    "Tool (clay_action `pkg_http` / `http-api-v2`): `Call partner`; inputs: `$.domain`.",
    "Subworkflow (wf_1): `Tell the owner`; inputs: `$.domain`. Sends the owner a message.",
    "Subworkflow (wf_2): `Find the owner`; inputs: `$.domain`; outputs: `$.owner`. Only looks up; it doesn't write or send.",
    "Tool (clay_function t_2): `push_owner`; inputs: `$.owner`.",
    "Tool (clay_function t_3): `suppression_check`; inputs: `$.domain`.",
  )).toEqual([
    "Sends data to the web address hooks.example.com (Post to CRM)",
    "Calls a web address, and the plan doesn't say whether it only reads (Call partner)",
    "Calls a function that writes or sends. The plan says: Sends the owner a message (Tell the owner)",
    "Calls a function that writes or sends. The plan says: Writes the owner to the CRM (push_owner)",
    "Calls a function, and the plan doesn't say whether it only reads (suppression_check)",
    mayMiss("plan"),
  ]);
  // Ways to say that a step sends which no list of words finds: the line stands there, also when nothing else does.
  for (const missed of ["Tool: Adds the contact to a HubSpot list", "Tool: Alerts the rep in Slack", "Export: pushes rows to Snowflake"]) expect(plan("", missed).at(-1)).toBe(mayMiss("plan"));
  expect(plan("", "Tool: Alerts the rep in Slack")).toEqual([mayMiss("plan")]);
  // That it doesn't do one thing says nothing about the other: it only counts as reading when it denies both.
  expect(plan("| list_owner | t_6 | Saves nothing |",
    "Tool (clay_function t_4): `owner_check` writes the owner to the CRM and doesn't send anything.",
    "Tool (clay_function t_5): `hubspot_list`; inputs: `$.owner`. Adds the contact to a HubSpot list. Doesn't send anything.",
    "Tool (clay_function t_6): `list_owner`; inputs: `$.owner`.",
    "Subworkflow (wf_3): `Find it`; inputs: `$.domain`. Never sends or saves anything.",
    "Agent: `File it`; tools: crm_helper. Never emails anybody.",
  )).toEqual([
    "Calls a function, and the plan doesn't say whether it only reads (owner_check)",
    "Calls a function, and the plan doesn't say whether it only reads (hubspot_list)",
    "Calls a function, and the plan doesn't say whether it only reads (list_owner)",
    "Runs an agent with tools, and the plan doesn't say whether it only reads (File it)",
    mayMiss("plan"),
  ]);
  // An agent with tools is told whatever it says, unless the plan says that it only reads.
  expect(plan("",
    "Agent: `Tell the owner`; has the Slack MCP tool. Pings whoever owns the account.",
    "Agent: `File it`; tools: crm_helper. Sends the summary to the CRM.",
    "Agent: `Research`; tools: web search, read-only.",
    "Agent: `Score`; no tools.",
  )).toEqual([
    "Runs an agent with tools, and the plan doesn't say whether it only reads (Tell the owner)",
    "Runs an agent with tools that writes or sends. The plan says: Sends the summary to the CRM (File it)",
    mayMiss("plan"),
  ]);
});
