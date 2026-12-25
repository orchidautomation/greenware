import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DESTRUCTIVE_ACTIONS, isPersonAction } from "../src/clay/actions.ts";
import commands from "../src/clay/commands.json";
import { classify } from "../src/clay/classes.ts";
import { clayx } from "../src/clay/clayx.ts";
import { addResource } from "../src/clay/resources.ts";
import { injectFault } from "../src/clay/twin-faults.ts";
import { previewLines, resumeCommand } from "../src/cli/pause.ts";
import { runPersonAction } from "../src/core/actions.ts";
import { checkClient } from "../src/core/check.ts";
import { type Factory, loadClient, loadFactory } from "../src/core/factory.ts";
import { STARTS } from "../src/core/live-lists.ts";
import { pausePlay, previewResume } from "../src/core/pause.ts";
import { loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { runPublish } from "../src/core/checks.ts";
import { saveSuppressionList, suppressionListHash } from "../src/core/suppression.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";
import { addWorkflow, clonePlay, editPublished, editTwin, publishedPlay, signSnapshot, twinState, unpublish } from "./twin-post-publish.ts";

// Every way gw can make a live play, or a schedule that runs one, start: none does while the play holds an old opt-out
// list (ORCHID-762). The PR's table names these tests.

let base: TempFactory;
let f: Factory;
let ref: PlayRef;
let wf: string;
let trigger: string;
/** A second live play, `acme/second`. */
let d: { ref: PlayRef; workflowId: string };

beforeAll(async () => {
  base = tempFactory();
  const p = await publishedPlay(base.f);
  ref = p.ref;
  wf = p.workflowId;
  trigger = twinState(base.f).workflows[wf]!.triggers[0]!.id;
}, 120_000);
const copies: string[] = [];
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "gw-lists-"));
  copies.push(root);
  cpSync(base.f.root, root, { recursive: true });
  f = loadFactory(root);
  d = clonePlay(f, ref, "second");
});
afterAll(() => {
  base?.cleanup();
  copies.forEach((x) => rmSync(x, { recursive: true, force: true }));
});

