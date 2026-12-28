/**
 * What a to-do brings back, and whether the workflow holds it (ORCHID-770). A plan says it for each to-do. For an older
 * plan the person is asked, once, and no words are read for it. That a value is in the workflow is proven by its steps:
 * when it was recorded can only add a warning.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { problemRows } from "../src/cli/gate-view.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { signRecord } from "../src/core/integrity.ts";
import { nowLines } from "../src/tui/now.ts";
import { checkClient } from "../src/core/check.ts";
import { noteDraftValues, seenInDraft } from "../src/core/draft-values.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { blockLines, gateBlock } from "../src/core/gate-block.ts";
import { inFlightReplans } from "../src/core/gate-replan.ts";
import { reopenGate, reviewGate } from "../src/core/gates.ts";
import { listInbox } from "../src/core/inbox.ts";
import { nextStep } from "../src/core/next.ts";
import { gateBNeeds, owedLines, owedTodos } from "../src/core/owed.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { draftLacks, loadSetup, recordPersonTodoDone } from "../src/core/setup.ts";
import { bringsOf } from "../src/core/todo-values.ts";
import type { StageContext } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, decideShown, type TempFactory, tempFactory } from "./helpers.ts";
import { editTwin } from "./twin-post-publish.ts";
import { buildValues, json, olderPlan, runner, save, scripted, type Stage } from "./settings-play.ts";

setDefaultTimeout(90_000);
const ref: PlayRef = { client: "acme", id: "p" };
const REASON = "The twin has no closed-won history";
const owner = { key: "owner.fallback", what: "Give the Salesforce User Id that gets leads with no owner", neededBy: "launch" };
const channel = { key: "slack.channel", what: "Create the #ae-lookalikes Slack channel", neededBy: "launch" };
const REJECT = 'gw reject acme/p --gate B --to build --comment "use the values I supplied"';
const REOPEN = 'gw reopen acme/p --gate B --comment "use the values I supplied"';
const DONE = "gw todo done acme/p owner.fallback";
const ID = "005FAKE00001";
let t: TempFactory;
beforeEach(() => { t = tempFactory(); });
afterEach(() => t.cleanup());

const now = () => loadPlay(t.f, ref);
const dir = () => playDir(t.f, ref);
const shown = () => owedLines(t.f, now()).map((l) => l.text).join("\n");
const record = (key: string, opts: { value?: string; noValue?: boolean } = {}) => recordPersonTodoDone(t.f, ref, key, { by: "dana", ...opts });
const entry = (key = owner.key) => loadSetup(t.f, ref)!.external.find((x) => x.key === key)!;
const approveB = (ackTodos?: string[]) => decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: REASON, ackNoStandards: true, ackTodos });
const go = (build: Stage = buildValues(() => t.f), over: Record<string, Stage> = {}) => advance(t.f, ref, { runner: runner({ build, ...over }), maxSteps: 30 });
const rebuild = () => decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "build", comment: "use the values I supplied" });
/** Signs an engine record again with something changed, as an older gw could have left it. */
const resign = (name: "setup.json" | "snapshot.json", change: (x: Record<string, any>) => void) => {
  const { mac: _, ...rest } = json(dir(), name);
  change(rest);
  writeSignedRecord(t.f, join(dir(), name), name, rest);
};
/** Nothing on file says what the draft holds, as for a play an older gw built. */
const forget = () => rmSync(join(dir(), ".greenware", "draft-values.json"), { force: true });

/** A play whose plan an older gw wrote, at Gate B; `given` is recorded before Build. */
async function atGateB(external: object[], given: Record<string, string> = {}, build?: Stage) {
  createPlay(t.f, "acme", "lookalikes", { id: ref.id });
  await go();
  acceptAllDefaults(t.f, ref);
  await go();
  olderPlan(dir(), external);
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: REASON });
  for (const [key, value] of Object.entries(given)) record(key, { value });
  await go(build);
  expect(now()).toMatchObject({ stage: "gate_b", status: "gate" });
}

