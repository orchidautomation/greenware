/**
 * Between Gate A and Gate B nothing waits for a person that Build can work around (ORCHID-739): real plans' to-dos
 * don't stop Build, the few that do stop it before any agent runs, and an empty value never goes live.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { decideGate, reopenGate } from "../src/core/gates.ts";
import { inFlightReplans } from "../src/core/gate-replan.ts";
import { nextStep } from "../src/core/next.ts";
import { SETTINGS_NODE } from "../src/core/open-settings.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { loadSetup, personTodos, recordPersonTodoDone } from "../src/core/setup.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext, StageRunResult } from "../src/runner/types.ts";
import { decideShown, type TempFactory, tempFactory } from "./helpers.ts";
import { twinWithout } from "./twin-connections.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
let reconnect = () => {};
beforeEach(() => { reconnect = twinWithout("hubspot"); });
afterEach(() => {
  reconnect();
  t?.cleanup();
});

const scripted = new ScriptedRunner("lookalikes");
type Stage = (ctx: StageContext) => Promise<StageRunResult> | StageRunResult;
/** The scripted sample play with some stages replaced; `seen` lists the stages whose agent ran. */
function runner(over: Partial<Record<string, Stage>>, seen: string[] = []): Runner {
  return { name: "scripted", runStage: async (ctx) => (seen.push(ctx.stage), over[ctx.stage] ? over[ctx.stage]!(ctx) : scripted.runStage(ctx)) };
}
const json = (dir: string, file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));
const save = (dir: string, file: string, v: unknown) => writeFileSync(join(dir, file), JSON.stringify(v));

/** The sample Plan with prereqs.json fields added. */
const planWith = (extra: object, graph = true): Stage => async (ctx) => {
  const r = await scripted.runStage(ctx);
  save(ctx.dir, "prereqs.json", { ...json(ctx.dir, "prereqs.json"), ...extra });
  if (graph) {
    const plan = readFileSync(join(ctx.dir, "plan.md"), "utf8");
    writeFileSync(join(ctx.dir, "plan.md"), plan.replace("| Find similar companies | tool | Suppression check |", `| ${SETTINGS_NODE} | code | Pick channel |\n| Pick channel | code | — |\n$&`));
  }
  return r;
};

async function atGateA(plan: Stage, id = "p"): Promise<PlayRef> {
  const ref = createPlay(t.f, "acme", "lookalikes", { id });
  await advance(t.f, ref, { runner: runner({ plan }) });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: runner({ plan }) });
  return ref;
}
const approveA = (ref: PlayRef, ackTodos?: string[]) => decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no closed-won history", ackTodos });

const channel = { key: "slack.channel", what: "The Slack channel id reviews go to", neededBy: "launch", setting: { name: "review_channel", where: "Slack > the channel > About", kind: "id" } };
const cases = [{ id: "no-channel", holds: "review_channel", inputs: { domain: "northwind.example" }, expect: "is posted for review" }];
const owed = { external: [channel], testCases: cases };
const hubspot = { external: [{ key: "crm.hubspot", what: "Connect HubSpot in Clay", neededBy: "build", reason: "connection_missing", connection: "hubspot" }] };

