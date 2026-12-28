/**
 * A ruling reaches the question it names, with or without a leading zero or a repeated number, and every ruling a person
 * types is in the file Build reads (ORCHID-756). Every question the reader of #328 lists is still listed. Called
 * directly, on one play at Gate A.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type ApprovalComment, isGateApproved, openDecisions, ownNumbers } from "../src/core/gates.ts";
import { showJson } from "../src/cli/views.ts";
import { FactoryError } from "../src/core/factory.ts";
import { askedIn, followable, openInSpec, personsWords } from "../src/core/open-decisions.ts";
import { loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { keysLeftBlockedWithoutRuling } from "../src/core/requirements.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { decideRead as decideGate, factoryAtGateA, type TempFactory } from "./helpers.ts";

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
    // Anything else is a crash, not a refusal.
    expect([(e as Error).message, e instanceof FactoryError]).toEqual([(e as Error).message, true]);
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
const rulingsRead = () => personsWords("gate-A-rulings-1.md", read()).split("\n\n").slice(2).join("\n").trim().split("\n");

const QUESTIONS = ["Keep the 25 cap? Recommended: yes.", "Mail EU contacts? Recommended: no."];
/** How a file marks its first and second question, and the numbers those have. */
const STYLES: [style: string, marks: [string, string], names?: [string, string]][] = [
  ["1.", ["1. ", "2. "]],
  ["1)", ["1) ", "2) "]],
  ["1:", ["1: ", "2: "]],
  ["1 –", ["1 – ", "2 – "]],
  ["**1.**", ["**1.** ", "**2.** "]],
  ["01.", ["01. ", "02. "]],
  ["01)", ["01) ", "02) "]],
  ["**01.**", ["**01.** ", "**02.** "]],
  ["09. and 10.", ["09. ", "10. "], ["9", "10"]],
  ["#1:", ["#1: ", "#2: "]],
  ["Question 1:", ["Question 1: ", "Question 2: "]],
  ["## 1.", ["## 1. ", "## 2. "]],
  ["### Decision 1:", ["### Decision 1: ", "### Decision 2: "]],
  ["### Decision 01:", ["### Decision 01: ", "### Decision 02: "]],
  ["Q3:", ["- Q3: ", "- Q5: "], ["Q3", "Q5"]],
  ["Q03:", ["- Q03: ", "- Q05: "], ["Q3", "Q5"]],
  ["a bullet", ["- ", "- "]],
];
const TABLE = (a: string, b: string) => `| # | Decision | Recommendation |\n|---|---|---|\n| ${a} | Keep the 25 cap? | yes |\n| ${b} | Mail EU contacts? | no |\n`;
const listed = ([a, b]: [string, string]) => `# Needs a ruling\n\n${a}${QUESTIONS[0]}\n\n${b}${QUESTIONS[1]}\n`;
const FILES: [string, string, [string, string]][] = [
  ...STYLES.map(([style, marks, names]): [string, string, [string, string]] => [style, listed(marks), names ?? ["1", "2"]]),
  ["| 1 |", TABLE("1", "2"), ["1", "2"]],
  ["| 01 |", TABLE("01", "02"), ["1", "2"]],
];
/** Styles gw doesn't read: the file is one question, and the person types its own numbers. */
const UNREAD: [string, string, [string, string]][] = ([
  ["(1)", ["(1) ", "(2) "]],
  ["[1]", ["[1] ", "[2] "]],
  ["#1", ["#1 ", "#2 "]],
  ["**Question 1 (cap).**", ["**Question 1 (cap).** ", "**Question 2 (EU).** "]],
  ["1.1", ["1.1 ", "1.2 "], ["1.1", "1.2"]],
  ["D1.", ["D1. ", "D2. "], ["D1", "D2"]],
  ["A.", ["A. ", "B. "], ["A", "B"]],
  ["(a)", ["(a) ", "(b) "], ["a", "b"]],
  ["ii.", ["i. ", "ii. "], ["i", "ii"]],
  ["①", ["① ", "② "]],
  ["First:", ["First: ", "Second: "]],
] as [string, [string, string], [string, string]?][]).map(([style, marks, names]) => [style, listed(marks), names ?? ["1", "2"]]);

