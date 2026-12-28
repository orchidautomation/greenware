import { afterEach, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { clientDir, loadClient } from "../src/core/factory.ts";
import { writeJson } from "../src/core/fsutil.ts";
import { gateReplan } from "../src/core/gate-replan.ts";
import { decideGate } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, playDir, readEvents, savePlay } from "../src/core/play.ts";
import { runSearch, validateSearchContract } from "../src/core/searches.ts";
import { validateStage } from "../src/core/validate.ts";
import { goesOnByItself } from "../src/core/wait-out.ts";
import { ScriptedRunner, SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { fakeClayBin, type TempFactory, tempFactory, wsFacts, callRecord } from "./helpers.ts";

const oldBin = process.env.GW_CLAY_BIN;
let t: TempFactory;
let ref: PlayRef;
let dir: string;
const fresh = () => {
  t = tempFactory();
  ref = createPlay(t.f, "acme", "Find financial services companies", { id: "search-01" });
  dir = playDir(t.f, ref);
};
beforeEach(fresh);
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

test("the run stops at the approved cap, and a finished run is never paged again", async () => {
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
  // Stopped before its last files: they are written from what was saved.
  for (const files of [["ops.md"], ["published.json", "ops.md"], ["published.json", "ops.md", "deliverables/results.csv"]]) {
    for (const file of files) rmSync(join(dir, file));
    expect(runSearch(t.f, ref)).toBeNull();
    for (const file of files) expect(existsSync(join(dir, file))).toBe(true);
  }
  expect(JSON.parse(readFileSync(join(dir, "published.json"), "utf8"))).toMatchObject({ count: 2, stoppedBecause: "max_results" });
  expect(pages()).toHaveLength(2);
});

test("a placeholder in the search is refused by Spec and at Gate A, which say what it is, and nothing is searched", async () => {
  await toGate();
  const search = JSON.parse(readFileSync(join(dir, "search.json"), "utf8")) as { query: string };
  writeJson(join(dir, "search.json"), { ...search, query: `${search.query} and name != "[hidden-by-greenware: 1 opt-out value, 3f9c0d1e2a4b5c6d]"` });
  const said = 'search.json holds "[hidden-by-greenware: …]", which stands where Greenware left a value out of a file and is no value itself';
  expect(validateStage("spec", dir, t.f.config, "acme/search-01", "one_off_search").join("\n")).toContain(said);
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(said);
  expect(gateReplan(t.f, loadPlay(t.f, ref))).toMatchObject({ gate: "A", to: "spec", command: "gw reject acme/search-01 --gate A --comment 'write each value itself where a placeholder stands now'" });
  expect(pages()).toEqual([]);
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

test("a create whose outcome is unknown used nothing: gw retry starts the search again, without another approval", async () => {
  liveSearch(`if [[ ! -f ${t.f.root}/lost ]]; then touch ${t.f.root}/lost; echo 'connection lost' >&2; exit 5; fi; ${handle}`, oneRecord);
  await toGate();
  const first = await approvedAfterGate();
  expect(first.status).toBe("blocked");
  expect(first.statusMessage).toContain("No page was asked for, so nothing was used");
  expect(nextStep(t.f, first)).toMatchObject({ action: "retry", command: "gw retry acme/search-01" });
  resetForRetry(t.f, ref);
  expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "publish", status: "done" });
  expect(creates()).toBe(2);
  expect(pages()).toHaveLength(1);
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

/** Pages of a live search that knows its place, as Clay's iterator does: `answers[n]` is a bash snippet run instead of the nth request's answer (from 1). */
function iterator(total: number, answers: Record<number, string> = {}) {
  const [count, at] = [join(t.f.root, "requests"), join(t.f.root, "iterator")];
  return `n=$(( $(cat ${count} 2>/dev/null || echo 0) + 1 )); echo $n > ${count}
      page() { p=$(cat ${at} 2>/dev/null || echo 0); to=$(( p + $1 )); [[ $to -gt ${total} ]] && to=${total}; echo $to > ${at}
        rows=""; for (( i = p + 1; i <= to; i++ )); do rows="$rows{\\"clay_company_id\\":$i},"; done
        more=true; [[ $to -ge ${total} ]] && more=false; echo "{\\"data\\":[\${rows%,}],\\"hasMore\\":$more,\\"sourceType\\":\\"companies\\"}"; }
      case $n in ${Object.entries(answers).map(([n, does]) => `${n}) ${does};;`).join(" ")} *) page $6;; esac`;
}
const results = () => JSON.parse(readFileSync(join(dir, "deliverables", "results.json"), "utf8")) as { count: number; stoppedBecause: string; mayBeMissing?: number; records: { clay_company_id: number }[] };
const ids = () => results().records.map((r) => r.clay_company_id);
const asked = () => pages().map((e) => Number(e.args.at(-1)));

/** The approved search, wanting up to `max` records. */
async function approvedFor(max: number) {
  const p = await advance(t.f, ref, { runner: runner(), maxSteps: 1 });
  expect(p.stage).toBe("spec");
  const spec = runner();
  const run = spec.runStage.bind(spec);
  spec.runStage = async (ctx) => {
    const done = await run(ctx);
    const path = join(dir, "search.json");
    writeJson(path, { ...JSON.parse(readFileSync(path, "utf8")), maxResults: max });
    return done;
  };
  expect(await advance(t.f, ref, { runner: spec })).toMatchObject({ stage: "gate_a", status: "gate" });
  return approvedAfterGate();
}
const retry = () => {
  resetForRetry(t.f, ref);
  return advance(t.f, ref, { runner: runner() });
};

test("a later page Clay refuses is not used: the play waits, then goes on from there with nothing missing", async () => {
  liveSearch(handle, iterator(700, { 3: refuse("rate_limited", 4) }));
  const first = await approvedFor(1000);
  expect(first).toMatchObject({ status: "ready", wait: { kind: "rate_limit", source: "clay" } });
  expect(results()).toMatchObject({ count: 501, stoppedBecause: "unfinished" });
  expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "publish", status: "done" });
  expect(ids()).toEqual(Array.from({ length: 700 }, (_, i) => i + 1));
  expect(results().mayBeMissing).toBeUndefined();
  expect(creates()).toBe(1);
}, 20_000);

