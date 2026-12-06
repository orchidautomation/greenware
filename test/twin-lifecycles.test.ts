import { afterEach, describe, expect, test } from "bun:test";
import { ClayTwin } from "../src/clay/twin.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

/** One call on a fresh ClayTwin, like a separate gw process. */
function clay(args: string[]) {
  const r = new ClayTwin(t.f.root).exec(args, process.cwd())!;
  return { code: r.exitCode, out: r.stdout ? (JSON.parse(r.stdout) as Record<string, any>) : undefined, err: r.stderr ? (JSON.parse(r.stderr).error as { code: string; message: string }) : undefined };
}
const segment = () => clay(["audiences", "create", "--entity-type", "people", "--name", "[GREENWARE] Watch", "--filter", '{"type":"GroupOp","combinationMode":"And","items":[]}']).out!.id as string;
const signalInput = (id: string) => JSON.stringify({ entityType: "CONTACT", segmentIds: [id] });

describe("signals", () => {
  test("a new signal is Paused until --activate, and pause, resume and delete move its status", () => {
    t = tempFactory();
    const id = segment();
    const made = clay(["signals", "create", "--type", "JobChange", "--input", signalInput(id)]);
    expect(made.code).toBe(0);
    expect(made.out).toMatchObject({ runStatus: "Paused", signal: { type: "JobChange" }, input: { audiences: { segmentIds: [id], entityType: "CONTACT" }, table: null } });
    const tdId = made.out!.id as string;
    expect(tdId).not.toBe("td_twin_demo");
    expect(clay(["signals", "resume", tdId]).out!.runStatus).toBe("Active");
    expect(clay(["signals", "resume", tdId]).out!.runStatus).toBe("Active");
    expect(clay(["signals", "get", tdId]).out!.runStatus).toBe("Active");
    expect(clay(["signals", "pause", tdId]).out!.runStatus).toBe("Paused");
    expect(clay(["signals", "list"]).out!.data.map((s: { id: string }) => s.id)).toEqual(["td_twin", tdId]);
    expect(clay(["signals", "delete", tdId]).out).toMatchObject({ ok: true });
    expect(clay(["signals", "get", tdId]).err?.code).toBe("not_found");
    expect(clay(["signals", "delete", tdId]).code).toBe(6);
    expect(clay(["signals", "list"]).out!.data.map((s: { id: string }) => s.id)).toEqual(["td_twin"]);
    expect(clay(["signals", "get", "td_twin"]).out).toMatchObject({ runStatus: "Active" });
    expect(clay(["signals", "pause", "td_twin"]).err?.code).toBe("twin_unsupported");
  });

  test("a signal made in one factory never appears in another factory's fresh twin in the same process", () => {
    t = tempFactory();
    expect(clay(["signals", "create", "--type", "JobChange", "--input", signalInput("ALL")]).code).toBe(0);
    t.cleanup();
    t = tempFactory();
    expect(clay(["signals", "list"]).out!.data.map((s: { id: string }) => s.id)).toEqual(["td_twin"]);
  });

  test("--activate creates it Active", () => {
    t = tempFactory();
    const made = clay(["signals", "create", "--type", "JobChange", "--input", signalInput(segment()), "--activate"]);
    expect(made.out!.runStatus).toBe("Active");
  });

  test("a segment that is archived or never existed is refused, and \"ALL\" is accepted", () => {
    t = tempFactory();
    const id = segment();
    clay(["audiences", "archive", id]);
    const archived = clay(["signals", "create", "--type", "JobChange", "--input", signalInput(id)]);
    expect([archived.code, archived.err?.code]).toEqual([2, "validation_error"]);
    expect(archived.err?.message).toContain(id);
    expect(clay(["signals", "create", "--type", "JobChange", "--input", signalInput("audseg_nope")]).code).toBe(2);
    expect(clay(["signals", "create", "--type", "JobChange", "--input", signalInput("ALL")]).code).toBe(0);
  });

  test("the type decides which entity and schedule it accepts", () => {
    t = tempFactory();
    expect(clay(["signals", "create", "--type", "Nonsense", "--input", signalInput("ALL")]).code).toBe(2);
    expect(clay(["signals", "create", "--type", "NewHire", "--input", signalInput("ALL")]).err?.message).toContain("does not watch CONTACT");
    expect(clay(["signals", "create", "--type", "JobChange", "--input", '{"entityType":"CONTACT"}']).code).toBe(2);
    expect(clay(["signals", "create", "--type", "PersonTopicIntent", "--input", signalInput("ALL"), "--schedule", "daily"]).code).toBe(2);
    expect(clay(["signals", "create", "--type", "PersonTopicIntent", "--input", signalInput("ALL"), "--schedule", "weekly"]).code).toBe(0);
  });

  test("update renames, reschedules and sets or clears the filter; an empty update is refused", () => {
    t = tempFactory();
    const id = clay(["signals", "create", "--type", "JobChange", "--input", signalInput("ALL")]).out!.id as string;
    expect(clay(["signals", "update", id]).code).toBe(2);
    const updated = clay(["signals", "update", id, "--name", "Renamed", "--schedule", "weekly", "--filter", '{"type":"GroupOp","combinationMode":"And","items":[]}']).out!;
    expect(updated).toMatchObject({ name: "Renamed", schedule: { periodUnit: "weekly" }, filter: { type: "GroupOp" } });
    expect(clay(["signals", "update", id, "--clear-filter"]).out!.filter).toBeNull();
    expect(clay(["signals", "update", "td_missing", "--name", "x"]).code).toBe(6);
  });
});

