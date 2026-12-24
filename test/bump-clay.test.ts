/**
 * scripts/bump-clay.ts on a throwaway git repository, a fake Clay CLI and a local skills archive (ORCHID-706): no
 * network and no login. Only the external processes and downloads are faked.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { bumpClay, type BumpOptions, committedFile, type ClayPin, installEnv, main, pinProblems, placeFiles, renderBump, review, versionMentions } from "../scripts/bump-clay.ts";
import { installClay } from "../scripts/clay-cli-watch.ts";
import { classify } from "../src/clay/classes.ts";
import { PACKAGE_ROOT } from "../src/core/factory.ts";

const OLD = "9.1.0";
const NEW = "9.2.0";
const OLD_COMMIT = "1".repeat(40);
const NEW_COMMIT = "2".repeat(40);

let tmp: string;
let root: string;
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "gw-bump-clay-test-"));
  root = join(tmp, "repo");
});
afterEach(() => rmSync(tmp, { recursive: true, force: true }));

const write = (path: string, text: string, mode?: number) => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text, mode ? { mode } : undefined);
};
const json = (value: unknown) => `${JSON.stringify(value, null, 2)}\n`;
const git = (...args: string[]) => {
  const r = Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "core.hooksPath=/dev/null", ...args], { cwd: root });
  expect(r.exitCode).toBe(0);
  return r.stdout.toString();
};

/** Leaf commands and their options. Groups are implied. */
type Commands = Record<string, string[]>;
const BEFORE: Commands = { whoami: [], "workflows list": ["--limit <n>"], "workflows retired": [] };
const AFTER: Commands = { whoami: [], "workflows list": ["--limit <n>", "--all"], "workflows frobnicate": [], "workflows widgets list": [], "app-accounts widget2": [] };

function paths(commands: Commands): string[] {
  return [...new Set(Object.keys(commands).flatMap((c) => c.split(" ").map((_, i, words) => words.slice(0, i + 1).join(" "))))].sort();
}

/** A fake `clay`: help for its commands (and a bare usage for any other), a refusal for the rest. It logs its environment. */
function fakeClay(version: string, commands: Commands, probe = "validation_error"): string {
  const all = paths(commands);
  const cases = ["", ...all].map((path) => {
    const prefix = path ? `${path} ` : "";
    const children = all.filter((c) => c.startsWith(prefix) && c !== path && !c.slice(prefix.length).includes(" ")).map((c) => (c === "whoami" ? "  whoami" : `  ${c.slice(prefix.length)}  Description.\n    More about it.`));
    const options = (commands[path] ?? []).map((o) => `  ${o}  Description.`);
    return `'${prefix}--help') cat <<'HELP'
Usage: clay${path ? ` ${path}` : ""} [options]
${options.length ? `\nOptions:\n${options.join("\n")}\n` : ""}${children.length ? `\nCommands:\n${children.join("\n")}\n` : ""}
HELP
;;`;
  });
  const bin = join(tmp, `clay-${version}`);
  write(bin, `#!/bin/sh
env >> '${tmp}/clay-env'
case "$*" in
--version) echo '${version}';;
${cases.join("\n")}
*--help) echo "Usage: clay \${*% --help} [options]";;
*) echo '{"error":{"code":"${probe}","message":"refused"}}' >&2; exit 2;;
esac
`, 0o755);
  return bin;
}

function archive(commit: string, cliMinVersion: string, skill = "SKILL.md"): { bytes: Uint8Array<ArrayBuffer>; sha256: string } {
  const stage = join(tmp, `stage-${commit}-${cliMinVersion}-${skill}`);
  write(join(stage, `agent-plugins-${commit}`, "clay/cli-min-version"), `${cliMinVersion}\n`);
  write(join(stage, `agent-plugins-${commit}`, "clay/skills/workflows", skill), "# Workflows\n");
  const tar = `${stage}.tar.gz`;
  expect(Bun.spawnSync(["tar", "-czf", tar, "-C", stage, `agent-plugins-${commit}`]).exitCode).toBe(0);
  const bytes = new Uint8Array(readFileSync(tar));
  return { bytes, sha256: new Bun.CryptoHasher("sha256").update(bytes).digest("hex") };
}

