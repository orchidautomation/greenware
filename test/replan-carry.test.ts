/**
 * What survives a replan or a new Gate A, and what it is matched on (ORCHID-739). Anything a person recorded or ruled
 * answers one question; when the plan asks another, it is open again and Gate A says so.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { injectFault } from "../src/clay/twin-faults.ts";
import { buildStopBeforeAgent, reasonHolds, settledItems } from "../src/core/blocked-build.ts";
import { acceptFindings, advance } from "../src/core/engine.ts";
import { loadApproval, reopenGate } from "../src/core/gates.ts";
import { checkOwedTodos, owedTodos } from "../src/core/owed.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { loadSetup, personTodos, playSettings, recordPersonTodoDone } from "../src/core/setup.ts";
import { inventedRows, personRowUses, rememberedInvented, rememberInvented } from "../src/core/test-rows.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, decideShown, type TempFactory, tempFactory } from "./helpers.ts";
import { twinWithout } from "./twin-connections.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
afterEach(() => t?.cleanup());

type Raw = Record<string, any>;
const scripted = new ScriptedRunner("lookalikes");
const file = (ref: PlayRef, name: string) => join(playDir(t.f, ref), name);
const edit = (ref: PlayRef, name: string, change: (v: Raw) => void) => {
  const v = JSON.parse(readFileSync(file(ref, name), "utf8"));
  change(v);
  writeFileSync(file(ref, name), JSON.stringify(v));
};
const approve = (ref: PlayRef, ackTodos?: string[]) => decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no closed-won history", ackTodos });
const shown = (ref: PlayRef) => gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text).join("\n");
const entry = (ref: PlayRef, key: string) => loadSetup(t.f, ref)!.external.find((x) => x.key === key)!;
const atGateA = (ref: PlayRef) => savePlay(t.f, { ...loadPlay(t.f, ref), stage: "gate_a", status: "gate" });

async function planned(external: Raw[]): Promise<PlayRef> {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "p" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  edit(ref, "prereqs.json", (v) => { v.external = external; });
  return ref;
}
/** Back at Gate A with the plan's first to-do changed. */
function replanned(ref: PlayRef, change: (todo: Raw) => void = () => {}): void {
  savePlay(t.f, { ...loadPlay(t.f, ref), status: "stopped" });
  reopenGate(t.f, ref, { gate: "A", comment: "Send the handoffs to someone else", by: "dana" });
  edit(ref, "prereqs.json", (v) => change(v.external[0]));
  atGateA(ref);
}

const owner = { key: "owner.email", what: "The fallback owner's email", neededBy: "launch", setting: { name: "owner_email", where: "HubSpot > Settings > Users", kind: "text" } };
const connect = { key: "crm.connect", what: "Connect Attio and confirm it is the production workspace", neededBy: "launch", reason: "connection_missing", connection: "attio", brings: "nothing" };

