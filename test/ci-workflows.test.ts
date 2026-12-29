/**
 * The repository's factory contract, held as tests: the workflows, agent.yaml and the agent instructions agree with
 * each other. MAINTAINING.md describes what they add up to.
 */
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { boundaryFiles, checkedWorkflows, securityBoundary, uncheckedWorkflows } from "../scripts/ci/pullfrog-autofix.ts";
import { trackedFiles } from "../scripts/ci/select-tests.ts";

const ROOT = join(import.meta.dir, "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");
const WORKFLOWS = readdirSync(join(ROOT, ".github", "workflows")).filter((f) => f.endsWith(".yml")).map((f) => `.github/workflows/${f}`);
// Workflow YAML is untyped.
const workflow = (p: string): any => parse(read(p));
const agent = parse(read("agent.yaml"));

const VERIFY = "${{ vars.VERIFY_RUNNER || 'jog' }}";
const VERIFY_SAME_REPO =
  "${{ (github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository) && (vars.VERIFY_RUNNER || 'jog') || 'ubuntu-latest' }}";
const PULLFROG = "${{ vars.PULLFROG_RUNNER || 'jog' }}";
const SAME_REPO_PR = "github.event.pull_request.head.repo.full_name == github.repository";
const SAME_REPO_RUN = "github.event.workflow_run.head_repository.full_name == github.repository";
const RELEASE = ".github/workflows/release.yml";

// This repository is public: a fork's pull request must never default to Jog. (The routing is a default, not a guard;
// MAINTAINING.md names the settings that are.) A release holds a write token, so it always runs on a fresh
// GitHub-hosted machine, never a Jog machine that may be reused.
test("every job runs on its runner variable, and a fork's pull request defaults to GitHub-hosted runners or skips the job", () => {
  for (const file of WORKFLOWS) {
    const wf = workflow(file);
    const forksPossible = "pull_request" in (wf.on ?? {});
    for (const [name, job] of Object.entries<{ "runs-on": string; if?: string }>(wf.jobs)) {
      const runsOn = job["runs-on"];
      if (file.includes("pullfrog")) expect(`${file} ${name}: ${runsOn}`).toBe(`${file} ${name}: ${PULLFROG}`);
      else if (file === RELEASE) expect(`${file} ${name}: ${runsOn}`).toBe(`${file} ${name}: ubuntu-latest`);
      else if (forksPossible && runsOn === VERIFY) expect(`${file} ${name}: ${job.if ?? ""}`).toContain(SAME_REPO_PR);
      else expect(`${file} ${name}: ${runsOn}`).toBe(`${file} ${name}: ${VERIFY_SAME_REPO}`);
    }
  }
  // Autofix runs from the default branch after a check workflow, including one a fork's pull request started.
  expect(workflow(".github/workflows/pullfrog-autofix.yml").jobs.decide.if).toStartWith(`${SAME_REPO_RUN} && (`);
});

// The suite outgrew one job: on 2026-12-28 its ten parts took 203 minutes together, and a job here had 45.
test("a release runs every test and the typecheck on the commit it tags, and publishes only when all of them passed", () => {
  const jobs = workflow(RELEASE).jobs;
  expect(jobs.publish.needs.sort()).toEqual(["check", "test", "typecheck"]);
  // An `if` could publish past a failed part.
  for (const name of ["typecheck", "test", "publish"]) expect(`${name} if: ${jobs[name].if}`).toBe(`${name} if: undefined`);
  for (const name of ["typecheck", "test"]) expect(jobs[name]["continue-on-error"]).toBeUndefined();
  const uses = (name: string) => jobs[name].steps.find((s: { uses?: string }) => s.uses?.startsWith("actions/checkout@")).with.ref;
  for (const name of ["typecheck", "test", "publish"]) expect(`${name}: ${uses(name)}`).toBe(`${name}: \${{ needs.check.outputs.sha }}`);

  const parts: number[] = jobs.test.strategy.matrix.part;
  const run = jobs.test.steps.find((s: { env?: { PART?: string } }) => s.env?.PART);
  expect(parts).toEqual(Array.from({ length: parts.length }, (_, i) => i + 1));
  expect(run.env.PART).toBe(`\${{ matrix.part }}/${parts.length}`);
  expect(run.run).toContain('split-tests.ts "$PART" all');
  expect(jobs.typecheck.steps.at(-1).run).toBe("bun run typecheck");
});

// The watcher's check job installs and runs a package downloaded from npm, so it holds no write permission; only the
// job that opens the issue may write, and only issues.
test("the Clay CLI watch's check job can't write, and its report job can write only issues", () => {
  const wf = workflow(".github/workflows/clay-cli-watch.yml");
  expect(wf.permissions).toEqual({ contents: "read" });
  expect(Object.keys(wf.on).sort()).toEqual(["schedule", "workflow_dispatch"]);
  const perms = wf.jobs.check.permissions;
  if (perms !== undefined) {
    expect(typeof perms).toBe("object");
    for (const [scope, level] of Object.entries(perms)) expect(`${scope}: ${level}`).not.toEndWith(": write");
  }
  expect(wf.jobs.report.permissions).toEqual({ issues: "write" });
  expect(wf.jobs.report.needs).toBe("check");
});

