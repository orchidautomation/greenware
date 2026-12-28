import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Factory } from "../src/core/factory.ts";
import { STAGES } from "../src/core/schemas.ts";
import { harnessProblem } from "../src/runner/harness.ts";
import { denyPathRule, stageDisallowedTools } from "../src/runner/headless.ts";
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

test("only Verify may read holdouts, only Clarify may write the questions, and only Decompose how the idea was read", () => {
  const gold = "/f/plays/**/.greenware/context/client/gold/**";
  expect(STAGES.filter((s) => !policy(s).denyRead.includes("/f/plays/acme/p1/.greenware/context/client/gold/**"))).toEqual(["verify"]);
  const questions = "/f/plays/acme/p1/questions.json";
  expect(STAGES.filter((s) => !policy(s).denyRead.includes(gold))).toEqual(["verify"]);
  expect(STAGES.filter((s) => !policy(s).denyWrite.includes(questions))).toEqual(["clarify"]);
  expect(STAGES.filter((s) => !policy(s).denyWrite.includes("/f/plays/acme/p1/breakdown.json"))).toEqual(["decompose"]);
  for (const stage of STAGES) {
    const p = policy(stage);
    // The factory's private files are closed both ways; the play's own snapshot stays readable.
    for (const path of ["/f/clients/**", "/f/.greenware/**", "/f/factory.yaml"]) {
      expect(p.denyRead).toContain(path);
      expect(p.denyWrite).toContain(path);
    }
    expect(p.denyWrite).toContain("/f/plays/acme/p1/.greenware/context/**");
    // Publish writes ops.md, and every stage may read it.
    expect(p.denyWrite).toContain("/f/plays/acme/p1/ops.md");
    expect(p.denyRead).not.toContain("/f/plays/acme/p1/ops.md");
    expect(p.denyRead).not.toContain("/f/plays/acme/p1/.greenware/context/**");
    // The two lists are the ordered rules, with nothing lost.
    expect(p.denyRead.length + p.denyWrite.length).toBe(p.rules.length);
  }
});

