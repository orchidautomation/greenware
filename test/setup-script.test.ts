import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readiness } from "../scripts/setup.ts";

const checkout = (pin: string, installed: boolean) => {
  const root = mkdtempSync(join(tmpdir(), "gw-setup-"));
  writeFileSync(join(root, ".bun-version"), `${pin}\n`);
  if (installed) mkdirSync(join(root, "node_modules"));
  return root;
};

test("a checkout on the pinned Bun with dependencies installed is ready", () => {
  expect(readiness(checkout("1.3.14", true), "1.3.14", () => true)).toEqual({ ok: true, problems: [] });
});

test("the wrong Bun, missing dependencies and a lockfile that disagrees with package.json are each named", () => {
  const r = readiness(checkout("1.3.14", false), "1.2.0", () => false);
  expect(r.ok).toBe(false);
  expect(r.problems).toEqual([
    "Bun is 1.2.0, but .bun-version pins 1.3.14 (CI runs 1.3.14): install it with `curl -fsSL https://bun.sh/install | bash -s bun-v1.3.14`.",
    "node_modules is missing: run `bun scripts/setup.ts`.",
    "bun.lock doesn't match package.json (`bun install --frozen-lockfile` refuses it): that is a change to review, not something setup fixes.",
  ]);
});

test("the pin is the version CI installs", () => {
  const pin = readFileSync(join(import.meta.dir, "..", ".bun-version"), "utf8").trim();
  expect(pin).toMatch(/^\d+\.\d+\.\d+$/);
  expect(readFileSync(join(import.meta.dir, "..", ".github", "workflows", "ci.yml"), "utf8")).toContain("bun-version-file: .bun-version");
});

test("Node, which only the docs site needs, is pinned where the docs build reads it", () => {
  const root = join(import.meta.dir, "..");
  const pin = readFileSync(join(root, ".node-version"), "utf8").trim();
  const engine = JSON.parse(readFileSync(join(root, "docs-site", "package.json"), "utf8")).engines.node as string;
  expect(engine.startsWith(`>=${pin}.`)).toBe(true);
  expect(readFileSync(join(root, ".github", "workflows", "docs.yml"), "utf8")).toContain("node-version-file: .node-version");
});
