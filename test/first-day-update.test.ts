/**
 * `gw update` in a home folder kept in git (ORCHID-759): ~/.greenware/app sits inside the person's dotfiles repository,
 * which is not a checkout of Greenware and must never be moved.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { toolCheckout } from "../src/cli/doctor.ts";
import { installKind, repositoryAround, runUpdate, updatePlan } from "../src/cli/update.ts";

setDefaultTimeout(30_000);

const saved = { HOME: process.env.HOME, GW_HOME: process.env.GW_HOME };
let home = "";
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k];
  else process.env[k] = v;
  if (home) rmSync(home, { recursive: true, force: true });
});

const git = (...a: string[]) => {
  const r = Bun.spawnSync(["git", "-C", home, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...a]);
  if (r.exitCode !== 0) throw new Error(r.stderr.toString());
  return r.stdout.toString().trim();
};

function dotfiles(): string {
  home = mkdtempSync(join(tmpdir(), "gw-dotfiles-"));
  const app = join(home, ".greenware", "app");
  mkdirSync(app, { recursive: true });
  git("init", "-q", "-b", "main");
  writeFileSync(join(home, ".zshrc"), "one\n");
  git("add", ".zshrc");
  git("commit", "-qm", "dotfiles");
  process.env.HOME = home;
  process.env.GW_HOME = join(home, "no-factory");
  return app;
}

test("an install inside another repository is left alone, with the command that does update it", () => {
  const app = dotfiles();
  const plan = updatePlan(app);
  expect(plan.ok).toBe(false);
  if (plan.ok) return;
  expect(plan.reason).toContain(app);
  expect(plan.reason).toContain("nothing was changed");
  expect(plan.next).toBe("curl -fsSL greenware.sh | sh");
  expect(updatePlan(app, "v0.5.0")).toMatchObject({ ok: false, next: "curl -fsSL greenware.sh | sh -s -- v0.5.0" });

  // Moved elsewhere, the command says where, so it doesn't install a second copy.
  const other = join(home, "it's here");
  mkdirSync(other);
  expect(updatePlan(other)).toMatchObject({ ok: false, next: `curl -fsSL greenware.sh | GREENWARE_HOME='${other.replace("'", "'\\''")}' sh` });

  const before = git("rev-parse", "HEAD");
  const err = console.error;
  const said: string[] = [];
  console.error = (s: string) => void said.push(s);
  try {
    expect(runUpdate(undefined, app)).toBe(1);
  } finally {
    console.error = err;
  }
  expect(said.join("\n")).toContain("next: curl -fsSL greenware.sh | sh");
  expect(git("rev-parse", "HEAD")).toBe(before);
  expect(git("status", "--porcelain", "--untracked-files=no")).toBe("");
});

test("version and doctor call it an installed release, not a checkout of main", () => {
  const app = dotfiles();
  writeFileSync(join(home, ".zshrc"), "edited\n"); // the person's own uncommitted edit says nothing about gw
  expect(installKind(app)).toMatchObject({ kind: "release" });
  expect(toolCheckout(app, true)).toMatchObject({ ok: true, detail: expect.stringContaining("not a git checkout") });
});

test("a checkout reached through a symlink is still its own", () => {
  const app = dotfiles();
  expect(repositoryAround(app)?.own).toBe(false);
  const link = `${home}-link`;
  symlinkSync(home, link);
  try {
    expect(repositoryAround(link)?.own).toBe(true);
    expect(updatePlan(link)).toMatchObject({ ok: true, how: expect.stringContaining("pull main") });
  } finally {
    rmSync(link);
  }
});
