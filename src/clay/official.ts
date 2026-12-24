import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { PACKAGE_ROOT, stateDir } from "../core/factory.ts";
import pin from "./pin.json" with { type: "json" };

export const CLAY_KNOWLEDGE = join(PACKAGE_ROOT, "knowledge", "clay-official");
export const CLAY_SKILLS_PATH = "clay-official/agent-plugins/clay/skills";
export const CLAY_SKILLS = join(PACKAGE_ROOT, "knowledge", CLAY_SKILLS_PATH);
// The clay-run/agent-plugins release, from src/clay/pin.json, which also holds the Clay CLI version it goes with. scripts/bump-clay.ts
// moves both together with the command catalog: setup refuses a plugin whose cli-min-version is newer than the pinned CLI.
export const PLUGIN_REPO = "clay-run/agent-plugins";
export const PLUGIN_TAG: string = pin.skills.tag;
export const PLUGIN_COMMIT: string = pin.skills.commit;
export const PLUGIN_SHA: string = pin.skills.sha256;
/** The Clay CLI version the pinned plugin archive declares in clay/cli-min-version. */
export const PLUGIN_CLI: string = pin.skills.cliMinVersion;

const SEMVER = /^(\d+)\.(\d+)\.(\d+)(?:\+[0-9A-Za-z.-]+)?$/;

/** Compare two plain x.y.z semver strings (ignoring optional +build metadata). Returns -1, 0, or 1; null if invalid. */
export function compareSemver(a: string, b: string): -1 | 0 | 1 | null {
  const ma = SEMVER.exec(a.trim());
  const mb = SEMVER.exec(b.trim());
  if (!ma || !mb) return null;
  for (let i = 1; i <= 3; i++) {
    const da = Number(ma[i]);
    const db = Number(mb[i]);
    if (da !== db) return da > db ? 1 : -1;
  }
  return 0;
}

/** True when `expectedCli` satisfies `minimum` (`expectedCli >= minimum` under semver). */
export function isCompatibleCliVersion(expectedCli: string, minimum: string | undefined): boolean {
  if (!minimum) return false;
  const cmp = compareSemver(expectedCli, minimum);
  return cmp !== null && cmp >= 0;
}

/** Local cache directory for downloaded official Clay plugin tarballs. */
export function officialSkillsCacheDir(root = stateDir()): string {
  return join(root, "cache", "clay-official");
}

function sha256Hex(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

function writeBytesAtomic(path: string, bytes: Uint8Array): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, bytes);
  renameSync(tmp, path);
}

/** True when `rel` is a safe relative path under `clay/skills/` (any file extension, no traversal or hidden segments). */
function isSafeSkillPath(rel: string): boolean {
  if (!rel.startsWith("clay/skills/") || rel.endsWith("/") || rel.includes("\\") || rel.includes("\0")) return false;
  const segments = rel.slice("clay/skills/".length).split("/");
  return segments.length > 0 && segments.every((seg) => /^[\w-][\w.-]*$/.test(seg));
}

const ALLOWED_PLUGIN_META = new Set([
  "clay/cli-min-version",
  "clay/.claude-plugin/plugin.json",
  "clay/hooks/approve-cli.sh",
]);

function assertSafeEntryName(name: string): void {
  if (!name || name.startsWith("/") || name.includes("\\") || name.includes("\0")) {
    throw new Error(`Unsafe archive entry path: ${JSON.stringify(name)}`);
  }
  const parts = name.replace(/\/+$/, "").split("/");
  if (parts.some((p) => p === ".." || p === ".")) {
    throw new Error(`Unsafe archive entry path (traversal): ${JSON.stringify(name)}`);
  }
}

/**
 * Inspect the raw gzipped tar headers before extraction: reject symlinks, hardlinks, device nodes and any path
 * traversal so a crafted archive can never escape the target directory.
 */
export function validateTarSafety(gzipBytes: Uint8Array): void {
  const tar = Bun.gunzipSync(gzipBytes as Uint8Array<ArrayBuffer>);
  const dec = new TextDecoder();
  let offset = 0;
  let pendingLongName: string | null = null;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((b) => b === 0)) break;
    const rawName = dec.decode(header.subarray(0, 100)).replace(/\0.*$/, "");
    const rawPrefix = dec.decode(header.subarray(345, 500)).replace(/\0.*$/, "");
    const typeflag = String.fromCharCode(header[156]!);
    const sizeText = dec.decode(header.subarray(124, 136)).replace(/\0.*$/, "").trim();
    const size = sizeText ? Number.parseInt(sizeText, 8) : 0;
    if (!Number.isFinite(size) || size < 0) throw new Error("Corrupt tar header size in Clay plugin archive");
    const fullName = pendingLongName ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName);
    pendingLongName = null;

    if (typeflag === "L") {
      // GNU long name block: next entry's name is stored in the data payload.
      const dataStart = offset + 512;
      pendingLongName = dec.decode(tar.subarray(dataStart, dataStart + size)).replace(/\0.*$/, "");
    } else if (typeflag === "x" || typeflag === "g") {
      // PAX extended header: inspect any `path=` override for traversal.
      const dataStart = offset + 512;
      const pax = dec.decode(tar.subarray(dataStart, dataStart + size));
      for (const match of pax.matchAll(/^\d+ path=(.+)$/gm)) {
        assertSafeEntryName(match[1]!);
      }
    } else {
      if (typeflag === "1" || typeflag === "2") {
        throw new Error(`Clay plugin archive contains a disallowed link entry (${fullName})`);
      }
      if (typeflag === "3" || typeflag === "4" || typeflag === "6") {
        throw new Error(`Clay plugin archive contains a disallowed special file (${fullName})`);
      }
      if (fullName) assertSafeEntryName(fullName);
    }

    offset += 512 + Math.ceil(size / 512) * 512;
  }
}

