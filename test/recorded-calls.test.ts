/**
 * A person recorded what became of a Clay call that never answered (ORCHID-761), and the stage starts over: what
 * happened is never sent again by itself, what didn't is sent once, and every play has a way on.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx, type ClayCallOptions } from "../src/clay/clayx.ts";
import { addResource, loadResources, resourcesPath } from "../src/clay/resources.ts";
import { clearFaults, injectFault } from "../src/clay/twin-faults.ts";
import { messageNow } from "../src/core/confirmed.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { addClient, loadClient } from "../src/core/factory.ts";
import { appendJsonl } from "../src/core/fsutil.ts";
import { reopenGate } from "../src/core/gates.ts";
import { ledgerPath, readLedger } from "../src/core/ledger.ts";
import { markLedger } from "../src/core/ledger-mark.ts";
import { nextStep } from "../src/core/next.ts";
import { loadPlay, playDir, type PlayRef, savePlay } from "../src/core/play.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { recordAnswer, settleSaid } from "../src/core/said-done.ts";
import { spentRecordPath } from "../src/core/spent-record.ts";
import { leftOpen } from "../src/core/wait-out.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { editTwin, twinState } from "./twin-post-publish.ts";
import { decideRead as decideGate, decideShown, factoryAtGateA, type TempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
const P: PlayRef = { client: "acme", id: "p-01" };
let t: TempFactory;
afterEach(() => t?.cleanup());

const build = (): ClayCallOptions => ({ factory: t.f, client: loadClient(t.f, "acme"), play: P, mode: "twin", stage: "build" });
const clay = (args: string[]) => clayx(args, build());
const json = (args: string[]) => {
  const r = clay(args);
  if (r.exitCode !== 0) throw new Error(`${args.join(" ")}: ${r.stderr}`);
  return r.json as Record<string, never> & { id: string; nodeId: string; data: { id: string; name?: string; inputs?: unknown }[] };
};
const code = (name: string, more = "") => JSON.stringify({ name, nodeType: "code", code: `def handler(context):\n    return {"x": "${more}"}\n` });

/** A draft with a trigger and two steps, and Build stopped in the middle of its first attempt. */
interface Draft { wf: string; step: string; other: string }
async function midBuild(): Promise<Draft> {
  t = await factoryAtGateA();
  decideGate(t.f, P, { gate: "A", decision: "approved" });
  const wf = json(["workflows", "create", "--name", "base"]).id;
  json(["workflows", "triggers", "create", wf, "--input", '{"triggerType":"audience_scheduled"}']);
  const [step, other] = ["first", "second"].map((n) => json(["workflows", "nodes", "create", wf, "--input", code(n)]).nodeId) as [string, string];
  savePlay(t.f, { ...loadPlay(t.f, P), stage: "build", status: "running", attempts: [...loadPlay(t.f, P).attempts, { stage: "build", attempt: 1, startedAt: new Date().toISOString(), ledger: markLedger(t.f, "acme"), errors: [], runner: "scripted", runId: "r-old" } as never] });
  return { wf, step, other };
}

/** Edits every ledger line, and drops gw's own copy of them. */
function rewrite(change: (e: Record<string, unknown>) => Record<string, unknown> | null): void {
  const path = ledgerPath(t.f, "acme");
  const lines = readFileSync(path, "utf8").trim().split("\n").flatMap((l) => {
    const e = change(JSON.parse(l) as Record<string, unknown>);
    return e ? [JSON.stringify(e)] : [];
  });
  writeFileSync(path, `${lines.join("\n")}\n`);
  if (existsSync(spentRecordPath(t.f, P))) rmSync(spentRecordPath(t.f, P));
}
type Kept = "this version" | "an older gw" | "another key";
/** Sends a call that gw dies in: Clay carried it out or didn't, and nothing says which. Returns its id. */
function cutOff(args: string[], carriedOut: boolean, kept: Kept = "this version"): string {
  injectFault(t.f.root, { command: args.slice(0, args.findIndex((a) => /_|^-/.test(a))).join(" "), kind: "timeout", times: 1, commit: carriedOut });
  const cut = clay(args);
  // The simulated Clay has no fault for an approval: it answers, and the answer is dropped below.
  expect(cut.exitCode).toBe(args[0] === "approvals" ? 0 : 81);
  const id = readLedger(t.f, "acme").calls.at(-1)!.callId!;
  const pid = Bun.spawnSync(["true"]).pid;
  // Killed: the answer's line and the registry's pending entry were never written.
  const mark = loadPlay(t.f, P).attempts.at(-1)!.ledger!.bytes;
  rewrite((e) => {
    if (e.callId !== id) return e;
    if (e.phase !== "started") return null;
    const { sent, inputMacs, ...rest } = e as { sent?: { key: string }; inputMacs?: unknown };
    return { ...rest, pid, start: null, ...(kept === "an older gw" ? {} : { inputMacs, sent: kept === "another key" ? { ...sent, key: "0000000000000000" } : sent }) };
  });
  expect(readFileSync(ledgerPath(t.f, "acme")).length).toBeGreaterThan(mark);
  const registry = join(t.f.root, "clients", "acme", "resources.json");
  const { resources } = JSON.parse(readFileSync(registry, "utf8")) as { resources: { pending?: boolean }[] };
  writeFileSync(registry, JSON.stringify({ resources: resources.filter((r) => !r.pending) }));
  return id;
}
const say = (id: string, outcome: "happened" | "did-not-happen", note?: string, use?: string) => recordAnswer(t.f, "acme", id, outcome, { by: "pat", note, use });
/** How often this command went out to Clay. */
const sentTimes = (command: string) => readFileSync(ledgerPath(t.f, "acme"), "utf8").split("\n").filter((l) => l.includes('"phase":"started"') && (JSON.parse(l) as { args: string[] }).args.join(" ").startsWith(command)).length;