describe("a value a person recorded", () => {
  const recorded = async (todo: Raw, value: string | null) => {
    const ref = await planned([todo]);
    approve(ref);
    recordPersonTodoDone(t.f, ref, todo.key, { value, by: "dana" });
    return ref;
  };

  test("stays recorded through a replan that asks the same", async () => {
    const ref = await recorded(owner, "sam@acme.example");
    replanned(ref);
    expect(personTodos(t.f, ref)[0]!.done).toBe(true);
    expect(shown(ref)).not.toContain("open again");
    approve(ref);
    expect(entry(ref, "owner.email")).toMatchObject({ status: "done", value: "sam@acme.example", doneBy: "dana" });
  });

  const CHANGES: [string, Raw, string | null, (x: Raw) => void, string][] = [
    ["wording", owner, "sam@acme.example", (x) => { x.what = "The email of whoever takes the EU accounts"; }, 'it asked "The fallback owner\'s email"'],
    ["setting's name", owner, "sam@acme.example", (x) => { x.setting.name = "eu_owner_email"; }, "its setting was owner_email and is now eu_owner_email"],
    ["setting's place", owner, "sam@acme.example", (x) => { x.setting.where = "Salesforce > Setup > Users"; }, "where to find it was HubSpot > Settings > Users and is now Salesforce > Setup > Users"],
    ["setting's kind", owner, "sam@acme.example", (x) => { x.setting.kind = "email"; }, "its kind was text and is now email"],
    ["need", owner, "sam@acme.example", (x) => { x.required = false; }, "it was needed and is now optional"],
    ["connection", connect, null, (x) => { x.connection = "salesforce"; }, "its connection was attio and is now salesforce"],
    ["reason", connect, null, (x) => { delete x.connection; x.reason = "clay_login"; }, "its reason was connection_missing and is now clay_login"],
  ];
  test.each(CHANGES)("is open again when the to-do's %s changed; Gate A says what changed and the command that keeps it", async (_, todo, value, change, why) => {
    const ref = await recorded(todo, value);
    replanned(ref, change);
    expect(personTodos(t.f, ref)[0]!.done).toBe(false);
    if (todo.setting) expect(playSettings(t.f, ref)[0]!.value).toBeNull();
    const text = shown(ref);
    expect(text).toContain("You recorded this for an earlier plan, and what it asks has changed, so it is open again:");
    expect(text).toContain(why);
    expect(text).toContain(`if what you recorded still holds: gw todo done acme/p ${todo.key}${value ? ` --value "${value}"` : ""}`);
    approve(ref);
    expect(entry(ref, todo.key)).toMatchObject({ status: "pending", value: null });
  });

  test("their word at the same Gate A visit keeps it for the new plan", async () => {
    const ref = await recorded(owner, "sam@acme.example");
    replanned(ref, (x) => { x.setting.where = "Salesforce > Setup > Users"; });
    recordPersonTodoDone(t.f, ref, "owner.email", { value: "sam@acme.example", by: "dana" });
    expect(shown(ref)).not.toContain("open again");
    approve(ref);
    expect(entry(ref, "owner.email")).toMatchObject({ status: "done", value: "sam@acme.example" });
  });

  test("doesn't answer for another workspace, or for live when it was recorded on simulated Clay", async () => {
    const ref = await recorded(owner, "sam@acme.example");
    replanned(ref);
    t.f.config.clay = "live";
    expect(personTodos(t.f, ref)[0]!.done).toBe(false);
    expect(shown(ref)).toContain("it was recorded on simulated Clay");
    t.f.config.clay = "twin";
    const yaml = join(t.f.root, "clients", "acme", "client.yaml");
    writeFileSync(yaml, readFileSync(yaml, "utf8").replace("ws_demo", "ws_other"));
    expect(personTodos(t.f, ref)[0]!.done).toBe(false);
    expect(shown(ref)).toContain("it was recorded for another Clay workspace");
  });
});

test("a Gate A ruling's finding is settled only under the plan it was given on: after a replan, F1 is another finding", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "p" });
  const raise: Runner = { name: "scripted", runStage: async (ctx) => {
    const r = await scripted.runStage(ctx);
    if (ctx.stage === "audit") edit(ref, "audit.json", (v) => { v.findings = [{ area: "safety", severity: "needs_human", finding: "It emails everyone" }]; });
    return r;
  } };
  await advance(t.f, ref, { runner: raise });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: raise });
  approve(ref);
  await advance(t.f, ref, { runner: raise, maxSteps: 30 });
  acceptFindings(t.f, ref, { comment: "The list is four test inboxes", by: "dana" });
  const settled = () => settledItems(t.f, loadPlay(t.f, ref)).filter((x) => x.id.startsWith("audit."));
  expect(settled()).toHaveLength(1);
  decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "plan", comment: "Use the whole customer list instead" });
  expect(settled()).toEqual([]);
  edit(ref, "prereqs.json", (v) => { v.external = [owner]; });
  atGateA(ref);
  approve(ref);
  expect(settled()).toEqual([]);
});

test("a Build that stopped under an earlier plan doesn't stop the new one before its agent runs", async () => {
  const reconnect = twinWithout("hubspot");
  try {
    const ref = await planned([]);
    approve(ref);
    writeFileSync(file(ref, "build.json"), JSON.stringify({ blocked: true, reason: "connection_missing", connection: "hubspot", blockedReason: "the workflow writes to HubSpot" }));
    expect(buildStopBeforeAgent(t.f, loadPlay(t.f, ref))?.message).toContain("Clay has no hubspot connection");
    const before = new Date(Date.parse(loadApproval(t.f, ref, "A")!.at) - 60_000);
    utimesSync(file(ref, "build.json"), before, before);
    expect(buildStopBeforeAgent(t.f, loadPlay(t.f, ref))).toBeNull();
  } finally {
    reconnect();
  }
});

test("--ack-todo covers the draft it was given for: back at Gate B, the to-do holds the publish again", async () => {
  const ref = await planned([{ key: "slack.channel", what: "Create the reviews channel", neededBy: "launch" }]);
  approve(ref);
  await advance(t.f, ref, { runner: scripted, maxSteps: 30 });
  expect(loadPlay(t.f, ref).stage).toBe("gate_b");
  decideShown(t.f, ref, { gate: "B", decision: "approved", ackTodos: ["slack.channel"], acceptUnverified: "simulated Clay has no history", ackNoStandards: true });
  expect(owedTodos(t.f, ref)[0]).toMatchObject({ acknowledged: true });
  savePlay(t.f, { ...loadPlay(t.f, ref), stage: "gate_b", status: "gate" });
  expect(owedTodos(t.f, ref)[0]).toMatchObject({ holds: true, acknowledged: false });
});

