import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, EXIT_BUDGET } from "../src/clay/clayx.ts";
import { addResource } from "../src/clay/resources.ts";
import { injectFault, setRunCosts, setRunTicks } from "../src/clay/twin-faults.ts";
import { loadClient } from "../src/core/factory.ts";
import { ledgerPath } from "../src/core/ledger.ts";
import { costShape, creditsSpent, measuredRuns, type PlayMeter, readMeter, runsThatFit, UNLISTED_RUN_MS } from "../src/core/meter.ts";
import { createPlay, loadPlay, playDir, readEvents, refString, savePlay } from "../src/core/play.ts";
import { spentRecordPath } from "../src/core/spent-record.ts";
import { manageTestData } from "../src/core/test-data.ts";
import { fakeClayBin, tempFactory, type TempFactory, metered } from "./helpers.ts";

// Some tests here start real `gw clay` processes.
setDefaultTimeout(30_000);

/** ORCHID-740: the one credit limit is on what Clay metered. These are the ways it could be crossed or wrongly block. */

let t: TempFactory;
afterEach(() => {
  t?.cleanup();
  delete process.env.GW_CLAY_BIN;
});

const errorOf = (r: { stderr: string }) => (JSON.parse(r.stderr.trim()) as { error: { code: string; message: string; details: Record<string, any> } }).error;
const json = (r: { json?: unknown }) => r.json as Record<string, any>;

/** A twin draft (trigger → agent → code) with its seeded rows. */
function draft(extra: object[] = []) {
  t = tempFactory();
  const client = loadClient(t.f, "acme");
  const play = createPlay(t.f, "acme", "Metered probe", { id: "metered" });
  const build = { factory: t.f, client, play, stage: "build" as const, mode: "twin" as const };
  const verify = { ...build, stage: "verify" as const };
  const wf: string = json(clayx(["workflows", "create", "--name", "Probe"], build)).id;
  let prev: string = json(clayx(["workflows", "triggers", "create", wf, "--input", '{"triggerType":"manual"}'], build)).workflowNodeId;
  const nodes: string[] = [];
  for (const node of [{ nodeType: "agent", name: "Research", agentName: "Research", agentPrompt: "Find the domain", tools: [] }, { nodeType: "code", name: "Clean", code: "def handler(c): return {}" }, ...extra]) {
    prev = json(clayx(["workflows", "nodes", "create", wf, "--input", JSON.stringify({ ...node, incomingEdges: [{ sourceNode: prev }] })], build)).nodeId;
    nodes.push(prev);
  }
  const rows: string[] = json(clayx(["workflows", "test-data", "seed", wf], verify)).data.map((r: { id: string }) => r.id);
  const run = (n: number, o: typeof build | typeof verify = verify) => clayx(["workflows", "test-data", "run", wf, "--rows", rows.slice(0, n).join(",")], o);
  const edit = (id: string, change: object) => expect(clayx(["workflows", "nodes", "update", wf, id, "--input", JSON.stringify(change)], build).exitCode).toBe(0);
  const twin = () => JSON.parse(readFileSync(join(t.f.root, ".greenware", "twin", "state.json"), "utf8")) as { runs: Record<string, { status: string }> };
  return { client, play, build, verify, wf, nodes, rows, run, edit, spent: () => metered(t.f, play).credits, runs: () => Object.values(twin().runs) };
}

/** A live play owning wf_mine, against a fake `clay` answering `cases`. */
function live(cases: string) {
  t = tempFactory();
  const client = loadClient(t.f, "acme");
  const play = createPlay(t.f, "acme", "Live probe", { id: "live" });
  addResource(t.f, client, { kind: "workflow", id: "wf_mine", name: "draft", createdAt: "x", stage: "build", play: refString(play), workspaceId: "ws_demo", mode: "live" });
  // The draft holds one step that writes nothing, so a typed row may run in it.
  const graph = `  "workflows graph") echo '{"summary":{"workflowId":"wf_mine","triggers":[],"edges":[]},"nodes":[{"id":"nd_1","name":"Score","nodeType":"code"}]}';;\n`;
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, cases.includes('"workflows graph")') ? cases : graph + cases);
  const o = { factory: t.f, client, play, stage: "verify" as const, mode: "live" as const };
  const calls = () => (existsSync(join(t.f.root, "clay-calls.txt")) ? readFileSync(join(t.f.root, "clay-calls.txt"), "utf8") : "");
  return { o, play, calls, run: (rows = "wfts_a") => clayx(["workflows", "test-data", "run", "wf_mine", "--rows", rows], o) };
}

