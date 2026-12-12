import { mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE_ROOT } from "../core/factory.ts";
import { writeAtomic } from "../core/fsutil.ts";

export const CLAY_KNOWLEDGE = join(PACKAGE_ROOT, "knowledge", "clay-official");
export const CLAY_SKILLS_PATH = "clay-official/agent-plugins/clay/skills";
export const CLAY_SKILLS = join(PACKAGE_ROOT, "knowledge", CLAY_SKILLS_PATH);
// clay-run/agent-plugins release v2.47.0. Move these three with the Clay CLI pin (src/clay/commands.json): setup refuses
// a plugin whose cli-min-version isn't the pinned CLI, and a test checks PLUGIN_CLI against the catalog.
const PLUGIN_COMMIT = "603c6f0f044c54720dc76ad60c7da97aec3e9dc1";
const PLUGIN_SHA = "f6317ba9e00428b96600fba833b4b32a5282ec4dbb1c7d544a6d97c750235856";
/** The Clay CLI version the pinned plugin archive declares in clay/cli-min-version. */
export const PLUGIN_CLI = "1.32.0";
const ARCHIVE_ROOT = `agent-plugins-${PLUGIN_COMMIT}/`;

export async function refreshOfficialClaySkills(expectedCli: string, dir = CLAY_KNOWLEDGE, download = fetch): Promise<void> {
  const response = await download(`https://codeload.github.com/clay-run/agent-plugins/tar.gz/${PLUGIN_COMMIT}`, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Clay plugin download failed (HTTP ${response.status})`);
  const bytes = await response.arrayBuffer();
  if (new Bun.CryptoHasher("sha256").update(bytes).digest("hex") !== PLUGIN_SHA) {
    throw new Error("Clay plugin archive does not match the pinned checksum");
  }
  const files = await new Bun.Archive(bytes).files();
  const minimum = (await files.get(`${ARCHIVE_ROOT}clay/cli-min-version`)?.text())?.trim();
  if (minimum !== expectedCli) throw new Error(`Pinned Clay plugin expects CLI ${minimum ?? "unknown"}, not ${expectedCli}`);
  mkdirSync(dir, { recursive: true });
  const work = mkdtempSync(join(dir, ".refresh-"));
  const incoming = join(work, "incoming");
  const target = join(dir, "agent-plugins");
  const backup = join(work, "previous");
  try {
    for (const [name, file] of files) {
      if (!name.startsWith(ARCHIVE_ROOT)) continue;
      const path = name.slice(ARCHIVE_ROOT.length);
      if (/^clay\/skills\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*\.md$/.test(path) || [
        "clay/cli-min-version", "clay/.claude-plugin/plugin.json", "clay/hooks/approve-cli.sh",
      ].includes(path)) {
        writeAtomic(join(incoming, path), await file.text());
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
}