/** Build starts over: it sends `args` once more, then builds its workflow as the sample does. */
function buildAgain(calls: string[][]): Runner & { answers: ReturnType<typeof clay>[]; runs: number; before?: () => void } {
  const scripted = new ScriptedRunner("lookalikes");
  const runner = { ...scripted, name: "scripted" as const, answers: [] as ReturnType<typeof clay>[], runs: 0, before: undefined as (() => void) | undefined, runStage: (async (ctx: Parameters<Runner["runStage"]>[0]) => {
    if (loadPlay(t.f, P).stage === "build") {
      runner.runs++;
      runner.before?.();
      for (const args of calls) {
        runner.answers.push(clay(args));
        // Build reads back each step it edits.
        if (args[1] === "nodes" && args[2] === "update") json(["workflows", "nodes", "get", args[3]!, args[4]!]);
      }
    }
    return scripted.runStage(ctx);
  }) as Runner["runStage"] };
  return runner;
}
const goOn = (runner: Runner, looked?: string, maxSteps = 1): Promise<PlayState> => {
  resetForRetry(t.f, P, undefined, looked ? { looked } : {});
  return advance(t.f, P, { runner, maxSteps });
};

const filter = (n: number) => JSON.stringify({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "employees", dataPath: ["employees"], operator: "GreaterThan", value: n, entityType: "ACCOUNT" }] });
interface Kind {
  command: string;
  args: (d: Draft) => string[];
  /** The same target, other content. */
  changed: (d: Draft) => string[];
  /** How many of it Clay holds. */
  count: (d: Draft) => number;
  /** An edit: a later edit of the same target lets it be sent again. */
  edit?: true;
  /** The ledger's own words hold all of it, so it can be compared whoever sent it. */
  inFull?: true;
}
const nodes = (d: Draft) => ((json(["workflows", "graph", "get", d.wf]) as unknown as { summary: { nodes: { id: string; name: string }[]; triggers: { triggerType: string }[]; nodeGroups: { name: string }[] } }).summary);
const KINDS: Record<string, Kind> = {
  "a workflow": { command: "workflows create", args: () => ["workflows", "create", "--name", "made once"], changed: () => ["workflows", "create", "--name", "another one"], count: () => json(["workflows", "list"]).data.filter((x) => x.name === "made once").length, inFull: true },
  "an audience": { command: "audiences create", args: () => ["audiences", "create", "--name", "[GREENWARE] p-01: once", "--entity-type", "companies", "--filter", filter(5)], changed: () => ["audiences", "create", "--name", "[GREENWARE] p-01: two", "--entity-type", "companies", "--filter", filter(5)], count: () => json(["audiences", "list", "--entity-type", "companies"]).data.filter((x) => x.name === "[GREENWARE] p-01: once").length, inFull: true },
  "a step": { command: "workflows nodes create", args: (d) => ["workflows", "nodes", "create", d.wf, "--input", code("once")], changed: (d) => ["workflows", "nodes", "create", d.wf, "--input", code("two")], count: (d) => nodes(d).nodes.filter((x) => x.name === "once").length },
  "a trigger": { command: "workflows triggers create", args: (d) => ["workflows", "triggers", "create", d.wf, "--input", '{"triggerType":"webhook"}'], changed: (d) => ["workflows", "triggers", "create", d.wf, "--input", '{"triggerType":"csv"}'], count: (d) => nodes(d).triggers.filter((x) => x.triggerType === "webhook").length },
  "test rows": { command: "workflows test-data add", args: (d) => ["workflows", "test-data", "add", d.wf, "--rows", '[{"inputs":{"domain":"once.com"},"label":"a"}]'], changed: (d) => ["workflows", "test-data", "add", d.wf, "--rows", '[{"inputs":{"domain":"two.com"},"label":"a"}]'], count: (d) => json(["workflows", "test-data", "list", d.wf]).data.filter((x) => JSON.stringify(x.inputs).includes("once.com")).length },
  "a draft edit": { command: "workflows nodes update", args: (d) => ["workflows", "nodes", "update", d.wf, d.step, "--input", '{"description":"once"}'], changed: (d) => ["workflows", "nodes", "update", d.wf, d.step, "--input", '{"description":"two"}'], count: () => 1, edit: true },
};

for (const [what, k] of Object.entries(KINDS)) {
  describe(`${what} whose answer never came`, () => {
    for (const kept of ["this version", "an older gw", "another key"] as const) {
      const compared = kept === "this version" || k.inFull === true;
      test(`recorded as happened, in the ledger of ${kept}: ${compared ? "never sent again by itself" : "asks before Build starts, and goes on with the code"}`, async () => {
        const d = await midBuild();
        const id = cutOff(k.args(d), true, kept);
        const before = sentTimes(k.command);
        say(id, "happened", "It is there");
        const runner = buildAgain([k.args(d), k.changed(d), k.args(d)]);
        if (!compared) {
          expect(() => resetForRetry(t.f, P)).toThrow("Greenware can't tell it from a new call");
          let play = loadPlay(t.f, P);
          expect(play).toMatchObject({ stage: "build", status: "blocked" });
          expect([runner.runs, sentTimes(k.command)]).toEqual([0, before]);
          const looked = /--looked ([0-9a-f]{6})\. If you can't tell, leave it/.exec(play.statusMessage!)![1]!;
          expect(() => resetForRetry(t.f, P)).toThrow("Nothing was started");
          expect(nextStep(t.f, play).command).toBe('gw retry acme/p-01 --looked "<the code in its message>"');
          play = await goOn(runner, looked);
          expect(play.stage).toBe("verify");
          return;
        }
        const play = await goOn(runner);
        expect([play.stage, play.stage === "verify" ? "" : play.statusMessage, runner.answers.map((a) => a.stderr)]).toEqual(["verify", "", ["", "", ""]]);
        const [same, changed, afterEdit] = runner.answers;
        expect(same).toMatchObject({ exitCode: 0, json: { alreadyDone: true, message: expect.stringContaining("pat recorded on"), note: "It is there" } });
        expect(changed!.exitCode).toBe(0);
        expect(changed!.json).not.toMatchObject({ alreadyDone: true });
        // Sent again only once a later edit of the same target is known to have worked.
        if (k.edit) expect(afterEdit!.json).not.toMatchObject({ alreadyDone: true });
        else expect(afterEdit!.json).toMatchObject({ alreadyDone: true });
        expect(k.count(d)).toBe(1);
      });
    }

    test("recorded as not happened: sent once, and Build finishes", async () => {
      const d = await midBuild();
      const id = cutOff(k.args(d), false);
      const before = sentTimes(k.command);
      say(id, "did-not-happen");
      const runner = buildAgain([k.args(d)]);
      const play = await goOn(runner);
      expect([play.stage, play.stage === "verify" ? "" : play.statusMessage]).toEqual(["verify", ""]);
      expect(runner.answers[0]).toMatchObject({ exitCode: 0 });
      expect(runner.answers[0]!.json).not.toMatchObject({ alreadyDone: true });
      expect(sentTimes(k.command)).toBeGreaterThan(before);
      expect(k.count(d)).toBe(1);
    });

    test("nobody can tell: nothing starts and nothing is sent", async () => {
      const d = await midBuild();
      cutOff(k.args(d), true);
      const before = readFileSync(ledgerPath(t.f, "acme"), "utf8");
      const runner = buildAgain([k.args(d)]);
      for (const opts of [{}, { freshBudget: true }]) expect(() => resetForRetry(t.f, P, undefined, opts)).toThrow("If you can't tell, leave it");
      await advance(t.f, P, { runner });
      expect(runner.runs).toBe(0);
      expect(readFileSync(ledgerPath(t.f, "acme"), "utf8")).toBe(before);
    });
  });
}

