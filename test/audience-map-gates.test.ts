/** Everything a client's audience map says at a gate is on the gate block, at the gate it belongs to and where it belongs (ORCHID-746). */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { gateLines, problemRows } from "../src/cli/gate-view.ts";
import { cutKeys } from "../src/core/audience-roles.ts";
import { advance } from "../src/core/engine.ts";
import type { Factory } from "../src/core/factory.ts";
import { gateBlock, gateWarnings, type SectionId, type Severity } from "../src/core/gate-block.ts";
import { approvalPath, decideGate, reviewGate } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { audienceMapAtGate } from "../src/core/review.ts";
import type { AudienceMap } from "../src/core/schemas.ts";
import { changedParts, MAP_SAYS, shownAtGate } from "../src/core/shown.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { and, company, person } from "./fake-workspace.ts";
import { decideConfirmed, factoryAt, factoryAtGateA, tempFactory } from "./helpers.ts";

setDefaultTimeout(120_000);
const undo: Array<() => void> = [];
afterEach(() => { for (const u of undo.splice(0)) u(); });

const AT = "2026-12-20T00:00:00.000Z";
const [CUST, NEVER, SUB, TODAY] = [and(company("audf_cust", "True")), and(person("audf_dnc", "True")), and(person("audf_sub", "NotEqual", null)), and(person("audf_sub", "Equal", "Unsubscribed"))];
type Entry = AudienceMap["entries"][number];
const cut = (entityType: "companies" | "people", filter: unknown, count: number, why: string, more = {}) => ({ source: { kind: "filter" as const }, entityType, filter, says: why, count, countedAt: AT, why, ...more });
const group = (key: string, title: string, c: ReturnType<typeof cut>, more: Partial<Entry> = {}): Entry => ({ key, title, entityType: c.entityType, state: "confirmed", by: "dana", at: AT, cut: c, parts: [{ cut: c, alone: c.count }], notes: [], ...more });
const customers = (more: Partial<Entry> = {}) => group("customers", "Customers", cut("companies", CUST, 40, "Active Customer"), more);
const never = (more: Partial<Entry> = {}) => group("never_contact", "Never contact", cut("people", NEVER, 12, "Do Not Contact"), more);
const LOST = customers({ cut: null, parts: undefined, lost: { had: 40, parts: [{ cut: cut("companies", CUST, 40, "Active Customer"), why: "is refused by Clay now" }] } });
const field = (id: string, name: string, dataType: string, more = {}) => ({ id, kind: "field" as const, entityType: "people" as const, name, dataType, count: 12, guess: "out" as const, ...more });
const optOuts = (more: Partial<NonNullable<AudienceMap["optOuts"]>> = {}): NonNullable<AudienceMap["optOuts"]> => {
  const item = field("audf_dnc", "Do Not Contact", "boolean");
  return { items: [item], unread: [], totals: { people: 100, companies: 50 }, settled: { by: "dana", at: AT, items: [{ ...item, out: true }], unread: [], most: [] }, ...more };
};
const map = (entries: Entry[], more: Partial<AudienceMap> = {}): AudienceMap => ({ workspace: "ws_demo", collectedAt: AT, entries, setAside: [], keep: [], examples: [], unread: [], ...more });

const MAP = "clients/acme/audience-map.json";
const setMap = (f: Factory, m: AudienceMap | string) => writeFileSync(join(f.root, MAP), typeof m === "string" ? m : JSON.stringify(m));
const PLAN = "# Plan\n\n## Audiences\n\n| Role | Audience |\n|---|---|\n";
/** A play whose plan leaves out `by`, each by the filter it has. */
function planned(f: Factory, id: string, stage: "gate_a" | "build" | "document", by: Array<{ entityType: string; filter: unknown }> = [], leftIn: unknown[] = []): PlayRef {
  const ref = createPlay(f, "acme", "write to people", { id });
  savePlay(f, { ...loadPlay(f, ref), deliverable: "workflow", stage });
  writeFileSync(join(playDir(f, ref), "plan.md"), PLAN + by.map((_, i) => `| suppression | \`[GREENWARE] out ${i}\` |\n`).join(""));
  writeFileSync(join(playDir(f, ref), "prereqs.json"), JSON.stringify({ fields: [], audiences: by.map((x, i) => ({ name: `[GREENWARE] out ${i}`, description: "Who is left out", query: `count from ${x.entityType}`, ...x })), leftIn }));
  return ref;
}
const published = (f: Factory, id: string, leavesOut: Record<string, unknown> = {}) => {
  const ref = planned(f, id, "document");
  writeFileSync(join(playDir(f, ref), "published.json"), JSON.stringify({ publishedAt: AT, leavesOut: { filters: [], lists: [], leftIn: [], ...leavesOut } }));
};
const byPeople = (filter: unknown) => ({ entityType: "people", filter });

