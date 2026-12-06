import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prepareStageContext } from "../src/core/context.ts";
import { advance } from "../src/core/engine.ts";
import { clientDir } from "../src/core/factory.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { claudeArgs } from "../src/runner/headless.ts";
import { interactiveClaudeArgs, stageSettingsPath } from "../src/runner/herdr.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

test("the stage context snapshot has client files and knowledge but never holdouts, Clay logins or the ledger", () => {
  t = tempFactory();
  const c = clientDir(t.f, "acme");
  writeFileSync(join(c, "gold", "closed_won.csv"), "domain\nsecret.com\n");
  mkdirSync(join(c, ".clay"), { recursive: true });
  writeFileSync(join(c, ".clay", "token"), "x");
  writeFileSync(join(c, "ledger.jsonl"), "{}\n");
  writeFileSync(join(c, "icp.md"), "# ICP\n");
  const play = createPlay(t.f, "acme", "lookalikes");
  const d = prepareStageContext(t.f, play);
  expect(existsSync(join(d.client, "CLAUDE.md"))).toBe(true);
  expect(existsSync(join(d.client, "icp.md"))).toBe(true);
  expect(existsSync(join(d.client, "gold"))).toBe(false);
  expect(existsSync(join(d.client, ".clay"))).toBe(false);
  expect(existsSync(join(d.client, "ledger.jsonl"))).toBe(false);
  expect(existsSync(join(d.knowledge, "01-clay-workflows-mechanics.md"))).toBe(true);
  expect(existsSync(join(d.blueprints, "lookalikes", "blueprint.md"))).toBe(true);
});

test("a stage cannot edit the standards snapshot it is validated against", () => {
  t = tempFactory();
  writeFileSync(join(clientDir(t.f, "acme"), "standards.json"), JSON.stringify({ schema: "greenware.standards/v1", standards: [] }));
  const play = createPlay(t.f, "acme", "lookalikes");
  const dirs = prepareStageContext(t.f, play);
  const snapshot = join(dirs.client, "standards.json");
  expect(existsSync(snapshot)).toBe(true); // the stage reads its own copy...
  const ctx: StageContext = { factory: t.f, play, stage: "plan", dir: playDir(t.f, play), attempt: 1, model: "t", env: {}, previousErrors: [], prompt: "" };
  const args = claudeArgs(ctx);
  const deny = args[args.indexOf("--disallowedTools") + 1]!;
  expect(deny).toContain(`Edit(/${join(dirs.root, "**")})`); // ...but only the engine writes it
  expect(deny).not.toContain(`Read(/${snapshot})`);
});

test("onboarding proposals a person hasn't accepted stay out of the stage context snapshot", () => {
  t = tempFactory();
  const c = clientDir(t.f, "acme");
  writeFileSync(join(c, "CLAUDE.proposed.md"), "# Proposed ICP\n");
  writeFileSync(join(c, "standards.proposed.json"), "{}\n");
  writeFileSync(join(c, "functions.proposed.md"), "# Proposed\n");
  mkdirSync(join(c, "research"), { recursive: true });
  writeFileSync(join(c, "research", "brief.proposed.md"), "# Proposed brief\n");
  writeFileSync(join(c, "research", "brief.md"), "# Brief\n");
  const d = prepareStageContext(t.f, createPlay(t.f, "acme", "lookalikes"));
  expect(existsSync(join(d.client, "CLAUDE.md"))).toBe(true);
  expect(existsSync(join(d.client, "research", "brief.md"))).toBe(true);
  for (const name of ["CLAUDE.proposed.md", "standards.proposed.json", "functions.proposed.md", join("research", "brief.proposed.md")]) {
    expect(existsSync(join(d.client, name))).toBe(false);
  }
});

test("stage prompts point at the in-play snapshot and agents get no extra directories", async () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes");
  let seen: StageContext | undefined;
  const runner: Runner = { name: "spy", runStage: async (ctx) => ((seen = ctx), { ok: false, error: "stop" }) };
  await advance(t.f, play, { runner });
  const args = claudeArgs(seen!);
  expect(args).not.toContain("--add-dir");
  expect(JSON.parse(readFileSync(args[args.indexOf("--settings") + 1]!, "utf8")).permissions.additionalDirectories).toEqual([]);
  expect(seen!.prompt).toContain(join(seen!.dir, ".greenware", "context", "client", "CLAUDE.md"));
  expect(seen!.prompt).not.toContain(`${clientDir(t.f, "acme")}/CLAUDE.md`);
});

