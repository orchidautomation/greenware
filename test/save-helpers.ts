/**
 * A pretend GitHub for the saves gw makes by itself (ORCHID-753): a bare repository on this disk, reached because the
 * person's own git settings (GIT_CONFIG_GLOBAL) send https://github.com/<owner/name>.git to it, and a `gh` on PATH that
 * answers from one JSON file. The product has no switch for tests: it runs the git and gh it finds.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadRecipes, saveRecipes } from "../src/core/audience-recipes.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import type { PlayRef } from "../src/core/play.ts";
import { readSave, type SaveRecord } from "../src/core/record-git.ts";
import { chooseGitHub, type Sending } from "../src/core/save-choice.ts";

export const REPOSITORY = "github.com/acme-gtm/factory";

export interface GitHubState {
  login: string | null;
  /** No network: every call fails the way gh says it. */
  offline?: boolean;
  /** How long every call takes. */
  slowMs?: number;
  /** Who can read the repository, or null when GitHub doesn't say. */
  readers?: string[] | null;
  /** GitHub's free plan: a private repository takes no draft. */
  noDrafts?: boolean;
  /** How many more times the repository is private when asked, before someone makes it public. */
  publicAfter?: number;
  repos: Record<string, { private?: boolean; visibility?: string; full_name: string; default_branch: string }>;
  pulls: { number: number; html_url: string; state: string; merged_at: string | null; title: string; body: string; head: string; base: string; draft: boolean; sha?: string }[];
  calls: string[];
}

const GH = `#!${process.execPath}
const { readFileSync, writeFileSync, mkdirSync, rmdirSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const file = process.env.FAKE_GITHUB;
// One call at a time: gw sends each play in a process of its own.
for (;;) { try { mkdirSync(file + ".lock"); break; } catch { Bun.sleepSync(5); } }
process.on("exit", () => rmdirSync(file + ".lock"));
const s = JSON.parse(readFileSync(file, "utf8"));
const args = process.argv.slice(2);
const end = (code, out, err) => { writeFileSync(file, JSON.stringify(s, null, 2)); if (out) process.stdout.write(out); if (err) process.stderr.write(err + "\\n"); process.exit(code); };
s.calls.push(args.join(" "));
if (args[0] === "auth") end(0, "username=x\\npassword=fake\\n");
if (s.slowMs) { rmdirSync(file + ".lock"); Bun.sleepSync(s.slowMs); mkdirSync(file + ".lock"); }
if (s.offline) end(1, "", "error connecting to api.github.com\\ncheck your internet connection or https://githubstatus.com");
if (!s.login) end(4, "", "To get started with GitHub CLI, please run:  gh auth login");
if (args[0] === "repo" && args[1] === "create") {
  const name = args[2].split("/").slice(-2).join("/");
  if (!args.includes("--private")) end(1, "", "the test's gh only makes private repositories");
  s.repos[name] = { private: true, visibility: "private", full_name: name, default_branch: "main" };
  spawnSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", process.env.FAKE_BARE]);
  end(0, "https://github.com/" + name + "\\n");
}
const at = (flag) => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1]; };
const path = args.at(-1);
const method = at("--method") || "GET";
if (path === "user") end(0, JSON.stringify({ login: s.login }));
const m = /^repos\\/([^/]+\\/[^/?]+)(?:\\/(.*))?$/.exec(path);
const repo = m && s.repos[m[1]];
if (!repo) end(1, '{"message":"Not Found","status":"404"}', "gh: Not Found (HTTP 404)");
if (!m[2] && s.publicAfter !== undefined && s.publicAfter-- <= 0) Object.assign(repo, { private: false, visibility: "public" });
if (!m[2]) end(0, JSON.stringify(repo));
const body = args.includes("--input") ? JSON.parse(readFileSync(0, "utf8")) : null;
if (method === "GET" && m[2].startsWith("collaborators")) {
  if (s.readers === null) end(1, "", "gh: Must have push access to view repository collaborators. (HTTP 403)");
  end(0, JSON.stringify((s.readers || ["sam"]).map((login) => ({ login }))));
}
if (method === "GET" && m[2].startsWith("pulls?")) {
  const head = new URLSearchParams(m[2].slice(6)).get("head").split(":")[1];
  let tip = "";
  try { tip = readFileSync(process.env.FAKE_BARE + "/refs/heads/" + head, "utf8").trim(); } catch {}
  end(0, JSON.stringify(s.pulls.filter((p) => p.head === head).map((p) => ({ ...p, head: { ref: head, sha: p.sha || tip } }))));
}
if (method === "POST" && m[2] === "pulls") {
  if (body.draft && s.noDrafts) end(1, '{"message":"Validation Failed"}', "gh: Draft pull requests are not supported in this repository. (HTTP 422)");
  const n = s.pulls.length + 1;
  const p = { number: n, html_url: "https://github.com/" + m[1] + "/pull/" + n, state: "open", merged_at: null, title: body.title, body: body.body, head: body.head, base: body.base, draft: body.draft };
  s.pulls.push(p);
  end(0, JSON.stringify(p));
}
if (method === "PATCH") {
  const p = s.pulls.find((x) => m[2] === "pulls/" + x.number);
  Object.assign(p, body);
  end(0, JSON.stringify(p));
}
end(1, "", "gh: the test's gh doesn't know " + args.join(" "));
`;

