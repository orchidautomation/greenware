import { expect, test } from "bun:test";
import { type PullState, boundaryFiles, builtInBoundary, decide, dispatchPayload, maxAutofixRuns, pullNumberFromTitle, securityBoundary, summarizeRuns } from "../scripts/ci/pullfrog-autofix.ts";

const ready: PullState = {
  open: true, draft: false, author: "brandon", sameRepository: true, labels: [],
  ciStatus: "completed", ciConclusion: "success", failedWorkflows: [], lastRunId: 10, triggerRunId: 10,
  pullfrogRunning: false, openThreads: 0, autofixRuns: 0, boundary: [],
};

test("closed, draft, fork and Pullfrog's own PRs get nothing", () => {
  expect(decide({ ...ready, open: false }).reason).toBe("pull request is closed");
  expect(decide({ ...ready, draft: true }).reason).toBe("pull request is a draft");
  expect(decide({ ...ready, sameRepository: false, ciConclusion: "failure" })).toEqual({ security: false, fix: false, needsHuman: false, reason: "fork pull requests get no autofix" });
  expect(decide({ ...ready, author: "pullfrog[bot]" }).fix).toBe(false);
});

test("a failed CI run gets one fix once everything has settled, and only from the run that finished last", () => {
  const failed = { ...ready, ciConclusion: "failure" as const, failedWorkflows: ["ci"] };
  expect(decide(failed)).toEqual({ security: false, fix: true, needsHuman: false, reason: "CI failed (ci)" });
  expect(decide({ ...failed, ciStatus: "in_progress" }).fix).toBe(false);
  expect(decide({ ...failed, pullfrogRunning: true }).fix).toBe(false);
  expect(decide({ ...failed, triggerRunId: 9 }).reason).toBe("a later check run on the head decides");
  expect(decide({ ...ready, openThreads: 2 }).reason).toBe("2 open Pullfrog threads");
});

test("after the run limit it asks for a person once", () => {
  const spent = { ...ready, ciConclusion: "failure" as const, autofixRuns: maxAutofixRuns };
  expect(decide(spent)).toMatchObject({ fix: false, needsHuman: true });
  expect(decide({ ...spent, labels: ["needs-human"] }).needsHuman).toBe(false);
});

// A small profile, so expectations come from reading it rather than from this repository's own list.
const PROFILE = "schema: orchid.agent/v2\nrisk:\n  security:\n    - src/clay/**\n    - src/core/gates.ts\n";

test("the security boundary is agent.yaml's risk.security plus the instructions and workflows every repository shares", () => {
  expect(securityBoundary(PROFILE)).toEqual([...builtInBoundary, "src/clay/**", "src/core/gates.ts"]);
  expect(securityBoundary("schema: orchid.agent/v2\n")).toEqual(builtInBoundary);
  expect(() => securityBoundary("risk:\n  security: src/clay/**\n")).toThrow("risk.security: expected a list of globs");
  expect(() => securityBoundary("risk:\n  security: ['']\n")).toThrow("risk.security: expected a list of globs");
});

test("a trust-boundary change gets one security review, even when CI is green", () => {
  const files = ["src/clay/clayx.ts", "src/core/engine.ts", "claude-plugin/hooks/signed-files.ts", ".github/workflows/ci.yml", "docs/AGENTS.md", "AGENTS.md", "README.md"];
  const boundary = boundaryFiles(files, securityBoundary(PROFILE));
  expect(boundary).toEqual(["src/clay/clayx.ts", ".github/workflows/ci.yml", "docs/AGENTS.md", "AGENTS.md"]);
  expect(decide({ ...ready, boundary }).security).toBe(true);
  expect(decide({ ...ready, boundary, labels: ["security-reviewed"] }).security).toBe(false);
  expect(boundaryFiles(["src/core/gates.ts", "src/core/gates-extra.ts"], securityBoundary(PROFILE))).toEqual(["src/core/gates.ts"]);
});

test("CI runs are summarized from the latest run of each checked workflow", () => {
  const runs = [
    { id: 1, path: ".github/workflows/ci.yml", status: "completed", conclusion: "failure", updated_at: "2026-12-01T00:00:01Z" },
    { id: 3, path: ".github/workflows/ci.yml", status: "completed", conclusion: "success", updated_at: "2026-12-01T00:00:05Z" },
    { id: 2, path: ".github/workflows/docs.yml", status: "completed", conclusion: "failure", updated_at: "2026-12-01T00:00:09Z" },
    { id: 4, path: ".github/workflows/main-current.yml", status: "in_progress", conclusion: null, updated_at: "2026-12-01T00:00:10Z" },
  ];
  expect(summarizeRuns(runs)).toEqual({ ciStatus: "completed", ciConclusion: "failure", failedWorkflows: ["docs"], lastRunId: 2 });
  expect(summarizeRuns([{ ...runs[1]!, status: "in_progress" }]).ciStatus).toBe("in_progress");
  expect(summarizeRuns([]).ciStatus).toBeNull();
});

test("Pullfrog run titles name their PR, and prompts are scoped to it", () => {
  expect(pullNumberFromTitle("Fix CI on #649 [y]")).toBe(649);
  expect(pullNumberFromTitle("Pullfrog")).toBeNull();
  expect(JSON.parse(dispatchPayload(12, "do it"))).toEqual({ "~pullfrog": true, version: "0.1.0", prompt: "do it", event: { trigger: "unknown", is_pr: true, issue_number: 12 } });
});
