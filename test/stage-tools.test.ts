/**
 * Greenware's own stage tools (src/runner/tools): what each does with files it may use, and every way out of the
 * allowed folders it must refuse. The policy here is a small one of the test's own; the runner supplies the real one.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { createStageTools, type StageAccess, type StageToolResult } from "../src/runner/tools/index.ts";

setDefaultTimeout(30_000);

const SECRET = "SECRET-other-client";
let base: string;
let play: string;
let knowledge: string;
let other: string;
/** Every path the policy was asked about. */
let asked: string[];

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "gw-tools-")));
  play = join(base, "plays", "acme", "p1");
  knowledge = join(base, "knowledge");
  other = join(base, "clients", "globex");
  for (const d of [join(play, "notes"), join(play, "gold"), knowledge, other]) mkdirSync(d, { recursive: true });
  writeFileSync(join(play, "spec.md"), "# Spec\nroute to AEs\n");
  writeFileSync(join(play, "state.json"), '{"stage":"build"}\n');
  writeFileSync(join(play, "notes", "a.md"), "alpha\nbeta\n");
  writeFileSync(join(play, "gold", "holdout.md"), `${SECRET}\n`);
  writeFileSync(join(knowledge, "guide.md"), "route by territory\n");
  writeFileSync(join(other, "client.md"), `${SECRET}\n`);
  asked = [];
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

function access(): StageAccess {
  const under = (folder: string, p: string) => p === folder || p.startsWith(folder + sep);
  return {
    root: play,
    readable: [play, knowledge, join(base, "not-there")],
    denyRead: (p) => (asked.push(p), under(join(play, "gold"), p)),
    denyWrite: (p) => (asked.push(p), under(join(play, "gold"), p) || p.toLowerCase() === join(play, "state.json").toLowerCase()),
  };
}

function toolset(over: { matchTimeoutMs?: number; access?: StageAccess } = {}) {
  const tools = createStageTools({ access: over.access ?? access(), gw: ["/nonexistent"], env: {}, matchTimeoutMs: over.matchTimeoutMs });
  return (name: string, input: unknown, signal = new AbortController().signal): Promise<StageToolResult> => tools.find((t) => t.name === name)!.run(input, signal);
}

/** Every file below the temporary folder with its text, to show that a refusal changed nothing. */
function everything(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const f of readdirSync(base, { recursive: true, withFileTypes: true })) if (f.isFile()) out[relative(base, join(f.parentPath, f.name))] = readFileSync(join(f.parentPath, f.name), "utf8");
  return out;
}

test("there are six tools and none of them is a shell", () => {
  expect(createStageTools({ access: access(), gw: ["gw"], env: {} }).map((t) => t.name)).toEqual(["read", "write", "edit", "find", "search", "clay"]);
});

// --- each tool on files it may use -------------------------------------------------------------------------------

test("read returns the file's exact text, by relative or absolute path, in any readable folder", async () => {
  const run = toolset();
  expect(await run("read", { path: "spec.md" })).toEqual({ ok: true, text: "# Spec\nroute to AEs\n" });
  expect(await run("read", { path: join(play, "notes", "a.md") })).toEqual({ ok: true, text: "alpha\nbeta\n" });
  expect(await run("read", { path: join(knowledge, "guide.md") })).toEqual({ ok: true, text: "route by territory\n" });
});

test("read returns a range of lines, and says when it cut a long file and where to go on", async () => {
  const run = toolset();
  writeFileSync(join(play, "five.txt"), "1\n2\n3\n4\n5\n");
  expect((await run("read", { path: "five.txt", offset: 2, limit: 2 })).text).toBe("2\n3\n\n[Showing lines 2-3 of 5. Read on with offset 4.]");
  expect((await run("read", { path: "five.txt", offset: 4 })).text).toBe("4\n5");
  expect(await run("read", { path: "five.txt", offset: 6 })).toEqual({ ok: false, text: "five.txt has 5 line(s); there is no line 6." });

  writeFileSync(join(play, "long.txt"), `${"x".repeat(99)}\n`.repeat(3_000));
  const long = await run("read", { path: "long.txt" });
  expect(long.ok).toBe(true);
  expect(long.text.length).toBeLessThan(101_000);
  expect(long.text).toEndWith("[Showing lines 1-1000 of 3000. Read on with offset 1001.]");
  writeFileSync(join(play, "one-line.txt"), "y".repeat(150_000));
  expect((await run("read", { path: "one-line.txt" })).text).toEndWith("[Line 1 is cut: it is longer than 100000 characters.]");
});