test("a page that got no answer is never asked for again: what came before is kept, and gw retry goes on after it and says what may be missing", async () => {
  liveSearch(handle, iterator(1200, { 2: "page $6 >/dev/null; echo 'connection lost' >&2; exit 5" }));
  const first = await approvedFor(1000);
  expect(first.status).toBe("blocked");
  expect(first.wait).toBeUndefined();
  expect(goesOnByItself(t.f, first)).toBe(false);
  expect(first.statusMessage).toContain("1 record is saved in deliverables/results.json and results.csv. The search used 1 of the workspace's results quota, and up to 500 more");
  expect(nextStep(t.f, first)).toMatchObject({ action: "retry", command: "gw retry acme/search-01", needsHuman: true });
  expect(ids()).toEqual([1]);
  expect(await retry()).toMatchObject({ stage: "publish", status: "done" });
  // 1 + 500 lost + 1 + 498: never past the 1000 approved.
  expect(asked()).toEqual([1, 500, 1, 498]);
  expect(ids()).toEqual([1, ...Array.from({ length: 499 }, (_, i) => i + 502)]);
  expect(results()).toMatchObject({ stoppedBecause: "max_results", mayBeMissing: 500 });
  expect(readFileSync(join(dir, "ops.md"), "utf8")).toContain("Up to 500 records may be missing");
  expect(creates()).toBe(1);
}, 20_000);

test("a lost page that may have used up what was approved ends the search: what was kept, what it cost, and the command for a new play", async () => {
  liveSearch(handle, iterator(700, { 2: `echo '{"oops":1}'` }));
  const first = await approvedFor(25);
  expect(first.status).toBe("blocked");
  const n = nextStep(t.f, first);
  expect(n).toMatchObject({ action: "new_play", command: 'gw idea acme "Find financial services companies"', needsHuman: true });
  expect(n.reason).toContain("1 record is saved");
  expect(n.reason).toContain("used 1 of the workspace's results quota, and up to 24 more");
  expect((await retry()).statusMessage).toBe(first.statusMessage!);
  expect(asked()).toEqual([1, 24]);
  expect(ids()).toEqual([1]);
});

test("a search Clay no longer has starts again only if no page was used", async () => {
  liveSearch(handle, iterator(700, { 1: refuse("not_found", 6), 3: refuse("not_found", 6) }));
  expect((await approvedFor(1000)).statusMessage).toContain("No page was used; gw retry starts it again");
  const second = await retry();
  expect(creates()).toBe(2);
  expect(nextStep(t.f, second)).toMatchObject({ action: "new_play" });
  expect(second.statusMessage).toContain("Clay no longer has it. 1 record is saved");
  await retry();
  expect(creates()).toBe(2);
  expect(asked()).toHaveLength(3);
});

/** The play as a gw killed in the middle of the search leaves it, with its journal and saved pages changed by `cut`. */
async function killedAfterFirstPage(cut: (journal: Record<string, unknown>, ledger: string) => Record<string, unknown> | string) {
  liveSearch(handle, iterator(700, { 2: "echo lost >&2; exit 5" }));
  await approvedFor(1000);
  const path = join(clientDir(t.f, "acme"), "ledger.jsonl");
  const now = JSON.parse(readFileSync(journal(), "utf8")) as Record<string, unknown>;
  const next = cut({ ...now, lost: 0 }, path);
  writeFileSync(journal(), typeof next === "string" ? next : JSON.stringify(next));
}

