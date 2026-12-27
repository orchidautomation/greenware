import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { clientDir, loadClient } from "../src/core/factory.ts";
import { writeJson } from "../src/core/fsutil.ts";
import { decideGate, reopenGate } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, playDir, readEvents, savePlay } from "../src/core/play.ts";
import { runSearch, validateSearchContract } from "../src/core/searches.ts";
import { goesOnByItself } from "../src/core/wait-out.ts";
import { ScriptedRunner, SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { fakeClayBin, type TempFactory, tempFactory, wsFacts, callRecord } from "./helpers.ts";

const oldBin = process.env.GW_CLAY_BIN;
let t: TempFactory;
let ref: PlayRef;
let dir: string;
beforeEach(() => {
  t = tempFactory();
  ref = createPlay(t.f, "acme", "Find financial services companies", { id: "search-01" });
  dir = playDir(t.f, ref);
});
afterEach(() => {
  if (oldBin === undefined) delete process.env.GW_CLAY_BIN; else process.env.GW_CLAY_BIN = oldBin;
  t.cleanup();
});

const runner = () => new ScriptedRunner("search");
const ledger = () => readFileSync(join(t.f.root, "clients/acme/ledger.jsonl"), "utf8").trim().split("\n").filter(callRecord).map((l) => JSON.parse(l) as { stage: string; args: string[]; exitCode: number });
const pages = () => ledger().filter((e) => e.args.slice(0, 3).join(" ") === "searches query-mode run");

async function toGate() {
  const p = await advance(t.f, ref, { runner: runner() });
  expect(p).toMatchObject({ stage: "gate_a", status: "gate", deliverable: "one_off_search" });
}

test("the run stops at the approved cap, and a finished or interrupted run is never paged again", async () => {
  await toGate();
  const text = readFileSync(join(dir, "search.json"), "utf8");
  writeJson(join(dir, "search.json"), { ...JSON.parse(text), maxResults: 2 });
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/signed search size does not match/);
  writeFileSync(join(dir, "search.json"), text);
  t.f.config.maxSearchResultsPerPlay = 2;
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "publish", status: "done" });
  const results = JSON.parse(readFileSync(join(dir, "deliverables", "results.json"), "utf8"));
  expect(results).toMatchObject({ count: 2, maxResults: 2, stoppedBecause: "max_results" });
  expect(pages().map((e) => e.args.at(-1))).toEqual(["1", "1"]);

  savePlay(t.f, { ...loadPlay(t.f, ref), status: "running" });
  expect(runSearch(t.f, ref)).toBeNull();
  rmSync(join(dir, "published.json"));
  expect(runSearch(t.f, ref)).toContain("already started without finishing");
  expect(pages()).toHaveLength(2);
});

test("the factory cap and the query's entity type are enforced on the contract", () => {
  cpSync(join(SCRIPTED_DIR, "search", "spec"), dir, { recursive: true });
  expect(validateSearchContract(dir, t.f.config)).toEqual([]);
  const contract = JSON.parse(readFileSync(join(dir, "search.json"), "utf8"));
  for (const edit of [{ maxResults: 5000 }, { maxResults: 0 }, { entityType: "people" }, { query: "count from companies" }, { extra: true }]) {
    writeJson(join(dir, "search.json"), { ...contract, ...edit });
    expect(validateSearchContract(dir, t.f.config).join(" ")).toContain("search.json");
  }
});

test("stage agents can size a search but never page one; only the engine's own handle is paged", async () => {
  await toGate();
  const client = loadClient(t.f, ref.client);
  const page = ["searches", "query-mode", "run", "search_twin1", "--limit", "5"];
  savePlay(t.f, { ...loadPlay(t.f, ref), stage: "spec", status: "running" });
  expect(clayx(page, { factory: t.f, client, stage: "spec", play: ref, mode: "twin" }).exitCode).toBe(77);
  expect(clayx(["searches", "query-mode", "create", "--query", "select from companies"], { factory: t.f, client, stage: "spec", play: ref, mode: "twin" }).exitCode).toBe(0);
  savePlay(t.f, { ...loadPlay(t.f, ref), stage: "gate_a", status: "gate" });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  savePlay(t.f, { ...loadPlay(t.f, ref), status: "running" });
  const publish = { factory: t.f, client, stage: "publish" as const, play: ref, mode: "twin" as const };
  expect(clayx(page, publish).stderr).toContain("search_run_denied");
  expect(clayx(page, { ...publish, engineSearchId: "search_other" }).stderr).toContain("search_run_denied");
  expect(clayx([...page.slice(0, 5), "501"], { ...publish, engineSearchId: "search_twin1" }).stderr).toContain("search_run_denied");
  expect(clayx(page, { factory: t.f, client, stage: "verify", play: ref, mode: "twin", engineSearchId: "search_twin1" }).exitCode).toBe(77);
  expect(pages().filter((e) => e.exitCode === 0)).toHaveLength(0);
});

