#!/usr/bin/env bun
/**
 * Decides what .github/workflows/pullfrog-autofix.yml asks Pullfrog to do for one pull request after CI or a Pullfrog
 * run finishes: a one-time security review when the pull request changes a trust boundary, and one fix run when CI
 * failed or Pullfrog review threads are still open. Pullfrog's console fixes these only on pull requests Pullfrog
 * opened; agent pull requests come from a person's account, so this workflow covers them.
 * Ported from felspar's scripts/pullfrog-autofix.mjs; MAINTAINING.md describes the whole path.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";

/**
 * The instructions and CI that grant agents their permissions: every repository's security boundary
 * (orchid-setup's template keeps the same list). agent.yaml's `risk.security` adds this repository's own paths.
 */
export const builtInBoundary = [".github/workflows/**", "**/AGENTS.md", "**/CLAUDE.md", ".claude/**", ".agents/**", "agent.yaml"];

/**
 * Paths whose change gets a dedicated security review: the built-in list plus agent.yaml's `risk.security`. The
 * workflow runs this script from the default branch, so a pull request cannot shrink the list it is reviewed against.
 */
export function securityBoundary(agentYaml: string): string[] {
  const profile = Bun.YAML.parse(agentYaml) as { risk?: { security?: unknown } } | null;
  const security = profile?.risk?.security ?? [];
  if (!Array.isArray(security) || security.some((glob) => typeof glob !== "string" || !glob.trim())) {
    throw new Error("agent.yaml risk.security: expected a list of globs");
  }
  return [...builtInBoundary, ...(security as string[])];
}

/** After this many autofix runs on one pull request (a security review and up to three fixes), ask a person. */
export const maxAutofixRuns = 4;
export const labels = { running: "autofix:running", securityReviewed: "security-reviewed", needsHuman: "needs-human" } as const;

const pullfrogLogin = /^pullfrog(\[bot\])?$/;

/**
 * Every pull_request workflow whose failure blocks a ready pull request. The trigger list in pullfrog-autofix.yml is
 * these names plus Pullfrog; test/ci-workflows.test.ts holds both against .github/workflows/*.yml, so a new
 * pull_request workflow must be added here or to `uncheckedWorkflows`. Names shown to Pullfrog come from here, never
 * from a run: a pull request can rename a workflow in its own copy of the file.
 */
export const checkedWorkflows = [
  { name: "ci", path: ".github/workflows/ci.yml" },
  { name: "docs", path: ".github/workflows/docs.yml" },
];

/** pull_request workflows that are not merge checks, with the reason. */
export const uncheckedWorkflows: Record<string, string> = {
  ".github/workflows/main-current.yml": "posts the main-current status and itself passes; a stale base is fixed by updating the branch, not by a code fix",
};

const failedConclusions = new Set(["failure", "timed_out", "startup_failure"]);
const checkedPaths = new Set(checkedWorkflows.map((w) => w.path));

export interface Run {
  id: number;
  path?: string;
  status?: string;
  conclusion?: string | null;
  updated_at?: string;
  event?: string;
  display_title?: string;
  head_branch?: string;
  pull_requests?: { number: number }[];
}

export const isCheckedRun = (run: Run | null | undefined) => Boolean(run?.path && checkedPaths.has(run.path));

const isFinishedAfter = (left: Run, right: Run) => (left.updated_at === right.updated_at ? left.id > right.id : (left.updated_at ?? "") > (right.updated_at ?? ""));

export interface CiSummary {
  ciStatus: "completed" | "in_progress" | null;
  ciConclusion: "failure" | "success" | null;
  failedWorkflows: string[];
  lastRunId: number | null;
}

/**
 * runs: every pull_request workflow run on the head. Keeps the latest run of each checked workflow and reports whether
 * any is still going, which failed and, once all have settled, which run finished last. A workflow a path filter left
 * out has no run, and a skipped or cancelled run is not a failure.
 */
export function summarizeRuns(runs: Run[]): CiSummary {
  const latest = new Map<string, Run>();
  for (const run of runs) {
    if (!isCheckedRun(run)) continue;
    const seen = latest.get(run.path!);
    if (!seen || run.id > seen.id) latest.set(run.path!, run);
  }
  if (latest.size === 0) return { ciStatus: null, ciConclusion: null, failedWorkflows: [], lastRunId: null };
  const settled = [...latest.values()].every((run) => run.status === "completed");
  const failedWorkflows = checkedWorkflows
    .filter((w) => {
      const run = latest.get(w.path);
      return run?.status === "completed" && failedConclusions.has(run.conclusion ?? "");
    })
    .map((w) => w.name);
  let last: Run | null = null;
  for (const run of latest.values()) if (!last || isFinishedAfter(run, last)) last = run;
  return {
    ciStatus: settled ? "completed" : "in_progress",
    ciConclusion: failedWorkflows.length ? "failure" : "success",
    failedWorkflows,
    lastRunId: settled ? last!.id : null,
  };
}

