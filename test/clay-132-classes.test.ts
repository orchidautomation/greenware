/**
 * ORCHID-572: every command Clay CLI 1.32.0 added gets a deliberate class before the pinned catalog moves to 1.32.
 * Classified against the 1.32.0 catalog (fixtures/clay-cli/commands-1.32.0.json, generated from `clay --help`); what
 * 1.32.0 added is measured from the 1.23.0 catalog it replaced (fixtures/clay-cli/commands-1.23.0.json).
 */
import { expect, test } from "bun:test";
import catalog132 from "../fixtures/clay-cli/commands-1.32.0.json" with { type: "json" };
import catalog123 from "../fixtures/clay-cli/commands-1.23.0.json" with { type: "json" };
import pinned from "../src/clay/commands.json" with { type: "json" };
import { classify } from "../src/clay/classes.ts";
import type { ClayClass } from "../src/core/pipeline.ts";

const KNOWN_132 = new Set<string>(catalog132.commands);

// Expected classes from the 1.32.0 help text and Greenware's rules, not from classes.ts.
const EXPECTED: Record<string, ClayClass> = {
  "sequences launch": "never", // starts real sends
  "sequences resume": "never", // restarts real sends
  "approvals tier set": "never", // changes what the client's Clay agents may run unasked
  "sequences pause": "gated",
  "audiences records write": "gated",
  "audiences export start": "gated",
  "sequences events export start": "gated",
  "approvals tier get": "read",
  "audiences export get": "read",
  "audiences records search": "read",
  "sequences events export get": "gated", // ORCHID-603: writes every email event to a file
  "sequences usage": "read",
  "workflows get-outputs": "read",
  "workflows usage": "read",
  "workflows set-outputs": "build",
  "workflows upsert-outputs": "build",
};

const added = catalog132.commands.filter((c) => !catalog123.commands.includes(c));
const leaves = added.filter((c) => !catalog132.commands.some((o) => o.startsWith(`${c} `)));

test("the test covers every leaf command 1.32.0 added", () => {
  expect(leaves.sort()).toEqual(Object.keys(EXPECTED).sort());
});

for (const [cmd, cls] of Object.entries(EXPECTED)) {
  test(`${cmd} is ${cls}`, () => {
    expect(classify(cmd.split(" "), KNOWN_132).cls).toBe(cls);
  });
}

test("every command the pinned catalog runs has an explicit class, and 1.32.0's additions keep theirs (ORCHID 574)", () => {
  // The pin moved on to 1.39.0 (ORCHID-685), which removed none of 1.32.0's commands.
  expect(catalog132.commands.filter((c) => !pinned.commands.includes(c))).toEqual([]);
  // A group (`clay workflows`) names no command and stays "needs a subcommand"; every leaf must classify.
  const runnable = pinned.commands.filter((c) => !pinned.commands.some((o) => o.startsWith(`${c} `)));
  expect(runnable.filter((c) => classify(c.split(" ")).unknown)).toEqual([]);
  for (const [cmd, cls] of Object.entries(EXPECTED)) expect([cmd, classify(cmd.split(" ")).cls]).toEqual([cmd, cls]);
});
