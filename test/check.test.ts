import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as briefs from "../src/core/briefs.ts";
import { checkAll, checkClient, checkProblems, checkCachePath, schedulePeriodHours, uncheckedPlays } from "../src/core/check.ts";
import { creditEstimate, planVolume } from "../src/core/credits.ts";
import { clientDir, type Factory, loadFactory } from "../src/core/factory.ts";
import { injectFault, clearFaults } from "../src/clay/twin-faults.ts";
import { FUNCTION_RECORD } from "../src/core/function-records.ts";
import { INBOX_KINDS, inboxLine, listInbox } from "../src/core/inbox.ts";
import { acknowledge, parseDuration } from "../src/core/inbox-acks.ts";
import { createPlay, loadPlay, playDir, savePlay, type PlayRef } from "../src/core/play.ts";
import { type TempFactory, tempFactory, callRecord } from "./helpers.ts";
import { addRuns, liveSnapshot, pauseTriggers, publishedPlay, republishEdited, schedule, signSnapshot, unpublish } from "./twin-post-publish.ts";

// The post-publish check behind the triage inbox (ORCHID-280), on twin fixtures. One play is published once; each
// test starts from a copy of that factory and changes the twin the way live Clay would change.

let base: TempFactory;
let pristine: string;
let t: { f: Factory; root: string };
let ref: PlayRef;
let wf: string;
let publishedAt: string;

beforeAll(async () => {
  base = tempFactory();
  const p = await publishedPlay(base.f);
  ref = p.ref;
  wf = p.workflowId;
  publishedAt = p.publishedAt;
  pristine = mkdtempSync(join(tmpdir(), "gw-check-pristine-"));
  cpSync(base.f.root, pristine, { recursive: true });
}, 120_000);

afterAll(() => {
  base?.cleanup();
  if (pristine) rmSync(pristine, { recursive: true, force: true });
});

beforeEach(() => {
  if (t?.root) rmSync(t.root, { recursive: true, force: true });
  const root = mkdtempSync(join(tmpdir(), "gw-check-"));
  cpSync(pristine, root, { recursive: true });
  t = { f: loadFactory(root), root };
});

const ledger = () => readFileSync(join(clientDir(t.f, "acme"), "ledger.jsonl"), "utf8").trim().split("\n").filter(callRecord).map((l) => JSON.parse(l) as { class: string; stage: string; args: string[]; play: string | null });
const kinds = () => listInbox(t.f).map((x) => x.kind);

test("a healthy published workflow raises nothing, and the check is cached so gw inbox makes no Clay call", () => {
  addRuns(t.f, wf, [{ status: "completed" }, { status: "completed" }]);
  const r = checkClient(t.f, "acme");
  expect(r.plays).toEqual([{ play: "acme/lookalikes", workflowId: wf, items: [], functions: ["t_suppress"] }]);
  expect(existsSync(checkCachePath(t.f, "acme"))).toBe(true);
  const before = ledger().length;
  expect(listInbox(t.f)).toEqual([]);
  expect(ledger().length).toBe(before);
});

test("gw check makes only read-class Clay calls, recorded in the ledger as a person's reads, and spends nothing", () => {
  addRuns(t.f, wf, [{ status: "completed", credits: 3 }, { status: "failed" }]);
  const spentBefore = loadPlay(t.f, ref).spend;
  const before = ledger().length;
  checkAll(t.f);
  const calls = ledger().slice(before);
  expect(calls.length).toBeGreaterThanOrEqual(3);
  expect(new Set(calls.map((c) => c.class))).toEqual(new Set(["read"]));
  expect(new Set(calls.map((c) => c.stage))).toEqual(new Set(["human"]));
  expect(calls.map((c) => c.args.slice(0, 3).join(" "))).toEqual(expect.arrayContaining(["workflows get " + wf, "workflows runs list"]));
  expect(loadPlay(t.f, ref).spend).toEqual(spentBefore);
});

test("broken: failing runs since publish", () => {
  const ids = addRuns(t.f, wf, [{ status: "completed" }, { status: "failed" }, { status: "failed" }, { status: "failed" }, { status: "failed" }]);
  checkClient(t.f, "acme");
  const [item] = listInbox(t.f);
  expect(item).toMatchObject({ key: "broken:acme/lookalikes", kind: "broken", play: "acme/lookalikes", title: "4 of the last 5 runs failed" });
  expect(item!.next).toBe(`gw clay --client acme workflows runs get ${ids.at(-1)}`);
});

