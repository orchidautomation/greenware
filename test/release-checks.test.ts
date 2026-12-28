/**
 * The last checks before a release (scripts/release-checks.ts), on a stand-in for live Clay: what they refuse, what they
 * keep, what they remove, and what each answer of Clay's makes them say. Part A's own runs need a Mac and minutes.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { addClient, initFactory, loadFactory } from "../src/core/factory.ts";
import { main, parseArgs, standing } from "../scripts/release-checks.ts";
import { type Idle, ownCost, verdictOf } from "../scripts/release-checks/balance.ts";
import { Made, refusal, shown } from "../scripts/release-checks/clay.ts";
import { CHECKS_A, CRON_MARK, cronLines, notThisBuild, sleepMeter, withoutOurs } from "../scripts/release-checks/part-a.ts";
import { CHECKS_B, leaf, price, yesNoSides } from "../scripts/release-checks/part-b.ts";
import { CHECKS_C, handedOn, MOST_CREDITS, type Waits, whereIs } from "../scripts/release-checks/part-c.ts";
import { type BalanceRun, exitCode, type Io, NotRun, Recorder, type Report, scrub, shape, StopPart, when } from "../scripts/release-checks/record.ts";
import { endShell } from "./helpers.ts";

setDefaultTimeout(180_000);
const WS = "ws_kestrel1";
const was = process.env.GW_CLAY_BIN;
let dir: string;
let out: string;
let state: string;
let server: ReturnType<typeof Bun.serve>;

const read = () => JSON.parse(readFileSync(state, "utf8"));
/** A new Clay, as `is` in test/fake-clay-release.ts explains it, and nothing remembered of the last one. */
function clay(is: Record<string, unknown> = {}): void {
  rmSync(join(dir, "keep"), { recursive: true, force: true });
  rmSync(out, { recursive: true, force: true });
  const others = Array.from({ length: Number(is.others ?? 0) }, (_, i) => ({ id: `wf_theirs${i + 1}`, name: "Ptarmigan nurture", publishedSnapshotId: "snap_theirs1", triggers: [], nodes: [], runs: [], rows: [], snapshots: { snap_theirs1: [{ id: "wfn_1", name: "Look up", nodeType: "tool", tools: [{ toolType: "clay_action", actionKey: "salesforce-lookup-via-soql" }], nodeConfig: { ptarmigan_tier: { mode: "Ptarmigan" } } }] } }));
  writeFileSync(state, JSON.stringify({ workspace: WS, seq: 0, balance: 500, calls: [], workflows: others, requests: [], audiences: [], server: `http://127.0.0.1:${server.port}`, is }));
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "gw-release-checks-"));
  out = join(dir, "out");
  const f = initFactory(join(dir, "factory"), { runner: "headless", clay: "live" });
  addClient(f, { id: "kestrel", name: "Kestrel", domain: "kestrel.example", clayWorkspaceId: WS });
  mkdirSync(join(f.root, "clients", "kestrel", ".clay"), { recursive: true });
  state = join(f.root, "clients", "kestrel", ".clay", "fake.json");
  process.env.GW_CLAY_BIN = join(import.meta.dir, "./fake-clay-release.ts");
  // Clay's side of a webhook: a post starts a run when the trigger is live, or when this Clay ignores that.
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const s = read();
      const w = s.workflows.find((x: { id: string }) => req.url.endsWith(x.id));
      const status = w.triggers[0].status;
      const { check } = (await req.json()) as { check: string };
      const answer = s.is.http?.[status];
      const run = { runId: `wfr_hook${++s.seq}`, status: "completed", createdAt: new Date().toISOString(), actionCreditsUsed: s.is.chargesMore ?? s.is.codeCost ?? 0, steps: s.is.noSteps?.includes(check.split("-")[0]) ? [] : [{ stepId: "wfrs_1a2b", nodeId: "wfn_hook1", status: "completed", stepOutputs: { check } }], listedAt: Date.now() + (s.is.runLateMs?.[check.split("-")[0]!] ?? 0), blankUntil: Date.now() + (s.is.blankMs?.[check.split("-")[0]!] ?? 0) };
      if (answer) return new Response(null, { status: answer, headers: { location: "https://login.example" } });
      if (status === "live" || (status === "paused" && s.is.runsPaused) || (status === "draft" && s.is.runsDrafts)) w.runs.unshift(run);
      else if (status === "paused" && s.is.resumeRuns) (w.queued ??= []).push(run);
      writeFileSync(state, JSON.stringify(s));
      return Response.json({ ok: true });
    },
  });
  clay();
});
afterEach(() => {
  server.stop(true);
  if (was === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = was;
  rmSync(dir, { recursive: true, force: true });
});

/** A person at the keyboard: the first pattern that fits the question gives the answer, else yes. What an earlier check printed is no part of it. */
function person(answers: [RegExp, string | null][] = []): Io & { screen: string } {
  const io = {
    isTerminal: true,
    screen: "",
    say(line = "") {
      io.screen += `${line}\n`;
    },
    async ask(question: string) {
      io.screen += question;
      const since = io.screen.slice(-3_000);
      // Only the check it belongs to: the one before may have put a client's whole page on the screen.
      const asked = since.split("Run this?").slice(-2).join("Run this?").split("\n── ").at(-1)!;
      const a = answers.find(([re]) => re.test(asked));
      return a ? a[1] : /type the client's name/.test(question) ? "Kestrel" : "yes";
    },
  };
  return io;
}
const STILL: Idle = { reads: 0, every: 5 };
const go = async (part: "b" | "c", io = person(), waits: Partial<Waits> = {}, more: string[] = [], idle: Partial<Idle> = {}) => ({ code: await main([part, "--client", "kestrel", "--factory", join(dir, "factory"), ...more], { io, out, keep: join(dir, "keep"), idle: { ...STILL, ...idle }, waits: { appear: 3_000, absent: 150, every: 20, settle: 0, ...waits } }), io });
const saved = (): Report => JSON.parse(readFileSync(join(out, "results.json"), "utf8"));
const verdicts = () => Object.fromEntries(saved().results.map((r) => [r.id, r.verdict]));
const why = (id: string) => saved().results.find((r) => r.id === id)!.why;
/** For a B10 that should have passed: why it didn't, and every command that failed. */
const notPassed = () => saved().results.filter((r) => r.id === "B10" || r.ran.some((x) => x.exitCode !== 0)).map((r) => `${r.id} ${r.verdict}: ${r.why} ${r.ran.filter((x) => x.exitCode !== 0).map((x) => `[${x.command}: exit ${x.exitCode}, ${x.answer}]`).join(" ")}`).join("\n");
const sent = (word: string) => (read().calls as string[][]).filter((c) => c.join(" ").includes(word));

test("nothing is sent until a person types the client's name, and never to another workspace", async () => {
  const wrong = await go("c", person([[/type the client's name/, "kestrl"]]));
  expect(wrong.code).toBe(2);
  expect(wrong.io.screen).toContain(`Kestrel Freight (${WS})`);
  expect(wrong.io.screen).toContain(`LIMIT: ${MOST_CREDITS} credits by Clay's own prices`);
  const closed = await go("b", person([[/type the client's name/, null]]));
  expect(closed.code).toBe(2);
  expect(read().calls).toEqual([["whoami"], ["whoami"]]);

  clay();
  writeFileSync(state, JSON.stringify({ ...read(), workspace: "ws_other1" }));
  const other = await go("c");
  expect([other.code, other.io.screen.includes("is pinned to"), read().calls.length]).toEqual([2, true, 1]);
  expect(existsSync(join(out, "results.json"))).toBe(false);

  const nobody = person();
  nobody.isTerminal = false;
  clay();
  expect([(await go("b", nobody)).code, read().calls.length]).toEqual([2, 0]);
});

test("Part B on a Clay that behaves: every check settles, only reads are sent, and no name or record is kept", async () => {
  clay({ others: 1 });
  const { code, io } = await go("b");
  expect(verdicts()).toEqual({ B1: "pass", B2: "pass", B3: "pass", B4: "pass", B5: "pass", B6: "pass", B7: "pass", B8: "pass", B9: verdicts().B9!, B10: "pass", B11: "pass", B12: "pass" });
  expect(why("B11")).toBe("Blanks match not_in: all 10 companies counted, 5 of them with the field blank.");
  expect(code).toBe(verdicts().B9 === "pass" ? 0 : 3);
  for (const word of ["create", "update", "publish", "delete", "approve"]) expect(sent(word)).toEqual([]);
  const file = readFileSync(join(out, "results.json"), "utf8");
  for (const secret of ["Robin", "Quill", "robin@", "Ptarmigan", "ptarmigan", "Kestrel", "kestrel", "005SIM", "006SIM", "8801", "aa_9z8y7", "tier", WS, "Freight_New"]) expect([secret, file.includes(secret)]).toEqual([secret, false]);
  expect(statSync(join(out, "results.json")).mode & 0o777).toBe(0o600);
  // Each command of the script's is on screen, whole, before the question that sends it.
  const byGw = (read().byGw ?? []) as string[];
  for (const call of (read().calls as string[][]).filter((c) => !byGw.includes(JSON.stringify(c)))) expect(io.screen).toContain(`$ ${shown(call).replace('"Ptarmigan deal"', '"<value 1>"').replace('"Ptarmigan stage 1"', '"<value 2>"')}`);
});

test("Part B says what a different Clay means: blank IDs empty the answer, and queries that cost are seen", async () => {
  clay({ blanksEmpty: true, queryCost: 2 });
  const { io } = await go("b", person([[/audiences|users|claygents|functions/, "no"]]));
  expect([verdicts().B2, why("B2")]).toEqual(["fail", "Blank IDs empty the answer: nothing came back until the inner query left blanks out."]);
  expect(io.screen).toContain("NOT FREE: Clay's catalog prices one query at 2.");
  expect([verdicts().B10, why("B10")]).toEqual(["fail", expect.stringContaining("Clay charged 14 data and 0 action credits for Salesforce queries of Part B on this commit, by its own answers to them.")]);
  // A no skips that check alone.
  expect([verdicts().B4, why("B4")]).toEqual(["couldn't tell", "Not run: you didn't say yes."]);
});

test("Part B says so when not_in loses the records with a blank field", async () => {
  clay({ blanksLeftOut: true });
  await go("b", person([[/soql_query|app-accounts|users|claygents|functions/, "no"]]));
  expect([verdicts().B11, why("B11")]).toEqual(["fail", "Blanks do NOT match not_in: 5 of 10 companies counted, without the 5 whose field is blank."]);
  expect(sent(" not in ")).toEqual([]);
  expect(sent('not_in ("greenware-check-held-by-nobody")').length).toBe(1);
});

/** One check of Part B alone. */
const alone = async (id: string) => (await go("b", person(), {}, ["--only", id]), [verdicts()[id], why(id)]);

test("B4 passes when the owner's ID sits on companies instead of deals, and says that reps reads deals only", async () => {
  clay({ ownerOn: "companies" });
  expect(await alone("B4")).toEqual(["pass", "The owner's ID sits on companies, not on deals: one field, and 2 of 2 companies carry it under fields. gw client reps reads owners from deals only, so it lists none for this client."]);
  clay({ ownerOn: "nowhere" });
  expect(await alone("B4")).toEqual(["fail", "No deal field and 0 company fields could hold the owner's ID; #369 needs exactly one."]);
});

test("B5 reads on until a Clay user is linked, and nobody linked says nothing about Clay", async () => {
  const linked = [{ source: "salesforce", externalId: "005SIM000000001AAA" }];
  const none = Array.from({ length: 6 }, () => []);
  clay({ users: [...none, "gone", linked, linked] });
  expect(await alone("B5")).toEqual(["pass", "One of the 7 Clay users read, of 9 listed, is linked to a CRM owner. 1 of the 9 listed is gone from Clay and was skipped."]);
  expect(sent("external-ids").length).toBe(8);
  clay({ users: none });
  expect(await alone("B5")).toEqual(["couldn't tell", "None of the 6 Clay users read, of 6 listed, is linked to a CRM owner, so this says nothing about Clay's answer for one who is."]);
  // It ends somewhere, also in a big workspace.
  clay({ users: [...Array.from({ length: 60 }, () => []), linked] });
  expect(await alone("B5")).toEqual(["couldn't tell", expect.stringContaining("None of the 50 Clay users read, of 61 listed,")]);
  // An answer gw can't read is what fails it.
  for (const odd of [null, [{ source: "salesforce", id: "005SIM000000001AAA" }]]) {
    clay({ users: [[], odd] });
    expect(await alone("B5")).toEqual(["fail", "Clay's answer about a user has another shape than gw reads."]);
  }
}, 60_000);

test("B6 counts by a date field that some companies hold, and needs yes and no to be everybody", async () => {
  clay({ dates: { audf_old1: 0, audf_since1: 9, audf_since2: 4 } });
  expect(await alone("B6")).toEqual(["pass", "All three types were accepted, and each set adds up to the 10 companies."]);
  expect([sent('"key":"audf_old1"').length, sent('"key":"audf_since1"').length, sent("audf_since2").length]).toEqual([0, 3, 0]);
  clay({ dates: { audf_old1: 0 } });
  expect(await alone("B6")).toEqual(["couldn't tell", "Nothing was refused, but no company holds a date field, so not every type was tested."]);
});

test("B7 reads until it finds an agent with a tool, up to all of them", async () => {
  const none = [false, false, false, false, false, false];
  clay({ agents: [...none, true, true] });
  expect(await alone("B7")).toEqual(["pass", "All 1 tool keys are in gw's copy of Clay's action list."]);
  expect(sent("claygents get").length).toBe(7);
  clay({ agents: none });
  expect(await alone("B7")).toEqual(["couldn't tell", "None of the 6 Claygents read has an integration tool, so no key was seen."]);
  expect(sent("claygents get").length).toBe(6);
});

test("B7 skips an agent that is gone from Clay, says so, and judges on the rest", async () => {
  clay({ agents: ["gone", false, "gone", true] });
  expect(await alone("B7")).toEqual(["pass", "All 1 tool keys are in gw's copy of Clay's action list. 2 of the 4 listed are gone from Clay and were skipped."]);
  clay({ agents: ["gone", false] });
  expect(await alone("B7")).toEqual(["couldn't tell", "None of the 1 Claygents read has an integration tool, so no key was seen. 1 of the 2 listed is gone from Clay and was skipped."]);
  clay({ agents: ["gone", "gone"] });
  expect(await alone("B7")).toEqual(["couldn't tell", "No Claygent could be read. 2 of the 2 listed are gone from Clay and were skipped."]);
  // A key gw doesn't know fails it, also when Clay can't show another one.
  clay({ agents: ["busy", "strange"] });
  expect(await alone("B7")).toEqual(["fail", "1 of 1 tool keys aren't in gw's copy of Clay's action list."]);
  // Any other error settles nothing, also beside an agent with a tool.
  clay({ agents: ["gone", "busy", true] });
  expect(await alone("B7")).toEqual(["couldn't tell", expect.stringContaining("Clay gave no usable answer")]);
});

test("B8 knows a published function by what Clay calls it, in either form of its id, and a table function is none", async () => {
  const table = { id: "t_theirs1", kind: "table_function", name: "Ptarmigan table" };
  const steps = ["pass", "All 1 tool steps say what they run; 0 of 1 steps are in the draft too. Functions read: 1 of 1."];
  // The bare id is what live Clay lists.
  for (const id of ["wf_theirs1", "workflow:wf_theirs1"]) {
    clay({ others: 1, functions: [table, { id, kind: "workflow_function", name: "Ptarmigan check" }] });
    expect([id, ...(await alone("B8"))]).toEqual([id, ...steps]);
    // `workflows get` finds a workflow only by its bare id.
    expect(sent("workflows get")).toEqual([["workflows", "get", "wf_theirs1"]]);
  }
  clay({ others: 1, functions: [table, { ...table, id: "function:t_theirs2" }] });
  expect(await alone("B8")).toEqual(["couldn't tell", "This client has no published workflow function."]);
  expect(sent("workflows get")).toEqual([]);
});

test("B8 reads on until a function has a tool step, skips one that is gone, and names how many it read", async () => {
  /** Three functions and one that is gone. The first `plain` of them have a code step only. */
  const functions = ["wf_theirs1", "wf_gone1", "wf_theirs2", "wf_theirs3"].map((id) => ({ id, kind: "workflow_function", name: "Ptarmigan check" }));
  const world = (plain: number, is: Record<string, unknown> = {}) => {
    clay({ others: 3, functions, ...is });
    const s = read();
    for (const w of s.workflows.slice(0, plain)) w.snapshots.snap_theirs1 = [{ id: "wfn_1", name: "Tidy", nodeType: "code" }];
    writeFileSync(state, JSON.stringify(s));
  };
  const opened = (what: string) => sent(what).map((c) => c[3]);
  world(1);
  expect(await alone("B8")).toEqual(["pass", "All 1 tool steps say what they run; 0 of 1 steps are in the draft too. Functions read: 2 of 4. 1 of the 4 listed is gone from Clay and was skipped."]);
  expect([opened("workflows snapshots get"), opened("workflows graph get")]).toEqual([["wf_theirs1", "wf_theirs2"], ["wf_theirs2"]]);
  world(3);
  expect(await alone("B8")).toEqual(["couldn't tell", "The snapshots show 3 steps, but none is a tool step. Functions read: 3 of 4. 1 of the 4 listed is gone from Clay and was skipped."]);
  expect([opened("workflows snapshots get"), opened("workflows graph get")]).toEqual([["wf_theirs1", "wf_theirs2", "wf_theirs3"], []]);
  // One nobody finished is no failure, wherever it stands on the list; with nothing else there, nothing is settled.
  const unfinished = (n: number, is: Record<string, unknown> = {}) => {
    world(0, is);
    const s = read();
    for (const w of s.workflows.slice(0, n)) w.publishedSnapshotId = null;
    writeFileSync(state, JSON.stringify(s));
  };
  unfinished(2);
  expect(await alone("B8")).toEqual(["pass", "All 1 tool steps say what they run; 0 of 1 steps are in the draft too. Functions read: 1 of 4. 1 of the 4 listed is gone from Clay and was skipped. 2 of the 4 listed have no published snapshot and were skipped."]);
  unfinished(3, { functions: functions.filter((f) => f.id !== "wf_gone1") });
  expect(await alone("B8")).toEqual(["couldn't tell", "No function could be read. 3 of the 3 listed have no published snapshot and were skipped."]);
  world(0);
  const empty = read();
  empty.workflows[0].snapshots.snap_theirs1 = [];
  writeFileSync(state, JSON.stringify(empty));
  expect(await alone("B8")).toEqual(["fail", expect.stringContaining("The snapshot came back without steps. Functions read: 1 of 4.")]);
  world(0, { functions: functions.slice(1, 2) });
  expect(await alone("B8")).toEqual(["couldn't tell", "No function could be read. 1 of the 1 listed is gone from Clay and was skipped."]);
});

/** B12 alone, with a yes to all it asks. */
const counts = () => go("b", person(), {}, ["--only", "B12"]);
const AGREE = 'On a yes/no field, everybody who isn\'t a yes counted by = false, != true, is_null; nobody counted by = false and is_not_null; only the yes counted by is_not_null. On a text field, blank counted by != "x": yes, is empty: yes.';
const PASSES = "Each filter that #355 and #359 use counts a blank in live Clay as it does in simulated Clay.";
/** What B12 says of a dropdown, each answer for itself. */
const PAIR = "NotEqual null and NotEqual <value>, the two together, as #355 asks: Clay";
const D = {
  pair: `${PAIR} counts only those with another value, so it leaves out the blanks`,
  notNull: "NotEqual null: Clay accepts it and counts only the filled ones, so it leaves out the blanks",
  isNull: "Equal null: Clay accepts it and counts only the blank ones",
  alone: "NotEqual <value> alone: Clay keeps the blanks",
};
const ON = "On a dropdown (select field): ";
const SELECT = " On a select field, live Clay takes Equal, NotEqual, NotEmpty, Empty, though its reference lists Equal and NotEqual alone of these.";
/** The count by NotEqual <value> alone. */
const ALONE = `"items":[${JSON.stringify(leaf("kestrel_stage", "NotEqual", "Ptarmigan deal"))}]`;

test("B12 says whether live Clay counts blanks as simulated Clay does, and names the filter that differs", async () => {
  clay();
  const { io } = await counts();
  expect([verdicts().B12, why("B12")]).toEqual(["pass", `${ON}${D.pair}. ${D.notNull}. ${D.isNull}. ${D.alone}. ${PASSES} ${AGREE}${SELECT}`]);
  expect(io.screen).toContain("Clay's help names no cost for these reads, and this hasn't been tried live. B10 compares the balance.\n  $ clay audiences fields list --entity-type people");
  // The counts are for the person: the file holds the pattern, and neither a field's name nor a count.
  expect(io.screen).toContain("Yes/no field: 10 companies, = true 3, = false 7, != true 7, is_null 7, is_not_null 3, = false and is_not_null 0");
  const kept = JSON.stringify(saved().results.find((r) => r.id === "B12")!.ran);
  expect(kept).toContain("where <field> = false and <field> is_not_null");
  for (const secret of ["audf_vip1", "kestrel_tier", "first_name", "VIP", '\\"count\\":1', '\\"count\\":2', '\\"count\\":3']) expect([secret, kept.includes(secret)]).toEqual([secret, false]);

  const differs = {
    // A Clay that tells a stored no from a blank.
    "= false": ["= false on a yes/no field: live Clay counts something else, simulated Clay everybody who isn't a yes", { yesNo: { "= false": -5 } }],
    "!= true": ["!= true on a yes/no field: live Clay counts something else, simulated Clay everybody who isn't a yes", { yesNo: { "!= true": -5 } }],
    "= false and is_not_null": ["= false and is_not_null on a yes/no field: live Clay counts something else, simulated Clay nobody", { yesNo: { "= false and is_not_null": 2 } }],
    is_not_null: ["is_not_null on a yes/no field: live Clay counts something else, simulated Clay only the yes", { yesNo: { is_not_null: 2 } }],
    is_null: ["is_null on a yes/no field: live Clay counts something else, simulated Clay everybody who isn't a yes", { yesNo: { is_null: -2 } }],
    "!=": ['!= "x" on a text field: live Clay leaves out the blank records, simulated Clay counts them', { blanks: { "!=": false } }],
  } as const;
  for (const [filter, [says, is]] of Object.entries(differs)) {
    clay({ tier: 6, ...is });
    await counts();
    expect([filter, verdicts().B12, why("B12").startsWith(`Live and simulated Clay differ on ${says}. `)]).toEqual([filter, "fail", true]);
    expect(saved().results.find((r) => r.id === "B12")!.answer).toEndWith(` Elsewhere simulated Clay differs from live Clay: ${says.split(":")[0]}.`);
  }
  // Every refused filter is named, and what that leaves open.
  const refused = (f: string) => `${f} on a yes/no field: live Clay refuses it (exit 2 validation_error), simulated Clay takes it`;
  clay({ refuses: "audf_vip1 != true" });
  await counts();
  expect([verdicts().B12, why("B12")]).toEqual(["fail", expect.stringContaining(`differ on ${refused("!= true")}. Not everything was compared: the rest of the yes/no field. `)]);
  clay({ refuses: "= false|!= true" });
  await counts();
  expect([verdicts().B12, why("B12")]).toEqual(["fail", expect.stringContaining(`differ on ${refused("= false")}; and on ${refused("!= true")}; and on ${refused("= false and is_not_null")}. Not everything was compared: the rest of the yes/no field.`)]);
});

test("B12 says which filters live Clay refuses on a select field, and only refusing what #355 needs fails", async () => {
  const cases = [
    [{ blank: 6, refuses: ["NotEmpty", "Empty"] }, "pass", "On a select field, live Clay takes Equal, NotEqual and refuses NotEmpty, Empty, as its reference says."],
    [{ blank: 6 }, "pass", "On a select field, live Clay takes Equal, NotEqual, NotEmpty, Empty, though its reference lists Equal and NotEqual alone of these."],
    [{ blank: 6, odd: true }, "pass", "alone of these. What NotEmpty counts there doesn't fit is_null."],
    [{ blank: 6, refuses: ["NotEqual"] }, "fail", "NotEqual <value> alone: Clay refuses it (exit 2 validation_error), and #355 needs it. The rest of the dropdown: Equal null: Clay accepts it and counts only the blank ones. "],
    [{ blank: 6, refuses: ["Equal", "Empty"], noValues: true, noRecord: true }, "couldn't tell", "takes NotEqual, NotEmpty and refuses Equal, Empty, but it gave no value to count by, so refusing Equal or NotEqual may be about the value."],
    // Only a blank counted differently is a difference.
    [{ blank: 6, skips: true }, "fail", "NotEqual <value> alone: Clay leaves out the blanks. Simulated Clay keeps them."],
  ] as const;
  for (const [select, verdict, says] of cases) {
    clay({ select });
    const { io } = await counts();
    expect([select, verdicts().B12, why("B12")]).toEqual([select, verdict, expect.stringContaining(says)]);
    expect(io.screen).toContain("  Select field: 10 companies, is_null ");
    const file = readFileSync(join(out, "results.json"), "utf8");
    for (const secret of ["kestrel", "Ptarmigan"]) expect([secret, file.includes(secret)]).toEqual([secret, false]);
  }
  expect(why("B12")).toStartWith(`${ON}NotEqual <value> alone: Clay leaves out the blanks. Simulated Clay keeps them. `);
  expect(sent("--filter").every((c) => c.includes("search-count") || c.includes("list"))).toBe(true);
});

test("B12 fails when a dropdown doesn't take what #355 needs, and says first what live Clay does", async () => {
  const [yes, no, open] = ["pass", "fail", "couldn't tell"];
  const no2 = "Clay refuses it (exit 2 validation_error)";
  const needs = ", and #355 needs it";
  const other = ", and #355 needs only those with another value";
  const ignored = "NotEqual null: Clay accepts it but ignores it: it counts everyone, so it keeps the blanks. Simulated Clay counts the filled ones";
  const says = (...x: string[]) => `${ON}${x.join(". ")}. `;
  const rest = (...x: string[]) => `The rest of the dropdown: ${x.join(". ")}. `;
  const untested = "Not everything was compared: on a select field, the two together, as #355 asks; NotEqual <value> alone: not answered, because ";
  const untold = "NotEqual null counts only the filled ones; Equal null counts only the blank ones; not answered: the two together, as #355 asks, NotEqual <value> alone.";
  // What B12 says first, and in a few words.
  for (const [select, verdict, first, answer] of [
    [{}, yes, `${says(D.pair, D.notNull, D.isNull, D.alone)}${PASSES}`, "the two together, as #355 asks, leave out the blanks; NotEqual null counts only the filled ones; Equal null counts only the blank ones; NotEqual <value> alone keeps the blanks."],
    [{ skips: true }, no, says("NotEqual <value> alone: Clay leaves out the blanks. Simulated Clay keeps them") + rest(D.pair, D.notNull, D.isNull), "NotEqual <value> alone leaves out the blanks."],
    [{ notNull: "everyone" }, no, says(`${PAIR} counts those with another value and the blanks${other}`, ignored) + rest(D.isNull, D.alone), "the two together, as #355 asks, count those with another value and the blanks; NotEqual null counts everyone;"],
    [{ notNull: "nobody" }, no, says(`${PAIR} counts nobody${other}`, "NotEqual null: Clay accepts it but counts nobody, filled or blank. Simulated Clay counts the filled ones"), "the two together, as #355 asks, count nobody; NotEqual null counts nobody;"],
    [{ notNull: "refused" }, no, says(`${PAIR} ${no2.slice(5)}${needs}`, `NotEqual null: ${no2}${needs}`) + rest(D.isNull, D.alone), "the two together, as #355 asks, are REFUSED; NotEqual null is REFUSED;"],
    [{ pair: "refused" }, no, says(`${PAIR} ${no2.slice(5)}${needs}`) + rest(D.notNull, D.isNull, D.alone), "the two together, as #355 asks, are REFUSED; NotEqual null counts only the filled ones;"],
    [{ pair: "odd" }, no, says(`${PAIR} counts something else${other}`), "the two together, as #355 asks, count something else;"],
    [{ isNull: "nobody" }, no, says("Equal null: Clay accepts it but counts nobody, filled or blank. Simulated Clay counts the blank ones") + rest(D.pair, D.notNull, D.alone), "Equal null counts nobody;"],
    // #355 has no use for Equal null, so a refusal is an answer.
    [{ isNull: "refused" }, yes, says(D.pair, D.notNull, `Equal null: ${no2}`, D.alone), "Equal null is REFUSED;"],
    // Clay's help doesn't list dropdowns for list-values. A record holds a value too.
    [{ noValues: true }, yes, says(D.pair, D.notNull, D.isNull, D.alone), "leave out the blanks;"],
    // Without a value that somebody has, only the null forms are tested, and only a refusal or a wrong count is an answer.
    [{ noValues: true, noRecord: true }, open, `${untested}Equal counts nobody by a made-up value, and Clay gave no real one, so no value was really tested`, untold],
    [{ noValues: true, noRecord: true, keepsAll: true }, open, `${untested}Equal counts nobody by a made-up value, and Clay gave no real one, so no value was really tested`, untold],
    [{ noValues: true, noRecord: true, pair: "refused" }, no, says(`${PAIR} ${no2.slice(5)}${needs}`), "the two together, as #355 asks, are REFUSED;"],
    [{ noValues: true, noRecord: true, notNull: "everyone" }, no, says(`${PAIR} counts those with another value and the blanks${other}`, ignored), "NotEqual null counts everyone;"],
    [{ values: 12, deaf: 12, keepsAll: true }, open, `${untested}Equal counts nobody by the values tried, so no value was really tested`, untold],
    [{ values: 12, deaf: 1 }, yes, says(D.pair, D.notNull, D.isNull, D.alone), "leave out the blanks;"],
    [{ values: 12, keepsAll: true }, no, says(`${PAIR} counts something else${other}`), "the two together, as #355 asks, count something else;"],
    // Too many values to count each: the blanks and the total still settle it.
    [{ values: 9 }, yes, says(D.pair, D.notNull, D.isNull, D.alone), "leave out the blanks;"],
    [{ values: 1, blank: 7 }, open, "Not everything was compared: on a select field, the two together, as #355 asks: not answered, because every filled record has the same value (try another client). ", "not answered: the two together, as #355 asks."],
    [{ values: 1, blank: 7, notNull: "everyone" }, no, says(`${PAIR} counts those with another value and the blanks${other}`, ignored), "count those with another value and the blanks;"],
    [{ blank: 4 }, open, "Not everything was compared: on a select field, the two together, as #355 asks; NotEqual null; Equal null; NotEqual <value> alone: not answered, because with fewer than 5 blank records", "On a dropdown: not answered: the two together, as #355 asks, NotEqual null, Equal null, NotEqual <value> alone."],
    // Half of them blank: 5 could be either half. The two together are 2, and those aren't the blank ones.
    [{ blank: 5 }, open, "Not everything was compared: on a select field, NotEqual null; Equal null: not answered, because as many records are blank as it counted", "not answered: NotEqual null, Equal null."],
    [{ blank: 5, notNull: "everyone" }, no, says(`${PAIR} counts those with another value and the blanks${other}`, ignored), "NotEqual null counts everyone;"],
  ] as const) {
    clay({ select: { blank: 6, ...select } });
    const { io } = await counts();
    const result = saved().results.find((r) => r.id === "B12")!;
    expect([select, result.verdict, result.why, result.answer]).toEqual([select, verdict, expect.stringContaining(first), expect.stringContaining(answer)]);
    expect([select, result.why.startsWith(first), /simulated Clay agree/.test(io.screen)]).toEqual([select, true, false]);
    expect([select, io.screen.includes("Ptarmigan"), JSON.stringify(result).includes("Ptarmigan")]).toEqual([select, false, false]);
    // The summary at the end says it too.
    expect(io.screen).toContain(`Which filters count a record whose field is blank\n      ${result.answer}\n`);
  }
  const shows = person();
  await main(["show"], { io: shows, out, keep: join(dir, "keep") });
  expect(shows.screen).toMatch(/Which filters count a record whose field is blank {2}\(.*\)\n {6}On a dropdown: the two together, as #355 asks, count those/);
  // A value of two letters stays off the screen too, when a refusal repeats it.
  clay({ select: { blank: 6, first: "NO", notNull: "refused" } });
  const two = await counts();
  expect(two.io.screen).toContain('"message":"Use <value> or another value"');
  expect(two.io.screen).not.toMatch(/\bNO\b/);
});

test("B12 counts by a dropdown exactly as #355 does", async () => {
  // The record's value is read without its field's name being kept.
  clay({ select: { blank: 6, noValues: true } });
  await counts();
  expect([sent("where kestrel_stage is_not_null").length, sent("records get").length]).toEqual([1, 1]);
  expect(saved().results.find((r) => r.id === "B12")!.ran.some((x) => x.command.includes("where <field> is_not_null"))).toBe(true);
  expect(readFileSync(join(out, "results.json"), "utf8")).not.toMatch(/kestrel|Ptarmigan|880[34]/);
  // One count per value, and the exact form of #355: both conditions in one And.
  clay();
  const { io } = await counts();
  expect(io.screen).toContain("  Select field: 10 companies, is_null 6, Equal null 6, NotEqual null 4, Equal <value 1> 3, Equal <value 2> 1, NotEqual <value 1> 7, NotEqual null and NotEqual <value 1> together 1, NotEmpty 4, Empty 6\n");
  const filters = (read().calls as string[][]).filter((c) => c.at(-2) === "--filter").map((c) => JSON.parse(c.at(-1)!));
  expect(filters.find((f) => f.items.length === 2)).toEqual({ type: "GroupOp", combinationMode: "And", items: [null, "Ptarmigan deal"].map((value) => ({ type: "BinOp", key: "kestrel_stage", dataPath: ["account_entity_field_values", "field", "kestrel_stage"], operator: "NotEqual", value, entityType: "ACCOUNT" })) });
});

test("B12 never says agree about a select field whose blanks it couldn't compare", async () => {
  const open = "couldn't tell";
  const cases: [string, Record<string, unknown>, string][] = [
    // Equal 3 and NotEqual 2 of 10: live Clay leaves blanks out, and only the count of blanks is missing.
    ["is_null refused", { select: { blank: 6, skips: true }, refuses: "kestrel_stage is_null" }, "Clay refused is_null or the total"],
    ["blank on every record", { select: { blank: 10 } }, "it is blank on every record (try another client)"],
    ["blank on no record", { select: { blank: 0 } }, "with fewer than 5 blank records, one that changes looks like an answer (try another client)"],
    ["blank on four", { select: { blank: 4 } }, "with fewer than 5 blank records, one that changes looks like an answer (try another client)"],
    ["no count", { select: { blank: 6, noCount: "NotEqual" } }, "Clay answered a count without a number"],
    ["Equal refused", { select: { blank: 6, refuses: ["Equal"] } }, "Clay refused Equal"],
    // As many records more as there are blanks: once, the count would look as if the blanks were in it.
    ["records added", { select: { blank: 6, skips: true }, change: { at: ALONE, add: 6, times: 9 } }, "records changed during each of 3 tries"],
    ["a value changed", { select: { blank: 6, skips: true }, change: { at: ALONE, toOther: 1, times: 9 } }, "records changed during each of 3 tries"],
  ];
  for (const [name, is, because] of cases) {
    clay(is);
    await counts();
    expect([name, verdicts().B12, why("B12")]).toEqual([name, open, expect.stringMatching(new RegExp(`on a select field, .*NotEqual <value> alone[^.]*: not answered, because ${because.replace(/[()]/g, "\\$&")}`))]);
    expect([name, /alone: Clay (keeps|leaves)/.test(why("B12"))]).toEqual([name, false]);
  }
});

test("B12 counts a field again when records change, twice at most, and settles only on counts that held still", async () => {
  const sums = () => ["audf_vip1 != true", "kestrel_tier !=", "NotEmpty"].map((w) => sent(w).length);
  // Live Clay counts fewer, and one change makes the first try look as if it counted them all.
  for (const [name, is, says, tries] of [
    ["yes to no", { yesNo: { "!= true": -1 }, change: { at: "!= true", toNo: 1 } }, "!= true on a yes/no field: live Clay counts something else", [2, 1, 1]],
    ["yes/no records added", { yesNo: { "!= true": -5 }, change: { at: "!= true", add: 5 } }, "!= true on a yes/no field: live Clay counts something else", [2, 1, 1]],
    ["text records added", { tier: 6, blanks: { "!=": false }, change: { at: "kestrel_tier !=", add: 6 } }, '!= "x" on a text field: live Clay leaves out', [1, 2, 1]],
    ["select records added", { select: { blank: 6, skips: true }, change: { at: ALONE, add: 6 } }, `${ON}NotEqual <value> alone: Clay leaves out the blanks.`, [1, 1, 2]],
    ["select value changed", { select: { blank: 6, skips: true }, change: { at: ALONE, toOther: 1, times: 2 } }, `${ON}NotEqual <value> alone: Clay leaves out the blanks.`, [1, 1, 3]],
  ] as const) {
    clay({ select: { blank: 6 }, ...is });
    const { io } = await counts();
    expect([name, verdicts().B12, why("B12"), sums()]).toEqual([name, "fail", expect.stringContaining(says.startsWith(ON) ? says : `differ on ${says}`), tries]);
    // Said before the yes: that it may repeat, and the most it sends. 10, 5 and 13 counts, three times.
    expect(io.screen).toContain("These 28 counts then run without a stop. If records change while a field is counted, that field's counts are sent again, at most twice.");
    expect(io.screen).toContain("Run this? It may repeat: 84 reads at most. Type yes or no: ");
  }
  for (const [kind, at, tries] of [["yes/no", "!= true", [3, 1, 1]], ["text", "kestrel_tier !=", [1, 3, 1]]] as const) {
    clay({ select: { blank: 6 }, change: { at, add: 1, times: 9 } });
    await counts();
    expect([kind, verdicts().B12, why("B12"), sums()]).toEqual([kind, "couldn't tell", expect.stringContaining(`Not everything was compared: the ${kind} field, because records changed during each of 3 tries.`), tries]);
    expect(why("B12")).toEndWith("To run it again: bun scripts/release-checks.ts b --client <client> --only B12");
  }
});

test("B12 asks everything before it counts, so records that change while a person reads settle nothing and spoil nothing", async () => {
  // Records are added after the fields were chosen, while the person is still being asked.
  clay({ select: { blank: 5 }, flags: { audf_b: 5, audf_c: 6 }, change: { at: "list-values", add: 2 } });
  const io = person();
  const asked: number[] = [];
  const { ask } = io;
  io.ask = async (question) => {
    asked.push(read().calls.length);
    return ask(question);
  };
  await go("b", io, {}, ["--only", "B12"]);
  expect(verdicts().B12).toBe("pass");
  const after = (read().calls as string[][]).slice(asked.at(-1), -2).map((c) => c.at(-1)!);
  expect(read().calls.slice(-2)).toEqual([["whoami"], ["credits", "balance"]]);
  const ends = (field: string) => [`count from companies where ${field} is_null`, "count from companies"];
  expect([after.slice(0, 2), after.slice(8, 12), after.slice(13, 17), after.slice(-2), after.length]).toEqual([ends("audf_b"), [...ends("audf_b"), ...ends("kestrel_tier")], [...ends("kestrel_tier"), ...ends("kestrel_stage")], ends("kestrel_stage"), 28]);
});

test("B12 leaves only the field open that Clay gave no answer for", async () => {
  clay({ select: { blank: 6 }, listFails: 5 });
  await counts();
  expect([verdicts().B12, why("B12")]).toEqual(["couldn't tell", expect.stringContaining(`Not everything was compared: the select field, because Clay didn't list its values (exit 5 unavailable). ${AGREE}`)]);
  // A yes/no or text field with a few blanks isn't settled either.
  clay({ flags: { audf_vip1: 4 }, tier: 4, select: null });
  await counts();
  const few = (what: string, others: string) => `none was found that ${what} on 5 records or more and ${others} on others: with fewer than 5 blank records, one that changes looks like an answer (try another client)`;
  expect([verdicts().B12, why("B12")]).toEqual(["couldn't tell", expect.stringContaining(`the yes/no field, because ${few("isn't a yes", "is one")}; the text field, because ${few("is blank", "filled")}; on a select field, NotEqual null; NotEqual <value> alone; the two together, as #355 asks: not answered, because people and companies have no select field (try another client).`)]);
  expect(why("B12")).toStartWith("Nothing was compared: ");
});

test("B12 says in the final list that the rest is answered when only the dropdown is missing, and doesn't ask for another run here", async () => {
  clay({ select: null });
  const { io } = await go("b", person(), {}, ["--only", "B12"]);
  const answer = "On a dropdown: not answered, because this client has none on people or companies. The yes/no and text fields are answered, so don't run B12 again for this client: only one with a dropdown can settle the rest.";
  expect([verdicts().B12, saved().results.find((r) => r.id === "B12")!.answer]).toEqual(["couldn't tell", answer]);
  expect(io.screen.split("\nResults: ")[0]).toEndWith(`${answer}\n? B10  ${verdicts().B10!.padEnd(13)} ${CHECKS_B.credits.title}\n`);
  expect(io.screen).not.toContain("To run this one again");
  expect(why("B12")).toEndWith("To run it for a client that has a dropdown: bun scripts/release-checks.ts b --client <client> --only B12");
  // With another part open too, a second run here can still settle that one.
  clay({ select: null, tier: 4 });
  const more = await go("b", person(), {}, ["--only", "B12"]);
  expect(saved().results.find((r) => r.id === "B12")!.answer).toEndWith("The yes/no field is answered.");
  expect(more.io.screen).toContain("To run this one again");
});

test("one check of Part B can run alone, and a no or a stop keeps what this commit already has", async () => {
  // The first run: everything passes but B12, during which records keep changing.
  clay({ change: { at: "!= true", add: 1, times: 9 } });
  const first = await go("b");
  expect(verdicts()).toMatchObject({ B1: "pass", B4: "pass", B10: "pass", B11: "pass", B12: "couldn't tell" });
  const command = `bun scripts/release-checks.ts b --client kestrel --factory ${join(dir, "factory")} --only B12`;
  expect(first.io.screen).toContain(`To run this one again: ${command}\n`);
  // B10 speaks for this run too, so it is made anew, and the rest is untouched.
  const rest = () => saved().results.filter((r) => !["B10", "B12"].includes(r.id));
  const passed = rest();

  // Only B12, on a Clay where nothing changes: every other result stays, and nothing else is asked.
  const quiet = () => writeFileSync(state, JSON.stringify({ ...read(), calls: [], added: 0, is: {} }));
  quiet();
  const alone = await go("b", person(), {}, command.split(" ").slice(-2));
  expect([alone.code, verdicts().B12, verdicts().B10, rest()]).toEqual([0, "pass", "pass", passed]);
  expect([sent("soql_query"), sent("claygents"), alone.io.screen.includes("── B1 ")]).toEqual([[], [], false]);

  // The whole part with a no to all but the workspace: nothing is lost, and each says when it was made.
  const all = saved().results;
  const no = person([[/type the client's name/, "Kestrel"], [/which workspace this login opens/, "yes"], [/./, "no"]]);
  const again = await go("b", no);
  // B9 may have nothing to run in this build, which it says anew.
  const others = (r: { id: string }) => r.id !== "B9";
  expect(saved().results.filter(others).map(({ tried, ...r }) => r)).toEqual(all.filter(others));
  expect(saved().results.find((r) => r.id === "B1")!.tried).toEqual({ at: expect.any(String), why: "Not run: you didn't say yes." });
  expect(again.io.screen).toContain(`Not run: you didn't say yes.\n  The result from ${when(all.find((r) => r.id === "B1")!)} stays.\n✓ B1 pass: `);
  expect(again.io.screen).toContain(`✓ B1  pass          Won deals in Salesforce, by date  (from ${when(all.find((r) => r.id === "B1")!)})`);

  // B10 alone has nothing to compare, and says so.
  const balance = await go("b", person(), {}, ["--only", "B10"]);
  expect(balance.io.screen).toContain("Not run: B10 compares the balance before and after the other checks, and none of them sent anything.\n  The result from ");
  expect(verdicts().B10, notPassed()).toBe("pass");

  // A result from another commit is never kept.
  writeFileSync(join(out, "results.json"), JSON.stringify({ ...saved(), results: all.map((r) => ({ ...r, commit: "0123456789ab" })) }));
  await go("b", person([[/type the client's name/, "Kestrel"], [/which workspace this login opens/, "yes"], [/./, "no"]]));
  expect([verdicts().B1, why("B1"), verdicts().B12]).toEqual(["couldn't tell", "Not run: you didn't say yes.", "couldn't tell"]);
});

test("the pretend Clay loses nothing when gw asks many things at once", async () => {
  clay();
  const asks = Array.from({ length: 16 }, () => Bun.spawn([process.execPath, join(import.meta.dir, "fake-clay-release.ts"), "credits", "balance"], { env: { ...process.env, CLAY_CONFIG_HOME: dirname(state) }, stdout: "ignore", stderr: "pipe" }));
  // Whoever looks meanwhile sees whole files only.
  const over = Promise.all(asks.map((x) => x.exited));
  for (let done = false; !done; done = await Promise.race([over.then(() => true), Bun.sleep(2).then(() => false)])) read();
  expect([await over, read().calls.length]).toEqual([asks.map(() => 0), asks.length]);
});

/** The same Clay goes on, behaving in another way. */
const then = (is: Record<string, unknown>) => writeFileSync(state, JSON.stringify({ ...read(), is }));
/** A yes to the workspace and to the questions `yes` fits, and a no to the rest. */
const yesOnly = (yes: RegExp) => person([[yes, "yes"], [/type the client's name/, "Kestrel"], [/which workspace this login opens/, "yes"], [/./, "no"]]);
const QUERIES = /soql_query|app-accounts|actions list/;

test("B10 speaks for every run on this commit: a charge stays until all of Part B runs again in one go", async () => {
  // Run 1 spends. A no to the rest, and then a free check alone, don't hide it.
  clay({ queryCost: 2 });
  expect((await go("b")).code).toBe(1);
  expect([verdicts().B10, why("B10")]).toEqual(["fail", expect.stringContaining("charged 14 data")]);
  then({});
  for (const [io, more] of [[yesOnly(/^$/), []], [person(), ["--only", "B12"]], [person(), ["--only", "B10"]]] as const) {
    expect([(await go("b", io, {}, [...more])).code, verdicts().B10, why("B10").includes("charged 14 data")]).toEqual([1, "fail", true]);
  }
  // Nor does a run of all checks but one.
  await go("b", person([[/claygents/, "no"]]));
  expect(verdicts().B10).toBe("fail");
  const whole = await go("b");
  // This pretend Clay has no function to read, so B8 can't tell, and the run doesn't end with 0.
  expect([whole.code, verdicts().B8, verdicts().B10, saved().balance!.length], notPassed()).toEqual([3, "couldn't tell", "pass", 1]);
});

const reads = () => sent("credits balance").length;
test("B10 can't tell in a workspace that also spends while nothing runs, and never passes there", async () => {
  clay({ drift: { data: 1, action: 1 } });
  const { code, io } = await go("b", person(), {}, [], { reads: 2 });
  // The first reading and two more, which show it already; then the one that ends the run.
  expect([code, reads(), io.screen.match(/release-checks: .*/)?.[0]]).toEqual([3, 4, undefined]);
  expect([verdicts().B10, why("B10")]).toEqual(["couldn't tell", expect.stringContaining("This workspace spends on its own, so this can't be told here: the balance fell by 2 data and 2 action credits while nothing ran, and by 1 data and 1 action credits while the checks ran. By Clay's own answers the 7 Salesforce queries cost nothing. Only a client")]);
  expect(io.screen).toContain("the balance is read 2 more times while nothing runs");
  // It began only after the checks.
  clay({ drift: { data: 1, after: "soql_query" } });
  await go("b", person(), {}, ["--only", "B1"], { reads: 2 });
  expect([verdicts().B10, why("B10")]).toEqual(["couldn't tell", expect.stringContaining("It fell only after the last command, so it could also be what a check cost, booked late.")]);
});

test("B10 calls a fall nobody accounts for neither a failure nor a pass, also when the idle readings stood still", async () => {
  // Counts name no cost of their own. The queries do, and it is nothing.
  clay({ countCost: 1 });
  const { code } = await go("b", person(), {}, [], { reads: 2 });
  expect([code, reads(), verdicts().B10, why("B10")]).toEqual([3, 6, "couldn't tell", expect.stringMatching(/^The balance fell by [1-9]\d* data and 0 action credits during a run of .* it doesn't say by what: .* in bursts .* By Clay's own answers the 7 Salesforce queries cost nothing\. .* this is no pass\./)]);
  // A priced query whose answer keeps silent about its cost isn't settled by the balance either.
  clay({ queryCost: 2, silentCost: true });
  await go("b", person(), {}, ["--only", "B1"], { reads: 1 });
  expect([verdicts().B10, why("B10")]).toEqual(["couldn't tell", expect.stringContaining("Clay's answers to 2 of 2 Salesforce queries don't say what they cost.")]);
  // Clay's own figure decides, also where the workspace spends on its own.
  clay({ queryCost: 2, drift: { data: 1 } });
  await go("b", person(), {}, ["--only", "B1"], { reads: 1 });
  expect([verdicts().B10, why("B10")]).toEqual(["fail", expect.stringContaining("Clay charged 4 data and 0 action credits")]);
});

test("what one query cost is read from its own answer, as Clay's help describes it", () => {
  const cost = (metadata: unknown, exitCode = 0) => ownCost({ exitCode, json: { result: null, metadata } });
  expect(cost({ upfrontCreditUsage: { totalCost: 2 }, additionalCreditUsage: { totalCost: -1 }, actionExecutionsUsed: 1 })).toEqual({ data: 1, action: 1 });
  expect(cost({ upfrontCreditUsage: { totalCost: 0 } })).toEqual({ data: 0, action: 0 });
  expect(cost({ isRefunded: true, upfrontCreditUsage: { totalCost: 2 }, actionExecutionsUsed: 1 })).toEqual({ data: 0, action: 0 });
  expect(cost({ actionExecutionsUsed: 1 })).toEqual({ data: 0, action: 1 });
  expect([cost(undefined), cost({}), cost({ actionExecutionsUsed: 0 }), cost({ upfrontCreditUsage: { totalCost: 0 } }, 2)]).toEqual([null, null, null, null]);
});

test("a workspace that spends on its own neither fails nor blocks what a quiet one settles", () => {
  const run = (workspace: string, more: Partial<BalanceRun> = {}): BalanceRun => ({ commit: "c", at: "t", workspace, checks: ["B1"], spent: { data: 0, action: 0 }, ...more });
  const noisy = run("w1", { spent: { data: 2, action: 1 }, idle: { data: 1, action: 0 } });
  expect(verdictOf([noisy, run("w2")], ["B1"], "w1").verdict).toBe("couldn't tell");
  expect(verdictOf([noisy, run("w2")], ["B1"], "w2")).toEqual({ verdict: "pass", why: "Nothing was spent. Data and action credits are reported apart. What ran in another client's workspace isn't counted: that one spends on its own." });
  expect(verdictOf([noisy, run("w2", { own: { queries: 1, silent: 0, data: 0, action: 1 } })], ["B1"], "w1").verdict).toBe("fail");
  expect(verdictOf([run("w1", { idle: { data: 1, action: 0 } })], ["B1"], "w1").verdict).toBe("couldn't tell");
  expect(verdictOf([noisy], ["B1"], "w2").verdict).toBe("couldn't tell");
});

test("a free first run never covers a later one that spends, whatever is answered then", async () => {
  // Run 2 spends, and everything after its queries is a no.
  clay();
  await go("b");
  expect(verdicts().B10, notPassed()).toBe("pass");
  then({ queryCost: 2 });
  const second = await go("b", yesOnly(QUERIES));
  expect([second.code, verdicts().B10, why("B10")]).toEqual([1, "fail", expect.stringContaining("by its own answers to them.")]);

  // Two checks alone, and both spend.
  clay();
  await go("b");
  then({ countCost: 1, queryCost: 2 });
  const b12 = await go("b", person(), {}, ["--only", "B12"]);
  const spent = 500 - read().balance;
  // A count's answer names no cost, so there the balance alone moved.
  expect([b12.code, verdicts().B12, verdicts().B10, why("B10")]).toEqual([3, "pass", "couldn't tell", expect.stringContaining(`fell by ${spent} data and 0 action credits during a run of`)]);
  const b1 = await go("b", person(), {}, ["--only", "B1"]);
  expect([b1.code, verdicts().B1, why("B10")]).toEqual([1, "pass", expect.stringContaining("Clay charged 4 data and 0 action credits")]);
  expect(500 - read().balance).toBeGreaterThan(spent);
});

test("B10 reads the balance after a stop too, and an unknown one is never a pass", async () => {
  // The answer to the third query is cut off; the end is still read.
  clay();
  await go("b");
  then({ queryCost: 2 });
  const halfway = person();
  const { ask } = halfway;
  let queries = 0;
  halfway.ask = (question) => {
    if (halfway.screen.slice(-1_500).split("Run this?").at(-1)!.includes("soql_query") && ++queries === 3) throw new StopPart("The login ended.");
    return ask(question);
  };
  const stopped = await go("b", halfway);
  expect([stopped.code, verdicts().B1, verdicts().B10, why("B10")]).toEqual([2, "pass", "fail", expect.stringMatching(/Clay charged [1-9]\d* data/)]);

  // The balance can't be read, isn't a number, rose, or belongs to another workspace.
  for (const [is, says] of [
    [{ loginEnds: "soql_query" }, "Clay didn't give the balance at the end of a run of Part B"],
    [{ balanceIs: "many" }, "Clay didn't give the balance both before and after a run of Part B"],
    [{ topUp: 100 }, "The balance rose during a run of Part B"],
    [{ moveAfter: 4 }, "The login opened another workspace at the end of a run of Part B"],
  ] as const) {
    clay();
    await go("b");
    expect(verdicts().B10, notPassed()).toBe("pass");
    writeFileSync(state, JSON.stringify({ ...read(), calls: [], is }));
    const { code } = await go("b", person(), {}, ["--only", "B1"]);
    expect([is, code !== 0, verdicts().B10, why("B10")]).toEqual([is, true, "couldn't tell", expect.stringContaining(`${says}, so whether it spent anything is unknown. Run all of Part B again`)]);
    // It stays open when a later run of one check goes well.
    then({});
    await go("b", person(), {}, ["--only", "B1"]);
    expect([is, verdicts().B1, verdicts().B10]).toEqual([is, "pass", "couldn't tell"]);
  }
});

test("B10 counts a check only when it sent its query, and a no because of a price is a right ending", async () => {
  // The price is read, and then every query is a no.
  clay({ queryCost: 2 });
  await go("b", person([[/soql_query/, "no"]]));
  expect([read().balance, verdicts().B10, why("B10")]).toEqual([500, "couldn't tell", expect.stringMatching(/can't speak for B1, B2, B3: .* If you said no because a query isn't free, .* this is the right ending: leave it so\./)]);
  // Without a Salesforce only the look for one is sent.
  clay({ noSalesforce: true });
  await go("b");
  expect([verdicts().B1, why("B10")]).toEqual(["couldn't tell", expect.stringContaining("can't speak for B1, B2, B3: ")]);
});

test("a full run for another client doesn't clear a fall", () => {
  const run = (workspace: string, data: number): BalanceRun => ({ commit: "0123456789ab", at: "", workspace, checks: ["B1"], spent: { data, action: 0 } });
  expect(verdictOf([run("a", 3), run("b", 0)], ["B1"], "b")).toEqual({ verdict: "couldn't tell", why: expect.stringContaining("fell by 3 data and 0 action credits during a run") });
  expect(verdictOf([run("a", 3), run("b", 0)], ["B1"], "b").why).toContain("once more, for the other client it was in: ");
  expect(verdictOf([run("a", 0), run("b", 0)], ["B1"], "b").verdict).toBe("pass");
});

test("one lost answer about the workspace doesn't end a part, and another workspace still does at once", async () => {
  for (const [exit, times, code] of [[5, 2, 0], [4, 1, 0], [81, 1, 0], [5, 3, 2], [3, 1, 2]] as const) {
    clay({ hold: true, whoami: { exit, times, after: 12 } });
    const { io, code: got } = await go("c");
    expect([exit, times, got, io.screen.includes("Clay didn't say which workspace this login opens")]).toEqual([exit, times, code, code === 2]);
  }
  clay({ hold: true, moveAfter: 20 });
  expect((await go("c")).code).toBe(2);
  expect((read().calls as string[][]).slice(20).filter((c) => c[0] === "whoami")).toHaveLength(1);
});

test("a Clay CLI that is slow to start isn't called missing", async () => {
  process.env.FAKE_CLAY_SLOW = "3000";
  const io = person();
  try {
    expect(await main(["b", "--client", "kestrel", "--factory", join(dir, "factory")], { io, out, keep: join(dir, "keep"), starts: 1_000 })).toBe(2);
  } finally {
    delete process.env.FAKE_CLAY_SLOW;
  }
  expect(io.screen).toContain("Clay CLI didn't answer in 1 seconds. This computer may be busy");
  process.env.GW_CLAY_BIN = join(dir, "no-clay");
  expect((await go("b", io)).code).toBe(2);
  expect(io.screen).toContain("Clay CLI isn't installed here, or doesn't start. Run: gw update");
});

test("a run that is killed leaves B10 open, not on an earlier pass", async () => {
  clay();
  await go("b");
  then({ killed: "soql_query" });
  const script = `import { main } from ${JSON.stringify(join(import.meta.dir, "../scripts/release-checks.ts"))};
    await main(["b", "--client", "kestrel", "--factory", ${JSON.stringify(join(dir, "factory"))}, "--only", "B1"], { io: { isTerminal: true, say() {}, ask: async (q) => (/type the client's name/.test(q) ? "Kestrel" : "yes") }, out: ${JSON.stringify(out)}, keep: ${JSON.stringify(join(dir, "keep"))}, idle: ${JSON.stringify(STILL)} });`;
  const killed = Bun.spawnSync([process.execPath, "-e", script], { env: process.env });
  expect(killed.signalCode).toBe("SIGKILL");
  expect([verdicts().B1, verdicts().B10, why("B10")]).toEqual(["pass", "couldn't tell", expect.stringContaining("A run of Part B on this commit never reached its end")]);
  // What Clay charged before it was killed isn't lost.
  then({ queryCost: 2, killed: "CloseDate >=" });
  expect(Bun.spawnSync([process.execPath, "-e", script], { env: process.env }).signalCode).toBe("SIGKILL");
  expect([verdicts().B10, why("B10")]).toEqual(["fail", expect.stringContaining("Clay charged 2 data and 0 action credits")]);
});

test("a result from another client isn't kept, and the file can't say which workspace it was", async () => {
  clay();
  await go("b");
  const code = saved().results.find((r) => r.id === "B1")!.workspace!;
  const salt = readFileSync(join(dir, "keep", "salt"), "utf8").trim();
  expect([code, statSync(join(dir, "keep", "salt")).mode & 0o777, readFileSync(join(out, "results.json"), "utf8").includes(salt)]).toEqual([expect.stringMatching(/^[0-9a-f]{12}$/), 0o600, false]);

  // The second client says no to all but B12.
  const f = loadFactory(join(dir, "factory"));
  addClient(f, { id: "plover", name: "Plover", domain: "plover.example", clayWorkspaceId: "ws_plover1" });
  mkdirSync(join(f.root, "clients", "plover", ".clay"), { recursive: true });
  writeFileSync(join(f.root, "clients", "plover", ".clay", "fake.json"), JSON.stringify({ ...read(), workspace: "ws_plover1", calls: [] }));
  const other = (more: string[], as = person()) => {
    const { ask } = as;
    as.ask = async (question) => (/type the client's name/.test(question) ? "Plover" : ask(question));
    return main(["b", "--client", "plover", "--factory", f.root, ...more], { io: as, out, keep: join(dir, "keep"), idle: STILL });
  };
  await other(["--only", "B12"]);
  const from = (id: string) => saved().results.find((r) => r.id === id)!;
  expect([from("B12").workspace === code, from("B1").workspace, verdicts().B1]).toEqual([false, code, "pass"]);
  expect([verdicts().B10, why("B10")]).toEqual(["couldn't tell", expect.stringContaining("B10 can't speak for B1, B2,")]);
  const shows = person();
  await main(["show"], { io: shows, out, keep: join(dir, "keep") });
  expect(shows.screen).toContain("The results of Part B come from 2 different Clay workspaces");
  expect(shows.screen).toContain(`Won deals in Salesforce, by date  (${when(from("B1"))}`);

  await other([], person([[/which workspace this login opens/, "yes"], [/./, "no"]]));
  expect([verdicts().B1, why("B1"), verdicts().B12]).toEqual(["couldn't tell", "Not run: you didn't say yes. The earlier result came from another client's workspace, so it wasn't kept.", "pass"]);

  // Not even a free run of everything clears what was spent for the first client.
  writeFileSync(join(out, "results.json"), JSON.stringify({ ...saved(), balance: saved().balance!.map((b) => (b.workspace === code ? { ...b, own: { queries: 1, silent: 0, data: 7, action: 0 } } : b)) }));
  await other([]);
  expect([verdicts().B1, verdicts().B10, why("B10")]).toEqual(["pass", "fail", expect.stringContaining("charged 7 data")]);

  // Without the salt nobody can tell which client it was, so nothing is kept.
  clay();
  await go("b");
  rmSync(join(dir, "keep", "salt"));
  await go("b", yesOnly(/^$/));
  expect([verdicts().B1, verdicts().B10]).toEqual(["couldn't tell", "couldn't tell"]);
});

test("a new file under scripts or src is a change, and an unknown state keeps nothing", async () => {
  const repo = join(dir, "repo");
  const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: repo });
  mkdirSync(join(repo, "src"), { recursive: true });
  git("init", "-q");
  expect(standing(repo)).toBe("");
  writeFileSync(join(repo, "a.ts"), "1");
  git("add", ".");
  git("commit", "-qm", "one");
  const clean = standing(repo);
  writeFileSync(join(repo, "notes.txt"), "not read by any check");
  expect([clean, standing(repo)]).toEqual([expect.stringMatching(/^[0-9a-f]{12}$/), clean]);
  const states = [clean];
  for (const text of ["1", "2"]) {
    writeFileSync(join(repo, "src", "new.ts"), text);
    states.push(standing(repo));
  }
  expect([new Set(states).size, states[1]]).toEqual([3, expect.stringMatching(/^[0-9a-f]{12} with uncommitted changes \([0-9a-f]{8}\)$/)]);

  const path = join(out, "results.json");
  const rec = () => new Recorder(path, "live", "", person());
  await rec().run(CHECKS_B.won, async () => ({ verdict: "pass", why: "Seen." }));
  rec().skip(CHECKS_B.won, { verdict: "couldn't tell", why: "Not run.", ran: [], seconds: 0 });
  expect(verdicts().B1).toBe("couldn't tell");
});

test("Part C notes in the file that it couldn't make its workflows, and that run is no success", async () => {
  clay({ hold: true });
  expect((await go("c")).code).toBe(0);
  const passed = saved().results.find((r) => r.id === "C1")!;
  then({ hold: true, budgetsFail: "server_error" });
  const { code } = await go("c");
  const now = saved().results.find((r) => r.id === "C1")!;
  expect([code, now.verdict, now.at, now.tried!.why]).toEqual([3, "pass", passed.at, expect.stringContaining("The throwaway workflows weren't made. ")]);
  // A no is the person's own.
  then({ hold: true });
  expect((await go("c", person([[/two throwaway workflows/, "no"]]))).code).toBe(0);
});

test("C9 doesn't pass while an earlier run left things in another client's workspace", async () => {
  clay({ hold: true });
  const made = new Made(join(dir, "keep", "made.json"));
  made.add({ kind: "workflow", id: "wf_far1", name: "[GREENWARE CHECK] far", workspace: "ws_other1" });
  expect((await go("c")).code).toBe(3);
  expect([verdicts().C1, verdicts().C9, why("C9")]).toEqual(["pass", "couldn't tell", expect.stringContaining("left things in another client's workspace")]);
  expect(read().workflows).toEqual([]);
});

test("Part C knows its own names when its records are gone: it says so, asks for the credits, and C9 stays open", async () => {
  clay({ hold: true });
  writeFileSync(state, JSON.stringify({ ...read(), workflows: [{ id: "wf_old1", name: "[GREENWARE CHECK] main 123abc (safe to delete)", triggers: [], nodes: [], runs: [], rows: [], snapshots: {} }] }));
  const no = await go("c", person([[/Allow 6 new/, "no"]]));
  expect([no.code, sent("create"), no.io.screen.includes('has no record of them, so it doesn\'t remove them. Delete them in Clay:\n  workflow wf_old1 "[GREENWARE CHECK] main')]).toEqual([2, [], true]);
  expect(no.io.screen).not.toContain("this script didn't make");
  const { code } = await go("c");
  expect([code, verdicts().C1, verdicts().C9, why("C9")]).toEqual([3, "pass", "couldn't tell", expect.stringContaining("1 more workflow of an earlier Part C was there, which this script has no record of")]);
  expect(read().workflows.map((w: { id: string }) => w.id)).toEqual(["wf_old1"]);
});

test("a stop keeps an earlier result too, but never one that says how things are now", async () => {
  const path = join(out, "results.json");
  const checks = [CHECKS_C.held, CHECKS_C.cleanup];
  const first = new Recorder(path, "live", "0123456789ab", person());
  for (const c of checks) await first.run(c, async () => ({ verdict: "pass", why: "Seen." }));
  const stopped = async (commit: string) => {
    const rec = new Recorder(path, "live", commit, person());
    for (const c of checks) await rec.run(c, () => Promise.reject(new StopPart("The login ended."))).catch(() => {});
    return checks.map((c) => verdicts()[c.id]);
  };
  expect(await stopped("0123456789ab")).toEqual(["pass", "couldn't tell"]);
  expect(await stopped("ba9876543210")).toEqual(["couldn't tell", "couldn't tell"]);
  // An error is no stop: that check ran, and what it said replaces the earlier result.
  await first.run(CHECKS_C.held, () => Promise.reject(new NotRun("Clay gave no usable answer")));
  expect(verdicts().C1).toBe("couldn't tell");
});

test("B12 takes only a field with more than a few blanks", async () => {
  clay({ flags: { audf_b: 4, audf_c: 5 } });
  const { io } = await counts();
  expect([io.screen.includes("yes/no field counted here"), sent("audf_c != true").length, sent("audf_b != true").length, verdicts().B12]).toEqual([true, 1, 0, "pass"]);
});

test("B12 settles nothing without a field that is blank on some records, or when the counts move", async () => {
  for (const flags of [{}, { audf_a: 0 }, { audf_a: 10 }]) {
    clay({ flags });
    await counts();
    expect([verdicts().B12, why("B12")]).toEqual(["couldn't tell", expect.stringContaining("Not everything was compared: the yes/no field, because none was found that isn't a yes on 5 records or more and is one on others")]);
  }
  clay({ moving: true });
  await counts();
  expect([verdicts().B12, why("B12")]).toEqual(["couldn't tell", expect.stringContaining("records changed during each of 3 tries")]);
  // Half of them a yes: a count that fits what simulated Clay does is taken for that.
  expect(yesNoSides({ all: 10, yes: 5, counts: [5, 5, 0, 5, 5] }).every((s) => s.live === s.simulated)).toBe(true);
});

test("B12 takes the first of several yes/no fields by itself, and names it on the screen only", async () => {
  clay({ flags: { audf_a: 0, audf_b: 5, audf_c: 6 } });
  const { io } = await counts();
  expect(io.screen).toContain('The yes/no field counted here is "VIP Kestrel" on companies: 5 of 10 no, or not filled in.');
  expect(io.screen).not.toContain("Type its number");
  expect([verdicts().B12, sent("audf_b != true").length, sent("audf_c != true").length]).toEqual(["pass", 1, 0]);
  expect(readFileSync(join(out, "results.json"), "utf8")).not.toContain("VIP");
});

test("Part C on a Clay that behaves and asks: every check passes, and everything it made is gone", async () => {
  clay({ hold: true });
  const { code, io } = await go("c");
  expect(verdicts()).toEqual({ C1: "pass", C2: "pass", C3: "pass", C4: "pass", C5: "pass", C6: "pass", C7: "pass", C8: "pass", C9: "pass", C10: "pass", C11: "pass", C12: "pass" });
  expect(code).toBe(0);
  expect(why("C11")).toBe("The run is failed, its step is failed, with its error, and it is the newest in the run list.");
  expect(why("C12")).toBe("In what the next step got, the failing item is left out: two results for three items. The run is completed.");
  // One plain line a check, and none that names the client.
  for (const r of saved().results) expect(io.screen).toContain(`${r.id} ${r.verdict}: ${r.why}\n`);
  expect(io.screen).toMatch(/--no-launch-sequences {3}\(once more, only if Clay holds the first\)\n {2}\$ clay approvals deny <the request of the second publish, if it is a new one>\n/);
  expect(why("C9")).toBe("Every workflow this script made is deleted. Clay keeps two things out of sight: the audience, archived, and the approval requests this script knows of, all decided or denied, so they start nothing.");
  expect(saved().results.map((r) => r.why).join("\n")).not.toMatch(/kestrel/i);
  expect(why("C1")).toContain("names its workflow and its row; sourceRunId is not there. Approving it answered with the run's id");
  expect(why("C3")).toContain("status 400, validation_error, with a reason");
  expect(saved().creditsUsed).toEqual({ partC: 0, counted: 0, most: MOST_CREDITS });
  expect([read().workflows, read().audiences, read().requests.filter((r: { decision: unknown }) => !r.decision)]).toEqual([[], [], []]);
  expect(readFileSync(join(out, "results.json"), "utf8")).not.toMatch(/owner@client|127\.0\.0\.1|Kestrel|Robin/);
  expect(io.screen).not.toContain("/hook/");
});

test("Part C names each way live Clay may differ, goes on after a failure, and still cleans up", async () => {
  clay({ hold: true, nullSource: true, lateGoesLive: true, dropMs: true, runsDrafts: true, runsPaused: true, acceptsBroken: true, codeAt: "currentScriptVersion", hidesTests: true, repeatGives: "empty" });
  expect((await go("c")).code).toBe(1);
  expect(verdicts()).toEqual({ C1: "pass", C2: "pass", C3: "fail", C4: "fail", C5: "fail", C6: "fail", C7: "pass", C8: "fail", C9: "pass", C10: "fail", C11: "fail", C12: "fail" });
  expect(why("C10")).toBe("The code is in the snapshot at currentScriptVersion.code, not at code, where gw reads it.");
  expect(why("C11")).toContain("NOT in the run list");
  expect(why("C12")).toContain("handed on empty: three results for three items");
  expect(why("C2")).toBe("sourceRunId is there and null for a test without a source run, and gw knows every key of the request.");
  expect(why("C5")).toContain("The later edit went live");
  expect(why("C6")).toContain("a post while paused (HTTP 200) started a run");
  expect(why("C8")).toContain("without its milliseconds");
  expect(read().workflows).toEqual([]);
});

test("a workspace with other workflows needs a yes of its own, and those are never touched", async () => {
  clay({ others: 2 });
  const no = await go("c", person([[/Write to it anyway/, "no"]]));
  expect([no.code, sent("create"), no.io.screen.includes("holds 2 workflows this script didn't make")]).toEqual([2, [], true]);

  // Clay doesn't hold anything here, so what is about a request can't be told; the rest still can.
  expect((await go("c")).code).toBe(3);
  expect(verdicts()).toMatchObject({ C1: "couldn't tell", C2: "couldn't tell", C3: "pass", C5: "couldn't tell", C6: "pass", C9: "pass" });
  expect(read().workflows.map((w: { id: string }) => w.id)).toEqual(["wf_theirs1", "wf_theirs2"]);
  expect((read().calls as string[][]).filter((c) => /delete|update|publish/.test(c.join(" ")) && /wf_theirs/.test(c.join(" ")))).toEqual([]);
});

test("what a run leaves behind is named, and the next run removes it by id before it makes anything", async () => {
  clay({ create: "exit 5", others: 1 });
  // The first create's answer is lost: it is found by its exact name. The person then says no to the removal.
  const first = await go("c", person([[/Removing what this script made/, "no"]]));
  expect(first.code).toBe(1);
  expect(first.io.screen).toContain("STILL THERE: workflow wf_live");
  expect(read().workflows).toHaveLength(2);
  const left = read().workflows[1].id as string;

  const second = await go("c");
  const calls = read().calls.map((c: string[]) => c.join(" ")) as string[];
  const removed = calls.indexOf(`workflows delete ${left}`);
  expect(removed).toBeGreaterThan(0);
  expect(calls.findIndex((c, i) => i > removed && c.startsWith("workflows create"))).toBeGreaterThan(removed);
  expect(read().workflows.map((w: { id: string }) => w.id)).toEqual(["wf_theirs1"]);
  expect(second.io.screen).toContain("An earlier run left 1 things here");
  expect(saved().results.filter((r) => r.id === "C9")).toHaveLength(1);
});

test("nothing runs when Clay can't price a run, and a delete Clay refuses is a failure that names what is left", async () => {
  clay({ priceless: true, notAdmin: true });
  const { code, io } = await go("c");
  expect(verdicts()).toMatchObject({ C1: "couldn't tell", C4: "couldn't tell", C6: "couldn't tell", C11: "couldn't tell", C12: "couldn't tell", C9: "fail" });
  expect([sent("test-data run"), sent("nodes test")]).toEqual([[], []]);
  expect([code, io.screen.match(/STILL THERE: workflow/g)?.length]).toEqual([1, 3]);
});

/** What every run of the throwaway workflows charged: the workflows are gone by then, so it is what Clay said at the end. */
const used = () => saved().creditsUsed!.partC!;

test("Part C never starts a run that could take it past 6 credits, by Clay's prices or by what Clay charged", async () => {
  // Each code step costs 1: six runs of the main workflow use it up, and the Repeat, at 4, isn't started.
  clay({ hold: true, codeCost: 1 });
  await go("c");
  expect(verdicts()).toMatchObject({ C1: "pass", C4: "pass", C6: "pass", C11: "pass", C12: "couldn't tell", C9: "pass" });
  expect([why("C12").includes("past 6 credits"), used() <= MOST_CREDITS]).toEqual([true, true]);

  // Clay said free and charged 3 a run: two runs, and no more.
  clay({ chargesMore: 3 });
  rmSync(out, { recursive: true, force: true });
  await go("c");
  expect([used(), verdicts().C4, verdicts().C6, verdicts().C12]).toEqual([6, "couldn't tell", "couldn't tell", "couldn't tell"]);
});

test("a Repeat that fails as a whole, and a snapshot without code, are failures that say so", async () => {
  clay({ repeatGives: "failed", codeAt: "nowhere" });
  await go("c", person([[/<the throwaway webhook>|audiences create|"scheduled"/, "no"]]));
  expect([verdicts().C12, why("C12"), why("C10")]).toEqual(["fail", "One failing item failed the whole Repeat, though it is set to ignore errors.", "The snapshot shows the code step, but not its code anywhere."]);
  // Clay didn't hold the step test, so it ran at once: C11 reads that run without asking to approve anything.
  expect([verdicts().C11, sent("approvals")]).toEqual(["pass", []]);
});

test("a login that moves to another workspace stops the part, and nothing it made is taken for gone", async () => {
  // Enough calls to make both workflows; then the same login opens another workspace, which has none of this.
  clay({ moveAfter: 20 });
  const { code, io } = await go("c");
  expect([code, verdicts().C9, why("C9")]).toEqual([2, "fail", expect.stringContaining("stopped before its clean-up, so 2 things may still be in Clay")]);
  expect(io.screen.split("Still in Clay")[1]!.match(/^  workflow wf_live/gm)).toHaveLength(2);
  expect(sent("workflows delete")).toEqual([]);
  // Signed in to the first workspace again, the next run removes both, by the ids it kept.
  const left = read().workflows.map((w: { id: string }) => w.id) as string[];
  writeFileSync(state, JSON.stringify({ ...read(), calls: [], is: {} }));
  await go("c", person([[/two throwaway workflows/, "no"]]));
  expect(sent("workflows delete").map((c) => c[2])).toEqual(left);
  expect(read().workflows).toEqual([]);
});

// What can go wrong, each as the first security review described it ----------------------------------------------------

const made = () => JSON.parse(readFileSync(join(dir, "keep", "made.json"), "utf8")) as { kind: string; id: string | null; gone?: true; at: string }[];
/** Says no to every question about something else than `what`, so a test of one check stays short. */
const only = (what: RegExp) => person([[new RegExp(`^(?![\\s\\S]*(?:${what.source}|which workspace this login|type the client's name|two throwaway workflows|Removing what this|approvals approve|next to those))`), "no"]]);
const runsMade = () => sent("test-data run").length + sent("nodes test").length;

test("a workflow whose create was cut off by Ctrl-C stays on the list, and the next start removes it first", async () => {
  clay({ create: "cut" });
  const cut = await go("c");
  expect([cut.code, verdicts().C9, sent("create").length]).toEqual([2, "fail", 1]);
  expect(cut.io.screen).toMatch(/Still in Clay, as far as this script knows:\n  workflow \(Clay never gave its id\)/);
  const left = read().workflows[0].id;
  await go("c", only(/nothing else/));
  expect([sent("workflows delete")[0], read().workflows, verdicts().C9]).toEqual([["workflows", "delete", left], [], "pass"]);
});

test("a workflow that was made though Clay answered an error is found and removed; a held or refused one isn't waited for", async () => {
  clay({ create: "exit 1" });
  await go("c");
  expect([read().workflows, sent("workflows delete").length, verdicts().C9, why("C1").includes("exit 1 server_error")]).toEqual([[], 1, "pass", true]);
  expect(readFileSync(join(out, "results.json"), "utf8")).not.toContain("Ptarmigan");
  clay({ create: "held" });
  await go("c");
  expect([read().workflows, read().requests[0].decision, verdicts().C9]).toEqual([[], "denied", "pass"]);
});

test("a workflow Clay lists late is never taken for gone: C9 can't tell, and the next start removes it", async () => {
  clay({ create: "exit 5", listedMs: 1_500 });
  const first = await go("c");
  expect([first.code, verdicts().C9, made()[0]!.gone]).toEqual([3, "couldn't tell", undefined]);
  expect(first.io.screen).toContain("MAY BE THERE: workflow (Clay never gave its id)");
  await go("c", only(/nothing else/), { absent: 3_000 });
  expect([read().workflows, verdicts().C9]).toEqual([[], "pass"]);
});

test("one Clay never lists keeps C9 from passing until a person looked in Clay", async () => {
  // It was made, its answer was lost, and Clay never lists it.
  clay({ create: "exit 5", listedMs: 1e9 });
  await go("c");
  expect(verdicts().C9).toBe("couldn't tell");
  writeFileSync(join(dir, "keep", "made.json"), JSON.stringify(made().map((t) => ({ ...t, at: "2026-01-01T00:00:00.000Z" }))));
  const { io } = await go("c", only(/nothing else/));
  expect([verdicts().C9, why("C9"), made()[0]!.gone]).toEqual(["couldn't tell", expect.stringMatching(/^Clay never listed the workflow "\[GREENWARE CHECK\] refused .*\. If you see it in Clay, delete it\./), undefined]);
  expect(io.screen).toContain("Look for that name among the workflows in Clay yourself");
  expect(io.screen).toContain("Once you have looked and no workflow has that name, type gone.");
  await go("c", person([[/type gone/, "gone"], [/two throwaway workflows/, "no"]]));
  expect([verdicts().C9, why("C9").includes("that is what you saw in Clay"), made()[0]!.gone]).toEqual(["pass", true, true]);
});

test("a held create somebody approves before it is denied is found and removed", async () => {
  clay({ create: "held", elsewhere: "workflows.create" });
  await go("c");
  expect([sent("workflows delete").length, read().workflows, verdicts().C9]).toEqual([1, [], "pass"]);
  // The same, but Clay doesn't list it yet: it stays on the list.
  clay({ create: "held", elsewhere: "workflows.create" });
  const s = read();
  const io = person();
  const say = io.say.bind(io);
  io.say = (line) => {
    if (line?.includes("Looking for its name")) writeFileSync(state, JSON.stringify({ ...read(), workflows: [] }));
    say(line);
  };
  await go("c", io);
  expect([s.workflows, verdicts().C9, made()[0]!.gone]).toEqual([[], "couldn't tell", undefined]);
});

test("a charge that shows up late is waited for, and nothing starts after it", async () => {
  clay({ lateCost: { ms: 600, credits: 20 } });
  const { io } = await go("c", person(), { settle: 900 });
  expect([runsMade(), used(), verdicts().C2, verdicts().C12]).toEqual([1, 20, "couldn't tell", "couldn't tell"]);
  expect(io.screen).toContain("That is more than 6: Clay charged more than its own price.");
});

test("a charge that shows up after C2 stops C11 from approving its run", async () => {
  clay({ hold: true, lateCost: { after: "nodes test", credits: 20 } });
  await go("c", only(/test-data|nodes test/));
  expect([verdicts().C2, verdicts().C11, why("C11").includes("past 6 credits"), used()]).toEqual(["pass", "couldn't tell", true, 20]);
  expect(read().workflows).toEqual([]);
});

test("starting again counts what was charged before; only a finished run may be given new credits, with a yes", async () => {
  clay({ chargesMore: 4, loginEnds: "test-data run" });
  expect((await go("c", only(/test-data/))).code).toBe(2);
  const before = runsMade();
  expect(before).toBe(1);
  writeFileSync(state, JSON.stringify({ ...read(), is: { chargesMore: 4 } }));
  const again = await go("c");
  expect([runsMade(), used(), again.io.screen.includes("so 2 of 6 are left"), again.io.screen.includes("Allow 6 new")]).toEqual([before, 4, true, false]);
  const no = await go("c", person([[/Allow 6 new/, "no"]]));
  expect([runsMade(), no.io.screen.includes("Allow 6 new")]).toEqual([before, true]);
  await go("c");
  expect([runsMade(), used()]).toEqual([before + 1, 4]);
});

test("after a cut-off run whose workflows are gone, the next one still tells its own posts apart", async () => {
  clay({ http: { draft: 503 }, loginEnds: "publish" });
  expect((await go("c", only(/webhook|publish/))).code).toBe(2);
  // Its workflows were deleted by hand, so Clay knows nothing of them or their runs.
  writeFileSync(state, JSON.stringify({ ...read(), workflows: [], calls: [], is: {} }));
  await go("c", only(/webhook|publish/));
  expect([verdicts().C4, verdicts().C6, verdicts().C9]).toEqual(["pass", "pass", "pass"]);
});

test("a held run counts nothing once its request is denied, and stays counted when somebody else approved it", async () => {
  clay({ hold: true });
  await go("c", person([[/Approving starts|Approving runs|approve publishing|approve adding|approve the test/, "no"]]));
  expect(saved().creditsUsed).toEqual({ partC: 0, counted: 0, most: 6 });
  clay({ hold: true });
  const io = person([[/Approving starts/, "no"], [/nodes test| publish wf_|<the throwaway webhook>|audiences create|"scheduled"|third throwaway/, "no"]]);
  const ask = io.ask;
  io.ask = async (q) => {
    // While the clean-up asks, a person approves the held test run in Clay itself.
    if (/Removing what this script made/.test(io.screen.slice(-900))) writeFileSync(state, JSON.stringify({ ...read(), requests: read().requests.map((r: { decision: string | null; action: string }) => ({ ...r, decision: r.decision ?? (r.action === "workflows.test-data.run" ? "approved" : null) })) }));
    return ask(q);
  };
  await go("c", io);
  expect(saved().creditsUsed!.counted).toBe(1);
});

test("a lost credit record asks before it counts again, and a damaged one stops with what is left", async () => {
  const record = join(dir, "keep", "credits.json");
  clay({ chargesMore: 4, loginEnds: "test-data run" });
  await go("c", only(/test-data/));
  writeFileSync(state, JSON.stringify({ ...read(), is: { chargesMore: 4 } }));
  const before = runsMade();

  writeFileSync(record, "{ half a fi");
  const damaged = await go("c");
  expect([damaged.code, runsMade(), damaged.io.screen.includes(record)]).toEqual([2, before, true]);
  expect(damaged.io.screen.split("Still in Clay")[1]).toContain("workflow wf_live");

  rmSync(record);
  const no = await go("c", person([[/Allow 6 new/, "no"]]));
  expect([no.code, runsMade(), no.io.screen.includes("the record of what it used is missing")]).toEqual([2, before, true]);
  // Asked again, until it is answered: a record without an answer is still a lost one.
  const yes = await go("c");
  expect([runsMade(), yes.io.screen.includes("Allow 6 new credits?")]).toEqual([before + 1, true]);

  writeFileSync(join(dir, "keep", "made.json"), "[{}]");
  const list = await go("c");
  expect([list.code, list.io.screen.includes("Look in Clay for names that start with [GREENWARE CHECK]")]).toEqual([2, true]);
});

test("a run whose steps are still blank is never taken for a lost one", async () => {
  for (const [is, id] of [[{ runsPaused: true, blankMs: { paused: 700 } }, "C6"], [{ runsDrafts: true, blankMs: { unpublished: 700 } }, "C4"]] as const) {
    clay({ ...is, lostRun: true });
    await go("c", only(/test-data|webhook|publish/), { absent: 1_200 });
    expect([id, verdicts()[id]]).toEqual([id, "fail"]);
  }
  // Still blank when the watch ends: that settles nothing, and is no pass.
  clay({ runsPaused: true, blankMs: { paused: 60_000 }, lostRun: true });
  await go("c", only(/test-data|webhook|publish/));
  expect(verdicts().C6).toBe("couldn't tell");
});

test("a workspace without budgets is used without one, and the screen says what that means", async () => {
  clay({ budgetsFail: "plan_upgrade_required" });
  const { io } = await go("c", only(/publish/));
  expect([sent("--budget-id"), sent("workflows create").length > 1, verdicts().C3]).toEqual([[], true, "pass"]);
  // Where the limit would be set, and again before the first run.
  expect(io.screen.split("Clay's own spending limit isn't in place here")).toHaveLength(3);
});

test("a run that never ends counts at the most it can cost, and nothing starts beside it", async () => {
  clay({ neverEnds: true });
  const { io } = await go("c", person(), { appear: 400 });
  expect([runsMade(), saved().creditsUsed, why("C2").includes("hasn't said for good")]).toEqual([1, { partC: 0, counted: 1, most: 6 }, true]);
  expect(io.screen).toContain("it may become 1");
});

test("C5 passes on Clay's own code for a changed draft, and on no other error", async () => {
  for (const [status, code, verdict] of [[500, "server_error", "couldn't tell"], [403, "auth_forbidden", "couldn't tell"], [409, "conflict", "pass"]] as const) {
    clay({ hold: true, publishAnswer: { status, code } });
    await go("c", only(/publish/));
    expect([verdicts().C5, why("C5").includes(`status ${status}, ${code}`)]).toEqual([verdict, true]);
  }
  clay({ hold: true, approveFails: true });
  await go("c", only(/publish/));
  expect([verdicts().C5, why("C5").includes("exit 1 server_error")]).toEqual(["couldn't tell", true]);
  expect(readFileSync(join(out, "results.json"), "utf8")).not.toContain("Ptarmigan");
});

test("a post that may never have reached the webhook settles nothing; Clay's own no does", async () => {
  const posts = /webhook|publish/;
  for (const [answers, c4, c6] of [[{ draft: 503 }, "couldn't tell", "pass"], [{ paused: 429 }, "pass", "couldn't tell"], [{ draft: 302, paused: 302 }, "couldn't tell", "couldn't tell"], [{ draft: 404, paused: 410 }, "pass", "pass"], [{ live: 503 }, "couldn't tell", "couldn't tell"]] as const) {
    clay({ http: answers });
    await go("c", only(posts));
    expect([answers, verdicts().C4, verdicts().C6]).toEqual([answers, c4, c6]);
  }
});

test("runs are matched to what was posted: late ones, and those resuming starts", async () => {
  const posts = /webhook|publish/;
  clay({ runsDrafts: true, runLateMs: { unpublished: 700 } });
  await go("c", only(posts));
  expect([verdicts().C4, verdicts().C6]).toEqual(["fail", "pass"]);
  clay({ resumeRuns: true });
  await go("c", only(posts));
  expect([verdicts().C6, why("C6")]).toEqual(["fail", "resuming also ran what was posted while paused."]);
  // The same run, listed only after the watch, then one that can't be read.
  clay({ runsPaused: true, runLateMs: { paused: 400 } });
  await go("c", only(posts), { absent: 800 });
  expect(verdicts().C6).toBe("fail");
  clay({ runsPaused: true, noSteps: ["paused"] });
  await go("c", only(posts));
  expect([verdicts().C4, verdicts().C6, why("C6").includes("can't be tied to a post")]).toEqual(["couldn't tell", "couldn't tell", true]);
});

test("a held request has to show what C1 and C2 claim", async () => {
  const want = { "no rows": ["fail", "pass"], "no input": ["fail", "couldn't tell"], "strange key": ["pass", "fail"], "other step": ["pass", "fail"] };
  for (const [request, verdict] of Object.entries(want)) {
    clay({ hold: true, request });
    await go("c", only(/test-data|nodes test/));
    expect([request, verdicts().C1, verdicts().C2]).toEqual([request, ...verdict]);
  }
  expect(why("C2")).toContain("doesn't name its step in nodeId");
  // An action named like a built-in property is one gw doesn't know, not a crash.
  clay({ hold: true, request: "odd action" });
  await go("c", only(/test-data|nodes test/));
  expect([verdicts().C2, why("C2")]).toEqual(["fail", "Clay calls a held step test constructor, which gw doesn't take for one."]);
});

test("a login that ends midway lists what is left; the next run removes it", async () => {
  clay({ loginEnds: 24 });
  const { code, io } = await go("c");
  expect([code, verdicts().C9, why("C9").includes("run Part C")]).toEqual([2, "fail", true]);
  expect(io.screen.split("Still in Clay")[1]).toContain("workflow wf_live");
  expect(io.screen).toContain("Sign in again (gw client login)");
  writeFileSync(state, JSON.stringify({ ...read(), is: {} }));
  await go("c", only(/nothing else/));
  expect([read().workflows, verdicts().C9]).toEqual([[], "pass"]);
});

test("Part C makes nothing without the admin role, without the budgets, or before an earlier run is cleaned up", async () => {
  clay({ role: "workspace-member" });
  const member = await go("c");
  expect([member.code, sent("create"), member.io.screen.includes('is "workspace-member"')]).toEqual([2, [], true]);

  clay({ budgetsFail: "server_error" });
  await go("c");
  expect([sent("create"), why("C1")]).toEqual([[], expect.stringContaining("exit 1 server_error")]);
  expect(readFileSync(join(out, "results.json"), "utf8")).not.toContain("Ptarmigan");

  clay();
  await go("c", person([[/Removing what this script made/, "no"]]));
  const creates = sent("create").length;
  const again = await go("c", person([[/Removing what this script made/, "no"]]));
  expect([again.code, sent("create").length, again.io.screen.includes("nothing new was made")]).toEqual([2, creates, true]);
});

test("C3 can't tell when Clay calls the draft valid", async () => {
  for (const hold of [true, false]) {
    clay({ hold, callsValid: true });
    await go("c", only(/publish/));
    expect([verdicts().C3, why("C3").includes("calls the draft valid")]).toEqual(["couldn't tell", true]);
  }
});

test("show says which results are from another commit, and A9 knows another build of gw", async () => {
  await go("b", person([[/Run this/, "no"], [/type the client/, "Kestrel"]]));
  mkdirSync(out, { recursive: true });
  writeFileSync(join(out, "results.json"), JSON.stringify({ about: "", clay: "live", results: [{ id: "B1", verdict: "pass", commit: "0123456789ab", at: "2026-12-01T09:30:00.000Z", why: "", ran: [] }] }));
  const io = person();
  expect(await main(["show"], { io, out, keep: join(dir, "keep") })).toBe(3);
  expect(io.screen).toContain("1 of these results is from another commit");
  expect(io.screen).toContain("Won deals in Salesforce, by date  (2026-12-01 09:30 UTC, on 0123456789ab)\n");

  const launcher = join(dir, "gw");
  const repo = join(import.meta.dir, "..");
  writeFileSync(launcher, `#!/bin/sh\nexec bun --config="${repo}/src/runtime.bunfig.toml" --no-env-file "${repo}/src/cli/main.ts" "$@"\n`);
  expect([notThisBuild(launcher), notThisBuild(null)]).toEqual([null, "gw isn't installed here."]);
  writeFileSync(launcher, `#!/bin/sh\nexec bun --config="${dir}/src/runtime.bunfig.toml" --no-env-file "${dir}/src/cli/main.ts" "$@"\n`);
  expect(notThisBuild(launcher)).toContain("isn't built from this commit");
});

test("only listed commands may be sent, and changes only to what the script made", () => {
  const made = new Made(join(dir, "made.json"));
  made.add({ kind: "workflow", id: "wf_mine1", name: "x", workspace: WS });
  const c = (...args: string[]) => refusal("c", args, made, WS);
  expect(c("workflows", "delete", "wf_mine1")).toBeNull();
  expect(c("workflows", "delete", "wf_theirs1")).toContain("didn't make it");
  expect(refusal("c", ["workflows", "delete", "wf_mine1"], made, "ws_other1")).toContain("didn't make it");
  expect(c("workflows", "publish", "wf_mine1")).toContain("never launches sequences");
  expect(c("approvals", "approve", "aar_1")).toContain("didn't make it");
  for (const args of [["login"], ["workspaces", "switch", "ws_1"], ["credits", "top-up"], ["sequences", "launch", "seq_1"], ["audiences", "records", "write"], ["workflows", "runs", "test", "wf_mine1"], ["nonsense", "delete"]]) expect(c(...args)).not.toBeNull();
  const b = (...args: string[]) => refusal("b", args, made, WS);
  const soql = (q: string) => b("workflows", "actions", "test", "d0c0a70d-7c1e-40de-b214-9d8d82672770", "salesforce-lookup-via-soql", "--inputs", JSON.stringify({ soql_query: q }));
  expect([b("workflows", "list"), soql("SELECT Id FROM Account")]).toEqual([null, null]);
  expect(soql("DELETE FROM Account")).not.toBeNull();
  expect(b("workflows", "actions", "test", "pkg", "create-object", "--inputs", '{"soql_query":"SELECT Id FROM Account"}')).not.toBeNull();
  expect(b("workflows", "delete", "wf_mine1")).toContain("Part B only reads");
});

test("what is kept has every key and no value of the client's", () => {
  expect(shape({ id: "wf_a1b2c3", status: "live", name: "Ptarmigan", owner: { email: "a@b.example" }, inputs: { "Jo's note": "x" }, createdAt: "2026-01-31T23:59:59.999Z", limitations: 41, count: 3, ok: null, data: [1, 2, 3] }))
    .toEqual({ id: "<wf id>", status: "live", name: "<text>", owner: { email: "<email>" }, inputs: { "<key 1>": "<text>" }, createdAt: "<date with milliseconds>", "<key 7>": "<number>", count: 3, ok: null, data: ["<number>", "<number>", "… 1 more"] });
  // A client's field can be called anything, also a word that is kept elsewhere.
  expect(shape({ filter: { type: "BinOp", key: "kestrel_tier" }, tools: [{ key: "salesforce-lookup-via-soql" }, { key: "ptarmigan-crm" }], outputSchema: { status: { type: "Ptarmigan" } }, ptarmigan: { status: "live" }, status: "Ptarmigan" }))
    .toEqual({ filter: { type: "BinOp", key: "<text>" }, tools: [{ key: "salesforce-lookup-via-soql" }, { key: "<text>" }], outputSchema: { "<key 1>": { "<key 1>": "<text>" } }, "<key 4>": { "<key 1>": "<text>" }, status: "<text>" });
  expect(shape({ status: "live", count: 3 }, { rows: true })).toEqual({ status: "<text>", count: "<number>" });
  expect(scrub("Jo Reed (jo@x.example, +1 415 555 0134) of Acme sent wf_a1b2c3 with 005SIM000000001AAA to https://x.example/hook/9 key sk9f8e7d6c5b4a3f2e1d0c", ["Acme", "Jo Reed"]))
    .toBe("<name> (<email>, <number>) of <name> sent <wf id> with <id> to <url> key <key>");
  expect(scrub("Acmeville isn't Acme", ["Acme"])).toBe("Acmeville isn't <name>");
});

test("arguments, exit codes, prices, sleep and the crontab line", () => {
  expect(parseArgs(["b"])).toBe("Part B needs --client <id>");
  expect(parseArgs(["a", "--only", "a1,A8"])).toEqual({ part: "a", only: ["A1", "A8"] });
  expect(parseArgs(["a", "--only", "A99"])).toBe("Part A has no check A99");
  expect(parseArgs(["b", "--client", "x", "--only", "b12"])).toEqual({ part: "b", client: "x", only: ["B12"] });
  expect(parseArgs(["b", "--client", "x", "--only", "A1"])).toBe("Part B has no check A1");
  expect(parseArgs(["c", "--client", "x", "--only", "C1"])).toContain("build on each other");
  expect(parseArgs(["d"])).toBe('there is no part "d"');
  const v = (...xs: ("pass" | "fail" | "couldn't tell")[]) => exitCode(xs.map((verdict) => ({ verdict, why: "" })));
  expect([v("pass"), v("pass", "couldn't tell"), v("couldn't tell", "fail")]).toEqual([0, 3, 1]);
  expect([price({ creditCost: 0 }), price({ creditCost: { basic: 1, actionExecution: 1 } }), price({}), price(undefined)]).toEqual([0, 2, null, null]);
  let now = 0;
  const meter = sleepMeter(() => now);
  for (const t of [1_000, 2_000, 62_000, 63_000]) (now = t), meter.tick();
  expect(meter.longest()).toBe(60_000);
  expect(withoutOurs(`5 * * * * mine\n* * * * * /bin/sh 'x' ${CRON_MARK}\n# note\n`)).toBe("5 * * * * mine\n# note\n");
  expect([cronLines({ status: 0, stdout: "5 * * * * mine\n" }), cronLines({ status: 1, stderr: "crontab: no crontab for jo" })]).toEqual(["5 * * * * mine", ""]);
  expect(() => cronLines({ status: 1, stderr: "crontab: Operation not permitted" })).toThrow("nothing was added");
});

test("what a Repeat handed on is read wherever the list sits", () => {
  const [a, b] = [{ got: "one" }, { got: "three" }];
  expect([handedOn({ results: [a, b] }), handedOn([a, b]), handedOn({ result: { 0: a, 1: b } })]).toEqual(["left out", "left out", "left out"]);
  expect([handedOn([a, null, b]), handedOn({ results: [a, {}, b] }), handedOn([a, { got: null }, b])]).toEqual(["empty", "empty", "empty"]);
  expect([handedOn([a, { error: "ValueError" }, b]), handedOn([a, { got: "bad" }, b])]).toEqual(["with something in its place", "as it came in"]);
  expect([handedOn({ results: [a] }), handedOn(null), handedOn("one three"), handedOn([[a, b]])]).toEqual([null, null, null, "left out"]);
  expect([whereIs({ name: "x", code: "abc" }, "bc"), whereIs({ v: [{ code: "abc" }] }, "bc"), whereIs({ code: null }, "bc")]).toEqual(["code", "v.0.code", null]);
});

test("the guide lists every check there is, by id and title", () => {
  const page = readFileSync(join(import.meta.dir, "..", "RELEASE-CHECKS.md"), "utf8");
  for (const c of [CHECKS_A, CHECKS_B, CHECKS_C].flatMap((x) => Object.values(x))) expect([c.id, page.includes(`| ${c.id} | ${c.title}`)]).toEqual([c.id, true]);
  expect(page).toContain(`starts no run that could take it past ${MOST_CREDITS} credits by Clay's own prices`);
});

test("in a real terminal, Ctrl-D is a no", async () => {
  let screen = "";
  const script = join(import.meta.dir, "..", "scripts", "release-checks.ts");
  const p = Bun.spawn([process.execPath, "-e", `const { terminalIo, yes } = await import(${JSON.stringify(script.replace(".ts", "/record.ts"))}); const io = terminalIo(); const said = [await yes(io, "A?"), await yes(io, "B?")]; process.stdout.write("ANSWERS " + said.join(" ") + "\\n"); io.close(); process.exit(0);`], {
    terminal: { cols: 100, rows: 20, data(t, d) {
      screen += Buffer.from(d).toString();
      if (/A\? Type yes or no: $/.test(screen)) t.write("yes\n");
      if (/B\? Type yes or no: $/.test(screen)) t.write("\x04");
    } },
  });
  const code = await p.exited;
  endShell(p);
  expect(code).toBe(0);
  expect(screen).toContain("ANSWERS true false");
});
