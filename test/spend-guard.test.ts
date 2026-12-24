import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, clayxTestData, EXIT_BUDGET } from "../src/clay/clayx.ts";
import { addResource } from "../src/clay/resources.ts";
import { injectFault, setRunCosts, setRunTicks } from "../src/clay/twin-faults.ts";
import { showJson } from "../src/cli/views.ts";
import { creditLines, spentCredits } from "../src/core/credits.ts";
import { loadClient } from "../src/core/factory.ts";
import { ledgerPath } from "../src/core/ledger.ts";
import { createPlay, loadPlay, readEvents, refString } from "../src/core/play.ts";
import { fakeClayBin, tempFactory, type TempFactory } from "./helpers.ts";

// One test here starts a real process and kills it.
setDefaultTimeout(30_000);

/**
 * The holes a security review found in the one credit limit (ORCHID-740): ways spend went uncounted, ways a play got
 * stuck on a cost Clay never showed, and a read that changed a client's production run.
 */

let t: TempFactory;
afterEach(() => {
  t?.cleanup();
  delete process.env.GW_CLAY_BIN;
});

type Result = ReturnType<typeof clayx>;
const errorOf = (r: Result) => (JSON.parse(r.stderr.trim()) as { error: { code: string; message: string; details: Record<string, any> } }).error;

type Run = { status: string; data?: unknown; action?: unknown; listed?: boolean };

/**
 * A live play owning the draft wf_mine, against a fake `clay` that answers from files: `runs` is what Clay holds,
 * `answer` is what the next test call gets back.
 */
function live(stage: "verify" | "build" | "document" = "verify") {
  t = tempFactory();
  t.f.config.clay = "live";
  const client = loadClient(t.f, "acme");
  const play = createPlay(t.f, "acme", "Guard probe", { id: "guard" });
  addResource(t.f, client, { kind: "workflow", id: "wf_mine", name: "draft", createdAt: "x", stage: "build", play: refString(play), workspaceId: "ws_demo", mode: "live" });
  const at = (name: string) => join(t.f.root, name);
  const runs = new Map<string, Run>();
  const files = (dir = "") => {
    writeFileSync(at(`${dir}list.json`), JSON.stringify({ data: [...runs].filter(([, r]) => r.listed !== false).map(([runId, r]) => ({ runId, status: r.status })) }));
    for (const [runId, r] of runs) {
      writeFileSync(at(`${dir}${runId}.json`), JSON.stringify({ runId, workspace: { id: "ws_demo" }, workflow: { id: "wf_mine" }, status: r.status, dataCreditsUsed: r.data, actionCreditsUsed: r.action ?? 0 }));
    }
  };
  /** Set what Clay holds for a run; null forgets it, as when its workflow was deleted. */
  const set = (id: string, r: Run | null) => {
    if (r) runs.set(id, r);
    else {
      runs.delete(id);
      rmSync(at(`${id}.json`), { force: true });
    }
    files();
  };
  /** What the next test call gets back, and the runs Clay holds from then on. */
  const answer = (json: unknown, started: Record<string, Run> = {}) => {
    writeFileSync(at("answer.json"), JSON.stringify(json));
    for (const [id, r] of Object.entries(started)) runs.set(id, r);
    files("next/");
  };
  const workflow = (over: object = {}) => writeFileSync(at("workflow.json"), JSON.stringify({ id: "wf_mine", publishedSnapshotId: null, onNodeFailure: "fail_run", ...over }));
  const trigger = (over: object = {}) => writeFileSync(at("trigger.json"), JSON.stringify({ id: "trg_1", triggerType: "manual", ...over }));
  const graph = (node: object = {}) =>
    writeFileSync(at("graph.json"), JSON.stringify({ summary: { workflowId: "wf_mine", triggers: [{ id: "trg_1" }], edges: [] }, nodes: [{ id: "nd_1", nodeType: "tool", ...node }] }));
  mkdirSync(at("next"));
  files();
  workflow();
  trigger();
  graph();
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
  "workflows runs")
    d="$(dirname "$0")"
    case "$3" in
      list) if [[ -f "$d/deleted" ]]; then echo '{"error":{"code":"not_found","message":"no workflow"}}' >&2; exit 6; fi; cat "$d/list.json";;
      get) if [[ -f "$d/$4.json" ]]; then cat "$d/$4.json"; else echo '{"error":{"code":"not_found","message":"no run"}}' >&2; exit 6; fi;;
      pause) if [[ -f "$d/refuse-pause" ]]; then echo '{"error":{"code":"validation_error","message":"no"}}' >&2; exit 2; fi; echo '{"success":true}';;
      *) echo '{"ok":true}';;
    esac;;
  "workflows get") cat "$(dirname "$0")/workflow.json";;
  "workflows triggers") cat "$(dirname "$0")/trigger.json";;
  "workflows graph") cat "$(dirname "$0")/graph.json";;
  "approvals get") cat "$(dirname "$0")/approval.json";;
  "workflows test-data"|"workflows nodes"|"approvals approve")
    if [[ -f "$(dirname "$0")/slow" ]]; then touch "$(dirname "$0")/sent"; sleep 20; fi
    cp "$(dirname "$0")"/next/*.json "$(dirname "$0")"; cat "$(dirname "$0")/answer.json";;`);
  const o = { factory: t.f, client, play, stage, mode: "live" as const };
  const named = (...ids: string[]) => ({ data: ids.map((id, i) => ({ row: { id: `wfts_${i}` }, run: { id } })), failedRows: [] });
  let next = 0;
  /** One row whose run Clay names, ending as `r`. */
  const row = (r: Run, id = `wfr_${++next}`) => {
    answer(named(id), { [id]: r });
    return { id, result: call(1) };
  };
  const call = (rows: number, over: Partial<typeof o> = {}) => clayx(["workflows", "test-data", "run", "wf_mine", "--rows", Array.from({ length: rows }, (_, i) => `wfts_${i}`).join(",")], { ...o, ...over });
  const calls = (what: string) => (existsSync(at("clay-calls.txt")) ? readFileSync(at("clay-calls.txt"), "utf8").split("\n").filter((l) => l.startsWith(what)).length : 0);
  const spent = () => spentCredits(t.f, play);
  return { o, play, at, set, answer, named, row, call, calls, spent, workflow, trigger, graph, clay: (...args: string[]) => clayx(args, o) };
}

