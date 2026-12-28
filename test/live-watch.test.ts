import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clearFaults, injectFault } from "../src/clay/twin-faults.ts";
import { quietLines } from "../src/cli/check-quiet.ts";
import { pauseThese } from "../src/cli/pause.ts";
import { liveListLines, lostListLines, sendingNow } from "../src/cli/suppression-save.ts";
import { lostPlays } from "../src/core/live-lists.ts";
import { checkAll, checkClient, couldNotCheck } from "../src/core/check.ts";
import { creditEstimate } from "../src/core/credits.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { listInbox } from "../src/core/inbox.ts";
import { signRecord } from "../src/core/integrity.ts";
import { notifyWaiting } from "../src/core/notices.ts";
import { acknowledge } from "../src/core/inbox-acks.ts";
import { writesOf } from "../src/core/live-overlap.ts";
import { listsNow, oldLists } from "../src/core/opt-outs.ts";
import { pausePlay, previewResume, resumePlay } from "../src/core/pause.ts";
import { loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import type { PlayStatus, SnapshotRecord } from "../src/core/schemas.ts";
import { saveSuppressionList, suppressionListHash } from "../src/core/suppression.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";
import { addRuns, addWorkflow, clonePlay, editPublished, editTwin, fakeNotices, publishedPlay, republishWith, schedule, sendStep, signSnapshot, twinState, unpublish } from "./twin-post-publish.ts";

// What Greenware keeps watching once a play is live (ORCHID-762), on the twin.

let base: TempFactory;
let f: Factory;
let ref: PlayRef;
let wf: string;
const copies: string[] = [];

beforeAll(async () => {
  base = tempFactory();
  const p = await publishedPlay(base.f);
  ref = p.ref;
  wf = p.workflowId;
}, 120_000);
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "gw-live-"));
  copies.push(root);
  cpSync(base.f.root, root, { recursive: true });
  f = loadFactory(root);
});
afterAll(() => {
  base?.cleanup();
  copies.forEach((x) => rmSync(x, { recursive: true, force: true }));
});

const check = (now?: Date) => checkClient(f, "acme", now ? { now } : {}).plays[0]!;
const items = () => listInbox(f).map((x) => [x.kind, x.title]);
const DAY = 86_400_000;

// ---------- everything live is watched ----------

test("a live play is watched whatever its status", () => {
  addRuns(f, wf, [{ status: "failed" }]);
  for (const [stage, status] of [["document", "manual"], ["document", "blocked"], ["document", "stopped"], ["build", "ready"]] as const) {
    savePlay(f, { ...loadPlay(f, ref), stage, status: status as PlayStatus });
    expect(check().items.map((x) => x.kind)).toEqual(["broken"]);
  }
});

test("a publish record that can't be read, or a play that can't, is said and never skipped", () => {
  writeFileSync(join(playDir(f, ref), "published.json"), '{"workflowId":');
  expect(check().error).toContain("its publish record can't be read");
  writeFileSync(join(playDir(f, ref), "published.json"), "{}");
  expect(check().error).toContain("names no live workflow");
  writeFileSync(join(playDir(f, ref), "state.json"), "{");
  expect(check()).toMatchObject({ play: "acme/lookalikes", error: expect.stringContaining("it published to Clay") });
});

test("one client that can't be read doesn't stop the others from being checked", () => {
  cpSync(join(f.root, "clients", "acme"), join(f.root, "clients", "broken"), { recursive: true });
  writeFileSync(join(f.root, "clients", "broken", "client.yaml"), "id: [");
  const all = checkAll(f);
  expect(all.find((x) => x.client === "acme")!.plays[0]!.error).toBeUndefined();
  expect(all.find((x) => x.client === "broken")!.plays[0]!.error).toBeTruthy();
});

// ---------- opt-outs ----------

const save = (values: string[], source = "customers.csv") => saveSuppressionList(f, "acme", { name: "customers", kind: "email", values, skipped: 0, source });
const holdsList = (of = ref) => {
  save(["a@old.example"]);
  signSnapshot(f, of, (s) => void (s.suppressionHashes = { customers: suppressionListHash(f, "acme", "customers")! }));
};
const insideOnly = (s: SnapshotRecord) => {
  for (const n of Object.values(s.draftNodes!)) if (n.nodeType) Object.assign(n, { nodeType: "code", tools: [] });
};

