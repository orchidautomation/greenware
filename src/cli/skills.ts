/**
 * `gw skills`: Greenware's skills for agents that read `~/.agents/skills` (Codex, OpenCode), and whether the
 * skills an agent sees belong to this gw. Each skill is a symbolic link into the folder this gw runs from, so an
 * update of gw is an update of the skills. `skillLinks` is the one reading of that folder: link, status and
 * doctor all go by it.
 *
 * The folder is the user's. A link counts as Greenware's only when it is a symbolic link to
 * `…/claude-plugin/skills/<its own name>` and that name is a Greenware skill's; nothing else is ever changed.
 */
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { commented } from "../core/comments.ts";
import { FactoryError, PACKAGE_ROOT } from "../core/factory.ts";
import { VERSION } from "../version.ts";
import type { Parsed } from "./args.ts";
import type { Check } from "./doctor.ts";
import type { Io } from "./drive.ts";
import { dim, green, nextLine, red, termWidth, wrapHanging } from "./format.ts";

const PLUGIN_SKILLS = join("claude-plugin", "skills");

export type SkillLinkState = "linked" | "missing" | "broken" | "other-install" | "conflict";

export interface SkillLink {
  name: string;
  state: SkillLinkState;
  /** Where the link is, or would be. */
  path: string;
  /** A broken Greenware link to a skill this gw doesn't have: `link` removes it instead of repointing it. */
  retired?: true;
}

export interface SkillFolders {
  /** The skills this gw ships. */
  source: string;
  /** The folder agents read. */
  target: string;
}

function home(env: NodeJS.ProcessEnv): string {
  return env.HOME || homedir();
}

export function skillFolders(env: NodeJS.ProcessEnv = process.env): SkillFolders {
  return { source: join(PACKAGE_ROOT, PLUGIN_SKILLS), target: join(home(env), ".agents", "skills") };
}

const errno = (e: unknown): string | undefined => (e as NodeJS.ErrnoException).code;

function realpath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

/** `read()`, or `absent` when nothing is at `path`. Any other failure is said, never taken for "not there". */
function ifThere<T>(path: string, read: () => T, absent: T): T {
  try {
    return read();
  } catch (e) {
    if (errno(e) === "ENOENT" || errno(e) === "ENOTDIR") return absent;
    throw new FactoryError(`Can't read ${path}: ${(e as Error).message}`);
  }
}

/** What is at `path` itself: a link isn't followed. */
const entry = (path: string) => ifThere(path, () => lstatSync(path), null);
const entriesOf = (dir: string): string[] => ifThere(dir, () => readdirSync(dir).sort(), []);

/**
 * Whether `path` is a link Greenware made. The folder layout alone doesn't prove it (other Claude Code plugins
 * keep skills in `claude-plugin/skills` too), so the name has to be a Greenware skill's as well.
 */
function isGreenwareLink(path: string, name: string): boolean {
  if (!/^greenware(-|$)/.test(name) || !entry(path)?.isSymbolicLink()) return false;
  const to = resolve(realpath(dirname(path)) ?? dirname(path), readlinkSync(path));
  return to.endsWith(sep + join(PLUGIN_SKILLS, name));
}

function shippedSkills(source: string): string[] {
  return entriesOf(source).filter((name) => existsSync(join(source, name, "SKILL.md")));
}

/**
 * Every skill this gw ships and how `target` has it, then broken Greenware links to skills it doesn't ship (an update
 * dropped them). One that still works is left out: it can be the user's own, or a clone's. Reads only.
 */
export function skillLinks(o: SkillFolders): SkillLink[] {
  const shipped = shippedSkills(o.source);
  const works = (path: string) => existsSync(join(path, "SKILL.md"));
  const links = shipped.map((name): SkillLink => {
    const path = join(o.target, name);
    if (!entry(path)) return { name, state: "missing", path };
    // However it gets there, an agent reading `path` reads this gw's skill.
    if (realpath(path) === realpath(join(o.source, name))) return { name, state: "linked", path };
    return { name, state: !isGreenwareLink(path, name) ? "conflict" : works(path) ? "other-install" : "broken", path };
  });
  for (const name of entriesOf(o.target)) {
    const path = join(o.target, name);
    if (!shipped.includes(name) && isGreenwareLink(path, name) && !works(path)) links.push({ name, state: "broken", path, retired: true });
  }
  return links;
}

