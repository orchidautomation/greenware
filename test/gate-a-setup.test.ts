import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import known from "../src/clay/commands.json" with { type: "json" };
import { addResource, loadResources } from "../src/clay/resources.ts";
import { personActionDenial } from "../src/clay/actions.ts";
import { answersInTheWay } from "../src/clay/answers.ts";
import { acceptFindings, advance, PlayBusyError } from "../src/core/engine.ts";
import { addClient, clientDir, loadClient, PACKAGE_ROOT } from "../src/core/factory.ts";
import { isGateApproved, loadApproval, reopenGate, reviewGate } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { readLedger } from "../src/core/ledger.ts";
import { recordAnswer, settleSaid } from "../src/core/said-done.ts";
import { acquireLease, hostName, leasePath, readLease, withPlayLease } from "../src/core/lease.ts";
import { createPlay, loadPlay, type PlayRef, playDir, readEvents, refString, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { readAnswers } from "../src/core/requirements.ts";
import { Prereqs } from "../src/core/schemas.ts";
import { applySetup, loadSetup } from "../src/core/setup.ts";
import { validateStage } from "../src/core/validate.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideShown as decideGate, approveShown, callRecord, type TempFactory, tempFactory } from "./helpers.ts";
import { until } from "./run-helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

let t: TempFactory;
const children: Array<{ kill: () => void }> = [];
afterEach(() => {
  for (const c of children.splice(0)) c.kill();
  t?.cleanup();
  delete process.env.GW_CLAY_BIN;
});

async function atGate(id: string): Promise<PlayRef> {
  const ref = createPlay(t.f, "acme", "lookalikes", { id });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  return ref;
}

const prereqsPath = (ref: PlayRef) => join(playDir(t.f, ref), "prereqs.json");
const readPrereqs = (ref: PlayRef) => JSON.parse(readFileSync(prereqsPath(ref), "utf8"));
const writePrereqs = (ref: PlayRef, v: unknown) => writeFileSync(prereqsPath(ref), JSON.stringify(v));
const ledger = () => {
  const p = join(clientDir(t.f, "acme"), "ledger.jsonl");
  return existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").filter(Boolean).filter(callRecord).map((l) => JSON.parse(l) as { args?: string[] }) : [];
};
const creates = () => ledger().filter((l) => l.args?.includes("create"));

/** A live lease another process holds: the pid is a real process that outlives the test body. */
function foreignLease(ref: PlayRef) {
  const child = Bun.spawn(["sleep", "120"]);
  children.push(child);
  const now = new Date().toISOString();
  mkdirSync(join(t.f.root, ".greenware", "locks"), { recursive: true });
  writeFileSync(leasePath(t.f, ref), JSON.stringify({ pid: child.pid, host: hostName(), runId: "run-other", startedAt: now, heartbeatAt: now }));
}

/** A stateful fake clay: fields and audiences persist, so a second approval sees what the first created. */
function fakeWorkspace(opts: { holdOn?: string } = {}) {
  const bin = join(t.f.root, "fake-clay");
  writeFileSync(bin, `#!/usr/bin/env bun
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args[0] === "--version") { console.log("${known.version}"); process.exit(0); }
const flag = (name) => args[args.indexOf("--" + name) + 1];
const dir = ${JSON.stringify(t.f.root)};
const read = (n) => existsSync(dir + "/" + n) ? JSON.parse(readFileSync(dir + "/" + n, "utf8")) : [];
const fields = read("fields.json"), audiences = read("audiences.json");
appendFileSync(dir + "/calls.jsonl", JSON.stringify(args) + "\\n");
const key = args.slice(0, 3).join(" ");
const holdOn = ${JSON.stringify(opts.holdOn ?? "")};
if (holdOn && key.startsWith(holdOn)) {
  const giveUp = Date.now() + 30_000;
  while (!existsSync(dir + "/release") && Date.now() < giveUp) await Bun.sleep(20);
}
const entityType = flag("entity-type");
let result = {};
if (key === "audiences fields list") result = { data: fields.filter((f) => f.entityType === entityType) };
if (key === "audiences fields create") {
  result = { id: "audf_" + fields.length, name: flag("name"), entityType, dataType: flag("data-type") };
  fields.push(result); writeFileSync(dir + "/fields.json", JSON.stringify(fields));
}
if (args[0] === "audiences" && args[1] === "list") {
  const all = audiences.filter((a) => a.entityType === entityType);
  if (!existsSync(dir + "/page-by-one")) result = { data: all };
  else { const at = args.includes("--cursor") ? Number(flag("cursor")) : 0; result = { data: all.slice(at, at + 1), ...(at + 1 < all.length ? { cursor: String(at + 1) } : {}) }; }
}
if (args[0] === "audiences" && args[1] === "get") result = audiences.find((a) => a.id === args[2]) ?? {};
if (args[0] === "audiences" && args[1] === "create") {
  if (existsSync(dir + "/fail-audience-create")) { console.error(JSON.stringify({ error: { message: "audience service unavailable" } })); process.exit(1); }
  result = { id: "audseg_" + audiences.length, name: flag("name"), entityType, filter: JSON.parse(flag("filter")) };
  const lost = existsSync(dir + "/lose-the-answer");
  if (lost) result.createdAt = new Date().toISOString();
  audiences.push(result); writeFileSync(dir + "/audiences.json", JSON.stringify(audiences));
  if (lost) { console.error(JSON.stringify({ error: { code: "network_error", message: "the connection dropped" } })); process.exit(5); }
}
if (args[0] === "audiences" && args[1] === "records") result = { count: 0 };
console.log(JSON.stringify({ workspace: { id: "ws_demo" }, ...result }));
`);
  chmodSync(bin, 0o755);
  process.env.GW_CLAY_BIN = bin;
  t.f.config.clay = "live";
  return () => {
    const p = join(t.f.root, "calls.jsonl");
    return existsSync(p) ? readFileSync(p, "utf8").trim().split("\n").filter(callRecord).map((l) => JSON.parse(l) as string[]) : [];
  };
}

test("GREE-13 #1: Gate A, reopen and accept take the play lease, so a play another process holds is refused untouched", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("busy");
  foreignLease(ref);
  const before = readFileSync(join(playDir(t.f, ref), "state.json"), "utf8");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(PlayBusyError);
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Use the last 90 days" })).toThrow(PlayBusyError);
  expect(() => reopenGate(t.f, ref, { gate: "A", comment: "x" })).toThrow(PlayBusyError);
  expect(() => acceptFindings(t.f, ref, { comment: "x" })).toThrow(PlayBusyError);
  expect(readFileSync(join(playDir(t.f, ref), "state.json"), "utf8")).toBe(before);
  expect(existsSync(join(playDir(t.f, ref), "approvals", "A.json"))).toBe(false);
  expect(loadSetup(t.f, ref)).toBeNull();
  expect(creates()).toEqual([]);
});

