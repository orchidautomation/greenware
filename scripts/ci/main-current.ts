#!/usr/bin/env bun
/**
 * The `main-current` commit status: a pull request's head says whether its `validate` ran on the code that merging it
 * now would produce. Branch protection does not require up-to-date branches, so two pull requests that are each green
 * can break main together. The agent merge gate requires this status (agent.yaml merge.requiredChecks).
 * Ported from felspar's scripts/main-current.mjs (FSP-723).
 *
 * - pr: success only when this event's merge candidate (GITHUB_SHA, the commit `validate` tests for the same event)
 *   was built on the current main tip. Main is read again after posting, so a merge that lands meanwhile turns it
 *   back to failure.
 * - push (to main): failure on the head of every open same-repository pull request into main that does not already
 *   contain the new tip, drafts too, so one marked ready again cannot keep an old success.
 * - verify <number> (run by hand right before the merge gate): exits 0 only when the head's latest status is a
 *   success naming the current main tip. The push job needs a runner, so for a minute after a merge the other pull
 *   requests still show their old success; this closes that window.
 *
 * The fix is always the same: bring the branch up to date with main (scripts/ci/update-branch.ts), which triggers a
 * fresh `validate` on the combined code.
 *
 * Usage (GitHub Actions): bun scripts/ci/main-current.ts pr | push
 *   Reads GITHUB_REPOSITORY, GITHUB_SHA, BASE_REF, NUMBER, HEAD_SHA and RUN_URL.
 * Usage (before an agent merge): bun scripts/ci/main-current.ts verify <number>
 */
import { execFileSync } from "node:child_process";

export const statusContext = "main-current";
export const DEFAULT_REPOSITORY = "orchidautomation/greenware";
const short = (sha: string) => String(sha).slice(0, 12);
const fix = (number: string | number) => `Run: bun scripts/ci/update-branch.ts ${number}`;
const validatedPattern = /^validate ran on main (\S+)\.$/u;

export interface Status {
  state: "success" | "failure" | "pending" | "error";
  description: string;
}

/** The status for a pull request's merge candidate. */
export function candidateStatus({ number, mergeParent, mainTip }: { number: string | number; mergeParent: string; mainTip: string }): Status {
  // The full SHA, so verify can compare it with main's tip exactly.
  if (mergeParent === mainTip) return { state: "success", description: `validate ran on main ${mainTip}.` };
  return { state: "failure", description: `Main moved past the base validate tested (${short(mergeParent)} -> ${short(mainTip)}). ${fix(number)}` };
}

/** The status a pull request gets when main moves under it. */
export function staleStatus({ number, mainTip }: { number: string | number; mainTip: string }): Status {
  return { state: "failure", description: `Main moved to ${short(mainTip)} after validate ran. ${fix(number)}` };
}

/** The main SHA a success status says validate ran on, or null for any other status. */
export function validatedMain(status: Status | null | undefined): string | null {
  if (status?.state !== "success") return null;
  return validatedPattern.exec(status.description ?? "")?.[1] ?? null;
}

/** Whether a head's latest main-current status still vouches for main's tip. */
export function verifyCurrent({ latestStatus, mainTip }: { latestStatus: Status | null; mainTip: string }): { ok: boolean; reason: string } {
  if (!latestStatus) return { ok: false, reason: "the head has no main-current status yet" };
  if (latestStatus.state !== "success") return { ok: false, reason: `main-current is ${latestStatus.state}: ${latestStatus.description}` };
  if (validatedMain(latestStatus) !== mainTip) {
    return { ok: false, reason: `main moved to ${short(mainTip)} after this success; wait for main-current to turn red, then update the branch` };
  }
  return { ok: true, reason: `validate ran on the current main tip ${short(mainTip)}` };
}

export interface Pull {
  number: number;
  state: string;
  draft: boolean;
  base: string;
  headSha: string;
  headRepository: string | null;
}

/** The open pull requests a push to main makes stale. Forks are never agent-merged. */
export function pushTargets({ pulls, repository, base }: { pulls: Pull[]; repository: string; base: string }): Pull[] {
  return pulls.filter((pull) => pull.state === "open" && pull.base === base && pull.headRepository === repository);
}

export interface Api {
  mainTip(repository: string, base: string): string;
  mergeParent(repository: string, sha: string): string;
  openPulls(repository: string, base: string): Pull[];
  contains(repository: string, tip: string, head: string): boolean;
  post(repository: string, sha: string, status: Status, targetUrl?: string): unknown;
  pullHead(repository: string, number: string | number): string;
  latestStatus(repository: string, sha: string): Status | null;
}

type Run = (cmd: string, args: string[], options: { encoding: "utf8" }) => string;

