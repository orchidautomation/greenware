/**
 * Whether git keeps this factory's logins, secret and client data out of commits (ORCHID-757). Git itself is asked, on a
 * sample path for each kind, because reading the lines of .gitignore says yes when a later line, a .gitignore further
 * down, or a link in its place has let them back in. `gw doctor` says what git would commit; `gw doctor --fix` adds
 * lines, changes nothing a person wrote, and names the line at fault when adding can't help.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { commented } from "../core/comments.ts";
import { diskProblem } from "../core/disk.ts";
import { addMissingIgnores, type Factory, listClients, loadClient, loadFactory, loginFolder, missingIgnores } from "../core/factory.ts";
import { playDirs } from "../core/play.ts";
import { printable, shellArg } from "../core/printable.ts";
import type { Check } from "./doctor.ts";

const NAME = "factory .gitignore";

interface Sample {
  path: string;
  /** The .gitignore line that keeps it out. */
  pattern: string;
  /** A login or the signing secret: anyone who has it can act as the client or as gw. */
  key?: boolean;
  /** For a login folder no line can keep out (it holds the client's other files): the client.yaml that names it. */
  yaml?: string;
}

const CLIENT: readonly Sample[] = [
  { path: ".clay/session.json", pattern: "clients/*/.clay/", key: true },
  { path: ".clay-login/session.json", pattern: "clients/*/.clay*/", key: true },
  { path: "clay-login/session.json", pattern: "clients/*/clay-login/", key: true },
  { path: "gold/closed_won.csv", pattern: "clients/*/gold/" },
  { path: "suppression/customers.csv", pattern: "clients/*/suppression/" },
  { path: "reps/reps.json", pattern: "clients/*/reps/" },
  { path: "ledger.jsonl", pattern: "clients/*/ledger.jsonl" },
  { path: "client.yaml.1.2.tmp", pattern: "*.tmp" },
];
const PLAY: readonly Sample[] = [
  { path: "deliverables/accounts.csv", pattern: "plays/*/*/deliverables/*.csv" },
  { path: "deliverables/results.json", pattern: "plays/*/*/deliverables/results.json" },
  { path: "results.json", pattern: "plays/*/*/results.json" },
  { path: ".table-export-x/runs.csv", pattern: "plays/*/*/.table-export-*/" },
  { path: ".greenware/context.md", pattern: "plays/*/*/.greenware/" },
  { path: "state.json.1.2.tmp", pattern: "*.tmp" },
];
const FACTORY: readonly Sample[] = [
  { path: ".greenware/secret", pattern: ".greenware/", key: true },
  { path: "onboarding/acme/page.html", pattern: "onboarding/" },
  { path: "prereqs/setup.sh", pattern: "prereqs/" },
  { path: ".env", pattern: ".env", key: true },
  { path: ".env.local", pattern: ".env.*", key: true },
];

/** One path of every kind, for each client and play there is and for the next one. */
function samples(f: Factory): Sample[] {
  const under = (dir: string, all: readonly Sample[]) => all.map((s) => ({ ...s, path: `${dir}/${s.path}` }));
  const clients = listClients(f);
  const own = clients.flatMap((id): Sample[] => {
    let folder: string | null;
    try {
      folder = loginFolder(f, loadClient(f, id));
    } catch {
      return []; // a client.yaml that can't be read is doctor's own line
    }
    if (folder === null || /^clients\/[^/]+\/(?:\.clay|clay-login)$/.test(folder)) return []; // outside, or in CLIENT
    const home = `clients/${id}`;
    if (folder === "" || folder === home || home.startsWith(`${folder}/`)) return [{ path: `${folder && `${folder}/`}session.json`, pattern: "", key: true, yaml: `${home}/client.yaml` }];
    return [{ path: `${folder}/session.json`, pattern: /^clients\/[^/]+\/\.clay/.test(folder) ? "clients/*/.clay*/" : `${folder.replace(/[\\*?[\]!# ]/g, "\\$&")}/`, key: true }];
  });
  return [
    ...FACTORY,
    ...["any-client", ...clients].flatMap((id) => under(`clients/${id}`, CLIENT)),
    ...["any-client/any-play", ...playDirs(f).map((r) => `${r.client}/${r.id}`)].flatMap((ref) => under(`plays/${ref}`, PLAY)),
    ...own,
  ];
}