let dir: string;
const ENV = ["CLAUDE_CONFIG_DIR", "GW_CLAUDE_BIN", "PATH", "GREENWARE_STATE_DIR"] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gw-harness-"));
  process.env.CLAUDE_CONFIG_DIR = dir;
  process.env.GREENWARE_STATE_DIR = join(dir, "state");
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
const problems = (root = join(dir, "factory")) => Object.fromEntries(RUNNERS.map((r) => [r, harnessProblem(r, "Plan", "acme/p1", root)]));
/** The same, in a fresh process: Bun finds a bare `claude` on the PATH it started with, not one set later. */
function problemsInChild(repo = join(import.meta.dir, "..")): Record<string, string | null> {
  const code = `import { harnessProblem } from ${JSON.stringify(join(repo, "src", "runner", "harness.ts"))};
console.log(JSON.stringify(Object.fromEntries(${JSON.stringify(RUNNERS)}.map((r) => [r, harnessProblem(r, "Plan", "acme/p1", ${JSON.stringify(join(dir, "factory"))})]))));`;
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

// ---------------------------------------------------------------------------------------------------------
// ORCHID-722: Claude Code reads path rules as globs, so no agent starts where a rule wouldn't match its folder.

const RISK = "in its path, and Claude Code's file rules don't match such a path, so a stage could change files only gw may write.";

test("a factory folder with a square bracket or a backslash refuses headless and herdr, not scripted", () => {
  for (const name of ["fac[1]", "fac[", "fac]", "fac\\1", "up[1]/fac"]) {
    const root = join(dir, name);
    const why = `Plan did not run: the factory's folder ${root} has [, ] or \\ ${RISK} Rename or move that folder, run gw init <new folder> --remember, then gw retry acme/p1.`;
    expect(problems(root)).toEqual({ scripted: null, headless: why, herdr: why });
  }
  // A plain name that leads to such a folder.
  mkdirSync(join(dir, "real[1]"));
  symlinkSync(join(dir, "real[1]"), join(dir, "link"));
  expect(problems(join(dir, "link")).headless).toContain(`the factory's folder ${join(dir, "link")} (really ${join(realpathSync(dir), "real[1]")}) has [, ] or \\`);
});

test("the other signs match themselves: a stage starts, with the folder as it is in every rule", () => {
  for (const name of ["a*b", "a?b", "{a,b}", "fac (1)", "it's, ~#!"]) {
    const root = join(dir, name);
    mkdirSync(root);
    expect([name, problems(root).headless, problems(root).herdr]).toEqual([name, null, null]);
    const play = join(root, "plays", "acme", "p1");
    const rules = stageDisallowedTools({ factory: { root } as Factory, play: { client: "acme", id: "p1" }, stage: "build", attempt: 1, dir: play } as unknown as StageContext);
    for (const rule of [`Read(/${root}/clients/**)`, `Edit(/${root}/factory.yaml)`, `Edit(/${play}/state.json)`, `Edit(/${play}/.greenware/errors.jsonl)`, `Edit(/${play}/**/tsconfig.json)`]) expect(rules).toContain(rule);
  }
});

test("a state folder with a bracket, or a relative one, refuses too, and says which setting to change", () => {
  const fix = "Set GREENWARE_STATE_DIR to an absolute path without those characters, run gw init --remember and gw doctor --fix in the factory's folder, then gw retry acme/p1.";
  process.env.GREENWARE_STATE_DIR = join(dir, "state[1]");
  const why = `Plan did not run: the folder of Greenware's own Clay CLI ${join(dir, "state[1]", "clay-cli")} has [, ] or \\ ${RISK} ${fix}`;
  expect(problems()).toEqual({ scripted: null, headless: why, herdr: why });
  process.env.GREENWARE_STATE_DIR = "state";
  const relative = `Plan did not run: the folder of Greenware's own Clay CLI state/clay-cli isn't an absolute path, and Claude Code's file rules match only those, so a stage could change files only gw may write. ${fix}`;
  expect(problems()).toEqual({ scripted: null, headless: relative, herdr: relative });
});

test("a Greenware installed in a folder with a bracket refuses for its Clay skills folder", () => {
  const repo = join(dir, "app[1]");
  mkdirSync(repo);
  for (const p of ["src", "package.json", "tsconfig.json"]) cpSync(join(import.meta.dir, "..", p), join(repo, p), { recursive: true });
  symlinkSync(join(import.meta.dir, "..", "node_modules"), join(repo, "node_modules"));
  const { scripted, headless, herdr } = problemsInChild(repo);
  expect(scripted).toBeNull();
  expect(headless).toBe(herdr!);
  expect(headless).toContain(`Plan did not run: Greenware's Clay skills folder ${join(realpathSync(repo), "knowledge")}`);
  expect(headless).toContain("Install Greenware in another folder (curl -fsSL greenware.sh | GREENWARE_HOME=<new folder> sh, or move your checkout), then gw retry acme/p1.");
});

test("a client's folder in plays/ that is a link to a folder with a bracket refuses its plays", () => {
  const root = join(dir, "factory");
  mkdirSync(join(root, "plays"), { recursive: true });
  mkdirSync(join(dir, "ext[1]", "acme", "p1"), { recursive: true });
  symlinkSync(join(dir, "ext[1]", "acme"), join(root, "plays", "acme"));
  const why = `Plan did not run: the play's folder ${join(root, "plays", "acme", "p1")} (really ${join(realpathSync(dir), "ext[1]", "acme", "p1")}) has [, ] or \\ ${RISK} Rename or move the folder that link leads to, and point the link at its new place, then gw retry acme/p1.`;
  expect(problems(root)).toEqual({ scripted: null, headless: why, herdr: why });
});

test("a rule Claude Code wouldn't match is never built", () => {
  for (const path of ["/f[1]/state.json", "/f\\1/**", "state/clay-cli/**", "/f[1]/**/[tT][sS][cC][oO][nN][fF][iI][gG].[jJ][sS][oO][nN]"]) expect(() => denyPathRule("Edit", path)).toThrow(`would not match Edit(/${path})`);
  expect(denyPathRule("Read", "/f (1)/{a,b}/**")).toBe("Read(//f (1)/{a,b}/**)");
  const root = "/f[1]";
  expect(() => stageDisallowedTools({ factory: { root } as Factory, play: { client: "acme", id: "p1" }, stage: "build", attempt: 1, dir: `${root}/plays/acme/p1` } as unknown as StageContext)).toThrow("would not match");
});