/** The sample Build, plus the settings step and a step that holds on it, as the Build prompt asks. */
const buildWithSettings = (edit: { code?: string; skip?: boolean } = {}): Stage => async (ctx) => {
  const again = existsSync(join(ctx.dir, "snapshot.json"));
  const r = await scripted.runStage(ctx);
  if (!r.ok) return r;
  if (edit.skip) {
    // Declared as a deviation, so only the settings check can catch it.
    const b = json(ctx.dir, "build.json");
    save(ctx.dir, "build.json", { ...b, planDeltas: [...b.planDeltas, ...[SETTINGS_NODE, "Pick channel"].map((node) => ({ kind: "node-dropped", node, reason: "the channel is typed into the post step instead" }))] });
    return r;
  }
  const gw = (...args: string[]) => {
    const x = clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage: "build", play: ctx.play, mode: "twin" });
    if (x.exitCode !== 0) throw new Error(`${args.join(" ")}: ${x.stderr}`);
    return x.json as Record<string, any>;
  };
  const built = json(ctx.dir, "build.json");
  const code = edit.code ?? readFileSync(join(ctx.dir, "settings.py"), "utf8");
  if (again) {
    const node = built.nodes.find((n: { name: string }) => n.name === SETTINGS_NODE);
    gw("workflows", "nodes", "update", built.workflowId, node.id, "--input", JSON.stringify({ code }));
    gw("workflows", "nodes", "get", built.workflowId, node.id);
    return r;
  }
  const graph = gw("workflows", "graph", "get", built.workflowId, "--mode", "full");
  const trigger = graph.nodes.find((n: { name: string }) => n.name === "Find similar companies").incomingEdges[0].sourceNode;
  const id = gw("workflows", "nodes", "create", built.workflowId, "--input", JSON.stringify({ nodeType: "code", name: SETTINGS_NODE, code, outputSchema: { review_channel: "string", review_channel_missing: "string" }, incomingEdges: [{ sourceNode: trigger }] })).nodeId;
  const pin = (o: string) => ({ type: "string", sourceNodeId: id, sourcePath: `$.${o}` });
  const reader = gw("workflows", "nodes", "create", built.workflowId, "--input", JSON.stringify({
    nodeType: "code", name: "Pick channel", inputSchema: { type: "object", properties: { channel: pin("review_channel"), why: pin("review_channel_missing") } }, outputSchema: { outcome: "string" },
    code: 'def handler(context):\n    why = context.get_input("why")\n    return {"outcome": why or "routed"}', incomingEdges: [{ sourceNode: id }],
  })).nodeId;
  gw("workflows", "graph", "get", built.workflowId, "--mode", "full");
  built.nodes.push({ id, name: SETTINGS_NODE, nodeType: "code" }, { id: reader, name: "Pick channel", nodeType: "code" });
  save(ctx.dir, "build.json", built);
  return r;
};

describe("the two plays real models wrote", () => {
  for (const [name, id, todos] of [["inbound-routing", "inbound", 6], ["champion-change", "champion", 3]] as const) {
    test(`${name}: approved once at Gate A, Build's agent runs with no to-do in its way`, async () => {
      t = tempFactory();
      const ref = createPlay(t.f, "acme", "x", { id });
      const dir = playDir(t.f, ref);
      cpSync(join(import.meta.dir, "../fixtures/plays", name), dir, { recursive: true });
      if (id === "champion") {
        // Simulated Clay can't count people by a company field; the same audience on a contact field stands in.
        const query = 'count from people where country = "Canada"';
        writeFileSync(join(dir, "plan.md"), readFileSync(join(dir, "plan.md"), "utf8").replaceAll("count from people where account.audf_customer = true", query));
        const prereqs = json(dir, "prereqs.json");
        prereqs.audiences[0].query = query;
        prereqs.audiences[0].filter.items = [{ type: "BinOp", key: "country", dataPath: ["contact_entity_field_values", "field", "country"], operator: "Equal", value: "Canada", entityType: "CONTACT" }];
        save(dir, "prereqs.json", prereqs);
      }
      expect(personTodos(t.f, ref).filter((x) => x.readAsLaunch)).toHaveLength(todos);
      savePlay(t.f, { ...loadPlay(t.f, ref), stage: "gate_a", status: "gate", deliverable: "workflow" });
      const lines = gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text).join("\n");
      expect(lines).toContain(`This plan put ${todos} to-dos before Gate A or Build. Greenware reads them as due before go-live`);
      expect(lines).not.toContain("Do these before you approve");
      decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "No labelled history", comment: id === "champion" ? "1: watch everyone at customer accounts; 2: accounts with a won deal are customers; 3-4 as recommended" : undefined });
      const seen: string[] = [];
      await advance(t.f, ref, { runner: { name: "scripted", runStage: async (ctx) => (seen.push(ctx.stage), { ok: false, error: "far enough" }) }, maxSteps: 2 });
      expect(seen).toEqual(["build"]);
      expect(loadSetup(t.f, ref)!.external.filter((x) => x.neededBy === "build").map((x) => [x.key, x.status])).toEqual(id === "champion" ? [["signal.job_change", "done"]] : []);
    });
  }
});

