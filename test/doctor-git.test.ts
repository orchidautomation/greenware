import { afterEach, expect, test } from "bun:test";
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