test("a new opt-out list puts every live play that holds the old one in the inbox, at once and first", () => {
  holdsList();
  addRuns(f, wf, [{ status: "failed" }]);
  check();
  expect(items().map((x) => x[0])).toEqual(["broken"]);
  save(["a@old.example", "b@optedout.example"]);
  const [first] = listInbox(f);
  expect(first).toMatchObject({ kind: "opt-out", play: "acme/lookalikes", title: expect.stringContaining("contacting people on the new list"), next: 'gw idea acme "change acme/lookalikes: use the updated customers suppression list"' });
  // Hidden once acknowledged, and back when the list changes again.
  acknowledge(f, first!, "told the client");
  expect(items().map((x) => x[0])).toEqual(["broken"]);
  save(["c@optedout.example"]);
  expect(items()[0]![0]).toBe("opt-out");
});

test("saving the same list again is not a new list", () => {
  holdsList();
  save(["a@old.example"], "export-final-2.csv");
  expect(items()).toEqual([]);
});

test("whether an old list still reaches people is read from Clay when a list is saved, never remembered", async () => {
  holdsList();
  save(["b@optedout.example"]);
  const said = () => liveListLines("customers", listsNow(f, "acme"), 400, false).join("\n");
  const set = (status: string) => editTwin(f, (s) => { for (const t of [...s.workflows[wf]!.triggers, ...s.workflows[wf]!.publishedGraphs[s.workflows[wf]!.publishedSnapshotId!]!.triggers]) t.status = status; });
  // Off at the last check, and paused by gw pause: both true a moment ago.
  set("paused");
  check();
  expect(items().map((x) => x[1])).toContainEqual(expect.stringMatching(/^still holds the old "customers" list; off when gw check last looked \(.*\)$/));
  set("live");
  expect(said()).toContain("contacting people on the new list");
  expect(sendingNow("customers", listsNow(f, "acme")).map((x) => x.ref)).toEqual(["acme/lookalikes"]);
  await pausePlay(f, ref);
  expect(said()).toContain("stopped: Clay shows nothing that can start it now");
  expect(sendingNow("customers", listsNow(f, "acme"))).toEqual([]);
  expect(listInbox(f)).toContainEqual(expect.objectContaining({ kind: "opt-out", stopped: true, title: expect.stringContaining("paused when Clay was last read") }));
  set("live");
  expect(said()).toContain("contacting people on the new list");
  // Not read counts as sending.
  set("paused");
  injectFault(f.root, { command: "workflows triggers list", kind: "error", exitCode: 1, code: "internal", message: "try later", times: 20 });
  expect(said()).toMatch(/contacting people on the new list\n +Greenware can't say it is stopped: .*couldn't/);
  expect(sendingNow("customers", listsNow(f, "acme"))).toHaveLength(1);
  // Nor when Clay can't even be asked.
  clearFaults(f.root);
  expect(sendingNow("customers", listsNow(f, "acme"))).toEqual([]);
  writeFileSync(join(f.root, "clients", "acme", "client.yaml"), "id: [\n");
  expect(listsNow(f, "acme")).toEqual([expect.objectContaining({ stopped: false, doubt: expect.stringContaining("client.yaml") })]);
  expect(sendingNow("customers", listsNow(f, "acme"))).toHaveLength(1);
});

test("a play paused by hand that another workflow still starts isn't off: its old list, and its runs, are still said", () => {
  holdsList();
  save(["b@optedout.example"]);
  addRuns(f, wf, [{ status: "failed" }]);
  editTwin(f, (s) => void (s.workflows[wf]!.triggers[0]!.status = "paused"));
  expect(check().items.map((x) => x.kind)).toEqual(["off"]);
  expect(cron().out).not.toContain("customers");
  addWorkflow(f, "wf_a", "Batch A", { calls: wf });
  expect(check().items.map((x) => x.kind)).toEqual(["broken", "drift"]);
  expect(cron().out).toContain('contacting people on the new list: it still holds the old "customers" list');
  // What could start it and has no switch isn't "off" for this either.
  editTwin(f, (s) => {
    s.workflows.wf_a!.triggers[0]!.status = "paused";
    s.routines[`workflow:${wf}`] = { id: `workflow:${wf}`, type: "workflow", name: "From the API", description: null };
  });
  expect(check().items).toEqual([expect.objectContaining({ kind: "off", detail: expect.stringContaining("could still be started") })]);
  expect(cron().out).toContain("contacting people on the new list");
  injectFault(f.root, { command: "schedules list", kind: "error", exitCode: 1, code: "internal", message: "try later", times: 9 });
  expect(check().error).toContain("whether something else still starts it couldn't be read");
}, 60_000);

