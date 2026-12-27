import { describe, expect, test } from "bun:test";
import { hideArgs, hideClay, hideClayAnswer, hideCommand, hidePrivate, hideToolInput, holdsMarker } from "../src/core/private-data.ts";
import { hideFilter, hideQuery } from "../src/core/kept-filter.ts";
import catalog from "../src/clay/action-catalog.json";
import { signRecord } from "../src/core/integrity.ts";
import { changedSettings, recordTrigger } from "../src/core/trigger-record.ts";
import { tempFactory } from "./helpers.ts";
import { ALWAYS_HIDDEN, KEY, NEVER_HIDDEN, OTHER_NAMES, PEOPLE_HIDDEN, SECRET_NAMES, SHAPES, SHORT, TEXT_KEPT } from "./private-data-tables.ts";

const said = (value: unknown) => JSON.stringify(value);

describe("what must never reach a model, in every shape it comes in (ORCHID-754)", () => {
  for (const [what, value, ...gone] of ALWAYS_HIDDEN) {
    test(what, () => {
      const shown = said(hideClay(value));
      expect(gone.filter((x) => shown.includes(x))).toEqual([]);
      expect(holdsMarker(shown)).toBe(true);
      expect(said(hideClay(JSON.parse(shown)))).toBe(shown); // run again on its own answer, nothing changes
      // The same inside a list, and as what `gw clay` prints.
      const { stdout } = hideClayAnswer({ exitCode: 0, stdout: said({ data: [value] }), stderr: "" });
      expect(gone.filter((x) => stdout.includes(x))).toEqual([]);
    });
  }

  test("an error with the key on its next line, among lines that say other things", () => {
    const { stderr } = hideClayAnswer({ exitCode: 1, stdout: "", stderr: `Clay refused the call\nInvalid API key:\n  ${SHORT}\n{"error":{"code":"unauthorized","message":"token: ${SHORT}"}}\nretry later` });
    expect(stderr).not.toContain(SHORT);
    expect(stderr).toStartWith("Clay refused the call\nInvalid API key:\n  [hidden-by-greenware: ");
    expect(stderr).toEndWith("retry later");
  });
});

describe("every shape with every name", () => {
  for (const [shape, make] of SHAPES) {
    test(`${shape}: whatever is under a credential's name is hidden, and a generated value under any name`, () => {
      const seen = (names: readonly string[], value: string) => names.filter((name) => {
        const made = make(name, value);
        return made !== null && said(hideClay(made)).includes(value);
      });
      for (const value of ["Winter-horses", "winter horses run", SHORT, KEY]) expect([value, seen(SECRET_NAMES, value)]).toEqual([value, []]);
      expect(seen(OTHER_NAMES, KEY)).toEqual([]);
    });
    test(`${shape}: a name that only sounds like one hides nothing`, () => {
      for (const name of OTHER_NAMES) {
        const made = make(name, "North region");
        if (made !== null) expect([name, hideClay(made)]).toEqual([name, made]);
      }
    });
  }
});

describe("what comes through as it was written", () => {
  for (const [what, value] of NEVER_HIDDEN) {
    test(what, () => {
      expect(hideClay(value)).toBe(value); // the same object: nothing in it was even rewritten
    });
  }
  test("Clay's whole action catalog, an action called for a JWT included", () => expect(hideClay(catalog)).toBe(catalog));
  for (const text of TEXT_KEPT) test(`in the event log: ${text}`, () => expect(hidePrivate(text)).toBe(text));
});

describe("people, in the event log", () => {
  for (const [text, gone] of PEOPLE_HIDDEN) test(text, () => expect(hidePrivate(text)).not.toContain(gone));
});

