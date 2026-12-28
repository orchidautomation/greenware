/**
 * A review counts as shown only once it was printed to its end (ORCHID-766). gw is killed at every write that says what
 * a person was shown, on every surface that prints a review, and then gets a yes without `--expect`: whatever was not
 * on the screen in full costs another look, and is never what that yes was about.
 */
import { afterAll, expect, spyOn, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { decide } from "../src/core/decisions.ts";
import { advance } from "../src/core/engine.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { type GateDecision, reviewGate } from "../src/core/gates.ts";
import { loadPlay, type PlayRef } from "../src/core/play.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { App } from "../src/tui/App.tsx";
import { decideConfirmed as decideGate, factoryAtGateA } from "./helpers.ts";

const ref: PlayRef = { client: "acme", id: "p-01" };
const YES = { A: { gate: "A", decision: "approved" }, B: { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true } } as const satisfies Record<string, GateDecision>;
const FLAGS = { A: ["--gate", "A"], B: ["--gate", "B", "--accept-unverified", "Accepted without confirmation on real records: A2", "--ack-no-standards"] };
const ON = { A: "build", B: "publish" } as const;
const made: string[] = [];
afterAll(() => made.forEach((root) => rmSync(root, { recursive: true, force: true })));

function copy(from: string): Factory {
  const root = mkdtempSync(join(tmpdir(), "gw-printed-"));
  made.push(root);
  cpSync(from, root, { recursive: true });
  return loadFactory(root);
}

/** At each gate: the person opened the review once, and then the client decided something the play was made without. */
const points = (async () => {
  const { f } = await factoryAtGateA();
  made.push(f.root);
  const late = (from: Factory, gate: "A" | "B") => {
    const g = copy(from.root);
    reviewGate(g, ref, gate);
    decide(g, "acme", { key: "contacts.do_not_contact", value: "northwind.example", by: "sam" });
    return g.root;
  };
  const A = late(f, "A");
  decideGate(f, ref, { ...YES.A, expectedArtifactHash: reviewGate(f, ref, "A").hash });
  expect((await advance(f, ref, { runner: new ScriptedRunner("lookalikes") })).status).toBe("gate");
  return { A, B: late(f, "B") };
})();

/** A yes without a hash, on the disk as it is now: what it is refused with, or null when it counts. */
function plainYes(root: string, gate: "A" | "B"): string | null {
  const g = copy(root);
  try {
    decideGate(g, ref, YES[gate]);
  } catch (e) {
    expect(loadPlay(g, ref).status).toBe("gate");
    return (e as Error).message;
  }
  expect(loadPlay(g, ref).stage).toBe(ON[gate]);
  return null;
}
const NEWS = "contacts.do_not_contact";

async function gw(f: Factory, args: string[], kill = "0") {
  const env = { ...process.env, GW_HOME: f.root, GREENWARE_STATE_DIR: join(f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", NO_COLOR: "1", GW_TEST_KILL: kill };
  const p = Bun.spawn(["bun", "--preload", join(import.meta.dir, "kill-gw.ts"), join(import.meta.dir, "../src/cli/main.ts"), ...args], { cwd: f.root, env, stdout: "pipe", stderr: "pipe" });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  await p.exited;
  return { killed: p.signalCode === "SIGKILL", text: `${err}${out}`.replaceAll(f.root, "<factory>") };
}
/** The end of what a surface prints: the review is all there once this is. */
const lastLine = (text: string) => text.trimEnd().split("\n").at(-1)!;

for (const gate of ["A", "B"] as const) {
  for (const [surface, args] of [
    ["gw show", ["show", "acme/p-01"]],
    ["gw show --json", ["show", "acme/p-01", "--json"]],
    ["a refused approval", ["approve", "acme/p-01", ...FLAGS[gate], "--no-run"]],
    ["a refused approval in JSON", ["approve", "acme/p-01", ...FLAGS[gate], "--no-run", "--json"]],
  ] as const) {
    test(`Gate ${gate}, ${surface}: killed at each write that says the review was shown, a yes is never about a review that wasn't printed`, async () => {
      const root = (await points)[gate];
      const whole = copy(root);
      const { text } = await gw(whole, [...args]);
      expect(text).toContain(NEWS);
      // Printed and kept: the same yes counts now.
      expect(plainYes(whole.root, gate)).toBeNull();
      const kills = await Promise.all(["1", "1+", "2", "2+", "3", "3+"].map(async (at) => {
        const f = copy(root);
        const { killed, text: got } = await gw(f, [...args], at);
        return { at, killed, printed: got.includes(lastLine(text)), said: killed ? plainYes(f.root, gate) : null };
      }));
      const cut = kills.filter((k) => k.killed);
      expect(cut.length).toBeGreaterThanOrEqual(2);
      for (const { at, printed, said } of cut) {
        if (said === null) expect([at, printed]).toEqual([at, true]);
        else expect([at, said]).toEqual([at, expect.stringContaining(NEWS)]);
      }
      // One killed in place of the write that would keep it has printed it, and costs a look.
      expect(cut.some((k) => k.printed && k.said !== null)).toBe(true);
    }, 60_000);
  }

  test(`Gate ${gate}: a review whose writing failed, or that was thrown away, was never shown`, async () => {
    const root = (await points)[gate];
    const main = `${process.execPath} ${join(import.meta.dir, "../src/cli/main.ts")}`;
    const approve = `${main} approve acme/p-01 ${FLAGS[gate].map((x) => `'${x}'`).join(" ")} --no-run`;
    // `true` is gone long before gw writes its first line.
    await Promise.all([
      `${main} show acme/p-01 | true`, `${main} show acme/p-01 >/dev/null`, `${main} show acme/p-01 >&-`, `${main} show acme/p-01 --json >/dev/null`,
      `${approve} 2>&1 >/dev/null | true`, `${approve} 2>/dev/null`, `${approve} --json 2>/dev/null >/dev/null`,
    ].map(async (command) => {
      const f = copy(root);
      const env = { ...process.env, GW_HOME: f.root, GREENWARE_STATE_DIR: join(f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", NO_COLOR: "1" };
      await Bun.spawn(["bash", "-c", command], { cwd: f.root, env, stdout: "pipe", stderr: "pipe" }).exited;
      expect([command, plainYes(f.root, gate)]).toEqual([command, expect.stringContaining(NEWS)]);
    }));
  }, 60_000);

  test(`Gate ${gate}, the popup: only a review paged to its end counts for a yes given elsewhere`, async () => {
    const f = copy((await points)[gate]);
    const pages: (string | null)[] = [];
    const printed: string[] = [];
    let atFirstLine: string | null | undefined;
    const log = spyOn(console, "log").mockImplementation((line: string) => {
      printed.push(String(line));
      if (atFirstLine === undefined && String(line).includes("gate hash")) atFirstLine = plainYes(f.root, gate);
    });
    try {
      await gatesPopup(f, {
        size: () => ({ columns: 100, rows: 16 }),
        asker: {
          question: async (q) => {
            pages.push(plainYes(f.root, gate));
            return q.includes("enter for more") ? "" : "s";
          },
          close() {},
        },
      });
    } finally {
      log.mockRestore();
    }
    // A window closed at the first line, or at any page before the last, has shown nobody the review.
    expect(atFirstLine).toContain(NEWS);
    const before = pages.slice(0, pages.indexOf(null));
    expect(before.length).toBeGreaterThan(1);
    for (const said of before) expect(said).toContain(NEWS);
    expect(pages.at(-1)).toBeNull();
  }, 60_000);

  test(`Gate ${gate}, the popup: what counts is what it printed, not what the client decided while it was open`, async () => {
    const f = copy((await points)[gate]);
    const log = spyOn(console, "log").mockImplementation(() => {});
    let asked = 0;
    try {
      await gatesPopup(f, {
        size: () => ({ columns: 100, rows: 16 }),
        asker: {
          question: async (q) => {
            if (++asked === 1) decide(f, "acme", { key: "reach.cooldown", value: "90 days", by: "kim" });
            return q.includes("enter for more") ? "" : "s";
          },
          close() {},
        },
      });
    } finally {
      log.mockRestore();
    }
    expect(plainYes(f.root, gate)).toContain('reach.cooldown is new: "90 days"');
  }, 60_000);

  test(`Gate ${gate}, the board: its confirm step names what is newer than the plan, and counts only for the approve typed there`, async () => {
    const f = copy((await points)[gate]);
    const s = await testRender(() => <App factory={f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 70, height: 12 });
    const draw = async () => {
      for (let i = 0; i < 3; i++) await s.renderOnce();
      return s.captureCharFrame();
    };
    try {
      // The Now tab holds more than this screen: drawn, and not read to its end.
      await draw();
      expect(plainYes(f.root, gate)).toContain(NEWS);
      s.mockInput.pressKey("a");
      const screens = [await draw()];
      expect(screens[0]).toContain("read to the end");
      while (screens.length < 40 && screens.at(-1)!.includes("read to the end")) {
        s.mockInput.pressKey("\x1b[6~");
        screens.push(await draw());
      }
      expect(screens.join("\n")).toContain("NOT IN THIS PLAY");
      expect(plainYes(f.root, gate)).toContain(NEWS);
      await s.mockInput.typeText("approve");
      s.mockInput.pressEnter();
      await draw();
      if (gate === "A") expect(loadPlay(f, ref).stage).toBe("build");
      // Gate B still asks for a reason, and by now the person has said yes to what this showed.
      else expect(plainYes(f.root, gate)).toBeNull();
    } finally {
      s.renderer.destroy();
    }
  }, 60_000);
}

test("no screen keeps a review as shown when it only reads it", () => {
  for (const dir of ["cli", "tui", "herdr"]) {
    for (const file of new Bun.Glob("**/*.{ts,tsx}").scanSync(join(import.meta.dir, "../src", dir))) {
      if (file === "demo.ts") continue; // it decides by itself, and shows nobody a review
      expect([file, /\b(?:reviewGate|gateReview)\b/.exec(readFileSync(join(import.meta.dir, "../src", dir, file), "utf8"))?.[0]]).toEqual([file, undefined]);
    }
  }
});

test("the board's Now tab, which prints Gate A's approval, counts as shown when all of it is on the screen", async () => {
  const f = copy((await points).A);
  const s = await testRender(() => <App factory={f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 200, height: 120 });
  try {
    expect(plainYes(f.root, "A")).toContain(NEWS);
    for (let i = 0; i < 3; i++) await s.renderOnce();
    expect(s.captureCharFrame()).toContain("next: gw approve");
    expect(plainYes(f.root, "A")).toBeNull();
  } finally {
    s.renderer.destroy();
  }
}, 60_000);
