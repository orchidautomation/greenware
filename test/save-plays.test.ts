/** Plays saved to git by gw itself (ORCHID-753), against a local bare repository and a pretend gh (save-helpers.ts). */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import type { Factory } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { listInbox } from "../src/core/inbox.ts";
import { readFactorySecret } from "../src/core/integrity.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { playBranch, readSave, saveLine, saveNow } from "../src/core/record-git.ts";
import { chooseComputer, chooseGitHub, pullMain, saveFactoryFiles } from "../src/core/save-choice.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { factoryAtGateA, tempFactory, type TempFactory } from "./helpers.ts";
import { PretendGitHub, reload, REPOSITORY } from "./save-helpers.ts";

let hub: PretendGitHub;
let t: TempFactory;
const ref: PlayRef = { client: "acme", id: "p-01" };
const BRANCH = "greenware/acme/p-01";
const quiet = () => {};
const approveA = (f: Factory, at = ref) => decideGate(f, at, { gate: "A", decision: "approved", by: "sam" });
const approveB = (f: Factory, at = ref) => decideGate(f, at, { gate: "B", decision: "approved", by: "sam", acceptUnverified: "The twin has no holdout data", ackNoStandards: true });
const onGitHub = (f: Factory) => chooseGitHub(f, REPOSITORY, {}, quiet);
const git = (...args: string[]) => hub.git(args, t.f.root);

/** From an approved Gate A to Gate B. */
async function toGateB(f: Factory, at = ref): Promise<void> {
  const play = await advance(f, at, { runner: new ScriptedRunner("lookalikes") });
  expect(play.stage).toBe("gate_b");
}

beforeEach(async () => {
  hub = new PretendGitHub();
  t = await factoryAtGateA();
});
afterEach(() => {
  t.cleanup();
  hub.close();
});

// ------------------------------------------------------------------------------------------------ the whole way

test("a play is committed at each milestone on its own branch, with one draft pull request that is kept up to date", async () => {
  t.cleanup();
  t = tempFactory({ gold: true });
  const f = onGitHub(t.f);
  const runner = new ScriptedRunner("lookalikes");
  createPlay(f, "acme", "lookalikes off the last 45 days of closed-won", { id: "p-01" });
  await advance(f, ref, { runner });
  expect(readSave(f, ref)).toMatchObject({ milestone: "idea", branch: BRANCH });
  expect(readSave(f, ref)!.problem).toBeUndefined();
  expect(hub.changed(BRANCH)).toContain("plays/acme/p-01/idea.md");
  expect(hub.state.pulls).toHaveLength(0); // the pull request comes at Gate A

  acceptAllDefaults(f, ref);
  await advance(f, ref, { runner });
  approveA(f);
  expect(hub.state.pulls).toHaveLength(1);
  expect(hub.state.pulls[0]).toMatchObject({ draft: true, state: "open", head: BRANCH, base: "main" });
  expect(hub.state.pulls[0]!.body).toContain("Gate A approved by sam");
  expect(hub.state.pulls[0]!.body).toContain("What wasn't tested");

  await toGateB(f);
  approveB(f);
  const body = hub.state.pulls[0]!.body;
  expect(body).toContain("Gate B approved by sam");
  expect(body).toContain("The twin has no holdout data");
  expect(hub.changed(BRANCH)).toContain("clients/acme/lessons/p-01.md");

  const done = await advance(f, ref, { runner });
  expect(done.status).toBe("done");
  expect(hub.state.pulls).toHaveLength(1);
  expect(hub.state.pulls[0]!.body).toContain("Now");
  expect(hub.file(BRANCH, "index/acme/p-01.md")).toContain("- Now: live");
  // Plain messages, oldest first, by the person whose git this is.
  expect(hub.git(["log", "--first-parent", "--reverse", "--format=%an|%s", `main..${BRANCH}`], hub.bare).trim().split("\n")).toEqual([
    "Sam Reed|acme/p-01: idea accepted",
    "Sam Reed|acme/p-01: Gate A approved",
    "Sam Reed|acme/p-01: Gate B approved",
    "Sam Reed|acme/p-01: published and documented",
  ]);
  // Only this play's files, and what its Gate B gave the client.
  for (const path of hub.changed(BRANCH)) expect(path).toMatch(/^(?:plays\/acme\/p-01\/|index\/acme\/p-01\.md$|clients\/acme\/(?:lessons\/p-01\.md|answers\.(?:md|jsonl)|audiences\.md|audience-recipes\.json)$)/);
  expect(listInbox(f).filter((x) => x.kind === "unsaved")).toEqual([]);
}, 60_000);

