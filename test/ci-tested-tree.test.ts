/**
 * The push to main skips its test shards only when a passing pull request run already tested this exact tree
 * (scripts/ci/tested-tree.ts, ORCHID-394). Everything it cannot prove runs the tests. The last tests run ci.yml's own
 * scope and validate scripts in bash, so the workflow wiring is checked as it runs, not as text.
 */
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse } from "yaml";
import { type Api, artifactName, decide, githubApi, parseTree, type Pull, type Run, workflowFile } from "../scripts/ci/tested-tree.ts";

const repository = "orchidautomation/greenware";
const base = "main";
const workflow = "ci.yml";
const sha = (label: string) => label.padEnd(40, "0");
const mergeSha = sha("m");
const headSha = sha("h");
const tree = sha("7a");

type Value<T> = T | (() => T);
/** An in-memory GitHub holding one merged pull request and one passing run that recorded the merge's tree. */
function fakeGithub(overrides: { tree?: Value<string>; pulls?: Value<Pull[]>; runs?: Value<Run[]>; artifacts?: Record<number, Value<string>> } = {}) {
  const state = {
    tree: tree as Value<string>,
    pulls: [{ number: 12, merged: true, base, headRepository: repository, headSha, headRef: "feature", mergeCommitSha: mergeSha }] as Value<Pull[]>,
    runs: [{ id: 501, event: "pull_request", conclusion: "success", headSha, headBranch: "feature", headRepository: repository }] as Value<Run[]>,
    artifacts: { 501: `${tree}\n` } as Record<number, Value<string>>,
    ...overrides,
  };
  const value = <T>(v: Value<T>): T => (typeof v === "function" ? (v as () => T)() : v);
  const calls: unknown[][] = [];
  const api: Api = {
    commitTree: (repo, commit) => (calls.push(["commitTree", repo, commit]), value(state.tree)),
    commitPulls: (repo, commit) => (calls.push(["commitPulls", repo, commit]), value(state.pulls)),
    passingRuns: (repo, file, head) => (calls.push(["passingRuns", repo, file, head]), value(state.runs)),
    testedTree: (repo, id) => {
      calls.push(["testedTree", repo, id]);
      if (!(id in state.artifacts)) throw new Error("no artifact matches any of the names or patterns provided");
      return value(state.artifacts[id]!);
    },
  };
  return { api, calls };
}
const push = { event: "push", repository, base, sha: mergeSha, workflow };
const fail = (message: string) => () => {
  throw new Error(message);
};
const pull12: Pull = { number: 12, merged: true, base, headRepository: repository, headSha, headRef: "feature", mergeCommitSha: mergeSha };
const goodRun: Omit<Run, "id"> = { event: "pull_request", conclusion: "success", headSha, headBranch: "feature", headRepository: repository };

