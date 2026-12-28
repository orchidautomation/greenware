/** `--update-audience` at Gate A (ORCHID-420) and the one-record DSL/AST boundary tolerance (ORCHID-444). */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, EXIT_DENIED } from "../src/clay/clayx.ts";
import { loadResources } from "../src/clay/resources.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { filterDiff, sameFilter } from "../src/core/audience-filter.ts";
import { advance } from "../src/core/engine.ts";
import { addClient, clayConfigHome, loadClient } from "../src/core/factory.ts";
import { previewAudienceChanges } from "../src/core/gate-asks.ts";
import { isGateApproved, reviewGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef, playDir, readEvents, refString } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { Prereqs } from "../src/core/schemas.ts";
import { type DslAstCut, loadSetup, verifyDslAstCut } from "../src/core/setup.ts";
import { validateStage } from "../src/core/validate.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideConfirmed as decideGate, decideShown, fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";
import { editPublished, publishedPlay } from "./twin-post-publish.ts";

setDefaultTimeout(60_000);

let t: TempFactory;
afterEach(() => {
  t?.cleanup();
  delete process.env.GW_CLAY_BIN;
  delete process.env.GW_STAGE;
});

const scripted = new ScriptedRunner("lookalikes");

/** An employees filter over companies; the twin's records hold 180, 420 and 65. */
const employees = (operator: string, value: number) => ({
  type: "GroupOp",
  combinationMode: "And",
  items: [{ type: "BinOp", dataPath: ["account", "field", "employees"], key: "employees", operator, value, entityType: "ACCOUNT" }],
});
const SAVED = employees("GreaterThan", 200); // 420
const REVIEWED = employees("GreaterThanOrEqual", 100); // 180, 420

/** The twin as this client's login sees it, outside clayx: what a person does in the Clay UI, or a past project did. */
function inClay(client: string, args: string[]): any {
  const c = loadClient(t.f, client);
  const r = new ClayTwin(t.f.root, { workspaceName: `${c.name} (twin)`, configHome: clayConfigHome(t.f, c) }).exec(args, t.f.root, "lookalikes")!;
  if (r.exitCode !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
}
/** An audience the factory didn't create, under the client's own name. */
const clientAudience = (client: string, name: string) =>
  inClay(client, ["audiences", "create", "--entity-type", "companies", "--name", name, "--description", "the client's own", "--filter", JSON.stringify(SAVED)]).id as string;
const filterOf = (client: string, id: string) => inClay(client, ["audiences", "get", id]).filter;

const entry = (id: string, name: string, filter: unknown = REVIEWED) => ({
  id, entityType: "companies", name, description: "the client's own", query: "count from companies where employees >= 100", filter,
});

/** A play at Gate A whose plan reviews a filter for these existing audiences. */
async function atGateA(client: string, id: string, audiences: unknown[]): Promise<PlayRef> {
  const ref = createPlay(t.f, client, "lookalikes off last 45 days of closed-won", { id });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  const path = join(playDir(t.f, ref), "prereqs.json");
  const prereqs = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...prereqs, audiences: [...prereqs.audiences, ...audiences] }));
  return ref;
}

/** A yes to an audience's change is to the change the person was shown, so the gate is shown first, as `gw show` does. */
function approveUpdate(ref: PlayRef, ids: string[], lines: string[] = []) {
  previewAudienceChanges(t.f, loadPlay(t.f, ref));
  return approve(ref, ids, lines, reviewGate(t.f, ref, "A").hash);
}
function approve(ref: PlayRef, updateAudiences?: string[], lines: string[] = [], expectedArtifactHash?: string) {
  return decideGate(t.f, ref, { expectedArtifactHash, gate: "A", decision: "approved", waiveGold: "The twin has no holdout data", updateAudiences, report: (l) => lines.push(l) });
}
const updates = (ref: PlayRef) => readEvents(t.f, ref).filter((e) => e.type === "clay.call" && (e.data as { args: string[] }).args.slice(0, 2).join(" ") === "audiences update");

