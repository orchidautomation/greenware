import { afterEach, describe, expect, test } from "bun:test";
import { factoryGitCheck } from "../src/cli/doctor.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// gw doctor's factory git check: notes for the optional setup, a failure only for a public GitHub repo.

let t: TempFactory;
afterEach(() => t?.cleanup());

/** A fake git/gh: each "cmd args" key maps to its exit status and stdout; anything else fails. */
const fake = (answers: Record<string, [number, string]>) => (cmd: string, args: string[]) => {
  const key = [cmd, ...args].join(" ");
  const hit = Object.entries(answers).find(([k]) => key.includes(k));
  return hit ? { status: hit[1][0], stdout: hit[1][1] } : { status: 1, stdout: "" };
};

test("no git, no repo and no remote are notes with the exact fix", () => {
  t = tempFactory();
  expect(factoryGitCheck(t.f, fake({}))).toMatchObject({ ok: null, detail: expect.stringContaining("git isn't installed") });
  const noRepo = factoryGitCheck(t.f, fake({ "git --version": [0, "git version 2"] }));
  expect(noRepo).toMatchObject({ ok: null, detail: expect.stringContaining("isn't a git repo") });
  expect(noRepo.fix).toContain("gh repo create <org>/<name>-factory --private");
  const noRemote = factoryGitCheck(t.f, fake({ "git --version": [0, "git version 2"], "rev-parse": [0, "true\n"] }));
  expect(noRemote).toMatchObject({ ok: null, detail: expect.stringContaining("no remote") });
});

test("a private GitHub repo passes, and a missing gh login is named", () => {
  t = tempFactory();
  const base = { "git --version": [0, "git version 2"], "rev-parse": [0, "true\n"], "remote get-url": [0, "git@github.com:thekiln/factory.git\n"] } as Record<string, [number, string]>;
  expect(factoryGitCheck(t.f, fake({ ...base, "auth status": [0, ""], "repo view": [0, "PRIVATE\n"] }))).toEqual({ name: "factory git", ok: true, detail: "git@github.com:thekiln/factory.git" });
  expect(factoryGitCheck(t.f, fake(base)).detail).toContain("gh isn't signed in");
});

test("a public GitHub repo fails: client context would be public", () => {
  t = tempFactory();
  const check = factoryGitCheck(t.f, fake({ "git --version": [0, "git version 2"], "rev-parse": [0, "true\n"], "remote get-url": [0, "https://github.com/thekiln/factory\n"], "auth status": [0, ""], "repo view": [0, "PUBLIC\n"] }));
  expect(check.ok).toBe(false);
  expect(check.detail).toContain("PUBLIC");
  expect(check.fix).toContain("--visibility private");
});

describe("a protected default branch is named, with the --branch flow (GitHub #150)", () => {
  const base = {
    "git --version": [0, "git version 2"],
    "rev-parse": [0, "true\n"],
    "remote get-url": [0, "git@github.com:thekiln/factory.git\n"],
    "auth status": [0, ""],
    "repo view": [0, "PRIVATE main\n"],
  } as Record<string, [number, string]>;

  test("a ruleset that requires pull requests", () => {
    t = tempFactory();
    const check = factoryGitCheck(t.f, fake({ ...base, "{repo}/rules/branches/main": [0, '[{"type":"deletion"},{"type":"pull_request","parameters":{}}]'] }));
    expect(check.ok).toBe(true); // a protected main is good practice, not a problem
    expect(check.detail).toContain("main takes changes only through pull requests");
    expect(check.detail).toContain("--branch");
  });

  test("classic branch protection", () => {
    t = tempFactory();
    const check = factoryGitCheck(t.f, fake({ ...base, "{repo}/rules/branches/main": [0, "[]"], "{repo}/branches/main --jq": [0, "true\n"] }));
    expect(check.detail).toContain("main is protected");
  });

  test("quiet when it isn't protected, or gh can't tell (offline, no access)", () => {
    t = tempFactory();
    const open = factoryGitCheck(t.f, fake({ ...base, "{repo}/rules/branches/main": [0, "[]"], "{repo}/branches/main --jq": [0, "false\n"] }));
    expect(open).toEqual({ name: "factory git", ok: true, detail: "git@github.com:thekiln/factory.git" });
    expect(factoryGitCheck(t.f, fake(base))).toEqual({ name: "factory git", ok: true, detail: "git@github.com:thekiln/factory.git" });
  });

  test("no gh login: no gh api calls at all", () => {
    t = tempFactory();
    const calls: string[] = [];
    const answers = { ...base, "auth status": [1, ""] } as Record<string, [number, string]>;
    const run = (cmd: string, args: string[]) => (calls.push([cmd, ...args].join(" ")), fake(answers)(cmd, args));
    expect(factoryGitCheck(t.f, run).detail).toContain("gh isn't signed in");
    expect(calls.filter((c) => c.startsWith("gh api") || c.includes("repo view"))).toEqual([]);
  });
});