/** git in `cwd`, without the person's own ignore file: a teammate's clone doesn't have it. Null when git can't answer. */
function git(cwd: string, args: string[], opts: { input?: string; gitDir?: string } = {}): string | null {
  const { GIT_DIR: _, GIT_WORK_TREE: __, GIT_INDEX_FILE: ___, ...env } = process.env;
  const r = spawnSync("git", ["-c", "core.excludesFile=/dev/null", ...args], {
    cwd,
    input: opts.input,
    encoding: "utf8",
    timeout: 20_000,
    maxBuffer: 1 << 28,
    env: opts.gitDir ? { ...env, GIT_DIR: opts.gitDir, GIT_WORK_TREE: cwd } : env,
  });
  return !r.error && (r.status === 0 || (r.status === 1 && args[0] === "check-ignore")) ? r.stdout : null;
}

/** For each path, the line that decides it ("clients/acme/.gitignore", 2, "!.clay/"), or null when none does. */
function decided(cwd: string, paths: string[], gitDir?: string): Map<string, { file: string; line: number; pattern: string } | null> | null {
  const out = git(cwd, ["check-ignore", "-v", "-n", "--no-index", "-z", "--stdin"], { input: `${paths.join("\0")}\0`, gitDir });
  if (out === null) return null;
  const cells = out.split("\0");
  const found = new Map<string, { file: string; line: number; pattern: string } | null>();
  for (let i = 0; i + 3 < cells.length; i += 4) found.set(cells[i + 3]!, cells[i] ? { file: cells[i]!, line: Number(cells[i + 1]), pattern: cells[i + 2]! } : null);
  return found;
}

interface Exposed {
  /** The factory is in a git repository now, so the next commit is at stake. */
  inGit: boolean;
  key: boolean;
  /** Lines that adding to the factory's .gitignore puts right. */
  missing: string[];
  /** What a person has to change, one sentence each. */
  byHand: string[];
}