/** Moves everything in the ledger `seconds` into the past. */
function later(seconds: number): void {
  const path = ledgerPath(t.f, "acme");
  writeFileSync(path, readFileSync(path, "utf8").replaceAll(/"(ts|deadline)":"([^"]+)"/g, (_, key: string, ts: string) => `"${key}":"${new Date(Date.parse(ts) - seconds * 1000).toISOString()}"`));
}

/** How many rows the next call may start: asks for far too many. */
const fits = (d: ReturnType<typeof live>) => errorOf(d.call(50)).details.runsThatFit as number;

describe("1. a paused run is never free", () => {
  test("starting a row and pausing it, over and over, with its cost hidden: ten such runs, then no more", () => {
    const d = live();
    let started = 0;
    for (let i = 0; i < 14; i++) {
      const { id, result } = d.row({ status: "running", data: 0 });
      if (result.exitCode !== 0) {
        expect(errorOf(result)).toMatchObject({ code: "budget_exhausted", details: { retryable: false } });
        expect(errorOf(result).message).toContain("assumed");
        break;
      }
      started++;
      expect(d.clay("workflows", "runs", "pause", "wf_mine", id).exitCode).toBe(0);
      d.set(id, { status: "paused", data: 0 });
    }
    expect(started).toBe(10);
    expect(d.spent()).toMatchObject({ total: 500, assumed: 500 });
  });

  test("a cheap run of an earlier draft doesn't make a new draft's paused runs cheap", () => {
    const d = live();
    d.row({ status: "completed", data: 1 });
    d.graph({ agentPrompt: "do much more" });
    d.row({ status: "paused", data: 0 });
    expect(d.spent()).toMatchObject({ total: 51, assumed: 50 });
  });

  test("what a paused run cost is read again before every later spend call", () => {
    const d = live();
    const { id } = d.row({ status: "paused", data: 115 });
    expect(d.spent()).toMatchObject({ total: 115, assumed: 0 });
    d.set(id, { status: "paused", data: 515 });
    const refused = d.call(1);
    expect(errorOf(refused).code).toBe("budget_exhausted");
    expect(errorOf(refused).message).toContain("515");
  });
});

