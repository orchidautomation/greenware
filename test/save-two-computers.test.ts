/**
 * What a save may replace on GitHub when a colleague works there too, or a second computer is behind (ORCHID-753, the
 * recheck of #374). One rule: a line on GitHub that this computer didn't send is still there after a save, or gw named
 * the file.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { cmdSave } from "../src/cli/save.ts";
import type { Factory } from "../src/core/factory.ts";
import { listInbox } from "../src/core/inbox.ts";
import { verifyRecord } from "../src/core/integrity.ts";
import { createPlay, type PlayRef } from "../src/core/play.ts";
import { newlyNotSent, playBranch, readSent, saveLine, saveNow } from "../src/core/record-git.ts";
import { saveFactoryFiles, type Sending, sendingLines } from "../src/core/save-choice.ts";
import { factoryAtGateA, type TempFactory } from "./helpers.ts";
import { answer, dice, onGitHub, PretendGitHub, recipe, recipesIn, reload, REPOSITORY } from "./save-helpers.ts";

setDefaultTimeout(60_000);

let hub: PretendGitHub;
let t: TempFactory;
const ref: PlayRef = { client: "acme", id: "p-01" };
const second: PlayRef = { client: "acme", id: "p-02" };
const BRANCH = playBranch(ref);
const RECIPES = "clients/acme/audience-recipes.json";
const OPS = "plays/acme/p-01/ops.md";
const CLAUDE = "clients/acme/CLAUDE.md";
const put = (path: string, text: string, root = t.f.root) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};
const here = (path: string, root = t.f.root) => (existsSync(join(root, path)) ? readFileSync(join(root, path), "utf8") : null);
const onHub = (branch: string, path: string) => (hub.branches().includes(branch) && hub.files(branch).includes(path) ? hub.file(branch, path) : null);
const dana = (branch: string, path: string, text: string) => hub.change(branch, (at) => put(path, text, at));
const commit = (root = t.f.root) => {
  hub.git(["add", "--all"], root);
  hub.git(["commit", "--quiet", "--allow-empty", "-m", "by hand"], root);
};
/** GitHub answers and takes no push. */
const refusePushes = (on: boolean) => {
  const hook = join(hub.bare, "hooks/pre-receive");
  mkdirSync(dirname(hook), { recursive: true });
  if (!on) return rmSync(hook, { force: true });
  writeFileSync(hook, "#!/bin/sh\nexit 1\n");
  chmodSync(hook, 0o755);
};
/** The factory folder copied to another computer, where the person chooses the same repository. */
async function secondComputer(from: Factory): Promise<Factory> {
  const root = join(hub.dir, "computer-b");
  cpSync(from.root, root, { recursive: true });
  return onGitHub(reload({ ...from, root }));
}
const useMine = async (f: Factory, o: Partial<Parameters<typeof cmdSave>[2]> = {}, print: (l: string) => void = () => {}) => {
  const lines: string[] = [];
  const code = await cmdSave(reload(f), { json: false, print: (l) => (lines.push(l), print(l)), emit: () => {} }, { create: false, confirm: false, all: false, files: false, useMine: true, play: ref, ...o });
  return { code, text: lines.join("\n") };
};

beforeEach(async () => {
  hub = new PretendGitHub();
  t = await factoryAtGateA();
});
afterEach(() => {
  t.cleanup();
  hub.close();
});

// ------------------------------------------------------------------------------------------------ a colleague puts back old text

const OLD = "Write to every account\nNever contact Northwind\n";
const NOW = "Write to every account\n";
const NEXT = "Write to every account\nIn German\n";

test("a line a colleague puts back on GitHub stays, though this folder once had just that text", async () => {
  hub.git(["init", "--quiet", "--initial-branch=main"], t.f.root);
  for (const text of [OLD, NOW]) {
    put(OPS, text);
    put(CLAUDE, text);
    commit(); // neither is ever pushed
  }
  const f = await onGitHub(t.f);
  expect(saveNow(f, ref).left).toBeUndefined();
  dana("main", CLAUDE, OLD);
  dana("main", OPS, OLD);
  put(OPS, NEXT);
  put(CLAUDE, NEXT);
  const r = saveNow(f, ref);
  expect(r.left).toEqual([OPS]);
  expect(saveLine(r)).toContain(`someone changed ${OPS} on GitHub`);
  expect(onHub(BRANCH, OPS) ?? onHub("main", OPS)).toBe(OLD);
  expect(saveFactoryFiles(f).left).toEqual([CLAUDE]);
  expect(onHub("greenware-files", CLAUDE) ?? onHub("main", CLAUDE)).toBe(OLD);
});