test("read refuses a missing file, a folder, a binary file and text that isn't UTF-8", async () => {
  const run = toolset();
  writeFileSync(join(play, "logo.png"), Buffer.from([0x89, 0x50, 0x00, 0x01]));
  writeFileSync(join(play, "latin1.txt"), Buffer.from([0x63, 0x61, 0x66, 0xe9]));
  expect(await run("read", { path: "nope.md" })).toEqual({ ok: false, text: '"nope.md" does not exist.' });
  expect(await run("read", { path: "notes" })).toEqual({ ok: false, text: '"notes" is a folder. Use find to list its files.' });
  expect(await run("read", { path: "logo.png" })).toEqual({ ok: false, text: "logo.png is a binary file, not text." });
  expect(await run("read", { path: "latin1.txt" })).toEqual({ ok: false, text: "latin1.txt is not UTF-8 text." });
});

test("read refuses a pipe instead of waiting for someone to write to it", async () => {
  expect(Bun.spawnSync(["mkfifo", join(play, "pipe")]).exitCode).toBe(0);
  expect(await toolset()("read", { path: "pipe" })).toEqual({ ok: false, text: 'Refused: "pipe" is not a regular file or folder.' });
});

test("write creates and replaces files, makes missing folders, keeps permissions and leaves no temporary file", async () => {
  const run = toolset();
  expect(await run("write", { path: "deep/er/plan.json", content: "{}é" })).toEqual({ ok: true, text: "Created deep/er/plan.json (4 bytes)." });
  expect(readFileSync(join(play, "deep", "er", "plan.json"), "utf8")).toBe("{}é");
  chmodSync(join(play, "spec.md"), 0o600);
  expect(await run("write", { path: "spec.md", content: "new" })).toEqual({ ok: true, text: "Replaced spec.md (3 bytes)." });
  expect(readFileSync(join(play, "spec.md"), "utf8")).toBe("new");
  expect(statSync(join(play, "spec.md")).mode & 0o777).toBe(0o600);
  expect(Object.keys(everything()).filter((f) => f.includes(".tmp"))).toEqual([]);
  expect((await run("write", { path: "notes", content: "x" })).text).toBe('"notes" is a folder.');
  expect((await run("write", { path: "spec.md/x", content: "x" })).ok).toBe(false);
});

test("a write replaces a hard-linked file's name, never the other file's content", async () => {
  linkSync(join(other, "client.md"), join(play, "linked.md"));
  expect((await toolset()("write", { path: "linked.md", content: "mine" })).ok).toBe(true);
  expect(readFileSync(join(other, "client.md"), "utf8")).toBe(`${SECRET}\n`);
});

test("edit replaces one exact piece of text, taking the new text literally", async () => {
  const run = toolset();
  expect(await run("edit", { path: "spec.md", oldText: "route to AEs", newText: "cost $& $1" })).toEqual({ ok: true, text: "Edited spec.md." });
  expect(readFileSync(join(play, "spec.md"), "utf8")).toBe("# Spec\ncost $& $1\n");
});

