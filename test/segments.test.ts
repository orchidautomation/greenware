import { afterEach, beforeEach, expect, test } from "bun:test";
import { filterLines } from "../src/core/audience-filter.ts";
import { appendFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ClayUnavailableError, clayx, type ClayCallOptions } from "../src/clay/clayx.ts";
import { addResource, loadResources } from "../src/clay/resources.ts";
import { retirePlay } from "../src/core/actions.ts";
import { recordAnswer } from "../src/core/said-done.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { creditLines } from "../src/core/credits.ts";
import { clientDir, loadClient } from "../src/core/factory.ts";
import { sha256, writeJson } from "../src/core/fsutil.ts";
import { gateReplan } from "../src/core/gate-replan.ts";
import { decideGate } from "../src/core/gates.ts";
import { keyedHash } from "../src/core/integrity.ts";
import { acquireLease, type Lease } from "../src/core/lease.ts";
import { readLedger } from "../src/core/ledger.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { SegmentContract } from "../src/core/schemas.ts";
import { checkSegmentCount, saveSegment, validateSegmentContract } from "../src/core/segments.ts";
import { parseGolden, setStandard } from "../src/core/standards.ts";
import { validateStage } from "../src/core/validate.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { fakeClayBin, type TempFactory, tempFactory, callRecord } from "./helpers.ts";

const oldBin = process.env.GW_CLAY_BIN;
const oldScenario = process.env.GW_SCENARIO;
let t: TempFactory;
let dir: string;
let contract: SegmentContract;
const ref = { client: "acme", id: "approved-companies" };
beforeEach(() => fresh());
function fresh() {
  t = tempFactory();
  process.env.GW_SCENARIO = "segment";
  const play = createPlay(t.f, ref.client, "Save companies from the approved source.", ref);
  savePlay(t.f, {
    ...play, deliverable: "segment", stage: "spec", status: "running",
    attempts: [{ stage: "spec", attempt: 1, startedAt: "2026-10-01", runId: "run-spec-1", runner: "scripted", errors: [] }],
  });
  dir = playDir(t.f, ref);
  cpSync(join(SCRIPTED_DIR, "segment", "spec"), dir, { recursive: true });
  contract = SegmentContract.parse(JSON.parse(readFileSync(join(dir, "segment.json"), "utf8")));
}
afterEach(() => {
  if (oldScenario === undefined) delete process.env.GW_SCENARIO; else process.env.GW_SCENARIO = oldScenario;
  if (oldBin === undefined) delete process.env.GW_CLAY_BIN; else process.env.GW_CLAY_BIN = oldBin;
  t.cleanup();
});

function gate() {
  savePlay(t.f, { ...loadPlay(t.f, ref), stage: "gate_a", status: "gate" });
}

function fake(cases: string) {
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, cases);
  t.f.config.clay = "live";
}

/** Fake `audiences records` replies: every count (DSL, AST and the sampled-ID DSL check) is n, and a sample returns ids. */
function records(n: number, ids = "101,102,103") {
  return `"audiences records") if [[ "$3" == search-count ]]; then echo '{"count":${n}}'; elif [[ "$3" == search-ids ]]; then echo '{"data":[${ids}]}'; else exit 2; fi;;`;
}

function creates() {
  const log = join(clientDir(t.f, ref.client), "ledger.jsonl");
  return readFileSync(log, "utf8").split("\n").filter((line) => callRecord(line) && line.includes('"args":["audiences","create"')).length;
}

test("the counted filter and entity are sent unchanged to create; retry reads back the same audience", () => {
  const { filter, name } = contract;
  const serialized = JSON.stringify(filter);
  const saved = JSON.stringify({ name, id: "audseg_new", entityType: "companies", filter });
  fake(`
  "audiences records")
    if [[ "$3" == search-count && "$4" == --query && "$#" == 5 ]]; then echo '{"count":3}'
    elif [[ "$4" == --entity-type && "$5" == companies && "$6" == --filter && "$7" == '${serialized}' ]]; then
      if [[ "$3" == search-count && "$#" == 7 ]]; then echo '{"count":3}'; elif [[ "$3" == search-ids && "$8" == --limit && "$9" == 3 ]]; then echo '{"data":[101,102,103]}'; else exit 2; fi
    else exit 2; fi;;
  "audiences list") echo '{"data":[]}';;
  "audiences create") [[ "$3" == --entity-type && "$4" == companies && "$5" == --name && "$6" == '${name}' && "$7" == --filter && "$8" == '${serialized}' && "$#" == 8 ]] || exit 2; echo '${saved}';;
  "audiences get") [[ "$3" == audseg_new ]] || exit 6; echo '${saved}';;`);
  writeJson(join(dir, "segment.json"), { ...contract, count: { min: 3, max: 3 } });
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  expect(creates()).toBe(0);
  expect(() => saveSegment(t.f, ref)).toThrow(/at gate_a/);
  gate();
  expect(saveSegment(t.f, ref)).toBe("audseg_new");
  expect(saveSegment(t.f, ref)).toBe("audseg_new");
  expect(creates()).toBe(1);
  const ledger = readFileSync(join(clientDir(t.f, ref.client), "ledger.jsonl"), "utf8").trim().split("\n").filter(callRecord).map((line) => JSON.parse(line));
  // What Clay was sent: the counted filter, and the same one again to create.
  const sent = readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").trim().split("\n");
  expect(sent).toContain(`audiences records search-count --query ${contract.query}`);
  const counted = sent.find((line) => line.startsWith("audiences records search-count --entity-type companies --filter "))!.split(" --filter ")[1]!;
  expect(sent.filter((line) => line.startsWith("audiences create ")).map((line) => line.split(" --filter ")[1])).toEqual([counted]);
  // The ledger proves the same without keeping the filter: its hash is made with the factory's secret (ORCHID-765).
  const call = (...words: string[]) => ledger.find((entry) => words.every((w) => entry.args.includes(w)));
  const mac = (value: string) => keyedHash(t.f.root, value);
  expect(call("search-count", "--query")).toMatchObject({ args: ["audiences", "records", "search-count", "--query", "[hidden-by-greenware: query]"], inputMacs: { "--query": mac(contract.query) } });
  expect(call("search-count", "--filter").inputMacs).toEqual({ "--filter": mac(counted) });
  expect(call("create").inputMacs).toEqual({ "--filter": mac(counted) });
  expect(mac(counted)).not.toBe(mac(counted.replace("2888755680", "2888755681")));
  expect(JSON.stringify(ledger)).not.toContain("2888755680");
  expect(JSON.parse(counted)).toEqual({
    type: "GroupOp", combinationMode: "And", items: [{
      type: "BinOp", key: "origin_source_id", dataPath: ["account_entity_field_values", "field", "origin_source_id"],
      operator: "Equal", value: "2888755680", entityType: "ACCOUNT",
    }],
  });
  expect(JSON.parse(readFileSync(join(dir, "segment-saved.json"), "utf8"))).toMatchObject({ id: "audseg_new", name, count: 3, mac: expect.any(String) });
});