type Gate = "A" | "B";
const at = (f: Factory, ref: PlayRef, gate: Gate) => gateBlock(f, { ...loadPlay(f, ref), stage: gate === "A" ? "gate_a" : "gate_b", status: "gate" }, gate);
/** Where the map's lines that say `text` stand in what is read before a yes, and how each is marked. */
const where = (f: Factory, ref: PlayRef, gate: Gate, text: string): Array<[SectionId, Severity]> =>
  at(f, ref, gate).sections.flatMap((s) => s.lines.filter((l) => l.text.startsWith("Audience map: ") && l.text.includes(text)).map((l): [SectionId, Severity] => [s.id, l.severity]));
const RED: Array<[SectionId, Severity]> = [["first", "bad"]];
const MARKED: Array<[SectionId, Severity]> = [["risks", "warn"]];
const QUIET: Array<[SectionId, Severity]> = [["risks", "dim"]];

function factory(live = false): Factory {
  const { f, cleanup } = tempFactory();
  undo.push(cleanup);
  if (live) f.config.clay = "live";
  return f;
}

/** Each group of lines: the state that brings it, and the words that tell it. `not`: the gate that doesn't have it. */
const SAID: Array<{ what: string; make: (f: Factory) => PlayRef; says: string[]; as?: typeof RED; not?: Gate; live?: true }> = [
  { what: "a group a person agreed to leave out and that is no longer", make: (f) => (setMap(f, map([LOST, never()])), planned(f, "p-01", "gate_a", [byPeople(NEVER)])), says: ["Customers: 40 companies you agreed to leave out no longer are"], as: RED },
  { what: "a map whose values aren't here", make: (f) => (setMap(f, "{"), published(f, "p-live"), planned(f, "p-01", "gate_a")), says: ["can't be told here: audience-map.json can't be read", "Greenware can't tell whether this play leaves out everyone who opted out: acme/p-live (published)"] },
  { what: "a map of another workspace", make: (f) => (setMap(f, map([never()], { workspace: "ws_other" })), published(f, "p-live"), planned(f, "p-01", "gate_a")), says: ["was read from another Clay workspace", "Greenware can't tell whether this play leaves out everyone who opted out: acme/p-live (published)"] },
  {
    what: "other plays by a filter Clay refuses, published, past Gate A, and by today's values",
    make: (f) => {
      const sub = cut("people", SUB, 9, "Email Status", { today: TODAY });
      // One field can't be read just now, which is what brings the client's other plays to a gate.
      setMap(f, map([customers({ cut: null, parts: undefined, lost: undefined, state: "gap", gap: "nobody said" }), never({ cut: sub, parts: [{ cut: sub, alone: 9 }] })], { optOuts: optOuts({ settled: undefined, refused: [{ entityType: "people", all: cutKeys(NEVER) }] }) }));
      published(f, "p-refused", { filters: [byPeople(NEVER)] });
      published(f, "p-live");
      planned(f, "p-built", "build");
      published(f, "p-today", { filters: [byPeople(TODAY)] });
      return planned(f, "p-01", "gate_a", [byPeople(SUB)]);
    },
    says: ["Clay refuses a filter that these plays leave people out by, so they leave nobody out by it: acme/p-refused (published)", "Published and still sending to people who opted out, because what was published doesn't leave them all out: acme/p-live.", "Past Gate A with a plan that doesn't leave out everyone who opted out: acme/p-built.", "Leaving out only the values a field had when they were planned, so whoever gets one added later is contacted: acme/p-today."],
  },
  {
    what: "another play that no longer leaves out all of a group",
    make: (f) => {
      const saved = cut("companies", CUST, 40, "Customers", { was: "audseg_cust" });
      setMap(f, map([customers({ cut: saved, parts: [{ cut: saved, alone: 40 }] }), never()]));
      published(f, "p-live", { filters: [byPeople(NEVER)], gone: [{ id: "audseg_cust", entityType: "companies", filter: CUST }] });
      return planned(f, "p-01", "gate_a", [byPeople(NEVER), { entityType: "companies", filter: CUST }]);
    },
    says: ["No longer leaving out all of customers, because a saved audience they used for it is no longer in Clay: acme/p-live (published)."],
  },
  { what: "a filter of this plan that Clay refuses", make: (f) => (setMap(f, map([customers(), never()], { optOuts: optOuts({ refused: [{ entityType: "people", all: cutKeys(NEVER) }] }) })), planned(f, "p-01", "gate_a", [byPeople(NEVER)])), says: ["Clay refuses a filter this plan leaves people out by, so it leaves nobody out by it. To plan it again without: gw reject acme/p-01 --gate GATE --to plan --comment"] },
  { what: "whom this plan doesn't leave out, and whom it may reach with its reason", make: (f) => (setMap(f, map([customers(), never()])), planned(f, "p-01", "gate_a", [], [{ entry: "customers", why: "This play is an upsell to customers." }])), says: ["this play may reach 40 companies in customers; the plan says why: This play is an upsell to customers.", 'this plan doesn\'t leave out never contact: 12 people. To leave them out: gw reject acme/p-01 --gate GATE --to plan --comment "leave out never_contact"'] },
  {
    what: "a plan, and a map, that leave out only today's values",
    make: (f) => {
      const c = cut("people", SUB, 9, "Email Status", { today: TODAY });
      const item = field("audf_sub", "Email Status", "select", { values: [{ value: "Unsubscribed", count: 9 }], count: 9 });
      setMap(f, map([customers(), never({ cut: c, parts: [{ cut: c, alone: 9 }] })], { optOuts: optOuts({ items: [item], settled: { by: "dana", at: AT, items: [{ ...item, out: true }], unread: [], most: [] } }) }));
      return planned(f, "p-01", "gate_a", [byPeople(TODAY)]);
    },
    says: ["this plan leaves out only the values Email Status has today, so whoever gets one added later is contacted. To leave them out too: gw reject acme/p-01 --gate GATE", 'For "Email Status" this leaves out only today\'s values.'],
  },
  { what: "when Clay was read", make: (f) => (setMap(f, map([customers(), never()])), planned(f, "p-01", "gate_a")), says: ["Clay was read for it on 2026-12-20 at 00:00 UTC"], as: QUIET },
  {
    what: "what stopped gw from reading it",
    make: (f) => {
      setMap(f, map([customers(), never({ state: "proposed", by: undefined })]));
      rmSync(join(playDir(f, planned(f, "p-built", "build")), "plan.md"));
      mkdirSync(join(playDir(f, { client: "acme", id: "p-built" }), "plan.md"));
      return planned(f, "p-01", "gate_a");
    },
    says: ["EISDIR"],
  },
  { what: "a group that needs a look", make: (f) => (setMap(f, map([never()])), planned(f, "p-01", "gate_a")), says: ["Who is already a customer isn't known: the map has no entry for it (gw client audience map acme)"], not: "B" },
  { what: "a note on the map", make: (f) => (setMap(f, map([customers(), never()], { noCompany: { people: 3, lists: ["Not at a VIP"] } })), planned(f, "p-01", "gate_a")), says: ["3 people have no company in Clay"], as: QUIET, not: "B" },
  { what: "a live client with no map", make: (f) => planned(f, "p-01", "gate_a"), says: ["aren't confirmed: this client has no audience map (gw client audience map acme)"], live: true },
  { what: "that nobody said who opted out", make: (f) => (setMap(f, map([customers()])), planned(f, "p-01", "gate_a")), says: ["Opt-outs aren't settled: nobody has confirmed yet who must never be contacted (gw client audience map acme)"], not: "A" },
  { what: "that Clay couldn't be asked about the opt-outs, and that another group changed", make: (f) => (setMap(f, map([customers({ flag: { kind: "count", says: "4 companies now, and 40 when it was agreed", at: AT } }), never()], { optOuts: optOuts({ unchecked: "Clay is away" }) })), planned(f, "p-01", "gate_a")), says: ["Never contact: ", "Customers: 4 companies now, and 40 when it was agreed"], not: "A" },
];

