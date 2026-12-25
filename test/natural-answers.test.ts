/**
 * What a person says to the planner's questions, as they say it (ORCHID-775): the number with or without a colon, the
 * name the question is printed with, "yes to all". Every form is read by code, nothing is guessed, and a refusal says
 * which question is open and how to answer it. The first text is what a person told the maestro in a real play.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderDecisions } from "../src/core/gate-decisions.ts";
import { type ApprovalComment, decideGate } from "../src/core/gates.ts";
import { loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { maestroBrief } from "../src/herdr/maestro.ts";
import { factoryAtGateA, type TempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
const REF: PlayRef = { client: "acme", id: "p-01" };
const kept = () => join(t.f.root, "at-gate-a");
beforeAll(async () => {
  t = await factoryAtGateA();
  cpSync(playDir(t.f, REF), kept(), { recursive: true });
});
afterAll(() => t?.cleanup());

const TEXT = "1. icp-or-wins: Seed from the ICP or from closed-won? Recommended: closed-won.\n2. skip-personal: Skip personal emails? Recommended: yes.\n3. send-zone: Which time zone? Recommended: America/New_York.\n";
type Option = { id: string; action: string; what: string };
const decision = (id: string, question: string, yes: string | undefined, ...options: [string, string][]) =>
  ({ id, question, recommended: options[0]![0], ...(yes ? { yes } : {}), options: options.map(([o, what]): Option => ({ id: o, action: "approve", what })) });
const DATA = [
  decision("icp-or-wins", "Which accounts are used as seeds?", "closed-won", ["closed-won", "Closed-won accounts"], ["icp-list", "The written ICP"]),
  decision("skip-personal", "Skip personal emails?", "skip-them", ["skip-them", "Skip them"], ["keep-them", "Keep them"]),
  decision("send-zone", "Which time zone?", undefined, ["new-york", "America/New_York"], ["utc-time", "UTC"]),
];

/** The play back at Gate A, asking this. */
function ask(what: string | typeof DATA): void {
  const dir = playDir(t.f, REF);
  rmSync(dir, { recursive: true, force: true });
  cpSync(kept(), dir, { recursive: true });
  if (typeof what === "string") return writeFileSync(join(dir, "needs-ruling.md"), what);
  const p = join(dir, "prereqs.json");
  writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), decisions: what }));
  renderDecisions(dir, "workflow");
}
/** What each question was answered with, or the refusal. */
function say(comment: string, what: string | typeof DATA = TEXT): string[] | string {
  ask(what);
  return again(comment);
}
function again(comment: string, asIs?: true): string[] | string {
  let told: ApprovalComment | undefined;
  try {
    decideGate(t.f, REF, { gate: "A", decision: "approved", comment, asIs, commented: (c) => (told = c) });
  } catch (e) {
    expect(loadPlay(t.f, REF).stage).toBe("gate_a");
    return (e as Error).message;
  }
  expect(loadPlay(t.f, REF).stage).toBe("build");
  return told!.rulings.map((r) => r.ruling);
}
const ZONE = "America/New_York";
const REST = "as recommended: closed-won";
const ALL = [REST, "as recommended: yes", `as recommended: ${ZONE}`];
const DATA_ALL = ["as recommended: Closed-won accounts", "as recommended: Skip them", `as recommended: ${ZONE}`];

