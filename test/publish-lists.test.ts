import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { injectFault } from "../src/clay/twin-faults.ts";
import { asPerson } from "../src/cli/person.ts";
import { runPublish } from "../src/core/checks.ts";
import { draftEstimate } from "../src/core/credits.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { decideGate, type GateDecision, gateApprovalProblem, loadApproval } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import type { GoLiveEdit } from "../src/core/golive.ts";
import { draftCalls, ListGuard, PersonNeeded } from "../src/core/live-lists.ts";
import { readMapSync, Reads } from "../src/core/live-starts.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateBReport } from "../src/core/review.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { saveSuppressionList, suppressionListHash } from "../src/core/suppression.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { agreeing, type TempFactory, tempFactory } from "./helpers.ts";
import { addWorkflow, clonePlay, editTwin, publishedPlay, signSnapshot, twinState } from "./twin-post-publish.ts";

// What is checked before a play goes live (ORCHID-762): the snapshot read is the play's own, a function play's opt-out
// lists are recorded and checked like a workflow's, and so are the lists of every workflow the draft calls.

setDefaultTimeout(60_000);
const scripted = new ScriptedRunner("lookalikes");
let live: TempFactory;
let fnBase: TempFactory;
let f: Factory;
/** A live workflow play, `acme/second`, whose workflow other drafts call. */
let second: { ref: PlayRef; workflowId: string };
/** `acme/mine`: a workflow play waiting at Gate B. */
const mine: PlayRef = { client: "acme", id: "mine" };
const copies: string[] = [];

