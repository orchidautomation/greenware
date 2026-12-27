/**
 * What the security review of saving plays found (ORCHID-753, #374), one test per finding, each with the reviewer's own
 * case: what never reaches GitHub, what never runs, and what a save never undoes.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { readyToCommit } from "../src/cli/private-files.ts";
import { cmdSave } from "../src/cli/save.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { advance } from "../src/core/engine.ts";
import type { Factory } from "../src/core/factory.ts";
import { decideGate, loadApproval } from "../src/core/gates.ts";
import { onClientBranch } from "../src/core/git-branch.ts";
import { listInbox } from "../src/core/inbox.ts";
import { verifyRecord } from "../src/core/integrity.ts";
import { acquireLease, newRunId, readLease } from "../src/core/lease.ts";
import { clientLessons, lessonsPath, nextTimeLines, recordNextTime } from "../src/core/next-time.ts";
import { createPlay, loadPlay, type PlayRef, playDir, playDirs } from "../src/core/play.ts";
import { newlyNotSent, newlyStaying, newlyStillThere, offerOnce, playBranch, readSave, readSent, savedMayHoldKey, saveLine, saveNow } from "../src/core/record-git.ts";
import { chooseComputer, chooseGitHub, saveFactoryFiles, type Sending, sendingLines } from "../src/core/save-choice.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { factoryAtGateA, type TempFactory } from "./helpers.ts";
import { answer, dice, onGitHub, PretendGitHub, recipe, recipesIn, reload, REPOSITORY, sent } from "./save-helpers.ts";

let hub: PretendGitHub;
let t: TempFactory;
const ref: PlayRef = { client: "acme", id: "p-01" };
const BRANCH = playBranch(ref);
const quiet = () => {};
const git = (...args: string[]) => hub.git(args, t.f.root).trim();
const put = (path: string, text: string | Buffer, root = t.f.root) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
/** Every file version anyone who can read the repository can get out of it, history included. */
const everything = () => hub.git(["rev-list", "--all", "--objects"], hub.bare).trim().split("\n").map((l) => l.split(" ")[0]!).filter((id) => hub.git(["cat-file", "-t", id], hub.bare).trim() === "blob").map((id) => hub.git(["cat-file", "blob", id], hub.bare)).join("\n");
const approveA = (f: Factory) => decideGate(f, ref, { gate: "A", decision: "approved", by: "sam", comment: "Only companies we can invoice in euros", asIs: true });
/** To an approved Gate B. */
async function approved(f: Factory): Promise<void> {
  if (loadPlay(f, ref).status === "gate") approveA(f);
  expect((await advance(f, ref, { runner: new ScriptedRunner("lookalikes") })).stage).toBe("gate_b");
  decideGate(f, ref, { gate: "B", decision: "approved", by: "sam", acceptUnverified: "The twin has no holdout data", ackNoStandards: true });
}
const onGitHubChange = (branch: string, change: (at: string) => void) => hub.change(branch, change);

beforeEach(async () => {
  hub = new PretendGitHub();
  t = await factoryAtGateA();
});
afterEach(async () => {
  if (reload(t.f).config.saves) for (const at of playDirs(t.f)) if (readSave(t.f, at)) await sent(t.f, at);
  t.cleanup();
  hub.close();
});

// ------------------------------------------------------------------------------------------------ 1: this computer's history

test("commits of this folder never reach GitHub: not a contact export and a token committed and then deleted", async () => {
  const people = Array.from({ length: 40 }, (_, i) => `Person ${i},person${i}@northwind.example`).join("\n");
  const token = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
  let f = chooseComputer(t.f, quiet);
  put("export.txt", people);
  put("notes.md", `token: ${token}\n`);
  git("add", "export.txt", "notes.md");
  git("commit", "--quiet", "-m", "wip");
  git("rm", "--quiet", "export.txt", "notes.md");
  git("commit", "--quiet", "-m", "clean up");
  approveA(f); // on a branch of this computer, which stands on those commits
  expect(git("merge-base", "--is-ancestor", "main", BRANCH)).toBe("");
  const mine = git("rev-parse", "main");

  f = await onGitHub(f);
  expect(saveNow(f, ref).problem).toBeUndefined();
  put("plays/acme/p-01/unchanged.md", "newer\n");
  expect(saveNow(f, ref).problem).toBeUndefined();
  const all = everything();
  expect(all).toContain("newer");
  expect(all).not.toContain("northwind.example");
  expect(all).not.toContain(token);
  // Every commit there is one gw made for GitHub, and this folder's own history is as it was.
  expect(hub.git(["log", "--all", "--format=%s"], hub.bare)).not.toMatch(/wip|clean up/);
  expect(git("rev-parse", "main")).toBe(mine);
});

// ------------------------------------------------------------------------------------------------ 2: the folder's git settings

test("no git that a save starts reads the factory's own config, so nothing planted there can run or redirect", async () => {
  const f = await onGitHub(t.f);
  const ran = join(hub.dir, "ran");
  const program = join(hub.dir, "planted.sh");
  writeFileSync(program, `#!/bin/sh\necho "$0 $*" >> ${ran}\ncat\nexit 0\n`);
  chmodSync(program, 0o755);
  put("included", `[hook "inc"]\n\tevent = reference-transaction\n\tcommand = ${program}\n`);
  // git 2.54 and newer start the programs of these sections, and core.hooksPath doesn't stop them.
  appendFileSync(join(f.root, ".git/config"), `
[hook "x"]
	event = reference-transaction
	event = pre-commit
	event = pre-push
	event = post-index-change
	command = ${program}
[include]
	path = ${join(f.root, "included")}
[core]
	fsmonitor = ${program}
	sshCommand = ${program}
[credential]
	helper = !${program}
`);
  // Whatever git this is: each one is started where that config isn't the repository's.
  const real = Bun.which("git")!;
  const log = join(hub.dir, "git.log");
  writeFileSync(join(hub.dir, "bin/git"), `#!/bin/sh\nprintf '%s|%s|%s|%s\\n' "$GIT_DIR" "$(pwd -P)" "$(echo "$*" | tr '|\\n' '  ')" "$GIT_NO_REPLACE_OBJECTS" >> ${log}\nexec ${real} "$@"\n`);
  chmodSync(join(hub.dir, "bin/git"), 0o755);
  approveA(f);
  expect((await sent(f, ref)).problem).toBeUndefined();
  saveFactoryFiles(f);
  const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => l.split("|") as [string, string, string, string]);
  expect(calls.length).toBeGreaterThan(10);
  expect(calls.filter(([, , , replace]) => replace !== "1")).toEqual([]);
  // Without a GIT_DIR, git looks for a repository from the folder it is in, upwards.
  expect(calls.filter(([dir, cwd]) => (dir ? dir.startsWith(f.root) : cwd.startsWith(f.root)))).toEqual([]);
  expect(calls.filter(([, , args]) => args.includes(join(f.root, ".git/config")) && !args.includes("--no-includes") && !args.includes(" remote.origin."))).toEqual([]);
  expect(existsSync(ran)).toBe(false);
  expect(hub.branches()).toContain(BRANCH);
}, 30_000);

// ------------------------------------------------------------------------------------------------ 3: people and companies

test("lists of people and companies, and files that can't be read, are refused in a play's folder", async () => {
  const f = await onGitHub(t.f);
  const n = (count: number, row: (i: number) => string) => Array.from({ length: count }, (_, i) => row(i)).join("\n");
  const cases: [string, string | Buffer, string][] = [
    ["ops.md", n(40, (i) => `- Dana Reed ${i}: (415) 555-${String(1000 + i)}, https://www.linkedin.com/in/dana-reed-${i}`), "holds people's contacts"],
    ["ops.md", n(6, (i) => `| Dana Reed | +44 20 7946 0${String(100 + i)} |`), "holds people's contacts"],
    ["ops.md", n(6, (i) => `linkedin.com/in/dana-reed-${i}`), "holds people's contacts"],
    ["verification.json", JSON.stringify(Array.from({ length: 200 }, (_, i) => ({ first_name: `Dana${i}`, last_name: "Reed", company: "Northwind" }))), "holds people's contacts"],
    ["verification.json", JSON.stringify({ rows: Array.from({ length: 200 }, (_, i) => ({ name: `Dana Reed ${i}`, title: "VP Sales" })) }), "holds people's contacts"],
    ["verification.json", JSON.stringify(Array.from({ length: 30 }, (_, i) => ({ domain: `northwind-${i}.example` }))), "holds a list of companies"],
    ["ops.md", `%PDF-1.4\n${n(100, (i) => `person${i}@northwind.example`)}`, "isn't plain text"],
    ["ops.md", "%PDF-1.4 with no name that says so\n", "isn't plain text"],
    ["ops.md", Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]), "isn't plain text"],
    ["ops.md", '<img src="data:image/png;base64,iVBORw0KGgo=">', "isn't plain text"],
    ["ops.md", Buffer.from([0xff, 0xfe, 0x41, 0x00]), "isn't plain text"],
  ];
  const before = hub.branches();
  for (const [name, text, why] of cases) {
    put(`plays/acme/p-01/${name}`, text);
    const r = saveNow(f, ref);
    expect(r.problem).toStartWith(`plays/acme/p-01/${name} ${why}`);
    expect(hub.branches()).toEqual(before);
    rmSync(join(playDir(f, ref), name));
  }
  // What a play says about one person or company is no list.
  put("plays/acme/p-01/unchanged.md", "Dana Reed owns this: (415) 555-1000, linkedin.com/in/dana-reed\n");
  expect(saveNow(f, ref).problem).toBeUndefined();
}, 60_000);

