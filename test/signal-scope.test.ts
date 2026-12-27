import { afterEach, expect, test } from "bun:test";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { addResource } from "../src/clay/resources.ts";
import { runPersonAction } from "../src/core/actions.ts";
import { loadClient } from "../src/core/factory.ts";
import { writeJson } from "../src/core/fsutil.ts";
import { signRecord } from "../src/core/integrity.ts";
import { createPlay, playDir, refString } from "../src/core/play.ts";
import { fakeClayBin, NOTHING_LIVE, type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
const previous = process.env.GW_CLAY_BIN;
afterEach(() => {
  t?.cleanup();
  if (previous === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = previous;
});

function setup() {
  t = tempFactory();
  const f = t.f;
  f.config.clay = "live";
  process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"signals create") echo '{"id":"td_new","runStatus":"Paused"}';;
"signals update") echo '{"id":"td_mine","runStatus":"Paused"}';;
"signals get") echo '{"id":"td_mine","runStatus":"Paused","signal":{"id":"sig_mine"}}';;
${NOTHING_LIVE}`);
  const client = loadClient(f, "acme");
  const play = createPlay(f, "acme", "Watch accounts", { id: "watch" });
  const other = createPlay(f, "acme", "Another play", { id: "other" });
  writeJson(join(playDir(f, play), "setup.json"), signRecord(f.root, {
    appliedAt: "2026-01-02", fields: {}, audiences: { "[GREENWARE] Made": "audseg_made" }, existingAudiences: ["audseg_existing"], records: {}, external: [],
  }));
  const own = (kind: "audience" | "signal", id: string, owner = play) => addResource(f, client, { kind, id, name: "", stage: "gate_a", play: refString(owner), createdAt: "2026-01-01", entityType: "companies" });
  own("audience", "audseg_registered");
  own("audience", "audseg_theirs", other);
  own("signal", "td_mine");
  const create = (input: string, opts = {}) => runPersonAction(f, play, ["signals", "create", "--type", "News", "--input", input], true, opts);
  const created = () => existsSync(join(f.root, "clay-calls.txt")) && require("node:fs").readFileSync(join(f.root, "clay-calls.txt"), "utf8").includes("signals create");
  return { f, play, create, created };
}

test("a signal may watch audiences its play created, registered or reuses as existing, in any input shape", () => {
  const { create } = setup();
  for (const input of [
    '{"segmentIds":["audseg_made"],"entityType":"ACCOUNT"}',
    '{"audiences":{"segmentIds":["audseg_existing","audseg_registered"],"entityType":"ACCOUNT"}}',
    "{}",
  ]) expect(create(input).exitCode).toBe(0);
});

test("a signal can't watch another play's audience, even with an acknowledgement", () => {
  const { create, created } = setup();
  const refused = create('{"segmentIds":["audseg_made","audseg_theirs"]}', { acknowledgeUnowned: ["audseg_theirs"] });
  expect(refused.exitCode).toBe(77);
  expect(refused.stderr).toContain("belongs to acme/other");
  expect(created()).toBe(false);
});

test("an audience no play owns needs an explicit acknowledgement, and the check can't be skipped by hiding the input in a file", () => {
  const { f, play, create, created } = setup();
  const unowned = create('{"segmentIds":["audseg_client"]}');
  expect(unowned.exitCode).toBe(77);
  expect(unowned.stderr).toContain("--acknowledge-unowned audseg_client");
  expect(created()).toBe(false);
  expect(create('{"segmentIds":["audseg_client"]}', { acknowledgeUnowned: ["audseg_client"] }).exitCode).toBe(0);
  const file = join(f.root, "signal.json");
  writeFileSync(file, JSON.stringify({ audiences: { segmentIds: ["audseg_theirs"] } }));
  expect(create(file).exitCode).toBe(77);
  expect(create(join(f.root, "missing.json")).stderr).toContain("Cannot read the signal's --input");
  writeFileSync(file, JSON.stringify({ audiences: { segmentIds: ["audseg_made"] } }));
  expect(create(file).exitCode).toBe(0);
  expect(runPersonAction(f, play, ["signals", "update", "td_mine", "--input", '{"segmentIds":["audseg_theirs"]}'], true).exitCode).toBe(77);
  expect(runPersonAction(f, play, ["signals", "update", "td_mine", "--input", '{"segmentIds":["audseg_made"]}'], true).exitCode).toBe(0);
});
