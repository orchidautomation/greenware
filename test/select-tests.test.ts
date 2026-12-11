import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ALSO_SELECTS, NAMED_AS, selectTests, trackedFiles, versionOnly } from "../scripts/ci/select-tests.ts";

// A small repository, so expected selections come from reading the files, not from re-running the selector's logic.
const REPO: Record<string, string> = {
  "src/core/gates.ts": `import { sign } from "./integrity.ts";\nexport const gate = sign;`,
  "src/core/integrity.ts": `export const sign = 1;`,
  "src/core/unused.ts": `export const nobody = 1;`,
  "src/cli/main.ts": `import { gate } from "../core/gates";\nconsole.log(gate);`,
  "src/clay/twin.ts": `export const twin = 1;`,
  "test/gates.test.ts": `import { gate } from "../src/core/gates.ts";`,
  "test/cli.test.ts": `import { join } from "node:path";\nconst MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");`,
  "test/twin.test.ts": `import { twin } from "../src/clay/twin.ts";`,
  "test/docs.test.ts": `const DOC = readFileSync(join(ROOT, "docs", "reference", "cli.mdx"), "utf8");`,
  "test/walk.test.ts": `walkthrough("docs/install.mdx", "## Step");`,
  "test/contract.test.ts": `read("agent.yaml"); read(".claude/settings.json");`,
  "agent.yaml": "schema: orchid.agent/v2",
  ".claude/settings.json": "{}",
  "test/__snapshots__/board.test.tsx.snap": "",
  "test/board.test.tsx": `export {};`,
  "docs/reference/cli.mdx": "# CLI",
  "docs/install.mdx": "# Install",
  "docs/guides/herdr.mdx": "# Herdr",
  "prompts/stages/plan.md": "plan prompt",
  "fixtures/scripted/onboard/CLAUDE.md": "fake",
  ".github/workflows/docs.yml": "name: docs",
  ".github/workflows/ci.yml": "name: ci",
  "bun.lock": "{}",
  "README.md": "# Greenware",
};
const select = (...changed: string[]) => selectTests({ changed, files: Object.keys(REPO), read: (f) => REPO[f]! });

test("a changed engine file selects the tests that import it, directly or through the CLI they spawn", () => {
  expect(select("src/core/integrity.ts").tests).toEqual(["./test/cli.test.ts", "./test/gates.test.ts"]);
  expect(select("src/clay/twin.ts").tests).toEqual(["./test/twin.test.ts"]);
});

test("a changed test runs only itself, and a snapshot runs the test that owns it", () => {
  expect(select("test/twin.test.ts").tests).toEqual(["./test/twin.test.ts"]);
  expect(select("test/__snapshots__/board.test.tsx.snap").tests).toEqual(["./test/board.test.tsx"]);
});

test("a docs page runs the tests that read it by path, and none when no test reads it", () => {
  expect(select("docs/reference/cli.mdx").tests).toEqual(["./test/docs.test.ts"]);
  expect(select("docs/install.mdx").tests).toEqual(["./test/walk.test.ts"]);
  expect(select("docs/guides/herdr.mdx")).toEqual({ tests: [], reason: "no test reads the changed files" });
  expect(select("README.md", ".github/workflows/docs.yml").tests).toEqual([]);
  // A dot-folder path is repository-relative, not relative to the test; a bare name is a root file.
  expect(select(".claude/settings.json").tests).toEqual(["./test/contract.test.ts"]);
  expect(select("agent.yaml").tests).toEqual(["./test/contract.test.ts"]);
});

test("anything that can change every result, or data read by name, runs everything", () => {
  expect(select("bun.lock").tests).toBe("all");
  expect(select(".github/workflows/ci.yml").tests).toBe("all");
  expect(select("scripts/ci/select-tests.ts").tests).toBe("all");
  expect(select("prompts/stages/plan.md").tests).toBe("all");
  expect(select("fixtures/scripted/onboard/CLAUDE.md").tests).toBe("all");
});

test("code no test reaches runs everything rather than coming back empty and green", () => {
  const s = select("src/core/unused.ts");
  expect(s.tests).toBe("all");
  expect(s.reason).toBe("no test reaches src/core/unused.ts");
  expect(select("src/clay/gone.ts").tests).toBe("all");
});

test("a deleted file is no longer listed, but the tests whose imports still name it are selected", () => {
  const files = Object.keys(REPO).filter((f) => f !== "src/core/integrity.ts");
  const s = selectTests({ changed: ["src/core/integrity.ts"], files, read: (f) => REPO[f]! });
  expect(s.tests).toEqual(["./test/cli.test.ts", "./test/gates.test.ts"]);
});

test("no changed files selects nothing", () => {
  expect(select()).toEqual({ tests: [], reason: "no changed files" });
});

