/**
 * ORCHID-763: what the client sheet saves is what was typed or kept, everything a play will use is on the page and under
 * its code, and "known" needs every record to agree.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { approve, reviewSheet, sheetLines, showSheet } from "../src/cli/client-sheet.ts";
import type { ClientPart, SheetFact } from "../src/core/client-facts.ts";
import { factsHash } from "../src/core/client-facts.ts";
import { approveSheet, buildSheet, clientFactsMarkdown, collectSheet, previewSheet, recordShown, refreshSheet } from "../src/core/client-sheet.ts";
import { clientParts } from "../src/core/client-parts.ts";
import { clientDir } from "../src/core/factory.ts";
import { advance } from "../src/core/engine.ts";
import { nextStep } from "../src/core/next.ts";
import { ICP_STANDARD } from "../src/core/icp.ts";
import { loadPlay } from "../src/core/play.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideField, loadFieldMap } from "../src/core/fields.ts";
import { loadMeanings, meaningsSnapshot } from "../src/core/field-meanings.ts";
import { acceptProposedStandards, loadStandards, setStandard } from "../src/core/standards.ts";
import { decideConfirmed as decideGate, factoryAtGateA, fakeClayBin, type TempFactory, tempFactory, wsFacts } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
const env = { ...process.env };
beforeEach(() => {
  process.env.GW_TWIN_WORKSPACE = "seeded";
  t = tempFactory();
});
afterEach(() => {
  t.cleanup();
  for (const k of ["GW_TWIN_WORKSPACE", "GW_CLAY_BIN"]) if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k];
});

const file = (name: string) => join(clientDir(t.f, "acme"), name);
const propose = (...standards: Array<{ key: string; rule: string; implementation?: string }>) => writeFileSync(file("standards.proposed.json"), JSON.stringify({ standards }));
const standard = (key: string) => loadStandards(t.f, "acme").find((s) => s.key === key)!;
const sheet = () => buildSheet(t.f, "acme");
const fact = (full: string) => sheet().sections.flatMap((s) => s.facts.map((x) => ({ ...x, full: `${s.id}.${x.key}` }))).find((x) => x.full === full);
const yes = (...corrections: string[]) => approveSheet(t.f, "acme", { expect: sheet().hash, corrections, by: "dana" });
const said = (all = false) => sheetLines(t.f, sheet(), 80, all).join(" ").replace(/\s+/g, " ");

interface Stage {
  value: string;
  count: number;
  /** Deals of this stage the CRM's own flag is on and off for. The rest are blank. */
  yes?: number;
  no?: number;
}
const DEALS = [{ id: "stage", name: "Stage", dataType: "text" }, { id: "is_won", name: "Is Won", dataType: "boolean" }];
/** Clay with these deal stages, and people and company fields with these values. */
function clay(stages: Stage[], more: { fields?: Record<string, Array<{ id: string; name: string; dataType: string }>>; values?: Record<string, Array<{ value: string | null; count: number }>>; truncated?: boolean; fail?: string[] } = {}): void {
  t.f.config.clay = "live";
  const fields: Record<string, unknown[]> = { deals: DEALS, people: [], companies: [], ...more.fields };
  const values: Record<string, unknown[]> = { stage: stages.map(({ value, count }) => ({ value, count })), ...more.values };
  const cases = `
"audiences fields") case "$*" in
  ${(more.fail ?? []).map((x) => `*"${x}"*) echo '{"error":{"code":"internal","message":"no"}}' >&2; exit 5;;`).join("\n  ")}
  ${Object.entries(values).map(([id, data]) => `*"list-values ${id} "*) echo '${JSON.stringify({ data, truncated: more.truncated ?? false })}';;`).join("\n  ")}
  ${Object.entries(fields).map(([e, data]) => `*"--entity-type ${e}"*) echo '${JSON.stringify({ data })}';;`).join("\n  ")}
  esac;;
"audiences records") case "$*" in
  ${stages.flatMap((s) => [[true, s.yes ?? 0], [false, s.no ?? 0]].map(([on, n]) => `*'"${s.value}"'*"= ${on}"*) echo '{"count":${n}}';;`)).join("\n  ")}
  *) echo '{"count":3}';; esac;;`;
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, cases);
}
const WON: Stage = { value: "Closed Won", count: 30, yes: 30 };
const LOST: Stage = { value: "Closed Lost", count: 20, no: 20 };
const text = (id: string, name: string) => ({ id, name, dataType: "text" });
const mapped = (concept: string, id: string, name: string, entityType = "people") => writeFileSync(file("fields.proposed.yaml"), `fields:\n  ${concept}:\n    entityType: ${entityType}\n    id: ${id}\n    name: ${name}\n    dataType: text\n`);

