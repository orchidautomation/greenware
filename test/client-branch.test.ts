import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { branchSlug } from "../src/core/git-branch.ts";

// `--branch` on client-level writes (GitHub #150): the change goes on its own client/<id>/<change> branch as one
// commit, the branch the person was on keeps its working tree, and gw prints (never runs) the push and PR commands.

setDefaultTimeout(30_000);

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
let root = "";
afterEach(() => root && rmSync(root, { recursive: true, force: true }));

/** git with a fixed identity and none of the developer's own config. */
const GIT_ENV = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "Test Person",
  GIT_AUTHOR_EMAIL: "test@example.com",
  GIT_COMMITTER_NAME: "Test Person",
  GIT_COMMITTER_EMAIL: "test@example.com",
};

function gw(...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], {
    env: { ...process.env, ...GIT_ENV, GW_HOME: root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", NO_COLOR: "1" },
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function git(...args: string[]): string {
  const r = Bun.spawnSync(["git", "-C", root, ...args], { env: { ...process.env, ...GIT_ENV } });
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr.toString()}`);
  return r.stdout.toString().trim();
}

/** A twin factory with client acme, committed on main. */
function factoryInGit(): string {
  root = mkdtempSync(join(tmpdir(), "gw-branch-"));
  expect(gw("init", "--runner=scripted", "--clay=twin").code).toBe(0);
  expect(gw("client", "add", "acme", "--workspace-id", "ws_demo").code).toBe(0);
  git("init", "-q", "-b", "main");
  git("add", "-A");
  git("commit", "-q", "-m", "factory: initial");
  return git("rev-parse", "HEAD");
}

const branches = () => git("branch", "--list", "client/*", "--format=%(refname:short)").split("\n").filter(Boolean);

test("gw client decide --branch commits only that change on client/acme/decide-<key>, and main is as it was", () => {
  const head = factoryInGit();
  const r = gw("client", "decide", "acme", "outreach.sequencer", "Outreach", "--branch");
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  const branch = "client/acme/decide-outreach.sequencer";
  expect(r.out).toContain(`✓ Committed on ${branch}`);
  expect(r.out).toContain(`gh pr create --base main --head ${branch} --fill`);
  expect(r.out).toContain(`git push -u origin ${branch}`);
  expect(r.out).toContain("no origin remote"); // it never pushes; with no remote it says to add one

  // main: same commit, clean tree, no decision in its working tree.
  expect(git("symbolic-ref", "--short", "HEAD")).toBe("main");
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(git("status", "--porcelain")).toBe("");
  const onMain = join(root, "clients", "acme", "decisions.md");
  expect(existsSync(onMain) ? readFileSync(onMain, "utf8") : "").not.toContain("Outreach");

  // The branch: one commit, touching only acme's decision files, holding the decision.
  expect(git("rev-list", "--count", `main..${branch}`)).toBe("1");
  const files = git("diff", "--name-only", `main...${branch}`).split("\n");
  expect(files.length).toBeGreaterThan(0);
  for (const file of files) expect(file).toMatch(/^clients\/acme\/decisions\./);
  expect(git("show", `${branch}:clients/acme/decisions.md`)).toContain("Outreach");
  expect(git("log", "-1", "--format=%s", branch)).toBe("acme: decide outreach.sequencer");

  // The same change again gets its own branch rather than failing or reusing the first.
  expect(gw("client", "decide", "acme", "outreach.sequencer", "Apollo", "--branch").code).toBe(0);
  expect(branches().sort()).toEqual([branch, `${branch}-2`]);
  expect(git("status", "--porcelain")).toBe("");
});

test("gw client standard --branch commits the standard on client/acme/standard-<key>", () => {
  factoryInGit();
  const r = gw("client", "standard", "acme", "customer.definition", "--rule", "An account with a closed-won deal", "--branch");
  expect(r.code).toBe(0);
  const branch = "client/acme/standard-customer.definition";
  expect(branches()).toEqual([branch]);
  for (const file of git("diff", "--name-only", `main...${branch}`).split("\n")) expect(file).toMatch(/^clients\/acme\/standards[.-]/);
  expect(existsSync(join(root, "clients", "acme", "standards.json"))).toBe(false); // not in main's working tree
});

test("a dirty tree is refused before anything is written: an edited file, then an untracked one", () => {
  factoryInGit();
  appendFileSync(join(root, "factory.yaml"), "# my edit\n");
  const edited = gw("client", "decide", "acme", "outreach.sequencer", "Outreach", "--branch");
  expect(edited.code).toBe(1);
  expect(edited.err).toContain("gw: --branch needs a clean working tree");
  expect(edited.err).toContain("factory.yaml");
  expect(edited.err).toContain("Nothing was changed");
  expect(edited.err).not.toContain("internal error");
  expect(branches()).toEqual([]);
  expect(existsSync(join(root, "clients", "acme", "decisions.md"))).toBe(false);

  git("checkout", "--", "factory.yaml");
  writeFileSync(join(root, "clients", "acme", "notes.txt"), "call notes\n");
  const untracked = gw("client", "decide", "acme", "outreach.sequencer", "Outreach", "--branch");
  expect(untracked.code).toBe(1);
  expect(untracked.err).toContain("1 uncommitted or untracked change (clients/acme/notes.txt)");
  expect(branches()).toEqual([]);
  expect(git("symbolic-ref", "--short", "HEAD")).toBe("main");
});

test("a factory that isn't in git is refused, and nothing is written", () => {
  root = mkdtempSync(join(tmpdir(), "gw-branch-"));
  expect(gw("init", "--runner=scripted", "--clay=twin").code).toBe(0);
  expect(gw("client", "add", "acme", "--workspace-id", "ws_demo").code).toBe(0);
  const r = gw("client", "decide", "acme", "outreach.sequencer", "Outreach", "--branch");
  expect(r.code).toBe(1);
  expect(r.err).toContain("isn't a git repo");
  expect(r.err).not.toContain("internal error");
  expect(existsSync(join(root, "clients", "acme", "decisions.md"))).toBe(false);
});

test("ignores that would let a Clay login into the commit are refused", () => {
  factoryInGit();
  writeFileSync(join(root, ".gitignore"), ".greenware/\n");
  git("commit", "-q", "-am", "drop ignores");
  const r = gw("client", "decide", "acme", "outreach.sequencer", "Outreach", "--branch");
  expect(r.code).toBe(1);
  expect(r.err).toContain("doesn't keep clients/acme/.clay/");
  expect(branches()).toEqual([]);
});

test("ignores that would commit the ledger are refused, so returning to main can't drop spend from it", () => {
  factoryInGit();
  writeFileSync(join(root, ".gitignore"), "clients/*/.clay/\n.greenware/\n");
  git("add", ".gitignore");
  git("commit", "-q", "-m", "own ignores");
  const r = gw("client", "decide", "acme", "outreach.sequencer", "Outreach", "--branch");
  expect(r.code).toBe(1);
  expect(r.err).toContain("doesn't keep clients/acme/ledger.jsonl");
  expect(r.err).toContain("Nothing was changed.");
  expect(branches()).toEqual([]);
});

test.each([
  ["clients/acme/ledger.jsonl", "clients/acme/ledger.jsonl"],
  ["clients/acme/.clay/config.json", "clients/acme/.clay/"],
])("%s that git already tracks is refused, and the command it names fixes it", (file, named) => {
  factoryInGit();
  mkdirSync(join(root, "clients", "acme", ".clay"), { recursive: true });
  const text = '{"spent":1}\n';
  writeFileSync(join(root, file), text);
  git("add", "-f", file);
  git("commit", "-q", "-m", "tracked by mistake");
  const r = gw("client", "decide", "acme", "outreach.sequencer", "Outreach", "--branch");
  expect(r.code).toBe(1);
  expect(r.err).toContain(`git already tracks ${named}`);
  expect(branches()).toEqual([]);

  const fix = r.err.match(/\(git (rm -r --cached \S+),/)?.[1] ?? "";
  git(...fix.split(" "));
  git("commit", "-q", "-m", "stop tracking");
  expect(gw("client", "decide", "acme", "outreach.sequencer", "Outreach", "--branch").code).toBe(0);
  expect(git("symbolic-ref", "--short", "HEAD")).toBe("main");
  expect(readFileSync(join(root, file), "utf8")).toStartWith(text);
});

test("--branch on a read-only form is a usage error (standards without --accept, precedent without --forget)", () => {
  factoryInGit();
  const standards = gw("client", "standards", "acme", "--branch");
  expect(standards.code).toBe(2);
  expect(standards.err).toContain("--branch");
  expect(gw("client", "precedent", "acme", "--branch").code).toBe(2);
  expect(branches()).toEqual([]);
});

test("branch names are valid refs", () => {
  expect(branchSlug("decide-outreach.sequencer")).toBe("decide-outreach.sequencer");
  expect(branchSlug("standard-a b/c..d")).toBe("standard-a-b-c.d");
  expect(branchSlug("..x.lock")).toBe("x-lock");
  expect(branchSlug("///")).toBe("change");
});

test("a command that fails on its branch leaves no branch behind and puts you back where you were", () => {
  const head = factoryInGit();
  const r = gw("client", "standard", "acme", "customer.definition", "--branch"); // no --rule: refused before writing
  expect(r.code).toBe(2);
  expect(r.err).toContain("--rule");
  expect(branches()).toEqual([]);
  expect(git("symbolic-ref", "--short", "HEAD")).toBe("main");
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(git("status", "--porcelain")).toBe("");
});

test("client subcommands without --branch don't read it (status, decisions, list keep working)", () => {
  factoryInGit();
  for (const args of [["client", "decisions", "acme"], ["client", "status", "acme"], ["client", "list"], ["client", "standards", "acme"]]) {
    const r = gw(...args);
    expect(r.err, args.join(" ")).not.toContain("internal error");
    expect(r.code, args.join(" ")).toBe(0);
  }
  expect(gw("client", "decisions", "acme", "--branch").code).toBe(2); // an unknown flag there, as before
});

test("a client sheet correction that reads the client again, made with --branch, ends with a command that works", () => {
  factoryInGit();
  expect(gw("client", "refresh", "acme").code).toBe(0);
  expect(gw("client", "decide", "acme", "fields.customer", "none").code).toBe(0);
  git("add", "-A");
  git("commit", "-q", "-m", "client facts");
  const code = JSON.parse(gw("client", "sheet", "acme", "--json").out).hash as string;
  const r = JSON.parse(gw("client", "approve", "acme", "--expect", code, "--correct", "fields.customer=Active Customer", "--branch", "--json").out.split("\n")[0]!) as { kind: string; next: string };
  expect(r.kind).toBe("reread");
  expect(git("symbolic-ref", "--short", "HEAD")).toBe("main");
  const [move, approve] = r.next.split(" && ") as [string, string];
  expect(move).toBe("git switch client/acme/approve-sheet");
  git(...move.split(" ").slice(1));
  const done = gw(...approve.split(" ").slice(1));
  expect([done.code, done.out]).toEqual([0, expect.stringContaining("Approved acme's sheet")]);
  expect(git("show", "client/acme/approve-sheet-2:clients/acme/fields.yaml")).toContain("audf_customer");
});
