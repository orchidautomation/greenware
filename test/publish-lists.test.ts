import { afterAll, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { injectFault } from "../src/clay/twin-faults.ts";
import { asPerson } from "../src/cli/person.ts";
import { quietLines } from "../src/cli/check-quiet.ts";
import { runDoctor } from "../src/cli/doctor.ts";
import { liveListLines, sendingNow } from "../src/cli/suppression-save.ts";
import { checkAll } from "../src/core/check.ts";
import { runPublish } from "../src/core/checks.ts";
import { draftEstimate } from "../src/core/credits.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { decideGate, type GateDecision, gateApprovalProblem, loadApproval } from "../src/core/gates.ts";
import { stepLists, stepScript, withCode } from "../src/core/held-lists.ts";
import { listInbox } from "../src/core/inbox.ts";
import { signRecord } from "../src/core/integrity.ts";
import type { GoLiveEdit } from "../src/core/golive.ts";
import { draftCalls, ListGuard, PersonNeeded } from "../src/core/live-lists.ts";
import { readMapSync, Reads } from "../src/core/live-starts.ts";
import { nextStep } from "../src/core/next.ts";
import { listsNow } from "../src/core/opt-outs.ts";
import { pausePlay } from "../src/core/pause.ts";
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
  expect(draftCalls(f, mine, "a test", wf)).toEqual({ blocked: [], unchecked: [], paused: [] });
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
  /** Undefined: Clay doesn't show it. */
  code: () => string | undefined;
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
async function functionAtGateB(step: ListStep | null, opts: { names?: boolean; scope?: string; kind?: "function" | "routine" } = {}) {
  const kind = opts.kind ?? "function";
  copyOf(fnBase);
  save("a@old.example");
  createPlay(f, "acme", kind === "function" ? "Normalize incoming domains as a reusable function" : "Normalize domains as a routine", { id: "fn" });
  const runner = building(kind, step);
  expect((await advance(f, fn, { runner })).stage).toBe("gate_a");
  const inScope = opts.scope ?? (opts.names ? "Opt-out list: `suppression/customers`" : null);
  if (inScope) writeFileSync(file(fn, "spec.md"), text(fn, "spec.md").replace("## Acceptance criteria", `${inScope}\n## Acceptance criteria`));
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
  expect(missing.play.attempts.at(-1)!.errors[0]).toContain('spec.md says the function applies the opt-out list "customers", and no step of it holds it');
  // The same step left outside the group isn't in the function.
  const outside = await functionAtGateB({ code, inGroup: false }, { names: true });
  expect(outside.play.attempts.at(-1)!.errors[0]).toContain("no step of it holds it");
  const changed = await functionAtGateB({ code: () => `${code()}\n# and one more`, inGroup: true });
  expect(changed.play.attempts.at(-1)!.errors[0]).toContain("holds other code than clients/acme/suppression/customers.py as it is saved now");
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
  expect(refusal).toContain("and records it from now on");
  expect(refusal).toContain('gw reject acme/fn --gate B --comment "rebuild with updated customers suppression list"');
  decideGate(f, fn, { gate: "B", decision: "rejected", comment: "rebuild with updated customers suppression list" });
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
    const s = new Reads(f, fn, "a test");
    const guard = new ListGuard(f, "acme", readMapSync(s), s.clay.read);
    return guard.check(guard.reach([id]));
  };
  expect(check()).toEqual({ blocked: [], unchecked: [], paused: [] });
  signSnapshot(f, fn, (s) => void delete s.suppressionHashes);
  expect(check()).toEqual({ blocked: [], unchecked: [], paused: [] });
  save("b@optedout.example");
  expect(check().blocked).toEqual([expect.objectContaining({ ref: "acme/fn", why: expect.stringContaining('changed since it went live ("customers")'), next: 'gw idea acme "change acme/fn: use the updated customers suppression list"' })]);
});

/* A list is known current, known old, or not known: said and asked, never silent and never a dead end. */

