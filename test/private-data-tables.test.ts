import { describe, expect, test } from "bun:test";
import { hideArgs, hideClay, hideClayAnswer, hideCommand, hidePrivate, hideToolInput, holdsMarker } from "../src/core/private-data.ts";
import { hideFilter, hideQuery, namesLeftOut } from "../src/core/kept-filter.ts";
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
  test("whatever is left out is hidden, unless its field is one of Clay's own that says nothing about who", () => {
    const own = (id: string, operator: string, value: unknown) => ({ type: "BinOp", key: id, dataPath: ["account_entity_field_values", "field", id], operator, value });
    for (const [field, value] of [["customer", "Jane Doe"], ["organization", "Northwind"], ["origin_source_id", "0015g00000AbCdE"], ["audf_x1", "Northwind"], ["audf_status", "Jane Doe"], ["Industry", "Jane Doe"]] as const) {
      for (const operator of ["NotEqual", "NotContain"]) expect([field, said(hideFilter(own(field, operator, value)))]).toEqual([field, said(own(field, operator, "[hidden-by-greenware: 1 opt-out value]"))]);
      expect(said(hideFilter({ type: "ColOp", operator: "NoItems", condition: own(field, "Equal", value) }))).not.toContain(value);
      expect(hideFilter(own(field, "Equal", value))).toEqual(own(field, "Equal", value));
    }
    // The key and the way to the field name one field: where they differ, nothing is certain.
    expect(said(hideFilter({ ...own("industry", "NotEqual", "Jane Doe"), dataPath: ["account_entity_field_values", "field", "audf_x1"] }))).not.toContain("Jane");
    for (const f of [own("industry", "NotEqual", "Retail"), own("country", "NotContain", ["US", "CA", "MX", "BR"]), own("audf_day", "NotEqual", "2026-09-01")]) expect(hideFilter(f)).toBe(f);
    expect(said(hideFilter(own("industry", "NotEqual", "jo@northwind.example")))).not.toContain("jo@");
  });
  test("a bare number that is left out goes where its field says who, or where there are several; what an older gw wrote had them", () => {
    for (const [field, value, said] of [["account_id", 12345, "[hidden-by-greenware: 1 opt-out value]"], ["score", [1, 2, 3], ["[hidden-by-greenware: 3 opt-out values]"]]] as const) {
      expect(hideFilter(is(field, "NotEqual", value))).toEqual(is(field, "NotEqual", said));
      expect(hideFilter(is(field, "NotEqual", value), null, false, true)).toEqual(is(field, "NotEqual", value));
    }
    for (const f of [is("employees", "NotEqual", 100), is("account_id", "Equal", 12345), is("industry", "NotEqual", [1, 2, 3])]) expect(hideFilter(f)).toBe(f);
    expect(hideFilter(is("employees", "Equal", 100), null, true)).toEqual(is("employees", "Equal", "[hidden-by-greenware: 1 value]"));
  });
  test("an operator that isn't known to let records in hides its values, however it is written", () => {
    for (const operator of ["IsNot", "!=", "<>", "Without", "NotContainAny", "NoneOf", "Excludes", "Unlike", "SomethingNew"]) expect([operator, said(hideFilter(is("customer", operator, "Northwind")))]).toEqual([operator, said(is("customer", operator, "[hidden-by-greenware: 1 opt-out value]"))]);
    const inside = (node: object) => said(hideFilter({ ...node, items: [is("customer", "Equal", "Northwind")] }));
    for (const node of [{ type: "GroupOp", combinationMode: "Not" }, { type: "GroupOp", combinationMode: "Nor" }, { type: "NotOp" }, { type: "GroupOp", combinationMode: "And", negated: true }, { type: "GroupOp", op: "And", operator: "Not" }]) expect([node, inside(node)]).not.toEqual([node, expect.stringContaining("Northwind")]);
    for (const node of [{ not: is("customer", "Equal", "Northwind") }, { exclude: ["Northwind"] }, { excluded: "Northwind" }]) expect(said(hideFilter(node))).not.toContain("Northwind");
    // Every operator Clay documents that lets records in, or names nobody, in its own spelling and others.
    for (const operator of ["Equal", "Contain", "ContainAny", "StartsWith", "EndsWith", "starts_with", "changes_to", "eq", "="]) {
      const f = and(is("customer", operator, "Northwind"));
      expect([operator, hideFilter(f) === f]).toEqual([operator, true]);
    }
    const plain = { type: "GroupOp", combinationMode: "Or", negated: false, items: [{ type: "ColOp", operator: "AnyItems", dataPath: ["deals"], condition: and(is("customer", "Equal", "Northwind")) }, { type: "ColOp", operator: "AllItems", dataPath: ["deals"], condition: is("name", "Equal", "Northwind") }] };
    expect(hideFilter(plain)).toBe(plain);
  });
  test("a number that can be somebody's phone is hidden without quotes too; an amount stays", () => {
    const gone = (f: unknown) => expect(said(hideFilter(f))).not.toMatch(/\d{7}/);
    for (const value of [4155550132, 14155550132, [100, 4155550132], "4155550132"]) for (const operator of ["Equal", "ContainAny", "NotEqual"]) gone(is("mobile", operator, value));
    gone(is("mobile", "NotEqual", 5550132));
    for (const f of [is("revenue", "GreaterThan", 4155550132), is("employees", "NotEqual", 500), is("last_seen", "NotWithinLast", 90), is("audf_score", "Equal", 5550132), is("origin_source_id", "Equal", "2888755680")]) expect(hideFilter(f)).toBe(f);
    const query = (where: string) => hideQuery(`count from people where ${where}`).slice("count from people where ".length);
    for (const [where, kept] of [
      ["mobile != 4155550132", 'mobile != "[hidden-by-greenware: 1 opt-out value]"'],
      ["mobile not_in (5550132, 5550133) and employees > 100", 'mobile not_in ("[hidden-by-greenware: 2 opt-out values]") and employees > 100'],
      ["not (mobile = 5550132)", 'not (mobile = "[hidden-by-greenware: 1 opt-out value]")'],
      ["mobile in (4155550132, 12)", 'mobile in ("[hidden-by-greenware: 1 contact]", 12)'],
      ["revenue > 4155550132 and not (revenue <= 9000000)", "revenue > 4155550132 and not (revenue <= 9000000)"],
      ["employees not between 1000000 and 9000000", "employees not between 1000000 and 9000000"],
      ['origin_source_id = "2888755680"', 'origin_source_id = "2888755680"'],
      ["employees != 500 and day != 2026-09-01", "employees != 500 and day != 2026-09-01"],
    ] as const) expect(query(where)).toBe(kept);
    expect(hideQuery("count from people where mobile = 5550132", null, true)).toBe('count from people where mobile = "[hidden-by-greenware: 1 value]"');
  });
  test("a placeholder is one value, hidden already, whatever is in it", () => {
    for (const mark of ["[hidden-by-greenware: 1 opt-out value, 3f9c0d1e2a4b5c6d]", "[hidden-by-greenware: 12 opt-out values, 3f9c0d1e2a4b5c6d]", "[hidden-by-greenware: a secret, headers.x-acme/v1]"]) {
      for (const value of [mark, [mark]]) {
        const f = and(is("domain", "NotEqual", value));
        expect(hideFilter(f)).toBe(f);
      }
      const query = `count from people where domain != "${mark}"`;
      expect(hideQuery(query)).toBe(query);
    }
    // Beside a value that isn't, it counts as one.
    expect(said(hideFilter(is("domain", "NotEqual", ["[hidden-by-greenware: 1 opt-out value, 3f9c0d1e2a4b5c6d]", "globex.example"])))).toContain("2 opt-out values");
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
      // Whatever the field is called, but for Clay's own that hold a kind of record.
      ['customer != "Jane Doe" and not organization = "Northwind"', 'customer != "[hidden-by-greenware: 1 opt-out value]" and not organization = "[hidden-by-greenware: 1 opt-out value]"'],
      ['audf_industry != "Jane Doe" and account.industry not_in ("Retail", "Mining", "Farming")', 'audf_industry != "[hidden-by-greenware: 1 opt-out value]" and account.industry not_in ("Retail", "Mining", "Farming")'],
      ['origin_source_id not_in ("0015g00000AbCdE", \'0015g00000FgHiJ\')', 'origin_source_id not_in ("[hidden-by-greenware: 2 opt-out values]")'],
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
      // An operator or a mark gw doesn't know, wherever the name then stands.
      'org_name notin ("Northwind")',
      'org_name is not "Northwind"',
      '`org_name` != "Northwind"',
      '[org_name] != "Northwind"',
      '(org_name = "Northwind") = false',
      'org_name != ("Northwind")',
      'org_name != lower("Northwind")',
      'lower(org_name) != "northwind"',
      'employees > 5 # not "Northwind"',
      'employees > 5 // not Northwind',
      'org_name != "Northwind"."Inc"',
      'org_name except ("Northwind")',
      'opportunities.none(account_name = "Northwind")',
      'opportunities.count(account_name = "Northwind") = 0',
      '"Northwind" != org_name',
      'org_name not_in (select org_name from accounts where note = "Northwind")',
      'employees > 5 Northwind',
    ]) expect([query, hideQuery(`count from people where ${query}`)]).toEqual([query, 'count from people where "[hidden-by-greenware: a query gw could not read]"']);
  });
  test("a query that leaves out no one's name comes back as it is", () => {
    for (const where of [
      'industry not_in ("Consulting", "Retail (food)") and last_seen > today() - 90',
      'do_not_contact = "No" and not is_customer = true and audf_opt_out is_null',
      'activities.exists(activity_type != "meeting" and activity_timestamp >= today() - interval 30 day)',
      'not opportunities.exists(stage in ("Closed Won", "Won (renewal)") and close_date >= "2026-01-01")',
      "country = 'Côte d\\'Ivoire' and title contains \"VP\"",
      'name is not null and employees between 10 and 50 order by name limit 10',
      'org_name in ("Northwind (UK) Ltd", "Globex")',
    ]) expect(hideQuery(`count from companies where ${where}`)).toBe(`count from companies where ${where}`);
  });
});