describe("2. reading a run never changes a client's production run", () => {
  for (const stage of ["document", "verify", "human"] as const) {
    test(`a run no guarded call started is left alone when ${stage} reads it over the limit`, () => {
      const d = live();
      d.set("wfr_prod", { status: "running", data: 900 });
      expect(clayx(["workflows", "runs", "get", "wfr_prod"], { ...d.o, stage }).exitCode).toBe(0);
      expect(clayx(["workflows", "runs", "get", "wfr_prod", "--wait", "20"], { ...d.o, stage }).exitCode).toBe(0);
      expect(d.calls("workflows runs pause")).toBe(0);
    });
  }

  test("a play's own test run over the limit is paused for Verify, not for Document or a person reading it", () => {
    const d = live();
    const { id } = d.row({ status: "running", data: 0 });
    d.set(id, { status: "running", data: 900 });
    for (const stage of ["document", "human"] as const) expect(clayx(["workflows", "runs", "get", id], { ...d.o, stage }).exitCode).toBe(0);
    expect(d.calls("workflows runs pause")).toBe(0);
    expect(d.clay("workflows", "runs", "get", id).exitCode).toBe(0);
    expect(d.calls("workflows runs pause wf_mine")).toBe(1);
  });
});

describe("3. a flag's words are never read as another flag", () => {
  const ids = Array.from({ length: 20 }, (_, i) => `wfr_${i}`);
  test("`runs rerun` is refused, with a real --dry-run and with one that is --intent's text", () => {
    const d = live();
    for (const tail of [[], ["--dry-run"], ["--from", "trigger", "--intent", "--dry-run"]]) {
      const r = d.clay("workflows", "runs", "rerun", "wf_mine", ...ids, ...tail);
      expect([r.exitCode, errorOf(r).code]).toEqual([EXIT_BUDGET, "budget_unbounded"]);
      expect(errorOf(r).message).toContain("test-data run");
    }
    expect(d.calls("workflows runs rerun")).toBe(0);
  });

  test("`runs bulk resume --intent --dry-run` is refused; a real --dry-run runs", () => {
    const d = live();
    expect(errorOf(d.clay("workflows", "runs", "bulk", "resume", "wf_mine", "--status", "paused", "--intent", "--dry-run")).code).toBe("budget_unbounded");
    expect(d.calls("workflows runs bulk")).toBe(0);
    expect(d.clay("workflows", "runs", "bulk", "resume", "wf_mine", "--status", "paused", "--dry-run").exitCode).toBe(0);
    expect(errorOf(d.clay("workflows", "runs", "bulk", "resume", "wf_mine", "--dry-run=false")).code).toBe("budget_unbounded");
  });

  test("a bound that is another flag's text bounds nothing", () => {
    const d = live();
    for (const args of [
      ["runs", "test", "wf_mine", "--audience-segment", "seg_1", "--intent", "--limit", "1"],
      ["runs", "test", "wf_mine", "--intent", "--inputs"],
      ["nodes", "test", "wf_mine", "nd_1", "--from-here", "--intent", "--source-run"],
    ]) expect(errorOf(d.clay("workflows", ...args)).code).toBe("budget_unbounded");
  });
});

describe("5. only a whole run of the draft is a measurement", () => {
  test("a run found after a call that lost its answer is billed to the play and never sizes a call", () => {
    const d = live();
    d.answer({});
    expect(d.call(1).exitCode).toBe(0);
    d.set("wfr_ui", { status: "completed", data: 3 });
    expect(fits(d)).toBe(1);
    expect(d.spent()).toMatchObject({ total: 3, assumed: 0 });
  });

  for (const [what, action, input] of [
    ["a single-node test", "workflows.nodes.test", { nodeId: "nd_1", inputs: [{}] }],
    ["a code test", "workflows.code.test", { inputs: [{}] }],
    ["an action test", "workflows.actions.test", { inputs: [{}] }],
    ["a run from one node", "workflows.run", { startingNodeId: "nd_1", inputs: [{}] }],
  ] as const) {
    test(`${what} a person approved is billed and never sizes a call`, () => {
      const d = live();
      writeFileSync(d.at("approval.json"), JSON.stringify({ action, workspace: { id: "ws_demo" }, input: { workflowId: "wf_mine", input } }));
      d.answer({ result: { runId: "wfr_part" } }, { wfr_part: { status: "completed", data: 1 } });
      expect(clayxTestData({ ...d.o, stage: "human" }, { operation: "run", approvalId: "aar_1", confirmed: true }, "someone").exitCode).toBe(0);
      expect(d.spent().total).toBe(1);
      expect(fits(d)).toBe(1);
    });
  }

  test("a whole run does size the next call", () => {
    const d = live();
    d.row({ status: "completed", data: 3 });
    expect(fits(d)).toBe(10);
  });
});

