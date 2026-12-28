import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spentRecordPath } from "../src/core/spent-record.ts";
import { ClayTwin, outsideCallsPath, twinCatalog } from "../src/clay/twin.ts";
import { advance } from "../src/core/engine.ts";
import { type GateDecision, loadApproval, type ReasonShown, reviewGate, showWordsBack } from "../src/core/gates.ts";
import { ledgerPath } from "../src/core/ledger.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { snapshotOf } from "../src/core/snapshot.ts";
import { gateBLines, gateBReport, gateReviewLines } from "../src/core/review.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideRead as decideGate, decideShown, readBy, type TempFactory, tempFactory, planRow } from "./helpers.ts";

/** The steps a person has to look at, at Gate B and in ops.md (ORCHID-752), on the sample play from idea to Document. */
// A whole play, from idea to Document: about 40 seconds on a free machine.
setDefaultTimeout(180_000);

let t: TempFactory;
const suppress = twinCatalog().functions.find((x) => x.id === "function:t_suppress") as unknown as { columns: object[] };
const asShipped = [...suppress.columns];
afterEach(() => {
  suppress.columns = [...asShipped];
  t?.cleanup();
});
/** Somebody adds a column to the table function every sample draft calls. */
const addColumn = (name: string, actionKey: string) => void suppress.columns.push({ id: "f_new", name, type: "action", settings: { actionPackageId: "pkg_slack", actionKey, inputMappingConfig: { text: "x" } } });
const SLACK = 'calls the table function t_suppress, whose column "Post it" writes or sends outside Clay (slack-send-message)';
const scripted = new ScriptedRunner("lookalikes");
type Play = { client: string; id: string };
const clay = (...args: string[]) => {
  const r = new ClayTwin(t.f.root).exec(args, t.f.root)!;
  if (r.exitCode !== 0) throw new Error(r.stderr);
  return JSON.parse(r.stdout);
};
/** Adds a step to Build's draft and to its record, wired from `from` (its first step when none is given). */
type Add = (name: string, spec: object, from?: string, edge?: object) => string;