test("every numbering gw reads asks both questions, and takes both rulings in one go", () => {
  for (const [style, text, [a, b]] of FILES) {
    expect([style, askedIn(text).map((d) => [d.name, d.question, d.recommendation])]).toEqual([style, [[a, "Keep the 25 cap?", "yes"], [b, "Mail EU contacts?", "no"]]]);
    ask(text);
    expect([style, approve(`${a}: 25 a day; ${b}: only opted in`)]).toEqual([style, null]);
    expect([style, told!.rulings.map((r) => [r.name, r.ruling])]).toEqual([style, [[a, "25 a day"], [b, "only opted in"]]]);
    expect([style, rulingsRead()]).toEqual([style, [`${a}: 25 a day`, `${b}: only opted in`]]);
  }
});

test.each<[string, (names: [string, string]) => string, string[]]>([
  ["one of the two", ([a]) => `${a}: 25 a day`, ["25 a day"]],
  ["the file's own numbers", ([a, b]) => `${a}: 25 a day; ${b}: only opted in`, ["25 a day", "only opted in"]],
  ["1 and 2, whatever the file says", () => "1: 25 a day; 2: only opted in", ["25 a day", "only opted in"]],
  ["both in brackets", ([a, b]) => `(${a}) 25 a day, (${b}) only opted in`, ["25 a day", "only opted in"]],
])("whatever the style, the printed command gets to Build with every ruling in what Build reads: %s typed", (_, typed, rulings) => {
  for (const [style, text, names] of [...FILES, ...UNREAD]) {
    const words = typed(names);
    ask(text);
    let refused = approve(words);
    if (refused !== null) {
      // Numbers of another list: gw doesn't guess which question each is for. It says it leaves them out, and asks.
      if (refused.includes("no open decision has") && refused.includes("It leaves out ")) {
        expect([style, words, refused.includes("--as-is"), /<your ruling>/.test(refused)]).toEqual([style, words, false, true]);
        continue;
      }
      const command = printed(refused);
      refused = approve(command.comment, command.asIs);
    }
    expect([style, words, refused]).toEqual([style, words, null]);
    const lines = rulingsRead();
    expect([style, words, rulings.filter((r) => !lines.some((l) => l.includes(` ${r}`)))]).toEqual([style, words, []]);
  }
});

/**
 * What #328's reader (27e29047) lists for each style and what follows the questions: `<name>. <question> → <recommendation>`.
 * Its own gaps are here as they were: a table or a section can stand in for questions with no number (ORCHID-775).
 */
