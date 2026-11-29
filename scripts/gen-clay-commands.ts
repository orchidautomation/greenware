import { join } from "node:path";
import { generateClayCatalog } from "../src/clay/catalog.ts";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { writeAtomic } from "../src/core/fsutil.ts";

const bin = process.argv[2] ?? process.env.GW_CLAY_BIN ?? "clay";
const { catalog, reference } = await generateClayCatalog(bin);
writeAtomic(join(PACKAGE_ROOT, "src/clay/commands.json"), `${JSON.stringify(catalog, null, 1)}\n`);
writeAtomic(join(PACKAGE_ROOT, "knowledge/clay-official/cli-reference.md"), reference);
console.log(`Clay ${catalog.version}: wrote ${catalog.count} command paths`);
