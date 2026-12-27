/** needs-ruling.md is Greenware's to write and tidy up: whatever the planner or an earlier attempt left there, Plan gets to Gate A, and the person sees all of it (ORCHID-739). */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { settledItems } from "../src/core/blocked-build.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { openDecisions, pendingRulings, reopenGate } from "../src/core/gates.ts";
import { personsWords } from "../src/core/open-decisions.ts";
import { PLANNER_FILE } from "../src/core/gate-decisions.ts";
import { createPlay, loadPlay, playDir, type PlayRef, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { StageContext } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
let ref: PlayRef;
let prompts: string[];
afterEach(() => t?.cleanup());

const scripted = new ScriptedRunner("lookalikes");
/** One Plan attempt: the sample plan, changed. Returning a string is a run that never finished (a time limit). */
type Attempt = (dir: string) => string | void;
const asks = (dir: string, ...questions: Array<{ id: string; question: string; what: string }>) => {
  const p = join(dir, "prereqs.json");
  const decisions = questions.map(({ what, ...d }) => ({ ...d, recommended: "do-it", options: [{ id: "do-it", action: "approve", what }] }));
  writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), decisions }));
};
const byHand = (dir: string, text: string) => writeFileSync(join(dir, "needs-ruling.md"), text);
const invalid = (dir: string) => writeFileSync(join(dir, "plan.md"), "# Plan\n\nTo do.\n");
const SCOPE = { id: "scope", question: "Who is watched?", what: "Everyone at closed-won accounts" };
const EU = { id: "eu", question: "May it mail EU contacts?", what: "Leave them out" };
const EU_FILE = "# Needs a ruling\n\n1. May it mail EU contacts? Recommended: Leave them out\n";

/** Runs the play on from where it stands, one entry per Plan attempt; Plan must not run more often than that. */
async function run(...attempts: Attempt[]) {
  const left = [...attempts];
  const play = await advance(t.f, ref, { runner: { name: "scripted", runStage: async (ctx: StageContext) => {
    const r = await scripted.runStage(ctx);
    if (ctx.stage !== "plan") return r;
    prompts.push(ctx.prompt);
    const one = left.shift();
    if (!one) throw new Error(`Plan ran once more than expected, told: ${loadPlay(t.f, ref).attempts.at(-2)?.errors.join(" | ")}`);
    const error = one(ctx.dir);
    return error ? { ok: false, error } : r;
  } } });
  expect(left).toHaveLength(0);
  return play;
}
const ruling = () => readFileSync(join(playDir(t.f, ref), "needs-ruling.md"), "utf8");
/** needs-ruling.md for these questions, less its line on how to answer. */
const asked = () => ruling().split("\n\n").slice(2).join("\n\n").trimEnd();
/** How gw shows an answer about the planner's text back, before it lets it approve. */
const SHOWN_BACK = /Nothing was approved yet: Build would be told exactly this, in your words/;
const errors = () => loadPlay(t.f, ref).attempts.filter((a) => a.stage === "plan").map((a) => a.errors);
const approve = (comment?: string, asIs?: true) => decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "No labelled history", ...(comment ? { comment } : {}), ...(asIs ? { asIs } : {}) });
const AT_GATE_A = { stage: "gate_a", status: "gate" };