/** The sample play at Gate B. `before` runs right before a stage does; `build` adds steps to the draft Build made, `agent` is one of them that the plan has too: nobody gets anything from it, unless `gets` says who does. */
async function gateB(at: { agent?: string; gets?: string; before?: Partial<Record<string, () => void>>; build?: (add: Add) => void } = {}): Promise<Play> {
  t = tempFactory({ gold: true });
  const runner: Runner = { name: "scripted", runStage: async (ctx: StageContext) => {
    at.before?.[ctx.stage]?.();
    const r = await scripted.runStage(ctx);
    if (ctx.stage === "plan" && at.agent) planRow(ctx.dir, at.agent, at.gets ?? "nobody", "agent");
    if (ctx.stage !== "build" || !at.build) return r;
    const file = join(ctx.dir, "build.json");
    const b = JSON.parse(readFileSync(file, "utf8"));
    at.build((name, spec, from = b.nodes[0].id, edge = {}) => {
      const id = clay("workflows", "nodes", "create", b.workflowId, "--input", JSON.stringify({ name, ...spec, incomingEdges: [{ sourceNode: from, ...edge }] })).nodeId as string;
      b.nodes.push({ id, name, nodeType: (spec as { nodeType: string }).nodeType });
      b.planDeltas.push({ kind: "node-added", node: name, reason: "the test adds it" });
      const after = (b.nodes as { id: string; name: string }[]).find((n) => n.id === from)!.name;
      if (name === at.agent) b.planDeltas.push({ kind: "edge-added", from: after, to: name, reason: "the test wires it here" });
      return id;
    });
    writeFileSync(file, JSON.stringify(b));
    return r;
  } };
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "gates" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  expect(gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text).join("\n")).not.toContain("c_partner");
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_b", status: "gate" });
  return ref;
}
const lines = (ref: Play) => gateBLines(gateBReport(t.f, loadPlay(t.f, ref))).map((l) => l.text);
/** What Gate B says about the steps no test proved: from the first that changed, or their heading, to the next section, then the line on the play's own saves. */
const stepLines = (ref: Play) => {
  const all = lines(ref).map((l) => l.trim());
  const from = all.findIndex((l) => /^(?:Changed since it was tested|Not proven by a test)/.test(l));
  const listed = from < 0 ? [] : all.slice(from, all.findIndex((l, i) => i > from && /^[A-Z][A-Z ,]+$/.test(l)));
  const saves = all.filter((l) => l.startsWith("Writes to real records in Clay's own Audiences"));
  // Which of them the plan didn't have is said after it, with Build's reason.
  return [...listed, ...saves.map((l) => l.replace(/\. Not in the plan you approved: .*$/, ""))];
};
/** The same lines once a person opens the review, which reads the draft in Clay again. */
const opened = (ref: Play) => {
  expect(reviewGate(t.f, ref, "B").hash).toMatch(/^[0-9a-f]{64}$/);
  return stepLines(ref);
};
const approve = (ref: Play) => readBy(() => decideGate(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true }));
/** Opens the review, then approves it. */
const approveSeen = (ref: Play) => decideShown(t.f, ref, { gate: "B", decision: "approved", ackNoStandards: true });
/** Publishes and documents an approved play, and gives ops.md. */
const documented = async (ref: Play) => {
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "document", status: "done" });
  return readFileSync(join(playDir(t.f, ref), "ops.md"), "utf8");
};
/** A step that saves a company to Audiences, with nothing that holds it off. */
const SAVE = (domain: string) => ({ nodeType: "tool", tools: [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "upsert-audiences-record", inputMappingConfig: {
  entityType: { type: "static", value: "ACCOUNT" }, "lookupFields|selectedLookupFields": { type: "static", value: ["domain"] }, "lookupFields|domain": { type: "reference", expression: "{{domain}}" }, "recordFields|selectedRecordFields": { type: "static", value: ["domain"] }, "recordFields|domain": { type: "reference", expression: domain },
} }] });
const SAVES = 'Writes to real records in Clay\'s own Audiences: "Write to Audiences: skipped:below_fit", "Write to Audiences: held:pending_ae_review". No test ran those writes';
const ONE = "Not proven by a test: 1 step that sends or writes, or that Greenware can't judge. Check it before you approve; after publishing, ops.md says how to try them on a few records first:";
const CHANGED = 'Changed since it was tested: "Suppression check" now sends or writes outside Clay. Find out in Clay who changed it and why before you approve';
const BEGAN = "It didn't send or write outside Clay when it was last tested, and now it does";
const tested = (ref: Play) => new Set((JSON.parse(readFileSync(join(playDir(t.f, ref), "verification.json"), "utf8")) as { runs: { rowId: string }[] }).runs.map((r) => r.rowId)).size;

test("the sample play: its suppression function was read and stays inside Clay, so Gate B and ops.md list only the gated saves to Audiences, which run once live", async () => {
  const ref = await gateB();
  expect(stepLines(ref)).toEqual([SAVES]);
  // Each is in the details in full too.
  for (const x of ["skipped:below_fit", "held:pending_ae_review"]) expect(lines(ref)).toContain(`  "Write to Audiences: ${x}": writes to Audiences. Once live, it writes to real records in Audiences`);
  approveSeen(ref);
  const ops = await documented(ref);
  expect(ops).toContain("## First live check\n\nGreenware's tests don't prove these 2 steps");
  expect(ops).toContain('- "Write to Audiences: held:pending_ae_review": writes to Audiences\n');
  expect(ops).toContain("two or three records they choose by name");
  expect(ops).not.toContain("Suppression check");
  expect(existsSync(outsideCallsPath(t.f.root))).toBe(false);
});