test("the same on the play's branch, and for a text gw tried to send and GitHub never took", async () => {
  const f = await onGitHub(t.f);
  put(OPS, NOW);
  saveNow(f, ref);
  refusePushes(true);
  put(OPS, OLD);
  expect(saveNow(f, ref).problem).toBeString();
  refusePushes(false);
  dana(BRANCH, OPS, OLD);
  put(OPS, NEXT);
  expect(saveNow(f, ref).left).toEqual([OPS]);
  expect(onHub(BRANCH, OPS)).toBe(OLD);
});

test("a file deleted on GitHub after a squash merge stays deleted, and is named", async () => {
  const f = await onGitHub(t.f);
  put(OPS, NOW);
  saveNow(f, ref);
  hub.squash(BRANCH);
  hub.change("main", (at) => rmSync(join(at, OPS)));
  put(OPS, NEXT);
  put("plays/acme/p-01/spec.md", "# Newer here\n");
  expect(saveNow(f, ref).left).toEqual([OPS]);
  hub.merge(BRANCH);
  expect(onHub("main", "plays/acme/p-01/spec.md")).toBe("# Newer here\n");
  expect(onHub("main", OPS)).toBeNull();
});

test("fetching or pulling a colleague's change doesn't make it this computer's", async () => {
  put(OPS, NOW);
  const f = await onGitHub(t.f);
  const root = f.root;
  const pull = (...args: string[]) => hub.git(["pull", "--quiet", ...args, "https://github.com/acme-gtm/factory.git", "main"], root);
  hub.git(["checkout", "--quiet", "--force", "main"], root);
  // The folder takes GitHub's commit, and its files stay as they were.
  dana("main", OPS, OLD);
  hub.git(["fetch", "--quiet", "https://github.com/acme-gtm/factory.git", "main"], root);
  hub.git(["reset", "--quiet", "--mixed", "FETCH_HEAD"], root);
  put(OPS, NEXT);
  expect(saveNow(f, ref).left).toEqual([OPS]);
  // A pull that brings the file too, and then the older text here again.
  hub.git(["checkout", "--quiet", "--", OPS], root);
  dana("main", OPS, `${OLD}Nor Contoso\n`);
  pull("--ff-only");
  expect(here(OPS)).toBe(`${OLD}Nor Contoso\n`);
  put(OPS, NEXT);
  expect(saveNow(f, ref).left).toEqual([OPS]);
  expect(onHub(BRANCH, OPS) ?? onHub("main", OPS)).toBe(`${OLD}Nor Contoso\n`);
  // Going on from what was pulled replaces nothing of theirs, so nobody is asked.
  put(OPS, `${OLD}Nor Contoso\nIn German\n`);
  expect(saveNow(f, ref).left).toBeUndefined();
  expect(onHub(BRANCH, OPS)).toBe(`${OLD}Nor Contoso\nIn German\n`);
});

test("when this folder's git log can't say who made a version, what is here still goes, and the file is named", async () => {
  put(OPS, NOW);
  put(CLAUDE, NOW);
  const f = await onGitHub(t.f);
  hub.git(["checkout", "--quiet", "--force", "main"], f.root);
  dana("main", OPS, OLD);
  dana("main", CLAUDE, OLD);
  hub.git(["pull", "--quiet", "--ff-only", "https://github.com/acme-gtm/factory.git", "main"], f.root);
  rmSync(join(f.root, ".git/logs"), { recursive: true });
  put(OPS, NEXT);
  put(CLAUDE, NEXT);
  const r = saveNow(f, ref);
  expect(r.left).toBeUndefined();
  expect(r.unsure).toEqual([OPS]);
  expect(saveLine(r)).toContain(`What is here took the place of GitHub's ${OPS}, and this folder's git log doesn't say who made that version`);
  expect(newlyNotSent(f).join()).toContain(OPS);
  expect(newlyNotSent(f)).toEqual([]); // once
  expect(onHub(BRANCH, OPS)).toBe(NEXT);
  const files = saveFactoryFiles(f);
  expect([files.left, files.unsure]).toEqual([[], [CLAUDE]]);
  put(OPS, `${NEXT}And French\n`);
  expect(saveNow(f, ref).unsure).toBeUndefined(); // gw's own by now
});