const TITLES = ["# Needs a ruling\n\n", "", "# GTM-12: Targeting\n\n", "# Decisions needed at Gate A\n\n"];
const AFTER = {
  "nothing": "",
  "a table": "\n\n| Account | Deals |\n|---|---|\n| 1 | 14 |\n| 2 | 9 |",
  "a footnote": "\n\n[1] https://example.com/1",
  "an id heading": "\n\n## A2: what the data shows\nNorthwind has 14 deals.",
  "bullets": "\n\n- Northwind has 14 deals.\n- Globex has 9.",
  "a section": "\n\n## Background\nWhy did the count drop? A field was renamed.",
};
type Lists = Record<keyof typeof AFTER, string[]>;
const NUMBERED: Lists = {
  "nothing": ["1. Keep the 25 cap? → yes", "2. Mail EU contacts? → no"],
  "a table": ["1. Keep the 25 cap? → yes", "2. Mail EU contacts? → no. | Account | Deals | |---|---| | 1 | 14 | | 2 | 9 |"],
  "a footnote": ["1. Keep the 25 cap? → yes", "2. Mail EU contacts? → no. [1] https://example.com/1"],
  "an id heading": ["1. Keep the 25 cap? → yes", "2. Mail EU contacts? → no"],
  "bullets": ["1. Keep the 25 cap? → yes", "2. Mail EU contacts? → no. Northwind has 14 deals. Globex has 9"],
  "a section": ["1. Keep the 25 cap? → yes", "2. Mail EU contacts? → no"],
};
const Q3 = Object.fromEntries(Object.entries(NUMBERED).map(([k, v]) => [k, v.map((l) => l.replace(/^1\./, "Q3.").replace(/^2\./, "Q5."))])) as Lists;
const LISTS: [style: string, questions: string, lists: Lists][] = [
  ["1.", `1. ${QUESTIONS[0]}\n2. ${QUESTIONS[1]}`, NUMBERED],
  ["**2)**", `**1)** ${QUESTIONS[0]}\n**2)** ${QUESTIONS[1]}`, NUMBERED],
  ["## 1.", `## 1. ${QUESTIONS[0]}\n\n## 2. ${QUESTIONS[1]}`, NUMBERED],
  ["### Decision 1:", `### Decision 1: ${QUESTIONS[0]}\n\n### Decision 2: ${QUESTIONS[1]}`, NUMBERED],
  ["Q3 —", `Q3 — ${QUESTIONS[0]}\nQ5 — ${QUESTIONS[1]}`, Q3],
  ["- Q3:", `- Q3: ${QUESTIONS[0]}\n- Q5: ${QUESTIONS[1]}`, {
    ...Q3,
    "a table": ["Q3.  → null", "Q5.  → null", "1. 14 → null", "2. 9 → null"],
    "bullets": [...Q3.nothing, "1. Northwind has 14 deals. → null", "2. Globex has 9. → null"],
    "a section": ["1. Background Why did the count drop? A field was renamed. → null"],
  }],
  ["| 1 |", TABLE("1", "2").trim(), {
    ...NUMBERED,
    "a table": [...NUMBERED.nothing, "1. 14 → null", "2. 9 → null"],
    "a footnote": NUMBERED.nothing,
    "bullets": NUMBERED.nothing,
  }],
  ["-", `- ${QUESTIONS[0]}\n- ${QUESTIONS[1]}`, {
    ...NUMBERED,
    "a table": ["1. 14 → null", "2. 9 → null"],
    "bullets": [...NUMBERED.nothing, "3. Northwind has 14 deals. → null", "4. Globex has 9. → null"],
    "a section": ["1. Background Why did the count drop? A field was renamed. → null"],
  }],
  ["## Cap", `## Cap\n${QUESTIONS[0]}\n\n## EU\n${QUESTIONS[1]}`, {
    "nothing": ["1. Cap Keep the 25 cap? → yes", "2. EU Mail EU contacts? → no"],
    "a table": ["1. 14 → null", "2. 9 → null"],
    "a footnote": ["1. Cap Keep the 25 cap? → yes", "2. EU Mail EU contacts? → no. [1] https://example.com/1"],
    "an id heading": ["1. Cap Keep the 25 cap? → yes", "2. EU Mail EU contacts? → no"],
    "bullets": ["1. Cap Keep the 25 cap? → yes", "2. EU Mail EU contacts? → no. Northwind has 14 deals. Globex has 9"],
    "a section": ["1. Cap Keep the 25 cap? → yes", "2. EU Mail EU contacts? → no", "3. Background Why did the count drop? A field was renamed. → null"],
  }],
];
const BREAKS = ["\n", "\r\n", "\r", "\u2028", "\u2029", "\u0085"];

test("every question #328 listed is still listed, whole, whatever stands around it and however its lines end", () => {
  for (const [style, questions, lists] of LISTS) for (const after of Object.keys(AFTER) as (keyof typeof AFTER)[]) for (const title of TITLES) for (const br of BREAKS) {
    const asked = askedIn(`${title}${questions}${AFTER[after]}\n`.replaceAll("\n", br));
    // The one case with a number twice is gw's to number: 1 to 4.
    const expected = lists[after].map((l, i) => (style === "| 1 |" && after === "a table" ? l.replace(/^\d+/, String(i + 1)) : l));
    expect([style, after, title, JSON.stringify(br), asked.map((d) => `${d.name}. ${d.question} → ${d.recommendation}`)]).toEqual([style, after, title, JSON.stringify(br), expected]);
  }
});

test("a function's spec loses no question to a heading or a word that sounds settled", () => {
  const names = (body: string, heading = "Open decisions") => openInSpec(`## Goal\nx\n## ${heading}\n${body}\n## Acceptance criteria\n1. Normalizes a domain. (A1)\n`).map((d) => `${d.name}. ${d.question}`);
  for (const heading of ["Open decisions", "Decisions to be made", "Decisions not yet made", "Decisions needed", "Decisions made", "Settled and open decisions"]) expect([heading, names("1. On a miss?\n2. Cap at 5?", heading)]).toEqual([heading, ["1. On a miss?", "2. Cap at 5?"]]);
  expect(names("1. Resolved domains only, or every row?\n2. Decided: lower case.")).toEqual(["1. Resolved domains only, or every row?", "2. Decided: lower case."]);
  expect(names("There is no agreed cap. Pick 25 or 50.")).toEqual(["1. There is no agreed cap. Pick 25 or 50."]);
  expect(names("None.")).toEqual([]);
  // Costs an answer, which is better than losing a question.
  expect(names("There are none.")).toHaveLength(1);
  expect(names("01. On a miss?\n02. Cap at 5?")).toEqual(["1. On a miss?", "2. Cap at 5?"]);
  // Two sections that both start at 1 are both asked.
  expect(openInSpec("## Open decisions\n1. On a miss?\n## Decisions for the client\n1. Cap at 5?\n").map((d) => [d.name, d.numberedBy])).toEqual([["1", "repeated"], ["2", "repeated"]]);
});

