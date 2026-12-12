/**
 * The Clay CLI watcher's diff and report (scripts/clay-cli-watch.ts), on the 1.23.0 and 1.32.0 catalogs and their
 * `clay --help` references (fixtures/clay-cli). The reference fixtures are generateClayCatalog's output for each
 * version, cut to each help page's `Usage:`, `Options:` and `Global Options:` lines, the parts the flag diff reads.
 */
import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import catalog123 from "../fixtures/clay-cli/commands-1.23.0.json" with { type: "json" };
import catalog132 from "../fixtures/clay-cli/commands-1.32.0.json" with { type: "json" };
import {
  type CatalogSide,
  diffCatalogs,
  diffPlugins,
  fetchLatestPluginRelease,
  inspectPluginArchive,
  isNewer,
  parseFlags,
  renderPluginReport,
  renderReport,
} from "../scripts/clay-cli-watch.ts";

const FIXTURES = join(import.meta.dir, "..", "fixtures", "clay-cli");
const reference = (v: string) => readFileSync(join(FIXTURES, `cli-reference-${v}.md`), "utf8");
const v123: CatalogSide = { ...catalog123, reference: reference("1.23.0") };
const v132: CatalogSide = { ...catalog132, reference: reference("1.32.0") };

const help = (path: string, options: string[]) =>
  `## clay${path ? ` ${path}` : ""}\n\n\`\`\`\nUsage: clay ${path} [options]\n\nOptions:\n${options.map((o) => `  ${o}  Description.`).join("\n")}\n  -h, --help  display help for command\n\nGlobal Options:\n  -v, --version  print the CLI version and exit\n\`\`\`\n`;

test("1.23.0 to 1.32.0 adds exactly the commands the 1.32.0 catalog has and 1.23.0 lacks, 20 of them, and removes none", () => {
  const diff = diffCatalogs(v123, v132);
  const old = new Set(catalog123.commands);
  const expected = catalog132.commands.filter((c) => !old.has(c));
  expect(expected.length).toBe(20);
  expect(diff.added.map((c) => c.path).sort()).toEqual(expected.sort());
  expect(diff.removed).toEqual([]);
  expect(diff.from).toBe("1.23.0");
  expect(diff.to).toBe("1.32.0");
});

test("sequences launch, sequences resume and approvals tier set come before any read-class command in the report", () => {
  const diff = diffCatalogs(v123, v132);
  for (const path of ["sequences launch", "sequences resume", "approvals tier set"]) {
    expect(diff.added.find((c) => c.path === path)?.cls).toBe("never");
  }
  const lines = renderReport(diff).split("\n");
  const firstRead = lines.findIndex((l) => l.startsWith("- **read**"));
  expect(firstRead).toBeGreaterThan(0);
  for (const path of ["sequences launch", "sequences resume", "approvals tier set"]) {
    const at = lines.indexOf(`- **never** added \`clay ${path}\``);
    expect(at).toBeGreaterThan(0);
    expect(at).toBeLessThan(firstRead);
  }
});

test("a flag added between versions shows on its command, and Global Options are not counted as its flags", () => {
  const diff = diffCatalogs(v123, v132);
  expect(diff.flags.find((c) => c.path === "workflows publish")).toMatchObject({ cls: "gated", added: ["--notes"], removed: [], changed: [] });
  const flags = parseFlags(v132.reference);
  expect([...flags.get("whoami")!.keys()]).toEqual(["--help"]);
  expect(flags.get("")!.get("--intent")).toBe("--intent <text>");
});

test("the same catalog and reference twice give an empty diff", () => {
  const diff = diffCatalogs(v132, v132);
  expect(diff).toEqual({ from: "1.32.0", to: "1.32.0", added: [], removed: [], flags: [] });
  expect(renderReport(diff)).toContain("No command or flag changes.");
});

test("a flag change on a gated command sorts before one on a read command", () => {
  const commands = ["workflows", "workflows list", "workflows publish"];
  const prev: CatalogSide = { version: "1.0.0", commands, reference: help("workflows list", ["--limit <n>"]) + help("workflows publish", ["--yes"]) };
  const next: CatalogSide = {
    version: "1.1.0",
    commands,
    reference: help("workflows list", ["--limit [n]", "--all"]) + help("workflows publish", ["--yes", "--force"]),
  };
  const diff = diffCatalogs(prev, next);
  expect(diff.flags).toEqual([
    { path: "workflows publish", cls: "gated", added: ["--force"], removed: [], changed: [] },
    { path: "workflows list", cls: "read", added: ["--all"], removed: [], changed: [{ flag: "--limit", from: "--limit <n>", to: "--limit [n]" }] },
  ]);
  const report = renderReport(diff);
  const gated = report.indexOf("**gated** flags `clay workflows publish`: +`--force`");
  const read = report.indexOf("**read** flags `clay workflows list`: +`--all`, `--limit <n>` → `--limit [n]`");
  expect(gated).toBeGreaterThan(0);
  expect(read).toBeGreaterThan(gated);
});