/** GitHub: every release tag is `commit`, whose archive is `bytes`. */
function github(commit: string, bytes: Uint8Array<ArrayBuffer>, requested: string[] = []): typeof fetch {
  return Object.assign(async (url: string | URL | Request) => {
    requested.push(String(url));
    if (String(url).includes("/git/ref/tags/clay-cli-v")) return Response.json({ object: { type: "commit", sha: commit } });
    if (String(url) === `https://codeload.github.com/clay-run/agent-plugins/tar.gz/${commit}`) return new Response(bytes);
    return new Response("not found", { status: 404 });
  }, { preconnect: fetch.preconnect });
}

const fakeInstall = (next: Commands = AFTER, probe?: string): BumpOptions["install"] => (version) => fakeClay(version, version === OLD ? BEFORE : next, probe);

/** A committed repository pinned to OLD, made by the same functions, plus docs and a test that name it. */
async function repository(): Promise<{ bytes: Uint8Array<ArrayBuffer>; pin: ClayPin }> {
  const { bytes, sha256 } = archive(OLD_COMMIT, "9.0.0");
  const pin: ClayPin = { cli: OLD, skills: { tag: `clay-cli-v${OLD}`, commit: OLD_COMMIT, sha256, cliMinVersion: "9.0.0" } };
  const commands = paths(BEFORE);
  write(join(root, "src/clay/pin.json"), json(pin));
  write(join(root, "src/clay/commands.json"), `${JSON.stringify({ source: "clay --help (@clay-run/cli)", version: OLD, count: commands.length, commands }, null, 1)}\n`);
  write(join(root, ".gitignore"), "knowledge/clay-official/cli-reference.md\n");
  write(join(root, "docs/install.mdx"), `Intro\nThe pin is ${OLD}.\n9.1 added a flag; 19.1.0, 9.1.01 and 9.10 are other numbers.\n`);
  write(join(root, "test/pin.test.ts"), `expect("${OLD}");\n`);
  write(join(root, "src/other.ts"), `// ${OLD}\n`);
  write(join(root, "fixtures/clay-cli/reference.md"), `# ${OLD}\n`);
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "before the twin recording");
  await bumpClay(OLD, { root, install: fakeInstall(), download: github(OLD_COMMIT, bytes) });
  git("add", ".");
  git("commit", "-qm", "pinned");
  return { bytes, pin };
}

/** The bump fails naming `step`, and the repository and its folders are as they were. */
async function expectNoChange(step: string, message: string, version: string, opts: BumpOptions): Promise<void> {
  const before = Bun.spawnSync(["find", ".", "-path", "./.git", "-prune", "-o", "-print"], { cwd: root }).stdout.toString();
  const error = await bumpClay(version, { root, ...opts }).then(() => null, (e: Error) => e);
  expect(error?.message).toStartWith(`Step failed: ${step}. `);
  expect(error?.message).toContain(message);
  expect(git("status", "--porcelain")).toBe("");
  expect(Bun.spawnSync(["find", ".", "-path", "./.git", "-prune", "-o", "-print"], { cwd: root }).stdout.toString()).toBe(before);
}

test("a bump for the pinned version changes nothing", async () => {
  const { bytes } = await repository();
  const r = await bumpClay(OLD, { root, install: fakeInstall(), download: github(OLD_COMMIT, bytes) });
  expect(r.written).toEqual([]);
  expect(git("status", "--porcelain")).toBe("");
  expect(renderBump(r)).toStartWith(`Clay CLI ${OLD}: already pinned`);
}, 30_000);