test("a function that posts to Slack from right after Verify: Gate B and ops.md say so first, though tests ran the step as it was", async () => {
  const ref = await gateB({ before: { audit: () => addColumn("Post it", "slack-send-message") } });
  const step = `${SLACK}. ${BEGAN}. Tests ran it for ${tested(ref)} test rows, but the function behind it (t_suppress) has changed since`;
  expect(stepLines(ref)).toEqual([CHANGED, ONE, `"Suppression check": ${step}. Once live, it acts on real people`, SAVES]);
  // Nobody has opened the review, and it holds news: approving stops once to show it.
  expect(() => approve(ref)).toThrow("because you haven't been shown this review yet.");
  approve(ref);
  const ops = await documented(ref);
  expect(ops).toContain('## First live check\n\n**Changed since it was tested:** "Suppression check" now sends or writes outside Clay. Look at it in Clay before anything else.\n\nGreenware\'s tests don\'t prove these 3 steps');
  expect(ops).toContain(`:\n\n- "Suppression check": ${step}\n- "Write to Audiences`);
  expect(existsSync(outsideCallsPath(t.f.root))).toBe(false);
});

test("a function that starts to post while the play waits at Gate B: approving stops once and shows it, and one that starts after Gate B is in ops.md", async () => {
  const ref = await gateB();
  expect(stepLines(ref)).toEqual([SAVES]);
  addColumn("Post it", "slack-send-message");
  expect(() => approve(ref)).toThrow(`Gate B: nothing was approved, because you haven't been shown this review yet. Since the play reached Gate B:\n- "Suppression check" wasn't there: ${SLACK}. ${BEGAN}`);
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
  expect(stepLines(ref)[0]).toBe(CHANGED);
  // It is taken out again, which is one more review to read, and it comes back once the gate is behind us.
  suppress.columns = [...asShipped];
  expect(opened(ref)).toEqual([SAVES]);
  approve(ref);
  addColumn("Post it", "slack-send-message");
  expect(await documented(ref)).toContain(`- "Suppression check": ${SLACK}. ${BEGAN}`);
});

test("a saved Claygent that gains a tool after Verify is said first too, and the step itself never changed", async () => {
  let id = "";
  const gain = () => {
    const path = join(t.f.root, ".greenware", "twin", "state.json");
    const state = JSON.parse(readFileSync(path, "utf8"));
    state.claygents[`c_${id}`].tools = [{ type: "integration", key: "slack-send-message", usesClayKey: true, config: null }];
    writeFileSync(path, JSON.stringify(state));
  };
  const ref = await gateB({ build: (add) => void (id = add("Label it", { nodeType: "agent", agentName: "Labeller", agentPrompt: "Is this company a partner?" })), before: { audit: gain } });
  const all = stepLines(ref);
  expect(all[0]).toBe('Changed since it was tested: "Label it" now sends or writes outside Clay. Find out in Clay who changed it and why before you approve');
  expect(all[2]).toStartWith('"Label it": ');
  expect(all[2]).toEndWith(`. ${BEGAN}. Tests ran it for ${tested(ref)} test rows, but the agent behind it (c_${id}) has changed since. Once live, it acts on real people`);
});

test("a play whose Claygent has a lookup tool reaches Gate B without a person; one with an MCP server passes Build when the plan says what gets something from it, and Gate B names the server", async () => {
  let id = "";
  const has = (...tools: object[]) => () => {
    const path = join(t.f.root, ".greenware", "twin", "state.json");
    const state = JSON.parse(readFileSync(path, "utf8"));
    state.claygents[`c_${id}`].tools = tools;
    writeFileSync(path, JSON.stringify(state));
  };
  const label = (tools: () => void) => (add: Add) => {
    id = add("Label it", { nodeType: "agent", agentName: "Labeller", agentPrompt: "Is this company a partner?" });
    tools();
  };
  const lookup = { type: "integration", key: "find-similar-companies", usesClayKey: true, config: null };
  const server = { type: "mcp_server", key: "notion-mcp" };
  // gateB takes no answer of a person between Gate A and Gate B.
  const first = await gateB({ agent: "Label it", build: label(has(lookup)) });
  expect(loadPlay(t.f, first).attempts.filter((a) => a.stage === "build")).toHaveLength(1);
  expect(stepLines(first)).toEqual([SAVES]);
  t.cleanup();
  // The sample Verify always runs the whole draft, which is refused with the server in it. So the server is away while it does.
  const second = await gateB({ agent: "Label it", gets: "a system: Notion", build: label(has(lookup, server)), before: { verify: has(lookup), audit: has(lookup, server) } });
  expect(loadPlay(t.f, second).attempts.filter((a) => a.stage === "build")).toHaveLength(1);
  expect(stepLines(second).find((l) => l.startsWith('"Label it": '))).toContain('that can use the MCP server "notion-mcp", and Greenware can\'t tell what that does');
});

