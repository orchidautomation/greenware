/** What a person is shown of the approved plan beside a stop Verify declared: the whole section, never a picked passage (ORCHID-796). */
import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type Approved, expectedStopLines, MOST_PLAN_LINES, quoteOf, stopReview } from "../src/core/expected-stops.ts";
import { asWords, linesOf, namesStep, sectionOf, sentencesWith } from "../src/core/plan-steps.ts";
import { errorShown, masked, planTexts } from "../src/core/plan-text.ts";
import { Verification } from "../src/core/schemas.ts";

const none = { assertions: [] };
const STEPS = ["Enrich", "Score", "Find", "Find buyers", "Code: fit score", "Fit >= 70", "Look up v1"];
const quoted = (plan: string, line: string, step = "Enrich") => quoteOf(line, step, plan, none, STEPS)?.plan ?? null;
const from = (plan: string, contract: Approved["contract"] = none): Approved => ({ play: { client: "acme", id: "la-01" }, plan, contract, names: new Map(STEPS.map((s) => [s, s])) });
const stop = (line: string, step = "Enrich", more: object = {}) => ({ nodeId: step, runId: "wfr_1", says: "KeyError", line, errorKind: "KeyError", ...more });
const review = (plan: string, line: string, step = "Enrich", most = MOST_PLAN_LINES) => stopReview({ expectedStops: [stop(line, step)] }, from(plan), most).map((l) => l.text);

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
  expect(review(later, QUOTE).slice(-2)).toEqual([
    'The plan also names "Enrich" on line 10 (Risks) and line 11 (Risks).',
    "3 other lines of plan.md aren't shown here and don't name this step; a rule for every step may stand there. The whole plan: plays/acme/la-01/plan.md",
  ]);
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
  expect(stopReview({ expectedStops: [stop(quote, "Find")] }, from("- Find: reads.\n", check("Find")), 40).map((l) => l.text)).toEqual([
    'The approved contract\'s checks of "Find" (">" is what Verify quotes):', `> A2 | ${quote}, and nobody is told`, "  A5 | The pilot never stops", 'The plan also names "Find" on line 1.',
    "No other line of plan.md is left. The whole plan: plays/acme/la-01/plan.md",
  ]);
  // They are listed too when Verify quotes only the plan.
  expect(stopReview({ expectedStops: [stop("the list is read", "Find")] }, from("- Find: the list is read.\n", check("Find")), 40).map((l) => l.text)).toContain("  A5 | The pilot never stops");
});

test("a long section is never shown in part: the popup and the board say how many lines it has and what shows them", () => {
  const plan = `## Build steps\n\n- \`Enrich\`: ${QUOTE}.\n${Array.from({ length: 60 }, (_, i) => `- Note ${i}`).join("\n")}\n- None of this is built.\n`;
  expect(review(plan, QUOTE)).toEqual(["Before you approve, read the plan about this stop in gw show acme/la-01: 63 lines, too many to show here", "No other line of plan.md is left besides those 63. The whole plan: plays/acme/la-01/plan.md"]);
  const whole = review(plan, QUOTE, "Enrich", Infinity);
  expect(whole).toHaveLength(65);
  expect(whole.at(-2)).toBe("  64 | - None of this is built.");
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
  expect(line({})).toBe('To check: "Enrich" stopped in 1 test on made-up inputs. Does the plan ask for this stop? Verify says so, and Greenware can\'t judge that itself. It stopped with KeyError in run wfr_1: gw show acme/la-01 has the whole error. Verify quotes plan.md line 3: gw show acme/la-01 has the whole section.');
  expect(line({ errorKind: "error" })).toContain("It stopped with an error in run wfr_1: gw show acme/la-01 has the whole error.");
  // A report an earlier Greenware saved held the error itself.
  const old = Verification.parse({ snapshotId: "s", verdicts: [{ id: "A1", status: "unverified", evidence: "x" }], expectedStops: [{ ...stop(QUOTE), errorKind: undefined, error: "KeyError: 'pat@example.com'" }, { ...stop(QUOTE), errorKind: undefined, hidden: true }] });
  expect(old.expectedStops!.map((x) => x.errorKind)).toEqual(["KeyError", "error"]);
  expect(JSON.stringify(old)).not.toContain("pat@");
  // Once published, the person has answered it, and gw show no longer prints the section.
  expect(expectedStopLines({ expectedStops: [stop(QUOTE)] }, from(plan), { published: true })).toEqual(['"Enrich" stopped in 1 test on made-up inputs. Verify said the plan asks for this stop, and Greenware can\'t judge that itself. It stopped with KeyError in run wfr_1: gw show acme/la-01 has the whole error. Verify quotes plan.md line 3.']);
  expect(line({}, "# Another plan")).toContain("no longer stand in the approved plan or contract");
});