describe("every line of the map is drawn once at its gate, whole", () => {
  for (const { what, make, says, as = MARKED, not, live } of SAID) {
    test(what, () => {
      const f = factory(live);
      const ref = make(f);
      for (const gate of ["A", "B"] as const) {
        const lines = audienceMapAtGate(f, loadPlay(f, ref), gate).lines;
        const block = at(f, ref, gate);
        const drawn = block.sections.flatMap((s) => s.lines).map((l) => l.text);
        // Nothing the map says is dropped, said twice, or only in the details.
        for (const l of lines) expect([l.text, drawn.filter((x) => x === l.text).length]).toEqual([l.text, 1]);
        for (const l of lines.filter((x) => x.tone !== "dim")) expect(gateWarnings(block)).toContain(l.text);
        for (const text of says) if (gate !== not) expect([gate, text, where(f, ref, gate, text.replace("GATE", gate))]).toEqual([gate, text, as]);
        if (not === gate && not === "B") for (const text of says) expect(where(f, ref, gate, text)).toEqual([]);
      }
    });
  }

  test("a red line comes right after the ledger's, and the others after what the plan's own checks say", () => {
    const f = factory();
    setMap(f, map([LOST, never()]));
    const ref = planned(f, "p-01", "gate_a");
    const ledger = join(f.root, "clients/acme/ledger.jsonl");
    mkdirSync(dirname(ledger), { recursive: true });
    writeFileSync(ledger, "{\n");
    for (const gate of ["A", "B"] as const) {
      const first = at(f, ref, gate).sections.find((s) => s.id === "first")!.lines;
      const red = first.findIndex((l) => l.text.startsWith("Audience map: Customers: "));
      expect(first.slice(0, red).map((l) => /ledger/i.test(l.text))).toEqual(Array(red).fill(true));
      expect(red).toBeGreaterThan(0);
    }
  });
});

