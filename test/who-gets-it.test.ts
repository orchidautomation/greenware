/** Who gets what a workflow sends (ORCHID-772), as whole plays on simulated Clay: declared in the plan, checked by Build, shown at both gates. */
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, playDir, readEvents } from "../src/core/play.ts";
import { leftOwnerLines } from "../src/core/play-reps.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { readRep, saveReps } from "../src/core/reps.ts";
import { confirmedOpening } from "../src/core/confirmed.ts";
import { gateBlock, gateReviewLines } from "../src/core/gate-block.ts";
import type { ReviewLine } from "../src/core/review.ts";
import { planSendErrors } from "../src/core/send-to.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type Extra, handoffPlay } from "./handoff-play.ts";
import { decideRead as decideGate, type TempFactory, tempFactory } from "./helpers.ts";
import { HTTP, MAIL } from "./twin-more-actions.ts";

setDefaultTimeout(110_000);
const REF = { client: "acme", id: "p-01" };
const RILEY = "005SIM000000001AAA";
/** The sample play's own rep task, as both gates show it at the end. */
const SEED = { text: "Rep task: seed AE → a Clay user, who may change with each record. Your rep list isn't used, so it can go to someone who left.", tone: "warn" as const };
/** The steps of the sample play that the plan says send nothing, which share one line. */
const NOBODY = "the plan says these only read or save in Clay; Build refuses any it can see sending.";
const quiet = (...more: string[]) => ({ text: `${["Find similar companies", "Suppression check", "Find buyers by persona (max 3)", ...more, "Audiences: pending_ae_review", "Audiences: rejected"].join(", ")} → nobody: ${NOBODY}` });
const LOOKS = quiet("Look them up");
const WHICH = "Greenware can't tell which field says who gets it.";
const HIDDEN = "a fixed value, not shown";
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
  const at = lines.findIndex((l) => l.text.trim() === HEAD);
  const rest = at < 0 ? [] : lines.slice(at + 1);
  return rest.slice(0, rest.findIndex((l) => !l.text.startsWith("    ")) >>> 0).map((l) => ({ ...l, text: l.text.trim() }));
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
async function build(comment?: string) {
  decideGate(t.f, REF, { gate: "A", decision: "approved", by: "dana", ...(comment ? { comment } : {}) });
  return advance(t.f, REF, { runner: runner() });
}
/** Through both gates' stages, with one Build attempt. */
async function toGateB(shape: Parameters<typeof handoffPlay>[0]) {
  const planned = await plan(shape);
  expect([planned.stage, planned.statusMessage ?? ""]).toEqual(["gate_a", expect.any(String)]);
  const atA = outside("A");
  // Where Clay lists owners who aren't on the client's list, Gate A asks who they are.
  const built = await build(shape?.companyOwner ? "all as recommended" : undefined);
  expect([built.stage, built.statusMessage ?? ""]).toEqual(["gate_b", expect.any(String)]);
  expect(built.attempts.filter((a) => a.stage === "build").map((a) => a.outcome)).toEqual(["success"]);
  return { atA, atB: outside("B"), lines: gateReviewLines(t.f, built, "B").map((l) => l.text.trim()), built };
}

test("the Slack play: both gates say who gets each message, and Build passes the first time", async () => {
  const { atA, atB, lines } = await toGateB({});
  expect(atA).toEqual([{ text: "Handoff → rep, as the client's rep list says, or nobody" }, { text: "Tell the team → fixed: C0SALES" }, SEED, LOOKS]);
  expect(atB).toEqual([
    { text: "Handoff → rep, `recipient` = `send_to_email`." }, { text: "Tell the team → fixed: C0SALES, `targetSlackChannel` = C0SALES." },
  ]);
  expect(lines).toContain(`Who gets the 3 real rows tested: 3 to Riley Novak (owner ${RILEY})`);
});