const KEY = `9fQ2${"xYz81LmN0pQrSt7Uv"}`;

test("the plan's own text is shown without what looks like a secret, says so beside it, and is otherwise as it is written", () => {
  const plan = `## Build steps\n\n- \`Enrich\`: ${QUOTE} – always.\n- Calls https://api.example.com/v1?api_key=${KEY}&page=2 with\tthe id.\n- The password is Summer2026!x\n- x-check: must never stop the run\n`;
  const says = (n: number) => ` [… is what looks like a secret: read line ${n} of plan.md]`;
  expect(review(plan, QUOTE).slice(0, -1)).toEqual([
    'The approved plan there, whole (plan.md, ">" is what Verify quotes):', "  1 | ## Build steps", `> 3 | - \`Enrich\`: ${QUOTE} – always.`, `  4 | - Calls https://api.example.com/v1?api_key=…&page=2 with    the id.${says(4)}`,
    `  5 | - The password is …${says(5)}`, "  6 | - x-check: must never stop the run",
  ]);
  expect(planTexts(["a", "", `X-Auth:`, `  ${KEY}`, "b"]).map((l) => l.text)).toEqual(["a", "", "X-Auth:", "  …", "b"]);
  const v = "Zq7mPl2";
  for (const [line, shown] of [
    [`- **Token**: ${v}, never shared`, "- **Token**: …, never shared"],
    ["password: Acme-2026!", "password: …"],
    ["token: acme_2026, never shared", "token: …, never shared"],
    ["the password is Acme-26! and never changes", "the password is … and never changes"],
    [`password: ${v}x hunter2024 and never again`, "password: … … and never again"],
    [`headers: {'X-Auth': '${v}', "Accept": "json"}`, `headers: {'X-Auth': '…', "Accept": "json"}`],
    [`Authorization: Bearer ${v} is never sent`, "Authorization: Bearer … is never sent"],
    [`reads postgres://pat:${v}@db.example.com/crm`, "reads postgres://…@db.example.com/crm"],
    [`Cookie: a=${v}; b=${v}`, "Cookie: a=…; b=…"],
    [`uses sk_live_${"51H8xYzAbCdEfGhIjKlMnOpQr"} never`, "uses … never"],
    [`token: never-${KEY}-never`, "token: never-…-never"],
    [`the call to ${KEY} never stops it`, "the call to … never stops it"],
  ]) expect(planTexts([line!])).toEqual([{ text: shown!, hidden: true }]);
  // Names, ids and long words are no secrets, whatever stands before them.
  for (const line of ["token: never[^1]", "auth: OAuth2 or SOC2", "session: step12", "token: never-after-30-days!", "auth: RFC-6749", "session: FY-2026", "x-check: nd_4 must never", "token: `$.owner_id2`", "- Token: Rechtsschutzversicherungsgesellschaften", "token: neverStopTheRunWhenTheLookupFails", "key: wf_0abcdefghij1234567", "https://x.example/a?mode=never&n=25", "sk-ant-your-key-goes-here", "li_at: never-store-this-one-anywhere"]) expect(planTexts([line])).toEqual([{ text: line, hidden: false }]);
  const start = performance.now();
  planTexts(["token: x-a: ?a=b&c:d@e '".repeat(5_000)]);
  expect(performance.now() - start).toBeLessThan(4_000);
});