describe("Gate A --update-audience (ORCHID-420)", () => {
  test("a differing filter is shown and refused; the named update applies with the approval and Gate B re-reads it", async () => {
    t = tempFactory();
    const id = clientAudience("acme", "Closed won");
    const ref = await atGateA("acme", "update", [entry(id, "Closed won")]);

    let refusal = "";
    try {
      approve(ref);
    } catch (e) {
      refusal = (e as Error).message;
    }
    expect(refusal).toContain(`audience "Closed won" (${id}, companies): saved 1 → reviewed 2 records`);
    expect(refusal).toContain("-   account.field.employees GreaterThan 200");
    expect(refusal).toContain("+   account.field.employees GreaterThanOrEqual 100");
    expect(refusal).toContain(`--update-audience ${id}`);
    expect(refusal).not.toContain("Choose a new audience name");
    expect(filterOf("acme", id)).toEqual(SAVED);
    expect(isGateApproved(t.f, ref, "A")).toBe(false);
    expect(loadSetup(t.f, ref)).toBeNull();
    expect(updates(ref)).toEqual([]);

    const lines: string[] = [];
    approveUpdate(ref, [id], lines);
    expect(lines.join("\n")).toContain("saved 1 → reviewed 2 records");
    expect(lines.join("\n")).toContain("+   account.field.employees GreaterThanOrEqual 100");
    expect(filterOf("acme", id)).toEqual(REVIEWED);
    expect(isGateApproved(t.f, ref, "A")).toBe(true);
    const setup = loadSetup(t.f, ref)!;
    expect(setup.audiences["Closed won"]).toBe(id);
    expect(setup.audienceFilters["Closed won"]).toEqual(REVIEWED);
    expect(setup.audienceCounts["Closed won"]).toBe(2);
    // The replaced filter stays on record, and updating doesn't make the audience the factory's to archive.
    expect(readEvents(t.f, ref).find((e) => (e.data as { audienceUpdate?: unknown }).audienceUpdate)?.data).toMatchObject({ audienceUpdate: { id, from: SAVED, to: REVIEWED, savedCount: 1, reviewedCount: 2 } });
    expect(loadResources(t.f, loadClient(t.f, "acme")).map((r) => r.id)).not.toContain(id);

    expect((await advance(t.f, ref, { runner: scripted })).stage).toBe("gate_b");
    // Gate B compares Clay with the new filter: the old one coming back is drift, and `gw clay` can't restore a client's audience.
    inClay("acme", ["audiences", "update", id, "--filter", JSON.stringify(SAVED)]);
    const gateB = () => decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data", ackNoStandards: true });
    expect(gateB).toThrow(/filter of Closed won .* no longer matches the cut Gate A approved.* restores it in Clay/);
    inClay("acme", ["audiences", "update", id, "--filter", JSON.stringify(REVIEWED)]);
    expect(gateB().decision).toBe("approved");
  });

  test("a live play on the audience is named before the consent", async () => {
    t = tempFactory();
    const id = clientAudience("acme", "Closed won");
    const live = await publishedPlay(t.f);
    editPublished(t.f, live.workflowId, (g) => g.triggers.push({ id: "trg_aud", nodeId: "tn_aud", triggerType: "audience_segment", status: "live", settings: { segmentId: id, entityType: "companies" } }));
    const ref = await atGateA("acme", "live-use", [entry(id, "Closed won")]);
    expect(() => approve(ref)).toThrow(/Live plays and workflows this audience starts or feeds.*acme\/lookalikes/);
    expect(filterOf("acme", id)).toEqual(SAVED);
  });

  test("a play that went live on the audience after the list was shown needs a new yes", async () => {
    t = tempFactory();
    const id = clientAudience("acme", "Closed won");
    const live = await publishedPlay(t.f);
    const ref = await atGateA("acme", "live-since", [entry(id, "Closed won")]);
    previewAudienceChanges(t.f, loadPlay(t.f, ref));
    const seen = reviewGate(t.f, ref, "A").hash;
    editPublished(t.f, live.workflowId, (g) => g.triggers.push({ id: "trg_aud", nodeId: "tn_aud", triggerType: "audience_segment", status: "live", settings: { segmentId: id, entityType: "companies" } }));
    expect(() => approve(ref, [id], [], seen)).toThrow(/The live plays that the saved audience "Closed won" .* changed after you were shown them.*nothing was approved[\s\S]*starts or feeds.*acme\/lookalikes/);
    expect([filterOf("acme", id), isGateApproved(t.f, ref, "A")]).toEqual([SAVED, false]);
    approve(ref, [id], [], reviewGate(t.f, ref, "A").hash);
    expect(filterOf("acme", id)).toEqual(REVIEWED);
  });

  test("an id the plan doesn't name is refused; one that already matches updates nothing", async () => {
    t = tempFactory();
    const id = clientAudience("acme", "Closed won");
    const other = clientAudience("acme", "Do not contact");
    const ref = await atGateA("acme", "named", [{ ...entry(id, "Closed won", SAVED), query: "count from companies where employees > 200" }]);
    expect(() => approve(ref, [other])).toThrow(new RegExp(`--update-audience ${other}: the plan of acme/named names no saved audience with that id`));
    expect(filterOf("acme", other)).toEqual(SAVED);
    const lines: string[] = [];
    approveUpdate(ref, [id], lines);
    expect(lines.join("\n")).not.toContain("boundary tolerance");
    expect(lines.join("\n")).toContain("already has the reviewed filter; nothing to update");
    expect(updates(ref)).toEqual([]);
  });

  test("an approval that can't be recorded puts the saved filter back", async () => {
    t = tempFactory();
    const id = clientAudience("acme", "Closed won");
    const ref = await atGateA("acme", "rollback", [entry(id, "Closed won")]);
    const approvals = join(playDir(t.f, ref), "approvals");
    rmSync(approvals, { recursive: true, force: true });
    writeFileSync(approvals, "not a folder");
    expect(() => approveUpdate(ref, [id])).toThrow();
    expect(filterOf("acme", id)).toEqual(SAVED);
    expect(updates(ref)).toHaveLength(2);
    expect(existsSync(join(approvals, "A.json"))).toBe(false);
  });

  test("a stage can't update: not by gw approve, not by clayx with or without the consent", async () => {
    t = tempFactory();
    const id = clientAudience("acme", "Closed won");
    const ref = await atGateA("acme", "stage", [entry(id, "Closed won")]);
    const filter = JSON.stringify(REVIEWED);
    const args = ["audiences", "update", id, "--filter", filter];
    const base = { factory: t.f, client: loadClient(t.f, "acme"), play: ref, mode: "twin" as const };
    const consented = { consentedAudienceUpdate: { id, filter } };
    const denied = (r: ReturnType<typeof clayx>, why: RegExp) => {
      expect(r.exitCode).toBe(EXIT_DENIED);
      expect(r.stderr).toMatch(why);
    };
    denied(clayx(args, { ...base, stage: "gate_a" }), /was not created by this factory/);
    denied(clayx(args, { ...base, stage: "human" }), /was not created by this factory/);
    denied(clayx(args, { ...base, stage: "build" }), /stage_permission_denied|segment_denied/);
    denied(clayx(args, { ...base, stage: "build", ...consented }), /only while its own client's play is approved at Gate A/);
    denied(clayx(["audiences", "update", id, "--filter", JSON.stringify(SAVED)], { ...base, stage: "gate_a", ...consented }), /only the named audience's filter/);
    process.env.GW_STAGE = "build";
    denied(clayx(args, { ...base, stage: "gate_a", ...consented }), /can't come from inside a play stage/);
    expect(() => approve(ref, [id])).toThrow(/requires a person at the terminal/);
    expect(filterOf("acme", id)).toEqual(SAVED);
  });

  test("one client's approval never reads or changes another's audiences", async () => {
    t = tempFactory();
    addClient(t.f, { id: "globex", name: "Globex", clayWorkspaceId: "ws_demo2" });
    const acme = [clientAudience("acme", "Closed won"), clientAudience("acme", "Customers")];
    const globex = clientAudience("globex", "Closed won");
    expect(globex).toBe(acme[0]!); // ids repeat across workspaces
    const ref = await atGateA("acme", "isolated", [entry(acme[0]!, "Closed won")]);
    approveUpdate(ref, [acme[0]!]);
    expect(filterOf("acme", acme[0]!)).toEqual(REVIEWED);
    expect(filterOf("globex", globex)).toEqual(SAVED);

    // Acme's second audience isn't in Globex's workspace, so Globex's plan can't reach it.
    const foreign = await atGateA("globex", "foreign", [entry(acme[1]!, "Customers")]);
    expect(() => approve(foreign, [acme[1]!])).toThrow(/No audience with id|not_found/);
    expect(filterOf("acme", acme[1]!)).toEqual(SAVED);
    expect(refString(foreign)).toBe("globex/foreign");
  });

  test("Plan can't promise an update in place without asking for the Gate A ruling", async () => {
    t = tempFactory();
    const ref = await atGateA("acme", "phrasing", []);
    const dir = playDir(t.f, ref);
    const plan = readFileSync(join(dir, "plan.md"), "utf8");
    const errors = (line: string) => {
      writeFileSync(join(dir, "plan.md"), `${plan}\n${line}\n`);
      return validateStage("plan", dir, t.f.config, refString(ref), "workflow", true).filter((e) => e.includes("--update-audience"));
    };
    for (const line of [
      "- audseg_abc: update in place so the paused signal keeps watching it.",
      "- We will update the saved audience filter in place.",
      "- The existing segment is edited in place.",
      "- An in-place update of the Closed-won audience keeps its id.",
      "- Update audseg_abc in place. Gate A: --update-audience audseg_abc",
    ]) expect(errors(line)).toHaveLength(1);
    for (const line of [
      "- The audience is never updated in place; a new one is created.",
      "- Write to Audiences updates the audience record in place.",
      "- Build edits the draft nodes in place.",
    ]) expect(errors(line)).toEqual([]);

    const prereqs = JSON.parse(readFileSync(join(dir, "prereqs.json"), "utf8"));
    writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ ...prereqs, audiences: [...prereqs.audiences, entry("audseg_abc", "Closed won")] }));
    expect(errors("- Update audseg_abc in place. Gate A: `--update-audience audseg_abc`")).toEqual([]);
  });

  test("only an entry naming an existing id keeps a name without the factory's prefix, and needs its DSL", () => {
    const parse = (a: unknown) => Prereqs.safeParse({ audiences: [a] }).success;
    expect(parse(entry("audseg_1", "Closed won"))).toBe(true);
    expect(parse({ ...entry("audseg_1", "Closed won"), id: undefined })).toBe(false);
    expect(parse({ ...entry("audseg_1", "Closed won"), query: undefined, filter: "field:x=y" })).toBe(false);
    expect(Prereqs.safeParse({ audiences: [entry("audseg_1", "A"), entry("audseg_1", "B")] }).success).toBe(false);
  });
});