test("an older folder copied over a fresh clone: what it would replace is named before the yes", async () => {
  put(OPS, NOW);
  const f = await onGitHub(t.f);
  dana("main", OPS, OLD);
  hub.change("main", (at) => rmSync(join(at, "plays/acme/p-01/research.md")));
  const root = join(hub.dir, "clone");
  hub.git(["clone", "--quiet", hub.bare, root]);
  mkdirSync(join(root, ".greenware"));
  cpSync(join(f.root, ".greenware/secret"), join(root, ".greenware/secret"));
  for (const x of ["plays", "clients"]) cpSync(join(f.root, x), join(root, x), { recursive: true });
  const b = reload({ ...f, root });
  let shown: Sending;
  await expect(onGitHub(b, (s) => ((shown = s), false))).rejects.toThrow("Nothing was sent");
  expect(shown!.unsure).toEqual([OPS, "plays/acme/p-01/research.md"]);
  expect(sendingLines(shown!).join("\n")).toContain(`Replaced there by what is here, at the next save: ${OPS}, plays/acme/p-01/research.md. GitHub has another version`);
  // One that differs only after the lines were shown wasn't agreed to, so the save names it.
  const chosen = await onGitHub(b, () => (put("plays/acme/p-01/spec.md", "# Newer here\n", root), true));
  const r = saveNow(chosen, ref);
  expect(r.unsure).toEqual(["plays/acme/p-01/research.md", "plays/acme/p-01/spec.md"]);
  expect(onHub(BRANCH, OPS)).toBe(NOW);
}, 60_000);

/** A fresh clone with the signing secret, as another computer gets it. */
function cloned(f: Factory, name: string): Factory {
  const root = join(hub.dir, name);
  hub.git(["clone", "--quiet", hub.bare, root]);
  mkdirSync(join(root, ".greenware"));
  cpSync(join(f.root, ".greenware/secret"), join(root, ".greenware/secret"));
  return reload({ ...f, root });
}

for (const how of ["merge", "squash"] as const) test(`a clean clone isn't warned about a play's branch that is over (${how}), when a colleague changed main since`, async () => {
  put(OPS, NOW);
  const f = await onGitHub(t.f);
  put("plays/acme/p-01/spec.md", "# Newer\n");
  saveNow(f, ref);
  hub[how](BRANCH); // and the branch stays there
  dana("main", OPS, OLD);
  dana("main", "plays/acme/p-01/spec.md", "# Corrected\n");
  const b = cloned(f, "clone");
  let shown: Sending;
  const chosen = await onGitHub(b, (s) => ((shown = s), true));
  expect(shown!.unsure).toEqual([]);
  const r = saveNow(chosen, ref);
  expect([r.problem, r.left, r.unsure]).toEqual([undefined, undefined, undefined]);
  expect(onHub("main", OPS)).toBe(OLD);
  // One that does differ from what the save replaces is still named.
  put(OPS, NEXT, cloned(f, "older").root);
  await expect(onGitHub(reload({ ...f, root: join(hub.dir, "older") }), (s) => ((shown = s), false))).rejects.toThrow();
  expect(shown!.unsure).toEqual([OPS]);
}, 60_000);

test("a client removed here after cloning, before GitHub was chosen, is named and stays on GitHub", async () => {
  put("clients/globex/client.yaml", here("clients/acme/client.yaml")!.replaceAll("acme", "globex"));
  put("clients/globex/CLAUDE.md", "# Globex\n");
  const f = await onGitHub(t.f);
  const b = cloned(f, "clone");
  rmSync(join(b.root, "clients/globex"), { recursive: true });
  const chosen = await onGitHub(b);
  expect(saveFactoryFiles(chosen).onlyThere).toEqual(["globex"]);
  const lines: string[] = [];
  await cmdSave(chosen, { json: false, print: (l) => lines.push(l), emit: () => {} }, { create: false, confirm: false, all: false, files: true });
  expect(lines.join("\n")).toContain("Still on GitHub, and not in this folder: client globex. What is there stays");
  expect(onHub("main", "clients/globex/CLAUDE.md")).toBe("# Globex\n");
  if (hub.branches().includes("greenware-files")) expect(onHub("greenware-files", "clients/globex/CLAUDE.md")).toBe("# Globex\n");
  expect(saveFactoryFiles(f).onlyThere).toBeUndefined(); // where it still is
}, 60_000);

