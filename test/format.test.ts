import { expect, test } from "bun:test";
import { fields, headline, nextLine, table, truncate, truncateMiddle, visibleLength, wrap } from "../src/cli/format.ts";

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

test("truncateMiddle keeps both ends of an id", () => {
  expect(truncateMiddle("acme/a-tiered-tam-of-us-software-heavy-01", 20)).toBe("acme/a-tie…-heavy-01");
  expect(truncateMiddle("acme/la-01", 20)).toBe("acme/la-01");
});

test("wrap breaks on words, indents every line, and never splits a long word", () => {
  expect(wrap("one two three four", 13, "  ")).toEqual(["  one two", "  three four"]);
  const path = "/a/very/long/path/that/cannot/break/anywhere/at/all";
  expect(wrap(`see ${path} now`, 20)).toEqual(["see", path, "now"]);
});

test("fields with a width wraps a long value under itself", () => {
  expect(fields([["idea", "lookalikes off the last 45 days of closed-won"]], 30)).toBe("idea: lookalikes off the last\n      45 days of closed-won");
});
