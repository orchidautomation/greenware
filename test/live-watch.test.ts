import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { injectFault } from "../src/clay/twin-faults.ts";
import { quietLines } from "../src/cli/check-quiet.ts";
import { pauseThese } from "../src/cli/pause.ts";
import { liveListLines, sendingNow } from "../src/cli/suppression-save.ts";
import { checkAll, checkClient } from "../src/core/check.ts";
import { creditEstimate } from "../src/core/credits.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { listInbox } from "../src/core/inbox.ts";
import { acknowledge } from "../src/core/inbox-acks.ts";
import { writesOf } from "../src/core/live-overlap.ts";
import { oldLists } from "../src/core/opt-outs.ts";
import { pausePlay, previewResume, resumePlay } from "../src/core/pause.ts";
import { loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import type { PlayStatus, SnapshotRecord } from "../src/core/schemas.ts";
import { saveSuppressionList, suppressionListHash } from "../src/core/suppression.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";
import { addRuns, clonePlay, editPublished, editTwin, publishedPlay, republishWith, schedule, sendStep, signSnapshot, twinState, unpublish } from "./twin-post-publish.ts";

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

test("a play that is off in Clay, or retired, contacts nobody: it isn't an opt-out item", () => {
  holdsList();
  save(["b@optedout.example"]);
  expect(items().map((x) => x[0])).toEqual(["opt-out"]);
  unpublish(f, wf);
  check();
  expect(items().map((x) => x[0])).toEqual(["off"]);
  expect(liveListLines("customers", oldLists(f, "acme"), 200, false).join("\n")).toContain("off in Clay when gw check last looked");
  expect(sendingNow("customers", oldLists(f, "acme"))).toEqual([]);
  savePlay(f, { ...loadPlay(f, ref), status: "retired" });
  check();
  expect(items()).toEqual([]);
  expect(oldLists(f, "acme")).toEqual([]);
});

test("a play that sends nothing outside Clay isn't said to contact anyone", () => {
  holdsList();
  signSnapshot(f, ref, insideOnly);
  save(["b@optedout.example"]);
  expect(items()).toEqual([["opt-out", expect.stringContaining("it sends nothing outside Clay")]]);
  expect(sendingNow("customers", oldLists(f, "acme"))).toEqual([]);
});

test("saving a list names each live play, what it does, the update command, and offers to pause the ones that send", async () => {
  const second = clonePlay(f, ref, "second");
  holdsList();
  signSnapshot(f, second.ref, (s) => {
    s.suppressionHashes = { customers: suppressionListHash(f, "acme", "customers")! };
    insideOnly(s);
  });
  save(["b@optedout.example"]);
  const old = oldLists(f, "acme");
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
  // Paused, it contacts nobody: out of the inbox, and resuming it warns.
  expect(listInbox(f).map((x) => x.play)).toEqual(["acme/second"]);
  expect(previewResume(f, ref).staleLists).toEqual(["customers"]);
  expect(liveListLines("customers", oldLists(f, "acme"), 200, false).join("\n")).toContain("paused: it contacts nobody");
});

test("a play built before Greenware recorded lists is named as unknown, not as fine", () => {
  cpSync(join(import.meta.dir, "..", "fixtures", "scripted", "no-audiences", "plan", "plan.md"), join(playDir(f, ref), "plan.md"));
  save(["b@optedout.example"]);
  signSnapshot(f, ref, (s) => void delete s.suppressionHashes);
  expect(oldLists(f, "acme")).toEqual([expect.objectContaining({ unknown: ["customers"], lists: [] })]);
  expect(liveListLines("customers", oldLists(f, "acme"), 300, false).join("\n")).toContain("treat it as holding the old one");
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
    g.nodes[0]!.tools = [];
    g.nodes.push(sendStep("nd_new", "Post to Slack", { channel: "C1" }));
  });
  const [step] = check().items;
  expect(step!.title).toContain('edited in Clay since Gate B: "Find similar companies" changed (tools) and 1 more change');
  expect(step!.detail).toContain('"Post to Slack" was added');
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

test("an approval that can't be read is a note, never 'nothing changed'", () => {
  const path = join(playDir(f, ref), "snapshot.json");
  writeFileSync(path, readFileSync(path, "utf8").replace("trg_twin", "trg_other"));
  expect(check().notes?.join()).toContain("can't be compared with what Gate B approved");
});

// ---------- paused by gw pause ----------

test("a play gw pause stopped raises nothing, until something starts it again", async () => {
  addRuns(f, wf, [{ status: "failed" }]);
  await pausePlay(f, ref);
  expect(check()).toMatchObject({ items: [], paused: expect.stringContaining("gw resume acme/lookalikes starts it again") });
  editTwin(f, (s) => void (s.workflows[wf]!.triggers[0]!.status = "live"));
  expect(check().items.map((x) => x.kind).sort()).toEqual(["broken", "drift"]);
  expect(check().items.map((x) => x.title)).toContainEqual(expect.stringContaining("running again in Clay, though gw pause stopped it"));
  await resumePlay(f, ref, previewResume(f, ref));
  expect(check().items.map((x) => x.kind)).toEqual(["broken"]);
});

test("a pause that wasn't proven stays in the inbox", async () => {
  injectFault(f.root, { command: "workflows triggers update", kind: "error", exitCode: 2, code: "validation_error", message: "no", times: 5 });
  await pausePlay(f, ref);
  expect(check().items.map((x) => x.key)).toContain("drift:acme/lookalikes:unpaused");
  editTwin(f, (s) => void (s.workflows[wf]!.triggers[0]!.status = "paused"));
  expect(check().items).toEqual([expect.objectContaining({ key: "drift:acme/lookalikes:unproven", next: "gw pause acme/lookalikes" })]);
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

test("quiet still speaks for a play it couldn't check", () => {
  injectFault(f.root, { command: "workflows get", kind: "error", exitCode: 1, code: "internal", message: "Clay is down", times: 5 });
  const lines = quietLines(f, undefined, checkAll(f), 80).join("\n");
  expect(lines).toContain("gw: 1 live play needs you");
  expect(lines).toContain("couldn't check acme/lookalikes");
  expect(existsSync(join(f.root, ".greenware", "check", "acme.json"))).toBe(true);
});
