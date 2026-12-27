/**
 * `gw skills` writes in the user's home folder, so most of this is what it must leave alone (ORCHID-707). Every
 * test uses its own temporary home; nothing here reads or writes the real one.
 */
import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCommand, UsageError } from "../src/cli/args.ts";
import { doctorGroup, printDoctor, runDoctor } from "../src/cli/doctor.ts";
import { claudePluginCheck, claudePlugins, linkSkills, type SkillFolders, skillFolders, skillLinks, skillLinksCheck, skillsCommand, unlinkSkills } from "../src/cli/skills.ts";
import { FactoryError, PACKAGE_ROOT } from "../src/core/factory.ts";
import { VERSION } from "../src/version.ts";

let home: string;
let o: SkillFolders;
beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), "gw-skills-"));
  o = { source: install("app", "greenware", "greenware-idea", "greenware-inbox"), target: join(home, ".agents", "skills") };
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

/** A Greenware install with these skills; returns its skills folder. */
function install(name: string, ...skills: string[]): string {
  const dir = join(home, name, "claude-plugin", "skills");
  for (const s of skills) {
    mkdirSync(join(dir, s), { recursive: true });
    writeFileSync(join(dir, s, "SKILL.md"), `${name} ${s}`);
  }
  return dir;
}

/** A fake `claude` whose `plugin list --json` runs `body`. */
function fakeClaude(body: string): string {
  const bin = join(home, "claude");
  writeFileSync(bin, `#!/bin/sh\n${body}\n`);
  chmodSync(bin, 0o755);
  return bin;
}
const listing = (...plugins: object[]) => fakeClaude(`[ "$*" = "plugin list --json" ] && cat <<'JSON'\n${JSON.stringify(plugins)}\nJSON`);

/** The command as the CLI runs it, in this test's home, with no Claude Code unless `env` names one. */
function gwSkills(argv: string[], env: Record<string, string | undefined> = {}) {
  const lines: string[] = [];
  const emitted: unknown[] = [];
  const p = parseCommand("skills", argv, (s) => new UsageError(`sub ${s}`));
  const io = { json: argv.includes("--json"), print: (l: string) => void lines.push(l), emit: (x: unknown) => void emitted.push(x) };
  const code = skillsCommand(p, io, o, { HOME: home, GW_CLAUDE_BIN: join(home, "no-claude"), ...env });
  return { code, out: lines.join("\n"), json: emitted[0] as Record<string, unknown> };
}

const states = () => Object.fromEntries(skillLinks(o).map((l) => [l.name, l.state]));
/** Every entry in the target folder, so "changed nothing" means nothing: names, link targets and inodes. */
const listed = () => readdirSync(o.target).sort().map((n) => {
  const st = lstatSync(join(o.target, n));
  return [n, st.ino, st.isSymbolicLink() ? readlinkSync(join(o.target, n)) : "not a link"];
});

test("link creates one link per skill, creating ~/.agents, and a second run changes nothing", () => {
  expect(existsSync(join(home, ".agents"))).toBe(false);
  const first = gwSkills(["link"]);
  expect(first.code).toBe(0);
  expect(first.out).toStartWith("✓ Linked 3 Greenware skills into ~/.agents/skills.");
  const made = listed();
  expect(made.map(([n, , to]) => [n, to])).toEqual([
    ["greenware", join(o.source, "greenware")],
    ["greenware-idea", join(o.source, "greenware-idea")],
    ["greenware-inbox", join(o.source, "greenware-inbox")],
  ]);
  const second = gwSkills(["link"]);
  expect(second).toMatchObject({ code: 0, out: "✓ Nothing to change: the 3 Greenware skills are linked in ~/.agents/skills." });
  expect(listed()).toEqual(made);
});

test("the links follow gw: an update that swaps the app folder shows its new text through the same link", () => {
  linkSkills(o);
  install("next", "greenware", "greenware-idea", "greenware-inbox");
  renameSync(join(home, "app"), join(home, "old"));
  renameSync(join(home, "next"), join(home, "app"));
  expect(readFileSync(join(o.target, "greenware-idea", "SKILL.md"), "utf8")).toBe("next greenware-idea");
  expect(new Set(Object.values(states()))).toEqual(new Set(["linked"]));
});