test("a text a person reads is known to name who is left out, on one line or over several (ORCHID-798)", () => {
  for (const text of [
    'Leaves out `org_name != "Northwind"`.',
    '```\ncount from companies where org_name not_in (\n  "Northwind (UK) Ltd",\n  "Globex"\n)\n```',
    'not (\n  org_name in ("Northwind")\n  or country = "Germany"\n)',
    'not opportunities.exists(\n  account_name in ("Northwind", "Globex")\n)',
    'where industry != "Retail" and not (country = "Germany" and (org_name = "Northwind"))',
    `Don't do this: "account"."name" not in ('Northwind')`,
  ]) expect([text, namesLeftOut(text)]).toEqual([text, true]);
  for (const text of ['Do not contact "Northwind" twice.', 'industry not_in ("Retail", "Mining") and not opportunities.exists(stage = "Closed Won")', 'org_name in ("Northwind")', "It isn't (yet) done, not in (any) case", 'not (see "Northwind")']) expect([text, namesLeftOut(text)]).toEqual([text, false]);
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
    // What an older gw hid and this one shows, or the other way round, is no change of its own.
    const filter = (size: number) => ({ filter: { items: [{ key: "industry", dataPath: ["account", "field", "industry"], operator: "NotEqual", value: "Retail" }, { key: "audf_c", operator: "NotEqual", value: "Northwind" }, { key: "employees", operator: "Equal", value: size }] } });
    const [size] = changedSettings(t.f.root, "trg_1", recordTrigger(t.f.root, "trg_1", filter(5), true), filter(6));
    expect(size!.text).not.toContain("a hidden value");
    // Only the size changed: the change says so, and nothing about who is left out.
    const cut = (size: number) => ({ filter: { items: [{ key: "domain", operator: "NotEqual", value: "globex.example" }, { key: "employees", operator: "GreaterThan", value: size }] } });
    const recorded = recordTrigger(t.f.root, "trg_1", cut(5));
    for (const was of [recorded, { settings: recorded.settings }]) {
      const text = changedSettings(t.f.root, "trg_1", was, cut(6)).map((c) => c.text).join("\n");
      expect(text).toMatch(/5\D* → .*6/);
      expect(text).not.toContain("opt-out value");
    }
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