describe("sizing", () => {
  test("a later call is sized from the costliest measured run, not the mean, and its refusal names a number that works", () => {
    const d = draft();
    setRunCosts(t.f.root, [{ data: 10, action: 0 }, { data: 100, action: 0 }, { data: 10, action: 0 }]);
    for (let i = 0; i < 3; i++) expect(d.run(1).exitCode).toBe(0);
    t.f.config.maxCreditsPerPlay = 120 + 250;
    const refused = d.run(4);
    expect(errorOf(refused)).toMatchObject({ code: "budget_would_exceed", details: { runsThatFit: 2, retryable: true } });
    expect(errorOf(refused).message).toContain("the costliest finished run of this draft cost 100 credits");
    expect(d.run(2).exitCode).toBe(0);
  });

  test("a missing or failing estimate never matters: Greenware doesn't ask for one", () => {
    const d = draft();
    injectFault(t.f.root, { command: "workflows estimate-credits", kind: "error", times: 100 });
    expect(d.run(1).exitCode).toBe(0);
    expect(d.run(3).exitCode).toBe(0);
    expect(clayx(["workflows", "nodes", "test", d.wf, d.nodes[0]!, "--inputs", "{}"], d.build).exitCode).toBe(0);
  });

  test("a run that failed doesn't count as a measurement of a whole run, but its cost still raises the highest", () => {
    const run = (runId: string, status: string, data: number) => [runId, { runId, workflowId: "wf", status, cost: { data, action: 0 }, kind: "full" as const, shape: "s", seenAt: 0, changedAt: 0, line: 0, final: true as const }] as const;
    expect(runsThatFit({ runs: new Map([run("a", "failed", 30)]), unlisted: [] }, "s", 500)).toEqual({ fit: 1, highest: null, completed: 0 });
    expect(runsThatFit({ runs: new Map([run("a", "failed", 30), run("b", "completed", 10)]), unlisted: [] }, "s", 90)).toEqual({ fit: 3, highest: 30, completed: 1 });
    // What a run costs on average goes by the completed ones; the costliest is any of them, and says when it didn't finish.
    const of = (...runs: ReturnType<typeof run>[]) => { const m = measuredRuns({ runs: new Map(runs) } as unknown as PlayMeter)!; return [m.runs, m.total, m.highest, m.top]; };
    for (const status of ["failed", "waiting", "paused"]) expect(of(run("a", status, 30), run("b", "completed", 10))).toEqual([1, 10, 10, { credits: 30, part: true }]);
    expect(of(run("a", "failed", 5), run("b", "completed", 10), run("c", "completed", 14))).toEqual([2, 12, 14, { credits: 14, part: false }]);
    // A free run is sized as one credit, never as "any number fits".
    expect(runsThatFit({ runs: new Map([run("a", "completed", 0)]), unlisted: [] }, "s", 90)).toEqual({ fit: 10, highest: 0, completed: 1 });
  });

  test("a single-node test isn't a measurement of a whole run", () => {
    const d = draft();
    expect(clayx(["workflows", "nodes", "test", d.wf, d.nodes[1]!, "--inputs", "{}"], d.verify).exitCode).toBe(0);
    expect(errorOf(d.run(2)).details.runsThatFit).toBe(1);
  });
});

describe("a first row that says little", () => {
  test("a first row that took a cheap branch never opens a call of hundreds: 10 rows for each finished run", () => {
    const d = draft();
    setRunCosts(t.f.root, [{ data: 1, action: 0 }]);
    expect(d.run(1).exitCode).toBe(0);
    const o = { factory: t.f, client: loadClient(t.f, "acme"), play: d.play, stage: "verify" as const, mode: "twin" as const };
    const many = clayx(["workflows", "test-data", "run", d.wf, "--rows", Array.from({ length: 200 }, (_, i) => `wfts_${i}`).join(",")], o);
    expect(errorOf(many)).toMatchObject({ code: "budget_would_exceed", details: { runsThatFit: 10, retryable: true } });
    expect(errorOf(many).message).toContain("only 1 run of this draft has finished");
  });
});

