import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { pauseArgs } from "../src/clay/live-pause.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { clearFaults, injectFault } from "../src/clay/twin-faults.ts";
import { addResource, loadResources, resourcesPath } from "../src/clay/resources.ts";
import { appendJsonl } from "../src/core/fsutil.ts";
import { ledgerPath } from "../src/core/ledger.ts";
import { pauseCommand, pauseLines, previewLines, resumeCommand } from "../src/cli/pause.ts";
import { advance } from "../src/core/engine.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { clientDir, type Factory, loadClient, loadFactory } from "../src/core/factory.ts";
import { loadPause, pausePath, provenPause, savePause } from "../src/core/pause-record.ts";
import { type AlsoStarts, pausePlay, previewResume, resumePlay } from "../src/core/pause.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { checkClient } from "../src/core/check.ts";
import { runPublish } from "../src/core/checks.ts";
import { listInbox } from "../src/core/inbox.ts";
import { pausedStep } from "../src/core/next.ts";
import { deadRuns } from "../src/core/resume.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { saveSuppressionList, suppressionListHash } from "../src/core/suppression.ts";
import { approveShown, type TempFactory, tempFactory } from "./helpers.ts";
import { killedCopy, tidyAfterwards } from "./publish-world.ts";
import { addRuns, addWorkflow, clonePlay, editPublished, editTwin, publishedPlay, republishWith, sendStep, signSnapshot, twinState } from "./twin-post-publish.ts";

tidyAfterwards();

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
const sent = () => readFileSync(join(clientDir(f, "acme"), "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { args?: string[]; class?: string; denied?: string | null; confirmedBy?: string; exitCode?: number }).filter((l) => l.args?.slice(0, 3).join(" ") === "workflows triggers update" && l.exitCode !== undefined);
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
  const p = await previewResume(f, ref);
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
  expect((await previewResume(f, ref)).starts.map((x) => x.id)).toEqual([trigger]);
});

