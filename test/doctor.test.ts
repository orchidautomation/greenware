/**
 * `gw doctor`'s green means green: an unreadable play is a failing check with the message `gw status` gives,
 * and the exit code is non-zero (ORCHID-433).
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import reviewed from "../src/clay/commands.json" with { type: "json" };
import { clayCatalogCheck, clayOfficialSkillsCheck, doctorGroup, printDoctor, runDoctor } from "../src/cli/doctor.ts";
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

test("clayCatalogCheck and clayOfficialSkillsCheck report missing, stale, and valid knowledge/clay-official assets", () => {
  const dir = mkdtempSync(join(tmpdir(), "gw-doctor-clay-"));
  try {
    // Missing: failure when required (live), note when optional (twin).
    expect(clayCatalogCheck(dir, true)).toMatchObject({ name: "clay catalog", ok: false });
    expect(clayCatalogCheck(dir, false)).toMatchObject({ name: "clay catalog", ok: null });
    expect(clayOfficialSkillsCheck(dir, true)).toMatchObject({ name: "clay official skills", ok: false });
    expect(clayOfficialSkillsCheck(dir, false)).toMatchObject({ name: "clay official skills", ok: null });
    expect(doctorGroup("clay catalog")).toBe("Clay");
    expect(doctorGroup("clay official skills")).toBe("Clay");

    // Stale cli-reference.md header and incompatible cli-min-version fail.
    writeFileSync(join(dir, "cli-reference.md"), "# Clay CLI reference (clay --version: 1.0.0)\n");
    writeFileSync(join(dir, "commands.json"), JSON.stringify(reviewed));
    expect(clayCatalogCheck(dir, true).ok).toBe(false);
    mkdirSync(join(dir, "agent-plugins", "clay", "skills", "workflows"), { recursive: true });
    writeFileSync(join(dir, "agent-plugins", "clay", "skills", "workflows", "SKILL.md"), "# Skill\n");
    writeFileSync(join(dir, "agent-plugins", "clay", "cli-min-version"), "9.9.9\n");
    expect(clayOfficialSkillsCheck(dir, true).ok).toBe(false);

    // Matching catalog + compatible cli-min-version pass.
    writeFileSync(join(dir, "cli-reference.md"), `# Clay CLI reference (clay --version: ${reviewed.version})\n`);
    writeFileSync(join(dir, "agent-plugins", "clay", "cli-min-version"), `${reviewed.version}\n`);
    expect(clayCatalogCheck(dir, true)).toMatchObject({ name: "clay catalog", ok: true });
    expect(clayOfficialSkillsCheck(dir, true)).toMatchObject({ name: "clay official skills", ok: true });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("gw doctor prints the folder Claude Code can't match, and the way out", () => {
  t = tempFactory();
  const root = `${t.f.root}[1]`;
  renameSync(t.f.root, root);
  home = process.env.GW_HOME;
  process.env.GW_HOME = root;
  try {
    const check = runDoctor().find((c) => c.name === "factory folder name");
    expect(check).toMatchObject({ ok: null, fix: "Rename or move that folder, run gw init <new folder> --remember, then gw doctor again" });
    expect(check!.detail).toContain(root);
    expect(doctorGroup(check!.name)).toBe("factory");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
