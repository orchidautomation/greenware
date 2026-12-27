/**
 * A person with no past results says so at Gate A in one of a few whole sentences (ORCHID-756): that is the reason the
 * data is missing, kept as typed and shown at Gate B. Every other wording approves nothing, and the refusal prints the
 * command that goes ahead without the data.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { parseArgs, SPECS } from "../src/cli/args.ts";
import { approvalSteps } from "../src/core/approval-steps.ts";
import { advance } from "../src/core/engine.ts";
import { renderDecisions } from "../src/core/gate-decisions.ts";
import { approvalWords, decideGate, gateBCoverage, type GateDecision, loadApproval, reviewGate, setAside } from "../src/core/gates.ts";
import { saysNoPastResults } from "../src/core/no-data.ts";
import { loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { gateBReport, gateBLines } from "../src/core/review.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { App } from "../src/tui/App.tsx";
import { approveShown, cutShort, factoryAtGateA, type TempFactory } from "./helpers.ts";

setDefaultTimeout(90_000);
const P: PlayRef = { client: "acme", id: "p-01" };
let t: TempFactory;
afterEach(() => t?.cleanup());

/** They say that the person has none, and nothing else but yes, approve or go ahead. */
const TAKEN = [
  "We have no past results", "we have no past results.", "I have no past results", "The client has no past results", "We have no past results yet", "We have no checked list of past results", "We have no historical data",
  "We don't have any past results", "we don't have past results", "we don’t have historical data", "we dont have past results", "We do not have any historical results", "I don't have a list of past results", "We don't have a checked list of past results", "The client doesn't have any past results", "We haven't got any past results", "We don't have previous results",
  "no past results", "No past results!", "No past results yet", "No historical data yet", "no list of past results", "There are no past results", "There are no past results yet", "There is no historical data",
  "We have no past results, go ahead", "We have no past results. Go ahead.", "We have no past results so go ahead", "Go ahead, we have no past results", "Yes, go ahead. We have no past results.", "Yes, we have no past results", "yes we have no past results", "No past results, approve", "Approve: no past results", "No past results; go ahead",
];
/** Said about something else, or an objection, a limit, a wait, a question, a condition: gw doesn't judge which. */
const REFUSED = [
  // The review's own (#390): each of these approved the plan.
  "I don't want this", "We don't want it", "We can't share this", "We can't offer this", "I can't get this", "We don't want the export", "go ahead without the export", "We don't want historical data", "go ahead without the reference list",
  // Can't share, don't want, don't need, and "without …" never count by themselves.
  "We can't share past results", "I can't give you that", "We don't want past results", "We don't need past results", "We don't require past results", "We don't need it", "go ahead without past results", "go ahead without it", "Go ahead without the past results", "Carry on without it", "please go on without it", "without it", "without past results", "We can do without past results", "I'm fine without it", "Skip the check against past results", "build it without it",
  // "It" and "the list" can be anything on Gate A's list.
  "We don't have it", "We don't have that list", "I don't have one", "We don't have any", "We have none", "no data", "no such list", "We don't have it yet", "I don't have the file", "That list doesn't exist", "We don't have a list to check against", "no historical outcomes at the moment",
  "what list?", "what list", "Which results do you mean?", "do we need past results?", "We have no past results?", "why do you need it", "where do I put the file", "wait", "not yet", "don't go ahead without it", "hold off until we have it", "We don't have it yet, wait for Dana",
  "Go ahead without it but skip EMEA", "go ahead without EMEA", "go ahead without past customers", "without customer accounts", "go ahead without the enrichment step", "We have no budget", "we don't have approval", "We don't have it, ask Dana", "We have past results", "I'll send the list tomorrow", "go ahead without it once legal signs",
  "no", "none", "nothing", "skip it", "leave it out", "publish without it", "We don't have consent", "no deals", "only US", "maybe go ahead without it", "no emails without it", "no list no launch",
  "No. We have no past results", "No, past results", "we have no past results in EMEA", "we have no past results but we will on Monday", "I think we have no past results", "we have no past customers", "go ahead without old records",
];
/** What turns a sentence that is taken into another one. */
const TURNED: ((s: string) => string)[] = [
  (s) => `${s}, and we don't want them`, (s) => `we don't want this, ${s}`, (s) => `not ${s}`, (s) => `${s}, not yet`, (s) => `${s} but skip EMEA`, (s) => `${s}, but wait`, (s) => `${s} except in EMEA`, (s) => `${s}, except for 2024`,
  (s) => `${s}. We can't share them`, (s) => `${s}, so ask Dana`, (s) => `${s} and no budget`, (s) => `${s}; but skip EMEA`, (s) => `${s}\nonly US`, (s) => `${s}, no deals`, (s) => `if ${s}`, (s) => `${s} for now`, (s) => `${s}?`,
];