test("Plan is refused for a before-Build reason that is invented, or untrue in Clay", async () => {
  t = tempFactory();
  const bad = await atGateA(planWith({ external: [{ key: "owner.fallback", what: "Give the owner id", neededBy: "build" }] }, false));
  expect(loadPlay(t.f, bad)).toMatchObject({ stage: "plan", status: "manual" });
  expect(loadPlay(t.f, bad).attempts.at(-1)!.errors.join()).toContain('to-do owner.fallback says neededBy "build", but it gives no reason. Set neededBy "launch"');
  // The twin has a Salesforce connection.
  const untrue = await atGateA(planWith({ external: [{ ...hubspot.external[0], connection: "salesforce" }] }, false), "q");
  expect(loadPlay(t.f, untrue).attempts.at(-1)!.errors.join()).toContain("salesforce isn't connected, but Clay has a salesforce connection");
});

test("a recommendation not to approve never reaches Gate A", async () => {
  t = tempFactory();
  const ref = await atGateA(planWith({ decisions: [{ id: "scope", question: "Who?", recommended: "no", options: [{ id: "no", action: "reject", what: "Load the list first" }, { id: "all", action: "approve", what: "Everyone" }] }] }, false));
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "plan", status: "manual" });
  expect(loadPlay(t.f, ref).attempts.at(-1)!.errors.join()).toContain('recommends "no", whose action is reject');
});

test("an old play's before-Build to-do doesn't stop Build, and Gate B and Publish wait for it", async () => {
  t = tempFactory();
  const ref = await atGateA(planWith({}, false));
  // As an older Greenware wrote it, already past Plan's checks.
  save(playDir(t.f, ref), "prereqs.json", { ...json(playDir(t.f, ref), "prereqs.json"), external: [{ key: "form.sample", what: "Send a sample submission", neededBy: "build" }] });
  approveA(ref, ["form.sample"]); // the flag an older gw show asked for is harmless
  expect(loadSetup(t.f, ref)!.external[0]).toMatchObject({ key: "form.sample", neededBy: "launch", status: "pending" });
  let prompt = "";
  const play = await advance(t.f, ref, { runner: runner({ build: (ctx) => ((prompt = ctx.prompt), scripted.runStage(ctx)) }), maxSteps: 30 });
  expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
  expect(prompt).toContain("Not done yet, and not a reason to stop");
  expect(play.statusMessage).toContain("only you can supply form.sample, and nothing publishes without it: once it's done, gw todo done acme/p form.sample");
  const approve = () => decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no gold history", ackNoStandards: true });
  expect(approve).toThrow("Gate B: one thing only you can supply is still missing: form.sample (Send a sample submission; gw can't tell whether it asks for a value: if it does, add --value '<your answer>'): gw todo done acme/p form.sample");
  // Past Gate B by an older version: Publish itself refuses.
  recordPersonTodoDone(t.f, ref, "form.sample", { by: "dana" });
  approve();
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "publish", status: "ready" });
});