test("relative-date windows compare by length, not spelling, and the diff shows every changed property", () => {
  const within = (value: unknown, timeUnit: string) => ({ type: "BinOp", dataPath: ["opportunity", "field", "close_date"], key: "close_date", operator: "WithinLast", value, timeUnit });
  expect(sameFilter(within(2, "week"), within("14", "days"))).toBe(true);
  expect(sameFilter(within(730, "day"), within(731, "day"))).toBe(false);
  expect(sameFilter(within(1, "month"), within(30, "day"))).toBe(false);
  expect(filterDiff(within(30, "day"), { ...within(30, "day"), entityType: "CUSTOM" })).toEqual([
    "  - opportunity.field.close_date WithinLast 30 day",
    '  + opportunity.field.close_date WithinLast 30 day entityType="CUSTOM"',
  ]);
  // An unexpected combination mode or a dataPath that isn't a list shows as itself, never as the usual shape.
  const group = (combinationMode: string, value: number) => ({ type: "GroupOp", combinationMode, items: [within(value, "day")] });
  expect(filterDiff(group("And", 30), group("Xor", 60))).toContain("  + Xor of:");
  expect(filterDiff(within(30, "day"), { ...within(60, "day"), dataPath: "close_date" }).join("\n")).toContain('dataPath="close_date"');
});

