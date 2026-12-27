import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { factoryBlueprintsDir, PACKAGE_BLUEPRINTS_DIR, resolveBlueprints, snapshotBlueprints } from "../src/core/blueprints.ts";
import { advance } from "../src/core/engine.ts";
import { addClient, loadClient, saveClient } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { answerValues, describeChoices, describeLeak, draftBlueprint, draftLeaks, draftRules, EXAMPLES_LINE, leakLines, leftoverNames, saveDraft, Scrubber, type ScrubTerms, scrubTerms, shortBrands } from "../src/core/promote.ts";
import { answerChoices, isPlace } from "../src/core/promote-choices.ts";
import { acceptAllDefaults, answerQuestion } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideShown, type TempFactory, tempFactory } from "./helpers.ts";

// ORCHID-767: what one client's play may never carry into a blueprint every client's plays read. Every name, number
// and token here is made up; tokens are joined from parts so secret scanners don't take them for real ones.

let t: TempFactory | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
});

const TERMS: ScrubTerms = { answers: [], clientNames: ["Acme Corporation", "acme-corp", "Acme"], domains: ["acme.example"], playId: "lookalikes-01", people: [] };
const scrub = (text: string, terms = TERMS) => new Scrubber(draftRules(terms)).scrub(text, "plan.md");
const STRIPE = ["sk", "live", "51Zz00FakeFake00"].join("_");
const WEBHOOK = ["https://hooks.slack.com", "services", "T00FAKE00", "B00FAKE00", "fakefakefakefake"].join("/");

