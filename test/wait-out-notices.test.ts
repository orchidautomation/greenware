import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { runHere } from "../src/cli/drive.ts";
import { listInbox } from "../src/core/inbox.ts";
import { hostName, leasePath } from "../src/core/lease.ts";
import type { Machine } from "../src/core/notice-channels.ts";
import { notifyWaiting, tellAboutWait } from "../src/core/notices.ts";
import type { Passing } from "../src/core/passing.ts";
import { createPlay, loadPlay, type PlayRef, savePlay } from "../src/core/play.ts";
import type { PlayState, PlayWait } from "../src/core/schemas.ts";
import type { Clock } from "../src/core/wait-out.ts";
import type { Runner } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// ORCHID-761 with ORCHID-750: a play that waits by itself asks nobody, and what a wait ends in is said once.
setDefaultTimeout(60_000);
let t: TempFactory;
afterEach(() => t?.cleanup());

function setup() {
  t = tempFactory();
  t.f.config.notices = { desktop: true, slack: false };
  appendFileSync(join(t.f.root, "factory.yaml"), "\nnotices:\n  desktop: true\n  slack: false\n"); // read again after each wait
  const shown: string[] = [];
  const machine: Machine = { env: {}, platform: "darwin", run: async (argv) => (shown.push(`${argv.at(-1)} | ${argv.at(-3)}`), 0), post: async () => 200, which: () => null, atScreen: () => true };
  return { ref: createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p1" }), shown, machine };
}
const fails = (passing: Passing): Runner => ({ name: "headless", runStage: async () => ({ ok: false, error: "API Error", passing }) });
/** Jumps to the end of each wait. `during` runs while the play waits, as `gw inbox --notify` from cron does. */
function clock(during: () => Promise<void>): Clock & { waits: number } {
  let now = Date.now();
  const c = { waits: 0, now: () => now, async sleep(until: number) { c.waits++; now = Math.max(now, until); await during(); } };
  return c;
}
const stopped = (ref: PlayRef, over: Partial<PlayState>) => savePlay(t.f, { ...loadPlay(t.f, ref), ...over });
const wait = (over: Partial<PlayWait>): PlayWait => ({ kind: "network", source: "clay", stage: "decompose", since: new Date().toISOString(), until: new Date(Date.now() + 60_000).toISOString(), tries: 1, waitedMs: 60_000, runs: 1, checks: 0, paid: 0, ...over });

test("a play that waits out a failure is in no inbox and sends nothing; when the wait gives up, one notice goes out", async () => {
  const { ref, shown, machine } = setup();
  const c = clock(async () => {
    await notifyWaiting(t.f, { machine });
    await tellAboutWait(t.f, ref, { machine });
    expect(listInbox(t.f)).toEqual([]);
    expect(shown).toEqual([]);
  });
  const play = await runHere(t.f, ref, { runner: fails({ kind: "network", source: "model" }), clock: c, say: () => {} });
  expect(c.waits).toBe(3);
  expect(play.status).toBe("blocked");
  await Promise.all([tellAboutWait(t.f, ref, { machine }), notifyWaiting(t.f, { machine })]);
  await notifyWaiting(t.f, { machine });
  expect(shown).toHaveLength(1);
  expect(shown[0]).toContain("acme/p1 stopped");
});

test("a Claude login is asked for once, however often gw tries again by itself, and the notice names the command", async () => {
  const { ref, shown, machine } = setup();
  const runner = fails({ kind: "login", source: "model" });
  await runHere(t.f, ref, { runner, say: () => {} });
  await tellAboutWait(t.f, ref, { machine });
  expect(shown).toEqual(["acme/p1 needs you | Decompose: sign in to Claude again, then the play goes on by itself. Run: claude auth login"]);
  const c = clock(async () => void (await notifyWaiting(t.f, { machine })));
  const play = await runHere(t.f, ref, { runner, clock: c, keep: true, say: () => {} });
  expect(c.waits).toBe(3);
  expect(shown).toHaveLength(1);
  // It gave up: that is a new stop, said once.
  expect(play.wait).toBeUndefined();
  await notifyWaiting(t.f, { machine });
  await notifyWaiting(t.f, { machine });
  expect(shown).toHaveLength(2);
});

test("a gw killed right after it planned a wait: still nobody is told", async () => {
  const { ref, shown, machine } = setup();
  stopped(ref, { wait: wait({}) });
  const at = new Date().toISOString();
  mkdirSync(dirname(leasePath(t.f, ref)), { recursive: true });
  writeFileSync(leasePath(t.f, ref), JSON.stringify({ pid: Bun.spawnSync(["true"]).pid, host: hostName(), runId: "r-old", startedAt: at, heartbeatAt: at }));
  await notifyWaiting(t.f, { machine });
  expect(listInbox(t.f)).toEqual([]);
  expect(shown).toEqual([]);
});
