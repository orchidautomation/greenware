/**
 * `gw doctor`'s green means green: an unreadable play is a failing check with the message `gw status` gives,
 * and the exit code is non-zero (ORCHID-433).
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { printDoctor, runDoctor } from "../src/cli/doctor.ts";
import { createPlay, playDir, refString } from "../src/core/play.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
let t: TempFactory;
let home: string | undefined;

afterEach(() => {
  t?.cleanup();
  if (home === undefined) delete process.env.GW_HOME;
  else process.env.GW_HOME = home;
});

function gwDoctor(root: string) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("HERDR_")) env[k] = v;
  const r = Bun.spawnSync(["bun", MAIN, "doctor"], { env: { ...env, GW_HOME: root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", COLUMNS: "100", NO_COLOR: "1" } });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
}

test("a play whose state.json can't be read is a failing check, and gw doctor exits non-zero", () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p1" });
  const statePath = join(playDir(t.f, play), "state.json");
  writeFileSync(statePath, '{"schema":');

  home = process.env.GW_HOME;
  process.env.GW_HOME = t.f.root;
  const check = runDoctor().find((c) => c.name === `play ${refString(play)}`);
  expect(check?.ok).toBe(false);
  expect(check?.detail).toContain(statePath);
  expect(check?.detail).toContain("JSON Parse error");

  // The problem alone is enough to make doctor fail, regardless of the machine's other tools.
  const log = console.log;
  console.log = () => {};
  try {
    expect(printDoctor([check!])).toBe(1);
  } finally {
    console.log = log;
  }

  const r = gwDoctor(t.f.root);
  expect(r.code).toBe(1);
  expect(r.out).toContain(`play ${refString(play)}`);
  expect(r.out).toContain("can't be read");
});