test("GREE-13 #1: the lease is held for the whole decision, released after it, and reused by a run that holds it already", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("reentrant");
  expect(() => withPlayLease(t.f, ref, () => { throw new Error("boom"); })).toThrow("boom");
  expect(readLease(t.f, ref)).toBeNull();
  const seen: boolean[] = [];
  withPlayLease(t.f, ref, () => seen.push(readLease(t.f, ref) !== null));
  expect(seen).toEqual([true]);
  expect(readLease(t.f, ref)).toBeNull();

  const held = acquireLease(t.f, ref, "run-this-process");
  if ("busy" in held) throw new Error("lease busy");
  try {
    decideGate(t.f, ref, { gate: "A", decision: "approved" });
    expect(readLease(t.f, ref)?.runId).toBe("run-this-process");
  } finally {
    held.release();
  }
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
  expect(readLease(t.f, ref)).toBeNull();
});

test("GREE-13 #1: two approvals at once create the prerequisites once and the loser gets PlayBusyError", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("race");
  const calls = fakeWorkspace({ holdOn: "audiences fields list" });
  reviewGate(t.f, ref, "A");
  const code = `
    const { loadFactory } = await import(${JSON.stringify(join(PACKAGE_ROOT, "src/core/factory.ts"))});
    const { decideGate } = await import(${JSON.stringify(join(PACKAGE_ROOT, "src/core/gates.ts"))});
    const f = loadFactory(process.env.GW_HOME);
    f.config.clay = "live";
    try {
      decideGate(f, { client: "acme", id: "race" }, { gate: "A", decision: "approved" });
      console.log("approved");
    } catch (e) {
      console.log("failed " + e.constructor.name);
      (await import("node:fs")).writeFileSync(process.env.GW_HOME + "/loser", "");
    }
  `;
  const run = () => Bun.spawn(["bun", "-e", code], { env: { ...process.env, GW_HOME: t.f.root, GW_CLAY_BIN: process.env.GW_CLAY_BIN! }, stdout: "pipe", stderr: "inherit" });
  const [a, b] = [run(), run()];
  // The winner holds the play lease inside its Clay call until the loser has been refused.
  await until(() => existsSync(join(t.f.root, "loser")));
  writeFileSync(join(t.f.root, "release"), "");
  const out = (await Promise.all([new Response(a.stdout).text(), new Response(b.stdout).text()])).map((s) => s.trim().split("\n").at(-1)).sort();
  expect(out).toEqual(["approved", "failed PlayBusyError"]);
  const names = calls().filter((c) => c[1] === "fields" && c[2] === "create").map((c) => c[c.indexOf("--name") + 1]);
  expect(names.length).toBeGreaterThan(0);
  expect(new Set(names).size).toBe(names.length);
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
}, 30_000);

