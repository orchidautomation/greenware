#!/usr/bin/env bun
/**
 * Chooses which tests a change needs: the test files whose imports reach a changed file. CI's `scope` job and the
 * local `bun run check:changed` both call it, so an agent's local check and the pull request's CI pick the same tests.
 *
 * - A changed code file (.ts/.tsx/.js/.mjs) selects every test that reaches it through imports, or through a path a
 *   file spells out (`join(import.meta.dir, "..", "src", "cli", "main.ts")` in the 30-odd tests that spawn the CLI).
 * - A changed doc, site or CI file, a Claude Code plugin skill or manifest, or the Codex config selects the tests that name it
 *   (cli-docs.test.ts reads docs/reference/cli.mdx; skills.test.ts reads every file under claude-plugin/skills), and
 *   none when no test does: the docs workflow builds the docs, and the product never reads these files.
 * - A path that spells out a folder of two or more segments (`join(…, "claude-plugin", "skills")`) names every file
 *   under it.
 * - A package.json change to its "version" alone is not a dependency change: it selects the tests that name the file.
 *   This needs the file as it was before (`previous`); without it, package.json runs everything.
 * - Anything that can change every result (the lockfile, package.json, tsconfig, bunfig, the test preload, this
 *   selector, the CI workflow), and any other data file (prompts, blueprints, fixtures, knowledge, the plugin's
 *   hooks), runs everything. Data is read by name in too many ways to trace safely.
 * - A few tests are owed by files they don't import (ALSO_SELECTS): the real-plan corpus runs whenever plan validation,
 *   the engine or the gates change, stated here so the rule doesn't hang on an import staying in place.
 * - A changed code file no test reaches also runs everything, so a selection never comes back empty and green having
 *   checked nothing.
 *
 * Usage: git diff --name-only … | bun scripts/ci/select-tests.ts   → {"tests":"all"|["./test/a.test.ts",…],"reason":…}
 */
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix } from "node:path";

export interface Selection {
  /** "all", or the selected test files as `./test/x.test.ts` (bun test treats a bare path as a substring filter). */
  tests: "all" | string[];
  reason: string;
}

export const CODE = /\.(?:[cm]?[jt]s|tsx|jsx)$/;
export const isTest = (file: string) => /^test\/.+\.test\.tsx?$/.test(file);

/** Files whose change can alter every test result, or the selection itself. */
const EVERYTHING = [
  /^(?:package\.json|bun\.lock|bunfig\.toml|\.bun-version)$/,
  /(?:^|\/)tsconfig[^/]*\.json$/,
  /^test\/preload\.ts$/,
  /^scripts\/ci\/select-tests\.ts$/,
  /^\.github\/workflows\/ci\.yml$/,
];

/** Not read by the product: a change here runs only the tests that name it. */
const LIGHT = [
  /^docs\//, /^docs-site\//, /^site\//, /^assets\//, /^\.github\//, /^\.agents\//, /^\.claude\//, /^\.codex\//, /^\.entire\//,
  /^[^/]+\.md$/, /^LICENSE$/, /^\.gitignore$/, /^\.vercelignore$/, /^agent\.yaml$/,
  // The Claude Code plugin's skills and manifests are read by users' Claude Code, never by Greenware's code.
  /^claude-plugin\/skills\//, /^claude-plugin\/\.claude-plugin\//, /^\.claude-plugin\//,
];

/**
 * A path a file names that another process runs, mapped to what that process runs for it. factory.ts writes the stage
 * agents' `gw` shim, which execs src/cli/main.ts; agents run only `gw clay` through it, and that whole command is
 * src/cli/gw-clay.ts. Read literally, the shim made every CLI change reach everything that imports factory.ts (nearly
 * every test). Changes to main.ts itself still select the tests that spawn it, and test/cli.test.ts drives a whole play
 * through the real shim.
 */
export const NAMED_AS: Record<string, Record<string, string>> = {
  "src/core/factory.ts": { "src/cli/main.ts": "src/cli/gw-clay.ts" },
};

/** Whether a package.json change touched nothing but its "version" (false whenever either side can't be read). */
export function versionOnly(before: string | null | undefined, after: string | null | undefined): boolean {
  if (before == null || after == null) return false;
  try {
    const strip = (text: string) => {
      const json = JSON.parse(text) as Record<string, unknown>;
      if (!json || typeof json !== "object" || Array.isArray(json)) throw new Error("not an object");
      const { version: _version, ...rest } = json;
      return JSON.stringify(rest);
    };
    return strip(before) === strip(after);
  } catch {
    return false;
  }
}

