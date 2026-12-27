/**
 * Test rows an older gw left halfway (ORCHID-739). Its receipts say when an agent added rows and not which, so a real
 * row made around then can't be told from a typed one. Verify settles what Clay's own times can settle, has Clay draw
 * fresh rows in place of the rest where it can, and goes on. A row in doubt never counts as real.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ledgerPath, readLedger } from "../src/core/ledger.ts";
import { oldRowsPrompt, settleOldRows } from "../src/core/old-rows.ts";
import { loadPlay, playDir } from "../src/core/play.ts";
import { closePersonRows, notePersonRows } from "../src/core/person-rows.ts";
import { agentTestRows, clockGap, parseExact, rowSources } from "../src/core/row-source.ts";
import { signalEventRows } from "../src/core/test-data.ts";
import { personRowFiles } from "../src/core/test-rows.ts";
import { builtDraft, type Draft, refused, type Row, rowsIn } from "./draft-fixture.ts";

setDefaultTimeout(60_000);
let d: Draft;
beforeEach(async () => {
  d = await builtDraft("older");
});
afterEach(() => d?.t.cleanup());

const state = () => loadPlay(d.t.f, d.play);
const source = (row: Row) => rowSources(d.t.f, d.play, d.wf)(row);
const createdAt = () => d.twin("workflows", "get", d.wf).createdAt as string;
/** What an older gw wrote of an agent's `add --rows`: when it ran, and nothing of the rows. */
const oldAdd = (from: number, to: number, exitCode = 0) => {
  const at = (ms: number) => new Date(ms).toISOString();
  const line = { callId: `old-${from}`, play: "acme/older", stage: "verify", mode: "twin", args: ["workflows", "test-data", "add", d.wf, "--rows", "[test rows]"], class: "testdata" };
  appendFileSync(ledgerPath(d.t.f, "acme"), `${JSON.stringify({ phase: "started", ts: at(from), pid: 1, host: "x", deadline: at(to), ...line })}\n${JSON.stringify({ ...line, ts: at(to), exitCode, denied: null })}\n`);
};
/** The receipts as an older gw leaves them: none says which rows Clay drew. */
const forget = () => {
  const path = ledgerPath(d.t.f, "acme");
  writeFileSync(path, readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => { const { clayRows, ...x } = JSON.parse(l); void clayRows; return `${JSON.stringify(x)}\n`; }).join(""));
};
const verify = (...args: string[]) => d.as("verify", ...args);
const seed = (trigger: string) => rowsIn(verify("workflows", "test-data", "seed", d.wf, "--trigger", trigger));

describe("a real row near an add whose receipt names no row", () => {
  test("one seeded just before the add is real again once Clay's times are read, and Verify is told nothing", () => {
    const leads = d.trigger("action_source_scheduled", { dataSource: { entityType: "companies" } });
    const rows = seed(leads.id).filter((r) => r.origin === "search");
    forget();
    const last = Math.max(...rows.map((r) => Date.parse(r.createdAt)));
    oldAdd(last + 2_000, last + 3_000);
    expect(rows.map(source)).toEqual(rows.map(() => "typed"));
    expect(clockGap(d.t.f, "acme", d.wf, createdAt())).not.toBeNull();
    const settled = settleOldRows(d.t.f, state());
    expect(settled).toEqual({ doubted: [], fresh: [] });
    expect(oldRowsPrompt(settled)).toBe("");
    expect(rows.map(source)).toEqual(rows.map(() => "real"));
    // Once settled it is on record, so it isn't settled again.
    const onRecord = () => readLedger(d.t.f, "acme").calls.filter((c) => c.clayRows).length;
    const before = onRecord();
    settleOldRows(d.t.f, state());
    expect(onRecord()).toBe(before);
  });

  test("one made while the add ran stays in doubt: a Find leads row can't be drawn again, so Verify is told and goes on", () => {
    const leads = d.trigger("action_source_scheduled", { dataSource: { entityType: "companies" } });
    const rows = seed(leads.id).filter((r) => r.origin === "search");
    forget();
    const at = rows.map((r) => Date.parse(r.createdAt));
    oldAdd(Math.min(...at) - 1_000, Math.max(...at) + 1_000);
    const { doubted, fresh } = settleOldRows(d.t.f, state());
    expect([doubted.sort(), fresh]).toEqual([rows.map((r) => r.id).sort(), []]);
    expect(rows.map(source)).toEqual(rows.map(() => "typed"));
    const told = oldRowsPrompt({ doubted, fresh });
    for (const r of rows) expect(told).toContain(r.id);
    expect(told).toContain("never count as real");
  });

  test("a CSV's rows in doubt: Clay draws fresh ones, and only those count", () => {
    const csv = d.trigger("csv_upload");
    writeFileSync(join(playDir(d.t.f, d.play), "leads.csv"), `domain\n${Array.from({ length: 30 }, (_, i) => `c${i}.example`).join("\n")}\n`);
    expect(d.as("build", "workflows", "triggers", "csv", "upload", csv.id, "--file", "leads.csv").stderr).toBe("");
    const rows = seed(csv.id);
    forget();
    // Clay gave no clear answer to the add, so its rows may have come at any time since.
    oldAdd(Math.min(...rows.map((r) => Date.parse(r.createdAt))) - 1_000, Date.now(), 1);
    const { doubted, fresh } = settleOldRows(d.t.f, state());
    expect(doubted.sort()).toEqual(rows.map((r) => r.id).sort());
    expect(fresh.length).toBeGreaterThan(0);
    const now = d.rows(csv.id);
    expect(now.filter((r) => fresh.includes(r.id)).map(source)).toEqual(fresh.map(() => "csv"));
    expect(rows.map(source)).toEqual(rows.map(() => "typed"));
    expect(oldRowsPrompt({ doubted, fresh })).toContain(`Clay drew fresh rows in their place: test ${fresh.join(", ")}`);
  });

  test("a play with no such receipt asks Clay nothing", () => {
    const calls = readLedger(d.t.f, "acme").calls.length;
    expect(settleOldRows(d.t.f, state())).toEqual({ doubted: [], fresh: [] });
    expect(readLedger(d.t.f, "acme").calls.length).toBe(calls);
  });
});