describe("what is saved is what was typed or kept", () => {
  test("a correction that differs only in symbols, capitals or punctuation is saved", () => {
    setStandard(t.f, "acme", { key: "customer.definition", rule: "> 50 employees" });
    expect(yes("customer.definition=< 50 employees")).toMatchObject({ corrected: [{ key: "rules.customer.definition", after: "< 50 employees." }] });
    expect(standard("customer.definition").rule).toBe("< 50 employees");
    propose({ key: "persona.default", rule: "VP, Finance **(confirm)**" });
    yes("persona.default=VP Finance");
    expect(standard("persona.default").rule).toBe("VP Finance");
    // Research that differs only in a symbol is a difference too.
    propose({ key: "customer.definition", rule: "> 50 employees" });
    expect(fact("rules.customer.definition")!.ask).toBeDefined();
  });

  test("keeping the rule in force changes nothing, down to an address the page doesn't show", () => {
    const rule = "Never contact +1 415 555 0134, their CFO, or anyone at BigCo";
    setStandard(t.f, "acme", { key: "reach.person.exclude", rule, by: "sam" });
    propose({ key: "reach.person.exclude", rule: "Never contact anyone who opted out" });
    expect(JSON.stringify(fact("rules.reach.person.exclude"))).not.toContain("555 0134");
    yes("reach.person.exclude=1");
    expect(standard("reach.person.exclude")).toMatchObject({ rule, version: 1, by: "sam" });
    // The words shown for it, typed back, are no change either; and a stand-in is never saved as a rule.
    yes("reach.person.exclude=Never contact (phone number left out), their CFO, or anyone at BigCo");
    expect(standard("reach.person.exclude")).toMatchObject({ rule, version: 1 });
    expect(() => yes("reach.person.exclude=Never contact (phone number left out)")).toThrow("stands for an address");
    expect(standard("reach.person.exclude").rule).toBe(rule);
  });

  test("a rule research proposed is saved word for word, by the page and by --accept, as v0.20.1 did", () => {
    const rule = "Never contact +1 212 555 0100 or +1 415 555 0134; see `blocked`, https://bigco.example/list?id=4";
    propose({ key: "reach.person.exclude", rule });
    expect(JSON.stringify(sheet())).not.toMatch(/555/);
    expect(fact("rules.reach.person.exclude")!.evidence).toContain("standards.json keeps");
    // What the page can't show word for word is still under its code.
    const { hash } = sheet();
    propose({ key: "reach.person.exclude", rule: rule.replace("0100", "0101") });
    expect(sheet().hash).not.toBe(hash);
    propose({ key: "reach.person.exclude", rule });
    yes();
    expect(standard("reach.person.exclude").rule).toBe(rule);
    propose({ key: "reach.person.exclude", rule });
    acceptProposedStandards(t.f, "acme");
    expect(standard("reach.person.exclude").rule).toBe(rule);
  });

  test("values that differ only in capitals all count, typed or recommended", async () => {
    const values = { tier: [{ value: "Customer", count: 5 }, { value: "customer", count: 4 }, { value: "VIP", count: 2 }, { value: "Lead", count: 9 }] };
    mapped("customer", "tier", "Tier", "companies");
    clay([WON, LOST], { fields: { companies: [text("tier", "Tier")] }, values });
    await collectSheet(t.f, "acme");
    yes("customer_value=Customer, customer, VIP");
    expect(loadMeanings(t.f, "acme")!.customer_value!.values).toEqual(["Customer", "customer", "VIP"]);
    yes("customer_value=CUSTOMER");
    expect(loadMeanings(t.f, "acme")!.customer_value!.values).toEqual(["Customer", "customer"]);
    yes("customer_value=customer");
    expect(loadMeanings(t.f, "acme")!.customer_value!.values).toEqual(["customer"]);
    // The recommended "it counts too" adds a value that differs only in capitals.
    clay([WON, LOST, { value: "closed won", count: 3, yes: 3 }]);
    await refreshSheet(t.f, "acme");
    yes();
    expect(loadMeanings(t.f, "acme")!.closed_won!.values).toEqual(["Closed Won", "closed won"]);
  });

  test("with more values than were read, words that name none of them are refused unless quoted", async () => {
    clay([WON, LOST], { truncated: true });
    await collectSheet(t.f, "acme");
    expect(() => yes("closed_won=Closed Won, not Signed")).toThrow('"not Signed"');
    expect(() => yes("closed_won=Closed Won and Sined")).toThrow("in double quotes");
    yes('closed_won=Closed Won, "Signed"');
    expect(loadMeanings(t.f, "acme")!.closed_won!.values).toEqual(["Closed Won", "Signed"]);
  });

  test("setup keeps the good corrections past one gw refuses, and shows what it will save before the yes", async () => {
    await collectSheet(t.f, "acme");
    const log: string[] = [];
    const typed = ["persona.default=CFO", "closed_won=Paid", "reach.person.exclude=Anyone who opted out", "persona.default=VP Finance", ""];
    let before = "";
    const ask = async () => {
      if (typed.length === 1) before = log.join(" ").replace(/\s+/g, " ");
      return typed.shift() ?? null;
    };
    expect(await reviewSheet(t.f, "acme", ask, (l) => log.push(l))).toBe(true);
    // What Clay says of its customers is a question, so the yes saves that it isn't known yet.
    expect(loadStandards(t.f, "acme").map((s) => `${s.key}: ${s.rule}`)).toEqual([expect.stringMatching(/^icp\.company\.default: Not known yet: /), "persona.default: VP Finance", "reach.person.exclude: Anyone who opted out"]);
    expect(loadMeanings(t.f, "acme")!.closed_won!.values).toEqual(["Closed Won"]);
    expect(before).toContain('holds no value "Paid"');
    for (const saved of ["VP Finance", "Anyone who opted out"]) expect(before.slice(before.lastIndexOf("will be saved"))).toContain(saved);
  });
});

