/** ORCHID-763: a plan's cuts are held to what the client's fields mean. Certain breaks are refused, unsure ones are shown at Gate A. */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkFieldMeanings, checkSettledQuestions, meaningLines } from "../src/core/field-meaning-checks.ts";
import type { Meaning } from "../src/core/field-meanings.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { loadPlay, playDir } from "../src/core/play.ts";
import type { QuestionsFile } from "../src/core/schemas.ts";
import { factoryAtGateA, wsFacts } from "./helpers.ts";

setDefaultTimeout(60_000);
let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "gw-test-")); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const meaning = (entityType: Meaning["entityType"], id: string, name: string, values: string[], others: string[] = [], over: Partial<Meaning> = {}): Meaning => ({
  entityType, field: { id, name }, values, seen: [...values, ...others].map((value) => ({ value, count: 10 })), truncated: false, blank: 0, asOf: "2026-12-01", ...over,
});
const flagged = (m: Meaning, of: (value: string) => [number, number]): Meaning => ({
  ...m,
  flag: { id: "is_won", name: "Is Won" },
  seen: m.seen.map((v) => { const [wonYes, wonNo] = of(v.value); return { ...v, wonYes, wonNo, won: wonYes === v.count ? "all" as const : wonNo === v.count ? "none" as const : "mixed" as const }; }),
});
const MEANINGS: Record<string, Meaning> = {
  closed_won: meaning("deals", "stage", "Stage", ["Closed Won", "Signed"], ["Demo", "Negotiation", "Closed Lost"]),
  closed_lost: meaning("deals", "stage", "Stage", ["Closed Lost"], ["Closed Won", "Signed", "Demo", "Negotiation"]),
  customer_value: meaning("companies", "status", "Status", ["Customer", "VIP"], ["Lead"]),
  do_not_contact_value: meaning("people", "status", "Email Status", ["Unsubscribed", "Never email"], ["OK"]),
};
function given(meanings: Record<string, Meaning> = MEANINGS): void {
  mkdirSync(join(dir, ".greenware", "context", "client"), { recursive: true });
  writeFileSync(join(dir, ".greenware", "context", "client", "field-meanings.json"), JSON.stringify({ approvedAt: "2026-12-01", meanings }));
}
const prereqs = (query: string) => writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ audiences: [{ name: "[GREENWARE] a", query }] }));
const cut = (query: string, meanings?: Record<string, Meaning>) => { given(meanings); prereqs(query); return checkFieldMeanings(dir); };
const shown = () => meaningLines(dir).join("\n");
const deals = (body: string) => `count from companies where opportunities.exists(${body})`;

describe("a cut that means it only in part is refused", () => {
  const broken: Record<string, [string, string]> = {
    "one of two values": [deals('stage = "Closed Won"'), 'leaves out "Signed"'],
    "a value added": [deals('stage in ("Closed Won", "Signed", "Demo")'), 'counts "Demo" as closed-won too'],
    "half, negated": ['count from people where status != "Unsubscribed"', 'leaves out "Never email"'],
    "half, not in": ['count from people where headcount > 5 and status not in ("Unsubscribed")', 'leaves out "Never email"'],
    "half, behind a not": ['count from people where not (status = "Unsubscribed" or status = "OK")', 'leaves out "Never email"'],
    "companies without a won deal, by half": ['count from companies where not opportunities.exists(stage = "Closed Won")', 'leaves out "Signed"'],
    "the wrong capitals": [deals('stage in ("closed won", "Signed")'), 'writes "closed won", but the stored value is "Closed Won"'],
    "the wrong capitals, negated": ['count from people where status not in ("unsubscribed", "Never email")', 'writes "unsubscribed"'],
    "two halves joined with and": [deals('stage = "Closed Won" and stage = "Signed"'), "matches nothing"],
    "two halves, each its own deal": ['count from companies where opportunities.exists(stage = "Closed Won") and opportunities.exists(stage = "Signed")', "leaves out"],
    "a company field asked of people": ['count from people where account.status = "Customer"', 'leaves out "VIP"'],
  };
  for (const [name, [query, why]] of Object.entries(broken)) test(name, () => expect(cut(query).join("\n")).toContain(why));
});