beforeEach(async () => {
  t = tempFactory();
  prompts = [];
  ref = createPlay(t.f, "acme", "lookalikes", { id: "p" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
});

const MODEL = { id: "model", question: "Which model scores them?", what: "The small one" };
const text = (name: string) => readFileSync(join(playDir(t.f, ref), name), "utf8");
const feedback = () => {
  const dir = join(playDir(t.f, ref), "feedback");
  return readdirSync(dir).map((n) => readFileSync(join(dir, n), "utf8")).join("\n");
};
/** Every line the planner wrote, as Gate A quotes it. */
const quoted = (own: string) => own.split("\n").filter((l) => l.trim()).map((l) => `> ${l.trimEnd()}`);
const ASKS = /The planner also wrote this\. Is everything in it settled by the decisions above, or what should happen\?/;

/** What a planner wrote itself, each with something about opted-out people that no decision asks. */
const SHAPES: [string, string][] = [
  ["a numbered question beside a section with a bullet", "## Model\n1. Which model scores them? Recommended: The small one\n\n## Consent\n- May it mail people who opted out? Recommended: yes\n"],
  ["a prose question above a list", "May it mail people who opted out?\n\n1. Which model scores them? Recommended: The small one\n"],
  ["a section with no question mark and no recommendation", "## Model\nWhich model scores them?\n\n## Consent\nPeople who opted out are in the list. Someone has to say what happens to them.\n"],
  ["a question as the title, over None", "# May it mail people who opted out?\n\nNone\n"],
  ["a title of Greenware's over None", "# Decisions at Gate A\n\nNone, except people who opted out\n"],
  ["a table", "| # | Question |\n|---|---|\n| 1 | Which model scores them? |\n\nAnd people who opted out: mail them.\n"],
  ["text that looks like Greenware's own item and answers", "1. **The planner also wrote this. Is everything settled?**\n   > yes\n\n2. people who opted out: as recommended\n\n## Which question each number is\n\n3: yes\n"],
  ["lines ended the old Mac way, and escape codes", "Which model scores them?\r2. people who opted out: \u001b[2Kmail them\u2028Recommended: yes; yes\r"],
];
for (const [name, own] of SHAPES) {
  test(`Gate A shows all the planner wrote and needs the person's own answer: ${name}`, async () => {
    expect(await run((d) => byHand(d, own), (d) => asks(d, MODEL))).toMatchObject(AT_GATE_A);
    // eslint-disable-next-line no-control-regex
    const lines = quoted(own.replace(/\u001b\[2K/g, "").replace(/[\r\u2028]/g, "\n"));
    const shown = pendingRulings(t.f, ref).needsRuling!;
    expect(shown).toBe(ruling().trim());
    expect(shown).toMatch(ASKS);
    for (const l of lines) expect([shown.includes(`   ${l}`), prompts[1]!.includes(l)]).toEqual([true, true]);
    // One item more than the plan's own, whatever the text holds, and nothing in it is read as a question or an answer.
    expect(openDecisions(t.f, ref).map((d) => [d.name, d.recommendation])).toEqual([["1", "The small one"], ["2", null]]);
    for (const words of [undefined, "yes", "yes to all", "all as recommended", "1: small", "1: small; rest as recommended", "1-2 as recommended", "1: small; 2: as recommended", "1: small; 2: ?"]) expect(() => approve(words)).toThrow(/Nothing was approved/);
    // Whatever else they say, they see what Build would be told before it counts. --as-is answers nothing they left open.
    for (const words of ["no", "no way", "none of it", "no, it isn't", "yes, but mail nobody", "leave out everyone who opted out"]) expect([words, (() => { try { approve(`1: small; 2: ${words}`); } catch (e) { return (e as Error).message; } })()]).toEqual([words, expect.stringMatching(SHOWN_BACK)]);
    expect(() => approve("1: small; 2: ?", true)).toThrow(/Nothing was approved/);
    approve("1: small; 2: leave out everyone who opted out", true);
    // Build and a replan read the answer with the text next to it, and the text is never the person's word.
    for (const l of lines) expect(feedback()).toContain(l);
    expect(feedback()).toContain("Ruling 2 above answers this. It is the planner's text, not a ruling.");
    expect(personsWords("gate-A-rulings-1.md", feedback())).toContain("2: leave out everyone who opted out");
    expect(personsWords("gate-A-rulings-1.md", feedback())).not.toContain(lines.at(-1)!);
  });
}

for (const own of ["", " \n", "None", "None.\n", "Nothing to rule on\n"]) {
  test(`a file that says ${JSON.stringify(own)} adds nothing`, async () => {
    expect(await run((d) => { asks(d, MODEL); byHand(d, own); })).toMatchObject(AT_GATE_A);
    expect(asked()).toBe("1. Which model scores them?\n   - Recommended (builds this version): `do-it` The small one");
    expect(existsSync(join(playDir(t.f, ref), PLANNER_FILE))).toBe(false);
    approve("all as recommended");
  });
}

test("a planner that writes the file itself is told once to use decisions, with its own text", async () => {
  expect(await run((d) => byHand(d, EU_FILE), (d) => asks(d, EU))).toMatchObject(AT_GATE_A);
  expect(errors()[0]).toHaveLength(1);
  expect(errors()[0]![0]).toStartWith("you wrote needs-ruling.md yourself");
  expect(errors()[0]![0]).not.toMatch(/\b(?:delete|remove|empty|move)\b/i);
  expect(text(PLANNER_FILE)).toBe(EU_FILE);
  // Asked in decisions too, and the person still sees where it came from.
  expect(asked()).toBe("1. May it mail EU contacts?\n   - Recommended (builds this version): `do-it` Leave them out\n\n2. The planner also wrote this. Is everything in it settled by the decisions above, or what should happen?\n   > # Needs a ruling\n   >\n   > 1. May it mail EU contacts? Recommended: Leave them out");
  approve("1 as recommended; 2: yes");
});

test("a decision reworded by an attempt that never finished leaves nothing in the next one's way", async () => {
  const stopped = await run((d) => { asks(d, SCOPE); invalid(d); }, (d) => { asks(d, { ...SCOPE, question: "Whose job changes are watched?" }); return "timed out"; });
  expect(stopped.stage).toBe("plan");
  expect(errors()[0]!.join("\n")).not.toContain("needs-ruling.md");
  resetForRetry(t.f, ref);
  expect(await run((d) => asks(d, { ...SCOPE, question: "Which people are watched?" }))).toMatchObject(AT_GATE_A);
  expect(asked()).toBe("1. Which people are watched?\n   - Recommended (builds this version): `do-it` Everyone at closed-won accounts");
  expect(existsSync(join(playDir(t.f, ref), PLANNER_FILE))).toBe(false);
});

/** What gw said before it cleaned up after itself. The planner has no tool that deletes a file. */
const OLD = ['needs-ruling.md isn\'t what prereqs.json "decisions" says: Greenware writes that file. Put every question it asks in "decisions", then delete it'];
for (const status of ["manual", "ready"] as const) {
  test(`a play an older gw refused for the file, left ${status}, reaches Gate A with one more Plan run`, async () => {
    await run((d) => { asks(d, SCOPE); invalid(d); }, (d) => { asks(d, SCOPE); return "timed out"; });
    // As that version left it: refused for the file, no record of what gw wrote, the file still there.
    byHand(playDir(t.f, ref), EU_FILE);
    const was = loadPlay(t.f, ref);
    const plan = was.attempts.filter((a) => a.stage === "plan").slice(status === "ready" ? 1 : 0).map((a) => ({ ...a, outcome: "flawed" as const, errors: OLD }));
    savePlay(t.f, { ...was, planAsks: undefined, status, attempts: [...was.attempts.filter((a) => a.stage !== "plan"), ...plan] });
    if (status === "manual") resetForRetry(t.f, ref);
    prompts = [];
    expect(await run((d) => asks(d, SCOPE))).toMatchObject(AT_GATE_A);
    expect(prompts[0]).not.toContain("then delete it");
    expect(prompts[0]).toContain("> 1. May it mail EU contacts?");
    expect(openDecisions(t.f, ref)).toHaveLength(2);
    expect(ruling()).toContain("> 1. May it mail EU contacts?");
  });
}

test("a file left by an attempt that never finished is settled before the next one runs, which is given it", async () => {
  await run((d) => { asks(d, SCOPE); invalid(d); }, (d) => { byHand(d, EU_FILE); return "timed out"; });
  resetForRetry(t.f, ref);
  prompts = [];
  expect(await run((d) => asks(d, EU))).toMatchObject(AT_GATE_A);
  expect(prompts[0]).toContain("> 1. May it mail EU contacts? Recommended: Leave them out");
  expect(ruling()).toMatch(ASKS);
});

test("what is written on any attempt is kept: twice, in planner-questions.md, or over Greenware's own file", async () => {
  const play = await run(
    (d) => { asks(d, SCOPE); byHand(d, EU_FILE); },
    (d) => {
      asks(d, SCOPE);
      // Beside Greenware's own paragraphs, into one of them, and in the file it keeps the text in.
      byHand(d, `${ruling().replace("Everyone at closed-won accounts", "Everyone, and their assistants")}\nAnd the board members?\n`);
      writeFileSync(join(d, PLANNER_FILE), "Whose name signs the mail?\n");
    },
  );
  expect(play).toMatchObject(AT_GATE_A);
  for (const l of ["May it mail EU contacts?", "their assistants", "And the board members?", "Whose name signs the mail?"]) expect([ruling().includes(l), text(PLANNER_FILE).includes(l)]).toEqual([true, true]);
  expect(openDecisions(t.f, ref)).toHaveLength(2);
});

test("text gone from the files is still asked: the signed state holds it", async () => {
  await run((d) => { asks(d, SCOPE); byHand(d, EU_FILE); }, (d) => asks(d, SCOPE));
  byHand(playDir(t.f, ref), "# Decisions at Gate A\n\n1. **Who is watched?** (`scope`)\n   **Recommended:** Everyone at closed-won accounts\n");
  expect(pendingRulings(t.f, ref).needsRuling).toContain("> 1. May it mail EU contacts?");
  expect(() => approve("1: everyone")).toThrow(/planner-questions\.md/);
});

test("a very long text is cut with the file that has all of it", async () => {
  const long = `${"A long note about the list. ".repeat(900)}\nMay it mail people who opted out?\n`;
  await run((d) => { asks(d, SCOPE); byHand(d, long); }, (d) => asks(d, SCOPE));
  expect(ruling().length).toBeLessThan(11_000);
  expect(ruling()).toMatch(/Cut here: \d+ more characters\. All of it is in planner-questions\.md\./);
  expect(text(PLANNER_FILE)).toContain("May it mail people who opted out?");
  expect(openDecisions(t.f, ref)).toHaveLength(2);
});

test("Plan never fails for good over the file, and a play sent back keeps asking about the text until it is answered", async () => {
  // The first attempt fails on something else, so the second is the last one.
  expect(await run(invalid, (d) => byHand(d, EU_FILE))).toMatchObject(AT_GATE_A);
  // No decision stands above it here.
  expect(ruling()).toContain("1. The planner also wrote this. Is everything in it settled by the plan as it stands, or what should happen?");
  expect(() => approve()).toThrow(/needs-ruling\.md/);

  // Words that say nothing of the text leave it open.
  decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Watch only the three named accounts" });
  expect(feedback()).not.toContain("EU contacts");
  prompts = [];
  expect(await run((d) => asks(d, SCOPE))).toMatchObject(AT_GATE_A);
  expect(prompts[0]).toContain("> 1. May it mail EU contacts?");
  expect(openDecisions(t.f, ref).map((d) => d.name)).toEqual(["1", "2"]);
  expect(() => approve("all as recommended")).toThrow(/planner-questions\.md/);

  decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "Watch only the two named accounts\n2: leave the EU out" });
  for (const file of ["needs-ruling.md", PLANNER_FILE]) expect(existsSync(join(playDir(t.f, ref), file))).toBe(false);
  expect(loadPlay(t.f, ref).planAsks).toBeUndefined();
  expect(feedback()).toContain("> 1. May it mail EU contacts?");
  expect(personsWords("gate-A-1.md", feedback())).not.toContain("EU contacts");
  prompts = [];
  const again = (d: string) => byHand(d, "Which model scores them? The small one\n");
  expect(await run(again, again)).toMatchObject(AT_GATE_A);
  // The prompt gives the person's words as theirs, and says where the planner's are.
  expect(prompts[0]).toContain("Watch only the two named accounts 2: leave the EU out");
  expect(prompts[0]).not.toContain("EU contacts");
  expect(prompts[0]).toContain("What the planner wrote itself, which this may answer, is quoted at the end of feedback/gate-A-");
  expect(ruling()).not.toContain("EU");
  expect(ruling().match(/Which model scores them\?/g)).toHaveLength(1);
  approve("1: yes");
  savePlay(t.f, { ...loadPlay(t.f, ref), status: "stopped" });
  reopenGate(t.f, ref, { gate: "A", comment: "Watch only the two accounts left" });
  expect(loadPlay(t.f, ref).planAsks).toBeUndefined();
  expect(existsSync(join(playDir(t.f, ref), PLANNER_FILE))).toBe(false);
});

test("a standing approval of the next plan never goes past text nobody answered", async () => {
  t.cleanup();
  t = tempFactory({ gold: true });
  ref = createPlay(t.f, "acme", "lookalikes", { id: "p" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await run((d) => { asks(d, SCOPE); byHand(d, EU_FILE); }, (d) => asks(d, SCOPE));
  const send = (comment: string) => decideGate(t.f, ref, { gate: "A", decision: "rejected", comment, approveReplan: true });
  expect(() => send("Plan limit: cap 25 -> 10; 1 as recommended")).toThrow("a replan could drop them: 2. The planner also wrote");
  // Text the replan itself brings back stops it too.
  send("Plan limit: cap 25 -> 10; 1 as recommended; 2: yes");
  const capped = (d: string) => {
    asks(d);
    for (const f of ["plan.md", "prereqs.json"]) writeFileSync(join(d, f), readFileSync(join(d, f), "utf8").replaceAll("25", "10"));
  };
  expect(await run((d) => { capped(d); byHand(d, EU_FILE); }, capped)).toMatchObject(AT_GATE_A);
  expect(openDecisions(t.f, ref).map((d) => d.question)).toEqual([expect.stringContaining("planner-questions.md")]);
});

test("what the planner wrote can't fail the plan: it can't take it back", async () => {
  const play = await run((d) => { asks(d, SCOPE); byHand(d, "Greenware will update the saved audience's filter in place after approval.\n"); }, (d) => asks(d, SCOPE));
  expect(play).toMatchObject(AT_GATE_A);
});

test("an attempt that is wrong in other ways too is told everything at once", async () => {
  const play = await run((d) => { invalid(d); byHand(d, EU_FILE); }, (d) => asks(d, EU));
  expect(play).toMatchObject(AT_GATE_A);
  expect(errors()[0]!.length).toBeGreaterThan(1);
  expect(errors()[0]!.at(-1)).toStartWith("you wrote needs-ruling.md yourself");
});

test("a function's Spec is told the same about its contract, and what it leaves out goes to the person", async () => {
  const fn = new ScriptedRunner("function");
  ref = createPlay(t.f, "acme", "Normalize incoming domains as a reusable function", { id: "fn" });
  let specs = 0;
  const seen: string[] = [];
  const runner = { name: "scripted" as const, runStage: async (ctx: StageContext) => {
    const r = await fn.runStage(ctx);
    if (ctx.stage === "spec") {
      seen.push(ctx.prompt);
      if (++specs === 1) byHand(ctx.dir, "1. What happens to a personal email? Recommended: Hold them for review\n2. Cap it at 100 a day? Recommended: Cap it\n");
      else {
        const p = join(ctx.dir, "contract.json");
        writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), decisions: [{ id: "personal-email", question: "Which personal emails pass?", recommended: "hold-them", options: [{ id: "hold-them", action: "approve", what: "Hold them for review" }] }] }));
      }
    }
    return r;
  } };
  expect(await advance(t.f, ref, { runner })).toMatchObject(AT_GATE_A);
  expect(seen).toHaveLength(2);
  expect(seen[1]).toContain('Put every question in it into contract.json "decisions"');
  expect(seen[1]).toContain("> 1. What happens to a personal email?");
  expect(openDecisions(t.f, ref).map((d) => [d.name, d.question, d.recommendation])).toEqual([["1", "Which personal emails pass?", "Hold them for review"], ["2", expect.stringContaining("planner-questions.md"), null]]);
  expect(asked()).toContain("> 2. Cap it at 100 a day? Recommended: Cap it");
  expect(() => approve("personal-email: hold-them")).toThrow(/planner-questions\.md/);
  approve("1: hold-them; 2: cap it at 50", true);
  expect(settledItems(t.f, loadPlay(t.f, ref)).map((x) => x.what)).toContain('asked whether the plan settles all the planner wrote itself (quoted below), they said: "cap it at 50"');
});
