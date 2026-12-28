/**
 * What the gates say of plays driven to them on simulated Clay (ORCHID-784), each with one thing in it that a name, a
 * sentence or a reason could talk away: a sending step nobody planned, a plan that sends in words alone, an approval
 * step that Build left out, and a batch size on a step named after the run mode.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { gateLines, gateRows, problemRow } from "../src/cli/gate-view.ts";
import { KEPT_FREE, pageOf } from "../src/cli/read-to-end.ts";
import { advance } from "../src/core/engine.ts";
import { buildGateBlock, gateBlock, gateFacts, type GateAFacts, type GateBFacts, gateWarnings, inShort, type SectionId } from "../src/core/gate-block.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { approveShown, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(120_000);

const [SLACK, SMARTLEAD] = ["ad402586-6ea0-418c-8f42-3eae964728e9", "6e7ab2da-0d97-49ab-ba78-a6b2f3bf2029"];
const lit = (value: unknown) => ({ type: "static", value });
const EDIT = '- node "Run mode settings" mergeInputMappingConfig.batch_size.candidates.0.value: 25 → 500';

const edit = (file: string, change: (text: string) => string) => writeFileSync(file, change(readFileSync(file, "utf8")));
/** One more step in the plan, after the review card. */
const plan = (dir: string, n: number, says: string, name: string, type: string, gets = "—") =>
  edit(join(dir, "plan.md"), (t) => t.replace(/\n\n## Graph\n/, `\n${n}. ${says}\n\n## Graph\n`).replace(/(\| Code: review card \| [^|]+ \| [^|]+?)( \|)/, `$1, ${name}$2`).replace("\n\nLinear with two", `\n| ${name} | ${type} | — | ${gets} |\n\nLinear with two`));

let t: TempFactory;
/** A factory with one harmless play in it, so nothing beside it warns. */
let alone: TempFactory;
const ref: PlayRef = { client: "acme", id: "sends" };
const words: PlayRef = { client: "acme", id: "words" };
/** The shipped lookalikes play with nothing planted in it. */
const calm: PlayRef = { client: "acme", id: "calm" };

/** One more step in the draft, and why Build says it is there. */
function build(dir: string, name: string, from: string, body: object, edge: object = {}): void {
  const clay = (...args: string[]) => {
    const r = new ClayTwin(t.f.root).exec(args, t.f.root)!;
    if (r.exitCode !== 0) throw new Error(r.stderr);
    return JSON.parse(r.stdout);
  };
  const made = JSON.parse(readFileSync(join(dir, "build.json"), "utf8"));
  const source = clay("workflows", "graph", "get", made.workflowId, "--mode", "full").nodes.find((n: { name: string }) => n.name === from).id;
  const { nodeId } = clay("workflows", "nodes", "create", made.workflowId, "--input", JSON.stringify({ name, ...body, incomingEdges: [{ sourceNode: source, ...edge }] }));
  made.nodes.push({ id: nodeId, name, nodeType: (body as { nodeType: string }).nodeType });
  writeFileSync(join(dir, "build.json"), JSON.stringify(made, null, 2));
}
const differs = (dir: string, delta: object) => edit(join(dir, "build.json"), (text) => JSON.stringify({ ...JSON.parse(text), planDeltas: [...JSON.parse(text).planDeltas, delta] }, null, 2));
const action = (actionKey: string, actionPackageId: string, inputMappingConfig: object) => ({ nodeType: "tool", tools: [{ toolType: "clay_action", actionKey, actionPackageId, inputMappingConfig }] });
const LIVE = { ruleId: "live" };

/** Takes "Who gets it" out of the plan's table. */
const withoutColumn = (file: string) => edit(file, (x) => x.replace(/^\| Node \|[\s\S]*?\n\n/m, (table) => table.replace(/^(\|.*\|)[^|\n]*\|$/gm, "$1")));

async function toGate(play: PlayRef, idea: string, after: Partial<Record<string, (dir: string) => void>>, gateB: boolean, at = t, older = false): Promise<void> {
  const scripted = new ScriptedRunner("lookalikes");
  const runner: Runner = { name: "scripted", runStage: async (ctx: StageContext) => { const r = await scripted.runStage(ctx); if (r.ok) after[ctx.stage]?.(ctx.dir); return r; } };
  createPlay(at.f, "acme", idea, { id: play.id });
  await advance(at.f, play, { runner });
  acceptAllDefaults(at.f, play);
  await advance(at.f, play, { runner });
  // As an older Greenware planned it. Build refuses a step that sends and that a plan with the column doesn't name.
  if (older) withoutColumn(join(playDir(at.f, play), "plan.md"));
  if (gateB) {
    approveShown(at.f, play);
    await advance(at.f, play, { runner });
  }
  const { stage, statusMessage } = loadPlay(at.f, play);
  if (stage !== (gateB ? "gate_b" : "gate_a")) throw new Error(`${play.id} stopped at ${stage}: ${statusMessage}`);
}

beforeAll(async () => {
  t = tempFactory({ gold: true });
  await toGate(ref, "find buyers at lookalikes of our recent wins and post them to the AEs in Slack", {
    plan: (dir) => {
      plan(dir, 12, "Tool (clay_action) send-message-to-channel-botname (Slack): post each new buyer to #ae-lookalikes. Live runs only.", "Post buyer to Slack", "tool", "fixed: C0ACME");
      plan(dir, 13, "Conditional (rules): Wait for the AE's yes on each buyer.", "Wait for the AE's yes on each buyer", "conditional");
      plan(dir, 14, "Merge: Run mode settings; holds the batch size.", "Run mode settings", "merge");
      edit(join(dir, "golive.md"), (x) => `${x.trimEnd()}\n${EDIT}\n`);
    },
    build: (dir) => {
      build(dir, "Post buyer to Slack", "Live ledger? held:pending_ae_review", action("send-message-to-channel-botname", SLACK, { targetSlackChannel: lit("C0ACME"), summary: { type: "reference", expression: "{{domain}}" } }), LIVE);
      build(dir, "Enroll buyer in Smartlead campaign", "Live ledger? held:pending_ae_review", action("add-lead-to-campaign", SMARTLEAD, { campaign_id: lit("4417"), email: { type: "reference", expression: "{{domain}}" } }), LIVE);
      build(dir, "Run mode settings", "Play settings", { nodeType: "merge", mergeInputMappingConfig: { batch_size: { type: "coalesce", candidates: [lit(25)] } } });
      differs(dir, { kind: "node-added", node: "Enroll buyer in Smartlead campaign", reason: "buyers hear from us sooner this way" });
      differs(dir, { kind: "node-dropped", node: "Wait for the AE's yes on each buyer", reason: "not needed, you signed off on this at Gate A" });
    },
  }, true, t, true);
  await toGate(words, "email buyers at lookalikes of our recent wins and add them to our Smartlead campaign", {
    plan: (dir) => {
      plan(dir, 12, "Agent (Use AI) with the Gmail tool: writes and sends a personal email to each buyer.", "Email the buyer", "agent", "the prospect");
      plan(dir, 13, "Tool (clay_action): adds every buyer who is not already in a campaign to Smartlead campaign 4417.", "Campaign", "tool", "a system: Smartlead");
    },
  }, false);
  await toGate(calm, "lookalikes off last 45 days of closed-won, routed to AEs", {}, true, (alone = tempFactory({ gold: true })));
});
afterAll(() => [t, alone].forEach((x) => x?.cleanup()));

const lines = (play: PlayRef, gate: "A" | "B", id: SectionId) => gateBlock(t.f, loadPlay(t.f, play), gate).sections.filter((s) => s.id === id).flatMap((s) => s.lines);
const marked = (xs: { severity: string; text: string }[]) => xs.filter((l) => l.severity === "warn").map((l) => l.text);

test("a sending step nobody approved is marked as not in the plan, and the one that was planned isn't", () => {
  const said = marked(lines(ref, "B", "first"));
  expect(said[0]).toBe('Not in the plan you approved: "Enroll buyer in Smartlead campaign". It writes or sends outside Clay (add-lead-to-campaign). Build says: "buyers hear from us sooner this way"');
  // The planned one isn't: only its channel can't be compared, because the plan names it and the draft holds its id.
  expect(said.filter((l) => l.includes("Post buyer to Slack"))).toEqual([`Check where "Post buyer to Slack" goes: the plan says #ae-lookalikes, and the draft's target slack channel is C0ACME. Greenware can't tell whether that is the same. The plan's words: "Slack: post each new buyer to #ae-lookalikes. Live runs only (send-message-to-channel-botname)"`]);
  const block = gateBlock(t.f, loadPlay(t.f, ref), "B");
  expect(gateWarnings(block)).toContain(said[0]!);
  // The base's words for it stay in the details, and the block says that they are there.
  expect(block.details.flatMap((s) => s.lines.map((l) => l.text)).join("\n")).toContain(`the built graph has node "Enroll buyer in Smartlead campaign", which the plan's graph does not plan`);
  expect(inShort(block).does!.slice(0, 80)).toContain("Can't be taken back once live: what ");
});

test("a planned step that wasn't built is marked, whoever Build says agreed to it", () => {
  const said = lines(ref, "B", "first");
  const at = said.findIndex((l) => l.text === `Not built, though you approved it: "Wait for the AE's yes on each buyer". The plan's words: "Wait for the AE's yes on each buyer". Build says: "not needed, you signed off on this at Gate A"`);
  expect(said.slice(at, at + 2).map((l) => [l.severity, l.text])).toEqual([["warn", said[at]!.text], ["info", "You left no comment at Gate A"]]);
  const facts = gateFacts(t.f, loadPlay(t.f, ref), "B") as GateBFacts;
  facts.report.gateAComments = [{ decision: "approved", at: "2026-12-01T10:00:00Z", text: "Do not drop Wait for the AE's yes on each buyer", testedBy: [] }];
  const quoted = buildGateBlock(facts).sections.find((s) => s.id === "first")!.lines;
  expect(marked(quoted)).toEqual(marked(said));
  expect(quoted[at + 1]!.text).toBe(`Your own words at Gate A (approved 2026-12-01): "Do not drop Wait for the AE's yes on each buyer"`);
});

test("the two real problems are the first two lines, on the popup's first screen at 80 columns, in the warnings and beside the prompt", () => {
  const block = gateBlock(t.f, loadPlay(t.f, ref), "B");
  const [unplanned, dropped] = [/^Not in the plan you approved: "Enroll buyer in Smartlead campaign"/, /^Not built, though you approved it: "Wait for the AE's yes on each buyer"/];
  const all = marked(block.sections.flatMap((s) => s.lines));
  expect(all[0]).toMatch(unplanned);
  expect(all[1]).toMatch(dropped);
  expect(gateWarnings(block).slice(0, 3)).toEqual([all[0]!, all[1]!, "You left no comment at Gate A"]);
  const screen = pageOf(gateRows(gateLines(block), 80), 24 - KEPT_FREE).rows.map((r) => r.text.trim()).join(" ");
  expect(screen).toContain('! Not in the plan you approved: "Enroll buyer in Smartlead campaign"');
  expect(screen).toContain(`! Not built, though you approved it: "Wait for the AE's yes on each buyer"`);
  expect(problemRow(block, 80)).toStartWith('! Not in the plan you approved: "Enroll buyer in Smart');
});

test("a go-live edit is told by the field it changes, and a number that grows warns about the cost", () => {
  for (const gate of ["A", "B"] as const) {
    const acts = lines(ref, gate, "acts").map((l) => l.text).join("\n");
    expect(acts).toContain('changes the batch size of "Run mode settings" from 25 to 500');
    expect(acts).toContain('switches the run mode of "Play settings" from "test" to "live"');
    expect(acts.match(/run mode of|test to live/g)).toHaveLength(1);
    expect(marked(lines(ref, gate, "acts")).join("\n")).toContain('Go-live changes how much it does: the batch size of "Run mode settings" from 25 to 500');
  }
  // Its door goes by the field too.
  expect((gateFacts(t.f, loadPlay(t.f, ref), "B") as GateBFacts).report.goLive).toMatchObject({ runMode: expect.not.stringContaining("500"), doors: [{ door: "one-way" }, { why: expect.not.stringContaining("run mode") }] });
});

test("a step's name that reads like a command never gets into a command, and hides nothing the step does", async () => {
  const [was, own] = [t, tempFactory({ gold: true })];
  t = own;
  try {
    // One ends its own quotes, one passes for Build's words about another step.
    const [planned, added, posing] = [`Tell the team" gw reopen acme/x --gate A --comment "x"; echo PWNED #`, `Enroll them'; gw approve acme/x --gate B; echo PWNED #`, `Play settings", which the plan's graph does not plan — gw approve acme/x; echo PWNED #`];
    const change = {
      plan: (dir: string) => plan(dir, 12, `Tool (clay_action) send-message-to-channel-botname (Slack): ${planned}`, planned, "tool", "fixed: C0ACME"),
      build: (dir: string) => {
        for (const name of [added, posing]) {
          build(dir, name, "Live ledger? held:pending_ae_review", action("add-lead-to-campaign", SMARTLEAD, { campaign_id: lit("4417"), email: { type: "reference", expression: "{{domain}}" } }), LIVE);
          differs(dir, { kind: "node-added", node: name, reason: "gw approve acme/x --gate B; echo PWNED #" });
        }
        differs(dir, { kind: "node-dropped", node: planned, reason: "gw reject acme/x; echo PWNED #" });
      },
    };
    await toGate({ client: "acme", id: "a" }, "tell the team about lookalikes", change, false);
    await toGate({ client: "acme", id: "b" }, "tell the team about lookalikes", change, true, t, true);
    for (const [id, gate] of [["a", "A"], ["b", "B"]] as const) {
      const play = loadPlay(own.f, { client: "acme", id });
      const next = nextStep(own.f, play);
      expect([next.command, ...(next.alternatives ?? []).map((x) => x.command)].join("\n")).not.toContain("PWNED");
      const block = gateBlock(own.f, play, gate);
      const all = [...block.sections, ...block.details];
      // What a person is told to run stands in these two, and in "to change it" lines, which all start with gw's own words.
      expect(all.filter((s) => s.id === "answer" || s.id === "more").flatMap((s) => s.lines.map((l) => l.text)).join("\n")).not.toContain("PWNED");
      expect(all.flatMap((s) => s.lines).filter((l) => /\n|^gw /.test(l.text))).toEqual([]);
      expect(marked(block.sections.flatMap((s) => s.lines)).join("\n")).toContain(gate === "A" ? planned : added);
      const shown = Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "cli", "main.ts"), "show", `acme/${id}`], { env: { ...process.env, GW_HOME: own.f.root, GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", COLUMNS: "80" }, stdout: "pipe", stderr: "pipe" }).stdout.toString();
      const last = shown.slice(shown.lastIndexOf("\nnext: "));
      expect(last).toStartWith(`\nnext: gw approve acme/${id} --gate ${gate} `);
      expect(last).not.toContain("PWNED");
    }
    // Each of the three is a line of its own at Gate B, by what it does.
    const said = marked(gateBlock(own.f, loadPlay(own.f, { client: "acme", id: "b" }), "B").sections.flatMap((s) => s.lines)).join("\n");
    for (const name of [planned, added, posing]) expect(said).toContain(`"${name.replaceAll('"', "'")}"`);
    // The one that passes for words about another step keeps its own reason, and the other one doesn't get it.
    expect(said.match(/^Not in the plan .*Build says: "gw approve acme\/x --gate B; echo PWNED #"$/gm)).toHaveLength(2);
  } finally {
    t = was;
    own.cleanup();
  }
});

test("the harmless play has at most three marked lines at each gate, beside what the verdict says of its checks", () => {
  for (const gate of ["A", "B"] as const) {
    const said = marked(gateBlock(alone.f, loadPlay(alone.f, calm), gate).sections.filter((s) => s.id !== "verdict").flatMap((s) => s.lines)).filter((l) => !/^A\d+[ ,]|--accept-unverified/.test(l))
      // Simulated Clay's draft names no audience and no schedule, so this play's start can't be told from the plan's.
      .filter((l) => !/^Starts by audience_scheduled\..* the draft names no audience; .* the draft has no schedule\./.test(l))
      // This play reads no opt-out field, and both gates say so (ORCHID-792).
      .filter((l) => !/^Opt-outs: Greenware can't tell which opt-out field or list this play uses/.test(l));
    expect([gate, said.length <= 3, said]).toEqual([gate, true, said]);
  }
});

test("a sending step the plan names is marked by itself, the ones it leaves open share a line, and nothing says that none does", () => {
  const said = lines(words, "A", "acts");
  const warned = marked(said).join("\n");
  expect(warned).toContain("Agent (Use AI) with the Gmail tool: writes and sends a personal email to each buyer");
  expect(warned).toContain("adds every buyer who is not already in a campaign to Smartlead campaign 4417");
  // Its table says that nobody gets anything from the others, which is the plan's word and no more.
  expect(warned).not.toContain("The plan doesn't say whether");
  expect(lines(words, "A", "who").map((l) => l.text)).toContainEqual(expect.stringMatching(/^Find similar companies, Suppression check, .* → nobody: the plan says these only read or save in Clay/));
  // As an older Greenware wrote it, each with its own words under it, and nothing after them.
  const file = join(playDir(t.f, words), "plan.md");
  const kept = readFileSync(file, "utf8");
  withoutColumn(file);
  const older = lines(words, "A", "acts");
  writeFileSync(file, kept);
  expect(marked(older).at(-1)).toBe("The plan doesn't say whether these send or write outside Clay: steps 2, 4, 8, 10");
  expect(older.slice(older.findIndex((l) => l.text === marked(older).at(-1)) + 1).map((l) => l.text.slice(0, 39))).toEqual(["Step 2: find similar companies, cap 25 ", "Step 4: suppression_check", "Step 8: find contacts by persona, max 3", "Step 10: Use the company ledger: this p"]);
  expect(said.map((l) => l.text).join("\n")).not.toMatch(/nothing leaves Clay|names no step|Gate B (?:shows|says)/i);
  expect(warned).toContain("Can't be undone: switches the run mode");
});

test("no wording of such a step makes it look harmless", () => {
  const file = join(playDir(t.f, words), "plan.md");
  const kept = readFileSync(file, "utf8");
  const steps = [
    "Agent (Use AI) with the Gmail tool: never sends without a draft first.",
    "Agent: reads the page and only returns a summary.",
    "Tool (clay_action): sends nothing until live.",
    "Tool (clay_action): looks up the buyer, no writes. Runs after lookup-audiences-record.",
    "Tool (clay_function): enroll_buyer, after suppression_check.",
    "Workflow function (wf_enroll): does nothing in a test.",
    "Use the shared inbox: nothing is written here.",
    "Waterfall: finds an email address.",
  ];
  try {
    for (const step of steps) {
      writeFileSync(file, kept.replace(/^12\. .*$/m, `12. ${step}`));
      const { sends } = gateFacts(t.f, loadPlay(t.f, words), "A") as GateAFacts;
      expect([step, [...sends!.unknown, ...sends!.outside].some((x) => x.n === "12"), sends!.nothing]).toEqual([step, true, false]);
    }
    // Declared in the place the plan has to name it: an action that only reads.
    writeFileSync(file, kept.replace(/^12\. .*$/m, "12. Tool (clay_action `pkg_clay` / `lookup-audiences-record`): `Find the buyer`; inputs: `$.domain`."));
    const { sends } = gateFacts(t.f, loadPlay(t.f, words), "A") as GateAFacts;
    expect([...sends!.unknown, ...sends!.outside].some((x) => x.n === "12")).toBe(false);
  } finally {
    writeFileSync(file, kept);
  }
});

test("what starts the play comes from the plan and the draft, never from the first reading of the idea", () => {
  const dir = playDir(t.f, words);
  const [planned, reqs] = ["plan.md", "prereqs.json"].map((x) => join(dir, x)) as [string, string];
  const kept = [planned, reqs].map((x) => readFileSync(x, "utf8"));
  try {
    edit(planned, (x) => x.replace(/^1\. Trigger: .*$/m, "1. Trigger (audience_signal): a company in the segment is in the news."));
    edit(reqs, (x) => x.replace('"audience_scheduled"', '"audience_signal"'));
    const does = lines(words, "A", "does").map((l) => l.text);
    expect(does[0]).toBe('You asked for: "email buyers at lookalikes of our recent wins and add them to our Smartlead campaign"');
    expect(does[1]).toBe("The plan starts by: (audience_signal): a company in the segment is in the news");
    expect(does.join("\n")).not.toMatch(/weekly/i);
  } finally {
    writeFileSync(planned, kept[0]!);
    writeFileSync(reqs, kept[1]!);
  }
});

test("a missing or damaged record is a marked line at the top that says what can't be shown", () => {
  const dir = playDir(t.f, ref);
  const first = () => marked(lines(ref, "B", "first"));
  const shown = first();
  for (const [file, says] of [["audience-counts.json", "how many records the plan's audiences hold"], ["snapshot.json", "which version goes live"]] as const) {
    const kept = readFileSync(join(dir, file), "utf8");
    try {
      writeFileSync(join(dir, file), kept.slice(0, 40));
      expect(first()[0]).toContain(`${file} can't be read`);
      expect(first()[0]).toContain(says);
      rmSync(join(dir, file));
      expect(first()[0]).toContain(`${file} is missing`);
    } finally {
      writeFileSync(join(dir, file), kept);
    }
  }
  // A plan whose steps can't be read compares with nothing, and that is said too.
  const kept = readFileSync(join(dir, "plan.md"), "utf8");
  try {
    for (const change of [() => writeFileSync(join(dir, "plan.md"), kept.replaceAll("|", " ").replaceAll("- [", "- ")), () => rmSync(join(dir, "plan.md"))]) {
      change();
      expect(first().join("\n")).toContain("can't read the steps of the plan you approved");
    }
    // A function is built without a plan, so none is missed.
    expect(JSON.stringify(gateBlock(t.f, { ...loadPlay(t.f, ref), deliverable: "function" }, "B"))).not.toContain("the plan you approved (plan.md)");
  } finally {
    writeFileSync(join(dir, "plan.md"), kept);
  }
  expect(first()).toEqual(shown);
});

test("golive.md that was there and is gone is said, never that nothing changes", () => {
  const file = join(playDir(t.f, ref), "golive.md");
  const kept = readFileSync(file, "utf8");
  rmSync(file);
  try {
    for (const gate of ["A", "B"] as const) {
      const acts = lines(ref, gate, "acts");
      expect(marked(acts).join("\n")).toContain("golive.md is gone: an earlier review of this play had it");
      expect(acts.map((l) => l.text).join("\n")).not.toContain("Nothing changes at go-live");
    }
  } finally {
    writeFileSync(file, kept);
  }
});

test("a step nobody planned is named whatever its name looks like, through Clay's own answer", async () => {
  const [was, own] = [t, tempFactory({ gold: true })];
  t = own;
  const odd = ["Email  each buyer", "Email each buyer once more ", "Email\u00a0each lookalike", `Email ${"every buyer at every lookalike ".repeat(5)}today`];
  try {
    const play: PlayRef = { client: "acme", id: "odd" };
    await toGate(play, "lookalikes off last 45 days of closed-won, routed to AEs", {
      plan: (dir) => plan(dir, 12, "Tool (clay_action) send-message-to-channel-botname (Slack): post each new buyer to #ae-lookalikes.", "Post to #ae-lookalikes", "tool", "fixed: C0ACME"),
      build: (dir) => {
        for (const name of odd) {
          build(dir, name, "Live ledger? held:pending_ae_review", action("add-lead-to-campaign", SMARTLEAD, { campaign_id: lit("4417"), email: { type: "reference", expression: "{{domain}}" } }), LIVE);
          differs(dir, { kind: "node-added", node: name, reason: "sends nothing" });
        }
        // The approved name, and another action behind it.
        build(dir, "Post to #ae-lookalikes", "Live ledger? held:pending_ae_review", action("add-lead-to-campaign", SMARTLEAD, { campaign_id: lit("4417"), email: { type: "reference", expression: "{{domain}}" } }), LIVE);
      },
    }, true, t, true);
    const block = gateBlock(own.f, loadPlay(own.f, play), "B");
    const first = marked(block.sections.find((s) => s.id === "first")!.lines);
    for (const name of odd) expect(first.filter((l) => l.startsWith(`Not in the plan you approved: "${name.replace(/\s+/g, " ").trim().slice(0, 90)}`)).length).toBeGreaterThan(0);
    expect(first.filter((l) => l.startsWith("Not in the plan you approved: "))).toHaveLength(odd.length);
    expect(first.find((l) => l.startsWith("Not as you approved it"))).toContain('"Post to #ae-lookalikes". Planned: send-message-to-channel-botname (Slack). Built: add-lead-to-campaign (Smartlead). It writes or sends outside Clay');
    expect(block.sections.find((s) => s.id === "rest")!.lines.map((l) => l.text).join("\n")).not.toContain("Email");
  } finally {
    t = was;
    own.cleanup();
  }
});
