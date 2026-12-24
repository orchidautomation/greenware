/**
 * The Clay CLI watcher: reports when npm has a newer `@clay-run/cli` than the version Greenware pins, and what it
 * changes against the reviewed catalog. It never updates the pin, the catalog or anything else in the repository.
 *
 *   bun scripts/clay-cli-watch.ts --out report.md
 *
 * Up to date: prints so and writes nothing. Newer: installs that exact version into a temporary folder (Bun, no
 * lifecycle scripts, an empty Bun config and no .env, like the pinned launcher in src/cli/claycli.ts), crawls its
 * `--help` tree with generateClayCatalog (help only, no login), and writes a markdown report of added and removed
 * commands and changed flags, the never, gated and spend ones first. Exits 0 either way; a failure exits 1.
 * `.github/workflows/clay-cli-watch.yml` runs it daily and opens one issue per new version.
 */
import { spawnSync } from "node:child_process";
import { appendFileSync, chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ClayClass } from "../src/core/pipeline.ts";
import { generateClayCatalog } from "../src/clay/catalog.ts";
import { classify } from "../src/clay/classes.ts";
import { PLUGIN_CLI, PLUGIN_COMMIT, PLUGIN_REPO, PLUGIN_SHA, PLUGIN_TAG } from "../src/clay/official.ts";

export const CLAY_PACKAGE = "@clay-run/cli";
const REGISTRY_LATEST = `https://registry.npmjs.org/${CLAY_PACKAGE}/latest`;

export interface Catalog {
  version: string;
  commands: string[];
}

/** One side of a comparison: the command catalog and the `clay --help` reference built with it. */
export interface CatalogSide extends Catalog {
  reference: string;
}

export interface CommandChange {
  path: string;
  cls: ClayClass;
}

export interface FlagChange extends CommandChange {
  added: string[];
  removed: string[];
  /** A flag whose usage changed, e.g. `--limit <n>` became `--limit [n]`. */
  changed: { flag: string; from: string; to: string }[];
}

export interface CatalogDiff {
  from: string;
  to: string;
  added: CommandChange[];
  removed: CommandChange[];
  flags: FlagChange[];
}

export interface PluginSnapshot {
  tag: string;
  commit: string;
  sha256: string;
  cliMinVersion: string | null;
  skills: string[];
}

export interface PluginDiff {
  from: PluginSnapshot;
  to: PluginSnapshot;
  changed: boolean;
  addedSkills: string[];
  removedSkills: string[];
  cliMinVersionChanged: boolean;
}

/** Classes a person reviews first: the factory never runs them, runs them only after a gate, or they spend credits. */
const REVIEW_FIRST: ClayClass[] = ["never", "gated", "spend"];
const RANK: ClayClass[] = [...REVIEW_FIRST, "build", "testdata", "schema", "sizing", "segment", "read"];

/**
 * Each command's flags, from the reference's `## clay <path>` sections. A flag is an entry in the help's
 * `Options:` section (not `Global Options:`, which every command repeats): a line `  -l, --limit <n>  Description`.
 * It is keyed by its long name (its short one when it has none) and its value is the usage before the description.
 */
