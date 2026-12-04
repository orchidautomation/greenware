import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { type PullState, boundaryFiles, builtInBoundary, decide, dispatchPayload, labels, maxAutofixRuns, pullNumberFromTitle, requestedHeads, reviewRequestComment, securityBoundary, summarizeRuns } from "../scripts/ci/pullfrog-autofix.ts";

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

// A head an autofix run pushed: CI passed, no thread open, and no verdict yet.
const pushed = "b".repeat(40);
const pullfrogHead: PullState = { ...ready, head: pushed, pushedByPullfrog: true, approvalCheck: false, reviewRequested: false };

test("asks Pullfrog to review a head Pullfrog pushed once CI passed and no thread is open", () => {
  expect(decide(pullfrogHead)).toEqual({ security: false, fix: false, needsHuman: false, review: true, reason: `Pullfrog pushed ${pushed}, which its console does not review` });
});

test("asks for no review when nothing new needs one", () => {
  // A person's push (the console reviews it), a head with a verdict, and a pending security review, which posts one itself.
  for (const state of [{ ...pullfrogHead, pushedByPullfrog: false }, { ...pullfrogHead, approvalCheck: true }, { ...pullfrogHead, boundary: ["AGENTS.md"] }]) {
    expect(decide(state).review).toBeUndefined();
  }
  expect(decide({ ...pullfrogHead, ciStatus: "in_progress" as const }).review).toBeUndefined();
  expect(decide({ ...pullfrogHead, openThreads: 1 })).toMatchObject({ fix: true });
  expect(decide({ ...pullfrogHead, openThreads: 1 }).review).toBeUndefined();
  for (const state of [{ ...pullfrogHead, sameRepository: false }, { ...pullfrogHead, draft: true }, { ...pullfrogHead, open: false }]) {
    expect(decide(state).review).toBeUndefined();
  }
});

test("asks for a review of each head once, and a person when it posted no verdict", () => {
  const requested = { ...pullfrogHead, reviewRequested: true };
  expect(decide(requested)).toEqual({ security: false, fix: false, needsHuman: true, reason: `Pullfrog was asked to review ${pushed} but posted no pullfrog-approval` });
  expect(decide({ ...requested, labels: [labels.needsHuman] }).needsHuman).toBe(false);
  expect(decide({ ...requested, approvalCheck: true }).needsHuman).toBe(false);
});

test("the route decision waits on an autofix run holding the pull request, and queues a re-read", () => {
  for (const state of [{ ...pullfrogHead, locked: true }, { ...ready, ciStatus: "in_progress" as const, locked: true }]) {
    expect(decide(state)).toMatchObject({ requeue: true, needsHuman: false });
    expect(decide(state).review).toBeUndefined();
  }
  expect(decide({ ...pullfrogHead, reviewRequested: true, locked: true }).needsHuman).toBe(false);
  // A lock never blocks a fix: the act job's queue orders them.
  expect(decide({ ...ready, ciConclusion: "failure" as const, locked: true }).fix).toBe(true);
  expect(decide(ready).requeue).toBeUndefined();
});

test("a request names one full head and only that head", () => {
  const body = reviewRequestComment(pushed);
  expect([...requestedHeads([body, "Website preview for 1588917", null])]).toEqual([pushed]);
  expect(requestedHeads([body.split(pushed).join(pushed.slice(0, 7))]).size).toBe(0);
  expect(requestedHeads([body]).has("a".repeat(40))).toBe(false);
  expect(requestedHeads([`@pullfrog review the current head: ${pushed}`]).size).toBe(0);
  expect(body).not.toContain("@pullfrog");
  expect(body).not.toContain("\n");
});

test("reviews a head Pullfrog pushed without letting the review push, then decides again", () => {
  const text = readFileSync(new URL("../.github/workflows/pullfrog-autofix.yml", import.meta.url), "utf8");
  const act = Object.fromEntries(text.split(/\n(?= {6}- name: )/).slice(1).map((step) => [/- name: (.+)/.exec(step)![1]!, step]));
  const names = Object.keys(act);
  const lock = act["Mark the pull request as being reviewed"]!;
  expect(lock).toContain("if: steps.route.outputs.review == 'true'");
  expect(lock).toContain("--add-label autofix:reviewing");
  expect(lock).toContain("BODY: ${{ steps.route.outputs.reviewComment }}");
  const review = act["Review the head Pullfrog pushed"]!;
  for (const line of ["if: steps.route.outputs.review == 'true'", "uses: pullfrog/pullfrog@v0", "push: disabled", 'GH_TOKEN: ""', "continue-on-error: true", "timeout-minutes: 20"]) {
    expect(review).toContain(line);
  }
  expect(act["Decide again after the security review or the review"]).toContain("steps.reviewLock.outcome == 'success'");
  expect(act["Mark the pull request as being fixed after the review"]).toContain("--add-label autofix:running");
  const order = ["Mark the pull request as being reviewed", "Review the head Pullfrog pushed", "Decide again after the security review or the review", "Mark the pull request as being fixed after the review", "Fix CI and review threads", "Release the pull request"].map((name) => names.indexOf(name));
  expect(order).not.toContain(-1);
  expect(order).toEqual([...order].sort((left, right) => left - right));
  expect(act["Release the pull request"]).toContain("--remove-label autofix:reviewing");
  expect(act["Clear a leftover lock"]).toContain("if: steps.route.outputs.staleLock == 'true'");
});