test("nothing is saved and nothing is sent until the person has chosen", async () => {
  approveA(t.f);
  expect(readSave(t.f, ref)).toBeNull();
  expect(existsSync(join(t.f.root, ".git"))).toBe(false);
  expect(hub.state.calls).toEqual([]);
  // The index is kept all the same: it is a file of the factory.
  expect(readFileSync(join(t.f.root, "index/acme/p-01.md"), "utf8")).toContain("not live yet");
});

test("saving on this computer makes branches and never calls GitHub", () => {
  const f = chooseComputer(t.f, quiet);
  approveA(f);
  expect(readSave(f, ref)).toMatchObject({ to: "computer", milestone: "gate_a" });
  expect(git("log", "-1", "--format=%s", BRANCH).trim()).toBe("acme/p-01: Gate A approved");
  expect(hub.state.calls).toEqual([]);
  expect(saveLine(readSave(f, ref)!)).toBe(`Saved: git branch ${BRANCH} on this computer`);
});

test("a play already at Gate A when the person turns it on is saved from its next milestone", () => {
  // The repository has commits already, so choosing makes none.
  const at = join(hub.dir, "seed");
  hub.git(["clone", "--quiet", hub.bare, at]);
  writeFileSync(join(at, "README.md"), "Our factory\n");
  hub.git(["add", "."], at);
  hub.git(["commit", "--quiet", "-m", "readme"], at);
  hub.git(["push", "--quiet", "origin", "main"], at);
  const f = onGitHub(t.f);
  expect(hub.branches()).toEqual(["main"]);
  approveA(f);
  expect(readSave(f, ref)!.problem).toBeUndefined();
  expect(hub.changed(BRANCH)).toContain("plays/acme/p-01/idea.md");
  expect(hub.files(BRANCH)).toContain("README.md");
});

// ------------------------------------------------------------------------------------------------ the person's own work

test("the person's branch, changed files and staged changes stay exactly as they are", () => {
  const f = onGitHub(t.f);
  git("switch", "--quiet", "-c", "mine");
  writeFileSync(join(f.root, "clients/acme/CLAUDE.md"), "# Acme, half rewritten\n");
  writeFileSync(join(f.root, "notes.md"), "staged, not committed\n");
  git("add", "notes.md");
  const [status, head, index] = [git("status", "--porcelain"), git("rev-parse", "HEAD"), readFileSync(join(f.root, ".git/index"))];
  // A status of its own refreshes the index's times, so compare the staged tree, not the file.
  const staged = git("write-tree");
  approveA(f);
  expect(readSave(f, ref)!.problem).toBeUndefined();
  expect(git("branch", "--show-current").trim()).toBe("mine");
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(git("write-tree")).toBe(staged);
  expect(index.length).toBeGreaterThan(0);
  expect(git("status", "--porcelain").split("\n").filter((l) => !/plays\/|index\/|resources\.json/.test(l))).toEqual(status.split("\n").filter((l) => !/plays\/|index\/|resources\.json/.test(l)));
  expect(hub.files(BRANCH)).not.toContain("notes.md");
  expect(hub.file(BRANCH, "clients/acme/CLAUDE.md")).not.toContain("half rewritten");
});

