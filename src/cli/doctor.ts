import { damageFrom, gateReplan, type PlayDamage, replanSummary } from "../core/gate-replan.ts";
import { commented } from "../core/comments.ts";
import { damagedPlays } from "../core/inbox.ts";
import { lostPlays } from "../core/live-lists.ts";
import { clientReadiness } from "../core/readiness.ts";
import { repositoryAround } from "./update.ts";
import { openAgain, putBack } from "./file-fix.ts";
import { forPerson } from "./views.ts";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseDocument } from "yaml";
import { clayConfigHome, clientDir, clientIdMismatch, type Factory, findFactoryRoot, listClients, loadClient, loadFactory, lostClients, PACKAGE_ROOT } from "../core/factory.ts";
import { shortLedger, unreadLines } from "../core/ledger-notes.ts";
import { lostLines, lostOfClient, spentRecordProblem } from "../core/spent-record.ts";
import { interruptedLine, readLedger, resolveCallCommand } from "../core/ledger.ts";
import { otherClientsPinning } from "../core/workspace-owner.ts";
import { sharedFilterErrors } from "../core/field-budget.ts";
import { isPlayScopedEntry, readAnswers } from "../core/requirements.ts";
import { isThere } from "../core/disk.ts";
import { hasFactorySecret, secretHint, secretPath } from "../core/integrity.ts";
import { signedFile } from "../core/signed-files.ts";
import { workspaceDoubt } from "../core/onboard.ts";
import { printable } from "../core/printable.ts";
import { listPlays, listPlaysWithProblems, playDir, playDirs, refString } from "../core/play.ts";
import { workspaceFileProblem } from "../core/workspace.ts";
import { loadPrereqs, loadSetup, SETUP_WITHOUT_COPY } from "../core/setup.ts";
import { Herdr } from "../herdr/cli.ts";
import { HERDR_RESTART_FIX, HERDR_UPDATE_FIX, herdrServerTooOldMessage, herdrTooOld, herdrTooOldMessage, parseHerdrVersion } from "../herdr/version.ts";
import { folderTrusted } from "../runner/claude-trust.ts";
import { MIN_CLAUDE_CODE_VERSION, claudeVersionBelowMinimum, inheritedAdditionalDirectories, managedSettingsWidening, staleStageSettings, unmatchableFolder, unmatchableFolderText, unmatchableRuleFolders } from "../runner/headless.ts";
import { CLAY_KNOWLEDGE } from "../clay/official.ts";
import { clayBin, CLAY_VERSION, clayVersion, runClay } from "./claycli.ts";
import { clayCatalogStaleReason, clayOfficialSkillsStaleReason } from "./clay-maintenance.ts";
import { ignoreLinesCheck } from "./ignore-lines.ts";
import { claudePlugins, skillChecks, skillFolders } from "./skills.ts";
import { bold, dim, green, nextLine, red, termWidth, truncate, wrapHanging, yellow } from "./format.ts";
import { writeAtomic } from "../core/fsutil.ts";

export interface Check {
  name: string;
  ok: boolean | null; // null = optional and absent
  detail: string;
  /** What to do. One that starts with `gw ` is a command that pastes whole: anything said about it goes after `   # `. */
  fix?: string;
}

/** Ask an installed program for its version: the one place doctor starts one. */
const askVersion = (bin: string, args = ["--version"]) => spawnSync(bin, args, { encoding: "utf8", timeout: 10_000 });

function version(bin: string, args?: string[]): string | null {
  try {
    const r = askVersion(bin, args);
    return r.status === 0 ? (r.stdout || r.stderr).trim().split("\n")[0]! : null;
  } catch {
    return null;
  }
}

/** The oldest Bun this package supports (package.json `engines.bun`). */
function minimumBun(): string {
  const pkg = JSON.parse(readFileSync(join(PACKAGE_ROOT, "package.json"), "utf8")) as { engines: { bun: string } };
  return pkg.engines.bun.replace(/^[^\d]*/, "");
}

/** The Bun running gw against the oldest one supported. */
export function bunCheck(version = Bun.version, minimum = minimumBun()): Check {
  const parts = (v: string) => v.split("-")[0]!.split(".").map(Number);
  const [have, need] = [parts(version), parts(minimum)];
  const i = need.findIndex((n, at) => (have[at] ?? 0) !== n);
  if (i === -1 || (have[i] ?? 0) > need[i]!) return { name: "bun", ok: true, detail: version };
  return {
    name: "bun",
    ok: false,
    detail: `Bun ${version} is older than ${minimum}, the oldest gw runs on. Nothing else was checked: the other checks can fail for that reason alone`,
    fix: "run `bun upgrade` (`brew upgrade bun` if Homebrew installed it), then gw doctor again",
  };
}

/** Whether Claude Code is there and starts: one that is installed but crashes needs a repair, not an install. */
export function claudeCheck(bin = process.env.GW_CLAUDE_BIN ?? "claude"): { check: Check; version: string | null } {
  const name = "claude (Claude Code)";
  const r = askVersion(bin);
  const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "ENOENT") return { version: null, check: { name, ok: false, detail: "not found", fix: "Install Claude Code and sign in: https://code.claude.com" } };
  if (!r.error && r.status === 0) {
    const version = (r.stdout || r.stderr).trim().split("\n")[0]!;
    return { version, check: { name, ok: true, detail: version } };
  }
  const how = code === "ETIMEDOUT" ? "didn't answer in 10 s" : code ? `can't be started (${code})` : r.signal ? `was killed by ${r.signal}` : `exits ${r.status}`;
  const said = (r.stderr || r.stdout || "").split("\n").map((l) => l.trim()).find(Boolean);
  return {
    version: null,
    check: {
      name,
      ok: false,
      detail: `installed, but it doesn't start: \`${bin} --version\` ${how}${said ? `: ${truncate(said, 200)}` : ""}`,
      fix: `run \`${bin} --version\` to see the whole error, then install Claude Code again over it: https://code.claude.com`,
    },
  };
}

