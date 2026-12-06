import { expect, test } from "bun:test";
import { updateBranch } from "../scripts/ci/update-branch.ts";

type Run = (cmd: string, args: string[], options: { encoding: "utf8" }) => string;

test("falls back to the REST endpoint when gh has no `pr update-branch`", () => {
  const calls: string[][] = [];
  const run: Run = (_cmd, args) => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ state: "OPEN", labels: [] });
    if (args[0] === "pr" && args[1] === "update-branch") throw new Error('unknown command "update-branch" for "gh pr"');
    if (args[0] === "api") return "{}";
    throw new Error(`unexpected gh ${args.join(" ")}`);
  };
  const result = updateBranch({ number: 42, repository: "o/r", run });
  expect(result.updated).toBe(true);
  expect(calls.at(-1)).toEqual(["api", "-X", "PUT", "repos/o/r/pulls/42/update-branch"]);
});

test("a real refusal is reported and does not fall back", () => {
  const calls: string[][] = [];
  const run: Run = (_cmd, args) => {
    calls.push(args);
    if (args[0] === "pr" && args[1] === "view") return JSON.stringify({ state: "OPEN", labels: [] });
    throw new Error("Pull request is not mergeable");
  };
  const result = updateBranch({ number: 7, repository: "o/r", run });
  expect(result.updated).toBe(false);
  expect(calls.some((c) => c[0] === "api")).toBe(false);
});
