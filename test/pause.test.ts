import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { pauseArgs } from "../src/clay/live-pause.ts";
import { clearFaults, injectFault } from "../src/clay/twin-faults.ts";
import { addResource } from "../src/clay/resources.ts";
import { pauseCommand, pauseLines, previewLines, resumeCommand } from "../src/cli/pause.ts";
import { clientDir, type Factory, loadClient, loadFactory } from "../src/core/factory.ts";
import { loadPause, pausePath, provenPause, savePause } from "../src/core/pause-record.ts";
import { type AlsoStarts, pausePlay, previewResume, resumePlay } from "../src/core/pause.ts";
import { loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";
import { addRuns, addWorkflow, editPublished, editTwin, publishedPlay, republishWith, sendStep, twinState } from "./twin-post-publish.ts";

// gw pause and gw resume (ORCHID-762), on the twin: a play is published once, and each test changes a copy of its factory.

let base: TempFactory;
let f: Factory;
let ref: PlayRef;
let wf: string;
let trigger: string;

beforeAll(async () => {
  base = tempFactory();
  const p = await publishedPlay(base.f);
  ref = p.ref;
  wf = p.workflowId;
  trigger = twinState(base.f).workflows[wf]!.triggers[0]!.id;
}, 120_000);
afterAll(() => base?.cleanup());

const copies: string[] = [];
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "gw-pause-"));
  copies.push(root);
  cpSync(base.f.root, root, { recursive: true });
  f = loadFactory(root);
});
afterAll(() => copies.forEach((x) => rmSync(x, { recursive: true, force: true })));