/** What git would commit and must not. */
function exposed(f: Factory): Exposed {
  const scratch = mkdtempSync(join(tmpdir(), "gw-ignore-"));
  try {
    readFileSync(join(f.root, ".gitignore")); // a folder or a file without permission: the caller says so
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") {
      rmSync(scratch, { recursive: true, force: true });
      throw e;
    }
  }
  try {
    const inGit = git(f.root, ["rev-parse", "--is-inside-work-tree"])?.trim() === "true";
    const all = samples(f);
    const paths = all.map((s) => s.path);
    // Not in git yet: an empty repository answers what git would do once it is.
    const empty = join(scratch, "repo", ".git");
    const rules = git(scratch, ["init", "-q", "repo"]) === null ? null : decided(f.root, paths, inGit ? undefined : empty);
    if (!rules) return { inGit, key: false, missing: missingIgnores(f.root), byHand: [] }; // no git to ask
    const open = all.filter((s) => {
      const rule = rules.get(s.path);
      return !rule || rule.pattern.startsWith("!");
    });
    const missing = new Set<string>();
    const byHand = new Set<string>();
    for (const s of open) {
      if (s.yaml) {
        byHand.add(`${s.yaml} keeps the client's Clay login among its other files (clayConfigHome); give it a folder of its own, such as .clay, and sign in again`);
        continue;
      }
      const at = letIn(f.root, join(scratch, "tree"), empty, s.path);
      if (at) byHand.add(`delete line ${at.line} of ${printable(at.file)} (${printable(at.pattern)}), which lets git commit ${printable(dirname(s.path) === "." ? s.path : at.dir)}`);
      else missing.add(s.pattern); // never there, or undone in the factory's own file, where a line at the end wins
    }
    if (isLink(f.root)) byHand.add(".gitignore is a link, and git doesn't read one through a link: put the file itself there, then run gw doctor --fix");
    return { inGit, key: open.some((s) => s.key), missing: [...missing], byHand: [...byHand] };
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const isLink = (root: string) => lstatSync(join(root, ".gitignore"), { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

/**
 * The `!` line that lets `path` in, when it is in a .gitignore below the factory's own. Git names it only when asked about a folder that exists, so it
 * is asked in a copy that has the .gitignore files on the way to `path`, and its folders, and nothing else.
 */
function letIn(root: string, tree: string, gitDir: string, path: string): { file: string; line: number; pattern: string; dir: string } | null {
  const parts = path.split("/");
  const dirs = parts.map((_, i) => parts.slice(0, i).join("/"));
  if (!dirs.slice(1).some((dir) => existsSync(join(root, dir, ".gitignore")))) return null;
  mkdirSync(join(tree, dirs.at(-1)!), { recursive: true });
  for (const dir of dirs) {
    const from = join(root, dir, ".gitignore");
    if (lstatSync(from, { throwIfNoEntry: false })?.isFile()) copyFileSync(from, join(tree, dir, ".gitignore"));
  }
  const ways = [...dirs.slice(1), path];
  const rules = decided(tree, ways, gitDir);
  for (const dir of ways.reverse()) {
    const rule = rules?.get(dir);
    if (rule?.pattern.startsWith("!")) return rule.file === ".gitignore" ? null : { ...rule, dir };
  }
  return null;
}

/** Logins and secrets git has already: ignoring a file doesn't take it out. */
function tracked(f: Factory): string[] {
  const folders = samples(f).filter((s) => s.key && !s.yaml && s.pattern.endsWith("/") && !s.pattern.includes("*")).map((s) => `:(literal)${s.path.slice(0, s.path.lastIndexOf("/"))}`);
  const out = git(f.root, ["ls-files", "-z", "--", ":(glob)clients/*/.clay*/**", ":(glob)clients/*/clay-login/**", ...new Set(folders)]);
  return out?.split("\0").filter(Boolean) ?? [];
}

/** Null when git keeps everything out. A login or secret git would commit is a failure; the rest is a note, and so is all of it while the factory isn't in git. */
export function ignoreLinesCheck(f: Factory): Check | null {
  let x: Exposed;
  let had: string[];
  try {
    x = exposed(f);
    had = x.inGit ? tracked(f) : [];
  } catch (e) {
    const path = join(f.root, ".gitignore");
    const refused = diskProblem(e as Error, [f.root]);
    return {
      name: NAME,
      ok: false,
      detail: refused ? refused.message : `${path} can't be read, so git may commit files that hold client data or logins: ${(e as Error).message}`,
      fix: refused ? commented("gw doctor", "again, once that is done") : `restore ${path} from git, or move it aside, then run gw doctor --fix`,
    };
  }
  const { missing, byHand } = x;
  if (!missing.length && !byHand.length && !had.length) return null;
  const detail = [
    ...(missing.length ? [`git would commit files that hold client data or logins, because ${missing.length === 1 ? "a line is" : `${missing.length} lines are`} missing or undone further down: ${missing.map(printable).join(", ")}`] : []),
    ...(byHand.length ? [`${missing.length ? "and by hand: " : "git would commit files that hold client data or logins: "}${byHand.join("; ")}`] : []),
    ...(had.length ? [`git already has ${had.length === 1 ? "a file" : `${had.length} files`} of a login or secret, which ignoring doesn't take out: ${printable(had[0]!)}${had.length > 1 ? ", …" : ""} (if it was ever pushed, sign in again too)`] : []),
  ].join("; ");
  const fix = isLink(f.root)
    ? copyInPlace(f.root)
    : missing.length
      ? commented("gw doctor --fix", "adds the missing lines at the end and changes nothing else")
      : byHand.length
        ? `${byHand[0]!.replace(/, which lets .*/, "")}, then run gw doctor again`
        : `git -C ${shellArg(f.root)} rm -r --cached -- ${[...new Set(had.map((p) => shellArg(dirname(p))))].slice(0, 5).join(" ")} && git -C ${shellArg(f.root)} commit -m "stop tracking logins"`;
  return { name: NAME, ok: x.inGit && (x.key || had.length > 0) ? false : null, detail, fix };
}

function copyInPlace(root: string): string {
  const path = join(root, ".gitignore");
  return `cp ${shellArg(path)} ${shellArg(`${path}.new`)} && mv ${shellArg(`${path}.new`)} ${shellArg(path)}`;
}

/** What `gw doctor --fix` did about it, for a person. Null when there was nothing to do. */
export function ignoreLinesFixed(root: string): string | null {
  const f = loadFactory(root);
  const { missing } = exposed(f);
  const lines: string[] = [];
  if (missing.length) {
    addMissingIgnores(root, missing);
    lines.push(`✓ Added ${missing.length} line${missing.length === 1 ? "" : "s"} to .gitignore: ${missing.map(printable).join(", ")}`);
  }
  // Asked again: what is still open needs a person.
  const left = exposed(f);
  for (const what of [...left.byHand, ...left.missing.map((p) => `${printable(p)} is in .gitignore now, and git still doesn't follow it`)]) lines.push(`✗ .gitignore: ${what}`);
  return lines.length ? lines.join("\n") : null;
}
