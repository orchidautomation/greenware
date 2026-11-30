import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const SKILLS = join(import.meta.dir, "..", "claude-plugin", "skills");

function allowedTools(skill: string): string[] {
  const line = readFileSync(join(SKILLS, skill, "SKILL.md"), "utf8")
    .split("\n")
    .find((l) => l.startsWith("allowed-tools:"));
  return line ? line.slice("allowed-tools:".length).split(/,\s*(?=\w+(?:\(|,|$))/).map((s) => s.trim()) : [];
}

test("no skill pre-approves a person-only confirmation: gw client login, suppression or any gw client wildcard", () => {
  for (const skill of readdirSync(SKILLS)) {
    for (const pattern of allowedTools(skill)) {
      expect(pattern, `${skill}: ${pattern}`).not.toMatch(/gw client \*|gw client login|gw client suppression|gw client pin|--yes/);
    }
  }
});

test("the client skills keep the safe client subcommands and tell Claude to hand a workspace mismatch to the user", () => {
  for (const skill of ["greenware-client", "greenware-setup"]) {
    const tools = allowedTools(skill);
    expect(tools).toContain("Bash(gw client research *)");
    expect(tools).toContain("Bash(gw client status *)");
    const body = readFileSync(join(SKILLS, skill, "SKILL.md"), "utf8");
    expect(body).toContain("Never run `gw client login --yes`");
    expect(body).toContain("in your own terminal");
  }
});
