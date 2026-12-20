/**
 * ORCHID-685: Clay CLI 1.39's global `--approval <id>` re-runs a command Clay held for approval. A stage agent never
 * re-runs one; a person may, through `gw clay`, where only their own classes apply.
 */
import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, EXIT_DENIED } from "../src/clay/clayx.ts";
import { loadClient } from "../src/core/factory.ts";
import { createPlay } from "../src/core/play.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t.cleanup());

const code = (r: { stderr: string }) => (r.stderr ? (JSON.parse(r.stderr) as { error?: { code?: string } }).error?.code : undefined);

test("every stage is refused --approval in any spelling, before Clay is called", () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes");
  const o = (stage: "build" | "verify" | "publish" | "research") => ({ factory: t.f, client: loadClient(t.f, "acme"), stage, mode: "twin" as const, play });
  const calls = [
    ["workflows", "runs", "test", "wf_1", "--approval", "aar_abc123"],
    ["workflows", "runs", "test", "wf_1", "--approval=aar_abc123"],
    ["workflows", "list", "--approval", "aar_abc123"],
  ];
  for (const stage of ["build", "verify", "publish", "research"] as const) {
    for (const args of calls) {
      const r = clayx(args, o(stage));
      expect([stage, args.join(" "), r.exitCode, code(r)]).toEqual([stage, args.join(" "), EXIT_DENIED, "approval_resubmit_requires_person"]);
    }
  }
  // Nothing reached the twin: no state was written and no call was recorded.
  expect(existsSync(join(t.f.root, ".greenware", "twin", "state.json"))).toBe(false);
  const calls_ = join(t.f.root, "clay-calls.txt");
  expect(existsSync(calls_) ? readFileSync(calls_, "utf8") : "").not.toContain("--approval");
});

test("a person's own call with --approval is not refused by this rule, and help stays inert", () => {
  t = tempFactory();
  const human = { factory: t.f, client: loadClient(t.f, "acme"), stage: "human" as const, mode: "twin" as const };
  expect(code(clayx(["workflows", "list", "--approval", "aar_abc123"], human))).not.toBe("approval_resubmit_requires_person");
  const research = { ...human, stage: "research" as const, play: createPlay(t.f, "acme", "lookalikes") };
  expect(clayx(["workflows", "runs", "test", "--approval", "aar_abc123", "--help"], research).exitCode).toBe(0);
});

test("1.39.0's new gated commands are refused to every stage, Publish included, before Clay is called", () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes");
  const calls = [
    ["signals", "preview", "sig_1"],
    ["signals", "publish", "sig_1"],
    ["workflows", "alerts", "slack", "set", "wf_1", "--channel-id", "C1"],
    ["workflows", "alerts", "slack", "clear", "wf_1", "--channel-id", "C1"],
  ];
  for (const stage of ["build", "verify", "publish", "plan"] as const) {
    for (const args of calls) {
      const r = clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage, mode: "twin" as const, play });
      expect([stage, args.join(" "), r.exitCode, code(r)]).toEqual([stage, args.join(" "), EXIT_DENIED, "stage_permission_denied"]);
    }
  }
  expect(existsSync(join(t.f.root, ".greenware", "twin", "state.json"))).toBe(false);
});