test("Clay's added display fields and entity casing still read back as the counted audience; a changed filter doesn't (ORCHID-604)", () => {
  const { name, filter } = contract;
  const leaf = (filter as { items: Array<Record<string, unknown>> }).items[0]!;
  const readBack = (over: Record<string, unknown> = {}, items: unknown[] = [{ ...leaf, entityType: "account", label: "Source", isValid: true, description: null }]) =>
    JSON.stringify({ name, id: "audseg_new", entityType: "COMPANIES", filter: { ...(filter as object), id: "grp_1", items }, ...over });
  writeJson(join(dir, "segment.json"), { ...contract, count: { min: 3, max: 3 } });
  fake(records(3));
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  const run = (saved: string) => {
    fake(`
  ${records(3)}
  "audiences list") echo '{"data":[]}';;
  "audiences create") echo '${saved}';;
  "audiences get") echo '${saved}';;`);
    // Each variant is a first save: drop the name reservation the last one left.
    rmSync(join(t.f.root, ".greenware", "segment-saves"), { recursive: true, force: true });
    return saveSegment(t.f, ref);
  };
  for (const changed of [
    readBack({}, [{ ...leaf, value: String(leaf.value).toUpperCase() + "1" }]),
    readBack({}, [{ ...leaf, operator: "NotEqual" }]),
    readBack({}, [{ ...leaf, entityType: "CONTACT" }]),
    readBack({}, [{ ...leaf, subFieldKey: "city" }]),
    readBack({}, [leaf, leaf]),
    readBack({ entityType: "people" }),
  ]) {
    expect(() => run(changed)).toThrow("did not confirm the exact counted segment");
    expect(existsSync(join(dir, "segment-saved.json"))).toBe(false);
  }
  expect(run(readBack())).toBe("audseg_new");
});

test("waiting at the human gate grants no gw clay write; even the segment save path cannot update an audience", () => {
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  const options: ClayCallOptions = { factory: t.f, client: loadClient(t.f, ref.client), stage: "gate_a", play: ref, mode: "twin" };
  const create = ["audiences", "create", "--entity-type", contract.entityType, "--name", contract.name, "--filter", JSON.stringify(contract.filter)];
  for (const stage of ["human", "gate_a"] as const) {
    const denied = clayx(create, { ...options, stage });
    expect(denied.exitCode).toBe(77);
    expect(denied.stderr).toContain("segment_gate_required");
  }
  const update = clayx(["audiences", "update", "audseg_other", "--filter", JSON.stringify(contract.filter)], { ...options, engineSegmentSave: true });
  expect(update.exitCode).toBe(77);
  expect(update.stderr).toContain("segment_gate_required");
  expect(saveSegment(t.f, ref)).toMatch(/^audseg_twin/);
});

test("missing contract, unscoped name, unsupported entity, DSL, wrong bounds, and invented criteria are refused", () => {
  for (const edit of [
    { name: "Other segment" }, { entityType: "deals" }, { filter: "all" }, { filter: {} },
    { filter: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp" }] } },
    { filter: { type: "GroupOp", combinationMode: "And", items: [{ type: "GroupOp", items: [] }] } },
    { count: { min: 4, max: 3 } }, { count: { min: -1, max: 2 } }, { count: { min: 1.5, max: 2 } },
    { count: { max: 2 } }, { count: { min: 0 } }, { extraFilter: {} },
    { query: "count from people" }, { query: "select from companies" }, { query: "" }, { query: undefined },
  ]) {
    writeJson(join(dir, "segment.json"), { ...contract, ...edit });
    expect(validateSegmentContract(dir).join(" ")).toContain("segment.json");
  }
  rmSync(join(dir, "segment.json"));
  expect(validateSegmentContract(dir)).toHaveLength(1);
});

test("a list in the segment's filter is refused once per condition, and names nobody; Gate A doesn't save it", () => {
  const not = (value: unknown) => ({ type: "BinOp", key: "domain", dataPath: ["domain"], operator: "NotEqual", value });
  const filter = { type: "GroupOp", combinationMode: "And", items: [not(["globex.example", "initech.example"]), not("globex.example; initech.example"), not("globex.example")] };
  writeJson(join(dir, "segment.json"), { ...contract, filter });
  const errors = validateSegmentContract(dir);
  expect(errors).toHaveLength(2);
  for (const e of errors) expect(e).toStartWith("segment.json: the filter compares domain with a list under NotEqual");
  expect(errors.join()).not.toMatch(/globex|initech/);
  // As a gw that let a list through left it: counted, and waiting at Gate A.
  writeJson(join(dir, "segment-count.json"), {});
  gate();
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow("gw reject acme/approved-companies --gate A --comment 'write one condition per value, or use ContainAny'");
  expect(existsSync(join(dir, "segment-saved.json"))).toBe(false);
  expect(gateReplan(t.f, loadPlay(t.f, ref))).toMatchObject({ gate: "A", command: expect.stringContaining("gw reject") });
  decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "write one condition per value, or use ContainAny" });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "spec", status: "ready" });
});

test("a placeholder in the segment is refused by Spec and at Gate A, which say what it is, and nothing reaches Clay", () => {
  const filter = { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "domain", dataPath: ["domain"], operator: "NotEqual", value: "[hidden-by-greenware: 1 opt-out value, 3f9c0d1e2a4b5c6d]" }] };
  writeJson(join(dir, "segment.json"), { ...contract, filter });
  const said = 'segment.json holds "[hidden-by-greenware: …]", which stands where Greenware left a value out of a file and is no value itself';
  expect(validateStage("spec", dir, t.f.config, "acme/approved-companies", "segment").join("\n")).toContain(said);
  // As a gw that let one through left it: counted, and waiting at Gate A.
  writeJson(join(dir, "segment-count.json"), {});
  gate();
  const refused = () => decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(refused).toThrow(said);
  expect(refused).toThrow("gw reject acme/approved-companies --gate A --comment 'write each value itself where a placeholder stands now'");
  expect(readLedger(t.f, "acme").calls.filter((e) => e.args.includes("create"))).toEqual([]);
  expect(gateReplan(t.f, loadPlay(t.f, ref))).toMatchObject({ gate: "A", to: "spec", command: expect.stringContaining("gw reject") });
});