describe("what the scrub replaces in any text", () => {
  const cases: Array<[what: string, text: string, scrubbed: string]> = [
    ["a bearer token", `send \`Authorization: Bearer ${STRIPE}\` with it`, "send `Authorization: {{secret}}` with it"],
    ["a key on its own", `the key ${STRIPE}.`, "the key {{secret}}."],
    ["a Slack bot token", `uses ${["xoxb", "1234", "fakefake"].join("-")} to post`, "uses {{secret}} to post"],
    ["a password by its label", 'password: "correct horse"', 'password: "{{secret}}"'],
    ["an API key by its label", "api_key = f4k3f4k3", "api_key = {{secret}}"],
    ["a long random string", "header x: aB3dE5gH7jK9mN1pQ3sT5v", "header x: {{secret}}"],
    ["a private key", "-----BEGIN PRIVATE KEY-----\nZmFrZQ==\n-----END PRIVATE KEY-----\nnext", "{{secret}}\nnext"],
    ["a webhook address", `posts to ${WEBHOOK}, then stops`, "posts to {{secret link}}, then stops"],
    ["a login in a link", "from postgres://reader:f4kef4ke@db.globex.example/crm daily", "from {{secret link}} daily"],
    ["a CRM record", "see https://app.hubspot.com/contacts/1234567/record/0-1/99.", "see {{link}}."],
    ["a profile with no https", "(linkedin.com/in/priya-raman-demo)", "({{link}})"],
    ["a link with a variable in it", "GET https://api.globex.example/{{recordId}}/notes?x=1 daily", "GET {{link}} daily"],
    ["a link in a graph node", "A[Post to https://globex.example/page]-->B", "A[Post to {{link}}]-->B"],
    ["another company's domain", "skip globex-demo.com and @initech.example", "skip {{company domain}} and @{{company domain}}"],
    ["the client's own domain", "anyone at acme.example", "anyone at {{client domain}}"],
    ["an email", "ask jo@globex-demo.com first", "ask {{email}} first"],
    ["a phone number, US", "call +1 (415) 555-0132, or 415-555-0133 or (415) 555-0134", "call {{phone}}, or {{phone}} or {{phone}}"],
    ["a phone number, elsewhere", "UK +44 20 7946 0958 or 020 7946 0958", "UK {{phone}} or {{phone}}"],
    ["Clay ids", "trg_enroll1 sig_hiring fld_owner aa_main audf_k2J9xQ t_0abc", "{{trigger id 1}} {{signal id 1}} {{field id 1}} {{account id 1}} {{audience field id 1}} {{table id 1}}"],
    ["an id with a prefix nobody listed", "run_8Kd02LmQ and seq_1234567", "{{id 1}} and {{id 2}}"],
    ["the short brand name", "Acme approves; Acme\nCorporation signs; ACME-CORP too", "{{client}} approves; {{client}} signs; {{client}} too"],
  ];
  for (const [what, text, want] of cases) {
    test(what, () => {
      expect(scrub(text)).toBe(want);
      expect(draftLeaks(want, TERMS)).toEqual([]);
      expect(draftLeaks(text, TERMS)).not.toEqual([]);
    });
  }

  test("a very long run of text is read in a moment", () => {
    // Time on the processor, not on the clock: a busy machine makes nothing slower here.
    const start = process.cpuUsage();
    for (const x of ["a.", "a_", "a-", "ab12", "1 ", "look-"]) for (const playId of ["look", "lookalikes-01"]) draftLeaks(x.repeat(2_000), { ...TERMS, playId });
    expect(process.cpuUsage(start).user / 1000).toBeLessThan(10_000);
  });

  test("a plan's own words, numbers, ranges, dates and public help pages stay", () => {
    const text = [
      "Read https://docs.clay.com/en/articles/9672487-http-api and https://knowledge.hubspot.com/records/merge-records.",
      "HubSpot (hubspot.com), app.clay.com, plan.md, results.csv, payload.company.name, contact.email",
      "audience_scheduled, pending_ae_review, fit_score, tier_1, persona_2, last_45days, args_sha256, A1_check",
      "200-2000 employees, 46-135 days, 2026-12-24, ~1,300/month, >= 60%, 50-1000, 1300 credits",
      "Bearer authentication, a basic suppression_check, token: set in Clay, the password is stored in Clay",
    ].join("\n");
    expect(scrub(text)).toBe(text);
    expect(draftLeaks(text, TERMS)).toEqual([]);
  });

  test("a help page's address with a token or a question mark in it isn't public", () => {
    expect(scrub(`https://docs.clay.com/x?key=1 https://docs.clay.com/${STRIPE}`)).toBe("{{secret link}} {{link}}");
  });

  test("an answer that holds a link or an address is replaced whole, and a placeholder is never rewritten", () => {
    const terms = { ...TERMS, answers: [{ question: "Q1", values: [`Post to ${WEBHOOK} once Jo signs`] }, { question: "Q2", values: ["Secret Link"] }] };
    expect(scrub(`Rule: Post to ${WEBHOOK} once Jo signs. By Secret Link to ${WEBHOOK}`, terms)).toBe("Rule: {{Q1}}. By {{Q2}} to {{secret link}}");
    expect(draftLeaks("By {{Q2}} to {{secret link}}", terms)).toEqual([]);
  });

  test("the replacement list never prints a token", () => {
    const s = new Scrubber(draftRules(TERMS));
    s.scrub(`Bearer ${STRIPE} to ${WEBHOOK}`, "plan.md");
    expect(s.replacements()).toMatchObject([{ kind: "secret", placeholder: "{{secret link}}", count: 1 }, { kind: "secret", placeholder: "{{secret}}", count: 1 }]);
    expect(JSON.stringify(s.replacements())).not.toMatch(/51Zz|T00FAKE/);
  });
});

