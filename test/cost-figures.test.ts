import { expect, test } from "bun:test";
import { costFigureErrors, opsCosts } from "../src/core/cost-figures.ts";

// A client brief's cost is held against ops.md (ORCHID-784): a figure that isn't there, or one that lost its "at least"
// or its "not known", goes back to the agent. What ops.md says, in other words or copied, passes.

const ops = (live: string[]) => `# Operations\n\n- Workflow: wf_1\n- Measured credits per run: 14 credits (3 data + 11 action), the mean of 3 completed test runs, the costliest 16\n${live.length ? `- What it costs once live:\n${live.map((l) => `  - ${l}\n`).join("")}` : ""}\n## Watch it\n\n- 99 credits, somewhere else\n`;
const WHOLE = ops([
  "One record: about 14 to 16 credits. The upper figure is the costliest test run, 16 a record",
  "One scheduled pass: about 560 to 640 credits, for the 40 companies the audience holds today",
  "A month, once it is on: about 2,433 to 2,781 credits, every week for the 40 companies the audience holds today. The plan counts on 33 runs a month",
]);
const LEAST = ops([
  "One record: at least 16 credits. Clay gave no estimate of the whole draft",
  "One scheduled pass: at least 640 credits, for the 40 companies the audience holds today. Clay gave no estimate of the whole draft",
  "A month, once it is on: at least 2,781 credits, every week for the 40 companies the audience holds today. Clay gave no estimate of the whole draft",
]);
const NO_MONTH = ops([
  "One record: about 14 to 16 credits",
  "One scheduled pass: not known, because the draft doesn't say which audience it takes them from. Open its trigger in Clay to see which audience it runs on",
  "A month, once it is on: can't be told, because the draft doesn't say which audience it takes them from",
]);
const NOT_MEASURED = "# Operations\n\n- Measured credits per run: not measured (no whole test run of this draft has completed)\n- What it costs once live:\n  - Not known, because no whole test run of this draft has completed\n";
const errors = (record: string, text: string, heading = "## Cost") => costFigureErrors("b.md", `# T\n\n${heading}\n${text}\n\n## Next\nNothing.\n`, record);
const UNSAID = " What a month costs isn't known.";

test("ops.md is read by its own lines", () => {
  expect(opsCosts(WHOLE)).toMatchObject({ tests: [14, 3, 11, 16], live: { record: { low: 14, high: 16, atLeast: false }, pass: { low: 560, high: 640 }, month: { low: 2433, high: 2781 } } });
  expect(opsCosts(LEAST).live).toMatchObject({ month: { low: 2781, high: 2781, atLeast: true } });
  expect(opsCosts(NO_MONTH).live).toMatchObject({ pass: null, month: null });
  expect(opsCosts(NOT_MEASURED)).toMatchObject({ tests: [], live: { record: null, month: null } });
  expect([...opsCosts(WHOLE).numbers]).not.toContain(99);
});

test("what ops.md says passes, copied or in the brief's own words", () => {
  for (const [record, text] of [
    ...[WHOLE, LEAST, NO_MONTH].map((o) => [o, o.split("\n").filter((l) => /credits|known|told/.test(l) && !/somewhere/.test(l)).join("\n")]),
    [WHOLE, "Each closed-won deal costs about 14 to 16 credits, and a month about 2,433 to 2,781 credits."],
    [WHOLE, "Up to 16 credits per deal, up to 2,781 credits a month."],
    [WHOLE, "In the tests a deal cost 14 credits on average (3 data credits and 11 action credits)."],
    [WHOLE, "The weekly run costs 560–640 credits for the 40 companies in the audience."],
    [WHOLE, "**2433 to 2781** credits a month, for 33 runs a month."],
    [WHOLE, "Credits a month: 2,433 to 2,781"],
    [WHOLE, "| What | Credits |\n|---|---|\n| One deal | 14 to 16 |\n| A month | 2,433 to 2,781 |"],
    [WHOLE, "| Per deal | Per month |\n|---|---|\n| 14 to 16 credits | 2,433 to 2,781 credits |"],
    [WHOLE, "About 2,433 to 2,781 credits a month, inside the client's budget of 5,000 credits a month."],
    [WHOLE, "The client set a 5,000 credit budget. Test spend before go-live is capped at 500 credits for the whole play."],
    [WHOLE, "Most of it is the contact lookup for the 10 accounts a seed gets; lowering the per-seed cap lowers it."],
    [LEAST, "At least 16 credits per deal and at least 2,781 credits a month."],
    [LEAST, "A month comes to 2,781 credits or more, a deal to 16+ credits."],
    [LEAST, "A deal cost 14 credits on average in the tests. Once live it is at least 16 credits a deal."],
    [NO_MONTH, `A deal costs about 14 to 16 credits.${UNSAID}`],
    [NO_MONTH, "A deal costs about 14 to 16 credits. Nobody can say what a month comes to: it can't be told until the audience is known."],
    [NOT_MEASURED, "Not measured: no whole test run has completed."],
  ] as [string, string][]) expect([text, errors(record, text)]).toEqual([text, []]);
});