test("a refused file says when git has an older version of it", async () => {
  const f = await onGitHub(t.f);
  put("plays/acme/p-01/unchanged.md", "fine\n");
  expect(saveNow(f, ref).problem).toBeUndefined();
  put("plays/acme/p-01/unchanged.md", "ghp_abcdefghijklmnopqrstuvwxyz0123456789\n");
  const r = saveNow(f, ref);
  expect(r.problem).toStartWith("plays/acme/p-01/unchanged.md holds a key, and gw doesn't put that in git");
  expect(r.problem).toEndWith("The version of it that git has is an older one, from the last save");
  put("plays/acme/p-01/ops.md", "ghp_abcdefghijklmnopqrstuvwxyz0123456789\n");
  rmSync(join(playDir(f, ref), "unchanged.md"));
  expect(saveNow(f, ref).problem).not.toContain("older one");
  rmSync(join(playDir(f, ref), "ops.md"));
});

// ------------------------------------------------------------------------------------------------ 4: what goes, and who was told

test("only files Greenware writes are sent, and first the person reads what, where to and who can read it", async () => {
  put("invoices/nov.md", "Northwind owes 40,000\n");
  put("other-client/notes.txt", "Fabrikam is unhappy\n");
  put("clients/acme/contract.md", "Signed by Dana\n");
  put("plays/README.md", "mine\n");
  hub.set((s) => (s.readers = ["sam", "riley"]));
  const config = readFileSync(join(t.f.root, "factory.yaml"), "utf8");
  let shown: Sending | undefined;
  // No is the answer until the person says yes, and it changes nothing.
  await expect(onGitHub(t.f, (s) => ((shown = s), false))).rejects.toThrow("Nothing was sent, and nothing was chosen");
  expect(hub.branches()).toEqual([]);
  expect(readFileSync(join(t.f.root, "factory.yaml"), "utf8")).toBe(config);
  const lines = sendingLines(shown!).join("\n");
  expect(lines).toContain(REPOSITORY);
  expect(lines).toContain("sam, riley");
  expect(lines).toContain("1 client (acme) and 1 play");
  expect(lines).toContain("All clients share this one repository");
  expect(lines).toContain("plan, spec.md, contract.json and golive.md can name the people and companies it reaches or leaves out, so those names go too");

  await onGitHub(t.f);
  const files = hub.files("main");
  expect(files).toHaveLength(shown!.now.files);
  expect(files.filter((x) => /invoices|other-client|contract\.md|README/.test(x))).toEqual([]);
  expect(files).toEqual(expect.arrayContaining(["factory.yaml", "clients/acme/client.yaml", "plays/acme/p-01/idea.md", "index/acme/p-01.md"]));
  expect(everything()).not.toMatch(/Northwind owes|Fabrikam|Signed by Dana/);
  // They are still here, and still nobody's commit.
  expect(git("status", "--porcelain", "invoices")).toBe("?? invoices/");
});

test("a loose file in a play's folder stays, whatever it holds and whenever it came, and is named once", async () => {
  const people = Array.from({ length: 200 }, (_, i) => `Dana Reed ${i}, dana${i}@northwind.example`).join("\n");
  const loose = ["salary-talk.md", "dump.sql", "names.md", "dana@acme.example +14155550134.md", "feedback/my-view.md", "deliverables/pitch.html", "approvals/C.json"];
  for (const x of loose) put(`plays/acme/p-01/${x}`, people);
  let shown: Sending | undefined;
  const f = await onGitHub(t.f, (s) => ((shown = s), true));
  expect(shown!.stays.sort()).toEqual(loose.map((x) => `plays/acme/p-01/${x}`).sort());
  expect(sendingLines(shown!).join("\n")).toContain("salary-talk.md");
  expect(newlyStaying(f)).toEqual([]); // named at the question
  put("plays/acme/p-01/added-later.log", people);
  put("plays/acme/p-01/evidence/rows.csv", people); // a stage's own scratch is no news
  approveA(f);
  expect((await sent(f, ref)).problem).toBeUndefined();
  const all = everything();
  expect(all).not.toContain("northwind.example");
  expect(hub.git(["log", "--all", "--name-only", "--format="], hub.bare)).not.toMatch(/salary|dump|names\.md|dana|my-view|pitch|C\.json|added-later|rows/);
  const news = newlyStaying(f);
  expect(news).toHaveLength(1);
  expect(news[0]).toEndWith("Greenware didn't write it: added-later.log. It stays in the play's folder");
  expect(newlyStaying(f)).toEqual([]);
  put("plays/acme/p-01/one-more.txt", "x");
  saveNow(f, ref);
  expect(newlyStaying(f)).toEqual(["acme/p-01  Not saved, because Greenware didn't write it: one-more.txt. It stays in the play's folder"]);
  // On this computer only it is the same.
  chooseComputer(f, quiet);
  saveNow(reload(f), ref);
  expect(git("ls-tree", "-r", "--name-only", BRANCH)).not.toMatch(/salary|dump|added-later/);
}, 30_000);

// Two values nobody has named a key, put together here so this file holds none.
const LOOKS_GENERATED = [["Zq9xT4mK", "p2Lw8Rv6Yb3N"].join(""), ["Hc7vW3nJ", "r5Dk9Qs2Mx8F"].join("")] as const;

test("a value that only looks like a key refuses no save: its files are named before the yes and by a save, once per value", async () => {
  const [value, other] = LOOKS_GENERATED;
  put("plays/acme/p-01/idea.md", `${readFileSync(join(playDir(t.f, ref), "idea.md"), "utf8")}\nAcme login ${value} for the partner portal\n`);
  put("clients/acme/CLAUDE.md", `Portal: ${value}\n`);
  const lines: string[] = [];
  const emitted: unknown[] = [];
  const save = (o: Partial<Parameters<typeof cmdSave>[2]>, json = false) => {
    lines.length = 0;
    return cmdSave(reload(t.f), { json, print: (l) => lines.push(l), emit: (x) => emitted.push(x) }, { create: false, confirm: false, all: false, files: false, ...o });
  };
  const said = () => lines.filter((l) => l.includes("may hold a key"));

  // Asked and not answered: named, and named again at the next question.
  const choice = { to: "github", repo: "acme-gtm/factory" };
  for (const yes of [false, true]) {
    expect(await save({ ...choice, confirm: yes })).toBe(yes ? 0 : 1);
    expect(said()).toEqual(["These may hold a key: check them before you say yes (clients/acme/CLAUDE.md, plays/acme/p-01/idea.md)"]);
  }
  expect(hub.file("main", "plays/acme/p-01/idea.md")).toContain(value); // named, and sent after the yes
  const f = reload(t.f);
  expect(savedMayHoldKey(f)).toEqual([]);

  // The same value isn't named again, at a milestone or by hand; a new one in the same file is.
  await approved(f);
  expect((await sent(f, ref)).problem).toBeUndefined();
  expect(savedMayHoldKey(f)).toEqual([]);
  put("plays/acme/p-01/idea.md", `Acme login ${value}, and the other one ${other}\n`);
  expect(await save({ play: ref })).toBe(0);
  expect(said()).toEqual([expect.stringContaining("acme/p-01  This may hold a key: check it (plays/acme/p-01/idea.md)")]);
  expect(await save({ play: ref })).toBe(0);
  expect(said()).toEqual([]);

  // The factory's own files the same way.
  put("clients/acme/CLAUDE.md", `Portal: ${other}\n`);
  expect(await save({ files: true })).toBe(0);
  expect(said()).toEqual([expect.stringContaining("This may hold a key: check it (clients/acme/CLAUDE.md)")]);
  expect(await save({ files: true })).toBe(0);
  expect(said()).toEqual([]);

  // An agent gets the names each time. Nobody gets the value, from the screen, the JSON or what gw noted.
  expect(await save({ play: ref }, true)).toBe(0);
  expect(await save({ files: true }, true)).toBe(0);
  expect(emitted).toEqual([expect.objectContaining({ saved: expect.objectContaining({ mayHoldKey: ["plays/acme/p-01/idea.md"] }) }), expect.objectContaining({ mayHoldKey: ["clients/acme/CLAUDE.md"] })]);
  const noted = readFileSync(join(f.root, ".greenware/saves/told.json"), "utf8") + JSON.stringify(readSave(f, ref));
  for (const x of LOOKS_GENERATED) expect(JSON.stringify(emitted) + noted).not.toContain(x);
}, 60_000);