describe("schedules", () => {
  const input = (extra: object = {}) => JSON.stringify({ name: "Digest", prompt: "Summarize funding news", scheduleConfig: { recurrenceType: "simple", value: { periodUnit: "daily", startDate: "2026-12-01T09:00:00", timezone: "America/New_York" } }, ...extra });

  test("a schedule starts active, pauses (nextRunAt cleared), resumes, completes and deletes", () => {
    t = tempFactory();
    const made = clay(["schedules", "create", "--input", input()]);
    expect(made.out).toMatchObject({ name: "Digest", status: "active", permissionMode: "tier_2", hasRun: false, currentTask: null });
    expect(made.out!.nextRunAt).not.toBeNull();
    const id = made.out!.id as string;
    expect(clay(["schedules", "update", id, "--input", '{"status":"paused"}']).out).toMatchObject({ status: "paused", nextRunAt: null });
    expect(clay(["schedules", "update", id, "--input", '{"status":"active"}']).out!.nextRunAt).not.toBeNull();
    expect(clay(["schedules", "update", id, "--input", '{"status":"completed"}']).out).toMatchObject({ status: "completed", nextRunAt: null });
    expect(clay(["schedules", "list"]).out!.data.map((s: { id: string }) => s.id)).toEqual([id]);
    expect(clay(["schedules", "delete", id]).out).toMatchObject({ ok: true });
    expect([clay(["schedules", "delete", id]).code, clay(["schedules", "delete", id]).err?.code]).toEqual([6, "not_found"]);
  });

  test("the input is strict: prompt, cadence, unknown fields, id format and the 20-schedule limit", () => {
    t = tempFactory();
    expect(clay(["schedules", "create", "--input", JSON.stringify({ prompt: "" })]).code).toBe(2);
    expect(clay(["schedules", "create", "--input", input({ extra: 1 })]).err?.message).toContain("Unknown field");
    expect(clay(["schedules", "create", "--input", JSON.stringify({ prompt: "x", scheduleConfig: { recurrenceType: "simple", value: { periodUnit: "hourly", startDate: "2026-12-01T09:00:00", timezone: "UTC" } } })]).code).toBe(2);
    expect(clay(["schedules", "update", "sched-1", "--input", '{"status":"paused"}']).err?.message).toContain("UUID");
    expect(clay(["schedules", "update", "00000000-0000-4000-8000-00000000ffff", "--input", '{"status":"paused"}']).code).toBe(6);
    for (let i = 0; i < 20; i++) expect(clay(["schedules", "create", "--input", input()]).code).toBe(0);
    expect(clay(["schedules", "create", "--input", input()]).err?.message).toContain("20-schedule limit");
  });
});

