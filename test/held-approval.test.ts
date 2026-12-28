/**
 * An approval runs what Clay held, not what Clay shows of it (ORCHID-739): a test an agent started with typed inputs may
 * not save them once it is approved, whatever became of the step since and however little of it Clay's request shows.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clearFaults, injectFault, loadTwinConfig } from "../src/clay/twin-faults.ts";
import { ledgerPath } from "../src/core/ledger.ts";
import { playDir } from "../src/core/play.ts";
import { manageTestData } from "../src/core/test-data.ts";
import { builtDraft, type Draft, refused, rowsIn } from "./draft-fixture.ts";

setDefaultTimeout(60_000);
const TYPED = '{"domain":"invented.example"}';
const SHOWN = [undefined, "all", "least", "null"] as const;
let d: Draft;
let real: string;
beforeEach(async () => {
  d = await builtDraft("held");
  real = rowsIn(d.as("verify", "workflows", "test-data", "seed", d.wf, "--trigger", d.segment)).find((r) => r.origin === "record")!.id;
});
afterEach(() => d?.t.cleanup());

/** Clay holds the call, and the approval request it got. */
const hold = (stage: "build" | "verify", shows: (typeof SHOWN)[number], ...args: string[]): string => {
  injectFault(d.t.f.root, { command: args.slice(0, 3).join(" "), kind: "approval_required", times: 1, ...(shows ? { shows } : {}) });
  const { stderr } = d.as(stage, ...args);
  const id = /aar_[A-Za-z0-9]+/.exec(stderr)?.[0];
  clearFaults(d.t.f.root);
  if (!id) throw new Error(`Clay didn't hold it: ${stderr}`);
  return id;
};
const approve = (stage: "build" | "verify", id: string) => d.as(stage, "approvals", "approve", id);
const undecided = (id: string) => expect(loadTwinConfig(d.t.f.root).requests[id]!.decision).toBeNull();
/** A person approves a held run; Verify may not. */
const decided = (id: string) => manageTestData(d.t.f, d.play, { operation: "run", approvalId: id, confirmed: false });
type Receipt = { callId?: string; heldRequest?: string; args: string[] };
/** Changes the receipt of a held call, and the note that it was started, or loses both. */
const receipts = (id: string, change: (line: Receipt) => object | null) => {
  const path = ledgerPath(d.t.f, "acme");
  const lines = readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Receipt);
  const { callId } = lines.find((x) => x.heldRequest === id)!;
  writeFileSync(path, lines.flatMap((x) => { const now = x.callId === callId ? change(x) : x; return now ? [`${JSON.stringify(now)}\n`] : []; }).join(""));
};

describe("a held step test", () => {
  const nodeTest = (step: string, run: string, ...more: string[]) => ["workflows", "nodes", "test", d.wf, step, "--source-run", run, ...more];

  test("Build can't hold a test with typed inputs, turn the step into a save and approve it, whatever Clay shows of it", () => {
    const run = d.ran(real);
    for (const shows of SHOWN) {
      const step = d.look("Changes");
      const id = hold("build", shows, ...nodeTest(step, run, "--inputs", TYPED));
      expect(d.nowSaves(step).stderr).toBe("");
      // The same command run directly is refused, and so is its approval.
      expect(refused(d.as("build", ...nodeTest(step, run, "--inputs", TYPED))).code).toBe("made_event_write");
      expect(refused(approve("build", id)), String(shows)).toMatchObject({ code: "made_event_write", message: expect.stringContaining("typed for this test") });
      undecided(id);
      d.twin("workflows", "nodes", "delete", d.wf, step);
    }
  });

  test("the step is judged as it is at the approval: one that still only reads goes on, typed inputs and all", () => {
    const step = d.look("Stays a read");
    const run = d.ran(real);
    expect(approve("build", hold("build", "least", ...nodeTest(step, run, "--inputs", TYPED))).stderr).toBe("");
  });

  for (const shows of SHOWN) test(`one with no inputs of its own, on a real record's run, is approved (Clay shows ${shows ?? "no inputs"})`, () => {
    const run = d.ran(real);
    expect(approve("build", hold("build", shows, ...nodeTest(d.save(), run))).stderr).toBe("");
  });

  for (const [why, change] of [
    ["is missing", () => null],
    ["is another play's", (x) => ({ ...x, play: "acme/other" })],
    ["is of another run", (x) => ({ ...x, args: x.args.map((a) => (a.startsWith("wfr_") ? "wfr_other" : a)) })],
    ["is of another step", (x) => ({ ...x, args: x.args.map((a) => (a.startsWith("nd_") ? "nd_other" : a)) })],
    ["can't be read", (x) => ({ ...x, args: [7] })],
  ] as [string, (x: Receipt) => object | null][]) test(`one whose receipt ${why} counts as typed inputs`, () => {
    const run = d.ran(real);
    const id = hold("build", undefined, ...nodeTest(d.save(), run));
    receipts(id, change);
    expect(refused(approve("build", id))).toMatchObject({ code: "made_event_write", message: expect.stringContaining("no receipt") });
    undecided(id);
  });

  test("--from-here that Clay doesn't show: nobody can approve it, because what it would start can't be counted", () => {
    const run = d.ran(real);
    const step = d.look("First");
    const id = hold("verify", "least", ...nodeTest(step, run, "--from-here"));
    for (const r of [approve("build", id), decided(id)]) expect(r.exitCode).not.toBe(0);
    undecided(id);
  });
});

