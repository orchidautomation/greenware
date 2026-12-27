/** What a person is shown of the approved plan beside a stop Verify declared: the whole section, never a picked passage (ORCHID-796). */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Approved, expectedStopLines, MOST_PLAN_LINES, quoteOf, stopReview } from "../src/core/expected-stops.ts";
import { asWords, linesOf, namesStep, sectionOf, sentencesWith } from "../src/core/plan-steps.ts";
import { errorShown, masked, maskedLines } from "../src/core/secrets.ts";

const none = { assertions: [] };
const STEPS = ["Enrich", "Score", "Find", "Find buyers", "Code: fit score", "Fit >= 70", "Look up v1"];
const quoted = (plan: string, line: string, step = "Enrich") => quoteOf(line, step, plan, none, STEPS)?.plan ?? null;
const from = (plan: string, contract: Approved["contract"] = none): Approved => ({ play: { client: "acme", id: "la-01" }, plan, contract, names: new Map(STEPS.map((s) => [s, s])) });
const stop = (line: string, step = "Enrich", more: object = {}) => ({ nodeId: step, runId: "wfr_1", says: "KeyError", line, error: "KeyError: 'owner'", ...more });
const review = (plan: string, line: string, step = "Enrich", most = MOST_PLAN_LINES) => stopReview({ expectedStops: [stop(line, step)] }, from(plan), most);

const QUOTE = "A failed lookup stops the run";
const REVERSED: [what: string, plan: string, says: string][] = [
  ["a bold label without a colon above a list", `## Build steps\n\n1. Code: \`Enrich\`. Reads the lookup.\n\n   **Must never happen**\n\n   - ${QUOTE}\n   - A blank name\n`, "**Must never happen**"],
  ["the same label outside the item", `## Build steps\n\n**Must never happen**\n\n- \`Enrich\`: ${QUOTE}.\n`, "**Must never happen**"],
  ["an exception in the next item", `## Build steps\n\n- \`Enrich\`: ${QUOTE}.\n- That is only so in the pilot: later, leave the owner blank.\n`, "only so in the pilot"],
  ["a label above a table", `## Build steps\n\n**Faults we have seen**\n\n| Node | What happens |\n|---|---|\n| Enrich | ${QUOTE} |\n`, "**Faults we have seen**"],
  ["a paragraph before", `## Build steps\n\nNone of the stops below may be built.\n\n- \`Enrich\`: ${QUOTE}.\n`, "None of the stops below may be built."],
  ["a paragraph after", `## Build steps\n\n- \`Enrich\`: ${QUOTE}.\n\nWe dropped all of the above on Friday.\n`, "We dropped all of the above on Friday."],
  ["the text that opens the heading above", `## Build steps\n\nThese are the old ideas, and none is built.\n\n### Enrich\n\n${QUOTE}.\n\n### Score\n\nAdds up.\n`, "These are the old ideas, and none is built."],
  ["another part of the step's own section", `## Build steps\n\n### Enrich\n\n#### On errors\n\n${QUOTE}.\n\n#### Exceptions\n\nIn the pilot the owner stays blank.\n\n### Score\n`, "In the pilot the owner stays blank."],
  ["words before the first heading", `Everything about stops here is out of date.\n\n# Plan\n\n- \`Enrich\`: ${QUOTE}.\n`, "Everything about stops here is out of date."],
];

test("whatever turns the quoted line round is on the screen with it", () => {
  for (const [what, plan, says] of REVERSED) {
    const shown = review(plan, "failed lookup stops the run");
    expect([what, shown.some((l) => /^ {2}\d+ \| /.test(l) && l.includes(says))]).toEqual([what, true]);
    expect([what, shown.filter((l) => l.startsWith("> ")).map((l) => l.includes(QUOTE))]).toEqual([what, [true]]);
  }
  // A later section about the same step is named by its line, with the heading it stands under.
  const later = `# Plan\n\n## Build steps\n\n- \`Enrich\`: ${QUOTE}.\n\n## Risks\n\n- We may lose rows.\n- \`Enrich\` must not end the run in the pilot.\n- \`Find\` is slow, \`Enrich\n  \` too.\n`;
  expect(review(later, QUOTE).at(-1)).toBe('The plan also names "Enrich" on line 10 (Risks) and line 11 (Risks).');
  expect(namesStep("Find it. `Find buyers` is next.\nFind buyers\nThen Find, and findings.\nFind\nbuyers", "Find", STEPS).map((x) => x.line + 1)).toEqual([1, 3, 4]);
});