describe("the short brand name", () => {
  test("comes from the name and the id, without the company words", () => {
    expect(shortBrands(["Acme Corporation", "acme-corp"])).toEqual(["Acme"]);
    expect(shortBrands(["The Globex Group, Inc."])).toEqual(["Globex"]);
    expect(shortBrands(["blue-harbor-us"])).toEqual(["blue harbor", "blue-harbor", "blueharbor"]);
    expect(shortBrands(["Acme"])).toEqual([]);
  });

  test("a client named Acme Corporation with the id acme-corp is found as plain Acme", () => {
    t = tempFactory();
    addClient(t.f, { id: "acme-corp", name: "Acme Corporation", clayWorkspaceId: "ws_demo" });
    const terms = scrubTerms(t.f, createPlay(t.f, "acme-corp", "x", { id: "p1" }));
    expect(terms.clientNames).toEqual(["Acme Corporation", "acme-corp", "Acme"]);
    expect(scrub("Acme approves; acme's AEs send", terms)).toBe("{{client}} approves; {{client}}'s AEs send");
    expect(draftLeaks("Acme approves", terms)).toEqual(['client "Acme"']);
  });

  test("one that is also an everyday word is replaced only where it is capitalised, and never blocks the save", () => {
    t = tempFactory();
    saveClient(t.f, { ...loadClient(t.f, "acme"), name: "Target Corp" });
    const terms = scrubTerms(t.f, createPlay(t.f, "acme", "x", { id: "p1" }));
    expect(terms.wordNames).toEqual(["Target"]);
    expect(scrub("Target signs off the target accounts for Target Corp", terms)).toBe("{{client}} signs off the target accounts for {{client}}");
    expect(draftLeaks("## Target accounts", terms)).toEqual([]);
  });
});

describe("what stops the save", () => {
  test("each leak names its line, and a token is never printed whole", () => {
    const text = `# Draft\n\nAsk Acme.\nkey ${STRIPE}\nAcme again, see https://globex.example/x\n`;
    const leaks = draftLeaks(text, TERMS);
    expect(leaks.map((l) => describeLeak(text, l))).toEqual(['client "Acme" on lines 3, 5', "link https://globex.example/x on line 5", "secret sk_live_… on line 4"]);
    expect(leakLines(text, leaks[0]!)).toEqual([3, 5]);
  });
});

describe("a secret inside a longer answer", () => {
  const ANSWER = `Post to ${WEBHOOK} once Jo signs, with ${STRIPE}`;
  const terms: ScrubTerms = { ...TERMS, answers: [{ question: "Where do reps hear about it?", values: [ANSWER] }] };

  test("is masked in the list of what was replaced", () => {
    const s = new Scrubber(draftRules(terms));
    const out = s.scrub(`Handoff: ${ANSWER}.`, "plan.md");
    const printed = JSON.stringify(s.replacements());
    for (const part of ["fakefakefakefake", "T00FAKE00", "51Zz00FakeFake00"]) {
      expect(out).not.toContain(part);
      expect(printed).not.toContain(part);
    }
    expect(printed).toContain("once Jo signs");
  });

  test("is masked when it stops the save", () => {
    const text = `# Draft\n\nHandoff: ${ANSWER}.\n`;
    const leaks = draftLeaks(text, terms).map((l) => describeLeak(text, l)).join("\n");
    expect(leaks).toContain("on line 3");
    for (const part of ["fakefakefakefake", "T00FAKE00", "51Zz00FakeFake00"]) expect(leaks).not.toContain(part);
  });
});

describe("the names left for a person", () => {
  test("customers and people are listed with their lines; everyday, Clay and tool words aren't", () => {
    const text = [
      "Ask Priya Raman before a change. The AE is Jordan Blake.",
      "- Skip Northwind Traders and Initech; Northwind Traders renews in March.",
      "| Role | Audience | HubSpot owner |",
      "Conditional (rules): hard ICP filters. Default route: Write to Audiences, then a Slack message to the CSM.",
      "{{client}}'s AEs, {{person}} and Bank of Umbria",
    ].join("\n");
    expect(leftoverNames(text)).toEqual([
      { name: "Priya Raman", lines: [1] },
      { name: "Jordan Blake", lines: [1] },
      { name: "Northwind Traders", lines: [2] },
      { name: "Initech", lines: [2] },
      { name: "Bank of Umbria", lines: [5] },
    ]);
  });
});