test("a retired play holds an old list only while something can start it", () => {
  holdsList();
  save(["b@optedout.example"]);
  unpublish(f, wf);
  savePlay(f, { ...loadPlay(f, ref), status: "retired" });
  // Its draft still calls the trigger live, and nobody has tried whether that starts anything.
  expect(listsNow(f, "acme")).toEqual([expect.objectContaining({ stopped: false, unpublished: true })]);
  check();
  expect(listInbox(f).map((x) => [x.kind, x.next])).toEqual([["opt-out", "gw pause acme/lookalikes"], ["off", "gw pause acme/lookalikes"]]);
  editTwin(f, (s) => void (s.workflows[wf]!.triggers[0]!.status = "paused"));
  check();
  expect(items()).toEqual([]);
  expect(listsNow(f, "acme")).toEqual([]);
});

test("an unpublished play that a workflow still calls isn't said to be off for good", () => {
  holdsList();
  save(["b@optedout.example"]);
  unpublish(f, wf);
  editTwin(f, (s) => void (s.workflows[wf]!.triggers[0]!.status = "paused"));
  expect(check().items).toEqual([expect.objectContaining({ kind: "off", stopped: true })]);
  addWorkflow(f, "wf_a", "Batch A", { calls: wf });
  const [off] = check().items;
  expect(off!.stopped).toBeUndefined();
  expect(off!.detail).toContain("It could still be started: the webhook trigger");
  expect(cron().out).toContain('contacting people on the new list: it still holds the old "customers" list');
}, 60_000);

test("an unpublished play whose trigger Clay still shows live is never called stopped, when a list is saved or by cron", () => {
  holdsList();
  unpublish(f, wf);
  save(["b@optedout.example"]);
  const said = () => liveListLines("customers", listsNow(f, "acme"), 600, false).join("\n");
  expect(said()).toContain("unpublished; not confirmed that its live trigger can't start it");
  expect(said()).not.toContain("stopped: Clay shows nothing");
  expect(sendingNow("customers", listsNow(f, "acme"))).toHaveLength(1);
  check();
  expect(cron().out).toContain("may be contacting people on the new list: it still holds the old");
  // A routine starts it too: named, and still there once the trigger is paused.
  editTwin(f, (s) => {
    s.routines[`workflow:${wf}`] = { id: `workflow:${wf}`, type: "workflow", name: "From the API", description: null };
  });
  expect(said()).toContain("registered as a Clay routine");
  editTwin(f, (s) => void (s.workflows[wf]!.triggers[0]!.status = "paused"));
  expect(said()).toContain("unpublished; not confirmed that nothing can start it");
  expect(cron().out).toContain("may be contacting people on the new list");
}, 60_000);

test("a retired play still published, with its triggers paused and a routine that starts it, isn't a silent check", () => {
  savePlay(f, { ...loadPlay(f, ref), status: "retired" });
  editTwin(f, (s) => {
    s.workflows[wf]!.triggers[0]!.status = "paused";
    s.routines[`workflow:${wf}`] = { id: `workflow:${wf}`, type: "workflow", name: "From the API", description: null };
  });
  expect(check().items).toEqual([expect.objectContaining({ kind: "off", title: expect.stringContaining("not confirmed that nothing else can start it") })]);
  expect(cron().out).toContain("not confirmed that nothing else can start it");
}, 60_000);

test("saving a list says it couldn't check a play whose publish record is damaged", () => {
  holdsList();
  save(["b@optedout.example"]);
  expect(lostPlays(f, "acme")).toEqual([]);
  writeFileSync(join(playDir(f, ref), "published.json"), '{"workflowId":');
  expect(lostListLines("acme", "customers", lostPlays(f, "acme"), 400).join("\n")).toMatch(/Couldn't check whether acme\/lookalikes holds the old "customers" list: its publish record can't be read[^]*gw check acme/);
});

test("a play that sends nothing outside Clay isn't said to contact anyone", () => {
  holdsList();
  signSnapshot(f, ref, insideOnly);
  save(["b@optedout.example"]);
  expect(items()).toEqual([["opt-out", expect.stringContaining("it sends nothing outside Clay")]]);
  expect(sendingNow("customers", listsNow(f, "acme"))).toEqual([]);
});

