/** What the plan's column "Who gets it" settles of what its sentences leave open, and what it never settles (ORCHID-784, ORCHID-772). */
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { byDeclaration } from "../src/core/plan-match.ts";
import { planSends } from "../src/core/plan-sends.ts";
import { declaredSends, linesOf } from "../src/core/send-to.ts";

let dir = "";
afterEach(() => rmSync(dir, { recursive: true, force: true }));

/** `rows`: name, type and who gets it; `says`: the numbered sentence of each step after the trigger. */
function read(rows: [name: string, type: string, gets: string | null][], says: string[]) {
  dir = mkdtempSync(join(tmpdir(), "gw-declared-"));
  const old = rows.every((r) => r[2] === null);
  const plan = [
    "## Primitives", "1. Trigger: audience_scheduled, weekly", ...says.map((x, i) => `${i + 2}. ${x}`), "", "## Graph",
    `| Node | Type | Goes to |${old ? "" : " Who gets it |"}`, `|---|---|---|${old ? "" : "---|"}`, `| Weekly | trigger | ${rows[0]![0]} |${old ? "" : " — |"}`,
    ...rows.map(([name, type, gets], i) => `| ${name} | ${type} | ${rows[i + 1]?.[0] ?? "—"} |${old ? "" : ` ${gets ?? ""} |`}`), "",
  ].join("\n");
  writeFileSync(join(dir, "plan.md"), plan);
  const declared = declaredSends(dir);
  const told = new Set(declared === "unknown" ? [] : declared.filter((d) => d.gets && d.declares).map((d) => d.step));
  const s = byDeclaration(plan, planSends({ plan, told, twin: true }), declared);
  return { outside: s.outside.map((x) => x.says), reps: s.reps.map((x) => x.says), unknown: s.unknown.map((x) => x.n), disagree: s.disagree, nothing: s.nothing, byWord: !!s.byWord };
}
const FIND: [string, string, string] = ["Find similar companies", "tool", "nobody"];

test("a step nobody can judge is settled by its row, and the plan is said to declare it", () => {
  expect(read([FIND], ["Tool: find similar companies, cap 25"])).toEqual({ outside: [], reps: [], unknown: [], disagree: [], nothing: true, byWord: true });
});

test("a plan from before the column leaves it open, and nothing is said to stay inside Clay", () => {
  expect(read([["Find similar companies", "tool", null]], ["Tool: find similar companies, cap 25"])).toMatchObject({ unknown: ["2"], nothing: false, byWord: false });
  expect(read([["Find similar companies", "tool", null], ["Score", "code", null]], ["Tool (clay_action) find-lists-of-people: find similar companies", "Code: score"])).toMatchObject({ nothing: false });
});

test("a known sending action wins over a row that says nobody", () => {
  const s = read([FIND, ["Add the buyer", "tool", "nobody"]], ["Tool: find similar companies, cap 25", "Tool (clay_action) add-lead-to-campaign (Smartlead): add the buyer"]);
  expect(s.outside).toEqual([expect.stringContaining("add-lead-to-campaign")]);
  expect(s.nothing).toBe(false);
});

test("words that speak of a send, an app or an agent's tools stay marked, whatever the row says", () => {
  for (const says of ["Tool: tell the buyer, send an email to each", "Tool: look the account up in HubSpot", "Agent: research the company with its tools"]) {
    const s = read([["Look it up", says.startsWith("Agent") ? "agent" : "tool", "nobody"]], [says]);
    expect([says, s.unknown, s.nothing]).toEqual([says, ["2"], false]);
  }
});

test("a row that names who gets it is a send, whatever its sentence says or when it has none", () => {
  for (const gets of ["the prospect", "rep", "a system: the client's table", "fixed: C0SALES"]) {
    const s = read([FIND, ["Hand it over", "tool", gets]], ["Tool: find similar companies, cap 25", "Tool: hand it over"]);
    expect([gets, s.outside, s.unknown, s.nothing]).toEqual([gets, ["hand it over"], [], false]);
  }
  expect(read([FIND, ["Hand it over", "tool", "the prospect"]], ["Tool: find similar companies, cap 25"]).outside).toEqual(["Hand it over"]);
  // A rep task reaches the client's own people.
  expect(read([["Ask the rep", "rep task", "a Clay user"]], ["Rep task to the AE"])).toMatchObject({ outside: [], reps: ["Rep task to the AE"], nothing: false });
});

test("a sentence with no row, a row with an empty cell and two rows with one name settle nothing", () => {
  expect(read([FIND], ["Tool: find similar companies, cap 25", "Tool: polish the zebra"])).toMatchObject({ unknown: ["2", "3"], nothing: false });
  expect(read([FIND, ["Polish the zebra", "tool", ""]], ["Tool: find similar companies, cap 25", "Tool: polish the zebra"])).toMatchObject({ unknown: ["3"], nothing: false });
  // What a condition's sentence adds to it isn't settled by its type.
  expect(read([FIND, ["Approved?", "conditional", "—"]], ["Tool: find similar companies, cap 25", "Conditional (rules): approved? the AE approves each buyer before anything goes out"])).toMatchObject({ unknown: ["3"], nothing: false });
  expect(read([FIND, FIND], ["Tool: find similar companies, cap 25"])).toMatchObject({ unknown: ["2"], nothing: false });
});

test("steps the plan says nothing of share one line with every name in it", () => {
  const none = { says: null };
  expect(linesOf([{ step: "Find", ...none }, { step: "Score", ...none }, { step: "Post", says: "rep" }]).map((l) => [l.tone, l.text])).toEqual([
    [undefined, "Post → rep, as the client's rep list says, or nobody"],
    ["warn", "Find, Score → may send or write. The plan doesn't say who gets it, and Greenware didn't check it."],
  ]);
  expect(linesOf([{ step: "Find", ...none }]).map((l) => l.text)).toEqual(["Find → may send or write. The plan doesn't say who gets it, and Greenware didn't check it."]);
});
