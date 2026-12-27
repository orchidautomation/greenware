import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { advance } from "../src/core/engine.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { decideGate, type GateDecision, loadApproval } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { forReader } from "../src/cli/next-words.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { clientReadiness } from "../src/core/readiness.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { listStatus, planListErrors, playsWithoutLists, withoutListLines } from "../src/core/saved-lists.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { readSuppressionCsv, SAVED_LIST_DOES, saveSuppressionList } from "../src/core/suppression.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { approveShown, cutShort, decideShown, type TempFactory, tempFactory, wsFacts } from "./helpers.ts";

// A saved do-not-contact list is applied by every workflow that reaches people, or the gate says it isn't (ORCHID-803).

setDefaultTimeout(120_000);
const runner = new ScriptedRunner("saved-list");
const DNC = "do-not-contact";
const STEP = `[GREENWARE] suppress: ${DNC}`;
const ref: PlayRef = { client: "acme", id: "p" };
const IDEA = "lookalikes off last 45 days of closed-won";
const save = (f: Factory, name: string, text = "domain\nhttps://WWW.Northwind.example/about\n") => {
  const csv = join(f.root, `${name}.csv`);
  writeFileSync(csv, text);
  return saveSuppressionList(f, "acme", readSuppressionCsv(name, csv));
};
async function toGateA(f: Factory, of = ref, by = runner) {
  createPlay(f, "acme", IDEA, { id: of.id });
  await advance(f, of, { runner: by });
  acceptAllDefaults(f, of);
  return advance(f, of, { runner: by });
}

