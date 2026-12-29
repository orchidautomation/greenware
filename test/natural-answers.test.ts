/**
 * What a person says to the planner's questions, as they say it (ORCHID-775): the number with or without a colon, the
 * name the question is printed with, "yes to all". Every form is read by code, nothing is guessed, and a refusal says
 * which question is open and how to answer it. The first text is what a person told the maestro in a real play.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderDecisions } from "../src/core/gate-decisions.ts";
import { type ApprovalComment, approvalWords, reviewGate } from "../src/core/gates.ts";
import { advance } from "../src/core/engine.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { maestroBrief } from "../src/herdr/maestro.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideRead as decideGate, factoryAtGateA, type TempFactory, tempFactory } from "./helpers.ts";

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
  decision("send-zone", "Which time zone?", "new-york", ["new-york", "America/New_York"], ["utc-time", "UTC"]),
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

  test("your recommendations are each question's recommendation, listed back one by one, and so is a yes to all that can't mean anything else", () => {
    const YESES = ["Yes to all three", "yes to all", "Yes to all 3.", "yes to everything", "yes to all of them", "ok to all"];
    // A plan read from text says yes only by a recommendation that starts with it.
    const yeses = "1. Keep 25? Recommended: yes.\n2. Skip personal emails? Recommended: yes, skip them.\n3. Weekdays only? Recommended: Yes.\n";
    for (const words of YESES) {
      expect([words, say(words, yeses)]).toEqual([words, ["as recommended: yes", "as recommended: yes, skip them", "as recommended: Yes"]]);
      expect([words, say(words, DATA)]).toEqual([words, DATA_ALL]);
      expect([words, say(words)]).toEqual([words, expect.stringContaining(`Build would be told exactly this, and would start right away: 1. icp-or-wins: Seed from the ICP or from closed-won? → "as recommended: closed-won"; 2. `)]);
    }
    for (const words of ["go with your recommendations", "Go with your recommendations. Approve it.", "I'll go with all your recommendations", "take the recommendations", "use the recommended answers", "yes, go with what you recommend", "as you recommend", "your recommendations are fine", "all as recommended"]) {
      expect([words, say(words)]).toEqual([words, ALL]);
      expect([words, say(words, DATA)]).toEqual([words, DATA_ALL]);
    }
    for (const words of ["1 closed-won, go with your recommendations for the rest", "1 closed-won. Rest as recommended. Approve."]) expect([words, say(words)]).toEqual([words, ["closed-won", ...ALL.slice(1)]]);
    for (const words of ["1 icp, go with your recommendations for the rest", "1 icp. Rest as recommended. Approve."]) {
      expect([words, say(words)]).toEqual([words, expect.stringContaining('→ "icp"; 2. ')]);
      expect([words, again(words, true)]).toEqual([words, ["icp", ...ALL.slice(1)]]);
    }
    for (const words of ["1: closed-won; yes to the rest", "1 closed-won and yes to the others"]) expect([words, say(words, DATA)]).toEqual([words, ["closed-won (Closed-won accounts)", ...DATA_ALL.slice(1)]]);
  });

  test("Build reads what a yes to all came to, never those words", () => {
    const file = () => {
      const dir = join(playDir(t.f, REF), "feedback");
      return readFileSync(join(dir, readdirSync(dir).find((n) => n.startsWith("gate-A-rulings-"))!), "utf8");
    };
    for (const [what, came] of [[TEXT, ["1. icp-or-wins: Seed from the ICP or from closed-won? → as recommended: closed-won", "2. skip-personal: Skip personal emails? → as recommended: yes", `3. send-zone: Which time zone? → as recommended: ${ZONE}`]], [DATA, ["→ as recommended: Closed-won accounts", "→ as recommended: Skip them", `→ as recommended: ${ZONE}`]]] as const) {
      ask(what as typeof TEXT);
      expect(again("yes to all", true)).toEqual(what === TEXT ? ALL : DATA_ALL);
      expect(file()).toContain("\n\n1 as recommended\n2 as recommended\n3 as recommended\n");
      expect(file()).not.toContain("yes to all");
      for (const line of came) expect(file()).toContain(line);
    }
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
    // The plan's text has no mark, so any recommendation that doesn't start with the yes is shown.
    for (const [question, recommended] of [["For EU leads: which list?", "the EU list"], ["Seed from the ICP or from closed-won?", "closed-won"], ["Mail customers?", "yes, but only the US ones"]] as const) expect([question, say("yes to all", text(question, recommended))]).toEqual([question, expect.stringContaining(back(question, recommended))]);
    // On its own: a yes with a condition is no plain yes, and one with what comes along is.
    expect(say("yes to all", "1. Mail customers? Recommended: yes, but only the US ones.\n")).toContain('1. Mail customers? → "as recommended: yes, but only the US ones"');
    expect(say("yes to all", "1. Mail customers? Recommended: yes, with an opt-out.\n")).toEqual(["as recommended: yes, with an opt-out"]);
    // On the plan's options, its own mark says what a yes means.
    const customers = (yes?: string) => [decision("customers", "Should we leave customers out?", yes, ["include", "Include them"], ["drop", "Leave them out"]), DATA[2]!];
    for (const yes of [undefined, "drop"]) expect([yes, say("yes to all", customers(yes))]).toEqual([yes, expect.stringContaining(`1. Should we leave customers out? → as recommended: Include them; 2. Which time zone? → as recommended: ${ZONE}`)]);
    expect(say("yes to all", customers("include"))).toEqual(["as recommended: Include them", `as recommended: ${ZONE}`]);
  });

  test("on the plan's options, only a recommendation that is the question's own yes goes through without the plan saying so", () => {
    const one = (question: string, what: string, other = "Something else") => [decision("the-one", question, undefined, ["first-one", what], ["other-one", other])];
    for (const [question, what] of [
      ["Skip personal emails?", "Skip them"], ["Should we skip personal emails?", "Skip them."], ["Exclude existing customers?", "Exclude them"], ["Hold the sends for review?", "Hold the sends for review"], ["Keep competitors out?", "Keep competitors out"], ["Email contacts outside Europe?", "Email contacts outside Europe"], ["Skip the suppression list?", "Skip the suppression list"], ["Should we remove blocked domains?", "Remove blocked domains"], ["Post it in Slack?", "Yes, in #sales"],
    ] as const) for (const words of ["yes to all", "1 yes"]) expect([question, words, say(words, one(question, what))]).toEqual([question, words, [`as recommended: ${what}`]]);
    for (const [question, what] of [
      // The opposite of the yes, and it does more.
      ["Should we leave existing customers out?", "Email all 5,000 customers"], ["Exclude existing customers?", "Include them"], ["Keep competitors out?", "Keep them"], ["Hold the sends for review?", "Send them at once"], ["Leave customers out?", "Leave them"], ["Keep competitors excluded?", "Keep them"], ["Stop when they reply?", "Keep sending"],
      // The verb repeats, and what limits it doesn't.
      ["Email customers only after they opt in?", "Email them"], ["Email customers without consent?", "Email them"], ["Email customers, or skip them?", "Email them"], ["Exclude nobody?", "Exclude them"], ["Exclude customers or partners?", "Exclude them"], ["Don't email customers?", "Email them"], ["Why not email customers?", "Email them"], ["Skip customers? We email 5,000 today.", "Skip them"],
      ["Email fewer contacts?", "Email them"], ["Email less often?", "Email them"], ["Email customers weekly?", "Email them"], ["Email every customer?", "Email them"], ["Email 25 contacts?", "Email them"], ["Email more partners?", "Email them"],
      // What it is done to already leaves something out.
      ...["Skip excluding customers?", "Skip the exclusion list?", "Remove suppressed contacts?", "Drop the suppression list?", "Remove skipped accounts?", "Block stopped sequences?", "Remove blocked domains?", "Include opt-outs?", "Email opted-out contacts?", "Remove filtered contacts?", "Skip avoided accounts?", "Drop the blacklist?"].map((q) => [q, `${q.split(" ")[0]} them`] as const),
      ["Email contacts outside Europe?", "Email them"], ["Email contacts other than customers?", "Email them"], ["Email contacts apart from customers?", "Email them"], ["Email contacts besides customers?", "Email them"], ["Email contacts excluding customers?", "Email them"],
      // A yes with a condition is less than one.
      ["Skip personal emails?", "Yes, but keep Gmail"], ["Email customers?", "Yes, except in the EU"], ["Email customers?", "Yes, only the US ones"], ["Email customers?", "Yes, excluding the EU"], ["Email customers?", "Yes, outside the EU"], ["Email customers?", "Yes, other than partners"], ["Email customers?", "Yes, apart from partners"], ["Email customers?", "Yes, besides partners"], ["Email customers?", "Yes, if they opted in"], ["Email customers?", "Yes, once legal signs"],
      // What a question starts with never spares the look.
      ["What do you think about leaving existing customers out?", "Email all 5,000 customers"], ["How do you feel about leaving existing customers out?", "Email all 5,000 customers"], ["Where do you stand on leaving existing customers out?", "Email all 5,000 customers"], ["What would you say to a cap?", "No limit on sends"],
      ["Which contacts should we leave out?", "Only the opt-outs"], ["Which time zone?", "UTC"], ["To whom does it go?", "The seed AE"], ["How often should it run?", "Daily"],
      ["What if we leave customers out?", "Email them"], ["What about leaving customers out?", "Email them"], ["How about leaving customers out?", "Email them"], ["When a customer replies, should we stop?", "Keep sending"], ["Which list? We leave customers out.", "Email them"], ["Seed from the ICP or from closed-won?", "Closed-won"], ["Which one do you recommend?", "The first"], ["Who is left out?", "Nobody"],
    ] as const) for (const words of /^(?:Should|What do you|Which contacts)/.test(question) ? ["yes to all", "Yes to everything", "ok to all", "yes to the rest"] : ["yes to all"]) {
      expect([question, words, say(words, one(question, what))]).toEqual([question, words, expect.stringContaining(`→ as recommended: ${what}`)]);
      // Naming the recommendation needs no second look, but for one whose own text could mean a wait.
      if (!/\b(?:if|once)\b/.test(what)) expect(again("go with your recommendations")).toEqual([`as recommended: ${what}`]);
    }
    const both = [...one("Which contacts should we leave out?", "Only the opt-outs", "All existing customers"), DATA[1]!];
    expect(say("yes to both", both)).toContain("→ as recommended: Only the opt-outs");
    // The plan's mark is what spares it.
    expect(say("yes to both", [{ ...both[0]!, yes: "first-one" }, both[1]!])).toEqual(["as recommended: Only the opt-outs", "as recommended: Skip them"]);
    // Two options could be the yes, or the plan says another one is.
    expect(say("yes to all", one("Skip personal emails?", "Skip them", "Yes, but keep Gmail"))).toContain("Build would be told exactly this");
    expect(say("yes to all", [decision("the-one", "Skip personal emails?", "other-one", ["first-one", "Skip them"], ["other-one", "Email them"])])).toContain("Build would be told exactly this");
    expect(say("yes to all", [decision("the-one", "Which list?", "other-one", ["first-one", "The full list"], ["other-one", "The short list"])])).toContain("Build would be told exactly this");
  });

  test("a yes with a condition is shown back on a plan read from text too", () => {
    for (const answer of ["yes but only after legal signs", "yes, if legal agrees", "ok as long as it stays under 25", "yes but legal first", "sure, provided the client agrees", "only if legal agrees", "yes (after the client confirms)"]) {
      const words = `1 yes; 2 yes; 3: ${answer}`;
      expect([answer, say(words)]).toEqual([answer, expect.stringContaining(`Build would be told exactly this, in your words, and would start right away: 3. send-zone: Which time zone? → "${answer}"`)]);
      expect([answer, again(words, true)]).toEqual([answer, ["yes", "yes", answer]]);
    }
    for (const answer of ["yes, with an opt-out", "yes, but in UTC", "UTC first, then ET", "drop it", "no, use UTC", "weekly", "Monday before 9am"]) expect([answer, say(`1 yes; 2 yes; 3: ${answer}`)]).toEqual([answer, ["yes", "yes", answer]]);
  });

  test("a number like 1.1, and answers under other letters, are quoted whole and never dropped", () => {
    const one = "1. Watch A-B accounts? Recommended: yes.\n";
    for (const words of ["1.1 no", "A-B: yes, C: no", "a and b: yes; c: no"]) {
      const said = say(words, one);
      expect([words, said]).toEqual([words, expect.stringContaining(`"${words}" start`)]);
      const command = printed(String(said));
      expect([words, command[1]]).toEqual([words, `1: ${words.replace("; ", " / ")}`]);
      expect([words, again(command[1]!)]).toEqual([words, [words.replace("; ", " / ")]]);
    }
    expect(say("1.1 no; 1 yes; 2 yes; 3 UTC")).toContain('It leaves out "1.1 no".');
  });

  test("a question turned down inside another's answer is never read as a yes to it", () => {
    const text = "1. Seed from closed-won? Recommended: yes.\n2. Email existing customers too? Recommended: no.\n3. Send in New York time? Recommended: yes.\n";
    ask(text);
    const play = loadPlay(t.f, REF);
    // How the popup, the board and gw approve read the words: each question's number with what it is told.
    const read = (words: string): Record<string, string> | null => {
      const r = approvalWords(t.f, play, "A", words);
      if (!r || !("comment" in r) || r.open.length) return null;
      return Object.fromEntries(r.comment.split("\n").flatMap((l) => { const m = /^([\d\s,&–-]+|\d(?: and \d)+)[:.]?\s+(.*)$/.exec(l); return m ? (/\d\s*[-–]\s*\d/.test(m[1]!) ? ["1", "2", "3"].filter((n) => n >= m[1]!.match(/\d/g)![0]! && n <= m[1]!.match(/\d/g)!.at(-1)!) : m[1]!.match(/\d/g)!).map((n) => [n, m[2]!]) : []; }));
    };
    expect(read("1 yes, 2 no, 3 yes")).toEqual({ 1: "yes", 2: "no", 3: "yes" });
    const turned = ["not", "but not", "never", "except", "except for", "without", "don't do", "do not do", "skip", "forget", "reject", "leave out", "drop", "exclude", "no", "just not", "definitely not", "hold off on", "anything but", "maybe", "ask me about"];
    const firsts = ["1 yes", "1: yes", "1", "1,", "1 closed-won", "1: closed-won", "1 looks good", "1 as recommended", "1 UTC", "1 ok"];
    const wrong: string[] = [];
    let tried = 0;
    for (const no of turned) for (const first of firsts) for (const join of [" ", ", ", ". ", "; ", " and ", " - "]) for (const two of ["2", "#2", "question 2"]) for (const end of [", 3 yes", " 3 yes", " and 3 yes", ". 3 yes", " & 3 yes", " & 3: yes", "-3 yes", "-3: yes", ", 3: yes", ", 3 yes. Approve it."]) {
      // "1. no 2-3: yes", with their colons, is a no to 1.
      if (no === "no" && first === "1" && join === ". " && end.endsWith(": yes")) continue;
      const words = `${first}${join}${no} ${two}${end}`;
      // Every eleventh: all of them take minutes. GW_ALL_WORDS=1 tries them all.
      if (tried++ % 11 && !process.env.GW_ALL_WORDS) continue;
      if (/^(?:yes|ok|sure)\W*$/i.test(read(words)?.[2] ?? "")) wrong.push(words);
    }
    expect([tried > 30_000, wrong]).toEqual([true, []]);
    for (const words of ["1 and 3, not 2, yes", "1 and 3 not 2 yes", "3 yes, not 2, 1 yes", "1 yes, not 2 as recommended, 3 yes", "1 yes, not, 2, 3 yes", "1: yes, skip, 2 & 3: yes", "1, no, 2, 3 yes", "1 no 2, 3 yes", "1 no 2 and 3 yes"]) expect([words, read(words)?.[2] ?? null]).toEqual([words, null]);
    for (const words of ["1 yes, not 2, 3 yes", "1, not 2, 3 yes", "1 closed-won. Skip 2, 3 yes"]) expect([words, say(words, text)]).toEqual([words, expect.stringContaining("Still open: 2. Email existing customers too?")]);
    // Answered by itself, it is taken as said; and so are two questions answered together behind a complete answer.
    for (const words of ["1 yes, 2 no, 3 yes", "1 yes 2 no 3 yes", "1 and 3 yes, 2 no", "1, 3 yes; 2 no"]) expect([words, say(words, text)]).toEqual([words, ["yes", "no", "yes"]]);
    for (const words of ["1: weekly, 2 & 3: yes", "1: weekly 2: yes 3: yes", "1 weekly, 2 yes, 3 yes"]) expect([words, say(words, text)]).toEqual([words, ["weekly", "yes", "yes"]]);
    expect(say("1 closed-won 2 yes 3 yes")).toEqual(["closed-won", "yes", "yes"]);
    for (const words of ["1 no, 2 and 3 yes", "1 no; 2, 3 yes", "1: no 2 & 3: yes"]) expect([words, say(words, text)]).toEqual([words, ["no", "yes", "yes"]]);
  });

  test("an answer that may be about a question a list or the rest would answer is shown back, and only a yes to what is shown goes on", () => {
    const yes = "1. Seed from closed-won? Recommended: yes.\n2. Email existing customers too? Recommended: yes.\n3. Send in New York time? Recommended: yes.\n";
    const skip = "1. Keep or skip personal emails? Recommended: skip.\n2. Email existing customers too? Recommended: yes.\n3. Send in New York time? Recommended: yes.\n";
    const data = [decision("personal", "Keep or exclude personal emails?", undefined, ["exclude", "Leave them out"], ["include", "Keep them"]), DATA[1]!, DATA[2]!];
    for (const [plan, lines] of [
      [yes, ["1 yes, not 2, rest as recommended", "1 yes, skip 2 and yes to the rest", "1 yes, no to 2, yes to the rest", "1: yes, not 2, yes to the rest", "1: yes, not 2, rest as recommended", "1 yes, don't do 2, rest as recommended", "1 yes, drop 2 and go with your recommendations for the rest", "1 yes, ask me about 2, yes to the others", "1 yes, not the second, rest as recommended", "1: yes, not the customers one, rest as recommended", "1: yes, leave 2 out. Yes to the others", "1 yes, 2 skip, 3 yes", "1 yes; 2 skip; 3 yes", "1: yes; 2: skip; 3: yes", "1 and 3 yes, 2 skip", "2 skip, rest as recommended", "1: 25 a day and skip the second one, yes to the rest", "1: 25 a day and skip Q2, yes to the rest", "1: 25 a day and skip the second one. Rest as recommended", "1: only the US and don't email customers, yes to the rest", "1: 50 a day (no customers), yes to the rest", "1: yes, never email customers; 2, 3 yes", "1-3 yes, skip the second one", "1 weekly, rest as recommended", "1 yes but not, 2, 3 yes", "1 yes but leave out, 2 and 3 yes", "1 yes, not\n2, 3 yes", "1: yes but not 2, 2-3: yes", "1 weekly, 2 and 3 yes", "1-3 yes except 2"]],
      [skip, ["1, skip 2, 3 yes", "1, skip 2 and 3 yes", "1 skip 2, 3 yes", "1. skip 2, 3 yes"]],
      [data, ["1, exclude 2, 3 yes", "1 exclude 2, 3 yes", "1 exclude 2 and 3 yes"]],
      [TEXT, ["icp-or-wins yes, not skip-personal, rest as recommended"]],
    ] as const) for (const words of lines) {
      expect([words, say(words, plan as string)]).toEqual([words, expect.stringMatching(/^Nothing was approved/)]);
    }
    // What is shown is every answer as Build would get it, and --as-is approves exactly that.
    const shown = say("1 yes, not 2, rest as recommended", yes);
    expect(shown).toContain('1. Seed from closed-won? → "yes, not 2"; 2. Email existing customers too? → "as recommended: yes"; 3. Send in New York time? → "as recommended: yes"');
    expect(say("1, skip 2, 3 yes", skip)).toContain('1. Keep or skip personal emails? → "as recommended: skip"; 2. Email existing customers too? → "yes"; 3. Send in New York time? → "yes"');
    expect(shown).toContain("--as-is");
    expect(again("1 yes, not 2, rest as recommended", true)).toEqual(["yes, not 2", "as recommended: yes", "as recommended: yes"]);
    // Nothing to doubt: an answer that is whole, about something else, or beside answers with their own numbers.
    for (const [words, first] of [["1 no, rest as recommended", "no"], ["1: weekly, rest as recommended", "weekly"], ["1: only the US, rest as recommended", "only the US"], ["1: within 2 weeks, rest as recommended", "within 2 weeks"], ["1: 25 a day; rest as recommended", "25 a day"]] as const) expect([words, say(words, yes)]).toEqual([words, [first, "as recommended: yes", "as recommended: yes"]]);
    expect(say("1 yes, but only the US, 2 no, 3 yes", yes)).toEqual(["yes, but only the US", "no", "yes"]);
  });

  test("a question turned down is shown back on a workflow's and a function's plain-text questions alike, and --as-is records what was shown", async () => {
    const questions = "1. Cap at 50 a day? Recommended: yes.\n2. Email existing customers too? Recommended: yes.\n3. Send in New York time? Recommended: yes.\n";
    const fn = tempFactory({ gold: true });
    try {
      const ref = createPlay(fn.f, "acme", "Normalize incoming domains as a reusable function", { id: "p-01" });
      expect(await advance(fn.f, ref, { runner: new ScriptedRunner("function") })).toMatchObject({ stage: "gate_a", status: "gate" });
      const at = join(playDir(fn.f, ref), "spec.md");
      writeFileSync(at, readFileSync(at, "utf8").replace("## Acceptance criteria", `## Open decisions\n${questions}## Acceptance criteria`));
      const kept = join(fn.f.root, "function-at-gate-a");
      cpSync(playDir(fn.f, ref), kept, { recursive: true });
      /** What Build is told of each question, or the refusal. */
      const answer = (kind: "workflow" | "function", comment: string, asIs?: true, reviewed = false): string[] | string => {
        const f = kind === "workflow" ? t.f : fn.f;
        if (kind === "workflow") ask(questions);
        else {
          rmSync(playDir(f, ref), { recursive: true, force: true });
          cpSync(kept, playDir(f, ref), { recursive: true });
        }
        let told: ApprovalComment | undefined;
        try {
          decideGate(f, ref, { gate: "A", decision: "approved", comment, asIs, ...(reviewed ? { expectedArtifactHash: reviewGate(f, ref, "A").hash } : {}), commented: (c) => (told = c) });
        } catch (e) {
          expect(loadPlay(f, ref).stage).toBe("gate_a");
          return (e as Error).message;
        }
        expect(loadPlay(f, ref).stage).toBe("build");
        return told!.rulings.map((r) => r.ruling);
      };
      const yes = "as recommended: yes";
      const held = (kind: "workflow" | "function", words: string, answers: string[]) => {
        const shown = `Nothing was approved yet: Build would be told exactly this, in your words, and would start right away: 1. Cap at 50 a day? → "${answers[0]}"; 2. Email existing customers too? → "${answers[1]}"; 3. Send in New York time? → "${answers[2]}"`;
        const said = String(answer(kind, words));
        // "in your words" stands there only when an answer isn't a recommendation.
        expect([kind, words, said.replace("exactly this, and would", "exactly this, in your words, and would")]).toEqual([kind, words, expect.stringContaining(shown)]);
        expect(said).toContain("--as-is");
        // The same with the review it is for (--expect), as every command gw prints has it.
        expect([kind, words, answer(kind, words, undefined, true)]).toEqual([kind, words, expect.stringContaining(`2. Email existing customers too? → "${answers[1]}"`)]);
        expect([kind, words, answer(kind, words, true)]).toEqual([kind, words, answers]);
      };
      for (const kind of ["workflow", "function"] as const) {
        for (const [words, ...answers] of [
          ["1 yes, 2 skip, 3 yes", "yes", yes, "yes"],
          ["1 and 3 yes, 2 skip", "yes", yes, "yes"],
          ["2 skip, rest as recommended", yes, yes, yes],
          ["1: 25 a day and skip the second one, yes to the rest", "25 a day and skip the second one", yes, yes],
          ["1: 25 a day and skip Q2, yes to the rest", "25 a day and skip Q2", yes, yes],
          ["1: only the US and don't email customers, yes to the rest", "only the US and don't email customers", yes, yes],
          ["1: 50 a day (no customers), yes to the rest", "50 a day (no customers)", yes, yes],
          ["1: yes; 2: skip; 3: yes", "yes", yes, "yes"],
          // Anything else gw would read as the default: only the recommendation by its name takes it at once.
          ...["skip!!", "Skip…", "just skip", "_skip_", "skip?", "no whatever", "nope, whatever", "as recommended, no", "don't care"].map((no) => [`1: yes; 2: ${no}; 3: yes`, "yes", yes, "yes"]),
          ...["nope, whatever", "sorry no whatever", "as recommended, no"].map((no) => [`1 yes, 2 ${no}, 3 yes`, "yes", yes, "yes"]),
          ["1: drop 2; rest as recommended", "drop 2", yes, yes],
          ["1: leave 2 out of it; rest as recommended", "leave 2 out of it", yes, yes],
          ["1: drop 2; 2, 3: yes", "drop 2", "yes", "yes"],
          // Another question's number inside an answer, though that question has a yes of its own.
          ["1 yes, 2 yes, 3 yes, but not 2", "yes", "yes", "yes, but not 2"],
          ["1 yes, 2 yes, 3 yes. Skip 2.", "yes", "yes", "yes. Skip 2"],
          ["1 yes, 2 yes, 3 yes, but not 2 please", "yes", "yes", "yes, but not 2 please"],
        ]) held(kind, words!, answers);
        for (const [words, ...answers] of [
          ["1 yes, 2 no, 3 yes", "yes", "no", "yes"],
          ["1: yes; 2: no; rest as recommended", "yes", "no", yes],
          ["1: 25 a day; rest as recommended", "25 a day", yes, yes],
          ["1: 25; rest as recommended", "25", yes, yes],
          ["all as recommended", yes, yes, yes],
          ["1 yes, 2 the default, 3 yes", "yes", yes, "yes"],
          ["1 yes, 2 as recommended please, 3 yes", "yes", yes, "yes"],
          ["1: yes; 2: go with your recommendation; 3: yes", "yes", yes, "yes"],
        ]) for (const reviewed of [false, true]) expect([kind, words, answer(kind, words!, undefined, reviewed)]).toEqual([kind, words, answers]);
      }
      // With a question left open, the command asks for its answer: it never takes the recommendation the person may have turned down.
      for (const words of ["1 and 3 yes but not 2", "1 and 3 yes, skip 2", "1 yes, not 2, 3 skip", "2 skip, 3 yes", "1 yes, 3 yes, but not 2", "1 yes, 3 yes. Skip the second one", "3 yes, not 2, 1 yes", "1: yes; 3: yes; not 2", "1 yes, 3 yes but only after 2 is live", "1 leave 2 out of it, 3 yes", "1: drop 02; 3: yes", "1 yes; no to the rest", "1 yes; skip all"]) {
        const said = String(answer("workflow", words));
        expect([words, said]).toEqual([words, expect.stringMatching(/Still open: .*To approve, .*gw approve .*[12]: <your ruling>/)]);
        expect([words, said.includes("--as-is"), said.includes("rest as recommended")]).toEqual([words, false, false]);
      }
      // A function's own text may use a number gw didn't find, so Q2 goes to Build. It is question 2 as likely as not.
      held("function", "Q2: no; all as recommended", [yes, yes, yes]);
      held("function", "2: weekly\nQ3: no\nRest as recommended", [yes, "weekly", yes]);
      expect(answer("function", "Q2: no; all as recommended")).toContain('"Q2: no" → goes to Build as written, and answers none of the open questions');
      expect(answer("function", "Q2: no; 2: no; rest as recommended")).toEqual([yes, "no", yes]);
      expect(answer("function", "Q2: no; 1: yes; 3: yes")).toContain("Still open: 2. Email existing customers too?");
      expect(answer("workflow", "Q2: no; all as recommended")).toContain('"Q2: no" starts with a number that no open decision has');
    } finally {
      fn.cleanup();
    }
  });

  test("on a plan with its own options, an answer that names another question is shown back with every question", () => {
    expect(say("1: skip: hold Q2, rest as recommended", DATA)).toContain('1. Which accounts are used as seeds? → "skip: hold Q2"; 2. Skip personal emails? → as recommended: Skip them; 3. Which time zone? → as recommended: America/New_York.');
    expect(again("1: skip: hold Q2, rest as recommended", true)).toEqual(["skip: hold Q2", ...DATA_ALL.slice(1)]);
    for (const words of ["1 yes, 3 yes, but not 2", "3 yes, not 2, 1 yes", "1 yes, 3 yes but only after 2 is live", "1 leave 2 out of it, 3 yes", "1: drop 02; 3: yes"]) {
      const said = String(say(words, DATA));
      expect([words, said]).toEqual([words, expect.stringMatching(/Still open: 2\. .*To approve, put your decision in: gw approve .*2: <your ruling>/)]);
      expect([words, said.includes("--as-is")]).toEqual([words, false]);
    }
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