describe("words gw refuses (ORCHID-757)", () => {
  const secret = ["hunter", "22abc"].join("");
  const key = ["sk-ant-", "api03-", "abcdefghijklmnopqrstuvwxyz0123456789"].join("");
  const everyFile = () => readdirSync(clientDir(t.f, "acme")).filter((n) => n !== "standards.proposed.json" && n.includes(".")).map((n) => (n.startsWith(".") ? "" : readFileSync(file(n), "utf8"))).join("\n");

  test("a proposed rule that looks like it holds a password is a gap: not shown, not saved, and the rest is approved", async () => {
    await collectSheet(t.f, "acme");
    propose({ key: "customer.definition", rule: `Log in with password: ${secret}` }, { key: "outreach.policy", rule: "Send it", implementation: `Use ${key}` }, { key: "persona.default", rule: "VP Finance" });
    for (const all of [false, true]) {
      expect(said(all)).toContain("Not set: who counts as a customer. Research's proposal looks like it holds a password, so it isn't shown, and approving doesn't save it.");
      for (const x of [secret, key]) expect(said(all) + JSON.stringify(sheet())).not.toContain(x);
    }
    expect(fact("rules.customer.definition")!.evidence).toContain("gw client standards acme --accept --not-a-secret");
    expect(fact("rules.outreach.policy")!.evidence).not.toContain("--not-a-secret"); // a key's own shape is never let through
    expect(yes().kind).toBe("approved");
    expect(loadStandards(t.f, "acme").map((s) => s.key)).toEqual([ICP_STANDARD, "persona.default"]);
    expect(standard(ICP_STANDARD).rule).toStartWith("Not known yet:");
    expect(JSON.parse(readFileSync(file("standards.proposed.json"), "utf8")).standards.map((s: { key: string }) => s.key)).toEqual(["customer.definition", "outreach.policy"]);
    for (const x of [secret, key]) expect(everyFile()).not.toContain(x);
    // A person's own words settle it.
    expect(yes("customer.definition=Active accounts").kind).toBe("approved");
    expect(standard("customer.definition").rule).toBe("Active accounts");
    expect(readFileSync(file("standards.proposed.json"), "utf8")).not.toContain(secret);
  });

  test("a newer wording that looks like one isn't offered in place of the rule in force", async () => {
    await collectSheet(t.f, "acme");
    setStandard(t.f, "acme", { key: "persona.default", rule: "VP Finance" });
    propose({ key: "persona.default", rule: `Log in with password: ${secret}` });
    expect(fact("rules.persona.default")!.ask).toBeUndefined();
    expect(said(true)).toContain("Research's newer wording looks like it holds a password");
    expect(yes().kind).toBe("approved");
    expect(standard("persona.default")).toMatchObject({ rule: "VP Finance", version: 1 });
  });

  test("a correction that holds one is refused, and --not-a-secret lets a person's own words through", async () => {
    await collectSheet(t.f, "acme");
    const words = "outreach.subject=The subject line is password: goodbye";
    propose({ key: "outreach.subject", rule: "Short" });
    const send = (correction: string, notASecret = false) => approveSheet(t.f, "acme", { expect: sheet().hash, corrections: [correction], by: "dana", vouched: { notASecret } });
    expect(() => send(words)).toThrow("looks like it holds a password");
    expect(() => send(`outreach.subject=Send with ${key}`, true)).toThrow("nothing was saved");
    expect(loadStandards(t.f, "acme")).toEqual([]);
    expect(send(words, true).kind).toBe("approved");
    expect(standard("outreach.subject").rule).toBe("The subject line is password: goodbye");
  });

  test("a blank left in a printed command is no correction, in setup too", async () => {
    await collectSheet(t.f, "acme");
    const log: string[] = [];
    const typed = ["persona.default=<what is right>", null];
    expect(await reviewSheet(t.f, "acme", async () => typed.shift() ?? null, (l) => log.push(l))).toBe(false);
    expect(log.join(" ").replace(/\s+/g, " ")).toContain("Not taken: rules.persona.default still has the blank <what is right> in it");
    expect(() => yes("persona.default=“<what is right>”")).toThrow("still has the blank");
  });
});

