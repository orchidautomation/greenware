/** What a person is shown of the approved plan beside an error: the whole passage about that very step (ORCHID-796). */
import { expect, test } from "bun:test";
import { expectedStopLines, lineThatAsks } from "../src/core/expected-stops.ts";
import { asWords, sentencesWith } from "../src/core/plan-steps.ts";
import { errorShown, masked } from "../src/core/secrets.ts";

const none = { assertions: [] };
const STEPS = ["Enrich", "Score", "Find", "Find buyers", "Code: fit score", "Fit >= 70", "Look up v1"];
/** What Gate B would show of the plan for these words, null when the declaration is refused. */
const shown = (plan: string, line: string, step = "Enrich") => lineThatAsks(line, step, plan, none, STEPS)?.map((x) => x.text) ?? null;

test("part of a sentence is judged and shown as the whole sentence", () => {
  const plan = (says: string) => `## Build steps\n\n1. Code: \`Enrich\`. ${says}\n2. Code: \`Score\`. Adds up.\n`;
  expect(shown(plan("A failed lookup must never stop the run."), "stop the run")).toBeNull();
  expect(shown(plan("Never let it happen that a failed lookup stops the run: leave the owner blank and go on."), "a failed lookup stops the run")).toBeNull();
  // Words the check doesn't know are shown with everything around them, never as the agent cut them.
  expect(shown(plan("Never let it happen that a failed lookup stops the run: leave the owner blank."), "a failed lookup stops the run")).toEqual(["Build steps › Code: `Enrich`. Never let it happen that a failed lookup stops the run: leave the owner blank."]);
  expect(shown(plan("It is a mistake if an empty\n   list **stops the run** here. Leave it blank."), "list stops the run here")).toEqual(["Build steps › Code: `Enrich`. It is a mistake if an empty list **stops the run** here. Leave it blank."]);
  // Another sentence of the item doesn't make this one say the opposite.
  expect(shown(plan("A failed lookup stops the run here. A missing owner never stops it."), "failed lookup stops the run")).toHaveLength(1);
  expect(sentencesWith("One stops. Two never stops. Three stops.", asWords("stops. Two"))).toBe("one stops. two never stops.");
});

test("only what the plan says in the step's own item, section or row counts", () => {
  const quote = "An empty list stops the run here";
  expect(shown("Step 2 `Score`: Takes what `Enrich` found. An empty list stops the run here.", quote)).toBeNull();
  expect(shown("2. Code: `Score`. Takes what `Enrich` found. An empty list stops the run here.", quote)).toBeNull();
  expect(shown("Step 1 `Enrich`: reads the list.\nStep 2 `Score`: An empty list stops the run here.", quote)).toBeNull();
  expect(shown("Step 1 `Enrich`: reads the list.\nStep 2 `Score`: An empty list stops the run here.", quote, "Score")).toEqual(["Step 2 `Score`: An empty list stops the run here."]);
  for (const plan of [`1. Tool: \`Find buyers\`. ${quote}.`, `- Find buyers: ${quote}.`, `### Find buyers\n\n${quote}.`, `| Node | On an empty list |\n|---|---|\n| Find buyers | ${quote} |`]) {
    expect([plan, shown(plan, quote, "Find")]).toEqual([plan, null]);
    expect([plan, shown(plan, quote, "Find buyers")?.length]).toEqual([plan, 1]);
  }
  expect(shown(`1. Look up v1.2: ${quote}.`, quote, "Look up v1")).toBeNull();
  expect(shown(`- \`Enrich\` and \`Score\`: ${quote}.`, quote)).toBeNull();
  expect(shown(`${quote}. This is about \`Enrich\`.`, quote)).toBeNull();
  for (const plan of [`- Enrich: ${quote}.`, `- **Enrich.** ${quote}.`, `3. **\`Enrich\`** (code): ${quote}.`, `### 2. Enrich\n\n${quote}.`, `- \`Enrich\` reads the list. ${quote}.`]) expect([plan, shown(plan, quote)?.length]).toEqual([plan, 1]);
  for (const step of ["Code: fit score", "Fit >= 70"]) expect(shown(`4. \`${step}\`. ${quote}.`, quote, step)).toHaveLength(1);
  // The contract's check has to name exactly this step.
  const check = (pathNode: string) => ({ assertions: [{ id: "A2", pathNode, statement: `${quote}, and nobody is told` }] as never });
  expect(lineThatAsks(quote, "Find", "", check("Find buyers"), STEPS)).toBeNull();
  expect(lineThatAsks(quote, "Find", "", check("Find"), STEPS)).toEqual([{ file: "contract.json", check: "A2", text: `${quote}, and nobody is told` }]);
});

