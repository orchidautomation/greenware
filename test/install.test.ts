import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");

test("shell scripts never put a non-ASCII character right after a bare $VAR (macOS /bin/sh reads it as part of the name)", () => {
  for (const f of ["scripts/install.sh", "scripts/release.sh", "herdr-plugin/bin/gw-plugin"]) {
    const bad = readFileSync(join(root, f), "utf8")
      .split("\n")
      .map((line, i) => [i + 1, line] as const)
      .filter(([, line]) => /\$[A-Za-z_][A-Za-z0-9_]*[^\x00-\x7F]/.test(line));
    expect(bad.map(([n, l]) => `${f}:${n}: ${l.trim()}`)).toEqual([]);
  }
});

test("install.sh parses as POSIX sh", () => {
  const r = Bun.spawnSync(["sh", "-n", join(root, "scripts", "install.sh")]);
  expect(r.exitCode).toBe(0);
});