test("every pull_request workflow is either one autofix watches or listed with the reason it isn't", () => {
  const prWorkflows = WORKFLOWS.filter((f) => "pull_request" in (workflow(f).on ?? {}));
  const known = [...checkedWorkflows.map((w) => w.path), ...Object.keys(uncheckedWorkflows)];
  expect(prWorkflows.sort()).toEqual(known.sort());
  for (const w of checkedWorkflows) expect(workflow(w.path).name).toBe(w.name);
  expect(workflow(".github/workflows/pullfrog-autofix.yml").on.workflow_run.workflows).toEqual([...checkedWorkflows.map((w) => w.name), "Pullfrog"]);
});

test("the checks agent.yaml requires for an agent merge exist", () => {
  // Green PRs merge as they are (RELAY-193); validate on the push to main is the backstop.
  expect(agent.merge.requiredChecks).toEqual(["validate", "pullfrog-approval"]);
  expect(Object.keys(workflow(".github/workflows/ci.yml").jobs)).toContain("validate");
  // Every size, Critical too, once an independent security review of the head is recorded (ORCHID-783, RELAY-252).
  expect(agent.merge.sizes).toEqual(["Routine", "Elevated", "Critical"]);
});

test("Brandon still merges what a revert can't undo: releases, deploys, session records and the plugins that follow main", () => {
  const files = trackedFiles(ROOT);
  const reserved = (path: string) => (agent.brandonMerges as string[]).some((g) => new Bun.Glob(g).match(path));
  for (const path of ["scripts/ci/select-tests.ts", "scripts/release.sh", "site/index.html", "site/vercel.json", "docs-site/vercel.json", ".entire/settings.json", ".claude-plugin/marketplace.json", "claude-plugin/.claude-plugin/plugin.json", "claude-plugin/hooks/hooks.json", "herdr-plugin/herdr-plugin.toml"]) {
    expect(`${path}: tracked ${files.includes(path)}, reserved ${reserved(path)}`).toBe(`${path}: tracked true, reserved true`);
  }
  // With brandonMerges declared the gate no longer reads oneWayDoors: a path added there would guard nothing.
  expect(agent.merge.oneWayDoors).toBeUndefined();
});

test("a change to what goes live, what it costs or what the checks run always needs a recorded security review", () => {
  const critical = (path: string) => (agent.risk.critical as string[]).some((g) => new Bun.Glob(g).match(path));
  for (const path of ["src/core/golive-publish.ts", "src/core/credits.ts", "src/core/gates.ts", "src/core/meter.ts", "src/clay/clayx.ts", "package.json", "bunfig.toml", "docs-site/package.json"]) {
    expect(`${path}: ${critical(path)}`).toBe(`${path}: true`);
  }
});

test("every risk.critical path also gets Pullfrog's security review", () => {
  const boundary = securityBoundary(read("agent.yaml"));
  for (const glob of agent.risk.critical as string[]) {
    const sample = glob.replace("**", "x/y.ts").replace("*", "x");
    expect(`${glob} -> ${boundaryFiles([sample], boundary).join(",")}`).toBe(`${glob} -> ${sample}`);
  }
});

test("every security path and every path Brandon merges names files that exist, so a typo never quietly guards nothing", () => {
  const files = trackedFiles(ROOT);
  const globs = [...(agent.risk.security as string[]), ...(agent.brandonMerges as string[])];
  expect(agent.brandonMerges.length).toBeGreaterThan(0);
  for (const glob of globs) expect(`${glob}: ${files.some((f) => new Bun.Glob(glob).match(f))}`).toBe(`${glob}: true`);
});

test("the verify skill agent.yaml names exists, and Claude Code and Codex see the same one", () => {
  const dir = agent.verify as string;
  expect(existsSync(join(ROOT, dir, "SKILL.md"))).toBe(true);
  const frontmatter = (p: string) => read(p).split("---")[1];
  expect(frontmatter(".claude/skills/greenware-verify/SKILL.md")).toBe(frontmatter(`${dir}/SKILL.md`));
  for (const link of read(`${dir}/features/README.md`).matchAll(/\]\(([\w-]+\.md)\)/g)) expect(existsSync(join(ROOT, dir, "features", link[1]!))).toBe(true);
});

test("Claude Code never loads the fake client context in fixtures and examples as instructions", () => {
  const excludes: string[] = JSON.parse(read(".claude/settings.json")).claudeMdExcludes;
  const nested = trackedFiles(ROOT).filter((f) => f.endsWith("CLAUDE.md") && f.includes("/"));
  expect(nested.length).toBeGreaterThan(0);
  for (const f of nested) expect(`${f}: ${excludes.some((g) => new Bun.Glob(g).match(join(ROOT, f)))}`).toBe(`${f}: true`);
});

test("session checkpoints can only go to the private checkpoint repository", () => {
  const entire = JSON.parse(read(".entire/settings.json"));
  expect(entire.strategy_options.checkpoint_remote).toEqual({ provider: "github", repo: agent.entire.checkpoints });
  expect(agent.entire.checkpoints).not.toBe(agent.linear.githubIssues.repository);
  expect(entire.checkpoints.primary.type).toBe("git-refs");
});