test("GREE-13 #2: a missing record is found before anything is created in Clay", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("records");
  writePrereqs(ref, {
    ...readPrereqs(ref),
    records: [{ key: "cap.control", entityType: "companies", recordId: 987654321, purpose: "control record" }],
  });
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/987654321.*doesn't exist/);
  expect(creates()).toEqual([]);
  expect(loadSetup(t.f, ref)).toBeNull();
  expect(loadResources(t.f, loadClient(t.f, "acme"))).toEqual([]);
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  writePrereqs(ref, { ...readPrereqs(ref), records: [{ key: "cap.control", entityType: "companies", recordId: 101, purpose: "control record" }] });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(loadSetup(t.f, ref)?.records).toEqual({ "cap.control": 101 });
});

test("GREE-13 #2: a partial failure lists what it created, and the retry still records the field-budget waiver", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("partial");
  const calls = fakeWorkspace();
  const extra = Array.from({ length: 5 }, (_, i) => ({ entityType: "companies", name: `[GREENWARE] Exception ${i + 1}`, dataType: "text", purpose: "Reviewed routing key" }));
  writePrereqs(ref, { ...readPrereqs(ref), fields: [...readPrereqs(ref).fields, ...extra], fieldBudgetRequest: "Five reviewed routing keys" });
  let token = "";
  try {
    decideGate(t.f, ref, { gate: "A", decision: "approved", waiveFieldBudget: "0" });
  } catch (e) {
    token = /--waive-field-budget ([a-f0-9]{64})/.exec((e as Error).message)?.[1] ?? (e as Error).message;
  }
  expect(token, "waiver token").not.toBe("");
  expect(calls().some((c) => c.includes("create"))).toBe(false);

  writeFileSync(join(t.f.root, "fail-audience-create"), "");
  let message = "";
  try {
    decideGate(t.f, ref, { gate: "A", decision: "approved", waiveFieldBudget: token });
  } catch (e) {
    message = (e as Error).message;
  }
  expect(message).toContain("audience service unavailable");
  for (let i = 0; i < 11; i++) expect(message).toContain(`audf_${i}`);
  expect(JSON.stringify(readEvents(t.f, ref))).toContain("setupPartial");
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  expect(loadSetup(t.f, ref)).toBeNull();

  rmSync(join(t.f.root, "fail-audience-create"));
  // Without the flag: the gate lists the fields, so approving that list accepts exactly those.
  approveShown(t.f, ref);
  expect(loadApproval(t.f, ref, "A")?.acceptedByYes?.map((x) => x.kind)).toEqual(["field_budget"]);
  expect(loadApproval(t.f, ref, "A")?.fieldBudgetWaiver).toMatchObject({ limit: 5, token });
  expect(loadApproval(t.f, ref, "A")?.fieldBudgetWaiver?.playFields).toHaveLength(6);
  expect(calls().filter((c) => c[1] === "fields" && c[2] === "create")).toHaveLength(11);
  expect(Object.keys(loadSetup(t.f, ref)!.fields)).toHaveLength(11);
});