test("link says what is in the way when ~/.agents or ~/.agents/skills is a file, and leaves it", () => {
  writeFileSync(join(home, ".agents"), "mine");
  expect(() => gwSkills(["link"])).toThrow(`${join(home, ".agents")} is a file, not a folder. Move it aside`);
  expect(readFileSync(join(home, ".agents"), "utf8")).toBe("mine");
  expect(gwSkills(["status"]).code).toBe(0); // still only "not linked"
  rmSync(join(home, ".agents"));
  mkdirSync(join(home, ".agents"));
  symlinkSync(join(home, "gone"), o.target);
  expect(() => gwSkills(["link"])).toThrow("is a link to a folder that doesn't exist");
  expect(readlinkSync(o.target)).toBe(join(home, "gone"));
});

test("link never replaces what it didn't create: it names it, links the rest and exits 1", () => {
  mkdirSync(join(o.target, "greenware-idea"), { recursive: true });
  writeFileSync(join(o.target, "greenware-idea", "SKILL.md"), "my own skill");
  writeFileSync(join(o.target, "greenware-inbox"), "a file");
  const before = listed();
  const r = gwSkills(["link"]);
  expect(r.code).toBe(1);
  expect(r.out).toStartWith("✗ 2 of 3 Greenware skills not linked");
  expect(r.out).toContain("~/.agents/skills/greenware-idea  not Greenware's; left as it is");
  expect(r.out).toContain("Linked 1 other.");
  expect(readFileSync(join(o.target, "greenware-idea", "SKILL.md"), "utf8")).toBe("my own skill");
  expect(listed().filter(([n]) => n !== "greenware")).toEqual(before);
  expect(states()).toEqual({ greenware: "linked", "greenware-idea": "conflict", "greenware-inbox": "conflict" });
  // Again, with nothing left to link: still an error.
  expect(gwSkills(["link"]).code).toBe(1);
});

test("a user's own link is a conflict, dangling or not, and unlink leaves it", () => {
  mkdirSync(o.target, { recursive: true });
  mkdirSync(join(home, "mine", "greenware-idea"), { recursive: true });
  symlinkSync(join(home, "mine", "greenware-idea"), join(o.target, "greenware-idea"));
  symlinkSync(join(home, "nowhere"), join(o.target, "greenware-inbox"));
  const mine = listed();
  expect(gwSkills(["link"]).code).toBe(1);
  expect(gwSkills(["unlink"])).toMatchObject({ code: 0, out: "✓ Removed 1 Greenware skill link from ~/.agents/skills." });
  expect(listed()).toEqual(mine);
});

test("unlink removes Greenware's links from any install, and nothing else", () => {
  linkSkills(o);
  // Another plugin with the same folder layout, a Greenware-named folder of the user's, and a link under another name.
  const other = join(home, "other", "claude-plugin", "skills", "deploy");
  mkdirSync(other, { recursive: true });
  symlinkSync(other, join(o.target, "deploy"));
  mkdirSync(join(o.target, "greenware-notes"));
  symlinkSync(join(o.source, "greenware-idea"), join(o.target, "idea"));
  symlinkSync(join(home, "gone", "claude-plugin", "skills", "greenware-old"), join(o.target, "greenware-old"));
  expect(unlinkSkills(o)).toEqual(["greenware", "greenware-idea", "greenware-inbox", "greenware-old"]);
  expect(readdirSync(o.target).sort()).toEqual(["deploy", "greenware-notes", "idea"]);
  expect(existsSync(join(o.source, "greenware-idea", "SKILL.md"))).toBe(true);
  expect(gwSkills(["unlink"]).out).toContain("Nothing to remove");
});