export interface RefreshOfficialSkillsOptions {
  cacheRoot?: string;
  pin?: { repo?: string; commit: string; sha: string };
}

export async function refreshOfficialClaySkills(
  expectedCli: string,
  dir = CLAY_KNOWLEDGE,
  download = fetch,
  opts: RefreshOfficialSkillsOptions = {},
): Promise<"reused" | "downloaded"> {
  const repo = opts.pin?.repo ?? PLUGIN_REPO;
  const commit = opts.pin?.commit ?? PLUGIN_COMMIT;
  const sha = opts.pin?.sha ?? PLUGIN_SHA;
  const archiveRoot = `${repo.split("/").pop()}-${commit}/`;
  const cacheRoot = opts.cacheRoot ?? officialSkillsCacheDir();
  const cacheKey = `${repo.replace(/[^a-zA-Z0-9._-]+/g, "--")}-${commit}-${sha.slice(0, 16)}.tar.gz`;
  const cacheFile = join(cacheRoot, cacheKey);

  let bytes: Uint8Array | null = null;
  let source: "reused" | "downloaded" = "downloaded";
  const cachedStat = lstatSync(cacheFile, { throwIfNoEntry: false });
  if (cachedStat?.isFile()) {
    const candidate = new Uint8Array(readFileSync(cacheFile));
    if (sha256Hex(candidate) === sha) {
      bytes = candidate;
      source = "reused";
    }
  }

  if (!bytes) {
    const response = await download(`https://codeload.github.com/${repo}/tar.gz/${commit}`, { signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`Clay plugin download failed (HTTP ${response.status})`);
    const downloaded = new Uint8Array(await response.arrayBuffer());
    if (sha256Hex(downloaded) !== sha) {
      throw new Error("Clay plugin archive does not match the pinned checksum");
    }
    bytes = downloaded;
    source = "downloaded";
    // Cache the verified tarball locally so subsequent `gw update` / `gw doctor --fix` runs don't hit the network.
    mkdirSync(cacheRoot, { recursive: true });
    writeBytesAtomic(cacheFile, bytes);
    for (const old of readdirSync(cacheRoot)) {
      if (old !== cacheKey && old.endsWith(".tar.gz")) rmSync(join(cacheRoot, old), { force: true });
    }
  }

  validateTarSafety(bytes);
  const files = await new Bun.Archive(bytes).files();
  const minimum = (await files.get(`${archiveRoot}clay/cli-min-version`)?.text())?.trim();
  if (!isCompatibleCliVersion(expectedCli, minimum)) {
    throw new Error(`Pinned Clay plugin requires CLI >= ${minimum ?? "unknown"}, got ${expectedCli}`);
  }

  mkdirSync(dir, { recursive: true });
  const work = mkdtempSync(join(dir, ".refresh-"));
  const incoming = join(work, "incoming");
  const incomingRoot = resolve(incoming) + sep;
  const target = join(dir, "agent-plugins");
  const backup = join(work, "previous");
  try {
    mkdirSync(incoming, { recursive: true });
    for (const [name, file] of files) {
      if (!name.startsWith(archiveRoot)) continue;
      const rel = name.slice(archiveRoot.length);
      if (isSafeSkillPath(rel) || ALLOWED_PLUGIN_META.has(rel)) {
        const dest = resolve(incoming, rel);
        if (!dest.startsWith(incomingRoot)) throw new Error(`Unsafe archive extraction target: ${rel}`);
        writeBytesAtomic(dest, new Uint8Array(await file.arrayBuffer()));
      }
    }
    let hadPrevious = false;
    try {
      renameSync(target, backup);
      hadPrevious = true;
    } catch (e) {
      if (!(e instanceof Error) || !("code" in e) || e.code !== "ENOENT") throw e;
    }
    try {
      renameSync(incoming, target);
    } catch (e) {
      if (hadPrevious) renameSync(backup, target);
      throw e;
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return source;
}