describe("closing a to-do", () => {
  const ASKED = ["Confirm the Salesforce User Id that gets leads with no owner", "Add the fallback owner's Salesforce User Id", "Connect Slack in Clay, then tell us the channel name", "Give the Slack channel ID (not the token)", "Create the channel", "Load the champion list"];

  test("an older plan's to-do is asked about once, with its words, whatever they are; a declared one never is", async () => {
    expect(ASKED.map((what) => bringsOf({ what }))).toEqual(ASKED.map(() => "unsaid"));
    expect([bringsOf({ what: "Connect Slack in Clay" }), bringsOf({ what: "Give the owner id", brings: "nothing" }), bringsOf({ what: "Add the API key", brings: "secret" })]).toEqual(["nothing", "nothing", "secret"]);
    createPlay(t.f, "acme", "lookalikes", { id: ref.id });
    await go();
    acceptAllDefaults(t.f, ref);
    await go();
    olderPlan(dir(), [...ASKED.map((what, i) => ({ key: `todo.n${i}`, what, neededBy: "launch" })), { key: "todo.key", what: "Add the form tool's API key as a connection in Clay", neededBy: "launch", brings: "secret" }, { ...channel, brings: "nothing" }]);
    decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: REASON });
    ASKED.forEach((what, i) => {
      const again = `gw todo done acme/p todo.n${i}`;
      expect(() => record(`todo.n${i}`)).toThrow(`todo.n${i}: is there a value to give? It asks: "${what}". Nothing was recorded. With the value: ${again} --value '<your answer>'. If there is none, because you did it in Clay yourself: ${again} --no-value. A password, key or token goes into a connection in Clay, never to gw or into chat`);
      expect(entry(`todo.n${i}`).status).toBe("pending");
      record(`todo.n${i}`, i % 2 ? { noValue: true } : { value: `C00${i}ABC` });
    });
    expect(ASKED.map((_, i) => [entry(`todo.n${i}`).value, entry(`todo.n${i}`).noValue])).toEqual(ASKED.map((_, i) => (i % 2 ? [null, true] : [`C00${i}ABC`, undefined])));
    // The bare command again is the same answer, not the question again.
    for (const i of [0, 1]) record(`todo.n${i}`);
    expect([entry("todo.n0"), entry("todo.n1")]).toMatchObject([{ value: "C000ABC" }, { value: null, noValue: true }]);
    // A secret: no --value is offered or taken, and the refusal doesn't repeat it.
    const line = owedTodos(t.f, ref).find((x) => x.key === "todo.key")!;
    expect([line.command, line.brings]).toEqual(["gw todo done acme/p todo.key", "secret"]);
    expect(() => record("todo.key", { value: "hunter-two" })).toThrow("todo.key asks for a secret, and gw keeps none: a password, key or token goes into a connection in Clay, never to gw or into chat. Nothing was recorded. Once it is in Clay: gw todo done acme/p todo.key");
    record("todo.key");
    record(channel.key);
    expect([entry("todo.key"), entry(channel.key)]).toMatchObject([{ status: "done", value: null }, { status: "done", value: null }]);
    expect(owedTodos(t.f, ref)).toEqual([]);
    // A flag typed where the value belongs is no value, and neither are both at once.
    for (const value of ["--no-value", "--json", " --no-value"]) expect(() => record("todo.n1", { value })).toThrow("--value has no value");
    expect(() => record("todo.n1", { value: "C1", noValue: true })).toThrow("opposite things");
    expect(entry("todo.n1")).toMatchObject({ value: null, noValue: true });
  });

  test("the list says that the plan doesn't say it, and one an older gw closed without asking is named and stops nothing", async () => {
    await atGateB([owner]);
    expect(shown()).toContain("The plan doesn't say whether it brings a value back: if it does, add --value '<your answer>'; if not, add --no-value; a password, key or token goes into a connection in Clay");
    expect(shown()).toContain(`    once it's done: ${DONE}`);
    record(owner.key, { noValue: true });
    expect(shown()).toBe("");
    resign("setup.json", (x) => x.external.forEach((e: { noValue?: true }) => delete e.noValue));
    expect(shown()).toBe([
      `owner.fallback was recorded done without a value, and nobody was asked whether there is one: ${owner.what}`,
      `    if there is one: ${DONE} --value '<your answer>'`,
      `    if there is none to give: ${DONE} --no-value`,
    ].join("\n"));
    approveB();
    expect((await go()).status).toBe("done");
  });
});