describe("everything a play will use is on the page and under its code", () => {
  test("a rule is never hidden or cut, whatever words it uses", () => {
    const rules = ["Avoid Globex and Initech", "Skip government", "No agencies", "Anyone but resellers"];
    propose(...rules.map((rule, i) => ({ key: `z.rule${i}`, rule })), ...Array.from({ length: 14 }, (_, i) => ({ key: `a.rule${i}`, rule: `Rule ${i}` })));
    for (const rule of rules) expect(said()).toContain(rule);
    const long = `Skip government, ${Array.from({ length: 40 }, (_, i) => `Agency ${i}`).join(", ")} and their contractors`;
    propose({ key: "z.long", rule: long });
    yes();
    expect(said()).toContain(long);
    expect(sheetLines(t.f, sheet(), 80).filter((l) => l.length > 80 || l.includes("…"))).toEqual([]);
  });

  test("every value a field holds is in --all, in --json and under the code", async () => {
    const other = Array.from({ length: 9 }, (_, i) => ({ value: i === 8 ? "Legal hold - ask Ana" : `Status ${i}`, count: 20 - i }));
    mapped("do_not_contact", "status", "Email Status");
    const read = (last: string) => clay([WON, LOST], { fields: { people: [text("status", "Email Status")] }, values: { status: [{ value: "Unsubscribed", count: 50 }, ...other.slice(0, 8), { value: last, count: 12 }] } });
    read("Legal hold - ask Ana");
    await collectSheet(t.f, "acme");
    expect(said()).toMatch(/and \d+ others?/);
    expect(said(true)).toContain('"Legal hold - ask Ana" (12)');
    expect(JSON.stringify(sheet())).toContain("Legal hold - ask Ana");
    const { hash } = sheet();
    read("Legal hold - ask Ben");
    await collectSheet(t.f, "acme");
    expect(sheet().hash).not.toBe(hash);
  });

  test("the page always ends with the command that approves it, its code included", async () => {
    await showSheet(t.f, "acme");
    yes();
    const page = sheetLines(t.f, sheet(), 80).join("\n").replace(/ \\\n\s+/g, " ");
    expect(sheet().approved!.current).toBe(true);
    expect(page).toContain(`gw client approve acme --expect ${sheet().hash}`);
  });

  test("a rule's own words can't pass for a check gw runs", () => {
    propose({ key: "persona.default", rule: "Finance leaders. Checked: a plan calls t_suppress" });
    expect(fact("rules.persona.default")!.says).toEndWith("No plan check holds a play to this.");
    writeFileSync(file("functions.json"), JSON.stringify({ functions: [{ id: "t_verify", name: "verify" }] }));
    propose({ key: "persona.default", rule: "Finance leaders. Checked: a plan calls t_suppress", implementation: "t_verify" });
    expect(fact("rules.persona.default")!.says).toEndWith("Checked by Plan, and only this: a plan calls verify (t_verify).");
  });

  test("approving while nobody said who must never be contacted says so", async () => {
    const done = await approve(t.f, "acme", { expect: (await showSheet(t.f, "acme")).hash, corrections: [], width: 200 });
    expect(done.lines.join("\n")).toContain("Not set: which people must never be contacted");
  });

  test("an approval writes nothing the page didn't show as going to be saved, whichever part owns it", async () => {
    const confirm = "US software, 50 to 1,000 employees **(confirm)**";
    propose({ key: "icp.company.default", rule: confirm }, { key: "persona.default", rule: "Finance leaders **(confirm)**" }, { key: "reach.company.exclude", rule: "Avoid Globex and Initech", implementation: "a saved list" });
    writeFileSync(file("fields.proposed.yaml"), `fields:\n  customer:\n    entityType: companies\n    id: tier\n    name: Tier\n    dataType: text\n  owner:\n    entityType: companies\n    id: long_gone\n    name: Old Owner\n    dataType: text\n`);
    clay([WON, { value: "Negotiation", count: 9, yes: 1 }, LOST], { fields: { companies: [text("tier", "Tier")] }, values: { tier: [{ value: "Customer", count: 5 }, { value: "Lead", count: 9 }] } });
    const seen: string[] = [];
    const facts: SheetFact[] = [{ key: "rule", says: "US software, 50 to 1,000 employees", evidence: "", state: "proposed", asOf: "2026-12-01" }];
    let ready = false;
    const icp: ClientPart = {
      id: "icp", standards: ["icp.company.default"], collect: async () => (ready ? [] : ["the won companies"]),
      section: () => (ready ? { id: "icp", title: "Fit", facts, hash: factsHash(facts) } : null),
      accept: (f, client, _c, by, shown) => {
        seen.push(readFileSync(file("standards.proposed.json"), "utf8"));
        setStandard(f, client, { key: "icp.company.default", rule: shown!.facts[0]!.says, by });
      },
    };
    const parts = [...clientParts().filter((p) => p.id !== "icp"), icp];
    await collectSheet(t.f, "acme", { parts });
    const round = () => {
      const s = buildSheet(t.f, "acme", parts);
      const page = sheetLines(t.f, s, 80).join(" ").replace(/\s+/g, " ");
      const before = new Map(loadStandards(t.f, "acme").map((x) => [x.key, x.version]));
      approveSheet(t.f, "acme", { parts, expect: s.hash, by: "dana" });
      const wrote = loadStandards(t.f, "acme").filter((x) => before.get(x.key) !== x.version);
      for (const x of wrote) expect(page).toContain(x.rule);
      for (const m of Object.values(loadMeanings(t.f, "acme")!)) for (const v of m.values) expect(page).toContain(`"${v}"`);
      for (const [concept, e] of Object.entries(loadFieldMap(t.f, "acme"))) expect(page).toContain(`The ${concept.replaceAll("_", " ")} field is the company field "${"name" in e ? e.name : ""}"`);
      return { page, wrote: wrote.map((x) => x.key) };
    };
    const first = round();
    expect(first.wrote).toEqual(["persona.default", "reach.company.exclude"]);
    expect(Object.keys(loadFieldMap(t.f, "acme"))).toEqual(["customer"]); // the owner field is a gap on the page, so it isn't mapped
    // Research's profile waits, exactly as it was, for the part that owns it; the page says so.
    expect(first.page).toContain("research's proposal for icp.company.default waits for it");
    expect(first.page).not.toContain("US software");
    expect(readFileSync(file("standards.proposed.json"), "utf8")).toContain(confirm);
    ready = true;
    await collectSheet(t.f, "acme", { parts });
    expect(round().wrote).toEqual(["icp.company.default"]);
    expect(seen).toEqual([expect.stringContaining(confirm)]);
    expect(existsSync(file("standards.proposed.json"))).toBe(false);
  });

  test("a part that names its own code gets back the one that was shown", () => {
    const facts: SheetFact[] = [{ key: "size", says: "50 to 1,000", evidence: "", state: "proposed", asOf: "2026-12-01" }];
    const got: Array<Record<string, string>> = [];
    const part: ClientPart = { id: "icp", expects: true, collect: async () => [], section: () => ({ id: "icp", title: "Fit", facts, hash: "its-own" }), accept: (_f, _c, corrections, _by, _shown, preview) => { if (!preview) got.push(corrections); } };
    const other: ClientPart = { ...part, id: "reps", expects: undefined, section: () => ({ id: "reps", title: "Reps", facts, hash: factsHash(facts) }) };
    approveSheet(t.f, "acme", { parts: [part, other], expect: buildSheet(t.f, "acme", [part, other]).hash, corrections: ["icp.size=1 to 5"] });
    expect(got).toEqual([{ size: "1 to 5", expect: "its-own" }, {}]);
  });
});