/** GitHub access through `gh api`, injectable so tests can replay a merge sequence. */
export function githubApi(run: Run = execFileSync as unknown as Run): Api {
  const call = (args: string[]) => run("gh", ["api", ...args], { encoding: "utf8" });
  const pullFields = "{number, state, draft, base: .base.ref, headSha: .head.sha, headRepository: .head.repo.full_name}";
  return {
    mainTip: (repository, base) => call([`repos/${repository}/git/ref/heads/${base}`, "--jq", ".object.sha"]).trim(),
    mergeParent: (repository, sha) => call([`repos/${repository}/commits/${sha}`, "--jq", ".parents[0].sha"]).trim(),
    openPulls: (repository, base) =>
      call(["--paginate", `repos/${repository}/pulls?state=open&base=${base}&per_page=100`, "--jq", `.[] | ${pullFields}`])
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as Pull),
    // True when head already contains tip, so its merge candidate is current.
    contains: (repository, tip, head) => ["ahead", "identical"].includes(call([`repos/${repository}/compare/${tip}...${head}`, "--jq", ".status"]).trim()),
    post: (repository, sha, { state, description }, targetUrl) =>
      call([
        "--method", "POST", `repos/${repository}/statuses/${sha}`,
        ...[`state=${state}`, `context=${statusContext}`, `description=${description.slice(0, 140)}`, ...(targetUrl ? [`target_url=${targetUrl}`] : [])].flatMap((f) => ["-f", f]),
      ]),
    pullHead: (repository, number) => call([`repos/${repository}/pulls/${number}`, "--jq", ".head.sha"]).trim(),
    // GitHub lists a commit's statuses newest first.
    latestStatus: (repository, sha) => {
      const latest = call([`repos/${repository}/commits/${sha}/statuses`, "--jq", `[.[] | select(.context == "${statusContext}") | {state, description}][0]`]).trim();
      return latest && latest !== "null" ? (JSON.parse(latest) as Status) : null;
    },
  };
}

export function onPullRequest(
  api: Api,
  { repository, base, number, headSha, candidateSha, runUrl }: { repository: string; base: string; number: string; headSha: string; candidateSha: string; runUrl?: string },
): Status {
  const mergeParent = api.mergeParent(repository, candidateSha);
  const status = candidateStatus({ number, mergeParent, mainTip: api.mainTip(repository, base) });
  api.post(repository, headSha, status, runUrl);
  if (status.state !== "success") return status;
  // A merge between the read and the post would leave a stale success behind.
  const after = api.mainTip(repository, base);
  if (after === mergeParent) return status;
  const stale = staleStatus({ number, mainTip: after });
  api.post(repository, headSha, stale, runUrl);
  return stale;
}

/** A compare that errors counts as not containing the tip. */
function containsTip(api: Api, repository: string, mainTip: string, head: string): boolean {
  try {
    return api.contains(repository, mainTip, head);
  } catch {
    return false;
  }
}

/** Whether the head's latest success already names mainTip or a later main. A lookup that errors counts as not current. */
function alreadyCurrent(api: Api, repository: string, mainTip: string, head: string): boolean {
  let validated: string | null;
  try {
    validated = validatedMain(api.latestStatus(repository, head));
  } catch {
    return false;
  }
  return Boolean(validated && (validated === mainTip || containsTip(api, repository, mainTip, validated)));
}

/** Fails closed: a lookup that errors still marks the pull request stale, and one failed post does not stop the rest. */
export function onPush(api: Api, { repository, base, mainTip, runUrl }: { repository: string; base: string; mainTip: string; runUrl?: string }) {
  const marked: number[] = [];
  const failed: string[] = [];
  for (const pull of pushTargets({ pulls: api.openPulls(repository, base), repository, base })) {
    const head = pull.headSha;
    if (containsTip(api, repository, mainTip, head) || alreadyCurrent(api, repository, mainTip, head)) continue;
    try {
      api.post(repository, head, staleStatus({ number: pull.number, mainTip }), runUrl);
      marked.push(pull.number);
    } catch (error) {
      failed.push(`#${pull.number}: ${(error as Error).message}`);
    }
  }
  return { marked, failed };
}

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set`);
  return value;
}

function main(mode: string | undefined) {
  const api = githubApi();
  const repository = required("GITHUB_REPOSITORY");
  const base = required("BASE_REF");
  const runUrl = process.env.RUN_URL;
  if (mode === "pr") {
    const status = onPullRequest(api, { repository, base, number: required("NUMBER"), headSha: required("HEAD_SHA"), candidateSha: required("GITHUB_SHA"), runUrl });
    console.log(`${statusContext}: ${status.state} - ${status.description}`);
    return;
  }
  if (mode === "push") {
    const { marked, failed } = onPush(api, { repository, base, mainTip: required("GITHUB_SHA"), runUrl });
    console.log(marked.length ? `${statusContext}: marked stale ${marked.map((n) => `#${n}`).join(", ")}` : `${statusContext}: no open pull request needed marking`);
    if (failed.length) throw new Error(`could not mark ${failed.join("; ")}`);
    return;
  }
  throw new Error("usage: main-current.ts pr | push | verify <number>");
}

function verify(number: string | undefined) {
  if (!/^\d+$/u.test(number ?? "")) throw new Error("usage: main-current.ts verify <number>");
  const api = githubApi();
  const repository = process.env.GITHUB_REPOSITORY || DEFAULT_REPOSITORY;
  const base = process.env.BASE_REF || "main";
  const head = api.pullHead(repository, number!);
  const result = verifyCurrent({ latestStatus: api.latestStatus(repository, head), mainTip: api.mainTip(repository, base) });
  console.log(`${statusContext} #${number} at ${short(head)}: ${result.reason}`);
  process.exitCode = result.ok ? 0 : 1;
}

if (import.meta.main) {
  if (process.argv[2] === "verify") verify(process.argv[3]);
  else main(process.argv[2]);
}