describe("a person's own test-rows CSV", () => {
  const mine = "domain,name\nmine.example,Mine\n";
  const file = () => join(playDir(d.t.f, d.play), "test-rows", "closed-won.csv");
  const save = (text: string) => {
    mkdirSync(join(playDir(d.t.f, d.play), "test-rows"), { recursive: true });
    writeFileSync(file(), text);
  };
  const stage = (then?: () => void) => {
    const files = personRowFiles(playDir(d.t.f, d.play));
    notePersonRows(d.t.f, d.play, files);
    then?.();
    closePersonRows(d.t.f, d.play);
  };
  const add = (inputs: object) => rowsIn(verify("workflows", "test-data", "add", d.wf, "--trigger", d.segment, "--rows", JSON.stringify([{ inputs }])))[0]!;
  const runs = (row: Row) => verify("workflows", "test-data", "run", d.wf, "--rows", row.id, "--trigger", d.segment);

  test("a row of it that an agent adds word for word may be saved; one that differs in a cell may not", () => {
    save(mine);
    stage();
    d.save();
    const [own, changed, more] = [add({ domain: "mine.example", name: "Mine" }), add({ domain: "mine.example", name: "Yours" }), add({ domain: "mine.example", name: "Mine", tier: "1" })];
    expect([own, changed, more].map(source)).toEqual(["person", "typed", "typed"]);
    expect(runs(own!).stderr).toBe("");
    expect(refused(runs(changed!)).code).toBe("made_event_write");
  });

  test("it counts only while the file is what the person saved: not once it changed, or was changed by a run that was cut off", () => {
    save(mine);
    stage();
    const row = add({ domain: "mine.example", name: "Mine" });
    expect(source(row)).toBe("person");
    save("domain,name\nmine.example,Mine\ninvented.example,Invented\n");
    expect(source(row)).toBe("typed");
    // The person's own change is seen as the next stage starts.
    stage();
    expect(source(row)).toBe("person");
    // An agent's change that nobody undid, because gw died: the stage never closed.
    notePersonRows(d.t.f, d.play, personRowFiles(playDir(d.t.f, d.play)));
    save("domain,name\nplanted.example,Planted\n");
    stage();
    expect(source(add({ domain: "planted.example", name: "Planted" }))).toBe("typed");
    rmSync(file());
    expect(source(row)).toBe("typed");
  });
});

describe("numbers and files as they stand", () => {
  test("an id above 2^53 is sent as it was written, and one that names a record is refused", () => {
    expect(agentTestRows('[{"inputs":{"id":9007199254740993,"n":1.50,"ok":7}}]')).toEqual({ rows: '[{"inputs":{"id":9007199254740993,"n":1.50,"ok":7}}]', ids: [] });
    expect(agentTestRows('[{"recordId":9007199254740993}]')).toEqual({ why: expect.stringContaining("recordId isn't a whole number that Greenware can compare exactly") });
    expect(signalEventRows('\uFEFF{"fields":{"id":9007199254740993},"signal":{"type":"news"}}')).toContain('"id":9007199254740993');
  });

  test("a clean file with a byte-order mark is read", () => {
    expect(agentTestRows('\uFEFF[{"inputs":{"domain":"a.example"}}]')).toEqual({ rows: '[{"inputs":{"domain":"a.example"}}]', ids: [] });
    expect(JSON.stringify(parseExact('\uFEFF{"a":12345678901234567890}'))).toBe('{"a":12345678901234567890}');
    writeFileSync(join(playDir(d.t.f, d.play), "rows.json"), '\uFEFF[{"inputs":{"domain":"bom.example","ref":9007199254740993}}]');
    expect(verify("workflows", "test-data", "add", d.wf, "--trigger", d.segment, "--rows", "rows.json").stderr).toBe("");
  });
});