test("beside the prompt each has a row of its own at both gates, which no other warning cuts off", () => {
  const rows = (f: Factory, ref: PlayRef, gate: Gate) => problemRows({ ...at(f, ref, gate), beside: ["something else ".repeat(20)] }, 60);
  for (const gate of ["A", "B"] as const) {
    const f = factory();
    const ref = planned(f, "p-01", "gate_a");
    expect(at(f, ref, gate).notLeftOut).toBeUndefined();
    rmSync(join(playDir(f, ref), "plan.md")); // nobody is missed by a plan there isn't yet
    setMap(f, map([customers(), never()]));
    expect(at(f, ref, gate).notLeftOut).toBeUndefined();
    setMap(f, map([LOST, never({ state: "proposed", by: undefined })]));
    expect(rows(f, ref, gate).slice(0, 2)).toEqual(["! people you agreed to leave out no longer are", "! who opted out isn't settled"]);
    setMap(f, "{");
    expect(rows(f, ref, gate)[0]).toBe("! who opted out can't be told here");
    // Every other row is there as before.
    expect(rows(f, ref, gate)[1]).toStartWith("! something else ");
    expect(gateLines(at(f, ref, gate)).some((l) => l.text.includes("can't be told here"))).toBe(true);
  }
});

describe("beside the prompt, how many people who opted out this plan reaches", () => {
  const companies = (count: number) => group("never_contact_companies", "Never contact (companies)", cut("companies", CUST, count, "Do Not Contact"));
  const of = (count: number, more: Partial<Entry> = {}) => never({ cut: cut("people", NEVER, count, "Do Not Contact"), parts: undefined, ...more });
  const sub = cut("people", SUB, 9, "Email Status", { today: TODAY });
  const CASES: Array<[string, Entry[], string[], Parameters<typeof planned>[3]?, unknown[]?]> = [
    ["some people", [of(14)], ["14 people who opted out aren't left out"]],
    ["one person", [of(1)], ["1 person who opted out isn't left out"]],
    ["people and companies", [of(14), companies(3)], ["14 people and 3 companies who opted out aren't left out"]],
    ["only the companies", [of(14), companies(3)], ["3 companies who opted out aren't left out"], [byPeople(NEVER)]],
    ["how many isn't known", [never({ cut: { ...cut("people", NEVER, 0, "Do Not Contact"), count: null }, parts: undefined })], ["some people who opted out aren't left out"]],
    ["nobody has confirmed them", [of(14, { state: "proposed", by: undefined })], ["who opted out isn't settled", "14 people who may have opted out aren't left out"]],
    ["they are left out", [of(14)], [], [byPeople(NEVER)]],
    ["nobody is on it", [of(0)], []],
    ["the plan says why", [of(14)], [], [], [{ entry: "never_contact", why: "It only writes a score back to Clay." }]],
    ["whoever has one of today's values is left out", [never({ cut: sub, parts: [{ cut: sub, alone: 9 }] })], [], [byPeople(TODAY)]],
    ["only another group is missed", [customers(), of(14)], [], [byPeople(NEVER)]],
  ];
  test.each(CASES)("%s", (_, entries, says, by = [], leftIn = []) => {
    const f = factory();
    setMap(f, map(entries));
    const ref = planned(f, "p-01", "gate_a", by, leftIn);
    for (const gate of ["A", "B"] as const) {
      const block = at(f, ref, gate);
      expect([gate, block.notLeftOut ?? []]).toEqual([gate, says]);
      expect(problemRows(block, 80).slice(0, says.length)).toEqual(says.map((x) => `! ${x}`));
    }
  });
});

