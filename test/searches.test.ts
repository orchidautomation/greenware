import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { writeJson } from "../src/core/fsutil.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { runSearch, validateSearchContract } from "../src/core/searches.ts";
import { ScriptedRunner, SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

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
const ledger = () => readFileSync(join(t.f.root, "clients/acme/ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { stage: string; args: string[]; exitCode: number });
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
  expect(pages().map((e) => e.args.at(-1))).toEqual(["2"]);

  savePlay(t.f, { ...loadPlay(t.f, ref), status: "running" });
  expect(runSearch(t.f, ref)).toBeNull();
  rmSync(join(dir, "published.json"));
  expect(runSearch(t.f, ref)).toContain("already started without finishing");
  expect(pages()).toHaveLength(1);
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
  const record = (id: number) => `{"clay_company_id":${id},"name":"Co ${id}"}`;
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
  expect(results).toMatchObject({ count: 2, stoppedBecause: "quota_guard", periodQuota: { remaining: 16 } });
  const calls = readFileSync(join(t.f.root, "clay-calls.txt"), "utf8");
  expect(calls.match(/^searches query-mode run search_live1 --limit 50$/gm)).toHaveLength(1);
  expect(calls).not.toContain("--limit 48");
  expect(calls).not.toMatch(/^(audiences|workflows|routines) /m);
  expect(existsSync(join(dir, "published.json"))).toBe(true);
});