/**
 * Tests a change to a file always selects, on top of the tests its importers reach. The real-plan corpus
 * (test/real-plans.test.ts, ORCHID 580) is how a plan or gate check change shows which real plans it moves: it must run
 * for every change to plan validation, the engine (which validates each stage's artifacts) and the gates, even where
 * no import leads from the file to the test (engine.ts doesn't).
 */
export const ALSO_SELECTS: Record<string, string[]> = Object.fromEntries(
  ["src/core/validate.ts", "src/core/contract-plan.ts", "src/core/gates.ts", "src/core/engine.ts", "src/core/real-plans.ts"].map((f) => [f, ["test/real-plans.test.ts"]]),
);

/** Code the selector never parses (docs-site has its own build). */
const UNPARSED = [/^docs-site\//, /^docs\//, /^site\//];

const EXTENSIONS = ["", ".ts", ".tsx", ".js", ".mjs", "/index.ts", "/index.tsx", "/index.js"];

const IMPORTS = [
  /\b(?:import|export)\s[^;]*?\bfrom\s*["']([^"']+)["']/g,
  /\bimport\s*["']([^"']+)["']/g,
  /\bimport\(\s*["']([^"']+)["']\s*\)/g,
  /\brequire\(\s*["']([^"']+)["']\s*\)/g,
];
/** `join(…)`/`resolve(…)` calls whose quoted segments spell a path. */
const PATH_CALLS = /\b(?:join|resolve)\(([^()]*(?:\([^()]*\)[^()]*)*)\)/g;
const QUOTED = /["'`]([^"'`\s]+)["'`]/g;

/**
 * Repo files a path written in `from` (relative to it, or repository-relative / a suffix of ≥2 segments) names. A
 * written folder of ≥2 segments names every file under it.
 */
function resolveWritten(from: string, written: string, fileSet: Set<string>, bySuffix: Map<string, string[]>, byDir: Map<string, string[]>): string[] {
  if (/^\.\.?(?:\/|$)/.test(written)) {
    const base = posix.normalize(posix.join(posix.dirname(from), written));
    const swapped = base.replace(/\.js$/, ".ts");
    const hit = [...EXTENSIONS.map((e) => base + e), swapped].find((c) => fileSet.has(c));
    if (hit) return [hit];
    // A file this change deletes is no longer listed: keep its path so importers still reach it.
    // A folder counts only when the path spells at least two real segments of it (`"..", "claude-plugin", "skills"`),
    // never for `join(dir, ".")` or `join(import.meta.dir, "..", "cli")`.
    const spelled = written.split("/").filter((s) => s && s !== "." && s !== "..").length;
    return [base, ...(spelled >= 2 ? byDir.get(base) ?? [] : [])];
  }
  const clean = written.split("/").filter((s) => s && s !== "." && s !== "..").join("/");
  // A bare name counts only in a test, and only for a file at the repository root (agent.yaml, AGENTS.md): product
  // code that names "README.md" means a file it writes, not this repository's.
  if (!clean.includes("/")) return isTest(from) && fileSet.has(clean) ? [clean] : [];
  if (fileSet.has(clean)) return [clean];
  return bySuffix.get(clean) ?? byDir.get(clean) ?? [];
}

/** For every file, the files that import it or name it by path. */
export function dependents(files: string[], read: (file: string) => string): Map<string, Set<string>> {
  const fileSet = new Set(files);
  const bySuffix = new Map<string, string[]>();
  const byDir = new Map<string, string[]>();
  for (const f of files) {
    const parts = f.split("/");
    for (let i = 1; i < parts.length - 1; i++) {
      const suffix = parts.slice(i).join("/");
      bySuffix.set(suffix, [...(bySuffix.get(suffix) ?? []), f]);
    }
    for (let i = 2; i < parts.length; i++) {
      const dir = parts.slice(0, i).join("/");
      byDir.set(dir, [...(byDir.get(dir) ?? []), f]);
    }
  }
  const importers = new Map<string, Set<string>>();
  const add = (target: string, importer: string) => {
    if (target === importer) return;
    let set = importers.get(target);
    if (!set) importers.set(target, (set = new Set()));
    set.add(importer);
  };
  for (const file of files) {
    if (!CODE.test(file) || UNPARSED.some((p) => p.test(file))) continue;
    let source: string;
    try {
      source = read(file);
    } catch {
      continue;
    }
    const written = new Set<string>();
    for (const pattern of IMPORTS) for (const m of source.matchAll(pattern)) if (!m[1]!.startsWith("node:")) written.add(m[1]!);
    for (const call of source.matchAll(PATH_CALLS)) {
      const segments = [...call[1]!.matchAll(QUOTED)].map((m) => m[1]!);
      if (segments.length) written.add(segments.join("/"));
    }
    for (const m of source.matchAll(QUOTED)) if (/\.[a-z]{1,5}$/i.test(m[1]!)) written.add(m[1]!);
    const runs = NAMED_AS[file] ?? {};
    for (const w of written) for (const target of resolveWritten(file, w, fileSet, bySuffix, byDir)) add(runs[target] ?? target, file);
  }
  return importers;
}

function reach(start: string[], importers: Map<string, Set<string>>): Set<string> {
  const seen = new Set(start);
  const queue = [...start];
  while (queue.length) {
    for (const next of importers.get(queue.pop()!) ?? []) {
      if (seen.has(next)) continue;
      seen.add(next);
      queue.push(next);
    }
  }
  return seen;
}

/** The test file a Bun snapshot belongs to: test/__snapshots__/x.test.tsx.snap → test/x.test.tsx. */
const snapshotOwner = (file: string) => /^test\/__snapshots__\/(.+\.test\.tsx?)\.snap$/.exec(file)?.[1];

/**
 * `previous` reads a changed file as it was before the change (null when it didn't exist or can't be read); only the
 * package.json version check uses it.
 */
export function selectTests({ changed, files, read, previous }: {
  changed: string[];
  files: string[];
  read: (file: string) => string;
  previous?: (file: string) => string | null;
}): Selection {
  const all = (reason: string): Selection => ({ tests: "all", reason });
  const unique = [...new Set(changed.map((f) => f.trim()).filter(Boolean))];
  if (!unique.length) return { tests: [], reason: "no changed files" };
  const light = new Set<string>();
  if (unique.includes("package.json") && previous && versionOnly(safely(() => previous("package.json")), safely(() => read("package.json")))) light.add("package.json");
  const everything = unique.find((f) => !light.has(f) && EVERYTHING.some((p) => p.test(f)));
  if (everything) return all(`${everything} can change every test`);

  const importers = dependents(files, read);
  const tracked = new Set(files);
  const selected = new Set<string>();
  for (const file of unique) {
    const owner = snapshotOwner(file);
    if (owner) {
      selected.add(`test/${owner}`);
      continue;
    }
    const reached = [...new Set([...reach([file], importers)].filter(isTest).concat((ALSO_SELECTS[file] ?? []).filter((t) => tracked.has(t))))];
    const isLight = light.has(file) || LIGHT.some((p) => p.test(file));
    if (CODE.test(file) && !isLight) {
      if (!reached.length) return all(`no test reaches ${file}`);
    } else if (!isLight) {
      return all(`${file} is data the product reads; data is read by name in too many ways to trace`);
    }
    for (const t of reached) selected.add(t);
  }
  const tests = [...selected].sort().map((t) => `./${t}`);
  return { tests, reason: tests.length ? `${tests.length} test file(s) reach the ${unique.length} changed file(s)` : "no test reads the changed files" };
}

function safely(f: () => string | null): string | null {
  try {
    return f();
  } catch {
    return null;
  }
}

export function trackedFiles(cwd = process.cwd()): string[] {
  return execFileSync("git", ["ls-files", "-z"], { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }).split("\0").filter(Boolean);
}

/** A file as it is at `rev` (`git show <rev>:<file>`), or null when it isn't there or git can't say. */
export function fileAt(rev: string, cwd = process.cwd()): (file: string) => string | null {
  return (file) => safely(() => execFileSync("git", ["show", `${rev}:${file}`], { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 * 1024 }));
}

if (import.meta.main) {
  const changed = (await Bun.stdin.text()).split("\n");
  // PREVIOUS_REV: the commit the change applies to (CI: the merge commit's first parent), for the package.json check.
  const previousRev = process.env.PREVIOUS_REV?.trim();
  // The GitHub file lists are capped (300 files for a commit); a list that long may be cut short, so run everything.
  const limit = Number(process.env.FILE_LIST_LIMIT ?? 3000);
  const listed = changed.filter((l) => l.trim()).length;
  const selection =
    listed >= limit
      ? { tests: "all" as const, reason: `${listed} changed files reaches the listing limit (${limit}); the list may be incomplete` }
      : selectTests({ changed, files: trackedFiles(), read: (f) => readFileSync(f, "utf8"), previous: previousRev ? fileAt(previousRev) : undefined });
  console.log(JSON.stringify(selection));
}
