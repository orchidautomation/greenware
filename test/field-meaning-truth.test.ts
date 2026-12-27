/** ORCHID-763: what a Gate A line says of a cut, against who the simulated workspace really gives for the same query. */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type FieldsOf, RECORDS, runQuery } from "../src/clay/twin-records.ts";
import { checkFieldMeanings, meaningLines } from "../src/core/field-meaning-checks.ts";
import type { Meaning } from "../src/core/field-meanings.ts";

setDefaultTimeout(60_000);
let dir: string;
const records = { ...RECORDS };
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "gw-test-")); mkdirSync(join(dir, ".greenware", "context", "client"), { recursive: true }); });
afterEach(() => { Object.assign(RECORDS, records); rmSync(dir, { recursive: true, force: true }); });

type Role = "source" | "suppression";
/** Everything a person or the planner is told about one cut. */
function told(meanings: Record<string, Meaning>, query: string, role: Role): string {
  writeFileSync(join(dir, ".greenware", "context", "client", "field-meanings.json"), JSON.stringify({ approvedAt: "2026-12-01", meanings }));
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ audiences: [{ name: "a", role, query }] }));
  return [...checkFieldMeanings(dir), ...meaningLines(dir)].join("\n");
}
const meaning = (entityType: Meaning["entityType"], id: string, name: string, values: string[], others: string[], over: Partial<Meaning> = {}): Meaning => ({
  entityType, field: { id, name }, values, seen: [...values, ...others].map((value) => ({ value, count: 10 })), truncated: false, blank: 0, asOf: "2026-12-01", ...over,
});
/** The same cuts on every run. */
const random = (seed: number) => <T>(of: readonly T[]): T => { seed = (seed * 48271) % 2147483647; return of[seed % of.length]!; };
type Pick = ReturnType<typeof random>;
const tree = (pick: Pick, atom: () => string, deep: number): string => {
  const kind = deep ? pick(["and", "or", "not", "atom", "atom"] as const) : "atom";
  return kind === "atom" ? atom() : kind === "not" ? `not (${tree(pick, atom, deep - 1)})` : `(${tree(pick, atom, deep - 1)}) ${kind} (${tree(pick, atom, deep - 1)})`;
};

/** Every mix of what the field says, a title and a region, at companies of every kind. */
const FLAGS = [true, false, null];
function everyPerson(): FieldsOf {
  const companies = FLAGS.map((flag, i) => ({ id: 101 + i, fields: { domain: `c${i}.example`, flag } }));
  const people = companies.flatMap((c) => FLAGS.flatMap((flag) => ["CEO", "VP"].flatMap((title) => ["EMEA", "US"].map((region) => ({ company_domain: c.fields.domain, flag, title, region })))));
  Object.assign(RECORDS, { companies, people: people.map((fields, i) => ({ id: i + 1, fields })) });
  return () => new Map([["flag", "boolean"]]);
}

for (const means of ["true", "false"] as const) test(`1,000 random cuts by a yes/no field where ${means === "true" ? "yes" : "no"} means do not contact: a line says they get in when some do, and only then`, () => {
  const fieldsOf = everyPerson();
  const pick = random(means === "true" ? 71 : 72);
  const dnc = { do_not_contact_value: meaning("people", "flag", means === "true" ? "Opted Out" : "OK to contact", [means], [means === "true" ? "false" : "true"], { yesNo: true }) };
  const atom = () => pick(["flag = true", "flag = false", "flag != true", "flag != false", "flag is_null", "flag is_not_null", 'title = "CEO"', 'region = "EMEA"']);
  const tally = { silent: 0, whole: 0, part: 0, takes: 0 };
  for (let i = 0; i < 1000; i++) {
    const [where, role] = [tree(pick, atom, 3), pick<Role>(["source", "suppression"])];
    if (!where.includes("flag")) continue;
    const query = `count from people where ${where}`;
    const text = told(dnc, query, role);
    const inCut = new Set(runQuery(query, fieldsOf).ids);
    // A blank is no: Clay answers the two alike, and so do the people it may not contact.
    const holding = (value: boolean) => RECORDS.people.filter((r) => (r.fields.flag === true) === value);
    const reached = (value: boolean) => holding(value).filter((r) => inCut.has(r.id) === (role === "source")).length;
    const [all, others] = [holding(means === "true").length, holding(means !== "true").length];
    const [blocked, fine] = [reached(means === "true"), reached(means !== "true")];
    const [part, whole] = [/lets in do-not-contact people in part/.test(text), /lets in people a person approved as do not contact/.test(text)];
    const is = [query, role, text];
    const nobody = /keeps nobody out/.test(text);
    if (nobody) expect([...is, blocked, fine]).toEqual([...is, all, others]);
    if (!text) expect([...is, blocked]).toEqual([...is, 0]);
    if (part) expect([...is, blocked > 0 && blocked < all]).toEqual([...is, true]);
    if (whole) expect([...is, blocked > 0 && fine / others <= blocked / all]).toEqual([...is, true]);
    // Said to be taken or kept out by its answer: the ones it names, and nobody else.
    const by = /(takes|keeps out) people whose "[^"]+" is (yes|no, or not filled in)\./i.exec(text);
    if (by && !part) for (const value of [true, false]) {
      const [says, more] = [new RegExp(`\\b${value ? "yes" : "no, or not filled in"}\\b`).test(by[2]!), /other conditions/.test(text)];
      expect([...is, value, role === "source" ? reached(value) > 0 : reached(value) < holding(value).length]).toEqual([...is, value, says]);
      if (role === "suppression" && says && !more) expect([...is, value, reached(value)]).toEqual([...is, value, 0]);
    }
    // Whoever may not be contacted and gets in is in the text.
    if (blocked) expect([...is, part || whole || !!by || nobody || /any people|nothing by its values|matches nothing/.test(text)]).toEqual([...is, true]);
    tally[!text ? "silent" : part ? "part" : whole ? "whole" : "takes"]++;
  }
  for (const n of Object.values(tally)) expect(n).toBeGreaterThan(20);
});

