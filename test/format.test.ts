import { expect, test } from "bun:test";
import { fields, headline, nextLine, table, truncate, visibleLength, wrap } from "../src/cli/format.ts";

// Tests run without a TTY, so no color codes appear.

test("truncate cuts with an ellipsis and flattens whitespace", () => {
  expect(truncate("short", 10)).toBe("short");
  expect(truncate("a   long\nline of text", 10)).toBe("a long li…");
  expect(truncate("x", 0)).toBe("");
});

test("headline keeps the first clause of a validator-style message", () => {
  expect(headline('Plan failed validation 2 times: plan.md "## Audiences": the net-new row needs a reason')).toBe("Plan failed validation 2 times");
});

test("table fits the width by truncating the flex column, and never pads the last cell", () => {
  const out = table(["PLAY", "STATUS"], [["acme/a-long-play-id-01", "manual: Plan failed validation 2 times: plan.md has a problem that is long"]], { width: 60 });
  for (const line of out.split("\n")) expect(visibleLength(line)).toBeLessThanOrEqual(60);
  expect(out).toContain("…");
  expect(out.split("\n")[0]).toBe("PLAY                    STATUS");
});

test("nextLine and fields", () => {
  expect(nextLine("gw retry acme/la-01")).toBe("next: gw retry acme/la-01");
  expect(fields([["play", "acme/la-01"], ["blueprint", null], ["stage", "Plan"]])).toBe("play:  acme/la-01\nstage: Plan");
});

test("wrap re-flows only what overflows, keeping each line's indent plus the hanging indent", () => {
  expect(wrap("  makes:    workflow", 40)).toEqual(["  makes:    workflow"]);
  expect(wrap("Q1 [P0] Which hard ICP filters must every lookalike pass?", 30, 2)).toEqual(["Q1 [P0] Which hard ICP filters", "  must every lookalike pass?"]);
  for (const l of wrap(`full review, in /var/folders/${"x".repeat(80)}/plays: spec.md`, 30, 2)) expect(l.length).toBeLessThanOrEqual(30);
});