test("a DSL/AST count or sample mismatch fails the count, and blocks the Gate A save before anything is listed or created", () => {
  const path = join(dir, "segment-count.json");
  const astOnly = `if [[ "$3" == search-ids ]]; then echo '{"data":[101,102,103]}'; else echo '{"count":3}'; fi`;
  fake(`"audiences records") if [[ "$4" == --query ]]; then echo '{"count":5}'; else ${astOnly}; fi;;`);
  expect(checkSegmentCount(t.f, ref).join(" ")).toContain("DSL count 5 differs from AST count 3");
  expect(existsSync(path)).toBe(false);
  fake(`"audiences records") if [[ "$4" == --query && "$5" == *"id in (101, 102, 103)"* ]]; then echo '{"count":2}'; else ${astOnly}; fi;;`);
  expect(checkSegmentCount(t.f, ref).join(" ")).toContain("does not match all sampled AST record IDs");
  expect(existsSync(path)).toBe(false);

  fake(records(3));
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  const calls = join(t.f.root, "clay-calls.txt");
  writeFileSync(calls, "");
  fake(`"audiences records") if [[ "$4" == --query ]]; then echo '{"count":5}'; else ${astOnly}; fi;;`);
  expect(() => saveSegment(t.f, ref)).toThrow(/can't save .*DSL count 5 differs from AST count 3.*Nothing was saved/);
  fake(records(9, "1,2,3,4,5,6,7,8,9"));
  expect(() => saveSegment(t.f, ref)).toThrow(/now matches 9 records, outside the contract bounds 1–5/);
  expect(readFileSync(calls, "utf8")).not.toMatch(/^audiences (list|create)/m);
  expect(creates()).toBe(0);
  expect(existsSync(join(dir, "segment-saved.json"))).toBe(false);
});

test("no missing, out-of-range, failed, or malformed count can follow an earlier pass", () => {
  const path = join(dir, "segment-count.json");
  for (const [reply, failure] of [
    [`echo '{"count":0}'`, "count 0 is outside"], [`if [[ "$3" == search-ids ]]; then echo '{"data":[1,2,3,4,5,6]}'; else echo '{"count":6}'; fi`, "count 6 is outside"],
    [`echo '{"count":"3"}'`, "count"], [`echo '{}'`, "count"], [`exit 3`, "exit 3"],
  ]) {
    fake(`${records(3)}`);
    expect(checkSegmentCount(t.f, ref)).toEqual([]);
    fake(`"audiences records") ${reply};;`);
    expect(checkSegmentCount(t.f, ref).join(" ")).toContain(failure!);
    expect(existsSync(path)).toBe(false);
  }
  // Clay couldn't be read, so the play waits and counts again (ORCHID-761). The earlier pass is gone by then too.
  for (const [exit, code] of [[5, "network_error"], [4, "rate_limited"], [1, "server_error"], [3, "auth_required"]] as const) {
    fake(`${records(3)}`);
    expect(checkSegmentCount(t.f, ref)).toEqual([]);
    fake(`"audiences records") echo '{"error":{"code":"${code}","message":"m"}}' >&2; exit ${exit};;`);
    expect(() => checkSegmentCount(t.f, ref)).toThrow(ClayUnavailableError);
    expect(existsSync(path)).toBe(false);
  }
  gate();
  expect(() => saveSegment(t.f, ref)).toThrow(/No signed segment-count/);
  expect(creates()).toBe(0);
});

test("Gate A refuses tampered evidence, contract or spec, another run, another play, and a changed Clay mode", () => {
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  const path = join(dir, "segment-count.json");
  const count = readFileSync(path, "utf8");
  const spec = readFileSync(join(dir, "spec.md"), "utf8");
  const rawContract = readFileSync(join(dir, "segment.json"), "utf8");
  writeJson(path, { ...JSON.parse(count), count: 2 });
  expect(() => saveSegment(t.f, ref)).toThrow(/signed segment count/);
  writeFileSync(path, count);
  for (const edit of [{ name: "[GREENWARE] Other" }, { entityType: "people", query: "count from people" }, { query: "count from companies" }, { filter: { ...contract.filter, items: [] } }, { count: { min: 0, max: 9 } }]) {
    writeJson(join(dir, "segment.json"), { ...contract, ...edit });
    expect(() => saveSegment(t.f, ref)).toThrow(/signed segment count/);
  }
  writeFileSync(join(dir, "segment.json"), rawContract);
  writeFileSync(join(dir, "spec.md"), spec + "\nNew scope.");
  expect(() => saveSegment(t.f, ref)).toThrow(/signed segment count/);
  writeFileSync(join(dir, "spec.md"), spec);
  fake(`"audiences create") exit 1;;`);
  expect(() => saveSegment(t.f, ref)).toThrow(/signed segment count/);
  t.f.config.clay = "twin";
  const state = loadPlay(t.f, ref);
  savePlay(t.f, { ...state, attempts: state.attempts.map((a) => ({ ...a, runId: "later-run" })) });
  expect(() => saveSegment(t.f, ref)).toThrow(/signed segment count/);
  const other = createPlay(t.f, ref.client, "Different saved segment");
  const otherDir = playDir(t.f, other);
  for (const file of ["segment.json", "segment-count.json", "spec.md"]) cpSync(join(dir, file), join(otherDir, file));
  savePlay(t.f, { ...state, id: other.id });
  expect(() => saveSegment(t.f, other)).toThrow(/signed segment count/);
  expect(creates()).toBe(0);
});

test("Gate A names the limit on test runs only for a deliverable that has a Verify stage", () => {
  gate();
  const shown = () => gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text).join("\n");
  expect(loadPlay(t.f, ref).deliverable).toBe("segment");
  expect(shown()).not.toMatch(/test limit|one row first/);
  for (const [deliverable, tested] of [["segment", false], ["one_off_search", false], ["workflow", true], ["function", true], ["routine", true]] as const) {
    savePlay(t.f, { ...loadPlay(t.f, ref), deliverable });
    expect([deliverable, creditLines(t.f, ref, "A").some((l) => l.startsWith("test limit: 500 metered credits"))]).toEqual([deliverable, tested]);
  }
});

