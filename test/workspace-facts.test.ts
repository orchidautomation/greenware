import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { workspaceFactsCheck } from "../src/cli/doctor.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { advance } from "../src/core/engine.ts";
import { clientDir } from "../src/core/factory.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { clientReadiness } from "../src/core/readiness.ts";
import { audiencesUnavailable, planDescribesData } from "../src/core/validate.ts";
import { ensureWorkspaceFacts, readWorkspaceFacts, refreshWorkspace, workspaceFileProblem, workspaceRules } from "../src/core/workspace.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory, wsFacts } from "./helpers.ts";

let t: TempFactory;
afterEach(() => {
  t?.cleanup();
  delete process.env.GW_SCENARIO;
});

const wsPath = () => join(clientDir(t.f, "acme"), "workspace.json");
/** The real factory's file: a free-text note, no audiencesAvailable. */
const handWritten = () => writeFileSync(wsPath(), JSON.stringify({ audiences: {}, fields: {}, note: "Audiences not readable on this Clay plan (plan_upgrade_required)." }));

test("refresh writes capability fields: Find leads unknown (null), workflows can't write table rows, plan tier unknown", async () => {
  t = tempFactory();
  const w = await refreshWorkspace(t.f, "acme");
  expect(w).toMatchObject({ findLeadsEnabled: null, workflowsCanWriteTableRows: false, planTier: null });
  expect(workspaceFileProblem(wsPath())).toBeNull();
});

test("a hand-written workspace.json (unknown key, missing fields) is a problem; a gw-written one is not", async () => {
  t = tempFactory();
  handWritten();
  expect(workspaceFileProblem(wsPath())).toContain("doesn't match what gw writes");
  expect(readWorkspaceFacts(wsPath())).toBeNull();
  writeFileSync(wsPath(), JSON.stringify(wsFacts({ extra: 1 })));
  expect(workspaceFileProblem(wsPath())).toContain("extra");
  writeFileSync(wsPath(), JSON.stringify(wsFacts()));
  expect(workspaceFileProblem(wsPath())).toBeNull();
});

test("doctor reports a hand-written workspace.json and doctor's fix (a refresh) clears it", async () => {
  t = tempFactory();
  handWritten();
  expect(workspaceFactsCheck(t.f, "acme")).toMatchObject({ ok: false, fix: expect.stringContaining("gw doctor --fix") });
  await refreshWorkspace(t.f, "acme");
  expect(workspaceFactsCheck(t.f, "acme")).toBeNull();
});

test("client status shows a hand-written workspace.json as pending with the refresh command", () => {
  t = tempFactory();
  handWritten();
  const item = clientReadiness(t.f, "acme").items.find((i) => i.key === "workspace")!;
  expect(item.state).toBe("pending");
  expect(item.detail).toContain("can't be used");
  expect(item.next).toBe("gw client refresh acme"); // not research: the facts file is the fix, whatever else is open
});

test("the factory case: a play with a hand-written workspace.json is re-collected from Clay before Plan, and the rules reach the stage context", async () => {
  t = tempFactory();
  process.env.GW_SCENARIO = "no-audiences";
  handWritten();
  const runner = new ScriptedRunner("no-audiences");
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "facts-01" });
  await advance(t.f, ref, { runner }); // decompose: the context is prepared here, after the re-collect
  expect(workspaceFileProblem(wsPath())).toBeNull();
  expect(readWorkspaceFacts(wsPath())?.audiencesAvailable).toBe(false);
  acceptAllDefaults(t.f, ref);
  const dir = playDir(t.f, loadPlay(t.f, ref));
  const rules = readFileSync(join(dir, ".greenware", "context", "client", "workspace-rules.md"), "utf8");
  expect(rules).toContain("This plan has no Audiences");
  expect(rules).toContain("Clay workflows can't write table rows");
});