test("what Clay said about a to-do isn't shown beside one that asks something else", async () => {
  const ref = await planned([connect]);
  approve(ref);
  checkOwedTodos(t.f, loadPlay(t.f, ref));
  expect(owedTodos(t.f, ref)[0]!.check).toContain("attio");
  edit(ref, "prereqs.json", (v) => { v.external[0].what = "Give the integration user access to Tasks"; });
  expect(owedTodos(t.f, ref)[0]!.check).toBeUndefined();
});

test("a row Greenware invented for an earlier plan never counts as a real one later", async () => {
  const ref = await planned([]);
  const dir = playDir(t.f, ref);
  const old = { domain: "old-plan.example", company_name: "Old Plan" };
  edit(ref, "prereqs.json", (v) => { v.triggers = [{ name: "form", need: "sweep", type: "webhook", recordOrigin: "record" }]; v.testCases = [{ id: "old", inputs: old, expect: "is posted" }]; });
  rememberInvented(t.f, ref, dir);
  edit(ref, "prereqs.json", (v) => { v.testCases = [{ id: "new", inputs: { domain: "new-plan.example" }, expect: "is posted" }]; });
  rememberInvented(t.f, ref, dir);
  const row = [{ id: "row_1", origin: "csv", inputs: old }];
  const passed = [{ id: "A1", status: "passed", rowIds: ["row_1"] }];
  expect(inventedRows(dir, row, passed, rememberedInvented(t.f, ref))).toEqual([expect.stringContaining("row_1 is a row Greenware wrote")]);
  // The same rows are kept once.
  const n = rememberedInvented(t.f, ref).length;
  rememberInvented(t.f, ref, dir);
  expect(rememberedInvented(t.f, ref)).toHaveLength(n);
});

test("Gate A says what a person's own CSV will test under this plan, and when it fits none of its triggers", async () => {
  const ref = await planned([]);
  const dir = playDir(t.f, ref);
  mkdirSync(join(dir, "test-rows"), { recursive: true });
  writeFileSync(join(dir, "test-rows", "form.csv"), "domain\nnorthwind.example\n");
  expect(personRowUses(dir)).toEqual([{ text: "Your test-rows/form.csv is not used: this plan has no trigger of that name with test rows", warn: true }]);
  edit(ref, "prereqs.json", (v) => { v.triggers = [{ name: "form", need: "sweep", type: "webhook", recordOrigin: "record" }]; });
  expect(shown(ref)).toContain("Your test-rows/form.csv (1 row) is what tests trigger form (webhook)");
});

test("only Clay refusing the login counts as logged out: an outage, a rate limit or a timeout stops nothing and costs nothing", async () => {
  const ref = await planned([{ key: "clay.login", what: "Log in to Clay", neededBy: "build", reason: "clay_login" }]);
  const holds = () => reasonHolds(t.f, loadPlay(t.f, ref), { reason: "clay_login" }, "build");
  approve(ref, ["clay.login"]);
  for (const [exitCode, code] of [[4, "rate_limited"], [5, "network_error"], [1, "internal"]] as const) {
    injectFault(t.f.root, { command: "whoami", kind: "error", exitCode, code, message: "try later" });
    expect([code, holds()]).toEqual([code, null]);
    injectFault(t.f.root, { command: "whoami", kind: "error", exitCode, code, message: "try later" });
    expect([code, buildStopBeforeAgent(t.f, loadPlay(t.f, ref))]).toEqual([code, null]);
  }
  expect(personTodos(t.f, ref)[0]!.done).toBe(false);
  injectFault(t.f.root, { command: "whoami", kind: "timeout" });
  expect(holds()).toBeNull();
  injectFault(t.f.root, { command: "whoami", kind: "error", exitCode: 3, code: "auth_expired", message: "log in" });
  expect(holds()).toBe(true);
  expect(holds()).toBe(false);
  // The play goes on to its agent, with no attempt spent on the check.
  injectFault(t.f.root, { command: "whoami", kind: "error", exitCode: 4, code: "rate_limited", message: "try later" });
  const ran: string[] = [];
  const play = await advance(t.f, ref, { runner: { name: "scripted", runStage: async (ctx) => (ran.push(ctx.stage), scripted.runStage(ctx)) }, maxSteps: 1 });
  expect(ran).toEqual(["build"]);
  expect(play).toMatchObject({ stage: "verify", status: "ready" });
});
