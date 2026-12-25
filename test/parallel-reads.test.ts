import { afterEach, expect, test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { addResource } from "../src/clay/resources.ts";
import { spentCredits } from "../src/core/credits.ts";
import { loadClient } from "../src/core/factory.ts";
import { ledgerPath } from "../src/core/ledger.ts";
import { createPlay } from "../src/core/play.ts";
import { fakeClayBin, tempFactory, type TempFactory } from "./helpers.ts";

/** Stages read runs in parallel, each read its own `gw` process (ORCHID-740). These tests start real ones. */

let t: TempFactory;
afterEach(() => {
  t?.cleanup();
  delete process.env.GW_CLAY_BIN;
});

/** A live play whose `clay` answers `runs get <id>` with the bash in `get`, which sets the status `s` and the cost `c`. */
function live(get: string) {
  t = tempFactory();
  t.f.config.clay = "live";
  const at = (name: string) => join(t.f.root, name);
  const client = loadClient(t.f, "acme");
  const play = createPlay(t.f, "acme", "x", { id: "race" });
  addResource(t.f, client, { kind: "workflow", id: "wf_mine", name: "d", createdAt: "x", stage: "build", play: "acme/race", workspaceId: "ws_demo", mode: "live" });
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
  "workflows runs") d="$(dirname "$0")"; case "$3" in
      list) cat "$d/list.json";;
      get) ${get}; echo '{"runId":"'$4'","workflow":{"id":"wf_mine"},"status":"'$s'","dataCreditsUsed":'$c',"actionCreditsUsed":0}';;
    esac;;
  "workflows get") echo '{"id":"wf_mine","publishedSnapshotId":null}';;
  "workflows triggers") echo '{"id":"trg_1","triggerType":"manual"}';;
  "workflows graph") echo '{"summary":{"workflowId":"wf_mine","triggers":[{"id":"trg_1"}],"edges":[]},"nodes":[{"id":"nd_1","name":"Score","nodeType":"code"}]}';;
  "workflows test-data") cat "$(dirname "$0")/answer.json";;`);
  const listed: { runId: string; status: string; createdAt: string }[] = [];
  const list = () => writeFileSync(at("list.json"), JSON.stringify({ data: listed }));
  list();
  /** A test call that starts these runs. */
  const start = (ids: string[]) => {
    writeFileSync(at("answer.json"), JSON.stringify({ data: ids.map((id, i) => ({ row: { id: `w${i}` }, run: { id } })), failedRows: [] }));
    const r = clayx(["workflows", "test-data", "run", "wf_mine", "--rows", ids.map((_, i) => `w${i}`).join(",")], { factory: t.f, client, play, stage: "verify", mode: "live" });
    if (!r.exitCode) listed.push(...ids.map((runId) => ({ runId, status: "completed", createdAt: new Date().toISOString() })));
    list();
    return r;
  };
  const env = { ...process.env, GW_HOME: t.f.root, GW_CLAY: "live", GW_PLAY: "acme/race", GW_NO_UPDATE_CHECK: "1", GREENWARE_STATE_DIR: at("st") };
  /** One `gw clay workflows runs get` process for each id, all at once. */
  const read = async (ids: string[]) => {
    const codes = await Promise.all(ids.map((id) => Bun.spawn(["bun", join(import.meta.dir, "../src/cli/main.ts"), "clay", "workflows", "runs", "get", id], { cwd: t.f.root, env, stdout: "ignore", stderr: "ignore" }).exited));
    expect(codes).toEqual(ids.map(() => 0));
  };
  return { at, play, start, read, spent: () => spentCredits(t.f, play) };
}

test("runs read by parallel gw processes all count, so the play stops at its limit", async () => {
  const d = live('s=running; c=0; [[ -f "$d/$4.done" ]] && s=completed && c=45');
  // A long ledger, as a client's is after a while: each process takes a moment between reading it and writing to it.
  const other = `${JSON.stringify({ ts: new Date().toISOString(), callId: "p", play: "acme/other", stage: "verify", mode: "live", args: ["workflows", "test-data", "run", "wf_o", "--rows", "wfts_1"], class: "spend", exitCode: 0, denied: null, started: ["wfr_1"] })}\n`;
  appendFileSync(ledgerPath(t.f, "acme"), other.repeat(Math.ceil(3e6 / other.length)));
  let started = 0;
  for (const rows of [1, 6, 4]) {
    const ids = Array.from({ length: rows }, () => `wfr_${started++}`);
    expect(d.start(ids).exitCode).toBe(0);
    for (const id of ids) writeFileSync(d.at(`${id}.done`), "");
    await d.read(ids);
    expect(d.spent()).toMatchObject({ total: started * 45, assumed: 0 });
  }
  expect(d.start(["wfr_over"]).stderr).toContain("would_exceed");
}, 60_000);

test("one run read by parallel processes counts once, at its finished cost, whichever answer is written last", async () => {
  // Every read sent before `finished` exists says "running", and says so late: after the ones sent since have been written.
  const d = live('s=running; c=10; if [[ -f "$d/finished" ]]; then s=completed; c=$(cat "$d/finished"); elif [[ -f "$d/slow" ]]; then echo >> "$d/asked"; sleep 4; fi');
  expect(d.start(["wfr_a"]).exitCode).toBe(0);
  writeFileSync(d.at("slow"), "");
  const late = d.read(["wfr_a", "wfr_a"]);
  for (let i = 0; i < 100 && !(await Bun.file(d.at("asked")).exists() && (await Bun.file(d.at("asked")).text()).length === 2); i++) await Bun.sleep(50);
  writeFileSync(d.at("finished"), "45");
  await d.read(["wfr_a", "wfr_a", "wfr_a"]);
  expect(d.spent()).toMatchObject({ total: 45, assumed: 0 });
  await late;
  expect(d.spent()).toMatchObject({ total: 45, assumed: 0 });
  // Clay's later corrections count, up and down.
  for (const cost of [60, 30]) {
    writeFileSync(d.at("finished"), String(cost));
    await d.read(["wfr_a", "wfr_a"]);
    expect(d.spent()).toMatchObject({ total: cost, assumed: 0 });
  }
}, 60_000);
