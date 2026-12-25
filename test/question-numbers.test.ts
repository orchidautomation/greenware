/**
 * However a planner or a spec numbers its questions, a ruling reaches the question it names, and every ruling a person
 * types is in the file Build reads (ORCHID-756). Called directly, on one play at Gate A.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ApprovalComment, decideGate, isGateApproved, openDecisions, ownNumbers } from "../src/core/gates.ts";
import { askedIn, followable, openInSpec, personsWords } from "../src/core/open-decisions.ts";
import { loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { keysLeftBlockedWithoutRuling } from "../src/core/requirements.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { factoryAtGateA, type TempFactory } from "./helpers.ts";

setDefaultTimeout(30_000);

let t: TempFactory;
const REF: PlayRef = { client: "acme", id: "p-01" };
const kept = () => join(t.f.root, "at-gate-a");
beforeAll(async () => {
  t = await factoryAtGateA();
  cpSync(playDir(t.f, REF), kept(), { recursive: true });
});
afterAll(() => t?.cleanup());

/** The play back at Gate A, asking what `text` says. */
function ask(text: string): void {
  rmSync(playDir(t.f, REF), { recursive: true, force: true });
  cpSync(kept(), playDir(t.f, REF), { recursive: true });
  writeFileSync(join(playDir(t.f, REF), "needs-ruling.md"), text);
}

/** Approves with these words; returns the refusal, or null when the play went on to Build. */
function approve(comment: string, asIs?: boolean): string | null {
  let refused: string | null = null;
  try {
    decideGate(t.f, REF, { gate: "A", decision: "approved", comment, asIs, commented: (c) => (told = c) });
  } catch (e) {
    refused = (e as Error).message;
  }
  expect(loadPlay(t.f, REF).stage).toBe(refused === null ? "build" : "gate_a");
  if (refused !== null) expect(existsSync(join(playDir(t.f, REF), "feedback"))).toBe(false);
  return refused;
}
let told: ApprovalComment | undefined;

/** The approve command a refusal printed, as pasted back, with `<your ruling>` filled in. */
function printed(refusal: string): { comment: string; asIs: boolean } {
  const m = /gw approve acme\/p-01 --gate A --comment (?:"([^"]*)"|'([^']*)')([^.]*)/.exec(refusal)!;
  let n = 0;
  return { comment: (m[1] ?? m[2])!.replace(/<your ruling>/g, () => `pasted ${++n}`), asIs: m[3]!.includes("--as-is") };
}

/** What Build reads. */
function read(): string {
  const dir = join(playDir(t.f, REF), "feedback");
  return readdirSync(dir).filter((n) => n.startsWith("gate-A-rulings-")).map((n) => readFileSync(join(dir, n), "utf8")).join("\n");
}
const rulingsRead = () => personsWords(read()).split("\n\n").slice(2).join("\n").trim().split("\n");