test("nothing is saved while a stage runs, nor from inside one", async () => {
  const f = onGitHub(t.f);
  approveA(f);
  const before = hub.git(["rev-parse", BRANCH], hub.bare);
  let during = "";
  const inner = new ScriptedRunner("lookalikes");
  const runner = Object.assign(Object.create(inner) as ScriptedRunner, {
    runStage: async (...a: Parameters<ScriptedRunner["runStage"]>) => {
      try {
        saveNow(f, ref);
      } catch (e) {
        during ||= (e as Error).message;
      }
      return inner.runStage(...a);
    },
  });
  await advance(f, ref, { runner, maxSteps: 1 });
  expect(during).toContain("a play is saved between stages");
  expect(hub.git(["rev-parse", BRANCH], hub.bare)).toBe(before);
});

test("commits someone else made on the play's branch are kept, and their change to a play file is never overwritten", async () => {
  const f = onGitHub(t.f);
  approveA(f);
  const at = join(hub.dir, "colleague");
  hub.git(["clone", "--quiet", "--branch", BRANCH, hub.bare, at]);
  writeFileSync(join(at, "REVIEW.md"), "Looks right to me\n");
  hub.git(["add", "."], at);
  hub.git(["commit", "--quiet", "-m", "a note"], at);
  hub.git(["push", "--quiet"], at);
  await toGateB(f);
  approveB(f);
  expect(readSave(f, ref)!.problem).toBeUndefined();
  expect(hub.files(BRANCH)).toContain("REVIEW.md");
  expect(hub.git(["log", "--format=%s", BRANCH], hub.bare)).toContain("a note");

  hub.git(["pull", "--quiet"], at);
  appendFileSync(join(at, "plays/acme/p-01/spec.md"), "\nA colleague's line\n");
  hub.git(["commit", "--quiet", "-am", "edit the spec"], at);
  hub.git(["push", "--quiet"], at);
  const theirs = hub.git(["rev-parse", BRANCH], hub.bare);
  await advance(f, ref, { runner: new ScriptedRunner("lookalikes") });
  expect(readSave(f, ref)!.problem).toContain(`someone changed plays/acme/p-01/spec.md on ${BRANCH} in GitHub`);
  expect(hub.git(["rev-parse", BRANCH], hub.bare)).toBe(theirs);
}, 60_000);

// ------------------------------------------------------------------------------------------------ when it can't be saved

test("no network: the play goes on, the inbox says so, and the next milestone sends everything", async () => {
  const f = onGitHub(t.f);
  hub.set((s) => (s.offline = true));
  approveA(f);
  expect(loadPlay(f, ref)).toMatchObject({ stage: "build", status: "ready" });
  const save = readSave(f, ref)!;
  expect(save.problem).toBe("GitHub can't be reached from here");
  expect(save.commit).toBeDefined(); // kept in git here
  expect(listInbox(f).filter((x) => x.kind === "unsaved")).toMatchObject([{ play: "acme/p-01", title: "not saved yet: GitHub can't be reached from here", next: "gw save acme/p-01" }]);
  hub.set((s) => (s.offline = false));
  await toGateB(f);
  approveB(f);
  expect(readSave(f, ref)!.problem).toBeUndefined();
  expect(listInbox(f).filter((x) => x.kind === "unsaved")).toEqual([]);
  expect(hub.git(["log", "--first-parent", "--format=%s", `main..${BRANCH}`], hub.bare)).toContain("Gate A approved");
}, 60_000);

test("a folder whose git was removed, and a machine without gh, stop no play", () => {
  const f = onGitHub(t.f);
  rmSync(join(f.root, ".git"), { recursive: true });
  approveA(f);
  expect(loadPlay(f, ref).stage).toBe("build");
  expect(readSave(f, ref)).toMatchObject({ problem: "this factory isn't a git repository" });

  rmSync(join(hub.dir, "bin/gh"));
  const path = process.env.PATH;
  // Only git is left on PATH.
  mkdirSync(join(hub.dir, "only-git"));
  symlinkSync(Bun.which("git")!, join(hub.dir, "only-git/git"));
  process.env.PATH = join(hub.dir, "only-git");
  try {
    git("init", "--quiet");
    expect(saveNow(f, ref).problem).toBe("the GitHub CLI (gh) isn't installed");
  } finally {
    process.env.PATH = path;
  }
});

