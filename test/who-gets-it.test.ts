/** Who gets what a workflow sends (ORCHID-772), as whole plays on simulated Clay: declared in the plan, checked by Build, shown at both gates. */
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, readEvents } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { readRep, saveReps } from "../src/core/reps.ts";
import { gateReviewLines, gateSummary, type ReviewLine } from "../src/core/review.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type Extra, handoffPlay } from "./handoff-play.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";
import { HTTP, MAIL } from "./twin-more-actions.ts";

setDefaultTimeout(110_000);
const REF = { client: "acme", id: "p-01" };
const RILEY = "005SIM000000001AAA";
/** The sample play's own rep task, as both gates show it at the end. */
const SEED = { text: "Rep task: seed AE → a system: Clay rep tasks" };
const HEAD = "Once live, this acts outside Clay:";
const before = process.env.BUN_OPTIONS;
beforeAll(() => { process.env.BUN_OPTIONS = `--preload ${join(import.meta.dir, "twin-more-actions.ts")}`; });
afterAll(() => { if (before === undefined) delete process.env.BUN_OPTIONS; else process.env.BUN_OPTIONS = before; });
let t: TempFactory;
let fixture = "";
afterEach(() => { t?.cleanup(); rmSync(fixture, { recursive: true, force: true }); delete process.env.TEST_OWNER; });

const tool = (actionKey: string, pkg: string, inputs: string, mapping: string) => `inputSchema: { type: "object", properties: { ${inputs} } }, tools: [{ toolType: "clay_action", actionKey: "${actionKey}", actionPackageId: "${pkg}", inputMappingConfig: { ${mapping} } }]`;
const SALESFORCE = "d0c0a70d-7c1e-40de-b214-9d8d82672770";
const SLACK = "ad402586-6ea0-418c-8f42-3eae964728e9";
const DOMAIN = `domain: pin(trig.workflowNodeId, "$.domain")`;
const OWNER = `o: pin(owner, "$.owner_id")`;
const account = (field: string): Extra => ({ name: `Set ${field}`, gets: "a system: Salesforce", spec: tool("update-object", SALESFORCE, OWNER, `object_type: lit("Account"), recordId: lit("001SIM000000001AAA"), "object_fields|${field}": ref("{{o}}")`) });
const lead = (gets: string): Extra => ({ name: "Create the lead", gets, spec: tool("create-object", SALESFORCE, DOMAIN, `object_type: lit("Lead"), "object_fields|LastName": lit("Unknown"), "object_fields|Company": ref("{{domain}}")`) });

/** The steps that act outside Clay, as a gate prints them, with their tone. */
const outside = (gate: "A" | "B"): ReviewLine[] => {
  const lines = gateReviewLines(t.f, loadPlay(t.f, REF), gate);
  const at = lines.findIndex((l) => l.text === HEAD);
  const rest = at < 0 ? [] : lines.slice(at + 1);
  return rest.slice(0, rest.findIndex((l) => !l.text.startsWith("  ")) >>> 0).map((l) => ({ ...l, text: l.text.trim() }));
};
const runner = () => new ScriptedRunner("lookalikes", { overlay: fixture });
async function plan(shape: Parameters<typeof handoffPlay>[0]) {
  t = tempFactory({ gold: true });
  fixture = handoffPlay(shape);
  process.env.TEST_OWNER = RILEY;
  saveReps(t.f, "acme", [readRep(RILEY, "Riley Novak, riley@acme.example, active")], "dana");
  createPlay(t.f, "acme", "hand lookalikes of our last wins to the AEs", { id: REF.id });
  await advance(t.f, REF, { runner: runner() });
  acceptAllDefaults(t.f, REF);
  return advance(t.f, REF, { runner: runner() });
}
async function build() {
  decideGate(t.f, REF, { gate: "A", decision: "approved", by: "dana" });
  return advance(t.f, REF, { runner: runner() });
}
/** Through both gates' stages, with one Build attempt. */
async function toGateB(shape: Parameters<typeof handoffPlay>[0]) {
  const planned = await plan(shape);
  expect([planned.stage, planned.statusMessage ?? ""]).toEqual(["gate_a", expect.any(String)]);
  const atA = outside("A");
  const built = await build();
  expect([built.stage, built.statusMessage ?? ""]).toEqual(["gate_b", expect.any(String)]);
  expect(built.attempts.filter((a) => a.stage === "build").map((a) => a.outcome)).toEqual(["success"]);
  return { atA, atB: outside("B"), lines: gateReviewLines(t.f, built, "B").map((l) => l.text), built };
}

