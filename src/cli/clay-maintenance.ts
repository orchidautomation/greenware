import { join } from "node:path";
import reviewed from "../clay/commands.json" with { type: "json" };
import { generateClayCatalog } from "../clay/catalog.ts";
import { CLAY_KNOWLEDGE, refreshOfficialClaySkills } from "../clay/official.ts";
import { writeJson, writeAtomic } from "../core/fsutil.ts";
import { ensureClayCli } from "./claycli.ts";

export async function refreshClayCatalog(bin: string, dir = CLAY_KNOWLEDGE): Promise<void> {
  const { catalog, reference } = await generateClayCatalog(bin);
  if (catalog.version !== reviewed.version || JSON.stringify(catalog.commands) !== JSON.stringify(reviewed.commands)) {
    throw new Error(`Installed Clay CLI help differs from Greenware's reviewed ${reviewed.version} catalog; refusing to replace it`);
  }
  writeJson(join(dir, "commands.json"), catalog);
  writeAtomic(join(dir, "cli-reference.md"), reference);
}

if (import.meta.main && !process.env.GREENWARE_SKIP_CLAY) {
  try {
    const bin = ensureClayCli(console.log);
    await refreshClayCatalog(bin);
    await refreshOfficialClaySkills(reviewed.version);
    console.log(`✓ Clay ${reviewed.version}: checked the command catalog and refreshed the official skills`);
  } catch (e) {
    console.error(`Greenware Clay setup: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