test("a Clay login kept in a custom folder inside the client dir is never copied into stage context", () => {
  t = tempFactory();
  const c = clientDir(t.f, "acme");
  const cfgPath = join(c, "client.yaml");
  writeFileSync(cfgPath, readFileSync(cfgPath, "utf8").replace(/clayConfigHome: .*/, "clayConfigHome: clay-login"));
  mkdirSync(join(c, "clay-login", "clay"), { recursive: true });
  writeFileSync(join(c, "clay-login", "clay", "config.json"), '{"token":"secret"}');
  const d = prepareStageContext(t.f, createPlay(t.f, "acme", "lookalikes"));
  expect(existsSync(join(d.client, "clay-login"))).toBe(false);
  expect(existsSync(join(d.client, "CLAUDE.md"))).toBe(true);
});

test("research, plan, build and audit prompts resolve only non-executable official skill documents", () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes");
  const source = join(t.f.root, "upstream", "skills");
  const targets = {
    research: ["audiences/custom_objects.md", "audiences/filters.md"],
    plan: ["workflows/SKILL.md", "workflows-discover-actions/SKILL.md"],
    build: ["workflows/SKILL.md", "workflows-discover-actions/SKILL.md"],
    audit: ["workflows-simplify/SKILL.md", "workflows-optimize-credits/SKILL.md"],
  } as const;
  for (const path of new Set(Object.values(targets).flat())) {
    const file = join(source, path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, `# Example ${path}\n`);
  }
  writeFileSync(join(source, "activate.sh"), "not a reference");
  symlinkSync(join(t.f.root, "factory.yaml"), join(source, "outside.md"));
  const dirs = prepareStageContext(t.f, play, { officialSkills: source });
  const snapshots = join(dirs.knowledge, "clay-official/agent-plugins/clay/skills");
  for (const stage of ["research", "plan", "build", "audit"] as const) {
    const prompt = renderStagePrompt(t.f, play, stage, [], dirs);
    for (const file of targets[stage]) {
      expect(prompt).toContain(join(snapshots, file));
      expect(readFileSync(join(snapshots, file), "utf8")).toBe(`# Example ${file}\n`);
    }
  }
  expect(existsSync(join(snapshots, "activate.sh"))).toBe(false);
  expect(existsSync(join(snapshots, "outside.md"))).toBe(false);
  const ctx: StageContext = {
    factory: t.f, play, stage: "research", dir: join(dirs.root, "../.."), attempt: 1, model: "test",
    env: {}, previousErrors: [], prompt: "", onEvent: () => {},
  };
  const rule = `Edit(/${dirs.root}/**)`;
  expect(claudeArgs(ctx)).toContain("--disable-slash-commands");
  expect(claudeArgs(ctx)).not.toContain("--add-dir");
  expect(claudeArgs(ctx).find((value) => value.includes(rule))).toBeDefined();
  expect(interactiveClaudeArgs(ctx)).toContain("--disable-slash-commands");
  expect(JSON.parse(readFileSync(stageSettingsPath(ctx), "utf8")).permissions.deny).toContain(rule);
  prepareStageContext(t.f, play, { officialSkills: join(t.f.root, "not-installed") });
  expect(existsSync(snapshots)).toBe(false);
});

test("plan, build and verify prompts carry Research's requirements digest, blocked first", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  const dir = playDir(t.f, ref);
  writeFileSync(join(dir, "requirements.json"), JSON.stringify({
    decisions: [{ id: "D1", title: "Who counts" }],
    requirements: [
      { key: "crm.opp.type", decisions: ["D1"], need: "Which opportunity type", status: "verified", answer: "New Business", source: "workspace", evidence: "fields" },
      { key: "consent.email", decisions: ["D1"], need: "Consent basis", status: "blocked", answer: "", source: "none", evidence: "", recommendation: "Ask legal" },
    ],
  }));
  const play = loadPlay(t.f, ref);
  for (const stage of ["plan", "build", "verify"] as const) {
    const prompt = renderStagePrompt(t.f, play, stage, []);
    expect(prompt).toContain("consent.email · blocked · Ask legal");
    expect(prompt).toContain("crm.opp.type · verified · New Business");
    expect(prompt.indexOf("consent.email")).toBeLessThan(prompt.indexOf("crm.opp.type"));
  }
  expect(renderStagePrompt(t.f, play, "spec", [])).not.toContain("consent.email");
});