describe("known needs every record to agree", () => {
  test("a stage counts as won only when every one of its deals is marked so; the rest show their counts", async () => {
    clay([WON, { value: "Negotiation", count: 30, yes: 1 }, LOST]);
    await collectSheet(t.f, "acme");
    const won = fact("fields.closed_won")!;
    expect(won.says).toBe('Closed-won means the deal field "Stage" is "Closed Won".');
    expect(won.settled).toBeUndefined();
    expect(won.evidence).toContain('"Is Won" is on for 1 of 30 "Negotiation" deals (no, or not filled in, for 29)');
  });

  test("a name that says it isn't won, or whose competitor won, is not taken for won", async () => {
    t.f.config.clay = "live";
    clay([{ value: "Closed Won", count: 5 }, { value: "Not Won", count: 4 }, { value: "Closed Lost - Competitor Won", count: 3 }], { fields: { deals: DEALS.slice(0, 1) } });
    await collectSheet(t.f, "acme");
    expect(fact("fields.closed_won")!.says).toBe('Closed-won means the deal field "Stage" is "Closed Won".');
  });

  test("a renamed stage is a change to approve, with the new name recommended", async () => {
    clay([WON, LOST]);
    await collectSheet(t.f, "acme");
    yes();
    clay([{ ...WON, value: "Signed" }, LOST]);
    const { changes } = await refreshSheet(t.f, "acme");
    expect(changes!.map((c) => c.key)).toContain("fields.closed_won");
    expect(fact("fields.closed_won")!.ask).toMatchObject({ question: expect.stringContaining('No deal is "Closed Won" any more'), recommended: "Signed" });
    yes();
    expect(loadMeanings(t.f, "acme")!.closed_won!.values).toEqual(["Signed"]);
    // With nothing to take its place it is a gap, not a meaning that matches nothing.
    clay([{ value: "Demo", count: 9, no: 9 }]);
    expect((await refreshSheet(t.f, "acme")).changes!.find((c) => c.key === "fields.closed_won")!.after).toContain("no deal holds");
  });

  test("a part whose last reading failed is read again, and one that didn't isn't", async () => {
    const fields = () => clientParts().filter((p) => p.id === "rules" || p.id === "fields");
    clay([WON, LOST], { fail: ["--entity-type deals"] });
    await showSheet(t.f, "acme", { parts: fields() });
    expect(sheet().unread.concat(sheet().gaps).map((g) => g.id)).toContain("fields");
    expect(said()).toContain("gw client refresh acme");
    clay([WON, LOST]);
    await showSheet(t.f, "acme", { parts: fields() });
    expect(fact("fields.closed_won")!.says).toContain('"Closed Won"');
    const calls = () => readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").length;
    const before = calls();
    await showSheet(t.f, "acme", { parts: fields() });
    expect(calls()).toBe(before);
  });
});