/** What a person is asked before Gate B is approved, or "" when it is refused or nothing is asked. */
const askedAt = (ref: PlayRef): PersonNeeded | null => {
  try {
    approveB(ref);
    return null;
  } catch (e) {
    if (!(e instanceof PersonNeeded)) throw e;
    return e;
  }
};
/** Clay stops showing the code of every step, in the draft and in every version. */
const hideCode = () => editTwin(f, (s) => {
  for (const w of Object.values(s.workflows)) for (const g of [w, ...Object.values(w.publishedGraphs)]) for (const n of g.nodes) if (n.nodeType === "code") delete n.code;
});
const forgetLists = (of: PlayRef) => signSnapshot(f, of, (s) => void delete s.suppressionHashes);
/** `acme/fn` published by an older gw: its step holds the list, and neither its spec nor its snapshot says so. */
async function olderFunction() {
  const { runner } = await functionAtGateB(holding);
  approveB(fn);
  expect((await advance(f, fn, { runner })).status).toBe("done");
  forgetLists(fn);
}
const saving = () => {
  const now = listsNow(f, "acme");
  return { now, said: liveListLines("customers", now, 2000, false).join("\n") };
};
const optOut = () => listInbox(f).filter((x) => x.kind === "opt-out");
const quiet = () => quietLines(f, undefined, checkAll(f), 2000).join("\n");

test("an older live function whose step holds an old list is named when the list is saved, in the inbox and by gw check --quiet", async () => {
  await olderFunction();
  save("b@optedout.example");
  // Its steps are read when a list is saved.
  const { now, said } = saving();
  expect(now).toEqual([expect.objectContaining({ ref: "acme/fn", lists: ["customers"], sends: true })]);
  expect(said).toContain('1 live play still holds the old "customers" list');
  expect(said).toContain("acme/fn  may be contacting people on the new list, through what calls it");
  expect(said).not.toContain("sends nothing outside Clay");
  expect(sendingNow("customers", now)).toHaveLength(1);
  // The inbox reads nothing from Clay: not known until gw check looked, then known old.
  expect(optOut()).toEqual([expect.objectContaining({ play: "acme/fn", title: expect.stringContaining("its live steps haven't been read"), next: "gw check acme" })]);
  expect(quiet()).toContain('it still holds the old "customers" list');
  expect(optOut()).toEqual([expect.objectContaining({ play: "acme/fn", title: 'may be contacting people on the new list, through what calls it: it still holds the old "customers" list', next: 'gw idea acme "change acme/fn: use the updated customers suppression list"' })]);
  // The same as saved again: nothing to say.
  save("a@old.example");
  expect(saving().said).toBe("");
  expect(optOut()).toEqual([]);
});