const QUESTIONS = ["Keep the 25 cap? Recommended: yes.", "Mail EU contacts? Recommended: no."];
/** How a file marks its first and second question, and the numbers a person would type for them. */
const STYLES: [style: string, marks: [string, string], names?: [string, string]][] = [
  ["1.", ["1. ", "2. "]],
  ["1)", ["1) ", "2) "]],
  ["1:", ["1: ", "2: "]],
  ["1 –", ["1 – ", "2 – "]],
  ["1.Keep", ["1.", "2."]],
  ["1\\.", ["1\\. ", "2\\. "]],
  ["**1.**", ["**1.** ", "**2.** "]],
  ["**1)**", ["**1)** ", "**2)** "]],
  ["01.", ["01. ", "02. "]],
  ["01)", ["01) ", "02) "]],
  ["09. and 10.", ["09. ", "10. "], ["9", "10"]],
  ["(1)", ["(1) ", "(2) "]],
  ["**(1)**", ["**(1)** ", "**(2)** "]],
  ["[1]", ["[1] ", "[2] "]],
  ["#1", ["#1 ", "#2 "]],
  ["#1:", ["#1: ", "#2: "]],
  ["1️⃣", ["1️⃣ ", "2️⃣ "]],
  ["> 1.", ["> 1. ", "> 2. "]],
  ["- [ ] 1.", ["- [ ] 1. ", "- [ ] 2. "]],
  ["- 1.", ["- 1. ", "- 2. "]],
  ["- **1.**", ["- **1.** ", "- **2.** "]],
  ["Question 1:", ["Question 1: ", "Question 2: "]],
  ["**Question 1 (cap).**", ["**Question 1 (cap).** ", "**Question 2 (EU).** "]],
  ["**Decision 1 — cap.**", ["**Decision 1 — cap.** ", "**Decision 2 — EU.** "]],
  ["## 1.", ["## 1. ", "## 2. "]],
  ["## 1", ["## 1 ", "## 2 "]],
  ["### Decision 1:", ["### Decision 1: ", "### Decision 2: "]],
  ["### Decision 01:", ["### Decision 01: ", "### Decision 02: "]],
  ["### Question 1, then the text", ["### Question 1\n\n", "### Question 2\n\n"]],
  ["### Decision D-01:", ["### Decision D-01: ", "### Decision D-02: "], ["D1", "D2"]],
  ["1.1", ["1.1 ", "1.2 "], ["1.1", "1.2"]],
  ["1.1.", ["1.1. ", "1.2. "], ["1.1", "1.2"]],
  ["## 1.1", ["## 1.1 ", "## 1.2 "], ["1.1", "1.2"]],
  ["D1.", ["D1. ", "D2. "], ["D1", "D2"]],
  ["- D1:", ["- D1: ", "- D2: "], ["D1", "D2"]],
  ["**R1**:", ["**R1**: ", "**R2**: "], ["R1", "R2"]],
  ["Q3:", ["- Q3: ", "- Q5: "], ["Q3", "Q5"]],
  ["A.", ["A. ", "B. "], ["A", "B"]],
  ["a)", ["a) ", "b) "], ["a", "b"]],
  ["(a)", ["(a) ", "(b) "], ["A", "B"]],
  ["## A.", ["## A. ", "## B. "], ["A", "B"]],
  ["Question A:", ["Question A: ", "Question B: "], ["A", "B"]],
  ["i.", ["i. ", "ii. "], ["i", "ii"]],
  ["a bullet", ["- ", "- "]],
];
const TABLES: [string, string, [string, string]?][] = [
  ["| 1 |", "| # | Decision | Recommendation |\n|---|---|---|\n| 1 | Keep the 25 cap? | yes |\n| 2 | Mail EU contacts? | no |\n"],
  ["| 01 |", "| # | Decision | Recommendation |\n|---|---|---|\n| 01 | Keep the 25 cap? | yes |\n| 02 | Mail EU contacts? | no |\n"],
  ["| D1 |", "| # | Decision | Recommendation |\n|---|---|---|\n| D1 | Keep the 25 cap? | yes |\n| D2 | Mail EU contacts? | no |\n", ["D1", "D2"]],
  ["a table without numbers", "| Decision | Recommendation |\n|---|---|\n| Keep the 25 cap? | yes |\n| Mail EU contacts? | no |\n"],
];
const FILES: [string, string, [string, string]][] = [
  ...STYLES.map(([style, marks, names]): [string, string, [string, string]] => [style, `# Needs a ruling\n\n${QUESTIONS.map((q, i) => marks[i] + q).join("\n\n")}\n`, names ?? ["1", "2"]]),
  ...TABLES.map(([style, text, names]): [string, string, [string, string]] => [style, `# Needs a ruling\n\n${text}`, names ?? ["1", "2"]]),
];