function git(dir: string, args: string[]): string | null {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 10_000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * Which copy of Greenware this `gw` runs. A live factory must run released code: a development checkout
 * switched to a feature branch, or with uncommitted edits, would run half-written engine code on client plays.
 * `live` makes a bad checkout a failure; otherwise (twin, development) it is a note.
 */
export function toolCheckout(dir: string, live: boolean): Check {
  const name = "greenware checkout";
  const head = repositoryAround(dir)?.own ? git(dir, ["rev-parse", "--short", "HEAD"]) : null;
  if (!head) return { name, ok: true, detail: `${dir} (installed package, not a git checkout)` };
  const branch = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]) ?? "?";
  const dirty = (git(dir, ["status", "--porcelain", "--untracked-files=no"]) ?? "").split("\n").filter(Boolean).length;
  const hasMain = git(dir, ["rev-parse", "--verify", "--quiet", "origin/main"]) !== null;
  const onMain = branch === "main" || (hasMain && git(dir, ["merge-base", "--is-ancestor", "HEAD", "origin/main"]) !== null);
  const behind = hasMain ? Number(git(dir, ["rev-list", "--count", "HEAD..origin/main"]) ?? "0") : 0;
  const where = `${dir} · ${branch === "HEAD" ? "detached" : branch} @ ${head}${behind ? ` · ${behind} commit${behind === 1 ? "" : "s"} behind origin/main` : ""}`;
  if (!dirty && onMain) return { name, ok: true, detail: where };
  const problem = [dirty ? `${dirty} uncommitted change${dirty === 1 ? "" : "s"}` : "", onMain ? "" : "not on main"].filter(Boolean).join(", ");
  return {
    name,
    ok: live ? false : null,
    detail: `${where} · ${problem}`,
    fix: "run live plays from an installed release (curl -fsSL greenware.sh | sh), or a clean checkout of main separate from development (git worktree add --detach ~/.greenware/live origin/main)",
  };
}

/** `claude --version` → a check that stage agents get the play-folder boundary; null when fine or unreadable. */
export function claudeVersionCheck(versionLine: string | null): Check | null {
  const found = claudeVersionBelowMinimum(versionLine);
  if (!found) return null;
  return {
    name: "claude (Claude Code) version",
    ok: false,
    detail: `Claude Code ${found} is older than ${MIN_CLAUDE_CODE_VERSION}: older versions ignore the settings that keep a stage agent inside its play folder`,
    fix: "update Claude Code (run `claude update`), then gw doctor again",
  };
}

/**
 * Claude Code merges `permissions.additionalDirectories` from the user's and managed settings, so a stage's own
 * empty list cannot keep it inside its play folder. A failure: the stage runner refuses to run until it is fixed.
 */
