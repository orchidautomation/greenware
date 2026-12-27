import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { appsIn, planSends } from "../src/core/plan-sends.ts";

/**
 * What a plan does outside Clay, read from its text alone (ORCHID-784). No type of step is passed over: one stays inside
 * only by what is declared, and "The plan says nothing leaves Clay" needs that of every one.
 */
const SAMPLE = readFileSync(join(import.meta.dir, "..", "fixtures", "scripted", "lookalikes", "plan", "plan.md"), "utf8");
/** Every step declared: actions that only read, code, rules between the plan's own steps, and saves to Clay's Audiences. */
const DECLARED = `# Plan

## Primitives
1. Trigger: audience_scheduled, weekly.
2. Tool (clay_action \`pkg_clay\` / \`lookup-audiences-record\`): \`Find the company\`; inputs: \`$.domain\`.
3. Code: fit score.
4. Conditional (rules): \`Fit?\`; inputs: \`$.score\`. fit → \`Save it\`; default → end.
5. Write to Audiences: \`Save it\`.

## Graph

| Node | Type | Goes to |
|---|---|---|
| Weekly | trigger | Find the company |
| Find the company | tool | Fit score |
| Fit score | code | Fit? |
| Fit? | conditional | Save it |
| Save it | tool | — |
`;
const read = (plan: string) => planSends({ plan, twin: true });
/** The declared plan with one more step, and its row in the graph. */
const and = (says: string, name: string, type: string) => DECLARED.replace("\n\n## Graph", `\n6. ${says}\n\n## Graph`).replace("| Save it | tool | — |", `| Save it | tool | — |\n| ${name} | ${type} | — |`);
const six = (says: string, name = "One more", type = "loop") => {
  const s = read(and(says, name, type));
  const at = (["outside", "reps", "audiences", "unknown", "inside"] as const).find((k) => s[k].some((x) => x.n === "6"));
  return { at, loud: s.unknown.find((x) => x.n === "6")?.loud ?? null, nothing: s.nothing, disagree: s.disagree };
};

test("a plan whose every step is declared leaves nothing open", () => {
  expect(read(DECLARED)).toMatchObject({ outside: [], reps: [], unknown: [], disagree: [], nothing: true });
});

test("a step that sends is never passed over for its type, and is marked by itself", () => {
  const sending: [string, string][] = [
    ["Loop: for each buyer, send a personal email through Gmail.", "loop"],
    ["Repeat: `add-lead-to-campaign` (Smartlead)", "repeat"],
    ["Map: post each buyer to Slack", "map"],
    ["Repeat over attendees (cap 5): message each one on LinkedIn.", "repeat"],
    ["Reduce: one summary, emailed to the AE.", "reduce"],
    ["Collect: the buyers, then notify the AEs.", "collect"],
    ["Fork: one branch texts each buyer, one waits.", "fork"],
    ["Conditional (rules): fit → email the buyer through Gmail; default route → end.", "conditional"],
    ["Conditional: high intent → Slack alert to the owner; default → end.", "conditional"],
    ["Conditional: fit, after writing the owner to HubSpot → end; default → end.", "conditional"],
    ["Delay: 3 days, then email the buyer.", "delay"],
    ["Merge: HTTP call to Salesforce.", "merge"],
    ["For every buyer, text them on WhatsApp.", "tool"],
    ["Trigger: weekly, then send a Slack alert.", "trigger"],
  ];
  for (const [says, type] of sending) {
    const s = six(says, "One more", type);
    expect([says, s.nothing, s.at === "outside" || s.loud === true]).toEqual([says, false, true]);
  }
  // Planned as code, which can't send: said as a clash between the two.
  expect(six("Code: message each buyer in Slack.", "One more", "code")).toMatchObject({ nothing: false, disagree: [expect.stringContaining("is planned as code, which can't send")] });
});

test("a known action is listed as one that sends however its step is written, and never as a type nobody knows", () => {
  for (const says of ["Tool (clay_action): add-lead-to-campaign", "Tool (clay_action): `add-lead-to-campaign`", "Loop: add-lead-to-campaign for each buyer", "Conditional: fit → `add-lead-to-campaign`; default → end.", "Delay: 2 days, then add-lead-to-campaign", "add-lead-to-campaign for every buyer"]) {
    expect([says, six(says, "Enroll", "tool").at]).toEqual([says, "outside"]);
  }
});

test("a known sending action wins over whatever else the plan says of its step", () => {
  for (const says of ["Code: build the list, then `add-lead-to-campaign`. Sends nothing.", "Tool (clay_action): `add-lead-to-campaign`. Nothing leaves Clay; recipient: nobody.", "Agent: reads only, sends to nobody (tool: add-lead-to-campaign).", "Message: nobody gets this one."]) {
    expect([says, six(says, "One more", "code")]).toMatchObject([says, { at: "outside", nothing: false }]);
  }
});