describe("a Build that needs a connection", () => {
  test("stops with no agent run, every time nothing changed; goes on once it is done", async () => {
    t = tempFactory();
    const ref = await atGateA(planWith(hubspot, false));
    expect(() => approveA(ref)).toThrow("--ack-todo crm.hubspot");
    approveA(ref, ["crm.hubspot"]);
    const seen: string[] = [];
    const go = () => advance(t.f, ref, { runner: runner({}, seen), maxSteps: 1 });
    const first = await go();
    expect(first).toMatchObject({ stage: "build", status: "blocked" });
    expect(first.statusMessage).toBe('Build stopped on your to-do crm.hubspot. · do this: Connect HubSpot in Clay · still missing: Clay has no hubspot connection · once it\'s done, record it with gw todo done acme/p crm.hubspot --value "<its value, if it has one>", then gw retry acme/p runs Build again');
    resetForRetry(t.f, ref);
    expect((await go()).statusMessage).toBe(first.statusMessage!);
    expect(seen).toEqual([]);
    expect(loadPlay(t.f, ref).attempts.filter((a) => a.stage === "build")).toEqual([]);
    recordPersonTodoDone(t.f, ref, "crm.hubspot", { by: "dana" });
    resetForRetry(t.f, ref);
    await go();
    expect(seen).toEqual(["build"]);
  });

  test("a stop the plan didn't list stands only if Clay agrees, and an unchanged retry runs no agent", async () => {
    t = tempFactory();
    const ref = await atGateA(planWith({}, false));
    approveA(ref);
    const seen: string[] = [];
    const stub = (s: object): Stage => (ctx) => (writeFileSync(join(ctx.dir, "build.md"), "## Blocked\n"), save(ctx.dir, "build.json", { blocked: true, blockedReason: "It isn't connected", ...s }), { ok: true });
    const go = (s: object) => advance(t.f, ref, { runner: runner({ build: stub(s) }, seen), maxSteps: 1 });
    const last = () => loadPlay(t.f, ref).attempts.at(-1)!.errors.join();
    expect(await go({ reason: "no_owner_id" })).toMatchObject({ stage: "build", status: "ready" });
    expect(last()).toContain(`"no_owner_id" isn't a reason that can stop Build`);
    await go({ reason: "connection_missing", connection: "salesforce" });
    expect(last()).toContain("Clay has a salesforce connection, so Build isn't blocked on it");
    resetForRetry(t.f, ref);
    expect(await go({ reason: "connection_missing", connection: "hubspot" })).toMatchObject({ status: "blocked" });
    expect(seen).toHaveLength(3);
    resetForRetry(t.f, ref);
    expect((await go({})).statusMessage).toContain("still missing: Clay has no hubspot connection");
    expect(seen).toHaveLength(3);
    // Starting Build over on purpose is the person's word that it is dealt with.
    resetForRetry(t.f, ref, "build");
    await advance(t.f, ref, { runner: runner({}, seen), maxSteps: 1 });
    expect(seen).toHaveLength(4);
  });

  test("Build can't leave a step that falls back to Salesforce's sign-in address for a record's link (ORCHID-782)", async () => {
    t = tempFactory();
    const ref = await atGateA(planWith(owed));
    approveA(ref);
    const build: Stage = async (ctx) => {
      const r = await buildWithSettings()(ctx);
      const b = json(ctx.dir, "build.json");
      const id = b.nodes.find((n: { name: string }) => n.name === "Pick channel").id as string;
      const code = 'def handler(context):\n    why = context.get_input("why")\n    base = context.get_input("crm") or "https://login.salesforce.com"\n    return {"outcome": why or base + "/" + context.get_input("id")}';
      for (const args of [["update", b.workflowId, id, "--input", JSON.stringify({ code })], ["get", b.workflowId, id]]) expect(clayx(["workflows", "nodes", ...args], { factory: t.f, client: loadClient(t.f, "acme"), stage: "build", play: ctx.play, mode: "twin" }).exitCode).toBe(0);
      return r;
    };
    expect((await advance(t.f, ref, { runner: runner({ build }), maxSteps: 1 })).stage).toBe("build");
    expect(loadPlay(t.f, ref).attempts.at(-1)!.errors.filter((e) => e.includes("sign-in"))).toEqual([expect.stringMatching(/^"Pick channel" makes a record's link on Salesforce's sign-in address/)]);
  });

  test("a stop on a value they owe is refused by either report, whatever kind it claims", async () => {
    t = tempFactory();
    const ref = await atGateA(planWith(owed));
    approveA(ref);
    const last = () => loadPlay(t.f, ref).attempts.at(-1)!.errors.join();
    await advance(t.f, ref, { runner: runner({ build: (ctx) => (save(ctx.dir, "build.json", { blocked: true, prereq: "slack.channel", blockedReason: "No channel" }), { ok: true }) }), maxSteps: 1 });
    expect(last()).toContain("slack.channel is due before go-live, not before Build");
    await advance(t.f, ref, { runner: runner({ build: (ctx) => (save(ctx.dir, "blocked.json", { blocked: true, kind: "environment", blockedReason: "review_channel has no value", personAction: "Give me the channel" }), { ok: true }) }), maxSteps: 1 });
    expect(last()).toContain("slack.channel is due before go-live, not before Build");
  });
});

test("Verify can't pass an assertion on Greenware's own rows, even uploaded so Clay calls them real", async () => {
  t = tempFactory();
  const { inventedRows } = await import("../src/core/test-rows.ts");
  const ref = await atGateA(planWith({ testCases: [{ id: "one", asserts: ["A1"], inputs: { domain: "northwind.example" }, expect: "is posted" }] }, false));
  const dataset = [{ id: "r1", origin: "csv", inputs: { domain: "northwind.example", run_mode: "" } }, { id: "r2", origin: "csv", inputs: { domain: "acme.com" } }, { id: "r3", origin: "ai", inputs: { domain: "northwind.example" } }];
  const errors = inventedRows(playDir(t.f, ref), dataset, [{ id: "A1", status: "passed", rowIds: ["r1", "r2", "r3"] }, { id: "A2", status: "unverified", rowIds: ["r1"] }]);
  expect(errors).toEqual([expect.stringContaining("A1: r1 is a row Greenware wrote")]);
});