/** The person's computer and GitHub, in one temporary folder. Sets PATH and git's settings for this process; `close` puts them back. */
export class PretendGitHub {
  readonly dir = mkdtempSync(join(tmpdir(), "gw-save-test-"));
  readonly bare = join(this.dir, "github.git");
  private readonly before: Record<string, string | undefined> = {};

  constructor(opts: { repo?: boolean; commit?: boolean } = {}) {
    const bin = join(this.dir, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "gh"), GH);
    chmodSync(join(bin, "gh"), 0o755);
    const settings = join(this.dir, "gitconfig");
    writeFileSync(settings, `[user]\n\tname = Sam Reed\n\temail = sam@agency.example\n[url "file://${this.bare}"]\n\tinsteadOf = https://github.com/acme-gtm/factory.git\n[protocol "file"]\n\tallow = always\n`);
    const env: Record<string, string | undefined> = { PATH: `${bin}:${process.env.PATH}`, FAKE_GITHUB: join(this.dir, "github.json"), FAKE_BARE: this.bare, GIT_CONFIG_GLOBAL: settings, GIT_CONFIG_NOSYSTEM: "1", GREENWARE_STATE_DIR: join(this.dir, "state") };
    for (const [k, v] of Object.entries(env)) {
      this.before[k] = process.env[k];
      process.env[k] = v;
    }
    this.write({ login: "sam", repos: {}, pulls: [], calls: [] });
    if (opts.repo !== false) {
      this.git(["init", "--quiet", "--bare", "--initial-branch=main", this.bare]);
      this.set((s) => (s.repos["acme-gtm/factory"] = { private: true, visibility: "private", full_name: "acme-gtm/factory", default_branch: "main" }));
    }
  }

  get state(): GitHubState {
    return JSON.parse(readFileSync(join(this.dir, "github.json"), "utf8")) as GitHubState;
  }
  private write(s: GitHubState): void {
    writeFileSync(join(this.dir, "github.json"), JSON.stringify(s));
  }
  set(change: (s: GitHubState) => unknown): void {
    const s = this.state;
    change(s);
    this.write(s);
  }

  /** From now on GitHub takes a push and the connection drops before it says so. */
  dropPushes(on: boolean): void {
    const at = join(this.dir, "bin", "git");
    const real = Bun.which("git", { PATH: this.before.PATH ?? "" })!;
    if (!existsSync(at)) {
      writeFileSync(at, `#!/bin/sh\n"${real}" "$@"\ncode=$?\ncase " $* " in *" push --porcelain "*) [ -e "${this.dir}/drop" ] && { echo "fatal: unable to access: Failed to connect: Connection reset by peer" >&2; exit 128; };; esac\nexit $code\n`);
      chmodSync(at, 0o755);
    }
    if (on) writeFileSync(join(this.dir, "drop"), "");
    else rmSync(join(this.dir, "drop"), { force: true });
  }

  /** git, or an error with what it said. */
  git(args: string[], cwd = this.dir): string {
    const r = Bun.spawnSync(["git", ...args], { cwd, env: process.env });
    if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
    return r.stdout.toString();
  }
  /** Someone else's clone: change files on a branch and push them. */
  change(branch: string, change: (at: string) => void): void {
    const at = mkdtempSync(join(this.dir, "clone-"));
    this.git(["clone", "--quiet", "--branch", branch, this.bare, at]);
    change(at);
    this.git(["add", "--all"], at);
    this.git(["commit", "--quiet", "--allow-empty", "-m", "a colleague"], at);
    this.git(["push", "--quiet"], at);
  }
  /** The files a branch on GitHub holds. */
  files(branch: string): string[] {
    return this.git(["ls-tree", "-r", "--name-only", branch], this.bare).trim().split("\n");
  }
  /** What a branch changes against main, as its pull request shows it. */
  changed(branch: string): string[] {
    return this.git(["diff", "--name-only", `main...${branch}`], this.bare).trim().split("\n").filter(Boolean);
  }
  file(branch: string, path: string): string {
    return this.git(["show", `${branch}:${path}`], this.bare);
  }
  branches(): string[] {
    return this.git(["for-each-ref", "--format=%(refname:short)", "refs/heads"], this.bare).trim().split("\n").filter(Boolean);
  }
  /** Squash-merges a branch into main, as GitHub's button does: one new commit, which isn't on the branch. */
  squash(branch: string, remove = false): void {
    const at = mkdtempSync(join(this.dir, "squash-"));
    this.git(["clone", "--quiet", this.bare, at]);
    this.git(["merge", "--quiet", "--squash", `origin/${branch}`], at);
    this.git(["commit", "--quiet", "--allow-empty", "-m", `Squash ${branch}`], at);
    this.git(["push", "--quiet", "origin", "main"], at);
    this.closePull(branch);
    if (remove) this.git(["branch", "-D", branch], this.bare);
  }
  /** Merges a branch into main the way a person would on GitHub. */
  merge(branch: string): void {
    const at = mkdtempSync(join(this.dir, "merge-"));
    this.git(["clone", "--quiet", this.bare, at]);
    this.git(["merge", "--quiet", "--no-ff", "-m", `Merge ${branch}`, `origin/${branch}`], at);
    this.git(["push", "--quiet", "origin", "main"], at);
    this.closePull(branch);
  }
  /** As merged, opened by a person first when gw hadn't. GitHub goes on saying which commit it was at, also once the branch is gone. */
  private closePull(branch: string): void {
    const sha = this.git(["rev-parse", branch], this.bare).trim();
    this.set((s) => {
      const open = s.pulls.filter((p) => p.head === branch && p.state === "open");
      if (!open.length) {
        const number = s.pulls.length + 1;
        s.pulls.push({ number, html_url: `https://github.com/acme-gtm/factory/pull/${number}`, state: "open", merged_at: null, title: branch, body: "", head: branch, base: "main", draft: false });
        open.push(s.pulls.at(-1)!);
      }
      for (const p of open) Object.assign(p, { state: "closed", merged_at: "2026-01-02T03:04:05Z", sha });
    });
  }

  close(): void {
    for (const [k, v] of Object.entries(this.before)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    if (existsSync(this.dir)) rmSync(this.dir, { recursive: true, force: true });
  }
}