describe("6. a run that finished before Clay settled its cost", () => {
  test("0 credits at first counts as an assumed cost, and Clay's later figure replaces it", () => {
    const d = live();
    const { id } = d.row({ status: "completed", data: 0 });
    expect(d.spent()).toMatchObject({ total: 50, assumed: 50 });
    const more = errorOf(d.call(2));
    expect(more.details).toMatchObject({ runsThatFit: 1, retryable: true });
    d.set(id, { status: "completed", data: 20 });
    expect(fits(d)).toBe(10);
    expect(d.spent()).toMatchObject({ total: 20, assumed: 0 });
  });

  test("0 credits still there about a minute later is final: a free run is free, and sizes the next call", () => {
    const d = live();
    d.row({ status: "completed", data: 0 });
    later(70);
    expect(fits(d)).toBe(10);
    expect(d.spent()).toMatchObject({ total: 0, assumed: 0 });
    const reads = d.calls("workflows runs get");
    fits(d);
    expect(d.calls("workflows runs get")).toBe(reads);
  });

  test("a finished run with a figure is read once more after about a minute, and the difference is added", () => {
    const d = live();
    const { id } = d.row({ status: "completed", data: 5 });
    d.set(id, { status: "completed", data: 25 });
    fits(d);
    expect(d.spent().total).toBe(5);
    later(70);
    fits(d);
    expect(d.spent()).toMatchObject({ total: 25, assumed: 0 });
    expect(loadPlay(t.f, d.play).spend).toMatchObject({ actualCredits: 25, countedRuns: [id] });
    const reads = d.calls("workflows runs get");
    fits(d);
    expect(d.calls("workflows runs get")).toBe(reads);
  });
});

describe("7. a cost Clay never shows doesn't stop a play", () => {
  test("a finished run with no usable cost counts as an assumed cost, and the next row may run", () => {
    const d = live();
    d.row({ status: "completed", data: null });
    later(3600);
    expect(d.spent()).toMatchObject({ total: 50, assumed: 50 });
    expect(d.row({ status: "completed", data: 4 }).result.exitCode).toBe(0);
    // A run of the same draft is measured now, so that is the better assumption.
    expect(d.spent()).toMatchObject({ total: 8, assumed: 4 });
  });

  test("a run Clay no longer has, because its workflow was deleted, keeps its assumed cost and blocks nothing", () => {
    const d = live();
    addResource(t.f, d.o.client, { kind: "workflow", id: "wf_new", name: "second draft", createdAt: "y", stage: "build", play: refString(d.play), workspaceId: "ws_demo", mode: "live" });
    const { id } = d.row({ status: "running", data: 0 });
    d.set(id, null);
    writeFileSync(d.at("deleted"), "");
    later(70);
    expect(d.row({ status: "completed", data: 2 }).result.exitCode).toBe(0);
    expect(d.spent()).toMatchObject({ total: 4, assumed: 2 });
  });

  test("a Build node test Clay no longer has doesn't hold up the next one", () => {
    const d = live("build");
    d.answer({ runId: "wfr_node" }, { wfr_node: { status: "running", data: 0 } });
    const nodeTest = () => d.clay("workflows", "nodes", "test", "wf_mine", "nd_1", "--inputs", "{}");
    expect(nodeTest().exitCode).toBe(0);
    d.set("wfr_node", null);
    d.answer({ runId: "wfr_node2" }, { wfr_node2: { status: "completed", data: 0 } });
    later(70);
    expect(nodeTest().exitCode).toBe(0);
  });
});