test("killed before a page was sent: nothing is lost", async () => {
  await killedAfterFirstPage((j) => ({ ...j, asking: 500, askedAfter: 2 }));
  expect(await retry()).toMatchObject({ status: "done" });
  expect(ids()).toHaveLength(700);
  expect(results().mayBeMissing).toBeUndefined();
}, 20_000);

test("killed while a page was on its way: it counts as used, and the search goes on after it", async () => {
  await killedAfterFirstPage((j) => ({ ...j, asking: 500, askedAfter: 1 }));
  expect(await retry()).toMatchObject({ status: "done" });
  expect(results()).toMatchObject({ mayBeMissing: 500 });
}, 20_000);

test("killed after a page was saved and before that was noted: the page counts once", async () => {
  await killedAfterFirstPage((j) => ({ ...j, paged: 0, asking: 1, askedAfter: 0 }));
  expect(await retry()).toMatchObject({ status: "done" });
  expect(ids()).toHaveLength(700);
  expect(results().mayBeMissing).toBeUndefined();
}, 20_000);

test("results.json changed or gone since: what the search used stays used, and a file that can't be read is named", async () => {
  await killedAfterFirstPage((j) => ({ ...j, paged: 999 }));
  writeFileSync(join(dir, "deliverables", "results.json"), "{");
  const bad = await retry();
  expect(bad.statusMessage).toMatch(/results\.json is not valid JSON.*the records in it aren't paged again\. A person has to look at that file first/);
  expect(nextStep(t.f, bad)).toMatchObject({ action: "retry", command: "gw retry acme/search-01", needsHuman: true });
  expect(nextStep(t.f, bad).reason).toMatch(/results\.json is not valid JSON.*A person has to look at that file first.*After those steps gw retry goes on/);
  rmSync(join(dir, "deliverables", "results.json"));
  expect(await retry()).toMatchObject({ status: "done" });
  expect(asked()).toEqual([1, 500, 1]);
  // What was paid for and is no longer there is said wherever the results are.
  expect(results()).toMatchObject({ count: 1, paidNotHere: 999 });
  expect(JSON.parse(readFileSync(join(dir, "published.json"), "utf8"))).toMatchObject({ paidNotHere: 999 });
  expect(readFileSync(join(dir, "ops.md"), "utf8")).toContain("999 records were paid for from the quota and aren't in these results");
});

test("an empty record of the search, as a full disk leaves it, stands for nothing asked: gw retry runs the search", async () => {
  await toGate();
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  mkdirSync(dirname(journal()), { recursive: true });
  writeFileSync(journal(), "");
  expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "publish", status: "done" });
});

test("a record of the search that says nothing never pays for the same records again: it stops, says what was paid for, and leaves the results alone", async () => {
  await killedAfterFirstPage((j) => j);
  const before = readFileSync(join(dir, "deliverables", "results.json"), "utf8");
  for (const [left, why] of [["", "is empty"], ["{", "can't be read"], [null, "is missing"], ['{"review":"x"}', "doesn't say which search it is of"]] as const) {
    if (left === null) rmSync(journal());
    else writeFileSync(journal(), left);
    const p = await retry();
    expect(p.status).toBe("blocked");
    expect(p.statusMessage).toContain(`gw's own record of how far it got (.greenware/search-runs/acme/search-01.json) ${why}. 1 record is saved in deliverables/results.json, and gw's ledger has 2 pages of it, for up to 501 records already paid for`);
    const n = nextStep(t.f, p);
    expect(n).toMatchObject({ action: "new_play", command: 'gw idea acme "Find financial services companies"', needsHuman: true });
    expect(n.reason).toContain("up to 501 records already paid for");
    expect(n.reason).toContain("start a new play");
    expect(readFileSync(join(dir, "deliverables", "results.json"), "utf8")).toBe(before);
  }
  // Either of the two is enough: the ledger alone, then the results alone.
  rmSync(join(dir, "deliverables", "results.json"));
  expect((await retry()).statusMessage).toContain("No results are saved, and gw's ledger has 2 pages of it");
  writeFileSync(join(dir, "deliverables", "results.json"), before);
  const lines = join(clientDir(t.f, "acme"), "ledger.jsonl");
  writeFileSync(lines, readFileSync(lines, "utf8").split("\n").filter((l) => !l.includes('"query-mode","run"')).join("\n"));
  rmSync(join(t.f.root, ".greenware", "spent"), { recursive: true, force: true });
  expect((await retry()).statusMessage).toContain("1 record is saved in deliverables/results.json, and ");
  expect(creates()).toBe(1);
  expect(asked().length).toBeLessThanOrEqual(2);
}, 30_000);