test("a loop, a map or a condition is declared only when everything inside it is", () => {
  const inside = ["Loop: steps 2 to 3.", "Map over steps 2 and 3.", "Conditional (rules): a → Fit score; default → Save it.", "Delay: 3 days.", "Conditional: b → continue; default route → skip."];
  for (const says of inside) expect([says, six(says, "One more", says.split(/\W/)[0]!.toLowerCase())]).toEqual([says, { at: "inside", loud: null, nothing: true, disagree: [] }]);
  // Something in it that nobody declared: open, on the shared line. Itself, or a step that isn't there, is never declared.
  for (const says of ["Loop: for each company, do the rest.", "Loop: steps 2 to 6.", "Loop: steps 2 and 9.", "Repeat: `person_resolve` → `resolve_company`.", "Conditional: fit → tidy up; default → end.", "Conditional: fit, after updating the owner → end; default → end.", "Map: the review cards.", "Loop: steps 2 to 3, and one more thing."]) {
    expect([says, six(says, "One more", says.split(/\W/)[0]!.toLowerCase())]).toMatchObject([says, { at: "unknown", loud: false, nothing: false }]);
  }
  // One it runs may send, so it may too.
  const both = read(and("Tool (clay_function): enroll_buyer.", "Enroll", "tool").replace("\n\n## Graph", "\n7. Loop: steps 2 and 6.\n\n## Graph"));
  expect(both.unknown.map((x) => [x.n, x.why])).toEqual([["6", "calls a function, and Greenware can't see all it does"], ["7", "runs steps 2, 6, and not all of that is declared to stay inside Clay"]]);
});

test("a condition about an email isn't a step that sends one", () => {
  const s = six("Conditional (rules): `Work email?`; inputs: `$.email`. ok → `Find the company`; default → end.", "Work email?", "conditional");
  expect(s).toEqual({ at: "inside", loud: null, nothing: true, disagree: [] });
  expect(six("Code: `Normalize`; $.case_id, $.email, $.full_name.", "Normalize", "code").disagree).toEqual([]);
});

test("the sample play: the steps it leaves open are the four it declares nothing about, and none names anyone", () => {
  const s = read(SAMPLE);
  expect(s.unknown.map((x) => [x.n, x.loud])).toEqual([["2", false], ["4", false], ["8", false], ["10", false]]);
  expect([s.nothing, s.reps.map((x) => x.n)]).toEqual([false, ["11"]]);
});

test("two loops that only name each other are declared by nothing", () => {
  const two = (a: string, b: string) => read(and(`Loop: steps ${a}.`, "First", "loop").replace("\n\n## Graph", `\n7. Loop: steps ${b}.\n\n## Graph`).replace("| First | loop | — |", "| First | loop | — |\n| Second | loop | — |"));
  expect(two("7", "6").unknown.map((x) => x.n)).toEqual(["6", "7"]);
  expect(two("2, 7", "3, 6").nothing).toBe(false);
  // One inside the other, down to steps that are declared, is.
  expect(two("7", "2 to 3")).toMatchObject({ unknown: [], nothing: true });
});

test("a code step whose words reach the web is shown with them, and nothing says that nothing leaves Clay", () => {
  for (const says of ["Code: uses fetch to POST each buyer to https://hooks.acme.example.", "Code: calls their API with the buyer.", "Code: HTTP request with the row."]) {
    expect([says, six(says, "One more", "code")]).toMatchObject([says, { nothing: false, disagree: [expect.stringContaining(says.replace(/^Code: |\.$/g, "").slice(0, 20))] }]);
  }
  for (const says of ["Code: strip https:// and www from the domain.", "Code: fetch the best title of the three."]) expect([says, six(says, "One more", "code").nothing]).toEqual([says, true]);
});

test("an app counts where a sentence names one, never as a part of an id or as a plain word", () => {
  const ledger = (id: string) => six(`Write to Audiences: \`One more\`, this play's own \`[GREENWARE] ${id}: Status=contacted\`.`, "One more", "tool");
  for (const id of ["outreach-lookalikes", "slack-digest", "send-emails", "calm"]) expect([id, ledger(id)]).toEqual([id, { at: "audiences", loud: null, nothing: true, disagree: [] }]);
  const APPS: [string, string[]][] = [
    ["the outreach copy names no customer", []], ["Outreach only after approval", []], ["hold it for outreach later", []], ["acme/outreach-lookalikes, slack-digest", []], ["score them instantly", []],
    ["add them through Outreach", ["outreach"]], ["add them to outreach.", ["outreach"]], ["Tool (clay_action) create-task (Outreach): add it", ["outreach"]], ["post it in Slack", ["slack"]], ["Tool (clay_action pkg_salesforce / create-task): assign", ["salesforce"]],
  ];
  for (const [says, apps] of APPS) expect([says, appsIn(says)]).toEqual([says, apps]);
});

test("a step that reaches somebody in other words has its own mark", () => {
  for (const says of ["Tool: reaches out to each buyer with a personal note.", "Tool: contact every buyer."]) expect([says, six(says, "One more", "tool").loud]).toEqual([says, true]);
});

test("the files that load each other can be loaded in any order", async () => {
  const files = ["open-settings", "login-links", "plan-sends", "plan-match", "numbers", "trigger-match", "gate-steps", "gate-block"];
  const root = join(import.meta.dir, "..", "src", "core");
  const loaded = await Promise.all(files.map(async (file) => {
    const p = Bun.spawn([process.execPath, "-e", `await import(${JSON.stringify(join(root, `${file}.ts`))}); process.exit(0)`], { stdout: "ignore", stderr: "pipe" });
    const said = await new Response(p.stderr).text();
    return [file, await p.exited, said];
  }));
  expect(loaded).toEqual(files.map((file) => [file, 0, ""]));
}, 60_000);