test("GREE-13 #5: an audience that exists under the same name is reused only when its filter is the reviewed one", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("symbolic");
  const original = readPrereqs(ref);
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  const firstAudiences = { ...loadSetup(t.f, ref)!.audiences };
  const created = creates().length;

  savePlay(t.f, { ...loadPlay(t.f, ref), stage: "gate_a", status: "gate" });
  const changed = structuredClone(original);
  changed.audiences[0].filter = changed.audiences[0].filter.replace(/=.*$/, `=${ref.id}:held:needs_review`);
  writePrereqs(ref, changed);
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/won't change a saved audience[\s\S]*saved filter differs[\s\S]*--update-audience audseg_/);
  expect(creates()).toHaveLength(created);
  expect(isGateApproved(t.f, ref, "A")).toBe(false);

  writePrereqs(ref, original);
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(loadSetup(t.f, ref)!.audiences).toEqual(firstAudiences);
  expect(creates()).toHaveLength(created);
});

test("an audience on a later page of Clay's list is reused, not created a second time (ORCHID-603)", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("paged");
  fakeWorkspace();
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  const first = { ...loadSetup(t.f, ref)!.audiences };
  const created = creates().length;
  const store = join(t.f.root, "audiences.json");
  const audiences = JSON.parse(readFileSync(store, "utf8")) as Array<{ entityType: string }>;
  expect(audiences.length).toBeGreaterThan(0);
  const unrelated = ["people", "companies"].map((entityType) => ({ id: `audseg_other_${entityType}`, name: "Someone else's", entityType, filter: {} }));
  writeFileSync(store, JSON.stringify([...unrelated, ...audiences]));
  writeFileSync(join(t.f.root, "page-by-one"), "");

  savePlay(t.f, { ...loadPlay(t.f, ref), stage: "gate_a", status: "gate" });
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(loadSetup(t.f, ref)!.audiences).toEqual(first);
  expect(creates()).toHaveLength(created);
});

test("GREE-13 #12: currency is not a prerequisite data type, so Plan refuses it instead of Gate A failing mid-write", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("currency");
  const field = { entityType: "companies", name: "[GREENWARE] Pipeline Value", dataType: "currency", purpose: "open pipeline" };
  expect(Prereqs.safeParse({ fields: [field] }).success).toBe(false);
  writePrereqs(ref, { ...readPrereqs(ref), fields: [...readPrereqs(ref).fields, field] });
  expect(validateStage("plan", playDir(t.f, ref), t.f.config, `acme/${ref.id}`).join("\n")).toMatch(/currency|prereqs/i);
  expect(readFileSync(join(PACKAGE_ROOT, "prompts", "stages", "plan.md"), "utf8")).not.toContain("currency");
});

/** Approve Gate A, let Build and Verify run, and stand at Gate B. */
async function toGateB(ref: PlayRef): Promise<void> {
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
}

test("GREE-12 #6: an unreadable answers.jsonl line is skipped and named, and never blocks an approval", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("answers");
  const file = join(clientDir(t.f, "acme"), "answers.jsonl");
  const good = { key: "icp.band", answer: "100-500", source: "client", evidence: "", play: "acme/earlier", at: "2026-11-01T00:00:00.000Z" };
  writeFileSync(file, `${JSON.stringify(good)}\n{not json\n`);
  expect(readAnswers(t.f, "acme")).toEqual({ answers: [good], skipped: [`${file}:2`] });
  await toGateB(ref);
  decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "publish", status: "ready" });
  expect(loadPlay(t.f, ref).statusMessage).toContain(`${file}:2`);
  expect(readFileSync(join(clientDir(t.f, "acme"), "answers.md"), "utf8")).toContain("icp.band");
}, 30_000);

test("GREE-12 #6: a precedent failure at Gate B is reported but doesn't strand the approved play", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("precedent");
  await toGateB(ref);
  mkdirSync(join(clientDir(t.f, "acme"), "answers.md"));
  decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "publish", status: "ready" });
  expect(loadPlay(t.f, ref).statusMessage).toContain("precedent not recorded");
  expect(JSON.stringify(readEvents(t.f, ref))).toContain("precedentFailed");
  expect(isGateApproved(t.f, ref, "B")).toBe(true);
}, 30_000);