/** `listed`: planned with the list saved. `before`: planned when nobody had saved one. Both wait at Gate A. */
let listed: TempFactory;
let before: TempFactory;
const copies: string[] = [];
const copy = (of: TempFactory): Factory => {
  const root = mkdtempSync(join(tmpdir(), "gw-saved-lists-"));
  copies.push(root);
  cpSync(of.f.root, root, { recursive: true });
  return loadFactory(root);
};
beforeAll(async () => {
  listed = tempFactory();
  save(listed.f, DNC);
  expect(await toGateA(listed.f)).toMatchObject({ stage: "gate_a", status: "gate" });
  before = tempFactory();
  expect(await toGateA(before.f)).toMatchObject({ stage: "gate_a", status: "gate" });
}, 240_000);
let t: TempFactory | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
  for (const x of copies.splice(0)) rmSync(x, { recursive: true, force: true });
});
afterAll(() => {
  listed?.cleanup();
  before?.cleanup();
});
const said = (run: () => unknown): string => {
  try {
    run();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};
const lines = (f: Factory, gate: "A" | "B", of = ref) => gateReviewLines(f, loadPlay(f, of), gate).map((x) => x.text);
const waive = { waiveGold: "The twin has no holdout data" };
const approveB = (f: Factory, more: Partial<GateDecision> = {}) => decideShown(f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data", ackNoStandards: true, ...more });

/** What Plan is told of a plan with this graph, by a client with one saved list. */
function planned(rows: string[], opts: { audiences?: boolean; name?: string } = {}): string[] {
  t ??= tempFactory();
  save(t.f, opts.name ?? DNC);
  const id = `g${Math.random().toString(36).slice(2, 8)}`;
  const play = createPlay(t.f, "acme", IDEA, { id });
  const dir = playDir(t.f, play);
  mkdirSync(join(dir, ".greenware/context/client"), { recursive: true });
  writeFileSync(join(dir, ".greenware/context/client/workspace.json"), JSON.stringify(wsFacts({ audiencesAvailable: opts.audiences ?? true })));
  writeFileSync(join(dir, "plan.md"), `# Plan\n\n## Graph\n\n| Node | Type | Goes to | Who gets it |\n|---|---|---|---|\n${rows.join("\n")}\n\n## Gates\nx\n`);
  return planListErrors(t.f, play);
}
const LIST = [`| webhook | trigger | ${STEP} | — |`, `| ${STEP} | code | Cleared? | — |`];
const RULE = "| Cleared? | conditional | Send the intro, Stop | — |";
const STOP = "| Stop | code | — | — |";
const SEND = "| Send the intro | tool | — | the prospect, in to |";

test("Plan is refused when a step reaches somebody and a saved list has no step, with or without Audiences, and says what to add", () => {
  for (const audiences of [true, false]) {
    const errors = planned(["| webhook | trigger | Send the intro | — |", SEND], { audiences });
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain(`plan.md "## Graph" has no step for the saved opt-out list "${DNC}", and "Send the intro" reaches somebody or something outside Clay`);
    expect(errors[0]).toContain(`Add a code node named "${STEP}" and a rules conditional right after it`);
    expect(errors[0]).toContain("Only a person can decide that a list doesn't apply to this play, at Gate A");
    expect(planned([...LIST, RULE, SEND, STOP], { audiences })).toEqual([]);
  }
  // A record handed to a rep or a system counts, and so do the rows gw export hands over.
  for (const row of ["| Rep task: seed AE | rep task | — | a Clay user |", "| Push it | tool | — | a system: Salesforce, owner: whoever connected Salesforce |", "| [GREENWARE] result | code | — | — |"]) {
    expect(planned([`| webhook | trigger | ${row.split("|")[1]!.trim()} | — |`, row])[0]).toContain("has no step for the saved opt-out list");
  }
  // Nothing leaves Clay, by the plan's own words: its name decides nothing.
  expect(planned(["| webhook | trigger | Email finder | — |", "| Email finder | tool | — | nobody |"])).toEqual([]);
});

test("the list's step has to come before every step that reaches somebody, on every path, with a rule that acts on it", () => {
  const can = (rows: string[]) => planned(rows).join("\n");
  expect(can([`| webhook | trigger | ${STEP}, Send the intro | — |`, LIST[1]!, RULE, SEND, STOP])).toContain(`"Send the intro" can run without "${STEP}" before it`);
  expect(can([`| webhook | trigger | Send the intro | — |`, `| Send the intro | tool | ${STEP} | the prospect, in to |`, LIST[1]!, "| Cleared? | conditional | Stop | — |", STOP])).toContain("can run without");
  // A second trigger that goes round it.
  expect(can([...LIST, "| csv_upload | trigger | Send the intro | — |", RULE, SEND, STOP])).toContain("can run without");
  expect(can([LIST[0]!, `| ${STEP} | code | Send the intro | — |`, SEND])).toContain(`no rule acts on what "${STEP}" finds before "Send the intro"`);
});

test("a stage that leaves the list out is sent back by the engine and never gets to Gate A; the Plan prompt says so before", async () => {
  t = tempFactory();
  save(t.f, DNC);
  // The recorded lookalikes plan hands companies to a rep and knows of no list.
  const play = await toGateA(t.f, ref, new ScriptedRunner("lookalikes"));
  expect([play.stage, play.status]).toEqual(["plan", "manual"]);
  expect(play.statusMessage).toContain(`has no step for the saved opt-out list "${DNC}"`);
  const prompt = (f: Factory) => renderStagePrompt(f, loadPlay(f, ref), "plan", []);
  expect(prompt(t.f)).toContain(`People at this client saved \`${DNC}\` (domains). When any step of this play contacts somebody`);
  expect(prompt(before.f)).not.toContain("## Saved opt-out lists");
});

test("with Audiences, Build and Verify check the list, Gate B says it applies, and after Publish a listed company never gets to the rep", async () => {
  const f = copy(listed);
  const at = (stage: "gate_b") => expect(loadPlay(f, ref).stage).toBe(stage);
  expect(lines(f, "A")).toContain(`Opt-out lists this plan checks before every step that contacts somebody, hands a record over or writes outside Clay: ${DNC}. Gate B says what the built steps do`);
  approveShown(f, ref, waive);
  await advance(f, ref, { runner });
  at("gate_b");
  const snap = snapshotOf(f, ref)!;
  expect(Object.keys(snap.suppressionHashes ?? {})).toEqual([DNC]);
  expect(lines(f, "B")).toEqual(expect.arrayContaining([`Opt-out lists this workflow applies: ${DNC}, by $.domain of the trigger`, `Opt-out list ${DNC} in 3 test rows: 2 cleared, 1 on the list, 0 it couldn't check`]));
  approveB(f);
  expect((await advance(f, ref, { runner })).status).toBe("done");

  // The published workflow, on the companies of its audience.
  const twin = new ClayTwin(f.root);
  const clay = (...args: string[]) => {
    const r = twin.exec(args, f.root)!;
    expect(r.stderr).toBe("");
    return JSON.parse(r.stdout);
  };
  const rows = clay("workflows", "test-data", "list", snap.workflowId).data as { id: string; inputs: { domain: string } }[];
  const ran = clay("workflows", "test-data", "run", snap.workflowId, "--all").runs as { rowId: string; workflowRunId: string }[];
  const steps = Object.fromEntries(ran.map((r) => [rows.find((x) => x.id === r.rowId)!.inputs.domain, (clay("workflows", "runs", "steps", snap.workflowId, r.workflowRunId).data as { nodeName: string }[]).map((x) => x.nodeName)]));
  expect(Object.keys(steps)).toEqual(["northwind.example", "globex.example", "initech.example"]);
  expect(steps["northwind.example"]).toEqual([STEP, "Cleared by the opt-out list?", "[GREENWARE] stopped by the opt-out list"]);
  for (const domain of ["globex.example", "initech.example"]) expect(steps[domain]).toContain("Rep task: seed AE");

  // A list saved now changes nothing in the live play: it is named, with a command that works.
  expect(playsWithoutLists(f, "acme", DNC)).toEqual([]);
  save(f, "partners");
  const [late, ...more] = playsWithoutLists(f, "acme", "partners");
  expect(more).toEqual([]);
  expect(late).toMatchObject({ ref: "acme/p", lists: ["partners"], live: true, unsure: false });
  expect(late!.change).toContain('gw idea acme "change acme/p: apply the saved opt-out list partners"');
  expect(withoutListLines("partners", [late!]).join("\n")).toContain("acme/p  live or finished: people on the list can be contacted");
  expect(listStatus(f, "acme", [], true)).toMatchObject({ state: "pending", next: 'gw idea acme "change acme/p: apply the saved opt-out list partners"', detail: expect.stringContaining("not applied by finished play acme/p: partners") });
  expect(createPlay(f, "acme", "change acme/p: apply the saved opt-out list partners", { id: "p-2" }).stage).toBe("decompose");
});

test("Build is refused, with Audiences too, when the step holds something else than the saved list", async () => {
  const f = copy(listed);
  approveShown(f, ref, waive);
  const play = await advance(f, ref, { runner: { name: "scripted", async runStage(ctx) {
    if (ctx.stage === "build") {
      const py = join(ctx.dir, `.greenware/context/client/suppression/${DNC}.py`);
      writeFileSync(py, readFileSync(py, "utf8").replaceAll("northwind.example", "somebody-else.example"));
    }
    return runner.runStage(ctx);
  } } });
  expect([play.stage, play.status]).toEqual(["build", "manual"]);
  expect(play.statusMessage).toContain(`node "${STEP}" does not hold clients/acme/suppression/${DNC}.py verbatim`);
});

test("a list saved after Plan is asked about by name at Gate A: only a person's --without-list lets the plan through, and both gates show it", async () => {
  const f = copy(before);
  save(f, DNC);
  expect(playsWithoutLists(f, "acme", DNC)).toMatchObject([{ ref: "acme/p", live: false, lists: [DNC] }]);
  expect(playsWithoutLists(f, "acme", DNC)[0]!.change).toContain('gw reject acme/p --gate A --comment "apply the saved opt-out list do-not-contact"');
  const no = said(() => approveShown(f, ref, waive));
  expect(no).toContain(`this plan has no step for the saved opt-out list ${DNC}`);
  expect(no).toContain(`--without-list`);
  expect(loadPlay(f, ref).withoutLists).toBeUndefined();
  expect(said(() => approveShown(f, ref, { ...waive, withoutLists: ["dnc"] }))).toContain('--without-list names "dnc", and acme has no saved opt-out list by that name');
  // An agent is given a place for the person's answer, never the answer.
  const next = nextStep(f, loadPlay(f, ref));
  expect(next.command).toContain('--without-list "<list 1, only if the user says that it doesn\'t apply>"');
  const read = forReader(next);
  expect(read.command).toContain('--without-list "<list 1, only if it doesn\'t apply>"');
  expect(read.reason).toContain("in --without-list only if it doesn't apply, else reject so that the plan applies it");
  // Also when gw was stopped before it applied the approval.
  const { resumed } = await cutShort(f, ref, () => approveShown(f, ref, { ...waive, withoutLists: [DNC], by: "pat" }));
  expect(resumed).toMatchObject({ withoutLists: [DNC] });
  expect(loadApproval(f, ref, "A")).toMatchObject({ withoutLists: [DNC], by: "pat" });
  expect(loadPlay(f, ref).withoutLists).toMatchObject({ [DNC]: { by: "pat" } });
  expect(playsWithoutLists(f, "acme")).toEqual([]);
  await advance(f, ref, { runner });
  expect(loadPlay(f, ref).stage).toBe("gate_b");
  const line = `Opt-out list ${DNC}: not applied, as pat decided on ${loadPlay(f, ref).withoutLists![DNC]!.at.slice(0, 10)}. People on it can be contacted`;
  expect(lines(f, "A")).toContain(line);
  expect(lines(f, "B")).toContain(line);
  // Nobody decided about one saved since: Gate B names it, and its command works.
  save(f, "partners");
  expect(lines(f, "B")).toContain('This workflow doesn\'t apply the saved opt-out list partners: people on it can be contacted. To have it applied: gw reject acme/p --gate B --to plan --comment "apply the saved opt-out list partners"');
  decideGate(f, ref, { gate: "B", decision: "rejected", to: "plan", comment: "apply the saved opt-out list partners" });
  expect(loadPlay(f, ref)).toMatchObject({ stage: "plan", withoutLists: { [DNC]: { by: "pat" } } });
});

test("a planned list is left out only by sending the plan back: Plan is told who decided, and approving a plan that applies it ends the decision", async () => {
  const f = copy(listed);
  const no = said(() => approveShown(f, ref, { ...waive, withoutLists: [DNC] }));
  expect(no).toContain(`This plan applies ${DNC}, so approving it can't leave that list out, and nothing was approved`);
  const command = /gw reject acme\/p --gate A --without-list do-not-contact --comment "([^"]+)"/.exec(no)!;
  // The command it prints.
  decideGate(f, ref, { gate: "A", decision: "rejected", withoutLists: [DNC], comment: command[1], by: "pat" });
  expect(renderStagePrompt(f, loadPlay(f, ref), "plan", [])).toContain(`A person decided at Gate A that \`${DNC}\` (domains) doesn't apply to this play. Plan no step for it`);
  const play = await advance(f, ref, { runner });
  expect([play.stage, play.status]).toEqual(["gate_a", "gate"]);
  expect(readFileSync(join(playDir(f, ref), "plan.md"), "utf8")).not.toContain(STEP);
  expect(lines(f, "A").join("\n")).toContain(`Opt-out list ${DNC}: not applied, as pat decided on`);

  const back = copy(listed);
  savePlay(back, { ...loadPlay(back, ref), withoutLists: { [DNC]: { by: "pat", at: "2026-12-20T10:00:00.000Z" } } });
  expect(lines(back, "A")).toContain(`This plan applies ${DNC}, and pat had decided on 2026-12-20 that it doesn't apply. Approving takes that decision back`);
  approveShown(back, ref, waive);
  expect(loadPlay(back, ref).withoutLists).toBeUndefined();
});