describe("a cut that means it whole, or doesn't mean it, passes with nothing to say", () => {
  const fine: Record<string, string> = {
    "every value": deals('stage in ("Signed", "Closed Won") and close_date >= today() - interval 45 day'),
    "every value, spelled out": deals('(stage = "Closed Won" or stage = "Signed") and amount > 5'),
    "every value, over two tests": 'count from companies where opportunities.exists(stage = "Closed Won") or opportunities.exists(stage = "Signed")',
    "no won deal, over two tests": 'count from companies where not opportunities.exists(stage = "Closed Won") and not opportunities.exists(stage = "Signed")',
    "every value left out": 'count from people where status not in ("Never email", "Unsubscribed")',
    "every value left out one by one": 'count from people where status != "Never email" and status != "Unsubscribed"',
    "won or lost, two whole meanings": deals('stage in ("Closed Won", "Signed", "Closed Lost")'),
    "customers with another deal open": 'count from companies where opportunities.exists(stage in ("Closed Won", "Signed")) and opportunities.exists(stage = "Demo")',
    "another value": deals('stage = "Demo"'),
    "a people field that shares the company field's id": 'count from people where status in ("Unsubscribed", "Never email") and account.status in ("Customer", "VIP")',
    "a stage's name in another field": deals('next_step = "Closed Won"'),
    "a signal's own field": 'count from companies where signals.news.exists(stage = "Closed Won")',
  };
  for (const [name, query] of Object.entries(fine)) test(name, () => { expect(cut(query)).toEqual([]); expect(shown()).toBe(""); });
});

describe("what gw can't be sure of is shown at Gate A and refuses nothing", () => {
  const unsure: Record<string, [string, string]> = {
    "a comparison gw doesn't read": [deals('stage contains "Won"'), "can't tell"],
    "a count of related records": ['count from companies where opportunities.count(stage = "Closed Won") > 0', "can't tell"],
    "a field name in quotes": ['count from people where "status" != "Unsubscribed"', "can't tell"],
    "a query that doesn't parse": ['count from companies where opportunities.exists(stage = "Closed Won"', "can't tell"],
    "a value nobody saw": [deals('stage = "Won"'), '"Won" is not a value'],
    "any stage at all": [deals("stage != null"), "isn't exactly what a person approved"],
    "more than the meaning, left out": ['count from companies where not opportunities.exists(stage in ("Closed Won", "Signed", "Negotiation"))', '"Negotiation"'],
  };
  for (const [name, [query, why]] of Object.entries(unsure)) test(name, () => { expect(cut(query)).toEqual([]); expect(shown()).toContain(why); });
});

describe("the CRM's own flag", () => {
  const won = MEANINGS.closed_won!;
  const agree = flagged(won, (v) => (won.values.includes(v) ? [10, 0] : [0, 10]));
  test("stands in for the values where every deal agrees", () => {
    expect(cut(deals("is_won = true"), { closed_won: agree })).toEqual([]);
    expect(shown()).toContain("picked the same deals as the approved values when gw last counted them (2026-12-01)");
  });
  test("a deal with no stage doesn't refuse it: Gate A is told", () => {
    expect(cut(deals("is_won = true"), { closed_won: { ...agree, blank: 1 } })).toEqual([]);
    expect(shown()).toContain('"Is Won"');
  });
  test("beside the values it adds nothing to, or completes, it is fine", () => {
    const one = (yes: Record<string, [number, number]>) => ({ closed_won: flagged(won, (v) => yes[v] ?? [0, 10]) });
    const either = deals('(stage = "Closed Won" or is_won = true) and close_date >= today() - interval 45 day');
    // "Signed" comes in by the flag, and the flag is on for no other stage.
    expect(cut(either, one({ "Closed Won": [3, 7], Signed: [10, 0] }))).toEqual([]);
    expect(shown()).toContain("picked the same deals");
    expect(cut(deals('not (stage = "Closed Won" or is_won = true)'), one({ "Closed Won": [3, 7], Signed: [10, 0] }))).toEqual([]);
    // One Demo deal is marked won, or one Signed deal isn't: then it picks other deals.
    expect(cut(either, one({ "Closed Won": [3, 7], Signed: [10, 0], Demo: [1, 9] }))).not.toEqual([]);
    expect(cut(either, one({ "Closed Won": [3, 7], Signed: [9, 1] }))).not.toEqual([]);
    // Deals with no stage may be marked won too: nothing is refused, and Gate A is told.
    expect(cut(either, { closed_won: { ...one({ "Closed Won": [3, 7], Signed: [10, 0] }).closed_won, blank: 2 } })).toEqual([]);
    expect(shown()).toContain("not every deal could be compared");
  });
  test("is refused where its counts are known to differ", () => {
    expect(cut(deals("is_won = true"), { closed_won: flagged(won, (v) => (v === "Closed Won" ? [10, 0] : v === "Signed" ? [1, 0] : [0, 10])) })[0]).toContain('cuts by "Is Won", which doesn\'t pick the same deals');
  });
});