test("one failure followed by successes is not broken", () => {
  addRuns(t.f, wf, [{ status: "failed" }, { status: "completed" }, { status: "completed" }]);
  checkClient(t.f, "acme");
  expect(kinds()).toEqual([]);
});

test("off: unpublished in Clay", () => {
  addRuns(t.f, wf, [{ status: "failed" }]);
  unpublish(t.f, wf);
  checkClient(t.f, "acme");
  const items = listInbox(t.f);
  expect(items).toHaveLength(1); // off says it all: a workflow that's off isn't also "broken"
  // Clay still shows its trigger live, and nobody has tried whether that starts an unpublished workflow.
  const title = `off in Clay: unpublished since Greenware published it on ${publishedAt.slice(0, 10)}`;
  expect(items[0]).toMatchObject({ kind: "off", title: `${title}; not confirmed that nothing can start it`, next: "gw pause acme/lookalikes", detail: expect.stringContaining("unpublished; not confirmed that its live trigger can't start it") });
  pauseTriggers(t.f, wf);
  checkClient(t.f, "acme");
  items.splice(0, 1, ...listInbox(t.f));
  expect(items).toEqual([expect.objectContaining({ kind: "off", title })]);
  expect(items[0]!.next).toBe('gw inbox ack off:acme/lookalikes --reason "<why it is off>"');
});

test("off: every trigger paused", () => {
  pauseTriggers(t.f, wf);
  checkClient(t.f, "acme");
  expect(listInbox(t.f)[0]).toMatchObject({ kind: "off", title: expect.stringContaining("paused") });
});

test("drift: edited and republished in Clay since Gate B", () => {
  const snap = republishEdited(t.f, wf);
  checkClient(t.f, "acme");
  const [item] = listInbox(t.f);
  expect(item).toMatchObject({ kind: "drift", facts: snap });
  expect(item!.next).toStartWith('gw idea acme "change acme/lookalikes:');
});

test("spend: runs cost well over the per-run estimate", () => {
  const est = creditEstimate(t.f, ref)!;
  addRuns(t.f, wf, [{ status: "completed", credits: est.total! * 4 }, { status: "completed", credits: est.total! * 4 }]);
  checkClient(t.f, "acme");
  const [item] = listInbox(t.f);
  expect(item!.kind).toBe("spend");
  expect(item!.title).toStartWith(`2 runs cost ~${est.total! * 8} credits, 3.5× what Gate B said: about 14 to 16 credits a run`);
  expect(item!.next).toBe(`gw clay --client acme workflows analysis runs ${wf}`);
});