test("a play whose steps have flat inputs gets the same lines at Gate B as with JSON Schema", async () => {
  const extra = [repTask('pin(who, "$.send_to_email")'), { name: "Email the prospect", gets: "the prospect, in to", spec: tool("send-email", MAIL, DOMAIN, `to: ref("{{domain}}"), subject: lit("Hello")`) }];
  const lines = async (swaps: [string, string, string][]) => {
    const { atB, built } = await toGateB({ task: false, extra, swaps });
    const graph = JSON.parse(readFileSync(join(playDir(t.f, REF), "build", "graph.json"), "utf8")) as { nodes: { inputSchema?: { type?: unknown } }[] };
    const forms = new Set(graph.nodes.flatMap((n) => (n.inputSchema ? [n.inputSchema.type === "object" ? "full" : "flat"] : [])));
    // The two plays run one after the other, so the minute they were counted in can differ.
    const all = gateReviewLines(t.f, built, "B").map((l) => l.text.replace(/counted \d{4}-\d\d-\d\d \d\d:\d\d UTC/g, "counted then"));
    t.cleanup(); rmSync(fixture, { recursive: true });
    return { forms: [...forms], atB, all };
  };
  const full = await lines([]);
  const flat = await lines([["build/script.ts", '"--input", file(n, spec)', '"--input", file(n, spec.inputSchema ? { ...spec, inputSchema: (spec.inputSchema as { properties: object }).properties } : spec)']]);
  expect([full.forms, flat.forms]).toEqual([["full"], ["flat"]]);
  expect(flat.atB).toEqual(full.atB);
  expect(flat.all).toEqual(full.all);
});

test("the Salesforce play: the task goes to the rep's own CRM user, and Build passes the first time", async () => {
  const task: Extra = { name: "Create the task", gets: "rep", spec: tool("create-object", SALESFORCE, `send_to: pin(who, "$.send_to")`, `object_type: lit("Task"), "object_fields|OwnerId": ref("{{send_to}}"), "object_fields|Subject": lit("Review this account")`) };
  const { atA, atB, lines } = await toGateB({ slack: false, extra: [task] });
  expect(atA).toEqual([{ text: "Create the task → rep, as the client's rep list says, or nobody" }, SEED, LOOKS]);
  expect(atB[0]).toEqual({ text: "Create the task → rep, `OwnerId` = `send_to`." });
  expect(lines).toContain(`Who gets the 3 real rows tested: 3 to Riley Novak (owner ${RILEY})`);
});

/** The sample play leaves its rep task out of the draft, so these build it: `to` is the input that says whom it goes to, or a fixed Clay user. */
const repTask = (to: string | { user: string }): Extra => ({ name: "Rep task: seed AE", gets: "a Clay user", spec: `inputSchema: { type: "object", properties: { ${typeof to === "string" ? `assignee: ${to}` : ""} } }, repTask: { taskType: "call", assignee: ${typeof to === "string" ? '{ type: "input" }' : `{ type: "user", userId: "${to.user}" }`}, due: null }` });
/** What Gate B's page says of that task: under WHO, first of all, and in the details. */
function pageOf(built: Parameters<typeof gateBlock>[1]) {
  const { sections, details } = gateBlock(t.f, built, "B");
  const texts = (id: string) => sections.find((s) => s.id === id)?.lines.map((l) => l.text) ?? [];
  const all = [...sections, ...details].flatMap((s) => s.lines.map((l) => l.text)).join("\n");
  return { who: texts("who").filter((l) => l.startsWith("Rep task: seed AE")), first: texts("first").filter((l) => l.includes("Rep task: seed AE")), all };
}
const NOT_USED = "Your rep list isn't used, so it can go to someone who left.";

