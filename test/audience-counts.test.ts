/**
 * GREE-13 #10 and #20: Gate A reads each audience cut's live count, shows it, and needs a ruling for an empty source or suppression cut.
 */
import { afterEach, expect, test } from "bun:test";
import { chmodSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { loadCutCounts } from "../src/core/cuts.ts";
import { isGateApproved, pendingRulings } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { CLAY_VERSION_LINE, decideRead as decideGate, readBy, type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
});


async function toGateA(opts: Parameters<typeof tempFactory>[0] = {}) {
  t = tempFactory(opts);
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "lookalikes-01" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  return ref;
}

test("Gate A shows each cut's live count beside the count Plan expected (13 #10)", async () => {
  const ref = await toGateA({ gold: true });
  expect(loadPlay(t!.f, ref).statusMessage).toContain("live counts: source audseg_closedwon45d: 3 records (plan expected ~40 seeds)");
  expect(loadCutCounts(playDir(t!.f, ref))).toEqual([expect.objectContaining({ name: "audseg_closedwon45d", origin: "existing", role: "source", dsl: 3, expected: "~40 seeds" })]);
});

/** The hand-written prereqs.json declares no output audience, so the plan drops it too (Gate A re-runs the Plan validator). */
function dropOutputAudience(ref: PlayRef) {
  const plan = join(playDir(t!.f, ref), "plan.md");
  writeFileSync(plan, readFileSync(plan, "utf8").replace(/^\| output \|.*\n/m, ""));
}

const CUT = {
  entityType: "companies", name: "[GREENWARE] Deal cut", description: "Has a won deal", role: "source", expectedCount: "~40",
  query: "count from companies where opportunities.exists(is_won = true)",
  filter: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["opportunity", "field", "is_won"], key: "is_won", operator: "True", entityType: "CUSTOM" }] },
};

function fakeClay(counts: { cut: number; existing: number }, get = "echo '{\"id\":\"audseg_closedwon45d\",\"entityType\":\"companies\"}'"): { env: () => () => void; log: string } {
  const bin = join(t!.f.root, "fake-clay-counts");
  const log = join(t!.f.root, "clay-calls.txt");
  writeFileSync(bin, `#!/usr/bin/env bash
${CLAY_VERSION_LINE}
printf "%s\\n" "$*" >> "${log}"
case "$1 $2 $3" in
  "whoami  ") echo '{"workspace":{"id":"ws_demo"}}';;
  "audiences list --entity-type") echo '{"data":[]}';;
  "audiences get audseg_closedwon45d") ${get};;
  "audiences create --entity-type") echo '{"id":"audseg_new"}';;
  "audiences get audseg_new") echo '{"id":"audseg_new","entityType":"companies","filter":{"type":"GroupOp","combinationMode":"And","items":[]}}';;
  "audiences records search-ids") echo '{"data":[103]}';;
  "audiences records search-count")
    if [[ "$*" == *audseg_closedwon45d* ]]; then echo '{"count":${counts.existing}}'; else echo '{"count":${counts.cut}}'; fi;;
  *) exit 9;;
esac
`);
  chmodSync(bin, 0o755);
  const env = () => {
    const previous = process.env.GW_CLAY_BIN;
    t!.f.config.clay = "live";
    process.env.GW_CLAY_BIN = bin;
    return () => {
      if (previous === undefined) delete process.env.GW_CLAY_BIN;
      else process.env.GW_CLAY_BIN = previous;
    };
  };
  return { env, log };
}

test("a source cut that matches no records needs the person's ruling before anything is written (13 #10)", async () => {
  const ref = await toGateA({ gold: true });
  writeFileSync(join(playDir(t!.f, ref), "prereqs.json"), JSON.stringify({ triggers: [{ name: "closed-won", need: "sweep", type: "audience_scheduled", recordOrigin: "record" }], fields: [], audiences: [CUT], records: [], external: [], risks: [] }));
  dropOutputAudience(ref);
  const clay = fakeClay({ cut: 0, existing: 40 });
  const restore = clay.env();
  try {
    expect(() => readBy(() => decideGate(t!.f, ref, { gate: "A", decision: "approved" }))).toThrow(/audience cut with no records \(source \[GREENWARE\] Deal cut: 0 records \(plan expected ~40\)\)/);
    expect(readFileSync(clay.log, "utf8")).not.toMatch(/audiences (?:fields )?create/);
    expect(pendingRulings(t!.f, ref).emptyCuts?.map((c) => c.name)).toEqual(["[GREENWARE] Deal cut"]);
    decideGate(t!.f, ref, { gate: "A", decision: "approved", comment: "[GREENWARE] Deal cut: run on the empty cut, the CRM sync lands tonight" });
  } finally {
    restore();
  }
  expect(isGateApproved(t!.f, ref, "A")).toBe(true);
  const rulings = readFileSync(join(playDir(t!.f, ref), "feedback", readdirSync(join(playDir(t!.f, ref), "feedback")).find((x) => x.startsWith("gate-A-rulings"))!), "utf8");
  expect(rulings).toContain("the audience cuts with no records");
  expect(rulings).toContain("run on the empty cut");
});

test("a source cut with records needs no ruling, and an existing audience Clay can't find stops the approval (13 #10, #20)", async () => {
  const ref = await toGateA({ gold: true });
  writeFileSync(join(playDir(t!.f, ref), "prereqs.json"), JSON.stringify({ triggers: [{ name: "closed-won", need: "sweep", type: "audience_scheduled", recordOrigin: "record" }], fields: [], audiences: [CUT], records: [], external: [], risks: [] }));
  dropOutputAudience(ref);
  const missing = fakeClay({ cut: 1, existing: 40 }, "echo '{\"error\":{\"code\":\"not_found\",\"message\":\"No audience\"}}' >&2; exit 6");
  const restore = missing.env();
  try {
    expect(() => decideGate(t!.f, ref, { gate: "A", decision: "approved" })).toThrow(/reuses audseg_closedwon45d, which Clay doesn't have in this workspace/);
    expect(readFileSync(missing.log, "utf8")).not.toMatch(/audiences (?:fields )?create/);
  } finally {
    restore();
  }
  const found = fakeClay({ cut: 1, existing: 40 });
  const again = found.env();
  try {
    // Its own count is far from the review they read, so it is shown first.
    expect(() => readBy(() => decideGate(t!.f, ref, { gate: "A", decision: "approved" }))).toThrow(/3 records → 40 records/);
    decideGate(t!.f, ref, { gate: "A", decision: "approved" });
  } finally {
    again();
  }
  expect(isGateApproved(t!.f, ref, "A")).toBe(true);
});
