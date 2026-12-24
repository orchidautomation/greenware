import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { factoryBlueprintsDir, PACKAGE_BLUEPRINTS_DIR, resolveBlueprints, snapshotBlueprints } from "../src/core/blueprints.ts";
import { advance } from "../src/core/engine.ts";
import { addClient, loadClient, saveClient } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { describeLeak, draftBlueprint, draftLeaks, draftRules, leakLines, leftoverNames, saveDraft, Scrubber, type ScrubTerms, scrubTerms, shortBrands } from "../src/core/promote.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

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
    const start = performance.now();
    for (const x of ["a.", "a_", "a-", "ab12", "1 "]) draftLeaks(x.repeat(4_000), TERMS);
    expect(performance.now() - start).toBeLessThan(10_000);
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
    const terms = { ...TERMS, answers: [{ question: "Q1", values: [`Post to ${WEBHOOK} once Jo signs`] }, { question: "Q2", values: ["email"] }] };
    expect(scrub(`Rule: Post to ${WEBHOOK} once Jo signs. By email to jo@globex-demo.com`, terms)).toBe("Rule: {{Q1}}. By {{Q2}} to {{email}}");
    expect(draftLeaks("By {{Q2}} to {{email}}", terms)).toEqual([]);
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
  decideGate(f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });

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
