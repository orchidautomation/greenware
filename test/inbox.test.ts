import { afterEach, expect, test } from "bun:test";
import { advance } from "../src/core/engine.ts";
import { INBOX_KINDS, inboxLine, listInbox } from "../src/core/inbox.ts";
import { inboxItemLines } from "../src/cli/inbox-view.ts";
import { createPlay, savePlay, setStatus } from "../src/core/play.ts";
import { inboxItemLines as panelLines } from "../src/tui/now.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// The shared inbox contract (ORCHID-280): the lanes build on these behaviors.

let t: TempFactory;
afterEach(() => t?.cleanup());

test("a play waiting on questions is one 'waiting' item with its next command", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won, routed to AEs", { id: "many-01" });
  await advance(t.f, ref, { runner: new ScriptedRunner("many-p0s") });
  const items = listInbox(t.f);
  expect(items).toHaveLength(1);
  expect(items[0]).toMatchObject({ key: "waiting:acme/many-01", kind: "waiting", client: "acme", play: "acme/many-01", title: "Clarify: 8 questions waiting" });
  expect(items[0]!.next).toContain("acme/many-01");
  expect(inboxLine(items)).toBe("gw: 1 waiting");
  expect(listInbox(t.f, { client: "other" })).toEqual([]);
});

test("a person reads their own placeholders in the inbox and in the board's panel, and --json keeps the engine's", () => {
  t = tempFactory();
  const p = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p" });
  setStatus(t.f, savePlay(t.f, { ...p, stage: "verify" }), "manual", "Verify needs a person: A1 failed");
  const [item] = listInbox(t.f);
  expect(item!.next).toBe('gw accept acme/p --comment "<their words>"');
  for (const lines of [inboxItemLines([item!], 120), panelLines(item!).map((l) => l.text)]) {
    expect(lines.join("\n")).toContain('gw accept acme/p --comment "<your words>"');
    expect(lines.join("\n")).not.toContain("<their");
  }
});

test("kinds are ordered worst first, and an empty inbox has an empty line", () => {
  expect(INBOX_KINDS.slice(0, 2)).toEqual(["opt-out", "broken"]);
  expect(INBOX_KINDS.indexOf("stopped")).toBeLessThan(INBOX_KINDS.indexOf("waiting"));
  expect(inboxLine([])).toBe("");
});