test("missing, broken, other-install and retired links are reported with the fix, and link is that fix", () => {
  const old = install("old", "greenware", "greenware-notes");
  mkdirSync(o.target, { recursive: true });
  symlinkSync(join(old, "greenware"), join(o.target, "greenware"));
  symlinkSync(join(home, "deleted", "claude-plugin", "skills", "greenware-idea"), join(o.target, "greenware-idea"));
  symlinkSync(join(home, "deleted", "claude-plugin", "skills", "greenware-gone"), join(o.target, "greenware-gone"));
  // Works, and this gw has no such skill: it can be the user's own, so it's neither reported nor removed.
  symlinkSync(join(old, "greenware-notes"), join(o.target, "greenware-notes"));
  expect(states()).toEqual({ greenware: "other-install", "greenware-idea": "broken", "greenware-inbox": "missing", "greenware-gone": "broken" });
  const check = skillLinksCheck(o);
  expect(check).toMatchObject({ ok: false, fix: "gw skills link" });
  expect(check.detail).toContain("1 missing (greenware-inbox); 2 broken (greenware-idea, greenware-gone); 1 from another Greenware install (greenware)");
  const status = gwSkills(["status"]);
  expect(status.code).toBe(1);
  expect(status.out).toContain("next: gw skills link");

  const linked = gwSkills(["link"]);
  expect(linked.code).toBe(0);
  expect(linked.out).toContain("greenware-idea: repointed (it was broken)");
  expect(linked.out).toContain("greenware-gone: removed (this gw has no such skill)");
  expect(states()).toEqual({ greenware: "linked", "greenware-idea": "linked", "greenware-inbox": "linked" });
  expect(linked.out).not.toContain("greenware-notes");
  expect(readdirSync(o.target).sort()).toEqual(["greenware", "greenware-idea", "greenware-inbox", "greenware-notes"]);
  expect(skillLinksCheck(o).ok).toBe(true);
});

test("a name the user took is a problem for gw skills status once the rest is linked, with what to do about it", () => {
  mkdirSync(join(o.target, "greenware-idea"), { recursive: true });
  // Never linked at all: still optional.
  expect(gwSkills(["status"])).toMatchObject({ code: 0 });
  linkSkills(o);
  const fix = "gw skills link   # after you move or rename what is there";
  const status = gwSkills(["status"]);
  expect(status.code).toBe(1);
  expect(status.out).toStartWith("✗ The skills your agents see don't match this gw");
  expect(status.out).not.toContain("optional");
  expect(status.out.replace(/\s+/g, " ")).toContain("greenware-idea in ~/.agents/skills isn't Greenware's, so agents don't see Greenware's skill of that name");
  expect(status.out).toContain(`next: ${fix}`);
  const { code, json } = gwSkills(["status", "--json"]);
  expect(code).toBe(1);
  expect(json).toMatchObject({ ok: false, linked: true, problems: [{ detail: expect.stringContaining("greenware-idea"), fix }] });
  // With another one missing too, linking repairs that one right away, and the text says how to have both.
  rmSync(join(o.target, "greenware"));
  const both = skillLinksCheck(o);
  expect(both).toMatchObject({ ok: false, fix: "gw skills link" });
  expect(both.detail).toContain("1 missing (greenware); greenware-idea in ");
  expect(both.detail).toEndWith(". To use Greenware's version of greenware-idea too, move yours first");
  expect(gwSkills(["link"]).code).toBe(1);
  expect(states()).toEqual({ greenware: "linked", "greenware-idea": "conflict", "greenware-inbox": "linked" });
  expect(skillLinksCheck(o)).toMatchObject({ ok: null, fix });
  // Moved away and linked again, as it says.
  rmSync(join(o.target, "greenware-idea"), { recursive: true });
  expect(gwSkills(["link"]).code).toBe(0);
  expect(gwSkills(["status"]).code).toBe(0);
});

test("someone else's link to a folder that no longer exists is a failure for gw doctor too, and link leaves it", () => {
  mkdirSync(join(home, "mine"));
  mkdirSync(o.target, { recursive: true });
  symlinkSync(join(home, "mine"), join(o.target, "greenware-idea"));
  linkSkills(o);
  expect(skillLinksCheck(o).ok).toBeNull(); // the folder is there: theirs to keep
  rmSync(join(home, "mine"), { recursive: true });
  const fix = "gw skills link   # after you move or rename what is there";
  const check = skillLinksCheck(o);
  expect(check).toMatchObject({ ok: false, fix });
  expect(check.detail).toBe(`greenware-idea in ${o.target} is a link to a folder that no longer exists, so agents find no skill of that name`);
  expect(gwSkills(["status", "--json"])).toMatchObject({ code: 1, json: { ok: false, problems: [{ fix }] } });
  expect(gwSkills(["link"]).code).toBe(1);
  expect(readlinkSync(join(o.target, "greenware-idea"))).toBe(join(home, "mine"));
  // Beside someone's own skill, and beside a missing one.
  rmSync(join(o.target, "greenware-inbox"));
  mkdirSync(join(o.target, "greenware-inbox"));
  expect(skillLinksCheck(o)).toMatchObject({ ok: false, fix });
  rmSync(join(o.target, "greenware"));
  expect(skillLinksCheck(o)).toMatchObject({ ok: false, fix: "gw skills link" });
  expect(skillLinksCheck(o).detail).toEndWith(". To use Greenware's version of greenware-idea, greenware-inbox too, move what is there first");
  // It fails with none of Greenware's linked as well.
  unlinkSkills(o);
  expect(skillLinksCheck(o).ok).toBe(false);
  // Moved away and linked again, as it says.
  rmSync(join(o.target, "greenware-idea"));
  rmSync(join(o.target, "greenware-inbox"), { recursive: true });
  expect(gwSkills(["link"]).code).toBe(0);
  expect(skillLinksCheck(o).ok).toBe(true);
});