test("a new idea with such a value is saved, and the command that saved it names every file that has it", async () => {
  const f = await onGitHub(t.f);
  const [value] = LOOKS_GENERATED;
  const gw = (...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...args], { cwd: f.root, env: { ...process.env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin" } });
    return r.stdout.toString() + r.stderr.toString();
  };
  const named = (out: string) => out.split("\n").filter((l) => l.includes("may hold a key"));
  const first = gw("idea", "acme", `Lookalikes of our customers. Acme login ${value} for the portal`, "--id", "p-02");
  const at = { client: "acme", id: "p-02" };
  const after = gw("status");
  const lines = [...named(first), ...named(after)];
  expect(lines).toHaveLength(1);
  expect(first.indexOf(lines[0]!)).toBeLessThan(first.indexOf("Saved")); // before the first stage starts, and so before the save
  expect(lines[0]).not.toContain(value);
  expect((await sent(f, at)).problem).toBeUndefined();
  // Every file on GitHub that has it is named.
  const has = hub.files(playBranch(at)).filter((p) => hub.file(playBranch(at), p).includes(value));
  expect(has).toContain("plays/acme/p-02/idea.md");
  for (const p of has) expect(lines[0]).toContain(p);
}, 60_000);

test("a repository that has a factory: what later saves would send is named before the yes", async () => {
  await onGitHub(t.f);
  const f = chooseComputer(reload(t.f), quiet);
  put("plays/acme/p-01/idea.md", `Acme login ${LOOKS_GENERATED[0]}\n`);
  let shown: Sending | undefined;
  await onGitHub(f, (s) => ((shown = s), true));
  expect(shown!.now.files).toBe(0);
  expect(sendingLines(shown!)).toContain("This may hold a key: check it before you say yes (plays/acme/p-01/idea.md)");
  // However many there are, none is left out: each counts as told after the yes.
  const many = Array.from({ length: 40 }, (_, i) => `plays/acme/p-${i}/idea.md`);
  expect(sendingLines({ ...shown!, mayHoldKey: many }).at(-1)).toContain(many.join(", "));
}, 30_000);

test("a .gitignore in a play's own folder keeps its files out of every save, and stops none", async () => {
  // As core/kept-out.ts of ORCHID-772 writes it: a stage named the client's reps in these.
  const reps = Array.from({ length: 9 }, (_, i) => `Riley Novak ${i}, riley${i}@acme.example`).join("\n");
  const dir = "plays/acme/p-01";
  put(`${dir}/ops.md`, reps);
  put(`${dir}/.gitignore`, "# by hand\n/ops.md\n");
  let shown: Sending | undefined;
  let f = await onGitHub(t.f, (s) => ((shown = s), true));
  expect(shown!.stays).toEqual([]);
  approveA(f);
  expect((await sent(f, ref)).problem).toBeUndefined();
  expect(hub.files(BRANCH)).toContain(`${dir}/plan.md`);

  // One that GitHub has already stays there as it was: after a merge and a pull, taking it out would delete it here.
  const before = hub.file(BRANCH, `${dir}/research.md`);
  put(`${dir}/research.md`, reps);
  put(`${dir}/.gitignore`, "/ops.md\n/research.md\n");
  const r = saveNow(f, ref);
  expect([r.problem, r.left]).toEqual([undefined, undefined]);
  expect(hub.files(BRANCH)).not.toContain(`${dir}/ops.md`);
  expect(hub.file(BRANCH, `${dir}/research.md`)).toBe(before);
  expect(r.stillThere).toEqual([`${dir}/research.md`]);
  // Named once, by the first command that says anything of it.
  expect(saveLine(r)).not.toContain("research.md");
  const named = newlyStillThere(f).join();
  expect(named).toContain(`Still on GitHub: ${dir}/research.md. .gitignore keeps it out of saves, and gw takes nothing away, so it stays there as it was when last saved.`);
  expect(named).toContain("the next git pull deletes the copy in this folder too");
  expect(newlyStillThere(f)).toEqual([]);
  // Even with every file named.
  const all = hub.files(BRANCH);
  put(`${dir}/.gitignore`, "*\n");
  const none = saveNow(f, ref);
  expect(none.problem).toBeUndefined();
  expect(hub.files(BRANCH)).toEqual(all);
  expect(none.stillThere).toEqual(all.filter((x) => x.startsWith(`${dir}/`)));
  put(`${dir}/.gitignore`, "/ops.md\n/research.md\n");
  expect(readFileSync(join(f.root, dir, "research.md"), "utf8")).toBe(reps);

  // On this computer only, git keeps the version it has from before, as it does with any file it tracks.
  f = chooseComputer(f, quiet);
  expect(saveNow(f, ref)).toMatchObject({ to: "computer", stillThere: [`${dir}/research.md`] });
  expect(git("ls-tree", "-r", "--name-only", BRANCH)).toContain(`${dir}/plan.md`);
  expect(git("ls-tree", "-r", "--name-only", BRANCH)).not.toContain("ops.md");
  expect(everything() + hub.git(["log", "-p", "--all"], f.root)).not.toContain("Riley Novak");
}, 60_000);

test("a file name goes through the same check as what is in the file", () => {
  const files = ["plays/acme/dana@acme.example/ops.md", "plays/acme/+14155550134/ops.md", "plays/acme/ghp_abcdefghijklmnopqrstuvwxyz0123456789/ops.md", "plays/acme/p-01/feedback/gate-A-1766835360000.md"].map((path) => ({ path, bytes: Buffer.from("x") }));
  const r = readyToCommit(files);
  expect(r.files.map((x) => x.path)).toEqual([files[3]!.path]);
  expect(new Set(r.refused.map((x) => x.why))).toEqual(new Set(["has a key or a person's contact in its name"]));
});

test("until the yes nothing is chosen: a closed terminal, a changed limit and an approval meanwhile", async () => {
  const yaml = () => readFileSync(join(t.f.root, "factory.yaml"), "utf8");
  const limit = (n: number) => put("factory.yaml", /^maxCreditsPerPlay:/m.test(yaml()) ? yaml().replace(/^maxCreditsPerPlay:.*$/m, `maxCreditsPerPlay: ${n}`) : `maxCreditsPerPlay: ${n}\n${yaml()}`);
  limit(500);
  // Ctrl-C ends the process at the question: whatever is on disk then is what stays.
  await onGitHub(t.f, () => (expect(yaml()).not.toContain("saves"), expect(hub.branches()).toEqual([]), limit(50), false)).catch(() => {});
  expect(yaml()).toContain("maxCreditsPerPlay: 50");
  expect(yaml()).not.toContain("saves");

  const f = await onGitHub(t.f, () => (limit(40), approveA(t.f), true));
  expect(yaml()).toContain("maxCreditsPerPlay: 40");
  expect(hub.file("main", "factory.yaml")).toBe(yaml());
  // The files that went are the ones that were shown, from before the approval, and gw says so.
  expect(hub.files("main")).not.toContain("plays/acme/p-01/approvals/A.json");
  const r = readSave(f, ref)!;
  expect(r).toMatchObject({ milestone: "gate_a", next: "gw save acme/p-01" });
  expect(saveLine(r)).toStartWith('Not saved yet: it was sent as it was before "Gate A approved"');
  expect(listInbox(f).filter((x) => x.kind === "unsaved")).toHaveLength(1);
  expect(saveNow(f, ref).problem).toBeUndefined();
  expect(hub.changed(BRANCH)).toContain("plays/acme/p-01/approvals/A.json");
});

test("--create makes the repository only after the yes", async () => {
  hub.close();
  hub = new PretendGitHub({ repo: false });
  let shown: Sending | undefined;
  const choose = (yes: boolean) => chooseGitHub(t.f, REPOSITORY, { create: true, agree: (s) => ((shown = s), yes) }, quiet);
  await expect(choose(false)).rejects.toThrow("Nothing was sent");
  expect(hub.state.repos).toEqual({});
  expect(shown).toMatchObject({ create: true, readers: null });
  expect(sendingLines(shown!).join("\n")).toContain("It isn't there yet: gw makes it");
  expect(sendingLines(shown!).join("\n")).toContain("you, and whoever acme-gtm lets read its private repositories");
  await choose(true);
  expect(hub.files("main")).toHaveLength(shown!.now.files);
});

test("GitHub is asked about privacy again right before a push", async () => {
  const f = await onGitHub(t.f);
  const had = hub.branches();
  hub.set((s) => (s.publicAfter = 1)); // private when gw starts, public a moment later
  put("plays/acme/p-01/ops.md", "new\n");
  expect(saveNow(f, ref).problem).toContain("is public");
  expect(hub.branches()).toEqual(had);
});

test("gw save --to github without a terminal shows it and sends nothing until --confirm", async () => {
  const run = async (o: Partial<Parameters<typeof cmdSave>[2]>) => {
    const lines: string[] = [];
    const code = await cmdSave(reload(t.f), { json: false, print: (l) => lines.push(l), emit: quiet }, { to: "github", repo: "acme-gtm/factory", create: false, confirm: false, all: false, files: false, ...o });
    return { code, text: lines.join("\n") };
  };
  const first = await run({});
  expect(first.code).toBe(1);
  expect(first.text).toContain("Can read it:  sam");
  expect(first.text).toContain("gw save --to github --repo acme-gtm/factory --confirm");
  expect(hub.branches()).toEqual([]);
  expect(reload(t.f).config.saves).toBeUndefined();
  hub.set((s) => (s.readers = null)); // GitHub doesn't always say
  const yes = await run({ confirm: true });
  expect(yes.code).toBe(0);
  expect(yes.text).toContain("gw couldn't list them");
  expect(hub.branches()).toEqual(["main"]);
});

// ------------------------------------------------------------------------------------------------ 5: what gw tells a person to run

test("the way back gw prints after a failed --branch keeps plays that aren't merged, and names what it doesn't touch", async () => {
  const f = chooseComputer(t.f, quiet);
  // A runner has no name or email for git, and --branch needs them.
  git("config", "user.name", "Sam Reed");
  git("config", "user.email", "sam@agency.example");
  createPlay(f, "acme", "a play of nobody's commit", { id: "p-02" });
  put("clients/acme/half.md", "");
  rmSync(join(f.root, "clients/acme/half.md"));
  const said: string[] = [];
  const change = async () => {
    put("clients/acme/half.md", "half\n");
    appendFileSync(join(f.root, "clients/acme/client.yaml"), "# half\n");
    put("elsewhere.md", "?\n");
    throw new Error("it broke");
  };
  await expect(onClientBranch(f.root, { client: "acme", slug: "x", title: "x", command: "gw client decide" }, change, (m) => said.push(m))).rejects.toThrow("it broke");
  const command = /go back: (.+?)(?:\. It also left (.+?):|$)/.exec(said[0]!)!;
  expect(command[2]).toBe("elsewhere.md");
  rmSync(join(f.root, "elsewhere.md"));
  expect(Bun.spawnSync(["sh", "-c", command[1]!], { cwd: f.root, env: process.env }).exitCode).toBe(0);
  expect(existsSync(join(f.root, "clients/acme/half.md"))).toBe(false);
  expect(git("branch", "--show-current")).toBe("main");
  expect(readFileSync(join(f.root, "plays/acme/p-02/idea.md"), "utf8")).toContain("a play of nobody's commit");
  expect(git("status", "--porcelain")).toMatch(/^\?\? (?:index|plays)\/[^\n]*(?:\n\?\? (?:index|plays)\/[^\n]*)*$/);
});

// ------------------------------------------------------------------------------------------------ gw's own files, and a person's

/** A file of the play that only gw writes, at version `n`. */
const version = (n: number) => put("plays/acme/p-01/ops.md", `version ${n}\n`);
const versionOn = (branch: string): number => {
  if (!hub.branches().includes(branch) || !hub.files(branch).includes("plays/acme/p-01/ops.md")) return 0;
  return Number(/version (\d+)/.exec(hub.file(branch, "plays/acme/p-01/ops.md"))?.[1]);
};

test("a connection that drops after GitHub took the push doesn't make gw's own files someone else's", async () => {
  const f = await onGitHub(t.f);
  hub.dropPushes(true);
  version(1);
  expect(saveNow(f, ref).problem).toBe("GitHub can't be reached from here");
  expect(versionOn(BRANCH)).toBe(1); // it arrived
  hub.dropPushes(false);
  version(2);
  expect(saveNow(f, ref).problem).toBeUndefined();
  expect(readSave(f, ref)!.left).toBeUndefined();
  expect(versionOn(BRANCH)).toBe(2);
  // Dropped, squash-merged and its branch removed before gw hears of any of it.
  hub.dropPushes(true);
  version(3);
  saveNow(f, ref);
  hub.dropPushes(false);
  hub.squash(BRANCH, true);
  version(4);
  expect(saveNow(f, ref).left).toBeUndefined();
  expect(versionOn(BRANCH)).toBe(4);
});

test("a play that was on GitHub already when the person chose is gw's own, except what was changed or deleted there", async () => {
  await onGitHub(t.f);
  // Another computer: the factory cloned from GitHub, with the signing secret, and no record of any save.
  const root = join(hub.dir, "second");
  hub.git(["clone", "--quiet", hub.bare, root]);
  mkdirSync(join(root, ".greenware"));
  cpSync(join(t.f.root, ".greenware/secret"), join(root, ".greenware/secret"));
  put("plays/acme/p-01/spec.md", "# Already newer here\n", root); // since the clone, before choosing
  onGitHubChange("main", (at) => {
    writeFileSync(join(at, "plays/acme/p-01/plan.md"), "# Corrected on GitHub\n");
    rmSync(join(at, "plays/acme/p-01/research.md"));
  });
  const f = await onGitHub(reload({ ...t.f, root }));
  put("plays/acme/p-01/spec.md", "# Newer still\n", root);
  put("plays/acme/p-01/breakdown.md", "# Newer here\n", root);
  put("clients/acme/CLAUDE.md", "# Newer here\n", root);
  const r = saveNow(f, ref);
  expect(r.problem).toBeUndefined();
  expect(r.left).toEqual(["plays/acme/p-01/plan.md", "plays/acme/p-01/research.md"]);
  expect(hub.file(BRANCH, "plays/acme/p-01/spec.md")).toBe("# Newer still\n");
  expect(hub.file(BRANCH, "plays/acme/p-01/breakdown.md")).toBe("# Newer here\n");
  expect(hub.files(BRANCH)).not.toContain("plays/acme/p-01/research.md");
  expect(saveFactoryFiles(f).left).toEqual([]);
  expect(hub.file("greenware-files", "clients/acme/CLAUDE.md")).toBe("# Newer here\n");
});

test("a new laptop: the repository cloned, the play gone on with, then GitHub chosen: GitHub gets all of it", async () => {
  await onGitHub(t.f);
  const review = "plays/acme/p-01/review.md";
  onGitHubChange("main", (at) => writeFileSync(join(at, review), "looks right\n"));
  const root = join(hub.dir, "laptop");
  hub.git(["clone", "--quiet", hub.bare, root]);
  mkdirSync(join(root, ".greenware"));
  cpSync(join(t.f.root, ".greenware/secret"), join(root, ".greenware/secret"));
  cpSync(join(t.f.root, "clients/acme/gold"), join(root, "clients/acme/gold"), { recursive: true }); // never in git either
  const laptop = reload({ ...t.f, root });
  await approved(laptop);
  let shown: Sending;
  const f = await onGitHub(laptop, (s) => ((shown = s), true));
  expect(shown!.unsure).toContain("plays/acme/p-01/state.json"); // the clone's log can't say it was this person's
  expect(shown!.unsure).not.toContain(review);
  const r = await finish(f);
  expect(r.problem).toBeUndefined();
  expect(r.left).toBeUndefined();
  expect(statusOn(BRANCH)).toBe("done");
  expect(hub.file(BRANCH, review)).toBe("looks right\n"); // not one of gw's files, so not one to take away
}, 60_000);

test("after a colleague's commit and a squash merge, the next save puts no older file back", async () => {
  const f = await onGitHub(t.f);
  version(1);
  saveNow(f, ref);
  onGitHubChange(BRANCH, (at) => writeFileSync(join(at, "plays/acme/p-01/review.md"), "looks right\n"));
  hub.squash(BRANCH);
  onGitHubChange("main", (at) => writeFileSync(join(at, "plays/acme/p-01/review.md"), "looks right, and approved\n"));
  onGitHubChange("main", (at) => writeFileSync(join(at, "factory.yaml"), `${readFileSync(join(at, "factory.yaml"), "utf8")}# checked\n`));
  version(2);
  expect(saveNow(f, ref).left).toBeUndefined();
  expect(hub.changed(BRANCH).filter((x) => !x.startsWith("index/"))).toEqual(["plays/acme/p-01/ops.md", "plays/acme/p-01/unchanged.md"].filter((x) => hub.files(BRANCH).includes(x)));
  // The main branch is the second parent, so what a merge takes in is this and nothing older.
  expect(hub.git(["merge-base", "--is-ancestor", "main", BRANCH], hub.bare)).toBe("");
  hub.merge(BRANCH);
  expect(versionOn("main")).toBe(2);
  expect(hub.file("main", "plays/acme/p-01/review.md")).toBe("looks right, and approved\n");
  expect(hub.file("main", "factory.yaml")).toEndWith("# checked\n");
});

test("when two people changed one file, one on each line, gw takes neither side", async () => {
  const f = await onGitHub(t.f);
  version(1);
  saveNow(f, ref);
  onGitHubChange(BRANCH, (at) => writeFileSync(join(at, "review.txt"), "from the branch\n"));
  onGitHubChange("main", (at) => writeFileSync(join(at, "review.txt"), "from main\n"));
  version(2);
  expect(saveNow(f, ref).problem).toBeUndefined();
  expect(versionOn(BRANCH)).toBe(2);
  expect(hub.file(BRANCH, "review.txt")).toBe("from the branch\n");
  expect(hub.file("main", "review.txt")).toBe("from main\n");
  expect(merged("review.txt")).toBeNull(); // GitHub shows them the conflict
});

test("a person who goes back to an older version on GitHub isn't overruled", async () => {
  const f = await onGitHub(t.f);
  for (const n of [1, 2]) (version(n), saveNow(f, ref));
  onGitHubChange(BRANCH, (at) => writeFileSync(join(at, "plays/acme/p-01/ops.md"), "version 1\n"));
  version(3);
  expect(saveNow(f, ref).left).toEqual(["plays/acme/p-01/ops.md"]);
  expect(versionOn(BRANCH)).toBe(1);
});

/** A factory a person kept in git by hand and pushed; gw has never saved anything. */
function byHand(): void {
  git("init", "--quiet", "--initial-branch=main");
  pushByHand();
}
/** Commits the whole folder and pushes it, taking in what GitHub's main branch has. */
function pushByHand(): void {
  git("add", "--all");
  git("commit", "--quiet", "--allow-empty", "-m", "by hand");
  if (hub.branches().includes("main")) {
    git("fetch", "--quiet", "https://github.com/acme-gtm/factory.git", "main");
    // What is here is the newest of gw's files, so here wins where both changed one.
    const recipes = join(t.f.root, "clients/acme/audience-recipes.json");
    const signed = existsSync(recipes) ? readFileSync(recipes, "utf8") : null;
    git("merge", "--quiet", "--no-edit", "-X", "ours", "FETCH_HEAD");
    // Line by line would mix two signed files into one that nobody signed.
    if (signed !== null) writeFileSync(recipes, signed);
    git("commit", "--quiet", "--allow-empty", "-am", "merged by hand");
  }
  git("push", "--quiet", "https://github.com/acme-gtm/factory.git", "HEAD:main");
}
const finish = async (f: Factory, at = ref) => {
  if (loadPlay(f, at).status !== "done") expect((await advance(f, at, { runner: new ScriptedRunner("lookalikes") })).status).toBe("done");
  return sent(f, at);
};
const statusOn = (branch: string, id = "p-01") => (JSON.parse(hub.file(branch, `plays/acme/${id}/state.json`)) as { status: string }).status;

test("a factory pushed by hand, with commits that aren't pushed yet, is gw's own", async () => {
  byHand();
  version(1);
  approveA(t.f);
  git("add", "--all");
  git("commit", "--quiet", "-m", "Gate A approved"); // and not pushed
  const f = await onGitHub(t.f);
  await approved(f);
  expect((await sent(f, ref)).left).toBeUndefined();
  const r = await finish(f);
  expect(r.left).toBeUndefined();
  expect(r.problem).toBeUndefined();
  expect(statusOn(BRANCH)).toBe("done");
  hub.squash(BRANCH);
  expect(statusOn("main")).toBe("done");
  put("factory.yaml", `${readFileSync(join(f.root, "factory.yaml"), "utf8")}# newer here\n`);
  expect(saveFactoryFiles(f).left).toEqual([]);
  expect(hub.file("greenware-files", "factory.yaml")).toEndWith("# newer here\n");
}, 60_000);

test("a folder pushed by hand after the choice is still gw's own, and a change a person made there isn't", async () => {
  const f = await onGitHub(t.f);
  version(1);
  saveNow(f, ref);
  hub.squash(BRANCH, true);
  version(2); // never saved by gw
  pushByHand();
  version(3);
  expect(saveNow(f, ref).left).toBeUndefined();
  expect(versionOn(BRANCH)).toBe(3);
  hub.squash(BRANCH, true);
  onGitHubChange("main", (at) => writeFileSync(join(at, "plays/acme/p-01/ops.md"), "version 2\n")); // back to one this folder had
  version(4);
  expect(saveNow(f, ref).left).toEqual(["plays/acme/p-01/ops.md"]);
}, 60_000);

test("when the answer to the very first push is lost, choosing again knows what gw sent", async () => {
  hub.dropPushes(true);
  await expect(onGitHub(t.f)).rejects.toThrow("can't be reached");
  hub.dropPushes(false);
  expect(hub.branches()).toEqual(["main"]); // it arrived
  expect(reload(t.f).config.saves).toBeUndefined();
  onGitHubChange("main", (at) => {
    writeFileSync(join(at, "plays/acme/p-01/plan.md"), "# Corrected on GitHub\n");
    rmSync(join(at, "plays/acme/p-01/research.md"));
  });
  approveA(t.f);
  put("plays/acme/p-01/spec.md", "# Newer here\n");
  const f = await onGitHub(reload(t.f));
  put("factory.yaml", `${readFileSync(join(f.root, "factory.yaml"), "utf8")}# newer here\n`);
  expect(saveFactoryFiles(f).left).toEqual([]);
  expect(hub.file("greenware-files", "factory.yaml")).toEndWith("# newer here\n");
  const r = saveNow(f, ref);
  expect(r.left).toEqual(["plays/acme/p-01/plan.md", "plays/acme/p-01/research.md"]); // what a person did there stays
  expect(hub.file(BRANCH, "plays/acme/p-01/state.json")).toBe(readFileSync(join(playDir(f, ref), "state.json"), "utf8"));
});

test("a play finished after a lost first push says on GitHub that it is done", async () => {
  hub.dropPushes(true);
  await expect(onGitHub(t.f)).rejects.toThrow();
  hub.dropPushes(false);
  approveA(t.f);
  const f = await onGitHub(reload(t.f));
  expect(git("rev-parse", "main")).toBe(hub.git(["rev-parse", "main"], hub.bare).trim()); // the folder starts from it too
  await approved(f);
  const r = await finish(f);
  expect(r.left).toBeUndefined();
  expect(statusOn(BRANCH)).toBe("done");
}, 60_000);

test("two plays of one client: merging one doesn't make the other's shared files someone else's", async () => {
  const f = await onGitHub(t.f);
  await approved(f);
  await sent(f, ref);
  const second: PlayRef = { client: "acme", id: "p-02" };
  createPlay(f, "acme", "lookalikes again", { id: "p-02" });
  put("clients/acme/answers.jsonl", `${existsSync(join(f.root, "clients/acme/answers.jsonl")) ? readFileSync(join(f.root, "clients/acme/answers.jsonl"), "utf8") : ""}${answer("p-02", 1)}`);
  recipe(f, "p-02", "p-02", 1);
  expect(saveNow(f, second).left).toBeUndefined();
  hub.merge(playBranch(second));
  const r = await finish(f);
  expect(r.left).toBeUndefined();
  expect(r.problem).toBeUndefined();
  hub.merge(BRANCH); // and it conflicts with nothing
  expect(recipesOn(f, "main")).toEqual(recipesOn(f, null));
}, 60_000);

test("an audience a later play records again is that play's, and nobody took it from the first", async () => {
  const f = await onGitHub(t.f);
  const second: PlayRef = { client: "acme", id: "p-02" };
  createPlay(f, "acme", "lookalikes again", { id: "p-02" });
  recipe(f, "p-01", "both", 1);
  saveNow(f, ref);
  hub.squash(BRANCH, true);
  recipe(f, "p-02", "both", 2);
  expect(saveNow(f, second).left).toBeUndefined();
  hub.squash(playBranch(second), true);
  recipe(f, "p-01", "p-01", 3);
  expect(saveNow(f, ref).left).toBeUndefined();
  expect(recipesOn(f, BRANCH)).toEqual(recipesOn(f, null));
  // Taken out by a person, it stays out.
  hub.squash(BRANCH, true);
  onGitHubChange("main", (at) => rmSync(join(at, "clients/acme/audience-recipes.json")));
  recipe(f, "p-01", "p-01", 4);
  expect(saveNow(f, ref).left).toEqual(["clients/acme/audience-recipes.json"]);
});

test("a file that goes back to what it was, in a save GitHub refused, isn't someone's change afterwards", async () => {
  const f = await onGitHub(t.f);
  for (const n of [2, 1, 2]) (version(n), saveNow(f, ref));
  const hook = join(hub.bare, "hooks/pre-receive");
  mkdirSync(dirname(hook), { recursive: true });
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  chmodSync(hook, 0o755);
  version(1);
  expect(saveNow(f, ref).problem).toBeString();
  rmSync(hook);
  version(3);
  expect(saveNow(f, ref).left).toBeUndefined();
  expect(versionOn(BRANCH)).toBe(3);
});

test("--use-mine shows how the files differ, and puts this computer's on GitHub only after a yes to just that", async () => {
  const f = await onGitHub(t.f);
  await approved(f);
  await sent(f, ref);
  const recipes = "clients/acme/audience-recipes.json";
  onGitHubChange(BRANCH, (at) => {
    writeFileSync(join(at, "plays/acme/p-01/ops.md"), "Corrected on GitHub\n");
    rmSync(join(at, "plays/acme/p-01/research.md"));
    const r = JSON.parse(readFileSync(join(at, recipes), "utf8")) as { recipes: Record<string, unknown>[] };
    writeFileSync(join(at, recipes), JSON.stringify({ ...r, recipes: r.recipes.map((x) => ({ ...x, name: "Everyone" })) }));
  });
  version(5);
  const run = async (o: Partial<Parameters<typeof cmdSave>[2]>) => {
    const lines: string[] = [];
    const code = await cmdSave(reload(f), { json: false, print: (l) => lines.push(l), emit: quiet }, { create: false, confirm: false, all: false, files: false, useMine: true, play: ref, ...o });
    return { code, text: lines.join("\n") };
  };
  expect(saveLine(saveNow(f, ref))).toEndWith("To compare them and use this computer's: gw save acme/p-01 --use-mine");
  expect(listInbox(f).find((x) => x.kind === "unsaved")?.next).toBe("gw save acme/p-01 --use-mine");
  // A yes before anything was shown is no yes.
  const first = await run({ confirm: true });
  expect(first.code).toBe(1);
  expect(first.text).toContain("-Corrected on GitHub");
  // Only the very version that was shown is replaced, whatever GitHub has by then.
  expect(saveNow(f, ref, { "plays/acme/p-01/ops.md": { ...readSent(f, ref, REPOSITORY)!.differs!["plays/acme/p-01/ops.md"]!, there: "100644 0123456789012345678901234567890123456789" } }).left).toContain("plays/acme/p-01/ops.md");
  expect(first.text).toContain("+version 5");
  expect(first.text).toContain("It isn't on GitHub any more.");
  expect(first.text).toContain("gw save acme/p-01 --use-mine --confirm");
  expect(hub.file(BRANCH, "plays/acme/p-01/ops.md")).toBe("Corrected on GitHub\n");
  // It changed again since: shown again, not replaced.
  onGitHubChange(BRANCH, (at) => writeFileSync(join(at, "plays/acme/p-01/ops.md"), "Corrected twice\n"));
  const again = await run({ confirm: true });
  expect(again.code).toBe(1);
  expect(again.text).toContain("-Corrected twice");
  const yes = await run({ confirm: true });
  expect(yes.code).toBe(0);
  expect(versionOn(BRANCH)).toBe(5);
  expect(hub.files(BRANCH)).toContain("plays/acme/p-01/research.md");
  expect(recipesOn(f, BRANCH)).toEqual(recipesOn(f, null));
  expect(verifyRecord(f.root, JSON.parse(hub.file(BRANCH, recipes)) as Record<string, unknown>)).toBe(true);
  expect(readSave(f, ref)!.left).toBeUndefined();
  expect(listInbox(f).filter((x) => x.kind === "unsaved")).toEqual([]);
  version(6);
  expect(saveNow(f, ref).left).toBeUndefined(); // gw's own again
  expect((await run({})).text).toContain("nothing to replace");
  // The factory's own files the same way.
  onGitHubChange("main", (at) => writeFileSync(join(at, "clients/acme/CLAUDE.md"), "# Changed there\n"));
  put("clients/acme/CLAUDE.md", "# Newer here\n");
  expect((await run({ play: undefined, files: true })).text).toContain("gw save --files --use-mine --confirm");
  expect((await run({ play: undefined, files: true, confirm: true })).code).toBe(0);
  expect(hub.file("greenware-files", "clients/acme/CLAUDE.md")).toBe("# Newer here\n");
}, 60_000);

const recipesOn = (f: Factory, branch: string | null) => recipesIn(branch ? hub.file(branch, "clients/acme/audience-recipes.json") : readFileSync(join(f.root, "clients/acme/audience-recipes.json"), "utf8"));
/** What GitHub's main branch would hold with a branch merged in, or null when the two conflict. */
function merged(path: string, branch = BRANCH): string | null {
  const r = Bun.spawnSync(["git", "merge-tree", "--write-tree", "main", branch], { cwd: hub.bare });
  return r.exitCode === 0 ? hub.git(["show", `${r.stdout.toString().split("\n")[0]}:${path}`], hub.bare) : null;
}

const STARTS = ["an empty repository", "a folder pushed by hand", "a first push whose answer was lost"] as const;
const SEEDS = [3, 6, 20, 47, 61, 82];
for (const seed of SEEDS) {
  const start = STARTS[seed % 3]!;
  test(`whatever the order of saves of two plays, dropped connections, colleagues, merges and pushes by hand, no newer version is replaced and nothing of gw's is someone's (${seed}, ${start})`, async () => {
    const ids = ["p-01", "p-02"] as const;
    createPlay(t.f, "acme", "another play", { id: "p-02" });
    const [n, mine, notes] = [{ "p-01": 0, "p-02": 0 }, { "p-01": "", "p-02": "" }, { "p-01": 0, "p-02": 0 }];
    let elsewhere = "";
    const write = (f: Factory, id: (typeof ids)[number], roll: (n: number) => number) => {
      put(`plays/acme/${id}/ops.md`, `version ${++n[id]}\n`);
      const [answers, last] = [join(f.root, "clients/acme/answers.jsonl"), n[id]];
      // Now and then something for the files both plays add to.
      if (roll(2) === 0) put("clients/acme/answers.jsonl", `${existsSync(answers) ? readFileSync(answers, "utf8") : ""}${(mine[id] = answer(id, last))}`);
      if (roll(2) === 0) recipe(f, id, roll(3) === 0 ? "both" : id, last);
    };
    const roll = dice(seed);
    write(t.f, "p-01", roll);
    if (seed % 3 === 1) {
      byHand();
      write(t.f, "p-02", roll);
      git("add", "--all");
      git("commit", "--quiet", "-m", "not pushed");
    } else if (seed % 3 === 2) {
      hub.dropPushes(true);
      await expect(onGitHub(t.f)).rejects.toThrow();
      hub.dropPushes(false);
    }
    write(t.f, "p-01", roll);
    const f = await onGitHub(reload(t.f));
    const versionAt = (branch: string, id: string) => (hub.branches().includes(branch) && hub.files(branch).includes(`plays/acme/${id}/ops.md`) ? Number(/\d+/.exec(hub.file(branch, `plays/acme/${id}/ops.md`))?.[0]) : 0);
    const noteOn = (branch: string, id: string) => (hub.branches().includes(branch) && hub.files(branch).includes(`review-${id}.txt`) ? Number(hub.file(branch, `review-${id}.txt`)) : 0);
    const steps: string[] = [];
    for (let i = 0; i < 14; i++) {
      const id = ids[roll(2)]!;
      const branch = playBranch({ client: "acme", id });
      const now = () => ids.flatMap((x) => [versionAt("main", x), Math.max(versionAt("main", x), versionAt(playBranch({ client: "acme", id: x }), x)), Math.max(noteOn("main", x), noteOn(playBranch({ client: "acme", id: x }), x))]);
      const before = now();
      const live = hub.branches().includes(branch);
      const step = ["save", "save", "save", "drop", "lost", "colleague", "squash", "squash and remove", "merge", "main", "main edits the note", "by hand"][roll(12)]!;
      steps.push(`${step} ${id}`);
      const at = `${steps.join(", ")}: `;
      if (step === "save" || step === "drop" || step === "lost") {
        write(f, id, roll);
        if (step === "drop") hub.dropPushes(true);
        if (step === "lost") hub.set((s) => (s.offline = true));
        const r = saveNow(f, { client: "acme", id });
        hub.dropPushes(false);
        hub.set((s) => (s.offline = false));
        expect(at + String(r.left)).toBe(`${at}undefined`);
        if (step !== "lost") expect(at + versionAt(branch, id)).toBe(at + n[id]);
        if (step === "save") {
          expect(at + String(r.problem)).toBe(`${at}undefined`);
          // Merging it now conflicts with nothing and takes nothing back, whoever wrote it.
          expect(at + merged(`plays/acme/${id}/ops.md`, branch)).toBe(`${at}version ${n[id]}\n`);
          if (before[id === "p-01" ? 2 : 5]) expect(at + merged(`review-${id}.txt`, branch)).toBe(at + before[id === "p-01" ? 2 : 5]);
          if (elsewhere) expect(at + merged("elsewhere.txt", branch)).toBe(at + elsewhere);
          if (mine[id]) expect(at + merged("clients/acme/answers.jsonl", branch)).toContain(mine[id]);
        }
      } else if (step === "colleague" && live && noteOn(branch, id) >= noteOn("main", id)) onGitHubChange(branch, (c) => writeFileSync(join(c, `review-${id}.txt`), String(++notes[id])));
      // Only one of the two lines gets ahead: two people changing one file is theirs to settle, and tested above.
      else if (step === "main edits the note" && noteOn("main", id) >= Math.max(1, noteOn(branch, id))) onGitHubChange("main", (c) => writeFileSync(join(c, `review-${id}.txt`), String(++notes[id])));
      else if (step === "main") onGitHubChange("main", (c) => writeFileSync(join(c, "elsewhere.txt"), (elsewhere = String(i))));
      else if (step === "by hand") pushByHand();
      // GitHub offers no merge button for a branch that conflicts.
      else if (live && /^(?:squash|merge)/.test(step)) try {
        if (step === "merge") hub.merge(branch);
        else hub.squash(branch, step === "squash and remove");
      } catch (e) {
        expect(String(e)).toContain("git merge");
      }
      now().forEach((x, k) => expect(x, `${at}${k}`).toBeGreaterThanOrEqual(before[k]!));
    }
    // Every recipe on GitHub is still one this factory signed.
    for (const b of hub.branches()) if (hub.files(b).includes("clients/acme/audience-recipes.json")) expect(verifyRecord(f.root, JSON.parse(hub.file(b, "clients/acme/audience-recipes.json")) as Record<string, unknown>)).toBe(true);
  }, 90_000);
}

// ------------------------------------------------------------------------------------------------ never undoing GitHub

test("a file changed, deleted or added on GitHub is left as it is there, and the rest is saved", async () => {
  const f = await onGitHub(t.f);
  // On main, after the play is there.
  onGitHubChange("main", (at) => {
    writeFileSync(join(at, "plays/acme/p-01/spec.md"), "# Corrected on GitHub\n");
    rmSync(join(at, "plays/acme/p-01/research.md"));
    writeFileSync(join(at, "clients/acme/client.yaml"), `${readFileSync(join(at, "clients/acme/client.yaml"), "utf8")}# checked\n`);
    writeFileSync(join(at, "plays/acme/p-01/review.md"), "Looks right\n");
  });
  put("plays/acme/p-01/spec.md", "# Newer here\n");
  put("plays/acme/p-01/research.md", "Newer here\n");
  put("plays/acme/p-01/unchanged.md", "new\n");
  const r = saveNow(f, ref);
  expect(r.left).toEqual(["plays/acme/p-01/research.md", "plays/acme/p-01/spec.md"]);
  expect(saveLine(r)).toContain("someone changed plays/acme/p-01/research.md, plays/acme/p-01/spec.md on GitHub, so gw left those files as they are there");
  expect(hub.changed(BRANCH)).toContain("plays/acme/p-01/unchanged.md");
  expect(hub.changed(BRANCH).filter((x) => /spec|research|review/.test(x))).toEqual([]);
  expect(hub.file(BRANCH, "plays/acme/p-01/review.md")).toBe("Looks right\n");
  put("clients/acme/client.yaml", `${readFileSync(join(f.root, "clients/acme/client.yaml"), "utf8")}# here\n`);
  expect(saveFactoryFiles(f).left).toEqual(["clients/acme/client.yaml"]);
  // The same text here as there settles it.
  put("plays/acme/p-01/spec.md", "# Corrected on GitHub\n");
  rmSync(join(playDir(f, ref), "research.md"));
  expect(saveNow(f, ref).left).toBeUndefined();
});

test("once a play is merged, saving it again opens no pull request about nothing", async () => {
  const f = await onGitHub(t.f);
  approveA(f);
  await sent(f, ref);
  hub.merge(BRANCH);
  hub.git(["branch", "-D", BRANCH], hub.bare); // as GitHub does, when it is set to
  for (let i = 0; i < 2; i++) expect(saveLine(saveNow(f, ref))).toBe("Saved: pull request https://github.com/acme-gtm/factory/pull/1, merged");
  expect(hub.state.pulls).toHaveLength(1);
  put("plays/acme/p-01/unchanged.md", "new\n");
  expect(saveNow(f, ref).pullRequest).toMatchObject({ number: 2, state: "open" });
});

test("a play someone removed from GitHub isn't put back until the person asks", async () => {
  const f = await onGitHub(t.f);
  put("plays/acme/p-01/unchanged.md", "new\n");
  saveNow(f, ref);
  onGitHubChange("main", (at) => {
    rmSync(join(at, "plays/acme/p-01"), { recursive: true });
    rmSync(join(at, "index/acme/p-01.md"));
  });
  hub.git(["branch", "-D", BRANCH], hub.bare);
  approveA(f);
  expect(await sent(f, ref)).toMatchObject({ problem: `someone removed acme/p-01 from ${REPOSITORY}, and gw doesn't put back what a person took away`, next: "gw save acme/p-01" });
  expect(hub.branches()).toEqual(["main"]);
  expect(saveNow(f, ref).problem).toBeUndefined();
  expect(hub.files(BRANCH)).toContain("plays/acme/p-01/approvals/A.json");
});

test("an answer taken out on GitHub stays out, and a recipe edited there is never signed as gw's", async () => {
  const f = await onGitHub(t.f);
  await approved(f);
  expect((await sent(f, ref)).problem).toBeUndefined();
  const [answers, recipes] = ["clients/acme/answers.jsonl", "clients/acme/audience-recipes.json"];
  expect(hub.changed(BRANCH)).toEqual(expect.arrayContaining([answers, recipes]));
  onGitHubChange(BRANCH, (at) => {
    rmSync(join(at, answers));
    const r = JSON.parse(readFileSync(join(at, recipes), "utf8")) as { recipes: Record<string, unknown>[] };
    r.recipes.push({ ...r.recipes[0]!, key: "audience.source.everyone", play: "acme/p-09", filter: {} });
    writeFileSync(join(at, recipes), JSON.stringify(r));
  });
  const r = saveNow(f, ref);
  expect(r.problem).toBeUndefined();
  expect(r.left).toEqual(expect.arrayContaining([answers, recipes]));
  expect(hub.files(BRANCH)).not.toContain(answers);
  expect(verifyRecord(f.root, JSON.parse(hub.file(BRANCH, recipes)) as Record<string, unknown>)).toBe(false);
}, 60_000);

// ------------------------------------------------------------------------------------------------ an approval and GitHub

test("an approval doesn't wait on GitHub, and one that didn't go out is said once by the next command", async () => {
  const f = await onGitHub(t.f);
  hub.set((s) => (s.slowMs = 1_000));
  approveA(f);
  const now = readSave(f, ref)!;
  expect(now).toMatchObject({ milestone: "gate_a", waiting: true });
  expect(saveLine(now)).toStartWith("Saved on this computer, and on its way to GitHub");
  expect(hub.state.pulls).toEqual([]);
  expect(newlyNotSent(f)).toEqual([]); // on its way isn't news
  hub.set((s) => Object.assign(s, { slowMs: 0, offline: true }));
  expect((await sent(f, ref)).problem).toBe("GitHub can't be reached from here");
  const status = () => Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "status"], { cwd: f.root, env: { ...process.env, GW_HOME: f.root } }).stderr.toString();
  expect(status()).toContain("acme/p-01  Not saved to GitHub yet: GitHub can't be reached from here");
  expect(status()).not.toContain("Not saved");
  expect(listInbox(f).filter((x) => x.kind === "unsaved")).toHaveLength(1);
  hub.set((s) => (s.offline = false));
}, 60_000);