describe("a draft edited between runs", () => {
  test("names and positions keep the measurement; a prompt, code or node change needs one row again", () => {
    const d = draft();
    expect(d.run(1).exitCode).toBe(0);
    d.edit(d.nodes[0]!, { name: "Research the account" });
    expect(d.run(2).exitCode).toBe(0);
    d.edit(d.nodes[0]!, { agentPrompt: "Find the domain and the industry" });
    expect(errorOf(d.run(2)).details.runsThatFit).toBe(1);
    expect(d.run(1).exitCode).toBe(0);
    d.edit(d.nodes[1]!, { code: "def handler(c): return {'a': 1}" });
    expect(errorOf(d.run(2)).details.runsThatFit).toBe(1);
    expect(d.run(1).exitCode).toBe(0);
    expect(d.run(2).exitCode).toBe(0);
    const node = json(clayx(["workflows", "nodes", "create", d.wf, "--input", JSON.stringify({ nodeType: "agent", name: "Second", agentName: "Second", agentPrompt: "x", tools: [], incomingEdges: [{ sourceNode: d.nodes[1] }] })], d.build)).nodeId;
    expect(node).toBeString();
    expect(errorOf(d.run(2))).toMatchObject({ code: "budget_would_exceed", details: { runsThatFit: 1, retryable: true } });
    expect(d.run(1).exitCode).toBe(0);
    expect(d.run(2).exitCode).toBe(0);
  });

  test("on a graph that fans out, a prompt or code change needs one row again: it can change how many items a run does", () => {
    const d = draft([{ nodeType: "repeat", name: "Each" }]);
    expect(d.run(1).exitCode).toBe(0);
    expect(d.run(2).exitCode).toBe(0);
    d.edit(d.nodes[1]!, { code: "def handler(c): return {'items': list(range(500))}" });
    expect(errorOf(d.run(2)).details.runsThatFit).toBe(1);
  });

  test("an unreadable graph has no shape, so it is held to one row", () => {
    const graph = { summary: { workflowId: "wf", edges: [] }, nodes: [] };
    expect(costShape(graph, "wf", [{ id: "trg_1" }], { id: "wf" })).toBeString();
    expect(costShape(undefined, "wf", [], {})).toBeNull();
    expect(costShape({ ...graph, summary: { workflowId: "wf_other", edges: [] } }, "wf", [], {})).toBeNull();
    expect(costShape(graph, "wf", [undefined], {})).toBeNull();
    expect(costShape(graph, "wf", [], undefined)).toBeNull();
    const d = draft();
    expect(d.run(1).exitCode).toBe(0);
    injectFault(t.f.root, { command: "workflows graph get", kind: "error", exitCode: 5, times: 3 });
    expect(errorOf(d.run(2)).details.runsThatFit).toBe(1);
    injectFault(t.f.root, { command: "workflows graph get", kind: "error", exitCode: 5, times: 3 });
    expect(d.run(1).exitCode).toBe(0);
  });
});