test("never having linked is optional, and status --json says every state", () => {
  expect(skillLinksCheck(o)).toMatchObject({ ok: null, fix: "gw skills link" });
  expect(gwSkills(["status"])).toMatchObject({ code: 0 });
  expect(gwSkills(["status"]).out).toStartWith("Greenware's skills aren't linked for Codex or OpenCode (optional).");
  expect(gwSkills(["status", "--json"]).json).toMatchObject({ ok: true, version: VERSION, linked: false, claudePlugins: null, problems: [] });
  linkSkills(o);
  rmSync(join(o.target, "greenware"));
  const r = gwSkills(["status", "--json"]);
  expect(r.code).toBe(1);
  expect(r.out).toBe("");
  expect(r.json).toMatchObject({ ok: false, linked: true, problems: [{ fix: "gw skills link" }] });
  expect(r.json.skills).toContainEqual({ name: "greenware", state: "missing", path: join(o.target, "greenware") });
});

test("a Claude Code plugin whose version differs is a problem with a fix; the same version and a disabled one aren't", () => {
  linkSkills(o);
  const old = listing({ id: "other@market", version: "9.9.9", enabled: true }, { id: "greenware@greenware", version: "0.1.0", scope: "user", enabled: true });
  const r = gwSkills(["status"], { GW_CLAUDE_BIN: old });
  expect(r.code).toBe(1);
  expect(r.out).toStartWith("✗ The skills your agents see don't match this gw");
  expect(r.out).toContain("greenware@greenware is 0.1.0");
  expect(r.out).toContain(`next: claude plugin marketplace remove greenware && claude plugin marketplace add ${PACKAGE_ROOT} && claude plugin install greenware@greenware`);
  expect(gwSkills(["status"], { GW_CLAUDE_BIN: listing({ id: "greenware@greenware", version: VERSION, enabled: true }) }).code).toBe(0);
  expect(gwSkills(["status"], { GW_CLAUDE_BIN: listing({ id: "greenware@greenware", version: "0.1.0", enabled: false }) }).code).toBe(0);
  // Someone else's marketplace may hold other plugins: only the Greenware plugin comes out of it.
  expect(claudePluginCheck([{ id: "greenware@acme", version: "0.1.0" }], "/a b")?.fix).toStartWith("claude plugin uninstall greenware@acme && claude plugin marketplace add '/a b' &&");
});

test("a plugin Claude Code reads from a folder counts by that folder's version, not the one at install", () => {
  const plugin = { id: "greenware@greenware", enabled: true, readFromFolder: "/x/claude-plugin" };
  expect(claudePluginCheck(claudePlugins(listing({ ...plugin, version: "0.1.0", folderVersion: VERSION })))?.ok).toBe(true);
  expect(claudePluginCheck(claudePlugins(listing({ ...plugin, version: VERSION, folderVersion: "0.1.0" })))?.ok).toBe(false);
});

test("a claude that is missing, fails, hangs or prints something else never fails the check", () => {
  const skipped = (bin: string) => expect(claudePluginCheck(claudePlugins(bin, 300))).toBeNull();
  skipped(join(home, "no-claude"));
  for (const body of ["exit 3", "echo 'error: unknown option'", "echo '{\"plugins\":[]}'", "echo '[null,7,{},{\"id\":\"greenware@greenware\"}]'", "echo '[{\"id\":'", "exec sleep 20"]) skipped(fakeClaude(body));
  linkSkills(o);
  expect(gwSkills(["status"], { GW_CLAUDE_BIN: fakeClaude("echo nonsense") }).code).toBe(0);
});