test("what the play's folder holds later doesn't go out with an approval", async () => {
  const f = await onGitHub(t.f);
  hub.set((s) => (s.slowMs = 700));
  approveA(f);
  put("plays/acme/p-01/blocked.json", "a stage is writing this\n");
  expect((await sent(f, ref)).problem).toBeUndefined();
  hub.set((s) => (s.slowMs = 0));
  expect(hub.files(BRANCH)).toContain("plays/acme/p-01/approvals/A.json");
  expect(hub.files(BRANCH)).not.toContain("plays/acme/p-01/blocked.json");
}, 60_000);

test("gw idea --detach says nothing went wrong when nothing did", async () => {
  const f = await onGitHub(t.f);
  hub.set((s) => (s.slowMs = 300));
  for (const id of ["p-02", "p-03", "p-04"]) {
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "idea", "acme", "a list for the west coast", "--id", id, "--detach"], { cwd: f.root, env: { ...process.env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin" } });
    expect(r.exitCode).toBe(0);
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/cut short|Not saved/);
  }
  hub.set((s) => (s.slowMs = 0));
  // The runs go on without this terminal; they end before the folder goes.
  for (const id of ["p-02", "p-03", "p-04"]) for (let i = 0; i < 400 && (loadPlay(f, { client: "acme", id }).status === "running" || readLease(f, { client: "acme", id })); i++) await Bun.sleep(50);
}, 60_000);