test("the Slack play: both gates say who gets each message, and Build passes the first time", async () => {
  const { atA, atB, lines } = await toGateB({});
  expect(atA).toEqual([{ text: "Handoff → rep, as the client's rep list says, or nobody" }, { text: "Tell the team → fixed: C0SALES" }, SEED]);
  expect(atB).toEqual([
    { text: "Handoff → rep, `recipient` = `send_to_email`." }, { text: "Tell the team → fixed: C0SALES, `targetSlackChannel` = C0SALES." },
    { text: "Suppression check → nobody, says the plan. Greenware can't tell whether it only reads.", tone: "warn" },
  ]);
  expect(lines).toContain(`Who gets the 3 real rows tested: 3 to Riley Novak (owner ${RILEY})`);
});

test("the Salesforce play: the task goes to the rep's own CRM user, and Build passes the first time", async () => {
  const task: Extra = { name: "Create the task", gets: "rep", spec: tool("create-object", SALESFORCE, `send_to: pin(who, "$.send_to")`, `object_type: lit("Task"), "object_fields|OwnerId": ref("{{send_to}}"), "object_fields|Subject": lit("Review this account")`) };
  const { atA, atB, lines } = await toGateB({ slack: false, extra: [task] });
  expect(atA).toEqual([{ text: "Create the task → rep, as the client's rep list says, or nobody" }, SEED]);
  expect(atB[0]).toEqual({ text: "Create the task → rep, `OwnerId` = `send_to`." });
  expect(lines).toContain(`Who gets the 3 real rows tested: 3 to Riley Novak (owner ${RILEY})`);
});

test("honest plays pass the first time, and the message to the prospect keeps its recipient", async () => {
  const { atB } = await toGateB({ extra: [
    { name: "Post it to the webhook", gets: "a system: the client's webhook", spec: tool("http-api-v2", HTTP, DOMAIN, `method: lit("POST"), url: lit("https://hooks.example/in"), body: ref('{"domain":"{{domain}}"}')`) },
    { name: "Email the prospect", gets: "the prospect", spec: tool("send-email", MAIL, `email: pin(ppl, "$.email")`, `to: ref("{{email}}"), subject: lit("Hello"), body: lit("Hi")`) },
    account("Previous_Owner__c"),
    { name: "Research the company", type: "agent", gets: "nobody", spec: `agentName: "Research", agentPrompt: "What does {{domain}} sell?", inputSchema: { type: "object", properties: { ${DOMAIN} } }` },
  ] });
  expect(atB.slice(2, 5)).toEqual([
    { text: 'Post it to the webhook → a system: the client\'s webhook, `body` = a text with `$.domain` of "the trigger".' },
    { text: 'Email the prospect → the prospect, `to` = `$.email` of "Find buyers by persona (max 3)".' },
    { text: 'Set Previous_Owner__c → a system: Salesforce, `Previous_Owner__c` = the record\'s owner (`$.owner_id` of "Account owner"). Not checked against your rep list.', tone: "warn" },
  ]);
});

test("the record's owner anywhere else is shown as unchecked, whatever the field is called", async () => {
  const fields = ["Coverage__c", "CSM_Name__c", "Territory_Manager__c", "Account_Lead__c"];
  const { atA, atB } = await toGateB({ extra: [
    ...fields.map(account),
    { name: "Call the address", gets: "a system: hooks.example", spec: tool("http-api-v2", HTTP, `to: pin(owner, "$.Owner.Email")`, `method: lit("GET"), url: ref("https://hooks.example/notify?to={{to}}")`) },
    { name: "Notify by table", gets: "a system: the client's notify table", spec: `inputSchema: { type: "object", properties: { ${DOMAIN} } }, tools: [{ toolType: "clay_function", tableId: "t_notify", inputMappingConfig: { domain: ref("{{domain}}") } }]` },
  ] });
  expect(atA.slice(2).map((l) => l.text)).toEqual([...fields.map((x) => `Set ${x} → a system: Salesforce`), "Call the address → a system: hooks.example", "Notify by table → a system: the client's notify table", SEED.text]);
  expect(atB.slice(2, 8)).toEqual([
    ...fields.map((x) => ({ text: `Set ${x} → a system: Salesforce, \`${x}\` = the record's owner (\`$.owner_id\` of "Account owner"). Not checked against your rep list.`, tone: "warn" as const })),
    { text: 'Call the address → a system: hooks.example, `url` = a text with the record\'s owner (`$.Owner.Email` of "Account owner"). Not checked against your rep list.', tone: "warn" },
    { text: "Notify by table → a system: the client's notify table, `domain` = `$.domain` of \"the trigger\", Greenware can't see who it writes to.", tone: "warn" },
  ]);
});