describe("audience filters in a committed file (ORCHID-765)", () => {
  const is = (field: string, operator: string, value: unknown) => ({ type: "BinOp", key: field, dataPath: [field], operator, value });
  const and = (...items: unknown[]) => ({ type: "GroupOp", combinationMode: "And", items });
  test("opt-outs and contacts are counted; what the filter does still reads", () => {
    const filter = and(is("industry", "Equal", "Software"), is("email", "NotEqual", "jo@northwind.example"), is("domain", "NotContain", ["globex.example", "initech.example"]), is("name", "NotEqual", "Globex"), is("work_email", "Equal", "sam@northwind.example"));
    const shown = said(hideFilter(filter));
    for (const gone of ["northwind", "globex", "initech", "Globex"]) expect(shown).not.toContain(gone);
    for (const kept of ["Software", '"operator":"NotContain","value":["[hidden-by-greenware: 2 opt-out values]"]', "work_email"]) expect(shown).toContain(kept);
    expect(hideFilter(hideFilter(filter))).toEqual(hideFilter(filter));
  });
  test("a negated collection hides what its condition names", () => {
    const shown = said(hideFilter({ type: "ColOp", operator: "NoItems", dataPath: ["lists"], condition: is("domain", "Equal", "globex.example") }));
    expect(shown).not.toContain("globex");
  });
  test("an ordinary rule is the same object", () => {
    for (const f of [and(is("industry", "NotEqual", "Consulting"), is("employees", "GreaterThan", 100)), is("last_seen", "NotWithinLast", 90), is("title", "ContainAny", ["VP", "Head", "Director"]), is("domain", "EndsWith", ".example"), is("email", "NotEmpty", null)]) expect(hideFilter(f)).toBe(f);
  });
  test("a count query of who is left out keeps no text it compares with, whatever it asks", () => {
    expect(hideQuery('count from people where industry = "Software" and (region in ("EU", "US") or stage != "Lead")', null, true)).toBe('count from people where industry = "[hidden-by-greenware: 1 value]" and (region in ("[hidden-by-greenware: 2 values]") or stage != "[hidden-by-greenware: 1 value]")');
  });
  test("a count query: the list goes, the rule stays", () => {
    const shown = hideQuery('count from people where industry = "Software" and email not in ("jo@northwind.example", "sam@globex.example") and domain != "initech.example"');
    expect(shown).toBe('count from people where industry = "Software" and email not in ("[hidden-by-greenware: 2 opt-out values]") and domain != "[hidden-by-greenware: 1 opt-out value]"');
    for (const [query, kept] of [
      ['email not_in ("jo@northwind.example", "sam@globex.example")', 'email not_in ("[hidden-by-greenware: 2 opt-out values]")'],
      ['not (email in ("jo@northwind.example", "sam@globex.example"))', 'not (email in ("[hidden-by-greenware: 2 opt-out values]"))'],
      ['not domain in ("northwind.example", "globex.example") and country in ("Germany", "France", "Spain")', 'not domain in ("[hidden-by-greenware: 2 opt-out values]") and country in ("Germany", "France", "Spain")'],
      ['country = "Germany" and not (org_name = "Northwind" or domain contains "globex.example")', 'country = "Germany" and not (org_name = "[hidden-by-greenware: 1 opt-out value]" or domain contains "[hidden-by-greenware: 1 opt-out value]")'],
      ['org_name = "Northwind" and not country = "Germany"', 'org_name = "Northwind" and not country = "Germany"'],
      ['not opportunities.exists(stage = "Closed Won") and domain = "northwind.example"', 'not opportunities.exists(stage = "Closed Won") and domain = "northwind.example"'],
      // A quote after a backslash is part of the name.
      ['org_name != "Northwind \\"Nordic\\" Trading" and country = "Germany"', 'org_name != "[hidden-by-greenware: 1 opt-out value]" and country = "Germany"'],
      ['org_name not_in ("Northwind \\"Nordic\\" Trading", "Globex")', 'org_name not_in ("[hidden-by-greenware: 2 opt-out values]")'],
      ['not (org_name = "The \\"and\\" Company")', 'not (org_name = "[hidden-by-greenware: 1 opt-out value]")'],
      // A bracket or an "and" inside a name, a name of any length, and a field's name in quotes.
      ['org_name not_in ("Northwind (UK) Ltd", "Globex")', 'org_name not_in ("[hidden-by-greenware: 2 opt-out values]")'],
      ['not (org_name in ("Northwind (UK) Ltd", "Smith and (Sons"))', 'not (org_name in ("[hidden-by-greenware: 2 opt-out values]"))'],
      ['"org_name" != "Northwind" and "account"."name" not_in (\'Globex\')', '"org_name" != "[hidden-by-greenware: 1 opt-out value]" and "account"."name" not_in ("[hidden-by-greenware: 1 opt-out value]")'],
      [`org_name != "${"Northwind ".repeat(300)}" and country = "Germany"`, 'org_name != "[hidden-by-greenware: 1 opt-out value]" and country = "Germany"'],
      ['lower(org_name) != "northwind" and not starts_with(org_name, "Glob")', 'lower(org_name) != "[hidden-by-greenware: 1 opt-out value]" and not starts_with(org_name, "[hidden-by-greenware: 1 opt-out value]")'],
    ] as const) expect(hideQuery(`count from people where ${query}`)).toBe(`count from people where ${kept}`);
    const plain = 'count from companies where industry != "Consulting" and employees > 100';
    expect(hideQuery(plain)).toBe(plain);
  });
  test("a count query gw can't read for certain is hidden whole, but for what it counts", () => {
    for (const query of [
      'country = "Germany" and org_name != "Northwind',
      'org_name != "Northwind\\"',
      'org_name not_in (“Northwind”, “Globex”)',
      'note != "a\\" and org_name != "Northwind"',
      "org_name != 'North'wind'",
      "org_name != Northwind",
      'org_name not_in ("Globex", Northwind)',
      'org_name not_in ("Northwind"',
      'employees > 5 -- not Northwind',
    ]) expect([query, hideQuery(`count from people where ${query}`)]).toEqual([query, 'count from people where "[hidden-by-greenware: a query gw could not read]"']);
  });
  test("a query that leaves out no one's name comes back as it is", () => {
    for (const where of [
      'industry not_in ("Consulting", "Retail (food)") and last_seen > today() - 90',
      'do_not_contact = "No" and not is_customer = true',
      'not opportunities.exists(stage in ("Closed Won", "Won (renewal)") and close_date >= "2026-01-01")',
      "country = 'Côte d\\'Ivoire' and title contains \"VP\"",
      'name is not null and employees between 10 and 50 order by name limit 10',
      'org_name in ("Northwind (UK) Ltd", "Globex")',
    ]) expect(hideQuery(`count from companies where ${where}`)).toBe(`count from companies where ${where}`);
  });
});