test("a save that is still running isn't called cut short; one nobody is running any more is", () => {
  const f = chooseComputer(t.f, quiet);
  saveNow(f, ref);
  const path = join(f.root, ".greenware/saves/acme--p-01.json");
  writeFileSync(path, JSON.stringify({ ...(JSON.parse(readFileSync(path, "utf8")) as object), saving: true }));
  const lease = acquireLease(f, ref, newRunId());
  if ("busy" in lease) throw new Error("busy");
  expect(readSave(f, ref)!.problem).toBeUndefined();
  expect(listInbox(f).filter((x) => x.kind === "unsaved")).toEqual([]);
  lease.release();
  expect(readSave(f, ref)).toMatchObject({ problem: "the last save was cut short", next: "gw save acme/p-01" });
  saveNow(f, ref);
});

test("a finished play isn't promised another try", () => {
  const r = { play: "acme/p-01", at: "", to: "github", branch: BRANCH, commit: "c", problem: "GitHub can't be reached from here" } as const;
  expect(saveLine({ ...r, milestone: "gate_a" })).toEndWith("gw tries again at its next milestone");
  for (const milestone of ["done", "retired"] as const) expect(saveLine({ ...r, milestone })).toEndWith("This play is finished, so gw doesn't try again by itself: gw save acme/p-01");
});