describe("a value a person owes", () => {
  test("Build must hold it empty in the settings step, and nothing publishes until the draft holds the real one", async () => {
    t = tempFactory();
    const ref = await atGateA(planWith(owed));
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
    approveA(ref);
    let prompt = "";
    const build = buildWithSettings();
    let play = await advance(t.f, ref, { runner: runner({ build: (ctx) => ((prompt = ctx.prompt), build(ctx)) }), maxSteps: 30 });
    expect(play.statusMessage).toContain("only you can supply review_channel");
    expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(prompt).toContain("`review_channel` (id): The Slack channel id reviews go to. Empty: only they can supply it");
    expect(prompt).toContain("`test-rows/closed-won.json`, 1 row");
    const approve = () => decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no gold history", ackNoStandards: true });
    expect(approve).toThrow('review_channel (The Slack channel id reviews go to; find it in Slack > the channel > About): gw todo done acme/p slack.channel --value "<value>"');
    expect(() => recordPersonTodoDone(t.f, ref, "slack.channel", { by: "dana" })).toThrow("needs --value");
    expect(() => recordPersonTodoDone(t.f, ref, "slack.channel", { by: "dana", value: "the ops channel" })).toThrow("has spaces");
    recordPersonTodoDone(t.f, ref, "slack.channel", { by: "dana", value: "C0123" });
    // Recorded, but the tested draft still holds the empty one.
    expect(approve).toThrow("review_channel was supplied after this draft was built");
    decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "build", comment: "Use the values I supplied" });
    play = await advance(t.f, ref, { runner: runner({ build: buildWithSettings() }), maxSteps: 30 });
    expect(play).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(readFileSync(join(playDir(t.f, ref), "settings.py"), "utf8")).toContain('("review_channel", "C0123", "")');
    approve();
    // A value changed after Gate B: Publish refuses too, and names the way back.
    recordPersonTodoDone(t.f, ref, "slack.channel", { by: "dana", value: "C0999" });
    play = await advance(t.f, ref, { runner: runner({}), maxSteps: 1 });
    expect(play).toMatchObject({ stage: "publish", status: "blocked" });
    expect(play.statusMessage).toContain('gw reopen acme/p --gate B --comment "use the values I supplied"');
    // Every view names that way too, before Publish has run and after a retry stopped there again: a retry never gets past it.
    const command = 'gw reopen acme/p --gate B --comment "use the values I supplied"';
    expect(nextStep(t.f, play)).toMatchObject({ action: "reopen", command });
    expect(inFlightReplans(t.f, [play])).toMatchObject([{ todo: true, summary: "needs one more build before it publishes", command }]);
    expect(nextStep(t.f, resetForRetry(t.f, ref)).command).toBe(command);
    expect(nextStep(t.f, await advance(t.f, ref, { runner: runner({}), maxSteps: 1 })).command).toBe(command);
    expect(existsSync(join(playDir(t.f, ref), "published.json"))).toBe(false);
    reopenGate(t.f, ref, { gate: "B", comment: "use the values I supplied" });
    expect(loadPlay(t.f, ref).stage).toBe("build");
  });

  test("a draft without the step, or with a made-up value in it, fails Build", async () => {
    t = tempFactory();
    const run = async (id: string, edit: Parameters<typeof buildWithSettings>[0]) => {
      const ref = await atGateA(planWith(owed), id);
      approveA(ref);
      await advance(t.f, ref, { runner: runner({ build: buildWithSettings(edit) }), maxSteps: 1 });
      return loadPlay(t.f, ref).attempts.at(-1)!;
    };
    expect((await run("p", { skip: true })).errors.join()).toContain(`exactly one code step named "${SETTINGS_NODE}"`);
    const faked = await run("q", { code: 'def handler(context):\n    return {"review_channel": "C-FAKE", "review_channel_missing": ""}' });
    expect(faked.outcome).toBe("flawed");
    expect(faked.errors.join()).toContain("doesn't hold settings.py as Greenware wrote it");
  });
});
