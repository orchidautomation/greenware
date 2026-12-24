/** What a play says when its run died or its client's Clay login expired (ORCHID-759), before anyone runs into it. */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { renderStatus } from "../src/cli/board.ts";
import { humanNext, showHeadline, statusCell } from "../src/cli/views.ts";
import { advance } from "../src/core/engine.ts";
import { loginExpired } from "../src/core/cuts.ts";
import { loadClient } from "../src/core/factory.ts";
import { listInbox } from "../src/core/inbox.ts";
import { acquireLease, inspectRun } from "../src/core/lease.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

let t: TempFactory;
const bin = process.env.GW_CLAY_BIN;
afterEach(() => {
  t?.cleanup();
  if (bin === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = bin;
});

const status = (...plays: ReturnType<typeof loadPlay>[]) => renderStatus(t.f, plays, { width: 140, links: false });

test("a run whose process died reads as interrupted, first, with the command that continues it; a live one still reads as running", () => {
  t = tempFactory();
  const dead = savePlay(t.f, { ...loadPlay(t.f, createPlay(t.f, "acme", "one", { id: "dead" })), status: "running" });
  const live = savePlay(t.f, { ...loadPlay(t.f, createPlay(t.f, "acme", "two", { id: "live" })), status: "running" });
  const lease = acquireLease(t.f, live, "run-1");
  if ("busy" in lease) throw new Error("the lease should be free");
  try {
    const lines = status(live, dead).split("\n");
    expect(lines[1]).toMatch(/^acme\/dead +✗·+ +interrupted · Decompose stopped partway$/);
    expect(lines[2]).toMatch(/^acme\/live +◐·+ +running · Decompose$/);
    expect(lines.filter((l) => l.startsWith("next:"))).toEqual([expect.stringContaining("next: gw retry acme/dead")]);
    expect(listInbox(t.f)).toMatchObject([{ key: "stopped:acme/dead", kind: "stopped", next: "gw retry acme/dead", title: expect.stringContaining("Decompose stopped partway") }]);
    expect(showHeadline(dead, 100, null, inspectRun(t.f, dead))).toBe("acme/dead stopped partway through Decompose: nothing is running it");
    expect(statusCell(live, null, inspectRun(t.f, live))).toBe("running · Decompose");
  } finally {
    lease.release();
  }
});

describe("an expired Clay login the ledger already shows", () => {
  const signedOut = `"whoami ") echo '{"error":{"code":"auth_required","message":"login expired"}}' >&2; exit 3;;`;
  const live = () => ({ factory: t.f, client: loadClient(t.f, "acme"), stage: "human" as const, mode: "live" as const });
  const calls = () => readFileSync(join(t.f.root, "clay-calls.txt"), "utf8");

  async function atGateA(): Promise<PlayRef> {
    t = tempFactory({ gold: true });
    const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "p1" });
    const runner = new ScriptedRunner("lookalikes");
    await advance(t.f, ref, { runner });
    acceptAllDefaults(t.f, ref);
    await advance(t.f, ref, { runner });
    expect(loadPlay(t.f, ref).status).toBe("gate");
    return ref;
  }

  test("the gate's next step is the login, the approval is still there after it, and no view calls Clay", async () => {
    const ref = await atGateA();
    const before = nextStep(t.f, loadPlay(t.f, ref));
    expect(before.action).toBe("approve_gate");

    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, signedOut);
    t.f.config.clay = "live";
    expect(clayx(["audiences", "list"], live()).exitCode).toBe(78);
    const asked = calls();

    const play = loadPlay(t.f, ref);
    const n = nextStep(t.f, play);
    expect(n).toMatchObject({ action: "login", command: "gw client login acme", needsHuman: true });
    expect(n.reason).toContain("expired");
    expect(n.alternatives![0]).toMatchObject({ action: "approve_gate", command: before.command });
    expect(status(play)).toContain("next: gw client login acme");
    expect(listInbox(t.f)).toMatchObject([{ play: "acme/p1", next: "gw client login acme", title: "Gate A: sign in to Clay again, then review and decide" }]);
    expect(calls()).toBe(asked);

    // Signing in again checks the login through clayx: that passing call clears it.
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, "");
    expect(clayx(["whoami"], live()).exitCode).toBe(0);
    expect(loginExpired(t.f, "acme")).toBe(false);
    expect(nextStep(t.f, play).action).toBe("approve_gate");
  });

  test("a play waiting to run says it too; the twin and a client never refused say nothing", () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "one", { id: "p1" });
    t.f.config.clay = "live";
    expect(loginExpired(t.f, "acme")).toBe(false);
    expect(nextStep(t.f, play).action).toBe("run");
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, signedOut);
    clayx(["audiences", "list"], live());
    expect(nextStep(t.f, play)).toMatchObject({ action: "login", command: "gw client login acme" });
    t.f.config.clay = "twin";
    expect(nextStep(t.f, play).action).toBe("run");
  });

  test("a play blocked on it names the login beside the retry", () => {
    t = tempFactory();
    const play = savePlay(t.f, { ...loadPlay(t.f, createPlay(t.f, "acme", "one", { id: "p1" })), stage: "build", status: "blocked", statusMessage: "Clay session expired or was rejected; run `gw client login acme`" });
    expect(humanNext(play, nextStep(t.f, play), "board")).toEqual({ command: "gw retry acme/p1", hint: "once you've signed in: gw client login acme" });
  });
});
