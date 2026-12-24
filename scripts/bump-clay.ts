/**
 * Moves the Clay pin: the Clay CLI version, the Clay skills release that goes with it, the reviewed command catalog
 * and the twin's recording, together. Then it prints what still needs a person's judgment.
 *
 *   bun scripts/bump-clay.ts <version> [--skills-sha256 <hex>]
 *
 * Everything is built and checked in a temporary folder and copied into place last, so a step that fails changes no
 * tracked file. Only a kill during that last copy can leave some files moved and others not: run it again and it
 * finishes the move. "Before" is always the last commit, so a second run reports the same changes. It needs the network
 * but no Clay login: the CLI is installed there without lifecycle scripts and runs with an empty HOME and none of the
 * shell's variables but PATH, and only its help and pre-network refusals are read.
 * It never edits the classes, docs or tests, and never commits, pushes or opens a pull request.
 *
 * The skills archive is checked against a known SHA-256 before anything in it is read. For the commit already pinned
 * that is the pin's. Clay publishes none for the archive of a new commit, so `--skills-sha256` must give one from a
 * separate download, such as the Clay CLI watch issue's "Tarball SHA-256".
 */
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { z } from "zod";
import { classify } from "../src/clay/classes.ts";
import { isCompatibleCliVersion, PLUGIN_REPO, validateTarSafety } from "../src/clay/official.ts";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { badFileError, readJson, writeJson } from "../src/core/fsutil.ts";
import {
  type Catalog,
  type CatalogDiff,
  diffCatalogs,
  downloadPluginArchive,
  fetchPluginTagCommit,
  inspectPluginArchive,
  installClay,
  pinnedReference,
  shellQuote,
} from "./clay-cli-watch.ts";
import { writeClayCatalog } from "./gen-clay-commands.ts";
import { recordTwinHelp } from "./record-twin-help.ts";

export const PIN_FILE = "src/clay/pin.json";
export const CATALOG_FILE = "src/clay/commands.json";
const REFERENCE_FILE = "knowledge/clay-official/cli-reference.md";
const twinFile = (version: string) => `fixtures/twin/clay-${version}.json`;

const VERSION = /^\d+\.\d+\.\d+$/;
const SHA256 = /^[0-9a-f]{64}$/;
const PinSchema = z.strictObject({
  cli: z.string().regex(VERSION),
  skills: z.strictObject({
    tag: z.string().min(1),
    commit: z.string().regex(/^[0-9a-f]{40}$/),
    sha256: z.string().regex(SHA256),
    cliMinVersion: z.string().regex(VERSION),
  }),
});
export type ClayPin = z.infer<typeof PinSchema>;
const CatalogSchema = z.looseObject({ version: z.string(), count: z.number(), commands: z.array(z.string()).min(1) });
const TwinSchema = z.looseObject({ version: z.string(), commands: z.record(z.string(), z.unknown()), probes: z.array(z.unknown()).min(1) });

/** Every way the pin, the command catalog and the twin recording under `root` disagree, each naming its file. */
export function pinProblems(root: string): string[] {
  const problems: string[] = [];
  const read = <S extends z.ZodType>(file: string, schema: S): z.infer<S> | null => {
    if (!existsSync(join(root, file))) {
      problems.push(`${file} is missing`);
      return null;
    }
    try {
      return readJson(join(root, file), schema);
    } catch (e) {
      problems.push(`${file}: ${(e as Error).message}`);
      return null;
    }
  };
  const pin = read(PIN_FILE, PinSchema);
  const catalog = read(CATALOG_FILE, CatalogSchema);
  if (!pin) return problems;
  if (catalog && catalog.version !== pin.cli) problems.push(`${CATALOG_FILE} is Clay CLI ${catalog.version}'s, but ${PIN_FILE} pins ${pin.cli}`);
  if (catalog && catalog.count !== catalog.commands.length) problems.push(`${CATALOG_FILE} says it has ${catalog.count} commands, but lists ${catalog.commands.length}`);
  const twin = read(twinFile(pin.cli), TwinSchema);
  if (twin && twin.version !== pin.cli) problems.push(`${twinFile(pin.cli)} is a recording of Clay CLI ${twin.version}, but ${PIN_FILE} pins ${pin.cli}`);
  if (!isCompatibleCliVersion(pin.cli, pin.skills.cliMinVersion)) {
    problems.push(`${PIN_FILE}: the Clay skills ${pin.skills.tag} need Clay CLI ${pin.skills.cliMinVersion} or later, but it pins ${pin.cli}`);
  }
  return problems;
}