describe("DSL/AST boundary tolerance (ORCHID-444)", () => {
  const window = (days: number) => ({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["opportunity", "field", "close_date"], operator: "WithinLast", value: days, timeUnit: "day" }] });
  const cut = { entityType: "companies" as const, query: "count from companies where close_date >= today() - interval 730 day", filter: window(730) };
  /** A Clay whose DSL, AST and sampled-ID counts are given; the sample is ten ids. */
  const clay = (dsl: number, ast: number, sampled = 10) => (args: string[]) => {
    if (args[2] === "search-ids") return { data: Array.from({ length: Math.min(ast, 10) }, (_, i) => i + 1) };
    if (args[3] !== "--query") return { count: ast };
    return { count: args[4]!.includes("id in (") ? sampled : dsl };
  };
  const prove = (call: (args: string[]) => unknown, over: Partial<DslAstCut> = {}) =>
    verifyDslAstCut({ ...cut, ...over }, call, (why) => {
      throw new Error(why);
    });

  test("the 730-day relative-date pair passes and says so; equal counts say nothing", () => {
    expect(prove(clay(1105, 1104))).toEqual({ count: 1104, tolerance: "1 record boundary tolerance: DSL count 1105, AST count 1104, and the DSL matches all 10 sampled AST record IDs" });
    expect(prove(clay(1104, 1105)).count).toBe(1105);
    expect(prove(clay(1104, 1104))).toEqual({ count: 1104, tolerance: null });
  });

  test("a genuinely narrower filter, a larger difference, an unmatched sample or a fixed cut one record apart fails with both counts", () => {
    expect(() => prove(clay(1105, 40), { filter: window(30) })).toThrow("DSL count 1105 differs from AST count 40");
    expect(() => prove(clay(1106, 1104))).toThrow(/DSL count 1106 differs from AST count 1104 \(the DSL's today\(\) starts at midnight UTC/);
    expect(() => prove(clay(1105, 1104, 9))).toThrow("does not match all sampled AST record IDs (DSL count 1105, AST count 1104)");
    expect(() => prove(clay(1104, 1104, 9))).toThrow("does not match all sampled AST record IDs");
    // With one side empty there is nothing to sample, so nothing proves the two are the same cut.
    expect(() => prove(clay(1, 0))).toThrow("DSL count 1 differs from AST count 0");
    expect(() => prove(clay(0, 1))).toThrow("DSL count 0 differs from AST count 1");
    // Without a relative date window there is no boundary day, so one record apart is a different cut.
    const employees = { entityType: "companies" as const, query: "count from companies where employees >= 100", filter: { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["account", "field", "employees"], operator: "GreaterThan", value: 200 }] } };
    expect(() => prove(clay(2, 1), employees)).toThrow(/^DSL count 2 differs from AST count 1$/);
    expect(() => prove(clay(1, 2), employees)).toThrow(/^DSL count 1 differs from AST count 2$/);
    expect(() => prove(clay(1105, 1104), { query: "count from companies where close_date >= '2024-12-12'" })).toThrow(/^DSL count 1105 differs from AST count 1104$/);
  });

  test("Gate A approves the 730-day pair and prints the tolerance", async () => {
    t = tempFactory({ gold: true });
    const ref = createPlay(t.f, "acme", "lookalikes", { id: "boundary" });
    await advance(t.f, ref, { runner: scripted });
    acceptAllDefaults(t.f, ref);
    await advance(t.f, ref, { runner: scripted });
    const path = join(playDir(t.f, ref), "prereqs.json");
    const prereqs = JSON.parse(readFileSync(path, "utf8"));
    const name = "[GREENWARE] Won in 730 days";
    writeFileSync(path, JSON.stringify({ ...prereqs, fields: [], records: [], audiences: [{ ...cut, name, description: "won", filter: window(730) }] }));
    const planPath = join(playDir(t.f, ref), "plan.md");
    writeFileSync(planPath, readFileSync(planPath, "utf8").replace(`[GREENWARE] ${ref.id}: qualified`, name));
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `
  "audiences list") echo '{"data":[]}';;
  "audiences create") echo '{"id":"audseg_730"}';;
  "audiences get") echo '{"filter":${JSON.stringify(window(730))}}';;
  "audiences records")
    if [[ "$3" == search-ids ]]; then echo '{"data":[1,2,3,4,5,6,7,8,9,10]}'
    elif [[ "$5" == *"id in ("* ]]; then echo '{"count":10}'
    elif [[ "$4" == --query ]]; then echo '{"count":1105}'
    else echo '{"count":1104}'; fi;;`);
    t.f.config.clay = "live";
    const lines: string[] = [];
    approve(ref, undefined, lines);
    expect(lines).toEqual([`${JSON.stringify(name)}: 1 record boundary tolerance: DSL count 1105, AST count 1104, and the DSL matches all 10 sampled AST record IDs`]);
    expect(isGateApproved(t.f, ref, "A")).toBe(true);
    expect(loadSetup(t.f, ref)!.audienceCounts[name]).toBe(1104);
  });
});