// ORCHID-451: with fields and no audiences, reconcilePending is Gate A's first contact with Clay.
test("Gate A with a shared workspace refuses before reading back a pending field, and approves nothing", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("shared");
  const calls = fakeWorkspace();
  const prereqs = readPrereqs(ref);
  const fld = prereqs.fields[0];
  writePrereqs(ref, { ...prereqs, audiences: [], records: [], existingTables: [] });
  addResource(t.f, loadClient(t.f, "acme"), { kind: "field", id: `pending:field:${fld.name}`, name: fld.name, entityType: fld.entityType, pending: true, play: refString(ref), stage: "gate_a", createdAt: "2026-01-01", mode: "live" });
  addClient(t.f, { id: "beta", name: "Beta", clayWorkspaceId: "ws_demo" });

  // applySetup directly: with no audiences, reconcilePending is Gate A's first contact with Clay.
  let message = "";
  try {
    applySetup(t.f, ref, "hash");
  } catch (e) {
    message = (e as Error).message;
    expect((e as Error).constructor.name).toBe("ClayUnavailableError");
  }
  expect(message).toContain("exit 78");
  expect(message).toContain("already pinned to client beta");
  expect(calls()).toEqual([]);
  expect(loadResources(t.f, loadClient(t.f, "acme"))).toMatchObject([{ pending: true, name: fld.name }]);
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  expect(loadSetup(t.f, ref)).toBeNull();
});

test("Gate A doesn't use a field or an audience by its name after a person said that it isn't the play's (ORCHID-787)", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("theirs");
  const calls = fakeWorkspace();
  const client = loadClient(t.f, "acme");
  const prereqs = readPrereqs(ref);
  const fld = prereqs.fields[0];
  const plan = (audiences: unknown[] = []) => writePrereqs(ref, { ...prereqs, fields: audiences.length ? prereqs.fields : [fld], audiences, records: [], existingTables: [], signals: [] });
  const said = (kind: "field" | "audience", name: string, entityType: string, more: object) => {
    const args = kind === "field" ? ["audiences", "fields", "create", "--entity-type", entityType, "--name", name, "--data-type", fld.dataType] : ["audiences", "create", "--entity-type", entityType, "--name", name];
    appendFileSync(join(clientDir(t.f, "acme"), "ledger.jsonl"), `${JSON.stringify({ ts: "2026-12-01T12:00:00.000Z", play: refString(ref), stage: "gate_a", mode: "live", args, class: "schema", exitCode: 81, callId: `c-${kind}`, unanswered: true })}\n${JSON.stringify({ phase: "resolved", callId: `c-${kind}`, ts: "2026-12-01T12:10:00.000Z", outcome: "did-not-happen", by: "pat", ...more })}\n`);
  };
  const theirs = (createdAt?: string) => writeFileSync(join(t.f.root, "fields.json"), JSON.stringify([{ id: "audf_theirs", name: fld.name, entityType: fld.entityType, dataType: fld.dataType, ...(createdAt ? { createdAt } : {}) }]));
  const writes = () => calls().filter((c) => c.includes("create") || c.includes("update"));
  plan();
  theirs("2026-12-01T12:00:01.000Z");
  said("field", fld.name, fld.entityType, { not: ["audf_theirs"] });
  const way = `gw reject ${refString(ref)} --gate A --to plan --comment "give the field another name"`;
  expect(() => applySetup(t.f, ref, "hash")).toThrow(`Clay's field ${JSON.stringify(fld.name)} (audf_theirs) isn't this play's, as a person recorded with gw client resolve-call. So Gate A doesn't use it for the field of that name in the plan. No prerequisites were created. Have Plan use another name: ${way}`);
  expect([writes(), loadSetup(t.f, ref), isGateApproved(t.f, ref, "A")]).toEqual([[], null, false]);

  // An answer an earlier gw took says nothing of what Clay showed: what was there from the create until the answer isn't used either.
  const lines = readFileSync(join(clientDir(t.f, "acme"), "ledger.jsonl"), "utf8");
  writeFileSync(join(clientDir(t.f, "acme"), "ledger.jsonl"), lines.replace(',"not":["audf_theirs"]', ""));
  expect(() => applySetup(t.f, ref, "hash")).toThrow("so it may not be this play's");
  // The client's own field from long before, and one Greenware made since, are used as ever.
  theirs("2025-01-01T00:00:00.000Z");
  applySetup(t.f, ref, "hash");
  expect(loadSetup(t.f, ref)!.fields).toEqual({ [fld.name]: "audf_theirs" });
  expect(answersInTheWay(t.f, ref)).toBeNull();
  writeFileSync(join(clientDir(t.f, "acme"), "ledger.jsonl"), lines);
  // Said after Gate A had put it into the setup: Build doesn't start with it.
  expect(answersInTheWay(t.f, ref)).toContain(`The approved setup uses it, and the play could change it or write into it. Have Plan use another name: gw reopen ${refString(ref)} --gate A --comment "give the field another name"`);
  addResource(t.f, client, { kind: "field", id: "audf_theirs", name: fld.name, entityType: fld.entityType, play: "acme/other", stage: "gate_a", createdAt: "2026-12-05", mode: "live" });
  applySetup(t.f, ref, "hash");
  expect(answersInTheWay(t.f, ref)).toBeNull();

  const a = prereqs.audiences[0];
  plan([a]);
  writeFileSync(join(t.f.root, "audiences.json"), JSON.stringify([{ id: "audseg_theirs", name: a.name, entityType: a.entityType, filter: a.filter, createdAt: "2026-12-01T12:00:01.000Z" }]));
  said("audience", a.name, a.entityType, { not: ["audseg_theirs"] });
  expect(() => applySetup(t.f, ref, "hash")).toThrow(`(audseg_theirs) isn't this play's, as a person recorded with gw client resolve-call. So Gate A doesn't use it for the audience of that name`);
  expect(writes()).toEqual([]);
});