test("an unknown preview is shown as unknown, and the run stops before the results quota drops under 15%", async () => {
  t.f.config.clay = "live";
  // Facts already collected: this test checks the play's own Clay calls, not the engine's workspace read.
  writeFileSync(join(clientDir(t.f, "acme"), "workspace.json"), JSON.stringify(wsFacts()));
  const record = (id: number) => `{"clay_company_id":${id},"name":"=Co ${id}"}`;
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
    "searches preview") echo '{"error":{"code":"auth_forbidden","message":"no preview scope"}}' >&2; exit 3;;
    "searches query-mode")
      if [[ "$3" == create ]]; then echo '{"searchId":"search_live1","sourceType":"companies"}'
      else echo '{"data":[${record(1)},${record(2)}],"hasMore":true,"sourceType":"companies","periodQuota":{"limit":100,"used":84,"remaining":16,"resetsAt":"2026-12-01T00:00:00Z"}}'; fi;;`);
  const p = await advance(t.f, ref, { runner: runner() });
  expect(p.statusMessage).toContain("size unknown (auth_forbidden");
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "publish", status: "done" });
  const results = JSON.parse(readFileSync(join(dir, "deliverables", "results.json"), "utf8"));
  expect(results).toMatchObject({ count: 1, stoppedBecause: "quota_guard", periodQuota: { remaining: 16 } });
  // The CSV is for a spreadsheet, so a name in it can't run as a formula there. The JSON keeps what Clay gave.
  expect([results.records[0].name, readFileSync(join(dir, "deliverables", "results.csv"), "utf8")]).toEqual(["=Co 1", "clay_company_id,name\n1,'=Co 1\n"]);
  const calls = readFileSync(join(t.f.root, "clay-calls.txt"), "utf8");
  expect(calls.match(/^searches query-mode run search_live1 --limit 1$/gm)).toHaveLength(1);
  expect(calls).not.toContain("--limit 49");
  expect(calls).not.toContain("--limit 50");
  expect(calls).not.toMatch(/^(audiences|workflows|routines) /m);
  expect(existsSync(join(dir, "published.json"))).toBe(true);
});

test("a workspace already under the quota floor loses one probe record, not the first page (GREE-15 #15)", async () => {
  t.f.config.clay = "live";
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
    "searches preview") echo '{"error":{"code":"auth_forbidden","message":"no preview scope"}}' >&2; exit 3;;
    "searches query-mode")
      if [[ "$3" == create ]]; then echo '{"searchId":"search_live1","sourceType":"companies"}'
      else echo '{"data":[{"clay_company_id":1,"name":"Co 1"}],"hasMore":true,"sourceType":"companies","periodQuota":{"limit":1000,"used":950,"remaining":50,"resetsAt":"2026-12-01T00:00:00Z"}}'; fi;;`);
  await advance(t.f, ref, { runner: runner() });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "publish", status: "done" });
  expect(JSON.parse(readFileSync(join(dir, "deliverables", "results.json"), "utf8"))).toMatchObject({ count: 1, stoppedBecause: "quota_guard" });
  const runs = readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").split("\n").filter((l) => l.startsWith("searches query-mode run"));
  expect(runs).toEqual(["searches query-mode run search_live1 --limit 1"]);
});

