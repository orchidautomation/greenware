/**
 * ORCHID-685: every command Clay CLI 1.39.0 added gets a deliberate class before the pinned catalog moves to 1.39.
 * Classified against the 1.39.0 catalog (fixtures/clay-cli/commands-1.39.0.json, generated from `clay --help`); what
 * 1.39.0 added is measured from the 1.32.0 catalog it replaces (fixtures/clay-cli/commands-1.32.0.json).
 */
import { expect, test } from "bun:test";
import catalog132 from "../fixtures/clay-cli/commands-1.32.0.json" with { type: "json" };
import catalog139 from "../fixtures/clay-cli/commands-1.39.0.json" with { type: "json" };
import pinned from "../src/clay/commands.json" with { type: "json" };
import { classify } from "../src/clay/classes.ts";
import type { ClayClass } from "../src/core/pipeline.ts";

const KNOWN_139 = new Set<string>(catalog139.commands);

// Expected classes from the 1.39.0 help text and Greenware's rules, not from classes.ts.
const EXPECTED: Record<string, ClayClass> = {
  "signals preview": "gated", // runs a signal's draft against real records
  "signals publish": "gated", // applies the draft, publishes its workflow and turns the signal on
  "workflows alerts slack set": "gated", // repoints every alert rule on the workflow
  "workflows alerts slack clear": "gated", // removes Slack delivery for every alert rule
  "workflows alerts slack get": "read",
  "workflows alerts slack list": "read",
  "workflows sources list": "read",
  "workflows sources schema": "read",
  "users external-ids": "read",
  "users reporting-lines": "read",
};

const added = catalog139.commands.filter((c) => !catalog132.commands.includes(c));
const leaves = added.filter((c) => !catalog139.commands.some((o) => o.startsWith(`${c} `)));

test("the test covers every leaf command 1.39.0 added, and 1.39.0 removed none", () => {
  expect(leaves.sort()).toEqual(Object.keys(EXPECTED).sort());
  expect(catalog132.commands.filter((c) => !catalog139.commands.includes(c))).toEqual([]);
});

for (const [cmd, cls] of Object.entries(EXPECTED)) {
  test(`${cmd} is ${cls}`, () => {
    expect(classify(cmd.split(" "), KNOWN_139).cls).toBe(cls);
  });
}

test("a new group alone runs nothing (gated), and a typo under it is unknown", () => {
  expect(classify(["workflows", "alerts", "slack"], KNOWN_139).cls).toBe("gated");
  expect(classify(["workflows", "sources"], KNOWN_139)).toMatchObject({ cls: "gated", unknown: true });
  expect(classify(["workflows", "sources", "lst"], KNOWN_139)).toMatchObject({ cls: "gated", unknown: true });
});

test("1.39.0's new signals create --budget-id leaves signals create gated", () => {
  expect(classify(["signals", "create", "--type", "JobChange", "--budget-id", "b_1"], KNOWN_139).cls).toBe("gated");
});

test("the pinned catalog is 1.39.0's, and every command in it that runs anything has an explicit class", () => {
  expect(pinned.version).toBe("1.39.0");
  expect(pinned.commands).toEqual(catalog139.commands);
  const runnable = pinned.commands.filter((c) => !pinned.commands.some((o) => o.startsWith(`${c} `)));
  expect(runnable.filter((c) => classify(c.split(" ")).unknown)).toEqual([]);
  for (const [cmd, cls] of Object.entries(EXPECTED)) expect([cmd, classify(cmd.split(" ")).cls]).toEqual([cmd, cls]);
});