test("1,500 random cuts with conditions beside the exists: what a line says is kept out never gets in, and what gets in only in part does both", () => {
  // Globex (102) has one deal, which is won, and Initech (103) has none. Each is seen in every region and size.
  const worlds = ["EMEA", "US"].flatMap((region) => [50, 500].map((size) => records.companies.map((c) => ({ ...c, fields: { ...c.fields, region, size } }))));
  const pick = random(73);
  const flag = { id: "is_won", name: "Is Won" };
  const seen: Meaning["seen"] = [{ value: "Closed Won", count: 2, won: "all", wonYes: 2, wonNo: 0 }, { value: "Rejected", count: 1, won: "none", wonYes: 0, wonNo: 1 }];
  const deals = { closed_won: meaning("deals", "stage", "Stage", ["Closed Won"], [], { seen, flag }), closed_lost: meaning("deals", "stage", "Stage", ["Rejected"], [], { seen }) };
  const inside = () => pick(['stage = "Closed Won"', 'stage = "Closed Won"', 'stage in ("Closed Won", "Rejected")', 'stage = "Rejected"', 'stage != "Closed Won"', "amount > 20000", "amount > 9", "is_won = true"]);
  const beside = () => pick(['region = "EMEA"', "size > 100", 'not region = "EMEA"']);
  const tally = { silent: 0, kept: 0, part: 0, takes: 0 };
  for (let i = 0; i < 1500; i++) {
    const exists = `${pick(["", "", "not "])}opportunities.exists(${tree(pick, inside, 1)})`;
    const outer = pick([() => "", () => ` and ${beside()}`, () => ` or ${beside()}`, () => ` and (${beside()} or ${beside()})`, () => ` and ${beside()} and ${beside()}`])();
    const [query, role] = [`count from companies where ${exists}${outer}`, pick<Role>(["source", "suppression", "suppression"])];
    const text = told(deals, query, role);
    const reached = (id: number) => worlds.map((companies) => { Object.assign(RECORDS, { companies }); return runQuery(query).ids.includes(id) === (role === "source"); });
    const [won, none] = [reached(102), reached(103)];
    const is = [query, role, text];
    const part = /lets in ("[^:]*?") in part/.exec(text)?.[1]?.includes('"Closed Won"') ?? false;
    const nobody = /keeps nobody out/.test(text);
    if (nobody) expect([...is, won.includes(false) || none.includes(false)]).toEqual([...is, false]);
    const kept = !part && /keeps out [^.]*"Closed Won"[^.]*/i.exec(text)?.[0];
    if (kept && !/any value but/.test(kept)) { expect([...is, won.includes(true)]).toEqual([...is, false]); tally.kept++; }
    // The size of the one deal is what it is; only the region and the company's size vary here.
    if (part && !/amount/.test(query)) { expect([...is, new Set(won).size]).toEqual([...is, 2]); tally.part++; }
    if (!/amount/.test(query) && (role === "suppression") !== exists.startsWith("not ") && /exists\((?:stage (?:=|in) [^)]*"Closed Won"[^)]*\)?|is_won = true)\)/.test(exists) && won.includes(true)) expect([...is, part || nobody]).toEqual([...is, true]);
    if (/takes "Closed Won" only/i.test(text) && !/other conditions/.test(text)) { expect([...is, none.includes(true)]).toEqual([...is, false]); tally.takes++; }
    if (!text) { if (role === "suppression" && /"Closed Won"/.test(query)) expect([...is, won.includes(true)]).toEqual([...is, false]); tally.silent++; }
  }
  for (const n of Object.values(tally)) expect(n).toBeGreaterThan(20);
});
