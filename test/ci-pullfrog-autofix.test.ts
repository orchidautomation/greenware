import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type PullState, type ReviewState, boundaryFiles, builtInBoundary, decide, decideReview, dispatchPayload, labels, maxAutofixRuns, pullNumberFromTitle, requestedHeads, reviewRequestComment, securityBoundary, summarizeRuns } from "../scripts/ci/pullfrog-autofix.ts";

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

test("while an autofix run holds the pull request, a run with nothing to do queues a re-read", () => {
  // CI on a head the fix run pushed can pass before Pullfrog's review of it posts threads.
  expect(decide({ ...ready, labels: [labels.running] })).toMatchObject({ fix: false, requeue: true });
  expect(decide({ ...ready, ciStatus: "in_progress", labels: [labels.running] }).requeue).toBe(true);
  expect(decide(ready).requeue).toBeUndefined();
  // A leftover label never blocks a fix.
  expect(decide({ ...ready, ciConclusion: "failure", labels: [labels.running] }).fix).toBe(true);
});

// After the fix run: the head it started from (before) and the pull request as it is now.
const before = "a".repeat(40);
const pushed = "b".repeat(40);
const afterFix: ReviewState = { open: true, sameRepository: true, before, head: pushed, pushers: ["pullfrog[bot]", "web-flow"], requested: false, reviewed: false };

test("asks Pullfrog to review a head the fix run pushed", () => {
  expect(decideReview(afterFix)).toEqual({ review: true, reason: `autofix pushed ${pushed}, which Pullfrog's console does not review` });
  expect(decideReview({ ...afterFix, pushers: ["web-flow", "pullfrog"] }).review).toBe(true);
});

test("asks for no review when the fix run pushed nothing", () => {
  expect(decideReview({ ...afterFix, head: before })).toEqual({ review: false, reason: "nothing was pushed" });
});

test("asks for a review of each head once", () => {
  expect(decideReview({ ...afterFix, requested: true }).review).toBe(false);
  expect(decideReview({ ...afterFix, reviewed: true }).review).toBe(false);
  const comments = [reviewRequestComment(pushed), "Website preview for 1588917", null];
  expect([...requestedHeads(comments)]).toEqual([pushed]);
  expect(requestedHeads(comments).has(before)).toBe(false);
});

test("a request names one full head and only that head", () => {
  const body = reviewRequestComment(pushed);
  expect(body).toContain(`review-request ${pushed} -->`);
  expect(requestedHeads([body.split(pushed).join(pushed.slice(0, 7))]).size).toBe(0);
  expect(requestedHeads([`@pullfrog review the current head: ${pushed}`]).size).toBe(0);
  // It does not mention Pullfrog, so it never starts a second, unscoped run.
  expect(body).not.toContain("@pullfrog");
  expect(body).not.toContain("\n");
});

test("asks for no review on a fork, a closed pull request or a person's push", () => {
  for (const state of [{ ...afterFix, sameRepository: false }, { ...afterFix, open: false }, { ...afterFix, pushers: ["brandon", "web-flow"] }, { ...afterFix, pushers: [] }]) {
    expect(decideReview(state).review).toBe(false);
  }
});

test("reviews a head the fix run pushed without letting the review push", () => {
  const text = readFileSync(new URL("../.github/workflows/pullfrog-autofix.yml", import.meta.url), "utf8");
  const act = Object.fromEntries(text.split(/\n(?= {6}- name: )/).slice(1).map((step) => [/- name: (.+)/.exec(step)![1]!, step]));
  const names = Object.keys(act);
  const after = act["Decide whether Pullfrog should review the new head"]!;
  expect(after).toContain('bun scripts/ci/pullfrog-autofix.ts after-fix --pr "$PR" --before "$BEFORE"');
  expect(after).toContain("BEFORE: ${{ steps.recheck.outputs.head }}");
  // A fix run that failed after pushing still gets its head reviewed.
  expect(after).toContain("if: ${{ !cancelled() && steps.recheck.outputs.fix == 'true' }}");
  for (const name of ["Record the review request", "Scope the review to the new head", "Review the new head"]) {
    expect(act[name]).toContain("steps.afterFix.outputs.review == 'true'");
  }
  const review = act["Review the new head"]!;
  expect(review).toContain("uses: pullfrog/pullfrog@v0");
  expect(review).toContain("push: disabled");
  expect(review).toContain('GH_TOKEN: ""');
  // The request is recorded before the review, so a re-run never asks twice.
  expect(names.indexOf("Fix CI and review threads")).toBeLessThan(names.indexOf("Record the review request"));
  expect(names.indexOf("Record the review request")).toBeLessThan(names.indexOf("Review the new head"));
  expect(names.indexOf("Review the new head")).toBeLessThan(names.indexOf("Release the pull request"));
  expect(act["Clear a leftover running label"]).toContain("steps.route.outputs.requeue == 'true'");
});