test("part of a sentence that plainly says the opposite is refused, and no other wording is judged", () => {
  const plan = (says: string) => `## Build steps\n\n1. Code: \`Enrich\`. ${says}\n2. Code: \`Score\`. Adds up.\n`;
  expect(quoted(plan("A failed lookup must never stop the run."), "stop the run")).toBeNull();
  expect(quoted(plan("Never let it happen that a failed lookup stops the run: leave the owner blank and go on."), "a failed lookup stops the run")).toBeNull();
  // Words the check doesn't know, in any language, reach the person with everything around them.
  const never = "Never let it happen that a failed lookup stops the run: leave the owner blank.";
  expect(review(plan(never), "a failed lookup stops the run")).toContain(`> 3 | 1. Code: \`Enrich\`. ${never}`);
  expect(quoted(plan("Ohne Treffer bricht der Lauf hier ab."), "bricht der Lauf hier ab")).toEqual([{ from: 2, to: 2 }]);
  expect(quoted(plan("It is a mistake if an empty\n   list **stops the run** here. Leave it blank."), "an empty list stops the run here")).toEqual([{ from: 2, to: 3 }]);
  // Another sentence of the item doesn't make this one say the opposite.
  expect(quoted(plan("A failed lookup stops the run here. A missing owner never stops it."), "failed lookup stops the run")).toHaveLength(1);
  expect(sentencesWith("One stops. Two never stops. Three stops.", asWords("stops. Two"))).toBe("one stops. two never stops.");
});

test("only what the plan says in the step's own item, section or row counts", () => {
  const quote = "An empty list stops the run here";
  expect(quoted("Step 2 `Score`: Takes what `Enrich` found. An empty list stops the run here.", quote)).toBeNull();
  expect(quoted("2. Code: `Score`. Takes what `Enrich` found. An empty list stops the run here.", quote)).toBeNull();
  expect(quoted("Step 1 `Enrich`: reads the list.\nStep 2 `Score`: An empty list stops the run here.", quote)).toBeNull();
  expect(quoted("Step 1 `Enrich`: reads the list.\nStep 2 `Score`: An empty list stops the run here.", quote, "Score")).toEqual([{ from: 1, to: 1 }]);
  for (const plan of [`1. Tool: \`Find buyers\`. ${quote}.`, `- Find buyers: ${quote}.`, `### Find buyers\n\n${quote}.`, `| Node | On an empty list |\n|---|---|\n| Find buyers | ${quote} |`]) {
    expect([plan, quoted(plan, quote, "Find")]).toEqual([plan, null]);
    expect([plan, quoted(plan, quote, "Find buyers")?.length]).toEqual([plan, 1]);
  }
  expect(quoted(`1. Look up v1.2: ${quote}.`, quote, "Look up v1")).toBeNull();
  expect(quoted(`- \`Enrich\` and \`Score\`: ${quote}.`, quote)).toBeNull();
  expect(quoted(`${quote}. This is about \`Enrich\`.`, quote)).toBeNull();
  for (const plan of [`- Enrich: ${quote}.`, `- **Enrich.** ${quote}.`, `3. **\`Enrich\`** (code): ${quote}.`, `### 2. Enrich\n\n${quote}.`, `- \`Enrich\` reads the list. ${quote}.`]) expect([plan, quoted(plan, quote)?.length]).toEqual([plan, 1]);
  for (const step of ["Code: fit score", "Fit >= 70"]) expect(quoted(`4. \`${step}\`. ${quote}.`, quote, step)).toHaveLength(1);
  // The contract's check has to name exactly this step. Its other checks of the step are shown with it.
  const check = (pathNode: string) => ({ assertions: [{ id: "A2", pathNode, statement: `${quote}, and nobody is told` }, { id: "A5", pathNode, statement: "The pilot never stops" }, { id: "A6", pathNode: "Score", statement: "Adds up" }] as never });
  expect(quoteOf(quote, "Find", "", check("Find buyers"), STEPS)).toBeNull();
  expect(quoteOf(quote, "Find", "", check("Find"), STEPS)).toEqual({ plan: [], checks: ["A2"] });
  expect(stopReview({ expectedStops: [stop(quote, "Find")] }, from("- Find: reads.\n", check("Find")), 40)).toEqual([
    'The approved contract\'s checks of "Find" (">" is what Verify quotes):', `> A2 | ${quote}, and nobody is told`, "  A5 | The pilot never stops", 'The plan also names "Find" on line 1.',
  ]);
});