test("a figure that isn't in ops.md is refused, wherever it stands and however it is written", () => {
  for (const text of [
    "About 1,300 credits a month.", "A deal costs roughly 40 credits.", "Credits a month: 1,300", "~2.4k credits a month", "It costs 14 to 16 credits a deal, or 1,300 a month.",
    "| What | Credits |\n|---|---|\n| A month | 1,300 |", "| Per deal | Credits per month |\n|---|---|\n| 14 to 16 credits | 1,300 |",
    "Around **1,300\ncredits** a month.", "| 1,300 credits a month | weekly |", "About 14 to 40 credits a deal.", "It holds 40 companies, so 40 credits.",
  ]) expect([text, errors(WHOLE, text).length]).toEqual([text, 1]);
  expect(errors(WHOLE, "About 1,300 credits a month.")).toEqual([`b.md: "About 1,300 credits a month" says 1,300 credits, and ops.md has no such figure. It has "A month, once it is on: about 2,433 to 2,781 credits, every week for the 40 companies the audience holds today". Give a cost as ops.md has it, with its "at least" or "not known", or leave it out`]);
  // Not only under its own heading.
  expect(errors(WHOLE, "Each account costs 40 credits.", "## What lands in your queue")).toHaveLength(1);
  expect(errors(WHOLE, "It costs about forty credits a deal.")).toEqual([expect.stringContaining("gives credits in words")]);
  expect(errors(WHOLE, "That is about $40 a month.")).toEqual([expect.stringContaining("gives a cost in money")]);
  // A deal's size is no cost of the workflow.
  expect(errors(WHOLE, "Deals of $40k and up go to the AE.", "## The outcome")).toEqual([]);
});

test("a right figure for the wrong thing is refused", () => {
  for (const [text, why] of [
    ["The weekly run costs 14 to 16 credits.", "ops.md doesn't give that for one scheduled pass"],
    ["A month costs 560 to 640 credits.", "ops.md doesn't give that for a month"],
    ["Each deal costs 560 to 640 credits.", "ops.md doesn't give that for one record"],
    ["14 to 16 credits per 100 companies.", "in ops.md that is the cost of one record"],
    ["About 2,433 to 2,781 credits a year.", "ops.md has no figure for a quarter or a year"],
  ] as const) expect([text, errors(WHOLE, text)]).toEqual([text, [expect.stringContaining(why)]]);
  expect(errors(NO_MONTH, `14 to 16 credits a month.${UNSAID}`)).toEqual([expect.stringContaining("what a month costs isn't known")]);
});

test('a figure that lost its "at least", its upper end or its "not known" is refused', () => {
  for (const text of ["About 2,781 credits a month.", "Credits a month: 2,781", "| A month | 2,781 credits |", "At least 16 credits a deal, and 2,781 credits a month.", "A deal costs up to 16 credits."]) expect([text, errors(LEAST, text)]).toEqual([text, [expect.stringContaining('ops.md says "at least" there, because it can cost more')]]);
  expect(errors(WHOLE, "A month costs about 2,433 credits.")).toEqual([expect.stringContaining("ops.md has a higher figure beside that one")]);
  for (const text of ["A deal costs about 14 to 16 credits.", "What a deal and a month cost was measured in the tests: the figures are in the operations notes."]) expect([text, errors(NO_MONTH, text)]).toEqual([text, ['b.md: "## Cost" doesn\'t say that what a month costs isn\'t known, and ops.md does. Say so, with the reason ops.md gives']]);
  expect(errors(NOT_MEASURED, "The contact lookup costs the most.")).toEqual([expect.stringContaining("isn't known, and ops.md does")]);
  expect(errors(NOT_MEASURED, "About 40 credits a deal, the plan's guess. Not measured.")).toEqual([expect.stringContaining("40 credits")]);
});

test("an ops.md from before gw wrote what a play costs once live is held to its figures alone", () => {
  expect(errors(ops([]), "A deal cost 14 credits in the tests.")).toEqual([]);
  expect(errors(ops([]), "About 1,300 credits a month.")).toEqual([expect.stringContaining("ops.md has no such figure")]);
});