describe("the same call, however it is written", () => {
  const body = { name: "once", nodeType: "code", code: "def handler(context):\n    return {}\n" };
  const turned = JSON.stringify({ code: body.code, nodeType: "code", name: "once" }, null, 2);
  for (const [how, again] of [
    ["its keys in another order and with spaces", (wf: string) => ["workflows", "nodes", "create", wf, "--input", turned]],
    ["from a file, with a reason and a request id", (wf: string) => ["workflows", "nodes", "create", wf, "--intent", "again, 2026-12-27T18:00:00Z", "--input=build/once.json"]],
  ] as const) {
    test(how, async () => {
      const d = await midBuild();
      const id = cutOff(["workflows", "nodes", "create", d.wf, "--input", JSON.stringify(body)], true);
      say(id, "happened");
      const dir = join(playDir(t.f, P), "build");
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "once.json"), JSON.stringify({ requestId: "req-2", ...JSON.parse(turned) }));
      const runner = buildAgain([again(d.wf)]);
      await goOn(runner);
      expect(runner.answers[0]!.json).toMatchObject({ alreadyDone: true, nodeId: expect.stringMatching(/^nd_/) });
    });
  }

  test("nothing of a call's content is in the ledger, in a message or in the play's state", async () => {
    const d = await midBuild();
    const id = cutOff(["workflows", "test-data", "add", d.wf, "--rows", '[{"inputs":{"domain":"secret-customer.com"},"label":"Quiet Label"}]'], true);
    say(id, "happened");
    const runner = buildAgain([["workflows", "test-data", "add", d.wf, "--rows", '[{"inputs":{"domain":"secret-customer.com"},"label":"Quiet Label"}]']]);
    const play = await goOn(runner);
    const started = readFileSync(ledgerPath(t.f, "acme"), "utf8").split("\n").find((l) => l.includes(id))!;
    expect(JSON.parse(started).sent).toEqual({ key: expect.stringMatching(/^[0-9a-f]{16}$/), call: expect.stringMatching(/^[0-9a-f]{64}$/), ids: [expect.stringMatching(/^[0-9a-f]{64}$/)], left: [expect.stringMatching(/^[0-9a-f]{64}$/)] });
    for (const text of [readFileSync(ledgerPath(t.f, "acme"), "utf8"), JSON.stringify(play), readFileSync(join(playDir(t.f, P), "events.jsonl"), "utf8")]) expect(text).not.toMatch(/secret-customer|Quiet Label/);
  });
});

test("an edit counts as done until a later edit of the same step is known to have worked: one with no answer changes nothing", async () => {
  const d = await midBuild();
  const update = (step: string, description: string) => ["workflows", "nodes", "update", d.wf, step, "--input", JSON.stringify({ description })];
  const first = cutOff(update(d.step, "once"), true);
  say(first, "happened");
  injectFault(t.f.root, { command: "workflows nodes update", kind: "timeout", times: 1 });
  expect(clay(update(d.step, "two")).exitCode).toBe(81);
  expect(clay(update(d.other, "three")).exitCode).toBe(0);
  expect(clay(update(d.step, "once")).json).toMatchObject({ alreadyDone: true });
  expect(clay(update(d.step, "four")).exitCode).toBe(0);
  expect(clay(update(d.step, "once")).json).not.toMatchObject({ alreadyDone: true });
});

test("a play sent back to Plan with the code isn't asked about the same call again", async () => {
  const d = await midBuild();
  const id = cutOff(KINDS["test rows"]!.args(d), true, "another key");
  say(id, "happened", "It is there");
  expect(() => resetForRetry(t.f, P)).toThrow("Greenware can't tell it from a new call");
  const looked = /--looked ([0-9a-f]{6})/.exec(loadPlay(t.f, P).statusMessage!)![1]!;
  const comment = "Route the accounts to their owners by region instead";
  expect(() => reopenGate(t.f, P, { gate: "A", comment })).toThrow("can't tell it from a new call");
  reopenGate(t.f, P, { gate: "A", comment, looked });
  expect(loadPlay(t.f, P).said).toMatchObject({ [id]: { how: "cleared" } });
  expect(leftOpen(t.f, { ...loadPlay(t.f, P), stage: "build" })).toBeNull();
});