describe("reading what was spent", () => {
  test("a failed read is retried inside the guard; only when it keeps failing is the call refused, as retryable", () => {
    const d = draft();
    injectFault(t.f.root, { command: "workflows runs list", kind: "error", exitCode: 4, code: "rate_limited", times: 2 });
    expect(d.run(1).exitCode).toBe(0);
    injectFault(t.f.root, { command: "workflows runs list", kind: "error", exitCode: 5, times: 3 });
    const refused = d.run(1);
    expect(refused.exitCode).toBe(EXIT_BUDGET);
    expect(errorOf(refused)).toMatchObject({ code: "budget_unverifiable", details: { retryable: true } });
    expect(d.runs()).toHaveLength(1);
    expect(d.run(1).exitCode).toBe(0);
  });

  for (const [what, cost] of [
    ["missing", '"dataCreditsUsed":3'],
    ["negative", '"dataCreditsUsed":-400,"actionCreditsUsed":0'],
    ["not a number", '"dataCreditsUsed":"0","actionCreditsUsed":0'],
    ["null", '"dataCreditsUsed":null,"actionCreditsUsed":0'],
  ] as const) {
    test(`a finished run whose cost is ${what} is unknown spend: it counts as an assumed cost, never as zero, and stops nothing`, () => {
      const d = live(`
  "workflows runs")
    if [[ "$3" = list ]]; then echo '{"data":[{"runId":"wfr_1","status":"completed"}]}';
    else echo '{"runId":"wfr_1","workflow":{"id":"wf_mine"},"status":"completed",${cost}}'; fi;;
  "workflows test-data") echo '{"data":[{"row":{"id":"wfts_a"},"run":{"id":"wfr_1"}}]}';;`);
      expect(d.run().exitCode).toBe(0);
      const { runs, unlisted } = readMeter(t.f, d.play, "live");
      expect(runs.get("wfr_1")?.cost).toBeNull();
      const spent = creditsSpent({ runs, unlisted }, loadPlay(t.f, d.play).spend, 500);
      expect([spent.total, spent.assumed, spent.runs.map((x) => x.runId)]).toEqual([50, 50, ["wfr_1"]]);
      t.f.config.maxCreditsPerPlay = 0;
      expect(errorOf(d.run()).code).toBe("budget_exhausted");
    });
  }

  test("a play's spend can't be edited down: a changed state.json stops the call", () => {
    const d = draft();
    expect(d.run(1).exitCode).toBe(0);
    const path = join(playDir(t.f, d.play), "state.json");
    const state = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...state, spend: { ...state.spend, actualCredits: -100 } }));
    expect(() => d.run(1)).toThrow("state.json");
    expect(d.runs()).toHaveLength(1);
  });
});

describe("runs that don't finish", () => {
  test("a run whose metered spend passes the limit is paused, and what it used still counts", () => {
    const d = draft();
    setRunTicks(t.f.root, 1000);
    setRunCosts(t.f.root, [{ data: 600, action: 1 }], true);
    // Clay shows the cost at once here, so the read after the call already finds it over.
    expect(d.run(1).exitCode).toBe(0);
    expect(d.runs().map((r) => r.status)).toEqual(["paused"]);
    expect(readEvents(t.f, d.play).filter((e) => e.type === "note").map((e) => String(e.data.message))).toEqual([expect.stringContaining("metered spend reached 601 of 500 credits")]);
    expect(errorOf(d.run(1))).toMatchObject({ code: "budget_exhausted", details: { retryable: false } });
    expect(d.runs()).toHaveLength(1);
  });

  test("waiting on a run watches its cost: past the limit it is paused before the wait is over", () => {
    const d = draft();
    setRunTicks(t.f.root, 1000);
    setRunCosts(t.f.root, [{ data: 600, action: 1 }], true);
    t.f.config.maxCreditsPerPlay = 10_000;
    const id: string = json(d.run(1)).data[0].run.id;
    t.f.config.maxCreditsPerPlay = 500;
    const waited = clayx(["workflows", "runs", "get", id, "--wait", "300"], d.verify);
    expect([waited.exitCode, json(waited).status]).toEqual([0, "paused"]);
  });

  test("a fan-out still going counts what its map node says it used, and is paused past the limit", () => {
    const run = (status: string, total: number, used: number) =>
      `{"runId":"wfr_a","workspace":{"id":"ws_demo"},"workflow":{"id":"wf_mine"},"status":"${status}","dataCreditsUsed":${total},"actionCreditsUsed":0,"nodes":[{"nodeId":"wfn_map","mapReduce":{"creditsUsed":${used}}}]}`;
    const at = (body: string) => live(`      "workflows test-data") echo '{"data":[{"row":{"id":"wfts_a"},"run":{"id":"wfr_a"}}]}';;
      "workflows runs") case "$3" in list) echo '{"data":[]}';; pause) echo '{"success":true}';; *) echo '${body}';; esac;;\n`);
    const going = at(run("running", 0, 600));
    expect(going.run().exitCode).toBe(0);
    expect(clayx(["workflows", "runs", "get", "wfr_a"], going.o).exitCode).toBe(0);
    expect(going.calls()).toContain("workflows runs pause wf_mine wfr_a");
    expect(readMeter(t.f, going.play, "live").runs.get("wfr_a")?.cost).toEqual({ data: 600, action: 0 });
    t.cleanup();
    // Once it has finished, Clay's total is the cost, whatever the node said.
    const done = at(run("completed", 12, 600));
    clayx(["workflows", "runs", "get", "wfr_a"], done.o);
    expect(readMeter(t.f, done.play, "live").runs.get("wfr_a")?.cost).toEqual({ data: 12, action: 0 });
    expect(done.calls()).not.toContain("runs pause");
  });

  test("Clay showing no cost until a run ends: the play goes over by that one run, and nothing starts after it", () => {
    const d = draft();
    setRunTicks(t.f.root, 5);
    setRunCosts(t.f.root, [{ data: 600, action: 1 }]);
    const id: string = json(d.run(1)).data[0].run.id;
    expect(json(clayx(["workflows", "runs", "get", id, "--wait", "60"], d.verify)).status).toBe("completed");
    expect(d.spent()).toBe(601);
    expect(errorOf(d.run(1)).code).toBe("budget_exhausted");
    expect(d.runs()).toHaveLength(1);
  });

  test("a pause Clay refuses doesn't open the limit", () => {
    const d = draft();
    setRunTicks(t.f.root, 1000);
    setRunCosts(t.f.root, [{ data: 600, action: 1 }], true);
    injectFault(t.f.root, { command: "workflows runs pause", kind: "error", times: 100 });
    expect(d.run(1).exitCode).toBe(0);
    expect(d.runs().map((r) => r.status)).toEqual(["completed"]); // recorded outcome; still unfinished at this clock
    expect(errorOf(d.run(1)).code).toBe("budget_exhausted");
  });

  test("a person's test run waits for the same things", () => {
    const d = draft();
    setRunTicks(t.f.root, 1000);
    expect(d.run(1).exitCode).toBe(0);
    const r = manageTestData(t.f, d.play, { operation: "run", rows: d.rows[1]!, confirmed: false });
    expect(errorOf(r).code).toBe("budget_unverifiable");
    expect(d.runs()).toHaveLength(1);
  });
});

