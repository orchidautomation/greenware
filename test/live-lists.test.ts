import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isPersonAction } from "../src/clay/actions.ts";
import commands from "../src/clay/commands.json";
import { classify } from "../src/clay/classes.ts";
import { clayx } from "../src/clay/clayx.ts";
import { addResource } from "../src/clay/resources.ts";
import { injectFault } from "../src/clay/twin-faults.ts";
import { gwClay } from "../src/cli/gw-clay.ts";
import { alsoLines, pauseCommand, pauseLines, previewLines, resumeCommand } from "../src/cli/pause.ts";
import { asPerson } from "../src/cli/person.ts";
import { runPersonAction } from "../src/core/actions.ts";
import { checkClient } from "../src/core/check.ts";
import { type Factory, loadClient, loadFactory } from "../src/core/factory.ts";
import { audienceReach, checkedStart, PersonNeeded, STARTS_NOTHING } from "../src/core/live-lists.ts";
import { pausePath } from "../src/core/pause-record.ts";
import { pausePlay, previewResume } from "../src/core/pause.ts";
import { loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { saveSuppressionList, suppressionListHash } from "../src/core/suppression.ts";
import { type TempFactory, tempFactory, wsFacts } from "./helpers.ts";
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
const calls = (from: PlayRef, to: string) => editPublished(f, from === ref ? wf : d.workflowId, (g) => g.nodes.push({ id: "nd_calls", name: "Call it", nodeType: "subworkflow_call", nodeConfig: { subworkflowId: to } } as never));
/** A signal of the play's; `sig_a` is what triggers listen to. */
const signal = (x: Record<string, unknown> = {}) => {
  addResource(f, loadClient(f, "acme"), { kind: "signal", id: "td_a", name: "Jobs", createdAt: "2026-12-01T00:00:00Z", stage: "human", play: "acme/lookalikes" });
  editTwin(f, (s) => {
    const life = (s.lifecycles ??= { seq: 0, signals: {}, schedules: {}, alerts: {}, subscribed: {} } as never) as unknown as { signals: Record<string, unknown> };
    life.signals.td_a = { id: "td_a", name: "Jobs", runStatus: "Active", type: "News", watchId: "sig_a", inputs: { entityType: "ACCOUNT", segmentIds: ["audseg_x"] }, schedule: "weekly", filter: null, createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", lastRunAt: null, ...x };
  });
};
const signalNow = () => (twinState(f).lifecycles as unknown as { signals: Record<string, { runStatus: string; filter: unknown }> }).signals.td_a!;
const listens = (id: string) => editPublished(f, id, (g) => g.triggers.push({ id: `trg_sig_${id}`, nodeId: `tn_sig_${id}`, triggerType: "audience_signal", status: "live", settings: { signalId: "sig_a" } }));
/** Somebody at a terminal, or nobody, and what they answer. */
const person = (answers: string[] | null) => {
  const asked: string[] = [];
  const said: string[] = [];
  return { asked, said, at: { tty: answers !== null, print: (l: string) => void said.push(l), ask: () => ({ question: async (q: string) => (asked.push(q), answers![asked.length - 1] ?? null), close: () => {} }) } };
};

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
  setSchedule({ prompt: `Run ${wf}` });
  await pausePlay(f, ref, { also: [ID] });
  await pausePlay(f, d.ref);
  // Told so since: that play's own pause never saw this schedule.
  setSchedule({ prompt: `Run ${wf}, then ${d.workflowId}.` });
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
  expect(await resume(ref)).toMatchObject({ code: 1, out: expect.stringContaining(`its snapshot.json is of the workflow ${d.workflowId}, and its last Build made ${wf}`) });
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

test("what nobody can check is asked at a terminal: no flag answers it, and none on a failed read", async () => {
  listed("acme/lookalikes");
  setSchedule({ status: "paused", prompt: `Run ${wf} and wf_elsewhere` });
  const args = ["schedules", "update", ID, "--input", '{"status":"active"}'];
  // A script that repeats the command with the id from the refusal gets the same refusal.
  const start = (agreed?: string) => runPersonAction(f, ref, args, true, { acknowledgeUnowned: ["wf_elsewhere"], agreed });
  await expect(asPerson(start, person(null).at)).rejects.toThrow(/names wf_elsewhere, which no play here made.*ask the user to run the command in their own terminal.*No action was performed/);
  // Whose it is and what it runs on are two questions, and a yes to one isn't a yes to the other.
  const half = person(["y", "n"]);
  expect(await asPerson(start, half.at)).toBeNull();
  expect(half.asked).toEqual([expect.stringContaining("wf_elsewhere is the client's"), expect.stringContaining("Did you check those opt-out lists yourself")]);
  expect(half.said.join(" ").replace(/\s+/g, " ")).toContain("Opt-out lists not checked: the Clay schedule");
  expect(scheduleStatus()).toBe("paused");
  // A yes covers what was shown.
  const late = person(["y", "y"]);
  const ask = late.at.ask;
  late.at.ask = () => (setSchedule({ prompt: `Run ${wf} and wf_another` }), ask());
  await expect(asPerson(start, late.at)).rejects.toThrow(/changed in Clay while you were deciding/);
  expect(scheduleStatus()).toBe("paused");
  injectFault(f.root, { command: "workflows list", kind: "error", exitCode: 1, code: "internal", message: "try later", times: 1 });
  expect(() => start()).toThrow(/couldn't list the client's other workflows.*No action was performed/);
  expect((await asPerson(start, person(["y", "y"]).at))?.exitCode).toBe(0);
  expect(scheduleStatus()).toBe("active");
});

test("a yes about lists nobody can check is kept for that live version: the next start doesn't ask, and a list saved again does", async () => {
  save("a@old.example");
  addWorkflow(f, "wf_theirs", "Theirs", { calls: "wf_none" });
  calls(ref, "wf_theirs");
  listed("acme/lookalikes");
  const args = ["schedules", "update", ID, "--input", '{"status":"active"}'];
  const start = (agreed?: string) => (setSchedule({ status: "paused", prompt: `Run ${wf}` }), runPersonAction(f, ref, args, true, { agreed }));
  const first = person(["y"]);
  expect((await asPerson(start, first.at))?.exitCode).toBe(0);
  expect(first.asked).toEqual([expect.stringContaining("Did you check those opt-out lists yourself")]);
  expect(start().exitCode).toBe(0);
  save("b@optedout.example");
  expect(() => start()).toThrow(PersonNeeded);
});

test("a play somebody paused is started only by a yes that names it, called directly or through another workflow", async () => {
  listed("acme/lookalikes");
  addWorkflow(f, "wf_between", "Between", { calls: d.workflowId });
  await pausePlay(f, d.ref);
  setSchedule({ status: "paused", prompt: `Run ${wf}` });
  const starts = [["schedules", "update", ID, "--input", '{"status":"active"}'], ["routines", "create", "workflow", wf, "--name", "From the API"]];
  const says = /acme\/second is paused \(gw pause, \d{4}-\d\d-\d\d\) and would run again/;
  // Nothing P runs is paused: no question.
  expect(act(...starts[0]!).exitCode).toBe(0);
  setSchedule({ status: "paused" });
  for (const [to, question] of [[d.workflowId, "Start acme/second though it is paused?"], ["wf_between", "Did you check those opt-out lists yourself, and start acme/second though it is paused?"]] as const) {
    editPublished(f, wf, (g) => void (g.nodes = g.nodes.filter((n) => n.id !== "nd_calls")));
    calls(ref, to);
    for (const args of starts) {
      const start = (agreed?: string) => runPersonAction(f, ref, args, true, { agreed });
      await expect(asPerson(start, person(null).at)).rejects.toThrow(says);
      const no = person(["n"]);
      expect(await asPerson(start, no.at)).toBeNull();
      expect(no.asked).toEqual([`${question} [y/N] › `]);
      expect(no.said.join(" ").replace(/\s+/g, " ")).toMatch(says);
    }
  }
  expect(scheduleStatus()).toBe("paused");
  expect(twinState(f).routines).toEqual({});
  expect((await asPerson((agreed) => runPersonAction(f, ref, starts[0]!, true, { agreed }), person(["y"]).at))?.exitCode).toBe(0);
  expect(scheduleStatus()).toBe("active");
});

test("a pause record that can't be read counts as paused for whatever may start that play", async () => {
  await pausePlay(f, d.ref);
  writeFileSync(pausePath(f, d.ref), "{");
  const start = () => checkedStart(f, ref, ["routines", "create"], ["routines", "create", "workflow", wf, "--name", "x"]);
  expect(start()).toContain(wf);
  calls(ref, d.workflowId);
  expect(start).toThrow(/acme\/second may be paused, and would run again: the pause record of acme\/second can't be read/);
  // Nothing says which workflow it stopped, so it may be any of them.
  rmSync(join(playDir(f, d.ref), "published.json"));
  rmSync(join(playDir(f, d.ref), "snapshot.json"));
  editPublished(f, wf, (g) => void (g.nodes = g.nodes.filter((n) => n.id !== "nd_calls")));
  expect(start).toThrow(/acme\/second may be paused, and may run again/);
});

test("a new filter for an audience names the paused play it would reach", async () => {
  editPublished(f, wf, (g) => g.triggers.push({ id: "trg_aud", nodeId: "tn_aud", triggerType: "audience_segment", status: "live", settings: { segmentId: "audseg_x", entityType: "companies" } }));
  calls(ref, d.workflowId);
  const reach = () => audienceReach(f, "acme", "gw clay", ["audiences", "update", "audseg_x", "--filter", "{}"]);
  expect(reach().questions).toEqual(["Change who they reach?"]);
  await pausePlay(f, d.ref);
  expect(reach()).toEqual({ lines: [expect.stringContaining("acme/second"), expect.stringContaining("Paused by a person: acme/second is paused")], questions: ["Change who they reach?", "Start acme/second though it is paused?"], unchecked: [] });
});

test("what was read from a file is what is sent, so changing the file in between changes nothing", () => {
  listed("acme/lookalikes");
  setSchedule({ prompt: `Run ${wf}` });
  signal();
  const file = join(f.root, "input.json");
  const sent = (...args: string[]) => checkedStart(f, ref, args.slice(0, 2), [...args, "--input", file]).slice(-2);
  // Each of these starts nothing, and still goes out as it was read.
  writeFileSync(file, '{"status":"paused"}');
  expect(sent("schedules", "update", ID)).toEqual(["--input", '{"status":"paused"}']);
  writeFileSync(file, '{"status":"completed"}');
  expect(sent("schedules", "update", ID)).toEqual(["--input", '{"status":"completed"}']);
  writeFileSync(file, '{"segmentIds":["audseg_x"]}');
  expect(sent("signals", "create", "--type", "News")).toEqual(["--input", '{"segmentIds":["audseg_x"]}']);
  signal({ runStatus: "Paused" });
  expect(sent("signals", "update", "td_a")).toEqual(["--input", '{"segmentIds":["audseg_x"]}']);
});

test("resuming a play leaves alone a start that leads to a paused play Clay calls unpublished", async () => {
  calls(ref, d.workflowId);
  await pausePlay(f, d.ref);
  await pausePlay(f, ref);
  unpublish(f, d.workflowId);
  expect(await previewResume(f, ref)).toMatchObject({ starts: [], left: [{ why: expect.stringContaining("acme/second, which is still paused") }] });
});

test("a completed schedule isn't revived by a later end date while a play it runs holds an old list", () => {
  listed("acme/lookalikes");
  old(ref);
  const cadence = (endDate?: string) => ({ recurrenceType: "simple", value: { periodUnit: "weekly", startDate: "2026-11-01T00:00:00Z", timezone: "UTC", ...(endDate ? { endDate } : {}) } });
  setSchedule({ status: "completed", prompt: `Run ${wf}`, scheduleConfig: cadence("2026-12-01T00:00:00Z") });
  const update = (input: unknown) => act("schedules", "update", ID, "--input", JSON.stringify(input));
  expect(() => update({ scheduleConfig: cadence("2099-01-01T00:00:00Z") })).toThrow(/still holds the old one/);
  expect(() => update({ status: "completed", scheduleConfig: cadence("2099-01-01T00:00:00Z") })).toThrow(/still holds the old one/);
  expect(scheduleStatus()).toBe("completed");
  expect(update({ status: "completed" }).exitCode).toBe(0);
  save("a@old.example");
  expect(update({ scheduleConfig: cadence("2026-12-02T00:00:00Z") }).exitCode).toBe(0);
  expect(scheduleStatus()).toBe("completed");
  expect(update({ scheduleConfig: cadence("2099-01-01T00:00:00Z") }).exitCode).toBe(0);
  expect(scheduleStatus()).toBe("active");
});

test("a live play with no snapshot.json is held to its plan's lists too", () => {
  const plan = join(playDir(f, ref), "plan.md");
  writeFileSync(plan, readFileSync(plan, "utf8").replace(/(## Audiences[^]*?\n\|[\s:|-]+\|\n)/, "$1| suppression | Customers | list: suppression/customers | 900 |\n"));
  mkdirSync(join(playDir(f, ref), ".greenware", "context", "client"), { recursive: true });
  writeFileSync(join(playDir(f, ref), ".greenware", "context", "client", "workspace.json"), JSON.stringify(wsFacts({ audiencesAvailable: false })));
  save("a@old.example");
  rmSync(join(playDir(f, ref), "snapshot.json"));
  signal();
  listens(wf);
  for (const args of [["routines", "create", "workflow", wf, "--name", "x"], ["signals", "resume", "td_a"]]) expect(() => act(...args)).toThrow(/acme\/lookalikes: its plan applies the opt-out list "customers", and none of its live steps holds it/);
  expect(twinState(f).routines).toEqual({});
});

test("a signal is resumed, or let through more, only when every play its listeners run is on current lists", () => {
  signal({ runStatus: "Paused", filter: { type: "GroupOp", combinationMode: "And", items: [] } });
  // Neither P's nor D's signed snapshot says anything about the signal: Clay does. P is current, and calls D.
  listens(wf);
  calls(ref, d.workflowId);
  old(d.ref);
  expect(() => act("signals", "resume", "td_a")).toThrow(/acme\/second: an opt-out list changed since it went live/);
  expect(signalNow().runStatus).toBe("Paused");
  // Paused, it lets nothing through however it is filtered.
  expect(act("signals", "update", "td_a", "--clear-filter").exitCode).toBe(0);
  signal({ filter: { type: "GroupOp", combinationMode: "And", items: [] } });
  const wider = JSON.stringify({ type: "GroupOp", combinationMode: "Or", items: [] });
  for (const change of [["--clear-filter"], ["--filter", wider], [`--filter=${wider}`], ["--name", "x", "--clear-filter"], ["--schedule", "monthly"]]) {
    expect(() => act("signals", "update", "td_a", ...change)).toThrow(/still holds the old one/);
  }
  expect(signalNow().filter).toMatchObject({ combinationMode: "And" });
  expect(act("signals", "update", "td_a", "--name", "Job posts").exitCode).toBe(0);
  injectFault(f.root, { command: "workflows triggers get", kind: "error", exitCode: 1, code: "internal", message: "try later", times: 9 });
  expect(() => act("signals", "resume", "td_a")).toThrow(/Couldn't read what `clay signals resume` would start.*No action was performed/);
});

test("a signal whose listener was deleted in the draft, and still runs, is held to it", () => {
  signal();
  listens(wf);
  editTwin(f, (s) => void (s.workflows[wf]!.triggers = s.workflows[wf]!.triggers.filter((t) => t.id !== `trg_sig_${wf}`)));
  old(ref);
  expect(() => act("signals", "resume", "td_a")).toThrow(/still holds the old one/);
});

test("a command nobody taught gw action counts as one that may start every play", () => {
  const start = (agreed?: string) => checkedStart(f, ref, ["workflows", "launch"], ["workflows", "launch", "wf_x"], { agreed });
  expect(() => start()).toThrow(PersonNeeded);
  expect(() => start()).toThrow(/Greenware doesn't know what `clay workflows launch` starts/);
  old(d.ref);
  expect(() => start()).toThrow(/acme\/second: an opt-out list changed since it went live/);
  // Changing a field's type can change who a saved audience holds; hiding it can't.
  const field = (...x: string[]) => checkedStart(f, ref, ["audiences", "fields", "update"], ["audiences", "fields", "update", "fld_x", "--entity-type", "people", ...x]);
  expect(() => field("--data-type", "number")).toThrow(/still holds the old one/);
  expect(field("--hidden", "true")).toContain("--hidden");
});

test("gw clay changes who a live play reaches only on a person's yes, and never while the play holds an old list", async () => {
  const before = { home: process.env.GW_HOME, clay: process.env.GW_CLAY };
  Object.assign(process.env, { GW_HOME: f.root, GW_CLAY: "twin" });
  try {
    const o = { factory: f, client: loadClient(f, "acme"), stage: "human" as const, mode: "twin" as const };
    const one = '{"type":"GroupOp","combinationMode":"And","items":[]}';
    const all = '{"type":"GroupOp","combinationMode":"Or","items":[]}';
    const id = (clayx(["audiences", "create", "--entity-type", "companies", "--name", "[GREENWARE] Watched", "--description", "x", "--filter", one], o).json as { id: string }).id;
    const update = (...x: string[]) => (agreed?: string) => gwClay(["--client", "acme", "audiences", "update", id, ...x], agreed);
    const mode = () => (clayx(["audiences", "get", id], o).json as { filter: { combinationMode: string } }).filter.combinationMode;
    // Nothing live uses it: free, as before. clayx itself never sends one that skipped the check.
    expect(update("--filter", all)().exitCode).toBe(0);
    expect(clayx(["audiences", "update", id, "--filter", one], o)).toMatchObject({ exitCode: 77, denied: expect.stringContaining("a person says yes") });
    const uses = {
      trigger: () => editPublished(f, wf, (g) => g.triggers.push({ id: "trg_aud", nodeId: "tn_aud", triggerType: "audience_segment", status: "live", settings: { segmentId: id, entityType: "companies" } })),
      step: () => editPublished(f, wf, (g) => g.nodes.push({ id: "nd_reads", name: "Read it", nodeType: "tool", nodeConfig: { segmentId: id } } as never)),
      signal: () => (signal({ inputs: { entityType: "ACCOUNT", segmentIds: [id] } }), listens(wf)),
    };
    const clean = readFileSync(join(f.root, ".greenware", "twin", "state.json"), "utf8");
    for (const use of Object.values(uses)) {
      writeFileSync(join(f.root, ".greenware", "twin", "state.json"), clean);
      save("a@old.example");
      builtWithIt(ref);
      use();
      expect(update("--description", "y")().exitCode).toBe(0);
      await expect(asPerson(update("--filter", one), person(null).at)).rejects.toThrow(/acme\/lookalikes.*ask the user to run the command in their own terminal/);
      expect(await asPerson(update("--filter", one), person(["n"]).at)).toBeNull();
      expect(mode()).toBe("Or");
      expect((await asPerson(update("--filter", one), person(["y"]).at))?.exitCode).toBe(0);
      expect(mode()).toBe("And");
      save("b@optedout.example");
      expect(update("--filter", all)()).toMatchObject({ exitCode: 77, stderr: expect.stringContaining("still holds the old one") });
      // Gate A's own update of a saved audience asks the same.
      expect(() => audienceReach(f, "acme", "Gate A", ["audiences", "update", id, "--filter", all])).toThrow(/still holds the old one/);
      expect(mode()).toBe("And");
    }
  } finally {
    for (const [k, v] of [["GW_HOME", before.home], ["GW_CLAY", before.clay]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
});

test("a test run of a draft that holds an old list is refused before it is sent", () => {
  old(ref);
  savePlay(f, { ...loadPlay(f, ref), stage: "verify", status: "running" });
  const run = () => clayx(["workflows", "test-data", "run", wf, "--rows", "wfts_1"], { factory: f, client: loadClient(f, "acme"), stage: "verify", mode: "twin", play: ref });
  expect(run()).toMatchObject({ exitCode: 77, stderr: expect.stringContaining("suppression_list_changed") });
  expect(run().stderr).toContain("gw retry acme/lookalikes --from build");
  save("a@old.example");
  expect(run().stderr).not.toContain("suppression_list_changed");
});

test("one play's damaged pause record holds up only what leads to that play, and gw pause of it clears the way though its workflow is gone", async () => {
  await pausePlay(f, ref);
  await pausePlay(f, d.ref);
  writeFileSync(pausePath(f, d.ref), "{");
  expect(await previewResume(f, ref)).toMatchObject({ blocked: [], starts: [{ id: trigger }] });
  calls(ref, d.workflowId);
  expect(await previewResume(f, ref)).toMatchObject({ blocked: [{ ref: "acme/second", next: "gw pause acme/second", why: expect.stringContaining("can't be read") }] });
  editTwin(f, (s) => void delete s.workflows[d.workflowId]);
  const out: string[] = [];
  expect(await pauseCommand(f, { json: false, print: (l) => void out.push(l), emit: () => {} }, d.ref)).toBe(0);
  expect(out.join(" ").replace(/\s+/g, " ")).toMatch(/Clay has no workflow wf_second for acme\/second any more.*set aside: it no longer holds up another play/);
  expect((await previewResume(f, ref)).blocked).toEqual([]);
  // Without a damaged record there is nothing left to do, and it says so.
  await expect(pausePlay(f, d.ref)).rejects.toThrow(/so there is nothing to pause/);
});

test("a schedule that names an unpublished play by its workflow's name is matched to it", () => {
  listed("acme/lookalikes");
  editTwin(f, (s) => void (s.workflows[d.workflowId]!.name = "Partner outreach"));
  unpublish(f, d.workflowId);
  old(d.ref);
  setSchedule({ status: "paused", prompt: "Publish and run Partner outreach" });
  expect(() => act("schedules", "update", ID, "--input", '{"status":"active"}')).toThrow(/acme\/second: an opt-out list changed/);
});

test("a schedule another play made is named as that play's schedule", async () => {
  setSchedule({ name: "Mondays", prompt: `Run ${wf}` });
  listed("acme/second");
  const r = await pausePlay(f, ref);
  expect(pauseLines(r, 400).join("\n")).toContain(`The Clay schedule "Mondays" (${ID}), which acme/second made, is still active and can start it`);
  expect(alsoLines(r.also[0]!, 400).join("\n")).toContain(`The Clay schedule "Mondays" (${ID}), which acme/second made, can still start this one.`);
});

test("gw action makes no new schedule, routine or function that would start a play on an old list, and resumes no signal it listens to", () => {
  signal();
  listens(wf);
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

test("the gw action verbs that skip the check are exactly these; every other one is checked", () => {
  const verbs = (commands as unknown as { commands?: string[] }).commands ?? (commands as unknown as string[]);
  const actions = verbs.filter((x) => isPersonAction(x.split(" ")));
  const checked = ["schedules create", "schedules update", "signals resume", "signals update", "routines create", "workflows groups publish-as-function", "audiences fields update"];
  // One added to STARTS_NOTHING is a claim that no play runs, and none reaches anyone new, after it.
  expect(Object.keys(STARTS_NOTHING).sort()).toEqual(actions.filter((x) => !checked.includes(x)).sort());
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
  for (const args of tries.filter((x) => !isPersonAction(classify(x).path))) expect(act(...args).denied).toMatch(/supported (person action|gated command)|only Build .* may approve/);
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
