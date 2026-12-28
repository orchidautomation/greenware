import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { showJson } from "../src/cli/views.ts";
import { forReader } from "../src/cli/next-words.ts";
import { agreedAtGate, agreedErrors, agreedForPrompt, agreedItems, ideaItems } from "../src/core/agreed.ts";
import { AGREED_UNCHECKED, agreedSays } from "../src/core/agreed-words.ts";
import { advance } from "../src/core/engine.ts";
import { askLines, gateAList } from "../src/core/gate-asks.ts";
import { decideGate, reviewGate } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/gate-block.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { approveShown, type TempFactory, tempFactory } from "./helpers.ts";

/**
 * Everything the person asked for or agreed to is in the plan, or Gate A names it as left out (ORCHID-744). In a rehearsal
 * they agreed in Clarify that the play also lists end users who left; the plan dropped it, and neither gate said so.
 */

let t: TempFactory;
const dirs: string[] = [];
afterEach(() => {
  t?.cleanup();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const IDEA = "Lookalikes off the last 45 days of closed-won. Route each one to its AE.";
const ANSWER = "US + UK, 100-500 employees, and also list end users who left";
const PART = "also list end users who left";
const REASON = "This version only reads accounts, and a list of people who left needs a second search";
const FILES = { research: "requirements.json", spec: "contract.json", plan: "prereqs.json" } as const;

type Entry = Record<string, unknown>;
const read = (dir: string, file: string) => JSON.parse(readFileSync(join(dir, file), "utf8"));
const scripted = new ScriptedRunner("lookalikes");

/** The recorded stages, with one stage's statement changed the way an agent could write it. `undefined` leaves it out, as older plays do. */
function states(change: Partial<Record<keyof typeof FILES, (agreed: Entry[]) => Entry[] | undefined>>, prompts: Record<string, string> = {}): Runner {
  return {
    name: "scripted",
    runStage: async (ctx: StageContext) => {
      const r = await scripted.runStage(ctx);
      prompts[ctx.stage] = ctx.prompt;
      const edit = change[ctx.stage as keyof typeof FILES];
      if (edit) {
        const file = join(ctx.dir, FILES[ctx.stage as keyof typeof FILES]);
        const { agreed, ...rest } = JSON.parse(readFileSync(file, "utf8"));
        writeFileSync(file, JSON.stringify({ ...rest, agreed: edit(agreed) }));
      }
      return r;
    },
  };
}

async function clarified(): Promise<PlayRef> {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", IDEA, { id: "agreed-01" });
  await advance(t.f, ref, { runner: scripted });
  answerQuestion(t.f, ref, "Q1", ANSWER);
  acceptAllDefaults(t.f, ref);
  return ref;
}
const run = (ref: PlayRef, runner: Runner) => advance(t.f, ref, { runner });
const lines = (ref: PlayRef) => gateReviewLines(t.f, loadPlay(t.f, ref), "A");
const errorsOf = (ref: PlayRef, stage: string) => loadPlay(t.f, ref).attempts.filter((a) => a.stage === stage).flatMap((a) => a.errors).join("\n");
const partLeftOut = (agreed: Entry[]): Entry[] => [...agreed, { items: ["Q1"], words: PART, leftOut: REASON }];

describe("the list of what was agreed", () => {
  test("holds each sentence of the idea, how it was read, their answers and the defaults they took, and no default nobody asked them about", async () => {
    const ref = await clarified();
    const dir = playDir(t.f, ref);
    const items = agreedItems(dir, IDEA);
    expect(items.slice(0, 2)).toEqual([{ id: "idea-1", from: "idea", said: "Lookalikes off the last 45 days of closed-won." }, { id: "idea-2", from: "idea", said: "Route each one to its AE." }]);
    expect(items.map((x) => x.id)).toContain("reading-result-1");
    expect(items.find((x) => x.id === "Q1")).toMatchObject({ from: "answer", said: ANSWER });
    const questions = read(dir, "questions.json").questions as { id: string; status: string; answeredBy?: string; source: string }[];
    // `--defaults` took these when they were asked; the agent assumed or answered the others.
    const taken = questions.filter((q) => q.source === "human" && q.answeredBy === "default").map((q) => q.id);
    expect(taken.length).toBeGreaterThan(0);
    expect(items.filter((x) => x.from === "default").map((x) => x.id)).toEqual(taken);
    const theirs = new Set(["Q1", ...taken]);
    expect(questions.some((q) => !theirs.has(q.id))).toBe(true);
    expect(items.filter((x) => /^Q/.test(x.id)).every((x) => theirs.has(x.id))).toBe(true);
  }, 60_000);

  test("splits an idea where a person ends a thought, and drops no word of a long one", () => {
    expect(ideaItems("One play for Acme Inc. only, e.g. their EU accounts. Slack the owner!\n\n- skip customers\n2. weekly")).toEqual(["One play for Acme Inc. only, e.g. their EU accounts.", "Slack the owner!", "skip customers", "weekly"]);
    const long = Array.from({ length: 95 }, (_, i) => `Do thing ${i}.`);
    const items = ideaItems(long.join(" "));
    expect(items.length).toBeLessThanOrEqual(20);
    expect(items.join(" ")).toBe(long.join(" "));
  });

  test("a default taken before the idea was read again isn't theirs under the same number", async () => {
    const ref = await clarified();
    const dir = playDir(t.f, ref);
    expect(agreedItems(dir, IDEA).some((x) => x.from === "default")).toBe(true);
    const event = { ts: new Date().toISOString(), play: "acme/agreed-01", stage: "decompose", type: "stage.started", data: {} };
    writeFileSync(join(dir, "events.jsonl"), `${readFileSync(join(dir, "events.jsonl"), "utf8")}${JSON.stringify(event)}\n`);
    expect(agreedItems(dir, IDEA).some((x) => x.from === "default")).toBe(false);
    expect(agreedItems(dir, IDEA).some((x) => x.id === "Q1")).toBe(true);
  }, 60_000);
});

describe("each stage states what became of every item", () => {
  for (const stage of ["research", "spec", "plan"] as const) {
    test(`${stage} that leaves an item out of its statement goes back, with the item named`, async () => {
      const ref = await clarified();
      const drop = (agreed: Entry[]) => agreed.map((e) => ({ ...e, items: (e.items as string[]).filter((x) => x !== "Q1" && x !== "idea-2") }));
      const play = await run(ref, states({ [stage]: drop }));
      expect([play.stage, play.status]).toEqual([stage, "manual"]);
      expect(errorsOf(ref, stage)).toContain(`${FILES[stage]}: "agreed" doesn't say what became of idea-2 ("Route each one to its AE."), Q1 ("${ANSWER}")`);
    }, 60_000);
  }

  test("a stage with no statement at all goes back, and its prompt had the list", async () => {
    const ref = await clarified();
    const prompts: Record<string, string> = {};
    const play = await run(ref, states({ research: (agreed) => [{ ...agreed[0], items: (agreed[0]!.items as string[]).filter((x) => x !== "Q1") }, { items: ["Q1"], leftOut: REASON }], plan: () => undefined }, prompts));
    expect([play.stage, play.status]).toEqual(["plan", "manual"]);
    expect(errorsOf(ref, "plan")).toContain('prereqs.json: "agreed" is missing');
    for (const stage of ["research", "spec", "plan"]) expect(prompts[stage]).toContain(`- \`Q1\` (their answer): "${ANSWER}"`);
    // What an earlier stage left out reaches the next one, which can't miss it.
    expect(prompts.research).not.toContain("Research says");
    for (const stage of ["spec", "plan"]) expect(prompts[stage]).toContain(`Research says it is left out: ${REASON}`);
    expect(prompts.decompose ?? "").not.toContain("{{agreed}}");
  }, 60_000);
});

describe("Gate A", () => {
  test("shows what the plan leaves out, marked, in their words with the plan's reason", async () => {
    const ref = await clarified();
    await run(ref, states({ plan: partLeftOut }));
    const play = loadPlay(t.f, ref);
    expect(play.stage).toBe("gate_a");
    const total = agreedItems(playDir(t.f, ref), IDEA).length;
    const shown = lines(ref);
    const left = shown.find((l) => l.text.includes("Left out: "))!;
    expect(left.text).toContain(`Left out: you said "${ANSWER}" (asked: `);
    expect(left.text).toContain(`. This is about one part of it: "${PART}". `);
    expect(left.text).toContain(`The plan's reason: ${REASON}`);
    expect(left.tone).toBe("warn");
    expect(shown.map((l) => l.text.trim())).toContain(`The plan names a place for ${total - 1} of the ${total} things you asked for or agreed to; gw didn't check that the plan does what you asked. Read these:`);
    expect(shown.some((l) => l.text.includes("for each of the"))).toBe(false);
    // Everywhere the gate is read: the popup's and board's list, `--json`, and what the agent is told to say.
    expect(askLines(gateAList(t.f, play)).map((l) => l.text).join("\n")).toContain(PART);
    expect(showJson(t.f, play).gate!.warnings.join("\n")).toContain(PART);
    const next = nextStep(t.f, play);
    expect(next.reason).toContain("not everything the user asked for or agreed to has a place in the plan, so tell them each before they decide: Left out: you said");
    expect(forReader(next).reason).toContain("not everything you asked for or agreed to has a place in the plan: Left out: you said");
    // A yes covers it, so an approval that didn't see it is refused with it.
    expect(reviewGate(t.f, ref, "A").covers?.leftOut?.join("\n")).toContain(PART);
    expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(PART);
    approveShown(t.f, ref, { waiveGold: "no gold data yet" });
    expect(loadPlay(t.f, ref).stage).toBe("build");
  }, 90_000);

  test("says only that a place is named when nothing is left out", async () => {
    const ref = await clarified();
    await run(ref, scripted);
    const n = agreedItems(playDir(t.f, ref), IDEA).length;
    const shown = lines(ref).filter((l) => /agreed to/.test(l.text));
    expect(shown.map((l) => [l.text.trim(), l.tone])).toEqual([[`The plan names a place for each of the ${n} things you asked for or agreed to; gw didn't check that the plan does what you asked.`, undefined]]);
    expect(reviewGate(t.f, ref, "A").covers).not.toHaveProperty("leftOut");
  }, 60_000);

  test("says once, without marking it, what this client has no data for", async () => {
    const ref = await clarified();
    const missing = "Nobody records in the CRM who left a company";
    await run(ref, states({ plan: (agreed) => [{ ...agreed[0], items: (agreed[0]!.items as string[]).filter((x) => x !== "Q1" && x !== "idea-2") }, { items: ["Q1", "idea-2"], outOfReach: missing }] }));
    const said = lines(ref).filter((l) => l.text.includes(missing));
    expect(said).toHaveLength(1);
    expect(said[0]!.tone).toBeUndefined();
    expect(said[0]!.text).toContain(`This client has no data for this: you said "${ANSWER}"`);
    expect(showJson(t.f, loadPlay(t.f, ref)).gate!.warnings.join("\n")).not.toContain(missing);
    expect(gateAList(t.f, loadPlay(t.f, ref)).agreed).toMatchObject({ state: "some", leftOut: [], unsaid: [] });
  }, 60_000);

  test("an older plan has no statement: no error, and the gate says nobody checked", async () => {
    const ref = await clarified();
    await run(ref, scripted);
    const dir = playDir(t.f, ref);
    for (const file of Object.values(FILES)) {
      const { agreed: _, ...rest } = read(dir, file);
      writeFileSync(join(dir, file), JSON.stringify(rest, null, 2));
    }
    expect(lines(ref).filter((l) => l.text.trim() === `${AGREED_UNCHECKED}.`)).toHaveLength(1);
    expect(lines(ref).some((l) => /names a place/.test(l.text))).toBe(false);
    // Nothing more to say yes to: the hash an older gw showed still holds.
    expect(reviewGate(t.f, ref, "A").covers).not.toHaveProperty("leftOut");
    approveShown(t.f, ref, { waiveGold: "no gold data yet" });
    expect(loadPlay(t.f, ref).stage).toBe("build");
  }, 60_000);

  test("the spec leaving out what the plan places is shown, and so is an answer given since", async () => {
    const ref = await clarified();
    await run(ref, states({ spec: partLeftOut }));
    expect(lines(ref).find((l) => l.text.includes("The spec leaves this out"))).toMatchObject({ tone: "warn", text: expect.stringContaining(PART) });
    const dir = playDir(t.f, ref);
    const q = read(dir, "questions.json");
    q.questions.push({ id: "Q90", question: "Weekly or daily?", why: "Cadence.", default: "Weekly", source: "human", priority: "P1", status: "answered", answer: "Daily", answeredBy: "human" });
    writeFileSync(join(dir, "questions.json"), JSON.stringify(q));
    expect(lines(ref).find((l) => l.text.includes('you said "Daily" (asked: Weekly or daily?)'))).toMatchObject({ tone: "warn", text: expect.stringContaining("The plan doesn't say where this is") });
  }, 60_000);
});

describe("how the idea was read, which the person agreed to", () => {
  const CHANGES: Record<string, (b: Record<string, unknown>) => unknown> = {
    clarify: (b) => ({ ...b, trigger: "Every night" }),
    research: (b) => ({ ...b, job: "Email everyone" }),
    plan: (b) => ({ ...b, destinations: (b.destinations as string[]).slice(1) }),
  };
  for (const stage of ["clarify", "research", "plan"] as const) {
    test(`${stage} can't change it: the file is put back, and the error names the change`, async () => {
      const edits = new Set([stage as string]);
      const runner: Runner = {
        name: "scripted",
        runStage: async (ctx) => {
          const r = await scripted.runStage(ctx);
          if (edits.has(ctx.stage)) writeFileSync(join(ctx.dir, "breakdown.json"), JSON.stringify(CHANGES[ctx.stage]!(read(ctx.dir, "breakdown.json"))));
          return r;
        },
      };
      t = tempFactory();
      const ref = createPlay(t.f, "acme", IDEA, { id: "agreed-01" });
      if (stage !== "clarify") {
        await run(ref, scripted);
        answerQuestion(t.f, ref, "Q1", ANSWER);
        acceptAllDefaults(t.f, ref);
      }
      const play = await run(ref, runner);
      expect([play.stage, play.status]).toEqual([stage, "manual"]);
      const was = read(join("fixtures", "scripted", "lookalikes", "decompose"), "breakdown.json");
      expect(read(playDir(t.f, ref), "breakdown.json")).toEqual(was);
      const error = errorsOf(ref, stage);
      expect(error).toContain("breakdown.json was changed (");
      const now = CHANGES[stage]!(was) as Record<string, unknown>;
      const key = Object.keys(was).find((k) => JSON.stringify(was[k]) !== JSON.stringify(now[k]))!;
      expect(error).toContain(`(${key}: ${JSON.stringify(was[key])} became ${JSON.stringify(now[key])}) by this stage and has been put back`);
    }, 60_000);
  }

  test("a stage that is stopped after it changed or deleted the file leaves it as it was", async () => {
    const ref = await clarified();
    const dir = playDir(t.f, ref);
    const was = read(dir, "breakdown.json");
    for (const leave of [() => writeFileSync(join(dir, "breakdown.json"), "{}"), () => rmSync(join(dir, "breakdown.json"))]) {
      await run(ref, { name: "scripted", runStage: async () => (leave(), { ok: false, interrupted: true, error: "stopped" }) });
      expect(loadPlay(t.f, ref).attempts.at(-1)!.outcome).toBe("interrupted");
      expect(read(dir, "breakdown.json")).toEqual(was);
    }
  }, 60_000);

  test("Plan can't take back what Research and Spec stated: Gate A shows it beside the plan's place", async () => {
    const ref = await clarified();
    const theirs = { research: "Research found no list of leavers", spec: "Nobody records who left" };
    const say = (key: string, reason: string) => (agreed: Entry[]) => [{ ...agreed[0], items: (agreed[0]!.items as string[]).filter((x) => x !== "Q1") }, { items: ["Q1"], [key]: reason }];
    const plain = states({ research: say("leftOut", theirs.research), spec: say("outOfReach", theirs.spec) });
    await run(ref, {
      name: "scripted",
      runStage: async (ctx) => {
        const r = await plain.runStage(ctx);
        if (ctx.stage === "plan") for (const file of ["requirements.json", "contract.json"]) {
          const { agreed: _, ...rest } = read(ctx.dir, file);
          writeFileSync(join(ctx.dir, file), JSON.stringify(rest));
        }
        return r;
      },
    });
    expect(loadPlay(t.f, ref).stage).toBe("gate_a");
    const shown = lines(ref);
    const [research, spec] = ["Research leaves this out, and the plan names a place for it", "The spec says this client has no data for this, and the plan names a place for it"].map((x) => shown.find((l) => l.text.includes(x))!);
    expect([research!.tone, spec!.tone]).toEqual(["warn", "warn"]);
    expect(research!.text).toContain(`${ANSWER}" (asked: `);
    expect(spec!.text).toContain(`The spec's reason: ${theirs.spec}. The plan's place: "`);
    expect(gateAList(t.f, loadPlay(t.f, ref)).agreed!.disputed.map((d) => [d.stage, d.says, d.item.id])).toEqual([["research", "leftOut", "Q1"], ["spec", "outOfReach", "Q1"]]);
    expect(shown.some((l) => /names a place for each/.test(l.text))).toBe(false);
  }, 60_000);
});

describe("a standing --approve, for a plan nobody sees", () => {
  const LIMIT = "Plan limit: cap 25 -> 10";
  /** Plan again with only the limit changed, and what it says it leaves out. */
  const limited = (change?: (agreed: Entry[]) => Entry[]): Runner => ({
    name: "scripted",
    runStage: async (ctx) => {
      const before = readFileSync(join(ctx.dir, "plan.md"), "utf8");
      const r = await states(change ? { plan: change } : {}).runStage(ctx);
      if (ctx.stage === "plan") writeFileSync(join(ctx.dir, "plan.md"), before.replace("cap 25", "cap 10"));
      return r;
    },
  });
  async function again(runner: Runner, before?: (dir: string) => void) {
    t = tempFactory({ gold: true });
    const ref = createPlay(t.f, "acme", IDEA, { id: "agreed-02" });
    await advance(t.f, ref, { runner: scripted });
    answerQuestion(t.f, ref, "Q1", ANSWER);
    acceptAllDefaults(t.f, ref);
    await advance(t.f, ref, { runner: scripted });
    before?.(playDir(t.f, ref));
    decideGate(t.f, ref, { gate: "A", decision: "rejected", by: "sam", comment: LIMIT, approveReplan: true });
    return advance(t.f, ref, { runner, maxSteps: 1 });
  }

  test("doesn't cover one that leaves something out, and still covers one that doesn't", async () => {
    const held = await again(limited(partLeftOut));
    expect(held.stage).toBe("gate_a");
    expect(held.statusMessage).toContain("not everything you asked for or agreed to has a place in the plan");
    t.cleanup();
    expect((await again(limited())).stage).toBe("build");
  }, 90_000);

  test("still covers an older plan, whose replan is the first to state it", async () => {
    const older = (dir: string) => {
      const { agreed: _, ...rest } = read(dir, "prereqs.json");
      writeFileSync(join(dir, "prereqs.json"), JSON.stringify(rest, null, 2));
    };
    expect((await again(limited(), older)).stage).toBe("build");
  }, 60_000);
});

describe("what a statement may say", () => {
  /** A play folder with a plan of one step, and `agreed` as given. */
  function planned(agreed: unknown, plan = "## Assumptions\n- Q1 is honoured by leaving customers alone\n"): string {
    const dir = mkdtempSync(join(tmpdir(), "gw-agreed-"));
    dirs.push(dir);
    mkdirSync(join(dir, "feedback"));
    writeFileSync(join(dir, "questions.json"), JSON.stringify({ round: 1, questions: [{ id: "Q1", question: "Which accounts?", why: "x", default: "all", source: "human", priority: "P0", status: "answered", answer: "US only. Never “customers”, please", answeredBy: "human" }] }));
    writeFileSync(join(dir, "plan.md"), `## Graph\n| Node | Type | Goes to |\n|---|---|---|\n| Weekly run | trigger | Suppression check |\n| Suppression check | code | — |\n\n${plan}`);
    writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ triggers: [{ name: "weekly", type: "schedule" }], audiences: [{ name: "[GREENWARE] p: won" }], agreed }));
    for (const file of ["requirements.json", "contract.json"]) writeFileSync(join(dir, file), JSON.stringify({ agreed: [] }));
    return dir;
  }
  const errors = (agreed: unknown, plan?: string) => agreedErrors(planned(agreed, plan), "plan", "Find lookalikes").join("\n");
  const idea = { items: ["idea-1"], where: "Suppression check" };

  test("places the plan has, however they are written, and a heading that names the item", () => {
    expect(errors([idea, { items: ["Q1"], where: ["suppression check", "weekly", "[GREENWARE] p: won", "## Assumptions"] }])).toBe("");
    expect(errors([{ items: "idea-1", where: "Weekly run" }, { items: ["Q1"], where: ["Suppression check"] }, { items: ["Q1"], words: 'Never "customers"', leftOut: "No list of customers was given" }])).toBe("");
  });

  test("anything else goes back with what to write", () => {
    const q1 = (e: Entry) => errors([idea, { items: ["Q1"], ...e }]);
    expect(q1({ where: ["Send to Slack"] })).toMatch(/"Send to Slack" is nowhere in plan\.md or its JSON file\. Name a step in the ## Graph table.*Suppression check/);
    expect(q1({ where: ["## Risks"] })).toContain('plan.md has no heading "## Risks" with text under it');
    expect(errors([idea, { items: ["Q1"], where: ["## Assumptions"] }], "## Assumptions\nnone, Q12 is something else\n")).toContain('"## Assumptions" in plan.md doesn\'t name Q1');
    expect(errors([idea, { items: ["Q1"], where: ["## Deviations from your answers"] }], "## Deviations from your answers\n- Q1: not followed\n")).toContain("isn't a place");
    expect(q1({ leftOut: "no" })).toContain('"leftOut" needs a reason');
    expect(q1({ leftOut: "<why>" })).toContain('"leftOut" needs a reason');
    expect(q1({ where: ["weekly"], leftOut: "It is not in this version" })).toContain('give exactly one of "where", "leftOut" and "outOfReach"');
    expect(q1({})).toContain("give exactly one of");
    expect(q1({ words: "former users", leftOut: "It is not in this version" })).toContain("must be the person's own words, copied from Q1");
    expect(q1({ words: "US only", leftOut: "It is not in this version" })).toContain('is about only a part of Q1');
    expect(errors([idea, { items: ["Q1"], where: ["weekly"] }, { items: ["Q1"], leftOut: "It is not in this version" }])).toContain("says both where Q1 is and that it is left out");
    expect(errors([idea, { items: ["Q1", "Q7"], where: ["weekly"] }])).toContain("Q7 isn't on the list of what the person agreed to (idea-1, Q1)");
    expect(errors("everything is in")).toContain("agreed[0]");
    expect(errors([idea])).toContain('doesn\'t say what became of Q1');
  });

  test("a heading is never counted as a place: Gate A shows it with what the plan says there about their point", () => {
    const at = (heading: string, plan: string) => agreedAtGate(planned([idea, { items: ["Q1"], where: [heading] }], plan), "Find lookalikes");
    const under = (heading: string, plan: string) => {
      const a = at(heading, plan);
      expect(a).toMatchObject({ state: "some", placed: 1, total: 2, leftOut: [] });
      const says = agreedSays(a);
      expect(says.marked).toHaveLength(1);
      expect(says.marked[0]).toContain(`you said "US only. Never “customers”, please" (asked: Which accounts?). Under "${heading}" the plan says: `);
      return a.underHeading[0]!.text;
    };
    expect(under("## Not in this version", "## Not in this version\n- Q3: weekly\n- Q1: the EU comes later,\n  with its own list\n")).toBe("Q1: the EU comes later, with its own list");
    expect(under("## Out of Scope", "## Out of Scope\nQ1 and Q2.\n")).toBe("Q1 and Q2.");
    // What the line hangs on says more than the line.
    expect(under("## Approach", "## Approach\nWe do Q3.\n\n### Later\nNot built now:\n\n- Accounts\n  - Q1\n")).toBe("We do Q3. ### Later Not built now: Accounts Q1");
    expect(under("## Approach", "## Approach\n### Q1\nNot done.\n### Q3\nDone.\n")).toBe("### Q1 Not done.");
    expect(under("## Answers", "## Answers\n| Not built | Why |\n|---|---|\n| Q3 | x |\n| Q1 | y |\n")).toBe("| Not built | Why | | Q1 | y |");
    expect(under("## Notes", "## Notes\n**Built.**\n\n- Q3\n\n**Not built in this version.**\n\nThere was no time.\n\n- Q2\n- Q1\n\n**Later.**\n- Q4\n")).toBe("**Not built in this version.** There was no time. Q1");
    expect(under("## Notes", "## Notes\nNot built in this version.\n\nNow:\n- Q3\n\nThe rest:\n1. Q1\n\nAsk again in May.\n")).toBe("Not built in this version. The rest: Q1 Ask again in May.");
    expect(under("### Filters", "## Not in this version\n### Reps\n- Q3\n### Filters\n- Q1\n")).toBe("## Not in this version Q1");
    // Every line about it, also beside a real place, and nothing about another item.
    const both = agreedAtGate(planned([idea, { items: ["Q1"], where: ["weekly", "## Notes"] }], "## Notes\n- Q1 is the filter\n- Q12 no\n- not Q1's second half\n"), "Find lookalikes");
    expect(both).toMatchObject({ state: "some", placed: 2, underHeading: [{ text: "Q1 is the filter" }, { text: "not Q1's second half" }] });
  });

  test("a quoted part is shown inside the whole of what they said", () => {
    const part = "never email customers";
    const dir = planned([idea, { items: ["Q1"], where: ["weekly"] }, { items: ["Q1"], words: "“customers”", leftOut: "No list of customers was given" }]);
    expect(agreedSays(agreedAtGate(dir, "Find lookalikes")).marked).toEqual(['Left out: you said "US only. Never “customers”, please" (asked: Which accounts?). This is about one part of it: "“customers”". The plan\'s reason: No list of customers was given']);
    const idea2 = `US and UK, and ${part}.`;
    expect(agreedSays(agreedAtGate(planned([{ items: ["idea-1", "Q1"], where: ["weekly"] }, { items: ["idea-1"], words: "email customers", outOfReach: "There is no list of customers" }]), idea2)).facts).toEqual([`This client has no data for this: your idea says "${idea2}". This is about one part of it: "email customers". There is no list of customers`]);
  });

  test("what Research or Spec says isn't there is shown beside the plan's place, unless the plan says the same", () => {
    const dir = planned([idea, { items: ["Q1"], where: ["weekly"] }, { items: ["Q1"], words: "Never “customers”", leftOut: "No list of customers was given" }]);
    const spec = (e: Entry) => writeFileSync(join(dir, "contract.json"), JSON.stringify({ assertions: [], agreed: [{ items: ["Q1"], ...e }] }));
    const disputed = () => agreedAtGate(dir, "Find lookalikes").disputed;
    spec({ words: "“customers”", leftOut: "There is no list of them" });
    expect(disputed()).toEqual([]);
    spec({ words: "US only", outOfReach: "Accounts have no country" });
    expect(disputed()).toMatchObject([{ item: { id: "Q1" }, words: "US only", stage: "spec", says: "outOfReach", reason: "Accounts have no country", places: ["weekly"] }]);
    spec({ leftOut: "Another play does all of this" });
    expect(disputed()).toHaveLength(1);
  });

  test("a prompt has every item whole", () => {
    const long = `${"accounts that bought last year, ".repeat(30)}but never the ones who left`;
    const dir = planned([]);
    writeFileSync(join(dir, "contract.json"), JSON.stringify({ assertions: [], agreed: [{ items: ["idea-1"], leftOut: `${"a long reason ".repeat(40)}that ends here` }] }));
    const prompt = agreedForPrompt(dir, "plan", long);
    expect(prompt).toContain(`"${long}"`);
    expect(prompt).toContain("that ends here");
  });

  test("a wrong entry can't make Gate A say that everything has a place", () => {
    expect(agreedAtGate(planned([idea, { items: ["Q1"], where: ["Send to Slack"] }]), "Find lookalikes")).toMatchObject({ state: "some", placed: 1, total: 2, unsaid: [{ id: "Q1", said: expect.stringContaining("US only") }] });
    expect(agreedAtGate(planned([idea, { items: ["Q1"], where: ["weekly"] }]), "Find lookalikes")).toMatchObject({ state: "all", placed: 2, unsaid: [] });
    // Bad JSON, or a list that isn't one, is no statement that everything is in.
    expect(agreedAtGate(planned(undefined), "Find lookalikes").state).toBe("unchecked");
  });
});