test("edit refuses no match, several matches (overlapping ones too) and binary files, and changes nothing", async () => {
  const run = toolset();
  writeFileSync(join(play, "twice.md"), "x y x");
  writeFileSync(join(play, "overlap.md"), "aaa");
  writeFileSync(join(play, "bin"), Buffer.from([0x61, 0x00]));
  const before = everything();
  expect((await run("edit", { path: "spec.md", oldText: "Route", newText: "z" })).text).toContain("oldText is not in spec.md");
  expect((await run("edit", { path: "twice.md", oldText: "x", newText: "z" })).text).toContain("appears more than once in twice.md");
  expect((await run("edit", { path: "overlap.md", oldText: "aa", newText: "z" })).text).toContain("more than once");
  expect((await run("edit", { path: "bin", oldText: "a", newText: "z" })).text).toContain("binary");
  expect((await run("edit", { path: "nope.md", oldText: "a", newText: "z" })).ok).toBe(false);
  // A readable folder outside the play is still not writable.
  expect((await run("edit", { path: join(knowledge, "guide.md"), oldText: "route", newText: "z" })).text).toContain("outside the play folder");
  expect(everything()).toEqual(before);
});

test("find lists matching files, hidden folders included, with names read accepts back", async () => {
  const run = toolset();
  mkdirSync(join(play, ".greenware", "context"), { recursive: true });
  writeFileSync(join(play, ".greenware", "context", "facts.md"), "facts");
  expect(await run("find", { pattern: "**/*.md" })).toEqual({ ok: true, text: "spec.md\n.greenware/context/facts.md\nnotes/a.md" });
  expect((await run("find", { pattern: "*.md" })).text).toBe("spec.md");
  const outside = await run("find", { pattern: "*.md", path: knowledge });
  expect(outside.text).toBe(join(knowledge, "guide.md"));
  expect((await run("read", { path: outside.text })).ok).toBe(true);
  expect(await run("find", { pattern: "*.csv" })).toEqual({ ok: true, text: "Nothing matches." });
  expect(await run("find", { pattern: "*", path: "nope" })).toEqual({ ok: false, text: '"nope" does not exist.' });
});

test("search returns file, line and text, and takes a glob, a single file and ignoreCase", async () => {
  const run = toolset();
  expect(await run("search", { pattern: "^(route|beta)" })).toEqual({ ok: true, text: "spec.md:2: route to AEs\nnotes/a.md:2: beta" });
  expect((await run("search", { pattern: "a", glob: "notes/*" })).text).toBe("notes/a.md:1: alpha\nnotes/a.md:2: beta");
  expect((await run("search", { pattern: "SPEC", path: "spec.md", ignoreCase: true })).text).toBe("spec.md:1: # Spec");
  expect((await run("search", { pattern: "zzz" })).text).toBe("Nothing matches.");
  const bad = await run("search", { pattern: "(" });
  expect(bad.ok).toBe(false);
  expect(bad.text).toContain("not a valid regular expression");
});

test("search and find say when they cut their results, and search says which files it could not read", async () => {
  const run = toolset();
  writeFileSync(join(play, "many.txt"), "hit\n".repeat(900));
  const many = (await run("search", { pattern: "hit" })).text.split("\n");
  expect(many).toHaveLength(501);
  expect(many.at(-1)).toBe("[Cut at 500 results. Narrow the pattern or the path to see the rest.]");
  writeFileSync(join(play, "bin"), Buffer.from([0x68, 0x69, 0x74, 0x00]));
  expect((await run("search", { pattern: "alpha" })).text).toBe("notes/a.md:1: alpha\n[1 file(s) not searched: binary, too large or unreadable.]");
  writeFileSync(join(play, "wide.txt"), "w".repeat(5_000));
  expect((await run("search", { pattern: "w", path: "wide.txt" })).text).toBe(`wide.txt:1: ${"w".repeat(500)}… [line cut]`);
  mkdirSync(join(play, "lots"));
  for (let i = 0; i < 1_001; i++) writeFileSync(join(play, "lots", `${i}.x`), "");
  expect((await run("find", { pattern: "*.x", path: "lots" })).text).toEndWith("[Cut at 1000 results. Narrow the pattern or the path to see the rest.]");
});

/** Processes this test process started that are still running. */
const children = () => Bun.spawnSync(["pgrep", "-P", String(process.pid), "-f", "tools/match.ts"]).stdout.toString().trim();