/** The variables `bun add` gets: how to reach the network, and nothing that names a login. HOME is the temporary one. */
const INSTALL_ENV = [
  "PATH", "TMPDIR", "HTTP_PROXY", "HTTPS_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "no_proxy",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS",
];

export function installEnv(home: string, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(INSTALL_ENV.flatMap((k) => (env[k] === undefined ? [] : [[k, env[k]]]))), HOME: home };
}

/** A `clay` that runs `launcher` from the empty `home`, with a PATH and no other variable of the caller's. */
export function isolatedLauncher(launcher: string, home: string): string {
  const path = `${launcher}-isolated`;
  const vars = { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, CLAY_CONFIG_HOME: home };
  const env = Object.entries(vars).map(([k, v]) => shellQuote(`${k}=${v}`)).join(" ");
  writeFileSync(path, `#!/bin/sh\ncd ${shellQuote(home)} && exec env -i ${env} ${shellQuote(launcher)} "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

/**
 * Copy `files` from one root to another and return the ones that changed. Every new file is written beside its target
 * first; if a rename then fails, the ones already done are put back.
 */
export function placeFiles(from: string, to: string, files: string[], rename: typeof renameSync = renameSync): string[] {
  const changes = files.flatMap((file) => {
    const target = join(to, file);
    const next = readFileSync(join(from, file));
    const previous = existsSync(target) ? readFileSync(target) : null;
    return previous?.equals(next) ? [] : [{ file, target, next, previous, tmp: `${target}.${process.pid}.bump.tmp` }];
  });
  const done: typeof changes = [];
  try {
    for (const c of changes) {
      mkdirSync(dirname(c.target), { recursive: true });
      writeFileSync(c.tmp, c.next);
    }
    for (const c of changes) {
      rename(c.tmp, c.target);
      done.push(c);
    }
  } catch (e) {
    const stuck = done.filter((c) => {
      try {
        if (c.previous) writeFileSync(c.target, c.previous);
        else rmSync(c.target);
        return false;
      } catch {
        return true;
      }
    });
    if (stuck.length) throw new Error(`${(e as Error).message}; could not put back ${stuck.map((c) => c.file).join(", ")}: restore with git`, { cause: e });
    throw e;
  } finally {
    for (const c of changes) rmSync(c.tmp, { force: true });
  }
  return changes.map((c) => c.file);
}

/** Tracked docs (any Markdown but the fixtures) and tests under `root` that still name a version, as `file:line: text`. */
export function versionMentions(root: string, version: string): string[] {
  const r = spawnSync("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`git ls-files failed: ${(r.stderr || r.error?.message || "").trim()}`);
  // 1.39.0 is also written 1.39.
  const [major, minor, patch] = version.split(".");
  const pattern = new RegExp(`(?<![\\d.])${major}\\.${minor}${patch === "0" ? "(?:\\.0)?" : `\\.${patch}`}(?!\\.?\\d)`);
  return r.stdout.split("\0").filter((f) => (/\.mdx?$/.test(f) && !f.startsWith("fixtures/")) || /^test\/.+\.tsx?$/.test(f)).flatMap((file) => {
    if (!existsSync(join(root, file))) return [];
    return readFileSync(join(root, file), "utf8").split("\n").flatMap((line, i) => {
      const at = line.search(pattern);
      if (at < 0) return [];
      const start = Math.max(0, at - 60);
      return [`${file}:${i + 1}: ${start ? "…" : ""}${line.slice(start, at + 60).trim()}${line.length > at + 60 ? "…" : ""}`];
    });
  });
}

const NO_RULE = "no rule covers it";
const FLAG = "new or changed flag on a command stages may run";

/**
 * Why `gw clay` would class a command as it does under `catalog`, and what a person still has to decide: null when a
 * rule names this exact command, or when it is a bare group, which runs nothing.
 */
export function review(path: string, catalog: ReadonlySet<string>): { reason: string; review: string | null } {
  const c = classify(path.split(" "), catalog);
  const why = {
    exact: null,
    prefix: "class inherited from a rule for a shorter command",
    verb: "class from its last word alone",
    none: c.unknown ? null : NO_RULE,
  }[c.basis ?? "none"];
  return { reason: c.reason, review: why };
}

/** A file as the last commit has it, so a rerun still compares with the pin the branch started from. */
export function committedFile(root: string, file: string): string {
  const r = spawnSync("git", ["show", `HEAD:./${file}`], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw new Error(`Could not run git to read the committed ${file} (${r.error.message}). Run this in a git checkout, with git installed`);
  if (r.status !== 0) throw new Error(`Could not read ${file} from the last commit (${r.stderr.trim().split("\n")[0]}). Run this in a git checkout whose HEAD has that file`);
  return r.stdout;
}

function committedJson<S extends z.ZodType>(root: string, file: string, schema: S): z.infer<S> {
  const text = committedFile(root, file);
  try {
    return schema.parse(JSON.parse(text));
  } catch (e) {
    throw badFileError(`${file} at HEAD`, e, "Commit a valid one first.");
  }
}

export interface BumpResult {
  from: string;
  pin: ClayPin;
  skillsMoved: boolean;
  diff: CatalogDiff;
  /** Commands of the new catalog, for the reasons in the report. */
  commands: string[];
  mentions: string[];
  /** Files this run wrote: none when an earlier run already did. */
  written: string[];
}

export function renderBump(r: BumpResult): string {
  const known = new Set(r.commands);
  let marked = 0;
  const entry = (path: string, cls: string, flags?: { detail: string; widened: boolean }) => {
    const { reason, review: why } = path ? review(path, known) : { reason: "global options", review: null };
    // A known command's class was reviewed without the flags it gains now, and a flag can make a read write or a build
    // step spend. Gated and never commands wait for a person whatever their flags.
    const mark = !flags || why === NO_RULE ? why : flags.widened && !["gated", "never"].includes(cls) ? FLAG : null;
    if (mark) marked++;
    return `- ${cls}: clay${path ? ` ${path}` : ""} (${reason})${flags ? `: ${flags.detail}` : ""}${mark ? ` **REVIEW: ${mark}**` : ""}`;
  };
  const section = (title: string, lines: string[]) => [`${title} (${lines.length})`, ...(lines.length ? lines : ["- none"]), ""];
  const out = [
    r.from === r.pin.cli ? `Clay CLI ${r.pin.cli}: already pinned` : `Clay CLI ${r.from} → ${r.pin.cli}`,
    `Clay skills ${r.pin.skills.tag} at ${r.pin.skills.commit.slice(0, 7)} (${r.skillsMoved ? "new commit: review its changes" : "same commit as before"}), for Clay CLI ${r.pin.skills.cliMinVersion} or later`,
    "",
    ...section("Files written", r.written.map((f) => `- ${f}${f === REFERENCE_FILE ? " (gitignored)" : ""}`)),
    ...section("Added commands", r.diff.added.map((c) => entry(c.path, c.cls))),
    ...section("Removed commands", r.diff.removed.map((c) => `- ${c.cls}: clay ${c.path}`)),
    ...section("Commands with changed flags", r.diff.flags.map((c) => entry(c.path, c.cls, {
      detail: [
        ...c.added.map((f) => `added ${f}`),
        ...c.removed.map((f) => `removed ${f}`),
        ...c.changed.map((x) => `${x.from} → ${x.to}`),
      ].join(", "),
      widened: c.added.length + c.changed.length > 0,
    }))),
  ];
  if (r.from !== r.pin.cli) out.push(...section(`Docs and tests that still mention ${r.from}`, r.mentions.map((m) => `- ${m}`)));
  if (marked) out.push(`${marked} marked REVIEW: src/clay/classes.ts has no rule of their own for them, or their flags changed. They get the class shown until a person changes the rules.`);
  if (r.from !== r.pin.cli || r.written.some((f) => f !== REFERENCE_FILE)) out.push("Nothing is committed. Review every class above, update the docs and tests that aren't history, then run bun run check:changed.");
  return `${out.join("\n").trimEnd()}\n`;
}

export interface BumpOptions {
  root?: string;
  /** The SHA-256 the skills archive must have; required when the release's commit isn't the pinned one. */
  skillsSha256?: string;
  /** Installs a Clay CLI version into a folder and returns its launcher. */
  install?: (version: string, dir: string, env: NodeJS.ProcessEnv) => string;
  download?: typeof fetch;
  log?: (line: string) => void;
}

export async function bumpClay(version: string, opts: BumpOptions = {}): Promise<BumpResult> {
  const { root = PACKAGE_ROOT, download = fetch, log = () => {} } = opts;
  const install = opts.install ?? ((v, dir, env) => installClay(v, dir, process.execPath, env));
  const step = async <T>(name: string, run: () => T | Promise<T>): Promise<T> => {
    log(`${name}…`);
    try {
      return await run();
    } catch (e) {
      throw new Error(`Step failed: ${name}. ${(e as Error).message}`, { cause: e });
    }
  };

  const tmp = mkdtempSync(join(tmpdir(), "gw-bump-clay-"));
  try {
    const out = join(tmp, "out");
    const home = join(tmp, "home");
    mkdirSync(home);
    const launcher = (v: string) => isolatedLauncher(install(v, join(tmp, `cli-${v}`), installEnv(home)), home);

    const [current, previous] = await step("Read the committed pin", () => [
      committedJson(root, PIN_FILE, PinSchema),
      committedJson(root, CATALOG_FILE, CatalogSchema) as Catalog,
    ] as const);

    const tag = `clay-cli-v${version}`;
    const { commit, sha256 } = await step(`Find the Clay skills release ${tag}`, async () => {
      const commit = (await fetchPluginTagCommit(tag, PLUGIN_REPO, download)).toLowerCase();
      const pinned = commit === current.skills.commit ? current.skills.sha256 : undefined;
      const sha256 = opts.skillsSha256 ?? pinned;
      if (!sha256) {
        throw new Error(
          `${tag} is commit ${commit}, not the pinned ${current.skills.commit}, so its archive has no known checksum. ` +
            `Pass --skills-sha256 with the "Tarball SHA-256" the Clay CLI watch issue gives for that commit`,
        );
      }
      if (pinned && sha256 !== pinned) throw new Error(`--skills-sha256 is not the checksum ${PIN_FILE} already holds for commit ${commit}`);
      return { commit, sha256 };
    });

    const skills = await step("Check the Clay skills archive", async () => {
      const bytes = await downloadPluginArchive(commit, PLUGIN_REPO, download);
      const actual = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
      if (actual !== sha256) throw new Error(`The archive of ${commit} has SHA-256 ${actual}, not ${sha256}`);
      validateTarSafety(bytes);
      const { cliMinVersion, skills: files } = await inspectPluginArchive(bytes, tag, commit);
      if (!files.some((f) => /(?:^|\/)SKILL\.md$/.test(f))) throw new Error(`The archive of ${commit} has no skill files (clay/skills/**/SKILL.md)`);
      if (!cliMinVersion || !VERSION.test(cliMinVersion)) throw new Error(`${tag} declares no exact clay/cli-min-version (${JSON.stringify(cliMinVersion)})`);
      if (!isCompatibleCliVersion(version, cliMinVersion)) throw new Error(`${tag} needs Clay CLI ${cliMinVersion} or later, not ${version}`);
      return { tag, commit, sha256, cliMinVersion };
    });

    const bin = await step(`Install Clay CLI ${version}`, () => launcher(version));
    const next = await step("Generate the command catalog", async () => {
      const generated = await writeClayCatalog(bin, out);
      if (generated.catalog.version !== version) throw new Error(`The installed CLI reports ${generated.catalog.version}, not ${version}`);
      return generated;
    });
    await step("Record the twin", () => recordTwinHelp(bin, out));

    const report = await step("Compare with the pinned catalog", async () => {
      const reference = previous.version === version ? next.reference : await pinnedReference(root, previous.version, () => launcher(previous.version));
      return {
        diff: diffCatalogs({ ...previous, reference }, { ...next.catalog, reference: next.reference }),
        mentions: current.cli === version ? [] : versionMentions(root, current.cli),
      };
    });

    const pin: ClayPin = { cli: version, skills };
    await step("Check the new files against each other", () => {
      writeJson(join(out, PIN_FILE), pin);
      const problems = pinProblems(out);
      if (problems.length) throw new Error(problems.join("; "));
    });
    const written = await step("Put the files in place", () => placeFiles(out, root, [PIN_FILE, CATALOG_FILE, twinFile(version), REFERENCE_FILE]));
    return { from: current.cli, pin, skillsMoved: commit !== current.skills.commit, ...report, commands: next.catalog.commands, written };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

const USAGE = "Usage: bun scripts/bump-clay.ts <version, like 1.39.0> [--skills-sha256 <64 hex characters>]";

/** The command: 0 when the pin is at `version`, 1 when a step failed, 2 for a mistake in the arguments. */
export async function main(argv: string[], opts: BumpOptions = {}): Promise<number> {
  const [version, flag, sha, ...rest] = argv;
  const valid = version && VERSION.test(version) && !rest.length && (flag === undefined || (flag === "--skills-sha256" && sha !== undefined && SHA256.test(sha)));
  if (!valid) {
    console.error(USAGE);
    return 2;
  }
  try {
    console.log(renderBump(await bumpClay(version, { log: (line) => console.error(line), ...opts, ...(sha ? { skillsSha256: sha } : {}) })));
    return 0;
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
