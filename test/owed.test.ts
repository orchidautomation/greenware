/**
 * A to-do nobody did is never forgotten (ORCHID-739): Gate B lists every open one first, the ones the live workflow
 * can't work without hold the publish, and after it they stay in gw show, the board, ops.md and the README.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { confirmedLines } from "../src/core/confirmed.ts";
import { noteDraftValues } from "../src/core/draft-values.ts";
import { advance } from "../src/core/engine.ts";
import { nextStep } from "../src/core/next.ts";
import { checkOwedTodos, connectionIn, owedLines, owedTodos, withOwedSection } from "../src/core/owed.ts";
import { readProvesIt } from "../src/core/todo-values.ts";
import { createPlay, loadPlay, type PlayRef, playDir, readEvents, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { givenValues, loadSetup, recordPersonTodoDone } from "../src/core/setup.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { showJson } from "../src/cli/views.ts";
import { nowLines } from "../src/tui/now.ts";
import { decideConfirmed as decideGate, decideShown, fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";
import { twinWithout } from "./twin-connections.ts";
import { signSnapshot } from "./twin-post-publish.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
const bin = process.env.GW_CLAY_BIN;
let reconnect = () => {};
beforeEach(() => { reconnect = twinWithout("slack", "hubspot"); });
afterEach(() => {
  reconnect();
  if (bin === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = bin;
  t?.cleanup();
});

const scripted = new ScriptedRunner("lookalikes");
/** Each of these to-dos is something to do, and brings nothing back: its plan says so. */
const planned = (external: object[]): Runner => ({
  name: "scripted",
  runStage: async (ctx) => {
    const r = await scripted.runStage(ctx);
    if (ctx.stage === "plan") {
      const p = join(ctx.dir, "prereqs.json");
      writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), external: external.map((x) => ({ brings: "nothing", ...x })) }));
    }
    return r;
  },
});

async function atGateB(external: object[], id = "p"): Promise<PlayRef> {
  const ref = createPlay(t.f, "acme", "lookalikes", { id });
  const runner = planned(external);
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no closed-won history" });
  await advance(t.f, ref, { runner, maxSteps: 30 });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
  return ref;
}
const approveB = (ref: PlayRef, ackTodos?: string[]) => decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no gold history", ackNoStandards: true, ackTodos });
/** Gate B's lines from the first about what waits for a person, as deep as they are under it. */
const shown = (ref: PlayRef) => {
  const all = gateReviewLines(t.f, loadPlay(t.f, ref), "B").map((l) => l.text.slice(2));
  return all.slice(all.findIndex((l) => l.startsWith("Still needs you")));
};
const file = (ref: PlayRef, name: string) => readFileSync(join(playDir(t.f, ref), name), "utf8");

const slack = { key: "slack.connect", what: "Connect Slack in Clay", neededBy: "launch" };
const list = { key: "champion.list", what: "Load the champion list onto people in Clay", neededBy: "launch" };
const SETUP = { appliedAt: "2026-12-01T00:00:00.000Z", fields: {}, audiences: {}, records: {} };
const org = { key: "salesforce.org", what: "Confirm the connected Salesforce org is Acme's production one", neededBy: "launch" };
const channel = { key: "slack.channel", what: "Create the #ae-lookalikes Slack channel", neededBy: "launch" };