test("a save to Audiences a test ran as it is now needs no look; once it changes, it is listed again", async () => {
  let id = "";
  const ref = await gateB({ build: (add) => void (id = add("Save it", SAVE("{{domain}}"))) });
  expect(stepLines(ref)).toEqual([SAVES]);
  clay("workflows", "nodes", "update", snapshotOf(t.f, loadPlay(t.f, ref))!.workflowId, id, "--input", JSON.stringify(SAVE("www.{{domain}}")));
  expect(opened(ref)).toContain(`"Save it": writes to Audiences. Tests ran it for ${tested(ref)} test rows, but the step itself has changed since. Once live, it writes to real records in Audiences`);
});

test("something live that starts from Audiences after the tests: every save there is listed with it, and approving stops once to show it", async () => {
  const ref = await gateB({ build: (add) => void add("Save it", SAVE("{{domain}}")) });
  expect(stepLines(ref)).toEqual([SAVES]);
  const other = clay("workflows", "create", "--name", "Welcome").id as string;
  const from = clay("workflows", "triggers", "create", other, "--input", '{"triggerType":"audience_segment","audienceSegmentId":"audseg_x"}').workflowNodeId as string;
  clay("workflows", "nodes", "create", other, "--input", JSON.stringify({ name: "Greet", nodeType: "code", code: "def handler(context):\n    return {}\n", incomingEdges: [{ sourceNode: from }] }));
  clay("workflows", "publish", other);
  // Something was found, and what Greenware didn't look at is said all the same.
  const tables = ", and Greenware didn't check whether a table takes its rows from Audiences too";
  const found = `writes to Audiences, and the live workflow ${other} starts from Audiences (audience_segment trigger)`;
  const why = `${found}${tables}`;
  expect(() => approve(ref)).toThrow(`\n- "Save it": now ${why}. Before: writes to Audiences\n`);
  expect(stepLines(ref)).toContain(`"Save it": ${why}. Tests ran it for ${tested(ref)} test rows. Once live, it writes to real records in Audiences`);
  expect(stepLines(ref)).toHaveLength(4);
  // Something of another kind that starts from there is new to the person too: the first find isn't all of it.
  clay("signals", "create", "--type", "JobChange", "--name", "Role changes", "--activate", "--input", '{"entityType":"CONTACT","segmentIds":["audseg_closedwon45d"]}');
  const both = `${found}, and the running signal "Role changes" watches Audiences records${tables}`;
  expect(() => approve(ref)).toThrow(`\n- "Save it": now ${both}. Before: ${why}\n`);
  approve(ref);
  // The play's own trigger is live by now too, and isn't what this is about.
  expect(await documented(ref)).toContain(`- "Save it": ${both}. Tests ran it for`);
});

