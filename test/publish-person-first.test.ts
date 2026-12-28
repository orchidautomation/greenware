import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { earlierPublish } from "../src/core/earlier-publish.ts";
import { resetForRetry } from "../src/core/engine.ts";
import { approvalPath, loadApproval } from "../src/core/gates.ts";
import { readLedger, resolveInterruptedCall } from "../src/core/ledger.ts";
import { nextStep } from "../src/core/next.ts";
import { playDir, savePlay } from "../src/core/play.ts";
import { approved, LOST, tidyAfterwards, World } from "./publish-world.ts";

tidyAfterwards();

/**
 * Two rules on when a publish may be sent, together: a yes given on "publishes nothing again" only records (ORCHID-794),
 * and with an earlier publish open, live or unknown, nothing starts one without the person (ORCHID-744).
 */

const PUBLISH = "workflows publish";

/** The first publish never got an answer, and Clay didn't do it. Clay answers nothing more in that run. */
async function unanswered(): Promise<World> {
  const w = new World(await approved("workflow"), "workflow");
  let gone = false;
  w.watching = true;
  w.onCall = (_n, args, run) => ((gone ||= args.join(" ").startsWith(PUBLISH)) ? LOST : run());
  await w.run();
  w.onCall = undefined;
  w.calls = [];
  expect(w.play.stage).toBe("publish");
  expect(earlierPublish(w.f, w.play)).not.toBeNull();
  return w;
}
const sent = (w: World) => w.calls.filter((c) => c.startsWith(PUBLISH)).length;

test("a run nobody asked for sends nothing while the earlier publish is unknown, and neither does the person's word when their yes only records", async () => {
  const w = await unanswered();
  savePlay(w.f, { ...w.play, status: "ready", wait: undefined });
  await w.run();
  expect(w.play).toMatchObject({ stage: "publish", status: "blocked" });
  expect(sent(w)).toBe(0);
  expect(nextStep(w.f, w.play).needsHuman).toBe(true);
  // The same play, with the approval of somebody who was told that a yes publishes nothing.
  writeSignedRecord(w.f, approvalPath(w.f, w.ref, "B"), "approval", { ...loadApproval(w.f, w.ref, "B")!, onlyRecords: true });
  resetForRetry(w.f, w.ref);
  expect(w.play.publishGo).toBeString();
  await w.run();
  // Gate B asks again only once nothing of the earlier one can land any more.
  const { callId } = readLedger(w.f, "acme").calls.find((c) => c.args.join(" ").startsWith(PUBLISH))!;
  expect(w.play).toMatchObject({ stage: "publish", status: "blocked", statusMessage: expect.stringContaining(`gw client resolve-call acme ${callId} did-not-happen. Then the play goes back to Gate B: gw retry acme/p-01`) });
  resolveInterruptedCall(w.f, "acme", callId!, "did-not-happen", { by: "dana" });
  resetForRetry(w.f, w.ref);
  await w.run();
  expect(w.play.stage).toBe("gate_b");
  expect(sent(w)).toBe(0);
  expect(existsSync(join(playDir(w.f, w.ref), "published.json"))).toBe(false);
}, 120_000);

test("the workflow was deleted since: nothing of the earlier publish can go live, so building it again is the only step", async () => {
  const w = await unanswered();
  w.remove();
  resetForRetry(w.f, w.ref);
  await w.run();
  expect(w.play).toMatchObject({ stage: "publish", status: "blocked", statusMessage: expect.stringContaining("was deleted in Clay") });
  expect(earlierPublish(w.f, w.play)).toBeNull();
  const next = nextStep(w.f, w.play);
  expect(next).toMatchObject({ action: "reopen", needsHuman: true });
  expect(next.reason).not.toContain("First:");
}, 120_000);
