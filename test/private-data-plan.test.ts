import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { AUDIENCES_FILE, TARGETS_FILE } from "../src/core/audience-resolution.ts";
import { lostRecipes, recipesPath, saveRecipes } from "../src/core/audience-recipes.ts";
import { showJson } from "../src/cli/views.ts";
import { advance, gateBMessage } from "../src/core/engine.ts";
import { clientDir } from "../src/core/factory.ts";
import { matchFilter, RECORDS } from "../src/clay/twin-records.ts";
import { listValueErrors } from "../src/core/filter-lists.ts";
import { gateHash, isGateApproved, reopenGate } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { audienceLines } from "../src/core/filter-words.ts";
import { gateReplan, inFlightReplans } from "../src/core/gate-replan.ts";
import { nextStep } from "../src/core/next.ts";
import { hideFilter } from "../src/core/kept-filter.ts";
import { loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { markedPlanErrors, validateStage } from "../src/core/validate.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { decideShown as decideGate, factoryAtGateA, type TempFactory } from "./helpers.ts";

/** The plan a person approves holds the exact people it reaches and leaves out, and a placeholder never stands in for one (ORCHID-765). */
setDefaultTimeout(120_000);

const ref: PlayRef = { client: "acme", id: "p-01" };
const OUT = ["stop@globex.example", "never@initech.example"];
const MARK = "[hidden-by-greenware: 2 opt-out values, 3f9c0d1e2a4b5c6d]";
let t: TempFactory;
afterEach(() => t?.cleanup());

const leaf = (key: string, operator: string, value: unknown) => ({ type: "BinOp", key, dataPath: [key], operator, value });
const group = (...items: unknown[]) => ({ type: "GroupOp", combinationMode: "And", items });
const audience = (name: string, role: string | undefined, filter: unknown) => ({ entityType: "people", name: `[GREENWARE] ${name}`, description: "x", role, query: `count from people where country = "United States" and ${OUT.map((who) => `email != "${who}"`).join(" and ")}`, filter });
const path = (name: string) => join(playDir(t.f, ref), name);
const read = (name: string) => readFileSync(path(name), "utf8");
type Recipe = Parameters<typeof saveRecipes>[2][number];
const recipe = (o: Partial<Recipe> & Record<string, unknown>) => ({ key: "audience.source.fit", name: "Fit", audienceId: "audseg_1", entityType: "people", filter: {}, dsl: null, countAt: null, countOn: null, role: "source", standards: [], functions: [], why: "x", play: "acme/p-00", at: "2026-12-01", status: "active", ...o }) as Recipe;
/** The approved play's plan with these audiences too. */
const withAudiences = (...audiences: unknown[]) => {
  const prereqs = JSON.parse(read("prereqs.json")) as { audiences: unknown[] };
  writeFileSync(path("prereqs.json"), JSON.stringify({ ...prereqs, audiences: [...prereqs.audiences, ...audiences] }, null, 2));
};
const scripted = new ScriptedRunner("lookalikes");
/** The scripted runner, with each stage's prompt and files looked at as its agent starts. */
const watching = (look: (stage: string, prompt: string, dir: string) => void): Runner => ({ name: "watching", runStage: async (ctx) => (look(ctx.stage, ctx.prompt, ctx.dir), scripted.runStage(ctx)) });

test("plan.md and prereqs.json keep every person, through Gate A and Build, with nothing of this machine's beside them", async () => {
  t = await factoryAtGateA();
  withAudiences(audience("fit", "source", group(leaf("country", "Equal", "United States"), ...OUT.map((who) => leaf("email", "NotEqual", who)))));
  writeFileSync(path("plan.md"), `${read("plan.md")}\nLeaves out ${OUT.join(" and ")}.\n`);
  const before = [read("plan.md"), read("prereqs.json")];
  rmSync(path(".greenware"), { recursive: true, force: true }); // as on another machine
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  const seen: string[] = [];
  expect((await advance(t.f, ref, { runner: watching((stage, prompt, dir) => stage === "build" && seen.push(prompt, readFileSync(join(dir, "prereqs.json"), "utf8"), readFileSync(join(dir, "plan.md"), "utf8"))) })).stage).toBe("gate_b");
  expect([read("plan.md"), read("prereqs.json")]).toEqual(before);
  expect(seen).toHaveLength(3);
  for (const text of seen.slice(1)) for (const who of OUT) expect(text).toContain(who);
  expect(seen.join("\n")).not.toContain(MARK);
});

describe("gw show says what each audience's filter says, and what follows only where that is certain", () => {
  const lines = () => gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text.trim());
  const us = leaf("country", "Equal", "United States");
  const [a, b] = ["a@x.example", "b@x.example"];
  const not = (who: string) => leaf("email", "NotEqual", who);
  const or = (...items: unknown[]) => ({ type: "GroupOp", combinationMode: "Or", items });

  const UNKNOWN = "Fit: gw can't say whom this reaches or leaves out, because Clay's help doesn't say what a list of values does there";
  const out = (values: string, field = "email") => `Fit, left out where ${field} is exactly: ${values} (other capitals may still be reached)`;
  const odd = (...values: string[]) => `Fit: gw can't say whom this reaches or leaves out by ${values.map((v) => JSON.stringify(v)).join(", ")}, because only a whole address or domain says who it is`;
  const CASES: ReadonlyArray<[what: string, role: string | undefined, filter: unknown, said: string[]]> = [
    ["a plain list that leaves people out", "source", group(us, not(a), leaf("email", "NotContain", b), leaf("email", "NotContain", "c@x.example")), [out(a), `Fit, left out where email contains: ${b}, c@x.example`, 'Fit: country is "United States"']],
    ["only who it leaves out", "source", group(not(a)), [out(a)]],
    ["a company left out with every address of its own", "source", group(leaf("domain", "NotContain", "globex.example")), ["Fit, left out where domain contains: globex.example"]],
    ["a deal's field, which Clay names by its own id", "source", group({ ...leaf("f_0abc123", "Equal", "Won"), dataPath: ["opportunity", "field", "f_0abc123"] }), ['Fit: Parent company [opportunity.f_0abc123] is "Won"']],
    ["only whom it reaches", "source", group(leaf("email", "Equal", a)), ["Fit, reached where email is exactly: a@x.example (other capitals may not be reached)"]],
    ["a suppression list that is one person", "suppression", group(leaf("email", "Equal", a)), [out(a)]],
    ["either of two, which lets everyone through", "source", or(not(a), not(b)), [`Fit: email is not "${a}" or email is not "${b}"`]],
    ["an or inside an and", "source", group(us, or(not(a), us)), [`Fit: country is "United States" and (email is not "${a}" or country is "United States")`]],
    ["a suppression list with another condition", "suppression", group(leaf("country", "Equal", "Canada"), leaf("email", "Equal", a)), [`Fit: country is "Canada" and email is "${a}"`]],
    ["a suppression list that passes someone over", "suppression", group(not(a)), [`Fit: email is not "${a}"`]],
    ["someone who also has to be somewhere", "source", group(us, leaf("email", "Equal", a)), [`Fit: country is "United States" and email is "${a}"`]],
    ["an owner, who is on many records", "source", group(leaf("owner_email", "NotEqual", a), leaf("Account owner", "NotEqual", "Jo Smith")), [`Fit: owner_email is not "${a}" and Account owner is not "Jo Smith"`]],
    ["a part of a name", "source", group(leaf("domain", "NotContain", "acme")), ['Fit: domain does not contain "acme"', odd("acme")]],
    ["a company's name, which may be two", "source", group(leaf("company_name", "NotEqual", "Globex, Initech")), ['Fit: company_name is not "Globex, Initech"', odd("Globex, Initech")]],
    ["a name beside an address", "source", group(not(a), not(`Bo <${b}>`), leaf("email", "NotContain", `${b}/${a}`)), [out(a), `Fit: email is not "Bo <${b}>" and email does not contain "${b}/${a}"`, odd(`Bo <${b}>`, `${b}/${a}`)]],
    ["two domains that read as a page", "source", group(leaf("domain", "NotEqual", "x.example/y.example")), ['Fit: domain is not "x.example/y.example"', odd("x.example/y.example")]],
    ["a space beside an address", "source", group(not(` ${a}`)), [`Fit: email is not " ${a}"`, odd(` ${a}`)]],
    ["a domain where emails are", "source", group(not("x.example")), ['Fit: email is not "x.example"', odd("x.example")]],
    ["capitals", "source", group(not("Ada@Northwind.example"), not("Ravi@Globex.example")), [out("Ada@Northwind.example, Ravi@Globex.example")]],
    ["a domain where names are", "source", group(leaf("company", "NotEqual", "globex.example"), not(a)), [out("globex.example", "company"), out(a)]],
    ["a page where domains are", "source", group(leaf("domain", "NotEqual", "https://www.globex.example/about")), [out("https://www.globex.example/about", "domain")]],
    ["a page of one person", "source", group(leaf("linkedin_url", "NotEqual", "https://linkedin.com/in/bo-smith")), [out("https://linkedin.com/in/bo-smith", "linkedin_url")]],
    ["several in one text", "source", group(us, not(`${a}, ${b}`)), [`Fit: country is "United States" and email is not "${a}, ${b}"`, UNKNOWN]],
    ["several in one text to reach", "source", group(leaf("email", "Equal", `${a}; ${b}`)), [`Fit: email is "${a}; ${b}"`, UNKNOWN]],
    ["a suppression audience that is one text", "suppression", group(leaf("domain", "Equal", "x.example|y.example")), ['Fit: domain is "x.example|y.example"', UNKNOWN]],
    ["a company in a field of the client's", "source", group(leaf("f_0abc123", "NotEqual", "Globex")), ['Fit: Parent company [f_0abc123] is not "Globex"']],
    ["a record by number", "source", group(leaf("id", "NotEqual", 48151623)), ["Fit: id is not 48151623", "Fit: gw can't say who record 48151623 is; look in Clay"]],
    ["a group with a property of its own", "source", { ...group(not(a)), negated: true }, [`Fit: ${JSON.stringify({ ...group(not(a)), negated: true })}`]],
    ["a condition with one", "source", group({ ...leaf("email", "NotEqual", a), caseSensitive: true }), [`Fit: ${JSON.stringify({ ...leaf("email", "NotEqual", a), caseSensitive: true })}`]],
    ["a collection", "source", group({ type: "ColOp", dataPath: ["activities", "meeting"], operator: "NoItems", condition: group(leaf("title", "Contain", "demo")) }), ['Fit: activities.meeting has none where (title contains "demo")']],
    ["a window", "source", group({ ...leaf("last_seen", "WithinLast", 45), timeUnit: "day" }), ["Fit: last_seen is within the last 45 days"]],
    ["no role", undefined, group(not(a)), [`Fit: email is not "${a}"`]],
    ["held", "held", group(leaf("email", "Equal", a)), [`Fit: email is "${a}"`]],
    ["the short form", "output", "field:Owner email=jo@acme.example", ['Fit: Owner email is "jo@acme.example"']],
    ["every record", "source", group(), ["Fit: every record"]],
    ["values this machine doesn't have", "source", group(leaf("email", "NotContain", MARK)), [`Fit: email does not contain ${JSON.stringify(MARK)}`, "Fit: gw can't name the values shown as [hidden-by-greenware: …], because they aren't on this machine"]],
    ["a list it may leave nobody out by", "source", group(us, leaf("email", "NotEqual", [a, b])), [`Fit: country is "United States" and email is not "${a}", "${b}"`, UNKNOWN]],
    ["a list of parts", "source", group(leaf("email", "NotContain", [a, b])), [`Fit: email does not contain "${a}", "${b}"`, UNKNOWN]],
    ["a list of one", "source", group(leaf("email", "NotEqual", [a])), [`Fit: email is not "${a}"`, UNKNOWN]],
    ["a list to reach", "source", group(leaf("email", "Equal", [a, b])), [`Fit: email is "${a}", "${b}"`, UNKNOWN]],
    ["a suppression audience that is a list", "suppression", group(leaf("email", "Equal", [a, b])), [`Fit: email is "${a}", "${b}"`, UNKNOWN]],
    ["a person beside a list", "source", group(not(a), leaf("domain", "NotEqual", ["x.example", "y.example"])), [out(a), 'Fit: domain is not "x.example", "y.example"', UNKNOWN]],
    ["any of a list, which Clay takes", "source", group(leaf("title", "ContainAny", ["VP", "Head"])), ['Fit: title contains any of "VP", "Head"']],
  ];
  for (const [what, role, filter, said] of CASES) test(what, () => expect(audienceLines("Fit", role, filter, (id) => (id === "f_0abc123" ? "Parent company" : undefined))).toEqual(said));

  test("capitals in the condition or in the stored record only: the line says what is compared, and no one is said to be left out", () => {
    const own = (operator: string, value: string) => ({ type: "BinOp", key: "email", dataPath: ["contact_entity_field_values", "field", "email"], operator, value, entityType: "CONTACT" });
    const all = matchFilter("people", group()).length;
    const lower = group(own("NotEqual", "ada@northwind.example"), own("NotEqual", "ravi@globex.example"));
    const upper = group(own("NotEqual", "Ada@Northwind.example"), own("NotEqual", "Ravi@Globex.example"));
    expect([matchFilter("people", lower).length, matchFilter("people", upper).length]).toEqual([all - 2, all]);
    expect(audienceLines("Fit", "source", upper)).toEqual([out("Ada@Northwind.example, Ravi@Globex.example")]);
    expect(audienceLines("Fit", "suppression", group(own("Equal", "Ada@Northwind.example")))).toEqual([out("Ada@Northwind.example")]);

    const ada = RECORDS.people.find((r) => r.fields.email === "ada@northwind.example")!;
    ada.fields.email = "Ada@Northwind.example";
    try {
      expect(matchFilter("people", lower)).toHaveLength(all - 1);
      expect(audienceLines("Fit", "source", lower)).toEqual([out("ada@northwind.example, ravi@globex.example")]);
      expect(matchFilter("people", group(own("Equal", "ada@northwind.example")))).toHaveLength(0);
      expect(audienceLines("Fit", "source", group(own("Equal", "ada@northwind.example")))).toEqual(["Fit, reached where email is exactly: ada@northwind.example (other capitals may not be reached)"]);
    } finally {
      ada.fields.email = "ada@northwind.example";
    }
  });

  test("whole at the gate: the plan's audiences, a recipe it reuses, and a saved audience it cites", async () => {
    t = await factoryAtGateA();
    const many = Array.from({ length: 40 }, (_, i) => `person${i}@northwind.example`);
    const recipeCut = group(leaf("company_name", "NotEqual", "Globex"));
    withAudiences(audience("fit", "source", group(us, ...many.map((who) => leaf("email", "NotContain", who)))));
    saveRecipes(t.f, "acme", [recipe({ key: "audience.source.closed-won-45d", audienceId: "audseg_closedwon45d", filter: group() }), recipe({ key: "audience.suppression.no", audienceId: "audseg_no1234", name: "Said no", role: "suppression", filter: group(leaf("domain", "Equal", "initech.example")) }), recipe({ key: "audience.source.fit", audienceId: "audseg_fit1234", filter: recipeCut })]);
    const plan = read("plan.md");
    const row = (role: string, id: string, why: string) => `| ${role} | Saved ${id} | audience.${role}.x | existing ${id} | 10 | ${why} |`;
    const at = plan.indexOf("\n", plan.search(/^\|\s*-/m)) + 1;
    writeFileSync(path("plan.md"), `${plan.slice(0, at)}${row("suppression", "audseg_no1234", "recipe no")}\n${row("source", "audseg_fit1234", "recipe fit")}\n${row("source", "audseg_gone999", "x")}\n${plan.slice(at)}`);
    const said = lines();
    expect(said).toContain(`[GREENWARE] fit (source), left out where email contains: ${many.join(", ")}`);
    expect(said).toContain('[GREENWARE] fit (source): country is "United States"');
    expect(said).toContain("Said no, recipe audience.suppression.no (suppression), left out where Domain [domain] is exactly: initech.example (other capitals may still be reached)");
    expect(said).toContain('Fit, recipe audience.source.fit (source): company_name is not "Globex"');
    // The same words for an agent: gw show --json.
    expect(showJson(t.f, loadPlay(t.f, ref)).gate!.summary.join("\n")).toContain("left out where Domain [domain] is exactly: initech.example (other capitals may still be reached)");
    // What names nobody takes no line: Greenware's own status field, and every record.
    expect(said.filter((l) => /every record|Status is/.test(l))).toEqual([]);
    expect(said).toContain("saved audience audseg_gone999 (source): gw can't read whom it names here; run gw client refresh acme, or look in Clay");
  });
});