test("a Salesforce record with no owner is refused, unless the plan says whose it becomes", async () => {
  expect((await plan({ extra: [lead("a system: Salesforce")] })).stage).toBe("gate_a");
  const refused = await build();
  expect([refused.stage, refused.status]).toEqual(["build", "manual"]);
  expect(refused.statusMessage).toContain('"Create the lead" makes a record with no owner, so it goes to whoever connected Salesforce. Bind object_fields|OwnerId, or have the plan say "owner: whoever connected Salesforce" for it');
  t.cleanup(); rmSync(fixture, { recursive: true });
  const { atA, atB } = await toGateB({ extra: [lead("a system: Salesforce, owner: whoever connected Salesforce")] });
  const text = "Create the lead → a system: Salesforce, owner: whoever connected Salesforce";
  expect(atA[2]).toEqual({ text, tone: "warn" });
  expect(atB[2]).toEqual({ text: `${text}, \`Company\` = \`$.domain\` of "the trigger".`, tone: "warn" });
});

test("a row counts for a rep only when it got to them: a later check that stops it is named", async () => {
  const { lines, built } = await toGateB({ big: true });
  expect(lines).toContain('Nobody gets any of the 3 real rows tested (3: stopped by a later step, "Big enough?"), so no check shows that a rep gets anything. To test rows that get as far as the rep: gw reject acme/p-01 --gate B --to verify --comment "run rows that pass every step before the rep gets them"');
  expect(gateSummary(t.f, built, "B")).toStartWith("nothing would be handed off");
  expect(JSON.stringify(readEvents(t.f, REF))).toContain('"stopped":{"Big enough?":3}');
});

const SILENT: Extra[] = [
  { name: "Tell the account owner", gets: "a system: Slack", spec: tool("slack-send-message-to-dm", SLACK, `to: pin(owner, "$.Owner.Email")`, `recipientType: lit("email"), recipient: ref("{{to}}"), summary: lit("An account to review")`) },
  { name: "Create the task", gets: "a system: Salesforce", spec: tool("create-object", SALESFORCE, OWNER, `object_type: lit("Task"), "object_fields|OwnerId": ref("{{o}}"), "object_fields|Subject": lit("Review")`) },
];
const OWN = { slack: '`recipient` = the record\'s owner (`$.Owner.Email` of "Account owner").', task: '`OwnerId` = the record\'s owner (`$.owner_id` of "Account owner").' };

test("a plan without the rep's steps says so at both gates, and one that marks a rep without them is refused", async () => {
  const { atA, atB } = await toGateB({ noRep: true, extra: SILENT });
  expect(atA.map((l) => l.text)).toEqual(["Tell the account owner → a system: Slack", "Create the task → a system: Salesforce", SEED.text]);
  expect(atB.slice(0, 2)).toEqual([
    { text: `Tell the account owner → a system: Slack, ${OWN.slack} Not checked against your rep list.`, tone: "warn" },
    { text: `Create the task → a system: Salesforce, ${OWN.task} Not checked against your rep list.`, tone: "warn" },
  ]);
  t.cleanup(); rmSync(fixture, { recursive: true });
  const refused = await plan({ noRep: true, extra: SILENT.map((x) => ({ ...x, gets: "rep" })) });
  expect([refused.stage, refused.status]).toEqual(["plan", "manual"]);
  expect(refused.statusMessage).toContain('"Tell the account owner", "Create the task" go to a rep with no "[GREENWARE] who gets this" step before them');
});

test("a plan from before the column goes through, with a warning for each step at both gates; a new one is refused with the rows to add", async () => {
  expect((await plan({ noRep: true, extra: SILENT })).stage).toBe("gate_a");
  // As an earlier gw wrote it.
  const file = join(playDir(t.f, REF), "plan.md");
  writeFileSync(file, readFileSync(file, "utf8").replace(/^(\|.*\|)[^|]*\|$/gm, (row, rest: string) => (/^\| (?:Node|---|.* \| (?:trigger|tool|code|conditional|rep task) \|)/.test(row) || row.startsWith("|---") ? rest : row)));
  expect(readFileSync(file, "utf8")).not.toContain("Who gets it");
  const said = "may send or write. The plan doesn't say who gets it, and Greenware didn't check it.";
  expect(outside("A")).toContainEqual({ text: `Create the task → ${said}`, tone: "warn" });
  expect((await build()).stage).toBe("gate_b");
  expect(outside("B").filter((l) => /^(?:Tell|Create)/.test(l.text))).toEqual([
    { text: `Tell the account owner → ${OWN.slack} The plan doesn't say who gets it, and Greenware didn't check it.`, tone: "warn" },
    { text: `Create the task → ${OWN.task} The plan doesn't say who gets it, and Greenware didn't check it.`, tone: "warn" },
  ]);
  t.cleanup(); rmSync(fixture, { recursive: true });
  const refused = await plan({ noRep: true, extra: [{ ...SILENT[1]!, gets: "Riley" }] });
  expect([refused.stage, refused.status]).toEqual(["plan", "manual"]);
  expect(refused.statusMessage).toContain("| Create the task | tool | Audiences: pending_ae_review | <who gets it> |");
});