test("every numbering style asks both questions, and takes both rulings in one go", () => {
  for (const [style, text, [a, b]] of FILES) {
    expect([style, askedIn(text).map((d) => [d.name, d.question.replace(/^\(?\w+\)?\. /, ""), d.recommendation])]).toEqual([style, [[a.toUpperCase(), "Keep the 25 cap?", "yes"], [b.toUpperCase(), "Mail EU contacts?", "no"]]]);
    ask(text);
    expect([style, approve(`${a}: 25 a day; ${b}: only opted in`)]).toEqual([style, null]);
    expect([style, told!.rulings.map((r) => [r.name, r.ruling])]).toEqual([style, [[a.toUpperCase(), "25 a day"], [b.toUpperCase(), "only opted in"]]]);
    expect([style, rulingsRead()]).toEqual([style, [`${a}: 25 a day`, `${b}: only opted in`]]);
  }
});

test.each<[string, (names: [string, string]) => string, string[]]>([
  ["one of the two", ([a]) => `${a}: 25 a day`, ["25 a day"]],
  ["1 and 2, whatever the file says", () => "1: 25 a day; 2: only opted in", ["25 a day", "only opted in"]],
  ["both in brackets", ([a, b]) => `(${a}) 25 a day, (${b}) only opted in`, ["25 a day", "only opted in"]],
])("whatever the style, the printed command gets to Build with every ruling in what Build reads: %s typed", (_, typed, rulings) => {
  for (const [style, text, names] of [
    ...FILES,
    // Styles gw doesn't read as numbers.
    ["①", `① ${QUESTIONS[0]}\n② ${QUESTIONS[1]}\n`, ["1", "2"]],
    ["First:", `First: ${QUESTIONS[0]}\nSecond: ${QUESTIONS[1]}\n`, ["1", "2"]],
    ["1st:", `1st: ${QUESTIONS[0]}\n2nd: ${QUESTIONS[1]}\n`, ["1", "2"]],
  ] as [string, string, [string, string]][]) {
    const words = typed(names);
    ask(text);
    let refused = approve(words);
    if (refused !== null) {
      const command = printed(refused);
      refused = approve(command.comment, command.asIs);
    }
    expect([style, words, refused]).toEqual([style, words, null]);
    const lines = rulingsRead();
    expect([style, words, rulings.filter((r) => !lines.some((l) => l.includes(` ${r}`)))]).toEqual([style, words, []]);
  }
});

test("a number is the same with or without its zero, bracket or word, on both sides", () => {
  for (const file of ["1. ", "01. ", "### Decision 01: "]) {
    for (const words of ["1: yes; 2: no", "01: yes; 02: no", "(1) yes; (2) no", "[1] yes; [2] no", "#1: yes; #2: no", "Question 1: yes, question 2: no", "Decision 01: yes; decision 02: no", "1 and 2 as recommended", "1 to 2 as recommended", "01-02 as recommended"]) {
      ask(QUESTIONS.map((q, i) => file.replace("1", String(i + 1)) + q).join("\n"));
      expect([file, words, approve(words)]).toEqual([file, words, null]);
      expect(told!.rulings.map((r) => r.name)).toEqual(["1", "2"]);
    }
  }
  // A range follows the file's order when its numbers aren't plain ones.
  ask("A. X? Recommended: yes.\nB. Y? Recommended: yes.\nC. Z? Recommended: yes.\n");
  expect(approve("a-c as recommended")).toBeNull();
  expect(told!.rulings).toHaveLength(3);
  // `1` is D1's when nothing else is 1, and Build is told so.
  ask("D1. X? Recommended: yes.\nD2. Y? Recommended: yes.\n");
  expect(approve("1: weekly; D2: no")).toBeNull();
  expect(rulingsRead()).toEqual(["D1: weekly", "D2: no"]);
});

