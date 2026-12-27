import { spawnSync } from "node:child_process";
import { loadFactory } from "./factory.ts";
import { FactoryError } from "./fsutil.ts";

/**
 * `--branch` for client-level writes (GitHub #150): on a factory whose default branch only takes pull requests,
 * make the change on its own `client/<id>/<change>` branch as one commit, then switch back, so the branch the
 * person was on (usually main) keeps the working tree it had. Never pushes or opens the PR: it prints how.
 */

export interface ClientChange {
  client: string;
  /** The `<change>` part of the branch name (`decide-outreach.sequencer`); sanitized to a valid ref. */
  slug: string;
  /** The commit subject (`acme: decide outreach.sequencer`). */
  title: string;
  /** The command that made it, for the commit body. */
  command: string;
}

export type BranchOutcome =
  /** Committed on the branch and switched back to `base`. */
  | { kind: "committed"; branch: string; base: string; commit: string; files: string[]; remote: boolean }
  /** The command changed nothing: no branch is left behind. */
  | { kind: "unchanged"; base: string }
  /** Committed, but the command also changed files outside the client's folder: still on the branch, so they don't land on `base`. */
  | { kind: "stayed"; branch: string; base: string; commit: string | null; files: string[]; leftover: string[]; remote: boolean };

interface Git {
  (args: string[]): { status: number | null; stdout: string; stderr: string };
}

