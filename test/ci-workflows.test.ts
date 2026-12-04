/**
 * The repository's factory contract, held as tests: the workflows, agent.yaml and the agent instructions agree with
 * each other. .github/MAINTAINING.md describes what they add up to.
 */
import { expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { boundaryFiles, checkedWorkflows, uncheckedWorkflows } from "../scripts/ci/pullfrog-autofix.ts";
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

test("every job runs on the runner variables, and fork PRs are routed to GitHub-hosted runners", () => {
  for (const file of WORKFLOWS) {
    const wf = workflow(file);
    const isPullfrog = file.includes("pullfrog");
    const forksPossible = "pull_request" in (wf.on ?? {});
    for (const [name, job] of Object.entries<{ "runs-on": string; if?: string }>(wf.jobs)) {
      const runsOn = job["runs-on"];
      if (isPullfrog) expect(`${file} ${name}: ${runsOn}`).toBe(`${file} ${name}: ${PULLFROG}`);
      else if (forksPossible && runsOn === VERIFY) {
        // Only a job that never runs for a fork may use the plain variable.
        expect(`${file} ${name}: ${job.if ?? ""}`).toContain("github.event.pull_request.head.repo.full_name == github.repository");
      } else expect(`${file} ${name}: ${runsOn}`).toBe(`${file} ${name}: ${VERIFY_SAME_REPO}`);
    }
  }
});

test("every pull_request workflow is either one autofix watches or listed with the reason it isn't", () => {
  const prWorkflows = WORKFLOWS.filter((f) => "pull_request" in (workflow(f).on ?? {}));
  const known = [...checkedWorkflows.map((w) => w.path), ...Object.keys(uncheckedWorkflows)];
  expect(prWorkflows.sort()).toEqual(known.sort());
  for (const w of checkedWorkflows) expect(workflow(w.path).name).toBe(w.name);
  expect(workflow(".github/workflows/pullfrog-autofix.yml").on.workflow_run.workflows).toEqual([...checkedWorkflows.map((w) => w.name), "Pullfrog"]);
});

test("the checks agent.yaml requires for an agent merge exist", () => {
  expect(agent.merge.requiredChecks).toEqual(["validate", "main-current", "pullfrog-approval"]);
  expect(Object.keys(workflow(".github/workflows/ci.yml").jobs)).toContain("validate");
  expect(read("scripts/ci/main-current.ts")).toContain('export const statusContext = "main-current";');
  // Critical changes are never agent-merged.
  expect(agent.merge.sizes).toEqual(["Routine"]);
});

test("every risk.critical path also gets Pullfrog's security review", () => {
  for (const glob of agent.risk.critical as string[]) {
    const sample = glob.replace("**", "x/y.ts").replace("*", "x");
    expect(`${glob} -> ${boundaryFiles([sample]).join(",")}`).toBe(`${glob} -> ${sample}`);
  }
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