test("applied standards require every same-entity golden; membership uses the counted filter and every page, not record contents", () => {
  const standard = "customer.definition";
  setStandard(t.f, ref.client, { key: standard, rule: "Include approved accounts, exclude others.", golden: [
    parseGolden("companies:105=included"), parseGolden("companies:202=excluded"), parseGolden("people:400=excluded"),
  ] });
  prepareStageContext(t.f, loadPlay(t.f, ref));
  writeFileSync(join(dir, "spec.md"), "## Standards\n| `customer.definition` | restrict to the approved source |\n");
  const filter = JSON.stringify(contract.filter);
  const pages = (final: string) => `
    "audiences records")
      if [[ "$4" == --query ]]; then echo '{"count":3}'; exit 0; fi
      [[ "$4" == --entity-type && "$5" == companies && "$6" == --filter && "$7" == '${filter}' ]] || exit 2
      if [[ "$3" == search-count ]]; then echo '{"count":3}'
      elif [[ "$3" == search-ids && "$8" == --limit && "$9" == 3 ]]; then echo '{"data":[102,105,202]}'
      elif [[ "$3" == search-ids && "$8" == --limit && "$#" == 9 ]]; then echo '{"data":[101],"cursor":"second"}'
      elif [[ "$3" == search-ids && "$#" == 11 ]]; then shift 9; [[ "$1" == --cursor && "$2" == second ]] || exit 2; echo '${final}'
      else exit 2; fi;;`;
  fake(pages('{"data":[102,105]}'));
  expect(checkSegmentCount(t.f, ref).join(" ")).toContain("missing golden");
  const golden = [{ standard, recordId: 105, membership: "include" }, { standard, recordId: 202, membership: "exclude" }];
  writeJson(join(dir, "segment.json"), { ...contract, golden });
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  expect(JSON.parse(readFileSync(join(dir, "segment-count.json"), "utf8")).golden).toEqual(golden);
  fake(pages('{"data":[102,202]}'));
  const wrong = checkSegmentCount(t.f, ref);
  expect(wrong.join(" ")).toContain("expected to include companies 105");
  expect(wrong.join(" ")).toContain("expected to exclude companies 202");
  fake(pages('{"data":[102]}'));
  expect(checkSegmentCount(t.f, ref).join(" ")).toContain("distinct member IDs");
  fake(pages('{"data":[105],"cursor":"second"}'));
  expect(checkSegmentCount(t.f, ref).join(" ")).toContain("repeated page");
  cpSync(join(SCRIPTED_DIR, "segment", "spec", "segment.json"), join(dir, "segment.json"));
  rmSync(join(dir, ".greenware", "context", "client", "standards.json"));
  expect(checkSegmentCount(t.f, ref).join(" ")).toContain("standards have changed");
});

test("a later page's existing name blocks creation; a malformed list is not an empty list", () => {
  const countCase = `${records(3)}`;
  fake(`${countCase}
    "audiences list") if [[ "$4" == companies ]]; then echo '{"data":[]}'
      elif [[ "$6" == rest ]]; then echo '{"data":[{"id":"audseg_other","name":"[GREENWARE] Approved source companies"}]}'
      else echo '{"data":[{"id":"audseg_old","name":"Other"}],"cursor":"rest"}'; fi;;`);
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  expect(() => saveSegment(t.f, ref)).toThrow(/already exists/);
  fake(`${countCase}
    "audiences list") echo '{}';;`);
  expect(() => saveSegment(t.f, ref)).toThrow(/valid audiences list/);
  expect(creates()).toBe(0);
});

/** A fake Clay whose create fails with `exit`; the audience it may have saved shows in the list and get once `made` exists, which holds when it was made (empty: Clay doesn't say). */
function lostCreate(exit: number, saved: "none" | "exact" | "other" | "two") {
  const { name, filter } = contract;
  const audience = (id: string, f: unknown = filter) => JSON.stringify({ id, name, entityType: "companies", filter: f, createdAt: "@MADE@" });
  const row = (id: string) => `{"id":"${id}","name":"${name}"}`;
  const list = saved === "two" ? `${row("audseg_a")},${row("audseg_b")}` : row("audseg_lost");
  const body = saved === "other" ? audience("audseg_lost", { type: "GroupOp", combinationMode: "Or", items: [] }) : audience("audseg_lost");
  return `${records(3)}
    "audiences list") if [[ -f ${t.f.root}/made ]] && [[ "$4" == companies ]]; then echo '{"data":[${list}]}'; else echo '{"data":[]}'; fi;;
    "audiences get") echo '${body}' | sed "s/@MADE@/$(cat ${t.f.root}/made)/";;
    "audiences create") if [[ -f ${t.f.root}/ok ]]; then echo '${audience("audseg_new")}'; else ${saved === "none" ? "" : `date -u +%FT%TZ > ${t.f.root}/made;`} echo '{"error":{"code":"x","message":"lost"}}' >&2; exit ${exit}; fi;;`;
}

test("a create without a clear answer is kept on record: the next approval looks for the audience first, then creates the only one", () => {
  fake(lostCreate(1, "none"));
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  for (const exit of [1, 5, 81]) {
    fake(lostCreate(exit, "none"));
    const sent = creates();
    expect(() => saveSegment(t.f, ref)).toThrow(/creation failed.*no audience named .* yet.*Approve again/);
    expect(readdirSync(join(t.f.root, ".greenware", "segment-saves"))).toHaveLength(1);
    writeFileSync(join(t.f.root, "ok"), "");
    expect(saveSegment(t.f, ref, undefined, 0)).toBe("audseg_new");
    expect(creates()).toBe(sent + 2);
    rmSync(join(t.f.root, "ok"));
    rmSync(join(dir, "segment-saved.json"));
    rmSync(join(t.f.root, ".greenware", "segment-saves"), { recursive: true });
  }
});

test("definite refusals release the claim: validation, auth, rate limit, not found and every clayx refusal", () => {
  fake(records(3));
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  for (const exit of [2, 3, 4, 6, 77, 78, 79, 80]) {
    fake(`${records(3)}
      "audiences list") echo '{"data":[]}';;
      "audiences create") exit ${exit};;`);
    expect(() => saveSegment(t.f, ref)).toThrow(`exit ${exit}`);
    expect(existsSync(join(t.f.root, ".greenware", "segment-saves")) ? readdirSync(join(t.f.root, ".greenware", "segment-saves")) : []).toEqual([]);
  }
});