test("only a newer release counts as an update", () => {
  expect(isNewer("1.33.0", "1.32.0")).toBe(true);
  expect(isNewer("1.32.10", "1.32.9")).toBe(true);
  expect(isNewer("1.32.0", "1.32.0")).toBe(false);
  expect(isNewer("1.31.5", "1.32.0")).toBe(false);
});

test("clay-cli-watch inspects clay-run/agent-plugins archives, diffs skills and cli-min-version, and renders report", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "gw-plugin-watch-"));
  try {
    const buildTar = (commit: string, minVer: string, skills: Record<string, string>) => {
      const stage = join(tmp, `stage-${commit}`);
      const top = `agent-plugins-${commit}`;
      mkdirSync(join(stage, top, "clay", "skills"), { recursive: true });
      writeFileSync(join(stage, top, "clay", "cli-min-version"), `${minVer}\n`);
      for (const [rel, body] of Object.entries(skills)) {
        const dest = join(stage, top, "clay", "skills", rel);
        mkdirSync(join(dest, ".."), { recursive: true });
        writeFileSync(dest, body);
      }
      const tarPath = join(tmp, `${commit}.tar.gz`);
      expect(Bun.spawnSync(["tar", "-czf", tarPath, "-C", stage, top]).exitCode).toBe(0);
      return new Uint8Array(readFileSync(tarPath));
    };

    const c1 = "1111111111111111111111111111111111111111";
    const c2 = "2222222222222222222222222222222222222222";
    const prev = await inspectPluginArchive(buildTar(c1, "1.32.0", { "workflows/SKILL.md": "# v1\n", "legacy/SKILL.md": "# old\n" }), "v2.47.0", c1);
    const next = await inspectPluginArchive(buildTar(c2, "1.32.1", { "workflows/SKILL.md": "# v2\n", "audiences/SKILL.md": "# new\n" }), "v2.48.0", c2);

    expect(prev.cliMinVersion).toBe("1.32.0");
    expect(prev.skills).toEqual(["legacy/SKILL.md", "workflows/SKILL.md"]);
    const diff = diffPlugins(prev, next);
    expect(diff.changed).toBe(true);
    expect(diff.cliMinVersionChanged).toBe(true);
    expect(diff.addedSkills).toEqual(["audiences/SKILL.md"]);
    expect(diff.removedSkills).toEqual(["legacy/SKILL.md"]);

    const section = renderPluginReport(diff);
    expect(section).toContain("v2.47.0` → `v2.48.0");
    expect(section).toContain("1.32.0` → `1.32.1` **(changed)**");
    expect(section).toContain("+`audiences/SKILL.md`");
    expect(section).toContain("-`legacy/SKILL.md`");
    expect(section).toContain(next.sha256);

    const combined = renderReport(diffCatalogs(v132, v132), diff);
    expect(combined).toContain("## Clay agent-plugins v2.48.0");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("fetchLatestPluginRelease peels annotated tags to their commit SHA", async () => {
  const commit = "abcdef0123456789abcdef0123456789abcdef01";
  const fakeFetch: typeof fetch = Object.assign(async (url: string | URL | Request) => {
    const u = String(url);
    if (u.endsWith("/releases/latest")) return new Response(JSON.stringify({ tag_name: "v2.49.0" }));
    if (u.endsWith("/git/ref/tags/v2.49.0")) {
      return new Response(JSON.stringify({ object: { type: "tag", sha: "9999", url: "https://api.github.com/repos/clay-run/agent-plugins/git/tags/9999" } }));
    }
    if (u.endsWith("/git/tags/9999")) return new Response(JSON.stringify({ object: { type: "commit", sha: commit } }));
    return new Response("not found", { status: 404 });
  }, { preconnect: fetch.preconnect });
  expect(await fetchLatestPluginRelease("clay-run/agent-plugins", fakeFetch)).toEqual({ tag: "v2.49.0", commit });
});