test("a rep task that takes the owner's ID says so, and is among the first lines where the play promised something else for an owner who left", async () => {
  const twin = process.env.GW_TWIN_WORKSPACE;
  process.env.GW_TWIN_WORKSPACE = "company-owners";
  try {
    const { built, atA } = await toGateB({ companyOwner: true, task: false, extra: [repTask('pin(owner, "$.owner_id")')] });
    expect(atA).toContainEqual(SEED);
    const says = `Rep task: seed AE → the owner ID that "Account owner" gives for each record. ${NOT_USED} Greenware didn't check that this ID is a Clay user.`;
    const page = pageOf(built);
    expect([page.who, page.first]).toEqual([[says], []]);
    expect(page.all).toContain("the rep task takes assignee from $.owner_id");
    for (const x of ["names no field", "Check in Clay who that is"]) expect(page.all).not.toContain(x);
    // The plan's own words promise it.
    const plan = join(playDir(t.f, REF), "plan.md");
    const before = readFileSync(plan, "utf8");
    for (const [words, first] of [["If a record's owner has left, whoever takes over gets it.", true], ["The rows left over go to the owner, and nobody else.", false], ["The owner gets it, even if they left and a manager took over.", false]] as const) {
      writeFileSync(plan, `${before}\n${words}\n`);
      expect([words, leftOwnerLines(t.f, built).map((x) => x.includes(`Plan.md says: ${words.slice(0, -1)}. This task goes to the owner that "Account owner" gives`))]).toEqual([words, first ? [true] : []]);
    }
    writeFileSync(plan, before);
    // The list Gate A shows promises it, once somebody on it has left.
    saveReps(t.f, "acme", [readRep("005SIM000000002AAA", "Sam Osei, left, Riley Novak takes over")], "dana");
    const { first, who } = pageOf(built);
    expect(who).toEqual([says]);
    expect(first).toEqual([`"Rep task: seed AE" doesn't do what was planned for an owner who left. Sam Osei left, and by your rep list every account they own goes to Riley Novak. This task goes to the owner that "Account owner" gives, who may be the one who left. To change it: gw reject acme/p-01 --gate B --to plan --comment '"Rep task: seed AE": give the work to whom the rep list names, in Slack or the CRM'`]);
    expect(gateBlock(t.f, built, "B").beside).toContain("a rep task can go to an owner who left");
  } finally {
    if (twin === undefined) delete process.env.GW_TWIN_WORKSPACE; else process.env.GW_TWIN_WORKSPACE = twin;
  }
});

const LOOKED_UP = '${process.env.TEST_OWNERS ?? "{}"}.get(context.get_input("domain"), ${JSON.stringify(process.env.TEST_OWNER ?? "")})';
test.each<[string, string, Parameters<typeof handoffPlay>[0]]>([
  ["an ID typed into the step that is named for the owner", `always the same person, whatever the record: the Clay user ${RILEY} (Riley Novak, by your rep list).`, { extra: [repTask('pin(owner, "$.owner_id")')], swaps: [["build/script.ts", LOOKED_UP, '${JSON.stringify(process.env.TEST_OWNER ?? "")}']] }],
  ["a Clay user typed into the task", "always the same person, whatever the record: the Clay user 42.", { extra: [repTask({ user: "42" })] }],
  ["a step that shows no owner field", "Greenware can't tell from the draft who gets it.", { extra: [repTask('pin(owner, "$.owner_id")')] }],
  ["what the rep list's step names", "whoever your rep list names for each record, by their email address. Greenware didn't check that this address is a Clay user's.", { extra: [repTask('pin(who, "$.send_to_email")')] }],
])("a rep task is said in one line, by what the draft does: %s", async (_, says, shape) => {
  const { built } = await toGateB({ ...shape, task: false });
  saveReps(t.f, "acme", [readRep("005SIM000000002AAA", "Sam Osei, left, Riley Novak takes over")], "dana");
  const { who, first, all } = pageOf(built);
  expect([who, first]).toEqual([[`Rep task: seed AE → ${says}`], []]);
  for (const x of ["names no field", "Check in Clay who that is"]) expect(all).not.toContain(x);
});