describe("a play id that is also an everyday word", () => {
  const LOOK: ScrubTerms = { ...TERMS, clientNames: ["acme"], playId: "look" };

  test("is replaced where it is an id, and nowhere else", () => {
    const ids: Array<[text: string, scrubbed: string]> = [
      ["see acme/look and clients/acme/plays/look/plan.md", "see {{client}}/{{play}} and clients/{{client}}/plays/{{play}}/plan.md"],
      ["[GREENWARE] look: Status = held, `[GREENWARE] look`, [GREENWARE] look-refresh", "[GREENWARE] {{play}}: Status = held, `[GREENWARE] {{play}}`, [GREENWARE] {{play}}-refresh"],
      ["key audience.held.look-no-ae, audience.source.look, `audience.output.won-look`", "key audience.held.{{play}}-no-ae, audience.source.{{play}}, `audience.output.won-{{play}}`"],
      ["the kebab key look-no-ae and `look-seeds`", "the kebab key {{play}}-no-ae and `{{play}}-seeds`"],
      ['play `look`, "play": "look"', 'play `{{play}}`, "play": "{{play}}"'],
    ];
    for (const [text, want] of ids) {
      expect(scrub(text, LOOK)).toBe(want);
      expect(draftLeaks(want, LOOK)).toEqual([]);
      expect(draftLeaks(text, LOOK).filter((l) => /^play "look" on line 1$/.test(l)), text).toHaveLength(1);
    }
    const prose = "Look up candidates, then look again. A look-up table; the look-and-feel; overlook; `$.look.id`, result.look, `look_up`.";
    expect(scrub(prose, LOOK)).toBe(prose);
    expect(draftLeaks(prose, LOOK)).toEqual([]);
  });

  test("one that isn't an everyday word is still replaced everywhere, and stops the save", () => {
    for (const playId of ["lookalikes-01", "globexpilot"]) {
      expect(scrub(`The ${playId} run`, { ...TERMS, playId })).toBe("The {{play}} run");
      expect(draftLeaks(`The ${playId} run`, { ...TERMS, playId })).toEqual([`play "${playId}"`]);
    }
  });
});

describe("answers", () => {
  const answered = (...values: string[]): ScrubTerms => ({ ...TERMS, answers: values.map((v, i) => ({ question: `Q${i + 10}`, values: [v] })) });

  test("one made of everyday words, or a short number, is left as written and never stops the save", () => {
    const terms = answered("industry", "Weekly", "account owner", "field_service", "hvac_plumbing", "100", "HubSpot");
    const text = "Read $.result.industry on a weekly trigger; the account owner gets 50-100 field_service or hvac_plumbing rows from HubSpot by industry.";
    expect(scrub(text, terms)).toBe(text);
    expect(draftLeaks(text, terms)).toEqual([]);
  });

  test("a name, a longer phrase and anything with an uncommon word are still replaced, and stop the save", () => {
    for (const value of ["Northwind", "Mark Price", "Rep approval before any contact is written", "regulated fintech", "200-2000 employees"]) {
      expect(scrub(`Only ${value} here`, answered(value)), value).toBe("Only {{Q10}} here");
      expect(draftLeaks(`Only ${value} here`, answered(value)), value).toEqual([`answer "${value}"`]);
    }
  });

  test("the comma in 2,000 doesn't cut an answer into 200–2 and 000", () => {
    expect(answerValues("200–2,000 employees, US or Canada")).toEqual(["200–2,000 employees, US or Canada", "200–2,000 employees", "US or Canada"]);
    expect(answerValues("50,60; 1,300 credits")).toEqual(["50,60; 1,300 credits", "1,300 credits", "50", "60"]);
  });
});