describe("a list under an operator Clay's help doesn't give one", () => {
  const LIST = (operator = "NotEqual") => audience("fit", "source", group(leaf("country", "Equal", "United States"), leaf("email", operator, OUT)));
  const errorsOf = (filter: unknown) => listValueErrors({ audiences: [{ name: "Fit", filter }] }, true);

  test("the conditions the message shows leave out who the list did not", () => {
    const [first, second] = RECORDS.people.map((r) => r.fields.email);
    const own = (operator: string, value: unknown) => ({ type: "BinOp", key: "email", dataPath: ["contact_entity_field_values", "field", "email"], operator, value, entityType: "CONTACT" });
    const all = matchFilter("people", group()).length;
    for (const operator of ["NotEqual", "NotContain"]) {
      const listed = group(own(operator, [first, second]));
      // Nobody is left out, which is why it is refused. Under NotEqual simulated Clay refuses it too, and says how to write it.
      if (operator === "NotEqual") expect(() => matchFilter("people", listed)).toThrow("use one condition per value");
      else expect(matchFilter("people", listed)).toHaveLength(all);
      const [error] = errorsOf(listed);
      const shown = JSON.parse(`[${/other conditions: (.*)$/.exec(error!)![1]}]`) as unknown[];
      expect(matchFilter("people", group(...shown))).toHaveLength(all - 2);
    }
  });

  test("several addresses in one text are a list, however they are set apart; one name with a comma isn't", () => {
    const emails = RECORDS.people.slice(0, 2).map((r) => String(r.fields.email)) as [string, string];
    const own = (operator: string, value: unknown) => ({ type: "BinOp", key: "email", dataPath: ["contact_entity_field_values", "field", "email"], operator, value, entityType: "CONTACT" });
    const all = matchFilter("people", group()).length;
    const [x, y] = emails;
    for (const text of [`${x}, ${y}`, `${x},${y}`, `${x};${y}`, `${x} | ${y}`, `${x} ${y}`, `${x}\n${y}`, `"${x}" "${y}"`, JSON.stringify(emails), `(${x}) (${y})`, `<${x}>, <${y}>`]) {
      for (const operator of ["NotEqual", "NotContain"]) {
        const listed = group(own(operator, text));
        expect(matchFilter("people", listed)).toHaveLength(all);
        const [error] = errorsOf(listed);
        expect(error).toContain(`with a list under ${operator} (several values in one text)`);
        expect(matchFilter("people", group(...(JSON.parse(`[${/other conditions: (.*)$/.exec(error!)![1]}]`) as unknown[])))).toHaveLength(all - 2);
      }
      expect(errorsOf(group(own("Equal", text)))).toHaveLength(1);
    }
    expect(errorsOf(group(leaf("domain", "NotEqual", "globex.example, https://initech.example/about")))).toHaveLength(1);
    expect(errorsOf(group(leaf("email", "NotEqual", { values: OUT })))).toHaveLength(1);
    // ContainAny takes a list, and one text is none.
    expect(errorsOf(group(leaf("email", "ContainAny", OUT.join(", "))))[0]).toEndWith(JSON.stringify(leaf("email", "ContainAny", OUT)));
    expect(errorsOf(group(leaf("email", "ContainAny", [OUT.join(", ")])))).toHaveLength(1);
    for (const one of ["Globex, Inc.", "Booking.com, Inc.", "Jo Smith", OUT[0], "o'brien@globex.example", "https://globex.example/a?b=1", "VP, Sales", ""]) expect([one, errorsOf(group(leaf("name", "NotEqual", one)))]).toEqual([one, []]);
  });

  test("a signal's input: its filters are checked, its ids and settings aren't", () => {
    const signal = (input: unknown) => listValueErrors({ signals: [{ name: "News", input }] }, true);
    expect(signal({ segmentIds: ["a", "b"], filters: { topics: ["x", "y"] }, conditions: [{ fieldId: "f_1", operator: "changes_to", value: ["a", "b"] }] })).toEqual([]);
    expect(signal({ audience: { filter: group(leaf("email", "NotEqual", OUT)) } })).toHaveLength(1);
  });

  test("each operator, at any depth; ContainAny and topic intent take a list", () => {
    const refused = ["Equal", "NotEqual", "Contain", "NotContain", "StartsWith", "NotStartsWith", "EndsWith", "GreaterThan", "WithinLast", "NotContainAny", "Empty"];
    for (const operator of refused) {
      expect([operator, errorsOf(group(leaf("email", operator, OUT))).length]).toEqual([operator, 1]);
      expect([operator, errorsOf(group({ type: "ColOp", dataPath: ["activities", "x"], operator: "AnyItems", condition: { ...group(leaf("email", operator, OUT)), combinationMode: "Or" } })).length]).toEqual([operator, 1]);
    }
    expect(errorsOf(group(leaf("title", "ContainAny", OUT), { ...leaf("signal_PersonTopicIntent_tier", "NotContainAny", ["low"]), dataPath: ["tier"] }, leaf("email", "NotEqual", OUT[0])))).toEqual([]);
    // The key alone isn't a reading of topic intent: Clay reads the field at the path.
    expect(errorsOf(group({ ...leaf("signal_PersonTopicIntent_tier", "NotContainAny", OUT), dataPath: ["contact_entity_field_values", "field", "email"] }))).toHaveLength(1);
    expect(errorsOf("field:Owner=x")).toEqual([]);
    expect(errorsOf(group(leaf("email", "NotEqual", [OUT[0]])))[0]).toContain(`Write the value itself: ${JSON.stringify(leaf("email", "NotEqual", OUT[0]))}`);
    expect(errorsOf(group(leaf("email", "Equal", OUT)))[0]).toMatch(/joined with or, for "any of these", in a group of their own .*or use ContainAny/);
    expect(errorsOf({ ...group(leaf("email", "NotEqual", OUT)), combinationMode: "Or" })[0]).toContain('in a group of their own with "combinationMode": "And"');
    expect(errorsOf(group({ ...leaf("stage", "Equal", ["Won", "Lost"]), dataPath: ["opportunity", "field", "stage"] }))[0]).toContain('For "any of these" on a deal, use ContainAny');
    expect(errorsOf(group(leaf("email", "NotEqual", Array.from({ length: 40 }, (_, i) => `p${i}@x.example`))))[0]).toEndWith("one like these for each of the other 38 values");
    expect(listValueErrors({ signals: [{ name: "News", filter: group(leaf("topics", "Equal", ["a", "b"])) }] }, true)[0]).toStartWith('prereqs.json: signal "News" compares topics');
  });

  test("Plan refuses it, Gate A says how to plan it again, and that command works", async () => {
    t = await factoryAtGateA();
    withAudiences(LIST());
    const plan = validateStage("plan", playDir(t.f, ref), t.f.config, "acme/p-01");
    expect(plan.filter((e) => e.includes("with a list under NotEqual"))).toHaveLength(1);
    expect(plan.join()).not.toContain("gw reject");
    // A play keeps its errors in state.json, which git takes, so what Plan is told names nobody. A person at the gate sees them.
    expect(plan.join()).toContain('"value":"<value 1>"');
    for (const who of OUT) expect(plan.join()).not.toContain(who);
    expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(`"value":"${OUT[0]}"`);
    const again = "gw reject acme/p-01 --gate A --to plan --comment 'write one condition per value, or use ContainAny'";
    expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(again);
    expect(isGateApproved(t.f, ref, "A")).toBe(false);
    decideGate(t.f, ref, { gate: "A", decision: "rejected", to: "plan", comment: "write one condition per value, or use ContainAny" });
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: "plan", status: "ready" });
  });

  test("a plan an older gw approved stops before Build, Verify and Publish, and the command it names plans it again", async () => {
    t = await factoryAtGateA();
    decideGate(t.f, ref, { gate: "A", decision: "approved" });
    withAudiences(LIST("NotContain"));
    const approval = JSON.parse(read("approvals/A.json")) as Record<string, unknown>;
    writeFileSync(path("approvals/A.json"), JSON.stringify(signRecord(t.f.root, { ...approval, artifactHash: gateHash(t.f, ref, "A") })));
    expect(isGateApproved(t.f, ref, "A")).toBe(true);
    const again = "gw reopen acme/p-01 --gate A --comment 'write one condition per value, or use ContainAny'";
    let ran = false;
    for (const stage of ["publish", "verify", "build"] as const) {
      savePlay(t.f, { ...loadPlay(t.f, ref), stage, status: "ready" });
      const play = await advance(t.f, ref, { runner: watching(() => (ran = true)) });
      expect(play).toMatchObject({ stage, status: "blocked" });
      expect([stage, play.statusMessage]).toEqual([stage, expect.stringContaining(again)]);
      // Retrying would stop in the same place, so the next step is the command in the message, and gw recheck lists it.
      expect(nextStep(t.f, play)).toMatchObject({ action: "reopen", command: again, needsHuman: true });
      expect(inFlightReplans(t.f, [play])).toMatchObject([{ ref: "acme/p-01", command: again, checks: [expect.stringContaining("with a list under NotContain")] }]);
    }
    expect(ran).toBe(false);
    for (const who of OUT) expect(read("state.json") + read("events.jsonl")).not.toContain(who);
    reopenGate(t.f, ref, { gate: "A", comment: "write one condition per value, or use ContainAny" });
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: "plan", status: "ready" });
  });
});

