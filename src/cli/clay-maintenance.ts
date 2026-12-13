import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import reviewed from "../clay/commands.json" with { type: "json" };
import { generateClayCatalog, readClayVersion } from "../clay/catalog.ts";
import { CLAY_KNOWLEDGE, isCompatibleCliVersion, refreshOfficialClaySkills } from "../clay/official.ts";
import { stateDir } from "../core/factory.ts";
import { writeJson, writeAtomic } from "../core/fsutil.ts";
import { ensureClayCli } from "./claycli.ts";

const matchesReviewed = (c: { version?: string; commands?: unknown }) =>
  c.version === reviewed.version && JSON.stringify(c.commands) === JSON.stringify(reviewed.commands);

/**
 * Locate the underlying `@clay-run/cli` package entry (`dist/index.js`) and `package.json` behind a launcher script.
 * Returns null for standalone binaries or fake test binaries that have no `node_modules/@clay-run/cli`.
 */
function resolveManagedClayImpl(realBin: string): { entryPath: string; pkgPath: string } | null {
  // 1. Check the launcher text for an explicit `--bun <path>/node_modules/@clay-run/cli/dist/index.js` target.
  try {
    const st = statSync(realBin);
    if (st.isFile() && st.size <= 4096) {
      const text = readFileSync(realBin, "utf8");
      const m = /--bun\s+['"]?([^'"\s]+\/node_modules\/@clay-run\/cli\/dist\/index\.js)['"]?/.exec(text);
      if (m?.[1] && existsSync(m[1])) {
        const entryPath = realpathSync(m[1]);
        const pkgPath = join(dirname(dirname(entryPath)), "package.json");
        return { entryPath, pkgPath };
      }
    }
  } catch {
    /* not a readable text wrapper */
  }
  // 2. Check the standard Greenware layout: <root>/bin/clay -> <root>/node_modules/@clay-run/cli/dist/index.js.
  const siblingEntry = join(dirname(dirname(realBin)), "node_modules", "@clay-run", "cli", "dist", "index.js");
  if (existsSync(siblingEntry)) {
    const entryPath = realpathSync(siblingEntry);
    const pkgPath = join(dirname(dirname(entryPath)), "package.json");
    return { entryPath, pkgPath };
  }
  return null;
}

/**
 * What the catalog check depends on: for a managed Clay CLI launcher, the actual `@clay-run/cli` implementation
 * (`node_modules/@clay-run/cli/dist/index.js` content hash + `package.json` version) rather than the 2-line shell
 * wrapper; for a standalone binary, its resolved path, size and modified time. Plus the version it reports and
 * the reviewed catalog this Greenware ships. Same key, same verified result.
 */
export function clayCatalogKey(bin: string): string {
  // ensureClayCli can return a bare `clay` (found on PATH), so resolve it the way a spawn would.
  const onPath = bin.includes("/") ? bin : Bun.which(bin, { PATH: process.env.PATH ?? "" });
  if (!onPath) throw new Error(`The Clay CLI (${bin}) isn't on PATH`);
  const real = realpathSync(onPath);
  const impl = resolveManagedClayImpl(real);
  if (impl) {
    const entrySha256 = createHash("sha256").update(readFileSync(impl.entryPath)).digest("hex");
    let pkgVersion: string | null = null;
    try {
      pkgVersion = (JSON.parse(readFileSync(impl.pkgPath, "utf8")) as { version?: string }).version ?? null;
    } catch {
      /* package.json optional */
    }
    const facts = { entryReal: impl.entryPath, entrySha256, pkgVersion, version: readClayVersion(onPath), reviewed };
    return createHash("sha256").update(JSON.stringify(facts)).digest("hex").slice(0, 32);
  }
  const st = statSync(real);
  const facts = { real, size: st.size, mtimeMs: st.mtimeMs, version: readClayVersion(onPath), reviewed };
  return createHash("sha256").update(JSON.stringify(facts)).digest("hex").slice(0, 32);
}