export function globToRegExp(glob: string): RegExp {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i]!;
    if (char === "*" && glob[i + 1] === "*") {
      // `**/` matches zero or more directories; a trailing `**` matches the rest.
      source += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += glob[i + 2] === "/" ? 2 : 1;
    } else if (char === "*") source += "[^/]*";
    else source += char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${source}$`);
}

export function boundaryFiles(files: string[], boundary: string[]): string[] {
  const patterns = boundary.map(globToRegExp);
  return files.filter((f) => patterns.some((p) => p.test(f)));
}

/** Pullfrog names its runs "Review #656 [x]", "Fix CI on #649 [y]" and so on. */
export function pullNumberFromTitle(title: string | undefined): number | null {
  const match = /#(\d+)\b/.exec(title ?? "");
  return match ? Number(match[1]) : null;
}

export const isPullfrogRun = (run: Run | null | undefined) => run?.path === ".github/workflows/pullfrog.yml";
export const isPullfrog = (login: string | undefined | null) => pullfrogLogin.test(login ?? "");

export interface PullState extends CiSummary {
  open: boolean;
  draft: boolean;
  author: string;
  sameRepository: boolean;
  labels: string[];
  triggerRunId: number | null;
  pullfrogRunning: boolean;
  openThreads: number;
  autofixRuns: number;
  boundary: string[];
}

export interface Decision {
  security: boolean;
  fix: boolean;
  needsHuman: boolean;
  /** An autofix run holds the pull request: queue a run that re-reads it once that one releases it. */
  requeue?: boolean;
  reason: string;
}

const skip = (reason: string): Decision => ({ security: false, fix: false, needsHuman: false, reason });

export function decide(state: PullState): Decision {
  if (!state.open) return skip("pull request is closed");
  if (state.draft) return skip("pull request is a draft");
  if (!state.sameRepository) return skip("fork pull requests get no autofix");
  // Pullfrog's console already reviews and fixes the pull requests it opened.
  if (isPullfrog(state.author)) return skip("Pullfrog opened it; the console covers it");
  // When several check workflows finish close together, only the run that finished last on the head acts.
  if (state.triggerRunId && state.lastRunId && state.triggerRunId !== state.lastRunId) return skip("a later check run on the head decides");

  const security = state.boundary.length > 0 && !state.labels.includes(labels.securityReviewed);
  // Wait until every checked workflow and Pullfrog's own review have settled, so one run fixes everything.
  const busy = (state.ciStatus !== null && state.ciStatus !== "completed") || state.pullfrogRunning;
  const ciFailed = state.ciStatus === "completed" && state.ciConclusion === "failure";
  const work = ciFailed || state.openThreads > 0;
  if (!work || busy) {
    // While an autofix run holds the pull request, its review of a head it pushed may still post threads after CI on
    // that head has passed, and nothing would trigger this workflow again. Queue a run that re-reads it afterwards.
    if (state.labels.includes(labels.running)) {
      return { security, fix: false, needsHuman: false, requeue: true, reason: "an autofix run is working on it; decide again when it finishes" };
    }
    return { security, fix: false, needsHuman: false, reason: busy ? "CI or a Pullfrog run is still running" : "CI passed and no Pullfrog thread is open" };
  }
  if (state.autofixRuns >= maxAutofixRuns) {
    return { security, fix: false, needsHuman: !state.labels.includes(labels.needsHuman), reason: `autofix already ran ${state.autofixRuns} times` };
  }
  const parts = [
    ciFailed && (state.failedWorkflows.length ? `CI failed (${state.failedWorkflows.join(", ")})` : "CI failed"),
    state.openThreads > 0 && `${state.openThreads} open Pullfrog threads`,
  ];
  return { security, fix: true, needsHuman: false, reason: parts.filter(Boolean).join(", ") };
}

/**
 * Pullfrog's console does not review commits Pullfrog pushed itself (felspar #870 and #883), so a head the fix run
 * pushed would never get `pullfrog-approval`. After a fix run the workflow asks Pullfrog to review that head, once. A PR
 * comment carrying this marker records the request, so a head never gets a second one. It is not an `@pullfrog`
 * mention: Pullfrog ignores mentions from the workflow's bot account, so the workflow runs the review itself.
 */
const reviewRequestPattern = /<!-- pullfrog-autofix:review-request ([0-9a-f]{40}) -->/g;

export function reviewRequestComment(head: string): string {
  return `Autofix pushed \`${head.slice(0, 7)}\`. Pullfrog's console does not review its own pushes, so this run asks Pullfrog to review it for \`pullfrog-approval\`. <!-- pullfrog-autofix:review-request ${head} -->`;
}

