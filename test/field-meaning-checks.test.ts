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
    "half, not_in, as Clay takes it": ['count from people where headcount > 5 and status not_in ("Unsubscribed")', 'leaves out "Never email"'],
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
    "every value left out with not_in": 'count from people where status not_in ("Never email", "Unsubscribed") and status is_not_null',
    "every value left out one by one": 'count from people where status != "Never email" and status != "Unsubscribed"',
    "won or lost, two whole meanings": deals('stage in ("Closed Won", "Signed", "Closed Lost")'),
    "customers with another deal open": 'count from companies where opportunities.exists(stage in ("Closed Won", "Signed")) and opportunities.exists(stage = "Demo")',
    "another value": deals('stage = "Demo"'),
    "any stage at all": deals("stage != null"),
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
    "more than the meaning, left out": ['count from companies where not opportunities.exists(stage in ("Closed Won", "Signed", "Negotiation"))', '"Negotiation"'],
  };
  for (const [name, [query, why]] of Object.entries(unsure)) test(name, () => { expect(cut(query)).toEqual([]); expect(shown()).toContain(why); });
});

describe("the CRM's own flag", () => {
  const won = MEANINGS.closed_won!;
  const agree = flagged(won, (v) => (won.values.includes(v) ? [10, 0] : [0, 10]));
  test("stands in for the values where every deal agrees", () => {
    expect(cut(deals("is_won = true"), { closed_won: agree })).toEqual([]);
    expect(shown()).toBe("");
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
    expect(shown()).toBe("");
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