test("when Clay can't be reached the stage stops with one plain sentence naming gw client refresh", async () => {
  t = tempFactory();
  handWritten();
  t.f.config.clay = "live";
  process.env.GW_CLAY_BIN = "/nonexistent/clay";
  try {
    await expect(ensureWorkspaceFacts(t.f, "acme")).rejects.toThrow(/workspace\.json can't be used.*gw client refresh acme/s);
  } finally {
    delete process.env.GW_CLAY_BIN;
  }
});

test("facts of another workspace, or of none it names, never reach a stage: they are collected again, or the stage stops", async () => {
  t = tempFactory();
  for (const workspaceId of ["ws_before", null]) {
    writeFileSync(wsPath(), JSON.stringify(wsFacts({ workspaceId, recordCounts: { companies: 987654 }, audiences: { companies: [{ id: "audseg_old", name: "Of the old workspace", description: null }] } })));
    await ensureWorkspaceFacts(t.f, "acme");
    const now = readFileSync(wsPath(), "utf8");
    expect([readWorkspaceFacts(wsPath())!.workspaceId, now.includes("987654"), now.includes("audseg_old")]).toEqual(["ws_demo", false, false]);
  }
  // The client's own are left as they are.
  const own = readFileSync(wsPath(), "utf8");
  await ensureWorkspaceFacts(t.f, "acme");
  expect(readFileSync(wsPath(), "utf8")).toBe(own);
  writeFileSync(wsPath(), JSON.stringify(wsFacts({ workspaceId: "ws_before" })));
  t.f.config.clay = "live";
  process.env.GW_CLAY_BIN = "/nonexistent/clay";
  try {
    await expect(ensureWorkspaceFacts(t.f, "acme")).rejects.toThrow(/read from another Clay workspace.*gw client refresh acme/s);
  } finally {
    delete process.env.GW_CLAY_BIN;
  }
});

test("rules and validator agree: one facts file drives both the 'no Audiences' rule and planDescribesData", async () => {
  t = tempFactory();
  const dir = join(t.f.root, "play");
  const client = join(dir, ".greenware", "context", "client");
  mkdirSync(client, { recursive: true });
  for (const available of [false, true]) {
    writeFileSync(join(client, "workspace.json"), JSON.stringify(wsFacts({ audiencesAvailable: available, audiences: available ? { companies: [{ id: "audseg_x", name: "X", description: null }] } : {} })));
    const facts = readWorkspaceFacts(join(client, "workspace.json"));
    const ruleSaysNoAudiences = workspaceRules(facts).some((r) => r.startsWith("This plan has no Audiences"));
    expect(ruleSaysNoAudiences).toBe(!available);
    expect(audiencesUnavailable(dir)).toBe(ruleSaysNoAudiences);
    expect(planDescribesData(dir)).toBe(ruleSaysNoAudiences);
  }
});

test("unknown capabilities say unknown, never a guess", () => {
  const rules = workspaceRules(readWorkspaceFacts(writeTmp(wsFacts())));
  expect(rules.join("\n")).toContain("Whether Find leads is enabled is unknown");
  expect(workspaceRules(readWorkspaceFacts(writeTmp(wsFacts({ findLeadsEnabled: false })))).join("\n")).toContain("Find leads is not enabled");
  expect(workspaceRules(null)[0]).toContain("haven't been collected");
});

function writeTmp(body: object): string {
  const dir = join(process.env.TMPDIR ?? "/tmp", `wsfacts-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  const p = join(dir, "workspace.json");
  writeFileSync(p, JSON.stringify(body));
  expect(existsSync(p)).toBe(true);
  return p;
}

test("prepareStageContext writes workspace-rules.md from the client's facts", async () => {
  t = tempFactory();
  await refreshWorkspace(t.f, "acme");
  const play = loadPlay(t.f, createPlay(t.f, "acme", "lookalikes off closed-won"));
  const dirs = prepareStageContext(t.f, play);
  expect(readFileSync(join(dirs.client, "workspace-rules.md"), "utf8")).toContain("Clay workflows can't write table rows");
});

test("a missing workspace.json is collected before the stage when Clay answers (twin)", async () => {
  t = tempFactory();
  expect(existsSync(wsPath())).toBe(false);
  await ensureWorkspaceFacts(t.f, "acme");
  expect(workspaceFileProblem(wsPath())).toBeNull();
  expect(readWorkspaceFacts(wsPath())).not.toBeNull();
});

test("a missing workspace.json with Clay unreachable lets the stage run with the facts unknown, and the rules name gw client refresh", async () => {
  t = tempFactory();
  t.f.config.clay = "live";
  process.env.GW_CLAY_BIN = "/nonexistent/clay";
  try {
    await ensureWorkspaceFacts(t.f, "acme");
    expect(existsSync(wsPath())).toBe(false);
    const dirs = prepareStageContext(t.f, loadPlay(t.f, createPlay(t.f, "acme", "lookalikes off closed-won")));
    expect(readFileSync(join(dirs.client, "workspace-rules.md"), "utf8")).toContain("gw client refresh acme");
  } finally {
    delete process.env.GW_CLAY_BIN;
  }
});

test("when workspace.json is the only gap, the next step is gw client refresh, not research", () => {
  t = tempFactory();
  writeFileSync(join(clientDir(t.f, "acme"), "CLAUDE.md"), "# Acme\n\nA real, researched client context.\n");
  const item = clientReadiness(t.f, "acme").items.find((i) => i.key === "workspace")!;
  expect(item.state).toBe("missing");
  expect(item.next).toBe("gw client refresh acme");
});