/** The heads already requested, from the pull request's comment bodies (the workflow bot's only). */
export function requestedHeads(bodies: (string | null | undefined)[]): Set<string> {
  return new Set(bodies.flatMap((body) => [...(body ?? "").matchAll(reviewRequestPattern)].map((match) => match[1]!)));
}

export interface ReviewState {
  open: boolean;
  sameRepository: boolean;
  /** The head the fix run started from. */
  before: string;
  head: string;
  /** The head commit's author and committer logins. */
  pushers: string[];
  /** A review of head was already requested. */
  requested: boolean;
  /** Head already has a Pullfrog review or `pullfrog-approval` check. */
  reviewed: boolean;
}

const noReview = (reason: string) => ({ review: false, reason });

export function decideReview(state: ReviewState): { review: boolean; reason: string } {
  if (!state.open) return noReview("pull request is closed");
  if (!state.sameRepository) return noReview("fork pull requests get no autofix");
  if (!state.head || state.head === state.before) return noReview("nothing was pushed");
  // Someone else pushed after the fix run: the console reviews a person's push.
  if (!state.pushers.some(isPullfrog)) return noReview("the head was not pushed by Pullfrog; the console reviews it");
  if (state.requested) return noReview(`a review of ${state.head} was already requested`);
  if (state.reviewed) return noReview(`Pullfrog already reviewed ${state.head}`);
  return { review: true, reason: `autofix pushed ${state.head}, which Pullfrog's console does not review` };
}

/**
 * A plain-text prompt leaves a headless Pullfrog run unscoped, and Pullfrog then refuses to push the pull request's
 * branch. Wrapping the prompt in Pullfrog's dispatch payload with the pull request as its event scopes the run to it.
 */
export function dispatchPayload(pr: number, prompt: string): string {
  return JSON.stringify({ "~pullfrog": true, version: "0.1.0", prompt, event: { trigger: "unknown", is_pr: true, issue_number: pr } });
}

const gh = (args: string[]) => execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
const ghJson = (args: string[]) => JSON.parse(gh(args));
// `--jq` per page keeps pagination working on gh versions without `--slurp`.
const lines = (endpoint: string, jq: string) => gh(["api", "--paginate", endpoint, "--jq", jq]).split("\n").filter(Boolean);

function resolvePullNumber(repo: string, run: Run | null): number | null {
  if (!run) return null;
  if (isPullfrogRun(run)) return pullNumberFromTitle(run.display_title);
  if (run.event !== "pull_request") return null;
  if (run.pull_requests?.[0]) return run.pull_requests[0].number;
  const [owner] = repo.split("/", 1);
  const open = ghJson(["api", `repos/${repo}/pulls?state=open&head=${owner}:${run.head_branch}`]);
  return open[0]?.number ?? null;
}

const threadsQuery = `query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    pullRequest(number: $number) {
      reviewThreads(first: 100) { nodes { isResolved comments(first: 1) { nodes { author { login } } } } }
    }
  }
}`;

function gatherState(repo: string, number: number, trigger: Run | null): PullState & { head: string } {
  const pull = ghJson(["api", `repos/${repo}/pulls/${number}`]);
  const [owner, name] = repo.split("/", 2) as [string, string];
  const runs = lines(`repos/${repo}/actions/runs?head_sha=${pull.head.sha}&event=pull_request&per_page=100`, ".workflow_runs[] | {id, path, status, conclusion, updated_at} | @json").map(
    (l) => JSON.parse(l) as Run,
  );
  const threads = ghJson(["api", "graphql", "-f", `query=${threadsQuery}`, "-f", `owner=${owner}`, "-f", `name=${name}`, "-F", `number=${number}`]).data.repository.pullRequest
    .reviewThreads.nodes as { isResolved: boolean; comments: { nodes: { author?: { login?: string } }[] } }[];
  const checks = ghJson(["api", `repos/${repo}/commits/${pull.head.sha}/check-runs?check_name=pullfrog`]).check_runs as { status: string }[];
  const autofixRuns = lines(`repos/${repo}/issues/${number}/events?per_page=100`, `.[] | select(.event == "labeled" and .label.name == "${labels.running}") | .id`).length;
  const files = lines(`repos/${repo}/pulls/${number}/files?per_page=100`, ".[].filename");
  return {
    head: pull.head.sha,
    open: pull.state === "open",
    draft: pull.draft,
    author: pull.user.login,
    sameRepository: pull.head.repo?.full_name === repo,
    labels: pull.labels.map((l: { name: string }) => l.name),
    ...summarizeRuns(runs),
    // A check run on an older head is never the last one on this head.
    triggerRunId: isCheckedRun(trigger) ? trigger!.id : null,
    pullfrogRunning: checks.some((c) => c.status !== "completed"),
    openThreads: threads.filter((t) => !t.isResolved && isPullfrog(t.comments.nodes[0]?.author?.login)).length,
    autofixRuns,
    boundary: boundaryFiles(files, securityBoundary(readFileSync("agent.yaml", "utf8"))),
  };
}