const CALL = join(import.meta.dir, "..", "src", "clay", "clayx.ts");
/** One spend call in its own process, as an agent's `gw clay` is. */
const spawnCall = (d: { play: { id: string } }, mode: "twin" | "live", wf: string, row: string) =>
  Bun.spawn(["bun", "-e", `
    import { clayx } from ${JSON.stringify(CALL)};
    import { loadClient, loadFactory } from ${JSON.stringify(join(import.meta.dir, "..", "src", "core", "factory.ts"))};
    const factory = loadFactory(${JSON.stringify(t.f.root)});
    const r = clayx(["workflows", "test-data", "run", ${JSON.stringify(wf)}, "--rows", ${JSON.stringify(row)}], { factory, client: loadClient(factory, "acme"), play: { client: "acme", id: ${JSON.stringify(d.play.id)} }, stage: "verify", mode: ${JSON.stringify(mode)} });
    process.stderr.write(r.stderr);
    process.exit(r.exitCode);
  `], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" });

describe("concurrent and killed calls", () => {
  test("of several test calls sent at once, one starts and the rest are refused as retryable", async () => {
    const d = draft();
    injectFault(t.f.root, { command: "workflows test-data run", kind: "delay", delayMs: 1500 });
    setRunTicks(t.f.root, 1000);
    const procs = d.rows.slice(0, 3).map((row) => spawnCall(d, "twin", d.wf, row));
    const codes = await Promise.all(procs.map((p) => p.exited));
    expect(codes.sort()).toEqual([0, EXIT_BUDGET, EXIT_BUDGET]);
    expect(d.runs()).toHaveLength(1);
  });

  test("a call killed before Clay answered holds the next one until its runs must be listed; the run found by then is counted", async () => {
    const d = live(`
  "workflows test-data") touch "$(dirname "$0")/sent"; sleep 20;;
  "workflows runs")
    if [[ "$3" = list ]]; then
      if [[ -f "$(dirname "$0")/listed" ]]; then echo '{"data":[{"runId":"wfr_k","status":"completed"}]}'; else echo '{"data":[]}'; fi
    else echo '{"runId":"wfr_k","workflow":{"id":"wf_mine"},"status":"completed","dataCreditsUsed":40,"actionCreditsUsed":2}'; fi;;
  "workflows graph") echo '{"summary":{"workflowId":"wf_mine","triggers":[],"edges":[]},"nodes":[{"id":"nd_1","name":"Score","nodeType":"code"}]}';;`);
    const sent = join(t.f.root, "sent");
    const p = spawnCall(d, "live", "wf_mine", "wfts_a");
    for (let i = 0; i < 100 && !existsSync(sent); i++) await Bun.sleep(100);
    expect(existsSync(sent)).toBe(true);
    p.kill("SIGKILL");
    await p.exited;

    // Clay doesn't list the run yet: its cost is unknown, so nothing starts, and the refusal says when to come back.
    const held = d.run();
    expect(errorOf(held)).toMatchObject({ code: "budget_unverifiable", details: { retryable: true } });
    expect(errorOf(held).details.retryAfterSeconds).toBeGreaterThan(0);

    // Clay lists it: it is billed to the play, and sizes nothing, because it could be anyone's run.
    writeFileSync(join(t.f.root, "listed"), "");
    const many = d.run(Array.from({ length: 12 }, (_, i) => `wfts_${i}`).join(","));
    expect(metered(t.f, d.play, "live")).toMatchObject({ credits: 42, runs: ["wfr_k"] });
    // The one listed may be a person's, so the wait goes on to its end: the killed call's own could still appear.
    expect(errorOf(many)).toMatchObject({ code: "budget_unverifiable", details: { retryable: true } });
    const path = ledgerPath(t.f, "acme");
    const earlier = (_: string, key: string, ts: string) => `"${key}":"${new Date(Date.parse(ts) - 200_000).toISOString()}"`;
    writeFileSync(path, readFileSync(path, "utf8").replaceAll(/"(ts|deadline)":"([^"]+)"/g, earlier));
    savePlay(t.f, { ...loadPlay(t.f, d.play), createdAt: new Date(Date.now() - 300_000).toISOString() });
    expect(errorOf(d.run("wfts_0,wfts_1"))).toMatchObject({ code: "budget_would_exceed", details: { runsThatFit: 1 } });
    expect(d.calls().match(/test-data run/g)).toHaveLength(1);
  });

  test("a call that started nothing stops holding the next one after a minute", () => {
    const d = live(`
  "workflows test-data") echo '{"error":{"code":"server_error","message":"boom"}}' >&2; exit 1;;
  "workflows runs") echo '{"data":[]}';;`);
    expect(d.run().exitCode).toBe(1);
    expect(errorOf(d.run()).message).toContain("ended without naming its runs");
    const path = ledgerPath(t.f, "acme");
    const old = new Date(Date.now() - UNLISTED_RUN_MS - 1000).toISOString();
    writeFileSync(path, readFileSync(path, "utf8").replaceAll(/"ts":"[^"]+"/g, `"ts":"${old}"`));
    rmSync(spentRecordPath(t.f, d.play)); // it holds the call at the time it really ran
    expect(d.run().exitCode).toBe(1);
    expect(d.calls().match(/test-data run/g)).toHaveLength(2);
  });

  test("a call Clay refused or held for approval holds nothing up", () => {
    const d = draft();
    injectFault(t.f.root, { command: "workflows test-data run", kind: "error", exitCode: 4, code: "rate_limited" });
    expect(d.run(1).exitCode).toBe(4);
    injectFault(t.f.root, { command: "workflows test-data run", kind: "approval_required" });
    expect(errorOf(d.run(1)).code).toBe("approval_required");
    expect(d.run(1).exitCode).toBe(0);
    expect(readMeter(t.f, d.play, "twin").unlisted).toEqual([]);
  });

  test("runs measured on the twin are never a live play's measurements", () => {
    const d = draft();
    expect(d.run(1).exitCode).toBe(0);
    expect([readMeter(t.f, d.play, "twin").runs.size, readMeter(t.f, d.play, "live").runs.size]).toEqual([1, 0]);
  });
});