// ------------------------------------------------------------------------------------------------ a second computer that is behind

const cuts = (branch: string) => recipesIn(hub.file(branch, RECIPES)).map((x) => x.replace("audience.source.", ""));

test("a second computer that is behind doesn't put its older audience over a newer one", async () => {
  const f = await onGitHub(t.f);
  createPlay(f, "acme", "lookalikes again", { id: "p-02" });
  recipe(f, "p-01", "both", 1);
  saveNow(f, ref);
  hub.squash(BRANCH, true);
  const b = await secondComputer(f);
  recipe(f, "p-02", "both", 2);
  const taken = saveNow(f, second);
  expect(taken.left).toBeUndefined();
  // Replaced for a good reason, and said.
  expect(taken.replaced).toEqual([RECIPES]);
  expect(saveLine(taken)).toContain(`took the place of another play's in ${RECIPES}`);
  expect(newlyNotSent(f).join()).toContain(RECIPES);
  expect(newlyNotSent(f)).toEqual([]); // once
  hub.squash(playBranch(second), true);
  put(OPS, "from the second computer\n", b.root);
  const r = saveNow(b, ref);
  expect(r.left).toEqual([RECIPES]);
  expect(onHub(BRANCH, OPS)).toBe("from the second computer\n");
  hub.merge(BRANCH);
  expect(cuts("main")).toEqual(["both Cut 2 acme/p-02"]);
  // The person may still say this computer's is right.
  expect((await useMine(b)).text).toContain("Cut 1");
  expect((await useMine(b, { confirm: true })).code).toBe(0);
  expect(cuts(BRANCH)).toEqual(["both Cut 1 acme/p-01"]);
}, 60_000);

test("when two clocks can't say which audience is newer, GitHub's stays and is named", async () => {
  const f = await onGitHub(t.f);
  createPlay(f, "acme", "lookalikes again", { id: "p-02" });
  const at = "2026-01-01T00:00:00.000Z";
  const ahead = new Date(Date.now() + 86_400_000).toISOString();
  recipe(f, "p-02", "both", 1, at);
  saveNow(f, second);
  hub.squash(playBranch(second), true);
  for (const mine of [at, ahead, "not a time"]) {
    recipe(f, "p-01", "both", 2, mine);
    expect([mine, saveNow(f, ref).left]).toEqual([mine, [RECIPES]]);
    expect(cuts("main")).toEqual(["both Cut 1 acme/p-02"]);
    if (hub.branches().includes(BRANCH)) expect(cuts(BRANCH)).toEqual(["both Cut 1 acme/p-02"]);
  }
  recipe(f, "p-01", "both", 3);
  expect(saveNow(f, ref).left).toBeUndefined();
  expect(cuts(BRANCH)).toEqual(["both Cut 3 acme/p-01"]);
});

test("an older answer from a computer that is behind doesn't come after a newer one", async () => {
  const f = await onGitHub(t.f);
  createPlay(f, "acme", "lookalikes again", { id: "p-02" });
  const [older, newer] = [answer("p-01", 1), answer("p-02", 2)];
  put("clients/acme/answers.jsonl", newer);
  saveNow(f, second);
  hub.squash(playBranch(second), true);
  put("clients/acme/answers.jsonl", older);
  expect(saveNow(f, ref).left).toBeUndefined();
  expect(hub.file(BRANCH, "clients/acme/answers.jsonl")).toBe(older + newer);
});

test("a recipe edited by hand on this computer is never signed for GitHub", async () => {
  const f = await onGitHub(t.f);
  recipe(f, "p-01", "p-01", 1);
  saveNow(f, ref);
  put(RECIPES, here(RECIPES)!.replace("Cut 1", "Everyone"));
  put(OPS, NOW);
  const r = saveNow(f, ref);
  expect(r.problem).toBeUndefined();
  expect(saveLine(r)).toContain(`But ${RECIPES} was left out, because audience-recipes.json failed signature verification (edited by hand?). Restore that file from git, or delete it and plan again`);
  expect(newlyNotSent(f).join()).toContain(RECIPES);
  expect(listInbox(f).find((x) => x.kind === "unsaved")?.title).toContain(RECIPES);
  expect(onHub(BRANCH, OPS)).toBe(NOW);
  expect(cuts(BRANCH)).toEqual(["p-01 Cut 1 acme/p-01"]);
  // The same for a file that can't be read, and it is over once the file is gone.
  put(RECIPES, "{ broken");
  expect(saveNow(f, ref).recipesOut).toContain("isn't valid JSON");
  rmSync(join(f.root, RECIPES));
  expect(saveNow(f, ref).recipesOut).toBeUndefined();
});