test("a ruling on a number gw doesn't know waits for --as-is, then goes to Build; nothing else is filled in beside it", () => {
  ask("1. Keep 25? Recommended: yes.\n2. Mail EU? Recommended: no.\n");
  const one = approve("1: no; 2: yes; 7: weekly")!;
  expect(one).toContain(`"7: weekly" isn't a plain yes or a ruling that starts with the number or key of an open decision`);
  expect(one).toContain(`with your rulings going to Build and any other words only on record: gw approve acme/p-01 --gate A --comment "1: no; 2: yes; 7: weekly" --as-is.`);
  expect(approve("1: no; 2: yes; 7: weekly", true)).toBeNull();
  expect(rulingsRead()).toEqual(["1: no", "2: yes", "7: weekly"]);
  ask("A. Keep 25? Recommended: yes.\nB. Mail EU? Recommended: no.\n");
  expect(approve("1: yes; 2: yes")).toContain(`--comment "1: yes; 2: yes; A: <your ruling>; B: <your ruling>" --as-is.`);
  // Undecided is no ruling, and a clock time isn't one either.
  ask("1. Keep 25? Recommended: yes.\n");
  expect(approve("1: no; 7: ?; 10:00 Monday", true)).toBeNull();
  expect(rulingsRead()).toEqual(["1: no"]);
});

const SECTIONS = "# Needs a ruling\n\n## Targeting\n1. Which countries? Recommended: US.\n2. Keep the cap? Recommended: yes.\n\n## Cost\n1. Keep the cap? Recommended: no.\n2. Which model? Recommended: small.\n";

test("numbers that start again are numbered by gw: at Gate A, in the commands and in what Build reads", async () => {
  ask(SECTIONS);
  const asked = ["1. Targeting: Which countries? (recommended: US)", "2. Targeting: Keep the cap? (recommended: yes)", "3. Cost: Keep the cap? (recommended: no)", "4. Cost: Which model? (recommended: small)"];
  expect(ownNumbers(openDecisions(t.f, REF))!.lines).toEqual(asked);
  const shown = gateReviewLines(t.f, loadPlay(t.f, REF), "A").map((l) => l.text.trim());
  expect(shown).toEqual(expect.arrayContaining(["The file uses a number more than once, so gw numbered its questions. Rule on them by these numbers:", ...asked]));
  const refused = approve("1: DACH; 3: yes")!;
  expect(refused).toContain(`Still open: ${asked[1]}; ${asked[3]}.`);
  expect(refused).toContain(`--comment "1: DACH; 3: yes; rest as recommended"`);
  // Both sections' own numbers: gw can't tell a second answer from a change of mind, so neither is dropped quietly.
  const twice = approve("1: DACH; 2: no; 1: yes; 2: large")!;
  expect(twice).toContain(`"1: yes" is a second answer to a number the file uses more than once`);
  expect(twice).toContain(`--comment "1: <your ruling>; 2: <your ruling>; rest as recommended"`);
  expect(approve("1: DACH; 3: yes; rest as recommended")).toBeNull();
  expect(rulingsRead()).toEqual(["1: DACH", "3: yes", "rest as recommended"]);
  for (const q of asked) expect(read()).toContain(`- ${q}`);
  expect(isGateApproved(t.f, REF, "A")).toBe(true);

  // The popup shows and uses the same numbers.
  ask(SECTIONS);
  const lines: string[] = [];
  const keys: (string | null)[] = ["approve", "1: DACH; 2: no; 3: yes; 4: large"];
  const prompts: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    await gatesPopup(t.f, { asker: { question: async (p) => (prompts.push(p), keys.shift() ?? null), close() {} } });
  } finally {
    console.log = log;
  }
  expect(lines.join("\n").replace(/\x1b\[\d+m/g, "").replace(/\s+/g, " ")).toContain(asked[3]!);
  expect(prompts.join("\n")).toContain("your rulings on 1, 2, 3, 4");
  expect(rulingsRead()).toEqual(["1: DACH", "2: no", "3: yes", "4: large"]);
});