/** Every shape a planner may write for won, lost, open and do-not-contact: refused, a line at Gate A, or proven to pick what was approved. */
describe("no cut by a settled field passes in silence unless it is proven equal", () => {
  type Deal = [value: string, count: number, won: number, closed: "all" | "none"];
  const STAGES: Deal[] = [["Closed Won", 40, 40, "all"], ["Contract Signed", 10, 10, "all"], ["Closed Lost", 30, 0, "all"], ["Demo", 20, 0, "none"], ["Legal", 5, 0, "none"]];
  const seen = (stages: Deal[]): Meaning["seen"] => stages.map(([value, count, yes, closed]) => ({ value, count, won: yes === count ? "all" : yes ? "mixed" : "none", wonYes: yes, wonNo: count - yes, closed }));
  const marks = { won: { id: "is_won", name: "Is Won" }, closed: { id: "is_closed", name: "Is Closed" } };
  const stage = (stages: Deal[], values: string[], over: object = {}) => ({ entityType: "deals", field: { id: "stage", name: "Stage" }, values, seen: seen(stages), truncated: false, blank: 0, marks, asOf: "2026-12-01", ...over }) as Meaning;
  const client = (stages = STAGES, over: object = {}): Record<string, Meaning> => ({
    closed_won: stage(stages, ["Closed Won", "Contract Signed"], { flag: marks.won, ...over }),
    closed_lost: stage(stages, ["Closed Lost"], over),
    open_deal: stage(stages, ["Demo", "Legal"], over),
    // A field of numbers: its values aren't read, and a person named the one that counts.
    do_not_contact_value: { entityType: "people", field: { id: "dnc", name: "DNC Code" }, values: ["1"], seen: [], truncated: true, blank: 0, asOf: "2026-12-01" },
  });
  const none = (body: string) => `count from companies where not opportunities.exists(${body})`;
  const people = (body: string) => `count from people where ${body}`;
  const WON = '"Closed Won", "Contract Signed"';
  const SHAPES: Array<[query: string, verdict: "refused" | "equal" | string]> = [
    // Won
    [deals(`stage in (${WON})`), "equal"],
    [none(`stage in (${WON})`), "equal"],
    [deals(`stage not in (${WON})`), "equal"],
    [deals('not (stage = "Closed Won") and not (stage = "Contract Signed")'), "equal"],
    [deals(`STAGE in (${WON}) and (amount > 9 or close_date > today())`), "equal"],
    [deals(`stage in (${WON}) and stage is not null`), "equal"],
    ['count from companies where (opportunities.exists(stage = "Closed Won") or opportunities.exists(stage = "Contract Signed")) and opportunities.exists(stage in ("Demo", "Legal"))', "equal"],
    [deals('stage != "Closed Won"'), "refused"],
    [deals(`stage in (${WON}, "Legal")`), "refused"],
    [deals('stage in ("CLOSED WON", "Contract Signed")'), "refused"],
    ['count from companies where opportunities.exists(stage in ("Closed Won", "Demo")) or opportunities.exists(stage = "Contract Signed")', "refused"],
    ['count from companies where not opportunities.exists(stage = "Closed Won") or not opportunities.exists(stage = "Contract Signed")', "refused"],
    [deals(`stage in (${WON}) or amount > 9`), "may take \"Closed Lost\""],
    [none(`stage in (${WON}) or amount > 9`), "may keep out \"Closed Lost\""],
    [deals(`not (stage in (${WON}) and amount > 9)`), "may take \"Closed Won\""],
    [`count from companies where opportunities.count(stage in (${WON})) = 0`, "can't tell"],
    // The won flag, with and without values
    [deals(`stage in (${WON}, "Legal") or is_won = true`), "refused"],
    [deals('stage = "Legal" or is_won = true'), "refused"],
    [deals('(stage = "Legal" and amount > 9) or is_won'), "refused"],
    [deals('stage = "Closed Won" and is_won = true'), "refused"],
    [none(`stage in (${WON}, "Legal") or is_won = true`), 'leaves out records with "Legal"'],
    [none('stage = "Legal" or is_won = true'), 'leaves out records with "Legal"'],
    [deals("is_won = true or amount > 9"), "may take \"Closed Lost\""],
    [none("is_won = true or amount > 9"), "may keep out \"Closed Lost\""],
    ...[deals("is_won = true"), deals("is_won"), deals("IS_WON = TRUE"), deals("is_won != false"), deals("is_won = false"), deals("not is_won"), deals("is_won != true"), none("is_won = true"), deals('stage = "Closed Won" or is_won = true'), none('stage = "Closed Won" or is_won = true'), 'count from companies where opportunities.exists(stage = "Closed Won") or opportunities.exists(is_won = true)', 'count from companies where not opportunities.exists(stage = "Closed Won") and not opportunities.exists(is_won = true)', "count from opportunities where is_won = true"].map((q): [string, string] => [q, "last counted them (2026-12-01)"]),
    [deals("is_won is null"), 'leaves out "Closed Won"'],
    [deals("is_won is not null"), 'takes "Closed Won", "Contract Signed", "Closed Lost"'],
    [deals(`stage in (${WON}) and is_won = false`), 'leaves out "Closed Won"'],
    [deals('is_won = "true"'), "can't tell"],
    ["count from companies where opportunities.count(is_won = true) = 0", "can't tell"],
    ["count from companies where opportunities.exists(is_won = true", "can't tell"],
    // Lost
    [deals('stage = "Closed Lost"'), "equal"],
    [deals('stage != "Closed Lost"'), "equal"],
    [deals(`(stage in (${WON}) and amount > 9) or stage = "Closed Lost"`), "equal"],
    [deals("is_closed = true and is_won = false"), "last counted them (2026-12-01)"],
    [deals(`is_closed = true and stage not in (${WON})`), "last counted them (2026-12-01)"],
    // Open
    [deals('stage in ("Demo", "Legal")'), "equal"],
    [deals(`stage not in (${WON}, "Closed Lost")`), "equal"],
    [deals(`not (stage in (${WON}) or stage = "Closed Lost")`), "equal"],
    [deals('stage = "Demo"'), 'leaves out "Closed Won", "Contract Signed", "Closed Lost", "Legal"'],
    ...[deals("is_closed = false"), deals("not is_closed"), deals("is_closed != true"), deals("is_closed = true"), none("is_closed = false")].map((q): [string, string] => [q, "last counted them (2026-12-01)"]),
    [deals("is_closed is null"), 'leaves out "Closed Won"'],
    ["count from companies where opportunities.count(is_closed = false) > 0", "can't tell"],
    [deals("stage is null"), "takes records with nothing there"],
    [deals("stage is not null"), "leaves out records with nothing there"],
    // Do not contact
    [people("dnc != 1"), "equal"],
    [people("not dnc = 1"), "equal"],
    [people("dnc is null or dnc != 1"), "equal"],
    [people("dnc != 2"), 'takes "1"'],
    ["count from companies where people.exists(dnc != 2)", 'takes "1"'],
    [people("dnc = 0"), 'takes "0"'],
    [people("dnc in (1, 2)"), 'takes "1", "2"'],
    [people("dnc not in (1, 2)"), 'leaves out "1", "2"'],
    [people("dnc != 1 or amount > 3"), 'may take "1"'],
    [people("dnc is null"), "takes records with nothing there"],
    [people("dnc is not null"), 'takes "1"'],
    [people("dnc < 1"), "can't tell"],
    [people("dnc != true"), "can't tell"],
    ["count from companies where people.count(dnc = 1) = 0", "can't tell"],
  ];
  for (const [query, verdict] of SHAPES) {
    test(`${query.replace(/^count from companies where /, "")}: ${verdict}`, () => {
      const refused = cut(query, client());
      const lines = shown();
      if (verdict === "refused") return expect(refused).not.toEqual([]);
      expect(refused).toEqual([]);
      if (verdict === "equal") expect(lines).toBe("");
      else expect(lines).toContain(verdict);
    });
  }

  test("2,000 random cuts: silence always means equal, and nothing equal is refused", () => {
    let seed = 763;
    const pick = <T>(of: readonly T[]): T => { seed = (seed * 48271) % 2147483647; return of[seed % of.length]!; };
    interface Row { stage: string; won: boolean; closed: boolean; big: boolean }
    type Made = { text: string; holds: (r: Row) => boolean; flag: boolean };
    const names = STAGES.map(([value]) => value);
    const atom = (): Made => {
      const kind = pick(["in", "in", "in", "not in", "won", "closed", "amount"] as const);
      if (kind === "amount") return { text: "amount > 9", holds: (r) => r.big, flag: false };
      if (kind === "won" || kind === "closed") { const on = pick([true, false]); return { text: `is_${kind} = ${on}`, holds: (r) => r[kind] === on, flag: true }; }
      const values = pick([names.slice(0, 2), names.slice(0, 2), names.slice(2, 3), names.slice(3), [pick(names)], [pick(names), pick(names)]]);
      return { text: `stage ${kind} (${values.map((v) => `"${v}"`).join(", ")})`, holds: (r) => values.includes(r.stage) === (kind === "in"), flag: false };
    };
    const tree = (deep: number): Made => {
      const kind = deep ? pick(["and", "or", "not", "atom"] as const) : "atom";
      if (kind === "atom") return atom();
      const a = tree(deep - 1);
      if (kind === "not") return { ...a, text: `not (${a.text})`, holds: (r) => !a.holds(r) };
      const b = tree(deep - 1);
      return { text: `(${a.text}) ${kind} (${b.text})`, holds: (r) => (kind === "and" ? a.holds(r) && b.holds(r) : a.holds(r) || b.holds(r)), flag: a.flag || b.flag };
    };
    const meanings = client();
    const groups = [["Closed Won", "Contract Signed"], ["Closed Lost"], ["Demo", "Legal"]];
    const row = (value: string, big: boolean): Row => { const [, , won, closed] = STAGES.find(([v]) => v === value)!; return { stage: value, won: won > 0, closed: closed === "all", big }; };
    const tally = { equal: 0, refused: 0, line: 0 };
    for (let i = 0; i < 2000; i++) {
      const { text, holds, flag } = tree(3);
      const refused = cut(deals(text), meanings).length > 0;
      const silent = !refused && shown() === "";
      const takes = [true, false].map((big) => groups.map((g) => g.map((v) => holds(row(v, big)))));
      const whole = takes.every((of) => of.every((g) => new Set(g).size === 1));
      const someOut = groups.some((_, g) => takes.every((of) => of[g]!.every((x) => !x)));
      if (silent && (/stage/.test(text) || flag)) expect([text, whole && someOut && !flag]).toEqual([text, true]);
      // Exactly the won deals, whatever their size, is what was approved, however it is written.
      const won = takes.every((of) => of[0]!.every(Boolean) && !of[1]![0] && of[2]!.every((x) => !x));
      if (won) expect([text, refused]).toEqual([text, false]);
      tally[refused ? "refused" : silent ? "equal" : "line"]++;
    }
    for (const n of Object.values(tally)) expect(n).toBeGreaterThan(100);
  });

  test("a flag that gw counted again since is judged by the newer counts, and Gate A says so", () => {
    const counted = { seen: seen([STAGES[0]!, STAGES[1]!, STAGES[2]!, ["Demo", 20, 6, "none"], STAGES[4]!]), truncated: false, blank: 0, asOf: "2026-12-20" };
    for (const q of [deals('stage = "Closed Won" or is_won = true'), deals("is_won = true"), none("is_won = true"), deals("is_won = false")]) {
      expect(cut(q, client(STAGES, { counted }))).toEqual([]);
      expect(shown()).toContain('no longer picks the deals a person approved');
      expect(shown()).toContain('on 2026-12-20, "Is Won" is on for 6 of 20 "Demo" deals');
    }
    // The values themselves don't move with the counts, and a stage that was closed since isn't open any more.
    expect(cut(deals(`stage in (${WON})`), client(STAGES, { counted }))).toEqual([]);
    expect(shown()).toBe("");
    cut(deals("is_closed = false"), client(STAGES, { counted: { ...counted, seen: seen([...STAGES.slice(0, 4), ["Legal", 5, 0, "all"]]) } }));
    expect(shown()).toContain('leaves out "Closed Won", "Contract Signed", "Closed Lost", "Legal"');
    // It disagreed when it was approved, and agrees now: no reason to refuse it, but one to look.
    expect(cut(deals("is_won = true"), client([STAGES[0]!, STAGES[1]!, STAGES[2]!, ["Demo", 20, 6, "none"], STAGES[4]!], { counted: { ...counted, seen: seen(STAGES) } }))).toEqual([]);
    expect(shown()).toContain("didn't when a person approved them");
  });

  test("a closed stage in no meaning is named wherever a cut keeps won deals out", () => {
    const signed = client([...STAGES, ["Signed", 9, 0, "all"]]);
    for (const q of [none(`stage in (${WON})`), deals(`stage not in (${WON})`), deals(`stage not in (${WON}, "Closed Lost")`), deals("is_won = false"), none("is_won = true")]) {
      expect(cut(q, signed)).toEqual([]);
      expect(shown()).toContain('treats deals at "Signed" (9) as not won');
    }
    cut(deals(`stage in (${WON})`), signed);
    expect(shown()).toBe("");
  });
});