// ------------------------------------------------------------------------------------------------ --use-mine

test("--use-mine sends only what was shown: a file that changes here meanwhile is shown again", async () => {
  const f = await onGitHub(t.f);
  put(OPS, NOW);
  saveNow(f, ref);
  dana(BRANCH, OPS, OLD);
  put(OPS, NEXT);
  expect((await useMine(f)).code).toBe(1);
  // It changes between being shown and being sent.
  const r = await useMine(f, { confirm: true }, (l) => l.includes("+In German") && put(OPS, "Nobody has seen this\n"));
  expect(r.code).toBe(1);
  expect(onHub(BRANCH, OPS)).toBe(OLD);
  expect(r.text).toContain(`${OPS} changed after it was shown, so that wasn't replaced`);
  expect(r.text).toContain("+Nobody has seen this");
  expect(r.text).toContain("gw save acme/p-01 --use-mine --confirm");
  expect((await useMine(f, { confirm: true })).code).toBe(0);
  expect(onHub(BRANCH, OPS)).toBe("Nobody has seen this\n");
  // The same for the shared files.
  recipe(f, "p-01", "p-01", 1);
  saveNow(f, ref);
  hub.change(BRANCH, (at) => put(RECIPES, here(RECIPES, at)!.replace("Cut 1", "Everyone"), at));
  recipe(f, "p-01", "p-01", 2);
  expect((await useMine(f)).text).toContain("Cut 2");
  const shared = await useMine(f, { confirm: true }, (l) => l.includes("+") && l.includes("Cut 2") && recipe(f, "p-01", "p-01", 3));
  expect(shared.code).toBe(1);
  expect(shared.text).toContain("Cut 3");
  expect(hub.file(BRANCH, RECIPES)).toContain("Everyone");
}, 60_000);

test("--use-mine says how many lines it doesn't show, and --full shows them all", async () => {
  const f = await onGitHub(t.f);
  put(OPS, NOW);
  saveNow(f, ref);
  dana(BRANCH, OPS, OLD);
  put(OPS, Array.from({ length: 300 }, (_, i) => `line ${i}\n`).join(""));
  const cut = await useMine(f);
  expect(cut.text).toContain("103 more lines of this file aren't shown. All of them: gw save acme/p-01 --use-mine --full");
  expect(cut.text).not.toContain("+line 299");
  expect(cut.text.indexOf("aren't shown")).toBeLessThan(cut.text.indexOf("--confirm"));
  const full = await useMine(f, { full: true });
  expect(full.text).toContain("+line 299");
  expect(full.text).not.toContain("aren't shown");
});

for (const how of ["edited", "unreadable"] as const) test(`--use-mine keeps the audiences this computer doesn't have, when the file was ${how} on GitHub`, async () => {
  const f = await onGitHub(t.f);
  createPlay(f, "acme", "lookalikes again", { id: "p-02" });
  recipe(f, "p-01", "p-01", 1);
  saveNow(f, ref);
  hub.squash(BRANCH, true);
  const b = await secondComputer(f);
  recipe(f, "p-02", "p-02", 2);
  saveNow(f, second);
  hub.squash(playBranch(second), true);
  hub.change("main", (at) => put(RECIPES, how === "edited" ? here(RECIPES, at)!.replace("Cut 1", "Everyone") : "{ broken", at));
  recipe(b, "p-01", "p-01", 3);
  expect(saveNow(b, ref).left).toEqual([RECIPES]);
  await useMine(b);
  const yes = await useMine(b, { confirm: true });
  expect([yes.code, yes.text]).toEqual([0, expect.any(String)]);
  expect(cuts(BRANCH)).toEqual(["p-01 Cut 3 acme/p-01", "p-02 Cut 2 acme/p-02"]);
  expect(verifyRecord(b.root, JSON.parse(hub.file(BRANCH, RECIPES)) as Record<string, unknown>)).toBe(true);
}, 60_000);

// ------------------------------------------------------------------------------------------------ in any order

