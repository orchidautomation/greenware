/**
 * The last checks before a release (scripts/release-checks.ts), on a stand-in for live Clay: what they refuse, what they
 * keep, what they remove, and what each answer of Clay's makes them say. Part A's own runs need a Mac and minutes.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addClient, initFactory } from "../src/core/factory.ts";
import { main, parseArgs } from "../scripts/release-checks.ts";
import { Made, refusal, shown } from "../scripts/release-checks/clay.ts";
import { CHECKS_A, CRON_MARK, cronLines, sleepMeter, withoutOurs } from "../scripts/release-checks/part-a.ts";
import { CHECKS_B, price } from "../scripts/release-checks/part-b.ts";
import { CHECKS_C, handedOn, MOST_CREDITS, whereIs } from "../scripts/release-checks/part-c.ts";
import { exitCode, type Io, type Report, scrub, shape } from "../scripts/release-checks/record.ts";

setDefaultTimeout(60_000);
const WS = "ws_kestrel1";
const was = process.env.GW_CLAY_BIN;
let dir: string;
let out: string;
let state: string;
let server: ReturnType<typeof Bun.serve>;

const read = () => JSON.parse(readFileSync(state, "utf8"));
/** Clay as it is for one test: `is` as test/fake-clay-release.ts explains it. */
function clay(is: Record<string, unknown> = {}): void {
  const others = Array.from({ length: Number(is.others ?? 0) }, (_, i) => ({ id: `wf_theirs${i + 1}`, name: "Ptarmigan nurture", publishedSnapshotId: "snap_theirs1", triggers: [], nodes: [], runs: [], rows: [], snapshots: { snap_theirs1: [{ id: "wfn_1", name: "Look up", nodeType: "tool", tools: [{ toolType: "clay_action", actionKey: "salesforce-lookup-via-soql" }] }] } }));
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
    fetch(req) {
      const s = read();
      const w = s.workflows.find((x: { id: string }) => req.url.endsWith(x.id));
      const status = w.triggers[0].status;
      if (status === "live" || (status === "paused" && s.is.runsPaused) || (status === "draft" && s.is.runsDrafts)) w.runs.unshift({ runId: `wfr_hook${++s.seq}` });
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

/** A person at the keyboard: the first pattern that fits the question gives the answer, else yes. */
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
      const a = answers.find(([re]) => re.test(since.split("Run this?").slice(-2).join("Run this?")));
      return a ? a[1] : /type the client's name/.test(question) ? "Kestrel" : "yes";
    },
  };
  return io;
}
const go = async (part: "b" | "c", io = person()) => ({ code: await main([part, "--client", "kestrel", "--factory", join(dir, "factory")], { io, out, waits: { appear: 3_000, absent: 150, every: 20 } }), io });
const saved = (): Report => JSON.parse(readFileSync(join(out, "results.json"), "utf8"));
const verdicts = () => Object.fromEntries(saved().results.map((r) => [r.id, r.verdict]));
const why = (id: string) => saved().results.find((r) => r.id === id)!.why;
const sent = (word: string) => (read().calls as string[][]).filter((c) => c.join(" ").includes(word));