describe("an identifier never holds a placeholder", () => {
  const terms: ScrubTerms = { ...TERMS, answers: [{ question: "Q3", values: ["Northwind"] }], people: ["Jane Doe"] };

  test("in a field path a name becomes a plain word, so the path still reads and the name is gone", () => {
    const text = "`$.acme.rows[0].northwind`, {{steps.acme.id}}, `result.northwind.id`, northwind_id, `northwind`, Northwind and Acme";
    const out = scrub(text, terms);
    expect(out).toBe("`$.client.rows[0].Q3`, {{steps.client.id}}, `result.Q3.id`, Q3_id, `{{Q3}}`, {{Q3}} and {{client}}");
    expect(draftLeaks(out, terms)).toEqual([]);
  });

  test("in a Mermaid graph only the text of a node or an edge gets one", () => {
    const graph = ["```mermaid", "flowchart LR", '  ACME["Acme list (Northwind)"] -->|Acme only| NORTHWIND{Jane Doe?}', "  NORTHWIND -- acme --> t_0abc[(t_0abc)]", "  %% Acme", "```", "Acme"].join("\n");
    const out = scrub(graph, terms);
    expect(out).toBe(["```mermaid", "flowchart LR", '  client["{{client}} list ({{Q3}})"] -->|{{client}} only| Q3{{{person}}?}', "  Q3 -- client --> table_id_1[({{table id 1}})]", "  %% {{client}}", "```", "{{client}}"].join("\n"));
    expect(draftLeaks(out, terms)).toEqual([]);
  });
});

describe("what a draft still shows of an answer", () => {
  const shown = (draft: string, text: string, everyday: string[] = []) => answerChoices(draft, [{ question: "Q1", text, everyday }])[0]?.values ?? [];

  test("a range is the same however it is written, and so are its two halves", () => {
    const draft = ["200–2,000 employees", "200-2000", "from 200 to 2,000", "between 200 and 2000", "min 200, max 2,000", "on 2026-12-24, 1200-20000, v2.200"].join("\n");
    for (const answer of ["200–2,000 employees", "200-2000 staff", "200 to 2,000", "200 employees to 2k"]) {
      const values = shown(draft, answer);
      expect(values.map((v) => v.lines), answer).toEqual([[1, 2, 3, 4], [5], [5]]);
      expect(values.slice(1).map((v) => v.value)).toEqual(["200", "2000"]);
    }
  });

  test("numbers, times, days, zones, places, labels and quoted values, each with its lines", () => {
    const draft = ["top 10 accounts for us", "1. Mondays at 9am America/New_York", "United States, not Peru", "`field service` or field_service", "calls it Hot Lead", "wait 3 days", "score 3"].join("\n");
    expect(shown(draft, 'top 10, Monday 09:00 America/New_York, US or Germany, `field_service`, 3 days, "hot lead"')).toEqual([
      { value: "09:00", lines: [2] },
      { value: "America/New_York", lines: [2] },
      { value: "Monday", lines: [2] },
      { value: "10", lines: [1] },
      { value: "3 days", lines: [6] },
      { value: "field_service", lines: [4] },
      { value: "hot lead", lines: [5] },
      { value: "US", lines: [3] },
    ]);
    expect(shown("Nothing of it is here", "top 10, Germany")).toEqual([]);
  });

  test("a customer an answer quotes stays in the names list; a place is listed once, by its question", () => {
    expect(["Canada", "US", "Northwind"].map(isPlace)).toEqual([true, true, false]);
  });

  test("a value on many lines is listed short", () => {
    const [c] = answerChoices("weekly\n".repeat(9), [{ question: "Q1", text: "weekly", everyday: ["weekly"] }]);
    expect(c!.values[0]!.lines).toHaveLength(9);
    expect(describeChoices(c!)).toBe("weekly (lines 1, 2, 3, 4, 5, 6 and 3 more)");
  });
});

test("the shipped blueprints load, and the scrub finds nothing private and no names in them", () => {
  const set = resolveBlueprints(null);
  expect(set.map((b) => b.id)).toEqual(readdirSync(PACKAGE_BLUEPRINTS_DIR).sort());
  for (const b of set) {
    const text = readFileSync(join(b.dir, "blueprint.md"), "utf8");
    expect(draftLeaks(text), b.id).toEqual([]);
    expect(leftoverNames(text), b.id).toEqual([]);
  }
});