test("spend: each run on estimate, but far more runs than the month was planned for", () => {
  const est = creditEstimate(t.f, ref)!;
  // A run is one record: each costs what the tests did, yet there are many months' worth of them. This draft names no
  // audience, so Gate B couldn't say what a month costs, and the runs are held against the plan's.
  const many = planVolume(t.f, ref)! * 3;
  addRuns(t.f, wf, Array.from({ length: many }, () => ({ status: "completed" as const, credits: est.total! })));
  checkClient(t.f, "acme");
  const [item] = listInbox(t.f);
  expect(item!.kind).toBe("spend");
  expect(item!.title).toMatch(/^\d+ runs for ~\d+ credits since \d{4}-\d\d-\d\d, \d+(\.\d)?× the plan's 33 runs a month$/);
});

test("spend: with no month's cost and no number of runs in the plan, gw check says that a month can't be compared", () => {
  const est = creditEstimate(t.f, ref)!;
  const notes = () => checkClient(t.f, "acme").plays[0]!.notes ?? [];
  // Gate B couldn't say what a month costs, and the plan's runs are there to hold against.
  expect(notes()).toEqual([]);
  const plan = join(playDir(t.f, ref), "plan.md");
  const text = readFileSync(plan, "utf8");
  writeFileSync(plan, text.replace(/^## Cost estimate[\s\S]*?(?=^## )/m, "## Cost estimate\n\nNot known yet.\n\n"));
  expect(planVolume(t.f, ref)).toBeNull();
  // It hasn't run since it was published, so it has spent nothing to compare.
  expect(notes()).toEqual([]);
  addRuns(t.f, wf, [{ status: "completed", credits: est.total! }]);
  const said = "what it spends in a month can't be compared: what a month costs wasn't known at Gate B, and the plan doesn't say how many runs a month it counts on";
  expect(notes()).toEqual([said]);
  // It is no fault of the play, and one run is still held against what a run cost.
  expect(kinds()).not.toContain("spend");
  addRuns(t.f, wf, Array.from({ length: 3 }, () => ({ status: "completed" as const, credits: est.total! * 4 })));
  expect(notes()).toEqual([said]);
  expect(listInbox(t.f).find((x) => x.kind === "spend")!.title).toContain("what Gate B said: about 14 to 16 credits a run");
});

/** The same workflow, live for a play that no whole test run was ever measured for. `cost`: its plan's section; `clay`: Clay's estimate of a run. */
function unmeasured(cost: string, clay?: number) {
  const { publishedSnapshotId } = JSON.parse(readFileSync(join(playDir(t.f, ref), "published.json"), "utf8")) as { publishedSnapshotId: string };
  const functions = readFileSync(join(playDir(t.f, ref), FUNCTION_RECORD), "utf8");
  rmSync(playDir(t.f, ref), { recursive: true });
  const play = createPlay(t.f, "acme", "lookalikes of closed-won", { id: "unmeasured" });
  savePlay(t.f, { ...play, status: "done" });
  writeFileSync(join(playDir(t.f, play), "published.json"), JSON.stringify({ workflowId: wf, publishedSnapshotId, publishedAt }));
  writeFileSync(join(playDir(t.f, play), "plan.md"), `# Plan\n\n## Cost estimate\n\n${cost}\n\n## Steps\n`);
  writeFileSync(join(playDir(t.f, play), FUNCTION_RECORD), functions);
  liveSnapshot(t.f, play, wf, publishedSnapshotId);
  if (clay !== undefined) signSnapshot(t.f, play, (s) => void (s.estimatedCredits = { data: clay, action: 0, hasFanOut: false }));
  const ran = (n: number, credits: number) => addRuns(t.f, wf, Array.from({ length: n }, () => ({ status: "completed" as const, credits })));
  const check = () => {
    const [p] = checkClient(t.f, "acme").plays;
    expect([p!.play, p!.error]).toEqual(["acme/unmeasured", undefined]);
    return { notes: p!.notes ?? [], spend: p!.items.filter((x) => x.kind === "spend").map((x) => x.title) };
  };
  return { play, ran, check };
}
const NO_FIGURE = "what it spends in a month can't be compared: there is no figure of what a month costs, and the plan doesn't say how many runs a month it counts on";

test("spend: a play no run was measured for, with no figure in its plan, gets the note once it has run, and not before", () => {
  const { play, ran, check } = unmeasured("Not known yet.");
  expect(creditEstimate(t.f, play)).toBeNull();
  expect(check()).toEqual({ notes: [], spend: [] });
  ran(300, 14);
  expect(check()).toEqual({ notes: [NO_FIGURE], spend: [] });
});

test("spend: with only Clay's estimate of a run, the note stands beside the warning about expensive runs too", () => {
  const { play, ran, check } = unmeasured("Not known yet.", 14);
  expect(creditEstimate(t.f, play)).toMatchObject({ source: "draft", total: 14 });
  expect(check()).toEqual({ notes: [], spend: [] });
  ran(10, 14);
  expect(check()).toEqual({ notes: [NO_FIGURE], spend: [] });
  ran(290, 100);
  expect(check()).toEqual({ notes: [NO_FIGURE], spend: ["300 runs cost ~29140 credits, 6.9× the ~14/run estimate"] });
});

test("spend: a plan that says 0 credits a month is held against, and any spending is over it", () => {
  const { ran, check } = unmeasured("Estimate: 14 credits/run; 0 credits/month", 14);
  const since = `since ${publishedAt.slice(0, 10)}`;
  expect(check()).toEqual({ notes: [], spend: [] });
  ran(1, 0);
  expect(check()).toEqual({ notes: [], spend: [] });
  ran(299, 14);
  expect(check()).toEqual({ notes: [], spend: [`~4186 credits ${since}, over the ~0/month estimate`] });
  // Hidden by a person, it comes back when the spending has doubled, not on every new run.
  acknowledge(t.f, listInbox(t.f).find((x) => x.kind === "spend")!, "known");
  ran(10, 14);
  check();
  expect(kinds()).not.toContain("spend");
  ran(300, 14);
  check();
  expect(kinds()).toContain("spend");
});

test("spend: a run that was said to cost 0 is held against too", () => {
  const { ran, check } = unmeasured("Estimate: 0 credits/run; 0 credits/month");
  ran(2, 0);
  expect(check()).toEqual({ notes: [], spend: [] });
  ran(2, 50);
  expect(check()).toEqual({ notes: [], spend: ["4 runs cost ~100 credits, over the ~0/run estimate"] });
});

test("spend: Gate B knew no month, and a plan of 0 credits a month counts on 0 runs", () => {
  const plan = join(playDir(t.f, ref), "plan.md");
  writeFileSync(plan, readFileSync(plan, "utf8").replace(/^## Cost estimate[\s\S]*?(?=^## )/m, "## Cost estimate\n\nEstimate: 14 credits/run; 0 credits/month\n\n"));
  expect(planVolume(t.f, ref)).toBe(0);
  addRuns(t.f, wf, Array.from({ length: 5 }, () => ({ status: "completed" as const, credits: 14 })));
  expect(checkClient(t.f, "acme").plays[0]!.notes).toBeUndefined();
  expect(listInbox(t.f).find((x) => x.kind === "spend")!.title).toBe(`5 runs for ~70 credits since ${publishedAt.slice(0, 10)}, over the plan's 0 runs a month`);
});

test("spend: runs on estimate within the month's volume raise nothing", () => {
  const est = creditEstimate(t.f, ref)!;
  addRuns(t.f, wf, [{ status: "completed", credits: est.total! }, { status: "completed", credits: est.total! }]);
  checkClient(t.f, "acme");
  expect(kinds()).toEqual([]);
});

test("quiet: a weekly schedule that hasn't run for weeks", () => {
  schedule(t.f, wf, "weekly");
  const last = new Date(Date.now() - 20 * 86_400_000).toISOString();
  addRuns(t.f, wf, [{ status: "completed", at: last }]);
  checkClient(t.f, "acme", { now: new Date(Date.now()) });
  // The run before publish doesn't count as a live run; publish was just now, so nothing is overdue yet.
  expect(kinds()).toEqual([]);
  checkClient(t.f, "acme", { now: new Date(Date.now() + 15 * 86_400_000) });
  const [item] = listInbox(t.f);
  expect(item).toMatchObject({ kind: "quiet", title: `no run since it was published on ${publishedAt.slice(0, 10)}; it runs weekly` });
  expect(item!.next).toBe(`gw clay --client acme workflows triggers list --workflow-id ${wf}`);
  addRuns(t.f, wf, [{ status: "completed" }]);
  checkClient(t.f, "acme", { now: new Date(Date.now() + 3 * 86_400_000) });
  expect(kinds()).toEqual([]);
});

test("quiet: a schedule counts from its start date, and nothing is said before it (ORCHID-793)", () => {
  const at = (days: number) => new Date(Date.now() + days * 86_400_000);
  const start = at(30).toISOString();
  schedule(t.f, wf, "weekly", { startDate: start });
  for (const days of [15, 29, 31, 43]) {
    checkClient(t.f, "acme", { now: at(days) });
    expect([days, kinds()]).toEqual([days, []]);
  }
  checkClient(t.f, "acme", { now: at(46) });
  expect(listInbox(t.f)[0]).toMatchObject({ kind: "quiet", title: `no run since its schedule started on ${start.slice(0, 10)}; it runs weekly` });
  // A date alone is a day in the schedule's own zone, which can come half a day after it does in UTC.
  schedule(t.f, wf, "hourly", { startDate: at(30).toISOString().slice(0, 10), timezone: "Pacific/Honolulu" });
  checkClient(t.f, "acme", { now: new Date(`${at(30).toISOString().slice(0, 10)}T09:00:00Z`) });
  expect(kinds()).toEqual([]);
  // One more than 30 days ahead is named, as it may be mistyped, and only until it is near.
  schedule(t.f, wf, "weekly", { startDate: at(400).toISOString().slice(0, 10) });
  checkClient(t.f, "acme", { now: at(0) });
  expect(listInbox(t.f)[0]).toMatchObject({ kind: "quiet", title: expect.stringMatching(new RegExp(`^its schedule starts only on ${at(400).toISOString().slice(0, 10)}, in (400|401) days`)) });
  checkClient(t.f, "acme", { now: at(371) });
  expect(kinds()).toEqual([]);
  // A run of its own counts from then on, as before.
  schedule(t.f, wf, "weekly", { startDate: "2026-11-01" });
  checkClient(t.f, "acme", { now: at(15) });
  expect(listInbox(t.f)[0]!.title).toStartWith("no run since it was published on");
});

test("a read that fails leaves the play 'could not check', never clean", () => {
  injectFault(t.root, { command: "workflows runs list", kind: "error", message: "Clay is down" });
  const r = checkClient(t.f, "acme");
  clearFaults(t.root);
  expect(r.plays[0]!.error).toContain("Clay is down");
  expect(checkProblems(t.f)).toEqual([{ play: "acme/lookalikes", error: expect.stringContaining("workflows runs list") }]);
});

test("a published workflow never checked is named, so silence never reads as all clear", () => {
  expect(uncheckedPlays(t.f)).toEqual(["acme/lookalikes"]);
  checkAll(t.f);
  expect(uncheckedPlays(t.f)).toEqual([]);
});

test("ack hides an item until its facts change; snooze also lapses with time", () => {
  addRuns(t.f, wf, [{ status: "failed" }, { status: "failed" }]);
  checkClient(t.f, "acme");
  const item = listInbox(t.f)[0]!;
  expect(() => acknowledge(t.f, item, "  ")).toThrow(/reason is required/);
  acknowledge(t.f, item, "the CRM was down overnight; fixed");
  expect(listInbox(t.f)).toEqual([]);
  expect(listInbox(t.f, { includeHidden: true })[0]).toMatchObject({ key: item.key, ack: { reason: "the CRM was down overnight; fixed" } });
  checkClient(t.f, "acme"); // same facts: stays hidden
  expect(listInbox(t.f)).toEqual([]);
  addRuns(t.f, wf, [{ status: "failed" }]); // a new failure: new facts
  checkClient(t.f, "acme");
  expect(listInbox(t.f)[0]).toMatchObject({ key: item.key, title: "3 of the last 3 runs failed" });

  const now = new Date();
  const again = listInbox(t.f)[0]!;
  acknowledge(t.f, again, "looking at it tomorrow", { untilMs: parseDuration("1d"), now });
  expect(listInbox(t.f, { now: new Date(now.getTime() + 3_600_000) })).toEqual([]);
  expect(listInbox(t.f, { now: new Date(now.getTime() + 2 * 86_400_000) })).toHaveLength(1);
  expect(() => parseDuration("soon")).toThrow(/--for takes/);
});

test("stale briefs from briefs.ts become one 'stale' item per play", () => {
  const spy = spyOn(briefs, "staleBriefs").mockImplementation(() => [{ role: "decision-maker", changed: ["standardsVersion"] }, { role: "reps", changed: ["standardsVersion"] }]);
  try {
    const [item] = listInbox(t.f);
    expect(item).toMatchObject({ key: "stale:acme/lookalikes", kind: "stale", title: "briefs out of date (decision-maker, reps): the client's standards changed", next: "gw brief acme/lookalikes --refresh" });
  } finally {
    spy.mockRestore();
  }
});

test("every kind lists worst first, each with a next command", async () => {
  // broken, drift and spend on the published play...
  addRuns(t.f, wf, [{ status: "completed", credits: 900 }, { status: "failed" }]);
  republishEdited(t.f, wf);
  checkClient(t.f, "acme");
  // ...a stopped play and a play waiting at a gate, and stale briefs.
  const { createPlay } = await import("../src/core/play.ts");
  const stopped = createPlay(t.f, "acme", "route inbound demo requests", { id: "routing" });
  savePlay(t.f, { ...loadPlay(t.f, stopped), status: "manual", statusMessage: "Plan failed twice" });
  const gated = createPlay(t.f, "acme", "score accounts", { id: "scoring" });
  savePlay(t.f, { ...loadPlay(t.f, gated), stage: "gate_a", status: "gate" });
  const spy = spyOn(briefs, "staleBriefs").mockImplementation((_f, p) => (p.id === "lookalikes" ? [{ role: "reps", changed: ["planHash"] }] : []));
  try {
    const items = listInbox(t.f);
    expect(items.map((x) => x.kind)).toEqual(["broken", "drift", "spend", "stopped", "waiting", "stale"]);
    const order = items.map((x) => INBOX_KINDS.indexOf(x.kind));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    for (const x of items) expect(x.next).toBeTruthy();
    expect(inboxLine(items)).toBe("gw: 1 broken · 1 drift · 1 spend · 1 stopped · 1 waiting · 1 stale");
  } finally {
    spy.mockRestore();
  }
});

test("schedule periods from Clay's scheduleConfig shapes", () => {
  expect(schedulePeriodHours({ recurrenceType: "simple", value: { periodUnit: "weekly" } })).toBe(168);
  expect(schedulePeriodHours({ recurrenceType: "custom", value: { customPeriodType: "weeks", customPeriodInterval: 2 } })).toBe(336);
  expect(schedulePeriodHours({ type: "hourly" })).toBeNull();
  expect(schedulePeriodHours(undefined)).toBeNull();
});


const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
function gw(...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HERDR_")));
  const r = Bun.spawnSync(["bun", MAIN, ...args], { env: { ...env, GW_HOME: t.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", COLUMNS: "80" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

test("gw check and gw inbox on the twin: plain first line, fits 80 columns, next: last; ack hides by key", () => {
  addRuns(t.f, wf, [{ status: "failed" }, { status: "failed" }]);
  const before = gw("inbox");
  expect(before.out.split("\n")[0]).toBe("Nothing needs you.");
  expect(before.out).toContain("not checked yet: acme/lookalikes");
  expect(before.out.trim().split("\n").at(-1)).toBe("next: gw check --all");

  expect(gw("check").code).toBe(2); // a client or --all
  const check = gw("check", "--all");
  expect(check.code).toBe(0);
  expect(check.out.split("\n")[0]).toBe("✓ acme: checked 1 published workflow: 1 broken");
  expect(check.out.trim().split("\n").at(-1)).toBe("next: gw inbox");

  const inbox = gw("inbox");
  const lines = inbox.out.trimEnd().split("\n");
  expect(lines[0]).toBe("1 thing needs you, worst first");
  for (const l of lines) expect(l.length).toBeLessThanOrEqual(80);
  expect(inbox.out).toContain("broken  acme/lookalikes  2 of the last 2 runs failed");
  expect(inbox.out).toMatch(/next: gw clay --client acme workflows runs get wfr_live\d+/);
  expect(JSON.parse(gw("inbox", "--json").out)[0].key).toBe("broken:acme/lookalikes");
  expect(gw("inbox", "--line").out.trim()).toBe("gw: 1 broken");

  expect(gw("inbox", "ack", "broken:acme/lookalikes").code).toBe(2); // the reason is required
  expect(gw("inbox", "ack", "broken:acme/nope", "--reason", "x").err).toContain("No inbox item broken:acme/nope. Items now: broken:acme/lookalikes");
  const ack = gw("inbox", "ack", "broken:acme/lookalikes", "--reason", "provider outage, resolved");
  expect(ack.out.split("\n")[0]).toBe("✓ Acknowledged: acme/lookalikes (broken)");
  expect(gw("inbox", "--line").out).toBe("");
  expect(gw("inbox", "--all").out).toContain("(acknowledged)");
}, 30_000);

test("the Herdr inbox popup shows the same triage list, fitted to a narrow pane, and closes on Enter", async () => {
  const { inboxPopup } = await import("../src/herdr/interactive.ts");
  addRuns(t.f, wf, [{ status: "failed" }]);
  republishEdited(t.f, wf);
  checkClient(t.f, "acme");
  const lines: string[] = [];
  const log = console.log;
  const cols = process.env.COLUMNS;
  process.env.COLUMNS = "50";
  console.log = (...a: unknown[]) => void lines.push(...a.join(" ").split("\n"));
  let asked = 0;
  try {
    await inboxPopup(t.f, { asker: { question: async () => (asked++, ""), close() {} } });
  } finally {
    console.log = log;
    if (cols === undefined) delete process.env.COLUMNS;
    else process.env.COLUMNS = cols;
  }
  const plain = lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, ""));
  expect(plain[0]).toBe("2 things need you, worst first");
  expect(plain.filter((l) => /^(broken|drift) /.test(l)).map((l) => l.split(/\s+/)[0])).toEqual(["broken", "drift"]);
  expect(plain.join("\n")).toContain("next: gw clay --client acme workflows runs get");
  for (const l of plain) expect(l.length).toBeLessThanOrEqual(50);
  expect(asked).toBe(1); // nothing to answer: Enter closes
});
