import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { holdoutGoldGaps, isRealOrigin, passingRowErrors, realRowTriggerErrors, rowlessPlay, triggerOriginErrors, unverifiedCoverage } from "../src/core/coverage.ts";
import { clientDir } from "../src/core/factory.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
let client: string;
let gold: string;
beforeEach(() => {
  t = tempFactory();
  client = clientDir(t.f, "acme");
  gold = join(client, "gold");
});
afterEach(() => t.cleanup());

const holdout = (id: string, evidence: string) => ({ id, evidence, kind: "holdout" as const });

test("Gate A checks every gold reference in each holdout's evidence, not every assertion or every file in gold/", () => {
  const assertions = [
    holdout("A1", "Compare `gold/wins.csv` and gold/control.jsonl."),
    holdout("A2", "Verify rank with labeled rows"),
    { id: "A3", evidence: "graph", kind: "deterministic" as const },
  ];
  writeFileSync(join(gold, "wins.csv"), 'domain,label\r\n"a,b.example","won,\r\nconfirmed"\r\n');
  writeFileSync(join(gold, "control.source.json"), '{"records":100}');
  writeFileSync(join(gold, "control.csv"), "domain\nnot-the-requested-format.example\n");
  const gaps = holdoutGoldGaps(client, assertions);
  expect(gaps).toHaveLength(2);
  expect(gaps[0]).toContain("A1");
  expect(gaps[0]).toContain("gold/control.jsonl");
  expect(gaps[1]).toContain("A2");
  expect(gaps[1]).toContain("gold/<name>");
  writeFileSync(join(gold, "control.jsonl"), '{"id":12,"expected":false}\n');
  expect(holdoutGoldGaps(client, assertions.slice(0, 1))).toEqual([]);
});

test("gold must contain usable records; empty, malformed, source and header-only files do not count", () => {
  const cases = [
    ["set.source.json", '{"records":3}'],
    ["set.jsonl", ""],
    ["set.jsonl", '{"id":1}\n{}\n'],
    ["set.jsonl", '{"id":1}\n["not a record"]'],
    ["set.jsonl", '{"id":"secret client data"}\nmalformed'],
    ["set.csv", "domain,label\n"],
    ["set.csv", "domain,label\n, \n"],
    ["set.csv", 'domain,label\nexample.test,"unterminated'],
    ["set.csv", "domain,label\nexample.test,won,extra"],
  ] as const;
  for (const [name, contents] of cases) {
    writeFileSync(join(gold, name), contents);
    const gaps = holdoutGoldGaps(client, [holdout("A1", `expected gold/${name}`)]);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toContain("A1");
    expect(gaps[0]).not.toContain("secret client data");
  }
});

test("a holdout cannot borrow a matching file from another path or a symlink, even beside a valid citation", () => {
  writeFileSync(join(gold, "valid.csv"), "domain\none.example\n");
  writeFileSync(join(client, "outside.csv"), "domain\nprivate.example\n");
  symlinkSync(join(client, "outside.csv"), join(gold, "link.csv"));
  mkdirSync(join(gold, "folder.csv"));
  for (const invalid of ["../gold/valid.csv", "/gold/valid.csv", "gold/../outside.csv", "gold/valid.csv.bak", "gold/sub/valid.csv", "gold/link.csv", "gold/folder.csv"]) {
    const gaps = holdoutGoldGaps(client, [holdout("A1", `gold/valid.csv and ${invalid}`)]);
    expect(gaps).toHaveLength(1);
    expect(gaps[0]).toContain("A1");
  }
  renameSync(gold, join(client, "elsewhere"));
  symlinkSync(join(client, "elsewhere"), gold, "dir");
  expect(holdoutGoldGaps(client, [holdout("A1", "gold/valid.csv")])).toHaveLength(1);
});

const verdicts = (unverified: number) => Array.from({ length: 10 }, (_, i) => ({
  id: `A${i + 1}`,
  status: i < unverified ? "unverified" as const : "passed" as const,
}));

test("Gate B requires explicit acceptance above the configured unverified share, never at equality", () => {
  expect(unverifiedCoverage(verdicts(3))).toEqual({ total: 10, unverifiedIds: ["A1", "A2", "A3"], failedIds: [], requiresAcceptance: false });
  expect(unverifiedCoverage(verdicts(7)).requiresAcceptance).toBe(true);
  expect(unverifiedCoverage(verdicts(7), 0.7).requiresAcceptance).toBe(false);
  expect(unverifiedCoverage(verdicts(1), 0).requiresAcceptance).toBe(true);
  expect(unverifiedCoverage(verdicts(10), 1).requiresAcceptance).toBe(false);
});

test("an empty or duplicate verdict set cannot dilute Gate B; invalid policy limits fail closed", () => {
  const passed = { id: "A3", status: "passed" } as const;
  expect(() => unverifiedCoverage([])).toThrow("no verdicts");
  expect(() => unverifiedCoverage([passed, passed])).toThrow("A3");
  for (const limit of [-1, 2, NaN]) expect(() => unverifiedCoverage([passed], limit)).toThrow("maxUnverifiedShare");
  for (const limit of [0, 2.5, Infinity]) expect(() => passingRowErrors([passed], new Map(), limit)).toThrow("minRealRows");
});

