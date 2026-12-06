import { expect, test } from "bun:test";
import { claudeVersionCheck } from "../src/cli/doctor.ts";
import { MIN_CLAUDE_CODE_VERSION } from "../src/runner/headless.ts";

test("gw doctor requires the Claude Code version that has both working-directory blocks", () => {
  expect(MIN_CLAUDE_CODE_VERSION).toBe("2.1.314"); // older versions ignore the settings instead of refusing
  expect(claudeVersionCheck("2.1.334 (Claude Code)")).toBeNull();
  expect(claudeVersionCheck("2.1.314 (Claude Code)")).toBeNull();
  expect(claudeVersionCheck("2.2.0 (Claude Code)")).toBeNull();
  expect(claudeVersionCheck(null)).toBeNull();
  expect(claudeVersionCheck("no version here")).toBeNull();
  const old = claudeVersionCheck("2.1.313 (Claude Code)");
  expect(old?.name).toBe("claude (Claude Code) version");
  expect(old?.ok).toBe(false);
  expect(old?.detail).toContain("older than 2.1.314");
  expect(old?.fix).toContain("claude update");
});
