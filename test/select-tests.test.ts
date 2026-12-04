import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { selectTests, trackedFiles } from "../scripts/ci/select-tests.ts";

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