test("a create whose answer was lost but whose audience exists is adopted, never created twice", () => {
  fake(lostCreate(5, "exact"));
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  expect(saveSegment(t.f, ref)).toBe("audseg_lost");
  expect(JSON.parse(readFileSync(join(dir, "segment-saved.json"), "utf8"))).toMatchObject({ id: "audseg_lost", name: contract.name });
  expect(saveSegment(t.f, ref)).toBe("audseg_lost");
  expect(creates()).toBe(1);
});

test("a transient workspace check refuses the create (exit 82, nothing sent); the claim is released and the next approval saves (GREE-16 #6)", () => {
  const base = `${records(3)}
    "audiences list") echo '{"data":[]}';;
    "audiences create") echo '{"id":"audseg_1","name":"${contract.name}","entityType":"companies","filter":${JSON.stringify(contract.filter)}}';;`;
  fake(base);
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  fake(`"whoami ") if [[ -f ${t.f.root}/flaky ]]; then echo '{"error":{"code":"rate_limited","message":"Too many requests"}}' >&2; exit 4; fi; echo '{"workspace":{"id":"ws_demo"}}';;
    ${base}`);
  writeFileSync(join(t.f.root, "flaky"), "");
  expect(() => saveSegment(t.f, ref)).toThrow(/creation failed \(exit 82\)/);
  expect(existsSync(join(t.f.root, ".greenware", "segment-saves")) ? readdirSync(join(t.f.root, ".greenware", "segment-saves")) : []).toEqual([]);
  rmSync(join(t.f.root, "flaky"));
  expect(saveSegment(t.f, ref)).toBe("audseg_1");
  expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").split("\n").filter((l) => l.startsWith("audiences create"))).toHaveLength(1);
});

