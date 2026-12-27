import { expect, test } from "bun:test";
import { columns, fields, headline, nextCommand, nextLine, playStatusWord, table, truncate, truncateMiddle, visibleLength, wrap, wrapCommand, wrapHanging, wrapReflow } from "../src/cli/format.ts";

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

test("wrapHanging breaks on words, hangs later lines under an indent, and cuts a word longer than the width", () => {
  expect(wrapHanging("one two three four five", 9)).toEqual(["one two", "three", "four five"]);
  expect(wrapHanging("one two three four five", 11, "    ")).toEqual(["one two", "    three", "    four", "    five"]);
  expect(wrapHanging("abcdefghij", 4)).toEqual(["abcd", "efgh", "ij"]);
  expect(wrapHanging("", 10)).toEqual([""]);
  for (const l of wrapHanging("a ".repeat(200), 20, "  ")) expect(l.length).toBeLessThanOrEqual(20);
});

test("playStatusWord uses the board's words", () => {
  expect(playStatusWord("waiting_human")).toBe("waiting on you");
  expect(playStatusWord("running")).toBe("running");
});

test("wrapCommand breaks a long command before its flags with shell continuations, never inside quotes", () => {
  const cmd = 'gw client standard globex customer.definition --rule "a -- b --c" --golden "companies:<record id>=excluded as customer"';
  const lines = wrapCommand(cmd, 60);
  expect(lines).toEqual(['gw client standard globex customer.definition \\', '    --rule "a -- b --c" \\', '    --golden "companies:<record id>=excluded as customer"']);
  for (const l of lines) expect(l.length).toBeLessThanOrEqual(60);
  expect(lines.map((l) => l.replace(/ \\$/, "").trim()).join(" ")).toBe(cmd);
  expect(wrapCommand("gw client research acme", 60)).toEqual(["gw client research acme"]);
});

test("nextCommand wraps a long gw command at its flags and a step in words at its words, under next:", () => {
  const was = process.env.COLUMNS;
  process.env.COLUMNS = "60";
  try {
    expect(nextCommand("gw client research acme", "client context")).toBe("next: gw client research acme   # client context");
    expect(nextCommand("gw client research acme", "words not on the list")).toBe("next: gw client research acme"); // src/core/comments.ts
    const words = nextCommand("merge clients/acme/CLAUDE.proposed.md into clients/acme/CLAUDE.md with your editor").split("\n");
    expect(words[0]).toStartWith("next: merge");
    for (const l of words) expect(l.length).toBeLessThanOrEqual(60);
    const flags = nextCommand('gw client standard acme customer.definition --rule "…" --golden "companies:1=excluded"').split("\n");
    expect(flags[0]).toEndWith(" \\");
    for (const l of flags) expect(l.length).toBeLessThanOrEqual(60);
  } finally {
    if (was === undefined) delete process.env.COLUMNS;
    else process.env.COLUMNS = was;
  }
});

test("wrap re-flows only what overflows, keeping each line's indent plus the hanging indent", () => {
  expect(wrapReflow("  makes:    workflow", 40)).toEqual(["  makes:    workflow"]);
  expect(wrapReflow("Q1 [P0] Which hard ICP filters must every lookalike pass?", 30, 2)).toEqual(["Q1 [P0] Which hard ICP filters", "  must every lookalike pass?"]);
  for (const l of wrapReflow(`full review, in /var/folders/${"x".repeat(80)}/plays: spec.md`, 30, 2)) expect(l.length).toBeLessThanOrEqual(30);
});

test("wrapReflow counts columns, not characters: wide text, emoji and combined characters fit, whole and unsplit (ORCHID-781)", () => {
  const texts = ["警告：この計画は顧客の全レコードを上書きします。".repeat(6), `경고: ${"이 계획은 모든 기록을 덮어씁니다 ".repeat(8)}`, "👨‍👩‍👧‍👦👍🏽🇯🇵✈️".repeat(12), "cafe\u0301 re\u0301sume\u0301 ".repeat(20), `mixed 日本語 words ${"表".repeat(70)} end`];
  for (const text of texts) {
    for (const width of [80, 41, 12, 3]) {
      const lines = wrapReflow(text, width, 2);
      for (const l of lines) if ([...new Intl.Segmenter().segment(l.trim())].length > 1) expect(Bun.stringWidth(l)).toBeLessThanOrEqual(width);
      expect(lines.join("").replace(/\s/g, "")).toBe(text.replace(/\s/g, "")); // nothing lost
      const marks = (x: string) => [...new Intl.Segmenter().segment(x)].map((g) => g.segment).filter((g) => g.trim());
      expect(lines.flatMap(marks)).toEqual(marks(text)); // nothing split
    }
  }
  expect(["日本", "e\u0301", "👍", "abc"].map(columns)).toEqual([4, 1, 2, 3]);
  for (const l of wrapReflow(`${" ".repeat(90)}deep`, 80)) expect(columns(l)).toBeLessThanOrEqual(80);
});