test("a long setting that changed near its end shows the change, not the same start twice", () => {
  const t = tempFactory();
  try {
    signRecord(t.f.root, {});
    const inputs = (run_mode: string) => ({ inputs: { description: "Scores each account against the closed-won list, then routes it to its owner for review", run_mode, source: "website" } });
    const [change] = changedSettings(t.f.root, "trg_1", recordTrigger(t.f.root, "trg_1", inputs("test")), inputs("production"));
    const [before, after] = change!.text.split(" → ");
    expect(before).toContain('run_mode":"test"');
    expect(after).toContain('run_mode":"production"');
    const [short] = changedSettings(t.f.root, "trg_1", recordTrigger(t.f.root, "trg_1", { enabled: true }), { enabled: false });
    expect(short!.text).toBe("enabled true → false");
  } finally {
    t.cleanup();
  }
});

test("the check on what goes to Clay knows every mark gw makes", () => {
  const marks = [
    hidePrivate("+44 20 7946 0958"),
    hidePrivate("jo@northwind.example"),
    hideArgs(["x", "--input", "{}"]).at(-1)!,
    hideCommand("echo hello world there"),
    said(hideToolInput({ content: "hello" })),
    said(hideFilter({ operator: "NotEqual", key: "email", value: "jo@northwind.example" })),
    hideQuery('count from people where email != "jo@northwind.example"'),
    ...ALWAYS_HIDDEN.map(([, value]) => said(hideClay(value))),
  ];
  for (const mark of marks) expect([mark, holdsMarker(mark)]).toEqual([mark, true]);
});