test("client details under plan.md's ## Blueprint are gone from the saved draft, and the next client's play gets only blueprint.md", async () => {
  t = tempFactory();
  const f = t.f;
  saveClient(f, { ...loadClient(f, "acme"), name: "Acme Corporation", domain: "acme.example" });
  const runner = new ScriptedRunner("lookalikes");
  const ref = createPlay(f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-01" });
  await advance(f, ref, { runner });
  acceptAllDefaults(f, ref);
  await advance(f, ref, { runner });
  const plan = join(playDir(f, ref), "plan.md");
  const planted = [
    `- The enrich call sends \`Authorization: Bearer ${STRIPE}\` and posts to ${WEBHOOK}.`,
    "- Ask Priya Raman on +1 (415) 555-0132 before a change; Acme approves the copy.",
    "- Skip Northwind Traders and Initech, and anyone at umbrella-demo.com.",
    "- Records: https://app.hubspot.com/contacts/1234567/record/0-1/99 and linkedin.com/in/priya-raman-demo.",
    "- Trigger trg_enroll1, signal sig_hiring, field fld_owner, account aa_main, audience field audf_k2J9xQ.",
  ];
  writeFileSync(plan, readFileSync(plan, "utf8").replace("## Blueprint\n", `## Blueprint\n${planted.join("\n")}\n`));
  decideGate(f, ref, { gate: "A", decision: "approved", waiveGold: "Exercise the twin with the available holdout data" });
  await advance(f, ref, { runner });
  decideShown(f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });

  const d = draftBlueprint(f, ref);
  expect(d.leaks).toEqual([]);
  const saved = saveDraft(d);
  const [draft, report] = [readFileSync(saved.draft, "utf8"), readFileSync(saved.report, "utf8")];
  for (const secret of [STRIPE, "hooks.slack.com", "555-0132", "Acme", "umbrella-demo", "app.hubspot.com", "linkedin.com/in", "trg_", "sig_", "fld_", "aa_main", "audf_"]) {
    expect(draft, secret).not.toContain(secret);
    expect(report, secret).not.toContain(secret);
  }
  // Names have nothing to look them up in: the person gets each with the line it is on.
  expect(d.names.map((n) => n.name)).toEqual(["Priya Raman", "Northwind Traders", "Initech"]);
  for (const n of d.names) {
    for (const line of n.lines) expect(draft.split("\n")[line - 1]).toContain(n.name);
    expect(report).toContain(`- ${n.name}: line ${n.lines[0]}\n`);
  }

  writeFileSync(join(factoryBlueprintsDir(f.root), "lookalikes", "blueprint.md"), "# Blueprint: ours (`lookalikes`)\n");
  snapshotBlueprints(f.root, join(f.root, "snap"));
  expect(readdirSync(join(f.root, "snap", "lookalikes"))).toEqual(["blueprint.md"]);

  // A detail the scrub never saw (a person's own section) stops the save, with its line.
  const leaky = { ...d, path: `${d.path}.x`, markdown: `${d.markdown}\nSee trg_other9.\n`, leaks: ["id trg_other9"] };
  expect(() => saveDraft(leaky)).toThrow(`id trg_other9 on line ${d.markdown.split("\n").length + 1}`);
  expect(existsSync(leaky.path)).toBe(false);
}, 60_000);

