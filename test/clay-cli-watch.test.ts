/**
 * The Clay CLI watcher's diff and report (scripts/clay-cli-watch.ts), on the 1.23.0 and 1.32.0 catalogs and their
 * `clay --help` references (fixtures/clay-cli). The reference fixtures are generateClayCatalog's output for each
 * version, cut to each help page's `Usage:`, `Options:` and `Global Options:` lines, the parts the flag diff reads.
 */
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import catalog123 from "../fixtures/clay-cli/commands-1.23.0.json" with { type: "json" };
import catalog132 from "../fixtures/clay-cli/commands-1.32.0.json" with { type: "json" };
import { type CatalogSide, diffCatalogs, isNewer, parseFlags, renderReport } from "../scripts/clay-cli-watch.ts";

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