/** A live fake: `create` and `page` are bash snippets; the first one to run on each call may check files under the factory root. */
function liveSearch(create: string, page: string) {
  t.f.config.clay = "live";
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
    "searches preview") echo '{"error":{"code":"auth_forbidden","message":"no preview scope"}}' >&2; exit 3;;
    "searches query-mode")
      if [[ "$3" == create ]]; then ${create}
      else ${page}; fi;;`);
}
const handle = `echo '{"searchId":"search_live1","sourceType":"companies"}'`;
const oneRecord = `echo '{"data":[{"clay_company_id":1,"name":"Co 1"}],"hasMore":false,"sourceType":"companies"}'`;
const refuse = (code: string, exit: number) => `echo '{"error":{"code":"${code}","message":"x"}}' >&2; exit ${exit}`;
const journal = () => join(t.f.root, ".greenware", "search-runs", "acme", "search-01.json");
const creates = () => readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").split("\n").filter((l) => l.startsWith("searches query-mode create")).length;

async function approvedAfterGate() {
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  return advance(t.f, ref, { runner: runner() });
}

test("a rate-limited create releases the journal and the play waits; the next try runs the search once (GREE-15 #1, GREE-16 #5)", async () => {
  const flaky = `if [[ ! -f ${t.f.root}/refused ]]; then touch ${t.f.root}/refused; ${refuse("rate_limited", 4)}; fi; ${handle}`;
  liveSearch(flaky, oneRecord);
  await toGate();
  const first = await approvedAfterGate();
  expect(first).toMatchObject({ status: "ready", wait: { kind: "rate_limit", source: "clay" } });
  const logged = readEvents(t.f, ref).map((e) => JSON.stringify(e.data)).join("\n");
  expect(logged).toContain("rate_limited");
  expect(logged).not.toContain("search_sizing_failed");
  expect(existsSync(journal())).toBe(false);
  expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "publish", status: "done" });
  expect(creates()).toBe(2); // the refused one, then the one that ran
  expect(pages()).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(dir, "deliverables", "results.json"), "utf8")).count).toBe(1);
});

test("a create whose outcome is unknown keeps the journal; gw next names reopening Gate A, and a new approval clears it", async () => {
  liveSearch(`if [[ ! -f ${t.f.root}/lost ]]; then touch ${t.f.root}/lost; echo 'connection lost' >&2; exit 5; fi; ${handle}`, oneRecord);
  await toGate();
  const first = await approvedAfterGate();
  expect(first.status).toBe("blocked");
  expect(existsSync(journal())).toBe(true);
  resetForRetry(t.f, ref);
  const again = await advance(t.f, ref, { runner: runner() });
  expect(again.statusMessage).toContain("may have been accepted");
  expect(creates()).toBe(1);
  expect(nextStep(t.f, again)).toMatchObject({ action: "reopen", command: "gw reopen acme/search-01 --gate A --comment \"<what Clay shows>\"", needsHuman: true });
  reopenGate(t.f, ref, { gate: "A", comment: "Checked Clay: no search was started" });
  expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "gate_a", status: "gate" });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "publish", status: "done" });
  expect(creates()).toBe(2);
});

test("a refused first page leaves the handle unspent: the play waits, then pages the same search and creates nothing", async () => {
  liveSearch(handle, `if [[ ! -f ${t.f.root}/slow ]]; then touch ${t.f.root}/slow; ${refuse("rate_limited", 4)}; fi; ${oneRecord}`);
  await toGate();
  const first = await approvedAfterGate();
  expect(first).toMatchObject({ status: "ready", wait: { kind: "rate_limit", source: "clay" } });
  expect(existsSync(join(dir, "deliverables", "results.json"))).toBe(false);
  expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "publish", status: "done" });
  expect(creates()).toBe(1);
  expect(pages()).toHaveLength(2);
});

test("a run that paged and then failed is never repeated, and gw next says so instead of offering a retry", async () => {
  liveSearch(handle, `if [[ ! -f ${t.f.root}/first ]]; then touch ${t.f.root}/first; echo '{"data":[{"clay_company_id":1}],"hasMore":true,"sourceType":"companies"}'; else ${refuse("rate_limited", 4)}; fi`);
  await toGate();
  t.f.config.maxSearchResultsPerPlay = 1000;
  const first = await approvedAfterGate();
  expect(first.status).toBe("blocked");
  expect(first.statusMessage).toContain("partial results are saved");
  expect(first.wait).toBeUndefined(); // waiting can't help: the page it has was paid for, and Clay's iterator only goes forward
  expect(goesOnByItself(t.f, first)).toBe(false);
  resetForRetry(t.f, ref);
  const again = await advance(t.f, ref, { runner: runner() });
  expect(again.statusMessage).toContain("already started without finishing");
  expect(pages()).toHaveLength(2);
  expect(nextStep(t.f, again)).toMatchObject({ action: "none", command: null, needsHuman: true });
});