export function claudeBoundaryCheck(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Check | null {
  const widened = inheritedAdditionalDirectories(env, platform);
  if (!widened.length) return null;
  const where = widened.map((w) => `${w.file} (${w.entries.join(", ")})`).join("; ");
  return {
    name: "claude settings boundary",
    ok: false,
    detail: `stage agents would get working directories outside their play folder from ${where}, and gw refuses to run a stage until they are gone`,
    fix: "remove permissions.additionalDirectories from those Claude Code settings (or scope it to a project), then gw doctor again",
  };
}

/**
 * Managed Claude Code settings apply to every stage (stages load no other settings files), and their allow rules or a
 * permissive defaultMode would auto-approve tools a stage's rules deny. A failure: the stage runner refuses to run.
 */
export function claudeManagedRulesCheck(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Check | null {
  const widened = managedSettingsWidening(env, platform);
  if (!widened.length) return null;
  const where = widened.map((w) => `${w.file} (${w.entries.join(", ")})`).join("; ");
  return {
    name: "claude managed permissions",
    ok: false,
    detail: `Claude Code's managed settings would let stage agents use tools outside their rules (${where}), and gw refuses to run a stage until they are gone`,
    fix: "ask whoever manages Claude Code on this machine to remove those permissions.allow rules or that defaultMode, then gw doctor again",
  };
}

/**
 * `herdr --version` output and the running server's version → the Herdr check: absent, too old to trust with agent
 * launches, a server still running an older build than the binary, or fine.
 */
export function herdrCheck(versionLine: string | null, running: boolean, serverVersion: string | null = null): Check {
  const name = "herdr";
  if (!versionLine) return { name, ok: null, detail: "not installed (optional)", fix: "https://herdr.dev, then `gw herdr setup`" };
  const cli = parseHerdrVersion(versionLine)?.join(".") ?? null;
  const server = running && serverVersion && serverVersion !== cli ? ` · server ${serverVersion} running` : running ? " · server running" : " · server not running";
  const detail = `${versionLine}${server}`;
  const old = herdrTooOld(versionLine);
  if (old) return { name, ok: null, detail: `${detail} · ${herdrTooOldMessage(old)}`, fix: HERDR_UPDATE_FIX };
  if (running && serverVersion && herdrTooOld(serverVersion)) return { name, ok: null, detail: `${detail} · ${herdrServerTooOldMessage(serverVersion, cli)}`, fix: HERDR_RESTART_FIX };
  return { name, ok: running ? true : null, detail, fix: "https://herdr.dev, then `gw herdr setup`" };
}

/**
 * `herdr config check` → a check. Herdr keeps the first binding of a key and disables later ones, and ignores a
 * config.toml it can't parse, so a Greenware key can do nothing without any error. A warning, never a failure:
 * Greenware runs without its keys. Null input means Herdr isn't installed (that has its own check).
 */
export function herdrConfigCheck(r: { status: number | null; stdout: string; stderr: string } | null): Check | null {
  if (!r) return null;
  const name = "herdr config";
  const out = `${r.stdout}\n${r.stderr}`.trim();
  if (r.status === 0 && /config: ok/.test(out)) return { name, ok: true, detail: "config.toml ok (herdr config check)" };
  if (/config: issues found/.test(out)) {
    const issues = out.split("\n").map((l) => l.trim()).filter((l) => l && !/^config: issues found/.test(l));
    return { name, ok: null, detail: `herdr config check found issues: ${issues.join(" · ")}`, fix: "fix the lines herdr config check names in Herdr's config.toml (gw herdr setup lists Greenware's keys), then run herdr config check" };
  }
  return { name, ok: null, detail: "not checked (this Herdr has no `herdr config check`)", fix: "update Herdr (https://herdr.dev)" };
}

/**
 * Claude Code's folder trust for the factory. Herdr stage panes run interactive sessions, which stop at the
 * trust prompt in a folder nobody trusted; headless runs never show it. `herdr.maestro` defaults on, so it
 * isn't what makes a factory need the trust: only the Herdr runner does.
 */
export function factoryTrustCheck(f: Factory): Check {
  const name = "claude trusts the factory";
  const panes = f.config.runner === "herdr";
  if (folderTrusted(f.root)) return { name, ok: true, detail: `${f.root} is trusted (stage panes start without the trust prompt)` };
  if (!panes) return { name, ok: null, detail: "not trusted (only Herdr stage panes need it; this factory runs headless)" };
  return { name, ok: false, detail: `${f.root} is not trusted: each new stage pane waits on Claude Code's trust prompt (the fix adds it to ~/.claude.json, after a backup)`, fix: commented("gw doctor --fix", "marks the factory folder trusted") };
}

/**
 * Whether the factory is versioned the way a team needs it: a git repo, with a remote, and (for the draft PR
 * at Gate A) a signed-in gh. Notes, never failures, because git is optional, with one exception: a factory on
 * a public GitHub repo is a failure, since client context, standards and play artifacts would be public.
 * `run` is injectable for tests.
 */
export function factoryGitCheck(f: Factory, run: (cmd: string, args: string[]) => { status: number | null; stdout: string } = (cmd, args) => {
  const r = spawnSync(cmd, args, { encoding: "utf8", timeout: 8_000, cwd: f.root });
  return { status: r.error ? null : r.status, stdout: r.stdout ?? "" };
}): Check {
  const name = "factory git";
  const root = f.root;
  if (run("git", ["--version"]).status !== 0) return { name, ok: null, detail: "git isn't installed, so the factory has no history", fix: "install git (macOS: xcode-select --install), then run gw doctor again" };
  if (run("git", ["-C", root, "rev-parse", "--is-inside-work-tree"]).stdout.trim() !== "true") {
    return { name, ok: null, detail: `${root} isn't a git repo: plays and client context have no history and can't be shared`, fix: `cd ${root} && git init && git add -A && git commit -m "factory: initial" && gh repo create <org>/<name>-factory --private --source . --push` };
  }
  const remote = run("git", ["-C", root, "remote", "get-url", "origin"]).stdout.trim();
  if (!remote) return { name, ok: null, detail: "a git repo with no remote: teammates can't pull it", fix: `cd ${root} && gh repo create <org>/<name>-factory --private --source . --push` };
  const gh = run("gh", ["auth", "status"]).status === 0;
  let protectedNote = "";
  if (gh && /github\.com/.test(remote)) {
    const [visibility = "", defaultBranch = ""] = run("gh", ["repo", "view", "--json", "visibility,defaultBranchRef", "-q", '.visibility + " " + .defaultBranchRef.name']).stdout.trim().split(/\s+/);
    if (visibility.toUpperCase() === "PUBLIC") return { name, ok: false, detail: `${remote} is PUBLIC: client context, standards and play artifacts are visible to anyone`, fix: `cd ${root} && gh repo edit --visibility private --accept-visibility-change-consequences` };
    const how = protectedBranch(run, defaultBranch);
    if (how) protectedNote = ` · ${defaultBranch} ${how}: make client-level changes on their own branch with --branch (gw client decide <id> <key> "<value>" --branch), then push it and open a pull request`;
  }
  return { name, ok: true, detail: `${remote}${gh ? "" : " · gh isn't signed in, so draft PRs at Gate A need: gh auth login"}${protectedNote}` };
}

/**
 * How the GitHub remote protects its default branch, read with the signed-in gh: "takes changes only through pull
 * requests" (a ruleset's pull_request rule, the GitHub #150 case), "is protected" (classic branch protection),
 * or null when it isn't, or when gh can't tell (offline, no access, an old gh): doctor then says nothing.
 */
function protectedBranch(run: (cmd: string, args: string[]) => { status: number | null; stdout: string }, branch: string): string | null {
  if (!/^[\w./-]+$/.test(branch)) return null;
  const rules = run("gh", ["api", `repos/{owner}/{repo}/rules/branches/${branch}`]);
  if (rules.status === 0) {
    try {
      const list = JSON.parse(rules.stdout) as Array<{ type?: string }>;
      if (Array.isArray(list) && list.some((r) => r?.type === "pull_request")) return "takes changes only through pull requests";
    } catch {
      /* unreadable: fall through to the classic check */
    }
  }
  const classic = run("gh", ["api", `repos/{owner}/{repo}/branches/${branch}`, "--jq", ".protected"]);
  return classic.status === 0 && classic.stdout.trim() === "true" ? "is protected" : null;
}

/**
 * Plays whose Gate A already applied a held, review or output audience that filters on a shared ledger field.
 * Any other play's write to that field removes records from the list, and the engine can't rewrite an approved
 * workflow, so the play has to replan to use its own status field. A warning, never a failure.
 */
export function sharedStatusFilterChecks(f: Factory): Check[] {
  const checks: Check[] = [];
  for (const play of listPlaysWithProblems(f).plays) {
    const ref = refString(play);
    const dir = playDir(f, play);
    let prereqs: ReturnType<typeof loadPrereqs>;
    try {
      prereqs = loadPrereqs(dir);
    } catch {
      continue; // not a play file gone bad: the stage that wrote it is held to the schema, and its gate says so
    }
    try {
      if (!prereqs || !loadSetup(f, play)) continue;
    } catch (e) {
      checks.push(damagedPlayCheck(f, damageFrom(f, play, e)));
      continue;
    }
    const found = sharedFilterErrors(prereqs, ref);
    if (!found.length) continue;
    checks.push({
      name: `play ${ref}`,
      ok: null,
      detail: `${found.length} approved audience${found.length === 1 ? "" : "s"} filter on a shared ledger field that other plays overwrite, so records can drop out of the list`,
      fix: `replan to use its own status field: gw reopen ${ref} --gate A --comment "Filter held and review audiences on [GREENWARE] ${play.id}: Status"`,
    });
  }
  return checks;
}

/**
 * Plays waiting at a gate that its approval would refuse on the artifacts alone, usually because they were planned
 * under an older gw whose checks have since tightened (ORCHID-565). A warning: the play is fine to leave, but
 * reviewing it is wasted until it's replanned.
 */
export function gateReplanChecks(f: Factory): Check[] {
  const checks: Check[] = [];
  for (const play of listPlaysWithProblems(f).plays) {
    let r: ReturnType<typeof gateReplan>;
    try {
      r = gateReplan(f, play);
    } catch (e) {
      checks.push(damagedPlayCheck(f, damageFrom(f, play, e)));
      continue;
    }
    if (!r) continue;
    const n = r.checks.length;
    checks.push({
      name: `play ${refString(play)}`,
      ok: null,
      detail: `at Gate ${r.gate}, ${replanSummary(r)}: approving is refused${r.undo ? "" : `, it fails ${n} of today's checks`} (${r.checks[0]!.length > 200 ? `${r.checks[0]!.slice(0, 199)}…` : r.checks[0]}${n > 1 ? "; …" : ""})`,
      fix: forPerson(r.command),
    });
  }
  return checks;
}

/** Clients whose precedent still holds play-scoped entries from before Gate B limited it to client-level facts. A warning: the person decides which to keep. */
export function playScopedPrecedentChecks(f: Factory): Check[] {
  const checks: Check[] = [];
  for (const id of listClients(f)) {
    let legacy: ReturnType<typeof readAnswers>["answers"];
    try {
      legacy = readAnswers(f, id).answers.filter(isPlayScopedEntry);
    } catch (e) {
      checks.push(unreadableClientCheck(f, id, e));
      continue;
    }
    if (!legacy.length) continue;
    checks.push({
      name: `precedent ${id}`,
      ok: null,
      detail: `${legacy.length} play-scoped ${legacy.length === 1 ? "entry" : "entries"} recorded for one play, not client defaults (${legacy.map((a) => a.key).join(", ")})`,
      fix: legacy.map((answer) => `gw client precedent ${id} --forget ${answer.key}`).join("; "),
    });
  }
  return checks;
}

/** A play one unreadable file stops: the file, what is wrong with it, and how to put it back. */
function damagedPlayCheck(f: Factory, d: PlayDamage): Check {
  const inPlay = d.file?.startsWith("plays/");
  // Its state may be what can't be read, so this goes by the files Gate B's approval and Publish leave.
  // In a folder this user can't open nobody can tell, so it may be live.
  const mayBeLive = ["published.json", "approvals/B.json"].some((x) => {
    try {
      return lstatSync(join(f.root, "plays", d.ref, x), { throwIfNoEntry: false });
    } catch {
      return true;
    }
  });
  return {
    name: `play ${d.ref}`,
    ok: false,
    detail: `${d.file ? join(f.root, d.file) : "one of its files"} can't be read, so gw can't show or run this play: ${d.problem.replace(`${d.file}: `, "")}`,
    fix: openAgain(f, d, inPlay ? `plays/${d.ref}` : `clients/${d.client}`) ?? (inPlay && d.problem.includes("only its idea was saved")
      ? `give gw idea the words in plays/${d.ref}/idea.md again and it finishes this play, or restore ${d.file} from git if it was there; then run gw doctor again`
      : inPlay && d.file?.endsWith("/setup.json")
      ? `restore ${d.file} from git${d.problem.includes("failed signature") ? " or undo the edit" : ""}, then run gw doctor again. ${SETUP_WITHOUT_COPY}`
      : inPlay && mayBeLive
      ? `restore ${d.file} from git or a backup, then run gw doctor again. Leave plays/${d.ref} where it is: its workflow may be live, and gw knows of it only from there`
      : inPlay
      ? `restore ${d.file} from git, or move plays/${d.ref} out of plays/, then run gw doctor again`
      // Not existsSync, which says a link whose file is gone isn't there: the client's folder is, and git can't bring its ledger back.
      : d.file && !lstatSync(join(f.root, d.file), { throwIfNoEntry: false })
      ? `put the client's folder back as clients/${d.client}, then run gw doctor again`
      : d.file ? putBack(f, d.file) : "fix the file the message is about, then run gw doctor again"),
  };
}

/** A play that published something, and whose record of it can't be used: nobody can tell what it runs in Clay. */
function publishRecordChecks(f: Factory, named: ReadonlySet<string>): Check[] {
  return listClients(f).flatMap((client) => {
    try {
      return lostPlays(f, client).filter((x) => !named.has(x.ref)).map((x) => ({
        name: `play ${x.ref}`, ok: false, detail: x.why,
        fix: `restore plays/${x.ref}/published.json from git or a backup, then: gw check ${client}`,
      }));
    } catch {
      return []; // the client's own check says why its files can't be read
    }
  });
}

/** A client one of whose files can't be read. The other clients are still checked. */
function unreadableClientCheck(f: Factory, id: string, e: unknown): Check {
  const damage = damageFrom(f, { client: id, id }, e);
  const { file, problem } = damage;
  return { name: `client ${id}`, ok: false, detail: `can't be read, so its plays can't go on: ${problem}`, fix: openAgain(f, damage, `clients/${id}`) ?? putBack(f, file ?? `the file in clients/${id} the message is about`) };
}

/** Remove the retired factory key only after preserving the original file, mirroring the trust fix's backup discipline. */
export function fixRetiredMcpStages(root: string): string | null {
  const path = join(root, "factory.yaml");
  const document = parseDocument(readFileSync(path, "utf8"));
  if (document.errors.length) throw new Error(`factory.yaml can't be safely edited: ${document.errors[0]!.message}`);
  if (!document.hasIn(["agents", "mcpStages"])) return null;
  const backup = `${path}.greenware-backup`;
  copyFileSync(path, backup);
  document.deleteIn(["agents", "mcpStages"]);
  writeAtomic(path, document.toString());
  return backup;
}

/** A client folder whose client.yaml names another id: every command refuses it, so doctor reports the one-line fix. */
export function clientIdentityCheck(f: Factory, id: string): Check | null {
  const wrong = clientIdMismatch(f, id);
  if (!wrong) return null;
  return {
    name: `client ${id} identity`,
    ok: false,
    detail: `clients/${id}/client.yaml says id: ${wrong}, but its folder is clients/${id}: its Clay workspace, login, standards, holdouts and ledger would all be ${wrong}'s`,
    fix: `set id: ${id} in clients/${id}/client.yaml, or move the folder to clients/${wrong}`,
  };
}

/** A client pinned to a workspace another client pins (ORCHID-243): every Clay call for it is refused (`workspace_shared`). */
export function sharedWorkspaceCheck(f: Factory, id: string): Check | null {
  const ws = loadClient(f, id).clayWorkspaceId;
  const others = ws ? otherClientsPinning(f, ws, id) : [];
  if (!ws || !others.length) return null;
  return {
    name: `client ${id} workspace`,
    ok: false,
    detail: `Clay workspace ${ws} is also pinned to ${others.map((o) => `client ${o}`).join(", ")}; one workspace belongs to one client, so every Clay call for ${id} is refused`,
    fix: `give ${id} its own workspace: delete clients/${id}/.clay/ and clayWorkspaceId from clients/${id}/client.yaml, then gw client login ${id} (or fix the other client's client.yaml if it is the stale one)`,
  };
}

/** A play whose own signed record holds more than the ledger does. A note: gw goes on with what the record says. */
export function shortLedgerChecks(f: Factory, id: string): Check[] {
  return listPlays(f, id).flatMap((play) => {
    const short = shortLedger(f, play);
    const problem = spentRecordProblem(f, play);
    const copy = `.greenware/spent/${refString(play)}.json`;
    return short ? [{
      name: `client ${id} ledger`,
      ok: null,
      detail: short,
      fix: problem === "unreadable"
        ? openAgain(f, { ref: refString(play), client: id, id: play.id, file: copy, problem: "no permission to read" }, ".greenware/spent") ?? `give your user permission to read ${copy}`
        : problem
        ? `put ${copy} back from a backup, or compare the play's spend with its runs in Clay`
        : lostLines(f, play).length
          ? `an older, emptied or new clients/${id}/ledger.jsonl is in the place of the one gw wrote: put the newest copy back if you have one. gw counts what the play's record says either way`
          : `put a backup of clients/${id}/ledger.jsonl back if you have one; else read what the play's runs cost in Clay before you approve anything`,
    }] : [];
  });
}

/** Lines of the ledger that hold no record. A note: one is left by a `gw` killed as it wrote, and nothing may be lost by it. */
export function unreadLedgerCheck(f: Factory, id: string): Check | null {
  const unread = unreadLines(f, id);
  if (!unread) return null;
  return {
    name: `client ${id} ledger`,
    ok: null,
    detail: `${unread}, so what they say was spent, or left unanswered, isn't counted`,
    fix: "mend those lines by hand, or from a backup of the file (it is never in git); compare with the workspace's credit usage in Clay when you can't",
  };
}

/**
 * Clay calls the ledger saw start but never answer (ORCHID-239): `gw` was killed, crashed or timed out mid-call,
 * and Clay may have done the work and spent credits. A note, not a failure: the record stays in the ledger.
 */
export function interruptedCallsCheck(f: Factory, id: string): Check | null {
  const { interrupted } = readLedger(f, id, undefined, lostOfClient(f, id));
  if (!interrupted.length) return null;
  const last = interrupted.at(-1)!;
  const n = interrupted.length;
  return {
    name: `client ${id} ledger`,
    ok: null,
    detail: `${n} Clay call${n === 1 ? "" : "s"} started and never answered (may have spent credits); latest: ${interruptedLine(last)}`,
    fix: `check that work in Clay (the play's runs and resources, or the workspace's credit usage around that time), then record what you found: ${resolveCallCommand(id, last.callId)}`,
  };
}

/** A client's workspace.json that gw didn't write (hand-written keys, wrong shape): `gw doctor --fix` re-collects it. Null when fine or not collected yet. */
export function workspaceFactsCheck(f: Factory, id: string): Check | null {
  const problem = workspaceFileProblem(join(clientDir(f, id), "workspace.json"));
  return problem ? { name: `client ${id} workspace facts`, ok: false, detail: `workspace.json can't be used: ${problem}. gw is its only writer.`, fix: commented("gw doctor --fix", "collects it again from Clay") } : null;
}

/**
 * Stage settings files a killed run left behind (a stage agent's settings carry the user's Claude Code key, and a
 * stage deletes its file when it ends). Null when there are none. `gw doctor --fix` removes them.
 */
export function stageSettingsCheck(f: Factory): Check | null {
  const n = staleStageSettings(f).length;
  if (!n) return null;
  return {
    name: "factory stage settings",
    ok: false,
    detail: `${n} leftover stage settings file${n === 1 ? "" : "s"} in .greenware/stages/ (a run was killed before it could clean up; may hold your Claude Code key)`,
    fix: commented("gw doctor --fix", "the next stage run also removes them"),
  };
}

/**
 * `gw doctor`'s factory secret check: a factory whose signing secret is gone can't verify a single record, so say
 * that once, with where to copy the secret from, instead of reporting every play as edited outside the engine. A
 * factory with no play has signed nothing: gw makes the secret with the first one, so its absence is no problem. A
 * damaged one is, because the first play is refused over it.
 */
export function factorySecretCheck(f: Factory): Check | null {
  const empty = !playDirs(f).length;
  if (hasFactorySecret(f.root)) return null;
  const absent = !isThere(secretPath(f.root));
  let signed: string | null = null;
  try {
    if (empty && absent) signed = signedFile(f.root);
  } catch (e) {
    return { name: "factory secret", ok: false, detail: `it is missing, and gw couldn't check whether anything here was signed with it: ${(e as Error).message}`, fix: "make that readable, then run gw doctor again" };
  }
  if (empty && absent && !signed) return null;
  const hint = `${secretHint(f.root)}${signed ? `. ${signed} was signed with it` : ""}`;
  const unreadable = hint.includes("can't be read");
  const { unverified } = listPlaysWithProblems(f);
  const shown = unverified.slice(0, 3).map((x) => refString(x.ref)).join(", ");
  const plays = unverified.length
    ? ` ${unverified.length} play${unverified.length === 1 ? "" : "s"} can't be run here until it is back (${shown}${unverified.length > 3 ? ", …" : ""}).`
    : "";
  return {
    name: "factory secret",
    ok: false,
    detail: `${hint}.${plays}`,
    fix: unreadable ? "chmod 700 .greenware && chmod 600 .greenware/secret   # in the factory's folder; with sudo chown first if another user owns them" : empty && !signed ? "gw doctor --fix" : "copy the original .greenware/secret into this factory (a secure channel, never git), then run gw doctor again",
  };
}

/** Check whether `knowledge/clay-official/cli-reference.md` and `commands.json` exist and match the pinned CLI. */
export function clayCatalogCheck(dir = CLAY_KNOWLEDGE, required = false): Check {
  const name = "clay catalog";
  const reason = clayCatalogStaleReason(dir);
  if (!reason) return { name, ok: true, detail: `cli-reference.md (${CLAY_VERSION})` };
  return { name, ok: required ? false : null, detail: reason, fix: "run gw doctor --fix to refresh the Clay catalog and official skills" };
}

/** Check whether `knowledge/clay-official/agent-plugins` exists and is compatible with the pinned CLI. */
export function clayOfficialSkillsCheck(dir = CLAY_KNOWLEDGE, required = false): Check {
  const name = "clay official skills";
  const reason = clayOfficialSkillsStaleReason(dir);
  if (!reason) {
    const min = readFileSync(join(dir, "agent-plugins", "clay", "cli-min-version"), "utf8").trim();
    return { name, ok: true, detail: `agent-plugins (cli-min-version ${min})` };
  }
  return { name, ok: required ? false : null, detail: reason, fix: "run gw doctor --fix to refresh the Clay catalog and official skills" };
}

/**
 * Folders whose path Claude Code's file rules can't match (ORCHID-722): stages, client agents and maestros refuse to
 * start there. A note for the scripted runner, which starts no Claude Code. A client's folder in plays/ may be a link,
 * so each play is checked where it leads; plays behind one linked client folder are reported once.
 */
export function folderNameChecks(f: Factory): Check[] {
  const names = { factory: "factory folder name", play: "play folder name", skills: "clay skills folder name", clay: "clay cli folder name" };
  const found = unmatchableRuleFolders(f.root);
  if (!found.some((x) => x.what === "factory")) {
    const clients = new Set<string>();
    for (const ref of playDirs(f)) {
      if (clients.has(ref.client)) continue;
      const client = unmatchableFolder("play", join(f.root, "plays", ref.client));
      if (client) clients.add(ref.client);
      const x = client ?? unmatchableFolder("play", playDir(f, ref));
      if (x) found.push(x);
    }
  }
  return found.map((x) => {
    const { why, fix } = unmatchableFolderText(x);
    return { name: names[x.what], ok: f.config.runner === "scripted" ? null : false, detail: `${why}: gw doesn't start an agent there`, fix: `${fix}, then gw doctor again` };
  });
}

/** Everything a new GTM engineer needs, checked in one place, with the fix for each gap. */
export function runDoctor(bun = bunCheck()): Check[] {
  const checks: Check[] = [];
  checks.push(bun);
  if (bun.ok === false) return checks;
  const { check: claudeFound, version: claude } = claudeCheck();
  checks.push(claudeFound);
  const oldClaude = claudeVersionCheck(claude);
  if (oldClaude) checks.push(oldClaude);
  const widenedClaude = claudeBoundaryCheck();
  if (widenedClaude) checks.push(widenedClaude);
  const managedClaude = claudeManagedRulesCheck();
  if (managedClaude) checks.push(managedClaude);
  const bin = clayBin();
  const clay = clayVersion(bin);
  const clayCheck: Check = {
    name: "clay (official Clay CLI)",
    ok: clay === CLAY_VERSION ? true : clay || process.env.GW_CLAY_BIN !== undefined ? false : null,
    detail: clay === CLAY_VERSION ? `${clay} (matches commands.json)` : `${clay ?? "not found"}; commands.json requires exactly ${CLAY_VERSION}`,
    fix: process.env.GW_CLAY_BIN !== undefined
      ? `unset GW_CLAY_BIN, then gw doctor --fix (or point GW_CLAY_BIN at Clay ${CLAY_VERSION})`
      : commented("gw doctor --fix", "installs the pinned Clay CLI"),
  };
  checks.push(clayCheck);
  const catalogCheck = clayCatalogCheck(CLAY_KNOWLEDGE, clayCheck.ok === true);
  const skillsCheck = clayOfficialSkillsCheck(CLAY_KNOWLEDGE, clayCheck.ok === true);
  checks.push(catalogCheck, skillsCheck);
  const h = new Herdr();
  const herdr = version(h.bin);
  const server = herdr ? h.serverStatus() : { running: false, version: null };
  checks.push(herdrCheck(herdr, server.running, server.version));
  // Reads config.toml only; it needs no running server.
  const config = herdr ? spawnSync(h.bin, ["config", "check"], { encoding: "utf8", timeout: 10_000 }) : null;
  const configCheck = herdrConfigCheck(config && !config.error ? config : null);
  if (configCheck) checks.push(configCheck);
  checks.push(...skillChecks(skillFolders(), claude ? claudePlugins() : null));

  const root = findFactoryRoot();
  if (!root) {
    checks.push({ name: "factory", ok: false, detail: "no factory.yaml here or above", fix: commented("gw init", "in the folder that will hold your clients and plays") });
    return checks;
  }
  let f: Factory;
  try {
    f = loadFactory();
  } catch (e) {
    checks.push({ name: "factory", ok: false, detail: (e as Error).message, fix: "fix factory.yaml as the message says, then run gw doctor again" });
    return checks;
  }
  checks.push({ name: "factory", ok: true, detail: `${f.root} · runner=${f.config.runner} · clay=${f.config.clay}` });
  checks.push(...folderNameChecks(f));
  if (f.config.agents.mcpStages !== undefined) {
    checks.push({ name: "factory.yaml", ok: null, detail: "agents.mcpStages is retired and has no effect: play stages never load MCP", fix: "delete the agents.mcpStages key" });
  }
  const secretCheck = factorySecretCheck(f);
  if (secretCheck) checks.push(secretCheck);
  const { unverified } = listPlaysWithProblems(f);
  // A play folder gw can't read is a failure, not a blank: `gw status` warns about it, and doctor must not
  // print an all-clear over work it skipped.
  const damaged = damagedPlays(f);
  for (const d of damaged) checks.push(damagedPlayCheck(f, d));
  checks.push(...publishRecordChecks(f, new Set(damaged.map((d) => d.ref))));
  if (!secretCheck && unverified.length) {
    const shown = unverified.slice(0, 3).map((x) => refString(x.ref)).join(", ");
    checks.push({
      name: "play signatures",
      ok: false,
      detail: `${unverified.length} play${unverified.length === 1 ? "" : "s"} can't be run here (${shown}${unverified.length > 3 ? ", …" : ""}): ${unverified[0]!.message}`,
      fix: "restore the record from git, or, if this factory was moved, copy the original .greenware/secret into it (a secure channel, never git); then run gw doctor again",
    });
  }
  if (f.config.clay === "live") {
    if (!clay) clayCheck.ok = false;
    if (catalogCheck.ok === null) catalogCheck.ok = false;
    if (skillsCheck.ok === null) skillsCheck.ok = false;
  } else if (f.config.clay === "twin") {
    if (catalogCheck.ok === false) catalogCheck.ok = null;
    if (skillsCheck.ok === false) skillsCheck.ok = null;
  }
  checks.push(toolCheckout(PACKAGE_ROOT, f.config.clay === "live"));
  checks.push(factoryTrustCheck(f));
  const leftovers = stageSettingsCheck(f);
  if (leftovers) checks.push(leftovers);
  checks.push(factoryGitCheck(f));
  const ignores = ignoreLinesCheck(f);
  if (ignores) checks.push(ignores);
  checks.push(...sharedStatusFilterChecks(f));
  checks.push(...gateReplanChecks(f));
  checks.push(...playScopedPrecedentChecks(f));
  const clients = listClients(f);
  if (!clients.length) checks.push({ name: "clients", ok: false, detail: "none yet", fix: commented("gw client add <id> --domain <company.com>", "then gw client login") });
  const checkClient = (id: string): void => {
    const identity = clientIdentityCheck(f, id);
    if (identity) {
      checks.push(identity);
      return; // loadClient refuses it, so its login can't be checked either
    }
    const c = loadClient(f, id);
    clientReadiness(f, id); // reads the client's standards, decisions and fields: one that can't be read is this client's problem
    const home = clayConfigHome(f, c);
    const shared = sharedWorkspaceCheck(f, id);
    if (shared) checks.push(shared);
    // The same check stops its next play from starting; here it is found before someone tries.
    const doubt = workspaceDoubt(c);
    if (doubt) checks.push({ name: `client ${id} workspace`, ok: false, detail: `${c.clayWorkspaceId} may not be ${printable(c.name)}'s, and nobody has confirmed it: ${printable(doubt)}`, fix: `gw client login ${id}` });
    checks.push(...shortLedgerChecks(f, id));
    const unread = unreadLedgerCheck(f, id);
    if (unread) checks.push(unread);
    const interrupted = interruptedCallsCheck(f, id);
    if (interrupted) checks.push(interrupted);
    const facts = workspaceFactsCheck(f, id);
    if (facts) checks.push(facts);
    if (f.config.clay === "twin") {
      checks.push({ name: `client ${id}`, ok: true, detail: "twin mode (no Clay login needed)" });
      return;
    }
    if (!c.clayWorkspaceId) {
      checks.push({ name: `client ${id}`, ok: false, detail: "no clayWorkspaceId pinned", fix: commented(`gw client login ${id}`, "the checklist is in gw client status") });
      return;
    }
    if (clayCheck.ok !== true) {
      checks.push({ name: `client ${id}`, ok: false, detail: "login not checked without the pinned Clay CLI", fix: "fix the Clay CLI first (under Clay above), then run gw doctor again" });
      return;
    }
    const r = runClay(["whoami"], { env: { ...process.env, CLAY_CONFIG_HOME: home }, timeout: 30_000 }, bin);
    let ws: string | undefined;
    try {
      ws = (JSON.parse(r.stdout) as { workspace?: { id?: string } }).workspace?.id;
    } catch {
      /* not signed in */
    }
    checks.push(
      ws === c.clayWorkspaceId
        ? { name: `client ${id}`, ok: true, detail: `signed in to ${ws}` }
        : {
            name: `client ${id}`,
            ok: false,
            detail: ws ? `signed in to ${ws}, expected ${c.clayWorkspaceId}` : `not signed in (${existsSync(home) ? "login expired?" : "no login yet"})`,
            fix: `gw client login ${id}`,
          },
    );
  };
  // One client's unreadable file is that client's failure; the others are still checked.
  for (const id of [...clients, ...lostClients(f)]) {
    try {
      checkClient(id);
    } catch (e) {
      checks.push(unreadableClientCheck(f, id, e));
    }
  }
  // Two checks can meet the same unreadable file: say it once.
  const seen = new Set<string>();
  return checks.filter((c) => c.ok !== false || (!seen.has(`${c.name}\n${c.detail}`) && seen.add(`${c.name}\n${c.detail}`)));
}

/** The command a fix is, without what is said about it; null when the fix is in words. */
export function fixCommand(fix: string | undefined): string | null {
  // A quoted path can hold a " # ", and what is said about the command has no quote in it.
  if (/^(chmod|sudo) /.test(fix ?? "")) return fix!.replace(/\s+# [^']*$/, "");
  return fix?.startsWith("gw ") ? fix.split(/\s+# /)[0]!.trim() : null;
}

/** The section of `gw doctor` a check belongs in, from its name. */
export const DOCTOR_GROUPS = ["tools", "Clay", "Herdr", "factory", "clients"] as const;
export function doctorGroup(name: string): (typeof DOCTOR_GROUPS)[number] {
  if (/^clay\b/.test(name)) return "Clay";
  if (/^herdr\b/.test(name)) return "Herdr";
  if (/^(factory|play\b|claude trusts)/.test(name)) return "factory";
  if (/^(clients?|precedent)\b/.test(name)) return "clients";
  return "tools";
}

/** Everything `gw doctor --fix` may do (src/cli/main.ts), in its order. It is one command, so a check that names it says all of it first. */
export const FIX_DOES = [
  "installs the pinned Clay CLI, in ~/.greenware",
  "takes the clay command an older Greenware put on your PATH away again (one you installed yourself stays)",
  "refreshes the Clay catalog and Clay's official skills",
  "trusts the factory folder in Claude Code, when stages run in Herdr (backs up ~/.claude.json)",
  "deletes stage settings files a killed run left behind",
  "takes the retired agents.mcpStages out of factory.yaml (backs it up)",
  "makes a new signing secret when the one there can't be read and signed nothing (keeps the old file)",
  "adds missing lines at the end of the factory's .gitignore",
  "takes private data out of the event logs git tracks (events.jsonl; every event stays)",
  "collects a client's workspace.json again from Clay when it can't be used",
];

/**
 * Every check, grouped (tools, Clay, Herdr, factory, clients), after a one-line verdict. A pass is one line; a
 * problem (✗, red) or a note (·) wraps its whole detail under the row, and every problem ends with its `next:`.
 * Returns the exit code: 1 when anything failed.
 */
export function printDoctor(checks: Check[]): number {
  const failed = checks.filter((c) => c.ok === false);
  const notes = checks.filter((c) => c.ok === null);
  const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;
  console.log(
    failed.length
      ? `${red("✗")} ${plural(failed.length, "problem")} to fix${notes.length ? `, ${plural(notes.length, "note")}` : ""}.`
      : `${green("✓")} Everything gw needs is in place${notes.length ? ` (${plural(notes.length, "note")})` : ""}.`,
  );
  const width = termWidth();
  const nameWidth = Math.min(26, Math.max(...checks.map((c) => c.name.length)));
  const pad = " ".repeat(4 + nameWidth + 2);
  for (const group of DOCTOR_GROUPS) {
    const inGroup = checks.filter((c) => doctorGroup(c.name) === group);
    if (!inGroup.length) continue;
    console.log(`\n${bold(group)}`);
    for (const c of inGroup) {
      const mark = c.ok === true ? green("✓") : c.ok === null ? dim("·") : red("✗");
      const name = truncate(c.name, nameWidth).padEnd(nameWidth);
      const room = width - pad.length;
      if (c.ok === true) {
        console.log(`  ${mark} ${name}  ${dim(truncate(c.detail, room))}`);
        continue;
      }
      const [first, ...rest] = wrapHanging(c.detail, room);
      console.log(`  ${mark} ${c.ok === false ? red(name) : name}  ${first}`);
      for (const l of rest) console.log(pad + l);
      if (!c.fix) continue;
      const lead = c.ok === false ? "next: " : "→ ";
      const command = fixCommand(c.fix);
      // A command stays whole on its line, so it pastes; what is said about it follows as a comment, or under it.
      const fix = command && lead.length + c.fix.length > room
        ? [`${lead}${command}`, ...wrapHanging(c.fix.slice(command.length).trim(), room - lead.length, "# ").map((l) => " ".repeat(lead.length) + l)].filter((l) => l.trim())
        : command ? [`${lead}${c.fix}`] : wrapHanging(`${lead}${c.fix}`, room, " ".repeat(lead.length));
      console.log(pad + (c.ok === false ? nextLine(fix[0]!.slice(lead.length)) : dim(fix[0]!)));
      for (const l of fix.slice(1)) console.log(pad + (c.ok === false ? l : dim(l)));
    }
  }
  if (checks.some((c) => c.ok !== true && /\bgw doctor --fix\b/.test(`${c.fix ?? ""} ${c.detail}`))) {
    console.log(`\n${bold("What gw doctor --fix does")}, all in one go, each only where it's needed:`);
    for (const x of FIX_DOES) for (const l of wrapHanging(x, width - 4).map((line, i) => `  ${i ? " " : "·"} ${line}`)) console.log(dim(l));
  }
  if (failed.length) {
    const command = failed.map((c) => fixCommand(c.fix)).find((x) => x !== null);
    console.log("");
    console.log(nextLine(command ?? "gw doctor", command ? `then the other ${failed.length > 1 ? "fixes" : "checks"} above` : "again, after the fixes above"));
  }
  return failed.length ? 1 : 0;
}