describe("how many records the client has in all is shown and not compared", () => {
  const people = (count: number, more: Partial<Entry> = {}) => never({ cut: cut("people", NEVER, count, "Do Not Contact"), parts: undefined, ...more });
  const dnc = (count: number) => field("audf_dnc", "Do Not Contact", "boolean", { count });
  const status = (count: number, no: number) => field("audf_sub", "Email Status", "text", { count, guess: "check", values: [{ value: "Unsubscribed", count: no }, { value: "Active", count: count - no }] });
  const open = (count: number, total: number, filled = 60, no = 3) => map([customers(), people(count, { state: "proposed", by: undefined })], { optOuts: optOuts({ items: [dnc(count), status(filled, no)], totals: { people: total, companies: 50 }, settled: undefined }) });
  const print = (f: Factory, ref: PlayRef, m: AudienceMap, gate: Gate) => {
    setMap(f, m);
    const { lines, print } = audienceMapAtGate(f, loadPlay(f, ref), gate);
    return { text: lines.map((l) => l.text).join("\n"), print };
  };
  const same = (what: string, a: AudienceMap, b: AudienceMap, equal: boolean, gates: Gate[], says: [string, string]) => test(what, () => {
    const f = factory();
    const ref = planned(f, "p-01", "gate_a");
    for (const gate of gates) {
      const [was, now] = [print(f, ref, a, gate), print(f, ref, b, gate)];
      expect(was.text).toContain(says[0]);
      expect(now.text).toContain(says[1]);
      expect(was.print).not.toBeNull();
      expect([gate, was.print === now.print]).toEqual([gate, equal]);
    }
  });
  same("one record more in Clay", open(14, 200), open(14, 201), true, ["A", "B"], ["14 of 200 people", "14 of 201 people"]);
  same("a share that rounds to another number", open(14, 200), open(14, 260), true, ["A", "B"], ["(7%)", "(5%)"]);
  same("one more who opted out", open(14, 200), open(15, 200), false, ["A", "B"], ["14 of 200 people", "15 of 200 people"]);
  same("a field that is filled in for more people", open(14, 200, 60), open(14, 200, 61), true, ["A"], ["60 of 200 people (30%) it is filled in for", "61 of 200 people (31%) it is filled in for"]);
  same("one more whose value sounds like it", open(14, 200, 60, 3), open(14, 200, 60, 4), false, ["A"], ['"Unsubscribed" (3)', '"Unsubscribed" (4)']);
  same("people with no company", map([customers(), people(14)], { noCompany: { people: 3, lists: ["Not at a VIP"] } }), map([customers(), people(14)], { noCompany: { people: 4, lists: ["Not at a VIP"] } }), true, ["A"], ["3 people have no company", "4 people have no company"]);
  same("another list that never holds them", map([customers(), people(14)], { noCompany: { people: 3, lists: ["Not at a VIP"] } }), map([customers(), people(14)], { noCompany: { people: 3, lists: ["Not a partner"] } }), false, ["A"], ["Not at a VIP", "Not a partner"]);
  same("one more who opted out and isn't left out", map([customers(), people(14)]), map([customers(), people(15)]), false, ["A", "B"], ["doesn't leave out never contact: 14 people", "doesn't leave out never contact: 15 people"]);
});