test("Gate B refuses a plan that Publish would stop on, before it asks for anything else, and offers no approval", async () => {
  t = await factoryAtGateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect(await advance(t.f, ref, { runner: scripted })).toMatchObject({ stage: "gate_b", status: "gate" });
  const show = () => Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), "show", "acme/p-01"], { env: { ...process.env, GW_HOME: t.f.root, GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", COLUMNS: "4000" } }).stdout.toString();
  expect(gateReplan(t.f, loadPlay(t.f, ref))).toBeNull();
  expect(show()).toContain("gw approve acme/p-01 --gate B");
  // As a gw that let a list through left it: approved at Gate A with one, then built and verified.
  withAudiences(audience("fit", "source", group(leaf("email", "NotEqual", OUT.join(", ")))));
  const approval = JSON.parse(read("approvals/A.json")) as Record<string, unknown>;
  writeFileSync(path("approvals/A.json"), JSON.stringify(signRecord(t.f.root, { ...approval, artifactHash: gateHash(t.f, ref, "A") })));
  const again = "gw reject acme/p-01 --gate B --to plan --comment 'write one condition per value, or use ContainAny'";
  for (const comment of [undefined, "looks fine but wait until Monday"]) expect(() => decideGate(t.f, ref, { gate: "B", decision: "approved", comment })).toThrow(again);
  expect(isGateApproved(t.f, ref, "B")).toBe(false);
  const play = loadPlay(t.f, ref);
  expect(gateReplan(t.f, play)).toMatchObject({ gate: "B", to: "plan", command: again, checks: [expect.stringContaining("with a list under NotEqual")] });
  expect(nextStep(t.f, play)).toMatchObject({ action: "reject_gate", command: again, replan: true });
  expect(inFlightReplans(t.f, [play])).toMatchObject([{ where: "at Gate B", command: again }]);
  const shown = show();
  expect(shown).toContain("Gate B can't be approved");
  expect(shown).toContain(again);
  expect(shown).not.toContain("gw approve acme/p-01");
  // The summary on arrival says it too, and is saved with the play, so it names nobody.
  expect(gateBMessage(t.f, play)).toContain("the plan compares with a list, which Publish refuses: reject to Plan");
  for (const who of OUT) expect(gateBMessage(t.f, play)).not.toContain(who);
  decideGate(t.f, ref, { gate: "B", decision: "rejected", to: "plan", comment: "write one condition per value, or use ContainAny" });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "plan", status: "ready" });
});