test("a live function whose step Clay doesn't show is said not to be known, never fine", async () => {
  await olderFunction();
  hideCode();
  const { now, said } = saving();
  expect(now).toEqual([expect.objectContaining({ ref: "acme/fn", lists: [], unsure: [expect.stringMatching(/^Clay doesn't show the code of its steps "Normalize domain", "Mark presence", "\[GREENWARE\] suppress: customers", so nobody can tell whether they hold/)] })]);
  expect(said).toContain('acme/fn may hold "customers" too');
  expect(said).toContain('gw idea acme "change acme/fn: rebuild it with the current opt-out lists"');
  expect(sendingNow("customers", now)).toHaveLength(1);
  expect(quiet()).toContain("Clay doesn't show the code of its step");
  expect(optOut()).toEqual([expect.objectContaining({ play: "acme/fn", next: 'gw idea acme "change acme/fn: rebuild it with the current opt-out lists"' })]);
  // Clay can't even be asked: still said.
  writeFileSync(join(f.root, "clients/acme/client.yaml"), "id: [\n");
  expect(listsNow(f, "acme")).toEqual([expect.objectContaining({ ref: "acme/fn", stopped: false, unsure: [expect.stringContaining("its live steps haven't been read")] })]);
});

test("a list saved while Clay holds the function for approval is in the pending message: don't approve it, and what to do instead", async () => {
  const { runner } = await functionAtGateB(holding);
  approveB(fn);
  process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
  const again = async () => {
    resetForRetry(f, fn);
    return (await advance(f, fn, { runner })).statusMessage!;
  };
  try {
    expect((await advance(f, fn, { runner })).statusMessage).toContain("is pending. Check that the source is still snapshot");
    save("b@optedout.example");
    const old = await again();
    expect(old).toMatch(/Clay approval aar_\S+ is pending: don't approve it\. suppression list "customers" changed after Build/);
    expect(old).toContain("Deny it in Clay");
    expect(old).toContain('gw idea acme "change acme/fn: rebuild it with the current opt-out lists"');
    save("a@old.example");
    expect(await again()).toContain("is pending. Check that the source is still snapshot");
    // What it calls counts too, and what nobody can check is for the person who decides.
    editTwin(f, (s) => s.workflows[snapshotOf(f, fn)!.workflowId]!.nodes.push({ id: "nd_c", name: "Hand over", nodeType: "subworkflow_call", subworkflowId: "wf_theirs", incomingEdges: [] } as never));
    addWorkflow(f, "wf_theirs", "Their enrichment", { fn: true });
    expect(await again()).toMatch(/check this too, which Greenware can't: Opt-out lists not checked: "Their enrichment" \(wf_theirs\) wasn't made by a play here/);
  } finally {
    delete process.env.GW_TWIN_PUBLISH_APPROVAL;
  }
  expect(made().map((w) => w.id)).toEqual(["wf_theirs"]);
});

test("a spec that only mentions suppression names no list: Build passes, and so does Gate B of a function without recorded lists", async () => {
  const prose = "Suppression/DNC checks belong to the workflow that calls this function, as does suppression/partners.";
  const { play } = await functionAtGateB(null, { scope: prose });
  expect(play.stage).toBe("gate_b");
  forgetLists(fn);
  approveB(fn);
  expect(loadApproval(f, fn, "B")).toMatchObject({ decision: "approved" });
  // The line of its own counts, and only in Scope.
  for (const [scope, lists] of [["- **Opt-out list:** `suppression/customers`", 1], [`## Notes\nOpt-out list: suppression/customers`, 0]] as const) {
    const { play: p } = await functionAtGateB(null, { scope });
    expect([p.stage, p.attempts.at(-1)!.errors.length]).toEqual(lists ? ["build", 1] : ["gate_b", 0]);
  }
});

const damage = (id: string, name: string) => writeFileSync(file({ client: "acme", id }, name), '{"workflowId":');

test("an unrelated play with a damaged publish record isn't in the way: its signed snapshot says which workflow is its", () => {
  addWorkflow(f, "wf_theirs", "Their enrichment", { fn: true });
  calls("wf_theirs");
  damage("lookalikes", "published.json");
  const need = askedAt(mine)!;
  expect(need.lines.join(" ")).toContain("wf_theirs");
  expect(need.lines.join(" ")).not.toContain("acme/lookalikes");
  // Without its snapshot nobody can tell: asked in the same question, and gw doctor names it.
  damage("lookalikes", "snapshot.json");
  const both = askedAt(mine)!;
  expect(both.questions).toEqual(["Did you check those opt-out lists yourself, and publish this workflow?"]);
  expect(both.lines.join(" ")).toMatch(/wf_theirs.*that may be acme\/lookalikes's workflow, and nobody can tell/);
  expect(approveB(mine, { agreed: both.shown }).uncheckedCalls!.map((x) => x.id)).toEqual(["wf_theirs", "acme/lookalikes"]);
  const home = process.env.GW_HOME;
  process.env.GW_HOME = f.root;
  try {
    expect(runDoctor().filter((c) => c.name === "play acme/lookalikes")).toEqual([expect.objectContaining({ ok: false, detail: expect.stringContaining("its publish record can't be read"), fix: "restore plays/acme/lookalikes/published.json from git or a backup, then: gw check acme" })]);
  } finally {
    if (home === undefined) delete process.env.GW_HOME;
    else process.env.GW_HOME = home;
  }
});

test("a called play with a damaged publish record is still checked, by its signed snapshot", () => {
  oldList(second.ref);
  damage("second", "published.json");
  calls(second.workflowId);
  expect(said(() => approveB(mine))).toContain("acme/second: an opt-out list changed since it went live");
});

test("the code of a step is read wherever Clay keeps it, from the draft only while that is the version, and is never guessed", () => {
  save("a@old.example");
  const name = "[GREENWARE] suppress: customers";
  const node = (more: object) => ({ id: "nd_1", nodeType: "code", name, ...more });
  expect([stepScript(node({ code: "x" })), stepScript(node({ currentScriptVersion: { code: "y" } })), stepScript(node({ currentScriptVersion: "z" })), stepScript(node({ scriptVersionId: "sv_1" }))]).toEqual(["x", "y", "z", null]);
  const version = { id: "snap_1", nodes: [node({ scriptVersionId: "sv_1" })] };
  const clay = (latest: string) => (args: string[]) => args[1] === "graph" ? { nodes: [node({ code: code() })] } : { data: [{ id: latest }] };
  const current = { customers: suppressionListHash(f, "acme", "customers")! };
  expect(stepLists(f, "acme", [withCode(clay("snap_1"), "wf_1", version)])).toEqual({ hashes: current, unknown: [] });
  // A later draft holds other code, or may: the live version's isn't known.
  for (const read of [clay("snap_2"), () => { throw new Error("no"); }]) {
    expect(stepLists(f, "acme", [withCode(read, "wf_1", version)])).toEqual({ hashes: {}, unknown: [expect.stringContaining(`Clay doesn't show the code of its step "${name}"`)] });
  }
  // Under another name it is found by its script, and a step only named like one isn't taken for it.
  expect(stepLists(f, "acme", [{ nodes: [node({ name: "Drop customers", code: code() })] }])).toEqual({ hashes: current, unknown: [] });
});

test("a function whose code Clay doesn't show goes through on one yes at Gate B, and not without it", async () => {
  const { play, runner } = await functionAtGateB({ code: () => undefined, inGroup: true }, { names: true });
  expect(play.stage).toBe("gate_b");
  const why = expect.stringContaining("Clay doesn't show the code of its step");
  expect(json(fn, "snapshot.json").uncheckedLists).toEqual([why]);
  expect(gateBReport(f, loadPlay(f, fn)).problems.join("\n")).toContain("opt-out lists not checked: Clay doesn't show the code");
  const need = askedAt(fn)!;
  expect(need.questions).toHaveLength(1);
  expect(need.lines.join(" ")).not.toContain("doesn't hold");
  expect(approveB(fn, { agreed: need.shown }).uncheckedCalls).toEqual([{ id: "lists:acme/fn", why }]);
  expect((await advance(f, fn, { runner })).status).toBe("done");
});

test("a called play whose code Clay doesn't show is asked about, not passed", async () => {
  await olderFunction();
  hideCode();
  const id = made()[0]!.id;
  const s = new Reads(f, fn, "a test");
  const guard = new ListGuard(f, "acme", readMapSync(s), s.clay.read);
  expect(guard.check(guard.reach([id]))).toEqual({ blocked: [], paused: [], unchecked: [{ id, why: expect.stringContaining("acme/fn: Clay doesn't show the code of its step") }] });
});

test("Gate B names a paused play the draft calls, in one question with the rest, and Publish needs that yes", async () => {
  await pausePlay(f, second.ref);
  calls(second.workflowId);
  const only = askedAt(mine)!;
  expect(only.lines).toEqual([expect.stringMatching(/^Paused by a person: acme\/second is paused \(gw pause, .*\) and would run again\.$/)]);
  expect(only.questions).toEqual(["Publish a workflow that calls acme/second though it is paused?"]);
  addWorkflow(f, "wf_theirs", "Their enrichment", { fn: true });
  calls("wf_theirs");
  const need = askedAt(mine)!;
  expect(need.questions).toEqual(["Did you check those opt-out lists yourself, and publish a workflow that calls acme/second though it is paused?"]);
  expect(approveB(mine, { agreed: need.shown }).uncheckedCalls!.map((x) => x.id)).toEqual(["wf_theirs", "paused:acme/second"]);
  expect((await advance(f, mine, { runner: scripted })).status).toBe("done");
});

test("a play paused after Gate B stops Publish, which says that a yes takes Build and Verify again", async () => {
  calls(second.workflowId);
  approveB(mine);
  await pausePlay(f, second.ref);
  const stopped = await advance(f, mine, { runner: scripted });
  expect([stopped.stage, stopped.status]).toEqual(["publish", "blocked"]);
  expect(stopped.statusMessage).toContain("Paused by a person: acme/second is paused");
  expect(stopped.statusMessage).toContain("This sends it through Build and Verify again, and Gate B then asks you at a terminal: gw reopen acme/mine --gate B");
  expect(published(snapshotOf(f, mine)!.workflowId)).toBeNull();
});

test("when a play on an old list is called through another live play, that one is named too, with its own command", () => {
  oldList(second.ref);
  const between = clonePlay(f, { client: "acme", id: "lookalikes" }, "between");
  editTwin(f, (s) => {
    const w = s.workflows[between.workflowId]!;
    w.publishedGraphs[w.publishedSnapshotId!]!.nodes.push({ id: "nd_q", name: "Call it", nodeType: "subworkflow_call", nodeConfig: { subworkflowId: second.workflowId } });
  });
  builtWithIt(between.ref);
  calls(between.workflowId);
  const refusal = said(() => approveB(mine));
  const fix = ['gw idea acme "change acme/second: use the updated customers suppression list"', 'acme/between calls it, so it needs a new version too: gw idea acme "change acme/between: call the updated acme/second"', 'gw reject acme/mine --gate B --to build'];
  const at = fix.map((x) => refusal.indexOf(x));
  expect(at[0]).toBeGreaterThan(0);
  expect(at[1]).toBeGreaterThan(at[0]!);
  expect(at[2]).toBeGreaterThan(at[1]!);
});