const approve = (d: Partial<GateDecision>) => decideGate(t.f, P, { gate: "A", decision: "approved", ...d });
const refusal = (d: Partial<GateDecision>): string => {
  try {
    approve(d);
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};
/** One more thing on Gate A's list: a decision only the person can make. */
function withDecision(): void {
  const dir = playDir(t.f, P);
  const file = join(dir, "prereqs.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), decisions: [{ id: "cap", question: "Keep the cap of 25 per seed?", recommended: "keep", options: [{ id: "keep", action: "approve", what: "Keep 25" }, { id: "ten", action: "approve", what: "Cap at 10" }] }] }));
  renderDecisions(dir, "workflow");
}

/** The command a refusal prints for going ahead without the data, as a shell passes it on. */
function printedGo(message: string): Partial<GateDecision> {
  const line = /goes ahead without them: (gw approve [\s\S]*?)(?:\. To send it back[\s\S]*)?$/.exec(message)?.[1];
  expect([message, typeof line]).toEqual([message, "string"]);
  const [ref, ...argv] = Bun.spawnSync(["bash", "-c", `gw() { printf '%s\\0' "$@"; }\n${line}`]).stdout.toString().split("\0").slice(1, -1);
  expect(ref).toBe("acme/p-01");
  const p = parseArgs("approve", SPECS.approve!, [ref!, ...argv]);
  return { comment: p.str("comment"), waiveGold: p.str("waive-gold"), expectedArtifactHash: p.str("expect") };
}

describe("taken: the play goes on, with exactly what they typed on record", () => {
  // Several at a time: each needs a play of its own.
  for (let i = 0; i < TAKEN.length; i += 12) {
    test(TAKEN.slice(i, i + 12).join(" | "), async () => {
      for (const words of TAKEN.slice(i, i + 12)) {
        t = await factoryAtGateA(false);
        reviewGate(t.f, P, "A");
        const approval = approve({ comment: words });
        expect([words, approval.waiveGold]).toEqual([words, words.split(";")[0]!]);
        expect(approval.missingGold).toEqual(["A2"]);
        expect(loadPlay(t.f, P)).toMatchObject({ stage: "build", status: "ready" });
        t.cleanup();
      }
    });
  }
});

describe("asked back once: nothing is approved, and the command it prints goes ahead without the data", () => {
  for (let i = 0; i < REFUSED.length; i += 14) {
    test(REFUSED.slice(i, i + 14).join(" | "), async () => {
      for (const words of REFUSED.slice(i, i + 14)) {
        t = await factoryAtGateA(false);
        const before = JSON.stringify(loadPlay(t.f, P));
        expect([words, saysNoPastResults(words)]).toEqual([words, false]);
        const e = refusal({ comment: words });
        expect(e).toStartWith("Nothing was approved");
        expect(e).toContain('This plan would check itself against a list of past results (A2), and none is on file. If you have none, say so: type "We have no past results".');
        expect(e).toContain("gw reject acme/p-01 --gate A");
        expect(JSON.stringify(loadPlay(t.f, P))).toBe(before);
        expect(existsSync(join(playDir(t.f, P), "approvals", "gate-a.json"))).toBe(false);
        const go = printedGo(e);
        expect(go.expectedArtifactHash).toBe(reviewGate(t.f, P, "A").hash);
        // gw's own words for it, never a reason they didn't give.
        expect(go.waiveGold).toBe("Going ahead without past results");
        expect(existsSync(join(playDir(t.f, P), "approvals", "gate-a.json"))).toBe(false);
        expect(approve(go).waiveGold).toBe(go.waiveGold);
        t.cleanup();
      }
    });
  }
});

test("what comes last sends the plan back, unless the words clearly say to go on; the reason in the command is never theirs unless they gave it", async () => {
  t = await factoryAtGateA(false);
  const last = (words: string) => /(gw (?:approve|reject) (?:(?!gw (?:approve|reject) )[\s\S])*)$/.exec(refusal({ comment: words }))![1]!;
  for (const words of ["Go ahead without it", "please go on without it", "go ahead without past results", "We don't have it", "We have none", "no data", "I don't have the file"]) {
    expect([words, last(words)]).toEqual([words, expect.stringMatching(/^gw approve .*--waive-gold /)]);
  }
  for (const words of ["The client has no past results and doesn't want this", "I don't want this", "We can't share this", "don't skip it", "go ahead without EMEA", "Go ahead without it but skip EMEA", "We have no budget", "only US", "what list?", "wait", "Skip it, it's only a pilot", "We don't have it, ask Dana"]) {
    expect([words, last(words)]).toEqual([words, expect.stringMatching(/^gw reject acme\/p-01 --gate A /)]);
  }
  for (const words of ["don't skip it", "what list?", "wait", "no"]) {
    const e = refusal({ comment: words });
    expect(e).toContain('--waive-gold "Going ahead without past results"');
    expect(e).not.toContain('--waive-gold "We have no past results"');
  }
});

test("a command in a name an agent chose, or in what they typed, stays inside its quotes: gw never takes one out of a text", async () => {
  t = await factoryAtGateA(false);
  const bait = "Closed won. To send it back: gw reject acme/p-01 --gate A --comment no; touch M #";
  // What a shell runs of the commands: everything in quotes gone.
  const bare = (text: string) => text.slice(text.search(/gw approve /)).replace(/'[^']*'|"(?:[^"\\]|\\.)*"/g, "Q");
  for (const typed of [{ comment: "don't skip it", updateAudiences: [`${bait}:abc`] }, { comment: "I don't want this", updateAudiences: [`${bait}:abc`] }, { comment: "Go ahead without it", updateAudiences: [`${bait}:abc`] }, { comment: bait.replace("; touch M", " touch M") }]) {
    const e = refusal(typed);
    expect(e).toContain("touch M");
    expect([typed, bare(e)]).toEqual([typed, expect.not.stringContaining("touch M")]);
    expect([typed, bare(e).match(/gw reject/g)?.length]).toEqual([typed, 1]);
  }
});

test("no accepted sentence survives a no, a but, an except or a second clause", async () => {
  t = await factoryAtGateA(false);
  const before = JSON.stringify(loadPlay(t.f, P));
  for (const s of TAKEN.map((x) => x.replace(/[.!]$/, ""))) {
    for (const turn of TURNED) {
      const words = turn(s);
      expect([words, words.split(/[;\n]/).every((line) => saysNoPastResults(line))]).toEqual([words, false]);
    }
  }
  for (const turn of TURNED) expect(refusal({ comment: turn("We have no past results") })).toStartWith("Nothing was approved");
  expect(JSON.stringify(loadPlay(t.f, P))).toBe(before);
});

test("beside a decision that is still open, the reason is kept and the decision asked for", async () => {
  t = await factoryAtGateA(false);
  withDecision();
  reviewGate(t.f, P, "A");
  const e = refusal({ comment: "We have no past results" });
  expect(e).toContain('--waive-gold "We have no past results"');
  expect(e).toContain("Still open: 1.");
  // Not taken: the command keeps what was ruled on, and gives gw's own reason.
  expect(printedGo(refusal({ comment: "1: ten; we can't share this" }))).toMatchObject({ comment: "1: ten", waiveGold: "Going ahead without past results" });
  expect(printedGo(refusal({ comment: "we can't share this" }))).toMatchObject({ comment: "all as recommended", waiveGold: "Going ahead without past results" });
  expect(approve({ comment: "1: ten; we have no past results" })).toMatchObject({ waiveGold: "we have no past results", comment: "1: ten" });
});

test("a plain yes is still no word about the data, and nothing typed is none either", async () => {
  for (const comment of ["ok", undefined]) {
    t = await factoryAtGateA(false);
    // Not shown that the data is missing, a yes covers nothing.
    expect(refusal({ comment })).toContain("no gold data: A2");
    const approval = approveShown(t.f, P, { comment });
    expect(approval.waiveGold).toBeUndefined();
    expect(approval.acceptedByYes?.[0]?.kind).toBe("gold");
    t.cleanup();
  }
});

test("their word about the data is a yes to nothing else: a risk they weren't shown comes first, and the command keeps what they said", async () => {
  t = await factoryAtGateA(false);
  const file = join(playDir(t.f, P), "prereqs.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), risks: [{ effect: "nothing_found", what: "No won deal is newer than 45 days", youCan: "Ask for a longer window" }] }));
  const e = refusal({ comment: "We have no past results" });
  expect(e).toContain("so nothing was approved");
  expect(e).toContain("No won deal is newer than 45 days");
  // Nobody was shown this review yet, so it is printed whole beside the command that approves it.
  expect(e).toContain("You haven't been shown this review yet.\nThe review now:\n");
  const hash = reviewGate(t.f, P, "A").hash;
  expect(e).toContain(`--waive-gold "We have no past results" --expect ${hash} --confirm `);
  expect(existsSync(join(playDir(t.f, P), "approvals", "gate-a.json"))).toBe(false);
  expect(approve({ waiveGold: "We have no past results", expectedArtifactHash: hash, confirmed: /--confirm (\w+)/.exec(e)![1] })).toMatchObject({ waiveGold: "We have no past results" });
});

test("a refusal prints what a yes covers, because its commands carry the hash", async () => {
  t = await factoryAtGateA(false);
  const e = refusal({ comment: "Go ahead without it" });
  expect(e).toContain("You haven't been shown this review yet.\nThe review now:\n");
  expect(e.slice(e.indexOf("YOUR ANSWER"))).toContain("no gold data: A2");
  // Beside the hash of a list they read, it isn't said again.
  expect(refusal({ comment: "Go ahead without it", expectedArtifactHash: reviewGate(t.f, P, "A").hash })).not.toMatch(/also covers this|The review now:/);
  // On a list that has changed since, their words are not read at all.
  expect(refusal({ comment: "We have no past results", expectedArtifactHash: "0".repeat(64) })).toContain("Gate A changed since you reviewed it");
});

test("the same words where the client has past results are no waiver", async () => {
  t = await factoryAtGateA(true);
  const e = refusal({ comment: "We have no past results" });
  expect(e).toContain("isn't a plain yes");
  expect(e).not.toContain("none is on file");
});

test("--waive-gold shows any reason back and takes it on a second yes; gw's own reason says only what the person does", async () => {
  t = await factoryAtGateA(false);
  reviewGate(t.f, P, "A");
  for (const words of ["what list?", "wait", "no", "hold off until we have it", "Only 3 deals so far", "We have no past results"]) expect(refusal({ waiveGold: words })).toStartWith(`Nothing was approved yet. This is your reason: --waive-gold "${words}"`);
  expect(refusal({ waiveGold: "ok" })).toContain("needs more than an acknowledgement");
  // The command gw prints beside an objection puts no claim in the person's name.
  expect(refusal({ comment: "wait, Sam is exporting the list" })).toContain('--waive-gold "Going ahead without past results"');
  // Beside a reason in the flag, the words in the comment are kept too.
  expect(approve({ waiveGold: "Pilot", confirmed: ["Pilot"], comment: "We have no past results; go ahead" }).waiveGold).toBe("Pilot; We have no past results");
});

test("Gate B shows it, on every surface, and still asks for its own reason", async () => {
  t = await factoryAtGateA(false);
  reviewGate(t.f, P, "A");
  const said: string[] = [];
  approve({ comment: "We have no checked list of past results", report: (line) => said.push(line) });
  expect(said.join("\n")).toContain('in your words: "We have no checked list of past results"');
  const play = await advance(t.f, P, { runner: new ScriptedRunner("lookalikes") });
  expect(play.stage).toBe("gate_b");
  const line = 'ot checked against past results, because "We have no checked list of past results" (A2)';
  expect(play.statusMessage).toContain(line);
  expect(gateBLines(gateBReport(t.f, play)).map((l) => l.text).join("\n")).toContain(line);
  expect(approvalSteps(t.f, play, "B").flatMap((s) => s.lines).join("\n")).toContain(line);
  expect(() => decideGate(t.f, P, { gate: "B", decision: "approved", ackNoStandards: true })).toThrow("--accept-unverified");
});

test("gw's own words for it read as what the person did, not as their reason", async () => {
  t = await factoryAtGateA(false);
  approveShown(t.f, P, { waiveGold: "Going ahead without past results" });
  const play = await advance(t.f, P, { runner: new ScriptedRunner("lookalikes") });
  for (const text of [play.statusMessage!, gateBLines(gateBReport(t.f, play)).map((l) => l.text).join("\n"), approvalSteps(t.f, play, "B").flatMap((s) => s.lines).join("\n")]) {
    expect(text).toContain("ot checked, because you went ahead without past results (A2)");
    expect(text).not.toContain('because "Going ahead');
  }
});

test("Gate B says it only of the checks whose data was missing: another one's own result is shown", async () => {
  t = await factoryAtGateA(false);
  const dir = playDir(t.f, P);
  const edit = (file: string, change: (x: any) => any) => writeFileSync(join(dir, file), JSON.stringify(change(JSON.parse(readFileSync(join(dir, file), "utf8")))));
  const gold = (name: string) => join(t.f.root, "clients", "acme", "gold", name);
  const holdout = JSON.parse(readFileSync(join(dir, "contract.json"), "utf8")).assertions.find((a: { id: string }) => a.id === "A2");
  // A2 has no data. A8 and A9 have theirs.
  const text = (x: object, name: string) => JSON.parse(JSON.stringify(x).replaceAll("closed_won.csv", name));
  edit("contract.json", (c) => ({ ...c, assertions: [...c.assertions, { ...text(holdout, "failed_one.csv"), id: "A8" }, { ...text(holdout, "thin_one.csv"), id: "A9" }] }));
  for (const name of ["failed_one.csv", "thin_one.csv"]) writeFileSync(gold(name), "domain,close_date\nnorthwind.example,2026-11-01\n");
  const approval = approveShown(t.f, P, { comment: "We have no past results" });
  expect(approval.missingGold).toEqual(["A2"]);
  const evidence = "3 of 40 deals matched";
  writeFileSync(join(dir, "verification.json"), JSON.stringify({ snapshotId: "snap_1", verdicts: [{ id: "A1", status: "passed", evidence: "ok" }, { id: "A2", status: "unverified", evidence: "no data" }, { id: "A8", status: "failed", evidence: "0 of 40 matched" }, { id: "A9", status: "unverified", evidence }] }));
  expect(gateBCoverage(t.f, P)).toMatchObject({ notChecked: { ids: ["A2"], because: "We have no past results" }, waivedHoldoutIds: ["A2"], failedIds: ["A8"], unverifiedHoldouts: [{ id: "A9", evidence }], requiresAcceptance: true, requiresFailedAcceptance: true });
  // Its data came in before Verify, and the check ran: that result counts too.
  writeFileSync(gold("closed_won.csv"), "domain,close_date\nnorthwind.example,2026-11-01\n");
  expect(gateBCoverage(t.f, P)).toMatchObject({ notChecked: null, waivedHoldoutIds: [], unverifiedHoldouts: [{ id: "A2", evidence: "no data" }, { id: "A9", evidence }], requiresAcceptance: true });
});

test("approved with no reason, Gate B shows what else was written at Gate A", async () => {
  for (const [d, shown] of [
    [{ comment: setAside("Skip it, it's only a pilot"), asIs: [setAside("Skip it, it's only a pilot")] }, "Skip it, it's only a pilot"],
    [{ comment: "Skip it, it's only a pilot", asIs: true }, "Skip it, it's only a pilot"],
    [{ comment: "ok" }, null],
    [{}, null],
  ] as [Partial<GateDecision>, string | null][]) {
    t = await factoryAtGateA(false);
    expect(approveShown(t.f, P, d).waiveGold).toBeUndefined();
    const play = await advance(t.f, P, { runner: new ScriptedRunner("lookalikes") });
    expect(play.stage).toBe("gate_b");
    const line = `ot checked against past results: Gate A was approved with no reason given. Written there: "${shown}" (A2)`;
    for (const text of [play.statusMessage!, gateBLines(gateBReport(t.f, play)).map((l) => l.text).join("\n"), approvalSteps(t.f, play, "B").flatMap((s) => s.lines).join("\n")]) {
      if (shown) expect(text).toContain(line);
      else expect(text).not.toContain("ot checked against past results");
    }
    t.cleanup();
  }
});

describe("the popup and the board", () => {
  const popup = async (...replies: string[]): Promise<string> => {
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      await gatesPopup(t.f, { asker: { question: async (q) => (lines.push(q), replies.shift() ?? null), close() {} } });
    } finally {
      console.log = log;
    }
    return lines.join(" ").replace(/\u001b\[[0-9;]*m/g, "").replace(/\s+/g, " ");
  };
  const board = async (...replies: string[]): Promise<string> => {
    const s = await testRender(() => <App factory={t.f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 230, height: 60 });
    let said = "";
    const draw = async () => {
      for (let i = 0; i < 3; i++) await s.renderOnce();
      said += ` ${s.captureCharFrame()}`;
    };
    try {
      await draw();
      s.mockInput.pressKey("a");
      await draw();
      for (const text of replies) {
        await s.mockInput.typeText(text);
        s.mockInput.pressEnter();
        await draw();
      }
    } finally {
      s.renderer.destroy();
    }
    return said.replace(/[│┃\s]+/g, " ");
  };
  for (const [where, on] of [["popup", popup], ["board", board]] as const) {
    test(`${where}: said, read back, and approved with approve`, async () => {
      t = await factoryAtGateA(false);
      const said = await on("We have no checked list of past results", "approve");
      expect(said).toContain("it goes ahead without them, and Gate B says why");
      expect(loadApproval(t.f, P, "A")).toMatchObject({ decision: "approved", waiveGold: "We have no checked list of past results" });
    });
    test(`${where}: an objection approves nothing, and says what to type`, async () => {
      t = await factoryAtGateA(false);
      const said = await on("I don't want this", "We have no past results", "approve");
      expect(said).toContain('type "We have no past results"');
      expect(loadApproval(t.f, P, "A")).toMatchObject({ decision: "approved", waiveGold: "We have no past results" });
    });
    test(`${where}: words set aside with approve are on Gate B, not as a reason`, async () => {
      t = await factoryAtGateA(false);
      await on("Skip it, it's only a pilot", "approve");
      expect(loadApproval(t.f, P, "A")).toMatchObject({ decision: "approved", comment: setAside("Skip it, it's only a pilot") });
      expect(loadApproval(t.f, P, "A")!.waiveGold).toBeUndefined();
      expect((await advance(t.f, P, { runner: new ScriptedRunner("lookalikes") })).statusMessage).toContain('Written there: "Skip it, it\'s only a pilot" (A2)');
    });
    test(`${where}: and with nothing typed after it, the gate stays open`, async () => {
      t = await factoryAtGateA(false);
      await on("I don't want this");
      expect(existsSync(join(playDir(t.f, P), "approvals", "gate-a.json"))).toBe(false);
    });
  }
});

test("what the preview says is what the approval does", async () => {
  t = await factoryAtGateA(false);
  expect(approvalWords(t.f, loadPlay(t.f, P), "A", "No past results yet")).toMatchObject({ comment: "No past results yet", open: [] });
});

test("an approval gw was killed while applying is finished with the same words as its reason, given once", async () => {
  t = await factoryAtGateA(false);
  const { play, given, resumed } = await cutShort(t.f, P, () => approveShown(t.f, P, { comment: "We have no past results, go ahead", waiveGold: "The client only started in May", confirmed: ["The client only started in May"] }));
  expect(given).toMatchObject({ waiveGold: "The client only started in May; We have no past results, go ahead", missingGold: [expect.any(String)] });
  expect(given.comment).toBeUndefined();
  expect(resumed).toEqual(given);
  expect(play).toMatchObject({ stage: "build", status: "ready" });
});