describe("whether the draft holds a value", () => {
  test("read from its steps: an id or an address anywhere in them, any other text only as a whole value, a plain word never", () => {
    createPlay(t.f, "acme", "lookalikes", { id: ref.id });
    const seen = (value: string, node: object, more: unknown[] = []) => {
      const g = { key: "k", value };
      const at = `s${Math.random()}`;
      noteDraftValues(t.f, ref, at, { nodes: [{ id: "n1", name: "Post", nodeType: "code", ...node }] }, [g], more);
      return seenInDraft(t.f, ref, at, g);
    };
    const code = (s: string) => ({ code: `def handler(context):\n    ${s}` });
    expect([
      seen("C0123ABC", code('to = "C0123ABC"')), seen("sam@acme.example", { prompt: "Write to sam@acme.example." }), seen("#ae-reviews", { tools: [{ inputMappingConfig: { channel: { type: "static", value: "#ae-reviews" } } }] }),
      seen("Dana O'Neil", code("who = 'Dana O\\'Neil'")), seen("005AAA111, 005BBB222", code('ids = ["005AAA111", "005BBB222"]')), seen("7 am CET", {}, [{ schedule: "7 am CET" }]),
    ]).toEqual([true, true, true, true, true, true]);
    expect([
      seen("C0123ABC", code('to = "C0123ABCD"')), seen("C0123ABC", code('# send to C0123ABC\n    to = ""')), seen("C0123ABC", { name: "Post to C0123ABC", description: "C0123ABC" }),
      seen("Sales", code('team = "Sales"')), seen("yes", code('ok = "yes"')), seen("12", code("n = 12")), seen("ops channel", code('why = "the ops channel is empty"')), seen("005AAA111, 005BBB222", code('ids = ["005AAA111"]')),
    ]).toEqual([false, false, false, false, false, false, false, false]);
  });

  test("a value given after the draft was built: refused at Gate B, said by every view, and settled by the Build that puts it in", async () => {
    await atGateB([owner]);
    record(owner.key, { value: ID });
    expect(shown()).toContain("The draft doesn't hold owner.fallback: it was recorded on ");
    expect(nextStep(t.f, now())).toMatchObject({ action: "reject_gate", command: REJECT });
    expect(inFlightReplans(t.f, [now()])).toMatchObject([{ where: "at Gate B", summary: "can't be approved yet", command: REJECT, todo: true }]);
    expect(listInbox(t.f)).toMatchObject([{ title: "Gate B: needs one more build first" }]);
    expect(() => approveB()).toThrow("owner.fallback was supplied after this draft was built, so the draft doesn't hold it");
    rebuild();
    await go();
    expect([now().stage, shown(), gateBNeeds(t.f, now()), inFlightReplans(t.f, [now()])]).toEqual(["gate_b", "", null, []]);
    // The same value again is the record there already is.
    const { doneAt } = entry();
    expect(record(owner.key, { value: ID })).toMatchObject({ at: doneAt, previous: ID });
    expect([entry().doneAt, shown()]).toEqual([doneAt, ""]);
    approveB();
    expect((await go()).status).toBe("done");
    expect(shown()).toBe("");
  });

  test("YOUR ANSWER says that approving is refused, and names the commands that work before any flag", async () => {
    await atGateB([owner]);
    const block = () => gateBlock(t.f, now(), "B");
    const answer = () => block().sections.find((s) => s.id === "answer")!.lines;
    const before = answer().map((l) => l.text);
    expect(before[0]).toBe("Gate B needs these 3 from you:");
    record(owner.key, { value: ID });
    const now3 = answer();
    expect(now3.slice(0, 4)).toEqual([
      { severity: "bad", say: true, text: "Gate B can't be approved yet, whatever flags you add: owner.fallback was supplied after this draft was built, so the draft doesn't hold it" },
      { severity: "info", say: true, indent: 1, text: `Have Build put it in, and Verify test that draft: ${REJECT}` },
      { severity: "info", say: true, indent: 1, text: `Or, if the workflow doesn't need owner.fallback, because you did it in Clay yourself: ${DONE} --no-value` },
      { severity: "info", text: "Once that is settled, approving this draft would need these 2 from you too. A new draft is tested first, and may need others:" },
    ]);
    // Every flag the block names stands under that sentence.
    expect(now3.slice(4).map((l) => l.text)).toEqual(before.slice(1, 3));
    expect(now3.slice(0, 4).filter((l) => /--(?:ack|accept)/.test(l.text))).toEqual([]);
    // Beside the prompt it comes before everything else.
    expect(problemRows(block(), 80)[0]).toBe("! can't be approved yet: needs one more build first");
    expect(blockLines(block()).map((l) => l.text).join("\n")).toContain("can't be approved yet, whatever flags you add");
    // The refusal is real, with every flag given, and so are both ways on.
    expect(() => approveB([owner.key])).toThrow("the draft doesn't hold it");
    record(owner.key, { noValue: true });
    expect(answer()[0]!.text).toBe("Gate B needs these 2 from you:");
    expect(problemRows(block(), 80).join("\n")).not.toContain("can't be approved yet");
    approveB();
    expect(now().stage).toBe("publish");
  });

  test("a Build that changed nothing leaves the warning, though the draft was recorded again since", async () => {
    await atGateB([owner]);
    record(owner.key, { value: ID });
    rebuild();
    await go((ctx: StageContext) => (save(ctx.dir, "build.json", { ...json(ctx.dir, "build.json"), retestOnly: "Only new runs are needed" }), { ok: true }));
    expect(now()).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(Date.parse(json(dir(), "snapshot.json").takenAt)).toBeGreaterThan(Date.parse(entry().doneAt!));
    expect(shown()).toContain(`gw can't see owner.fallback in the draft: no step holds "${ID}" as you gave it`);
    expect(() => approveB()).toThrow(`gw can't see owner.fallback in the draft: no step holds "${ID}" as you gave it. Run ${REJECT}: Build puts them in`);
    expect(nextStep(t.f, now())).toMatchObject({ command: REJECT });
  });

  test("one Build wrote in another form is the person's to settle, and it stays on record for a later Build", async () => {
    await atGateB([owner], { [owner.key]: ID }, buildValues(() => t.f, (v) => `user/${v.toLowerCase()}`));
    expect(() => approveB()).toThrow(`If a step holds owner.fallback in another form, or the workflow doesn't need it: ${DONE} --no-value, then approve again`);
    expect(record(owner.key, { noValue: true })).toMatchObject({ value: ID, noValue: true });
    expect(entry()).toMatchObject({ status: "done", value: ID, noValue: true });
    expect(shown()).toBe("");
    approveB();
    expect((await go()).status).toBe("done");
  });

  test("a draft an older gw built is read in Clay when it is approved, and again at Publish: no date stands in for that", async () => {
    await atGateB([owner], { [owner.key]: ID }, scripted.runStage.bind(scripted));
    forget();
    // Recorded before the draft was built, so nothing is wrong by its date.
    expect(draftLacks(t.f, now())).toEqual([]);
    expect(() => approveB()).toThrow("gw can't see owner.fallback in the draft");
    expect(shown()).toContain("gw can't see owner.fallback in the draft");
    // Approved by a gw that didn't look.
    record(owner.key, { noValue: true });
    approveB();
    resign("setup.json", (x) => x.external.forEach((e: { noValue?: true }) => delete e.noValue));
    forget();
    const play = await go();
    expect(play).toMatchObject({ stage: "publish", status: "blocked" });
    expect(play.statusMessage).toContain(`gw can't see owner.fallback in the draft: no step holds "${ID}" as you gave it. Run ${REOPEN}`);
    expect(existsSync(join(dir(), "published.json"))).toBe(false);
    expect(nextStep(t.f, play)).toMatchObject({ action: "reopen", command: REOPEN });
    expect(nextStep(t.f, play).alternatives!.map((a) => a.command)).toEqual([`${DONE} --no-value`]);
    reopenGate(t.f, ref, { gate: "B", comment: "use the values I supplied" });
    await go();
    forget();
    approveB();
    expect((await go()).status).toBe("done");
  });

  test("given after Gate B: Publish names the same way on every time, and settling it publishes", async () => {
    await atGateB([owner]);
    approveB([owner.key]);
    record(owner.key, { value: ID });
    expect(inFlightReplans(t.f, [now()])).toMatchObject([{ todo: true, command: REOPEN }]);
    for (const _ of [1, 2]) {
      const play = await go();
      expect(play).toMatchObject({ stage: "publish", status: "blocked" });
      expect(nextStep(t.f, play)).toMatchObject({ action: "reopen", command: REOPEN });
      resetForRetry(t.f, ref);
    }
    await go();
    record(owner.key, { noValue: true });
    expect(nextStep(t.f, now()).command).toBe("gw retry acme/p");
    resetForRetry(t.f, ref);
    expect((await go()).status).toBe("done");
  });

  test("the workflow was deleted in Clay before Publish looked for the value: it says that, and Build makes it again", async () => {
    await atGateB([owner], { [owner.key]: ID });
    approveB();
    forget();
    const wf = json(dir(), "snapshot.json").workflowId as string;
    editTwin(t.f, (s) => void delete s.workflows[wf]);
    const play = await go();
    expect(play).toMatchObject({ stage: "publish", status: "blocked" });
    expect(play.statusMessage).toContain(`${wf} was deleted in Clay, so there is nothing to publish`);
    const next = nextStep(t.f, play);
    expect(next).toMatchObject({ action: "reopen", command: expect.stringContaining("The workflow was deleted in Clay: build it again") });
    reopenGate(t.f, ref, { gate: "B", comment: "The workflow was deleted in Clay: build it again" });
    expect(await go()).toMatchObject({ stage: "gate_b", status: "gate" });
    expect(json(dir(), "snapshot.json").workflowId).not.toBe(wf);
  });

  test("a version live that nobody approved comes before a value the draft lacks", async () => {
    await atGateB([owner]);
    approveB([owner.key]);
    // Somebody publishes the draft themselves, before Publish has switched on what the tests held off.
    expect(new ClayTwin(t.f.root).exec(["workflows", "publish", json(dir(), "snapshot.json").workflowId], t.f.root)!.exitCode).toBe(0);
    const play = await go();
    expect(nextStep(t.f, play)).toMatchObject({ action: "pause", command: "gw pause acme/p" });
    record(owner.key, { value: ID });
    expect(nextStep(t.f, now())).toMatchObject({ action: "pause", command: "gw pause acme/p" });
  });

  test("a snapshot.json of another version breaks no view, and nothing is approved or published on it", async () => {
    await atGateB([owner], { [owner.key]: ID });
    const wrong = () => resign("snapshot.json", (x) => (x.snapshotId = "snap_other"));
    const views = () => [shown(), nextStep(t.f, now()), inFlightReplans(t.f, [now()]), gateBNeeds(t.f, now())];
    const right = readFileSync(join(dir(), "snapshot.json"), "utf8");
    wrong();
    expect(views).not.toThrow();
    expect(() => approveB()).toThrow("snap_other");
    writeFileSync(join(dir(), "snapshot.json"), right);
    record(owner.key, { noValue: true });
    approveB();
    wrong();
    expect(views).not.toThrow();
    const play = await go();
    expect([play.stage, play.status, existsSync(join(dir(), "published.json"))]).toEqual(["publish", "blocked", false]);
  });

  test("a snapshot.json with a field of another type: every view says it can't be read, Verify isn't offered it again, and Build settles it", async () => {
    await atGateB([owner], { [owner.key]: ID });
    const { mac: _, ...snap } = json(dir(), "snapshot.json");
    save(dir(), "snapshot.json", signRecord(t.f.root, { ...snap, takenAt: 5 }));
    const back = 'gw reject acme/p --gate B --to build --comment "build it again and record the draft"';
    const unread = "snapshot.json isn't as this factory signed it, so it can't be read";
    expect(nextStep(t.f, now())).toMatchObject({ action: "reject_gate", command: back, needsHuman: true, reason: expect.stringContaining(unread) });
    expect(inFlightReplans(t.f, [now()])).toMatchObject([{ command: back, checks: [expect.stringContaining(unread)], todo: true }]);
    expect(listInbox(t.f)).toMatchObject([{ title: "Gate B: needs Build to record the draft again", next: back }]);
    expect(nowLines(t.f, now()).map((l) => l.text).join("\n")).toContain(unread);
    expect(shown()).toContain("can't tell whether the draft holds owner.fallback");
    expect(() => approveB()).toThrow(back);
    // Verify would only read the same file again, and a retry there too.
    expect(() => decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "verify", comment: "test it again" })).toThrow(back);
    expect(now()).toMatchObject({ stage: "gate_b", status: "gate" });
    decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "build", comment: "build it again and record the draft" });
    await go();
    approveB();
    expect((await go()).status).toBe("done");
  });

  test("a value an older gw's draft was built with, and nobody looked yet: said up front, and approving looks", async () => {
    await atGateB([owner], { [owner.key]: ID });
    expect([shown(), inFlightReplans(t.f, [now()])]).toEqual(["", []]);
    forget();
    expect(shown()).toStartWith("Not checked yet: whether the draft holds owner.fallback, which you gave. Greenware looks in Clay when you approve");
    expect(inFlightReplans(t.f, [now()])).toMatchObject([{ where: "at Gate B", summary: "not checked yet", command: "gw show acme/p", todo: true }]);
    expect(listInbox(t.f)).toMatchObject([{ title: "Gate B: review and decide; not checked yet: whether the draft holds owner.fallback" }]);
    approveB();
    await go();
    expect([now().status, shown(), inFlightReplans(t.f, [now()]), listInbox(t.f)]).toEqual(["done", "", [], []]);
    // Live, the same until gw check has looked.
    forget();
    expect(shown()).toStartWith("Not checked yet: whether the live workflow holds owner.fallback, which you gave. To have Greenware look in Clay: gw check acme");
    expect(inFlightReplans(t.f, [now()])).toMatchObject([{ where: "published", summary: "not checked yet", command: "gw check acme", todo: true }]);
    expect(listInbox(t.f)).toMatchObject([{ kind: "waiting", next: "gw check acme", title: expect.stringContaining("not checked yet") }]);
    // Without a snapshot.json it can read, gw can't look, and never says that all is well.
    const right = readFileSync(join(dir(), "snapshot.json"), "utf8");
    writeFileSync(join(dir(), "snapshot.json"), right.slice(0, 40));
    expect(shown()).toContain("can't tell whether the live workflow holds owner.fallback, which you gave: its snapshot.json isn't as this factory signed it");
    expect(inFlightReplans(t.f, [now()])).toMatchObject([{ summary: "can't tell whether it holds a value you gave", todo: true }]);
    expect(listInbox(t.f)).toContainEqual(expect.objectContaining({ kind: "waiting", next: "gw show acme/p", title: expect.stringContaining("can't tell whether the live workflow holds owner.fallback") }));
    writeFileSync(join(dir(), "snapshot.json"), right);
    await checkClient(t.f, "acme");
    expect([shown(), inFlightReplans(t.f, [now()])]).toEqual(["", []]);
  });

  // The popup and the board name the review on screen, as --expect does.
  for (const named of [true, false]) test(`one yes is enough when the look the review announced finds every value${named ? "" : ", without --expect too"}`, async () => {
    await atGateB([owner], { [owner.key]: ID });
    forget();
    const env = { ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", USER: "dana" } as Record<string, string | undefined>;
    for (const k of ["GW_STAGE", "GW_PLAY", "GW_STAGE_PROOF"]) delete env[k];
    const cli = (args: string[]) => {
      const r = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), ...args], { env });
      return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
    };
    const { out } = cli(["show", "acme/p"]);
    expect(out).toContain("Not checked yet: whether the draft holds owner.fallback");
    const command = /gw (approve acme\/p --gate B .*--expect [0-9a-f]{64})/.exec(out)![1]!;
    const args = [...(named ? command : command.replace(/ --expect \w+/, "")).matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!);
    expect(cli([...args, "--no-run"])).toMatchObject({ code: 0 });
    expect([now().stage, shown()]).toEqual(["publish", ""]);
  });

  test("a look that finds a value missing, or anything else changed beside it, still approves nothing", async () => {
    const yes = (expectedArtifactHash?: string) => decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: REASON, ackNoStandards: true, expectedArtifactHash });
    await atGateB([owner, channel], { [owner.key]: ID, [channel.key]: "C00MISSING1" }, buildValues(() => t.f, (v) => (v === ID ? v : "left out")));
    forget();
    const { hash } = reviewGate(t.f, ref, "B");
    expect(() => yes(hash)).toThrow("gw can't see slack.channel in the draft");
    // Settled since, but the review they read said neither thing.
    record(channel.key, { noValue: true });
    expect(() => yes(hash)).toThrow("Gate B: nothing was approved, because it changed since the review last shown");
    // Another file changed with it.
    forget();
    reviewGate(t.f, ref, "B");
    appendFileSync(join(dir(), "verification.md"), "\nOne more line.\n");
    expect(() => yes()).toThrow("Changed: verification.md");
    // A review that said the draft lacks it announced no look: what Clay shows instead is shown first.
    resign("setup.json", (x) => x.external.forEach((e: { key: string; doneAt?: string }) => e.key === owner.key && (e.doneAt = new Date(Date.now() + 60_000).toISOString())));
    forget();
    expect(shown()).toContain("The draft doesn't hold owner.fallback");
    reviewGate(t.f, ref, "B");
    expect(() => yes()).toThrow("nothing was approved, because it changed since the review last shown");
    expect(now()).toMatchObject({ stage: "gate_b", status: "gate" });
  });

  test("one to-do open and another value late: the next step isn't an approval that would be refused", async () => {
    await atGateB([owner, channel]);
    expect(gateBNeeds(t.f, now())).toMatchObject({ short: "owner.fallback is still open", value: false });
    record(owner.key, { value: ID });
    expect(nextStep(t.f, now())).toMatchObject({ action: "reject_gate", command: REJECT });
    expect(nextStep(t.f, now()).reason).toContain("slack.channel is still open too");
    expect(gateBNeeds(t.f, now())!.short).toBe("needs one more build first");
    expect(inFlightReplans(t.f, [now()])).toMatchObject([{ command: REJECT }]);
  });
});