/** The person chose GitHub and said yes to what that sends. */
export const onGitHub = (f: Factory, agree: (s: Sending) => boolean = () => true): Promise<Factory> => chooseGitHub(f, REPOSITORY, { agree }, () => {});

/** The play's record once the process that sends it is done. */
export async function sent(f: Factory, ref: PlayRef): Promise<SaveRecord> {
  for (const until = Date.now() + 40_000; ; await Bun.sleep(50)) {
    const r = readSave(f, ref);
    if (r && !r.waiting) return r;
    if (Date.now() > until) throw new Error(`still being sent: ${JSON.stringify(r)}`);
  }
}

/** The factory as a new gw process would load it. */
export const reload = (f: Factory): Factory => loadFactory(f.root);

/** One second after the last: two things are never recorded at the same moment, unless a test says so. */
let recorded = Date.parse("2026-01-01T00:00:00.000Z");
export const nextAt = () => new Date((recorded += 1000)).toISOString();
export const answer = (id: string, n: number) => `${JSON.stringify({ key: `crm.customer.${id}`, answer: `answer ${n}`, source: "standing", evidence: "asked", play: `acme/${id}`, at: nextAt() })}\n`;
/** Records a recipe as a play's Gate B does: one that is there under that key is this play's from then on. */
export function recipe(f: Factory, id: string, key: string, n: number, at = nextAt()): void {
  const others = loadRecipes(f, "acme").recipes.filter((r) => r.key !== `audience.source.${key}`);
  saveRecipes(f, "acme", [...others, { key: `audience.source.${key}`, name: `Cut ${n}`, audienceId: "audseg_twin1", entityType: "companies", filter: { n }, dsl: null, countAt: null, countOn: null, role: "source", standards: [], functions: [], why: "a test", play: `acme/${id}`, at, status: "active" }]);
}
/** Each recipe in a file as `key name play`. */
export const recipesIn = (text: string): string[] => (JSON.parse(text) as { recipes: { key: string; name: string; play: string }[] }).recipes.map((r) => `${r.key} ${r.name} ${r.play}`).sort();

/** The same steps in the same order for a number, so a failure can be run again. */
export function dice(seed: number): (sides: number) => number {
  let x = seed * 2654435761 >>> 0;
  return (sides) => ((x = (Math.imul(x ^ (x >>> 15), 2246822519) + 1) >>> 0), x % sides);
}