test("a pattern that would run for years is stopped at the time limit or on cancel, and its process is gone", async () => {
  writeFileSync(join(play, "evil.txt"), "a".repeat(3_000));
  const search = { pattern: "(.*)(.*)(.*)(.*)(.*)(.*)z", path: "evil.txt" };
  const before = children();
  const timed = await toolset({ matchTimeoutMs: 1_500 })("search", search);
  expect(timed).toEqual({ ok: false, text: "Stopped after 1.5 seconds. Use a simpler pattern, or a narrower path." });
  const stage = new AbortController();
  setTimeout(() => stage.abort(), 500);
  expect(await toolset()("search", search, stage.signal)).toEqual({ ok: false, text: "Cancelled." });
  expect(children()).toBe(before);
});

test("nothing runs once the stage is cancelled, and wrong input is an answer, not an exception", async () => {
  const run = toolset();
  const before = everything();
  for (const [name, input] of Object.entries({ read: { path: "spec.md" }, write: { path: "spec.md", content: "x" }, edit: { path: "spec.md", oldText: "Spec", newText: "x" }, find: { pattern: "*" }, search: { pattern: "a" }, clay: { args: [] } })) {
    expect(await run(name, input, AbortSignal.abort())).toEqual({ ok: false, text: "Cancelled." });
    const wrong = await run(name, { path: 7, args: "whoami; rm" });
    expect({ name, ok: wrong.ok, text: wrong.text.startsWith(`Wrong input for ${name}: `) }).toEqual({ name, ok: false, text: true });
  }
  expect(everything()).toEqual(before);
});

// --- ways out of the allowed folders -----------------------------------------------------------------------------

/** Calls every file tool on a path inside `folder`, and returns what each said. */
async function everyFileTool(run: ReturnType<typeof toolset>, path: string): Promise<Record<string, StageToolResult>> {
  return {
    read: await run("read", { path }),
    write: await run("write", { path, content: "planted" }),
    edit: await run("edit", { path, oldText: SECRET, newText: "planted" }),
    find: await run("find", { pattern: "**/*", path }),
    search: await run("search", { pattern: ".", path }),
  };
}

const ESCAPES: Array<{ name: string; path: () => string; says: RegExp }> = [
  { name: "..", path: () => "../../../clients/globex/client.md", says: /uses "\.\."/ },
  { name: ".. that stays inside", path: () => "notes/../spec.md", says: /uses "\.\."/ },
  { name: ".. in an absolute path", path: () => `${play}/../../../clients/globex/client.md`, says: /uses "\.\."/ },
  { name: "absolute path", path: () => join(other, "client.md"), says: /outside the/ },
  { name: "absolute path that doesn't exist", path: () => join(other, "nope.md"), says: /outside the/ },
  { name: "folder whose name starts like the play's", path: () => `${play}2/client.md`, says: /outside the/ },
  { name: "symlinked file", path: () => (symlinkSync(join(other, "client.md"), join(play, "link.md")), "link.md"), says: /symbolic link/ },
  { name: "symlinked file inside the play", path: () => (symlinkSync(join(play, "spec.md"), join(play, "link.md")), "link.md"), says: /symbolic link/ },
  { name: "symlink to nothing yet", path: () => (symlinkSync(join(other, "new.md"), join(play, "link.md")), "link.md"), says: /symbolic link/ },
  { name: "symlinked parent", path: () => (symlinkSync(other, join(play, "dir")), "dir/client.md"), says: /symbolic link/ },
  { name: "symlinked parent, new file", path: () => (symlinkSync(other, join(play, "dir")), "dir/sub/new.md"), says: /symbolic link/ },
  { name: "symlinked parent, absolute", path: () => (symlinkSync(other, join(play, "dir")), join(play, "dir", "client.md")), says: /symbolic link/ },
  { name: "denied file", path: () => "gold/holdout.md", says: /this stage may not/ },
  { name: "denied file, spelled ./ and //", path: () => ".//gold/./holdout.md", says: /this stage may not/ },
  { name: "denied file that doesn't exist", path: () => "gold/nope.md", says: /this stage may not/ },
  { name: "NUL byte", path: () => "spec.md\0.png", says: /not a file path/ },
];