test("Gate B lists every open to-do together, each with what fails without it and its command; the ones the live play needs hold the publish", async () => {
  t = tempFactory();
  const ref = await atGateB([channel, slack, list, org]);
  const lines = shown(ref);
  expect(lines[0]).toBe("Still needs you: 4 things, and they hold the publish");
  expect(lines.slice(5, 9)).toEqual([
    "  slack.connect: Connect Slack in Clay",
    "    until then: no step that uses slack works. Clay has no slack connection",
    "    once it's done: gw todo done acme/p slack.connect",
    "    to publish without it, approve with --ack-todo slack.connect",
  ]);
  for (const x of [list, org, channel]) expect(lines.slice(0, 17).join("\n")).toContain(`gw todo done acme/p ${x.key}`);
  expect(loadPlay(t.f, ref).statusMessage).toContain("or approve with --ack-todo slack.channel --ack-todo slack.connect --ack-todo champion.list --ack-todo salesforce.org to publish anyway");
  // The next step leads with them, and publishing without them is a separate command the person chooses.
  const next = nextStep(t.f, loadPlay(t.f, ref));
  expect(next.reason).toStartWith("tell the user this before anything else, word for word: ");
  expect(next.reason).toContain("Then tell the user what still needs them, because nothing publishes without them: slack.channel (Create the #ae-lookalikes Slack channel; until then, the plan doesn't say what depends on it): gw todo done acme/p slack.channel");
  expect(next.command).toBeNull();
  expect(next.alternatives![0]!.command).toStartWith("gw todo done acme/p slack.channel && gw todo done acme/p slack.connect && gw todo done acme/p champion.list && gw todo done acme/p salesforce.org && gw approve acme/p --gate B ");
  expect(next.alternatives![0]!.command).not.toContain("--ack-todo");
  expect(next.alternatives![1]!.command).toEndWith("--ack-todo slack.channel --ack-todo slack.connect --ack-todo champion.list --ack-todo salesforce.org");
  // Refused once, naming all four; nothing is recorded.
  expect(() => approveB(ref)).toThrow(/4 things only you can supply are still missing: slack\.channel .*slack\.connect .*champion\.list .*salesforce\.org .*--ack-todo salesforce\.org/);
  expect(existsSync(join(playDir(t.f, ref), "approvals", "B.json"))).toBe(false);
  expect(() => approveB(ref, ["slack.conect"])).toThrow("--ack-todo names slack.conect, which isn't a to-do of this play");
  // One done, three published without: one approval says both.
  recordPersonTodoDone(t.f, ref, "salesforce.org", { by: "dana" });
  approveB(ref, ["slack.connect", "champion.list", "slack.channel"]);
  const play = await advance(t.f, ref, { runner: planned([]) });
  expect(play.status).toBe("done");
  // Published: every place a person looks still says what is open, and that they chose it.
  expect(play.statusMessage).toBe("still needs you: slack.channel, slack.connect, champion.list");
  for (const name of ["ops.md", "deliverables/README.md"]) {
    expect(file(ref, name)).toContain("## Still to do, by a person");
    expect(file(ref, name)).toContain("- **slack.connect**: Connect Slack in Clay. Until then: no step that uses slack works. Clay has no slack connection. It was published without this. Once it's done: `gw todo done acme/p slack.connect`");
    expect(file(ref, name)).not.toContain("salesforce.org");
  }
  expect(owedLines(t.f, play)[0]!.text).toBe("Still needs you: 3 things");
  expect(nowLines(t.f, play).map((l) => l.text).join("\n")).toContain("Still needs you: 3 things\n  slack.channel: Create the #ae-lookalikes Slack channel");
  expect(nextStep(t.f, play).reason).toContain("still needs you: slack.channel, slack.connect, champion.list (gw show acme/p)");
  expect(showJson(t.f, play).openTodos.map((x) => [x.key, x.acknowledged])).toEqual([["slack.channel", true], ["slack.connect", true], ["champion.list", true]]);
  // Done one by one after the publish, they leave every one of those places.
  for (const x of [slack, list, channel]) recordPersonTodoDone(t.f, ref, x.key, { by: "dana" });
  for (const name of ["ops.md", "deliverables/README.md"]) expect(file(ref, name)).not.toContain("Still to do");
  expect(loadPlay(t.f, ref).statusMessage).toBeUndefined();
  expect(owedLines(t.f, loadPlay(t.f, ref))).toEqual([]);
});

