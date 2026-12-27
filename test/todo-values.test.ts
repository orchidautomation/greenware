/**
 * A to-do that asks for a value only in its words (ORCHID-770), as every plan before `setting` wrote it: the value is
 * asked for, and one that comes after the draft was built, or after the publish, is said to be missing from it.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { inFlightReplans } from "../src/core/gate-replan.ts";
import { decideGate, reopenGate } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { owedLines, owedTodos } from "../src/core/owed.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { loadSetup, recordPersonTodoDone } from "../src/core/setup.ts";
import { asksValue } from "../src/core/todo-values.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { StageContext } from "../src/runner/types.ts";
import { decideShown, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
const ref: PlayRef = { client: "acme", id: "p" };
const REASON = "The twin has no closed-won history";
const owner = { key: "owner.fallback", what: "Give the Salesforce User Id that gets leads with no owner", neededBy: "launch" };
const channel = { key: "slack.channel", what: "Create the #ae-lookalikes Slack channel", neededBy: "launch" };
const REJECT = 'gw reject acme/p --gate B --to build --comment "use the values I supplied"';
const REOPEN = 'gw reopen acme/p --gate B --comment "use the values I supplied"';
const DONE = "gw todo done acme/p owner.fallback";
let t: TempFactory;
beforeEach(() => { t = tempFactory(); });
afterEach(() => t.cleanup());

const now = () => loadPlay(t.f, ref);
const shown = () => owedLines(t.f, now()).map((l) => l.text).join("\n");
const record = (key: string, opts: { value?: string; noValue?: boolean } = {}) => recordPersonTodoDone(t.f, ref, key, { by: "dana", ...opts });
const approveB = (ackTodos?: string[]) => decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: REASON, ackNoStandards: true, ackTodos });
let runner: ScriptedRunner;
const go = () => advance(t.f, ref, { runner, maxSteps: 30 });

async function atGateB(external: object[]) {
  runner = new (class extends ScriptedRunner {
    override async runStage(ctx: StageContext) {
      const r = await super.runStage(ctx);
      const p = join(ctx.dir, "prereqs.json");
      if (ctx.stage === "plan") writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), external }));
      return r;
    }
  })("lookalikes");
  createPlay(t.f, "acme", "lookalikes", { id: ref.id });
  await go();
  acceptAllDefaults(t.f, ref);
  await go();
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: REASON });
  await go();
  expect(now()).toMatchObject({ stage: "gate_b", status: "gate" });
}

test("what a to-do's words ask for is read as a value, as none, or as unsure, never guessed to be fine", () => {
  const asks = (said: string, all: string[]) => expect(all.filter((x) => asksValue(x) !== said)).toEqual([]);
  asks("yes", [
    owner.what,
    "Give the Salesforce User Ids of AEs who have left, or confirm there are none, and name who keeps the list current",
    "Name the fallback owner and give their Salesforce User ID.",
    "Create or choose an 'Unmatched inbound' Account in Salesforce and give its Account ID. A Task needs an account.",
    "Sync four company text fields from Salesforce into Audiences and tell us their names: CSM User ID, account owner User ID",
    "The Salesforce User Id that gets leads with no owner", "The fallback owner's email", "The channel id", "Pick the review channel",
  ]);
  asks("no", [
    "Connect Slack in Clay", "Log in to Clay", "Confirm the connected Salesforce org is Acme's production one",
    "Load the champion list onto people in Clay: champion marker, LinkedIn URL (at least 90% filled), the old account's Salesforce Account Id, and the Salesforce User Id of the owner",
    "Point the demo form at the workflow's webhook URL, one object per submission",
    "Give the API key of the form tool", // a credential is never asked for
  ]);
  asks("unsure", [channel.what, "Link the runbook", "Get legal's sign-off on messaging EU contacts", "Decide whether to resume the signal", "Supply gold/moves.jsonl with past moves and the correct owner ID", "The JobChange signal the trigger listens to"]);
});

test("the printed command takes the value, and one that asks for it is never recorded in silence", async () => {
  await atGateB([owner, channel]);
  expect(owedTodos(t.f, now()).map((x) => [x.command, x.asksValue])).toEqual([[`${DONE} --value '<your answer>'`, "yes"], ["gw todo done acme/p slack.channel", "unsure"]]);
  expect(now().statusMessage).toContain(`${DONE} --value '<your answer>' && gw todo done acme/p slack.channel`);
  expect(shown()).toContain("gw can't tell whether it asks for a value: if it does, add --value '<your answer>'");

  expect(() => record("owner.fallback")).toThrow(`owner.fallback asks for a value: "${owner.what}". Nothing was recorded. With the value: ${DONE} --value '<your answer>'. If you did it in Clay yourself and there is nothing to give: ${DONE} --no-value`);
  expect(loadSetup(t.f, ref)!.external.find((x) => x.key === "owner.fallback")!.status).toBe("pending");
  expect(() => record("owner.fallback", { value: "005FAKE", noValue: true })).toThrow("opposite things");
  // Their word that there is none is kept, and settles it. One gw can't tell about is recorded.
  record("owner.fallback", { noValue: true });
  record("slack.channel");
  expect(loadSetup(t.f, ref)!.external.map((x) => [x.status, x.noValue])).toEqual([["done", true], ["done", undefined]]);
  expect(shown()).toBe("");
  approveB();
  await go();
  expect(now().status).toBe("done");
});

test("a value given after the draft was built: Gate B says the draft lacks it, and its next step builds it in", async () => {
  await atGateB([owner]);
  record("owner.fallback", { value: "005FAKE" });
  expect(shown()).toContain("The draft doesn't hold owner.fallback: it was recorded on ");
  expect(shown()).toContain(REJECT);
  expect(nextStep(t.f, now())).toMatchObject({ action: "reject_gate", command: REJECT });
  expect(() => approveB()).toThrow("owner.fallback was supplied after this draft was built, so the draft doesn't hold it");
  decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "build", comment: "use the values I supplied" });
  await go();
  // Built again since, so the draft was made with it.
  expect([now().stage, shown()]).toEqual(["gate_b", ""]);
  approveB();
  await go();
  expect(now().status).toBe("done");
});

test("given after Gate B: Publish says so with the same command in its text and as its next step, and there is always a way on", async () => {
  await atGateB([owner]);
  approveB(["owner.fallback"]);
  record("owner.fallback", { value: "005FAKE" });
  expect(inFlightReplans(t.f, [now()])).toMatchObject([{ todo: true, command: REOPEN }]);
  for (const _ of [1, 2]) {
    const play = await go();
    expect(play).toMatchObject({ stage: "publish", status: "blocked" });
    expect(play.statusMessage).toContain(REOPEN);
    expect(nextStep(t.f, play)).toMatchObject({ action: "reopen", command: REOPEN });
    expect(nextStep(t.f, play).alternatives!.map((a) => a.command)).toEqual([`${DONE} --no-value`]);
    expect(existsSync(join(playDir(t.f, ref), "published.json"))).toBe(false);
    resetForRetry(t.f, ref);
  }
  await go();
  // Either way on works: here, the person says that the workflow doesn't need it.
  record("owner.fallback", { noValue: true });
  expect(nextStep(t.f, now()).command).toBe("gw retry acme/p");
  resetForRetry(t.f, ref);
  await go();
  expect(now().status).toBe("done");
});

test("the way back to Build works from Publish too", async () => {
  await atGateB([owner]);
  approveB(["owner.fallback"]);
  record("owner.fallback", { value: "005FAKE" });
  await go();
  reopenGate(t.f, ref, { gate: "B", comment: "use the values I supplied" });
  await go();
  expect([now().stage, shown()]).toEqual(["gate_b", ""]);
  approveB();
  await go();
  expect(now().status).toBe("done");
});

test("given after the publish: every view says the live workflow lacks it, until the person settles it", async () => {
  await atGateB([owner]);
  approveB(["owner.fallback"]);
  await go();
  expect(now()).toMatchObject({ status: "done", statusMessage: "still needs you: owner.fallback" });
  const env = { ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", USER: "dana" } as Record<string, string | undefined>;
  for (const k of ["GW_STAGE", "GW_PLAY", "GW_STAGE_PROOF"]) delete env[k];
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), "todo", "done", "acme/p", "owner.fallback", "--value", "005FAKE"], { env });
  const out = r.stdout.toString();
  expect(r.exitCode).toBe(0);
  expect(out).toContain("the workflow is already live without it");
  expect(out).not.toContain("Build reads it");
  expect(shown()).toContain("the live workflow doesn't have the value");
  expect(shown()).toContain('gw idea acme "change acme/p: use the value recorded for owner.fallback"');
  record("owner.fallback", { noValue: true });
  expect(shown()).toBe("");
});

test("one an older gw recorded done without the value it asks for is named, and stops nothing", async () => {
  await atGateB([owner]);
  record("owner.fallback", { noValue: true });
  const setup = JSON.parse(readFileSync(join(playDir(t.f, ref), "setup.json"), "utf8"));
  const { mac: _, ...rest } = setup;
  writeSignedRecord(t.f, join(playDir(t.f, ref), "setup.json"), "setup.json", { ...rest, external: rest.external.map(({ noValue: _n, ...x }: Record<string, unknown>) => x) });
  expect(shown()).toBe([
    `owner.fallback is recorded done without a value, and it seems to ask for one: ${owner.what}`,
    `    if the workflow needs it: ${DONE} --value '<your answer>'`,
    `    if there is none to give: ${DONE} --no-value`,
  ].join("\n"));
  approveB();
  await go();
  expect(now().status).toBe("done");
});