test("in every real plan, a plain word after a name that signs in stays on the shown line, with any marks around it", () => {
  const root = join(import.meta.dir, "../fixtures/real-plans");
  const names = ["token", "Expired token", "**Token**", "auth", "Authorization", "session", "Session-Id", "password", "the password", "contraseña", "Passwort", "api key", "api_key", "secret", "credentials", "login", "cookie", "x-check", "bearer", "signature", "key"];
  const words = ["never", "not", "no", "shouldn’t", "shouldn't", "won’t", "avoid", "rarely", "nunca", "niemals", "jamás", "никогда", "决不", "Never", "NEVER", "without", "stop"];
  const marks: [string, string][] = [["", ""], ["**", "**"], ["*", "*"], ["_", "_"], ["__", "__"], ["***", "***"], ["`", "`"], ['"', '"'], ["“", "”"], ["'", "'"], ["(", ")"], ["[", "]"], ["<", ">"], ["~~", "~~"], ["", ","], ["", "!"], ["", "[^1]"], ["", "."]];
  const around = marks.flatMap(([open, close]) => [": ", " ", " is ", "=", ":** "].map((sep) => [`${sep}${open}`, close]));
  const plans = readdirSync(root, { withFileTypes: true }).filter((d) => d.isDirectory());
  expect(plans.length).toBeGreaterThanOrEqual(6);
  for (const [nth, dir] of plans.entries()) {
    // Each plan takes every name with every word, and its share of what may stand around the word; alone on its line too, where a value would stand.
    const says = names.flatMap((name) => words.flatMap((word) => [`- ${name}: ${word}`, ...around.filter((_, i) => i % plans.length === nth).map(([open, close]) => `- ${name}${open}${word}${close} stops the run`)]));
    const plan = linesOf(readFileSync(join(root, dir.name, "play/plan.md"), "utf8"));
    // The real plans hold no secret, so every line is shown as it stands.
    expect(planTexts(plan).filter((l) => l.hidden)).toEqual([]);
    const at = Math.floor(plan.length / 2);
    const shown = planTexts([...plan.slice(0, at), ...says, ...plan.slice(at)]).slice(at, at + says.length);
    expect(shown.flatMap((l, i) => (l.text === says[i] && !l.hidden ? [] : [[says[i], l.text]]))).toEqual([]);
  }
}, 60_000);

test("a line that names the step by its number, or with marks inside its name, is listed", () => {
  const plan = `# Plan\n\n## Build steps\n\n1. Code: \`Score\`. Adds up.\n2. Tool (clay_action): Enrich company\n   - ${QUOTE}.\n     - Only in the pilot.\n\n## Risks\n\n- **Node 2** must never stop the run.\n- Steps 1-3 go on.\n- Steps 1, 3 and 12 stop.\n- **Enrich** company is new.\n- \`Enrich\` alone is not.\n- Step\n  2 again.\n\n### Rules for every step\n\n- Nothing stops.\n`;
  const names = ["Score", "Enrich", "Enrich company"];
  expect(namesStep(plan, "Enrich company", names).map((x) => x.line + 1)).toEqual([6, 12, 13, 15, 17]);
  expect(namesStep("- look\\_up\\_owner may go on\n- look_up_owner_2 is another\n", "look_up_owner", ["look_up_owner"]).map((x) => x.line + 1)).toEqual([1]);
  expect(quoteOf(QUOTE, "Enrich company", plan, none, names)?.plan).toEqual([{ from: 6, to: 6 }]);
  for (const head of ["3. Tool (clay_action): Enrich company", "3. Tool (clay_action `pkg` / `look-up`): `Enrich company`", "### Node 3: Enrich company", "- **Enrich** company"]) expect([head, quoteOf(QUOTE, "Enrich company", `${head}: ${QUOTE}.`, none, names)?.plan]).toEqual([head, [{ from: 0, to: 0 }]]);
  const at: Approved = { ...from(plan), names: new Map(names.map((s) => [s, s])) };
  const shown = stopReview({ expectedStops: [stop(QUOTE, "Enrich company")] }, at, 40);
  // Nested as the plan nests it, and a view knows how much of the line that is.
  expect(shown.filter((l) => l.lead)).toEqual([
    { text: "  1 | # Plan", lead: 6 }, { text: "  3 | ## Build steps", lead: 6 }, { text: "  5 | 1. Code: `Score`. Adds up.", lead: 6 }, { text: "  6 | 2. Tool (clay_action): Enrich company", lead: 6 },
    { text: `> 7 |    - ${QUOTE}.`, lead: 9 }, { text: "  8 |      - Only in the pilot.", lead: 11 },
  ]);
  expect(shown.slice(-2).map((l) => l.text)).toEqual([
    'The plan also names "Enrich company" or its number (2) on line 12 (Risks), line 13 (Risks), line 15 (Risks) and line 17 (Risks).',
    "6 other lines of plan.md aren't shown here and don't name this step; a rule for every step may stand there. The whole plan: plays/acme/la-01/plan.md",
  ]);
  // Every written line is shown, named or counted.
  expect(shown.filter((l) => l.lead).length + 4 + 6).toBe(linesOf(plan).filter((l) => l.trim()).length);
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
    ["password: hunter2 hunter3", "password: …"],
    ["password: hunter2 hunter3, then 401", "password: …"],
    [`secret_key => ${v}, retry`, "secret_key => …, retry"],
    // Values that look like nothing but words: only the name before them says what they are.
    ["X-Api-Key: abcdefghijklmnop", "X-Api-Key: …"],
    ['{"password":"my dog Rex 1987"}', '{"password":"…"}'],
    ["Cookie: sid=opensesame", "Cookie: …"],
    ["api_key=opensesame", "api_key=…"],
    ["secret: QwErTyUiOpAsDf", "secret: …"],
    ["password: my Acme2026", "password: …"],
    ["password: Acme 2026!", "password: …"],
    ["password: correcthorse", "password: …"],
    ["password: never gonna give you up", "password: …"],
    ["password: is opensesame", "password: …"],
    ["password: invalid: opensesame", "password: …"],
    ["password: hunter2 hunter3 never works", "password: …"],
    ["password: lookup", "password: …"],
    ["password = my dog Rex 1987", "password = …"],
    ["token = opensesame ('password', 'my dog')", "token = …"],
    ["accessToken: opensesame", "accessToken: …"],
    ["api key: opensesame", "api key: …"],
    ['{"password": "my \\"dog\\" Rex", "a": 1}', '{"password": "…", "a": 1}'],
    ['{"token": 12345, "status": 403}', '{"token": …, "status": 403}'],
    ['{"token": ["opensesame", "b c"]}', '{"token": …'],
    ['password: "correct horse', 'password: "…'],
    ['password: "correct" horse', 'password: "…'],
    ["password:\nopensesame\nnext", "password: … next"],
    ["password:\n\nmy dog Rex\nnext", "password: … next"],
    ["password: |\n  my dog\n  Rex\nnext", "password: … next"],
    ["GET /v1?mode=never&key=plain failed", "GET /v1?mode=…&key=… failed"],
  ]) {
    expect(errorShown(error!)).toBe(says!);
    expect(errorShown(errorShown(error!))).toBe(says!);
  }
  // What signs nobody in stays as it is.
  for (const error of ["KeyError: 'owner'", "ValueError: the account lookup failed, so nothing goes on", "Could not mail pat@example.com", "division by zero", "expected str at line 3: got int", "the author: Pat Doe", "x-ray: not found", "Authorization: none", "X-Auth: never set", "token: not allowed", "cookie: never stored", "run wfr_0abcdefghij1234567 failed"]) expect(errorShown(error)).toBe(error);
  expect(masked("a".repeat(30_000))).toBeNull();
  for (const nothing of [`pat:${v}@`, ""]) expect(masked(nothing)).toBe(nothing);
  expect(masked(`sk_live_${"51H8xYzAbCdEfGhIjKlMnOpQr"}`)).toBeNull();
  const start = performance.now();
  for (const long of ["x-a: ?a=b&c:d@e '", "password='", "\"token\":\"\\", "token ", "token:\n", "a", "é", "…a"]) errorShown(long.repeat(20_000));
  expect(performance.now() - start).toBeLessThan(2_000);
});