test("a stopped play's message says what is open now, not what was open when it stopped", async () => {
  const d = await midBuild();
  const id = cutOff(KINDS["test rows"]!.args(d), true, "another key");
  expect(() => resetForRetry(t.f, P)).toThrow(`gw client resolve-call acme ${id}`);
  say(id, "happened");
  expect(() => resetForRetry(t.f, P)).toThrow("Greenware can't tell it from a new call");
  const { status, statusMessage } = loadPlay(t.f, P);
  expect([status, statusMessage]).toEqual(["blocked", expect.stringMatching(/Greenware can't tell it from a new call.*--looked [0-9a-f]{6}/s)]);
  expect(statusMessage).not.toContain("resolve-call");
});

describe("Clay doesn't bear out that it happened", () => {
  const CREATE = ["workflows", "create", "--name", "made once"];
  const made = () => json(["workflows", "list"]).data.filter((x) => x.name === "made once").map((x) => x.id);
  async function blocked(carriedOut: boolean, before?: () => void) {
    await midBuild();
    const id = cutOff(CREATE, carriedOut);
    before?.();
    say(id, "happened", "I think so");
    const runner = buildAgain([CREATE]);
    const play = await goOn(runner);
    expect(play).toMatchObject({ stage: "build", status: "blocked" });
    expect(runner.runs).toBe(0);
    return { id, runner, play };
  }

  test("nothing of that name: Build doesn't start, and the person may take it back; then it is sent once", async () => {
    const { id, runner, play } = await blocked(false);
    expect(play.statusMessage).toContain('pat recorded on');
    expect(play.statusMessage).toContain('("I think so")');
    expect(play.statusMessage).toContain("but Clay now shows nothing of it, so nothing is sent again by itself");
    expect(play.statusMessage).toContain(`gw client resolve-call acme ${id} did-not-happen`);
    expect(nextStep(t.f, play)).toMatchObject({ action: "resolve_call", command: `gw client resolve-call acme ${id} "<happened or did-not-happen>"`, needsHuman: true });
    expect(() => say(id, "happened")).toThrow("Name the one it made by its id");
    expect(() => say(id, "happened", "it is wf_nope")).toThrow("Name the one it made by its id");
    expect(() => say(id, "happened", undefined, "wf_nope")).toThrow("Greenware can't use wf_nope: Clay now shows nothing of it");
    say(id, "did-not-happen");
    // The first answer stays on record, and the second one counts.
    const answers = readFileSync(ledgerPath(t.f, "acme"), "utf8").split("\n").filter((l) => l.includes('"resolved"')).map((l) => JSON.parse(l) as { outcome: string; clayShows?: string[] });
    expect(answers).toMatchObject([{ outcome: "happened" }, { outcome: "did-not-happen", clayShows: [] }]);
    expect((await goOn(runner)).stage).toBe("verify");
    expect(made()).toHaveLength(1);
  });

  test("several of that name: the person names the one it made, and Build uses it", async () => {
    const { id, runner, play } = await blocked(true, () => {
      // Somebody made one of the same name in Clay.
      clayx(CREATE, { ...build(), play: undefined } as ClayCallOptions);
      const registry = join(t.f.root, "clients", "acme", "resources.json");
      const { resources } = JSON.parse(readFileSync(registry, "utf8")) as { resources: { name: string }[] };
      writeFileSync(registry, JSON.stringify({ resources: resources.filter((r) => r.name !== "made once") }));
    });
    const ids = made();
    expect(ids).toHaveLength(2);
    expect(play.statusMessage).toContain("Clay now shows 2 that it could have made (");
    for (const x of ids) expect(play.statusMessage).toContain(`"made once" (${x}), created 20`);
    say(id, "happened", undefined, ids[0]);
    expect((await goOn(runner)).stage).toBe("verify");
    expect(runner.answers[0]!.json).toMatchObject({ alreadyDone: true, id: ids[0] });
    expect(made()).toEqual(ids);
  });

  test("a read of Clay that fails starts nothing and opens no second answer", async () => {
    await midBuild();
    const id = cutOff(CREATE, false);
    say(id, "happened");
    const runner = buildAgain([CREATE]);
    injectFault(t.f.root, { command: "workflows list", kind: "error", exitCode: 5, code: "network_error", times: 2 });
    const play = await goOn(runner);
    expect(play).toMatchObject({ stage: "build", status: "blocked" });
    expect(play.statusMessage).toContain("Greenware couldn't look it up");
    expect(play.statusMessage).not.toContain("resolve-call");
    expect(() => say(id, "did-not-happen")).toThrow("couldn't read in Clay whether that still holds");
    expect(runner.runs).toBe(0);
    // Clay answers again: now it says what it shows.
    expect((await goOn(runner)).statusMessage).toContain("Clay now shows nothing of it");
  });

  test("an answer Clay bears out needs no other, and so is one nothing in Clay speaks to", async () => {
    const d = await midBuild();
    const id = cutOff(CREATE, true);
    expect(say(id, "happened").tells).toMatch(/^Build will use "made once" \(wf_\w+\), created 20.* UTC, not published\. If that isn't what the call made, you can correct it until Build has changed something in Clay with it: gw client resolve-call acme \S+ did-not-happen/);
    const before = readFileSync(ledgerPath(t.f, "acme"), "utf8");
    expect(say(id, "happened")).toMatchObject({ same: true, tells: expect.stringMatching(/Clay shows it: "made once" \(wf_\w+\).*Nothing has to be recorded again/) });
    expect(readFileSync(ledgerPath(t.f, "acme"), "utf8")).toBe(before);
    const edit = cutOff(["workflows", "nodes", "update", d.wf, d.step, "--input", '{"description":"once"}'], false);
    say(edit, "happened");
    expect(() => say(edit, "did-not-happen")).toThrow("make it in Clay yourself, then gw retry acme/p-01");
  });

  test("a step that isn't there: taken back and sent once", async () => {
    const d = await midBuild();
    const step = KINDS["a step"]!;
    const id = cutOff(step.args(d), false);
    say(id, "happened");
    const runner = buildAgain([step.args(d)]);
    expect((await goOn(runner)).statusMessage).toContain("Clay now shows nothing of it");
    say(id, "did-not-happen");
    expect((await goOn(runner)).stage).toBe("verify");
    expect(step.count(d)).toBe(1);
  });
});

describe("a person's own workflow of the same name", () => {
  const CREATE = ["workflows", "create", "--name", "Closed-won lookalikes"];
  const DAY = 24 * 3600_000;
  type Twin = ReturnType<typeof twinState>["workflows"][string] & { createdAt: string; publicationUnknown?: string; createdUnknown?: boolean };
  /** One a person made, which no registry knows. */
  function theirs(change: (w: Twin) => void, name = "Closed-won lookalikes"): string {
    const registry = join(t.f.root, "clients", "acme", "resources.json");
    const before = readFileSync(registry, "utf8");
    const { id } = clayx(["workflows", "create", "--name", name], { ...build(), play: undefined } as ClayCallOptions).json as { id: string };
    writeFileSync(registry, before);
    editTwin(t.f, (s) => change(s.workflows[id] as Twin));
    return id;
  }
  const old = (w: Twin) => void (w.createdAt = new Date(Date.now() - 30 * DAY).toISOString());
  const live = (w: Twin) => void Object.assign(w, { publishedSnapshotId: "snap_theirs", publishedGraphs: { snap_theirs: { nodes: w.nodes, triggers: [] } } });
  const kept = (id: string) => twinState(t.f).workflows[id];
  const owned = () => (JSON.parse(readFileSync(join(t.f.root, "clients", "acme", "resources.json"), "utf8")) as { resources: { id: string }[] }).resources.map((r) => r.id);

  for (const [what, change, says] of [
    ["older", old, "was there before this call"],
    ["older and live", (w: Twin) => (old(w), live(w)), "published was there before this call"],
    ["new and live", live, "Greenware never takes over a published workflow"],
    ["made by hand days later", (w: Twin) => void (w.createdAt = new Date(Date.now() + 3 * DAY).toISOString()), "it was created after this call had ended"],
    ["of an unknown time", (w: Twin) => void (w.createdUnknown = true), "Clay doesn't say when it was created"],
    ["not known to be unpublished", (w: Twin) => void (w.publicationUnknown = "everywhere"), "Clay doesn't say whether it is published"],
  ] as const) {
    test(`${what}: Build doesn't start, nothing is taken over, and Build then makes its own, to done`, async () => {
      await midBuild();
      const own = theirs(change);
      const before = kept(own);
      const id = cutOff(CREATE, false);
      // The person sees the name in Clay. They are told at once.
      expect(say(id, "happened").tells).toContain(says);
      const runner = buildAgain([]);
      const held = await goOn(runner);
      expect([held.status, runner.runs]).toEqual(["blocked", 0]);
      expect(held.statusMessage).toContain(says);
      expect(held.statusMessage).toContain(`"Closed-won lookalikes" (${own})`);
      expect(owned()).not.toContain(own);
      if (what !== "of an unknown time" && what !== "made by hand days later") {
        expect(held.statusMessage).not.toContain("--use");
        expect(() => say(id, "happened", undefined, own)).toThrow(`Greenware can't use ${own}`);
      }
      say(id, "did-not-happen");
      const play = await goOn(runner, undefined, 20);
      expect([play.stage, play.status]).toEqual(["gate_b", "gate"]);
      decideShown(t.f, P, { gate: "B", decision: "approved", ackNoStandards: true, acceptUnverified: "The twin has no holdout data", ...(what.includes("live") ? { ackLive: [own] } : {}) });
      expect(await advance(t.f, P, { runner })).toMatchObject({ status: "done" });
      expect((JSON.parse(readFileSync(join(playDir(t.f, P), "published.json"), "utf8")) as { workflowId: string }).workflowId).not.toBe(own);
      expect(kept(own)).toEqual(before);
    });
  }

  test("an older one beside the one the call made: Build uses the new one", async () => {
    await midBuild();
    const own = theirs((w) => (old(w), live(w)));
    const id = cutOff(CREATE, true);
    const { uses } = say(id, "happened");
    expect(uses).toMatchObject({ name: "Closed-won lookalikes", published: false });
    expect(uses!.id).not.toBe(own);
    expect((await goOn(buildAgain([CREATE]))).stage).toBe("verify");
    expect(owned()).toContain(uses!.id);
    expect(owned()).not.toContain(own);
  });

  const rename = (id: string) => editTwin(t.f, (s) => void ((s.workflows[id] as Twin & { name: string }).name = "Closed-won lookalikes"));

  test("one made by hand days later doesn't hide the one the call made", async () => {
    await midBuild();
    const own = theirs((w) => void (w.createdAt = new Date(Date.now() + 3 * DAY).toISOString()));
    const id = cutOff(CREATE, true);
    const { uses } = say(id, "happened");
    expect(uses).toBeDefined();
    expect(uses!.id).not.toBe(own);
  });

  test("a wrong name given only inside the call's input is refused too, by the hash the ledger keeps", async () => {
    await midBuild();
    const other = theirs(() => {}, "Client renewals");
    const id = cutOff(["workflows", "create", "--input", '{"name":"made once"}'], false);
    say(id, "happened");
    expect(() => say(id, "happened", undefined, other)).toThrow("it has another name than the one Build asked for");
    expect(readFileSync(ledgerPath(t.f, "acme"), "utf8")).not.toContain("made once");
  });

  test("an id under another name is never used: not from the note, and not when the person confirms it", async () => {
    await midBuild();
    const [liveOne, draft] = [theirs((w) => (old(w), live(w)), "Our live one"), theirs(() => {}, "Renamed")];
    const id = cutOff(CREATE, false);
    say(id, "happened", `right under our live one ${liveOne}`);
    const runner = buildAgain([CREATE]);
    expect((await goOn(runner)).statusMessage).toContain(`"Our live one" (${liveOne})`);
    expect(() => say(id, "happened", undefined, liveOne)).toThrow(`Greenware can't use ${liveOne}`);
    expect([runner.runs, owned().includes(liveOne)]).toEqual([0, false]);
    // They renamed the draft it made. Refused with nothing recorded, and with the way to use it all the same.
    const before = readFileSync(ledgerPath(t.f, "acme"), "utf8");
    expect(() => say(id, "happened", undefined, draft)).toThrow(/"Renamed" \(wf_\w+\).*another name.*give it the name Build asked for again in Clay, then run this again/);
    expect(readFileSync(ledgerPath(t.f, "acme"), "utf8")).toBe(before);
    rename(draft);
    expect(say(id, "happened", undefined, draft).uses).toMatchObject({ id: draft, name: "Closed-won lookalikes" });
    expect((await goOn(runner)).stage).toBe("verify");
    expect(runner.answers[0]!.json).toMatchObject({ alreadyDone: true, id: draft });
  });

  test("an id in the first note under another name asks, with the command that confirms it", async () => {
    await midBuild();
    const draft = theirs(() => {}, "Renamed");
    const id = cutOff(CREATE, false);
    expect(say(id, "happened", `it is ${draft}`).tells).toContain("it has another name than the one Build asked for");
    const held = await goOn(buildAgain([]));
    expect(held.statusMessage).toContain(`gw client resolve-call acme ${id} happened --use ${draft}. Then gw retry acme/p-01`);
    expect(() => say(id, "did-not-happen", undefined, draft)).toThrow("it goes with happened");
  });

  test("the one Build will use can be corrected until Build has worked on it", async () => {
    await midBuild();
    const [first, right] = [theirs(() => {}), theirs(() => {}, "The right one")];
    const id = cutOff(CREATE, false);
    expect(say(id, "happened").uses).toMatchObject({ id: first });
    rename(right);
    expect(say(id, "happened", undefined, right).uses).toMatchObject({ id: right });
    expect(settleSaid(t.f, { ...loadPlay(t.f, P), status: "ready" }).said).toMatchObject({ [id]: { ids: [right] } });
    expect([owned().includes(first), owned().includes(right)]).toEqual([false, true]);
    expect(say(id, "happened", undefined, first).uses).toMatchObject({ id: first });
    expect(owned()).not.toContain(right);
    settleSaid(t.f, { ...loadPlay(t.f, P), status: "ready" });
    expect(clay(["workflows", "nodes", "create", first, "--input", code("by Build")]).exitCode).toBe(0);
    for (const again of [() => say(id, "did-not-happen"), () => say(id, "happened", undefined, right)]) expect(again).toThrow("has worked on it since, so that answer is final");
  });

  test("a saved answer that the registry hasn't followed yet counts before Build starts, and Build waits when it can't be carried out", async () => {
    await midBuild();
    const [first, right] = [theirs(() => {}), theirs(() => {}, "The right one")];
    const id = cutOff(CREATE, false);
    say(id, "happened");
    settleSaid(t.f, { ...loadPlay(t.f, P), status: "ready" });
    expect(owned()).toContain(first);
    // gw died right after the ledger had the correction.
    rename(right);
    appendJsonl(ledgerPath(t.f, "acme"), { phase: "resolved", callId: id, ts: new Date().toISOString(), outcome: "happened", by: "pat", clayShows: [first], use: right, showed: right, not: [first] });
    const [dir, registry] = [join(t.f.root, "clients", "acme"), resourcesPath(t.f, "acme")];
    const before = readFileSync(registry, "utf8");
    chmodSync(dir, 0o555);
    try {
      const held = settleSaid(t.f, { ...loadPlay(t.f, P), status: "ready" });
      expect(held.status).toBe("blocked");
      expect(held.statusMessage).toContain(`that call ${id} made ${right}, and Greenware couldn't bring resources.json in line with that`);
      expect(held.statusMessage).toContain("Nothing was changed in Clay. Then gw retry acme/p-01");
    } finally {
      chmodSync(dir, 0o755);
    }
    expect(readFileSync(registry, "utf8")).toBe(before);
    expect(settleSaid(t.f, { ...loadPlay(t.f, P), status: "ready" }).said).toMatchObject({ [id]: { ids: [right] } });
    expect([owned().includes(first), owned().includes(right)]).toEqual([false, true]);
  });

  test("one nobody was shown isn't used: Clay couldn't be read when the answer was recorded", async () => {
    await midBuild();
    const id = cutOff(CREATE, true);
    injectFault(t.f.root, { command: "workflows list", kind: "error", exitCode: 5, code: "network_error", times: 1 });
    expect(say(id, "happened").tells).toContain("couldn't look up what it made");
    clearFaults(t.f.root);
    const runner = buildAgain([CREATE]);
    const held = await goOn(runner);
    expect([held.status, runner.runs]).toEqual(["blocked", 0]);
    const use = /happened --use (wf_\w+)\. Then/.exec(held.statusMessage!)![1]!;
    say(id, "happened", undefined, use);
    expect((await goOn(runner)).stage).toBe("verify");
    expect(runner.answers[0]!.json).toMatchObject({ alreadyDone: true, id: use });
  });

  describe("after a create Clay answered unclearly", () => {
    const unclear = (carriedOut: boolean) => {
      injectFault(t.f.root, { command: "workflows create", kind: "timeout", times: 1, commit: carriedOut });
      expect(clay(CREATE).exitCode).toBe(81);
      return readLedger(t.f, "acme").calls.at(-1)!.callId!;
    };

    test("an older live one isn't adopted: the create is sent again", async () => {
      await midBuild();
      const own = theirs((w) => (old(w), live(w)));
      const before = kept(own);
      unclear(false);
      const made = json(CREATE);
      expect(made).not.toHaveProperty("adopted");
      expect(made.id).not.toBe(own);
      expect([kept(own), owned().includes(own)]).toEqual([before, false]);
    });

    test("the one it made is adopted beside an older one", async () => {
      await midBuild();
      const own = theirs(old);
      unclear(true);
      const made = json(CREATE);
      expect(made).toMatchObject({ adopted: true });
      expect(made.id).not.toBe(own);
    });

    for (const [what, change] of [["new live", live], ["undated", (w: Twin) => void (w.createdUnknown = true)]] as const) {
      test(`a ${what} one is asked about, and sent once the person says it isn't the one`, async () => {
        await midBuild();
        const id = unclear(false);
        const own = theirs(change);
        const refused = clay(CREATE);
        expect(refused.stderr).toContain("pending_create_unresolved");
        expect(refused.stderr).toContain(`gw client resolve-call acme ${id}`);
        expect(owned()).not.toContain(own);
        say(id, "did-not-happen");
        const made = json(CREATE);
        expect(made).not.toHaveProperty("adopted");
        expect(made.id).not.toBe(own);
      });
    }
  });
});

describe("what the answer's look in Clay says", () => {
  test("something of the registry named only inside an input the ledger leaves out counts as used", async () => {
    const d = await midBuild();
    const client = loadClient(t.f, "acme");
    const ts = new Date().toISOString();
    appendJsonl(ledgerPath(t.f, "acme"), { ts, play: "acme/p-01", stage: "build", mode: "twin", args: ["signals", "create", "--name", "Tier"], class: "live", exitCode: 81, callId: "c1", unanswered: true });
    addResource(t.f, client, { kind: "signal", id: "td_tier", name: "Tier", fromCall: "c1", takenAt: ts, since: ts, play: "acme/p-01", stage: "build", createdAt: ts, mode: "twin" });
    const edit = (words: string) => expect(clay(["workflows", "nodes", "update", d.wf, d.step, "--input", JSON.stringify({ description: words })]).exitCode).toBe(0);
    edit("reads td_tier");
    const before = readFileSync(ledgerPath(t.f, "acme"), "utf8");
    expect(before).not.toContain("td_tier");
    expect(() => say("c1", "did-not-happen")).toThrow("acme/p-01 has changed something in Clay with the signal td_tier since");
    expect(readFileSync(ledgerPath(t.f, "acme"), "utf8")).toBe(before);
    // An input that names something else doesn't count.
    rewrite((e) => (JSON.stringify(e).includes('"nodes","update"') ? null : e));
    edit("reads td_tier2");
    expect(say("c1", "did-not-happen").tells).toContain("no longer counts the signal td_tier as this play's");
  });

  test("a workspace another client shares is named as the reason, with what to do, and nothing waits for Clay", async () => {
    await midBuild();
    const CREATE = ["workflows", "create", "--name", "made once"];
    const id = cutOff(CREATE, true);
    addClient(t.f, { id: "beta", name: "Beta" });
    const yaml = join(t.f.root, "clients", "beta", "client.yaml");
    writeFileSync(yaml, readFileSync(yaml, "utf8").replace(/^clayWorkspaceId:.*$/m, "clayWorkspaceId: ws_demo"));
    const { tells } = say(id, "happened");
    expect(tells).toContain("Greenware didn't look it up. Clay workspace ws_demo is already pinned to client beta");
    expect(tells).toContain("gw client login acme");
    expect(tells).not.toContain("didn't answer");
    expect(() => say(id, "did-not-happen")).toThrow("already pinned to client beta");
    const held = settleSaid(t.f, { ...loadPlay(t.f, P), status: "ready" });
    expect(held.status).toBe("blocked");
    expect(held.statusMessage).toContain("already pinned to another client (gw doctor names it)");
    expect(held.statusMessage).not.toMatch(/didn't answer|When Clay answers/);
    // The play's files go to git. The screen still names the client.
    for (const file of ["state.json", "events.jsonl"]) expect(readFileSync(join(playDir(t.f, P), file), "utf8")).not.toContain("beta");
    expect(messageNow(t.f, held)).toContain("already pinned to client beta");
    // What Build is told can end up in them too.
    const { stderr } = clay(CREATE);
    expect(stderr).toContain("workspace_shared");
  });

  test("an audience no call of the play has named since can still be taken back", async () => {
    const d = await midBuild();
    const id = cutOff(KINDS["an audience"]!.args(d), true);
    expect(say(id, "happened").uses).toBeDefined();
    settleSaid(t.f, { ...loadPlay(t.f, P), status: "ready" });
    // An edit that names another thing doesn't count.
    expect(clay(["workflows", "nodes", "update", d.wf, d.step, "--input", '{"description":"other"}']).exitCode).toBe(0);
    expect(say(id, "did-not-happen").second).toMatchObject({ by: "pat" });
  });

  for (const kept of ["this version", "an older gw"] as const) {
    test(`the printed way to take it back works in the ledger of ${kept}, whose calls before the answer can't be read`, async () => {
      const d = await midBuild();
      const id = cutOff(KINDS["an audience"]!.args(d), true, kept);
      const hidden = (words: string) => {
        expect(clay(["workflows", "nodes", "update", d.wf, d.step, "--input", JSON.stringify({ description: words })]).exitCode).toBe(0);
        rewrite(({ sent, ...e }) => (e.callId === id ? { sent, ...e } : e));
      };
      hidden("while nobody had answered");
      const { tells } = say(id, "happened");
      expect(tells).toContain(`gw client resolve-call acme ${id} did-not-happen`);
      expect(say(id, "did-not-happen").second).toMatchObject({ by: "pat" });
      expect(loadResources(t.f, loadClient(t.f, "acme")).some((r) => r.fromCall === id)).toBe(false);
    });
  }

  test("one that can't be read counts from the first answer on, whatever was answered since", async () => {
    const d = await midBuild();
    const id = cutOff(KINDS["an audience"]!.args(d), true);
    const made = say(id, "happened").uses!.id;
    settleSaid(t.f, { ...loadPlay(t.f, P), status: "ready" });
    expect(clay(["workflows", "nodes", "update", d.wf, d.step, "--input", '{"description":"may name it"}']).exitCode).toBe(0);
    rewrite(({ sent, ...e }) => (e.callId === id ? { sent, ...e } : e));
    expect(() => say(id, "did-not-happen")).toThrow("has worked on it since, so that answer is final");
    expect(loadResources(t.f, loadClient(t.f, "acme")).some((r) => r.id === made)).toBe(true);
  });

  test("an audience used only inside an input the ledger leaves out counts as worked on, so its answer stays", async () => {
    const d = await midBuild();
    const id = cutOff(KINDS["an audience"]!.args(d), true);
    const made = say(id, "happened").uses!.id;
    settleSaid(t.f, { ...loadPlay(t.f, P), status: "ready" });
    expect(clay(["workflows", "nodes", "update", d.wf, d.step, "--input", JSON.stringify({ description: `reads ${made}` })]).exitCode).toBe(0);
    const line = readFileSync(ledgerPath(t.f, "acme"), "utf8").trim().split("\n").filter((l) => l.includes("nodes")).at(-1)!;
    expect(line).not.toContain(made);
    expect(() => say(id, "did-not-happen")).toThrow("has worked on it since, so that answer is final");
  });
});

describe("the unfinished workflow is gone from Clay", () => {
  for (const what of ["a step", "a trigger", "test rows"]) {
    test(`${what} recorded as happened: Build starts, and is told that nothing of it is left`, async () => {
      const d = await midBuild();
      const k = KINDS[what]!;
      const id = cutOff(k.args(d), true);
      say(id, "happened", "It was there, and I deleted the workflow");
      editTwin(t.f, (s) => void delete s.workflows[d.wf]);
      const runner = buildAgain([k.args(d)]);
      // A list that fails can't say that it is gone.
      injectFault(t.f.root, { command: "workflows list", kind: "error", exitCode: 5, code: "network_error", times: 1 });
      const held = await goOn(runner);
      expect([held.status, runner.runs]).toEqual(["blocked", 0]);
      expect(held.statusMessage).toContain("When Clay answers again: gw retry acme/p-01");
      clearFaults(t.f.root);
      const play = await goOn(runner);
      expect([play.stage, play.stage === "verify" ? "" : play.statusMessage]).toEqual(["verify", ""]);
      expect(runner.answers[0]!.json).toMatchObject({ alreadyDone: true, message: expect.stringContaining(`Workflow ${d.wf} is no longer in Clay`) });
    });
  }

  test("a step that was found and then removed isn't named as there: the way on is that it didn't happen", async () => {
    const d = await midBuild();
    const k = KINDS["a step"]!;
    const id = cutOff(k.args(d), true);
    say(id, "happened");
    const runner = buildAgain([k.args(d)]);
    const made = () => loadPlay(t.f, P).said?.[id]?.ids[0];
    runner.before = () => editTwin(t.f, (s) => void (s.workflows[d.wf]!.nodes = s.workflows[d.wf]!.nodes.filter((n) => n.id !== made())));
    await goOn(runner);
    expect(runner.answers[0]!.stderr).toContain(`(${made()}) is no longer in Clay`);
    expect(runner.answers[0]!.stderr).toContain(`gw client resolve-call acme ${id} did-not-happen`);
    say(id, "did-not-happen");
    expect(clay(k.args(d)).exitCode).toBe(0);
    expect(k.count(d)).toBe(1);
  });
});

test("the reviewer's case, to done: the workflow the person found is the one that is built, tested and published", async () => {
  await midBuild();
  const CREATE = ["workflows", "create", "--name", "Closed-won lookalikes"];
  const id = cutOff(CREATE, true);
  const [wf] = json(["workflows", "list"]).data.filter((x) => x.name === "Closed-won lookalikes").map((x) => x.id);
  say(id, "happened", `It is ${wf} in Clay`);
  expect(renderStagePrompt(t.f, { ...loadPlay(t.f, P), stage: "build" }, "build", [])).toContain(`Their note: "It is ${wf} in Clay"`);
  const runner = new ScriptedRunner("lookalikes");
  const play = await goOn(runner, undefined, 20);
  expect(play).toMatchObject({ status: "gate", stage: "gate_b" });
  expect(renderStagePrompt(t.f, { ...play, stage: "build" }, "build", [])).toContain(`it was carried out: use ${wf}`);
  decideShown(t.f, P, { gate: "B", decision: "approved", ackNoStandards: true, acceptUnverified: "The twin has no holdout data" });
  expect(await advance(t.f, P, { runner })).toMatchObject({ status: "done" });
  expect(json(["workflows", "list"]).data.filter((x) => x.name === "Closed-won lookalikes")).toHaveLength(1);
  expect(JSON.parse(readFileSync(join(playDir(t.f, P), "published.json"), "utf8"))).toMatchObject({ workflowId: wf });
  expect(sentTimes("workflows publish")).toBe(1);
});

describe("a test Build runs on one step", () => {
  const stepTest = (d: Draft) => ["workflows", "nodes", "test", d.wf, d.step, "--inputs", "{}"];

  test("the approval of a held one, recorded as happened, is given once", async () => {
    const d = await midBuild();
    injectFault(t.f.root, { command: "workflows nodes test", kind: "approval_required", times: 1 });
    const request = /aar_\w+/.exec(clay(stepTest(d)).stderr)![0];
    const id = cutOff(["approvals", "approve", request], true);
    say(id, "happened");
    const before = sentTimes("approvals approve");
    const runner = buildAgain([["approvals", "approve", request]]);
    await goOn(runner);
    // gw reads the request first, and Clay says that it is approved.
    expect(runner.answers[0]!.stderr).toContain(`approval request ${request} is already approved`);
    expect(sentTimes("approvals approve")).toBe(before);
  });

  test("recorded as happened: no other test goes out before gw has read its runs in Clay", async () => {
    const d = await midBuild();
    const id = cutOff(stepTest(d), true);
    say(id, "happened");
    const before = sentTimes("workflows nodes test");
    injectFault(t.f.root, { command: "workflows runs list", kind: "error", exitCode: 5, code: "network_error", times: 50 });
    const refused = clay(stepTest(d));
    expect(refused.exitCode).not.toBe(0);
    expect(refused.stderr).toContain("budget_unverifiable");
    expect(sentTimes("workflows nodes test")).toBe(before);
    clearFaults(t.f.root);
    // It reads them now, and holds the next test until Clay had time to list the first one's runs.
    expect(clay(stepTest(d)).stderr).toContain("Clay can take a while to list them; nothing new starts until then");
    expect(sentTimes("workflows nodes test")).toBe(before);
  });
});

test("a create whose name is only in its body is known again by the whole call", async () => {
  const d = await midBuild();
  const args = ["workflows", "create", "--input", '{"name":"made once"}'];
  const id = cutOff(args, false);
  const [wf] = [d.wf];
  say(id, "happened", `It is ${wf}`);
  expect(clay(args).json ?? clay(args).stderr).toBeDefined();
  const before = sentTimes("workflows create");
  clay(args);
  expect(sentTimes("workflows create")).toBe(before);
});