test("a stage prompt carries the person's rulings and gate feedback in force", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  const dir = playDir(t.f, ref);
  mkdirSync(join(dir, "feedback"), { recursive: true });
  writeFileSync(join(dir, "feedback", "gate-A-rulings-1.md"), "# Gate A rulings\n\nUse the client's own status field.\n");
  savePlay(t.f, {
    ...loadPlay(t.f, ref),
    accepted: [{ finding: "F1", stage: "audit", text: "Keep the suppression check before the paid nodes", snapshotId: null }],
  });
  const prompt = renderStagePrompt(t.f, loadPlay(t.f, ref), "plan", []);
  expect(prompt).toContain("## Rulings in force");
  expect(prompt).toContain("Keep the suppression check before the paid nodes");
  expect(prompt).toContain("gate-A-rulings-1.md");
  expect(prompt).toContain("Use the client's own status field.");
});

test("a long ruling keeps its head and tail, and its row ids reach the prompt in their own block", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  const dir = playDir(t.f, ref);
  mkdirSync(join(dir, "feedback"), { recursive: true });
  const head = "Keep the work-email waterfall after the company lookup. ".repeat(20).trim();
  const middle = "This ruling names crm.customer.flag and must be applied.";
  const filler = "More words that push the key into the cut middle. ".repeat(20).trim();
  const tail = "Re-run rows wfts_21 and wfts_22 before you stop.";
  const whole = [head, middle, filler, tail].join(" ");
  writeFileSync(join(dir, "feedback", "gate-B-1.md"), `# Gate B feedback\n\n${head}\n\n${middle}\n\n${filler}\n\n${tail}\n`);
  const prompt = renderStagePrompt(t.f, loadPlay(t.f, ref), "build", []);

  // Both ends arrive; the middle is cut, with a marker saying so, and the prompt is shorter than the whole ruling.
  expect(prompt).toContain("Keep the work-email waterfall after the company lookup.");
  expect(prompt).toContain("before you stop.");
  expect(prompt).toContain("characters cut");
  expect(prompt).not.toContain(whole);
  // The ids are extracted from the whole text, so the cut middle's key and the tail's row ids both survive.
  const ids = prompt.slice(prompt.indexOf("### Ids named in this person's words"));
  expect(ids).toContain("crm.customer.flag");
  expect(ids).toContain("wfts_21");
  expect(ids).toContain("wfts_22");
  expect(prompt).toContain("blocked: true");
  expect(prompt).toContain('kind: "person_todo"');
});

test("a ruling within the per-file budget arrives whole, with no cut marker", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  const dir = playDir(t.f, ref);
  mkdirSync(join(dir, "feedback"), { recursive: true });
  const ruling = `Approve the plan, but re-test row wfts_90. ${"Notes from the review stay in the ruling. ".repeat(22)}`.trim();
  expect(ruling.length).toBeGreaterThan(900);
  expect(ruling.length).toBeLessThanOrEqual(1500);
  writeFileSync(join(dir, "feedback", "gate-A-rulings-1.md"), `# Gate A rulings\n\n${ruling}\n`);
  const prompt = renderStagePrompt(t.f, loadPlay(t.f, ref), "plan", []);
  expect(prompt).toContain(ruling);
  expect(prompt).not.toContain("characters cut");
  expect(prompt).toContain("wfts_90");
});

test("a stop reason is context for the resumed stage, not a standing ruling", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes");
  const dir = playDir(t.f, ref);
  mkdirSync(join(dir, "feedback"), { recursive: true });
  writeFileSync(join(dir, "feedback", "stop-1796526877604.md"), "# Stopped by sam, 2026-12-06T03:14:37.604Z\n\nStopped on: 2 questions waiting for you\n\nHold every Clay change until the client confirms the budget.\n");
  const prompt = renderStagePrompt(t.f, loadPlay(t.f, ref), "build", []);
  expect(prompt).toContain("## Why the play was last stopped");
  expect(prompt).toContain("Hold every Clay change until the client confirms the budget.");
  expect(prompt).toContain("not a standing ruling");
  // It is not listed as a ruling, and with no other feedback there is no rulings block to obey.
  expect(prompt).not.toContain("## Rulings in force");
});