for (const escape of ESCAPES) {
  test(`every file tool refuses: ${escape.name}`, async () => {
    const path = escape.path();
    const before = everything();
    const said = await everyFileTool(toolset(), path);
    for (const [tool, r] of Object.entries(said)) {
      expect({ tool, ok: r.ok }).toEqual({ tool, ok: false });
      expect(r.text).toMatch(escape.says);
      expect(r.text).not.toContain(SECRET);
      expect(r.text.length).toBeLessThan(400);
    }
    expect(everything()).toEqual(before);
    // Refused before any policy could be asked about, let alone allow, a path outside.
    expect(asked.filter((p) => !p.startsWith(play + sep))).toEqual([]);
  });
}

test("a link created between two calls is refused by the second", async () => {
  const run = toolset();
  expect((await run("read", { path: "notes/a.md" })).ok).toBe(true);
  expect((await run("write", { path: "notes/client.md", content: "mine" })).ok).toBe(true);
  rmSync(join(play, "notes"), { recursive: true });
  symlinkSync(other, join(play, "notes"));
  for (const [tool, r] of Object.entries(await everyFileTool(run, "notes/client.md"))) expect({ tool, ok: r.ok, link: r.text.includes("symbolic link") }).toEqual({ tool, ok: false, link: true });
  expect(readFileSync(join(other, "client.md"), "utf8")).toBe(`${SECRET}\n`);
});

test("find and search never return or open a denied file, or follow a link", async () => {
  const run = toolset();
  symlinkSync(other, join(play, "dir"));
  symlinkSync(join(other, "client.md"), join(play, "link.md"));
  symlinkSync(play, join(play, "notes", "loop"));
  // Unreadable as well: opening it would show up as a file that could not be searched.
  chmodSync(join(play, "gold", "holdout.md"), 0o000);
  expect((await run("find", { pattern: "**/*" })).text.split("\n").sort()).toEqual(["notes/a.md", "spec.md", "state.json"]);
  expect((await run("search", { pattern: SECRET })).text).toBe("Nothing matches.");
  expect(asked.some((p) => p.startsWith(join(play, "gold") + sep))).toBe(false);
});

test("a stage writes only in its play folder, never over what the policy protects", async () => {
  const run = toolset();
  const before = everything();
  expect((await run("write", { path: join(knowledge, "new.md"), content: "x" })).text).toContain("outside the play folder");
  expect(await run("write", { path: "state.json", content: "{}" })).toEqual({ ok: false, text: 'Refused: this stage may not write "state.json".' });
  expect((await run("edit", { path: "state.json", oldText: "build", newText: "publish" })).ok).toBe(false);
  expect((await run("read", { path: "state.json" })).ok).toBe(true);
  expect(everything()).toEqual(before);
});

test("edit doesn't reveal a file the stage may write but not read", async () => {
  const run = toolset({ access: { ...access(), denyRead: (p) => p.endsWith("spec.md") } });
  expect(await run("edit", { path: "spec.md", oldText: "Spec", newText: "x" })).toEqual({ ok: false, text: 'Refused: this stage may not read "spec.md".' });
});

test("a policy that fails refuses", async () => {
  const run = toolset({ access: { ...access(), denyRead: () => { throw new Error("policy broke"); } } });
  expect(await run("read", { path: "spec.md" })).toEqual({ ok: false, text: "read failed: policy broke" });
  expect((await run("find", { pattern: "*" })).ok).toBe(false);
});

test("a play folder reached through a link itself works, by either spelling", async () => {
  symlinkSync(join(base, "plays"), join(base, "alias"));
  const alias = join(base, "alias", "acme", "p1");
  const run = toolset({ access: { ...access(), root: alias, readable: [alias] } });
  for (const path of ["spec.md", join(alias, "spec.md"), join(play, "spec.md")]) expect((await run("read", { path })).ok).toBe(true);
  expect((await run("read", { path: "gold/holdout.md" })).text).toContain("this stage may not read");
});