describe("where a cut is written", () => {
  const plan = (body: string) => { given(); writeFileSync(join(dir, "plan.md"), body); };
  const half = 'count from companies where opportunities.exists(stage = "Closed Won")';
  test("a query in a fenced block is held to the meanings", () => {
    plan(`## Audiences\n\n\`\`\`sql\ncount from companies\nwhere opportunities.exists(stage = "Closed Won")\n\`\`\`\n`);
    expect(checkFieldMeanings(dir).join("\n")).toContain('plan.md leaves out "Signed"');
    plan(`## Build steps\n\n1. Count it\n   \`\`\`json\n   ${JSON.stringify({ query: half })}\n   \`\`\`\n`);
    expect(checkFieldMeanings(dir).join("\n")).toContain('plan.md leaves out "Signed"');
    plan(`## Primitives\n1. \`gw clay audiences records search-count --query '${half}'\`\n`);
    expect(checkFieldMeanings(dir).join("\n")).toContain('plan.md leaves out "Signed"');
  });
  test("one a risk only talks about is a line at Gate A", () => {
    plan(`## Risks\n- We looked at \`${half}\` and dropped it.\n`);
    expect(checkFieldMeanings(dir)).toEqual([]);
    expect(shown()).toContain('leaves out "Signed"');
  });
});