test("each pass must cite distinct trusted real rows on its own path; unsupported passes must be unverified", () => {
  const trusted = new Map([["source", new Set(["r1", "r2", "r3", "r4", "r5"])], ["eligible", new Set(["r1", "r4"])]]);
  const passing = { id: "A1", status: "passed" as const, nodeId: "source", rowIds: ["r1", "r2", "r3"] };
  const thin = { id: "A2", status: "passed" as const, nodeId: "eligible", rowIds: ["r1", "r1", "r1", "r2", "ai-2", "not-run", "r4"], realRecordsTested: 100 };
  const missing = { id: "A3", status: "passed" as const, nodeId: "source" };
  const wrongPath = { ...passing, id: "A6", nodeId: "unseen" };
  const failures = passingRowErrors([passing, thin, missing, { id: "A4", status: "failed" }, { id: "A5", status: "unverified" }, wrongPath], trusted);
  expect(failures).toHaveLength(3);
  expect(failures[0]).toContain("A2");
  expect(failures[0]).toContain("2 distinct");
  expect(failures[0]).toContain("unverified");
  expect(failures[1]).toContain("A3");
  expect(failures[1]).toContain("0 distinct");
  expect(failures[2]).toContain("A6");
  expect(failures[2]).toContain("0 distinct");
  expect(passingRowErrors([{ ...passing, nodeId: undefined }], trusted)).toHaveLength(1);
  expect(passingRowErrors([thin], trusted, 2)).toEqual([]);
});

test("a plan's declared trigger origins decide whether a real-records assertion is satisfiable (ORCHID-431)", () => {
  const rows = [{ id: "A1", tool: "gw clay workflows test-data run" }];
  expect(realRowTriggerErrors([{ name: "seg", type: "audience_segment", recordOrigin: "record" }], rows, { minRows: 3 })).toEqual([]);
  // A signal trigger's rows are events a person adds, which count whatever origin the plan names (GitHub #196).
  expect(realRowTriggerErrors([{ name: "sig", type: "audience_signal", recordOrigin: "ai" }], rows, { minRows: 3 })).toEqual([]);
  const ai = realRowTriggerErrors([{ name: "form", type: "webhook", recordOrigin: "ai" }], rows, { minRows: 3 });
  expect(ai).toHaveLength(1);
  expect(ai[0]).toContain("form (webhook, ai)");
  expect(ai[0]).toContain("3 distinct rows");
  expect(ai[0]).toContain("A1");
  expect(realRowTriggerErrors([{ name: "form", type: "webhook", recordOrigin: "ai" }], [{ id: "A1", tool: "gw clay workflows nodes test <wf> <n> --inputs f" }])).toEqual([]);
  expect(realRowTriggerErrors(null, rows)[0]).toStartWith("prereqs.json: triggers is missing");
  expect(realRowTriggerErrors([], rows)[0]).toStartWith("prereqs.json: triggers is missing");
});

test("record rows are claimed only on the triggers Clay accepts them on", () => {
  expect(triggerOriginErrors([{ name: "seg", type: "audience_segment", recordOrigin: "record" }])).toEqual([]);
  expect(triggerOriginErrors([{ name: "sig", type: "audience_signal", recordOrigin: "record" }])[0]).toContain('trigger "sig"');
  expect(triggerOriginErrors([{ name: "up", type: "csv_upload", recordOrigin: "csv" }])).toEqual([]);
  expect(isRealOrigin("ai")).toBe(false);
  expect(isRealOrigin("record")).toBe(true);
});

test("a trigger with no test dataset cannot claim a countable origin (Pullfrog on #228)", () => {
  const scheduled = triggerOriginErrors([{ name: "nightly", type: "scheduled", recordOrigin: "csv" }]);
  expect(scheduled).toHaveLength(1);
  expect(scheduled[0]).toContain('trigger "nightly" is a scheduled');
  expect(scheduled[0]).toContain("holds no test dataset");
  expect(triggerOriginErrors([{ name: "table", type: "clay_table", recordOrigin: "search" }])[0]).toContain("holds no test dataset");
  // It is not countable, so a plan with only it still fails the real-row rule.
  expect(realRowTriggerErrors([{ name: "nightly", type: "scheduled", recordOrigin: "csv" }], [{ id: "A1", tool: "gw clay workflows test-data run" }])).toHaveLength(1);
});

test("only a play that can't hold real rows may prove an assertion without them (ORCHID-604)", () => {
  const signal = { name: "sig", type: "audience_signal", recordOrigin: "ai" };
  expect(rowlessPlay(["audience_signal", "manual", "webhook", "scheduled"], [signal])).toBe(true);
  expect(rowlessPlay([], [signal])).toBe(false); // a draft whose triggers are unknown keeps the row rule
  for (const backed of ["audience_segment", "audience_scheduled", "csv_upload", "action_source_scheduled"]) {
    expect(rowlessPlay(["manual", backed], [signal])).toBe(false);
  }
  // A declared real source outranks whatever the draft carries: a CSV play still needs its CSV rows.
  expect(rowlessPlay(["manual"], [{ name: "up", type: "csv_upload", recordOrigin: "csv" }])).toBe(false);
});

test("a graph check counts at Gate A only for a deterministic assertion on a play with no real source", () => {
  const graph = [{ id: "A1", kind: "deterministic" as const, tool: "gw clay workflows graph get <wf> --mode full" }];
  const signal = [{ name: "sig", type: "audience_signal", recordOrigin: "ai" }];
  expect(realRowTriggerErrors(signal, graph)).toEqual([]);
  expect(realRowTriggerErrors(signal, [{ ...graph[0]!, kind: "holdout" as const }])).toHaveLength(1);
  // A trigger type that can hold real rows, declared without a real origin, still has to say where rows come from.
  expect(realRowTriggerErrors([{ name: "seg", type: "audience_segment", recordOrigin: "ai" }], graph)).toHaveLength(1);
});