test("a long section is never shown in part: the popup and the board say how many lines it has and what shows them", () => {
  const plan = `## Build steps\n\n- \`Enrich\`: ${QUOTE}.\n${Array.from({ length: 60 }, (_, i) => `- Note ${i}`).join("\n")}\n- None of this is built.\n`;
  expect(review(plan, QUOTE)).toEqual(["Before you approve, read the plan about this stop in gw show acme/la-01: 63 lines, too many to show here"]);
  const whole = review(plan, QUOTE, "Enrich", Infinity);
  expect(whole).toHaveLength(64);
  expect(whole.at(-1)).toBe("  64 | - None of this is built.");
});

test("in the real plans, every line of the section around any line is shown, up to the next heading that ends it", () => {
  const root = join(import.meta.dir, "../fixtures/real-plans");
  let checked = 0;
  for (const dir of readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory())) {
    const plan = readFileSync(join(root, dir.name, "play/plan.md"), "utf8");
    const lines = linesOf(plan);
    // Said without this file's parser: these plans have no headings inside code.
    const fenced = lines.map((_, i) => lines.slice(0, i).filter((l) => l.startsWith("```")).length % 2 === 1);
    const level = (i: number) => (fenced[i] ? 0 : /^(#{1,6}) /.exec(lines[i] ?? "")?.[1]!.length ?? 0);
    for (let at = 0; at < lines.length; at++) {
      let start = at;
      while (start > 0 && !level(start)) start--;
      let end = at + 1;
      while (end < lines.length && !(level(end) && level(end) <= (level(start) || 7))) end++;
      const shown = new Set(sectionOf(plan, at, "No such step", []).flatMap((p) => Array.from({ length: p.to - p.from + 1 }, (_, i) => p.from + i)));
      const missing = Array.from({ length: end - start }, (_, i) => start + i).filter((n) => lines[n]!.trim() && !shown.has(n));
      expect([dir.name, at, missing]).toEqual([dir.name, at, []]);
      checked++;
    }
  }
  expect(checked).toBeGreaterThan(400);
});

test("a heading inside a code block ends no section", () => {
  const plan = `## Build steps\n\n- \`Enrich\`: ${QUOTE}.\n\n\`\`\`py\n# never in the pilot\n\`\`\`js\n## still code\n\`\`\`\n\nNot built.\n\n## Risks\n`;
  expect(review(plan, QUOTE)).toContain("  11 | Not built.");
  expect(review(plan, QUOTE).join("\n")).not.toContain("Risks");
});

test("Gate B asks the person one question, and says what it can't judge", () => {
  const plan = `## Build steps\n\n- \`Enrich\`: ${QUOTE}.\n`;
  const line = (more: object, p = plan) => expectedStopLines({ expectedStops: [stop(QUOTE, "Enrich", more)] }, from(p))[0]!;
  expect(line({})).toBe('To check: "Enrich" stopped in 1 test on made-up inputs. Does the plan ask for this stop? Verify says so, and Greenware can\'t judge that itself. The error it stopped with: "KeyError: \'owner\'". Verify quotes plan.md line 3: gw show acme/la-01 has the whole section.');
  expect(line({ error: undefined, hidden: true })).toContain("holds what looks like a secret, so it isn't shown here: gw clay workflows runs get wfr_1 --nodes shows the run.");
  expect(line({ error: "401 for /v1?key=…" })).toContain('Part of it is left out ("…"): gw clay workflows runs get wfr_1 --nodes shows the run.');
  // Once published, the person has answered it, and gw show no longer prints the section.
  expect(expectedStopLines({ expectedStops: [stop(QUOTE)] }, from(plan), { published: true })).toEqual(['"Enrich" stopped in 1 test on made-up inputs. Verify said the plan asks for this stop, and Greenware can\'t judge that itself. The error it stopped with: "KeyError: \'owner\'". Verify quotes plan.md line 3.']);
  expect(line({}, "# Another plan")).toContain("no longer stand in the approved plan or contract");
});

const KEY = `9fQ2${"xYz81LmN0pQrSt7Uv"}`;

test("the plan's own text is shown without the values that sign in, and otherwise as it is written", () => {
  const plan = `## Build steps\n\n- \`Enrich\`: ${QUOTE} – always.\n- Calls https://api.example.com/v1?api_key=${KEY} with\tthe id.\n- The password is Summer2026!x\n- x-check: must never stop the run\n`;
  expect(review(plan, QUOTE)).toEqual([
    'The approved plan there, whole (plan.md, ">" is what Verify quotes):', "  1 | ## Build steps", `> 3 | - \`Enrich\`: ${QUOTE} – always.`, "  4 | - Calls https://api.example.com/v1?api_key=… with    the id.",
    "  5 | - The password is …", "  6 | - x-check: must never stop the run",
  ]);
  expect(maskedLines(["a", "", `X-Auth:`, `  ${KEY}`, "b"])).toEqual(["a", "", "X-Auth:", "  …", "b"]);
});

test("an error is shown without the values that sign in", () => {
  const v = "Zq7mPl2";
  for (const [error, says] of [
    [`401 for https://api.example.com/v1/people?api_key=${v}&page=${v}#t=${v}`, "401 for https://api.example.com/v1/people?api_key=…&page=…#t=…"],
    [`GET /v1?email=pat%40x.example&amp;k=${v} failed`, "GET /v1?email=…&amp;k=… failed"],
    [`could not connect to pat:${v}@db.example.com:5432/crm`, "could not connect to …@db.example.com:5432/crm"],
    [`dsn=postgres://pat:${v}@db.example.com/crm refused`, "…@db.example.com/crm refused"],
    [`https://${v}@git.example.com/x.git not found`, "…@git.example.com/x.git not found"],
    [`request failed, headers: {'X-Auth': '${v}', "Accept": "json"}`, `request failed, headers: {'X-Auth': '…', "Accept": "json"}`],
    [`{\\"X-Api-Key\\": \\"${v}\\", \\"a\\": 1}`, `{\\"X-Api-Key\\": \\"…\\", \\"a\\": 1}`],
    [`[('x-session', '${v} ${v}')]`, "[('x-session', '…')]"],
    [`X-Auth-Token: ${v}\nStatus: 403`, "X-Auth-Token: … Status: 403"],
    [`Authorization: Bearer ${v}\nStatus: 403`, "Authorization: … Status: 403"],
    [`Cookie: a=${v}; b=${v}\nStatus: 403`, "Cookie: … Status: 403"],
    [`auth_token=${v} was refused`, "auth_token=… was refused"],
    [`KeyError: '${KEY}'`, "KeyError: '…'"],
    ["4f9a2c7be1d04f9a2c7be1d0 is not a valid key", "… is not a valid key"],
    [`GET https://api.example.com/v1/${KEY}/people failed`, "GET https://api.example.com/v1/…/people failed"],
    [`X-Auth:\n  ${v}\nStatus: 403`, "X-Auth: … Status: 403"],
    [`password "${v} ${v}" was refused`, 'password "…" was refused'],
    [`secret_key => ${v}, retry`, "secret_key => …, retry"],
  ]) {
    expect(errorShown(error!)).toBe(says!);
    expect(errorShown(errorShown(error!))).toBe(says!);
  }
  // What signs nobody in stays as it is.
  for (const error of ["KeyError: 'owner'", "ValueError: the account lookup failed, so nothing goes on", "Could not mail pat@example.com", "division by zero", "expected str at line 3: got int", "the author: Pat Doe", "x-ray: not found", "Authorization: none", "X-Auth: never set", "token: not allowed", "cookie: never stored", "run wfr_0abcdefghij1234567 failed"]) expect(errorShown(error)).toBe(error);
  for (const nothing of [`pat:${v}@`, ""]) expect(masked(nothing)).toBe(nothing);
  expect(masked(`sk_live_${"51H8xYzAbCdEfGhIjKlMnOpQr"}`)).toBeNull();
  const start = performance.now();
  errorShown("x-a: ?a=b&c:d@e '".repeat(20_000));
  expect(performance.now() - start).toBeLessThan(2_000);
});