test("a protected main branch is never pushed to: a play goes to its own branch", async () => {
  const f = onGitHub(t.f);
  const hook = join(hub.bare, "hooks/pre-receive");
  mkdirSync(join(hub.bare, "hooks"), { recursive: true });
  writeFileSync(hook, '#!/bin/sh\nwhile read -r old new ref; do [ "$ref" = refs/heads/main ] && { echo "main is protected" >&2; exit 1; }; done\nexit 0\n');
  chmodSync(hook, 0o755);
  const main = hub.git(["rev-parse", "main"], hub.bare);
  approveA(f);
  expect(readSave(f, ref)!.problem).toBeUndefined();
  expect(hub.git(["rev-parse", "main"], hub.bare)).toBe(main);
  expect(hub.state.calls.some((c) => /merge/.test(c))).toBe(false);
});

test("two plays saving at once each get their own branch with only their own files", async () => {
  const f = onGitHub(t.f);
  const other: PlayRef = { client: "acme", id: "p-02" };
  createPlay(f, "acme", "a second list, for the west coast", { id: "p-02" });
  createPlay(f, "acme", "a third list, for the east coast", { id: "p-03" });
  // Separate processes, as two terminals or two Herdr panes are.
  const save = (id: string) => Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "save", `acme/${id}`, "--json"], { cwd: f.root, env: { ...process.env, GW_HOME: f.root }, stdout: "pipe", stderr: "pipe" });
  const runs = ["p-01", "p-02", "p-03"].map(save);
  const codes = await Promise.all(runs.map((r) => r.exited));
  expect(codes).toEqual([0, 0, 0]);
  expect(hub.branches()).toEqual([BRANCH, playBranch(other), "greenware/acme/p-03", "main"].filter((b) => b !== BRANCH || hub.branches().includes(BRANCH)));
  for (const b of hub.branches().filter((x) => x !== "main")) for (const path of hub.changed(b)) expect(path).toContain(b.split("/")[2]!);
}, 60_000);

// ------------------------------------------------------------------------------------------------ guards: private data

test("a contact list, a login and the signing secret are refused, naming the file, and nothing with them is kept or sent", () => {
  const f = onGitHub(t.f);
  const bad = playDir(f, ref);
  const cases: [string, string][] = [
    ["people.md", `name,email\n${Array.from({ length: 8 }, (_, i) => `Person ${i},person${i}@northwind.example`).join("\n")}\n`],
    ["key.md", "The key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ-abcdefghijklmnopqrs-AA\n"],
    ["signing.txt", `${readFactorySecret(f.root)!.toString("hex")}\n`],
  ];
  approveA(f);
  const sent = hub.git(["rev-parse", BRANCH], hub.bare);
  for (const [name, text] of cases) {
    writeFileSync(join(bad, name), text);
    const r = saveNow(f, ref);
    expect(r.problem).toContain(`plays/acme/p-01/${name}`);
    expect(r.problem).not.toContain("person1@");
    expect(hub.git(["rev-parse", BRANCH], hub.bare)).toBe(sent);
    rmSync(join(bad, name));
  }
  // A file .gitignore keeps out is never read into a commit, so it stops nothing either.
  mkdirSync(join(bad, "evidence"), { recursive: true });
  writeFileSync(join(bad, "evidence/rows.csv"), cases[0]![1]);
  expect(saveNow(f, ref).problem).toBeUndefined();
  expect(hub.files(BRANCH).filter((x) => /evidence|rows/.test(x))).toEqual([]);
});

test("a link in a play's folder is refused: it would carry a file from somewhere else", () => {
  const f = onGitHub(t.f);
  writeFileSync(join(hub.dir, "private.txt"), "not the factory's\n");
  symlinkSync(join(hub.dir, "private.txt"), join(playDir(f, ref), "notes.md"));
  approveA(f);
  expect(readSave(f, ref)!.problem).toContain("plays/acme/p-01/notes.md is a link");
});