test("on this repository, the CLI-spawning tests depend on src/cli/main.ts and docs tests on their pages", () => {
  const files = trackedFiles();
  const read = (f: string) => readFileSync(join(import.meta.dir, "..", f), "utf8");
  const main = selectTests({ changed: ["src/cli/main.ts"], files, read });
  expect(main.tests).toContain("./test/cli-docs.test.ts");
  expect(main.tests).toContain("./test/walkthrough.test.ts");
  expect(selectTests({ changed: ["docs/reference/cli.mdx"], files, read }).tests).toContain("./test/cli-docs.test.ts");
});

// Version bumps, plugin skills and the stage agents' shim (ORCHID-394): each selected the whole suite.
const PKG = (version: string, deps: Record<string, string> = { zod: "^4.1.0" }) => JSON.stringify({ name: "greenware", version, dependencies: deps }, null, 2);
const MORE: Record<string, string> = {
  ...REPO,
  "package.json": PKG("0.16.0"),
  "test/install.test.ts": `tar(["src", "package.json", "bun.lock"]);`,
  "claude-plugin/skills/greenware/SKILL.md": "---\nname: greenware\n---",
  "claude-plugin/hooks/update-notice.sh": "#!/bin/sh",
  "claude-plugin/.claude-plugin/plugin.json": "{}",
  ".claude-plugin/marketplace.json": "{}",
  "test/skills.test.ts": `const SKILLS = join(import.meta.dir, "..", "claude-plugin", "skills");`,
  "test/market.test.ts": `read(join(root, ".claude-plugin", "marketplace.json")); read(join(root, "claude-plugin", ".claude-plugin", "plugin.json"));`,
  ".codex/config.toml": "",
  "src/core/factory.ts": `const body = \`exec bun "\${join(PACKAGE_ROOT, "src", "cli", "main.ts")}"\`;\nexport const f = 1;`,
  "src/core/engine.ts": `import { f } from "./factory.ts";\nexport const e = f;`,
  "src/cli/help.ts": `export const help = "";`,
  "src/cli/gw-clay.ts": `import { e } from "../core/engine.ts";\nexport const gwClay = e;`,
  "src/runner/scripted.ts": `import { e } from "../core/engine.ts";\nexport const SCRIPTED_DIR = join(PACKAGE_ROOT, "fixtures", "scripted");`,
  "fixtures/scripted/gw-clay.ts": `import { gwClay } from "../../src/cli/gw-clay.ts";`,
  "fixtures/scripted/lookalikes/build/script.ts": `import { gwClayCall } from "../../gw-clay.ts";`,
  "test/engine.test.ts": `import { e } from "../src/core/engine.ts";`,
  "test/pipeline.test.ts": `import { ScriptedRunner } from "../src/runner/scripted.ts";`,
  "test/help.test.ts": `import { help } from "../src/cli/help.ts";`,
};
MORE["src/cli/main.ts"] = `${REPO["src/cli/main.ts"]}\nimport { help } from "./help.ts";\nimport { gwClay } from "./gw-clay.ts";`;
const selectMore = (changed: string[], previous?: Record<string, string>, now: Record<string, string> = MORE) =>
  selectTests({ changed, files: Object.keys(now), read: (f) => now[f]!, previous: previous && ((f) => previous[f] ?? null) });

test("a package.json change to its version alone runs only the tests that name the file; anything more runs everything", () => {
  const before = { "package.json": PKG("0.15.0") };
  expect(selectMore(["package.json"], before)).toEqual({ tests: ["./test/install.test.ts"], reason: "1 test file(s) reach the 1 changed file(s)" });
  // A dependency, a reordered or unparseable file, or no way to see the old file: everything, as before.
  expect(selectMore(["package.json"], { "package.json": PKG("0.15.0", { zod: "^4.0.0" }) }).tests).toBe("all");
  // Moving the version key is still a version change; reordering anything else is not.
  expect(selectMore(["package.json"], { "package.json": JSON.stringify({ version: "0.15.0", name: "greenware", dependencies: { zod: "^4.1.0" } }) }).tests).toEqual(["./test/install.test.ts"]);
  expect(selectMore(["package.json"], { "package.json": JSON.stringify({ dependencies: { zod: "^4.1.0" }, name: "greenware", version: "0.15.0" }) }).tests).toBe("all");
  expect(selectMore(["package.json"], { "package.json": "{" }).tests).toBe("all");
  expect(selectMore(["package.json"], {}).tests).toBe("all");
  expect(selectMore(["package.json"]).tests).toBe("all");
  expect(selectMore(["package.json", "bun.lock"], before).tests).toBe("all");
  expect(versionOnly(PKG("1"), PKG("2"))).toBe(true);
  expect(versionOnly("[]", "[]")).toBe(false);
  expect(versionOnly(null, PKG("2"))).toBe(false);
});