test("a list item or table row is shown whole, with the lines it hangs under", () => {
  const plan = "1. Code: `Enrich`. These would all be faults:\n   - An empty list stops the run\n     unless the list is late\n   - A blank name\n";
  expect(shown(plan, "empty list stops the run")).toEqual(["Code: `Enrich`. These would all be faults: › An empty list stops the run unless the list is late"]);
  expect(shown("1. Code: `Enrich`. It must never:\n\n   - stop the run on an empty list\n", "stop the run on an empty list")).toBeNull();
  expect(shown("None of this may happen:\n\n- `Enrich`: an empty list stops the run\n", "an empty list stops the run")).toEqual(["None of this may happen: › `Enrich`: an empty list stops the run"]);
  expect(shown("1. `Enrich` must not mean that:\n   - `Score` stops the run\n", "Score stops the run", "Score")).toEqual(["`Enrich` must not mean that: › `Score` stops the run"]);
  expect(shown("| Node | Type | A fault |\n|---|---|---|\n| Enrich | code | An empty list stops the run |\n", "list stops the run")).toEqual(["Node: Enrich; Type: code; A fault: An empty list stops the run"]);
  // The same words in two places: a person sees both, and one that says the opposite refuses the declaration.
  const twice = (second: string) => `1. \`Enrich\`. An empty list stops the run.\n\n## Risks\n\n- Enrich: ${second}\n`;
  expect(shown(twice("we once thought an empty list stops the run."), "empty list stops the run")).toHaveLength(2);
  expect(shown(twice("an empty list stops the run no longer, so it goes on."), "empty list stops the run")).toBeNull();
});

test("Gate B shows the passage gw found and never what Verify quoted", () => {
  const names = new Map([["nd_1", "Enrich"]]);
  const base = { nodeId: "nd_1", runId: "wfr_1", says: "KeyError", line: "stops the run" };
  const [whole] = expectedStopLines({ expectedStops: [{ ...base, error: "KeyError: 'owner'", asked: [{ file: "plan.md", text: "Never let a lookup end up where it stops the run" }, { file: "contract.json", check: "A2", text: "It stops the run" }] }] }, names);
  expect(whole).toContain('The approved plan, under "Enrich", says: "Never let a lookup end up where it stops the run". The approved contract\'s check A2 of "Enrich" says: "It stops the run". The error it stopped with: "KeyError: \'owner\'". That the two');
  const [old] = expectedStopLines({ expectedStops: [{ ...base, error: "KeyError: 'owner'" }] }, names);
  expect(old).not.toContain("stops the run");
  const [hidden] = expectedStopLines({ expectedStops: [{ ...base, hidden: true }] }, names);
  expect(hidden).toContain("holds what looks like a secret, so it isn't shown here: gw clay workflows runs get wfr_1 --nodes shows the run.");
  const [part] = expectedStopLines({ expectedStops: [{ ...base, error: "401 for /v1?key=…" }] }, names);
  expect(part).toContain('Part of it is left out ("…"): gw clay workflows runs get wfr_1 --nodes shows the run.');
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
  ]) {
    expect(errorShown(error!)).toBe(says!);
    expect(errorShown(errorShown(error!))).toBe(says!);
  }
  // What signs nobody in stays as it is.
  for (const error of ["KeyError: 'owner'", "ValueError: the account lookup failed, so nothing goes on", "Could not mail pat@example.com", "division by zero", "expected str at line 3: got int", "the author: Pat Doe"]) expect(errorShown(error)).toBe(error);
  for (const nothing of [`pat:${v}@`, ""]) expect(masked(nothing)).toBe(nothing);
  expect(masked(`sk_live_${"51H8xYzAbCdEfGhIjKlMnOpQr"}`)).toBeNull();
  const start = performance.now();
  errorShown("x-a: ?a=b&c:d@e '".repeat(20_000));
  expect(performance.now() - start).toBeLessThan(2_000);
});