test("an error keeps a sentence that is plainly about the field, and nothing that may be its value", () => {
  for (const error of ["Expired token: **never** stops", "auth: *shouldn’t* go on", "X-Auth: rarely set, so the lookup failed", "password: is required", "token: expired", "session: is missing. Log in again", "{'error': 'token: is required', 'path': '/v1/x'}", "Invalid token. Try again"]) expect(errorShown(error)).toBe(error);
});

test("a section too long to show is counted in the last line too", () => {
  const long = `# Plan\n\n## Build steps\n\n- \`Enrich\`: ${QUOTE}.\n${Array.from({ length: 45 }, (_, i) => `- Note ${i}`).join("\n")}\n`;
  const last = (plan: string) => review(plan, QUOTE).at(-1);
  expect(last(long)).toStartWith("No other line of plan.md is left besides those 48. The whole plan: ");
  expect(last(`${long}\n## Risks\n\n- Slow.\n`)).toStartWith("2 other lines of plan.md besides those 48 aren't shown here and don't name this step;");
});

test("a table cell with marks inside the step's name is that step's own row", () => {
  const plan = `| Node | On errors |\n|---|---|\n| **Enrich** company | ${QUOTE} |\n| **Enrich** | Goes on |\n`;
  const names = ["Enrich", "Enrich company"];
  expect(quoteOf(QUOTE, "Enrich company", plan, none, names)?.plan).toEqual([{ from: 2, to: 2 }]);
  expect(quoteOf(QUOTE, "Enrich", plan, none, names)).toBeNull();
});
