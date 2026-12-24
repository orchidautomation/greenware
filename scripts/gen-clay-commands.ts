import { join } from "node:path";
import { generateClayCatalog } from "../src/clay/catalog.ts";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { writeAtomic } from "../src/core/fsutil.ts";

/** Read `bin`'s help tree and write the command catalog and the CLI reference under `root`. */
export async function writeClayCatalog(bin: string, root = PACKAGE_ROOT) {
  const { catalog, reference } = await generateClayCatalog(bin);
  writeAtomic(join(root, "src/clay/commands.json"), `${JSON.stringify(catalog, null, 1)}\n`);
  writeAtomic(join(root, "knowledge/clay-official/cli-reference.md"), reference);
  return { catalog, reference };
}

if (import.meta.main) {
  const { catalog } = await writeClayCatalog(process.argv[2] ?? process.env.GW_CLAY_BIN ?? "clay");
  console.log(`Clay ${catalog.version}: wrote ${catalog.count} command paths`);
}
