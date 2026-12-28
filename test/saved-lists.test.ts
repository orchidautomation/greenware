import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { appendFileSync, chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { clientDir, type Factory, loadFactory } from "../src/core/factory.ts";
import { decideGate, type GateDecision, loadApproval, reopenGate, reviewGate } from "../src/core/gates.ts";
import { idleLists } from "../src/core/held-lists.ts";
import { nextStep } from "../src/core/next.ts";
import { forReader } from "../src/cli/next-words.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { clientReadiness } from "../src/core/readiness.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { blockLines, gateBlock, gateWarnings, marked } from "../src/core/gate-block.ts";
import { listStatus, planListErrors, planLists, playsWithoutLists, withoutListLines } from "../src/core/saved-lists.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { listProblem, readSuppressionCsv, SAVED_LIST_DOES, saveSuppressionList } from "../src/core/suppression.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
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
const lines = (f: Factory, gate: "A" | "B", of = ref) => gateReviewLines(f, loadPlay(f, of), gate).map((x) => x.text.trim());
const waive = { waiveGold: "The twin has no holdout data" };
const approveB = (f: Factory, more: Partial<GateDecision> = {}) => decideShown(f, ref, { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data", ackNoStandards: true, ...more });

let last: PlayRef;
/** What Plan is told of a plan with this graph, by a client with one saved list. */
function planned(rows: string[], opts: { audiences?: boolean; name?: string; list?: string; below?: string; steps?: string } = {}): string[] {
  t ??= tempFactory();
  save(t.f, opts.name ?? DNC, opts.list);
  const id = `g${Math.random().toString(36).slice(2, 8)}`;
  const play = createPlay(t.f, "acme", IDEA, { id });
  const dir = playDir(t.f, play);
  mkdirSync(join(dir, ".greenware/context/client"), { recursive: true });
  writeFileSync(join(dir, ".greenware/context/client/workspace.json"), JSON.stringify(wsFacts({ audiencesAvailable: opts.audiences ?? true })));
  writeFileSync(join(dir, "plan.md"), `# Plan\n\n## Graph\n\n| Node | Type | Goes to | Who gets it |\n|---|---|---|---|\n${rows.join("\n")}\n${opts.below ? `\n${opts.below}\n` : ""}\n## Primitives\n\n${opts.steps ?? "1. Conditional: Cleared?; inputs: `$.clear`"}\n\n## Gates\nx\n`);
  last = play;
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

const three = "domain\nglobex.example\ninitech.example\nhooli.example\n";
const emails = "email\nada@northwind.example\n";

test("a person's --without-list is about the list as it is then: saved again, it is asked about at Gate A, shown at Gate B, and its save names the play", async () => {
  const f = copy(before);
  save(f, DNC);
  const read = reviewGate(f, ref, "A").hash;
  save(f, DNC, three);
  const no = said(() => approveShown(f, ref, { ...waive, withoutLists: [DNC], expectedArtifactHash: read }));
  expect(no).toContain(`The client's saved opt-out lists changed: ${DNC} was saved again.`);
  expect(loadPlay(f, ref)).toMatchObject({ stage: "gate_a" });
  expect(loadPlay(f, ref).withoutLists).toBeUndefined();
  approveShown(f, ref, { ...waive, withoutLists: [DNC], by: "pat" });
  expect(playsWithoutLists(f, "acme", DNC)).toEqual([]);
  await advance(f, ref, { runner });
  expect(loadPlay(f, ref).stage).toBe("gate_b");

  save(f, DNC);
  expect(lines(f, "B").join("\n")).toContain("and the list has changed since, so that decision doesn't cover it. People on it can be contacted");
  expect(lines(f, "B").join("\n")).not.toContain(`${DNC}: not applied, as pat decided`);
  expect(playsWithoutLists(f, "acme", DNC)).toMatchObject([{ ref: "acme/p", lists: [DNC] }]);
  // Also after a new plan: the planner still plans no step, and the person is asked again.
  decideGate(f, ref, { gate: "B", decision: "rejected", to: "plan", comment: "use a smaller segment" });
  expect(await advance(f, ref, { runner })).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(said(() => approveShown(f, ref, waive))).toContain(`pat decided on ${loadPlay(f, ref).withoutLists![DNC]!.at.slice(0, 10)} that the opt-out list ${DNC} doesn't apply to this play, and the list has changed since`);
  approveShown(f, ref, { ...waive, withoutLists: [DNC], by: "sam" });
  expect(loadPlay(f, ref).withoutLists).toMatchObject({ [DNC]: { by: "sam" } });
});

test("a list saved after Gate B was read is shown before the yes counts, and one saved after the yes stops Publish before anything is live", async () => {
  const f = copy(before);
  approveShown(f, ref, waive);
  await advance(f, ref, { runner });
  const read = reviewGate(f, ref, "B").hash;
  save(f, DNC);
  expect(said(() => approveB(f, { expectedArtifactHash: read }))).toContain(`The client's saved opt-out lists changed: ${DNC} is new.`);
  expect(loadPlay(f, ref).stage).toBe("gate_b");
  approveB(f, { expectedArtifactHash: reviewGate(f, ref, "B").hash });
  expect(loadPlay(f, ref).stage).toBe("publish");

  save(f, "partners", three);
  const live = () => {
    const r = new ClayTwin(f.root).exec(["workflows", "snapshots", "list", snapshotOf(f, ref)!.workflowId], f.root)!;
    return r.stdout;
  };
  const drafts = live();
  const play = await advance(f, ref, { runner });
  expect([play.stage, play.status]).toEqual(["gate_b", "gate"]);
  expect(play.statusMessage).toContain("since you approved, partners is new");
  expect(live()).toBe(drafts);
  expect(lines(f, "B").join("\n")).toContain("partners: people on them can be contacted");
  // Shown now, so a yes covers both.
  approveB(f, { expectedArtifactHash: reviewGate(f, ref, "B").hash });
  expect((await advance(f, ref, { runner })).status).toBe("done");
});

test("a step that may send needs the list too, whatever the plan says of it, and Gate A never says then that nothing leaves Clay", () => {
  for (const [name, type] of [["Send the intro", "agent"], ["Notify the buyer", "tool"], ["Send by the shared function", "subworkflow"]] as const) {
    const errors = planned([`| webhook | trigger | ${name} | — |`, `| ${name} | ${type} | — | nobody |`]);
    expect([name, errors[0]]).toEqual([name, expect.stringContaining(`has no step for the saved opt-out list "${DNC}"`)]);
    expect(planLists(t!.f, loadPlay(t!.f, last)).idle).toEqual([]);
    expect(lines(t!.f, "A", last).join("\n")).not.toContain("nothing leaves Clay");
  }
  // A loop whose steps answer for themselves isn't one.
  expect(planned(["| webhook | trigger | For each buyer | — |", "| For each buyer | loop | Send the intro | nobody |", SEND]).join()).toContain('"Send the intro" reaches somebody');
});

test("a plan that says nothing leaves Clay has its unused lists marked under READ THIS FIRST, and in gw show --json's warnings", () => {
  expect(planned(["| webhook | trigger | Look it up | — |", "| Look it up | tool | — | nobody |"])).toEqual([]);
  const line = `Saved opt-out lists not applied: ${DNC}. The plan says nothing leaves Clay`;
  const play = loadPlay(t!.f, last);
  const block = gateBlock(t!.f, play, "A");
  expect(block.sections.flatMap((s) => s.lines.filter((l) => l.text === line).map((l) => [s.title, l.severity]))).toEqual([["READ THIS FIRST", "warn"]]);
  expect(blockLines(block).filter((l) => l.text.includes(line)).map((l) => marked(l).text.trim())).toEqual([`! ${line}`]);
  expect(gateWarnings(block)).toContain(line);
});

test("a step the plan gives to nobody and Build makes able to send goes back by itself, first to Build and then to Plan, and no person is asked to fix it", async () => {
  const f = copy(listed);
  const NAME = "Check the account";
  const told: Record<string, string[]> = { build: [], plan: [] };
  const twin = (...args: string[]) => JSON.parse(new ClayTwin(f.root).exec(args, f.root)!.stdout);
  // The plan a person approves has this row: an agent that only looks something up.
  const file = join(playDir(f, ref), "plan.md");
  const row = `| ${NAME} | agent | — | nobody |`;
  const by: Runner = { name: "scripted", async runStage(ctx) {
    told[ctx.stage]?.push([ctx.prompt, ...(ctx.previousErrors ?? [])].join("\n"));
    const r = await runner.runStage(ctx);
    if (ctx.stage === "plan" && told.plan!.length === 1) writeFileSync(file, readFileSync(file, "utf8").replace(/(\| Node \| Type \| Goes to \| Who gets it \|\n\|[-|]+\|\n)/, `$1${row}\n`));
    if (ctx.stage !== "build") return r;
    const at = join(ctx.dir, "build.json");
    const b = JSON.parse(readFileSync(at, "utf8"));
    const { nodeId } = twin("workflows", "nodes", "create", b.workflowId, "--input", JSON.stringify({ name: NAME, nodeType: "agent", agentName: `Checker ${told.build!.length}`, agentPrompt: "Is it a partner?", incomingEdges: [{ sourceNode: b.nodes[0].id }] }));
    const world = join(f.root, ".greenware/twin/state.json");
    const state = JSON.parse(readFileSync(world, "utf8"));
    state.claygents[`c_${nodeId}`].tools = [{ type: "mcp_server", key: "company-mail" }];
    writeFileSync(world, JSON.stringify(state));
    b.nodes.push({ id: nodeId, name: NAME, nodeType: "agent" });
    b.planDeltas.push({ kind: "edge-added", from: b.nodes[0].name, to: NAME, reason: "the test wires it here" });
    writeFileSync(at, JSON.stringify(b));
    return r;
  } };
  decideGate(f, ref, { gate: "A", decision: "rejected", comment: "look for partners too" });
  expect(await advance(f, ref, { runner: by })).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(readFileSync(file, "utf8")).toContain(row);
  approveShown(f, ref, waive);
  const play = await advance(f, ref, { runner: by });
  // Build had its second try with the reason, then Plan wrote the plan again. It waits for the yes that every plan needs.
  expect(told.build).toHaveLength(2);
  expect(told.build![1]).toContain(`"${NAME}": the plan says nobody gets anything from it, and it is an agent`);
  expect([play.stage, play.status]).toEqual(["gate_a", "gate"]);
  expect(told.plan).toHaveLength(2);
  expect(told.plan![1]).toContain("its table gives steps to `nobody` that can reach somebody");
  expect(told.plan![1]).toContain('can use the MCP server "company-mail"');
  expect(lines(f, "A").join("\n")).toContain(`The approved plan said that nobody gets anything from "${NAME}", and what Build made of it can reach somebody. Plan wrote it again; your earlier answers are kept.`);
});

const MAP = "audience-map.json";
for (const [what, name, cut] of [["a new list", "partners"], ["what the audience map says", MAP], ["the list its steps hold", DNC], ["the list its steps hold, with Clay failing right after,", DNC, true]] as const) {
  test(`${what} saved while Publish is at work: nothing is published, and the draft gets its tested values back`, async () => {
    const f = copy(listed);
    approveShown(f, ref, waive);
    await advance(f, ref, { runner });
    approveB(f);
    const wf = snapshotOf(f, ref)!.workflowId;
    const sent: string[] = [];
    const real = ClayTwin.prototype.exec;
    let saved = false;
    // Somebody saves it once Publish has put the go-live values in, which is after its first look at the map and the lists.
    const spy = spyOn(ClayTwin.prototype, "exec").mockImplementation(function (this: ClayTwin, args: string[], ...rest) {
      const edit = args[1] === "nodes" && args[2] === "update" && loadPlay(f, ref).stage === "publish";
      if (edit && saved && cut) return { exitCode: 1, stdout: "", stderr: '{"error":{"code":"bad_request","message":"no"}}' };
      const r = real.call(this, args, ...rest);
      if (args[0] === "workflows" && args[1] === "publish") sent.push(args.join(" "));
      if (edit && !saved) {
        saved = true;
        if (name === MAP) writeFileSync(join(clientDir(f, "acme"), MAP), "{");
        else save(f, name, three);
      }
      return r;
    });
    let play;
    try {
      play = await advance(f, ref, { runner });
    } finally {
      spy.mockRestore();
    }
    expect([saved, sent]).toEqual([true, []]);
    expect(play.statusMessage).toContain(name === MAP ? "what the client's audience map says now of whom this play leaves out" : name === DNC ? `the saved opt-out list ${DNC} changed after Build` : "since you approved, partners is new");
    // Its edits are still in the draft: reopening takes them out, although the approval doesn't count any more.
    if (cut) {
      expect([play.stage, play.status]).toEqual(["publish", "blocked"]);
      reopenGate(f, ref, { gate: "B", comment: "put the new list in" });
      expect(loadPlay(f, ref).stage).toBe("build");
    } else {
      expect([play.stage, play.status]).toEqual(["gate_b", "gate"]);
      // The next step is the one that works: approving again when the list isn't in the draft, and Build when the draft holds the old one.
      const next = nextStep(f, play).command!;
      if (name !== DNC) expect(next).toStartWith("gw approve acme/p --gate B");
      else {
        expect(next).toBe(`gw reject acme/p --gate B --to build --comment "rebuild with updated ${DNC} suppression list"`);
        expect(lines(f, "B").join("\n")).toContain(next);
        expect(said(() => approveB(f))).toContain("--to build");
        decideGate(f, ref, { gate: "B", decision: "rejected", to: "build", comment: "rebuild" });
        expect(loadPlay(f, ref).stage).toBe("build");
      }
    }
    const twin = (...args: string[]) => JSON.parse(new ClayTwin(f.root).exec(args, f.root)!.stdout);
    expect(twin("workflows", "get", wf).publishedSnapshotId ?? null).toBeNull();
    // The draft holds the tested values again.
    const settings = twin("workflows", "graph", "get", wf, "--mode", "full").nodes.find((n: { name: string }) => n.name === "Play settings");
    expect([JSON.stringify(settings).includes('"test"'), JSON.stringify(settings).includes('"live"')]).toEqual([true, false]);
  });
}

/** What the draft holds in the two places golive.md of `twoEdits` changes. */
const goLiveValues = (f: Factory): unknown[] => {
  const { nodes } = JSON.parse(new ClayTwin(f.root).exec(["workflows", "graph", "get", snapshotOf(f, ref)!.workflowId, "--mode", "full"], f.root)!.stdout) as { nodes: { name: string; tools?: { inputMappingConfig: { limit: { value: number } } }[] }[] };
  return [JSON.stringify(nodes.find((n) => n.name === "Play settings")).includes('"live"') ? "live" : "test", nodes.find((n) => n.name === "Find similar companies")!.tools![0]!.inputMappingConfig.limit.value];
};
const twoEdits = { name: "scripted", async runStage(ctx: Parameters<typeof runner.runStage>[0]) {
  const r = await runner.runStage(ctx);
  if (ctx.stage === "plan") appendFileSync(join(ctx.dir, "golive.md"), '- node "Find similar companies" tools.0.inputMappingConfig.limit.value: 25 → 500\n');
  return r;
} } as typeof runner;
for (const [what, name] of [["a new list", "partners"], ["the list its steps hold", DNC]] as const) {
  test(`${what} saved while Publish is at work, and putting the tested values back fails halfway: the command it names finishes that`, async () => {
    t = tempFactory();
    const f = t.f;
    save(f, DNC);
    await toGateA(f, ref, twoEdits);
    approveShown(f, ref, waive);
    await advance(f, ref, { runner: twoEdits });
    approveB(f);
    const real = ClayTwin.prototype.exec;
    let edits = 0;
    const spy = spyOn(ClayTwin.prototype, "exec").mockImplementation(function (this: ClayTwin, args: string[], ...rest) {
      const edit = args[1] === "nodes" && args[2] === "update";
      // Two edits go in, the first comes out again, and Clay refuses the second.
      if (edit && ++edits === 4) return { exitCode: 1, stdout: "", stderr: '{"error":{"code":"bad_request","message":"no"}}' };
      const r = real.call(this, args, ...rest);
      if (edit && edits === 2) save(f, name, three);
      return r;
    });
    let play;
    try {
      play = await advance(f, ref, { runner: twoEdits });
    } finally {
      spy.mockRestore();
    }
    expect([edits, play.stage, play.status]).toEqual([4, "publish", "blocked"]);
    expect(goLiveValues(f)).not.toEqual(["live", 500]);
    expect(goLiveValues(f)).not.toEqual(["test", 25]);
    const way = name === DNC ? `gw reopen acme/p --gate B --comment "rebuild with the updated ${DNC} suppression list"` : "gw retry acme/p";
    expect(play.statusMessage).toContain(`putting the tested values back failed: `);
    expect(play.statusMessage).toEndWith(`This tries again, and then ${name === DNC ? "Build puts the updated list in" : "the play goes back to Gate B"}: ${way}`);
    expect(play.statusMessage!.match(/gw re\w+/g)).toEqual([way.slice(0, way.indexOf(" acme"))]);
    expect(nextStep(f, play).command).toStartWith(way.replace(/ --comment.*/, ""));
    if (name === DNC) reopenGate(f, ref, { gate: "B", comment: "rebuild" });
    else {
      resetForRetry(f, ref);
      expect(await advance(f, ref, { runner: twoEdits })).toMatchObject({ stage: "gate_b", status: "gate", statusMessage: expect.stringContaining("partners is new") });
    }
    expect(loadPlay(f, ref).stage).toBe(name === DNC ? "build" : "gate_b");
    expect(goLiveValues(f)).toEqual(["test", 25]);
  });
}

for (const [what, name, at] of [["a new list", "partners", "workflows publish"], ["the list its steps hold", DNC, "workflows publish"], ["the list its steps hold, right as gw approves,", DNC, "approvals get"]] as const) {
  test(`${what} saved while Clay holds the publish for approval: gw doesn't approve it, and says which request to deny and what works then`, async () => {
    const f = copy(listed);
    approveShown(f, ref, waive);
    await advance(f, ref, { runner });
    approveB(f);
    const wf = snapshotOf(f, ref)!.workflowId;
    const request = `aar_twinpub${wf.slice(3)}`;
    const approved: string[] = [];
    let [saved, denied] = [false, false];
    const real = ClayTwin.prototype.exec;
    const before = process.env.GW_TWIN_PUBLISH_APPROVAL;
    process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
    const spy = spyOn(ClayTwin.prototype, "exec").mockImplementation(function (this: ClayTwin, args: string[], ...rest) {
      const call = args.slice(0, 2).join(" ");
      if (call === "approvals approve") approved.push(args[2]!);
      const r = real.call(this, args, ...rest);
      if (call === at && !saved) {
        saved = true;
        save(f, name, three);
      }
      // As Clay shows a request: with its result, and denied once the person has done that.
      return call === "approvals get" ? { ...r!, stdout: JSON.stringify({ ...JSON.parse(r!.stdout), ...(denied ? { decision: "denied" } : {}), result: null }) } : r;
    });
    try {
      const play = await advance(f, ref, { runner });
      expect([saved, approved, play.stage, play.status]).toEqual([true, [], "publish", "blocked"]);
      const way = name === DNC ? `gw reopen acme/p --gate B --comment "rebuild with the updated ${DNC} suppression list"` : "gw retry acme/p";
      expect(play.statusMessage).toContain(name === DNC ? `the saved opt-out list ${DNC} changed after Build` : "since you approved, partners is new");
      expect(play.statusMessage).toEndWith(`Clay holds the request ${request} for this publish, and gw didn't approve it. Deny ${request} in Clay: approving it there publishes this draft as it is. Then ${name === DNC ? "Build puts the updated list in" : "the play goes back to Gate B"}: ${way}`);
      const next = nextStep(f, play);
      expect(next.command).toStartWith(way.replace(/ --comment.*/, ""));
      expect(next).toMatchObject({ needsHuman: true, reason: expect.stringContaining(`Deny ${request} in Clay`) });
      const go = async () => {
        if (name === DNC) return reopenGate(f, ref, { gate: "B", comment: "rebuild" });
        resetForRetry(f, ref);
        await advance(f, ref, { runner });
      };
      // While it is undecided, that same command says so again and changes nothing.
      if (name === DNC) expect(await go().then(() => "", (e: Error) => e.message)).toContain(`Deny ${request} in Clay`);
      else {
        await go();
        expect(loadPlay(f, ref)).toMatchObject({ stage: "publish", status: "blocked", statusMessage: expect.stringContaining(`Deny ${request} in Clay`) });
      }
      denied = true;
      await go();
      expect([approved, loadPlay(f, ref).stage]).toEqual([[], name === DNC ? "build" : "gate_b"]);
      expect(JSON.parse(real.call(new ClayTwin(f.root), ["workflows", "get", wf], f.root)!.stdout).publishedSnapshotId ?? null).toBeNull();
      expect(goLiveValues(f)[0]).toBe("test");
    } finally {
      spy.mockRestore();
      if (before === undefined) delete process.env.GW_TWIN_PUBLISH_APPROVAL;
      else process.env.GW_TWIN_PUBLISH_APPROVAL = before;
    }
  });
}

test("a list no row can be looked up in is the person's question at Gate A, never a plan that can't pass", async () => {
  const rows = ["| webhook | trigger | Rep task | — |", "| Rep task | tool | — | a Clay user |"];
  expect(planned(rows, { list: emails })[0]).toContain(`If no row of this play has an email to look up, leave the step out, write this line below the table, and the person is asked: Nothing to look up for the opt-out list ${DNC}: `);
  expect(planned(rows, { list: emails, below: `Nothing to look up for the opt-out list ${DNC}: every row is a company` })).toEqual([]);

  t!.cleanup();
  t = tempFactory();
  save(t.f, "people", emails);
  const says = { name: "scripted", async runStage(ctx: Parameters<typeof runner.runStage>[0]) {
    const r = await runner.runStage(ctx);
    if (ctx.stage === "plan") {
      const file = join(ctx.dir, "plan.md");
      writeFileSync(file, readFileSync(file, "utf8").replace(/(## Graph\n+(?:\|.*\n)+)/, "$1\nNothing to look up for the opt-out list people: every row is a company\n"));
    }
    return r;
  } } as typeof runner;
  expect(await toGateA(t.f, ref, says)).toMatchObject({ stage: "gate_a", status: "gate" });
  const no = said(() => approveShown(t!.f, ref, waive));
  expect(no).toContain('this plan checks nobody against the saved opt-out list people (emails), because the planner says that no row can be looked up in it: "every row is a company"');
  approveShown(t.f, ref, { ...waive, withoutLists: ["people"], by: "pat" });
  expect(loadPlay(t.f, ref).withoutLists).toMatchObject({ people: { by: "pat" } });
});

test("a list whose files don't agree is never read as none, or as empty: every place says so with the command that saves it again", async () => {
  const f = copy(listed);
  const at = (x: string) => join(f.root, `clients/acme/suppression/${DNC}.${x}`);
  const good = Object.fromEntries(["csv", "py", "json"].map((x) => [x, readFileSync(at(x), "utf8")]));
  const row = () => clientReadiness(f, "acme").items.find((x) => x.key === "suppression")!;
  const damages: [string, () => void, string][] = [
    ["csv gone", () => rmSync(at("csv")), "<file>"],
    ["py gone", () => rmSync(at("py")), at("csv")],
    ["py emptied", () => writeFileSync(at("py"), good.py!.replace(/frozenset\(.*\)/, "frozenset([])")), at("csv")],
    ["json gone", () => rmSync(at("json")), "<file>"],
    ["csv cut short", () => writeFileSync(at("csv"), "domain\n"), "<file>"],
  ];
  for (const [what, damage, file] of damages) {
    damage();
    const command = `gw client suppression acme ${DNC} --csv ${file === "<file>" ? file : JSON.stringify(file)}`;
    expect([what, listProblem(f, "acme", DNC)?.fix]).toEqual([what, command]);
    expect([what, row()]).toEqual([what, expect.objectContaining({ state: "missing", next: command })]);
    expect([what, said(() => approveShown(f, ref, waive))]).toEqual([what, expect.stringContaining(`acme's saved opt-out list ${DNC} can't be used`)]);
    for (const [x, text] of Object.entries(good)) writeFileSync(at(x), text);
    expect(listProblem(f, "acme", DNC)).toBeNull();
  }

  // Build doesn't start on one, Gate B says so and takes no yes, and neither does Publish.
  const empty = () => writeFileSync(at("py"), good.py!.replace(/frozenset\(.*\)/, "frozenset([])"));
  approveShown(f, ref, waive);
  empty();
  const stopped = await advance(f, ref, { runner });
  expect([stopped.stage, stopped.status]).toEqual(["build", "blocked"]);
  expect(stopped.statusMessage).toContain(`--csv "${at("csv")}", then gw retry acme/p`);
  save(f, DNC);
  const { resetForRetry } = await import("../src/core/engine.ts");
  resetForRetry(f, ref);
  await advance(f, ref, { runner });
  expect(loadPlay(f, ref).stage).toBe("gate_b");
  empty();
  expect(lines(f, "B").join("\n")).toContain("Nothing is approved until then");
  expect(lines(f, "B").join("\n")).not.toContain(`Opt-out lists this workflow applies: ${DNC}`);
  expect(said(() => approveB(f))).toContain("nothing was approved");
  save(f, DNC);
  approveB(f);
  empty();
  const held = await advance(f, ref, { runner });
  expect(held.stage).toBe("publish");
  expect(held.statusMessage).toContain("can't be used");
  expect(snapshotOf(f, ref)).not.toBeNull();
});

test("a rule that sends everyone the same way, or reads something else, is refused at Plan", () => {
  const none = `no rule acts on what "${STEP}" finds before "Send the intro"`;
  expect(planned([...LIST, "| Cleared? | conditional | Send the intro | — |", SEND]).join()).toContain(none);
  expect(planned([...LIST, "| Cleared? | conditional | Send the intro, Pause | — |", SEND, "| Pause | delay | Send the intro | — |"]).join()).toContain(none);
  expect(planned([...LIST, RULE, SEND, STOP], { steps: "1. Conditional: Cleared?; inputs: `$.score`" }).join()).toContain(none);
  expect(planned([...LIST, RULE, SEND, STOP])).toEqual([]);
});

test("Build is refused when the rule on a list sends whoever it cleared and whoever it didn't to one step", () => {
  t = tempFactory();
  const { code } = save(t.f, DNC);
  const graph = (stopAt: string) => ({ nodes: [
    { id: "in", name: "webhook", nodeType: "trigger" },
    { id: "list", name: STEP, nodeType: "code", code: readFileSync(code, "utf8"), inputSchema: { domain: { type: "string", sourceNodeId: "in", sourcePath: "$.domain" } }, incomingEdges: [{ sourceNode: "in" }] },
    { id: "rule", name: "Cleared?", nodeType: "conditional", conditionalMode: "rules", inputSchema: { clear: { type: "boolean", sourceNodeId: "list", sourcePath: "$.clear" } }, incomingEdges: [{ sourceNode: "list" }],
      rulesConditionalConfig: { rules: [{ id: "yes", name: "Cleared", condition: { type: "BinOp", dataPath: ["clear"], operator: "True" } }] } },
    { id: "send", name: "Send the intro", nodeType: "tool", incomingEdges: [{ sourceNode: "rule", ruleId: "yes" }, ...(stopAt === "send" ? [{ sourceNode: "rule", isDefaultRoute: true }] : [])] },
    { id: "stop", name: "Stop", nodeType: "code", code: "def handler(context):\n    return {}\n", incomingEdges: stopAt === "stop" ? [{ sourceNode: "rule", isDefaultRoute: true }] : [{ sourceNode: "send" }] },
  ] });
  expect(idleLists(graph("send"))).toEqual([expect.stringContaining(`the rule "Cleared?" sends whoever the step "${STEP}" cleared and whoever it didn't to the same step`)]);
  expect(idleLists(graph("stop"))).toEqual([]);
});

test.skipIf(process.getuid?.() === 0)("a folder of lists gw can't open is said with the command that gives access, never as no list", () => {
  t = tempFactory();
  save(t.f, DNC);
  const dir = join(t.f.root, "clients/acme/suppression");
  const play = createPlay(t.f, "acme", IDEA, { id: "x" });
  chmodSync(dir, 0o000);
  try {
    expect(said(() => planLists(t!.f, play))).toContain(`gw can't open the folder of acme's saved opt-out lists (EACCES), so it can't tell who opted out. Give yourself access, then run it again: chmod -R u+rwX "${dir}"`);
  } finally {
    chmodSync(dir, 0o755);
  }
});