/** Why `target` can't be created or used, when something that isn't a folder is in its way. */
function blockedBy(target: string): string | null {
  for (const dir of [dirname(target), target]) {
    if (!entry(dir)) continue;
    try {
      if (!statSync(dir).isDirectory()) return `${dir} is a file, not a folder`;
    } catch (e) {
      return errno(e) === "ENOENT" ? `${dir} is a link to a folder that doesn't exist` : (e as Error).message;
    }
  }
  return null;
}

/**
 * Make `target`'s Greenware links match this gw: create the missing ones, repoint broken and other-install ones,
 * remove retired ones. A conflict is left as it is and is in the result. Returns the links as they are afterwards.
 */
export function linkSkills(o: SkillFolders): SkillLink[] {
  const todo = skillLinks(o).filter((l) => l.state !== "linked" && l.state !== "conflict");
  if (!todo.length) return skillLinks(o);
  const blocked = blockedBy(o.target);
  if (blocked) throw new FactoryError(`Can't link the skills into ${o.target}: ${blocked}. Move it aside, then run gw skills link again.`);
  try {
    mkdirSync(o.target, { recursive: true });
    for (const l of todo) {
      if (isGreenwareLink(l.path, l.name)) unlinkSync(l.path);
      if (l.retired) continue;
      try {
        symlinkSync(join(o.source, l.name), l.path, "dir"); // never replaces: anything there now is EEXIST
      } catch (e) {
        if (errno(e) !== "EEXIST") throw e;
      }
    }
  } catch (e) {
    throw new FactoryError(`Can't link the skills into ${o.target}: ${(e as Error).message}`);
  }
  return skillLinks(o);
}

/** Remove every Greenware link in `target`, whichever install it points to. Returns the names removed. */
export function unlinkSkills(o: Pick<SkillFolders, "target">): string[] {
  const names = entriesOf(o.target).filter((name) => isGreenwareLink(join(o.target, name), name));
  try {
    for (const name of names) unlinkSync(join(o.target, name));
  } catch (e) {
    throw new FactoryError(`Can't remove the skill links from ${o.target}: ${(e as Error).message}`);
  }
  return names;
}

/** Something else's link with a skill's name, to a folder that no longer exists: nobody's own skill, so never fine to keep. */
function leadsNowhere(l: SkillLink): boolean {
  if (l.state !== "conflict") return false;
  try {
    statSync(l.path);
    return false;
  } catch (e) {
    return errno(e) === "ENOENT";
  }
}

const neverLinked = (links: SkillLink[]): boolean => links.every((l) => l.state === "missing" || (l.state === "conflict" && !leadsNowhere(l)));
const count = (n: number, one: string): string => `${n} ${one}${n === 1 ? "" : "s"}`;

/**
 * The skill links as one check, for `gw doctor` and `gw skills status`. Never having linked is a note. So is a
 * conflict by itself in `gw doctor`, since a person may keep their own skill there, unless it is a link to nothing;
 * `gw skills status` passes `conflict: false`, because the skills agents see then aren't all this gw's.
 */
export function skillLinksCheck(o: SkillFolders = skillFolders(), conflict: false | null = null): Check {
  const name = "skills (Codex, OpenCode)";
  let links: SkillLink[];
  try {
    links = skillLinks(o);
  } catch (e) {
    return { name, ok: null, detail: `not checked: ${(e as Error).message}` };
  }
  if (!links.length) return { name, ok: false, detail: `this gw has no skills in ${o.source}`, fix: commented("gw update", "reinstalls Greenware") };
  if (neverLinked(links)) return { name, ok: null, detail: "not linked (optional: only Codex and OpenCode need it)", fix: "gw skills link" };
  const of = (state: SkillLinkState) => links.filter((l) => l.state === state).map((l) => l.name);
  const lost = links.filter(leadsNowhere).map((l) => l.name);
  const own = of("conflict").filter((x) => !lost.includes(x));
  const one = (names: string[], singular: string, plural: string) => (names.length ? [`${names.join(", ")} in ${o.target} ${names.length === 1 ? singular : plural}`] : []);
  const taken = [
    ...one(lost, "is a link to a folder that no longer exists, so agents find no skill of that name", "are links to folders that no longer exist, so agents find no skills of those names"),
    ...one(own, "isn't Greenware's, so agents don't see Greenware's skill of that name", "aren't Greenware's, so agents don't see Greenware's skills of those names"),
  ];
  const wrong = [
    [of("missing"), "missing"],
    [of("broken"), "broken"],
    [of("other-install"), "from another Greenware install"],
  ] as const;
  const problems = wrong.filter(([names]) => names.length).map(([names, what]) => `${names.length} ${what} (${names.join(", ")})`);
  if (problems.length) {
    // Linking repairs these right away, and leaves a taken name as it is.
    const first = taken.length ? `. To use Greenware's version of ${[...lost, ...own].join(", ")} too, move ${lost.length ? "what is there" : "yours"} first` : "";
    return { name, ok: false, detail: `${o.target} doesn't match this gw: ${[...problems, ...taken].join("; ")}${first}`, fix: "gw skills link" };
  }
  if (taken.length) return { name, ok: lost.length ? false : conflict, detail: taken.join("; "), fix: commented("gw skills link", "after you move or rename what is there") };
  return { name, ok: true, detail: `${count(links.length, "skill")} linked in ${o.target}` };
}

