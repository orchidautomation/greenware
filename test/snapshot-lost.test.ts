import { expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resetForRetry, stopPlay } from "../src/core/engine.ts";
import { reopenGate } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { playDir } from "../src/core/play.ts";
import { approved, tidyAfterwards, World } from "./publish-world.ts";

tidyAfterwards();

/** A function play whose snapshot.json is damaged once Clay was asked for the function (ORCHID-794): gw can't look for it then. */

const LOST = { exitCode: 1, stdout: "", stderr: "socket hang up" };

/** The conversion reached Clay and its answer was lost; then snapshot.json is damaged. */
async function damagedAfter(how: "cut" | "changed" | "missing", sent = true): Promise<{ w: World; putBack: () => void }> {
  const w = new World(await approved("function"), "function");
  let gone = !sent;
  if (sent) {
    w.watching = true;
    w.onCall = (_n, args, run) => {
      if (gone) return LOST;
      gone = args.join(" ").startsWith("workflows groups publish-as-function");
      const r = run();
      return gone ? LOST : r;
    };
    await w.run();
    w.watching = false;
    w.onCall = undefined;
  }
  const path = join(playDir(w.f, w.ref), "snapshot.json");
  const was = readFileSync(path, "utf8");
  if (how === "missing") rmSync(path);
  else writeFileSync(path, how === "cut" ? was.slice(0, was.length / 2) : was.replace(/"takenAt": "\d/, '"takenAt": "1'));
  return { w, putBack: () => writeFileSync(path, was) };
}
const reopen = (w: World) => () => reopenGate(w.f, w.ref, { gate: "B", comment: "Make the function trim the domain too" });

for (const how of ["cut", "changed", "missing"] as const) {
  test(`snapshot.json ${how} after a conversion without an answer: no reopening, and with the file back gw retry finishes it with one function`, async () => {
    const { w, putBack } = await damagedAfter(how);
    expect(w.functions()).toHaveLength(1);
    expect(reopen(w)).toThrow(/Clay was asked to make a function for it, and its snapshot\.json is .*Put the play's own snapshot\.json back from a backup or git history, or end the play: gw stop acme\/function-01/);
    resetForRetry(w.f, w.ref);
    await w.run();
    expect(w.play).toMatchObject({ stage: "publish", status: "blocked" });
    // The stop and the next step name nothing gw then refuses.
    expect(w.play.statusMessage).toContain("snapshot.json");
    expect(w.play.statusMessage).not.toContain("gw reopen");
    const next = nextStep(w.f, w.play);
    expect(next.command).toBe("gw retry acme/function-01");
    expect(JSON.stringify(next)).not.toContain("gw reopen");
    putBack();
    resetForRetry(w.f, w.ref);
    do await w.run();
    while (w.play.status === "ready" && !w.play.wait);
    expect(w.play.status).toBe("done");
    expect(w.functions()).toHaveLength(1);
  }, 60_000);
}

test("the other way on from there ends the play", async () => {
  const { w } = await damagedAfter("cut");
  expect(stopPlay(w.f, w.ref, { comment: "The function is there, and the file is lost" }).status).toBe("stopped");
}, 60_000);

test("snapshot.json damaged before anything was sent: the reopening has Build record it again", async () => {
  const { w } = await damagedAfter("cut", false);
  await w.run();
  expect(w.play.status).toBe("blocked");
  reopen(w)();
  expect(w.play).toMatchObject({ stage: "build", status: "ready" });
}, 60_000);