test("Greenware records done only what it read, that the connection exists; whatever else a to-do says stays the person's", async () => {
  t = tempFactory();
  const ref = await atGateB([{ key: "crm.connect", what: "Connect Salesforce in Clay", neededBy: "launch" }, slack]);
  expect(loadSetup(t.f, ref)!.external[0]).toMatchObject({ key: "crm.connect", status: "done", doneBy: "greenware (read in Clay)" });
  expect(shown(ref)[0]).toBe("Still needs you: 1 thing, and it holds the publish");
  // Anything beyond that sentence stays the person's, however it is put and whatever the to-do declares.
  for (const what of ["Connect Salesforce, and confirm it is Acme's production org and not the sandbox", "Connect Salesforce (production, not the sandbox)", "Connect Salesforce with Tasks access", "Reconnect Salesforce", "Connect Salesforce in Clay, so the play can read owners"]) {
    for (const neededBy of ["launch", "gate_b", "build"]) {
      const x = { key: "crm.connect", what, neededBy, reason: "connection_missing", connection: "salesforce" };
      expect([what, readProvesIt(x, "salesforce")]).toEqual([what, false]);
    }
  }
  expect(["Connect Salesforce", "Connect your Salesforce account in Clay."].map((what) => readProvesIt({ what }, "salesforce"))).toEqual([true, true]);
  expect(["Log in to Clay", "Log in to Clay as the client's admin"].map((what) => readProvesIt({ what, reason: "clay_login" }, null))).toEqual([true, false]);
  const both = await atGateB([{ key: "crm.connect", what: "Connect Salesforce in Clay and give the integration user access to Tasks", neededBy: "launch" }], "q");
  expect(shown(both).slice(0, 3).join("\n")).toContain("Clay has a salesforce connection; the rest is yours to confirm");
  // The plan's own audience, counted.
  const name = JSON.parse(file(both, "prereqs.json")).audiences[0].name.replace(" q:", " r:") as string;
  const named = await atGateB([{ key: "seed.list", what: `Load the accounts into ${name}`, neededBy: "launch" }], "r");
  const n = Object.values(loadSetup(t.f, named)!.audienceCounts)[0]!;
  // Members don't show that the right accounts were loaded, or all of them.
  expect(loadSetup(t.f, named)!.external[0]!.status).toBe("pending");
  if (n) expect(shown(named).join("\n")).toContain("whether that is all of them is yours to confirm");
  else expect(shown(named).join("\n")).toContain(`"${name}" has no members in Clay`);
});

