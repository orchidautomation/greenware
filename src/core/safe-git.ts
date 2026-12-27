/**
 * git and gh for the saves gw makes by itself (ORCHID-753). Nobody watches these runs, and a factory folder can come
 * from anywhere, so nothing in it may run a program or choose where a push goes: not a hook file, not a setting in its
 * .git/config (`hook.<name>.command`, `url.<x>.insteadOf`, `core.fsmonitor`, `core.sshCommand`, a filter, a credential
 * helper, an include), not a remote.
 *
 * Turning settings off one by one loses to the next one git adds, so git never reads that config: every command runs in
 * a private folder of gw's own that is linked to the factory's branches and objects and nothing else. The person's
 * global git settings still apply: they are theirs.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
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

/** The limit for one save: a lease looks abandoned after two minutes without a sign of life, and a save holds one. */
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

/** Where a folder's git repository is: `gitDir` is the folder's own part of it, `common` what its worktrees share. */
function repositoryOf(root: string): { gitDir: string; common: string } | null {
  const at = join(root, ".git");
  const entry = statSync(at, { throwIfNoEntry: false });
  if (!entry) return null;
  let gitDir = at;
  if (!entry.isDirectory()) {
    const to = /^gitdir: (.+)$/m.exec(readFileSync(at, "utf8"))?.[1]?.trim();
    if (!to) return null;
    gitDir = resolve(root, to);
  }
  const shared = join(gitDir, "commondir");
  const common = existsSync(shared) ? resolve(gitDir, readFileSync(shared, "utf8").trim()) : gitDir;
  return existsSync(join(common, "objects")) && existsSync(join(gitDir, "HEAD")) ? { gitDir, common } : null;
}

export class FactoryGit {
  readonly root: string;
  /** The factory's repository. gw reads two settings of its config as text and never runs git on it. */
  private readonly at: { gitDir: string; common: string };
  private readonly home: string;
  private readonly until = Date.now() + BUDGET_MS;

  /** Throws a SaveProblem when the factory isn't a repository of its own. `close` it afterwards. */
  constructor(root: string) {
    this.root = realpathSync(root);
    const at = repositoryOf(this.root);
    if (!at) {
      for (let up = dirname(this.root); ; up = dirname(up)) {
        if (repositoryOf(up)) throw new SaveProblem(`the factory is inside another git repository (${printable(up)}), and gw saves only to a repository of the factory's own`, `git -C ${shellArg(this.root)} init`);
        if (up === dirname(up)) throw new NoRepository();
      }
    }
    this.at = at;
    if (existsSync(join(at.common, "reftable"))) throw new SaveProblem("this repository keeps its branches in git's newer format (reftable), which gw can't save to yet");
    this.home = mkdtempSync(join(tmpdir(), "gw-save-"));
    try {
      mkdirSync(join(this.home, "info"));
      mkdirSync(join(this.home, "objects")); // git calls no folder without one a repository; the factory's own is named in env()
      // The factory's branches and objects, without its config: what gw runs here can't be told to run anything else.
      symlinkSync(realpathSync(join(at.common, "refs")), join(this.home, "refs"));
      symlinkSync(join(realpathSync(at.common), "packed-refs"), join(this.home, "packed-refs"));
      writeFileSync(join(this.home, "HEAD"), "ref: refs/heads/none\n");
      writeFileSync(join(this.home, "config"), "[core]\n\trepositoryformatversion = 0\n\tbare = false\n\tlogAllRefUpdates = false\n");
      const format = this.setting("extensions.objectformat") ?? "sha1";
      if (format !== "sha1") writeFileSync(join(this.home, "config"), `[core]\n\trepositoryformatversion = 1\n\tbare = false\n\tlogAllRefUpdates = false\n[extensions]\n\tobjectformat = ${/^\w+$/.test(format) ? format : "sha1"}\n`);
      // What the person ignores on this computer only, and where a shallow clone's history ends.
      for (const file of ["info/exclude", "shallow"]) if (existsSync(join(at.common, file))) writeFileSync(join(this.home, file), readFileSync(join(at.common, file)));
    } catch (e) {
      this.close();
      throw e;
    }
  }

  close(): void {
    rmSync(this.home, { recursive: true, force: true });
  }

  /** gw's private git folder, for a caller that asks git about ignore rules. */
  get privateDir(): string {
    return this.home;
  }

  /** Where the person's ignore lines for this computer alone are, as a person finds it. */
  get excludeFile(): string {
    const at = join(this.at.common, "info", "exclude");
    return at.startsWith(`${this.root}/`) ? at.slice(this.root.length + 1) : at;
  }

  /** The person's own index in this folder: what `git add` changes. */
  get index(): string {
    return join(this.at.gitDir, "index");
  }

  private left(): number {
    return this.until - Date.now();
  }

  private env(): NodeJS.ProcessEnv {
    return { ...cleanEnv(), GIT_DIR: this.home, GIT_WORK_TREE: this.root, GIT_OBJECT_DIRECTORY: join(this.at.common, "objects"), GIT_INDEX_FILE: join(this.home, "index"), GIT_NO_LAZY_FETCH: "1", GIT_OPTIONAL_LOCKS: "0", GIT_NO_REPLACE_OBJECTS: "1" };
  }