describe("8. only runs the guard started block a call", () => {
  test("a person's own waiting or running run doesn't hold Verify up, and no refusal names it", () => {
    const d = live();
    d.set("wfr_person", { status: "waiting", data: 0 });
    d.set("wfr_person2", { status: "running", data: 0 });
    const { id, result } = d.row({ status: "running", data: 0 });
    expect(result.exitCode).toBe(0);
    const refused = errorOf(d.call(1));
    expect(refused).toMatchObject({ code: "budget_unverifiable", details: { retryable: true, unfinishedRuns: [id] } });
    expect(JSON.stringify(refused)).not.toContain("wfr_person");
    expect(JSON.stringify(refused)).not.toContain("pause");
    expect(refused.details.hint).toContain(`gw clay workflows runs get ${id} --wait 90`);
  });

  test("a run Clay named but doesn't list yet still blocks", () => {
    const d = live();
    const { id } = d.row({ status: "running", data: 0, listed: false });
    expect(errorOf(d.call(1)).details.unfinishedRuns).toEqual([id]);
    // Not even readable yet: it was started seconds ago.
    d.set(id, null);
    expect(errorOf(d.call(1)).details.unfinishedRuns).toEqual([id]);
  });
});

describe("9 and 10. a call whose runs aren't all named", () => {
  test("a killed `gw` holds the next call until its own deadline, because the `clay` it left behind can still start rows", async () => {
    const d = live();
    writeFileSync(d.at("slow"), "");
    d.answer(d.named("wfr_late"));
    const src = (p: string) => JSON.stringify(join(import.meta.dir, "..", "src", p));
    const p = Bun.spawn(["bun", "-e", `
      import { clayx } from ${src("clay/clayx.ts")};
      import { loadClient, loadFactory } from ${src("core/factory.ts")};
      const factory = loadFactory(${JSON.stringify(t.f.root)});
      clayx(["workflows", "test-data", "run", "wf_mine", "--rows", "wfts_0"], { factory, client: loadClient(factory, "acme"), play: { client: "acme", id: "guard" }, stage: "verify", mode: "live" });
    `], { env: { ...process.env }, stdout: "ignore", stderr: "pipe" });
    for (let i = 0; i < 100 && !existsSync(d.at("sent")); i++) await Bun.sleep(100);
    expect(existsSync(d.at("sent"))).toBe(true);
    p.kill("SIGKILL");
    await p.exited;
    rmSync(d.at("slow"));
    later(65);
    const held = errorOf(d.call(1));
    expect(held).toMatchObject({ code: "budget_unverifiable", details: { retryable: true } });
    expect(held.details.retryAfterSeconds).toBeGreaterThan(30);
    // Past the deadline nothing can still start: the row counts as an assumed cost and the next one may run.
    later(held.details.retryAfterSeconds + 1);
    expect(d.spent()).toMatchObject({ total: 50, assumed: 50 });
    expect(d.row({ status: "completed", data: 1 }).result.exitCode).toBe(0);
    expect(d.spent()).toMatchObject({ total: 2, assumed: 1 });
  });

  test("three rows and one run id: the next call waits, then each unnamed row counts as an assumed cost", () => {
    const d = live();
    d.row({ status: "completed", data: 10 });
    d.answer({ data: d.named("wfr_a").data }, { wfr_a: { status: "completed", data: 10 } });
    expect(d.call(3).exitCode).toBe(0);
    const held = errorOf(d.call(1));
    expect(held).toMatchObject({ code: "budget_unverifiable", details: { retryable: true } });
    expect(held.message).toContain("named 1 of its 3 runs");
    later(70);
    expect(d.row({ status: "completed", data: 10 }).result.exitCode).toBe(0);
    expect(d.spent()).toMatchObject({ total: 50, assumed: 20 });
  });

  test("a call of three rows that failed without an answer counts one row, so repeating it has a limit and one lost answer doesn't use it up", () => {
    const d = live();
    d.row({ status: "completed", data: 100 });
    d.answer({ unreadable: true });
    expect(d.call(3).exitCode).toBe(0);
    later(70);
    expect(d.spent()).toMatchObject({ total: 200, assumed: 100 });
  });

  test("three rows, one run id and two failed rows is a whole answer", () => {
    const d = live();
    d.row({ status: "completed", data: 10 });
    d.answer({ data: d.named("wfr_a").data, failedRows: [{ id: "wfts_1" }, { id: "wfts_2" }] }, { wfr_a: { status: "completed", data: 10 } });
    expect(d.call(3).exitCode).toBe(0);
    expect(d.row({ status: "completed", data: 10 }).result.exitCode).toBe(0);
    expect(d.spent()).toMatchObject({ total: 30, assumed: 0 });
  });

  test("the unnamed rows' runs, once Clay lists them, replace what was assumed", () => {
    const d = live();
    d.row({ status: "completed", data: 10 });
    d.answer({ data: d.named("wfr_a").data }, { wfr_a: { status: "completed", data: 10 } });
    expect(d.call(2).exitCode).toBe(0);
    d.set("wfr_b", { status: "completed", data: 30 });
    expect(d.row({ status: "completed", data: 10 }).result.exitCode).toBe(0);
    expect(d.spent()).toMatchObject({ total: 60, assumed: 0 });
  });
});