test("through the CLI: gw show numbers the questions, and the printed command run as printed gets to Build", () => {
  const sh = (command: string) => {
    const gw = `gw() { bun "${join(import.meta.dir, "..", "src", "cli", "main.ts")}" "$@"; }`;
    const r = Bun.spawnSync(["bash", "-c", `${gw}; ${command}`], { cwd: t.f.root, env: { ...process.env, GREENWARE_STATE_DIR: join(t.f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", NO_COLOR: "1", COLUMNS: "5000" } });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  ask(SECTIONS.replace(/^(\d)\./gm, "0$1."));
  expect(sh("gw show acme/p-01").out).toContain("3. Cost: Keep the cap? (recommended: no)");
  const refused = sh(`gw approve acme/p-01 --gate A --comment "01: DACH; 03: yes" --no-run`);
  expect([refused.code, refused.err]).toEqual([1, expect.stringContaining("Still open: 2. ")]);
  const command = /gw approve acme\/p-01 --gate A --comment "[^"]*"/.exec(refused.err)![0];
  const done = sh(`${command} --no-run`);
  expect([done.code, done.err]).toEqual([0, ""]);
  expect(done.out).toContain("4. Cost: Which model? → as recommended: small");
  expect(rulingsRead()).toEqual(["01: DACH", "03: yes", "rest as recommended"]);
});

test("no question is left out: repeated numbers, lists under numbered titles, and questions beside the list", () => {
  const names = (text: string) => askedIn(text).map((d) => `${d.name}. ${d.question}`);
  expect(names("## 1. Targeting\n1. Geo?\n2. Size?\n## 2. Cost\n1. Cap?\n2. Keep?\n")).toEqual(["1. Targeting: Geo?", "2. Targeting: Size?", "3. Cost: Cap?", "4. Cost: Keep?"]);
  expect(names("1. Geo?\n1. Size?\n1. Cap?\n")).toEqual(["1. Geo?", "2. Size?", "3. Cap?"]);
  expect(names("1. Targeting\n  1.1 Geo?\n  1.2 Size?\n2. Cap?\n")).toEqual(["1.1. Geo?", "1.2. Size?", "2. Cap?"]);
  expect(names("| # | Decision |\n|---|---|\n| 1 | Geo? |\n| 1 | Size? |\n")).toEqual(["1. Geo?", "2. Size?"]);
  expect(names("1. Geo?\n2. Size?\n\n## Also\n- Mail EU?\n")).toEqual(["1. Geo?", "2. Size?", "3. Mail EU?"]);
  // Options stay part of their question, lettered or numbered.
  expect(names("1. Cap?\na) 25\nb) 50\n2. EU?\na) yes\nb) no\n")).toEqual(["1. Cap? a) 25 b) 50", "2. EU? a) yes b) no"]);
  expect(names("## 1. Cap\nOptions:\n1. 25\n2. 50\n\n## 2. EU\nMail?\n")).toEqual(["1. Cap Options: 1. 25 2. 50", "2. EU Mail?"]);
  // The file's own numbers stand when they name each question.
  expect(askedIn("1. Geo?\n2. Size?\n").some((d) => d.numberedBy)).toBe(false);
  ask("1. Geo? Recommended: US.\n2. Size? Recommended: 50.\n");
  expect(gateReviewLines(t.f, loadPlay(t.f, REF), "A").some((l) => /gw (?:numbered|did)/.test(l.text))).toBe(false);
  expect(approve("1: DACH; 2: 200")).toBeNull();
  expect(read()).toEndWith("\n\n1: DACH\n2: 200\n");
});

test("the planner's words beside the rulings never count as the person's", () => {
  const dir = playDir(t.f, REF);
  ask("- Mail EU contacts? (`geo.other` waits.) Recommended: no.\n- Keep 25? Recommended: yes.\n");
  expect(approve("1: no; 2: yes")).toBeNull();
  expect(read()).toContain("geo.other");
  expect(personsWords(read())).not.toContain("geo.other");
  writeFileSync(join(dir, "requirements.json"), JSON.stringify({ decisions: [{ id: "D1", title: "Who" }], requirements: [{ key: "geo.other", decisions: ["D1"], need: "x", status: "verified", answer: "US", source: "client", evidence: "e", recommendation: "" }] }));
  savePlay(t.f, { ...loadPlay(t.f, REF), blockedAtResearch: ["geo.other"] });
  expect(keysLeftBlockedWithoutRuling(t.f, REF)).toEqual(["geo.other"]);
});

test("a recommendation is printed as the planner meant it, and one that says no or waits is never taken in bulk", () => {
  for (const [said, recommendation, follow, quoted] of [
    ["Raise the cap? I don't recommend raising it.", "I don't recommend raising it.", false, true],
    ["Raise the cap? I do not recommend raising it.", "I do not recommend raising it.", false, true],
    ["Mail EU? We would not recommend mailing them.", "We would not recommend mailing them.", false, true],
    ["Raise the cap? Not recommended.", "Not recommended.", false, true],
    ["Raise the cap? Neither option is recommended.", "Neither option is recommended.", false, true],
    ["Keep 25 (recommended) or 50?", "Keep 25 (recommended) or 50?", true, true],
    ["Cap? 25 is recommended: 50 breaks it.", "25 is recommended: 50 breaks it.", true, true],
    ["Raise it? I do not recommend raising it. I recommend 25.", "25", true],
    ["Mail EU? If legal agrees, I recommend yes.", "If legal agrees, I recommend yes.", false, true],
    ["Mail EU? Recommended: hold off until legal signs.", "hold off until legal signs", false],
    ["Build it? Recommended: don't build this.", "don't build this", false],
    ["Mail EU? Recommended: yes, once legal approves.", "yes, once legal approves", false],
    ["Cap? Recommended: ask the client.", "ask the client", false],
    ["Go? Recommended: reject.", "reject", false],
    ["Go? Recommended: reject this plan.", "reject this plan", false],
    // Rows, not the plan.
    ["Rows without a domain? Recommended: reject them.", "reject them", true],
    ["Rows without a domain? Recommended: reject rows with no domain.", "reject rows with no domain", true],
    // Ordinary answers, as on main.
    ["Mail EU? I recommend no: consent is missing.", "no: consent is missing", true],
    ["Cap? Recommended: once a day.", "once a day", true],
    ["Miss? Recommended: return null when nothing matches.", "return null when nothing matches", true],
    ["Steps? Recommended: wait 2 days between emails.", "wait 2 days between emails", true],
    ["Cap? My recommendation is to keep 25.", "keep 25", true],
    ["Do you recommend it?", null, false],
    ["The CRM suggests EU rows exist. Keep them?", null, false],
  ] as [string, string | null, boolean, boolean?][]) {
    const d = askedIn(`1. ${said}\n`)[0]!;
    expect([said, d.recommendation, d.follow, Boolean(d.quoted)]).toEqual([said, recommendation, follow, Boolean(quoted)]);
  }
  expect(followable("have the CRM owner fill it in. The alternative is to treat accounts with a won deal as customers")).toBe(true);

  ask("1. Raise the cap? I don't recommend raising it.\n2. Rows without a domain? Recommended: reject them.\n3. Keep 25 (recommended) or 50?\n");
  const refused = approve("all as recommended")!;
  expect(refused).toContain(`1. Raise the cap? (the planner wrote: "I don't recommend raising it.")`);
  expect(refused).toContain(`--comment "2 as recommended; 3 as recommended; 1: <your ruling>"`);
  expect(approve("1 as recommended; 2: no; 3: 25")).toContain(`"1 as recommended" takes a recommendation that says no, waits or sets a condition`);
  expect(approve("1: keep it; rest as recommended")).toBeNull();
  expect(told!.rulings.map((r) => r.ruling)).toEqual(["keep it", "as recommended: reject them", `as recommended: "Keep 25 (recommended) or 50?"`]);
});

test("a number inside a ruling doesn't cut it off", () => {
  for (const [words, a, b] of [
    ["1: no (see 2) for why; 2: 10am", "no (see 2) for why", "10am"],
    ["1: no (see 2: the cap) for why, 2: 10am", "no (see 2: the cap) for why", "10am"],
    ["1: no, same as 2) above; 2: 10am", "no, same as 2) above", "10am"],
    ["1: raise it to 25, 30. Then weekly; 2: no", "raise it to 25, 30. Then weekly", "no"],
    ["(1) no, the reason in (2) applies; (2) 10am", "no, the reason in (2) applies", "10am"],
    ["1: cap at 2 (max 3), 2: 10am", "cap at 2 (max 3)", "10am"],
    ["1: no (the reason: 2) for why; 2: 10am", "no (the reason: 2) for why", "10am"],
    ["1: no, same as 2: weekly; 2: 10am", "no, same as 2: weekly", "10am"],
    ["1: only opted in, 2: 10am", "only opted in", "10am"],
  ] as const) {
    ask("1. Raise the cap? Recommended: no.\n2. When does it run? Recommended: 9am.\n");
    expect([words, approve(words)]).toEqual([words, null]);
    expect(told!.rulings.map((r) => r.ruling)).toEqual([a, b]);
  }
  // Where it could be 2's answer, gw asks, and never fills a recommendation in over it.
  ask("1. Raise the cap? Recommended: no.\n2. When does it run? Recommended: 9am.\n3. Post? Recommended: yes.\n");
  for (const words of ["1: only opted in 2: 10am", "1. yes 2. 10am"]) {
    const refused = approve(words)!;
    expect(refused).toContain("runs several numbers together (put ; between them), so question 1 still needs");
    expect(refused).toContain('--comment "1: <your ruling>; 2: <your ruling>; rest as recommended"');
  }
});

test("more ways to take every recommendation; yes to all only where each one is a yes", () => {
  for (const words of ["yes, all as recommended", "all recommended", "All recommended.", "rest recommended"]) {
    ask("1. Keep 25? Recommended: yes.\n2. Mail EU? Recommended: no.\n");
    expect([words, approve(words)]).toEqual([words, null]);
  }
  ask("1. Keep 25? Recommended: yes.\n2. Mail EU? Recommended: no.\n");
  expect(approve("yes to all")).toContain("isn't a plain yes");
  ask("1. Keep 25? Recommended: yes.\n2. Mail EU? Recommended: yes, with an opt-out.\n");
  expect(approve("yes to all")).toBeNull();
});

test("a function's spec: its numbers read the same way, and what is already decided isn't asked", () => {
  const names = (body: string) => openInSpec(`## Goal\nx\n## Open decisions\n${body}\n## Acceptance criteria\n1. Normalizes a domain. (A1)\n`).map((d) => d.name);
  expect(names("01. On a miss? Recommended: null.\n02. Cap at 5? Recommended: yes.")).toEqual(["1", "2"]);
  expect(names("(1) On a miss?\n(2) Cap at 5?")).toEqual(["1", "2"]);
  for (const none of ["None.", "There are none.", "There are no open decisions.", "Nothing."]) expect([none, names(none)]).toEqual([none, []]);
  expect(names("1. Decided: lower case.\n2. On a miss?")).toEqual(["2"]);
  expect(openInSpec("## Goal\nx\n## Decisions made\n1. Lower case the domain.\n2. Trim it.\n")).toEqual([]);
  // Two sections that both start at 1 are both asked.
  expect(openInSpec("## Open decisions\n1. On a miss?\n## Decisions for the client\n1. Cap at 5?\n").map((d) => [d.name, d.numberedBy])).toEqual([["1", "repeated"], ["2", "repeated"]]);
});
