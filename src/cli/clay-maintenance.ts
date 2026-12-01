import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import reviewed from "../clay/commands.json" with { type: "json" };
import { generateClayCatalog, readClayVersion } from "../clay/catalog.ts";
import { CLAY_KNOWLEDGE, refreshOfficialClaySkills } from "../clay/official.ts";
import { stateDir } from "../core/factory.ts";
import { writeJson, writeAtomic } from "../core/fsutil.ts";
import { ensureClayCli } from "./claycli.ts";

const matchesReviewed = (c: { version?: string; commands?: unknown }) =>
  c.version === reviewed.version && JSON.stringify(c.commands) === JSON.stringify(reviewed.commands);

/**
 * What the catalog check depends on: the Clay binary (its resolved path, size and modified time, and the version
 * it reports) and the reviewed catalog this Greenware ships. Same key, same verified result.
 */
export function clayCatalogKey(bin: string): string {
  // ensureClayCli can return a bare `clay` (found on PATH), so resolve it the way a spawn would.
  const onPath = bin.includes("/") ? bin : Bun.which(bin, { PATH: process.env.PATH ?? "" });
  if (!onPath) throw new Error(`The Clay CLI (${bin}) isn't on PATH`);
  const real = realpathSync(onPath);
  const st = statSync(real);
  const facts = { real, size: st.size, mtimeMs: st.mtimeMs, version: readClayVersion(onPath), reviewed };
  return createHash("sha256").update(JSON.stringify(facts)).digest("hex").slice(0, 32);
}

/**
 * Check the installed Clay CLI's help against Greenware's reviewed catalog and write the catalog clayx reads.
 * The check runs `clay … --help` for every command (seconds), so a verified result is kept under the state dir,
 * keyed by clayCatalogKey: an update with the same Clay binary and the same reviewed catalog reuses it, after
 * comparing it with the reviewed catalog again. Anything else rebuilds and re-checks from the binary.
 */
export async function refreshClayCatalog(bin: string, dir = CLAY_KNOWLEDGE, cacheRoot = join(stateDir(), "clay-catalog")): Promise<"reused" | "checked"> {
  const key = clayCatalogKey(bin);
  const cached = join(cacheRoot, key);
  if (existsSync(join(cached, "commands.json")) && existsSync(join(cached, "cli-reference.md"))) {
    const catalog = JSON.parse(readFileSync(join(cached, "commands.json"), "utf8")) as { version?: string; commands?: unknown };
    if (!matchesReviewed(catalog)) {
      throw new Error(`The saved Clay catalog in ${cached} differs from Greenware's reviewed ${reviewed.version} catalog; refusing to use it (delete that folder to check the Clay CLI again)`);
    }
    writeJson(join(dir, "commands.json"), catalog);
    writeAtomic(join(dir, "cli-reference.md"), readFileSync(join(cached, "cli-reference.md"), "utf8"));
    return "reused";
  }
  const { catalog, reference } = await generateClayCatalog(bin);
  if (!matchesReviewed(catalog)) {
    throw new Error(`Installed Clay CLI help differs from Greenware's reviewed ${reviewed.version} catalog; refusing to replace it`);
  }
  writeJson(join(dir, "commands.json"), catalog);
  writeAtomic(join(dir, "cli-reference.md"), reference);
  // Keep only the current result: an older key belongs to a Clay binary or reviewed catalog no longer in use.
  if (existsSync(cacheRoot)) for (const old of readdirSync(cacheRoot)) if (old !== key) rmSync(join(cacheRoot, old), { recursive: true, force: true });
  mkdirSync(cached, { recursive: true });
  writeJson(join(cached, "commands.json"), catalog);
  writeAtomic(join(cached, "cli-reference.md"), reference);
  return "checked";
}

if (import.meta.main && !process.env.GREENWARE_SKIP_CLAY) {
  try {
    const bin = ensureClayCli(console.log);
    const how = await refreshClayCatalog(bin);
    await refreshOfficialClaySkills(reviewed.version);
    const catalogLine = how === "reused" ? "reused the command catalog checked for this Clay CLI" : "checked the command catalog";
    console.log(`✓ Clay ${reviewed.version}: ${catalogLine} and refreshed the official skills`);
  } catch (e) {
    console.error(`Greenware Clay setup: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