describe("a yes is to what the map said in the review", () => {
  const ref = { client: "acme", id: "p-01" };
  /** Both groups may be reached and the plan says so, so nothing is owed. */
  const reach = (f: Factory) => {
    const path = join(playDir(f, ref), "prereqs.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), leftIn: [{ entry: "customers", why: "This play is an upsell to customers." }, { entry: "never_contact", why: "It only writes a score back to Clay." }] }));
  };
  const before = map([customers(), never()]);
  const CHANGED = "4 companies now, and 40 when it was agreed";
  const after = map([customers({ flag: { kind: "count", says: CHANGED, at: AT } }), never()]);

  test("Gate A: one that changed since is refused with the new line, and the next yes is to that", async () => {
    const { f, cleanup } = await factoryAtGateA();
    undo.push(cleanup);
    reach(f);
    setMap(f, before);
    const yes = (hash?: string) => decideConfirmed(f, ref, { gate: "A", decision: "approved", waiveGold: "The sample has no holdout data", ...(hash ? { expectedArtifactHash: hash } : {}) });
    const read = reviewGate(f, ref, "A").hash;
    setMap(f, after);
    // With the hash of what they read, and without one.
    for (const hash of [read, undefined]) {
      if (!hash) { setMap(f, before); reviewGate(f, ref, "A"); setMap(f, after); }
      let said = "";
      try { yes(hash); } catch (e) { said = (e as Error).message; }
      expect(said).toContain("The client's audience map says something else of whom this play leaves out.");
      expect(said).toContain(`! Audience map: Customers: ${CHANGED}`);
      expect(loadPlay(f, ref).stage).toBe("gate_a");
    }
    const now = reviewGate(f, ref, "A").hash;
    expect(now).not.toBe(read);
    yes(now);
    expect(loadPlay(f, ref).stage).not.toBe("gate_a");
  });

  test("Gate B: the same, with the whole review", async () => {
    const { f, cleanup } = await factoryAt("gate_b");
    undo.push(cleanup);
    setMap(f, before);
    const read = reviewGate(f, ref, "B").hash;
    setMap(f, after);
    let said = "";
    try { decideGate(f, ref, { gate: "B", decision: "approved", expectedArtifactHash: read }); } catch (e) { said = (e as Error).message; }
    expect(said).toContain("The client's audience map says something else of whom this play leaves out.");
    expect(said).toContain(`! Audience map: Customers: ${CHANGED}`);
    expect(loadPlay(f, ref).stage).toBe("gate_b");
  });

  test("when Clay was read, and what is said of other plays, is shown and asks for no new yes, also of one that was cut short", async () => {
    const { f, cleanup } = await factoryAt("gate_b");
    undo.push(cleanup);
    const play = ref;
    const lost = map([LOST, never()]);
    setMap(f, lost);
    published(f, "p-live", { filters: [byPeople(NEVER)] });
    const kept = (gate: Gate) => ({ hash: reviewGate(f, play, gate).hash, shown: shownAtGate(f, loadPlay(f, play), gate), text: at(f, play, gate).sections.flatMap((s) => s.lines).map((l) => l.text).join("\n") });
    const was = { A: kept("A"), B: kept("B") };
    setMap(f, { ...lost, collectedAt: "2026-12-21T09:30:00.000Z" });
    writeFileSync(join(playDir(f, { client: "acme", id: "p-live" }), "published.json"), JSON.stringify({ publishedAt: AT, leavesOut: { filters: [], lists: [], leftIn: [] } }));
    for (const gate of ["A", "B"] as const) {
      expect(was[gate].text).not.toContain("still sending");
      const now = kept(gate);
      expect(now.text).toContain("Clay was read for it on 2026-12-21 at 09:30 UTC");
      expect(now.text).toContain("doesn't leave them all out: acme/p-live.");
      expect(now.hash).toBe(was[gate].hash);
      expect(changedParts(was[gate].shown, now.shown, null)).toEqual([]);
    }
    setMap(f, before);
    for (const gate of ["A", "B"] as const) expect(changedParts(was[gate].shown, kept(gate).shown, null)).toContain(MAP_SAYS);
  });

  describe("Publish looks at it once more before anything goes live", () => {
    const scripted = new ScriptedRunner("lookalikes");
    const file = (f: Factory) => join(playDir(f, ref), "published.json");
    const status = (f: Factory) => loadPlay(f, ref).statusMessage ?? "";
    const yes = (f: Factory) => decideConfirmed(f, ref, { gate: "B", decision: "approved", ackNoStandards: true, acceptUnverified: "The twin has no holdout data" });
    async function approvedOn(m: AudienceMap | null) {
      const { f, cleanup } = await factoryAt("gate_b");
      undo.push(cleanup);
      if (m) setMap(f, m);
      reviewGate(f, ref, "B");
      yes(f);
      expect(loadPlay(f, ref).stage).toBe("publish");
      return f;
    }
    const sent = (f: Factory) => readFileSync(join(f.root, "clients/acme/ledger.jsonl"), "utf8").split("\n").filter((l) => l.includes('"workflows","publish"')).length;

    test("one that says something else of this play sends it back to Gate B, and the next yes publishes", async () => {
      const f = await approvedOn(before);
      setMap(f, after);
      const back = await advance(f, ref, { runner: scripted });
      expect(back).toMatchObject({ stage: "gate_b", status: "gate" });
      expect(status(f)).toStartWith("Publish came back and published nothing, because your approval doesn't cover this: what the client's audience map says now of whom this play leaves out. Gate B lists it.");
      // git takes the play's status, and a line of the map can name who opted out.
      expect(status(f)).not.toContain(CHANGED);
      expect([existsSync(file(f)), sent(f)]).toEqual([false, 0]);
      expect(where(f, ref, "B", CHANGED)).toEqual(MARKED);
      reviewGate(f, ref, "B");
      yes(f);
      expect(await advance(f, ref, { runner: scripted })).toMatchObject({ stage: "document", status: "done" });
      expect(existsSync(file(f))).toBe(true);
    });

    test("a yes an earlier gw recorded, without what the map said, comes back once", async () => {
      const f = await approvedOn(before);
      const path = approvalPath(f, ref, "B");
      const { mac: _, shown: __, ...old } = JSON.parse(readFileSync(path, "utf8"));
      writeFileSync(path, JSON.stringify(signRecord(f.root, old)));
      expect(await advance(f, ref, { runner: scripted })).toMatchObject({ stage: "gate_b", status: "gate" });
      expect(sent(f)).toBe(0);
    });

    const GONE = "Publish came back and published nothing, because your approval doesn't cover this: the client's audience map is gone, so nothing shows whom this play fails to leave out.";
    const NO_MAP = "this client has no audience map (gw client audience map acme)";
    const short = (f: Factory) => audienceMapAtGate(f, loadPlay(f, ref), "B").short;
    const compared = (f: Factory) => audienceMapAtGate(f, loadPlay(f, ref), "B").lines.filter((l) => l.own !== null).map((l) => l.text);
    const drop = (f: Factory) => rmSync(join(f.root, MAP));
    /** Back at Gate B with nothing sent, and then a yes to what it shows now publishes. */
    async function backOnce(f: Factory, why: string, atGate: () => void) {
      expect(await advance(f, ref, { runner: scripted })).toMatchObject({ stage: "gate_b", status: "gate" });
      expect(status(f)).toStartWith(why);
      expect([existsSync(file(f)), sent(f)]).toEqual([false, 0]);
      atGate();
      reviewGate(f, ref, "B");
      yes(f);
      await publishes(f);
    }
    async function publishes(f: Factory) {
      expect(await advance(f, ref, { runner: scripted })).toMatchObject({ stage: "document", status: "done" });
      expect(existsSync(file(f))).toBe(true);
    }
    /** Nobody is in either group, so the gate has nothing to say of this play. */
    const clean = map([customers({ cut: cut("companies", CUST, 0, "Active Customer"), parts: undefined }), never({ cut: cut("people", NEVER, 0, "Do Not Contact"), parts: undefined })]);
    const held = (why: string, id: string) => {
      const c = cut("people", and(person(id, "True")), 3, why);
      return map([customers(), never({ cut: c, parts: [{ cut: c, alone: 3 }] })]);
    };

    test("a map with nothing to say that is deleted after the yes sends it back, and Gate B says that there is none", async () => {
      const f = await approvedOn(clean);
      expect([compared(f), short(f)]).toEqual([[], []]);
      drop(f);
      await backOnce(f, GONE, () => {
        expect(where(f, ref, "B", NO_MAP)).toEqual(MARKED);
        expect(short(f)).toEqual(["who opted out can't be told here"]);
      });
    });

    test("a map with people this play misses that is deleted after the yes leaves the line and the row that say so", async () => {
      const f = await approvedOn(before);
      expect(short(f)).toEqual(["12 people who opted out aren't left out"]);
      drop(f);
      await backOnce(f, GONE, () => {
        expect(where(f, ref, "B", NO_MAP)).toEqual(MARKED);
        expect(gateLines(at(f, ref, "B")).map((l) => l.text).join("\n")).toContain("this client has no audience map");
        expect(problemRows(at(f, ref, "B"), 100).join("\n")).toContain("who opted out can't be told here");
      });
    });

    test("another list of as many people sends it back, with the same words on screen", async () => {
      const f = await approvedOn(held("Legal hold", "audf_legal"));
      const was = compared(f);
      expect(was.join("\n")).toContain("doesn't leave out never contact: 3 people");
      setMap(f, held("Court order", "audf_court"));
      expect(compared(f)).toEqual(was);
      await backOnce(f, "Publish came back and published nothing, because your approval doesn't cover this: what the client's audience map says now of whom this play leaves out.", () => {});
    });

    test("no map, one with nothing to say and one gw can't read are three different ones", async () => {
      const { f, cleanup } = await factoryAt("gate_b");
      undo.push(cleanup);
      const print = (m: AudienceMap | string) => (setMap(f, m), audienceMapAtGate(f, loadPlay(f, ref), "B").print);
      const prints = [audienceMapAtGate(f, loadPlay(f, ref), "B").print, print(clean), print("{"), print(before)];
      expect(new Set(prints).size).toBe(4);
      expect(prints).not.toContain(null);
    });

    for (const [what, m] of [["nothing changed", before], ["nothing changed and the map has nothing to say", clean], ["the client never had a map", null]] as const) {
      test(`when ${what} it publishes without a stop`, async () => {
        await publishes(await approvedOn(m));
      });
    }

    for (const [what, m] of [["with a map", before], ["whose map has nothing to say", clean], ["that never had one", null]] as const) {
      test(`a yes an earlier gw recorded without the map, for a client ${what}, comes back once and says why`, async () => {
        const f = await approvedOn(m);
        const path = approvalPath(f, ref, "B");
        const { mac: _, ...old } = JSON.parse(readFileSync(path, "utf8"));
        delete old.shown[MAP_SAYS];
        writeFileSync(path, JSON.stringify(signRecord(f.root, old)));
        await backOnce(f, "Publish came back and published nothing, because your approval doesn't cover this: what the client's audience map says of whom this play leaves out. An earlier Greenware recorded your approval without it", () => {});
      });
    }

    test("a later reading that says the same of this play publishes it", async () => {
      const f = await approvedOn(before);
      setMap(f, { ...before, collectedAt: "2026-12-21T09:30:00.000Z" });
      published(f, "p-live");
      expect(await advance(f, ref, { runner: scripted })).toMatchObject({ stage: "document", status: "done" });
    });

    test("a version that is live already is recorded, whatever the map says since", async () => {
      const f = await approvedOn(before);
      await advance(f, ref, { runner: scripted });
      const once = sent(f);
      expect(once).toBeGreaterThan(0);
      // As a gw killed after Clay's answer leaves it.
      rmSync(file(f));
      savePlay(f, { ...loadPlay(f, ref), stage: "publish", status: "ready" });
      setMap(f, after);
      expect(await advance(f, ref, { runner: scripted })).toMatchObject({ stage: "document", status: "done" });
      expect([existsSync(file(f)), sent(f)]).toEqual([true, once]);
    });
  });
});