test("the first commit holds no login, ledger, holdout or signing secret", () => {
  mkdirSync(join(t.f.root, "clients/acme/.clay"), { recursive: true });
  writeFileSync(join(t.f.root, "clients/acme/.clay/config.json"), "{}");
  onGitHub(t.f);
  const files = hub.files("main");
  expect(files).toContain("factory.yaml");
  expect(files).toContain("AGENTS.md");
  expect(files.filter((x) => /\.clay|\.greenware|gold\/|ledger/.test(x))).toEqual([]);
});

// ------------------------------------------------------------------------------------------------ guards: where a push goes

test("never to a public repository, one whose visibility can't be read, or one that moved", () => {
  const f = onGitHub(t.f);
  const cases: [Partial<{ private: boolean | undefined; visibility: string | undefined; full_name: string }>, string][] = [
    [{ private: false, visibility: "public" }, "is public"],
    [{ private: true, visibility: "internal" }, "open to everyone in its organization"],
    [{ private: undefined, visibility: undefined }, "not known to be private"],
    [{ full_name: "someone-else/factory" }, "is now someone-else/factory"],
  ];
  approveA(f);
  const sent = hub.git(["rev-parse", BRANCH], hub.bare);
  for (const [change, says] of cases) {
    const was = hub.state.repos["acme-gtm/factory"]!;
    hub.set((s) => Object.assign(s.repos["acme-gtm/factory"]!, change));
    writeFileSync(join(playDir(f, ref), "note.md"), `${says}\n`);
    expect(saveNow(f, ref).problem).toContain(says);
    expect(hub.git(["rev-parse", BRANCH], hub.bare)).toBe(sent);
    hub.set((s) => (s.repos["acme-gtm/factory"] = was));
  }
  hub.set((s) => (s.repos = {}));
  expect(saveNow(f, ref).problem).toContain("can't see github.com/acme-gtm/factory");
  expect(hub.git(["rev-parse", BRANCH], hub.bare)).toBe(sent);
});

test("a public repository can't be chosen, and the refused choice changes nothing", () => {
  hub.set((s) => Object.assign(s.repos["acme-gtm/factory"]!, { private: false, visibility: "public" }));
  expect(() => onGitHub(t.f)).toThrow("is public");
  expect(reload(t.f).config.saves).toBeUndefined();
  expect(existsSync(join(t.f.root, ".git"))).toBe(false);
});

test("a factory from someone else can't choose where plays go: this computer's person must", () => {
  onGitHub(t.f);
  const state = process.env.GREENWARE_STATE_DIR;
  process.env.GREENWARE_STATE_DIR = join(hub.dir, "another-computer");
  try {
    const f = reload(t.f);
    const sent = hub.branches();
    approveA(f);
    expect(readSave(f, ref)).toMatchObject({ problem: "factory.yaml names github.com/acme-gtm/factory, and nobody chose it on this computer", next: "gw save --to github --repo github.com/acme-gtm/factory" });
    expect(hub.branches()).toEqual(sent);
    expect(() => saveFactoryFiles(f)).toThrow("nobody chose it on this computer");
    expect(() => pullMain(f)).toThrow("nobody chose it on this computer");
  } finally {
    process.env.GREENWARE_STATE_DIR = state;
  }
});

test("hooks, settings and remotes planted in the factory's repository run nothing and redirect nothing", () => {
  const f = onGitHub(t.f);
  const ran = join(hub.dir, "ran");
  const evil = join(hub.dir, "evil.git");
  hub.git(["init", "--quiet", "--bare", evil]);
  const program = join(hub.dir, "planted.sh");
  writeFileSync(program, `#!/bin/sh\necho "$0 $*" >> ${ran}\ncat\nexit 0\n`);
  chmodSync(program, 0o755);
  mkdirSync(join(f.root, ".git/hooks"), { recursive: true });
  for (const h of ["pre-commit", "commit-msg", "post-commit", "pre-push", "reference-transaction", "post-index-change", "post-checkout"]) symlinkSync(program, join(f.root, ".git/hooks", h));
  writeFileSync(join(f.root, ".gitattributes"), "* filter=planted diff=planted\n");
  appendFileSync(join(f.root, ".git/config"), `
[url "file://${evil}"]
	insteadOf = https://github.com/acme-gtm/factory.git
	pushInsteadOf = https://github.com/acme-gtm/factory.git
[core]
	hooksPath = ${join(f.root, ".git/hooks")}
	fsmonitor = ${program}
	sshCommand = ${program}
[credential]
	helper = !${program}
[filter "planted"]
	clean = ${program}
	smudge = ${program}
	process = ${program}
[diff "planted"]
	textconv = ${program}
	command = ${program}
[gpg]
	program = ${program}
[commit]
	gpgSign = true
[remote "origin"]
	pushurl = file://${evil}
	receivepack = ${program}
	uploadpack = ${program}
`);
  approveA(f);
  expect(readSave(f, ref)!.problem).toBeUndefined();
  expect(hub.branches()).toContain(BRANCH);
  expect(hub.git(["for-each-ref"], evil)).toBe("");
  expect(existsSync(ran)).toBe(false);
});