test("a stage agent can't decide that a list doesn't apply: the play's record is signed", () => {
  const f = copy(listed);
  const file = join(playDir(f, ref), "state.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), withoutLists: { [DNC]: { by: "pat", at: "2026-12-20T10:00:00.000Z" } } }));
  expect(() => loadPlay(f, ref)).toThrow("state.json was modified outside the engine");
});

test("a play type that can't hold the step says so at its gates, in one line", () => {
  const f = copy(listed);
  const as = (deliverable: "segment" | "one_off_search" | "function" | "routine", gate: "A" | "B") => {
    savePlay(f, { ...loadPlay(f, ref), deliverable });
    return lines(f, gate).filter((x) => x.includes(DNC));
  };
  expect(as("segment", "A")).toEqual([`Saved opt-out lists aren't applied to a segment: whoever is on ${DNC} can be in it`]);
  expect(as("one_off_search", "A")).toEqual([`Saved opt-out lists aren't applied to a search: whoever is on ${DNC} can be in it`]);
  for (const type of ["function", "routine"] as const) expect(as(type, "A")).toEqual([expect.stringContaining(`(saved, and not applied here: ${DNC})`)]);
  expect(said(() => decideGate(f, ref, { gate: "A", decision: "approved", withoutLists: [DNC] }))).toContain("--without-list says which saved opt-out lists don't apply to a workflow");
});

test("what is said when a list is saved, and in gw client status, holds in every case", () => {
  expect(SAVED_LIST_DOES).not.toMatch(/\bnever reach/);
  for (const x of ["unless a person decides at Gate A", "A segment or search is never checked against it", "Plays already planned or live change only when you have them changed"]) expect(SAVED_LIST_DOES).toContain(x);
  t = tempFactory();
  const row = () => clientReadiness(t!.f, "acme").items.find((x) => x.key === "suppression")!;
  expect(row()).toMatchObject({ state: "done", detail: "none saved" });
  save(t.f, DNC);
  expect(row()).toMatchObject({ state: "done", detail: `saved: ${DNC}; a new workflow that reaches people needs a step for each, unless you decide at Gate A that one doesn't apply` });
  const f = copy(before);
  save(f, DNC);
  expect(clientReadiness(f, "acme").items.find((x) => x.key === "suppression")).toMatchObject({ state: "pending", detail: expect.stringContaining(`not applied by acme/p: ${DNC}`), next: 'gw reject acme/p --gate A --comment "apply the saved opt-out list do-not-contact"' });
});