test("a push whose tree a passing pull request run recorded skips the tests and names the run", () => {
  const { api, calls } = fakeGithub();
  const result = decide(api, push);
  expect(result).toMatchObject({ skip: true, run: 501, pull: 12 });
  expect(result.reason).toMatch(/#12's run 501; skipping tests$/u);
  expect(calls[2]).toEqual(["passingRuns", repository, workflow, headSha]);
});

test("a push whose tree differs from the tested one (main moved) runs the tests", () => {
  const result = decide(fakeGithub({ tree: sha("8") }).api, push);
  expect(result.skip).toBe(false);
  expect(result.reason).toMatch(/tested tree 800000000000 \(run 501 tested tree 7a0000000000\); running tests$/u);
});

test("a missing, empty or malformed artifact runs the tests", () => {
  const missing = decide(fakeGithub({ artifacts: {} }).api, push);
  expect(missing.skip).toBe(false);
  expect(missing.reason).toMatch(/run 501: no artifact matches/u);
  for (const content of ["", "not a tree\n", `${tree}extra`, tree.toUpperCase()]) {
    expect(`${JSON.stringify(content)}: ${decide(fakeGithub({ artifacts: { 501: content } }).api, push).skip}`).toBe(`${JSON.stringify(content)}: false`);
  }
});

test("an API error at any step runs the tests and never throws", () => {
  for (const field of ["tree", "pulls", "runs"] as const) {
    const result = decide(fakeGithub({ [field]: fail("HTTP 502: Bad Gateway") }).api, push);
    expect(`${field}: ${result.skip}`).toBe(`${field}: false`);
    expect(result.reason).toContain("lookup failed (HTTP 502: Bad Gateway); running tests");
  }
  expect(decide(fakeGithub({ tree: "" }).api, push).skip).toBe(false);
});

test("a pull request from a fork runs the tests without consulting its runs", () => {
  const { api, calls } = fakeGithub({ pulls: [{ ...pull12, headRepository: "someone/greenware" }] });
  const result = decide(api, push);
  expect(result.skip).toBe(false);
  expect(result.reason).toContain("#12 comes from another repository (someone/greenware)");
  expect(calls.some(([name]) => name === "passingRuns")).toBe(false);
  // A deleted fork has no head repository at all.
  expect(decide(fakeGithub({ pulls: [{ ...pull12, headRepository: null }] }).api, push).skip).toBe(false);
});

test("a direct push with no merged pull request runs the tests", () => {
  // Open, merged into another branch, or merged as a different commit: none produced this push.
  for (const pulls of [[], [{ ...pull12, merged: false }], [{ ...pull12, base: "release" }], [{ ...pull12, mergeCommitSha: sha("x") }]]) {
    const result = decide(fakeGithub({ pulls }).api, push);
    expect(result.skip).toBe(false);
    expect(result.reason).toContain("no merged pull request produced");
  }
});

test("two candidate pull requests run the tests", () => {
  const result = decide(fakeGithub({ pulls: [pull12, { ...pull12, number: 13, headRef: "other" }] }).api, push);
  expect(result.skip).toBe(false);
  expect(result.reason).toMatch(/2 merged pull requests claim .* \(#12, #13\)/u);
});

test("only a successful pull_request run from this repository, branch and head counts", () => {
  for (const bad of [
    { headRepository: "someone/greenware" },
    { headBranch: "other" },
    { headSha: sha("z") },
    { event: "push" },
    { event: "workflow_dispatch" },
    { conclusion: "failure" },
  ]) {
    const result = decide(fakeGithub({ runs: [{ id: 501, ...goodRun, ...bad }] }).api, push);
    expect(`${JSON.stringify(bad)}: ${result.skip}`).toBe(`${JSON.stringify(bad)}: false`);
    expect(result.reason).toContain("no successful pull_request run");
  }
});

test("any one matching run among several is enough, after misses", () => {
  const { api } = fakeGithub({ runs: [{ id: 1, ...goodRun }, { id: 2, ...goodRun }, { id: 3, ...goodRun }], artifacts: { 1: sha("6"), 3: tree } });
  expect(decide(api, push)).toMatchObject({ skip: true, run: 3 });
});

test("anything but a push runs the tests without asking GitHub", () => {
  for (const event of ["pull_request", "workflow_dispatch", "schedule", "", undefined]) {
    const { api, calls } = fakeGithub();
    expect(decide(api, { ...push, event }).skip).toBe(false);
    expect(calls.length).toBe(0);
  }
  expect(decide(fakeGithub().api, { ...push, workflow: null }).skip).toBe(false);
});

test("workflowFile and parseTree accept only what they should", () => {
  expect(workflowFile("orchidautomation/greenware/.github/workflows/ci.yml@refs/heads/main")).toBe("ci.yml");
  expect(workflowFile("acme/shop/.github/workflows/ci.yaml@refs/pull/4/merge")).toBe("ci.yaml");
  expect(workflowFile(undefined)).toBeNull();
  expect(workflowFile("ci.yml")).toBeNull();
  expect(parseTree(`${tree}\n`)).toBe(tree);
  expect(parseTree("a".repeat(64))).toBe("a".repeat(64));
  expect(parseTree("a".repeat(39))).toBeNull();
});

test("githubApi asks gh for the commit's pull requests, this workflow's passing runs and the named artifact", () => {
  const seen: string[][] = [];
  const api = githubApi((cmd, args) => {
    seen.push([cmd, ...args]);
    if (args[0] === "run") throw new Error("no artifact");
    return args.includes(".tree.sha") ? `${tree}\n` : "[]";
  });
  expect(api.commitTree(repository, mergeSha)).toBe(tree);
  expect(api.commitPulls(repository, mergeSha)).toEqual([]);
  expect(api.passingRuns(repository, workflow, headSha)).toEqual([]);
  expect(() => api.testedTree(repository, 501)).toThrow("no artifact");
  expect(seen[1]![2]!.startsWith(`repos/${repository}/commits/${mergeSha}/pulls`)).toBe(true);
  expect(seen[2]![2]).toBe(`repos/${repository}/actions/workflows/ci.yml/runs?event=pull_request&status=success&head_sha=${headSha}&per_page=100`);
  expect(seen[3]!.slice(0, 8)).toEqual(["gh", "run", "download", "501", "--repo", repository, "--name", artifactName]);
});

// ci.yml itself: its scope and validate scripts, run with bash as the workflow writes them.
const ROOT = join(import.meta.dir, "..");
// Workflow YAML is untyped.
const ci: any = parse(readFileSync(join(ROOT, ".github", "workflows", "ci.yml"), "utf8"));
const step = (job: string, id: string): any => ci.jobs[job].steps.find((s: any) => s.id === id || s.name === id);

let scratch = "";
afterEach(() => scratch && rmSync(scratch, { recursive: true, force: true }));

/** Runs the scope step's script with a fake gh that lists `changed`; returns its outputs and log. */
function scope(env: Record<string, string>, changed = "README.md"): { tests: string; shards: string; log: string } {
  scratch = mkdtempSync(join(tmpdir(), "gw-scope-"));
  mkdirSync(join(scratch, "bin"));
  writeFileSync(join(scratch, "bin", "gh"), `#!/bin/sh\necho "$*" >> "${scratch}/gh-calls"\nprintf '%s\\n' ${changed}\n`);
  chmodSync(join(scratch, "bin", "gh"), 0o755);
  const out = join(scratch, "output");
  writeFileSync(out, "");
  const r = Bun.spawnSync(["bash", "-e", "-c", step("scope", "scope").run], {
    cwd: ROOT,
    env: { PATH: `${join(scratch, "bin")}:${process.env.PATH}`, RUNNER_TEMP: scratch, GITHUB_OUTPUT: out, GITHUB_REPOSITORY: repository, NUMBER: "7", SHA: mergeSha, ...env },
  });
  expect(r.exitCode).toBe(0);
  const outputs = Object.fromEntries(readFileSync(out, "utf8").trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  return { tests: outputs.tests ?? "", shards: outputs.shards ?? "", log: r.stdout.toString() };
}

test("ci.yml's scope selects no tests on a push the tested-tree step cleared, and names the run", () => {
  const skipped = scope({ EVENT: "push", TESTED_SKIP: "true", TESTED_REASON: "tree 7a0000000000 passed in #12's run 501; skipping tests" }, "src/core/engine.ts");
  expect(skipped).toMatchObject({ tests: "", shards: "[]" });
  expect(skipped.log).toContain("Selection: tree 7a0000000000 passed in #12's run 501; skipping tests");
});

test("ci.yml's scope runs the normal selection when the tested-tree step did not say skip, or on a pull request", () => {
  // A push it could not clear (skip=false), a failed step (no output), and a pull request with a forged skip.
  for (const env of [{ EVENT: "push", TESTED_SKIP: "false" }, { EVENT: "push", TESTED_SKIP: "" }, { EVENT: "pull_request", TESTED_SKIP: "true" }]) {
    const r = scope(env, "package.json");
    expect(`${JSON.stringify(env)}: ${r.tests}`).toBe(`${JSON.stringify(env)}: all`);
    expect(r.log).toContain("Selection: package.json can change every test");
  }
  expect(scope({ EVENT: "schedule", TESTED_SKIP: "true" }).tests).toBe("all");
});

test("ci.yml decides on pushes only, with read-only permissions, and fails closed", () => {
  const tested = step("scope", "tested");
  expect(tested.if).toBe("github.event_name == 'push'");
  expect(tested["continue-on-error"]).toBe(true);
  expect(tested.run).toBe("bun scripts/ci/tested-tree.ts decide");
  expect(step("scope", "scope").env.TESTED_SKIP).toBe("${{ steps.tested.outputs.skip }}");
  expect(ci.jobs.scope.permissions).toEqual({ actions: "read", contents: "read", "pull-requests": "read" });
  expect(ci.permissions).toEqual({ contents: "read", "pull-requests": "read" });
  // The typecheck runs on every push, skipped tests or not.
  expect(ci.jobs.typecheck.if).toBeUndefined();
});

test("validate records the tested tree only on a pull request, only after every check passed, and never fails on it", () => {
  const steps: any[] = ci.jobs.validate.steps;
  const require = steps.findIndex((s) => s.name === "Require the typecheck and every selected test shard to pass");
  const record = steps.findIndex((s) => s.name === "Record the tested tree");
  const upload = steps.findIndex((s) => String(s.uses).startsWith("actions/upload-artifact@"));
  expect(require).toBe(0);
  expect([record, upload]).toEqual([1, 2]);
  for (const s of [steps[record], steps[upload]]) {
    // No status function in the condition: GitHub adds success(), so a failed require step records nothing.
    expect(s.if).toBe("github.event_name == 'pull_request'");
    expect(s["continue-on-error"]).toBe(true);
  }
  expect(steps[record].run).toContain('gh api "repos/$GITHUB_REPOSITORY/git/commits/$GITHUB_SHA" --jq .tree.sha > tested/tree');
  expect(steps[upload].with).toMatchObject({ name: artifactName, path: "tested/tree" });
  expect(ci.jobs.validate.if).toStartWith("always() && ");
});

test("validate's require step accepts no test shards only when scope selected none", () => {
  const gate: string = ci.jobs.validate.steps[0].run;
  const passes = (env: Record<string, string>) => Bun.spawnSync(["bash", "-e", "-c", gate], { env: { PATH: process.env.PATH!, ...env } }).exitCode === 0;
  const ok = { SCOPE: "success", TYPECHECK: "success" };
  expect(passes({ ...ok, TESTS: "", TEST: "skipped" })).toBe(true);
  expect(passes({ ...ok, TESTS: "./test/a.test.ts", TEST: "skipped" })).toBe(false);
  expect(passes({ ...ok, TESTS: "all", TEST: "failure" })).toBe(false);
  expect(passes({ ...ok, TYPECHECK: "failure", TESTS: "", TEST: "skipped" })).toBe(false);
  expect(passes({ ...ok, SCOPE: "failure", TESTS: "", TEST: "skipped" })).toBe(false);
});