function gatherReviewState(repo: string, number: number, before: string): ReviewState {
  const pull = ghJson(["api", `repos/${repo}/pulls/${number}`]);
  const head: string = pull.head.sha;
  const commit = ghJson(["api", `repos/${repo}/commits/${head}`]);
  const comments: string[] = lines(`repos/${repo}/issues/${number}/comments?per_page=100`, '.[] | select(.user.login == "github-actions[bot]") | .body | @json').map((line) => JSON.parse(line));
  const reviews: { login: string; commit: string }[] = lines(`repos/${repo}/pulls/${number}/reviews?per_page=100`, ".[] | {login: .user.login, commit: .commit_id} | @json").map((line) => JSON.parse(line));
  // Only the Pullfrog app's check counts: any workflow token can post a check with that name.
  const approvalChecks = lines(`repos/${repo}/commits/${head}/check-runs?check_name=pullfrog-approval&per_page=100`, '.check_runs[] | select(.app.slug == "pullfrog") | .id').length;
  return {
    open: pull.state === "open",
    sameRepository: pull.head.repo?.full_name === repo,
    before,
    head,
    pushers: [commit.author?.login, commit.committer?.login].filter(Boolean),
    requested: requestedHeads(comments).has(head),
    reviewed: approvalChecks > 0 || reviews.some((review) => isPullfrog(review.login) && review.commit === head),
  };
}

function writeOutputs(outputs: Record<string, string | number | boolean>) {
  const text = Object.entries(outputs).map(([k, v]) => `${k}=${v}`).join("\n");
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `${text}\n`);
  console.log(text);
}

/**
 * `route` reads the triggering event; `state --pr N` re-reads one pull request once the per-PR queue reaches it;
 * `recheck --pr N` re-reads it after the security review; `after-fix --pr N --before SHA` decides whether Pullfrog should
 * review the head the fix run pushed; `payload --pr N` wraps $PROMPT so the run is scoped to it.
 */
function main(argv: string[]) {
  const prArg = () => Number(argv[argv.indexOf("--pr") + 1]);
  if (argv[0] === "payload") {
    const pr = prArg();
    if (!pr || !process.env.PROMPT) throw new Error("payload needs --pr N and a PROMPT environment variable");
    writeOutputs({ payload: dispatchPayload(pr, process.env.PROMPT) });
    return;
  }
  if (argv[0] === "after-fix") {
    const pr = prArg();
    const before = argv[argv.indexOf("--before") + 1] ?? "";
    if (!pr || !/^[0-9a-f]{40}$/.test(before)) throw new Error("after-fix needs --pr N and --before <full head SHA>");
    const state = gatherReviewState(process.env.GITHUB_REPOSITORY!, pr, before);
    const decision = decideReview(state);
    writeOutputs({ pr, head: state.head, review: decision.review, comment: decision.review ? reviewRequestComment(state.head) : "", reason: decision.reason });
    return;
  }
  const repo = process.env.GITHUB_REPOSITORY!;
  const route = argv[0] !== "state" && argv[0] !== "recheck";
  const trigger: Run | null = route ? JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH!, "utf8")).workflow_run : null;
  const number = route ? resolvePullNumber(repo, trigger) : prArg();
  if (!number) {
    writeOutputs({ pr: "", security: false, fix: false, needsHuman: false, act: false, reason: "no pull request" });
    return;
  }
  const state = gatherState(repo, number, trigger);
  const decision = decide(state);
  writeOutputs({
    pr: number,
    head: state.head,
    security: argv[0] !== "recheck" && decision.security,
    act: decision.security || decision.fix || decision.needsHuman || Boolean(decision.requeue),
    fix: decision.fix,
    needsHuman: decision.needsHuman,
    requeue: Boolean(decision.requeue),
    boundary: state.boundary.join(" "),
    failed: state.failedWorkflows.join(", "),
    reason: decision.reason,
  });
}

if (import.meta.main) main(process.argv.slice(2));
