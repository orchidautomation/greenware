import { expect, test } from "bun:test";
import { type Api, type Pull, type Status, candidateStatus, onPullRequest, onPush, validatedMain, verifyCurrent } from "../scripts/ci/main-current.ts";
import { updateBranch, updateDecision } from "../scripts/ci/update-branch.ts";

const A = "a".repeat(40);
const B = "b".repeat(40);
const C = "c".repeat(40);
const repo = "orchidautomation/greenware";

/** A fake GitHub: main's tip moves through `tips`, statuses land in `posted`. */
function fakeApi({ tips, mergeParent = A, pulls = [], contains = () => false, latest = {} }: {
  tips: string[];
  mergeParent?: string;
  pulls?: Pull[];
  contains?: (tip: string, head: string) => boolean;
  latest?: Record<string, Status | null>;
}) {
  const posted: { sha: string; status: Status }[] = [];
  let reads = 0;
  const api: Api = {
    mainTip: () => tips[Math.min(reads++, tips.length - 1)]!,
    mergeParent: () => mergeParent,
    openPulls: () => pulls,
    contains: (_r, tip, head) => contains(tip, head),
    post: (_r, sha, status) => posted.push({ sha, status }),
    pullHead: () => "head",
    latestStatus: (_r, sha) => latest[sha] ?? null,
  };
  return { api, posted };
}

const pull = (number: number, headSha: string, extra: Partial<Pull> = {}): Pull => ({ number, state: "open", draft: false, base: "main", headSha, headRepository: repo, ...extra });

test("a merge candidate built on main's tip is current; one built on an older main is not, and names the fix", () => {
  expect(candidateStatus({ number: 7, mergeParent: A, mainTip: A })).toEqual({ state: "success", description: `validate ran on main ${A}.` });
  const stale = candidateStatus({ number: 7, mergeParent: A, mainTip: B });
  expect(stale.state).toBe("failure");
  expect(stale.description).toBe("Main moved past the base validate tested (aaaaaaaaaaaa -> bbbbbbbbbbbb). Run: bun scripts/ci/update-branch.ts 7");
});

test("a merge that lands between the read and the post turns the fresh success red at once", () => {
  const { api, posted } = fakeApi({ tips: [A, B] });
  const result = onPullRequest(api, { repository: repo, base: "main", number: "7", headSha: "h7", candidateSha: "m7" });
  expect(posted.map((p) => p.status.state)).toEqual(["success", "failure"]);
  expect(result.description).toStartWith("Main moved to bbbbbbbbbbbb after validate ran.");
});

test("a push to main marks every same-repository PR that doesn't contain the new tip, skipping forks and current heads", () => {
  const { api, posted } = fakeApi({
    tips: [C],
    pulls: [pull(1, "h1"), pull(2, "h2"), pull(3, "h3", { headRepository: "someone/fork" }), pull(4, "h4", { draft: true }), pull(5, "h5", { base: "release" })],
    contains: (_tip, head) => head === "h2",
  });
  const { marked, failed } = onPush(api, { repository: repo, base: "main", mainTip: C });
  expect(marked).toEqual([1, 4]);
  expect(failed).toEqual([]);
  expect(posted.map((p) => p.sha)).toEqual(["h1", "h4"]);
});

test("a head already validated on the new tip keeps its success; a failed lookup still marks it stale", () => {
  const validatedOnC = { state: "success", description: `validate ran on main ${C}.` } as const;
  const { api, posted } = fakeApi({ tips: [C], pulls: [pull(1, "h1"), pull(2, "h2")], latest: { h1: validatedOnC } });
  api.latestStatus = (_r, sha) => {
    if (sha === "h2") throw new Error("GitHub is down");
    return validatedOnC;
  };
  expect(onPush(api, { repository: repo, base: "main", mainTip: C }).marked).toEqual([2]);
  expect(posted.map((p) => p.sha)).toEqual(["h2"]);
});

test("verify passes only for a success naming main's current tip", () => {
  expect(verifyCurrent({ latestStatus: null, mainTip: A })).toEqual({ ok: false, reason: "the head has no main-current status yet" });
  expect(verifyCurrent({ latestStatus: { state: "success", description: `validate ran on main ${A}.` }, mainTip: A }).ok).toBe(true);
  expect(verifyCurrent({ latestStatus: { state: "success", description: `validate ran on main ${A}.` }, mainTip: B }).ok).toBe(false);
  expect(verifyCurrent({ latestStatus: { state: "failure", description: "Main moved" }, mainTip: A }).ok).toBe(false);
  expect(validatedMain({ state: "success", description: "something else" })).toBeNull();
});

test("update-branch refuses while autofix holds the PR, and when the PR can't be read", () => {
  expect(updateDecision({ state: "OPEN", labels: [{ name: "autofix:running" }] }).update).toBe(false);
  expect(updateDecision({ state: "MERGED", labels: [] })).toEqual({ update: false, reason: "the pull request is merged" });
  expect(updateDecision({ state: "OPEN", labels: [{ name: "bug" }] }).update).toBe(true);

  const calls: string[][] = [];
  const ok = updateBranch({ number: 9, repository: repo, run: (_c, args) => (calls.push(args), args[1] === "view" ? JSON.stringify({ state: "OPEN", labels: [] }) : "") });
  expect(ok.updated).toBe(true);
  expect(calls[1]).toEqual(["pr", "update-branch", "9", "--repo", repo]);

  const unreadable = updateBranch({ number: 9, repository: repo, run: () => { throw new Error("HTTP 502"); } });
  expect(unreadable).toEqual({ updated: false, reason: "could not read #9: HTTP 502" });
});