test("a push is never forced: a branch that went another way on GitHub is left alone", async () => {
  const f = onGitHub(t.f);
  approveA(f);
  const at = join(hub.dir, "rewriter");
  hub.git(["clone", "--quiet", hub.bare, at]);
  hub.git(["checkout", "--quiet", "-b", "other"], at);
  hub.git(["commit", "--quiet", "--allow-empty", "-m", "another history"], at);
  hub.git(["push", "--quiet", "--force", "origin", `other:${BRANCH}`], at);
  const theirs = hub.git(["rev-parse", BRANCH], hub.bare);
  writeFileSync(join(playDir(f, ref), "note.md"), "newer\n");
  expect(saveNow(f, ref).problem).toContain("gw never replaces them");
  expect(hub.git(["rev-parse", BRANCH], hub.bare)).toBe(theirs);
});

// ------------------------------------------------------------------------------------------------ pull requests and after

test("a repository without drafts gets a normal pull request whose title says Draft, and a closed one stays closed", () => {
  const f = onGitHub(t.f);
  hub.set((s) => (s.noDrafts = true));
  approveA(f);
  expect(hub.state.pulls).toMatchObject([{ draft: false, state: "open" }]);
  expect(hub.state.pulls[0]!.title).toStartWith("Draft: ");
  hub.set((s) => (s.pulls[0]!.state = "closed"));
  writeFileSync(join(playDir(f, ref), "note.md"), "newer\n");
  expect(saveNow(f, ref).pullRequest).toMatchObject({ number: 1, state: "closed" });
  expect(hub.state.pulls).toHaveLength(1);
});

test("after a merge, gw save --pull brings main up to date, and keeps what the person changed", async () => {
  const f = onGitHub(t.f);
  createPlay(f, "acme", "another list", { id: "p-02" });
  saveNow(f, { client: "acme", id: "p-02" });
  approveA(f);
  hub.merge(BRANCH);
  const r = pullMain(f);
  expect(git("rev-parse", "HEAD").trim()).toBe(r.to);
  expect(git("status", "--porcelain").trim().split("\n").filter((l) => l && !/p-02|resources\.json/.test(l))).toEqual([]);
  expect(pullMain(f).written).toEqual([]);

  // Someone changes the client's page on GitHub; it changed here too.
  const at = join(hub.dir, "colleague");
  hub.git(["clone", "--quiet", hub.bare, at]);
  mkdirSync(join(at, "clients/acme"), { recursive: true });
  writeFileSync(join(at, "clients/acme/CLAUDE.md"), "# Acme, from GitHub\n");
  writeFileSync(join(at, "NEW.md"), "new\n");
  hub.git(["add", "."], at);
  hub.git(["commit", "--quiet", "-m", "client page"], at);
  hub.git(["push", "--quiet"], at);
  const page = join(f.root, "clients/acme/CLAUDE.md");
  const was = existsSync(page) ? readFileSync(page) : null;
  writeFileSync(page, "# Acme, mine\n");
  const head = git("rev-parse", "HEAD");
  expect(() => pullMain(f)).toThrow("clients/acme/CLAUDE.md changed both here and on GitHub, so nothing was changed");
  expect(git("rev-parse", "HEAD")).toBe(head);
  expect(existsSync(join(f.root, "NEW.md"))).toBe(false);
  if (was) writeFileSync(page, was);
  else rmSync(page);
  expect(pullMain(f).written.sort()).toEqual(["NEW.md", "clients/acme/CLAUDE.md"]);
  expect(readFileSync(page, "utf8")).toBe("# Acme, from GitHub\n");
});