test("plugin skills and manifests and the Codex config run only the tests that read them; plugin hooks still run everything", () => {
  expect(selectMore(["claude-plugin/skills/greenware/SKILL.md"]).tests).toEqual(["./test/skills.test.ts"]);
  expect(selectMore([".claude-plugin/marketplace.json", "claude-plugin/.claude-plugin/plugin.json"]).tests).toEqual(["./test/market.test.ts"]);
  expect(selectMore([".codex/config.toml"])).toEqual({ tests: [], reason: "no test reads the changed files" });
  expect(selectMore(["claude-plugin/hooks/update-notice.sh"]).tests).toBe("all");
});

test("the gw shim factory.ts writes reaches only gw clay: other CLI changes no longer select everything that imports factory.ts", () => {
  // help.ts reaches main.ts, which the CLI tests spawn, but not engine.test.ts or pipeline.test.ts.
  expect(selectMore(["src/cli/help.ts"]).tests).toEqual(["./test/cli.test.ts", "./test/help.test.ts"]);
  expect(selectMore(["src/cli/main.ts"]).tests).toEqual(["./test/cli.test.ts"]);
  // gw clay itself is what stage agents run through the shim, and what the scripted fixtures run in-process.
  // (through main.ts, through factory.ts's shim to engine.ts, and through the fixture scripts scripted.ts runs)
  expect(selectMore(["src/cli/gw-clay.ts"]).tests).toEqual(["./test/cli.test.ts", "./test/engine.test.ts", "./test/pipeline.test.ts"]);
  // A fixture script is code the scripted runner runs: scripted.ts names its folder, so its tests are selected.
  expect(selectMore(["fixtures/scripted/gw-clay.ts"]).tests).toEqual(["./test/pipeline.test.ts"]);
  expect(selectMore(["fixtures/scripted/lookalikes/build/script.ts"]).tests).toEqual(["./test/pipeline.test.ts"]);
});

test("on this repository, the shim mapping still names real files, and pipeline tests follow gw clay but not the rest of the CLI", () => {
  const files = trackedFiles();
  const read = (f: string) => readFileSync(join(import.meta.dir, "..", f), "utf8");
  for (const [from, map] of Object.entries(NAMED_AS)) {
    expect(files).toContain(from);
    for (const [named, runs] of Object.entries(map)) {
      expect(files).toContain(runs);
      expect(read(from)).toContain(named.split("/").map((s) => `"${s}"`).join(", ")); // still written there as join(…, "src", "cli", "main.ts")
    }
  }
  const help = selectTests({ changed: ["src/cli/help.ts"], files, read });
  expect(help.tests).not.toContain("./test/pipeline.test.ts");
  expect(help.tests).toContain("./test/help.test.ts");
  expect(selectTests({ changed: ["src/cli/gw-clay.ts"], files, read }).tests).toContain("./test/pipeline.test.ts");
  expect(selectTests({ changed: ["claude-plugin/skills/greenware/SKILL.md"], files, read }).tests).toContain("./test/skills.test.ts");
});

// ORCHID 580: the real-plan corpus runs for every change to plan validation, the engine and the gates, including
// engine.ts, which no import leads from to the corpus test.
test("a change to plan validation, the engine or the gates always selects the real-plan corpus", () => {
  const repo: Record<string, string> = {
    "src/core/engine.ts": `export const run = 1;`,
    "src/core/validate.ts": `export const validate = 1;`,
    "src/core/promote.ts": `export const promote = 1;`,
    "test/engine.test.ts": `import { run } from "../src/core/engine.ts";`,
    "test/promote.test.ts": `import { promote } from "../src/core/promote.ts";`,
    "test/real-plans.test.ts": `export {};`,
  };
  const pick = (...changed: string[]) => selectTests({ changed, files: Object.keys(repo), read: (f) => repo[f]! }).tests;
  expect(pick("src/core/engine.ts")).toEqual(["./test/engine.test.ts", "./test/real-plans.test.ts"]);
  // No test imports validate.ts here: the rule alone selects the corpus, instead of "no test reaches it, run everything".
  expect(pick("src/core/validate.ts")).toEqual(["./test/real-plans.test.ts"]);
  // A file outside the rule is selected by its imports only.
  expect(pick("src/core/promote.ts")).toEqual(["./test/promote.test.ts"]);
  // A repository without the corpus test selects nothing extra (the rule never names a missing file).
  const without = selectTests({ changed: ["src/core/engine.ts"], files: Object.keys(repo).filter((f) => f !== "test/real-plans.test.ts"), read: (f) => repo[f]! }).tests;
  expect(without).toEqual(["./test/engine.test.ts"]);
});

test("on this repository, every file the corpus rule names exists, and each selects the corpus test", () => {
  const files = trackedFiles();
  for (const [file, tests] of Object.entries(ALSO_SELECTS)) {
    expect(files).toContain(file);
    for (const t of tests) expect(files).toContain(t);
    const picked = selectTests({ changed: [file], files, read: (f) => readFileSync(f, "utf8") }).tests;
    expect(picked === "all" ? "all" : picked).toEqual(expect.arrayContaining(["./test/real-plans.test.ts"]));
  }
});
