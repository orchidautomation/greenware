import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { resolveBlueprints } from "../src/core/blueprints.ts";

const ROOT = join(import.meta.dir, "..");
const CATALOG = readFileSync(join(ROOT, "docs", "reference", "blueprints.mdx"), "utf8");
const SHIPPED = resolveBlueprints(null).map((b) => b.id);

/** The ids the catalog gives a section, from headings like "### `lookalikes`: closed-won lookalikes". */
function catalogIds(text: string): string[] {
  return [...text.matchAll(/^### `([a-z0-9-]+)`/gm)].map((m) => m[1]!);
}

function catalogGaps(shipped: readonly string[], text: string): { missing: string[]; unknown: string[] } {
  const listed = catalogIds(text);
  return { missing: shipped.filter((id) => !listed.includes(id)), unknown: listed.filter((id) => !shipped.includes(id)) };
}

test("docs/reference/blueprints.mdx has a section for every shipped blueprint, and none that isn't shipped", () => {
  expect(SHIPPED.length).toBe(16);
  expect(catalogGaps(SHIPPED, CATALOG)).toEqual({ missing: [], unknown: [] });
  expect(new Set(catalogIds(CATALOG)).size).toBe(catalogIds(CATALOG).length);
});

test("a blueprint folder the catalog doesn't list is reported missing", () => {
  expect(catalogGaps([...SHIPPED, "renewal-risk"], CATALOG).missing).toEqual(["renewal-risk"]);
  expect(catalogGaps(SHIPPED.filter((id) => id !== "scoring"), CATALOG).unknown).toEqual(["scoring"]);
});

test("each play recipe names a shipped blueprint id, and the catalog links back to it", () => {
  const recipes: Record<string, string> = {
    "01-closed-won-lookalikes.md": "lookalikes",
    "02-champion-job-change.md": "champion-tracking",
    "03-stacked-signals.md": "signal-outbound",
    "04-inbound-demo-routing.md": "inbound-routing",
    "05-no-audiences.md": "lookalikes",
  };
  for (const [file, id] of Object.entries(recipes)) {
    const text = readFileSync(join(ROOT, "docs", "cookbook", file), "utf8");
    const line = text.split("\n").find((l) => l.startsWith("**Blueprint:**"));
    expect(line, file).toContain(`\`${id}\``);
    expect(SHIPPED).toContain(id);
    expect(line, file).toContain("No-Audiences");
    expect(CATALOG).toContain(`/cookbook/${file.replace(/^\d+-/, "").replace(/\.md$/, "")}`);
  }
});