const FILES = [OPS, "plays/acme/p-02/ops.md", CLAUDE] as const;
const FILES_BRANCH = "greenware-files";
const BRANCHES = ["main", BRANCH, playBranch(second), FILES_BRANCH];
const linesOf = (text: string | null) => (text ?? "").split("\n").filter(Boolean);
const lost = <T,>(from: Iterable<T>, to: Iterable<T>) => { const kept = new Set(to); return [...from].filter((x) => !kept.has(x)); };

const SEEDS = [4, 6, 7, 13, 30, 33]; // each fails on the code before the recheck
for (const seed of SEEDS) test(`whatever two computers and a colleague do, a save replaces no line it didn't send without naming the file (${seed})`, async () => {
  const next = dice(seed);
  const roll = (sides: number) => Math.floor((next(1 << 20) / (1 << 20)) * sides);
  createPlay(t.f, "acme", "another play", { id: "p-02" });
  for (const x of FILES) put(x, "start\n");
  recipe(t.f, "p-01", "both", 0); // the second computer has it, and won't hear of a newer one
  const a = await onGitHub(t.f);
  const b = await secondComputer(a);
  const roots = { a: a.root, b: b.root };
  const factory = { a, b };
  /** Every text a file ever had on a computer, sent or not, for the colleague to put back. */
  const texts = Object.fromEntries(FILES.map((x) => [x, ["start\n"]])) as Record<string, string[]>;
  /** Who put each line where it is on GitHub, and which lines a person took out there. */
  const by = new Map<string, string>();
  const out = new Set<string>();
  /** Every line the main branch ever had: one that left it is gone from the branches that join it too. */
  const onMain = new Set<string>();
  /** What a computer sent last of a file. */
  const last = new Map<string, string>(["a", "b"].flatMap((x) => FILES.map((y) => [`${x} ${y}`, "start"] as const)));
  const look = () => {
    const all = new Map<string, string[]>();
    for (const branch of BRANCHES) {
      for (const x of FILES) all.set(`${branch} ${x}`, linesOf(onHub(branch, x)));
      const r = onHub(branch, RECIPES);
      all.set(`${branch} ${RECIPES}`, r ? recipesIn(r) : []);
      all.set(`${branch} clients/acme/answers.jsonl`, linesOf(onHub(branch, "clients/acme/answers.jsonl")));
    }
    return all;
  };
  const steps: string[] = [];
  let n = 0;
  let before = look();
  for (const lines of before) for (const l of lines[1]) {
    by.set(`${lines[0]} ${l}`, "both"); // the copy knows what was sent before it was made
    if (lines[0].startsWith("main ")) onMain.add(`${lines[0]} ${l}`);
  }
  let merge: "p-01" | "p-02" | null = null;
  for (let i = 0; i < 16; i++) {
    const who = roll(2) ? "a" : "b";
    const [f, root] = [factory[who], roots[who]];
    const id: "p-01" | "p-02" = merge ?? (roll(2) ? "p-01" : "p-02");
    const own = id === "p-01" ? 0 : 1;
    const file: string = FILES[merge ? own : [own, own, 2][roll(3)]!]!;
    const branch = file === CLAUDE ? FILES_BRANCH : playBranch({ client: "acme", id });
    const place = roll(2) && hub.branches().includes(branch) ? branch : "main";
    const step: string = merge ? "squash" : ["save", "save", "save", "save", "commit", "refused", "dana adds", "dana puts back", "dana puts back", "dana takes out", "squash", "merge", "reset", "pull"][roll(14)]!;
    // Every other save is merged right away, so what a second computer doesn't know of adds up.
    merge = step === "save" && file !== CLAUDE && roll(2) ? id : null;
    steps.push(`${step} ${step.startsWith("dana") ? `${place} ` : `${who} `}${file}`);
    const at = `${steps.join("; ")}: `;
    const write = () => {
      const had = linesOf(here(file, root)).filter(() => roll(4) !== 0);
      const text = [...had, `${who} ${++n}`].join("\n") + "\n";
      put(file, text, root);
      texts[file]!.push(text);
      if (file === CLAUDE) return;
      if (roll(3)) recipe(f, id, roll(3) ? "both" : id, ++n);
      if (roll(3) === 0) put("clients/acme/answers.jsonl", `${here("clients/acme/answers.jsonl", root) ?? ""}${answer(id, ++n)}`, root);
    };
    let named: string[] = [];
    let actor = "github";
    if (step === "save" || step === "refused") {
      write();
      refusePushes(step === "refused");
      if (file === CLAUDE) {
        try {
          const s = saveFactoryFiles(f);
          named = [...s.left, ...(s.unsure ?? [])];
        } catch (e) {
          if (step === "save") throw e;
        }
      } else {
        const r = saveNow(f, { client: "acme", id });
        if (step === "save") expect(at + String(r.problem)).toBe(`${at}undefined`);
        named = [...(r.left ?? []), ...(r.replaced ?? []), ...(r.unsure ?? [])];
        for (const x of r.replaced ?? []) expect(at + String(r.left?.includes(x) ?? false)).toBe(`${at}false`);
      }
      refusePushes(false);
      // Nobody edits the pages gw writes beside the shared files, so none of them is anyone's change.
      expect(at + named.filter((x) => /(audiences|answers)\.md$/.test(x)).join()).toBe(at);
      actor = who;
    } else if (step === "commit") {
      write();
      commit(root);
    } else if (step === "dana adds") {
      dana(place, file, `${onHub(place, file) ?? ""}dana ${++n}\n`);
      actor = "dana";
    } else if (step === "dana puts back") {
      dana(place, file, texts[file]![roll(texts[file]!.length)]!);
      actor = "dana";
    } else if (step === "dana takes out") {
      dana(place, file, linesOf(onHub(place, file)).filter(() => roll(2)).join("\n") + "\n");
      actor = "dana";
    } else if (step === "squash" || step === "merge") {
      if (hub.branches().includes(branch)) try {
        if (step === "merge") hub.merge(branch);
        else hub.squash(branch, roll(2) === 0);
      } catch (e) {
        expect(String(e)).toContain("git merge"); // a conflict is a person's to settle
      }
    } else if (step === "reset") {
      hub.git(["fetch", "--quiet", "https://github.com/acme-gtm/factory.git", "main"], root);
      hub.git(["reset", "--quiet", "--mixed", "FETCH_HEAD"], root);
    } else {
      commit(root);
      try {
        hub.git(["pull", "--quiet", "--no-rebase", "--no-edit", "https://github.com/acme-gtm/factory.git", "main"], root);
        for (const x of FILES) texts[x]!.push(here(x, root) ?? "");
      } catch {
        hub.git(["merge", "--abort"], root);
      }
    }
    const after = look();
    for (const [key, lines] of after) {
      const [on, path] = key.split(" ") as [string, string];
      const old = before.get(key)!;
      const main = before.get(`main ${path}`)!;
      // What this line of history has now, against both it could stand on.
      const isNew = !before.get(`${on} ${FILES[0]}`)!.length && !old.length;
      const was = on === "main" ? old : isNew ? main : old;
      if (actor === who && lines.length + old.length && on !== "main") {
        for (const l of lost(was, lines)) {
          const whose = by.get(`${isNew ? "main" : on} ${path} ${l}`);
          const wasSent = last.get(`${who} ${path}`) === was.join("\n");
          const goneOnMain = onMain.has(`main ${path} ${l}`) && !main.includes(l);
          if (whose !== who && whose !== "both" && !wasSent && !goneOnMain && !named.includes(path)) throw new Error(`${at}${on} ${path} lost "${l}" of ${whose}, and gw named ${named.join() || "nothing"}`);
        }
        for (const l of lost(lines, was)) if (out.has(`${on} ${path} ${l}`) && !main.includes(l) && !named.includes(path)) throw new Error(`${at}${on} ${path} has "${l}" again, and gw named ${named.join() || "nothing"}`);
      }
      for (const l of lost(lines, old)) {
        const from = actor === "dana" ? "dana" : actor === "github" ? BRANCHES.map((x) => by.get(`${x} ${path} ${l}`)).find(Boolean) : main.includes(l) ? by.get(`main ${path} ${l}`) : who;
        by.set(`${key} ${l}`, from ?? "github");
        out.delete(`${key} ${l}`);
      }
      if (on === "main") for (const l of lines) onMain.add(`${key} ${l}`);
      if (actor === "dana") for (const l of lost(old, lines)) out.add(`${key} ${l}`);
    }
    if (step === "save" && !named.includes(file)) last.set(`${who} ${file}`, linesOf(here(file, root)).join("\n"));
    before = after;
  }
  // Every recipe on GitHub is still one this factory signed.
  for (const x of hub.branches()) if (hub.files(x).includes(RECIPES)) expect(verifyRecord(a.root, JSON.parse(hub.file(x, RECIPES)) as Record<string, unknown>)).toBe(true);
}, 90_000);