/** The play as a gw killed right after the search's last page leaves it, with its record of the search lost as well. */
async function finishedThenLost(left: string | null) {
  liveSearch(handle, iterator(501, {}));
  expect(await approvedFor(1000)).toMatchObject({ status: "done" });
  for (const file of ["published.json", "ops.md"]) rmSync(join(dir, file));
  if (left === null) rmSync(journal());
  else writeFileSync(journal(), left);
  savePlay(t.f, { ...loadPlay(t.f, ref), status: "blocked", statusMessage: "stopped" });
}

test("the record of the search lost after its last page: all of it is saved, so gw finishes the play and asks Clay for nothing", async () => {
  for (const left of ["", null, '{"review":"x"}']) {
    await finishedThenLost(left);
    const saved = results();
    expect(await retry()).toMatchObject({ stage: "publish", status: "done" });
    expect(asked()).toEqual([1, 500]);
    expect(creates()).toBe(1);
    expect(results()).toMatchObject({ records: saved.records, count: 501, stoppedBecause: "no_more_results" });
    expect(JSON.parse(readFileSync(join(dir, "published.json"), "utf8"))).toMatchObject({ count: 501, searchId: "search_live1" });
    t.cleanup();
    fresh();
  }
}, 60_000);

test("results that say they are complete but aren't of this approved search never finish the play", async () => {
  await finishedThenLost("");
  const file = join(dir, "deliverables", "results.json");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  for (const other of [{ query: "select * from companies" }, { maxResults: 7 }, { searchId: "search_other" }, { stoppedBecause: "unfinished" }]) {
    writeFileSync(file, JSON.stringify({ ...saved, ...other }));
    const p = await retry();
    expect(p).toMatchObject({ status: "blocked" });
    expect(p.statusMessage).toContain("501 records are saved in deliverables/results.json");
  }
  // Records taken out by hand: the play never finishes with fewer than were paid for without a word about the rest.
  writeFileSync(file, JSON.stringify({ ...saved, records: saved.records.slice(0, 400) }));
  const p = await retry();
  expect(p).toMatchObject({ status: "blocked" });
  expect(p.statusMessage).toContain("400 records are saved in deliverables/results.json, and gw's ledger has 2 pages of it, for up to 501 records already paid for");
  expect(existsSync(join(dir, "published.json"))).toBe(false);
  expect(asked()).toEqual([1, 500]);
}, 60_000);

test("results of another search keep a file of their own when this one saves its first page", async () => {
  liveSearch(handle, `if [[ ! -f ${t.f.root}/slow ]]; then touch ${t.f.root}/slow; ${refuse("rate_limited", 4)}; fi; ${oneRecord}`);
  await toGate();
  await approvedAfterGate();
  const old = JSON.stringify({ searchId: "search_old", stoppedBecause: "error", periodQuota: null, records: [{ clay_company_id: 7 }] });
  mkdirSync(join(dir, "deliverables"), { recursive: true });
  writeFileSync(join(dir, "deliverables", "results.json"), old);
  writeFileSync(join(dir, "deliverables", "results.csv"), "clay_company_id\n7\n");
  expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "publish", status: "done" });
  expect(results()).toMatchObject({ searchId: "search_live1", earlierResults: "deliverables/results-earlier-1.json" });
  expect(readFileSync(join(dir, "deliverables", "results-earlier-1.json"), "utf8")).toBe(old);
  expect(readFileSync(join(dir, "deliverables", "results-earlier-1.csv"), "utf8")).toContain("7");
});

test("a page that Clay refused was not paid for, so a lost record of the search costs nothing: gw retry starts it", async () => {
  liveSearch(handle, `if [[ ! -f ${t.f.root}/slow ]]; then touch ${t.f.root}/slow; ${refuse("rate_limited", 4)}; fi; ${oneRecord}`);
  await toGate();
  await approvedAfterGate();
  writeFileSync(journal(), "");
  expect(await advance(t.f, ref, { runner: runner() })).toMatchObject({ stage: "publish", status: "done" });
  expect(creates()).toBe(2);
});

test("a search an older gw left half-way is not paged again, and its next step is a new play", async () => {
  await killedAfterFirstPage((j) => ({ review: j.review, approvedAt: j.approvedAt, searchId: j.searchId }));
  const p = await retry();
  expect(p.statusMessage).toContain("How much of the workspace's results quota it used isn't known");
  expect(nextStep(t.f, p)).toMatchObject({ action: "new_play" });
  expect(asked()).toEqual([1, 500]);
});
