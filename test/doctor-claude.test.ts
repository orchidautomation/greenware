import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { claudeBoundaryCheck, claudeVersionCheck } from "../src/cli/doctor.ts";
import { MIN_CLAUDE_CODE_VERSION, claudeVersionBelowMinimum } from "../src/runner/headless.ts";

test("gw doctor requires the Claude Code version that has both working-directory blocks", () => {
  expect(MIN_CLAUDE_CODE_VERSION).toBe("2.1.314"); // older versions ignore the settings instead of refusing
  expect(claudeVersionCheck("2.1.334 (Claude Code)")).toBeNull();
  expect(claudeVersionCheck("2.1.314 (Claude Code)")).toBeNull();
  expect(claudeVersionCheck("2.2.0 (Claude Code)")).toBeNull();
  expect(claudeVersionCheck(null)).toBeNull();
  expect(claudeVersionCheck("no version here")).toBeNull();
  expect(claudeVersionCheck("1.20.0")).toBeNull(); // GW_CLAUDE_BIN may be a wrapper, not Claude Code
  expect(claudeVersionBelowMinimum("2.1.313 (Claude Code)")).toBe("2.1.313");
  expect(claudeVersionBelowMinimum("2.1.314 (Claude Code)")).toBeNull();
  expect(claudeVersionBelowMinimum("2.1.313")).toBeNull(); // not a Claude Code line
  const old = claudeVersionCheck("2.1.313 (Claude Code)");
  expect(old?.name).toBe("claude (Claude Code) version");
  expect(old?.ok).toBe(false);
  expect(old?.detail).toContain("older than 2.1.314");
  expect(old?.fix).toContain("claude update");
});

test("gw doctor fails when Claude settings would give stage agents working directories outside their play folder", () => {
  const dir = mkdtempSync(join(tmpdir(), "gw-claude-"));
  // Windows paths: ProgramData points nowhere, so only the cached server-managed settings in the config folder are read.
  const env = { CLAUDE_CONFIG_DIR: dir, ProgramData: join(dir, "no-program-data") };
  try {
    expect(claudeBoundaryCheck(env, "win32")).toBeNull();
    writeFileSync(join(dir, "remote-settings.json"), JSON.stringify({ permissions: { additionalDirectories: ["/tmp/shared", ""] } }));
    const check = claudeBoundaryCheck(env, "win32")!;
    expect(check.name).toBe("claude settings boundary");
    expect(check.ok).toBe(false);
    expect(check.detail).toContain(join(dir, "remote-settings.json"));
    expect(check.detail).toContain("/tmp/shared");
    expect(check.fix).toContain("permissions.additionalDirectories");
    // An empty list adds nothing; an unreadable file is Claude Code's to report.
    writeFileSync(join(dir, "remote-settings.json"), JSON.stringify({ permissions: { additionalDirectories: [] } }));
    expect(claudeBoundaryCheck(env, "win32")).toBeNull();
    writeFileSync(join(dir, "remote-settings.json"), "{");
    expect(claudeBoundaryCheck(env, "win32")).toBeNull();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