for (const [what, query, filter] of [
  ["a full filter", "count from companies where domain = 'acme.com'", { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "domain", dataPath: ["domain"], operator: "Equal", value: "acme.com", entityType: "ACCOUNT" }] }],
  ["a short filter on a field of the plan", undefined, "field:[GREENWARE] Tier=Tier 1"],
] as const) {
  test(`--use for an audience of the plan with ${what}: taken with the filter the create asked for, refused with another one`, async () => {
    t = tempFactory({ gold: true });
    const ref = await atGate("named");
    fakeWorkspace();
    const prereqs = readPrereqs(ref);
    const { id: _id, ...base } = prereqs.audiences[0];
    const field = { ...prereqs.fields[0], name: "[GREENWARE] Tier", entityType: base.entityType, dataType: "text" };
    const a = { ...base, query, filter };
    writePrereqs(ref, { ...prereqs, fields: [field], audiences: [a], records: [], existingTables: [], signals: [] });
    writeFileSync(join(t.f.root, "lose-the-answer"), "");
    expect(() => applySetup(t.f, ref, "hash")).toThrow("the connection dropped");
    const call = readLedger(t.f, "acme").calls.find((c) => c.args.slice(0, 2).join(" ") === "audiences create")!.callId!;
    const path = join(t.f.root, "audiences.json");
    const made = readFileSync(path, "utf8");
    const [row] = JSON.parse(made);
    writeFileSync(path, JSON.stringify([{ ...row, filter: { type: "GroupOp", combinationMode: "Or", items: [] } }]));
    const answer = () => recordAnswer(t.f, "acme", call, "happened", { by: "pat", use: row.id });
    expect(answer).toThrow(/its filter isn't the one the create asked for\. Greenware doesn't use it\.[^]*\n {2}- any of:\n {2}\+ all of:\n[^]*Nothing was recorded/);
    expect(readLedger(t.f, "acme").calls.find((c) => c.callId === call)!.resolution).toBeUndefined();
    // Clay may answer with the keys in another order: compared as filters, not as text.
    const turned = (x: unknown): unknown => (Array.isArray(x) ? x.map(turned) : x && typeof x === "object" ? Object.fromEntries(Object.entries(x).reverse().map(([k, v]) => [k, turned(v)])) : x);
    writeFileSync(path, JSON.stringify([{ ...row, filter: turned(row.filter) }]));
    expect(answer().tells).toMatch(new RegExp(`\\(${row.id}\\), created .* UTC, \\d+ seconds? (after|before) the call was sent\\. If that isn't`));
  });
}