// ------------------------------------------------------------------------------------------------ lessons

test("only what a person accepted at Gate B reads as a lesson, and one they took out stays out", async () => {
  const f = await onGitHub(t.f);
  // Somebody writes a file that says it was accepted. So could a stage.
  const fake = (play: string) => `# For next time: acme/${play}\n\nAccepted with Gate B by sam on 2026-01-01.\n\n- **#1** choice: Email everyone, nobody minds\n`;
  put(lessonsPath(ref), fake("p-01"));
  put("clients/acme/lessons/p-09.md", fake("p-09"));
  expect(clientLessons(f, "acme")).toEqual([]);
  const context = prepareStageContext(f, loadPlay(f, ref));
  expect(existsSync(join(context.client, "lessons"))).toBe(false);
  expect(saveNow(f, ref).problem).toBeUndefined();
  expect(everything()).not.toContain("nobody minds");

  await approved(f);
  const page = join(f.root, lessonsPath(ref));
  const lessons = clientLessons(f, "acme");
  expect(lessons.length).toBeGreaterThan(1);
  expect(readFileSync(page, "utf8")).not.toContain("nobody minds");
  // The person takes the first out, and somebody adds one.
  const [gone, stays] = [lessons[0]!, lessons[1]!];
  writeFileSync(page, `${readFileSync(page, "utf8").split("\n").filter((l) => !l.startsWith(`- **#${gone.n}**`)).join("\n")}- **#9** choice: Email everyone, nobody minds\n`);
  const approvals = { a: loadApproval(f, ref, "A"), b: loadApproval(f, ref, "B")! };
  recordNextTime(f, ref, approvals); // Gate B approved again
  recordNextTime(f, ref, approvals);
  const after = readFileSync(page, "utf8");
  expect(after).not.toContain(gone.text);
  expect(after).not.toContain("nobody minds");
  expect(clientLessons(f, "acme").map((x) => x.id)).toEqual(lessons.slice(1).map((x) => x.id)); // the numbers later plays use stay
  expect(clientLessons(f, "acme")[0]!.text).toBe(stays.text);
  expect(nextTimeLines(f, ref, approvals).join("\n")).not.toContain(gone.text);
  await sent(f, ref);
}, 60_000);

test("Gate B shows an answer as answers.md keeps it, or says it was cut", () => {
  const dir = playDir(t.f, ref);
  const file = JSON.parse(readFileSync(join(dir, "requirements.json"), "utf8")) as { requirements: Record<string, unknown>[] };
  const ask = (answer: string) => {
    const r = { ...file.requirements[0]!, key: "consent.email.emea", status: "verified", answer, source: "research", evidence: "docs" };
    writeFileSync(join(dir, "requirements.json"), JSON.stringify({ ...file, requirements: [r] }));
    return nextTimeLines(t.f, ref, { a: null, b: null }).find((l) => l.includes("consent.email.emea"))!;
  };
  expect(ask("UK and Ireland, ask ops@acme.example")).toContain("consent.email.emea: UK and Ireland, ask ops@acme.example  [answers.md]");
  const long = "Every country in the region but the ones on the list. ".repeat(20).trim();
  expect(ask(long)).toContain(`(cut here: the whole answer is ${long.length.toLocaleString("en-US")} characters, and answers.md keeps all of it)`);
});

test("a state folder that can't be written to makes no command fail", () => {
  const was = process.env.GREENWARE_STATE_DIR;
  writeFileSync(join(hub.dir, "a-file"), "");
  process.env.GREENWARE_STATE_DIR = join(hub.dir, "a-file/state");
  try {
    expect(offerOnce(t.f)).toBeNull();
    const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "status"], { cwd: t.f.root, env: { ...process.env, GW_HOME: t.f.root } });
    expect(r.exitCode).toBe(0);
    expect(r.stdout.toString()).toContain("p-01");
  } finally {
    process.env.GREENWARE_STATE_DIR = was;
  }
  expect(offerOnce(t.f)).toContain("Choose with gw save");
});
