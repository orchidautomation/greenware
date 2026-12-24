/** `gw doctor` on a first day (ORCHID-759): a new factory is clean, and each failure says what is really wrong. */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { bunCheck, type Check, claudeCheck, factorySecretCheck, fixCommand, printDoctor, runDoctor } from "../src/cli/doctor.ts";
import { addClient } from "../src/core/factory.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import pkg from "../package.json" with { type: "json" };
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

let t: TempFactory;
const home = process.env.GW_HOME;
afterEach(() => {
  t?.cleanup();
  if (home === undefined) delete process.env.GW_HOME;
  else process.env.GW_HOME = home;
});

function printed(checks: Check[]): string[] {
  const out: string[] = [];
  const log = console.log;
  console.log = (s = "") => void out.push(...String(s).split("\n"));
  try {
    printDoctor(checks);
  } finally {
    console.log = log;
  }
  return out;
}

describe("the factory secret", () => {
  test("a new factory with no plays has nothing to sign yet: no failure", () => {
    t = tempFactory();
    expect(factorySecretCheck(t.f)).toBeNull();
    process.env.GW_HOME = t.f.root;
    expect(runDoctor().filter((c) => /secret|signature/.test(c.name))).toEqual([]);
  });

  test("gone from a factory with a play, readable or damaged, it is still a failure", () => {
    t = tempFactory();
    const ref = createPlay(t.f, "acme", "lookalikes", { id: "p1" });
    // The key is cached per root in this process, so look at the same files from another path.
    const copy = join(t.f.root, "..", `${t.f.root.split("/").at(-1)}-copy`);
    Bun.spawnSync(["cp", "-r", t.f.root, copy]);
    try {
      rmSync(join(copy, ".greenware", "secret"));
      const f = { ...t.f, root: copy };
      expect(factorySecretCheck(f)).toMatchObject({ name: "factory secret", ok: false });
      writeFileSync(join(playDir(f, ref), "state.json"), "{");
      expect(factorySecretCheck(f)?.ok).toBe(false);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});

test("one invalid client.yaml is that client's failure; the clients before and after it are still checked", () => {
  t = tempFactory();
  addClient(t.f, { id: "aaa", clayWorkspaceId: "ws_a" });
  addClient(t.f, { id: "zed", clayWorkspaceId: "ws_z" });
  writeFileSync(join(t.f.root, "clients", "acme", "client.yaml"), "id: acme\nname: [oops\n");
  process.env.GW_HOME = t.f.root;
  const checks = runDoctor();
  const acme = checks.filter((c) => c.name === "client acme");
  expect(acme).toHaveLength(1);
  expect(acme[0]).toMatchObject({ ok: false, detail: expect.stringContaining("clients/acme/client.yaml is not valid YAML"), fix: expect.stringContaining("clients/acme/client.yaml") });
  for (const id of ["aaa", "zed"]) expect(checks.find((c) => c.name === `client ${id}`)?.ok).toBe(true);
});

describe("Bun's version", () => {
  test("the minimum is the package's own, and only older versions fail, with the upgrade command", () => {
    const min = pkg.engines.bun.replace(/^\D*/, "");
    expect(bunCheck(min).ok).toBe(true);
    expect(bunCheck("99.0.0").ok).toBe(true);
    expect(bunCheck("1.10.0", "1.3.0").ok).toBe(true); // numbers, not text
    expect(bunCheck("1.3.0-canary.5", "1.3.0").ok).toBe(true);
    const old = bunCheck("1.2.23", "1.3.0");
    expect(old.ok).toBe(false);
    expect(old.detail).toContain("1.2.23");
    expect(old.detail).toContain("1.3.0");
    expect(old.fix).toContain("bun upgrade");
  });

  test("on an older Bun doctor reports that alone: later checks crash there", () => {
    const old = bunCheck("1.1.0", "1.3.0");
    expect(runDoctor(old)).toEqual([old]);
  });
});

describe("Claude Code", () => {
  const script = (body: string) => {
    t = tempFactory();
    const bin = join(t.f.root, "claude");
    writeFileSync(bin, `#!/bin/sh\n${body}\n`);
    chmodSync(bin, 0o755);
    return bin;
  };

  test("missing: not found, install it", () => {
    t = tempFactory();
    expect(claudeCheck(join(t.f.root, "nope"))).toMatchObject({ version: null, check: { ok: false, detail: "not found", fix: expect.stringContaining("Install Claude Code") } });
  });

  test("installed but crashing on start: says so, with its exit code and its own words", () => {
    const { check, version } = claudeCheck(script("echo 'missing library libfoo' >&2\nexit 134"));
    expect(version).toBeNull();
    expect(check.ok).toBe(false);
    expect(check.detail).not.toContain("not found");
    expect(check.detail).toContain("doesn't start");
    expect(check.detail).toContain("exits 134: missing library libfoo");
    expect(check.fix).toContain("--version");
  });

  test("killed by a signal, or not executable: also installed", () => {
    expect(claudeCheck(script("kill -SEGV $$")).check.detail).toContain("SIGSEGV");
    const bin = script("echo 1");
    chmodSync(bin, 0o644);
    expect(claudeCheck(bin).check.detail).toContain("can't be started (EACCES)");
  });

  test("working: its version", () => {
    expect(claudeCheck(script("echo '2.1.358 (Claude Code)'"))).toMatchObject({ version: "2.1.358 (Claude Code)", check: { ok: true } });
  });
});

test("a command fix prints whole on one line, its reason as a comment, and the last line is only the command", () => {
  const fix = "gw doctor --fix   # installs the pinned Clay CLI, which is a long explanation that has to wrap somewhere on a narrow terminal";
  expect(fixCommand(fix)).toBe("gw doctor --fix");
  expect(fixCommand("run `bun upgrade`, then gw doctor again")).toBeNull();
  const lines = printed([{ name: "clay", ok: false, detail: "not found", fix }]);
  expect(lines.some((l) => /next: gw doctor --fix$/.test(l.trimEnd()))).toBe(true);
  expect(lines.filter((l) => l.includes("long explanation")).every((l) => l.trim().startsWith("#"))).toBe(true);
  expect(lines.at(-1)).toMatch(/^next: gw doctor --fix {3}# /);
});