test("an audience Gate A took by its name, then said not to be the play's: Build doesn't start with it, and the next step is Gate A (ORCHID-787)", async () => {
  t = tempFactory({ gold: true });
  const ref = await atGate("late");
  fakeWorkspace();
  const prereqs = readPrereqs(ref);
  const a = prereqs.audiences[0];
  writePrereqs(ref, { ...prereqs, audiences: [a], records: [], existingTables: [], signals: [] });
  writeFileSync(join(t.f.root, "lose-the-answer"), "");
  expect(() => applySetup(t.f, ref, "hash")).toThrow("the connection dropped");
  rmSync(join(t.f.root, "lose-the-answer"));
  applySetup(t.f, ref, "hash");
  const id = loadSetup(t.f, ref)!.audiences[a.name]!;
  expect(answersInTheWay(t.f, ref)).toBeNull();
  const call = readLedger(t.f, "acme").calls.find((c) => c.args.slice(0, 2).join(" ") === "audiences create")!.callId!;
  recordAnswer(t.f, "acme", call, "did-not-happen", { by: "pat" });

  const way = `gw reopen ${refString(ref)} --gate A --comment "give the audience another name"`;
  const why = `Clay's audience ${JSON.stringify(a.name)} (${id}) isn't this play's, as a person recorded with gw client resolve-call`;
  for (const stage of ["build", "verify"] as const) {
    const held = settleSaid(t.f, savePlay(t.f, { ...loadPlay(t.f, ref), stage, status: "ready" }));
    expect(held.status).toBe("blocked");
    expect(held.statusMessage).toContain(`${why}. The approved setup uses it, and the play could change it or write into it. Have Plan use another name: ${way}`);
    expect(nextStep(t.f, held)).toMatchObject({ action: "reopen", command: way, needsHuman: true, reason: expect.stringContaining(why) });
  }

  const env = { ...process.env, GW_HOME: t.f.root, GW_CLAY: "live", GW_RUNNER: "scripted", GW_NO_UPDATE_CHECK: "1", GW_NO_NOTICES: "1" };
  const retry = Bun.spawnSync(["bun", join(PACKAGE_ROOT, "src", "cli", "main.ts"), "retry", refString(ref)], { env });
  const printed = `${retry.stdout}${retry.stderr}`.replace(/\s+/g, " ");
  expect(printed).toContain(`→ ${way}`);
  expect(printed).not.toContain("→ gw retry");

  // One the plan names by its id was chosen for what it is: by a reviewed filter, or as an existing one.
  writePrereqs(ref, { ...prereqs, audiences: [{ ...a, id }], records: [], existingTables: [], signals: [] });
  expect(answersInTheWay(t.f, ref)).toBeNull();
  writePrereqs(ref, { ...prereqs, audiences: [a], records: [], existingTables: [], signals: [] });
  expect(answersInTheWay(t.f, ref)).toContain(why);

  // Nor is a way around the answer offered to a signal that would watch it.
  const setup = readFileSync(join(playDir(t.f, ref), "setup.json"), "utf8");
  rmSync(join(playDir(t.f, ref), "setup.json"));
  const watch = ["signals", "create", "--type", "News", "--input", JSON.stringify({ audienceId: id })];
  expect(personActionDenial(t.f, ref, ["signals", "create"], watch)).toBe(`Refusing signals create: its --input watches audience ${id}, and a person recorded that it isn't ${refString(ref)}'s. If you checked in Clay that it's the client's and you mean to watch it, see --acknowledge-unowned in gw help action.`);
  expect(personActionDenial(t.f, ref, ["signals", "create"], watch, [id])).toBeNull();

  // A damaged setup.json is named, with what to do.
  writeFileSync(join(playDir(t.f, ref), "setup.json"), setup.slice(0, 40));
  const damaged = settleSaid(t.f, savePlay(t.f, { ...loadPlay(t.f, ref), stage: "build", status: "ready" }));
  expect([damaged.status, damaged.statusMessage]).toEqual(["blocked", expect.stringContaining("setup.json isn't valid JSON (cut short, or edited by hand?), so Greenware can't tell what the play uses in Clay. Restore it from git")]);

  // Without a copy the file goes, as the written steps have it. The answer is in the ledger, so Gate A still goes by it.
  rmSync(join(playDir(t.f, ref), "setup.json"));
  expect(() => applySetup(t.f, ref, "hash")).toThrow(`${why}. So Gate A doesn't use it for the audience of that name in the plan.`);
});
