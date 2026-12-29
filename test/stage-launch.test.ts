import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CLAY_SKILLS } from "../src/clay/official.ts";
import type { Factory } from "../src/core/factory.ts";
import { STAGES } from "../src/core/schemas.ts";
import { claudeArgs } from "../src/runner/headless.ts";
import { interactiveClaudeArgs } from "../src/runner/herdr.ts";
import type { StageContext } from "../src/runner/types.ts";

/**
 * Everything Greenware gives Claude Code for a stage, written out: the arguments of both runners and the settings file
 * they load. The lists are literal, captured before the stage rules moved out of headless.ts (ORCHID-703), so a rule
 * that is dropped, added or reordered fails here. Change them only when a stage's rules are meant to change.
 */

let base: string;
const ENV = ["CLAUDE_CONFIG_DIR", "GREENWARE_STATE_DIR"] as const;
const saved = Object.fromEntries(ENV.map((k) => [k, process.env[k]]));
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), "gw-stage-launch-"));
  process.env.CLAUDE_CONFIG_DIR = join(base, "claude");
  process.env.GREENWARE_STATE_DIR = join(base, "state");
  mkdirSync(process.env.CLAUDE_CONFIG_DIR);
  writeFileSync(join(base, "claude", "settings.json"), JSON.stringify({ apiKeyHelper: "/opt/key-helper", permissions: { allow: ["Bash(python3:*)"] }, env: { HTTPS_PROXY: "http://proxy.example", EDITOR: "vi" } }));
});
afterEach(() => {
  for (const k of ENV) if (saved[k] === undefined) delete process.env[k];
  else process.env[k] = saved[k];
  rmSync(base, { recursive: true, force: true });
});

/** This run's paths, back to the names the expectations use. */
const named = (s: string) => s.replaceAll(base, "/T").replaceAll(CLAY_SKILLS, "/CLAY_SKILLS");

const ALLOW = ["Read", "Write", "Edit", "Glob", "Grep", "Bash(gw clay *)", "Bash(gw clay:*)", "Bash(gw validate *)", "Bash(gw validate:*)"];

const denyFor = (stage: string) => [
  "Bash(clay *)",
  "Bash(curl *)",
  "Bash(gw action *)",
  "Bash(gw retire *)",
  "Bash(gw todo *)",
  "Bash(gw accept *)",
  "Bash(gw test-more *)",
  "Bash(gw pause *)",
  "Bash(gw resume *)",
  "WebFetch",
  "WebSearch",
  "Read(//T/factory/clients/**)",
  "Edit(//T/factory/clients/**)",
  "Read(//T/factory/.greenware/**)",
  "Edit(//T/factory/.greenware/**)",
  "Read(//T/factory/factory.yaml)",
  "Edit(//T/factory/factory.yaml)",
  "Edit(//T/factory/plays/acme/p1/state.json)",
  "Edit(//T/factory/plays/acme/p1/approvals/**)",
  "Edit(//T/factory/plays/acme/p1/snapshot.json)",
  "Edit(//T/factory/plays/acme/p1/setup.json)",
  "Edit(//T/factory/plays/acme/p1/events.jsonl)",
  "Edit(//T/factory/plays/acme/p1/published.json)",
  "Edit(//T/factory/plays/acme/p1/function-contracts.json)",
  "Edit(//T/factory/plays/acme/p1/feedback/**)",
  "Edit(//T/factory/plays/acme/p1/.clay-recheck.json)",
  "Edit(//T/factory/plays/acme/p1/search-size.json)",
  "Edit(//T/factory/plays/acme/p1/segment-count.json)",
  "Edit(//T/factory/plays/acme/p1/segment-saved.json)", "Edit(//T/factory/plays/acme/p1/build/graph.json)",
  "Edit(//T/factory/plays/acme/p1/made-events.json)",
  "Edit(//T/factory/plays/acme/p1/ops.md)",
  "Edit(//T/factory/plays/acme/p1/.claude/**)",
  "Edit(//T/factory/plays/acme/p1/CLAUDE.md)",
  "Edit(//T/factory/plays/acme/p1/CLAUDE.local.md)",
  "Edit(//T/factory/plays/acme/p1/bunfig.toml)",
  "Edit(//T/factory/plays/acme/p1/**/bunfig.toml)",
  "Edit(//T/factory/plays/acme/p1/.env)",
  "Edit(//T/factory/plays/acme/p1/**/.env)",
  "Edit(//T/factory/plays/acme/p1/.env.*)",
  "Edit(//T/factory/plays/acme/p1/**/.env.*)",
  "Edit(//T/factory/plays/acme/p1/package.json)",
  "Edit(//T/factory/plays/acme/p1/**/package.json)",
  "Edit(//T/factory/plays/acme/p1/node_modules/**)",
  "Edit(//T/factory/plays/acme/p1/**/node_modules/**)",
  "Edit(//T/factory/plays/acme/p1/tsconfig.json)",
  "Edit(//T/factory/plays/acme/p1/**/tsconfig.json)",
  "Edit(//T/factory/plays/acme/p1/jsconfig.json)",
  "Edit(//T/factory/plays/acme/p1/**/jsconfig.json)",
  "Edit(//T/factory/plays/acme/p1/[tT][sS][cC][oO][nN][fF][iI][gG].[jJ][sS][oO][nN])",
  "Edit(//T/factory/plays/acme/p1/**/[tT][sS][cC][oO][nN][fF][iI][gG].[jJ][sS][oO][nN])",
  "Edit(//T/factory/plays/acme/p1/[jJ][sS][cC][oO][nN][fF][iI][gG].[jJ][sS][oO][nN])",
  "Edit(//T/factory/plays/acme/p1/**/[jJ][sS][cC][oO][nN][fF][iI][gG].[jJ][sS][oO][nN])",
  "Edit(//T/factory/plays/acme/p1/factory.yaml)",
  "Edit(//T/factory/plays/acme/p1/**/factory.yaml)",
  "Edit(//T/factory/plays/acme/p1/questions-round-*.json)",
  "Edit(//T/factory/plays/acme/p1/source-workbook.json)",
  ...(stage === "clarify" ? [] : ["Edit(//T/factory/plays/acme/p1/questions.json)"]),
  ...(stage === "decompose" ? [] : ["Edit(//T/factory/plays/acme/p1/breakdown.json)"]),
  ...(stage === "verify" ? [] : ["Read(//T/factory/plays/**/.greenware/context/client/gold/**)", "Read(//T/factory/plays/acme/p1/.greenware/context/client/gold/**)"]),
  "Edit(//T/factory/plays/acme/p1/.greenware/context/**)",
  "Edit(//T/factory/plays/acme/p1/.greenware/errors.jsonl)",
  "Edit(//T/factory/plays/acme/p1/.greenware/agreed.json)",
  "Edit(//CLAY_SKILLS/**)",
  "Edit(//T/state/clay-cli/**)",
];