const status = (id: string) => Object.values(twinState(f).workflows).flatMap((w) => [...w.triggers, ...(w.publishedGraphs[w.publishedSnapshotId ?? ""]?.triggers ?? [])]).find((t) => t.id === id)?.status;
const sent = () => readFileSync(join(clientDir(f, "acme"), "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { args?: string[]; class?: string; denied?: string | null; confirmedBy?: string; exitCode?: number }).filter((l) => l.args?.join(" ").includes('"status":') && l.exitCode !== undefined);
const o = () => ({ factory: f, client: loadClient(f, "acme"), stage: "human" as const, mode: "twin" as const, play: ref });
const text = (lines: string[]) => lines.join("\n");
/** A Clay schedule this login made. `play`: the play the registry says made it. */
const DIGEST = "00000000-0000-4000-8000-0000000000aa";
const addSchedule = (prompt: string, play?: string) => {
  editTwin(f, (s) => {
    const life = (s.lifecycles ??= { seq: 0, signals: {}, schedules: {}, alerts: {}, subscribed: {} } as never);
    life.schedules[DIGEST] = { id: DIGEST, name: "Digest", prompt, scheduleConfig: {}, status: "active", permissionMode: "tier_2", hasRun: false, nextRunAt: null, lastRunAt: null, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z" };
  });
  if (play) addResource(f, loadClient(f, "acme"), { kind: "schedule", id: DIGEST, name: "Digest", createdAt: "2026-12-01T00:00:00Z", stage: "human", play });
};
const scheduleStatus = () => (twinState(f).lifecycles!.schedules[DIGEST] as { status: string }).status;
/** `gw pause` as the CLI runs it, with a person answering `answer` or nobody there. */
const cli = async (opts: { also?: string[]; answer?: string | null; json?: boolean } = {}) => {
  const out: string[] = [];
  const asked: string[] = [];
  const emitted: Record<string, unknown>[] = [];
  const io = { json: opts.json ?? false, print: (l: string) => void out.push(l), emit: (x: unknown) => void emitted.push(x as Record<string, unknown>) };
  const code = await pauseCommand(f, io, ref, { also: opts.also, ...("answer" in opts ? { ask: () => ({ question: async (q: string) => (asked.push(q), opts.answer ?? null), close: () => {} }) } : {}) });
  return { code, out: out.join("\n"), asked, emitted };
};

test("pause stops the live trigger in Clay, reads it back, and records exactly what it stopped", async () => {
  const r = await pausePlay(f, ref);
  expect(r).toMatchObject({ proven: true, problems: [], stopped: [{ id: trigger, own: true, ours: true }], already: [] });
  expect(status(trigger)).toBe("paused");
  expect(provenPause(f, ref)?.starts.map((x) => x.id)).toEqual([trigger]);
  expect(sent()).toEqual([expect.objectContaining({ class: "gated", denied: null, confirmedBy: expect.any(String) })]);
  expect(text(pauseLines(r, 80))).toContain("✓ Paused acme/lookalikes.");
});

test("pausing twice changes nothing and says so", async () => {
  await pausePlay(f, ref);
  const before = sent().length;
  const again = await pausePlay(f, ref);
  expect(again).toMatchObject({ proven: true, stopped: [], already: [{ id: trigger, ours: true }] });
  expect(sent().length).toBe(before);
  expect(text(pauseLines(again, 80))).toContain("is already paused");
  expect((await previewResume(f, ref)).starts.map((x) => x.id)).toEqual([trigger]);
});

test("every kind of live trigger is paused, one deleted in the draft but still published included", async () => {
  const types = ["webhook", "csv_upload", "scheduled", "audience_segment", "audience_signal", "action_source_scheduled", "reps_sequence", "clay_table", "ad_lead_form", "webhook_subscription"];
  editPublished(f, wf, (g) => {
    for (const t of types) g.triggers.push({ id: `trg_${t}`, nodeId: `tn_${t}`, triggerType: t, status: "live", settings: {} });
  });
  editTwin(f, (s) => {
    const w = s.workflows[wf]!;
    w.triggers = w.triggers.filter((t) => t.id !== "trg_scheduled");
  });
  const r = await pausePlay(f, ref);
  expect(r.proven).toBe(true);
  expect(r.stopped.map((x) => x.id).sort()).toEqual([trigger, ...types.map((t) => `trg_${t}`)].sort());
  for (const t of types) expect(status(`trg_${t}`)).toBe("paused");
});

test("another live workflow that calls it is never stopped unasked: named, left running, not proven, with the command", async () => {
  addWorkflow(f, "wf_nightly", "Nightly batch", { nodes: [{ id: "nd_c", name: "Call it", nodeType: "subworkflow_call", nodeConfig: { subworkflowId: wf } }, sendStep("nd_x", "Send the weekly report", { channel: "C1" })] });
  addWorkflow(f, "wf_other", "Unrelated");
  for (const json of [false, true]) {
    const r = await cli({ json });
    expect(r.code).toBe(1);
    expect([status(trigger), status("trg_wf_nightly"), status("trg_wf_other")]).toEqual(["paused", "live", "live"]);
    if (json) expect(r.emitted[0]).toMatchObject({ command: "pause", proven: false, alsoCommand: "gw pause acme/lookalikes --also wf_nightly", also: [{ id: "wf_nightly", play: null, starts: [{ id: "trg_wf_nightly" }], stops: expect.stringContaining('"Send the weekly report"') }] });
    else {
      expect(r.out).toContain("✗ acme/lookalikes is not proven stopped.");
      expect(r.out.replace(/\s+/g, " ")).toContain('"Nightly batch" (wf_nightly), which no play here made, is still live and can start it');
      expect(r.out.split("\n").at(-1)).toContain("gw pause acme/lookalikes --also wf_nightly");
    }
  }
  expect(sent().length).toBe(1); // only the play's own trigger was ever sent
  expect(provenPause(f, ref)).toBeNull();
});

test("a person is asked about each, after the play's own triggers are paused, and told what else stops", async () => {
  addWorkflow(f, "wf_a", "Batch A", { nodes: [{ id: "nd_c", name: "Call it", nodeType: "subworkflow_call", nodeConfig: { subworkflowId: wf } }, sendStep("nd_x", "Send the weekly report", { channel: "C1" })] });
  addWorkflow(f, "wf_b", "Batch\u001b[2K B", { calls: wf });
  addResource(f, loadClient(f, "acme"), { kind: "workflow", id: "wf_a", name: "Batch A", createdAt: "2026-12-01T00:00:00Z", stage: "build", play: "acme/weekly" });
  const seen: Array<[AlsoStarts, string | undefined]> = [];
  const r = await pausePlay(f, ref, { ask: async (x) => (seen.push([x, status(trigger)]), x.id === "wf_a") });
  expect(seen.map(([x, own]) => [x.id, x.play, own])).toEqual([["wf_a", "acme/weekly", "paused"], ["wf_b", null, "paused"]]);
  // A yes to one is not a yes to the other.
  expect([status("trg_wf_a"), status("trg_wf_b")]).toEqual(["paused", "live"]);
  expect(r).toMatchObject({ proven: false, alsoCommand: "gw pause acme/lookalikes --also wf_b" });
  editTwin(f, (s) => void (s.workflows.wf_a!.triggers[0]!.status = "live"));
  for (const answer of ["", "n", null]) expect((await cli({ answer })).code).toBe(1);
  expect([status("trg_wf_a"), status("trg_wf_b")]).toEqual(["live", "live"]);
  const yes = await cli({ answer: "y" });
  expect(yes).toMatchObject({ code: 0, asked: ["Pause this whole workflow too? [y/N] › ", "Pause this whole workflow too? [y/N] › "] });
  expect(yes.out.replace(/\s+/g, " ")).toMatch(/"Batch A" \(wf_a\), the play acme\/weekly, can still start this one\..*Everything else it does stops too: "Send the weekly report"/);
  expect(yes.out).not.toContain("\u001b[2K");
});

test("--also stops exactly the ones it names; one that turned up since is left running and named", async () => {
  addWorkflow(f, "wf_a", "Batch A", { calls: wf });
  const { alsoCommand } = await pausePlay(f, ref);
  expect(alsoCommand).toBe("gw pause acme/lookalikes --also wf_a");
  addWorkflow(f, "wf_b", "Batch B", { calls: wf });
  addWorkflow(f, "wf_other", "Unrelated");
  const r = await cli({ also: ["wf_a", "wf_other"] });
  expect(r.code).toBe(1);
  expect([status("trg_wf_a"), status("trg_wf_b"), status("trg_wf_other")]).toEqual(["paused", "live", "live"]);
  expect(r.out).toContain("wf_other doesn't start acme/lookalikes, so nothing was done to it.");
  expect(r.out.split("\n").at(-1)).toContain("--also wf_b");
  expect((await cli({ also: ["wf_b"] })).code).toBe(0);
  // Resume undoes both, and only those.
  const p = previewResume(f, ref);
  expect(p.starts.map((x) => x.id).sort()).toEqual([trigger, "trg_wf_a", "trg_wf_b"].sort());
  await resumePlay(f, ref, p);
  expect([status(trigger), status("trg_wf_a"), status("trg_wf_b")]).toEqual(["live", "live", "live"]);
});

test("a yes lasts one run: the next pause asks again, and clayx refuses a start nobody agreed to", async () => {
  addWorkflow(f, "wf_a", "Batch A", { calls: wf });
  expect((await pausePlay(f, ref, { also: ["wf_a"] })).proven).toBe(true);
  editTwin(f, (s) => void (s.workflows.wf_a!.triggers[0]!.status = "live"));
  const send = () => clayx(pauseArgs("trigger", "pause", "trg_wf_a"), { ...o(), livePause: { action: "pause" } }).denied;
  expect(send()).toContain("nobody agreed to stop it");
  expect(await pausePlay(f, ref)).toMatchObject({ proven: false, also: [{ id: "wf_a" }] });
  expect(status("trg_wf_a")).toBe("live");
  // What resume would do with it: nothing, since someone started it again.
  expect(previewResume(f, ref).starts.map((x) => x.id)).toEqual([trigger]);
});

test("the play's own Clay schedule is paused at once and resumed; one it didn't make is asked about first", async () => {
  addSchedule(`Run workflow ${wf} every morning`, "acme/lookalikes");
  expect(await pausePlay(f, ref)).toMatchObject({ proven: true, also: [], stopped: [{ id: trigger }, { id: DIGEST, kind: "schedule", own: true }] });
  expect(scheduleStatus()).toBe("paused");
  await resumePlay(f, ref, previewResume(f, ref));
  expect(scheduleStatus()).toBe("active");
  for (const play of [null, "acme/weekly"]) {
    addResource(f, loadClient(f, "acme"), { kind: "schedule", id: DIGEST, name: "Digest", createdAt: "2026-12-01T00:00:00Z", stage: "human", play });
    expect(await pausePlay(f, ref)).toMatchObject({ proven: false, alsoCommand: `gw pause acme/lookalikes --also ${DIGEST}`, also: [{ kind: "schedule", id: DIGEST, play }] });
    expect(scheduleStatus()).toBe("active");
  }
  expect((await pausePlay(f, ref, { also: [DIGEST] })).proven).toBe(true);
  expect(scheduleStatus()).toBe("paused");
});

test("workflows that call it are found through a function in between; an unrelated one isn't", async () => {
  addWorkflow(f, "wf_fn", "Route function", { calls: wf, fn: true });
  addWorkflow(f, "wf_outer", "Nightly batch", { calls: "workflow:wf_fn" });
  addWorkflow(f, "wf_other", "Unrelated");
  const r = await pausePlay(f, ref, { also: ["wf_outer"] });
  expect(status("trg_wf_outer")).toBe("paused");
  expect(status("trg_wf_other")).toBe("live");
  expect(r.stopped.map((x) => [x.id, x.own])).toEqual([[trigger, true], ["trg_wf_outer", false]]);
  // The function itself has no switch in Clay: a table or an agent may still call it, so this isn't proof.
  expect(r.proven).toBe(false);
  expect(r.problems.join("\n")).toContain('"Route function" is a function');
});

test("a trigger Clay won't pause means not proven, with where to stop it; the rest is stopped", async () => {
  editPublished(f, wf, (g) => g.triggers.push({ id: "trg_reps", nodeId: "tn_r", triggerType: "reps_sequence", status: "live", settings: {} }));
  injectFault(f.root, { command: "workflows triggers update", match: "trg_reps", kind: "error", exitCode: 2, code: "validation_error", message: "This trigger can't be paused", times: 5 });
  const r = await pausePlay(f, ref);
  expect(r.proven).toBe(false);
  expect(r.problems).toEqual([expect.stringMatching(/reps_sequence trigger \(trg_reps\) is still live: Clay refused to pause it .*can't be paused.*app\.clay\.com/)]);
  expect(status(trigger)).toBe("paused");
  expect(provenPause(f, ref)).toBeNull();
  const out = text(pauseLines(r, 80));
  expect(out).toContain("✗ acme/lookalikes is not proven stopped.");
  expect(out).toContain("next: gw pause acme/lookalikes");
  clearFaults(f.root);
  expect((await pausePlay(f, ref)).proven).toBe(true);
});

test("Clay's yes is not proof: a pause that reads back live is reported", async () => {
  injectFault(f.root, { command: "workflows triggers update", kind: "error", exitCode: 0, message: "ok", times: 5 });
  const r = await pausePlay(f, ref);
  expect(status(trigger)).toBe("live");
  expect(r.proven).toBe(false);
  expect(r.problems[0]).toContain("Clay accepted the pause but still shows it live");
});

test("one dropped answer is tried again", async () => {
  injectFault(f.root, { command: "workflows triggers update", kind: "error", exitCode: 5, code: "network_error", message: "connection reset" });
  expect((await pausePlay(f, ref)).proven).toBe(true);
  expect(status(trigger)).toBe("paused");
});

test("a pause Clay holds for approval is not proven, and names the request", async () => {
  injectFault(f.root, { command: "workflows triggers update", kind: "approval_required", times: 5 });
  const r = await pausePlay(f, ref);
  expect(r.proven).toBe(false);
  expect(r.problems[0]).toMatch(/Clay holds the pause for approval \(aar_\w+\)/);
});

test("a caller that can't be read is not proof that nothing calls it", async () => {
  addWorkflow(f, "wf_other", "Unreadable");
  injectFault(f.root, { command: "workflows snapshots get", match: "wf_other", kind: "error", exitCode: 1, code: "internal", message: "try later", times: 5 });
  const r = await pausePlay(f, ref);
  expect(r.proven).toBe(false);
  expect(r.problems.join("\n")).toContain(`couldn't read the live workflow "Unreadable" (wf_other), which may call it`);
  expect(status(trigger)).toBe("paused");
});

test("a workflow registered as a routine can still be started from outside, so it isn't proven", async () => {
  editTwin(f, (s) => void (s.routines[`workflow:${wf}`] = { id: `workflow:${wf}`, type: "workflow", name: "From the API", description: null }));
  const r = await pausePlay(f, ref);
  expect(r.proven).toBe(false);
  expect(r.problems[0]).toContain("registered as a Clay routine");
});

test("it says what still runs: runs under way, a sequence still sending, contacts another tool already has", async () => {
  editPublished(f, wf, (g) => g.nodes.push(sendStep("nd_send", "Add to Smartlead", { campaign_id: "77" }), { id: "nd_enroll", name: "Enroll", nodeType: "tool", tools: [{ toolType: "clay_action", actionKey: "enroll-lead-in-sequence", actionPackageId: "pkg_clay", inputMappingConfig: { campaignId: { type: "static", value: "campaign_abc" } } }] }));
  const [byTrigger, byHand] = addRuns(f, wf, [{ status: "completed" }, { status: "completed" }]);
  editTwin(f, (s) => {
    s.sequences.campaign_abc = { id: "campaign_abc", name: "Q4 outbound", status: "active" };
    Object.assign(s.runs[byTrigger!]!, { triggerId: trigger, queuedAt: 0, readyAt: 1e9 });
    Object.assign(s.runs[byHand!]!, { queuedAt: 0, readyAt: 1e9 });
  });
  const r = await pausePlay(f, ref);
  expect(r.proven).toBe(true);
  expect(twinState(f).runs[byTrigger!]!.status).toBe("paused");
  const still = r.still.map((x) => x.what).join("\n");
  expect(still).toContain('1 run of "Closed-won lookalikes" already under way');
  expect(still).toContain('"Add to Smartlead" already sent to another tool');
  // Clay pauses a linked sequence with the last trigger; it isn't reported as running, and resume says it stays paused.
  expect(still).not.toContain("Q4 outbound");
  expect(previewResume(f, ref).stays.join("\n")).toMatch(/the sequence "Q4 outbound" stays paused[\s\S]*1 paused run/);
  editTwin(f, (s) => void ((s.sequences.campaign_abc as { status: string }).status = "active"));
  const again = await pausePlay(f, ref);
  expect(again.still).toContainEqual({ what: expect.stringContaining('"Q4 outbound" is still active'), stop: expect.stringContaining("campaign_abc") });
});

test("only a person: refused in a stage before any Clay call, and clayx refuses a pause on its own", async () => {
  const calls = () => readFileSync(join(clientDir(f, "acme"), "ledger.jsonl"), "utf8").split("\n").length;
  const before = calls();
  for (const key of ["GW_STAGE", "GW_PLAY", "GW_STAGE_PROOF"]) {
    process.env[key] = "build";
    try {
      await expect(pausePlay(f, ref)).rejects.toThrow(/is a person's to decide/);
      expect(() => previewResume(f, ref)).toThrow(/is a person's to decide/);
      expect(clayx(pauseArgs("trigger", "pause", trigger), { ...o(), livePause: { action: "pause" } }).denied).toContain("can't come from inside a play stage");
    } finally {
      delete process.env[key];
    }
  }
  expect(calls()).toBe(before + 3); // the three clayx denials, recorded
  // No record names the trigger yet, so not even a person's process can send it through clayx.
  expect(clayx(pauseArgs("trigger", "pause", trigger), { ...o(), livePause: { action: "pause" } }).denied).toContain("not in this play's pause record");
  // And gw clay's own path stays shut.
  expect(clayx(pauseArgs("trigger", "pause", trigger), o()).denied).toContain("gated");
  expect(status(trigger)).toBe("live");
});

test("the allowance carries one exact status change, and a resume only what was stopped and confirmed", async () => {
  await pausePlay(f, ref);
  const go = (args: string[], action: "pause" | "resume", extra = {}) => clayx(args, { ...o(), livePause: { action }, ...extra }).denied;
  expect(go(pauseArgs("trigger", "resume", trigger), "resume")).toContain("its resume was not confirmed");
  expect(go([...pauseArgs("trigger", "resume", trigger), "--resume-paused-runs"], "resume")).toContain("exactly one status");
  expect(go(["workflows", "triggers", "update", trigger, "--input", '{"status":"paused","scheduleConfig":null}'], "pause")).toContain("exactly one status");
  expect(go(["workflows", "publish", wf], "pause")).toContain("only changes the status");
  expect(go(pauseArgs("trigger", "pause", trigger), "pause", { personConfirmed: true })).toContain("no other allowance");
  expect(status(trigger)).toBe("paused");
});

test("another workspace: nothing is changed", async () => {
  const path = join(clientDir(f, "acme"), "client.yaml");
  writeFileSync(path, readFileSync(path, "utf8").replace("ws_demo", "ws_someone_else"));
  await expect(pausePlay(loadFactory(f.root), ref)).rejects.toThrow(/workspace/);
  expect(status(trigger)).toBe("live");
});

test("a live play is paused whatever its status, and one whose publish was never recorded too", async () => {
  savePlay(f, { ...loadPlay(f, ref), stage: "document", status: "manual" });
  expect((await pausePlay(f, ref)).proven).toBe(true);
  rmSync(pausePath(f, ref));
  editTwin(f, (s) => void (s.workflows[wf]!.triggers[0]!.status = "live"));
  rmSync(join(playDir(f, ref), "published.json"));
  savePlay(f, { ...loadPlay(f, ref), stage: "publish", status: "manual" });
  expect((await pausePlay(f, ref)).stopped.map((x) => x.id)).toEqual([trigger]);
});

test("resume starts only what the pause stopped: a trigger someone had paused stays paused", async () => {
  editPublished(f, wf, (g) => g.triggers.push({ id: "trg_old", nodeId: "tn_o", triggerType: "webhook", status: "paused", settings: {} }));
  const paused = await pausePlay(f, ref);
  expect(text(pauseLines(paused, 100))).toContain("not by gw pause, so gw resume leaves it");
  const p = previewResume(f, ref);
  expect(p.starts.map((x) => x.id)).toEqual([trigger]);
  const r = await resumePlay(f, ref, p);
  expect(r).toMatchObject({ finished: true, problems: [], started: [{ id: trigger }] });
  expect([status(trigger), status("trg_old")]).toEqual(["live", "paused"]);
  expect(existsSync(pausePath(f, ref))).toBe(false);
  expect(() => previewResume(f, ref)).toThrow(/wasn't paused by gw pause/);
});

test("resume shows what changed since the pause, step by step", async () => {
  await pausePlay(f, ref);
  republishWith(f, wf, (g) => {
    g.nodes[0]!.tools = [];
    g.triggers[0]!.settings.scheduleConfig = { recurrenceType: "simple", value: { periodUnit: "hourly" } };
  });
  const p = previewResume(f, ref);
  expect(p.changes).toEqual([expect.stringMatching(/another version was published in Clay: "Find similar companies" changed \(tools\)/), expect.stringMatching(/audience_scheduled trigger changed its schedule: \(unset\) → .*hourly/)]);
  expect(text(previewLines(p, 100))).toContain("Changed since:");
});

test("a yes covers what was shown: a change after it stops the resume", async () => {
  await pausePlay(f, ref);
  const p = previewResume(f, ref);
  republishWith(f, wf, (g) => void (g.nodes[0]!.name = "Something else"));
  await expect(resumePlay(f, ref, p)).rejects.toThrow(/changed in Clay while you were deciding, so nothing was started/);
  expect(status(trigger)).toBe("paused");
});

test("a trigger that doesn't come back live is said, and stays gw resume's to start", async () => {
  await pausePlay(f, ref);
  injectFault(f.root, { command: "workflows triggers update", kind: "error", exitCode: 2, code: "validation_error", message: "no", times: 5 });
  const r = await resumePlay(f, ref, previewResume(f, ref));
  expect(r).toMatchObject({ finished: false, started: [] });
  expect(r.problems[0]).toContain("didn't read back as live");
  clearFaults(f.root);
  expect((await resumePlay(f, ref, previewResume(f, ref))).finished).toBe(true);
});

test("a caller two paused plays share waits for the last of them", async () => {
  addWorkflow(f, "wf_both", "Calls both", { calls: wf });
  const second = { ...ref, id: "second" };
  cpSync(playDir(f, ref), playDir(f, second), { recursive: true });
  await pausePlay(f, ref, { also: ["wf_both"] });
  // The second play's pause found the caller stopped already.
  const rec = loadPause(f, ref)!;
  savePause(f, second, { ...rec, play: "acme/second", starts: rec.starts.filter((x) => !x.own).map((x) => ({ ...x, ours: false })) });
  const p = previewResume(f, ref);
  expect(p.starts.map((x) => x.id)).toEqual([trigger]);
  expect(p.left[0]!.why).toContain("also starts acme/second, which is still paused");
  await resumePlay(f, ref, p);
  expect(status("trg_wf_both")).toBe("paused");
  expect(loadPause(f, second)!.starts).toEqual([expect.objectContaining({ id: "trg_wf_both", ours: true })]);
});

test("a hand-edited pause record is refused, not believed", async () => {
  await pausePlay(f, ref);
  writeFileSync(pausePath(f, ref), readFileSync(pausePath(f, ref), "utf8").replace(trigger, "trg_someone_else"));
  expect(() => previewResume(f, ref)).toThrow(/can't be trusted/);
  expect(provenPause(f, ref)).toBeNull();
});

test("gw resume starts nothing without a person's yes at a terminal", async () => {
  await pausePlay(f, ref);
  const run = async (opts: { yes: boolean; tty: boolean; answer?: string | null }) => {
    const out: string[] = [];
    const io = { json: false, print: (l: string) => void out.push(l), emit: () => {} };
    const code = await resumeCommand(f, io, ref, { yes: opts.yes, tty: opts.tty, ask: () => ({ question: async () => opts.answer ?? null, close: () => {} }) });
    return { code, out: out.join("\n") };
  };
  await expect(run({ yes: true, tty: false })).rejects.toThrow(/--yes needs a terminal/);
  expect(await run({ yes: false, tty: false })).toMatchObject({ code: 1, out: expect.stringContaining("a person says yes to this at a terminal") });
  for (const answer of ["", "n", null]) expect((await run({ yes: false, tty: true, answer })).code).toBe(1);
  expect(status(trigger)).toBe("paused");
  expect(await run({ yes: false, tty: true, answer: "y" })).toMatchObject({ code: 0, out: expect.stringContaining("✓ Resumed acme/lookalikes.") });
  expect(status(trigger)).toBe("live");
});