describe("workflow alerts", () => {
  const workflow = () => clay(["workflows", "create", "--name", "Alerted"]).out!.id as string;
  const rule = (extra: object = {}) => JSON.stringify({ name: "Failure rate", metric: "failure_rate", operator: "gt", threshold: 5, windowMinutes: 60, ...extra });

  test("create, update revisions, subscribe and delete", () => {
    t = tempFactory();
    const wf = workflow();
    const made = clay(["workflows", "alerts", "create", wf, "--input", rule()]);
    expect(made.out).toMatchObject({ workflow: { id: wf }, enabled: true, revision: 1, sampleFloor: 10, operator: "gt" });
    const id = made.out!.id as string;
    expect(clay(["workflows", "alerts", "update", wf, id, "--input", '{"name":"Renamed"}']).out!.revision).toBe(1);
    expect(clay(["workflows", "alerts", "update", wf, id, "--input", '{"threshold":10}']).out).toMatchObject({ revision: 2, threshold: 10, name: "Renamed" });
    expect(clay(["workflows", "alerts", "update", wf, id, "--input", '{"metric":"run_error"}']).out).toMatchObject({ metric: "run_error", revision: 3 });
    expect(clay(["workflows", "alerts", "list", wf]).out!.data[0].operator).toBeUndefined();
    expect(clay(["workflows", "alerts", "subscribe", wf]).out).toMatchObject({ isCurrentUserSubscribed: true, workflow: { id: wf } });
    expect(clay(["workflows", "alerts", "delete", wf, id]).out).toEqual(expect.objectContaining({ id, deleted: true }));
    expect(clay(["workflows", "alerts", "delete", wf, id]).code).toBe(6);
    expect(clay(["workflows", "alerts", "list", wf]).out!.data).toEqual([]);
  });

  test("conditions are validated the way the CLI documents, and a missing workflow is not_found", () => {
    t = tempFactory();
    const wf = workflow();
    expect(clay(["workflows", "alerts", "create", "wf_missing", "--input", rule()]).code).toBe(6);
    expect(clay(["workflows", "alerts", "create", wf, "--input", rule({ operator: "gte", threshold: 0 })]).err?.message).toContain("gt with 0");
    expect(clay(["workflows", "alerts", "create", wf, "--input", rule({ operator: "approx" })]).code).toBe(2);
    expect(clay(["workflows", "alerts", "create", wf, "--input", rule({ colour: "red" })]).err?.message).toContain("Unknown field");
    expect(clay(["workflows", "alerts", "create", wf, "--input", JSON.stringify({ name: "Every failure", metric: "run_error", threshold: 1 })]).code).toBe(2);
    expect(clay(["workflows", "alerts", "create", wf, "--input", JSON.stringify({ name: "Every failure", metric: "run_error" })]).code).toBe(0);
    for (let i = 0; i < 9; i++) expect(clay(["workflows", "alerts", "create", wf, "--input", rule({ name: "r" + i })]).code).toBe(0);
    expect(clay(["workflows", "alerts", "create", wf, "--input", rule()]).err?.message).toContain("at most 10");
  });
});

test("routines update renames a registered routine and refuses an unknown one", () => {
  t = tempFactory();
  const wf = clay(["workflows", "create", "--name", "Routine source"]).out!.id as string;
  const trigger = clay(["workflows", "triggers", "create", wf, "--input", '{"triggerType":"manual"}']).out!;
  clay(["workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "code", name: "Score", incomingEdges: [{ sourceNode: trigger.workflowNodeId }] })]);
  expect(clay(["workflows", "publish", wf]).code).toBe(0);
  const id = clay(["routines", "create", "workflow", wf, "--name", "First name"]).out!.id as string;
  expect(clay(["routines", "update", id, "--name", "Second name"]).out).toMatchObject({ id, name: "Second name" });
  expect(clay(["routines", "update", id]).code).toBe(2);
  expect(clay(["routines", "update", "workflow:wf_nope", "--name", "Second name"]).code).toBe(6);
});