export interface ClaudePlugin {
  id: string;
  version: string;
}

/**
 * The enabled Greenware plugins `claude plugin list --json` reports. A plugin from a folder marketplace (what the
 * installer adds) is read from that folder, so its `folderVersion` is what Claude Code loads and `version`
 * is only what was there when it was installed. Null when claude is missing, slow, or says something else.
 */
export function claudePlugins(bin = process.env.GW_CLAUDE_BIN ?? "claude", timeout = 10_000): ClaudePlugin[] | null {
  try {
    const r = spawnSync(bin, ["plugin", "list", "--json"], { encoding: "utf8", timeout, stdio: ["ignore", "pipe", "ignore"] });
    if (r.status !== 0) return null;
    const list: unknown = JSON.parse(r.stdout);
    if (!Array.isArray(list)) return null;
    return list.flatMap((x: { id?: unknown; version?: unknown; folderVersion?: unknown; enabled?: unknown } | null) => {
      const version = x?.folderVersion ?? x?.version;
      if (typeof x?.id !== "string" || !x.id.startsWith("greenware@") || x.enabled === false || typeof version !== "string") return [];
      return [{ id: x.id, version }];
    });
  } catch {
    return null;
  }
}

/** Claude Code's Greenware plugin against this gw's version; null when it isn't installed or can't be read. */
export function claudePluginCheck(plugins: ClaudePlugin[] | null, root = PACKAGE_ROOT): Check | null {
  if (!plugins?.length) return null;
  const name = "claude greenware plugin";
  const other = plugins.find((p) => p.version !== VERSION);
  if (!other) return { name, ok: true, detail: `${VERSION} (matches gw)` };
  // Removing a marketplace uninstalls everything from it, so only Greenware's own is removed.
  const drop = other.id === "greenware@greenware" ? "claude plugin marketplace remove greenware" : `claude plugin uninstall ${other.id}`;
  const from = /^[\w@%+=:,./-]+$/.test(root) ? root : `'${root.replaceAll("'", `'\\''`)}'`;
  return {
    name,
    ok: false,
    detail: `${other.id} is ${other.version} and this gw is ${VERSION}: its skills can name commands this gw doesn't have`,
    fix: `${drop} && claude plugin marketplace add ${from} && claude plugin install greenware@greenware`,
  };
}

/** Both checks: the skill links (`conflict` as in `skillLinksCheck`), then Claude Code's plugin when there is one to compare. */
export function skillChecks(o: SkillFolders = skillFolders(), plugins: ClaudePlugin[] | null = claudePlugins(), conflict: false | null = null): Check[] {
  const plugin = claudePluginCheck(plugins);
  return [skillLinksCheck(o, conflict), ...(plugin ? [plugin] : [])];
}