test("a bump moves the pin, catalog and twin recording together and reports what needs a person", async () => {
  await repository();
  const { bytes, sha256 } = archive(NEW_COMMIT, "9.2.0");
  const env = { CLAY_API_KEY: process.env.CLAY_API_KEY, CLAY_CONFIG_HOME: process.env.CLAY_CONFIG_HOME };
  process.env.CLAY_API_KEY = "a-login";
  process.env.CLAY_CONFIG_HOME = "/a-real-config";
  rmSync(join(tmp, "clay-env"));
  let r: Awaited<ReturnType<typeof bumpClay>>;
  try {
    r = await bumpClay(NEW, { root, install: fakeInstall(), download: github(NEW_COMMIT, bytes), skillsSha256: sha256 });
  } finally {
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  // No Clay variable of the shell's, and not its HOME, reaches the CLI.
  const seen = readFileSync(join(tmp, "clay-env"), "utf8");
  expect(seen).not.toContain("a-login");
  expect(seen).not.toContain("/a-real-config");
  expect(seen.split("\n")).not.toContain(`HOME=${process.env.HOME}`);

  expect(git("status", "--porcelain").trim().split("\n").map((l) => l.trim()).sort()).toEqual([
    `?? fixtures/twin/clay-${NEW}.json`, "M src/clay/commands.json", "M src/clay/pin.json",
  ]);
  expect(pinProblems(root)).toEqual([]);
  expect(JSON.parse(readFileSync(join(root, "src/clay/pin.json"), "utf8"))).toEqual({
    cli: NEW, skills: { tag: `clay-cli-v${NEW}`, commit: NEW_COMMIT, sha256, cliMinVersion: "9.2.0" },
  });
  const report = renderBump(r);
  expect(report).toContain("Added commands (5)\n- gated: clay app-accounts (clay app-accounts changes something outside a draft)\n");
  expect(report).toContain("- gated: clay app-accounts widget2 (clay app-accounts changes something outside a draft) **REVIEW: class inherited from a rule for a shorter command**\n");
  expect(report).toContain("- gated: clay workflows frobnicate (unclassified clay command (fail closed)) **REVIEW: no rule covers it**\n");
  expect(report).toContain("- gated: clay workflows widgets (clay workflows widgets needs a subcommand (fail closed))\n");
  expect(report).toContain("- read: clay workflows widgets list (read-only list) **REVIEW: class from its last word alone**\n");
  expect(report).toContain("Removed commands (1)\n- gated: clay workflows retired\n");
  expect(report).toContain("Commands with changed flags (1)\n- read: clay workflows list (read-only list): added --all **REVIEW: new or changed flag on a command stages may run**\n");
  expect(report).toContain("4 marked REVIEW");
  expect(report).toContain(`Docs and tests that still mention ${OLD} (3)\n- docs/install.mdx:2: The pin is ${OLD}.\n- docs/install.mdx:3: 9.1 added a flag`);
  expect(report).toContain("- test/pin.test.ts:1:");
  expect(report).not.toContain("src/other.ts");
}, 30_000);

test("a bump that fails at any step changes no file and names the step", async () => {
  const { bytes } = await repository();
  const install = fakeInstall();
  const next = archive(NEW_COMMIT, "9.2.0");
  const requested: string[] = [];
  // A new commit has no known checksum: nothing is downloaded until one is given.
  await expectNoChange(`Find the Clay skills release clay-cli-v${NEW}`, "--skills-sha256", NEW, { install, download: github(NEW_COMMIT, next.bytes, requested) });
  expect(requested.filter((u) => u.includes("codeload"))).toEqual([]);
  await expectNoChange(`Find the Clay skills release clay-cli-v${NEW}`, "already holds", NEW, { install, download: github(OLD_COMMIT, bytes), skillsSha256: next.sha256 });
  // Wrong bytes for the pinned commit, and for a given checksum; the bytes aren't an archive, so reading them would fail differently.
  await expectNoChange("Check the Clay skills archive", "has SHA-256", NEW, { install, download: github(OLD_COMMIT, new TextEncoder().encode("not an archive")) });
  await expectNoChange("Check the Clay skills archive", "has SHA-256", NEW, { install, download: github(NEW_COMMIT, bytes), skillsSha256: next.sha256 });
  const newer = archive(NEW_COMMIT, "9.3.0");
  await expectNoChange("Check the Clay skills archive", `needs Clay CLI 9.3.0 or later, not ${NEW}`, NEW, { install, download: github(NEW_COMMIT, newer.bytes), skillsSha256: newer.sha256 });

  const empty = archive(NEW_COMMIT, "9.2.0", "README.md");
  await expectNoChange("Check the Clay skills archive", "has no skill files", NEW, { install, download: github(NEW_COMMIT, empty.bytes), skillsSha256: empty.sha256 });

  const download = github(OLD_COMMIT, bytes);
  await expectNoChange(`Install Clay CLI ${NEW}`, "no network", NEW, { download, install: () => { throw new Error("no network"); } });
  await expectNoChange("Generate the command catalog", `reports ${OLD}, not ${NEW}`, NEW, { download, install: () => fakeClay(OLD, BEFORE) });
  await expectNoChange("Generate the command catalog", 'from this line of the help for clay workflows: "widget_list', NEW, { download, install: fakeInstall({ ...AFTER, "workflows widget_list": [] }) });
  await expectNoChange("Record the twin", "was not a pre-network validation error", NEW, { download, install: fakeInstall(AFTER, "auth_required") });
  // Something in the way of the last file: the ones before it aren't written either.
  mkdirSync(join(root, `fixtures/twin/clay-${NEW}.json`));
  await expectNoChange("Put the files in place", "EISDIR", NEW, { download, install });
}, 60_000);

test("placing files puts back the ones already written when a later one fails", () => {
  const from = join(tmp, "from");
  for (const [file, text] of [["a", "new"], ["b", "new"], ["c", "new"]]) write(join(from, file!), text!);
  write(join(root, "a"), "old");
  write(join(root, "c"), "old");
  let calls = 0;
  const failThird: typeof renameSync = (a, b) => {
    if (++calls === 3) throw new Error("disk full");
    renameSync(a, b);
  };
  expect(() => placeFiles(from, root, ["a", "b", "c"], failThird)).toThrow("disk full");
  expect(readdirSync(root).sort()).toEqual(["a", "c"]);
  expect(readFileSync(join(root, "a"), "utf8")).toBe("old");
  expect(placeFiles(from, root, ["a", "b", "c"])).toEqual(["a", "b", "c"]);
  expect(placeFiles(from, root, ["a", "b", "c"])).toEqual([]);
});

test("the pin check names the file that disagrees", () => {
  const { cli } = JSON.parse(readFileSync(join(PACKAGE_ROOT, "src/clay/pin.json"), "utf8")) as ClayPin;
  const twin = `fixtures/twin/clay-${cli}.json`;
  const files = ["src/clay/pin.json", "src/clay/commands.json", twin];
  const problemsAfter = (file: string, change: (value: any) => void) => {
    const copy = mkdtempSync(join(tmp, "copy-"));
    for (const f of files) {
      mkdirSync(dirname(join(copy, f)), { recursive: true });
      cpSync(join(PACKAGE_ROOT, f), join(copy, f));
    }
    const value = JSON.parse(readFileSync(join(copy, file), "utf8"));
    change(value);
    writeFileSync(join(copy, file), json(value));
    return pinProblems(copy).join("\n");
  };
  expect(problemsAfter("src/clay/pin.json", () => {})).toBe("");
  expect(problemsAfter("src/clay/commands.json", (c) => { c.version = "0.0.1"; })).toContain("src/clay/commands.json is Clay CLI 0.0.1's");
  expect(problemsAfter(twin, (t) => { t.version = "0.0.1"; })).toContain(`${twin} is a recording of Clay CLI 0.0.1`);
  const moved = problemsAfter("src/clay/pin.json", (p) => { p.cli = "999.0.0"; });
  expect(moved).toContain("src/clay/pin.json pins 999.0.0");
  expect(moved).toContain("fixtures/twin/clay-999.0.0.json is missing");
  expect(problemsAfter("src/clay/pin.json", (p) => { p.skills.cliMinVersion = "999.0.0"; })).toContain("src/clay/pin.json: the Clay skills");
  expect(problemsAfter("src/clay/pin.json", (p) => { p.skills.sha256 = "short"; })).toContain("src/clay/pin.json");
});

test("a second run, after a complete or a half-placed one, still reports the changes since the last commit", async () => {
  await repository();
  const { bytes, sha256 } = archive(NEW_COMMIT, "9.2.0");
  const run = () => bumpClay(NEW, { root, install: fakeInstall(), download: github(NEW_COMMIT, bytes), skillsSha256: sha256 });
  const first = await run();
  expect(first.diff.added).toHaveLength(5);
  const status = git("status", "--porcelain");
  const again = await run();
  expect({ ...again, written: [] }).toEqual({ ...first, written: [] });
  expect(again.written).toEqual([]);
  expect(renderBump(again)).toContain(`Clay CLI ${OLD} → ${NEW}\nClay skills clay-cli-v${NEW} at ${NEW_COMMIT.slice(0, 7)} (new commit: review its changes)`);
  expect(renderBump(again)).toContain("Nothing is committed.");

  // Killed between renames: the pin moved, the rest didn't.
  git("checkout", "-q", "--", "src/clay/commands.json");
  rmSync(join(root, `fixtures/twin/clay-${NEW}.json`));
  const resumed = await run();
  expect({ ...resumed, written: [] }).toEqual({ ...first, written: [] });
  expect(resumed.written).toEqual(["src/clay/commands.json", `fixtures/twin/clay-${NEW}.json`]);
  expect(git("status", "--porcelain")).toBe(status);
}, 60_000);

test("without git, or a commit that has the pin, a bump says so", async () => {
  mkdirSync(root);
  const install = () => { throw new Error("reached the install"); };
  await expect(bumpClay(NEW, { root, install })).rejects.toThrow(/^Step failed: Read the committed pin\. Could not read src\/clay\/pin\.json from the last commit \(.+\)\. Run this in a git checkout whose HEAD has that file/);
  git("init", "-q");
  expect(() => committedFile(root, "src/clay/pin.json")).toThrow("Could not read src/clay/pin.json from the last commit");
  // A child process with an empty PATH: git can't be found.
  const script = `const { committedFile } = await import(${JSON.stringify(join(PACKAGE_ROOT, "scripts/bump-clay.ts"))});
try { committedFile(${JSON.stringify(root)}, "a.json"); } catch (e) { console.log(e.message); }`;
  const r = Bun.spawnSync([process.execPath, "-e", script], { cwd: tmp, env: { HOME: tmp, PATH: join(tmp, "nothing") } });
  expect(r.stdout.toString()).toStartWith("Could not run git to read the committed a.json");
});

test("a class is only taken as reviewed when a rule names the exact command", () => {
  const catalog = new Set(["app-accounts", "app-accounts widget2", "app-accounts widget2 list", "folders", "folders create", "sequences", "sequences pause", "workflows", "workflows widget2"]);
  const why = (path: string) => review(path, catalog).review;
  expect(why("folders create")).toBeNull();
  expect(why("sequences pause")).toBeNull(); // its own rule comes after the one for the whole group
  expect(why("app-accounts widget2")).toBe("class inherited from a rule for a shorter command");
  expect(why("app-accounts widget2 list")).toBe("class from its last word alone");
  expect(why("workflows widget2")).toBe("no rule covers it");
  expect(why("workflows")).toBeNull(); // a bare group runs nothing
  // A digit in a name is part of it: the command is classed as itself, not as its group.
  expect(classify(["workflows", "widget2", "wf_1"], catalog).path).toEqual(["workflows", "widget2"]);
});

test("a new or changed flag is marked only on a command stages may run", () => {
  const change = (path: string, cls: string, flags: object) => ({ path, cls, added: [], removed: [], changed: [], ...flags });
  const report = renderBump({
    from: OLD, skillsMoved: false, commands: ["folders create", "workflows list", "workflows publish"], mentions: [], written: [],
    pin: { cli: NEW, skills: { tag: `clay-cli-v${NEW}`, commit: OLD_COMMIT, sha256: "0".repeat(64), cliMinVersion: NEW } },
    diff: { from: OLD, to: NEW, added: [], removed: [], flags: [
      change("workflows list", "read", { added: ["--all"] }),
      change("workflows list", "read", { changed: [{ flag: "--limit", from: "--limit <n>", to: "--limit [n]" }] }),
      change("workflows list", "read", { removed: ["--old"] }),
      change("workflows publish", "gated", { added: ["--now"] }),
      change("credits top-up", "never", { added: ["--now"] }),
    ] },
  } as Parameters<typeof renderBump>[0]);
  const lines = report.split("\n").filter((l) => l.startsWith("- ") && l.includes("--"));
  expect(lines.map((l) => l.includes("**REVIEW: new or changed flag on a command stages may run**"))).toEqual([true, true, false, false, false]);
  expect(report).toContain("2 marked REVIEW");
});

test("a command added under publish-as-function isn't taken as reviewed", () => {
  const catalog = new Set(["workflows", "workflows groups", "workflows groups publish-as-function", "workflows groups publish-as-function undo"]);
  expect(review("workflows groups publish-as-function", catalog).review).toBeNull();
  expect(review("workflows groups publish-as-function undo", catalog).review).toBe("class inherited from a rule for a shorter command");
  expect(classify(["workflows", "groups", "publish-as-function", "undo"], catalog).cls).toBe("gated");
});

test("a patch release is matched only in full", () => {
  write(join(root, "docs/a.md"), "1.31.1\n1.31\n1.31.10\nv1.31.1.\n");
  git("init", "-q");
  git("add", ".");
  expect(versionMentions(root, "1.31.1")).toEqual(["docs/a.md:1: 1.31.1", "docs/a.md:4: v1.31.1."]);
});

test("the install runs without lifecycle scripts, with a temporary HOME and none of the shell's logins", () => {
  const bun = join(tmp, "bun");
  write(bun, `#!/bin/sh\nenv > '${tmp}/env'\necho "$*" > '${tmp}/args'\nmkdir -p node_modules/@clay-run/cli/dist && : > node_modules/@clay-run/cli/dist/index.js\n`, 0o755);
  const env = installEnv("/tmp-home", { PATH: process.env.PATH, HOME: "/real", CLAY_API_KEY: "a-login", NPM_TOKEN: "a-token", HTTPS_PROXY: "http://proxy" });
  expect(env).toEqual({ PATH: process.env.PATH, HOME: "/tmp-home", HTTPS_PROXY: "http://proxy" });
  expect(existsSync(installClay(NEW, join(tmp, "cli"), bun, env))).toBe(true);
  expect(readFileSync(join(tmp, "args"), "utf8")).toBe(`add --exact --ignore-scripts @clay-run/cli@${NEW}\n`);
  const seen = readFileSync(join(tmp, "env"), "utf8");
  expect(seen).toContain("HOME=/tmp-home\n");
  expect(seen).not.toMatch(/a-login|a-token|\/real/);
});

test("the command refuses anything but an exact version and a full checksum", async () => {
  const error = spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const argv of [[], ["latest"], ["v1.39.0"], ["1.39.0", "--force"], ["1.39.0", "--skills-sha256", "abc"], ["1.39.0", "--skills-sha256"]]) {
      expect(await main(argv, { root, install: () => { throw new Error("reached the install"); } })).toBe(2);
    }
    expect(error.mock.calls.every(([line]) => String(line).startsWith("Usage: "))).toBe(true);
  } finally {
    error.mockRestore();
  }
});