test("a play an older gw brought to Gate B: a harmless function it couldn't judge isn't listed, and a sender still is, without a guess at what changed", async () => {
  const ref = await gateB();
  const id = Object.entries(snapshotOf(t.f, loadPlay(t.f, ref))!.draftNodes!).find(([, n]) => n.name === "Suppression check")![0];
  const each = (path: string, change: (line: any) => void) => writeFileSync(path, readFileSync(path, "utf8").split("\n").filter(Boolean).map((l) => { const x = JSON.parse(l); change(x); return `${JSON.stringify(x)}\n`; }).join(""));
  const old = { id, name: "Suppression check", why: "calls a function whose columns Greenware doesn't read" };
  each(ledgerPath(t.f, "acme"), (c) => {
    for (const at of [c, c.starts ?? {}]) {
      if (at.judged) at.leaves = [old];
      delete at.judged;
    }
  });
  // It kept no copy of the play's records, and no reading of the draft either.
  rmSync(spentRecordPath(t.f, ref));
  rmSync(join(playDir(t.f, ref), ".greenware", "gate-review.json"));
  expect(opened(ref)).toEqual([SAVES]);
  addColumn("Post it", "slack-send-message");
  expect(opened(ref).find((l) => l.startsWith('"Suppression check"'))).toBe(`"Suppression check": ${SLACK}. Already ran in tests, for ${tested(ref)} test rows: if it sends or changes anything, that has already happened. As it was then, it calls a function whose columns Greenware doesn't read. Once live, it acts on real people`);
});

test("an agent whose Claygent first shows up in Build, and that Clay doesn't show: Gate A can't ask, nothing stops, and Gate B says why and how", async () => {
  // Behind a switch that is off, so the rest of the draft still tests whole. (Build refuses a run_mode check here: nothing opens it.)
  const ref = await gateB({ agent: "Partner check", gets: "a system: the partner list", build: (add) => {
    const mode = add("Partner settings", { nodeType: "merge", mergeInputMappingConfig: { partners: { type: "static", value: "off" } } });
    const check = add("Check partners?", { nodeType: "conditional", conditionalMode: "rules", inputSchema: { type: "object", properties: { partners: { type: "string", sourceNodeId: mode, sourcePath: "$.partners" } } }, rulesConditionalConfig: { rules: [{ id: "live", name: "live", condition: { type: "BinOp", dataPath: ["partners"], operator: "Equal", value: "on" } }] } }, mode);
    add("Partner check", { nodeType: "agent", agentClaygentId: "c_partner", agentPrompt: "Is this company a partner?" }, check, { ruleId: "live" });
    add("Partner skipped", { nodeType: "code", code: "def handler(context):\n    return {}\n" }, check, { isDefaultRoute: true });
  } });
  // The switch isn't one golive.md turns. Greenware can't judge the agent, so it comes after what is known to write.
  expect(stepLines(ref).at(-2)).toBe('"Partner check": is an agent (c_partner) whose tools Clay didn\'t show, so it counts as a write. If it only reads, say so with gw client read-only acme c_partner --play gates. Stays off after publishing');
  // Nobody planned it. Then why it stays off and how to turn it on, and the list further down doesn't mark the step again.
  const lines = gateReviewLines(t.f, loadPlay(t.f, ref), "B");
  expect(lines.slice(lines.findIndex((l) => l.text === "WHEN YOU APPROVE, THIS GOES LIVE")).filter((l) => l.tone === "warn").map((l) => l.text.trim())[0]).toBe('"Partner check" stays off after publishing: `partners` is "off" and the step needs "on". To turn it on later, in Clay set `partners` to "on" in "Partner settings", then publish there.');
  // The question at a terminal names it, the approval holds it, and YOUR ANSWER lists it (consents.ts).
  const d: GateDecision = { gate: "B", decision: "approved", expectedArtifactHash: reviewGate(t.f, ref, "B").hash, ackNoStandards: true, confirmed: [] };
  let back: unknown;
  try {
    showWordsBack(t.f, loadPlay(t.f, ref), d, d, [{ flag: "--comment", words: "fine" }]);
  } catch (e) {
    back = e;
  }
  expect((back as ReasonShown).accepts).toEqual(["no client standards", '"Partner check" staying off']);
  expect(lines.slice(lines.findIndex((l) => l.text === "YOUR ANSWER")).map((l) => l.text.trim())).toContain('"Partner check" stays off after publishing: `partners` is "off" and the step needs "on"');
  decideGate(t.f, ref, d);
  expect(loadApproval(t.f, ref, "B")!.staysOff!.map((x) => x.name)).toEqual(["Partner check"]);
});