describe("a saved audience a plan reuses", () => {
  const reuse = (filter: unknown) => {
    given();
    const audience = { id: "audseg_won1", name: "Won accounts", description: null, filter, count: 5 };
    writeFileSync(join(dir, ".greenware", "context", "client", "workspace.json"), JSON.stringify(wsFacts({ audiences: { companies: [audience] } })));
    writeFileSync(join(dir, "plan.md"), "## Audiences\n| Role | Audience | Name | Origin | Expected | Justification |\n| --- | --- | --- | --- | --- | --- |\n| source | Won accounts (audseg_won1) | audience.source.won | existing | ~5 | recipe |\n");
  };
  test("whose filter compares a field with a meaning is a line at Gate A, with the filter", () => {
    reuse({ type: "GroupOp", combinationMode: "And", items: [{ type: "Text", key: "stage", operator: "is", value: "Closed Won" }] });
    expect(checkFieldMeanings(dir)).toEqual([]);
    expect(shown()).toContain('plan.md reuses "Won accounts" (audseg_won1)');
    expect(shown()).toContain('"Closed Won"');
    expect(shown()).toContain("can't tell");
  });
  test("whose filter was never read is one too, and one about something else isn't", () => {
    reuse(null);
    expect(shown()).toContain("audseg_won1");
    reuse({ type: "Text", key: "industry", operator: "is", value: "SaaS" });
    expect(shown()).toBe("");
  });
});