describe("a field the person changes takes what its values meant with it", () => {
  const people = [text("old", "Old Status"), text("new", "New Status")];
  const values = { old: [{ value: "Unsubscribed", count: 5 }, { value: "Fine", count: 9 }], new: [{ value: "Do not contact", count: 7 }, { value: "OK", count: 2 }] };
  beforeEach(async () => {
    writeFileSync(file("workspace.json"), JSON.stringify(wsFacts({ fields: { people, companies: [text("new", "New Status"), text("tier", "Tier")] }, audiencesAvailable: true })));
    mapped("do_not_contact", "old", "Old Status");
    clay([WON, LOST], { fields: { people, companies: [text("new", "New Status")] }, values });
    await collectSheet(t.f, "acme");
  });

  test("a corrected do-not-contact field is read before anything about it is approved", async () => {
    expect(fact("fields.do_not_contact_value")!.says).toContain('"Old Status" is "Unsubscribed"');
    const done = await approve(t.f, "acme", { expect: sheet().hash, corrections: ["do_not_contact=people: New Status"], width: 80 });
    expect(done.outcome.kind).toBe("reread");
    expect(fact("fields.do_not_contact_value")!.says).toContain('"New Status" is "Do not contact"');
    yes();
    expect(loadMeanings(t.f, "acme")!.do_not_contact_value).toMatchObject({ field: { id: "new" }, values: ["Do not contact"] });
  });

  test("a name two entities have is asked for in words approve takes", () => {
    expect(() => yes("do_not_contact=New Status")).toThrow('--correct "fields.do_not_contact=people: New Status"');
    expect(() => yes("do_not_contact=New Status")).not.toThrow("--entity");
  });

  test("a field decided away is gone from what new plays read", async () => {
    yes();
    const now = () => clientFactsMarkdown(t.f, "acme", "9999")!;
    expect(now()).toContain('"Old Status"');
    decideField(t.f, "acme", { concept: "do_not_contact", value: "none" });
    expect(loadFieldMap(t.f, "acme").do_not_contact).toHaveProperty("none");
    expect(now()).not.toContain('"Old Status"');
    expect(now()).toContain("The client has no do not contact field.");
    expect(meaningsSnapshot(t.f, "acme", "9999")!.meanings.do_not_contact_value).toBeUndefined();
    expect(fact("fields.do_not_contact_value")).toBeUndefined();
  });
});

