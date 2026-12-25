/**
 * git and gh for the saves gw makes by itself (ORCHID-753). Nobody watches these runs, and a factory folder can come
 * from anywhere, so nothing in it may run a program or choose where a push goes: not a hook, not a setting in its
 * .git/config (`url.<x>.insteadOf`, `core.sshCommand`, a filter, a credential helper), not a remote.
 *
 * - `own` runs git in a private folder of gw's own that shares only the factory's objects. Everything that makes a commit
 *   or talks to GitHub goes through it. The person's global git settings still apply: they are theirs.
 * - `local` runs git on the factory's own repository, only to read and move refs, with hooks and every transport off.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { oneLine } from "./reasons.ts";
import { hidePrivate } from "./private-data.ts";
import { printable, shellArg } from "./printable.ts";

/** Why something couldn't be saved, in plain words, and what the person can run about it. */
export class SaveProblem extends Error {
  constructor(message: string, readonly next?: string) {
    super(message);
  }
}

export interface Ran {
  ok: boolean;
  status: number | null;
  out: string;
  err: string;
  /** The program isn't installed. */
  missing: boolean;
  timedOut: boolean;
}

/** Whole-save limit: a run lease looks abandoned after two minutes without a sign of life, and a save holds one. */
const BUDGET_MS = 60_000;
/** GIT_* variables that say who the person is or where their own settings are. Every other one could point git elsewhere. */
const KEPT_ENV = /^GIT_(?:CONFIG_GLOBAL|CONFIG_SYSTEM|CONFIG_NOSYSTEM|(?:AUTHOR|COMMITTER)_(?:NAME|EMAIL)|SSL_.*)$/;

function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_") || KEPT_ENV.test(k)) env[k] = v;
  return { ...env, GIT_TERMINAL_PROMPT: "0", GIT_PAGER: "cat", LC_ALL: "C" };
}

const NO_CODE = ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false"];
/** gh answers for github.com's password, so a push uses the account the visibility check used. */
const GH_LOGIN = ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"];

export interface RunOptions {
  input?: string | Buffer;
  env?: Record<string, string>;
  cwd?: string;
  timeout?: number;
}

function run(bin: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, opts: RunOptions, limit: number): Ran {
  const r = spawnSync(bin, args, { cwd, env: { ...env, ...opts.env }, input: opts.input ?? "", timeout: Math.max(1, Math.min(opts.timeout ?? 20_000, limit)), maxBuffer: 1 << 28, encoding: "utf8" });
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  return { ok: !r.error && r.status === 0, status: r.error ? null : r.status, out: r.stdout ?? "", err: r.stderr ?? "", missing: code === "ENOENT", timedOut: code === "ETIMEDOUT" };
}

/** What a failed git or gh said, as one short line without private data. */
export function said(r: Ran): string {
  const lines = `${r.err}\n${r.out}`.split("\n").map((l) => l.trim()).filter(Boolean);
  const line = lines.find((l) => /^(?:fatal|error|remote: error|gh|!)/i.test(l)) ?? lines[0] ?? "it gave no reason";
  return printable(hidePrivate(oneLine(line))).slice(0, 240);
}

/** Why GitHub didn't take or answer something: no network, no login, or what it said. */
export function githubProblem(r: Ran, what: string, repository: string): SaveProblem {
  const text = `${r.err}\n${r.out}`;
  if (r.missing) return new SaveProblem("the GitHub CLI (gh) isn't installed", "gh auth login   # after installing it from https://cli.github.com");
  if (r.timedOut) return new SaveProblem("GitHub didn't answer in time");
  if (/could not resolve|error connecting|network is unreachable|connection (?:refused|timed out|reset)|failed to connect|no such host|dial tcp/i.test(text)) return new SaveProblem("GitHub can't be reached from here");
  if (/gh auth login|HTTP 401|bad credentials|not logged in/i.test(text)) return new SaveProblem("gh isn't signed in to GitHub", "gh auth login");
  if (/HTTP 404|not found/i.test(text)) return new SaveProblem(`the signed-in gh account can't see ${repository}`, "gh auth status");
  return new SaveProblem(`${what}: ${said(r)}`);
}

export class FactoryGit {
  readonly root: string;
  /** The factory's repository: its config, hooks and refs. gw writes only refs there. */
  readonly gitDir: string;
  private readonly objects: string;
  private readonly home: string;
  private readonly until = Date.now() + BUDGET_MS;

  /** Throws a SaveProblem when the factory isn't a repository of its own. `close` it afterwards. */
  constructor(root: string) {
    this.root = realpathSync(root);
    const asked = this.local(["rev-parse", "--path-format=absolute", "--show-toplevel", "--git-common-dir", "--git-path", "objects", "--show-object-format"]);
    if (asked.missing) throw new SaveProblem("git isn't installed");
    if (!asked.ok) throw /not a git repository/i.test(asked.err) ? new NoRepository() : new SaveProblem(`git can't read this folder's repository: ${said(asked)}`);
    const [top = "", common = "", objects = "", format = "sha1"] = asked.out.trim().split("\n");
    if (realpathSync(top) !== this.root) throw new SaveProblem(`the factory is inside another git repository (${printable(top)}), and gw saves only to a repository of the factory's own`, `git -C ${shellArg(this.root)} init`);
    this.gitDir = resolve(common);
    this.objects = resolve(objects);
    this.home = mkdtempSync(join(tmpdir(), "gw-save-"));
    for (const d of ["objects", "refs", "info"]) mkdirSync(join(this.home, d));
    writeFileSync(join(this.home, "HEAD"), "ref: refs/heads/none\n");
    writeFileSync(join(this.home, "config"), format === "sha1" ? "[core]\n\trepositoryformatversion = 0\n\tbare = false\n" : `[core]\n\trepositoryformatversion = 1\n\tbare = false\n[extensions]\n\tobjectformat = ${format}\n`);
    // What the person ignores on this computer only, and where a shallow clone's history ends.
    for (const file of ["info/exclude", "shallow"]) if (existsSync(join(this.gitDir, file))) writeFileSync(join(this.home, file), readFileSync(join(this.gitDir, file)));
  }