/** Reason `knowledge/clay-official/cli-reference.md` or `commands.json` is missing or stale, or null when current. */
export function clayCatalogStaleReason(dir = CLAY_KNOWLEDGE): string | null {
  const refPath = join(dir, "cli-reference.md");
  const cmdPath = join(dir, "commands.json");
  if (!existsSync(refPath)) return "knowledge/clay-official/cli-reference.md is missing";
  const refHead = readFileSync(refPath, "utf8").split("\n", 1)[0] ?? "";
  const expectedHead = `# Clay CLI reference (clay --version: ${reviewed.version})`;
  if (!refHead.startsWith(expectedHead)) return `knowledge/clay-official/cli-reference.md is stale (expected ${reviewed.version})`;
  if (!existsSync(cmdPath)) return "knowledge/clay-official/commands.json is missing";
  try {
    const catalog = JSON.parse(readFileSync(cmdPath, "utf8")) as { version?: string; commands?: unknown };
    if (!matchesReviewed(catalog)) return `knowledge/clay-official/commands.json does not match reviewed ${reviewed.version} catalog`;
  } catch {
    return "knowledge/clay-official/commands.json can't be parsed";
  }
  return null;
}

/** Reason `knowledge/clay-official/agent-plugins` is missing or incompatible with the pinned CLI, or null when current. */
export function clayOfficialSkillsStaleReason(dir = CLAY_KNOWLEDGE): string | null {
  const root = join(dir, "agent-plugins");
  const skillsDir = join(root, "clay", "skills");
  const minPath = join(root, "clay", "cli-min-version");
  if (!existsSync(root) || !existsSync(skillsDir)) return "knowledge/clay-official/agent-plugins is missing";
  let hasSkill = false;
  try {
    const entries = readdirSync(skillsDir, { recursive: true }) as string[];
    hasSkill = entries.some((rel) => lstatSync(join(skillsDir, rel), { throwIfNoEntry: false })?.isFile());
  } catch {
    return "knowledge/clay-official/agent-plugins skills can't be read";
  }
  if (!hasSkill) return "knowledge/clay-official/agent-plugins has no skill files";
  if (!existsSync(minPath)) return "knowledge/clay-official/agent-plugins/clay/cli-min-version is missing";
  const minimum = readFileSync(minPath, "utf8").trim();
  if (!isCompatibleCliVersion(reviewed.version, minimum)) {
    return `official skills require Clay CLI >= ${minimum || "unknown"}, but Greenware pins ${reviewed.version}`;
  }
  return null;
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

/**
 * Refresh the Clay catalog and official skills when missing or stale (or always when `force` is true).
 * Used by `gw doctor --fix` and `gw start` so they heal the full Clay asset set, not just the CLI binary.
 */
export async function syncClayAssets(
  bin: string,
  log: (line: string) => void = () => {},
  opts: { dir?: string; cacheRoot?: string; skillsCacheRoot?: string; force?: boolean } = {},
): Promise<{ catalog: "current" | "reused" | "checked"; skills: "current" | "reused" | "downloaded" }> {
  const dir = opts.dir ?? CLAY_KNOWLEDGE;
  let catalog: "current" | "reused" | "checked" = "current";
  let skills: "current" | "reused" | "downloaded" = "current";
  if (opts.force || clayCatalogStaleReason(dir) !== null) {
    catalog = await refreshClayCatalog(bin, dir, opts.cacheRoot);
    log(`✓ Clay ${reviewed.version} catalog ${catalog === "reused" ? "reused from cache" : "checked"}`);
  }
  if (opts.force || clayOfficialSkillsStaleReason(dir) !== null) {
    skills = await refreshOfficialClaySkills(reviewed.version, dir, fetch, { cacheRoot: opts.skillsCacheRoot });
    log(`✓ Clay ${reviewed.version} official skills ${skills === "reused" ? "restored from cache" : "downloaded"}`);
  }
  return { catalog, skills };
}

if (import.meta.main && !process.env.GREENWARE_SKIP_CLAY) {
  try {
    const bin = ensureClayCli(console.log);
    const how = await refreshClayCatalog(bin);
    const skillsHow = await refreshOfficialClaySkills(reviewed.version);
    const catalogLine = how === "reused" ? "reused the command catalog checked for this Clay CLI" : "checked the command catalog";
    const skillsLine = skillsHow === "reused" ? "restored official skills from cache" : "refreshed the official skills";
    console.log(`✓ Clay ${reviewed.version}: ${catalogLine} and ${skillsLine}`);
  } catch (e) {
    console.error(`Greenware Clay setup: ${e instanceof Error ? e.message : String(e)}`);
    process.exitCode = 1;
  }
}