function printLinked(before: SkillLink[], after: SkillLink[], where: string, say: (line: string) => void): number {
  const was = new Map(before.map((l) => [l.name, l]));
  const shipped = after.filter((l) => !l.retired);
  const changed = shipped.filter((l) => l.state === "linked" && was.get(l.name)?.state !== "linked");
  const removed = before.filter((l) => l.retired && !after.some((x) => x.name === l.name));
  const conflicts = shipped.filter((l) => l.state !== "linked");
  if (conflicts.length) say(`${red("✗")} ${conflicts.length} of ${count(shipped.length, "Greenware skill")} not linked: the name is taken in ${where}.`);
  else if (changed.length) say(`${green("✓")} Linked ${count(changed.length, "Greenware skill")} into ${where}.`);
  else say(`${green("✓")} ${removed.length ? "The" : "Nothing to change: the"} ${count(shipped.length, "Greenware skill")} are linked in ${where}.`);
  for (const l of conflicts) say(`  ${where}${sep}${l.name}  ${dim("not Greenware's; left as it is")}`);
  if (conflicts.length && changed.length) say(`  Linked ${count(changed.length, "other")}.`);
  for (const l of changed) {
    const state = was.get(l.name)?.state;
    if (state === "broken" || state === "other-install") say(dim(`  ${l.name}: repointed (it was ${state === "broken" ? "broken" : "another install's"})`));
  }
  for (const l of removed) say(dim(`  ${l.name}: removed (this gw has no such skill)`));
  if (changed.length) say(dim("  Codex and OpenCode read that folder; restart an open session to see them."));
  if (!conflicts.length) return 0;
  say(nextLine("gw skills link", "after you move or rename what is there"));
  return 1;
}

function printStatus(checks: Check[], links: SkillLink[], say: (line: string) => void, short: (path: string) => string): void {
  const failed = checks.filter((c) => c.ok === false);
  const width = termWidth();
  if (failed.length) say(`${red("✗")} The skills your agents see don't match this gw (${VERSION}).`);
  else if (checks.some((c) => c.ok)) say(`${green("✓")} The Greenware skills your agents see match this gw (${VERSION}).`);
  else say("Greenware's skills aren't linked for Codex or OpenCode (optional).");
  for (const c of checks) {
    say(`\n${c.ok === true ? green("✓") : c.ok === null ? dim("·") : red("✗")} ${c.name}`);
    for (const l of wrapHanging(short(c.detail), width - 2)) say(`  ${l}`);
  }
  if (!neverLinked(links)) {
    say("");
    const pad = Math.max(...links.map((l) => l.name.length));
    for (const l of links) say(`  ${l.name.padEnd(pad)}  ${l.state === "linked" ? dim(l.state) : l.state}`);
  }
  // A note's fix is offered only when nothing is wrong.
  const fixes = (failed.length ? failed : checks.filter((c) => c.ok === null)).flatMap((c) => (c.fix ? [c.fix] : []));
  // Not wrapped: the plugin's fix is one command line to paste.
  if (fixes.length) say(`\n${fixes.map((f) => nextLine(f)).join("\n")}`);
}

/** `gw skills link|unlink|status`. Works without a factory. Returns the exit code. */
export function skillsCommand(p: Parsed, io: Io, o: SkillFolders = skillFolders(), env: NodeJS.ProcessEnv = process.env): number {
  const say = io.print;
  const short = (text: string) => text.replaceAll(home(env) + sep, `~${sep}`);
  if (p.command === "skills status") {
    const links = skillLinks(o);
    const plugins = claudePlugins(env.GW_CLAUDE_BIN);
    const checks = skillChecks(o, plugins, false);
    const ok = checks.every((c) => c.ok !== false);
    if (io.json) {
      io.emit({
        ok,
        version: VERSION,
        ...o,
        linked: !neverLinked(links),
        skills: links,
        claudePlugins: plugins,
        problems: checks.filter((c) => c.ok === false).map(({ name, detail, fix }) => ({ name, detail, fix })),
      });
    } else printStatus(checks, links, say, short);
    return ok ? 0 : 1;
  }
  // A stage agent works inside one play; the skills in the user's home folder are the user's to change.
  if (env.GW_STAGE || env.GW_PLAY || env.GW_STAGE_PROOF) {
    throw new FactoryError(`gw ${p.command} changes your home folder, so it can't run inside a play stage: run it from your own shell, with GW_STAGE, GW_PLAY and GW_STAGE_PROOF unset.`);
  }
  if (p.command === "skills unlink") {
    const removed = unlinkSkills(o);
    say(removed.length ? `${green("✓")} Removed ${count(removed.length, "Greenware skill link")} from ${short(o.target)}.` : `${green("✓")} Nothing to remove: no Greenware skill links in ${short(o.target)}.`);
    return 0;
  }
  const before = skillLinks(o);
  if (!before.some((l) => !l.retired)) throw new FactoryError(`This gw has no skills in ${o.source}; reinstall it with gw update.`);
  return printLinked(before, linkSkills(o), short(o.target), say);
}