test("after a lost create nothing more is created while Clay holds the name or can't be read: several matches, another filter, an unreadable list", () => {
  fake(lostCreate(5, "two"));
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  expect(() => saveSegment(t.f, ref)).toThrow(/2 audiences named/);
  expect(() => saveSegment(t.f, ref)).toThrow(/2 audiences named .*audseg_a, audseg_b.*can't tell which.*Remove the extras in Clay, then approve again/);
  expect(creates()).toBe(1);
  rmSync(join(t.f.root, ".greenware", "segment-saves"), { recursive: true });
  rmSync(join(t.f.root, "made"));

  fake(lostCreate(5, "other"));
  for (let i = 0; i < 2; i++) expect(() => saveSegment(t.f, ref)).toThrow(/audseg_lost.*isn't the approved segment; it wasn't changed.*gw reject acme\/approved-companies --gate A/);
  expect(creates()).toBe(2);
  rmSync(join(t.f.root, "made"));
  rmSync(join(t.f.root, ".greenware", "segment-saves"), { recursive: true });

  fake(`${records(3)}
    "audiences list") if [[ -f ${t.f.root}/made ]]; then echo '{}'; else echo '{"data":[]}'; fi;;
    "audiences create") touch ${t.f.root}/made; exit 5;;`);
  for (let i = 0; i < 2; i++) expect(() => saveSegment(t.f, ref)).toThrow(/valid audiences list/);
  expect(creates()).toBe(3);
  expect(existsSync(join(dir, "segment-saved.json"))).toBe(false);
});

test("an explicit validation rejection is retryable, but a successful response with a different filter is not", () => {
  const reads = `${records(0)}
    "audiences list") echo '{"data":[]}';;`;
  fake(`${reads}
    "audiences create") exit 2;;`);
  writeJson(join(dir, "segment.json"), { ...contract, count: { min: 0, max: 0 } });
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  expect(() => saveSegment(t.f, ref)).toThrow(/exit 2/);
  fake(`${reads}
    "audiences create") echo '{"id":"audseg_bad","name":"[GREENWARE] Approved source companies","entityType":"companies","filter":{"type":"GroupOp","combinationMode":"And","items":[]}}';;`);
  expect(() => saveSegment(t.f, ref)).toThrow(/did not confirm the exact counted segment/);
  expect(creates()).toBe(2);
  expect(existsSync(join(dir, "segment-saved.json"))).toBe(false);
});

/** What gw leaves when it is killed around the create: the claim on the name, without an id. */
function claimLeft(over: Record<string, unknown> = {}, body?: string) {
  const path = join(t.f.root, ".greenware", "segment-saves", `${sha256(["live", "ws_demo", contract.name.toLowerCase()])}.json`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, body ?? JSON.stringify({ play: "acme/approved-companies", workspace: "ws_demo", mode: "live", name: contract.name, intent: "x", ...over }));
  utimesSync(path, new Date(Date.now() - 600_000), new Date(Date.now() - 600_000));
  return path;
}

/** The ledger's line of a create cut short: sent `agoS` seconds ago by a gw that is gone, and over `endS` seconds from now. */
function createCutShort(agoS: number, endS: number, over: Record<string, unknown> = {}) {
  const at = (s: number) => new Date(Date.now() + s * 1000).toISOString();
  appendFileSync(join(clientDir(t.f, ref.client), "ledger.jsonl"), `${JSON.stringify({
    phase: "started", callId: `call-${agoS}-${endS}`, ts: at(-agoS), play: "acme/approved-companies", stage: "gate_a", mode: "live", class: "mutate",
    args: ["audiences", "create", "--entity-type", "companies", "--name", contract.name], pid: 999_999, host: "elsewhere", deadline: at(endS), ...over,
  })}\n`);
}
const madeAt = (agoS: number) => writeFileSync(join(t.f.root, "made"), new Date(Date.now() - agoS * 1000).toISOString());

test("stopped after Clay saved the segment: the next approval finds it, registers it for gw retire and creates nothing", () => {
  madeAt(490);
  fake(lostCreate(5, "exact"));
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  claimLeft();
  createCutShort(500, -320);
  const said: string[] = [];
  expect(saveSegment(t.f, ref, (line) => said.push(line))).toBe("audseg_lost");
  expect(said.join(" ")).toContain("(audseg_lost) exactly as approved, from an earlier save of this play");
  expect(creates()).toBe(0);
  expect(loadResources(t.f, loadClient(t.f, "acme")).map((r) => [r.kind, r.id, r.play])).toEqual([["audience", "audseg_lost", "acme/approved-companies"]]);
  expect(saveSegment(t.f, ref)).toBe("audseg_lost");
});

test("an audience that a create of this play isn't known to have made is named and never registered, however alike it is", () => {
  fake(lostCreate(5, "exact"));
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  const refused = (why: RegExp) => {
    expect(() => saveSegment(t.f, ref, undefined, 0)).toThrow(why);
    expect(() => saveSegment(t.f, ref, undefined, 0)).toThrow(/It wasn't changed\. Choose a new segment name: gw reject acme\/approved-companies --gate A/);
    expect(loadResources(t.f, loadClient(t.f, "acme"))).toEqual([]);
    expect(existsSync(join(dir, "segment-saved.json"))).toBe(false);
  };
  claimLeft();
  madeAt(490);
  refused(/\(audseg_lost\) already exists, and gw doesn't take it for what this play's save made: there is no record that this play made it\./);
  createCutShort(500, -320, { play: "acme/other" });
  refused(/there is no record that this play made it/);
  // Two minutes either way are left for the clocks (made-by.ts).
  createCutShort(500, -320);
  madeAt(900);
  refused(/it was there before this call/);
  madeAt(100);
  refused(/it was created after this call had ended/);
  writeFileSync(join(t.f.root, "made"), "");
  refused(/Clay doesn't say when it was created/);
  // A person recorded that the create didn't happen, so what is there is somebody else's.
  madeAt(490);
  appendFileSync(join(clientDir(t.f, ref.client), "ledger.jsonl"), `${JSON.stringify({ phase: "resolved", callId: "call-500--320", ts: new Date().toISOString(), outcome: "did-not-happen", by: "ana" })}\n`);
  refused(/there is no record that this play made it/);
  expect(creates()).toBe(0);
});

for (const [what, made, why] of [
  ["made after this play's own create had ended", () => madeAt(-600), /it was created after this call had ended/],
  ["without a creation date in Clay", () => writeFileSync(join(t.f.root, "made"), ""), /Clay doesn't say when it was created/],
] as const) {
  test(`a person's audience of the same name and filter, ${what}: approving again refuses it, and gw retire archives nothing and asks`, () => {
    fake(lostCreate(5, "none"));
    expect(checkSegmentCount(t.f, ref)).toEqual([]);
    gate();
    expect(() => saveSegment(t.f, ref)).toThrow(/creation failed.*no audience named .* yet/);
    made();
    expect(() => saveSegment(t.f, ref, undefined, 0)).toThrow(why);
    savePlay(t.f, { ...loadPlay(t.f, ref), status: "stopped" });
    for (const confirm of [false, true]) {
      const said = retirePlay(t.f, ref, confirm).join("\n");
      expect(said).toMatch(/Unconfirmed audience create named .*audseg_lost.*Nothing was done to it\./);
      expect(said).not.toContain("Archive audience");
    }
    expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8")).not.toContain("audiences archive");
    expect(loadResources(t.f, loadClient(t.f, "acme")).filter((r) => !r.pending)).toEqual([]);
    expect(creates()).toBe(1);
  });
}

/** The person's answer to this play's create that got none: `gw client resolve-call acme <call-id> happened --use <id>`. */
function saidMade(use: string) {
  const { calls } = readLedger(t.f, ref.client);
  const { callId } = calls.filter((c) => c.args[0] === "audiences" && c.args[1] === "create").at(-1)!;
  return recordAnswer(t.f, ref.client, callId!, "happened", { by: "ana", use }).tells;
}

test("the audience a person named as what the create made is used at the next approval, and nothing is created", () => {
  for (const claim of [() => {}, () => claimLeft({}, '{"play":"acme/appr')]) {
    fake(lostCreate(5, "none"));
    expect(checkSegmentCount(t.f, ref)).toEqual([]);
    gate();
    expect(() => saveSegment(t.f, ref)).toThrow(/creation failed/);
    writeFileSync(join(t.f.root, "made"), "");
    expect(() => saveSegment(t.f, ref, undefined, 0)).toThrow(/Clay doesn't say when it was created/);
    expect(saidMade("audseg_lost")).toContain(`Greenware will use the audience ${JSON.stringify(contract.name)} (audseg_lost)`);
    claim();
    expect(saveSegment(t.f, ref, undefined, 0)).toBe("audseg_lost");
    expect(creates()).toBe(1);
    expect(loadResources(t.f, loadClient(t.f, "acme")).map((r) => [r.id, r.play, r.pending ?? false])).toEqual([["audseg_lost", "acme/approved-companies", false]]);
    t.cleanup();
    fresh();
  }
});

const registered = () => loadResources(t.f, loadClient(t.f, "acme")).map((r) => [r.id, r.fromCall, r.pending ?? false]);
const answer = (callId: string, outcome: "happened" | "did-not-happen", use?: string) => recordAnswer(t.f, ref.client, callId, outcome, { by: "ana", use });

for (const [what, before] of [
  ["got no answer", () => {}],
  ["was cut off with gw", () => { madeAt(490); claimLeft(); createCutShort(500, -320); }],
  ["was cut off, with an earlier one that could have made it too", () => { madeAt(490); claimLeft(); createCutShort(510, -330); createCutShort(500, -320); }],
] as const) {
  test(`a person says that the saved audience isn't this play's, after a create that ${what}: saving again doesn't use it`, () => {
    fake(lostCreate(5, "exact"));
    expect(checkSegmentCount(t.f, ref)).toEqual([]);
    gate();
    before();
    expect(saveSegment(t.f, ref, undefined, 0)).toBe("audseg_lost");
    const sent = creates();
    const call = registered()[0]![1] as string;
    expect(answer(call, "did-not-happen").tells).toContain("Greenware no longer counts the audience audseg_lost as this play's");
    expect(registered()).toEqual([]);
    for (let i = 0; i < 2; i++) {
      expect(() => saveSegment(t.f, ref, undefined, 0)).toThrow(/\(audseg_lost\) already exists, and gw doesn't take it for what this play's save made: a person recorded that it isn't this play's\. It wasn't changed\. Choose a new segment name: gw reject acme\/approved-companies --gate A --comment "<the new name>"$/);
    }
    expect([registered(), creates()]).toEqual([[], sent]);
    // Once the person's own has another name, the play makes its own.
    rmSync(join(t.f.root, "made"));
    writeFileSync(join(t.f.root, "ok"), "");
    const claim = join(t.f.root, ".greenware", "segment-saves");
    for (const file of readdirSync(claim)) utimesSync(join(claim, file), new Date(Date.now() - 600_000), new Date(Date.now() - 600_000));
    expect(saveSegment(t.f, ref, undefined, 0)).toBe("audseg_new");
    expect(creates()).toBe(sent + 1);
  });
}

test("a create cut off with gw: the refusal prints how to say which audience it made, and that one is then used and retired with the play", () => {
  for (const first of [() => {}, () => answer("call-500--320", "happened"), () => {
    // gw was killed after it wrote the answer and before it registered the audience: the same command finishes it.
    appendFileSync(join(clientDir(t.f, ref.client), "ledger.jsonl"), `${JSON.stringify({ phase: "resolved", callId: "call-500--320", ts: new Date().toISOString(), outcome: "happened", by: "ana", use: "audseg_lost", showed: "audseg_lost" })}\n`);
  }]) {
    writeFileSync(join(t.f.root, "made"), "");
    fake(lostCreate(5, "exact"));
    expect(checkSegmentCount(t.f, ref)).toEqual([]);
    gate();
    claimLeft();
    createCutShort(500, -320);
    expect(() => saveSegment(t.f, ref, undefined, 0)).toThrow(/Clay doesn't say when it was created\. .* If you know that this play's save made it, say so, then approve again: gw client resolve-call acme call-500--320 happened --use audseg_lost$/);
    first();
    expect(answer("call-500--320", "happened", "audseg_lost").tells).toContain(`Greenware will use the audience ${JSON.stringify(contract.name)} (audseg_lost)`);
    expect(registered()).toEqual([["audseg_lost", "call-500--320", false]]);
    expect(saveSegment(t.f, ref, undefined, 0)).toBe("audseg_lost");
    expect(creates()).toBe(0);
    savePlay(t.f, { ...loadPlay(t.f, ref), status: "stopped" });
    expect(retirePlay(t.f, ref, false).join("\n")).toMatch(/audience.*audseg_lost/i);
    t.cleanup();
    fresh();
  }
});

test("a create cut off with gw: --use never takes an audience it can't have made, and records nothing", () => {
  fake(lostCreate(5, "exact"));
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  createCutShort(500, -320);
  createCutShort(400, -220, { args: ["audiences", "create", "--entity-type", "companies", "--name", "Another name"] });
  madeAt(490);
  const ledger = () => readFileSync(join(clientDir(t.f, ref.client), "ledger.jsonl"), "utf8").split("\n").filter((l) => l.includes('"resolved"'));
  expect(() => answer("call-500--320", "happened", "audseg_gone")).toThrow(/Clay lists no audience with the id "audseg_gone"/);
  expect(() => answer("call-400--220", "happened", "audseg_lost")).toThrow(/the create asked for one named "Another name"/);
  addResource(t.f, loadClient(t.f, "acme"), { kind: "audience", id: "audseg_lost", name: contract.name, play: "acme/other", stage: "gate_a", createdAt: new Date().toISOString() });
  expect(() => answer("call-500--320", "happened", "audseg_lost")).toThrow(/it belongs to something else Greenware made/);
  expect(ledger()).toEqual([]);
  expect(registered()).toEqual([["audseg_lost", undefined, false]]);
});

test("a create cut off with gw: --use refuses an audience with another filter than the create asked for, shows both, and records nothing", () => {
  fake(lostCreate(5, "other"));
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  createCutShort(500, -320);
  madeAt(490);
  const ledger = () => readFileSync(join(clientDir(t.f, ref.client), "ledger.jsonl"), "utf8").includes('"resolved"');
  let said = "";
  try {
    answer("call-500--320", "happened", "audseg_lost");
  } catch (e) {
    said = (e as Error).message;
  }
  expect(said).toMatch(/\(audseg_lost\), created .* UTC, 10 seconds after the call was sent, and its filter isn't the one the create asked for\. Greenware doesn't use it\./);
  expect(said).toMatch(/\n {2}- any of:\n/);
  for (const line of filterLines(contract.filter)) expect(said).toContain(`  + ${line}`);
  expect(said).toContain("Nothing was recorded.");
  expect([ledger(), registered()]).toEqual([false, []]);
  savePlay(t.f, { ...loadPlay(t.f, ref), status: "stopped" });
  expect(retirePlay(t.f, ref, false).join("\n")).not.toContain("Archive audience");
  // Nor when Clay doesn't show the filter.
  fake(lostCreate(5, "exact").replace('"audiences get")', '"audiences get") echo "{}"; exit 0;;\n"audiences got")'));
  expect(() => answer("call-500--320", "happened", "audseg_lost")).toThrow(/couldn't read the filter of the audience audseg_lost in Clay.*Nothing was recorded/);
  expect([ledger(), registered()]).toEqual([false, []]);
});

test("what --use takes is told with how long after the call it was made, and with its filter when gw can't compare that", () => {
  fake(lostCreate(5, "exact"));
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  createCutShort(500, -320);
  madeAt(-100);
  claimLeft();
  expect(() => saveSegment(t.f, ref, undefined, 0)).toThrow(/it was created after this call had ended, 10 minutes after the call was sent\. /);
  // The segment has another name now, so what the create asked for is nowhere.
  const path = join(dir, "segment.json");
  const before = readFileSync(path, "utf8");
  writeFileSync(path, before.replace(contract.name, "[GREENWARE] Renamed"));
  expect(answer("call-500--320", "happened", "audseg_lost").tells).toMatch(/\(audseg_lost\), created .* UTC, 10 minutes after the call was sent\. Greenware no longer has the filter the create asked for, so check that this is it: \S/);
});

test("a person named the audience the create made: another one of that name and filter is never used, and a changed one neither", () => {
  fake(lostCreate(5, "none"));
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  expect(() => saveSegment(t.f, ref)).toThrow(/creation failed/);
  writeFileSync(join(t.f.root, "made"), "");
  saidMade("audseg_lost");
  const gone = `"audiences get") if [[ "$3" == audseg_lost ]]; then echo '{"error":{"code":"not_found","message":"x"}}' >&2; exit 6; fi;`;
  // Made while the create ran, so by its time alone it could be this play's.
  madeAt(0);
  fake(lostCreate(5, "exact").replaceAll("audseg_lost", "audseg_other").replace('"audiences get")', gone));
  expect(() => saveSegment(t.f, ref, undefined, 0)).toThrow(/\(audseg_lost\) is no longer in Clay, and another one named .* already exists \(audseg_other\)/);
  // Beside the named one, another of that name changes nothing.
  fake(lostCreate(5, "two").replaceAll("audseg_a", "audseg_other").replaceAll("audseg_b", "audseg_lost"));
  expect(saveSegment(t.f, ref, undefined, 0)).toBe("audseg_lost");
  fake(lostCreate(5, "other"));
  expect(() => saveSegment(t.f, ref, undefined, 0)).toThrow(/\(audseg_lost\) exists in Clay but isn't the approved segment/);
  expect(creates()).toBe(1);
});

test("once Clay confirmed the audience, only that id is this play's: a person's of the same name and filter is left alone", () => {
  fake(lostCreate(5, "exact").replace('"audiences get")', `"audiences get") if [[ "$3" == audseg_mine ]]; then echo '{"error":{"code":"not_found","message":"x"}}' >&2; exit 6; fi;`));
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  claimLeft({ id: "audseg_mine" });
  createCutShort(500, -320);
  madeAt(490);
  expect(() => saveSegment(t.f, ref)).toThrow(/\(audseg_mine\) is no longer in Clay, and another one named .* already exists \(audseg_lost\).*it wasn't changed.*gw reject acme\/approved-companies --gate A/);
  expect(loadResources(t.f, loadClient(t.f, "acme"))).toEqual([]);
  expect(creates()).toBe(0);

  // Beside the confirmed one, another of that name changes nothing.
  fake(lostCreate(5, "two"));
  claimLeft({ id: "audseg_b" });
  fake(lostCreate(5, "two").replaceAll("audseg_lost", "audseg_b"));
  expect(saveSegment(t.f, ref)).toBe("audseg_b");
  expect(loadResources(t.f, loadClient(t.f, "acme")).map((r) => r.id)).toEqual(["audseg_b"]);
});

test("a create that may still be running is waited for until its own deadline and the settle time, then one is created", () => {
  fake(lostCreate(5, "none"));
  writeFileSync(join(t.f.root, "ok"), "");
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  claimLeft();
  createCutShort(500, 1.2);
  const said: string[] = [];
  const from = performance.now();
  expect(saveSegment(t.f, ref, (line) => said.push(line), 400)).toBe("audseg_new");
  expect(performance.now() - from).toBeGreaterThan(1_000);
  expect(said.join(" ")).toMatch(/got no answer from Clay, and what it made may still show up there for up to [12] seconds.*You can stop this and approve again later: nothing is lost/);
  expect(creates()).toBe(1);
  rmSync(join(t.f.root, "ok"));
  rmSync(join(t.f.root, ".greenware", "segment-saves"), { recursive: true });

  // One that shows up while gw waits is used.
  fake(lostCreate(5, "exact").replace(`if [[ -f ${t.f.root}/made ]] &&`, `if [[ -f ${t.f.root}/looked && "$4" == companies ]] || ! touch ${t.f.root}/looked; then date -u +%FT%TZ > ${t.f.root}/made; fi; if [[ -f ${t.f.root}/made ]] &&`));
  claimLeft();
  createCutShort(5, 40);
  expect(saveSegment(t.f, ref)).toBe("audseg_lost");
  expect(creates()).toBe(1);
}, 30_000);

test("a claim without the ledger's line for its create counts as sent when it was written", () => {
  fake(lostCreate(5, "none"));
  writeFileSync(join(t.f.root, "ok"), "");
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  createCutShort(5_000, -4_800);
  const path = claimLeft();
  const sent = new Date(Date.now() - 179_000);
  utimesSync(path, sent, sent);
  const said: string[] = [];
  expect(saveSegment(t.f, ref, (line) => said.push(line), 0)).toBe("audseg_new");
  expect(said.join(" ")).toMatch(/for up to [12] seconds/);
  expect(creates()).toBe(1);
}, 15_000);

test("a segment with the name is this play's only if this play sent the create: another play's, or a claim cut short, is left alone", () => {
  madeAt(490);
  fake(lostCreate(5, "exact"));
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  createCutShort(500, -320);
  const none = () => {};
  for (const claim of [none, () => claimLeft({ play: "acme/other" }), () => claimLeft({ play: "acme/other", id: "audseg_lost" }), () => claimLeft({}, ""), () => claimLeft({}, '{"play":"acme/appr')]) {
    claim();
    expect(() => saveSegment(t.f, ref, undefined, 0)).toThrow(/already exists \(audseg_lost\); it wasn't changed.*Choose a new segment name: gw reject acme\/approved-companies --gate A/);
  }
  expect(creates()).toBe(0);
  // Nothing has the name: a claim cut short holds nobody up once its create is over.
  rmSync(join(t.f.root, "made"));
  writeFileSync(join(t.f.root, "ok"), "");
  expect(saveSegment(t.f, ref, undefined, 0)).toBe("audseg_new");
  expect(creates()).toBe(1);
});

test("two approvals never both create: while one saves a segment, another sends nothing", () => {
  fake(lostCreate(5, "none"));
  writeFileSync(join(t.f.root, "ok"), "");
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  const turn = acquireLease(t.f, { client: "acme", id: ".segment-save" }, "run-other") as Lease;
  expect(() => saveSegment(t.f, ref)).toThrow(/Another approval is saving a segment for acme.*Nothing was created/);
  expect(creates()).toBe(0);
  turn.release();
  expect(saveSegment(t.f, ref)).toBe("audseg_new");
});

test("a saved segment that was renamed in Clay is not saved again; one that was deleted is", () => {
  const audience = (name: string) => JSON.stringify({ id: "audseg_1", name, entityType: "companies", filter: contract.filter });
  const clay = (get: string) => fake(`${records(3)}
    "audiences list") echo '{"data":[]}';;
    "audiences get") ${get};;
    "audiences create") echo '${audience(contract.name).replace("audseg_1", "audseg_2")}';;`);
  clay(`echo '${audience("Renamed")}'`);
  expect(checkSegmentCount(t.f, ref)).toEqual([]);
  gate();
  claimLeft({ id: "audseg_1" });
  expect(() => saveSegment(t.f, ref)).toThrow(/audseg_1.*was changed in Clay.*No other was created/);
  clay(`echo '{"error":{"code":"server_error","message":"x"}}' >&2; exit 1`);
  expect(() => saveSegment(t.f, ref)).toThrow(/audiences get failed/);
  expect(creates()).toBe(0);
  clay(`echo '{"error":{"code":"not_found","message":"x"}}' >&2; exit 6`);
  expect(saveSegment(t.f, ref)).toBe("audseg_2");
});