describe("what a person says is taken", () => {
  test("a number with or without punctuation, a printed name, one line or several", () => {
    for (const words of [
      `1 yes, 2 yes, 3 ${ZONE}. Approve it.`, `1 yes 2 yes 3 ${ZONE}`, `1 yes; 2 yes; 3 ${ZONE}`, `1 yes\n2 yes\n3 ${ZONE}\nApprove it`, `Approve it. 1 yes, 2 yes, 3 ${ZONE}`,
      `1 - yes, 2 - yes, 3 - ${ZONE}`, `1 – yes\n2 – yes\n3 – ${ZONE}`, `1- yes, 2- yes, 3- ${ZONE}`, `1, yes; 2, yes; 3, ${ZONE}`, `1 is yes, 2 is yes, 3 is ${ZONE}`,
      `1: yes, 2: yes, 3: ${ZONE}`, `1. yes 2. yes 3. ${ZONE}`, `1) yes 2) yes 3) ${ZONE}`, `(1) yes (2) yes (3) ${ZONE}`, `#1 yes, #2 yes, #3 ${ZONE}`, `question 1 yes, question 2 yes, question 3 ${ZONE}`,
      `1 and 2 yes, 3 ${ZONE}`, `1-2 yes, 3 ${ZONE}`, `1 yes and 2 yes and 3 ${ZONE}`, `1 yes. 2 yes. 3 ${ZONE}. Go ahead.`,
      `icp-or-wins: yes; skip-personal: yes; send-zone: ${ZONE}`, `icp-or-wins yes, skip-personal yes, send-zone: ${ZONE}`, `ICP-or-wins - yes\nskip-personal - yes\nsend-zone - ${ZONE}`, `1 yes, skip-personal: yes, 3 ${ZONE}`,
    ]) expect([words, say(words)]).toEqual([words, ["yes", "yes", ZONE]]);
    for (const words of [`1 yes, 2 yes, 3 ${ZONE}. Approve it.`, "1 yes 2 yes 3 new-york", `icp-or-wins: yes; skip-personal yes; send-zone: ${ZONE}`]) {
      const rulings = say(words, DATA);
      expect([words, rulings]).toEqual([words, [DATA_ALL[0]!, DATA_ALL[1]!, expect.stringContaining(ZONE)]]);
    }
  });

  test("yes to all and your recommendations are each question's recommendation, listed back one by one", () => {
    for (const words of ["Yes to all three", "yes to all", "Yes to all 3.", "yes to everything", "yes to all of them", "ok to all", "go with your recommendations", "Go with your recommendations. Approve it.", "I'll go with all your recommendations", "take the recommendations", "use the recommended answers", "yes, go with what you recommend", "as you recommend", "your recommendations are fine", "all as recommended"]) {
      expect([words, say(words)]).toEqual([words, ALL]);
      expect([words, say(words, DATA)]).toEqual([words, DATA_ALL]);
    }
    for (const words of ["1 icp, go with your recommendations for the rest", "1: icp; yes to the rest", "1 icp and yes to the others", "1 icp. Rest as recommended. Approve."]) expect([words, say(words)]).toEqual([words, ["icp", ...ALL.slice(1)]]);
  });
});

/** The approve command a refusal printed. */
const printed = (refusal: string) => /gw approve acme\/p-01 --gate A --comment (?:"([^"]*)"|'([^']*)')([^.]*)/.exec(refusal)!;

describe("nothing is guessed", () => {
  test("a number that may count something, a recommendation that isn't a yes, and another list's count are asked about", () => {
    for (const [words, says] of [
      ["2 weeks is too long", '"2 weeks is too long" could be an answer or an amount'],
      ["2 leads per account; 1 yes; 3 UTC", '"2 leads per account" could be an answer or an amount'],
      ["1 yes, 2 leads per account; rest as recommended", '"2 leads per account" could be an answer or an amount'],
      ["1 yes, 3 people should see it; rest as recommended", '"3 people should see it" could be an answer or an amount'],
      ["yes to both", "Still open: 1. "], ["yes to all four", "Still open: 1. "], ["yes to all but 2", "Still open: 1. "], ["go with your recommendations?", "Still open: 1. "], ["don't go with your recommendations", "Still open: 1. "],
      ["7 yes", "Still open: 1. "], ["not yet. 1 yes, 2 yes, 3 UTC", "Still open: 1. "], ["1 yes, once legal signs, 2 yes, 3 UTC", "asks for a wait"], ["1 yes, 2 yes, 3 UTC. Don't approve it yet.", "asks for a wait"],
    ] as const) expect([words, say(words)]).toEqual([words, expect.stringContaining(says)]);
    const no = "1. Keep 25? Recommended: yes.\n2. Mail EU contacts? Recommended: no.\n";
    expect(say("go with your recommendations", no)).toEqual(["as recommended: yes", "as recommended: no"]);
  });

  test("yes to all is shown back once when a question could be answered yes and its recommendation isn't one", () => {
    const text = (question: string, recommended: string) => `1. ${question} Recommended: ${recommended}.\n2. Which time zone? Recommended: UTC.\n`;
    const back = (question: string, recommended: string) => `Nothing was approved yet: Build would be told exactly this, and would start right away: 1. ${question} → "as recommended: ${recommended}"; 2. Which time zone? → "as recommended: UTC". Approve only if that says what should happen.`;
    for (const [question, recommended] of [
      ["Should we leave customers out?", "include them"], ["Mail EU contacts?", "no"], ["May we email EU contacts (consent.eu)?", "leave them out"], ["¿Dejamos fuera a los clientes?", "incluirlos"],
      ["Should we mail leads or contacts who opted out?", "leave them out"], ["Do we know who signs?", "the account owner"], ["Leave customers out.", "include them"],
    ] as const) {
      const said = say("yes to all", text(question, recommended));
      expect([question, said]).toEqual([question, expect.stringContaining(back(question, recommended))]);
      // The command it prints approves exactly that, and naming the recommendation needs no second look.
      ask(text(question, recommended));
      expect([question, again("yes to all", true)]).toEqual([question, [`as recommended: ${recommended}`, "as recommended: UTC"]]);
      for (const words of ["go with your recommendations", "all as recommended"]) expect([question, say(words, text(question, recommended))]).toEqual([question, [`as recommended: ${recommended}`, "as recommended: UTC"]]);
    }
    // Nothing a yes could turn around.
    for (const [question, recommended] of [["Leave customers out?", "yes"], ["For EU leads: which list?", "the EU list"], ["To whom does it go? The owner is often empty.", "the seed AE"], ["Seed from the ICP or from closed-won?", "closed-won"]] as const) {
      expect([question, say("yes to all", text(question, recommended))]).toEqual([question, [`as recommended: ${recommended}`, "as recommended: UTC"]]);
    }
    // On the plan's options, its own mark says what a yes means.
    const customers = (yes?: string) => [decision("customers", "Should we leave customers out?", yes, ["include", "Include them"], ["drop", "Leave them out"]), DATA[2]!];
    for (const yes of [undefined, "drop"]) expect([yes, say("yes to all", customers(yes))]).toEqual([yes, expect.stringContaining(`1. Should we leave customers out? → as recommended: Include them; 2. Which time zone? → as recommended: ${ZONE}`)]);
    expect(say("yes to all", customers("include"))).toEqual(["as recommended: Include them", `as recommended: ${ZONE}`]);
  });

  test("two different answers to one question are refused, both quoted, however they are written", () => {
    for (const [words, one, two] of [
      ["1 yes, 1 no, 2 yes, 3 UTC", "1: yes", "1: no"], ["1 closed-won\nicp-or-wins - icp\n2 yes\n3 UTC", "1: closed-won", "icp-or-wins: icp"], ["go with your recommendations; 3 UTC", "go with your recommendations", "3: UTC"],
    ] as const) {
      expect([words, say(words)]).toEqual([words, expect.stringContaining(`"${one}" and "${two}" are different answers to question `)]);
    }
  });
});