test("no text crashes approving or showing the gate", () => {
  const long = 200_000;
  for (const [what, text] of [
    ...BREAKS.map((br): [string, string] => [JSON.stringify(br), `# Needs a ruling${br}${br}1. Keep 25?${br}${br}2. Mail EU? Recommended: no.${br}`]),
    ["U+2028 in a line", "1. Keep\u202825? Recommended:\u2028yes.\n2. Mail EU?\n"],
    ["empty sections", "# \n##\n## \n\n1.\n2. \n###\n|\n||\n| 1 |\n- \n"],
    ["only marks", "1.\n"],
    ["a null byte", "1. Keep\u0000 25?\n"],
    ["a long line", `1. ${"keep it ".repeat(long / 8)}? Recommended: yes.\n2. Mail EU?\n`],
    ["long spaces", `1. Keep${" ".repeat(long)}25?\n${" ".repeat(long)}\n${"\t".repeat(long)}x\n`],
    ["long marks", `${"*".repeat(long)}\n${"#".repeat(long)}\n${"| ".repeat(long / 2)}\n${"1. ".repeat(long / 3)}\n${"(".repeat(long)}\n`],
    ["a long recommendation", `1. Go? Recommended: ${"if once when ".repeat(long / 13)}\n`],
    ["recommended again and again", `1. Go? ${"it recommends ".repeat(long / 14)}\n`],
  ] as [string, string][]) {
    ask(text);
    const at = performance.now();
    const play = loadPlay(t.f, REF);
    expect([what, Array.isArray(gateReviewLines(t.f, play, "A")), showJson(t.f, play).ref]).toEqual([what, true, "acme/p-01"]);
    approve("1: weekly; 2: no");
    openInSpec(`## Open decisions\n${text}`);
    openInSpec(text);
    expect([what, performance.now() - at < 5_000]).toEqual([what, true]);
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
});

test("a ruling on a number gw doesn't know is named and left out of the command; as is, it goes to Build, and nothing else is filled in beside it", () => {
  ask("1. Keep 25? Recommended: yes.\n2. Mail EU? Recommended: no.\n");
  const one = approve("1: no; 2: yes; 7: weekly")!;
  expect(one).toContain(`"7: weekly" starts with a number that no open decision has (they are 1, 2)`);
  expect(one).toMatch(/keeping your rulings: gw approve acme\/p-01 --gate A --comment "1: no; 2: yes" --expect [0-9a-f]{64}\. It leaves out "7: weekly"\./);
  expect(approve("1: no; 2: yes; 7: weekly", true)).toBeNull();
  expect(rulingsRead()).toEqual(["1: no", "2: yes", "7: weekly"]);
  ask("- Q3: Keep 25? Recommended: yes.\n- Q5: Mail EU? Recommended: no.\n");
  expect(approve("1: yes; 2: yes")).toMatch(/--comment "Q3: <your ruling>; Q5: <your ruling>" --expect [0-9a-f]{64}\. It leaves out "1: yes; 2: yes"\./);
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
  expect(shown).toEqual(expect.arrayContaining(["The file uses a number more than once, so gw numbered its questions as listed here. Rule on them by these numbers.", ...asked]));
  const refused = approve("1: DACH; 3: yes")!;
  expect(refused).toContain(`Still open: ${asked[1]}; ${asked[3]}.`);
  expect(refused).toContain(`--comment "1: DACH; 3: yes; rest as recommended"`);
  // Both sections' own numbers: gw can't tell a second answer from a change of mind, so neither is dropped quietly.
  const twice = approve("1: DACH; 2: no; 1: yes; 2: large")!;
  expect(twice).toContain(`"1: DACH" and "1: yes" are different answers to question 1 (give one), "2: no" and "2: large" are different answers to question 2 (give one)`);
  expect(twice).toContain(`--comment "1: <your ruling>; 2: <your ruling>; rest as recommended"`);
  expect(approve("1: DACH; 3: yes; rest as recommended")).toBeNull();
  expect(rulingsRead()).toEqual(["1: DACH", "3: yes", "rest as recommended"]);
  for (const q of asked) expect(read()).toContain(`- ${q}`);
  expect(read()).toContain(`- ${asked[1]} → as recommended: yes\n`);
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

/** Runs a pasted command with this checkout's gw. */
const sh = (command: string) => {
  const gw = `gw() { bun "${join(import.meta.dir, "..", "src", "cli", "main.ts")}" "$@"; }`;
  const r = Bun.spawnSync(["bash", "-c", `${gw}; ${command}`], { cwd: t.f.root, env: { ...process.env, GREENWARE_STATE_DIR: join(t.f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", NO_COLOR: "1", COLUMNS: "5000" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};

test("through the CLI: gw show numbers the questions, and the printed command run as printed gets to Build", () => {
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

test("a repeated number hides no question, and a file whose own numbers name each one is left as it is", () => {
  const names = (text: string) => askedIn(text).map((d) => `${d.name}. ${d.question}`);
  expect(names("1. Geo?\n1. Size?\n1. Cap?\n")).toEqual(["1. Geo?", "2. Size?", "3. Cap?"]);
  expect(names("1. Geo?\n01. Size?\n")).toEqual(["1. Geo?", "2. Size?"]);
  expect(names("- Q3: Geo?\n1. Size?\n1. Cap?\n- Q3: Keep?\n")).toEqual(["Q3. Geo?", "1. Size?", "2. Cap?", "3. Keep?"]);
  expect(askedIn("1. Geo?\n2. Size?\n").some((d) => d.numberedBy)).toBe(false);
  ask("1. Geo? Recommended: US.\n2. Size? Recommended: 50.\n");
  expect(gateReviewLines(t.f, loadPlay(t.f, REF), "A").some((l) => /gw (?:numbered|did\b)/.test(l.text))).toBe(false);
  expect(approve("1: DACH; 2: 200")).toBeNull();
  expect(read()).toEndWith("\n\n1: DACH\n2: 200\n");
});

test("only an approval's rulings hold the planner's questions: the same heading in a rejection is the person's own", () => {
  const theirs = "Rejected.\n\n## Which question each number is\n\nSay geo.other out loud.";
  expect(personsWords("gate-A-1782560000000.md", theirs)).toBe(theirs);
  expect(personsWords("gate-A-rulings-1782560000000.md", theirs)).toBe("Rejected.\n");
  // Through a check that looks for the requirement they named.
  const dir = playDir(t.f, REF);
  writeFileSync(join(dir, "requirements.json"), JSON.stringify({ decisions: [{ id: "D1", title: "Who" }], requirements: [{ key: "geo.other", decisions: ["D1"], need: "x", status: "verified", answer: "US", source: "client", evidence: "e", recommendation: "" }] }));
  savePlay(t.f, { ...loadPlay(t.f, REF), blockedAtResearch: ["geo.other"] });
  expect(keysLeftBlockedWithoutRuling(t.f, REF)).toEqual(["geo.other"]);
  mkdirSync(join(dir, "feedback"), { recursive: true });
  writeFileSync(join(dir, "feedback", "gate-A-1782560000000.md"), theirs);
  expect(keysLeftBlockedWithoutRuling(t.f, REF)).toEqual([]);
});

test("the planner's words beside the rulings never count as the person's", () => {
  const dir = playDir(t.f, REF);
  ask("- Mail EU contacts? (`geo.other` waits.) Recommended: no.\n- Keep 25? Recommended: yes.\n");
  expect(approve("1: no; 2: yes")).toBeNull();
  expect(read()).toContain("geo.other");
  expect(personsWords("gate-A-rulings-1.md", read())).not.toContain("geo.other");
  writeFileSync(join(dir, "requirements.json"), JSON.stringify({ decisions: [{ id: "D1", title: "Who" }], requirements: [{ key: "geo.other", decisions: ["D1"], need: "x", status: "verified", answer: "US", source: "client", evidence: "e", recommendation: "" }] }));
  savePlay(t.f, { ...loadPlay(t.f, REF), blockedAtResearch: ["geo.other"] });
  expect(keysLeftBlockedWithoutRuling(t.f, REF)).toEqual(["geo.other"]);
});

test("a recommendation is printed as the planner meant it, and one that says no or waits is never taken in bulk", () => {
  for (const [said, recommendation, follow, quoted] of [
    ["Raise the cap? I don't recommend raising it.", "I don't recommend raising it.", false, true],
    ["Raise the cap? I do not recommend raising it.", "I do not recommend raising it.", false, true],
    ["Mail EU? We would not recommend mailing them.", "We would not recommend mailing them.", false, true],
    ["Raise the cap? This is not what I recommend: raising it.", "This is not what I recommend: raising it.", false, true],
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
    // Rows, not the plan, but asked as on main.
    ["Rows without a domain? Recommended: reject them.", "reject them", false],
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
  // The play waits, stops or changes, or someone else decides first.
  for (const no of ["get legal's sign-off first", "needs client approval", "no-go", "no go", "stop here", "waiting on finance", "proceed only with consent", "rework the plan", "don't approve this version", "do not build this", "don't build it yet", "do not proceed", "hold off", "hold", "wait for the list", "pause this play", "send the plan back", "yes, unless legal objects", "pending client review", "not yet"]) expect([no, followable(no)]).toEqual([no, false]);
  // What to do with rows, sends and fields.
  for (const yes of ["hold rows with no domain", "pause sends at 100 a day", "exclude customers unless they churned", "Do not build a new field; reuse Tier", "stop sends at 100", "wait 2 days", "drop rows without consent", "don't mail them", "no", "keep 25", "once a week"]) expect([yes, followable(yes)]).toEqual([yes, true]);
  expect(followable(`keep 25${" and so on".repeat(300)}`)).toBe(false);
  expect(followable("have the CRM owner fill it in. The alternative is to treat accounts with a won deal as customers")).toBe(true);

  ask("1. Raise the cap? I don't recommend raising it.\n2. Rows without a domain? Recommended: drop them.\n3. Keep 25 (recommended) or 50?\n");
  const refused = approve("all as recommended")!;
  expect(refused).toContain(`1. Raise the cap? (the planner wrote: "I don't recommend raising it.")`);
  expect(refused).toContain(`--comment "2 as recommended; 3 as recommended; 1: <your ruling>"`);
  expect(approve("1 as recommended; 2: no; 3: 25")).toContain(`"1 as recommended" takes a recommendation that says no, waits or sets a condition`);
  expect(approve("1: keep it; rest as recommended")).toBeNull();
  expect(told!.rulings.map((r) => r.ruling)).toEqual(["keep it", "as recommended: drop them", `as recommended: "Keep 25 (recommended) or 50?"`]);
});

/**
 * The verbs that make #328 (27e29047) refuse `all as recommended`, for each place a recommendation can stand (X) and
 * each sentence after it. What follows the verb never mattered there.
 */
const VERBS = ["approve", "keep", "hold", "reject", "Reject", "rejecting", "do not approve", "don't approve", "don’t approve", "never approve"];
const OBJECTS = ["", " it", " them", " to Plan and load the list", " because the list is missing", " the current plan", " Gate A", " as written", " v1", "/replan", " rows with no domain"];
const THEN = [".", ". Keep the rest.", ". Reject it.", ". Do not approve this version: the job-change list is missing.", ". Don't approve yet."];
const NOT = ["do not approve", "don't approve", "don’t approve"];
const REJECT = ["reject", "Reject", ...NOT];
const REFUSED_BY_MAIN: [form: string, verbs: string[][]][] = [
  ["1. Go? Recommended: X", [REJECT, REJECT, REJECT, VERBS, VERBS]],
  ["1. Go? I recommend X", [REJECT, REJECT, REJECT, VERBS, VERBS]],
  ["1. Go?\n   **Recommendation:** X", [REJECT, REJECT, REJECT, VERBS, VERBS]],
  ["1. Go?\n2. Cap?\n\nRecommended: X", [REJECT, REJECT, REJECT, VERBS, VERBS]],
  ["| # | Decision | Recommendation |\n|---|---|---|\n| 1 | Go? | X |", [REJECT, REJECT, REJECT, VERBS, VERBS]],
  ["1. Go? My recommendation is to X", [NOT, NOT, NOT, VERBS, VERBS]],
  ["1. Go? The recommended cap is 25. X", [NOT, NOT, NOT, VERBS, VERBS]],
  ["1. Go? I don't recommend 50. Recommended: X", [NOT, NOT, NOT, VERBS, VERBS]],
  ["| 1 | Go? | I recommend X |", [NOT, NOT, NOT, VERBS, VERBS]],
  ["There is no\nRecommendation: X", [VERBS, VERBS, VERBS, VERBS, VERBS]],
];

test("whatever #328 refuses to take as recommended is still refused", () => {
  const looser: string[] = [];
  for (const [form, refused] of REFUSED_BY_MAIN) for (const [i, then] of THEN.entries()) for (const verb of refused[i]!) for (const object of OBJECTS) {
    const text = `${form.replace("X", () => verb + object + then)}\n`;
    if (askedIn(text).every((d) => d.follow)) looser.push(text);
  }
  // The rest of what #328 refused: said later, in bold, past what is shown, or once under numbers that start again.
  for (const text of [
    "1. Keep the 25 cap? 25 is the recommended cap. Do not approve this version: the job-change list is missing.\n",
    "1. Go? Recommended: **reject** it.\n",
    "1. Go? Recommended: `reject`, then replan.\n",
    `1. Go? Recommended: ${"keep the cap and ".repeat(12)}do not approve.\n`,
    "## Cap\n1. Keep 25?\n## EU\n1. Mail EU?\n\nRecommended: yes.\n",
    "1. Go? Is 25 recommended? Or 50?\n2. Cap?\n\nRecommended: yes.\n",
    "1. Go?\n2. Cap? 25\n\nrecommended.\n",
    "1. Go?\n",
  ]) if (askedIn(text).every((d) => d.follow)) looser.push(text);
  expect(looser).toEqual([]);
  // A blocked requirement's recommendation takes the same check.
  expect(["reject v1", "keep 25. Do not approve this version"].filter((x) => followable(x))).toEqual([]);
  // In a spec's notes, the second U1 doesn't stand in for the first.
  expect(openInSpec("## Notes\n1. Rows are deduped.\nU1: which cap? Needs a ruling.\n\nU1: I recommend 25.\n").map((d) => [d.name, d.question, d.follow])).toEqual([["U1", "which cap? Needs a ruling.", false]]);
});

test("through the CLI: all as recommended starts nothing when the planner says to reject, or not to approve", () => {
  for (const text of [
    "1. Keep the 25 cap? Recommended: yes.\n2. Build this version without the job-change list? Recommended: reject to Plan and load the list.\n",
    "1. Keep the 25 cap? 25 is the recommended cap. Do not approve this version: the job-change list is missing.\n",
  ]) {
    ask(text);
    const r = sh(`gw approve acme/p-01 --gate A --comment "all as recommended" --no-run`);
    expect([r.code, r.err]).toEqual([1, expect.stringContaining("Nothing was approved")]);
    expect(r.err).toContain("<your ruling>");
    expect([loadPlay(t.f, REF).stage, existsSync(join(playDir(t.f, REF), "feedback"))]).toEqual(["gate_a", false]);
  }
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
  for (const words of ["1: only opted in 2: 10am", "1. only opted in 2. 10am"]) {
    const refused = approve(words)!;
    expect(refused).toContain("runs several numbers together (put ; between them), so question 1 still needs");
    expect(refused).toContain('--comment "1: <your ruling>; 2: <your ruling>; rest as recommended"');
  }
});

test("more ways to take every recommendation; yes to all is shown back where one is a no", () => {
  for (const words of ["yes, all as recommended", "all recommended", "All recommended.", "rest recommended"]) {
    ask("1. Keep 25? Recommended: yes.\n2. Mail EU? Recommended: no.\n");
    expect([words, approve(words)]).toEqual([words, null]);
  }
  ask("1. Keep 25? Recommended: yes.\n2. Mail EU? Recommended: no.\n");
  expect(approve("yes to all")).toContain(`2. Mail EU? → "as recommended: no"`);
  ask("1. Keep 25? Recommended: yes.\n2. Mail EU? Recommended: yes, with an opt-out.\n");
  expect(approve("yes to all")).toBeNull();
});