test("nothing is sent until a person types the client's name, and never to another workspace", async () => {
  const wrong = await go("c", person([[/type the client's name/, "kestrl"]]));
  expect(wrong.code).toBe(2);
  expect(wrong.io.screen).toContain(`Kestrel Freight (${WS})`);
  expect(wrong.io.screen).toContain(`THE MOST IT CAN COST: ${MOST_CREDITS} credits`);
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
  expect(verdicts()).toEqual({ B1: "pass", B2: "pass", B3: "pass", B4: "pass", B5: "pass", B6: "pass", B7: "pass", B8: "pass", B9: verdicts().B9!, B10: "pass", B11: "pass" });
  expect(why("B11")).toBe("Blanks match not in: all 10 companies counted, 3 of them with the field blank.");
  expect(code).toBe(verdicts().B9 === "pass" ? 0 : 3);
  for (const word of ["create", "update", "publish", "delete", "approve"]) expect(sent(word)).toEqual([]);
  const file = readFileSync(join(out, "results.json"), "utf8");
  for (const secret of ["Robin", "Quill", "robin@", "Ptarmigan", "Kestrel", "kestrel", "005SIM", "006SIM", "8801", "aa_9z8y7", "tier", WS, "Freight_New"]) expect([secret, file.includes(secret)]).toEqual([secret, false]);
  expect(statSync(join(out, "results.json")).mode & 0o777).toBe(0o600);
  // Each command is on screen, whole, before the question that sends it.
  for (const call of read().calls as string[][]) expect(io.screen).toContain(`$ ${shown(call)}`);
});

test("Part B says what a different Clay means: blank IDs empty the answer, and queries that cost are seen", async () => {
  clay({ blanksEmpty: true, queryCost: 2 });
  const { io } = await go("b", person([[/audiences|users|claygents|functions/, "no"]]));
  expect([verdicts().B2, why("B2")]).toEqual(["fail", "Blank IDs empty the answer: nothing came back until the inner query left blanks out."]);
  expect(io.screen).toContain("NOT FREE: Clay's catalog prices one query at 2.");
  expect([verdicts().B10, why("B10")]).toEqual(["fail", expect.stringContaining("fell by 14 data")]);
  // A no skips that check alone.
  expect([verdicts().B4, why("B4")]).toEqual(["couldn't tell", "Not run: you didn't say yes."]);
});

test("Part B says so when not in loses the records with a blank field", async () => {
  clay({ blanksLeftOut: true });
  await go("b", person([[/soql_query|app-accounts|users|claygents|functions/, "no"]]));
  expect([verdicts().B11, why("B11")]).toEqual(["fail", "Blanks do NOT match not in: 7 of 10 companies counted, without the 3 whose field is blank."]);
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
  expect(saved().results.map((r) => r.why).join("\n")).not.toMatch(/kestrel/i);
  expect(why("C1")).toContain("it shows the workflow, its rows, the caller (scopeType), and sourceRunId is not there. Approving it answered with the run's id");
  expect(why("C3")).toContain("status 400, validation_error, with a message");
  expect(saved().creditsUsed).toEqual({ partC: 0, most: MOST_CREDITS });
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
  clay({ loseCreate: true, others: 1 });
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
  rmSync(out, { recursive: true });
  await go("c");
  expect([used(), verdicts().C4, verdicts().C6, verdicts().C12]).toEqual([6, "couldn't tell", "couldn't tell", "couldn't tell"]);
});

test("a Repeat that fails as a whole, and a snapshot without code, are failures that say so", async () => {
  clay({ repeatGives: "failed", codeAt: "nowhere" });
  await go("c", person([[/unpublished|"live"|audiences create|"scheduled"/, "no"]]));
  expect([verdicts().C12, why("C12"), why("C10")]).toEqual(["fail", "One failing item failed the whole Repeat, though it is set to ignore errors.", "The snapshot shows the code step, but not its code anywhere."]);
  // Clay didn't hold the step test, so it ran at once: C11 reads that run without asking to approve anything.
  expect([verdicts().C11, sent("approvals")]).toEqual(["pass", []]);
});

test("a login that moves to another workspace stops the part, and nothing it made is taken for gone", async () => {
  // Enough calls to make both workflows; then the same login opens another workspace, which has none of this.
  clay({ moveAfter: 20 });
  const { code, io } = await go("c");
  expect([code, verdicts().C9, why("C9")]).toEqual([2, "fail", expect.stringContaining("nothing was removed")]);
  expect(io.screen.match(/MAY STILL BE THERE: workflow/g)).toHaveLength(2);
  expect(sent("workflows delete")).toEqual([]);
  // Signed in to the first workspace again, the next run removes both, by the ids it kept.
  const left = read().workflows.map((w: { id: string }) => w.id) as string[];
  writeFileSync(state, JSON.stringify({ ...read(), calls: [], is: {} }));
  await go("c", person([[/two throwaway workflows/, "no"]]));
  expect(sent("workflows delete").map((c) => c[2])).toEqual(left);
  expect(read().workflows).toEqual([]);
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
  expect(shape({ id: "wf_a1b2c3", status: "live", name: "Ptarmigan", owner: { email: "a@b.example" }, inputs: { "Jo's note": "x" }, at: "2026-01-31T23:59:59.999Z", n: 41, count: 3, ok: null, data: [1, 2, 3] }))
    .toEqual({ id: "<wf id>", status: "live", name: "<text>", owner: { email: "<email>" }, inputs: { "<key 1>": "<text>" }, at: "<date with milliseconds>", n: "<number>", count: 3, ok: null, data: [1, 2, "… 1 more"] });
  expect(shape({ status: "live", count: 3 }, { rows: true })).toEqual({ status: "<text>", count: "<number>" });
  expect(scrub("Jo Reed (jo@x.example, +1 415 555 0134) of Acme sent wf_a1b2c3 with 005SIM000000001AAA to https://x.example/hook/9 key sk9f8e7d6c5b4a3f2e1d0c", ["Acme", "Jo Reed"]))
    .toBe("<name> (<email>, <number>) of <name> sent <wf id> with <id> to <url> key <key>");
  expect(scrub("Acmeville isn't Acme", ["Acme"])).toBe("Acmeville isn't <name>");
});

test("arguments, exit codes, prices, sleep and the crontab line", () => {
  expect(parseArgs(["b"])).toBe("Part B needs --client <id>");
  expect(parseArgs(["a", "--only", "a1,A8"])).toEqual({ part: "a", only: ["A1", "A8"] });
  expect(parseArgs(["a", "--only", "A99"])).toBe("Part A has no check A99");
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

test("the one-page checklist lists every check there is, by id and title", () => {
  const page = readFileSync(join(import.meta.dir, "..", "RELEASE-CHECKS.md"), "utf8");
  for (const c of [CHECKS_A, CHECKS_B, CHECKS_C].flatMap((x) => Object.values(x))) expect([c.id, page.includes(`| ${c.id} | ${c.title}`)]).toEqual([c.id, true]);
  expect(page).toContain(`at most ${MOST_CREDITS} credits`);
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
  expect(await p.exited).toBe(0);
  expect(screen).toContain("ANSWERS true false");
});