test("live without a value: gw show and gw recheck say so until it is there, or the person settles it", async () => {
  await atGateB([owner]);
  approveB([owner.key]);
  await go();
  expect(now()).toMatchObject({ status: "done", statusMessage: "still needs you: owner.fallback" });
  const env = { ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", USER: "dana" } as Record<string, string | undefined>;
  for (const k of ["GW_STAGE", "GW_PLAY", "GW_STAGE_PROOF"]) delete env[k];
  const cli = (...args: string[]) => Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), ...args], { env });
  expect(cli("todo", "done", "acme/p", owner.key, "--value", "--no-value").exitCode).not.toBe(0);
  expect(entry().status).toBe("pending");
  const said = cli("todo", "done", "acme/p", owner.key, "--value", ID).stdout.toString();
  expect(said).toContain("the workflow is already live without it");
  const NEW = 'gw idea acme "change acme/p: use the value recorded for owner.fallback"';
  expect(shown()).toContain("the live workflow doesn't have the value: it was recorded on ");
  expect(shown()).toContain(NEW);
  expect(inFlightReplans(t.f, [now()])).toMatchObject([{ where: "published", summary: "live without a value you gave", command: NEW, todo: true }]);
  expect(cli("recheck").stdout.toString()).toStartWith("1 published play doesn't show a value you gave:\n");
  // Without snapshot.json nobody can tell any more, and all three screens say that.
  const kept = readFileSync(join(dir(), "snapshot.json"), "utf8");
  rmSync(join(dir(), "snapshot.json"));
  expect(shown()).toContain("can't tell whether the live workflow holds owner.fallback, which you gave: its snapshot.json is missing. A person puts acme/p's own snapshot.json back");
  expect(inFlightReplans(t.f, [now()])).toMatchObject([{ where: "published", summary: "can't tell whether it holds a value you gave", command: "gw show acme/p", todo: true }]);
  expect(cli("recheck").stdout.toString().replace(/\s+/g, " ")).toContain("its snapshot.json is missing");
  expect(listInbox(t.f)).toContainEqual(expect.objectContaining({ kind: "waiting", next: "gw show acme/p", title: expect.stringContaining("its snapshot.json is missing") }));
  writeFileSync(join(dir(), "snapshot.json"), kept);
  // As a gw that didn't ask left it: recorded between the build and the publish, by the dates.
  const { takenAt } = json(dir(), "snapshot.json");
  resign("setup.json", (x) => x.external.forEach((e: { doneAt: string }) => (e.doneAt = takenAt)));
  expect(inFlightReplans(t.f, [now()])).toHaveLength(1);
  // Recorded before the build: only a read of the live workflow tells, and gw check makes it.
  resign("setup.json", (x) => x.external.forEach((e: { doneAt: string }) => (e.doneAt = "2020-01-01T00:00:00.000Z")));
  expect(inFlightReplans(t.f, [now()])).toMatchObject([{ summary: "not checked yet", command: "gw check acme" }]);
  await checkClient(t.f, "acme");
  expect(shown()).toContain(`gw can't see owner.fallback in the live workflow: no step holds "${ID}" as you gave it`);
  expect(inFlightReplans(t.f, [now()])).toHaveLength(1);
  record(owner.key, { noValue: true });
  expect([shown(), inFlightReplans(t.f, [now()]), entry().value]).toEqual(["", [], ID]);
  expect(readFileSync(join(dir(), "ops.md"), "utf8")).not.toContain("Still to do");
});

test("recorded while only Build's checks are left to run: gw todo done says what happens to the value, not that Build reads it", async () => {
  await atGateB([owner]);
  savePlay(t.f, { ...now(), stage: "build", status: "blocked" });
  const env = { ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", USER: "dana" } as Record<string, string | undefined>;
  for (const k of ["GW_STAGE", "GW_PLAY", "GW_STAGE_PROOF"]) delete env[k];
  const done = () => Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), "todo", "done", "acme/p", owner.key, "--value", ID], { env }).stdout.toString();
  expect(done()).toContain("Build reads it from there");
  writeFileSync(join(dir(), ".clay-recheck.json"), "{}");
  const said = done();
  expect(said).toContain("only its checks run next: Gate B then says whether the draft holds it, and has Build put it in if it doesn't");
  expect(said).not.toContain("Build reads it from there");
});