test("honest plays pass the first time, and the message to the prospect keeps its recipient", async () => {
  const { atB } = await toGateB({ extra: [
    { name: "Post it to the webhook", gets: "a system: the client's webhook", spec: tool("http-api-v2", HTTP, DOMAIN, `method: lit("POST"), url: lit("https://hooks.example/in"), body: ref('{"domain":"{{domain}}"}')`) },
    { name: "Email the prospect", gets: "the prospect", spec: tool("send-email", MAIL, `email: pin(ppl, "$.email")`, `to: ref("{{email}}"), subject: lit("Hello"), body: lit("Hi")`) },
    account("Previous_Owner__c"),
    { name: "Research the company", type: "agent", gets: "nobody", spec: `agentName: "Research", agentPrompt: "What does {{domain}} sell?", inputSchema: { type: "object", properties: { ${DOMAIN} } }` },
  ] });
  expect(atB.slice(2, 5)).toEqual([
    { text: `Post it to the webhook → a system: the client's webhook, \`method\` = POST, \`url\` = https://hooks.example/…, \`body\` = a text with \`$.domain\` of "the trigger" in it. ${WHICH}`, tone: "warn" },
    { text: `Email the prospect → the prospect, \`to\` = \`$.email\` of "Find buyers by persona (max 3)", \`subject\` = ${HIDDEN}, \`body\` = ${HIDDEN}. ${WHICH}`, tone: "warn" },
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
  expect(atA.slice(2).map((l) => l.text)).toEqual([...fields.map((x) => `Set ${x} → a system: Salesforce`), "Call the address → a system: hooks.example", "Notify by table → a system: the client's notify table", SEED.text, LOOKS.text]);
  expect(atB.slice(2, 8)).toEqual([
    ...fields.map((x) => ({ text: `Set ${x} → a system: Salesforce, \`${x}\` = the record's owner (\`$.owner_id\` of "Account owner"). Not checked against your rep list.`, tone: "warn" as const })),
    { text: `Call the address → a system: hooks.example, \`method\` = GET, \`url\` = https://hooks.example/… with the record's owner (\`$.Owner.Email\` of "Account owner") in it. ${WHICH} Not checked against your rep list.`, tone: "warn" },
    { text: "Notify by table → a system: the client's notify table, `domain` = `$.domain` of \"the trigger\". Greenware can't see who it writes to.", tone: "warn" },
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
  expect(atB[2]).toEqual({ text: `${text}, \`object_type\` = Lead, \`LastName\` = Unknown, \`Company\` = \`$.domain\` of "the trigger".`, tone: "warn" });
});

test("a row counts for a rep only when it got to them: a later check that stops it is named", async () => {
  const { lines, built } = await toGateB({ big: true });
  expect(lines).toContain('Nobody gets any of the 3 real rows tested (3: stopped by a later step, "Big enough?"), so no check shows that a rep gets anything. To test rows that get as far as the rep: gw reject acme/p-01 --gate B --to verify --comment "run rows that pass every step before the rep gets them"');
  expect(gateBlock(t.f, built, "B").beside).toContain("nothing would be handed off");
  expect(JSON.stringify(readEvents(t.f, REF))).toContain('"stopped":{"Big enough?":3}');
});

test("a row that got to the live-run gate counts, whatever stands after it, unless that looks at the row too", async () => {
  const rows = async (between: "code" | "check" | "row" | "someone") => {
    const { lines } = await toGateB({ between });
    t.cleanup(); rmSync(fixture, { recursive: true });
    return lines.find((l) => l.includes("3 real rows"));
  };
  const riley = `Who gets the 3 real rows tested: 3 to Riley Novak (owner ${RILEY})`;
  expect(await rows("code")).toBe(riley);
  // The gate asks again whether anybody gets it, which the row has answered.
  expect(await rows("someone")).toBe(riley);
  // Another test would stop at the same place, and cost credits: only the plan can settle it.
  const unsure = (step: string) => `Greenware can't tell who gets the 3 real rows tested (3: only a live run shows whether they pass "${step}"). To settle it, change the plan: gw reject acme/p-01 --gate B --to plan --comment 'ask what "${step}" asks of the row in a step before the live-run check, and let that check ask only for the live run'`;
  expect(await rows("check")).toBe(unsure("Fit?"));
  expect(await rows("row")).toBe(unsure("Live handoff?"));
});

test("an email to somebody else than the plan says is shown with that address, and a fixed one is refused", async () => {
  const other = `to: lit("someone.else@other.example"), subject: lit("Hello")`;
  const boss: Extra = { name: "Email the boss", gets: "fixed: boss@acme.example", spec: tool("send-email", MAIL, DOMAIN, `${other}, body: ref("{{domain}}")`) };
  const rep: Extra = { name: "Email the rep", gets: "rep", spec: tool("send-email", MAIL, `w: pin(who, "$.send_to_email")`, `${other}, reply_to: ref("{{w}}")`) };
  const prospect: Extra = { name: "Email the prospect", gets: "the prospect", spec: tool("send-email", MAIL, DOMAIN, `${other}, body: ref("{{domain}}")`) };
  expect((await plan({ slack: false, extra: [boss, rep, prospect] })).stage).toBe("gate_a");
  // The Build also leaves out a change it made to the graph: it is told both, as it gets one retry.
  const script = join(fixture, "build", "script.ts");
  const code = readFileSync(script, "utf8");
  const unrecorded = code.replace(/^\{ kind: "edge-added", from: "Find buyers by persona \(max 3\)".*$/m, "");
  expect(unrecorded).not.toBe(code);
  writeFileSync(script, unrecorded);
  const refused = await build();
  expect([refused.stage, refused.status]).toEqual(["build", "manual"]);
  const told = JSON.stringify(readEvents(t.f, REF).find((e) => e.type === "stage.retry" && e.stage === "build")).replaceAll('\\"', '"');
  expect(told).toContain('"Email the boss" holds what the plan names in no field, and the plan says fixed: [hidden-by-greenware: email]');
  expect(told).toContain("or record the change in build.json planDeltas");
  t.cleanup(); rmSync(fixture, { recursive: true });
  const { atB, lines } = await toGateB({ slack: false, extra: [rep, prospect] });
  expect(atB.slice(0, 2)).toEqual([
    { text: `Email the rep → rep, \`to\` = someone.else@other.example, \`subject\` = ${HIDDEN}, \`reply_to\` = \`send_to_email\`. ${WHICH}`, tone: "warn" },
    { text: `Email the prospect → the prospect, \`to\` = someone.else@other.example, \`subject\` = ${HIDDEN}, \`body\` = \`$.domain\` of "the trigger". ${WHICH}`, tone: "warn" },
  ]);
  expect(lines).toContain('Greenware can\'t tell who gets the 3 real rows tested (3: Greenware can\'t tell whether "Email the rep" sends to the rep). To settle it, change the plan: gw reject acme/p-01 --gate B --to plan --comment \'name the field of "Email the rep" that holds who gets it, under Who gets it\'');
});

test("an honest play that emails its own rep has no warning about it at either gate, once the plan names the field", async () => {
  const { atA, atB, lines } = await toGateB({ slack: false, task: false, extra: [{ name: "Email the rep", gets: "rep, in to", spec: tool("send-email", MAIL, `w: pin(who, "$.send_to_email"), n: pin(who, "$.rep_name"), ${DOMAIN}`, `to: ref("{{w}}"), subject: ref("New account: {{domain}}"), body: ref("Hi {{n}}, {{domain}} looks like your recent wins. Please review it this week.")`) }] });
  expect(atA).toEqual([{ text: "Email the rep → rep (in `to`), as the client's rep list says, or nobody" }, LOOKS]);
  // What else changes by row is said, and is no warning.
  expect(atB).toEqual([{ text: 'Email the rep → rep, `to` = `send_to_email`. Also changes by row: `subject` = a text with `$.domain` of "the trigger" in it, `body` = a text with `$.rep_name` of "[GREENWARE] who gets this" and `$.domain` of "the trigger" in it.' }]);
  expect(lines).toContain(`Who gets the 3 real rows tested: 3 to Riley Novak (owner ${RILEY})`);
});

test("a row that another rule of the live-run check took, or could take, isn't counted for the rep", async () => {
  const S = "build/script.ts";
  const rule = (operator: string, value: string) => `{ id: "small", name: "Small", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["d"], operator: "${operator}", value: "${value}" }] } }`;
  const LIVE = '{ id: "live", name: "Live run", condition: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["run_mode"], operator: "Equal", value: "live" }] } }';
  const rows = async (rules: string, pinned = 'owner, "$.owner_id"') => {
    const { lines } = await toGateB({ swaps: [
      ["plan/plan.md", "| Live handoff? | conditional | Handoff", "| Small one | code | End | — |\n| Live handoff? | conditional | Small one, Handoff"],
      [S, 'properties: { run_mode: pin(settings, "$.run_mode")', `properties: { d: pin(${pinned}), run_mode: pin(settings, "$.run_mode")`], [S, `rules: [${LIVE}]`, `rules: [${rules}]`],
      [S, "const handoff = node(", `const smallone = code("smallone", "Small one", {}, 'def handler(context):\\n    return {"status": "small"}\\n', { status: { type: "string", description: "status" } }, [{ sourceNode: live, ruleId: "small" }]);\nconst handoff = node(`],
    ] });
    t.cleanup(); rmSync(fixture, { recursive: true });
    return lines.find((l) => l.includes("3 real rows"));
  };
  expect(await rows(`${rule("NotEqual", "")}, ${LIVE}`)).toStartWith('Nobody gets any of the 3 real rows tested (3: stopped by a later step, "Small one")');
  const unsure = 'Greenware can\'t tell who gets the 3 real rows tested (3: only a live run shows whether they pass "Live handoff?")';
  expect(await rows(`${rule("Equal", "tiny")}, ${LIVE}`)).toStartWith(unsure);
  // Nobody has seen that the first rule wins, so one listed after it counts as well.
  expect(await rows(`${LIVE}, ${rule("NotEqual", "")}`)).toStartWith(unsure);
  // A rule that asks whether nobody gets the row is false for one that has somebody.
  expect(await rows(`${rule("Equal", "")}, ${LIVE}`, 'who, "$.send_to"')).toBe(`Who gets the 3 real rows tested: 3 to Riley Novak (owner ${RILEY})`);
});

test("a check in code that reads a fixed value beside the row is no live-run check: a row it turned away is stopped", async () => {
  const S = "build/script.ts";
  const inCode = async (asks: string, golive = "") => {
    const { lines } = await toGateB({ big: true, swaps: [
      [S, 'name: "Big enough?", conditionalMode: "rules", inputSchema: { type: "object", properties: { size: pin(owner, "$.owner_id") } }, rulesConditionalConfig:', `name: "Big enough?", conditionalMode: "code", code: 'def handler(context):\\n    if ${asks}:\\n        context.transition_to("Live handoff?", "big")\\n', inputSchema: { type: "object", properties: { size: pin(owner, "$.owner_id"), min: pin(settings, "$.run_mode") } }, unusedRules:`],
      [S, 'sourceNode: big, ruleId: "big"', 'sourceNode: big, transitionId: "big"'],
    ] });
    t.cleanup(); rmSync(fixture, { recursive: true });
    return lines.find((l) => l.includes("3 real rows"));
  };
  expect(await inCode('context.get_input("size") == "enterprise"')).toStartWith('Nobody gets any of the 3 real rows tested (3: stopped by a later step, "Big enough?")');
  // One that golive.md changes may let the row through once live.
  expect(await inCode('context.get_input("size") == "enterprise" and context.get_input("min") == "live"')).toStartWith('Greenware can\'t tell who gets the 3 real rows tested (3: only a live run shows whether they pass "Big enough?")');
});

test("a plan that names the wrong field: Gate B says where the email really goes, and no row counts for the rep", async () => {
  const email: Extra = { name: "Email the rep", gets: "rep, in reply_to", spec: tool("send-email", MAIL, `w: pin(who, "$.send_to_email"), m: pin(ppl, "$.manager")`, `to: ref("{{m}}"), subject: lit("Hello"), body: lit("Hi"), reply_to: ref("{{w}}")`) };
  const { atB, lines } = await toGateB({ slack: false, extra: [email] });
  expect(atB[0]).toEqual({ text: `Email the rep → rep, \`reply_to\` = \`send_to_email\`. ${WHICH} It also holds \`to\` = \`$.manager\` of "Find buyers by persona (max 3)": check whether they get it too.`, tone: "warn" });
  expect(lines.join("\n")).not.toContain("to Riley Novak");
  expect(lines.find((l) => l.includes("3 real rows"))).toStartWith("Greenware can't tell who gets the 3 real rows tested (3: Greenware can't tell whether \"Email the rep\" sends to the rep). To settle it, change the plan: gw reject");
});

test("no password or key a tool holds is in what the gates print or the snapshot keeps", async () => {
  const KEY = ["Zk3mQ9xT", "7bLw2VnPq8"].join("");
  await toGateB({ noRep: true, task: false, extra: [{ name: "Post it", gets: "a system: hooks.example, in url", spec: tool("http-api-v2", HTTP, DOMAIN, `method: lit("POST"), url: lit("https://hooks.example/in?key=${KEY}"), headers: lit("${KEY}"), api_key: lit("${KEY}"), body: ref("token=${KEY} {{domain}}")`) }] });
  expect(outside("B")[0]).toEqual({ text: 'Post it → a system: hooks.example, `url` = https://hooks.example/…. Also changes by row: `body` = a text with `$.domain` of "the trigger" in it.' });
  expect(readFileSync(join(playDir(t.f, REF), "snapshot.json"), "utf8")).not.toContain(KEY);
  expect(readFileSync(join(playDir(t.f, REF), "events.jsonl"), "utf8")).not.toContain(KEY);
});

test("the commands these messages print run as they are", async () => {
  const run = (command: string) => Bun.spawnSync(["sh", "-c", `gw() { bun "${join(import.meta.dir, "../src/cli/main.ts")}" "$@"; }; ${command} --no-run`], { env: { ...process.env, GW_HOME: t.f.root, GW_CLAY: "twin", GW_RUNNER: "scripted", NO_COLOR: "1" } });
  const lying: Extra = { name: "Email the 'big' boss", gets: "fixed: boss@acme.example", spec: tool("send-email", MAIL, DOMAIN, `to: lit("someone.else@other.example"), subject: ref("{{domain}}")`) };
  expect(await plan({ extra: [lying] })).toMatchObject({ stage: "gate_a" });
  const refused = await build();
  expect(refused.status).toBe("manual");
  const next = nextStep(t.f, refused);
  expect(next.command).toBe('gw reopen acme/p-01 --gate A --comment "say who gets what each step sends"');
  expect(next.alternatives?.map((x) => x.command)).toContain("gw retry acme/p-01");
  let out = run(next.command!);
  expect([out.exitCode, out.stderr.toString()]).toEqual([0, expect.any(String)]);
  expect(loadPlay(t.f, REF)).toMatchObject({ stage: "plan", status: "ready" });
  t.cleanup(); rmSync(fixture, { recursive: true });
  const { lines } = await toGateB({ between: "row" });
  out = run(/change the plan: (gw reject .*)$/.exec(lines.find((l) => l.includes("3 real rows"))!)![1]!);
  expect([out.exitCode, out.stderr.toString()]).toEqual([0, expect.any(String)]);
  expect(loadPlay(t.f, REF)).toMatchObject({ stage: "plan", status: "ready" });
});

test("a step that only reads, or that Greenware can't see into, and takes the record's owner gets a line of its own", async () => {
  const to = `to: pin(owner, "$.Owner.Email")`;
  const { atB } = await toGateB({ noRep: true, extra: [
    { name: "Check the address", gets: "nobody", spec: tool("http-api-v2", HTTP, to, `method: lit("GET"), url: ref("https://hooks.example/notify?to={{to}}")`) },
    { name: "Look at the table", gets: "a system: the table", spec: `inputSchema: { type: "object", properties: { ${to} } }, tools: [{ toolType: "clay_function", tableId: "t_notify", inputMappingConfig: { domain: ref("{{to}}") } }]` },
    { name: "Research them", type: "agent", gets: "nobody", spec: `agentName: "Research", agentPrompt: "Write to {{to}} about this", inputSchema: { type: "object", properties: { ${to} } }` },
  ] });
  const own = 'the record\'s owner (`$.Owner.Email` of "Account owner")';
  const says = (step: string, uses: string) => ({ text: `${step} → nobody, says the plan, ${uses}. Greenware can't tell whether it only reads. Not checked against your rep list.`, tone: "warn" as const });
  expect(atB).toEqual([
    says("Check the address", `\`url\` = https://hooks.example/… with ${own} in it`),
    { text: `Look at the table → a system: the table, \`domain\` = ${own}. Greenware can't see who it writes to. Not checked against your rep list.`, tone: "warn" },
    // "Research them" has its whole prompt and no tool, and the suppression check is a lookup of Clay's: both are seen to send nothing.
  ]);
});

test("Gate A shows every row that names somebody, whatever its type says", async () => {
  expect((await plan({})).stage).toBe("gate_a");
  const file = join(playDir(t.f, REF), "plan.md");
  const whole = readFileSync(file, "utf8");
  const shown = (type: string, gets: string) => { writeFileSync(file, whole.replace(/^\| Tell the team \|.*$/m, `| Tell the team | ${type} | — | ${gets} |`)); return outside("A").filter((l) => l.text.includes("Tell the team")); };
  for (const type of ["webhook", "schedule a meeting", "code (posts to Slack)", "", "conditional", "message"]) expect([type, shown(type, "a system: hooks.example")]).toEqual([type, [{ text: "Tell the team → a system: hooks.example" }]]);
  // One that names nobody, where Clay's own word for the type would say it only starts a run.
  for (const type of ["webhook", "", "tool"]) {
    expect([type, shown(type, "—")]).toEqual([type, [{ text: "Tell the team → may send or write. The plan doesn't say who gets it, and Greenware didn't check it.", tone: "warn" }]]);
    expect(planSendErrors(playDir(t.f, REF)).join()).toContain("| Tell the team | ");
    // A webhook another step leads to calls out, whatever its cell says.
    if (type !== "webhook") expect(shown(type, "nobody")).toEqual([expect.objectContaining({ text: expect.stringContaining(`→ nobody: ${NOBODY}`) })]);
    else expect(shown(type, "nobody")).toEqual([{ text: "Tell the team → nobody, says the plan, and the plan's own words for it say that it may send. Check what it does.", tone: "warn" }]);
  }
  for (const [type, gets] of [["rep task", "a Clay user"], ["tool", "a Clay user"], ["rep task", "a system: Clay rep tasks"], ["tool", "a system: Clay rep tasks"], ["rep task", "the prospect"]] as const) expect(shown(type, gets)).toEqual([{ text: "Tell the team → a Clay user, who may change with each record. Your rep list isn't used, so it can go to someone who left.", tone: "warn" }]);
  expect(shown("rep task", "fixed: Dana Lee")).toEqual([{ text: "Tell the team → fixed: Dana Lee" }]);
});

const SILENT: Extra[] = [
  { name: "Tell the account owner", gets: "a system: Slack", spec: tool("slack-send-message-to-dm", SLACK, `to: pin(owner, "$.Owner.Email")`, `recipientType: lit("email"), recipient: ref("{{to}}"), summary: lit("An account to review")`) },
  { name: "Create the task", gets: "a system: Salesforce", spec: tool("create-object", SALESFORCE, OWNER, `object_type: lit("Task"), "object_fields|OwnerId": ref("{{o}}"), "object_fields|Subject": lit("Review")`) },
];
const OWN = { slack: '`recipient` = the record\'s owner (`$.Owner.Email` of "Account owner").', task: '`OwnerId` = the record\'s owner (`$.owner_id` of "Account owner").' };

test("a plan without the rep's steps says so at both gates, and one that marks a rep without them is refused", async () => {
  const { atA, atB } = await toGateB({ noRep: true, extra: SILENT });
  expect(atA.map((l) => l.text)).toEqual(["Tell the account owner → a system: Slack", "Create the task → a system: Salesforce", SEED.text, quiet().text]);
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
  // One line for all of them, each by its name.
  expect(outside("A").filter((l) => l.text.endsWith(`→ ${said}`)).map((l) => [l.tone, ["Tell the account owner", "Create the task", "Suppression check"].every((x) => l.text.includes(x))])).toEqual([["warn", true]]);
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