test("gw doctor reports both, without a factory", () => {
  const saved = { HOME: process.env.HOME, GW_HOME: process.env.GW_HOME, GW_CLAUDE_BIN: process.env.GW_CLAUDE_BIN };
  const cwd = process.cwd();
  const doctor = () => runDoctor().filter((c) => /skills \(Codex|greenware plugin/.test(c.name));
  try {
    process.env.HOME = home;
    delete process.env.GW_HOME;
    process.env.GW_CLAUDE_BIN = fakeClaude(`case "$*" in --version) echo '2.1.332 (Claude Code)';; "plugin list --json") echo '[{"id":"greenware@greenware","version":"0.1.0","enabled":true}]';; esac`);
    process.chdir(home);
    const [links, plugin] = doctor();
    expect(links).toMatchObject({ ok: null, fix: "gw skills link" });
    expect(plugin).toMatchObject({ ok: false });
    for (const c of [links!, plugin!]) expect(doctorGroup(c.name)).toBe("tools");
    linkSkills(skillFolders());
    expect(doctor()[0]!.ok).toBe(true);
    rmSync(join(o.target, "greenware-idea"));
    expect(doctor()[0]).toMatchObject({ ok: false, fix: "gw skills link" });
    // The user's own skill under one of the names is a note with the way to fix it, and never the reason to fail.
    mkdirSync(join(o.target, "greenware-idea"));
    const kept = doctor()[0]!;
    expect(kept).toMatchObject({ ok: null, fix: "gw skills link   # after you move or rename what is there" });
    expect(kept.detail).toContain("greenware-idea");
    const log = spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(printDoctor([kept])).toBe(0);
      expect(log.mock.calls.join("\n")).toContain("→ gw skills link");
    } finally {
      log.mockRestore();
    }
    // Next to a link that is missing, that one still fails.
    rmSync(join(skillFolders().target, "greenware-inbox"), { force: true });
    expect(doctor()[0]).toMatchObject({ ok: false, detail: expect.stringContaining("1 missing (greenware-inbox)") });
  } finally {
    process.chdir(cwd);
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
      else process.env[k] = v;
  }
});

test("link and unlink are refused inside a play stage; status isn't", () => {
  linkSkills(o);
  const before = listed();
  for (const env of [{ GW_STAGE: "build" }, { GW_PLAY: "acme/p" }]) {
    for (const cmd of ["link", "unlink"]) {
      expect(() => gwSkills([cmd], env)).toThrow(FactoryError);
      expect(() => gwSkills([cmd], env)).toThrow("can't run inside a play stage");
    }
    expect(gwSkills(["status"], env).code).toBe(0);
  }
  expect(listed()).toEqual(before);
});

test("every skill this gw ships has a name gw skills recognizes as its own", () => {
  const real = { source: skillFolders().source, target: o.target };
  const linked = linkSkills(real);
  expect(linked.map((l) => l.name)).toContain("greenware-idea");
  expect(linked.every((l) => l.state === "linked")).toBe(true);
  expect(unlinkSkills(real)).toEqual(linked.map((l) => l.name));
});

test("human output fits 80 columns, except a fix to paste", () => {
  const columns = process.env.COLUMNS;
  process.env.COLUMNS = "80";
  try {
    linkSkills(o);
    rmSync(join(o.target, "greenware"));
    for (const argv of [["status"], ["link"], ["link"], ["unlink"], ["unlink"], ["status"]]) for (const l of gwSkills(argv).out.split("\n")) expect(l.length, l).toBeLessThanOrEqual(80);
  } finally {
    if (columns === undefined) delete process.env.COLUMNS;
    else process.env.COLUMNS = columns;
  }
});

test("gw skills runs from the CLI without a factory, in the home it is given", () => {
  const env: Record<string, string> = { HOME: home, PATH: process.env.PATH!, GW_CLAUDE_BIN: join(home, "no-claude"), GREENWARE_STATE_DIR: join(home, "state") };
  const gw = (...args: string[]) => Bun.spawnSync(["bun", join(PACKAGE_ROOT, "src", "cli", "main.ts"), "skills", ...args], { env, cwd: home });
  expect(gw("link").exitCode).toBe(0);
  expect(readlinkSync(join(o.target, "greenware-idea"))).toBe(join(skillFolders().source, "greenware-idea"));
  expect(JSON.parse(gw("status", "--json").stdout.toString())).toMatchObject({ ok: true, linked: true });
  rmSync(join(o.target, "greenware"));
  expect(gw("status").exitCode).toBe(1);
  expect(gw("unlink").exitCode).toBe(0);
  expect(readdirSync(o.target)).toEqual([]);
});