  close(): void {
    rmSync(this.home, { recursive: true, force: true });
  }

  /** gw's private git folder, for a caller that asks git about ignore rules. */
  get privateDir(): string {
    return this.home;
  }

  private left(): number {
    return this.until === undefined ? BUDGET_MS : this.until - Date.now();
  }

  /** git on the factory's own repository. It reads and moves refs; it runs no hook and reaches no other repository. */
  local(args: string[], opts: RunOptions = {}): Ran {
    return run("git", [...NO_CODE, ...args], this.root, { ...cleanEnv(), GIT_ALLOW_PROTOCOL: "none", GIT_NO_LAZY_FETCH: "1", GIT_SSH_COMMAND: "false", GIT_OPTIONAL_LOCKS: "0" }, opts, this.left());
  }

  /** git in gw's private folder, on the factory's objects. */
  own(args: string[], opts: RunOptions = {}): Ran {
    return run("git", [...NO_CODE, ...args], opts.cwd ?? this.home, { ...cleanEnv(), GIT_DIR: this.home, GIT_WORK_TREE: this.root, GIT_OBJECT_DIRECTORY: this.objects, GIT_INDEX_FILE: join(this.home, "index"), GIT_NO_LAZY_FETCH: "1" }, opts, this.left());
  }

  /** `own` for a command that must work: its output, or a SaveProblem that says what git couldn't do. */
  must(what: string, args: string[], opts: RunOptions = {}): string {
    const r = this.own(args, opts);
    if (!r.ok) throw new SaveProblem(`git couldn't ${what}: ${r.timedOut ? "it took too long" : said(r)}`);
    return r.out;
  }

  /** `must`, for output that may not be text. */
  bytes(args: string[]): Buffer {
    const r = spawnSync("git", [...NO_CODE, ...args], { cwd: this.home, env: { ...cleanEnv(), GIT_DIR: this.home, GIT_OBJECT_DIRECTORY: this.objects, GIT_NO_LAZY_FETCH: "1" }, timeout: 20_000, maxBuffer: 1 << 28 });
    if (r.error || r.status !== 0) throw new SaveProblem("git couldn't read a file from the main branch");
    return r.stdout;
  }

  /** git that talks to GitHub, signed in as gh is. */
  remote(args: string[], timeout = 30_000): Ran {
    return this.own([...GH_LOGIN, ...args], { timeout });
  }

  /** The commit a ref names in the factory's repository, or null. */
  ref(name: string): string | null {
    const r = this.local(["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`]);
    return r.ok ? r.out.trim() : null;
  }

  /** Move a ref from `old` (null: it must not exist yet), or say that something else moved it first. */
  setRef(name: string, to: string, old: string | null): void {
    const r = this.local(["update-ref", "--no-deref", name, to, old ?? "0".repeat(to.length)]);
    if (!r.ok) throw new SaveProblem(`git couldn't write ${name}: ${said(r)}`);
  }

  /** `a` is `b`, or in its history. */
  isAncestor(a: string, b: string): boolean {
    return a === b || this.own(["merge-base", "--is-ancestor", a, b]).ok;
  }

  gh(args: string[], opts: RunOptions = {}): Ran {
    return gh(args, { ...opts, cwd: this.home, timeout: Math.min(opts.timeout ?? 15_000, Math.max(1, this.left())) });
  }
}

/** The factory folder isn't a git repository yet: the one problem `gw save --to` can put right. */
export class NoRepository extends SaveProblem {
  constructor() {
    super("this factory isn't a git repository", "gw save");
  }
}

/** gh, never started in the factory folder: it reads the .git/config of the folder it starts in. */
export function gh(args: string[], opts: RunOptions = {}): Ran {
  return run("gh", args, opts.cwd ?? tmpdir(), { ...cleanEnv(), GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" }, opts, opts.timeout ?? 15_000);
}

/** One GitHub API call through gh: its JSON, or null with what gh said. */
export function ghApi<T>(call: (args: string[], opts?: RunOptions) => Ran, host: string, path: string, send?: { method: "POST" | "PATCH"; body: unknown }): { value: T | null; ran: Ran } {
  const ran = call(["api", "--hostname", host, ...(send ? ["--method", send.method, "--input", "-"] : []), path], send ? { input: JSON.stringify(send.body) } : {});
  try {
    return { value: ran.ok ? (JSON.parse(ran.out) as T) : null, ran };
  } catch {
    return { value: null, ran };
  }
}