const save = (...values: string[]) => saveSuppressionList(f, "acme", { name: "customers", kind: "email", values, skipped: 0, source: "c.csv" });
/** The play was built with the list as it is saved now. */
const builtWithIt = (of: PlayRef) => signSnapshot(f, of, (s) => void (s.suppressionHashes = { customers: suppressionListHash(f, "acme", "customers")! }));
const old = (of: PlayRef) => {
  save("a@old.example");
  builtWithIt(of);
  save("b@optedout.example");
};
const ID = "00000000-0000-4000-8000-0000000000aa";
const setSchedule = (x: Record<string, unknown>) => editTwin(f, (s) => {
  const life = (s.lifecycles ??= { seq: 0, signals: {}, schedules: {}, alerts: {}, subscribed: {} } as never);
  life.schedules[ID] = { id: ID, name: "Monday run", prompt: "", scheduleConfig: {}, status: "active", permissionMode: "tier_2", hasRun: false, nextRunAt: null, lastRunAt: null, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", ...(life.schedules[ID] as object | undefined), ...x };
});
const listed = (play: string | null) => addResource(f, loadClient(f, "acme"), { kind: "schedule", id: ID, name: "Monday run", createdAt: "2026-12-01T00:00:00Z", stage: "human", play });
const scheduleStatus = () => (twinState(f).lifecycles!.schedules[ID] as { status: string }).status;
const triggerStatus = (id = trigger) => Object.values(twinState(f).workflows).flatMap((w) => w.triggers).find((t) => t.id === id)!.status;
/** gw resume --yes at a terminal, and what the person answers when it asks all the same. */
const resume = async (r: PlayRef, answer = "n") => {
  const out: string[] = [];
  const asked: string[] = [];
  const code = await resumeCommand(f, { json: false, print: (l) => void out.push(l), emit: () => {} }, r, { yes: true, tty: true, ask: () => ({ question: async (q: string) => (asked.push(q), answer), close: () => {} }) });
  return { code, out: out.join("\n").replace(/\s+/g, " "), asked };
};
const act = (...args: string[]) => runPersonAction(f, ref, args, true);

test("resume checks every play a schedule's instructions name now, by id, by name or by its play", async () => {
  editTwin(f, (s) => void (s.workflows[d.workflowId]!.name = "Partner outreach"));
  save("a@old.example");
  builtWithIt(d.ref);
  setSchedule({ prompt: `Run ${wf}, then ${d.workflowId}.` });
  await pausePlay(f, ref, { also: [ID] });
  save("b@optedout.example");
  for (const prompt of [`Run ${wf}, then ${d.workflowId}.`, `Run ${wf}, then the partner outreach workflow.`, `Run ${wf}, then acme/second.`]) {
    setSchedule({ prompt });
    expect(await resume(ref)).toMatchObject({ code: 1, out: expect.stringContaining("acme/second: an opt-out list changed since it went live") });
    expect([scheduleStatus(), triggerStatus()]).toEqual(["paused", "paused"]);
  }
  // A longer id that starts the same is another workflow, and D's list saved as it was is current again.
  save("a@old.example");
  expect((await resume(ref)).code).toBe(0);
  expect(scheduleStatus()).toBe("active");
});

test("what a schedule runs that no play here made is said, and asked about though --yes was given", async () => {
  setSchedule({ prompt: `Run ${wf}` });
  await pausePlay(f, ref, { also: [ID] });
  for (const [prompt, said] of [[`Run ${wf} and wf_elsewhere`, "names wf_elsewhere, which no play here made"], ["Do the usual follow-up", "names no workflow Greenware knows"]] as const) {
    setSchedule({ prompt });
    const no = await resume(ref);
    expect(no).toMatchObject({ code: 1, out: expect.stringContaining(said) });
    expect(no.asked).toEqual([expect.stringContaining("Did you check those opt-out lists yourself")]);
    expect(scheduleStatus()).toBe("paused");
  }
  expect((await resume(ref, "y")).code).toBe(0);
  expect(scheduleStatus()).toBe("active");
});

test("a schedule isn't resumed while it also runs a play somebody paused", async () => {
  setSchedule({ prompt: `Run ${wf}, then ${d.workflowId}.` });
  await pausePlay(f, ref, { also: [ID] });
  await pausePlay(f, d.ref);
  expect((await previewResume(f, ref)).left).toEqual([expect.objectContaining({ why: expect.stringContaining("acme/second, which is still paused") })]);
});

test("another play's signed snapshot says nothing about this play's lists", async () => {
  old(ref);
  await pausePlay(f, ref);
  builtWithIt(d.ref);
  const mine = join(playDir(f, ref), "snapshot.json");
  const good = readFileSync(mine, "utf8");
  copyFileSync(join(playDir(f, d.ref), "snapshot.json"), mine);
  expect(await resume(ref)).toMatchObject({ code: 1, out: expect.stringContaining("its snapshot.json is acme/second's, not its own") });
  expect(checkClient(f, "acme").plays.find((x) => x.play === "acme/lookalikes")!.items).toEqual([]);
  // Before snapshots named their play, the workflow tells them apart; the version tells apart two of the same play.
  signSnapshot(f, ref, (s) => void delete s.play);
  expect(await resume(ref)).toMatchObject({ code: 1, out: expect.stringContaining(`published.json names ${wf}, but the signed snapshot names ${d.workflowId}`) });
  writeFileSync(mine, good);
  builtWithIt(ref);
  signSnapshot(f, ref, (s) => void (s.snapshotId = "snap_later"));
  expect(await resume(ref)).toMatchObject({ code: 1, out: expect.stringContaining("of the version snap_later") });
  expect(triggerStatus()).toBe("paused");
});

test("another play's snapshot never makes gw pause act on that play's workflow", async () => {
  copyFileSync(join(playDir(f, d.ref), "snapshot.json"), join(playDir(f, ref), "snapshot.json"));
  rmSync(join(playDir(f, ref), "published.json"));
  savePlay(f, { ...loadPlay(f, ref), stage: "publish", status: "blocked" });
  await expect(pausePlay(f, ref)).rejects.toThrow(/hasn't published anything/);
  expect(triggerStatus(twinState(f).workflows[d.workflowId]!.triggers[0]!.id)).toBe("live");
});

test("a schedule is the play's own only when its instructions name the play's workflow too; otherwise a person is asked", async () => {
  setSchedule({ name: "Weekly revenue", prompt: "Write the weekly revenue report" });
  listed("acme/lookalikes");
  expect(await pausePlay(f, ref)).toMatchObject({ proven: false, also: [{ kind: "schedule", id: ID, stops: expect.stringContaining("don't name the play's workflow") }] });
  expect(scheduleStatus()).toBe("active");
  // An id that only starts like the workflow's is another one.
  setSchedule({ prompt: `Run ${wf}0 every Monday` });
  await pausePlay(f, ref);
  expect(scheduleStatus()).toBe("active");
  setSchedule({ prompt: `Run ${wf} every Monday` });
  expect((await pausePlay(f, ref)).proven).toBe(true);
  expect(scheduleStatus()).toBe("paused");
});

test("gw action starts no schedule that runs a play on an old list, whatever the change", () => {
  listed("acme/lookalikes");
  old(ref);
  setSchedule({ status: "paused", prompt: `Run ${wf}` });
  const update = (input: unknown, ...more: string[]) => () => act("schedules", "update", ID, "--input", JSON.stringify(input), ...more);
  expect(update({ status: "active" })).toThrow(/still holds the old one.*gw idea acme "change acme\/lookalikes.*No action was performed/);
  // From a file, and with two inputs, of which Clay takes the last.
  const file = join(f.root, "on.json");
  writeFileSync(file, '{"status":"active"}');
  expect(() => act("schedules", "update", ID, `--input=${file}`)).toThrow(/still holds the old one/);
  expect(() => act("schedules", "update", ID, "--input", '{"status":"paused"}', "--input", '{"status":"active"}')).toThrow(/still holds the old one/);
  expect(() => act("schedules", "update", ID, "--input", "missing.json")).toThrow(/Can't read the schedule's --input/);
  expect(scheduleStatus()).toBe("paused");
  // One that runs already can't be told to run it either; pausing it always works.
  setSchedule({ status: "active", prompt: "Say good morning" });
  expect(update({ prompt: `Run ${wf}` })).toThrow(/still holds the old one/);
  expect(update({ status: "paused" })().exitCode).toBe(0);
  expect(update({ prompt: `Run ${wf}` })().exitCode).toBe(0); // still paused: it starts nothing
  // The list as it was built with: it may run again.
  save("a@old.example");
  expect(update({ status: "active" })().exitCode).toBe(0);
  expect(scheduleStatus()).toBe("active");
});

test("gw action starts a schedule whose plays nobody can check only when its id is acknowledged, and none on a failed read", () => {
  listed("acme/lookalikes");
  setSchedule({ status: "paused", prompt: `Run ${wf} and wf_elsewhere` });
  const args = ["schedules", "update", ID, "--input", '{"status":"active"}'];
  expect(() => act(...args)).toThrow(/names wf_elsewhere, which no play here made.*--acknowledge-unowned wf_elsewhere/);
  injectFault(f.root, { command: "workflows list", kind: "error", exitCode: 1, code: "internal", message: "try later", times: 9 });
  expect(() => runPersonAction(f, ref, args, true, { acknowledgeUnowned: ["wf_elsewhere"] })).toThrow(/couldn't list the client's other workflows.*No action was performed/);
  expect(scheduleStatus()).toBe("paused");
});

test("gw action makes no new schedule, routine or function that would start a play on an old list, and resumes no signal it listens to", () => {
  addResource(f, loadClient(f, "acme"), { kind: "signal", id: "td_a", name: "Jobs", createdAt: "2026-12-01T00:00:00Z", stage: "human", play: "acme/lookalikes" });
  editTwin(f, (s) => void ((s.lifecycles ??= { seq: 0, signals: {}, schedules: {}, alerts: {}, subscribed: {} } as never) as unknown as { signals: Record<string, unknown> }).signals);
  signSnapshot(f, ref, (s) => Object.assign(Object.values(s.triggerSettings!)[0]!, { signalId: "td_a" }));
  const starts = [
    ["schedules", "create", "--input", JSON.stringify({ prompt: `Run ${wf}`, scheduleConfig: {} })],
    ["routines", "create", "workflow", wf, "--name", "From the API"],
    ["workflows", "groups", "publish-as-function", wf, "grp_x"],
    ["signals", "resume", "td_a"],
  ];
  old(ref);
  for (const args of starts) expect(() => act(...args)).toThrow(/still holds the old one.*No action was performed/);
  expect(twinState(f).routines).toEqual({});
  // A caller that isn't on an old list itself still runs the one that is.
  addWorkflow(f, "wf_a", "Batch A", { calls: wf });
  expect(() => runPersonAction(f, ref, ["routines", "create", "workflow", "wf_a", "--name", "A"], true, { acknowledgeUnowned: ["wf_a"] })).toThrow(/still holds the old one/);
  save("a@old.example");
  expect(act(...starts[1]!).exitCode).toBe(0);
});

test("every gw action verb is known to start something or not", () => {
  const verbs = (commands as unknown as { commands?: string[] }).commands ?? (commands as unknown as string[]);
  const actions = verbs.filter((x) => isPersonAction(x.split(" ")));
  // A verb added to gw action belongs in STARTS, or here because it starts nothing.
  const startNothing = [
    "signals create", "signals update", "signals pause", "signals delete", "schedules delete",
    "workflows alerts create", "workflows alerts update", "workflows alerts delete", "workflows alerts subscribe",
    "workflows nodes delete", "workflows ensure-audience-writeback", "routines update", ...DESTRUCTIVE_ACTIONS,
  ];
  expect([...STARTS, ...startNothing].sort()).toEqual(actions.sort());
});

test("gw clay starts nothing for a person: publishing, triggers, runs, routines, schedules, signals, sequences", () => {
  const o = { factory: f, client: loadClient(f, "acme"), stage: "human" as const, mode: "twin" as const, play: ref };
  const tries = [
    ["workflows", "publish", wf], ["workflows", "triggers", "update", trigger, "--input", '{"status":"live"}'], ["workflows", "triggers", "create", wf, "--input", "{}"],
    ["workflows", "triggers", "csv", "run", trigger], ["workflows", "runs", "test", wf], ["workflows", "runs", "rerun", "wfr_x"], ["workflows", "runs", "resume", "wfr_x"], ["workflows", "runs", "bulk", "resume", wf, "--run-id", "wfr_x"],
    ["workflows", "test-data", "run", wf, "--all"], ["workflows", "snapshots", "restore", wf, "snap_x"], ["workflows", "groups", "publish-as-function", wf, "grp_x"],
    ["routines", "create", "workflow", wf, "--name", "x"], ["routines", "runs", "start", `workflow:${wf}`, "--input", "{}"], ["schedules", "create", "--input", '{"prompt":"x"}'], ["schedules", "update", ID, "--input", '{"status":"active"}'],
    ["signals", "resume", "td_x"], ["signals", "publish", "td_x"], ["sequences", "launch", "campaign_x"], ["sequences", "resume", "campaign_x"], ["ad-syncs", "trigger", "x"], ["approvals", "approve", "aar_x"],
  ];
  for (const args of tries) expect([args.slice(0, 4).join(" "), clayx(args, o).denied]).toEqual([args.slice(0, 4).join(" "), expect.any(String)]);
  // gw action takes only its own verbs, so a trigger's status is gw pause's and gw resume's alone.
  for (const args of tries.filter((x) => !isPersonAction(classify(x).path))) expect(act(...args).denied).toMatch(/supported (person action|gated command)/);
});

test("Publish refuses a draft built with an old list, though Gate B approved it", () => {
  save("a@old.example");
  cpSync(join(import.meta.dir, "..", "fixtures", "scripted", "no-audiences", "plan", "plan.md"), join(playDir(f, ref), "plan.md"));
  old(ref);
  const r = runPublish(f, loadPlay(f, ref));
  expect(r).toMatchObject({ ok: false, error: expect.stringMatching(/Suppression list changed after Build \(customers\)|changed after approval/) });
});

test("a play it calls that went live and was never recorded is held to its list too", async () => {
  old(d.ref);
  rmSync(join(playDir(f, d.ref), "published.json"));
  savePlay(f, { ...loadPlay(f, d.ref), stage: "publish", status: "blocked" });
  editPublished(f, wf, (g) => g.nodes.push({ id: "nd_calls", name: "Call it", nodeType: "subworkflow_call", nodeConfig: { subworkflowId: d.workflowId } } as never));
  await pausePlay(f, ref);
  expect(await resume(ref)).toMatchObject({ code: 1, out: expect.stringContaining("acme/second: an opt-out list changed") });
  // With no signed record of it left either, nobody can check it: said, and asked.
  rmSync(join(playDir(f, d.ref), "snapshot.json"));
  const p = await previewResume(f, ref);
  expect(p.blocked).toEqual([]);
  expect(previewLines(p, 400).join("\n")).toMatch(/Opt-out lists not checked:[^]*wf_second/);
});

test("a retired, unpublished play doesn't hold up a client's workflow that was paused with it; its own trigger stays paused", async () => {
  addWorkflow(f, "wf_a", "Batch A", { calls: wf });
  await pausePlay(f, ref, { also: ["wf_a"] });
  old(ref);
  expect((await resume(ref, "y")).code).toBe(1);
  unpublish(f, wf);
  savePlay(f, { ...loadPlay(f, ref), status: "retired" });
  const no = await resume(ref);
  expect(no.out).toContain("acme/lookalikes is retired and unpublished");
  expect(no.asked).toHaveLength(1);
  expect((await resume(ref, "y")).code).toBe(0);
  expect([triggerStatus("trg_wf_a"), triggerStatus()]).toEqual(["live", "paused"]);
});
