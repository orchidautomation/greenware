// Regenerate src/clay/commands.json (every valid `clay` command path) from the --help tree.
// Usage: bun scripts/gen-clay-commands.ts knowledge/clay-official/cli-reference.md
import { readFileSync, writeFileSync } from "node:fs";

const src = process.argv[2] ?? "knowledge/clay-official/cli-reference.md";
const text = readFileSync(src, "utf8");
const version = /@clay-run\/cli` ([\d.]+)|@clay-run\/cli\)? ?([\d.]+)?/.exec(text);
const paths = [...text.matchAll(/^## clay ?(.*)$/gm)].map((m) => m[1]!.trim()).filter(Boolean);
const unique = [...new Set(paths)].sort();
writeFileSync(
  "src/clay/commands.json",
  `${JSON.stringify({ source: "clay --help (@clay-run/cli)", generated: new Date().toISOString().slice(0, 10), count: unique.length, commands: unique }, null, 1)}\n`,
);
console.log(`wrote ${unique.length} command paths${version ? "" : ""}`);