test("a play called look keeps its prose, paths and graph whole, and its choices go to the person and the next play as examples", async () => {
  t = tempFactory();
  const f = t.f;
  const runner = new ScriptedRunner("lookalikes");
  const ref = createPlay(f, "acme", "lookalikes off last 45 days of closed-won", { id: "look" });
  await advance(f, ref, { runner });
  answerQuestion(f, ref, "Q1", '200–2,000 employees, US or Canada, industry field_service, skip "Northwind Traders"');
  answerQuestion(f, ref, "Q2", "weekly; industry");
  await advance(f, ref, { runner });
  const [plan, graph] = [join(playDir(f, ref), "plan.md"), join(playDir(f, ref), "workflow.mmd")];
  const planted = [
    "- Look up candidates in acme/look on the weekly trigger; read `$.result.industry`.",
    "- Key audience.held.look-no-ae, field [GREENWARE] look: Status.",
    "- Headcount 200–2,000.",
    "- Headcount 200-2000 again.",
    "- Headcount 200 to 2,000 in Canada, label field_service, never Northwind Traders.",
  ];
  writeFileSync(plan, readFileSync(plan, "utf8").replace("## Blueprint\n", `## Blueprint\n${planted.join("\n")}\n`));
  writeFileSync(graph, `${readFileSync(graph, "utf8").trimEnd()}\n  S --> LOOK("Look up by industry, weekly")\n  LOOK --> ACME[acme/look]\n`);
  decideGate(f, ref, { gate: "A", decision: "approved", waiveGold: "Exercise the twin with the available holdout data" });
  await advance(f, ref, { runner });
  decideShown(f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });

  const d = draftBlueprint(f, ref);
  expect(d.leaks).toEqual([]);
  const lines = d.markdown.split("\n");
  const line = (text: string) => lines.findIndex((l) => l.includes(text)) + 1;
  expect(lines).toContain("- Look up candidates in {{client}}/{{play}} on the weekly trigger; read `$.result.industry`.");
  expect(lines).toContain("- Key audience.held.{{play}}-no-ae, field [GREENWARE] {{play}}: Status.");

  const mermaid = /```mermaid\n([\s\S]*?)```/.exec(d.markdown)![1]!;
  expect(mermaid).toContain('LOOK("Look up by industry, weekly")\n  LOOK --> client[{{client}}/{{play}}]\n');
  // Without the text of its nodes and edges, the graph is ids and arrows.
  expect(mermaid.replace(/"[^"]*"|\[[^\]\n]*\]/g, "")).not.toMatch(/\{\{|\}\}/);

  // The ICP answer, by question, with the line of each way of writing the range.
  const values = (q: string) => Object.fromEntries(d.choices.find((c) => c.question === q)!.values.map((v) => [v.value, v.lines]));
  const range = [line("Headcount 200–2,000."), line("Headcount 200-2000 again."), line("Headcount 200 to 2,000 in")];
  expect(range).not.toContain(0);
  expect(values("Q1")["200–2,000"]).toEqual(range);
  expect(values("Q1").Canada).toContain(range[2]!);
  expect(values("Q1").field_service).toEqual([range[2]!]);
  // A place is listed once, by its question; a customer the answer names is still among the names.
  expect(d.names).toEqual([{ name: "Northwind Traders", lines: [range[2]!] }]);
  for (const at of ['LOOK("Look up', "- Look up candidates"]) expect(values("Q2").weekly).toContain(line(at));
  expect(values("Q2").industry).toContain(line("$.result.industry"));

  // Saved: the report lists the same, and the line about examples goes with the blueprint to the next play.
  const saved = saveDraft(d);
  expect(readFileSync(saved.report, "utf8")).toContain(`- Q1: 200–2,000 (lines ${range.join(", ")})`);
  expect(lines.indexOf(EXAMPLES_LINE)).toBeGreaterThan(0);
  expect(lines.indexOf(EXAMPLES_LINE)).toBeLessThan(6);
  const blueprint = join(factoryBlueprintsDir(f.root), "lookalikes", "blueprint.md");
  // As the guide says: the draft's own banner is deleted, the draft renamed.
  writeFileSync(blueprint, readFileSync(saved.draft, "utf8").replace(/^> Draft by .*\n\n/m, ""));
  snapshotBlueprints(f.root, join(f.root, "snap"));
  const snapshot = readFileSync(join(f.root, "snap", "lookalikes", "blueprint.md"), "utf8");
  expect(snapshot).not.toContain("> Draft by");
  expect(snapshot.split("\n")).toContain(EXAMPLES_LINE);
}, 60_000);