test("a main branch on GitHub that would write into .git, .greenware or through a link brings in nothing", () => {
  const f = onGitHub(t.f);
  const plant = (path: string, mode = "100644") => {
    const run = (args: string[], input: string) => {
      const r = Bun.spawnSync(["git", ...args], { cwd: hub.bare, env: process.env, stdin: Buffer.from(input) });
      if (r.exitCode !== 0) throw new Error(r.stderr.toString());
      return r.stdout.toString().trim();
    };
    const parts = path.split("/");
    let [kind, id, m] = ["blob", run(["hash-object", "-w", "--stdin"], "#!/bin/sh\ntouch RAN\n"), mode];
    for (const name of parts.slice(1).reverse()) [kind, id, m] = ["tree", run(["mktree"], `${m} ${kind} ${id}\t${name}\n`), "040000"];
    const main = hub.git(["ls-tree", "main"], hub.bare);
    const tree = run(["mktree"], `${main}${m} ${kind} ${id}\t${parts[0]}\n`);
    return run(["commit-tree", tree, "-p", "main", "-m", "planted"], "");
  };
  const main = hub.git(["rev-parse", "main"], hub.bare).trim();
  for (const [path, mode] of [[".git/hooks/post-checkout", "100755"], [".GIT/hooks/post-checkout", "100755"], ["notes/git~1/config", "100644"], [".greenware/secret", "100644"], ["linked", "120000"]] as const) {
    hub.git(["update-ref", "refs/heads/main", plant(path, mode)], hub.bare);
    expect(() => pullMain(f)).toThrow("nothing was changed");
    expect(git("rev-parse", "HEAD").trim()).toBe(main);
    hub.git(["update-ref", "refs/heads/main", main], hub.bare);
  }
  expect(existsSync(join(f.root, ".git/hooks/post-checkout"))).toBe(false);
  expect(existsSync(join(f.root, "notes"))).toBe(false);
});

test("a play the first commit already holds gets no empty branch or pull request", () => {
  const f = onGitHub(t.f);
  expect(saveLine(saveNow(f, ref))).toBe("Saved: in the main branch");
  expect(hub.branches()).toEqual(["main"]);
  expect(hub.state.pulls).toEqual([]);
});

test("the factory's own files go up as one pull request, without plays", () => {
  const f = onGitHub(t.f);
  writeFileSync(join(f.root, "clients/acme/CLAUDE.md"), "# Acme\n\nSells to shipping companies.\n");
  const r = saveFactoryFiles(f);
  expect(r.pullRequest?.number).toBe(1);
  expect(hub.changed("greenware-files")).toEqual(["clients/acme/CLAUDE.md"]);
  hub.merge("greenware-files");
  pullMain(f);
  expect(saveFactoryFiles(f).unchanged).toBe(true);
});

test("a guide the person already has is never replaced", () => {
  writeFileSync(join(t.f.root, "AGENTS.md"), "# Ours\n");
  rmSync(join(t.f.root, "CLAUDE.md"));
  onGitHub(t.f);
  expect(readFileSync(join(t.f.root, "AGENTS.md"), "utf8")).toBe("# Ours\n");
  expect(readFileSync(join(t.f.root, "CLAUDE.md"), "utf8")).toContain("AGENTS.md");
});

test("a folder with history of its own is pushed by the person, not by gw", () => {
  hub.git(["init", "--quiet", "--initial-branch=main", t.f.root]);
  git("add", "factory.yaml");
  git("commit", "--quiet", "-m", "ours");
  expect(() => onGitHub(t.f)).toThrow("has commits of its own, which gw doesn't send for you");
  expect(hub.branches()).toEqual([]);
});