describe("a placeholder where a value belongs stops the play", () => {
  test("Gate A refuses a plan that holds one, and Build doesn't start on one", async () => {
    t = await factoryAtGateA();
    const plain = read("prereqs.json");
    withAudiences(audience("fit", "source", group(leaf("email", "NotContain", [MARK]))));
    expect(markedPlanErrors(playDir(t.f, ref)).map((e) => e.split(" ")[0])).toEqual(["prereqs.json"]);
    expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow('prereqs.json holds "[hidden-by-greenware: …]"');
    expect(isGateApproved(t.f, ref, "A")).toBe(false);
    writeFileSync(path("prereqs.json"), plain);

    // A plan approved by a gw that let one through.
    decideGate(t.f, ref, { gate: "A", decision: "approved" });
    writeFileSync(path("plan.md"), `${read("plan.md")}\nskips [hidden-by-greenware: 1 email address]\n`);
    const approval = JSON.parse(read("approvals/A.json")) as Record<string, unknown>;
    writeFileSync(path("approvals/A.json"), JSON.stringify(signRecord(t.f.root, { ...approval, artifactHash: gateHash(t.f, ref, "A") })));
    expect(isGateApproved(t.f, ref, "A")).toBe(true);
    let ran = false;
    const play = await advance(t.f, ref, { runner: watching(() => (ran = true)) });
    expect(ran).toBe(false);
    expect(play).toMatchObject({ stage: "build", status: "blocked" });
    expect(play.statusMessage).toContain("plan.md holds");
    expect(play.statusMessage).toContain("gw reopen acme/p-01 --gate A");
  });

  test("a folder where a plan file should be is left to that file's own check", async () => {
    t = await factoryAtGateA();
    rmSync(path("golive.md"), { recursive: true, force: true });
    mkdirSync(path("golive.md"));
    expect(markedPlanErrors(playDir(t.f, ref))).toEqual([]);
  });

  /** The play back at a stage, as its state says after Research counted two opt-outs in the target. */
  const at = (stage: "spec" | "plan") => savePlay(t.f, { ...loadPlay(t.f, ref), stage, status: "ready" });
  const blockedAt = async (stage: "spec" | "plan") => {
    at(stage);
    let ran = false;
    const play = await advance(t.f, ref, { runner: watching(() => (ran = true)) });
    expect(ran).toBe(false);
    expect(play).toMatchObject({ stage, status: "blocked" });
    return play.statusMessage;
  };
  const CUT = group(leaf("employees", "GreaterThan", 100), leaf("email", "NotContain", OUT));

  test("Plan is told where the whole targets are; without them neither Spec nor Plan runs", async () => {
    t = await factoryAtGateA();
    const file = JSON.parse(read(AUDIENCES_FILE)) as { roles: Array<Record<string, unknown>> };
    writeFileSync(path(AUDIENCES_FILE), JSON.stringify({ roles: [{ ...file.roles[0], role: "source", target: hideFilter(CUT, t.f.root) }] }));
    mkdirSync(path(".greenware"), { recursive: true });
    writeFileSync(path(`.greenware/${TARGETS_FILE}`), JSON.stringify({ source: CUT }));
    expect(read(AUDIENCES_FILE)).not.toContain(OUT[0]!);
    const seen: string[] = [];
    at("plan");
    await advance(t.f, ref, { runner: watching((stage, prompt, dir) => stage === "plan" && !seen.length && seen.push(prompt, readFileSync(join(dir, ".greenware", "context", "research", AUDIENCES_FILE), "utf8"))) });
    expect(seen[0]).toContain(`.greenware/context/research/${AUDIENCES_FILE}`);
    expect((JSON.parse(seen[1]!) as { roles: Array<{ target: unknown }> }).roles[0]!.target).toEqual(CUT);

    rmSync(path(`.greenware/${TARGETS_FILE}`));
    for (const stage of ["spec", "plan"] as const) expect(await blockedAt(stage)).toContain("gw retry acme/p-01 --from research");
  });

  test("a recipe that counts opt-outs this machine can't name stops Plan until Clay is read again", async () => {
    t = await factoryAtGateA();
    saveRecipes(t.f, "acme", [recipe({ audienceId: "audseg_gone1234", filter: CUT })]);
    expect(readFileSync(recipesPath(t.f, "acme"), "utf8")).not.toContain(OUT[0]!);
    expect(lostRecipes(t.f, "acme")).toBeNull();
    rmSync(join(t.f.root, ".greenware", "filters"), { recursive: true });
    expect(await blockedAt("plan")).toContain("gw client refresh acme, then gw retry acme/p-01. If that doesn't bring them back, drop the recipe: gw client audience forget acme audience.source.fit, then gw retry acme/p-01");

    // The workspace has no Audiences any more: a refresh never brings the names, and forgetting the recipe does end it.
    const file = join(clientDir(t.f, "acme"), "workspace.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), audiencesAvailable: false, audiencesUnavailable: "not on this plan", audiences: {} }));
    const said = await blockedAt("plan");
    expect(said).toContain("acme's workspace has no Audiences now");
    expect(said).not.toContain("gw client refresh");
    const forget = /gw (client audience forget \S+ [^,\s]+)/.exec(said!)![1]!;
    const run = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...forget.split(" ")], { env: { ...process.env, GW_HOME: t.f.root, GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" } });
    expect([run.exitCode, run.stderr.toString()]).toEqual([0, ""]);
    at("plan");
    let ran = false;
    await advance(t.f, ref, { runner: watching(() => (ran = true)) });
    expect(ran).toBe(true);
  });
});