describe("a play may mean something else only by saying so, where the person approving reads it", () => {
  const half = deals('stage = "Closed Won"');
  const risks = (line: string) => writeFileSync(join(dir, "plan.md"), `## Risks\n${line}\n\n## Build steps\n1. Go\n`);
  test("naming the meaning in spec.md or in passing turns nothing off", () => {
    given(); prereqs(half);
    writeFileSync(join(dir, "spec.md"), "## Scope\n- Departs from `fields.closed_won`: signed but unpaid deals are left out.\n");
    expect(checkFieldMeanings(dir)).toHaveLength(1);
    risks("- We use `fields.closed_won` as the client approved it, all of it.");
    expect(checkFieldMeanings(dir)).toHaveLength(1);
    risks("- Departs from `fields.closed_won`:");
    expect(checkFieldMeanings(dir)).toHaveLength(1);
    risks("```\n- Departs from `fields.closed_won`: signed but unpaid deals are left out.\n```");
    expect(checkFieldMeanings(dir)).toHaveLength(1);
  });
  test("its own line under Risks does, and Gate A shows it with what it leaves out", () => {
    given(); prereqs(half);
    risks("- Departs from `fields.closed_won`: signed but unpaid deals are left out on purpose.");
    expect(checkFieldMeanings(dir)).toEqual([]);
    expect(shown()).toContain("signed but unpaid deals are left out on purpose");
    expect(shown()).toContain('leaves out "Signed"');
  });
  test("a saved segment, which has no plan, says it in segment.json", () => {
    given();
    const segment = (over: object) => writeFileSync(join(dir, "segment.json"), JSON.stringify({ query: half, ...over }));
    segment({});
    expect(checkFieldMeanings(dir)[0]).toContain("departsFrom");
    segment({ departsFrom: { "fields.closed_won": "signed but unpaid deals are left out on purpose" } });
    expect(checkFieldMeanings(dir)).toEqual([]);
    expect(shown()).toContain("signed but unpaid deals are left out on purpose");
  });
  test("the person sees both among Gate A's own lines", async () => {
    const t = await factoryAtGateA();
    try {
      const play = loadPlay(t.f, { client: "acme", id: "p-01" });
      dir = playDir(t.f, play);
      given();
      const whole = JSON.parse(readFileSync(join(dir, "prereqs.json"), "utf8"));
      writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ ...whole, audiences: [{ entityType: "companies", name: "[GREENWARE] a", description: "won", role: "source", query: half, filter: { type: "GroupOp", combinationMode: "And", items: [] } }] }));
      writeFileSync(join(dir, "plan.md"), readFileSync(join(dir, "plan.md"), "utf8").replace("## Risks\n", "## Risks\n- Departs from `fields.closed_won`: signed but unpaid deals are left out on purpose.\n"));
      const lines = gateReviewLines(t.f, play, "A").map((l) => l.text).join("\n");
      expect(lines).toContain("signed but unpaid deals are left out on purpose");
    } finally {
      t.cleanup();
    }
  });
});

test("Clarify may ask how far back to look; only what a meaning is stays settled", () => {
  given();
  const ask = (question: string) => checkSettledQuestions(dir, { round: 1, questions: [{ id: "Q1", question, why: "w", default: "d", source: "human", priority: "P1", status: "open" }] } as QuestionsFile);
  for (const q of ["Which stage counts as closed-won?", "What does closed-won mean here?", "How do you define a closed won deal?", "What values mark do not contact?"]) expect(ask(q)).toHaveLength(1);
  for (const q of ["Which closed-won deals count: the last 45 days, or all time?", "What closed-won window counts, 45 days or a quarter?", "How many closed-won deals should each run take?", "Which closed-won deals count: all of them, or only those over $10k?"]) expect(ask(q)).toEqual([]);
});