describe("a held step test and what can leave Clay (ORCHID-752)", () => {
  const change = (step: string, body: object) => d.twin("workflows", "nodes", "update", d.wf, step, "--input", JSON.stringify(body));
  const action = (actionPackageId: string, actionKey: string, inputs: object = {}) => ({ nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId, actionKey, inputMappingConfig: inputs }] });
  const SLACK = action("pkg_clay", "send-message-to-channel-botname");
  const AI = action("67ba01e9-1898-4e7d-afe7-7ebe24819a57", "use-ai", { useCase: { type: "static", value: "decision" }, prompt: { type: "static", value: "Sort this account" } });

  for (const shows of SHOWN) test(`the run it reuses counts though Clay doesn't show it, and so do the steps after it (Clay shows ${shows ?? "no inputs"})`, () => {
    const run = d.ran(real);
    const step = d.look("Before the message");
    const id = hold("build", shows, "workflows", "nodes", "test", d.wf, step, "--source-run", run);
    d.twin("workflows", "nodes", "create", d.wf, "--input", JSON.stringify({ ...SLACK, name: "Tell the AE", incomingEdges: [{ sourceNode: step }] }));
    expect(refused(approve("build", id))).toMatchObject({ code: "test_writes_outside", message: expect.stringContaining('"Tell the AE"') });
    undecided(id);
  });

  for (const shows of SHOWN) test(`typed inputs that could change what an AI step does count, and harmless ones don't stop it (Clay shows ${shows ?? "no inputs"})`, () => {
    for (const [inputs, stopped] of [['{"useCase":"use-mcp"}', true], ["typed.json", true], [TYPED, false]] as const) {
      writeFileSync(join(playDir(d.t.f, d.play), "typed.json"), '{"useCase":"use-mcp"}');
      const step = d.look("Changes");
      const id = hold("build", shows, "workflows", "nodes", "test", d.wf, step, "--inputs", inputs);
      change(step, AI);
      const said = approve("build", id);
      expect([inputs, said.exitCode === 0 ? false : refused(said).code]).toEqual([inputs, stopped ? "test_writes_outside" : false]);
      d.twin("workflows", "nodes", "delete", d.wf, step);
    }
  });

  test("one that Greenware has no receipt of may go on to the steps after it", () => {
    const step = d.look("Before the message");
    const id = hold("build", undefined, "workflows", "nodes", "test", d.wf, step, "--inputs", TYPED);
    d.twin("workflows", "nodes", "create", d.wf, "--input", JSON.stringify({ ...SLACK, name: "Tell the AE", incomingEdges: [{ sourceNode: step }] }));
    const kept = readFileSync(ledgerPath(d.t.f, "acme"), "utf8");
    receipts(id, () => null);
    expect(refused(approve("build", id)).code).toBe("test_writes_outside");
    writeFileSync(ledgerPath(d.t.f, "acme"), kept);
    expect(approve("build", id).stderr).toBe("");
  });
});

describe("other calls Clay holds", () => {
  test("an agent's run of a typed row is refused to the person who approves it, though Clay doesn't say which row it is", () => {
    const typed = rowsIn(d.as("verify", "workflows", "test-data", "add", d.wf, "--trigger", d.segment, "--rows", '[{"inputs":{"domain":"typed.example"}}]'))[0]!.id;
    const ids = [typed, real].map((row) => hold("verify", "least", "workflows", "test-data", "run", d.wf, "--rows", row, "--trigger", d.segment));
    d.save();
    expect(refused(decided(ids[0]!)).message).toContain("holds a row that an agent typed");
    undecided(ids[0]!);
    expect(decided(ids[1]!).stderr).toBe("");
  });

  test("a run a person started is theirs to approve, whatever its rows, and so is their held add", () => {
    const typed = rowsIn(d.as("verify", "workflows", "test-data", "add", d.wf, "--trigger", d.segment, "--rows", '[{"inputs":{"domain":"typed.example"}}]'))[0]!.id;
    d.save();
    const asked = (request: Parameters<typeof manageTestData>[2]) => {
      injectFault(d.t.f.root, { command: `workflows test-data ${request.operation}`, kind: "approval_required", times: 1, shows: "least" });
      const id = /aar_[A-Za-z0-9]+/.exec(manageTestData(d.t.f, d.play, request).stderr)![0];
      clearFaults(d.t.f.root);
      return manageTestData(d.t.f, d.play, { operation: request.operation, approvalId: id, confirmed: false });
    };
    for (const rows of [real, typed]) expect(asked({ operation: "run", rows, trigger: d.segment, confirmed: false }).stderr).toBe("");
    expect(asked({ operation: "add", rows: '[{"inputs":{"domain":"mine.example"}}]', trigger: d.segment, confirmed: false }).stderr).toBe("");
  });
});