describe("the low findings", () => {
  test("credits `test-data seed` charges count", () => {
    const d = live();
    d.answer({ seeded: true, data: [], creditsCharged: 600, actionCreditsCharged: 5 });
    expect(d.clay("workflows", "test-data", "seed", "wf_mine").exitCode).toBe(0);
    expect(d.spent()).toMatchObject({ total: 605, assumed: 0 });
    expect(errorOf(d.call(1)).code).toBe("budget_exhausted");
  });

  test("a pause Clay refuses is tried once and noted once, however often the run is read", () => {
    const d = live();
    const { id } = d.row({ status: "running", data: 0 });
    d.set(id, { status: "running", data: 900 });
    writeFileSync(d.at("refuse-pause"), "");
    for (let i = 0; i < 3; i++) expect(d.clay("workflows", "runs", "get", id).exitCode).toBe(0);
    expect(d.calls("workflows runs pause")).toBe(1);
    expect(readEvents(t.f, d.play).filter((e) => e.type === "note")).toHaveLength(1);
  });

  test("a trigger's settings and what a failed node does are part of the draft a measurement is for", () => {
    const d = live();
    d.row({ status: "completed", data: 3 });
    expect(fits(d)).toBe(10);
    d.trigger({ filter: "everyone" });
    expect(fits(d)).toBe(1);
    d.trigger({ updatedAt: "2030-01-01" });
    expect(fits(d)).toBe(10);
    d.workflow({ onNodeFailure: "continue_empty" });
    expect(fits(d)).toBe(1);
  });
});

test("Gate B and `gw show` say which part of the total is assumed", () => {
  const d = live();
  d.row({ status: "completed", data: 4 });
  expect(creditLines(t.f, d.play, "B").join("\n")).toContain("spent in tests: 4 of 500 credits");
  expect(creditLines(t.f, d.play, "B").join("\n")).not.toContain("assumed");
  d.row({ status: "paused", data: 0 });
  expect(creditLines(t.f, d.play, "B").join("\n")).toContain("spent in tests: 8 of 500 credits, 4 of them assumed for 1 run");
  expect(showJson(t.f, loadPlay(t.f, d.play)).credits).toMatchObject({ spent: 8, assumed: 4 });
});

test("the twin's own run: a paused test run no longer holds the next row, and counts as a full one", () => {
  t = tempFactory();
  const client = loadClient(t.f, "acme");
  const play = createPlay(t.f, "acme", "Twin probe", { id: "twin" });
  const build = { factory: t.f, client, play, stage: "build" as const, mode: "twin" as const };
  const verify = { ...build, stage: "verify" as const };
  const json = (r: Result) => r.json as Record<string, any>;
  const wf: string = json(clayx(["workflows", "create", "--name", "Probe"], build)).id;
  const from = json(clayx(["workflows", "triggers", "create", wf, "--input", '{"triggerType":"manual"}'], build)).workflowNodeId;
  clayx(["workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "agent", name: "A", agentPrompt: "x", incomingEdges: [{ sourceNode: from }] })], build);
  const rows: string[] = json(clayx(["workflows", "test-data", "seed", wf], verify)).data.map((r: { id: string }) => r.id);
  setRunTicks(t.f.root, 1000);
  setRunCosts(t.f.root, [{ data: 7, action: 0 }]);
  const run = (i: number) => clayx(["workflows", "test-data", "run", wf, "--rows", rows[i]!], verify);
  const id: string = json(run(0)).data[0].run.id;
  expect(errorOf(run(1)).details.unfinishedRuns).toEqual([id]);
  injectFault(t.f.root, { command: "workflows runs pause", kind: "delay", delayMs: 1 });
  expect(clayx(["workflows", "runs", "pause", wf, id], verify).exitCode).toBe(0);
  expect(run(1).exitCode).toBe(0);
  expect(spentCredits(t.f, play)).toMatchObject({ total: 50, assumed: 50 });
});
