import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { Factory } from "../src/core/factory.ts";
import { reopenGate } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { pausePlay } from "../src/core/pause.ts";
import { approved, eventAtEveryCall, killedCopy, type Kind, KINDS, LOST, normal, SCENARIO, sends, tidyAfterwards, undisturbed, World } from "./publish-world.ts";

tidyAfterwards();

/**
 * ORCHID-794: Publish puts live only what was approved, once, and always offers a way on. Something happens before and
 * after every Clay call Publish makes, for each kind of play, and then the command gw prints is run, as printed, until
 * the play ends.
 */

for (const kind of KINDS) {
  describe(kind, () => {
    for (const event of ["edit", "publish", "remove"] as const) {
      const parts = kind === "workflow" ? 2 : 1;
      for (let part = 0; part < parts; part++) {
        test(`${event} in Clay before or after any call${parts > 1 ? ` (${part + 1} of ${parts})` : ""}: only what was approved is on record as live, once, and the printed commands end the play`, () => eventAtEveryCall(kind, event, undefined, [part, parts]), 300_000);
      }
    }

    const parts = kind === "workflow" ? 3 : 1;
    for (let part = 0; part < parts; part++) test(`any answer lost, or gw killed, before or after any call${parts > 1 ? ` (${part + 1} of ${parts})` : ""}: published once, with the tests that were paid for`, async () => {
      const calls = await undisturbed(kind);
      const followed = new Set<string>();
      for (let at = part; at < calls.length; at += parts) {
        for (const how of ["lost", "killed"] as const) {
          for (const reached of sends(calls[at]!.split(" ")) ? [true, false] : [false]) {
            const w = new World(await approved(kind), kind);
            const tests = w.tests();
            let killed: Factory | undefined;
            w.onCall = (n, _args, run) => {
              if (killed) throw new Error("killed"); // a dead process sends nothing more
              if (n !== at) return run();
              if (reached) run();
              if (how === "lost") return LOST;
              killed = killedCopy(w.f.root);
              throw new Error("killed");
            };
            w.watching = true;
            await w.run();
            w.watching = false;
            if (killed) w.f = killed;
            const where = `${how} ${reached ? "after" : "before"} it reached Clay: call ${at} (${calls[at]})`;
            w.checkRecord();
            const stop = w.play;
            const key = `${how} ${reached} ${sends(calls[at]!.split(" ")) ? at : ""} ${normal(stop.statusMessage ?? "")}`;
            if (followed.has(key)) continue;
            followed.add(key);
            const { end } = await w.follow().catch((e: Error) => {
              throw new Error(`${where}: ${e.message}`);
            });
            expect({ where, end, made: w.made, tests: w.tests() }).toEqual({ where, end: "done", made: 1, tests });
          }
        }
      }
    }, 300_000);
  });
}

/** Runs a command as printed, in a shell, with this checkout's gw. */
function shell(f: Factory, kind: Kind, command: string) {
  const gw = `bun ${join(import.meta.dir, "..", "src", "cli", "main.ts")} `;
  const r = Bun.spawnSync(["sh", "-c", command.replaceAll(/(^|&& )gw /g, `$1${gw}`)], { cwd: f.root, env: { ...process.env, HOME: f.root, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_SCENARIO: SCENARIO[kind], GW_NO_UPDATE_CHECK: "1" } });
  return `${r.stdout}${r.stderr}`;
}

test("the commands work as printed, in a shell: a conversion that never arrived is answered, sent once and finished", async () => {
  const w = new World(await approved("function"), "function");
  w.watching = true;
  w.onCall = (_n, args, run) => (args.includes("publish-as-function") ? LOST : run());
  await w.run();
  w.watching = false;
  const tests = w.tests();
  const ask = nextStep(w.f, w.play).command!;
  expect(ask).toMatch(/^gw client resolve-call acme \S+ did-not-happen$/);
  expect(shell(w.f, "function", ask)).toContain("as did-not-happen");
  const again = nextStep(w.f, w.play).command!;
  expect(again).toBe("gw retry acme/function-01");
  shell(w.f, "function", again);
  expect(w.play).toMatchObject({ stage: "publish", status: "done" });
  expect({ functions: w.functions().length, tests: w.tests() }).toEqual({ functions: 1, tests });
}, 60_000);

test("a version live that Gate B didn't approve: gw reopen says why it can't yet, and works once the person has unpublished it", async () => {
  const w = new World(await approved("workflow"), "workflow");
  w.watching = true;
  w.onCall = (_n, args, run) => {
    if (args.slice(0, 2).join(" ") === "workflows publish") w.edit();
    return run();
  };
  await w.run();
  w.watching = false;
  expect(w.play).toMatchObject({ stage: "publish", status: "blocked" });
  expect(w.published()).toBe(false);
  // It runs, so stopping it comes first, and then what only a person can do.
  expect(nextStep(w.f, w.play)).toMatchObject({ action: "pause", command: "gw pause acme/p-01", needsHuman: true });
  await pausePlay(w.f, w.ref);
  expect(nextStep(w.f, w.play)).toMatchObject({ action: "retry", command: "gw retry acme/p-01", needsHuman: true, reason: expect.stringContaining("Only the user can unpublish it, in Clay") });
  const reopen = () => reopenGate(w.f, w.ref, { gate: "B", comment: "Somebody edited the draft in Clay: set the description back" });
  expect(reopen).toThrow("is live in Clay at snapshot");
  w.unpublish();
  // Clay accepted the publish and it was seen live, so nobody is asked what became of it.
  expect(reopen).not.toThrow();
}, 60_000);

test("an edit while Clay holds the publish for approval isn't approved with it", async () => {
  const w = new World(await approved("workflow"), "workflow");
  process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
  try {
    w.watching = true;
    w.onCall = (_n, args, run) => {
      const r = run();
      if (args.slice(0, 2).join(" ") === "workflows publish") w.edit();
      return r;
    };
    await w.run();
  } finally {
    delete process.env.GW_TWIN_PUBLISH_APPROVAL;
  }
  expect(w.calls.some((c) => c.startsWith("approvals approve"))).toBe(false);
  expect(w.play.statusMessage).toContain("gw didn't approve it");
  expect(w.made).toBe(0);
  expect(nextStep(w.f, w.play)).toMatchObject({ action: "retry", command: "gw retry acme/p-01", needsHuman: true, reason: expect.stringContaining("has to be denied") });
}, 60_000);