test("saving a list names each live play, what it does, the update command, and offers to pause the ones that send", async () => {
  const second = clonePlay(f, ref, "second");
  holdsList();
  signSnapshot(f, second.ref, (s) => {
    s.suppressionHashes = { customers: suppressionListHash(f, "acme", "customers")! };
    insideOnly(s);
  });
  save(["b@optedout.example"]);
  const old = listsNow(f, "acme");
  const out = liveListLines("customers", old, 200, false).join("\n");
  expect(out).toContain('2 live plays still hold the old "customers" list');
  expect(out).toMatch(/acme\/lookalikes {2}contacting people on the new list\n {4}stop it now: gw pause acme\/lookalikes\n {4}update it: gw idea acme "change acme\/lookalikes/);
  expect(out).toMatch(/acme\/second {2}sends nothing outside Clay\n {4}update it:/);
  const sending = sendingNow("customers", old).map((x) => x.live.play);
  expect(sending.map((x) => x.id)).toEqual(["lookalikes"]);
  const say = (answer: string | null) => pauseThese(sending, () => ({ question: async () => answer, close: () => {} }), async (r) => ((await pausePlay(f, r)).proven ? 0 : 1));
  const live = () => twinState(f).workflows[wf]!.triggers[0]!.status;
  for (const no of ["", "n", null]) await say(no);
  expect(live()).toBe("live");
  expect(await say("y")).toBe(0);
  expect(live()).toBe("paused");
  // Paused, it is still listed (only a read made now says it is stopped), and resuming it is refused.
  expect(listInbox(f).map((x) => [x.play, x.stopped])).toEqual(expect.arrayContaining([["acme/second", undefined], ["acme/lookalikes", true]]));
  expect((await previewResume(f, ref)).blocked).toEqual([expect.objectContaining({ ref: "acme/lookalikes", next: 'gw idea acme "change acme/lookalikes: use the updated customers suppression list"' })]);
});

test("a play built before Greenware recorded lists is named as unknown, not as fine", () => {
  cpSync(join(import.meta.dir, "..", "fixtures", "scripted", "no-audiences", "plan", "plan.md"), join(playDir(f, ref), "plan.md"));
  save(["b@optedout.example"]);
  signSnapshot(f, ref, (s) => void delete s.suppressionHashes);
  expect(oldLists(f, "acme")).toEqual([expect.objectContaining({ unknown: ["customers"], lists: [] })]);
  expect(liveListLines("customers", listsNow(f, "acme"), 300, false).join("\n")).toContain("Treat it as holding an old one");
  expect(items().filter(([kind]) => kind === "opt-out")).toEqual([["opt-out", expect.stringContaining('may be contacting people on the new list: no record says which version of "customers" it holds')]]);
  expect(quietLines(f, undefined, checkAll(f), 200).join("\n")).toContain("is gone, so people on it can be contacted");
});

// ---------- health ----------

test("spend counts every run in the period, not the latest 100", () => {
  const est = creditEstimate(f, ref)!;
  // The last 100 runs cost nothing; the 150 before them cost far more than was approved.
  addRuns(f, wf, [...Array.from({ length: 150 }, () => ({ status: "completed" as const, credits: est.total! * 4 })), ...Array.from({ length: 100 }, () => ({ status: "completed" as const, credits: 0 }))]);
  const [spend] = check().items;
  expect(spend).toMatchObject({ kind: "spend", detail: expect.stringContaining("250 of 250 runs") });
  expect(spend!.title).toMatch(new RegExp(`${est.total! * 600} credits`));
});

test("when Clay won't list the runs' credits together, all runs still count and the detail says how many were priced", () => {
  const est = creditEstimate(f, ref)!;
  addRuns(f, wf, Array.from({ length: 130 }, () => ({ status: "completed" as const, credits: est.total! * 4 })));
  injectFault(f.root, { command: "workflows runs query run", kind: "error", exitCode: 3, code: "auth_forbidden", message: "no", times: 9 });
  expect(check().items[0]).toMatchObject({ kind: "spend", detail: expect.stringContaining("20 of 130 runs") });
});

test("quiet: a schedule whose end date has passed starts nothing any more", () => {
  const end = new Date(Date.now() + 5 * DAY).toISOString().slice(0, 10);
  schedule(f, wf, "daily", { endDate: end });
  addRuns(f, wf, [{ status: "completed" }]);
  expect(check(new Date(Date.now() + DAY)).items).toEqual([]);
  expect(check(new Date(Date.now() + 9 * DAY)).items).toEqual([expect.objectContaining({ kind: "quiet", title: expect.stringContaining(`its schedule ended on ${end}`) })]);
});

test("overlap: two live plays that write to the same campaign; not when either is paused, or the places differ", async () => {
  const second = clonePlay(f, ref, "second");
  editPublished(f, wf, (g) => g.nodes.push(sendStep("nd_a", "Add to Smartlead", { campaign_id: "77" })));
  editPublished(f, second.workflowId, (g) => g.nodes.push(sendStep("nd_b", "Send", { campaign_id: "78" })));
  // The copy still writes the first play's own status field.
  checkClient(f, "acme");
  expect(items()).toEqual([["overlap", expect.stringContaining('the account field "[GREENWARE] lookalikes: Status" in Audiences')]]);
  editPublished(f, second.workflowId, (g) => void (g.nodes = g.nodes.filter((n) => !JSON.stringify(n).includes("upsert-audiences-record"))));
  checkClient(f, "acme");
  expect(items().filter((x) => x[0] === "overlap")).toEqual([]);
  editPublished(f, second.workflowId, (g) => g.nodes.push(sendStep("nd_c", "Send too", { campaign_id: "77" })));
  checkClient(f, "acme");
  expect(listInbox(f)).toEqual([expect.objectContaining({ kind: "overlap", play: "acme/second", title: expect.stringContaining("the same place as acme/lookalikes: campaign id 77"), next: "gw pause acme/lookalikes" })]);
  await pausePlay(f, ref);
  expect(items()).toEqual([]); // at once, before another check
  checkClient(f, "acme");
  expect(items()).toEqual([]);
});

test("overlap: a live play whose setup.json can't be read is named, never read as no overlap, and the others are still checked (ORCHID-787)", () => {
  const second = clonePlay(f, ref, "second");
  clonePlay(f, ref, "third");
  const overlaps = () => checkClient(f, "acme").plays.flatMap((p) => p.items.filter((x) => x.kind === "overlap").map((x) => x.key));
  expect(overlaps()).toEqual(["overlap:acme/second:lookalikes", "overlap:acme/third:lookalikes", "overlap:acme/third:second"]);
  const file = join(playDir(f, second.ref), "setup.json");
  const whole = readFileSync(file, "utf8");
  const { mac: _, ...record } = JSON.parse(whole);
  const overlap = "its overlaps with the client's other live plays couldn't be checked";
  // Without the signed snapshot nothing before the comparison reads setup.json, and the whole client used to fail there.
  for (const snapshot of [true, false]) {
    if (!snapshot) rmSync(join(playDir(f, second.ref), "snapshot.json"));
    for (const [text, why] of [[whole.slice(0, 200), "isn't valid JSON"], [JSON.stringify(signRecord(f.root, { ...record, external: [7] })), "isn't a setup record this version of gw reads"]] as const) {
      writeFileSync(file, text);
      expect(overlaps()).toEqual(["overlap:acme/third:lookalikes"]);
      const plays = checkClient(f, "acme").plays;
      // The reason is said once, whichever part of the check met it first.
      expect(couldNotCheck(plays[1]!)).toEqual(snapshot
        ? [expect.stringContaining(`plays/acme/second/setup.json ${why}`), `${overlap} either`]
        : [expect.stringContaining(`plays/acme/second/setup.json can't be read, so ${overlap}: it ${why}`)]);
      expect(plays.filter((p) => p.play !== "acme/second").flatMap(couldNotCheck)).toEqual([]);
    }
  }
  const gw = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "check", "acme"], { stdin: "ignore", env: { ...process.env, GW_HOME: f.root, GREENWARE_STATE_DIR: join(f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" } });
  expect({ code: gw.exitCode, out: gw.stdout.toString() }).toEqual({ code: 1, out: expect.stringMatching(/✗ acme: checked 3 published workflows[^]*couldn't check acme\/second: plays\/acme\/second\/setup\.json/) });
  expect(gw.stdout.toString()).not.toContain("all fine");
}, 60_000);

test("where a step writes: CRM and Audiences by field, without the ledger every play stamps", () => {
  const map = (inputs: Record<string, unknown>) => Object.fromEntries(Object.entries(inputs).map(([k, value]) => [k, { type: "static", value }]));
  const node = (actionKey: string, pkg: string, inputs: Record<string, unknown>) => ({ id: "n", name: "Write", nodeType: "tool", tools: [{ toolType: "clay_action", actionKey, actionPackageId: pkg, inputMappingConfig: map(inputs) }] });
  const keys = (n: Record<string, unknown>) => [...writesOf([n], new Map([["audf_at", "[GREENWARE] Play At"], ["audf_tier", "Tier"]])).keys()];
  expect(keys(node("hubspot-update-object", "hs", { objectType: "Contact", "lookupFields|email": "x", "fields|lifecycle": "lead" }))).toEqual(["hs:contact:lifecycle"]);
  expect(keys(node("upsert-audiences-record", "b1ab3d5d-b0db-4b30-9251-3f32d8b103c1", { entityType: "ACCOUNT", "recordFields|selectedRecordFields": ["audf_at"], "recordFields|audf_at": "1", "recordFields|audf_tier": "A" }))).toEqual(["audiences:account:audf_tier"]);
  expect(keys(node("find-people", "pkg_clay", { list_id: "9" }))).toEqual([]);
});

// ---------- changes in Clay ----------

test("drift: every part of the live workflow is compared with what was approved", () => {
  expect(check()).toEqual({ play: "acme/lookalikes", workflowId: wf, items: [], functions: ["t_suppress"] });
  const drift = () => check().items.map((x) => x.title);
  const pristine = readFileSync(join(f.root, ".greenware", "twin", "state.json"), "utf8");
  const reset = () => writeFileSync(join(f.root, ".greenware", "twin", "state.json"), pristine);

  editPublished(f, wf, (g) => void (g.triggers[0]!.settings.scheduleConfig = { recurrenceType: "simple", value: { periodUnit: "hourly" } }));
  expect(drift()).toEqual([expect.stringMatching(/trigger changed its schedule: \(unset\) → .*hourly.*nobody approved that/)]);
  reset();
  editPublished(f, wf, (g) => g.triggers.push({ id: "trg_hook", nodeId: "tn_h", triggerType: "webhook", status: "live", settings: {} }));
  expect(drift()).toEqual([expect.stringContaining("a webhook trigger was added (trg_hook, live)")]);
  reset();
  editTwin(f, (s) => void (s.workflows[wf]!.onNodeFailure = "continue_empty"));
  expect(drift()).toEqual([expect.stringContaining('what it does when a step fails changed: onNodeFailure (unset) → "continue_empty"')]);
  reset();
  republishWith(f, wf, (g) => {
    g.nodes.find((n) => n.name === "Find similar companies")!.tools = [];
    g.nodes.push(sendStep("nd_new", "Post to Slack", { channel: "C1" }));
  });
  const [step] = check().items;
  const versions = Object.keys(twinState(f).workflows[wf]!.publishedGraphs);
  expect(step!.title).toContain('edited in Clay since Gate B: "Find similar companies" changed (tools) and 1 more change');
  expect(step!.detail).toContain('"Post to Slack" was added');
  // A trigger left on another version runs that one, whatever the published version is.
  reset();
  editTwin(f, (s) => {
    const w = s.workflows[wf]!;
    w.publishedGraphs.snap_old = structuredClone(w.publishedGraphs[versions[0]!]!);
    (w.publishedGraphs[w.publishedSnapshotId!]!.triggers[0] as { pinnedSnapshotId?: string }).pinnedSnapshotId = "snap_old";
  });
  expect(drift()).toEqual([expect.stringContaining("trigger runs another version of the workflow (snap_old); nobody approved that")]);
});

test("drift: a trigger moved to another audience, and an approved audience whose filter was changed", () => {
  const audience = Object.values(JSON.parse(readFileSync(join(playDir(f, ref), "setup.json"), "utf8")).audiences as Record<string, string>)[0]!;
  const runsOn = (id: string) => editPublished(f, wf, (g) => void (g.triggers[0]!.settings.segmentId = id));
  runsOn(audience);
  signSnapshot(f, ref, (s) => Object.values(s.triggerSettings!).forEach((t) => (t.segmentId = audience)));
  expect(check().items).toEqual([]);
  editTwin(f, (s) => {
    for (const a of (s as unknown as { audiences: Array<{ id: string; filter: { items: unknown[] } } | null> }).audiences) if (a?.id === audience) a.filter.items = [];
  });
  expect(check().items).toEqual([expect.objectContaining({ key: `drift:acme/lookalikes:audience:${audience}`, title: expect.stringContaining("so it runs on different records") })]);
  runsOn("audseg_closedwon45d");
  expect(check().items.map((x) => x.title)).toEqual([expect.stringMatching(/changed its audience: .* → "audseg_closedwon45d"/)]);
});

test("an approval that can't be read is an error, a missing one an item: never 'nothing changed'", () => {
  const path = join(playDir(f, ref), "snapshot.json");
  writeFileSync(path, readFileSync(path, "utf8").replace("trg_twin", "trg_other"));
  expect(check().unread).toEqual([expect.stringContaining("snapshot.json isn't as this factory signed it")]);
  expect(cron()).toMatchObject({ code: 1, out: expect.stringContaining("couldn't check acme/lookalikes: its snapshot.json isn't as this factory signed it") });
  rmSync(path);
  expect(check().items).toEqual([expect.objectContaining({ key: "drift:acme/lookalikes:uncompared", title: expect.stringContaining("it has no signed snapshot") })]);
  expect(cron()).toMatchObject({ code: 0, out: expect.stringContaining("can't be compared with what Gate B approved") });
  // Known, it stops shouting.
  acknowledge(f, listInbox(f).find((x) => x.key.endsWith(":uncompared"))!, "an old play");
  expect(cron()).toEqual({ code: 0, out: "" });
}, 60_000);

// ---------- paused by gw pause ----------

test("a play gw pause stopped raises nothing, until something starts it again", async () => {
  addRuns(f, wf, [{ status: "failed" }]);
  await pausePlay(f, ref);
  expect(check()).toMatchObject({ items: [], paused: expect.stringContaining("gw resume acme/lookalikes starts it again") });
  editTwin(f, (s) => void (s.workflows[wf]!.triggers[0]!.status = "live"));
  expect(check().items.map((x) => x.kind).sort()).toEqual(["broken", "drift"]);
  expect(check().items.map((x) => x.title)).toContainEqual(expect.stringContaining("running again in Clay, though gw pause stopped it"));
  await resumePlay(f, ref, await previewResume(f, ref));
  expect(check().items.map((x) => x.kind)).toEqual(["broken"]);
});

test("a paused play something could still start stays in the inbox, by what Clay shows now", async () => {
  injectFault(f.root, { command: "workflows triggers update", kind: "error", exitCode: 2, code: "validation_error", message: "no", times: 5 });
  await pausePlay(f, ref);
  expect(check().items.map((x) => x.key)).toContain("drift:acme/lookalikes:unpaused");
  // Paused by hand since: read now, nothing starts it.
  editTwin(f, (s) => void (s.workflows[wf]!.triggers[0]!.status = "paused"));
  expect(check()).toMatchObject({ items: [], paused: expect.stringContaining("paused by") });
  // Registered as a routine: Clay has no switch for that.
  editTwin(f, (s) => void (s.routines[`workflow:${wf}`] = { id: `workflow:${wf}`, type: "workflow", name: "From the API", description: null }));
  expect(check().items).toEqual([expect.objectContaining({ key: "drift:acme/lookalikes:unproven", next: "gw pause acme/lookalikes", detail: expect.stringContaining("Clay routine") })]);
});

// ---------- on a schedule ----------

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const cron = (...args: string[]) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("HERDR_")));
  const r = Bun.spawnSync(["bun", MAIN, "check", "--all", "--quiet", ...args], { env: { ...env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", COLUMNS: "80" } });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
};

test("gw check --all --quiet: a healthy factory prints nothing; it speaks when a person is needed", () => {
  addRuns(f, wf, [{ status: "completed" }]);
  expect(cron()).toEqual({ code: 0, out: "" });
  // A play waiting at a gate isn't live, so it isn't this command's to report.
  const waiting = { ...loadPlay(f, ref), id: "waiting", stage: "gate_a" as const, status: "gate" as const };
  savePlay(f, waiting);
  expect(cron().out).toBe("");
  addRuns(f, wf, [{ status: "failed" }]);
  const said = cron();
  expect(said.code).toBe(0);
  expect(said.out.split("\n")[0]).toBe("gw: 1 live play needs you");
  expect(said.out).toContain("next: gw clay --client acme workflows runs get");
  acknowledge(f, listInbox(f, { client: "acme" }).find((x) => x.kind === "broken")!, "known outage");
  expect(cron().out).toBe("");
  expect(cron("--json").code).toBe(2);
}, 30_000);

test("quiet speaks for every read that failed, and exits 1", () => {
  const second = clonePlay(f, ref, "second");
  editPublished(f, second.workflowId, (g) => void (g.nodes = g.nodes.filter((n) => !JSON.stringify(n).includes("upsert-audiences-record"))));
  expect(cron()).toEqual({ code: 0, out: "" });
  const state = join(f.root, ".greenware", "twin", "config.json");
  for (const [command, said] of [["workflows get", "Clay is down"], ["workflows graph get", "couldn't read"], ["workflows snapshots get", "couldn't compare where it writes"], ["functions get", "couldn't compare the function"]] as const) {
    injectFault(f.root, { command, kind: "error", exitCode: 1, code: "internal", message: "Clay is down", times: 50 });
    expect(cron()).toMatchObject({ code: 1, out: expect.stringContaining(said) });
    expect(listInbox(f)).toEqual([]); // not an item to acknowledge: it shows until it can be read
    rmSync(state);
  }
  expect(cron()).toEqual({ code: 0, out: "" });
}, 120_000);

test("quiet speaks for a finished play with no publish record, and for one published in the future", () => {
  const path = join(playDir(f, ref), "published.json");
  const good = readFileSync(path, "utf8");
  rmSync(path);
  for (const status of ["done", "manual"] as const) {
    savePlay(f, { ...loadPlay(f, ref), stage: "document", status });
    expect(cron()).toMatchObject({ code: 1, out: expect.stringContaining("its publish record (published.json) is missing") });
  }
  writeFileSync(path, JSON.stringify({ ...(JSON.parse(good) as object), publishedAt: new Date(Date.now() + 3 * DAY).toISOString() }));
  addRuns(f, wf, [{ status: "failed" }]);
  expect(cron()).toMatchObject({ code: 1, out: expect.stringContaining("which is still to come") });
  writeFileSync(path, good);
  expect(check().error).toBeUndefined();
}, 60_000);

test("an old list in a play this check found stopped is not worth a mail; one that runs again is", async () => {
  holdsList();
  save(["b@optedout.example"]);
  await pausePlay(f, ref);
  expect(cron()).toEqual({ code: 0, out: "" });
  editTwin(f, (s) => void (s.workflows[wf]!.triggers[0]!.status = "live"));
  expect(cron().out).toContain("contacting people on the new list");
}, 60_000);

// ---------- notices: the route #356 made for waiting plays ----------

test("a live play that needs someone gets one notice, by the same route, whatever fails again", async () => {
  f.config.notices = { desktop: true, slack: true };
  const { machine, shown } = fakeNotices();
  const HOUR = 3_600_000;
  const at = (h: number) => new Date(Date.now() + h * HOUR);
  const notify = async (h = 0) => {
    shown.length = 0;
    const r = await notifyWaiting(f, { machine, now: () => at(h) });
    return { ...r, shown: shown.map((x) => `${x.title}: ${x.body}`) };
  };
  expect((await notify()).sent).toEqual([]);
  addRuns(f, wf, [{ status: "failed" }]);
  check();
  expect((await notify()).shown).toEqual(["acme/lookalikes needs you: It is live, and its latest runs in Clay failed. Run: gw inbox --client acme"]);
  // Another run fails: the same trouble, not another notice. Four hours on, one reminder.
  addRuns(f, wf, [{ status: "failed" }]);
  check(at(1));
  expect((await notify(1)).shown).toEqual([]);
  check(at(5));
  expect((await notify(5)).shown).toEqual([expect.stringContaining("Waiting for 5 hours.")]);
  // An old opt-out list is a second thing, with the command that stops it, and the first one's notice isn't sent again.
  holdsList();
  save(["b@optedout.example"]);
  expect((await notify()).shown).toEqual(["acme/lookalikes needs you: It is live and may contact people on the opt-out list you saved. Run: gw pause acme/lookalikes"]);
  expect((await notify(30)).shown.length).toBeGreaterThan(0);
  expect((await notify(30)).shown).toEqual([]);
  // Acknowledged: quiet. Fixed: quiet.
  for (const x of listInbox(f)) acknowledge(f, x, "known");
  expect((await notify(80)).shown).toEqual([]);
});

test("an old list in a paused play is in the inbox, and sends no notice until something can start it", async () => {
  f.config.notices = { desktop: true, slack: true };
  const { machine, shown } = fakeNotices();
  await pausePlay(f, ref);
  holdsList();
  save(["b@optedout.example"]);
  expect(listInbox(f)).toEqual([expect.objectContaining({ kind: "opt-out", stopped: true })]);
  expect((await notifyWaiting(f, { machine })).sent).toEqual([]);
  expect(shown).toEqual([]);
  editTwin(f, (s) => void (s.workflows[wf]!.triggers[0]!.status = "live"));
  check();
  await notifyWaiting(f, { machine });
  expect(shown.map((x) => x.body).join()).toContain("may contact people on the opt-out list you saved");
});

test("a notice says a live play couldn't be checked once per client, and never quotes Clay", async () => {
  f.config.notices = { desktop: true, slack: true };
  clonePlay(f, ref, "second");
  const { machine, shown } = fakeNotices();
  injectFault(f.root, { command: "workflows get", kind: "error", exitCode: 1, code: "internal", message: "Clay is down", times: 50 });
  checkClient(f, "acme");
  await notifyWaiting(f, { machine });
  checkClient(f, "acme");
  await notifyWaiting(f, { machine });
  expect(shown.map((x) => `${x.title}: ${x.body}`)).toEqual(["acme needs you: 2 live plays couldn't be checked in Clay, so nobody knows whether they are fine. Run: gw check acme"]);
});