beforeAll(async () => {
  live = tempFactory();
  const { ref } = await publishedPlay(live.f);
  second = clonePlay(live.f, ref, "second");
  createPlay(live.f, "acme", "lookalikes off last 45 days of closed-won, again", { id: "mine" });
  await advance(live.f, mine, { runner: scripted });
  acceptAllDefaults(live.f, mine);
  await advance(live.f, mine, { runner: scripted });
  decideGate(live.f, mine, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data" });
  expect((await advance(live.f, mine, { runner: scripted })).stage).toBe("gate_b");
  fnBase = tempFactory({ gold: true });
}, 180_000);
const copyOf = (base: TempFactory) => {
  const root = mkdtempSync(join(tmpdir(), "gw-publish-lists-"));
  copies.push(root);
  cpSync(base.f.root, root, { recursive: true });
  f = loadFactory(root);
};
beforeEach(() => copyOf(live));
afterAll(() => {
  live?.cleanup();
  fnBase?.cleanup();
  copies.forEach((x) => rmSync(x, { recursive: true, force: true }));
});

const file = (ref: PlayRef, name: string) => join(playDir(f, ref), name);
const text = (ref: PlayRef, name: string) => readFileSync(file(ref, name), "utf8");
const json = (ref: PlayRef, name: string) => JSON.parse(text(ref, name));
const said = (run: () => unknown): string => {
  try {
    run();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};
const save = (...values: string[]) => saveSuppressionList(f, "acme", { name: "customers", kind: "email", values, skipped: 0, source: "c.csv" });
const code = () => readFileSync(join(f.root, "clients/acme/suppression/customers.py"), "utf8");
const builtWithIt = (of: PlayRef) => signSnapshot(f, of, (s) => void (s.suppressionHashes = { customers: suppressionListHash(f, "acme", "customers")! }));
const published = (id: string) => twinState(f).workflows[id]!.publishedSnapshotId;
/** `gw approve --gate B`, with everything but the calls settled. */
const approveB = (ref: PlayRef, more: Partial<GateDecision> = {}) => decideGate(f, ref, {
  gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data",
  ...(loadPlay(f, ref).deliverable === "workflow" ? { ackNoStandards: true, ackLive: Object.keys(twinState(f).workflows) } : {}), ...more,
});

/* The snapshot a play reads is its own. */

test("a snapshot of another play, workflow or version stops every reader, names the file and says the way back", async () => {
  const own = text(mine, "snapshot.json");
  const at = file(mine, "snapshot.json");
  const wrong: Array<[string, () => void, string]> = [
    ["another play's", () => copyFileSync(file(second.ref, "snapshot.json"), at), "is acme/second's, not its own"],
    ["another workflow's", () => signSnapshot(f, mine, (s) => void (s.workflowId = second.workflowId)), `of the workflow ${second.workflowId}`],
    ["another version's", () => signSnapshot(f, mine, (s) => void (s.snapshotId = "snap_earlier")), "of the version snap_earlier"],
    ["an earlier Build's", () => signSnapshot(f, mine, (s) => void (s.takenAt = "2026-01-01T00:00:00.000Z")), "was written 2026-01-01T00:00:00.000Z"],
  ];
  const back = 'gw reject acme/mine --gate B --comment "build it again and record the draft"';
  for (const [, swap, why] of wrong) {
    writeFileSync(at, own);
    swap();
    // Read directly, approved at Gate B, and shown.
    for (const refusal of [said(() => snapshotOf(f, mine)), said(() => approveB(mine)), gateBReport(f, loadPlay(f, mine)).problems.join("\n")]) {
      expect(refusal).toContain(why);
      expect(refusal).toContain(at);
      expect(refusal).toContain(back);
    }
    expect(nextStep(f, loadPlay(f, mine))).toMatchObject({ action: "reject_gate", command: back, reason: expect.stringContaining(why) });
    // An unknown cost, not the plan's figure in its place.
    expect(draftEstimate(f, mine)).toMatchObject({ total: null, problem: expect.stringContaining(why) });
    expect(existsSync(file(mine, "approvals/B.json"))).toBe(false);
  }
  // The way back works: Build records its own draft again, without a change to make, and the play reaches Gate B.
  decideGate(f, mine, { gate: "B", decision: "rejected", comment: "build it again and record the draft" });
  expect((await advance(f, mine, { runner: scripted })).stage).toBe("gate_b");
  expect(snapshotOf(f, mine)!.play).toBe("acme/mine");
});

test("the stages after Build stop on a snapshot that isn't the play's, before an agent or Publish runs", async () => {
  approveB(mine);
  const own = text(mine, "snapshot.json");
  copyFileSync(file(second.ref, "snapshot.json"), file(mine, "snapshot.json"));
  const workflowId = JSON.parse(own).workflowId as string;
  expect(gateApprovalProblem(f, mine, "B")).toContain("is acme/second's, not its own");
  expect(await advance(f, mine, { runner: scripted })).toMatchObject({ stage: "publish", status: "blocked", statusMessage: expect.stringContaining('gw reopen acme/mine --gate B --comment "build it again and record the draft"') });
  expect(published(workflowId)).toBeNull();
  const never: Runner = { name: "never", runStage: () => Promise.reject(new Error("an agent ran")) };
  for (const stage of ["verify", "audit"] as const) {
    savePlay(f, { ...loadPlay(f, mine), stage, status: "ready" });
    expect(await advance(f, mine, { runner: never })).toMatchObject({ stage, status: "blocked", statusMessage: expect.stringContaining("gw retry acme/mine --from build") });
  }
  // Its own again, it goes on.
  writeFileSync(file(mine, "snapshot.json"), own);
  savePlay(f, { ...loadPlay(f, mine), stage: "publish", status: "ready" });
  expect((await advance(f, mine, { runner: scripted })).status).toBe("done");
  expect(published(workflowId)).toBe(JSON.parse(own).snapshotId);
});

test("a play whose signed state doesn't name its draft, built by an earlier gw, still reads its own snapshot", async () => {
  const forget = () => savePlay(f, { ...loadPlay(f, mine), builtDraft: undefined });
  forget();
  expect(snapshotOf(f, mine)!.play).toBe("acme/mine");
  approveB(mine);
  expect((await advance(f, mine, { runner: scripted })).status).toBe("done");
  expect(snapshotOf(f, mine)!.play).toBe("acme/mine");
  // Published, its record of what went live tells another version or workflow apart.
  const own = text(mine, "snapshot.json");
  signSnapshot(f, mine, (s) => void (s.snapshotId = "snap_later"));
  expect(said(() => snapshotOf(f, mine))).toContain("of the version snap_later");
  writeFileSync(file(mine, "snapshot.json"), own);
  signSnapshot(f, mine, (s) => void (s.workflowId = second.workflowId));
  expect(said(() => snapshotOf(f, mine))).toContain("backup or git history");
});

/* The workflows a draft calls. */

/** A step of `acme/mine`'s draft that calls a workflow. */
const calls = (id: string, step: Record<string, unknown> = { nodeType: "subworkflow_call", subworkflowId: id }) => editTwin(f, (s) => {
  s.workflows[snapshotOf(f, mine)!.workflowId]!.nodes.push({ id: `nd_call_${id}`, name: "Hand over", nodeType: "tool", incomingEdges: [], ...step } as never);
});
const oldList = (of: PlayRef) => {
  save("a@old.example");
  builtWithIt(of);
  save("b@optedout.example");
};

test("Gate B and Publish refuse a draft that calls a play on an old opt-out list, directly or through another workflow", async () => {
  save("a@old.example");
  builtWithIt(second.ref);
  calls(second.workflowId);
  const wf = snapshotOf(f, mine)!.workflowId;
  // Current: nothing to ask. Changed after the approval: Publish sends nothing.
  expect(approveB(mine).uncheckedCalls).toBeUndefined();
  save("b@optedout.example");
  const stopped = await advance(f, mine, { runner: scripted });
  expect(stopped).toMatchObject({ stage: "publish", status: "blocked" });
  expect(stopped.statusMessage).toContain('acme/second: an opt-out list changed since it went live ("customers")');
  expect(stopped.statusMessage).toContain('gw reopen acme/mine --gate B --comment "call the updated workflow"');
  expect(stopped.statusMessage).toContain("Nothing was published");
  expect(published(wf)).toBeNull();
});

test("at Gate B a called play's old list refuses the approval, whatever a person answers, also two calls away", () => {
  oldList(second.ref);
  addWorkflow(f, "wf_between", "Hand over leads", { calls: second.workflowId });
  calls("wf_between");
  for (const agreed of [undefined, "0".repeat(64)]) {
    const refusal = said(() => approveB(mine, { agreed }));
    expect(refusal).toContain("acme/second: an opt-out list changed");
    expect(refusal).toContain('gw reject acme/mine --gate B --to build --comment "call the updated workflow"');
    expect(refusal).toContain("Nothing was approved");
  }
  expect(existsSync(file(mine, "approvals/B.json"))).toBe(false);
});

test("a called workflow nobody here made is named and asked about at a terminal, and the yes is kept for Publish", async () => {
  addWorkflow(f, "wf_theirs", "Their enrichment", { fn: true });
  calls("wf_theirs");
  const why = '"Their enrichment" (wf_theirs) wasn\'t made by a play here';
  const need = (() => { try { approveB(mine); } catch (e) { return e; } })() as PersonNeeded;
  expect(need).toBeInstanceOf(PersonNeeded);
  expect(need.lines.join(" ")).toContain(why);
  // No terminal: refused. A no: nothing is approved.
  const asked: string[] = [];
  const at = (tty: boolean, answer: string) => ({ tty, print: () => {}, ask: () => ({ question: async (q: string) => (asked.push(q), answer), close: () => {} }) });
  expect(asPerson((agreed) => approveB(mine, { agreed }), at(false, "y"))).rejects.toThrow("at a terminal");
  expect(await asPerson((agreed) => approveB(mine, { agreed }), at(true, "n"))).toBeNull();
  expect(asked).toEqual([expect.stringContaining("Did you check those opt-out lists yourself")]);
  expect(loadApproval(f, mine, "B")).toBeNull();
  const approval = (await asPerson((agreed) => approveB(mine, { agreed }), at(true, "y")))!;
  expect(approval.uncheckedCalls).toEqual([{ id: "wf_theirs", why }]);
  expect((await advance(f, mine, { runner: scripted })).status).toBe("done");
});

test("Publish refuses a call nobody could check that the approval doesn't name, and one it can't read about", async () => {
  addWorkflow(f, "wf_theirs", "Their enrichment", { fn: true });
  calls("wf_theirs");
  const { uncheckedCalls: _yes, ...rest } = agreeing((agreed) => approveB(mine, { agreed }));
  const { mac: _mac, ...approval } = rest as typeof rest & { mac?: string };
  writeFileSync(file(mine, "approvals/B.json"), JSON.stringify(signRecord(f.root, approval)));
  savePlay(f, { ...loadPlay(f, mine), status: "running" });
  expect(runPublish(f, loadPlay(f, mine))).toMatchObject({ ok: false, error: expect.stringContaining("Nobody said yes to that at Gate B") });
  injectFault(f.root, { command: "workflows list", kind: "error", exitCode: 1, code: "internal", message: "try later", times: 1 });
  expect(runPublish(f, loadPlay(f, mine))).toMatchObject({ ok: false, error: expect.stringContaining("couldn't read what this workflow calls") });
  expect(published(snapshotOf(f, mine)!.workflowId)).toBeNull();
});

test("the gates popup asks the same question, and a yes there approves", async () => {
  addWorkflow(f, "wf_theirs", "Their enrichment", { fn: true });
  calls("wf_theirs");
  const popup = async (answer: string) => {
    const asked: string[] = [];
    const log = console.log;
    console.log = () => {};
    try {
      await gatesPopup(f, { asker: { close: () => {}, question: async (q) => {
        asked.push(q);
        if (asked.length > 12) return null;
        return q.includes("opt-out lists") ? answer : q.includes("Reason to publish") ? "The twin has no holdout data" : q.includes("type keep") ? "keep" : q.includes("without standards") ? "y" : asked.length === 1 ? "approve" : null;
      } } });
    } finally {
      console.log = log;
    }
    return asked.filter((q) => q.includes("opt-out lists"));
  };
  expect(await popup("n")).toHaveLength(1);
  expect(loadApproval(f, mine, "B")).toBeNull();
  expect(await popup("y")).toHaveLength(1);
  expect(loadApproval(f, mine, "B")!.uncheckedCalls).toMatchObject([{ id: "wf_theirs" }]);
});

test("a workflow a go-live edit makes the draft call is checked too", () => {
  oldList(second.ref);
  const wf = snapshotOf(f, mine)!.workflowId;
  const edit: GoLiveEdit = { line: 1, target: { kind: "node", name: "Hand over" }, path: ["nodeConfig", "subworkflowId"], from: "wf_test", to: second.workflowId };
  expect(draftCalls(f, mine, "a test", wf)).toEqual({ blocked: [], unchecked: [] });
  expect(draftCalls(f, mine, "a test", wf, [edit]).blocked).toMatchObject([{ ref: "acme/second" }]);
});

test("a table function is no play, so calling one asks nothing", () => {
  calls("t_enrich", { nodeType: "tool", tools: [{ toolType: "clay_function", tableId: "t_enrich" }] });
  expect(approveB(mine).uncheckedCalls).toBeUndefined();
});

/* Function and routine plays. */

const fn: PlayRef = { client: "acme", id: "fn" };
/** A step after the last one that holds the list as `code` gives it. `inGroup`: it becomes part of the function. */
interface ListStep {
  code: () => string;
  inGroup: boolean;
}
/** Build, and then the step it added for the list, before the engine checks the draft. */
const building = (kind: "function" | "routine", step: ListStep | null): Runner => {
  const inner = new ScriptedRunner(kind);
  return { name: "scripted", async runStage(ctx) {
    const r = await inner.runStage(ctx);
    if (ctx.stage !== "build" || !step) return r;
    const build = json(fn, "build.json");
    const node = { id: "nd_list", name: "[GREENWARE] suppress: customers", nodeType: "code" };
    editTwin(f, (s) => {
      const w = s.workflows[build.workflowId]! as unknown as { nodes: Array<Record<string, unknown>>; groups: Array<{ id: string; nodeIds: string[] }> };
      w.nodes = [...w.nodes.filter((n) => n.id !== node.id), { ...node, code: step.code(), inputSchema: {}, outputSchema: { suppressed: "boolean", key: "string" }, incomingEdges: [{ sourceNode: build.nodes.at(-1).id }] }];
      const group = w.groups.find((g) => g.id === build.functionGroupId)!;
      if (step.inGroup) group.nodeIds = [...group.nodeIds, node.id];
    });
    if (step.inGroup) writeFileSync(file(fn, "build.json"), JSON.stringify({ ...build, nodes: [...build.nodes, node] }));
    return r;
  } };
};
const holding: ListStep = { code, inGroup: true };
/** A function (or routine) play up to Gate B, whose spec may name the list. */
async function functionAtGateB(step: ListStep | null, opts: { names?: boolean; kind?: "function" | "routine" } = {}) {
  const kind = opts.kind ?? "function";
  copyOf(fnBase);
  save("a@old.example");
  createPlay(f, "acme", kind === "function" ? "Normalize incoming domains as a reusable function" : "Normalize domains as a routine", { id: "fn" });
  const runner = building(kind, step);
  expect((await advance(f, fn, { runner })).stage).toBe("gate_a");
  if (opts.names) writeFileSync(file(fn, "spec.md"), `${text(fn, "spec.md").trimEnd()}\n\nIt never returns anybody on \`suppression/customers\`.\n`);
  decideGate(f, fn, { gate: "A", decision: "approved" });
  const play = await advance(f, fn, { runner });
  return { runner, play };
}
const made = () => Object.values(twinState(f).workflows).filter((w) => (w as unknown as { type?: string }).type === "subworkflow");

test("Build records which version of each opt-out list a function holds, and refuses one it should hold and doesn't", async () => {
  const none = await functionAtGateB(null);
  expect(none.play.stage).toBe("gate_b");
  expect(json(fn, "snapshot.json").suppressionHashes).toEqual({});
  const held = await functionAtGateB(holding, { names: true });
  expect(held.play.stage).toBe("gate_b");
  expect(json(fn, "snapshot.json").suppressionHashes).toEqual({ customers: suppressionListHash(f, "acme", "customers")! });
  const missing = await functionAtGateB(null, { names: true });
  expect(missing.play).toMatchObject({ stage: "build", status: "manual" });
  expect(missing.play.attempts.at(-1)!.errors[0]).toContain('names the opt-out list "customers", and no step of the function holds it');
  // The same step left outside the group isn't in the function.
  const outside = await functionAtGateB({ code, inGroup: false }, { names: true });
  expect(outside.play.attempts.at(-1)!.errors[0]).toContain("no step of the function holds it");
  const changed = await functionAtGateB({ code: () => `${code()}\n# and one more`, inGroup: true });
  expect(changed.play.attempts.at(-1)!.errors[0]).toContain("doesn't hold clients/acme/suppression/customers.py as it is saved now");
});

test("Gate B and Publish refuse a function whose list changed after Build, and Build puts the new one in", async () => {
  const { runner } = await functionAtGateB(holding);
  save("b@optedout.example");
  expect(said(() => approveB(fn))).toContain('gw reject acme/fn --gate B --comment "rebuild with updated customers suppression list"');
  save("a@old.example");
  approveB(fn);
  save("b@optedout.example");
  const stopped = await advance(f, fn, { runner });
  expect(stopped).toMatchObject({ stage: "publish", status: "blocked", statusMessage: expect.stringContaining('gw reopen acme/fn --gate B --comment "rebuild with updated customers suppression list"') });
  expect(made()).toEqual([]);
});

test("a function built before its lists were recorded: Publish compares its steps, and sends it back once when they differ", async () => {
  const forget = () => signSnapshot(f, fn, (s) => void delete s.suppressionHashes);
  await functionAtGateB(holding);
  forget();
  approveB(fn);
  const runner = building("function", holding);
  expect((await advance(f, fn, { runner })).status).toBe("done");
  await functionAtGateB(holding);
  forget();
  save("b@optedout.example");
  const refusal = said(() => approveB(fn));
  expect(refusal).toContain("built before Build recorded a function's opt-out lists");
  expect(refusal).toContain('gw reject acme/fn --gate B --comment "rebuild with the current opt-out lists"');
  decideGate(f, fn, { gate: "B", decision: "rejected", comment: "rebuild with the current opt-out lists" });
  expect((await advance(f, fn, { runner })).stage).toBe("gate_b");
  approveB(fn);
  expect((await advance(f, fn, { runner })).status).toBe("done");
  expect(made()).toHaveLength(1);
});

test("a function Clay already made is recorded though a list changed, and isn't registered as a routine on the old one", async () => {
  const { runner } = await functionAtGateB(holding, { kind: "routine" });
  approveB(fn);
  process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
  let held: string;
  try {
    held = /approval (aar_[A-Za-z0-9]+) is pending/.exec((await advance(f, fn, { runner })).statusMessage!)![1]!;
  } finally {
    delete process.env.GW_TWIN_PUBLISH_APPROVAL;
  }
  expect(new ClayTwin(f.root).exec(["approvals", "approve", held], f.root)?.exitCode).toBe(0);
  save("b@optedout.example");
  resetForRetry(f, fn);
  const stopped = await advance(f, fn, { runner });
  expect(stopped).toMatchObject({ stage: "publish", status: "blocked", statusMessage: expect.stringContaining("is published and recorded, but not registered as the routine") });
  expect(json(fn, "published.json").functionId).toBe(made()[0]!.id);
  expect(Object.keys(twinState(f).routines)).toEqual([]);
  // The list as it was built with again: the same retry registers it.
  save("a@old.example");
  resetForRetry(f, fn);
  expect((await advance(f, fn, { runner })).status).toBe("done");
});

test("a live function play is checked by the lists it holds, though it has no plan.md", async () => {
  const { runner } = await functionAtGateB(holding);
  approveB(fn);
  expect((await advance(f, fn, { runner })).status).toBe("done");
  const id = made()[0]!.id;
  const check = () => {
    const guard = new ListGuard(f, "acme", readMapSync(new Reads(f, fn, "a test")));
    return guard.check(guard.reach([id]));
  };
  expect(check()).toEqual({ blocked: [], unchecked: [] });
  signSnapshot(f, fn, (s) => void delete s.suppressionHashes);
  expect(check()).toEqual({ blocked: [], unchecked: [] });
  save("b@optedout.example");
  expect(check().blocked).toEqual([expect.objectContaining({ ref: "acme/fn", why: expect.stringContaining("customers.py as it is saved now") })]);
});
