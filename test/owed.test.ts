/**
 * A to-do nobody did is never forgotten (ORCHID-739): Gate B lists every open one first, the ones the live workflow
 * can't work without hold the publish, and after it they stay in gw show, the board, ops.md and the README.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { decideGate } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { checkOwedTodos, connectionIn, owedLines, owedTodos, withOwedSection } from "../src/core/owed.ts";
import { createPlay, loadPlay, type PlayRef, playDir, readEvents, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { loadSetup, recordPersonTodoDone } from "../src/core/setup.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { showJson } from "../src/cli/views.ts";
import { nowLines } from "../src/tui/now.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";
import { twinWithout } from "./twin-connections.ts";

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
const planned = (external: object[]): Runner => ({
  name: "scripted",
  runStage: async (ctx) => {
    const r = await scripted.runStage(ctx);
    if (ctx.stage === "plan") {
      const p = join(ctx.dir, "prereqs.json");
      writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), external }));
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
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no closed-won history to hold out" });
  await advance(t.f, ref, { runner, maxSteps: 30 });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
  return ref;
}
const approveB = (ref: PlayRef, ackTodos?: string[]) => decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin holds no gold history for A2", ackNoStandards: true, ackTodos });
const shown = (ref: PlayRef) => gateReviewLines(t.f, loadPlay(t.f, ref), "B").map((l) => l.text);
const file = (ref: PlayRef, name: string) => readFileSync(join(playDir(t.f, ref), name), "utf8");

const slack = { key: "slack.connect", what: "Connect Slack in Clay", neededBy: "launch" };
const list = { key: "champion.list", what: "Load the champion list onto people in Clay", neededBy: "launch" };
const org = { key: "salesforce.org", what: "Confirm the connected Salesforce org is Acme's production one", neededBy: "launch" };
const channel = { key: "slack.channel", what: "Create the #ae-lookalikes Slack channel", neededBy: "launch" };

test("Gate B leads with every open to-do, each with what fails without it and its command; the ones the live play needs hold the publish", async () => {
  t = tempFactory();
  const ref = await atGateB([channel, slack, list, org]);
  const lines = shown(ref);
  expect(lines[0]).toBe("Still needs you: 4 things, and 3 hold the publish");
  expect(lines.slice(1, 5)).toEqual([
    "  slack.connect: Connect Slack in Clay",
    "    until then: no step that uses slack works. Clay has no slack connection",
    "    once it's done: gw todo done acme/p slack.connect",
    "    to publish without it, approve with --ack-todo slack.connect",
  ]);
  for (const x of [list, org, channel]) expect(lines.slice(0, 16).join("\n")).toContain(`gw todo done acme/p ${x.key}`);
  expect(loadPlay(t.f, ref).statusMessage).toContain("approve with --ack-todo slack.connect --ack-todo champion.list --ack-todo salesforce.org to publish anyway");
  // The next step leads with them, and publishing without them is a separate command the person chooses.
  const next = nextStep(t.f, loadPlay(t.f, ref));
  expect(next.reason).toStartWith("first tell the user what still needs them, because nothing publishes without them: slack.connect (Connect Slack in Clay; until then, no step that uses slack works): gw todo done acme/p slack.connect");
  expect(next.command).not.toContain("--ack-todo");
  expect(next.alternatives![0]!.command).toEndWith("--ack-todo slack.connect --ack-todo champion.list --ack-todo salesforce.org");
  // Refused once, naming all three; nothing is recorded.
  expect(() => approveB(ref)).toThrow(/3 things only you can supply are still missing: slack\.connect .*champion\.list .*salesforce\.org .*--ack-todo salesforce\.org/);
  expect(existsSync(join(playDir(t.f, ref), "approvals", "B.json"))).toBe(false);
  expect(() => approveB(ref, ["slack.conect"])).toThrow("--ack-todo names slack.conect, which isn't a to-do of this play");
  // One done, two published without: one approval says both.
  recordPersonTodoDone(t.f, ref, "salesforce.org", { by: "dana" });
  approveB(ref, ["slack.connect", "champion.list"]);
  const play = await advance(t.f, ref, { runner: planned([]) });
  expect(play.status).toBe("done");
  // Published: every place a person looks still says what is open, and that they chose it.
  expect(play.statusMessage).toBe("still needs you: slack.connect, champion.list, slack.channel");
  for (const name of ["ops.md", "deliverables/README.md"]) {
    expect(file(ref, name)).toContain("## Still to do, by a person");
    expect(file(ref, name)).toContain("- **slack.connect**: Connect Slack in Clay. Until then: no step that uses slack works. Clay has no slack connection. It was published without this. Once it's done: `gw todo done acme/p slack.connect`");
    expect(file(ref, name)).not.toContain("salesforce.org");
  }
  expect(owedLines(t.f, play)[0]!.text).toBe("Still needs you: 3 things");
  expect(nowLines(t.f, play).map((l) => l.text).join("\n")).toContain("Still needs you: 3 things\n  slack.connect: Connect Slack in Clay");
  expect(nextStep(t.f, play).reason).toContain("still needs you: slack.connect, champion.list, slack.channel (gw show acme/p)");
  expect(showJson(t.f, play).openTodos.map((x) => [x.key, x.acknowledged])).toEqual([["slack.connect", true], ["champion.list", true], ["slack.channel", false]]);
  // Done one by one after the publish, they leave every one of those places.
  for (const x of [slack, list, channel]) recordPersonTodoDone(t.f, ref, x.key, { by: "dana" });
  for (const name of ["ops.md", "deliverables/README.md"]) expect(file(ref, name)).not.toContain("Still to do");
  expect(loadPlay(t.f, ref).statusMessage).toBeUndefined();
  expect(owedLines(t.f, loadPlay(t.f, ref))).toEqual([]);
});

test("what Clay can answer is recorded without asking: a connection that exists, a named list with members", async () => {
  t = tempFactory();
  const ref = await atGateB([{ key: "crm.connect", what: "Connect Salesforce in Clay, so the play can read owners", neededBy: "launch" }, slack]);
  expect(loadSetup(t.f, ref)!.external[0]).toMatchObject({ key: "crm.connect", status: "done", doneBy: "greenware (read in Clay)" });
  expect(shown(ref)[0]).toBe("Still needs you: 1 thing, and it holds the publish");
  // A to-do that asks for more than the lookup answers stays the person's.
  const both = await atGateB([{ key: "crm.connect", what: "Connect Salesforce in Clay and give the integration user access to Tasks", neededBy: "launch" }], "q");
  expect(shown(both).slice(0, 3).join("\n")).toContain("Clay has a salesforce connection; the rest is yours to confirm");
  // The plan's own audience, counted.
  const name = JSON.parse(file(both, "prereqs.json")).audiences[0].name.replace(" q:", " r:") as string;
  const named = await atGateB([{ key: "seed.list", what: `Load the accounts into ${name}`, neededBy: "launch" }], "r");
  const n = Object.values(loadSetup(t.f, named)!.audienceCounts)[0]!;
  if (n) expect(loadSetup(t.f, named)!.external[0]).toMatchObject({ status: "done", doneBy: "greenware (read in Clay)" });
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

test("a step that only follows the publish, or only proves something, is listed and holds nothing", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "x", { id: "p" });
  savePlay(t.f, { ...loadPlay(t.f, ref), deliverable: "workflow", stage: "gate_b", status: "gate" });
  writeFileSync(join(playDir(t.f, ref), "prereqs.json"), JSON.stringify({ external: [
    { key: "signal.job_change.resume", what: "Decide whether to resume the signal", neededBy: "launch" },
    { key: "form.webhook", what: "Point the demo form at the workflow's webhook URL", neededBy: "launch" },
    { key: "gold.moves", what: "Supply gold/moves.jsonl with past moves", neededBy: "verify" },
    { key: "table.accounts", what: "Create the Clay table, then import the accounts in deliverables/results.csv", neededBy: "launch" },
    { key: "note.owner", what: "Tell the team", neededBy: "launch", without: { rows: "all", what: "Every handoff holds as owner_left" } },
    { key: "crm.optional", what: "Connect HubSpot in Clay", neededBy: "launch", required: false },
  ] }));
  expect(owedTodos(t.f, ref).map((x) => [x.key, x.holds])).toEqual([["note.owner", true], ["signal.job_change.resume", false], ["form.webhook", false], ["gold.moves", false], ["table.accounts", false], ["crm.optional", false]]);
  expect(owedTodos(t.f, ref)[0]!.without).toBe("Every handoff holds as owner_left");
  expect(owedTodos(t.f, ref)[1]!.without).toBe("nothing is watched, so the workflow never starts");
});

test("the section in ops.md and the README is replaced, never repeated, and leaves the rest as it was", () => {
  const owed = [{ key: "a", what: "Do a", without: "a fails", holds: true, needsValue: false, acknowledged: false, command: "gw todo done acme/p a" }];
  const once = withOwedSection("# Operations\n\ntext\n", owed);
  expect(withOwedSection(once, owed)).toBe(once);
  expect(withOwedSection(once, [])).toBe("# Operations\n\ntext\n");
});
