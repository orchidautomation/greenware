import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Factory } from "../src/core/factory.ts";
import { STAGES } from "../src/core/schemas.ts";
import { harnessProblem } from "../src/runner/harness.ts";
import { stagePolicy } from "../src/runner/stage-policy.ts";
import type { StageContext } from "../src/runner/types.ts";

// One test starts bun twice; the 5 s default is tight on a busy machine.
setDefaultTimeout(30_000);

// ---------------------------------------------------------------------------------------------------------
// ORCHID-703: the stage rules and the start-up checks have one home each, and neither is the Claude runner.

const source = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8");

test("the engine and clayx don't import the Claude runner", () => {
  for (const path of ["src/core/engine.ts", "src/clay/clayx.ts"]) {
    const imports = new Bun.Transpiler({ loader: "ts" }).scanImports(source(path)).map((i) => i.path);
    expect(imports.length).toBeGreaterThan(5);
    expect(`${path}: ${imports.filter((i) => i.endsWith("runner/headless.ts"))}`).toBe(`${path}: `);
  }
});

test("the stage policy names no agent harness and none of its tools", () => {
  expect(source("src/runner/stage-policy.ts")).not.toMatch(/Claude Code|\b(Read|Edit|Write|Bash)\(/);
});

const policy = (stage: string) =>
  stagePolicy({ factory: { root: "/f" } as Factory, play: { client: "acme", id: "p1" }, stage, attempt: 1, dir: "/f/plays/acme/p1" } as unknown as StageContext);

test("only Verify may read holdouts, and only Clarify may write the questions", () => {
  const gold = "/f/plays/**/.greenware/context/client/gold/**";
  const questions = "/f/plays/acme/p1/questions.json";
  expect(STAGES.filter((s) => !policy(s).denyRead.includes(gold))).toEqual(["verify"]);
  expect(STAGES.filter((s) => !policy(s).denyWrite.includes(questions))).toEqual(["clarify"]);
  for (const stage of STAGES) {
    const p = policy(stage);
    // The factory's private files are closed both ways; the play's own snapshot stays readable.
    for (const path of ["/f/clients/**", "/f/.greenware/**", "/f/factory.yaml"]) {
      expect(p.denyRead).toContain(path);
      expect(p.denyWrite).toContain(path);
    }
    expect(p.denyWrite).toContain("/f/plays/acme/p1/.greenware/context/**");
    expect(p.denyRead).not.toContain("/f/plays/acme/p1/.greenware/context/**");
    // The two lists are the ordered rules, with nothing lost.
    expect(p.denyRead.length + p.denyWrite.length).toBe(p.rules.length);
  }
});

let dir: string;
const ENV = ["CLAUDE_CONFIG_DIR", "GW_CLAUDE_BIN", "PATH"] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gw-harness-"));
  process.env.CLAUDE_CONFIG_DIR = dir;
  // Two stand-ins: the `claude` on PATH that Herdr's panes run, and the one GW_CLAUDE_BIN names for headless.
  mkdirSync(join(dir, "bin"));
  claude(join(dir, "bin", "claude"), "2.1.400");
  claude(join(dir, "gw-claude"), "2.1.400");
  process.env.PATH = `${join(dir, "bin")}:${saved.PATH}`; // read by problemsInChild
  process.env.GW_CLAUDE_BIN = join(dir, "gw-claude");
});
afterEach(() => {
  for (const k of ENV) if (saved[k] === undefined) delete process.env[k];
  else process.env[k] = saved[k];
  rmSync(dir, { recursive: true, force: true });
});

function claude(path: string, version: string): void {
  writeFileSync(path, `#!/bin/sh\necho '${version} (Claude Code)'\n`);
  chmodSync(path, 0o755);
}
/** Server-managed settings Claude Code caches in its config folder; they apply to every session. */
function managed(permissions: Record<string, unknown>): string {
  const file = join(dir, "remote-settings.json");
  writeFileSync(file, JSON.stringify({ permissions }));
  return file;
}
const RUNNERS = ["scripted", "headless", "herdr"] as const;
const problems = () => Object.fromEntries(RUNNERS.map((r) => [r, harnessProblem(r, "Plan", "acme/p1")]));
/** The same, in a fresh process: Bun finds a bare `claude` on the PATH it started with, not one set later. */
function problemsInChild(): Record<string, string | null> {
  const code = `import { harnessProblem } from ${JSON.stringify(join(import.meta.dir, "..", "src", "runner", "harness.ts"))};
console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(RUNNERS)}.map((r) => [r, harnessProblem(r, "Plan", "acme/p1")]))));`;
  const r = Bun.spawnSync([process.execPath, "-e", code], { env: { ...process.env } });
  expect(r.stderr.toString()).toBe("");
  return JSON.parse(r.stdout.toString());
}

test("no runner is refused on a machine with a current Claude Code and no managed settings", () => {
  expect(problemsInChild()).toEqual({ scripted: null, headless: null, herdr: null });
});

test("extra working directories refuse every runner, scripted included", () => {
  const file = managed({ additionalDirectories: ["/other", "/more"] });
  const why = `Plan did not run: Claude Code's settings give stage agents working directories outside their play folder (${file} (/other, /more)), so one play could read or write another's files. Remove permissions.additionalDirectories from that file, then gw retry acme/p1.`;
  expect(problems()).toEqual({ scripted: why, headless: why, herdr: why });
});

test("managed settings that widen a stage's tools refuse headless and herdr, not scripted", () => {
  const file = managed({ allow: ["Bash(python3:*)"], defaultMode: "acceptEdits" });
  const why = `Plan did not run: Claude Code's managed settings would let stage agents use tools outside their rules (${file} (allow Bash(python3:*), defaultMode acceptEdits)), so a stage could run commands that skip gw clay. Ask whoever manages Claude Code on this machine to remove those permissions.allow rules or that defaultMode, then gw retry acme/p1.`;
  expect(problems()).toEqual({ scripted: null, headless: why, herdr: why });
});

test("an old Claude Code refuses only the runner that would start it: GW_CLAUDE_BIN for headless, PATH's claude for herdr", () => {
  const why = "Plan did not run: Claude Code 2.1.300 is older than 2.1.314, and older versions ignore the settings that keep a stage agent inside its play folder. Update Claude Code (run `claude update`), then gw retry acme/p1.";
  claude(join(dir, "gw-claude"), "2.1.300");
  expect(problemsInChild()).toEqual({ scripted: null, headless: why, herdr: null });
  claude(join(dir, "gw-claude"), "2.1.400");
  claude(join(dir, "bin", "claude"), "2.1.300");
  expect(problemsInChild()).toEqual({ scripted: null, headless: null, herdr: why });
});