for (const stage of STAGES)
  test(`${stage}: the arguments and settings Claude Code gets, in both runners`, () => {
    const root = join(base, "factory");
    const ctx = (effort?: string) =>
      ({ factory: { root } as Factory, play: { client: "acme", id: "p1" }, stage, attempt: 2, model: "opus", effort, dir: join(root, "plays", "acme", "p1") }) as unknown as StageContext;
    const settingsPath = `/T/factory/.greenware/stages/acme--p1/${stage}-2.settings.json`;
    const settingsText = () => named(readFileSync(join(root, ".greenware", "stages", "acme--p1", `${stage}-2.settings.json`), "utf8"));
    const deny = denyFor(stage);
    const settings = `${JSON.stringify(
      {
        apiKeyHelper: "/opt/key-helper",
        env: { HTTPS_PROXY: "http://proxy.example", GW_SLACK_WEBHOOK_URL: "", CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION: "false" },
        disableAllHooks: true,
        permissions: { blockReadsOutsideWorkingDirectories: true, blockWritesOutsideWorkingDirectories: true, additionalDirectories: [], allow: ALLOW, deny },
      },
      null,
      2,
    )}\n`;

    for (const effort of [undefined, "high"]) {
      const effortArgs = effort ? ["--effort", effort] : [];
      expect(claudeArgs(ctx(effort)).map(named)).toEqual([
        "-p", "--output-format", "stream-json", "--verbose", "--model", "opus", ...effortArgs, "--permission-mode", "dontAsk", "--restricted",
        "--tools", "Read,Write,Edit,Glob,Grep,Bash", "--settings", settingsPath, "--disable-slash-commands", "--strict-mcp-config",
        "--allowedTools", ALLOW.join(","), "--disallowedTools", deny.join(","),
      ]);
      expect(settingsText()).toBe(settings);
      rmSync(join(root, ".greenware"), { recursive: true });

      expect(interactiveClaudeArgs(ctx(effort)).map(named)).toEqual([
        "--model", "opus", ...effortArgs, "--permission-mode", "dontAsk", "--restricted",
        "--tools", "Read,Write,Edit,Glob,Grep,Bash", "--disable-slash-commands", "--strict-mcp-config", "--settings", settingsPath,
      ]);
      expect(settingsText()).toBe(settings);
      rmSync(join(root, ".greenware"), { recursive: true });
    }
  });