  /** git in gw's private folder, on the factory's objects and branches. */
  own(args: string[], opts: RunOptions = {}): Ran {
    return run("git", [...NO_CODE, ...args], this.home, this.env(), opts, this.left());
  }

  /** `own` for a command that must work: its output, or a SaveProblem that says what git couldn't do. */
  must(what: string, args: string[], opts: RunOptions = {}): string {
    const r = this.own(args, opts);
    if (r.missing) throw new SaveProblem("git isn't installed");
    if (!r.ok) throw new SaveProblem(`git couldn't ${what}: ${r.timedOut ? "it took too long" : said(r)}`);
    return r.out;
  }

  /** git that talks to GitHub, signed in as gh is. */
  remote(args: string[], timeout = 30_000): Ran {
    return this.own([...GH_LOGIN, ...args], { timeout });
  }

  /** One setting of the factory's own config, read as text: nothing in it, an include neither, takes effect. */
  setting(name: string): string | null {
    const r = this.own(["config", "--file", join(this.at.common, "config"), "--no-includes", "--get", name]);
    return r.ok ? r.out.replace(/\n$/, "") : null;
  }

  /** Writes settings into the factory's own config, for the person's git to use. */
  setSetting(name: string, value: string): void {
    this.must("write the repository's settings", ["config", "--file", join(this.at.common, "config"), name, value]);
  }

  /** Who makes the commits: the person, as this repository or their own git settings name them. */
  person(): { name: string; email: string } | null {
    const r = this.own(["var", "GIT_COMMITTER_IDENT"]);
    const known = r.ok ? /^(.*) <(.*)> \d+ [+-]\d+$/.exec(r.out.trim()) : null;
    const name = this.setting("user.name") ?? known?.[1];
    const email = this.setting("user.email") ?? known?.[2];
    return name && email ? { name, email } : null;
  }

  /** The branch checked out in the folder, or null. */
  headBranch(): string | null {
    return /^ref: (refs\/heads\/\S+)\s*$/.exec(readFileSync(join(this.at.gitDir, "HEAD"), "utf8"))?.[1] ?? null;
  }

  /** The commit checked out in the folder, or null before there is one. */
  head(): string | null {
    return this.ref(this.headBranch() ?? readFileSync(join(this.at.gitDir, "HEAD"), "utf8").trim());
  }

  /** The commit a branch or id names, or null. */
  ref(name: string): string | null {
    const r = this.own(["rev-parse", "--verify", "--quiet", "--end-of-options", `${name}^{commit}`]);
    if (r.missing) throw new SaveProblem("git isn't installed");
    return r.ok ? r.out.trim() : null;
  }

  /** Move a ref from `old` (null: it must not exist yet), or say that something else moved it first. */
  setRef(name: string, to: string, old: string | null): void {
    this.must(`write ${name}`, ["update-ref", "--no-deref", name, to, old ?? "0".repeat(to.length)]);
  }

  /** `a` is `b`, or in its history. */
  isAncestor(a: string, b: string): boolean {
    return a === b || this.own(["merge-base", "--is-ancestor", a, b]).ok;
  }

  private log: { made: Set<string>; start: string | null } | null = null;

  /**
   * Whether a commit was made in this folder, by its log ("here"), or was in it "before" the log begins: a clone, a log
   * that is off or gone, or older than git keeps it. Then anyone may have made it. Null for one that isn't in this
   * folder's history, or came with a pull, a merge or a reset.
   */
  madeHere(commit: string): "here" | "before" | null {
    const head = this.head();
    if (!head || !this.isAncestor(commit, head)) return null;
    if (!this.log) {
      const path = join(this.at.gitDir, "logs", "HEAD");
      const lines = existsSync(path) ? readFileSync(path, "utf8").split("\n").flatMap((l) => {
        const m = /^([0-9a-f]{40,64}) ([0-9a-f]{40,64}) [^\t]*\t?(.*)$/.exec(l);
        return m ? [{ old: m[1]!, now: m[2]!, what: m[3]! }] : [];
      }) : [];
      const made = lines.filter((x) => /^(?:commit|cherry-pick|revert|am|applypatch)\b/.test(x.what) || /: Merge made /.test(x.what) || /\((?:pick|continue|squash|fixup|reword|edit)\)/.test(x.what));
      const first = lines[0];
      const start = !first ? head : !/^0+$/.test(first.old) ? first.old : /^(?:commit|reset)\b/.test(first.what) ? null : first.now;
      this.log = { made: new Set(made.map((x) => x.now)), start };
    }
    if (this.log.made.has(commit)) return "here";
    return this.log.start !== null && this.isAncestor(commit, this.log.start) ? "before" : null;
  }

  gh(args: string[], opts: RunOptions = {}): Ran {
    return gh(args, { ...opts, timeout: Math.min(opts.timeout ?? 15_000, Math.max(1, this.left())) });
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
  return run("gh", args, tmpdir(), { ...cleanEnv(), GH_PROMPT_DISABLED: "1", GH_NO_UPDATE_NOTIFIER: "1", NO_COLOR: "1" }, opts, opts.timeout ?? 15_000);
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