test("a connection list Clay didn't give is 'couldn't check', at Gate B and after, never nothing", async () => {
  t = tempFactory();
  const ref = await atGateB([{ key: "crm.hubspot", what: "Connect HubSpot in Clay", neededBy: "launch" }]);
  t.f.config.clay = "live";
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"app-accounts list") echo '{"error":{"code":"internal"}}' >&2; exit 1;;`);
  checkOwedTodos(t.f, loadPlay(t.f, ref));
  t.f.config.clay = "twin";
  expect(shown(ref).slice(0, 4).join("\n")).toContain("Greenware couldn't check Clay for a hubspot connection (app-accounts list failed, exit 1)");
  expect(owedTodos(t.f, ref)[0]).toMatchObject({ key: "crm.hubspot", holds: true });
  expect(loadSetup(t.f, ref)!.external[0]!.status).toBe("pending");
  expect(connectionIn(() => ({ exitCode: 0, json: {} }), "hubspot")).toBe("app-accounts list gave no list");
  // Asking again and hearing the same adds nothing to the log.
  const notes = () => readEvents(t.f, ref).filter((e) => (e.data as { todoChecks?: unknown }).todoChecks).length;
  const n = notes();
  t.f.config.clay = "live";
  checkOwedTodos(t.f, loadPlay(t.f, ref));
  t.f.config.clay = "twin";
  expect(notes()).toBe(n);
});

test("a connection that turned up before Build doesn't stop it, and what else the to-do asked is confirmed at Gate B in one visit", async () => {
  for (const neededBy of ["build", "gate_b"]) {
    t = tempFactory();
    const what = "Connect Salesforce, and confirm it is Acme's production org and not the sandbox";
    const ref = createPlay(t.f, "acme", "lookalikes", { id: "p" });
    await advance(t.f, ref, { runner: planned([]) });
    acceptAllDefaults(t.f, ref);
    await advance(t.f, ref, { runner: planned([]) });
    // Planned while Clay had no such connection; it has one by the time Build starts.
    const p = join(playDir(t.f, ref), "prereqs.json");
    writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), external: [{ key: "crm.connect", what, neededBy, reason: "connection_missing", connection: "salesforce", brings: "nothing" }] }));
    decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no closed-won history", ...(neededBy === "build" ? { ackTodos: ["crm.connect"] } : {}) });
    expect(await advance(t.f, ref, { runner: planned([]), maxSteps: 30 })).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(loadSetup(t.f, ref)!.external[0]).toMatchObject({ key: "crm.connect", status: "pending" });
    expect(shown(ref).slice(0, 5)).toEqual([
      "Still needs you: 1 thing, and it holds the publish",
      `  crm.connect: ${what}`,
      "    until then: nobody has confirmed what it asks beyond the connection. Clay has a salesforce connection; the rest is yours to confirm",
      "    once it's done: gw todo done acme/p crm.connect",
      "    to publish without it, approve with --ack-todo crm.connect",
    ]);
    expect(() => approveB(ref)).toThrow("still missing: crm.connect");
    recordPersonTodoDone(t.f, ref, "crm.connect", { by: "dana" });
    approveB(ref);
    expect(loadPlay(t.f, ref).stage).toBe("publish");
    t.cleanup();
  }
});

test("a value the live workflow doesn't show stays listed, whenever it was recorded", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "x", { id: "p" });
  const dir = playDir(t.f, ref);
  const day = (n: number) => `2026-12-0${n}T00:00:00.000Z`;
  const todo = { key: "slack.channel", what: "The channel id", neededBy: "launch", required: false, setting: { name: "review_channel", where: "Slack", kind: "id" } };
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ external: [todo] }));
  const recorded = (doneAt: string) => writeSignedRecord(t.f, join(dir, "setup.json"), "setup.json", { ...SETUP, external: [{ key: todo.key, what: todo.what, neededBy: "launch", status: "done", value: "C0123", doneBy: "dana", doneAt }] });
  savePlay(t.f, { ...loadPlay(t.f, ref), deliverable: "workflow", stage: "document", status: "done" });
  writeSignedRecord(t.f, join(dir, "snapshot.json"), "snapshot.json", { play: "acme/p", workflowId: "wf_1", snapshotId: "s_1", takenAt: day(2), estimatedCredits: null });
  writeFileSync(join(dir, "published.json"), JSON.stringify({ workflowId: "wf_1", publishedAt: day(2) }));
  // Recorded before that draft, and no step of it holds the value.
  recorded(day(1));
  noteDraftValues(t.f, ref, "s_1", { nodes: [] }, givenValues(t.f, ref));
  expect(owedTodos(t.f, ref)).toEqual([expect.objectContaining({ key: "slack.channel", without: expect.stringContaining("gw can't see review_channel in the live workflow") })]);
  recorded(day(3));
  expect(owedTodos(t.f, ref)).toEqual([expect.objectContaining({ key: "slack.channel", without: "the live workflow doesn't have the value: it was recorded on 2026-12-03, after the draft it was published from was built", command: 'gw idea acme "change acme/p: use the value recorded for slack.channel"' })]);
  expect(owedLines(t.f, loadPlay(t.f, ref)).map((l) => l.text).at(-1)).toStartWith("    to put it in: gw idea acme");
  // Recorded on the live play by the person: the answer says it isn't live either.
  recordPersonTodoDone(t.f, ref, "slack.channel", { by: "dana", value: "C0999" });
  expect(loadPlay(t.f, ref).statusMessage).toBe("still needs you: slack.channel");
});

test("every open to-do holds the publish, whatever its words or its key, unless the plan's data says it can wait", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "x", { id: "p" });
  savePlay(t.f, { ...loadPlay(t.f, ref), deliverable: "workflow", stage: "gate_b", status: "gate" });
  writeFileSync(join(playDir(t.f, ref), "prereqs.json"), JSON.stringify({ external: [
    { key: "signal.job_change.resume", what: "Decide whether to resume the signal", neededBy: "after_launch" },
    { key: "form.webhook", what: "Point the demo form at the workflow's webhook URL", neededBy: "after_launch" },
    { key: "legal.eu", what: "Get legal's sign-off on messaging EU contacts", neededBy: "launch" },
    { key: "crm.webhook", what: "The CRM webhook to post to", neededBy: "launch", setting: { name: "crm_webhook", where: "CRM", kind: "url" } },
    { key: "table.leads", what: "The table id", neededBy: "after_launch", setting: { name: "leads_table", where: "Clay", kind: "id" } },
    { key: "kill.switch", what: "Agree who may turn it off", neededBy: "launch" },
    { key: "gold.moves", what: "Supply gold/moves.jsonl with past moves", neededBy: "verify" },
    { key: "table.accounts", what: "Create the Clay table, then import the accounts in deliverables/results.csv", neededBy: "after_launch" },
    { key: "note.owner", what: "Tell the team", neededBy: "launch", without: { rows: "all", what: "Every handoff holds as owner_left" } },
    { key: "crm.optional", what: "Connect HubSpot in Clay", neededBy: "launch", required: false },
  ] }));
  expect(owedTodos(t.f, ref).map((x) => [x.key, x.holds])).toEqual([["legal.eu", true], ["crm.webhook", true], ["table.leads", true], ["kill.switch", true], ["gold.moves", true], ["note.owner", true], ["signal.job_change.resume", false], ["form.webhook", false], ["table.accounts", false], ["crm.optional", false]]);
  // Gate B says which ones the plan leaves for after go-live, the one it can't leave included.
  const shown = owedLines(t.f, loadPlay(t.f, ref)).map((l) => l.text);
  expect(shown).toContain("  signal.job_change.resume (after go-live): Decide whether to resume the signal");
  expect(shown).toContain("  table.leads (after go-live, says the plan, but the workflow needs it to run): The table id");
  expect(shown.filter((l) => l.includes("(after go-live"))).toHaveLength(4);
  const of = (key: string) => owedTodos(t.f, ref).find((x) => x.key === key)!;
  expect(["crm.webhook", "table.leads"].map((key) => of(key).needsValue)).toEqual([true, true]);
  expect(of("note.owner").without).toBe("Every handoff holds as owner_left");
  expect(of("signal.job_change.resume").without).toBe("nothing is watched, so the workflow never starts");
});

test("the section in ops.md and the README is replaced, never repeated, and leaves the rest as it was", () => {
  const owed = [{ key: "a", what: "Do a", without: "a fails", holds: true, afterGoLive: false, needsValue: false, acknowledged: false, brings: "nothing" as const, command: "gw todo done acme/p a" }];
  const once = withOwedSection("# Operations\n\ntext\n", owed);
  expect(withOwedSection(once, owed)).toBe(once);
  expect(withOwedSection(once, [])).toBe("# Operations\n\ntext\n");
});

test("a to-do that turns the play on says that nothing runs before the start date its trigger holds (ORCHID-799)", async () => {
  t = tempFactory();
  const ref = await atGateB([{ key: "play.start", what: "Set the start date in Clay", neededBy: "launch" }, channel]);
  const said = () => owedTodos(t.f, ref).filter((x) => ["play.start", "slack.channel"].includes(x.key)).map((x) => x.without);
  const starts = (startDate: string) => signSnapshot(t.f, ref, (s) => Object.values(s.triggerSettings!).forEach((x) => (x.scheduleConfig = { recurrenceType: "simple", value: { periodUnit: "weekly", startDate, timezone: "UTC" } })));
  const unsaid = "the plan doesn't say what depends on it";
  starts("2099-01-05");
  expect(said()).toEqual(["nothing runs before 2099-01-05 (UTC), by the start date in its trigger's settings", unsaid]);
  starts("2020-01-05");
  expect(said()).toEqual([unsaid, unsaid]);
});

test("a to-do that only names a trigger or a schedule promises nothing about when it runs", async () => {
  t = tempFactory();
  const turnsOn = ["Turn on the workflow", "Turn the weekly schedule on", "Switch its trigger on in Clay", "Change the start date to the day you want", "Enable the trigger"];
  const names = ["Check that the trigger's filter leaves out hospitals", "Schedule a call with the RevOps lead", "Agree the schedule with sales", "Confirm which trigger the team wants", "Turn on the sequence in Smartlead", "Turn on the trigger in HubSpot that tags them", "Tell the team the start date"];
  const ref = await atGateB([...turnsOn, ...names].map((what, i) => ({ key: `play.todo_${i}`, what, neededBy: "launch" as const })));
  signSnapshot(t.f, ref, (s) => Object.values(s.triggerSettings!).forEach((x) => (x.scheduleConfig = { recurrenceType: "simple", value: { periodUnit: "weekly", startDate: "2099-01-05", timezone: "UTC" } })));
  const promised = owedTodos(t.f, ref).filter((x) => x.without.startsWith("nothing runs before")).map((x) => x.what);
  expect(promised).toEqual(turnsOn);
});