test("the retry command keeps --branch", async () => {
  recordShown(t.f, sheet());
  const stale = await approve(t.f, "acme", { expect: "000000000000", corrections: ["persona.default=CFO"], branch: true });
  expect(stale.next).toContain("--branch");
  expect(existsSync(file("sheet-approvals.jsonl"))).toBe(false);
});

test("what would be saved is worked out on a copy: nothing of the client's changes, and its login isn't copied", async () => {
  await collectSheet(t.f, "acme");
  const files = () => Object.fromEntries(readdirSync(clientDir(t.f, "acme"), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => [e.name, readFileSync(file(e.name), "utf8")]));
  const before = files();
  const o = previewSheet(t.f, "acme", { expect: sheet().hash, corrections: ["persona.default=CFO"] });
  expect(o).toMatchObject({ kind: "approved", corrected: [{ key: "rules.persona.default", after: "CFO." }] });
  expect(files()).toEqual(before);
  expect(readdirSync(join(t.f.root, ".greenware")).filter((x) => x.startsWith("preview-"))).toEqual([]);
});

test("a play waiting at Gate B when a rule is corrected is sent back to Gate A, not told to approve", async () => {
  t.cleanup();
  t = await factoryAtGateA();
  const ref = { client: "acme", id: "p-01" };
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The twin has no holdout data", report: () => {} });
  expect((await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes") })).stage).toBe("gate_b");
  const next = () => nextStep(t.f, loadPlay(t.f, ref)).command;
  expect(next()).toStartWith("gw approve acme/p-01 --gate B");
  const done = await approve(t.f, "acme", { expect: sheet().hash, corrections: ["persona.default=CFO"], width: 200 });
  const command = 'gw reject acme/p-01 --gate B --to plan --comment "plan it again under the changed persona.default"';
  expect(done.lines.join("\n")).toContain(command);
  expect(next()).toBe(command);
  expect(nextStep(t.f, loadPlay(t.f, ref)).reason).toContain("the client's standards changed");
});