describe("a refusal", () => {
  const WORDS = ["1 yes, 2 yes", "looks great, watch the credits", "7: weekly", "1 yes; 7 weekly", "2 weeks is too long", "yes to both", "1: yes; 2: ?", "icp-or-wins: icp; Bob wants a copy", "sure thing boss", "1 yes, 1 no"];
  test("names the open question, gives an answer that works, and never offers --as-is for how an answer is written", () => {
    // On a plan's own options "icp" is the person's own words, which are shown back to be confirmed.
    for (const what of [TEXT, DATA]) for (const words of WORDS.filter((w) => what === TEXT || !w.includes(": icp"))) {
      const said = say(words, what);
      expect([words, said]).toEqual([words, expect.stringMatching(/Still open: .*[123]\. .*\. Answer (?:it|each) by its number or name, for example "[123]: as recommended"\./)]);
      expect([words, String(said).includes("--as-is")]).toEqual([words, false]);
      const example = /for example "([^"]+)"/.exec(String(said))![1]!;
      expect([words, say(`${example}; rest as recommended`, what)]).toEqual([words, what === TEXT ? ALL : DATA_ALL]);
      // The whole command works too, as pasted, with an answer where it asks for one.
      const m = printed(String(said));
      const pasted = (m[1] ?? m[2])!.replaceAll("<your ruling>", "as recommended");
      expect([words, say(pasted, what)]).toEqual([words, expect.any(Array)]);
    }
  });

  test("a number no question has, beside answers to all of them, is left out by the command, which says so", () => {
    const said = say("1 yes; 2 yes; 3 UTC; 7: weekly");
    expect(said).toContain('"7: weekly" starts with a number that no open decision has (they are 1, 2, 3)');
    expect(said).toContain('It leaves out "7: weekly".');
    expect(said).not.toContain("--as-is");
    expect(say(printed(String(said))[1]!)).toEqual(["yes", "yes", "UTC"]);
  });

  test("the maestro passes the person's words as said, and doesn't offer --as-is for how they are written", () => {
    const prompt = maestroBrief(t.f, loadPlay(t.f, REF));
    expect(prompt).toContain("A refusal names what is still open and gives an answer that works");
    expect(prompt).toContain("never offer `--as-is` for how an answer is written");
  });
});