export function parseFlags(reference: string): Map<string, Map<string, string>> {
  const out = new Map<string, Map<string, string>>();
  for (const section of reference.split(/^## /m).slice(1)) {
    const heading = section.slice(0, section.indexOf("\n")).trim();
    if (heading !== "clay" && !heading.startsWith("clay ")) continue;
    const path = heading.slice("clay".length).trim();
    const body = section.match(/```\r?\n([\s\S]*?)\r?\n```/)?.[1] ?? "";
    const flags = new Map<string, string>();
    let inOptions = false;
    for (const line of body.split(/\r?\n/)) {
      if (/^\S.*:\s*$/.test(line)) {
        inOptions = line.trim() === "Options:";
        continue;
      }
      if (!inOptions || !/^ {1,4}-/.test(line)) continue;
      const usage = line.trim().split(/ {2,}/)[0]!;
      const name = usage.match(/--[A-Za-z0-9][\w-]*/)?.[0] ?? usage.match(/-[A-Za-z0-9]/)?.[0];
      if (name) flags.set(name, usage);
    }
    out.set(path, flags);
  }
  return out;
}

function sortedChanges<T extends CommandChange>(xs: T[]): T[] {
  return xs.sort((a, b) => RANK.indexOf(a.cls) - RANK.indexOf(b.cls) || a.path.localeCompare(b.path));
}

/**
 * What changes between two catalogs. Added commands (and flag changes) are classified against the new catalog,
 * removed ones against the old, the way `gw clay` would see each with that catalog.
 */
export function diffCatalogs(prev: CatalogSide, next: CatalogSide): CatalogDiff {
  const oldSet = new Set(prev.commands);
  const newSet = new Set(next.commands);
  const cls = (path: string, catalog: Set<string>) => classify(path.split(" "), catalog).cls;
  const added = next.commands.filter((c) => !oldSet.has(c)).map((path) => ({ path, cls: cls(path, newSet) }));
  const removed = prev.commands.filter((c) => !newSet.has(c)).map((path) => ({ path, cls: cls(path, oldSet) }));
  const oldFlags = parseFlags(prev.reference);
  const newFlags = parseFlags(next.reference);
  const flags: FlagChange[] = [];
  for (const path of ["", ...next.commands]) {
    if (path && !oldSet.has(path)) continue;
    const before = oldFlags.get(path);
    const after = newFlags.get(path);
    if (!before || !after) continue;
    const change: FlagChange = {
      path,
      cls: path ? cls(path, newSet) : "read",
      added: [...after.keys()].filter((f) => !before.has(f)).sort(),
      removed: [...before.keys()].filter((f) => !after.has(f)).sort(),
      changed: [...after].filter(([f, usage]) => before.has(f) && before.get(f) !== usage).map(([flag, to]) => ({ flag, from: before.get(flag)!, to })),
    };
    if (change.added.length || change.removed.length || change.changed.length) flags.push(change);
  }
  return { from: prev.version, to: next.version, added: sortedChanges(added), removed: sortedChanges(removed), flags: sortedChanges(flags) };
}

const code = (s: string) => `\`${s}\``;
const command = (path: string) => code(`clay${path ? ` ${path}` : ""}`);

function flagDetail(c: FlagChange): string {
  return [
    ...c.added.map((f) => `+${code(f)}`),
    ...c.removed.map((f) => `-${code(f)}`),
    ...c.changed.map((x) => `${code(x.from)} → ${code(x.to)}`),
  ].join(", ");
}

/** Compare two `clay-run/agent-plugins` snapshots (release tag, commit SHA, cli-min-version, skills). */
export function diffPlugins(prev: PluginSnapshot, next: PluginSnapshot): PluginDiff {
  const prevSet = new Set(prev.skills);
  const nextSet = new Set(next.skills);
  const addedSkills = next.skills.filter((s) => !prevSet.has(s)).sort();
  const removedSkills = prev.skills.filter((s) => !nextSet.has(s)).sort();
  const cliMinVersionChanged = prev.cliMinVersion !== next.cliMinVersion;
  const changed =
    prev.tag !== next.tag ||
    prev.commit !== next.commit ||
    prev.sha256 !== next.sha256 ||
    cliMinVersionChanged ||
    addedSkills.length > 0 ||
    removedSkills.length > 0;
  return { from: prev, to: next, changed, addedSkills, removedSkills, cliMinVersionChanged };
}

/** Inspect a `clay-run/agent-plugins` gzipped tarball and return its SHA-256, `cli-min-version`, and skill paths. */
export async function inspectPluginArchive(
  bytes: ArrayBuffer | Uint8Array,
  tag: string,
  commit: string,
  repo = PLUGIN_REPO,
): Promise<PluginSnapshot> {
  const buf = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const sha256 = new Bun.CryptoHasher("sha256").update(buf).digest("hex");
  const files = await new Bun.Archive(buf).files();
  const prefix = `${repo.split("/").pop()}-${commit}/`;
  let cliMinVersion: string | null = null;
  const skills: string[] = [];
  for (const [name, file] of files) {
    if (!name.startsWith(prefix)) continue;
    const rel = name.slice(prefix.length);
    if (rel === "clay/cli-min-version") {
      cliMinVersion = (await file.text()).trim() || null;
    } else if (rel.startsWith("clay/skills/") && !rel.endsWith("/")) {
      skills.push(rel.slice("clay/skills/".length));
    }
  }
  skills.sort();
  return { tag, commit, sha256, cliMinVersion, skills };
}

/** Markdown section describing a `clay-run/agent-plugins` update. */
export function renderPluginReport(diff: PluginDiff): string {
  const out = [
    `## Clay agent-plugins ${diff.to.tag} (pinned: ${diff.from.tag})`,
    "",
    `- Tag: ${code(diff.from.tag)} → ${code(diff.to.tag)}`,
    `- Commit: ${code(diff.from.commit)} → ${code(diff.to.commit)}`,
    `- Tarball SHA-256: ${code(diff.to.sha256)}`,
    `- \`cli-min-version\`: ${code(diff.from.cliMinVersion ?? "unknown")} → ${code(diff.to.cliMinVersion ?? "unknown")}${diff.cliMinVersionChanged ? " **(changed)**" : ""}`,
    `- Skills: ${diff.addedSkills.length} added, ${diff.removedSkills.length} removed (${diff.to.skills.length} total)`,
    "",
  ];
  if (!diff.addedSkills.length && !diff.removedSkills.length) {
    out.push("No skill file additions or removals.", "");
  } else {
    for (const s of diff.addedSkills) out.push(`- +${code(s)}`);
    for (const s of diff.removedSkills) out.push(`- -${code(s)}`);
    out.push("");
  }
  out.push("Nothing was changed: `src/clay/pin.json` moves only in a reviewed pull request (`scripts/bump-clay.ts`).", "");
  return out.join("\n");
}

/** The report as markdown: every never, gated and spend change first, then the rest, each line labelled with its class. */
export function renderReport(diff: CatalogDiff, plugin?: PluginDiff): string {
  type Line = { cls: ClayClass; path: string; text: string };
  const lines: Line[] = [
    ...diff.added.map((c) => ({ ...c, text: `**${c.cls}** added ${command(c.path)}` })),
    ...diff.removed.map((c) => ({ ...c, text: `**${c.cls}** removed ${command(c.path)}` })),
    ...diff.flags.map((c) => ({ ...c, text: `**${c.cls}** flags ${command(c.path)}: ${flagDetail(c)}` })),
  ];
  sortedChanges(lines);
  const first = lines.filter((l) => REVIEW_FIRST.includes(l.cls));
  const rest = lines.filter((l) => !REVIEW_FIRST.includes(l.cls));
  const out = [
    `# Clay CLI ${diff.to}: changes against Greenware's catalog (${diff.from})`,
    "",
    `${diff.added.length} commands added, ${diff.removed.length} removed, ${diff.flags.length} with changed flags. ` +
      "Classes come from `src/clay/classes.ts`: added commands and flag changes against the new catalog, removed ones against the pinned one. " +
      "A command `classify` doesn't recognise is `gated` (fail closed).",
    "",
    "Nothing was changed: the pin (`src/clay/pin.json`) moves only in a reviewed pull request (`scripts/bump-clay.ts`).",
    "",
  ];
  if (!lines.length) out.push("No command or flag changes.", "");
  if (first.length) out.push("## Review first: never, gated, spend", "", ...first.map((l) => `- ${l.text}`), "");
  if (rest.length) out.push("## Everything else", "", ...rest.map((l) => `- ${l.text}`), "");
  if (plugin?.changed) out.push(renderPluginReport(plugin));
  return out.join("\n");
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

/** True when `a` is a newer release than `b` (both plain x.y.z). */
export function isNewer(a: string, b: string): boolean {
  const pa = a.match(SEMVER)!.slice(1).map(Number);
  const pb = b.match(SEMVER)!.slice(1).map(Number);
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! > pb[i]!;
  return false;
}

/** `p` as one word of a sh command line. */
export const shellQuote = (p: string) => `'${p.replaceAll("'", "'\\''")}'`;

/**
 * Install exactly `version` of the Clay CLI into `dir` and write a launcher for it that runs Bun the way
 * Greenware's pinned launcher does: an empty `--config`, `--no-env-file`, `--bun`. Lifecycle scripts are off.
 * `env` is the environment the install runs in. Returns the launcher path.
 */
export function installClay(version: string, dir: string, bun = process.execPath, env: NodeJS.ProcessEnv = process.env): string {
  if (!SEMVER.test(version)) throw new Error(`Not an exact release version: ${version}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), '{ "private": true }\n');
  const r = spawnSync(bun, ["add", "--exact", "--ignore-scripts", `${CLAY_PACKAGE}@${version}`], { cwd: dir, encoding: "utf8", timeout: 300_000, env });
  if (r.status !== 0) throw new Error(`bun add ${CLAY_PACKAGE}@${version} failed: ${(r.stderr || r.stdout || "").trim().split("\n").pop() || r.error?.message || r.status}`);
  const config = join(dir, "runtime.bunfig.toml");
  writeFileSync(config, "# Empty on purpose: no bunfig.toml from the folder clay runs in ever loads.\n");
  const entry = join(dir, "node_modules", CLAY_PACKAGE, "dist", "index.js");
  if (!existsSync(entry)) throw new Error(`${CLAY_PACKAGE}@${version} has no ${entry}`);
  const launcher = join(dir, "clay");
  writeFileSync(launcher, `#!/bin/sh\nexec ${shellQuote(bun)} ${shellQuote(`--config=${config}`)} --no-env-file --bun ${shellQuote(entry)} "$@"\n`);
  chmodSync(launcher, 0o755);
  return launcher;
}

async function latestVersion(): Promise<string> {
  const res = await fetch(REGISTRY_LATEST, { headers: { accept: "application/json" } });
  if (!res.ok) throw new Error(`${REGISTRY_LATEST} answered ${res.status}`);
  const version = String(((await res.json()) as { version?: unknown }).version ?? "");
  if (!SEMVER.test(version)) throw new Error(`${REGISTRY_LATEST} gave no exact release version (${JSON.stringify(version)})`);
  return version;
}

function githubHeaders(): Record<string, string> {
  const token = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  return {
    accept: "application/vnd.github+json",
    "user-agent": "greenware-clay-cli-watch",
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
}

/** Resolve the latest GitHub release tag and peeled commit SHA for `clay-run/agent-plugins`. */
export async function fetchLatestPluginRelease(
  repo = PLUGIN_REPO,
  download: typeof fetch = fetch,
): Promise<{ tag: string; commit: string }> {
  const headers = githubHeaders();
  const relRes = await download(`https://api.github.com/repos/${repo}/releases/latest`, { headers, signal: AbortSignal.timeout(30_000) });
  if (!relRes.ok) throw new Error(`GitHub latest release for ${repo} answered ${relRes.status}`);
  const tag = String(((await relRes.json()) as { tag_name?: unknown }).tag_name ?? "").trim();
  if (!tag) throw new Error(`GitHub latest release for ${repo} had no tag_name`);
  return { tag, commit: await fetchPluginTagCommit(tag, repo, download) };
}

/** The commit a `clay-run/agent-plugins` release tag points at (an annotated tag is followed to its commit). */
export async function fetchPluginTagCommit(tag: string, repo = PLUGIN_REPO, download: typeof fetch = fetch): Promise<string> {
  const headers = githubHeaders();
  const refRes = await download(`https://api.github.com/repos/${repo}/git/ref/tags/${encodeURIComponent(tag)}`, { headers, signal: AbortSignal.timeout(30_000) });
  if (!refRes.ok) throw new Error(`GitHub tag ref ${tag} for ${repo} answered ${refRes.status}`);
  let obj = ((await refRes.json()) as { object?: { type?: string; sha?: string; url?: string } }).object;
  if (obj?.type === "tag" && obj.url) {
    const tagRes = await download(obj.url, { headers, signal: AbortSignal.timeout(30_000) });
    if (!tagRes.ok) throw new Error(`GitHub annotated tag ${tag} for ${repo} answered ${tagRes.status}`);
    obj = ((await tagRes.json()) as { object?: { type?: string; sha?: string } }).object;
  }
  const commit = String(obj?.sha ?? "").trim();
  if (!/^[0-9a-f]{40}$/i.test(commit)) throw new Error(`GitHub tag ${tag} for ${repo} did not resolve to a commit SHA (${JSON.stringify(commit)})`);
  return commit;
}

/** Download a `clay-run/agent-plugins` commit's tarball. Nothing in it is read or checked here. */
export async function downloadPluginArchive(commit: string, repo = PLUGIN_REPO, download: typeof fetch = fetch): Promise<Uint8Array> {
  const res = await download(`https://codeload.github.com/${repo}/tar.gz/${commit}`, { signal: AbortSignal.timeout(60_000) });
  if (!res.ok) throw new Error(`Download of ${repo}@${commit} answered ${res.status}`);
  return new Uint8Array(await res.arrayBuffer());
}

/** Download and inspect a `clay-run/agent-plugins` release tarball. */
export async function fetchPluginSnapshot(
  tag: string,
  commit: string,
  repo = PLUGIN_REPO,
  download: typeof fetch = fetch,
): Promise<PluginSnapshot> {
  return inspectPluginArchive(await downloadPluginArchive(commit, repo, download), tag, commit, repo);
}

/** Read local extracted pinned skills if present, else fetch the pinned tarball to get the baseline snapshot. */
async function pinnedPluginSnapshot(root: string): Promise<PluginSnapshot> {
  const skillsDir = join(root, "knowledge", "clay-official", "agent-plugins", "clay", "skills");
  if (existsSync(skillsDir)) {
    const skills = (readdirSync(skillsDir, { recursive: true }) as string[])
      .filter((rel) => lstatSync(join(skillsDir, rel), { throwIfNoEntry: false })?.isFile())
      .sort();
    return { tag: PLUGIN_TAG, commit: PLUGIN_COMMIT, sha256: PLUGIN_SHA, cliMinVersion: PLUGIN_CLI, skills };
  }
  return fetchPluginSnapshot(PLUGIN_TAG, PLUGIN_COMMIT, PLUGIN_REPO);
}

/**
 * The `clay --help` reference for a pinned version. The reference is gitignored (scripts/gen-clay-commands.ts writes it
 * locally), so the local one is used only when it is that version's; otherwise it is built from that version's own help.
 */
export async function pinnedReference(root: string, version: string, install: () => string): Promise<string> {
  const local = join(root, "knowledge/clay-official/cli-reference.md");
  const reference = existsSync(local) ? readFileSync(local, "utf8") : "";
  if (reference.startsWith(`# Clay CLI reference (clay --version: ${version})`)) return reference;
  return (await generateClayCatalog(install())).reference;
}

async function main(argv: string[]): Promise<number> {
  const at = argv.indexOf("--out");
  const out = at >= 0 ? argv[at + 1] : undefined;
  if (!out) {
    console.error("Usage: bun scripts/clay-cli-watch.ts --out <report.md>");
    return 2;
  }
  const root = join(import.meta.dir, "..");
  const pinned = JSON.parse(readFileSync(join(root, "src/clay/commands.json"), "utf8")) as Catalog;
  const [latest, latestPlugin] = await Promise.all([latestVersion(), fetchLatestPluginRelease()]);
  const cliUpdated = isNewer(latest, pinned.version);
  const pluginUpdated = latestPlugin.commit !== PLUGIN_COMMIT || latestPlugin.tag !== PLUGIN_TAG;

  if (!cliUpdated && !pluginUpdated) {
    console.log(
      `Clay CLI and agent-plugins are up to date: CLI pins ${pinned.version} (npm ${latest}), plugin pins ${PLUGIN_TAG} @ ${PLUGIN_COMMIT.slice(0, 7)} (latest ${latestPlugin.tag} @ ${latestPlugin.commit.slice(0, 7)}).`,
    );
    return 0;
  }

  let pluginDiff: PluginDiff | undefined;
  if (pluginUpdated) {
    console.log(`Clay agent-plugins ${latestPlugin.tag} (${latestPlugin.commit.slice(0, 7)}) is out; Greenware pins ${PLUGIN_TAG} (${PLUGIN_COMMIT.slice(0, 7)}).`);
    const [prevSnap, nextSnap] = await Promise.all([
      pinnedPluginSnapshot(root),
      fetchPluginSnapshot(latestPlugin.tag, latestPlugin.commit),
    ]);
    pluginDiff = diffPlugins(prevSnap, nextSnap);
  }

  let report = "";
  if (cliUpdated) {
    console.log(`Clay CLI ${latest} is out; Greenware pins ${pinned.version}. Reading its --help tree…`);
    const tmp = mkdtempSync(join(tmpdir(), "clay-cli-watch-"));
    try {
      const next = await generateClayCatalog(installClay(latest, join(tmp, latest)));
      if (next.catalog.version !== latest) throw new Error(`The installed CLI reports ${next.catalog.version}, not ${latest}`);
      const reference = await pinnedReference(root, pinned.version, () => installClay(pinned.version, join(tmp, pinned.version)));
      const diff = diffCatalogs({ ...pinned, reference }, { ...next.catalog, reference: next.reference });
      report = renderReport(diff, pluginDiff);
      console.log(`Wrote ${out}: ${diff.added.length} added, ${diff.removed.length} removed, ${diff.flags.length} with changed flags.`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  } else if (pluginDiff) {
    report = `# Clay agent-plugins ${latestPlugin.tag}: changes against Greenware's pin (${PLUGIN_TAG})\n\n${renderPluginReport(pluginDiff)}`;
    console.log(`Wrote ${out}: plugin ${PLUGIN_TAG} → ${latestPlugin.tag} (${pluginDiff.addedSkills.length} added, ${pluginDiff.removedSkills.length} removed).`);
  }

  writeFileSync(out, report);
  if (process.env.GITHUB_OUTPUT) {
    if (cliUpdated) appendFileSync(process.env.GITHUB_OUTPUT, `version=${latest}\n`);
    if (pluginUpdated) {
      appendFileSync(process.env.GITHUB_OUTPUT, `plugin_tag=${latestPlugin.tag}\n`);
      appendFileSync(process.env.GITHUB_OUTPUT, `plugin_commit=${latestPlugin.commit}\n`);
    }
  }
  return 0;
}

if (import.meta.main) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