function gitIn(root: string): Git {
  return (args) => {
    const r = spawnSync("git", ["-C", root, ...args], { encoding: "utf8", timeout: 30_000 });
    return { status: r.error ? null : r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  };
}

const lines = (s: string) => s.split("\n").filter((l) => l.trim());

/**
 * What the working tree holds that no commit does, as `git status` lists it. When gw saves plays by itself (ORCHID-753),
 * the plays and index entries not merged yet are on branches of their own, so here they aren't unfinished work.
 */
function unfinished(git: Git, root: string): string[] {
  const saved = Boolean(loadFactory(root).config.saves);
  return lines(git(["status", "--porcelain"]).stdout).filter((l) => !(saved && /^\?\? "?(?:plays|index)\//.test(l)));
}

/** A `<change>` fit for a ref: letters, digits, `.`, `_`, `-`; no leading/trailing dots or dashes, no `..`. */
export function branchSlug(text: string): string {
  const s = text
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/\.{2,}/g, ".")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .replace(/\.lock$/i, "-lock")
    .slice(0, 60)
    .replace(/[-.]+$/g, "");
  return s || "change";
}

/** Why `--branch` can't run here (null when it can), and the branch it would start from. */
function preflight(git: Git, root: string, client: string): { base: string } {
  if (git(["rev-parse", "--is-inside-work-tree"]).stdout.trim() !== "true") {
    throw new FactoryError(`--branch commits the change on a git branch, but ${root} isn't a git repo. Run the command without --branch, or put the factory in git first (git init, then commit it).`);
  }
  if (git(["rev-parse", "--verify", "--quiet", "HEAD"]).status !== 0) {
    throw new FactoryError(`--branch starts the change's branch from your current commit, but this repo has no commits yet. Commit the factory first (git add -A && git commit -m "factory: initial").`);
  }
  const base = git(["symbolic-ref", "--short", "--quiet", "HEAD"]).stdout.trim();
  if (!base) throw new FactoryError("--branch needs a branch to come back to, but HEAD is detached. Switch to the branch the pull request should go into (git switch main), then run it again.");
  // The branch stages the whole client folder. A Clay login must never be committed; a committed ledger is put back to
  // its old copy when git returns to the base branch, and the spend recorded since is forgotten.
  const dir = `clients/${client}`;
  for (const { path, probe, what } of [
    { path: `${dir}/.clay/`, probe: `${dir}/.clay/config.json`, what: "the Clay login" },
    { path: `${dir}/ledger.jsonl`, probe: `${dir}/ledger.jsonl`, what: "the record of what its Clay calls spent" },
  ]) {
    if (git(["check-ignore", "--quiet", "--no-index", probe]).status !== 0) {
      throw new FactoryError(`--branch commits ${client}'s folder, but this repo's .gitignore doesn't keep ${path} (${what}) out of git. Add gw init's ignores (clients/*/.clay/, clients/*/gold/, clients/*/ledger.jsonl, .greenware/), commit that, then run it again. Nothing was changed.`);
    }
    // An ignore line does nothing for a file git already tracks.
    if (git(["ls-files", "--", path]).stdout.trim()) {
      throw new FactoryError(`--branch commits ${client}'s folder, but git already tracks ${path} (${what}), so .gitignore doesn't keep it out. Stop tracking it (git rm -r --cached ${path}, which keeps the file on disk), commit that, then run it again. Nothing was changed.`);
    }
  }
  const dirty = unfinished(git, root);
  if (dirty.length) {
    throw new FactoryError(
      `--branch needs a clean working tree, so the branch holds only this change: ${dirty.length} uncommitted or untracked ${dirty.length === 1 ? "change" : "changes"} (${dirty.slice(0, 3).map((l) => l.slice(3)).join(", ")}${dirty.length > 3 ? ", …" : ""}). Commit or stash ${dirty.length === 1 ? "it" : "them"} first (git status lists them), then run it again. Nothing was changed.`,
    );
  }
  if (git(["var", "GIT_COMMITTER_IDENT"]).status !== 0) {
    throw new FactoryError('--branch commits the change, but git has no name and email for you. Set them (git config --global user.name "…" and user.email "…"), then run it again. Nothing was changed.');
  }
  return { base };
}

/** `client/<id>/<slug>`, with `-2`, `-3`, … when that branch exists already. */
function freeBranch(git: Git, client: string, slug: string): string {
  const stem = `client/${client}/${branchSlug(slug)}`;
  for (let n = 1; ; n++) {
    const name = n === 1 ? stem : `${stem}-${n}`;
    if (git(["check-ref-format", "--branch", name]).status !== 0) throw new FactoryError(`"${name}" isn't a valid git branch name.`);
    if (git(["rev-parse", "--verify", "--quiet", `refs/heads/${name}`]).status !== 0) return name;
  }
}

function must(git: Git, args: string[], what: string): string {
  const r = git(args);
  if (r.status !== 0) throw new FactoryError(`git couldn't ${what}: ${(r.stderr || r.stdout).trim().split("\n")[0] ?? `git ${args[0]} failed`}`);
  return r.stdout.trim();
}

/**
 * Run `change` on a new `client/<id>/<slug>` branch and commit what it wrote under `clients/<id>/`, then switch
 * back. Refuses before anything happens on a non-git factory, an unborn or detached HEAD, a dirty tree, a missing
 * git identity, or ignores that would let a Clay login in. If the command fails, a clean branch is removed and the
 * person is put back where they were; a branch with partial changes is left checked out (`onFailure` says so)
 * rather than discarded or carried over.
 */
export async function onClientBranch<T>(
  root: string,
  change: ClientChange,
  run: () => Promise<T>,
  onFailure: (message: string) => void = () => {},
): Promise<{ result: T; outcome: BranchOutcome }> {
  const git = gitIn(root);
  const { base } = preflight(git, root, change.client);
  const branch = freeBranch(git, change.client, change.slug);
  const remote = git(["remote", "get-url", "origin"]).status === 0;
  must(git, ["checkout", "--quiet", "-b", branch], `create branch ${branch}`);
  const backToBase = () => {
    must(git, ["checkout", "--quiet", base], `switch back to ${base}`);
    git(["branch", "--quiet", "-D", branch]);
  };
  let result: T;
  try {
    result = await run();
  } catch (e) {
    if (!unfinished(git, root).length) backToBase();
    else {
      const dir = `clients/${change.client}`;
      // Only this command's own changes: plays that aren't merged yet lie in the folder untracked, and stay.
      const others = unfinished(git, root).map((l) => l.slice(3)).filter((p) => !p.replace(/^"/, "").startsWith(`${dir}/`));
      onFailure(`The command failed on branch ${branch}, and its partial changes are there (git status). ${base} is as it was. To drop what it changed for ${change.client} and go back: git checkout -- ${dir} && git clean -fd -- ${dir} && git switch ${base} && git branch -D ${branch}${others.length ? `. It also left ${others.slice(0, 3).join(", ")}${others.length > 3 ? ` and ${others.length - 3} more` : ""}: look at ${others.length === 1 ? "that" : "those"} first, the commands above don't touch ${others.length === 1 ? "it" : "them"}` : ""}`);
    }
    throw e;
  }
  git(["add", "--all", "--", `clients/${change.client}`]);
  const staged = lines(git(["diff", "--cached", "--name-only"]).stdout);
  let commit: string | null = null;
  if (staged.length) {
    const r = git(["commit", "--quiet", "-m", change.title, "-m", `Made with: ${change.command} --branch`]);
    if (r.status !== 0) {
      onFailure(`git couldn't commit on branch ${branch} (${(r.stderr || r.stdout).trim().split("\n")[0]}). The change is staged there; ${base} is as it was.`);
      throw new FactoryError(`git commit failed on ${branch}; the change is staged there, uncommitted.`);
    }
    commit = git(["rev-parse", "--short", "HEAD"]).stdout.trim();
  }
  const leftover = unfinished(git, root).map((l) => l.slice(3));
  if (leftover.length) return { result, outcome: { kind: "stayed", branch, base, commit, files: staged, leftover, remote } };
  if (!commit) {
    backToBase();
    return { result, outcome: { kind: "unchanged", base } };
  }
  must(git, ["checkout", "--quiet", base], `switch back to ${base}`);
  return { result, outcome: { kind: "committed", branch, base, commit, files: staged, remote } };
}

/** The branch checked out now: inside a `--branch` command, the one its change goes on. */
export const branchNow = (root: string): string => must(gitIn(root), ["symbolic-ref", "--short", "HEAD"], "name the current branch");

/** What to tell the person after `--branch`: where the change is and the commands that send it (never run here). */
export function branchOutcomeLines(o: BranchOutcome): string[] {
  if (o.kind === "unchanged") return [`Nothing changed, so no branch was made; you're still on ${o.base}.`];
  const send = [
    ...(o.remote ? [] : ["# this repo has no origin remote yet: add one first (gh repo create <org>/<name>-factory --private --source .)"]),
    `git push -u origin ${o.branch}`,
    `gh pr create --base ${o.base} --head ${o.branch} --fill`,
  ];
  if (o.kind === "stayed") {
    return [
      `${o.commit ? `Committed ${o.files.length} ${o.files.length === 1 ? "file" : "files"} on ${o.branch} (${o.commit})` : `Made branch ${o.branch}`}, but the command also changed files outside the client's folder: ${o.leftover.join(", ")}.`,
      `You're still on ${o.branch}, so they don't land on ${o.base}. Commit or drop them there, then git switch ${o.base}. To open the pull request:`,
      ...send.map((l) => `  ${l}`),
    ];
  }
  return [
    `✓ Committed on ${o.branch} (${o.commit}): ${o.files.join(", ")}`,
    `  You're back on ${o.base}, unchanged. To open the pull request (gw doesn't push):`,
    ...send.map((l) => `  ${l}`),
  ];
}