test("the play's own Clay schedule is paused at once and resumed; one it didn't make is asked about first", async () => {
  addSchedule(`Run workflow ${wf} every morning`, "acme/lookalikes");
  expect(await pausePlay(f, ref)).toMatchObject({ proven: true, also: [], stopped: [{ id: trigger }, { id: DIGEST, kind: "schedule", own: true }] });
  expect(scheduleStatus()).toBe("paused");
  await resumePlay(f, ref, await previewResume(f, ref));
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

describe("a pause or a resume that didn't get through: no view says that nothing starts the play", () => {
  const refuse = (id: string) => injectFault(f.root, { command: "workflows triggers update", match: id, kind: "error", exitCode: 2, code: "validation_error", message: "no", times: 5 });
  const both = () => [status(trigger), status("trg_two")];
  const views = () => [["show", "acme/lookalikes"], ["status"], ["inbox"]].map((view) => {
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), ...view], { cwd: f.root, env: { ...process.env, HOME: f.root, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", COLUMNS: "200" } });
    return `${r.stdout}${r.stderr}`.replace(/\s+/g, " ");
  });
  const states: Record<string, () => Promise<void>> = {
    "resume started one trigger, and Clay refused the other": async () => {
      await pausePlay(f, ref);
      refuse("trg_two");
      expect(await resumePlay(f, ref, await previewResume(f, ref))).toMatchObject({ finished: false, started: [{ id: trigger }] });
      expect(both()).toEqual(["live", "paused"]);
    },
    "resume sent both, and Clay didn't show them after": async () => {
      await pausePlay(f, ref);
      const preview = await previewResume(f, ref);
      injectFault(f.root, { command: "workflows triggers list", match: "--scope live", kind: "error", exitCode: 1, code: "internal", message: "try later", skip: 2, times: 9 });
      expect(await resumePlay(f, ref, preview)).toMatchObject({ finished: false, started: [] });
      expect(both()).toEqual(["live", "live"]);
    },
    "pause stopped one trigger, and Clay refused the other": async () => {
      refuse("trg_two");
      expect((await pausePlay(f, ref)).proven).toBe(false);
      expect(both()).toEqual(["paused", "live"]);
    },
  };
  const HALF = "a pause or resume of it didn't finish, so part of it may be running: gw check acme says what runs";
  const published = (at: string) => {
    const path = join(playDir(f, ref), "published.json");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), publishedAt: at }));
  };
  beforeEach(() => editPublished(f, wf, (g) => g.triggers.push({ id: "trg_two", nodeId: "tn_2", triggerType: "webhook", status: "live", settings: {} })));

  for (const [what, make] of Object.entries(states)) test(what, async () => {
    await make();
    clearFaults(f.root);
    expect(provenPause(f, ref)).toBeNull();
    expect(pausedStep(f, loadPlay(f, ref))).toMatchObject({ action: "check", command: "gw check acme", reason: `published, and ${HALF}`, alternatives: [{ command: "gw resume acme/lookalikes" }, { command: "gw pause acme/lookalikes" }] });
    // The check it names does say what runs.
    const live = both().flatMap((x, i) => (x === "live" ? [[trigger, "trg_two"][i]!] : []));
    const item = checkClient(f, "acme").plays.find((x) => x.play === "acme/lookalikes")!.items[0]!;
    for (const id of live) expect(item.detail).toContain(id);
    // As it was before that check, and paused on the way to being published, which the inbox names.
    published(new Date(Date.now() + 60_000).toISOString());
    expect(listInbox(f)).toContainEqual(expect.objectContaining({ kind: "drift", play: "acme/lookalikes", title: `published, and ${HALF}` }));
    for (const out of views()) {
      expect(out).toContain("part of it may be running");
      expect(out).not.toMatch(/nothing starts it|still paused(:| by)/);
    }
  }, 60_000);

  test("one that did get through while another live workflow calls the play: said as that, and a resume cut short is still one that didn't finish", async () => {
    addWorkflow(f, "wf_caller", "Their caller", { calls: wf });
    const r = await pausePlay(f, ref);
    expect(r).toMatchObject({ proven: false, problems: [expect.stringContaining("is still live and can start it")] });
    expect(both()).toEqual(["paused", "paused"]);
    published(new Date(Date.now() + 60_000).toISOString());
    expect(pausedStep(f, loadPlay(f, ref))).toMatchObject({ action: "check", reason: expect.stringMatching(/^published, and still paused, but not everything that can start it is: "Their caller" \(wf_caller\).* is still live and can start it: .*gw check acme says what runs$/) });
    for (const out of views()) {
      expect(out).toMatch(/still paused, but (not everything that can start it is: "Their caller" \(wf_caller\)|something live can start it)/);
      expect(out).not.toMatch(/didn't finish|nothing starts it|part of it may be running/);
    }
    refuse("trg_two");
    expect(await resumePlay(f, ref, await previewResume(f, ref))).toMatchObject({ finished: false });
    expect(pausedStep(f, loadPlay(f, ref))).toMatchObject({ reason: `published, and ${HALF}` });
    // Its own trigger refuses the pause too: that one didn't get through.
    refuse(trigger);
    await pausePlay(f, ref);
    expect(pausedStep(f, loadPlay(f, ref))).toMatchObject({ reason: `published, and ${HALF}` });
  }, 60_000);

  test("one that did get through: every view says that it is still paused", async () => {
    expect((await pausePlay(f, ref)).proven).toBe(true);
    expect(both()).toEqual(["paused", "paused"]);
    published(new Date(Date.now() + 60_000).toISOString());
    expect(pausedStep(f, loadPlay(f, ref))).toMatchObject({ action: "resume", reason: expect.stringContaining("nothing starts it") });
    for (const out of views()) {
      expect(out).toMatch(/nothing starts it|still paused(:| by)/);
      expect(out).not.toContain("part of it may be running");
    }
  }, 60_000);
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
  expect((await previewResume(f, ref)).stays.join("\n")).toMatch(/the sequence "Q4 outbound" stays paused[\s\S]*1 paused run/);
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
      await expect(previewResume(f, ref)).rejects.toThrow(/is a person's to decide/);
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

test("gw resume never publishes: a play cut off in Publish after an earlier publish waits for a person, with or without its name", async () => {
  for (const state of ["ready", "running"] as const) {
    // Published once, and the run that would record it died: a version is live that the play knows nothing of.
    rmSync(join(playDir(f, ref), "published.json"), { force: true });
    savePlay(f, { ...loadPlay(f, ref), stage: "publish", status: state, statusMessage: "Interrupted: gw received SIGTERM; gw run resumes" });
    await pausePlay(f, ref);
    const before = { play: loadPlay(f, ref), calls: sent().length, live: twinState(f).workflows[wf]!.publishedSnapshotId };
    expect((await resumePlay(f, ref, await previewResume(f, ref))).started.map((x) => x.id)).toEqual([trigger]);
    // By name it starts the trigger it stopped, and that is all: the play stays where it was.
    expect(loadPlay(f, ref)).toEqual(before.play);
    const calls = sent().slice(before.calls).filter((c) => c.class !== "read");
    expect(calls.map((c) => c.args!.slice(0, 3))).toEqual([["workflows", "triggers", "update"]]);
    expect(twinState(f).workflows[wf]!.publishedSnapshotId).toBe(before.live);
    // Without a name it goes on with runs that died, and leaves this one.
    expect(deadRuns(f).find((x) => x.play.id === ref.id)).toMatchObject({ resume: false, why: expect.stringContaining("waits for you before it publishes") });
  }
});

test("resume starts only what the pause stopped: a trigger someone had paused stays paused", async () => {
  editPublished(f, wf, (g) => g.triggers.push({ id: "trg_old", nodeId: "tn_o", triggerType: "webhook", status: "paused", settings: {} }));
  const paused = await pausePlay(f, ref);
  expect(text(pauseLines(paused, 100))).toContain("not by gw pause, so gw resume leaves it");
  const p = await previewResume(f, ref);
  expect(p.starts.map((x) => x.id)).toEqual([trigger]);
  const r = await resumePlay(f, ref, p);
  expect(r).toMatchObject({ finished: true, problems: [], started: [{ id: trigger }] });
  expect([status(trigger), status("trg_old")]).toEqual(["live", "paused"]);
  expect(existsSync(pausePath(f, ref))).toBe(false);
  await expect(previewResume(f, ref)).rejects.toThrow(/wasn't paused by gw pause/);
});

test("resume shows what changed since the pause, step by step", async () => {
  await pausePlay(f, ref);
  republishWith(f, wf, (g) => {
    g.nodes.find((n) => n.name === "Find similar companies")!.tools = [];
    g.triggers[0]!.settings.scheduleConfig = { recurrenceType: "simple", value: { periodUnit: "hourly" } };
  });
  const p = await previewResume(f, ref);
  expect(p.changes).toEqual([expect.stringMatching(/another version was published in Clay: "Find similar companies" changed \(tools\)/), expect.stringMatching(/audience_scheduled trigger changed its schedule: \(unset\) → .*hourly/)]);
  expect(text(previewLines(p, 100))).toContain("Changed since:");
});

test("a yes covers what was shown: a change after it stops the resume", async () => {
  await pausePlay(f, ref);
  const p = await previewResume(f, ref);
  republishWith(f, wf, (g) => void (g.nodes[0]!.name = "Something else"));
  await expect(resumePlay(f, ref, p)).rejects.toThrow(/changed in Clay while you were deciding, so nothing was started/);
  expect(status(trigger)).toBe("paused");
});

test("a trigger that doesn't come back live is said, and stays gw resume's to start", async () => {
  await pausePlay(f, ref);
  injectFault(f.root, { command: "workflows triggers update", kind: "error", exitCode: 2, code: "validation_error", message: "no", times: 5 });
  const r = await resumePlay(f, ref, await previewResume(f, ref));
  expect(r).toMatchObject({ finished: false, started: [] });
  expect(r.problems[0]).toContain("didn't read back as live");
  clearFaults(f.root);
  expect((await resumePlay(f, ref, await previewResume(f, ref))).finished).toBe(true);
});

/** A second live play of the client (`acme/second`) whose workflow calls the first one's. */
const callingPlay = () => {
  const c = clonePlay(f, ref, "second");
  editPublished(f, c.workflowId, (g) => g.nodes.push({ id: "nd_calls", name: "Call it", nodeType: "subworkflow_call", nodeConfig: { subworkflowId: wf } } as never));
  return { ...c, trigger: twinState(f).workflows[c.workflowId]!.triggers[0]!.id };
};
const checked = (r: PlayRef) => checkClient(f, "acme").plays.find((x) => x.play === `acme/${r.id}`)!;
const resume = async (r: PlayRef) => resumePlay(f, r, await previewResume(f, r));

test("a play a person paused stays paused when another is resumed, in either order", async () => {
  const c = callingPlay();
  const both = () => [status(trigger), status(c.trigger)];
  const pristine = readFileSync(join(f.root, ".greenware", "twin", "state.json"), "utf8");
  // Pause the called one (stopping the caller too), then the caller: "already paused", and on record.
  expect((await pausePlay(f, ref, { also: [c.workflowId] })).proven).toBe(true);
  expect(await pausePlay(f, c.ref)).toMatchObject({ proven: true, stopped: [], already: [{ id: c.trigger, ours: false }] });
  expect(loadPause(f, c.ref)!.starts).toEqual([expect.objectContaining({ id: c.trigger, ours: false })]);
  expect((await previewResume(f, ref)).left).toEqual([expect.objectContaining({ start: expect.objectContaining({ id: c.trigger }), why: expect.stringContaining("also starts acme/second, which is still paused") })]);
  await resume(ref);
  expect(both()).toEqual(["live", "paused"]);
  // It is the caller's own pause to undo now.
  expect(loadPause(f, c.ref)!.starts).toEqual([expect.objectContaining({ id: c.trigger, own: true, ours: true })]);
  await resume(c.ref);
  expect(both()).toEqual(["live", "live"]);

  // The other way round: the caller first, then the called one. Resuming the caller would run the paused play.
  writeFileSync(join(f.root, ".greenware", "twin", "state.json"), pristine);
  expect((await pausePlay(f, c.ref)).stopped.map((x) => x.id)).toEqual([c.trigger]);
  expect((await pausePlay(f, ref)).proven).toBe(true);
  expect(await resume(c.ref)).toMatchObject({ started: [], finished: true });
  expect(both()).toEqual(["paused", "paused"]);
  expect(checked(ref).paused).toContain("paused by");
  await resume(ref);
  expect(both()).toEqual(["live", "live"]);
});

test("a caller that reaches a paused play isn't started, though that play's pause never saw it", async () => {
  await pausePlay(f, ref);
  const c = callingPlay();
  await pausePlay(f, c.ref);
  expect(loadPause(f, ref)!.starts.map((x) => x.id)).toEqual([trigger]);
  await resume(c.ref);
  expect(status(c.trigger)).toBe("paused");
});

test("gw check calls a play paused only from a read of everything that can start it", async () => {
  addWorkflow(f, "wf_a", "Batch A", { calls: wf });
  addSchedule(`Run workflow ${wf} every morning`, "acme/lookalikes");
  await pausePlay(f, ref, { also: ["wf_a"] });
  expect(checked(ref)).toMatchObject({ items: [], paused: expect.stringContaining("paused by") });
  // Someone starts the caller again: the play's own triggers are still paused, and it runs.
  editTwin(f, (s) => void (s.workflows.wf_a!.triggers[0]!.status = "live"));
  expect(checked(ref)).toMatchObject({ items: [{ key: "drift:acme/lookalikes:unpaused", title: expect.stringContaining("running again"), detail: expect.stringContaining('webhook trigger (trg_wf_a) of "Batch A"') }] });
  expect(checked(ref).paused).toBeUndefined();
  editTwin(f, (s) => void (s.workflows.wf_a!.triggers[0]!.status = "paused"));
  editTwin(f, (s) => void ((s.lifecycles!.schedules[DIGEST] as { status: string }).status = "active"));
  expect(checked(ref).items[0]!.detail).toContain('Clay schedule "Digest"');
  editTwin(f, (s) => void ((s.lifecycles!.schedules[DIGEST] as { status: string }).status = "paused"));
  // One made since the pause counts as well.
  addWorkflow(f, "wf_new", "Made since", { calls: wf });
  expect(checked(ref).items[0]).toMatchObject({ key: "drift:acme/lookalikes:unpaused", title: expect.stringContaining("still started by something else") });
  editTwin(f, (s) => void delete s.workflows.wf_new);
  // Not read is not paused.
  injectFault(f.root, { command: "schedules list", kind: "error", exitCode: 1, code: "internal", message: "try later", times: 9 });
  expect(checked(ref)).toMatchObject({ items: [], error: expect.stringContaining("whether it is still stopped couldn't be read") });
});

const saveList = (values: string[]) => saveSuppressionList(f, "acme", { name: "customers", kind: "email", values, skipped: 0, source: "c.csv" });
const holds = (r: PlayRef) => {
  saveList(["a@old.example"]);
  signSnapshot(f, r, (s) => void (s.suppressionHashes = { customers: suppressionListHash(f, "acme", "customers")! }));
};
/** gw resume with a person who says yes to everything. */
const resumeYes = async (r: PlayRef) => {
  const out: string[] = [];
  const code = await resumeCommand(f, { json: false, print: (l) => void out.push(l), emit: () => {} }, r, { yes: true, tty: true, ask: () => ({ question: async () => "y", close: () => {} }) });
  return { code, out: out.join("\n") };
};

test("resume refuses, --yes included, while an opt-out list changed since the play went live; the update command is given", async () => {
  holds(ref);
  await pausePlay(f, ref);
  saveList(["a@old.example", "b@optedout.example"]);
  const r = await resumeYes(ref);
  expect(r.code).toBe(1);
  expect(r.out).toContain("can't be resumed yet");
  expect(r.out).toContain('gw idea acme "change acme/lookalikes: use the updated customers suppression list"');
  await expect(resumePlay(f, ref, await previewResume(f, ref))).rejects.toThrow(/still holds the old one/);
  expect(status(trigger)).toBe("paused");
  saveList(["a@old.example"]);
  expect((await resumeYes(ref)).code).toBe(0);
});

test("resume asks when nobody can tell which lists a play holds: a yes at a terminal starts it, --yes alone doesn't", async () => {
  await pausePlay(f, ref);
  const path = join(playDir(f, ref), "snapshot.json");
  const good = readFileSync(path, "utf8");
  const resume = async (answer: string) => {
    const [out, asked]: [string[], string[]] = [[], []];
    const r = await resumeCommand(f, { json: false, print: (l) => void out.push(l), emit: () => {} }, ref, { yes: true, tty: true, ask: () => ({ question: async (q) => (asked.push(q), answer), close: () => {} }) });
    return { code: r, out: out.join(" ").replace(/\s+/g, " "), asked: asked.join("\n") };
  };
  const question = expect.stringContaining("Did you check those opt-out lists yourself, and start it again?");
  writeFileSync(path, good.replace("trg_twin", "trg_other"));
  expect(await resume("n")).toMatchObject({ code: 1, out: expect.stringContaining("isn't as this factory signed it"), asked: question });
  // Built before lists were recorded, and its plan names one no step holds.
  writeFileSync(path, good);
  signSnapshot(f, ref, (s) => void delete s.suppressionHashes);
  cpSync(join(import.meta.dir, "..", "fixtures", "scripted", "no-audiences", "plan", "plan.md"), join(playDir(f, ref), "plan.md"));
  saveList(["a@old.example"]);
  expect(await resume("")).toMatchObject({ code: 1, out: expect.stringContaining('the step for "customers" is gone, so people on it can be contacted'), asked: question });
  expect(status(trigger)).toBe("paused");
  expect(await resume("y")).toMatchObject({ code: 0, asked: question });
  // The same version on the same lists: said, and not asked again.
  const again = async () => (await pausePlay(f, ref), resume("n"));
  expect(await again()).toMatchObject({ code: 0, asked: "", out: expect.stringMatching(/checked before, with nothing changed since: - acme\/lookalikes \(.+, \d{4}-/) });
  // A list saved again, or another version published in Clay, asks again.
  saveList(["b@optedout.example"]);
  expect(await again()).toMatchObject({ code: 1, asked: question });
  saveList(["a@old.example"]);
  expect(await resume("n")).toMatchObject({ code: 0, asked: "" });
  republishWith(f, wf, () => {});
  expect(await again()).toMatchObject({ code: 1, asked: question });
});

test("resume checks every play that would start: a caller that holds an old list, and one that can't be read", async () => {
  const c = callingPlay();
  holds(c.ref);
  await pausePlay(f, ref, { also: [c.workflowId] });
  saveList(["b@optedout.example"]);
  expect(await resumeYes(ref)).toMatchObject({ code: 1, out: expect.stringContaining("acme/second: an opt-out list changed") });
  expect([status(trigger), status(c.trigger)]).toEqual(["paused", "paused"]);
  saveList(["a@old.example"]);
  injectFault(f.root, { command: "workflows snapshots get", match: c.workflowId, kind: "error", exitCode: 1, code: "internal", message: "try later", times: 9 });
  expect((await previewResume(f, ref)).blocked.map((x) => x.why).join()).toContain("couldn't be read");
  expect(status(trigger)).toBe("paused");
});

test("pausing always works: a pause record that can't be trusted is set aside, said, and never resumed from", async () => {
  await pausePlay(f, ref);
  writeFileSync(pausePath(f, ref), readFileSync(pausePath(f, ref), "utf8").replace('"ours": true', '"ours": false'));
  editPublished(f, wf, (g) => g.triggers.push({ id: "trg_new", nodeId: "tn_n", triggerType: "webhook", status: "live", settings: {} }));
  const r = await pausePlay(f, ref);
  expect(r).toMatchObject({ proven: true, stopped: [{ id: "trg_new" }], already: [{ id: trigger, ours: false }] });
  expect(existsSync(`${pausePath(f, ref)}.set-aside-1`)).toBe(true);
  expect(text(pauseLines(r, 400))).toContain("What that pause stopped and is still paused, gw resume leaves");
  expect((await previewResume(f, ref)).starts.map((x) => x.id)).toEqual(["trg_new"]);
});

test("published.json is never enough to stop a workflow: refused, with a safe way for a person", async () => {
  addWorkflow(f, "wf_victim", "Somebody else's\u001b[2K batch");
  const pub = join(playDir(f, ref), "published.json");
  const good = readFileSync(pub, "utf8");
  const snapshot = join(playDir(f, ref), "snapshot.json");
  const snap = readFileSync(snapshot, "utf8");
  writeFileSync(pub, good.replaceAll(wf, "wf_victim"));
  await expect(pausePlay(f, ref)).rejects.toThrow(/published.json names wf_victim, but the signed snapshot names/);
  expect(checked(ref).error).toContain("names wf_victim");
  for (const damage of [() => rmSync(snapshot), () => writeFileSync(snapshot, snap.replace("trg_twin", "trg_other"))]) {
    damage();
    const said = await pausePlay(f, ref).catch((e: Error) => e.message);
    expect(said).toContain('It names "Somebody else\'s batch" (wf_victim). Nothing was changed');
    expect(said).toContain("gw pause acme/lookalikes --workflow wf_victim");
  }
  await expect(pausePlay(f, ref, { workflow: wf })).rejects.toThrow(/published wf_victim, not/);
  expect([status("trg_wf_victim"), status(trigger)]).toEqual(["live", "live"]);
  // Another play's workflow is never this play's, whatever a person types.
  addResource(f, loadClient(f, "acme"), { kind: "workflow", id: "wf_victim", name: "Batch", createdAt: "2026-12-01T00:00:00Z", stage: "build", play: "acme/weekly" });
  await expect(pausePlay(f, ref, { workflow: "wf_victim" })).rejects.toThrow(/is the play acme\/weekly's/);
  // A play an older version published: its own workflow, named by the person, is paused.
  writeFileSync(pub, good);
  rmSync(snapshot);
  await expect(pausePlay(f, ref)).rejects.toThrow(`--workflow ${wf}`);
  expect((await pausePlay(f, ref, { workflow: wf })).stopped.map((x) => x.id)).toEqual([trigger]);
});

test("resume shows what a schedule is told and when, when either changed, and a yes covers only that", async () => {
  const PROMPT = `Run workflow ${wf} every morning. ${"Be careful. ".repeat(40)}`;
  addSchedule(`${PROMPT}Send to the pilot accounts.`, "acme/lookalikes");
  await pausePlay(f, ref);
  expect((await previewResume(f, ref)).changes).toEqual([]);
  const change = (x: Record<string, unknown>) => editTwin(f, (s) => void Object.assign(s.lifecycles!.schedules[DIGEST] as object, x));
  change({ prompt: `${PROMPT}Send to every account.\u001b[2K`, scheduleConfig: { recurrenceType: "simple", value: { periodUnit: "hourly" } }, permissionMode: "tier_3" });
  const p = await previewResume(f, ref);
  const shown = text(previewLines(p, 1000));
  expect(shown).toMatch(/is told something else: .*pilot accounts.* → .*every account/);
  expect(shown).toMatch(/runs at other times: .*hourly/);
  expect(shown).toContain("tier_2 → tier_3");
  expect(shown).not.toContain("\u001b[2K");
  change({ prompt: `${PROMPT}Send to everybody.` });
  await expect(resumePlay(f, ref, p)).rejects.toThrow(/changed in Clay while you were deciding/);
  expect(scheduleStatus()).toBe("paused");
});

test("a function play's callers are stopped on a yes, and what is said of them is what was read back", async () => {
  const fn = "wf_fn";
  addWorkflow(f, fn, "Route function", { fn: true });
  addWorkflow(f, "wf_a", "Batch A", { calls: fn });
  addWorkflow(f, "wf_b", "Batch B", { calls: fn });
  savePlay(f, { ...loadPlay(f, ref), deliverable: "function" });
  writeFileSync(join(playDir(f, ref), "published.json"), JSON.stringify({ deliverable: "function", functionId: fn, sourceWorkflowId: wf, publishedSnapshotId: `snap_${fn}`, publishedAt: new Date().toISOString() }));
  await expect(pausePlay(f, ref)).rejects.toThrow(/it has no publish receipt/);
  const dir = join(f.root, ".greenware", "function-publish", "acme");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "lookalikes.json"), JSON.stringify({ receipt: { workflow: { id: fn, name: "Route function" } } }));
  const one = await pausePlay(f, ref, { also: ["wf_a"] });
  expect([status("trg_wf_a"), status("trg_wf_b")]).toEqual(["paused", "live"]);
  expect(one.problems.join("\n")).toContain("1 live workflow that calls it can still start it.");
  const two = await pausePlay(f, ref, { also: ["wf_b"] });
  expect([status("trg_wf_a"), status("trg_wf_b")]).toEqual(["paused", "paused"]);
  expect(two.problems).toEqual([expect.stringContaining("Every live workflow that calls it is paused. Unpublish it in Clay to stop the rest")]);
  expect(two.proven).toBe(false); // a table or an agent may still call it
  // The way past the function guard is this one: nothing else of a function play got wider.
  expect(clayx(["workflows", "publish", "wf_a"], { ...o(), stage: "build" }).denied).not.toBeNull();
  expect(clayx(pauseArgs("trigger", "pause", "trg_wf_other"), { ...o(), livePause: { action: "pause" } }).denied).toContain("not in this play's pause record");
  await resume(ref);
  expect([status("trg_wf_a"), status("trg_wf_b")]).toEqual(["live", "live"]);
});

test("a workflow Clay won't say is live is unknown, never not live", async () => {
  addWorkflow(f, "wf_a", "Batch A", { calls: wf });
  const unknown = (id: string, how: "list" | "everywhere" | undefined) => editTwin(f, (s) => void ((s.workflows[id] as { publicationUnknown?: string }).publicationUnknown = how));
  // Left out of the list only: asked for by itself, and found to call it.
  unknown("wf_a", "list");
  expect((await pausePlay(f, ref)).also.map((x) => x.id)).toEqual(["wf_a"]);
  unknown("wf_a", "everywhere");
  const r = await pausePlay(f, ref);
  expect(r.proven).toBe(false);
  expect(r.problems.join("\n")).toContain(`Clay doesn't say whether "Batch A" (wf_a) is live, and it may call this one`);
  expect(checked(ref).error).toContain("Clay doesn't say whether");
  // The play's own: not "off: unpublished".
  unknown("wf_a", undefined);
  rmSync(pausePath(f, ref));
  unknown(wf, "everywhere");
  expect(checked(ref)).toMatchObject({ items: [], error: expect.stringContaining("doesn't say whether") });
});

test("a live trigger pinned to an older version that calls the play counts as a caller", async () => {
  addWorkflow(f, "wf_a", "Batch A", { calls: wf });
  republishWith(f, "wf_a", (g) => void (g.nodes = []));
  expect((await pausePlay(f, ref)).proven).toBe(true);
  editTwin(f, (s) => void ((s.workflows.wf_a!.publishedGraphs[s.workflows.wf_a!.publishedSnapshotId!]!.triggers[0] as { pinnedSnapshotId?: string }).pinnedSnapshotId = "snap_wf_a"));
  expect((await pausePlay(f, ref)).also.map((x) => x.id)).toEqual(["wf_a"]);
});

test("a paused schedule may still have a task running, and that is said", async () => {
  addSchedule(`Run workflow ${wf} every morning`, "acme/lookalikes");
  editTwin(f, (s) => void ((s.lifecycles!.schedules[DIGEST] as { currentTask?: unknown }).currentTask = { id: "task_1", status: "running" }));
  const r = await pausePlay(f, ref);
  expect(r.still).toContainEqual({ what: expect.stringContaining('the Clay schedule "Digest" has a task under way'), stop: expect.stringContaining("stop it there") });
});

test("a resume that couldn't be read back never starts again what a person paused since", async () => {
  await pausePlay(f, ref);
  const p = await previewResume(f, ref);
  const reads = 2; // the resume's own look at the triggers, before it sends anything
  injectFault(f.root, { command: "workflows triggers list", match: "--scope live", kind: "error", exitCode: 1, code: "internal", message: "try later", skip: reads, times: 9 });
  const r = await resumePlay(f, ref, p);
  expect(r).toMatchObject({ finished: false, started: [] });
  expect(r.problems.join("\n")).toContain("couldn't be read back, so gw resume won't start it again");
  expect(status(trigger)).toBe("live");
  clearFaults(f.root);
  editTwin(f, (s) => { for (const t of [...s.workflows[wf]!.triggers, ...s.workflows[wf]!.publishedGraphs[s.workflows[wf]!.publishedSnapshotId!]!.triggers]) t.status = "paused"; });
  expect((await previewResume(f, ref)).left).toEqual([expect.objectContaining({ why: expect.stringContaining("someone may have paused it since") })]);
  await resume(ref);
  expect(status(trigger)).toBe("paused");
  // Started in Clay and stopped by gw pause again, it is that pause's to resume.
  editTwin(f, (s) => void (s.workflows[wf]!.triggers[0]!.status = "live"));
  await pausePlay(f, ref);
  await resume(ref);
  expect(status(trigger)).toBe("live");
});

describe("gw resume was killed around the start it sends", () => {
  const second = () => editPublished(f, wf, (g) => g.triggers.push({ id: "trg_two", nodeId: "tn_2", triggerType: "webhook", status: "live", settings: {} }));
  /** The factory as a kill leaves it, right before Clay got the start of this trigger or right after. */
  const killed = async (id: string, when: "before" | "after") => {
    second();
    await pausePlay(f, ref);
    const p = await previewResume(f, ref);
    const exec = ClayTwin.prototype.exec;
    let left: Factory | undefined;
    ClayTwin.prototype.exec = function (args, cwd, scenario) {
      const it = args.join(" ").startsWith(`workflows triggers update ${id}`);
      if (it && when === "before") left = killedCopy(f.root);
      const r = exec.call(this, args, cwd, scenario);
      if (it && when === "after") left = killedCopy(f.root);
      return r;
    };
    try {
      await resumePlay(f, ref, p);
    } finally {
      ClayTwin.prototype.exec = exec;
    }
    f = left!;
  };
  const ask = async (opts: { yes?: boolean; answer?: string }) => {
    const out: string[] = [];
    const asked: string[] = [];
    await resumeCommand(f, { json: false, print: (l) => void out.push(l), emit: () => {} }, ref, { yes: opts.yes ?? false, tty: true, ask: () => ({ question: async (q: string) => (asked.push(q), opts.answer ?? null), close: () => {} }) });
    return { out: out.join(" ").replace(/\s+/g, " "), asked };
  };
  const paused = () => editPublished(f, wf, (g) => { for (const t of g.triggers) t.status = "paused"; });

  test("before Clay got it: nothing says it was started, the record stays, and a person's yes starts it", async () => {
    await killed("trg_two", "before");
    expect([status(trigger), status("trg_two")]).toEqual(["live", "paused"]);
    for (const no of [{ answer: "n" }, { yes: true, answer: "n" }]) {
      const { out, asked } = await ask(no);
      expect(out).toContain("trg_two): an earlier gw resume has no answer from Clay for it, and Clay shows it paused: it may never have been started, or someone may have paused it since");
      expect(out).not.toContain("gw resume started it");
      expect(asked).toHaveLength(1);
      expect(loadPause(f, ref)?.starts.find((x) => x.id === "trg_two")).toMatchObject({ ours: true, sent: true });
    }
    // Paused again meanwhile: it is still gw resume's to start.
    expect((await pausePlay(f, ref)).already).toEqual([expect.objectContaining({ id: "trg_two", ours: true })]);
    await ask({ answer: "y" });
    expect([status(trigger), status("trg_two")]).toEqual(["live", "live"]);
    expect(existsSync(pausePath(f, ref))).toBe(false);
  });

  test("after Clay did it: live is proof, and one a person paused since is asked about, never started unasked", async () => {
    await killed("trg_two", "after");
    const live = await previewResume(f, ref);
    expect(live).toMatchObject({ starts: [], unsure: [] });
    paused();
    expect(await previewResume(f, ref)).toMatchObject({ starts: [{ id: "trg_two" }], unsure: [{ start: { id: "trg_two" } }] });
    await ask({ yes: true, answer: "n" });
    expect(status("trg_two")).toBe("paused");
    expect(loadPause(f, ref)).not.toBeNull();
  });

  test("a yes given before the kill was known doesn't cover it", async () => {
    second();
    await pausePlay(f, ref);
    const before = await previewResume(f, ref);
    savePause(f, ref, { ...loadPause(f, ref)!, starts: loadPause(f, ref)!.starts.map((x) => ({ ...x, sent: true })) });
    await expect(resumePlay(f, ref, before)).rejects.toThrow("changed in Clay while you were deciding");
  });
});

test("names from Clay can't act on a terminal, in what is printed and in a command to paste", async () => {
  const bad = "Batch\u001b]0;x\u0007\u202e A";
  addWorkflow(f, "wf_a", bad, { nodes: [{ id: "nd_c", name: "Call it", nodeType: "subworkflow_call", nodeConfig: { subworkflowId: wf } }, sendStep("nd_x", bad, { channel: "C1" })] });
  addSchedule(`Run workflow ${wf}`);
  editTwin(f, (s) => {
    (s.lifecycles!.schedules[DIGEST] as { name: string }).name = bad;
    s.workflows[wf]!.name = bad;
  });
  const said = [(await cli()).out, (await cli({ answer: "y" })).out];
  republishWith(f, wf, (g) => void (g.nodes[0]!.name = bad));
  said.push(text(previewLines(await previewResume(f, ref), 200)));
  await resume(ref);
  addRuns(f, wf, [{ status: "failed" }]);
  checkClient(f, "acme");
  said.push(...listInbox(f).flatMap((x) => [x.title, x.detail ?? "", x.next ?? ""]));
  // Colours are gw's own; everything else a terminal acts on is gone.
  for (const x of said) expect(x.replace(/\u001b\[[0-9;]*m/g, "")).not.toMatch(/[\u001b\u0007\u202e]/);
  expect(said.join("\n")).toContain("Batch A");
});

test("a hand-edited pause record is refused, not believed", async () => {
  await pausePlay(f, ref);
  writeFileSync(pausePath(f, ref), readFileSync(pausePath(f, ref), "utf8").replace(trigger, "trg_someone_else"));
  await expect(previewResume(f, ref)).rejects.toThrow(/can't be trusted/);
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
  expect(await run({ yes: false, tty: true, answer: "y" })).toMatchObject({ code: 0, out: expect.stringContaining("✓ Resumed acme/lookalikes, so it is sending again.") });
  expect(status(trigger)).toBe("live");
});

test("after a reboot, gw resume goes on with the interrupted Build and leaves the paused live play paused", async () => {
  await pausePlay(f, ref);
  const cut = createPlay(f, "acme", "lookalikes off last 45 days of closed-won", { id: "cut-off" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(f, cut, { runner });
  acceptAllDefaults(f, cut);
  await advance(f, cut, { runner });
  approveShown(f, cut);
  // The machine went down during Build: the play says it runs, and no process has it.
  savePlay(f, { ...loadPlay(f, cut), stage: "build", status: "running" });
  const before = sent().length;

  const env: Record<string, string | undefined> = { ...process.env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_SCENARIO: "lookalikes", GW_NO_UPDATE_CHECK: "1" };
  for (const k of ["GW_STAGE", "GW_PLAY", "GW_STAGE_PROOF"]) delete env[k];
  const p = Bun.spawn([process.execPath, join(import.meta.dir, "..", "src", "cli", "main.ts"), "resume"], { env, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  expect([code, err.includes("gw:")]).toEqual([0, false]);
  expect(out).toContain("resuming acme/cut-off (Build): its run died");
  expect(out.match(/^resuming /gm)).toHaveLength(1);
  expect(loadPlay(f, cut)).toMatchObject({ stage: "gate_b", status: "gate" });
  // Nothing asked Clay to start the live play again: only its name with gw resume does.
  expect(status(trigger)).toBe("paused");
  expect(sent()).toHaveLength(before);
  expect(provenPause(f, ref)?.starts.map((x) => x.id)).toEqual([trigger]);
}, 60_000);

test("a saved answer that the schedule isn't the play's counts before anything is paused, also when the registry hasn't followed it (ORCHID-787)", async () => {
  const c1 = { ts: "2026-12-01T00:00:01Z", play: "acme/lookalikes", stage: "human", mode: "twin", args: ["schedules", "create", "--input", '{"name":"Digest"}'], class: "gated", exitCode: 81, callId: "c1", unanswered: true };
  for (const use of [undefined, "11111111-0000-4000-8000-0000000000aa"]) {
    addSchedule(`Start ${wf}`);
    writeFileSync(resourcesPath(f, "acme"), JSON.stringify({ resources: [...loadResources(f, loadClient(f, "acme")).filter((r) => r.kind !== "schedule"), { kind: "schedule", id: DIGEST, name: "Digest", createdAt: "2026-12-01T00:00:01Z", stage: "human", play: "acme/lookalikes", fromCall: "c1", takenAt: "2026-12-01T00:00:02Z" }] }));
    appendJsonl(ledgerPath(f, "acme"), { ...c1, callId: use ? "c2" : "c1" });
    if (use) writeFileSync(resourcesPath(f, "acme"), readFileSync(resourcesPath(f, "acme"), "utf8").replace('"c1"', '"c2"'));
    appendJsonl(ledgerPath(f, "acme"), { phase: "resolved", callId: use ? "c2" : "c1", ts: new Date().toISOString(), outcome: use ? "happened" : "did-not-happen", by: "pat", ...(use ? { use } : {}) });
    const r = await pausePlay(f, ref);
    // It names the play's workflow, so a person is asked, as about any schedule that isn't the play's own.
    expect(r).toMatchObject({ proven: false, also: [{ kind: "schedule", id: DIGEST, play: null }] });
    expect(scheduleStatus()).toBe("active");
    expect(loadResources(f, loadClient(f, "acme")).some((x) => x.id === DIGEST)).toBe(false);
  }
});

test("Publish stops before Clay is changed when a saved answer comes too late: the play already changed something with it (ORCHID-787)", () => {
  const signal = { kind: "signal" as const, id: "sig_theirs", name: "Funding", createdAt: "2026-12-01T00:00:01Z", stage: "human", play: "acme/lookalikes", fromCall: "c1", takenAt: "2026-12-01T00:00:02Z" };
  addResource(f, loadClient(f, "acme"), signal);
  const line = { play: "acme/lookalikes", stage: "human", mode: "twin", class: "gated" };
  appendJsonl(ledgerPath(f, "acme"), { ...line, ts: "2026-12-01T00:00:01Z", args: ["signals", "create", "--name", "Funding"], exitCode: 81, callId: "c1", unanswered: true });
  appendJsonl(ledgerPath(f, "acme"), { ...line, ts: "2026-12-01T00:00:05Z", args: ["signals", "update", "sig_theirs"], exitCode: 0, callId: "c2" });
  appendJsonl(ledgerPath(f, "acme"), { phase: "resolved", callId: "c1", ts: new Date().toISOString(), outcome: "did-not-happen", by: "pat" });
  const before = readFileSync(ledgerPath(f, "acme"), "utf8");
  expect(runPublish(f, loadPlay(f, ref))).toMatchObject({ ok: false, error: expect.stringMatching(/that call c1 made nothing, but Greenware had taken the signal sig_theirs for it, and acme\/lookalikes has changed something in Clay with it since\..*stop it \(gw stop acme\/lookalikes\) and give the idea to a new one/) });
  expect(readFileSync(ledgerPath(f, "acme"), "utf8")).toBe(before);
});
