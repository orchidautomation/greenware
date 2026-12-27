/** ORCHID-763: one page a person reads, corrects and approves once, bound to what was shown. */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { approve, approveCommand, reviewSheet, sheetLines } from "../src/cli/client-sheet.ts";
import { type ClientPart, factsHash, type SheetFact, type SheetSection } from "../src/core/client-facts.ts";
import { approveSheet, buildSheet, clientFactsMarkdown, collectSheet, CorrectionError, offerSheetOnce, parseCorrections, recordShown, refreshSheet } from "../src/core/client-sheet.ts";
import { clientDir } from "../src/core/factory.ts";
import { clientReadiness } from "../src/core/readiness.ts";
import { rulesPart } from "../src/core/client-rules.ts";
import { loadStandards, setStandard } from "../src/core/standards.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
beforeEach(() => { t = tempFactory(); });
afterEach(() => {
  t.cleanup();
  delete process.env.GW_STAGE;
});

const fact = (key: string, says: string, over: Partial<SheetFact> = {}): SheetFact => ({ key, says, evidence: "12 of 40", state: "proposed", asOf: "2026-12-01T00:00:00Z", ...over });

/** A part like the ones other modules add: its facts in one file of the client's folder. */
type FakePart = ClientPart & { facts: SheetFact[] | null; accepted: Array<Record<string, string>> };
function part(id: SheetSection["id"], title: string, facts: SheetFact[] | null, over: Partial<ClientPart> = {}): FakePart {
  const self: FakePart = {
    id,
    facts,
    accepted: [],
    collect: async () => [],
    section: () => (self.facts ? { id, title, facts: self.facts, hash: factsHash(self.facts) } : null),
    accept: (f, client, corrections, by, _shown, preview) => {
      if (preview) return; // a copy a person is shown first: nothing of the client's is saved
      self.accepted.push(corrections);
      self.facts = self.facts!.map(({ ask, ...x }) => ({ ...x, says: corrections[x.key] ?? ask?.recommended ?? x.says, state: x.state === "gap" && !corrections[x.key] ? ("gap" as const) : ("confirmed" as const) }));
      writeFileSync(join(clientDir(f, client), `${id}.json`), JSON.stringify({ by, facts: self.facts }));
    },
    ...over,
  };
  return self;
}
const icp = () => part("icp", "Who the client sells to", [fact("size", "50 to 1,000 employees"), fact("country", "United States and Canada")]);
const reps = () => part("reps", "Its reps", [fact("ada", "Ada Park owns 12 open deals")]);
const files = () => Object.fromEntries(readdirSync(clientDir(t.f, "acme"), { withFileTypes: true }).filter((e) => e.isFile()).map((e) => [e.name, readFileSync(join(clientDir(t.f, "acme"), e.name), "utf8")]));

describe("approving", () => {
  test("one yes records every part, with the corrections and the words as typed", () => {
    const parts = [icp(), reps()];
    const o = approveSheet(t.f, "acme", { parts, expect: buildSheet(t.f, "acme", parts).hash, corrections: ["icp.size=200 to 2,000 employees = our sweet spot", "ADA: Ada Park left in May"], by: "dana" });
    expect(o).toMatchObject({ kind: "approved", corrected: [{ key: "icp.size", before: "50 to 1,000 employees", after: "200 to 2,000 employees = our sweet spot" }, { key: "reps.ada", after: "Ada Park left in May" }] });
    expect(parts.map((p) => p.accepted)).toEqual([[{ size: "200 to 2,000 employees = our sweet spot" }], [{ ada: "Ada Park left in May" }]]);
    const log = JSON.parse(files()["sheet-approvals.jsonl"]!);
    expect(log).toMatchObject({ by: "dana", corrections: { "icp.size": "200 to 2,000 employees = our sweet spot", "reps.ada": "Ada Park left in May" } });
    expect(buildSheet(t.f, "acme", parts).approved).toMatchObject({ by: "dana", current: true });
    const read = clientFactsMarkdown(t.f, "acme", "9999")!;
    expect(read).toContain("`icp.size`: 200 to 2,000 employees = our sweet spot");
    expect(clientFactsMarkdown(t.f, "acme", "2000")).toBeNull();
  });

  test("when a fact changed since the page was shown, the change is named and nothing is saved", () => {
    const parts = [icp(), reps()];
    const shown = buildSheet(t.f, "acme", parts);
    recordShown(t.f, shown);
    parts[0]!.facts = [fact("size", "50 to 5,000 employees"), fact("country", "United States and Canada", { evidence: "13 of 41" })];
    const before = files();
    const o = approveSheet(t.f, "acme", { parts, expect: shown.hash, corrections: ["reps.ada=gone"] });
    expect(o).toMatchObject({ kind: "changed", changes: [{ key: "icp.size", before: "50 to 1,000 employees", after: "50 to 5,000 employees" }, { key: "icp.country", before: "12 of 40", after: "13 of 41" }] });
    expect(files()).toEqual(before);
    expect(parts.flatMap((p) => p.accepted)).toEqual([]);
    // A code nobody was shown here approves nothing either.
    expect(approveSheet(t.f, "acme", { parts, expect: "000000000000" })).toMatchObject({ kind: "changed", changes: null });
  });

  test("a yes covers the counts that were shown: one that moved refuses it, though an approved sheet isn't asked about again", () => {
    const parts = [icp()];
    const shown = buildSheet(t.f, "acme", parts);
    recordShown(t.f, shown);
    parts[0]!.facts = parts[0]!.facts!.map((x) => ({ ...x, asOf: "2027-01-01T00:00:00Z" }));
    expect(buildSheet(t.f, "acme", parts).hash).toBe(shown.hash); // read again, and nothing differs
    parts[0]!.facts![0]!.evidence = "30 of 90";
    expect(approveSheet(t.f, "acme", { parts, expect: shown.hash })).toMatchObject({ kind: "changed", changes: [{ key: "icp.size", before: "12 of 40", after: "30 of 90" }] });
    approveSheet(t.f, "acme", { parts, expect: buildSheet(t.f, "acme", parts).hash });
    parts[0]!.facts![0]!.evidence = "31 of 92";
    expect(buildSheet(t.f, "acme", parts).approved!.current).toBe(true);
  });

  test("the code covers what a part's own hash leaves out, and a question's options", () => {
    const ask = { question: "Which?", options: ["A", "B"], recommended: "A" };
    const one = part("icp", "Who the client sells to", [fact("size", "50 to 1,000", { ask })]);
    const real = one.section;
    one.section = (f, id) => ({ ...real(f, id)!, hash: "always the same" });
    const shown = buildSheet(t.f, "acme", [one]);
    recordShown(t.f, shown);
    one.facts![0]!.ask = { ...ask, options: ["A", "C"] };
    expect(approveSheet(t.f, "acme", { parts: [one], expect: shown.hash })).toMatchObject({ kind: "changed", changes: [{ key: "icp.size", after: "Which? 1. A (recommended) 2. C" }] });
  });

  test("a yes somebody else gave first is named, and the second one saves nothing", async () => {
    const parts = [icp()];
    const shown = buildSheet(t.f, "acme", parts);
    recordShown(t.f, shown);
    approveSheet(t.f, "acme", { parts, expect: shown.hash, by: "dana" });
    const again = await approve(t.f, "acme", { parts, expect: shown.hash, corrections: ["size=1 to 10"] });
    expect(again.lines[0]).toContain("Nothing was approved again: dana approved acme's sheet on");
    expect(parts[0]!.accepted).toHaveLength(1);
  });

  test("a rule edited by hand after the page was shown is refused, down to how it is applied", () => {
    const p = join(clientDir(t.f, "acme"), "standards.proposed.json");
    const write = (implementation: string) => writeFileSync(p, JSON.stringify({ standards: [{ key: "persona.default", rule: "Finance leaders", implementation }] }));
    write("title search");
    const shown = buildSheet(t.f, "acme", [rulesPart]);
    recordShown(t.f, shown);
    write("title search, any seniority");
    expect(approveSheet(t.f, "acme", { parts: [rulesPart], expect: shown.hash })).toMatchObject({ kind: "changed", changes: [{ key: "rules.persona.default" }] });
    expect(loadStandards(t.f, "acme")).toEqual([]);
  });

  test("a rule is on the page whole, even if its part calls it a detail, and so is an approved line of any part", () => {
    const never = "Never contact Globex, Initech, Umbrella or Hooli, their subsidiaries, their resellers, or anyone who has worked there this year";
    const rest = Array.from({ length: 12 }, (_, i) => fact(`r${i}`, `Rule ${i}`));
    const parts = [part("icp", "Who the client sells to", [...rest, fact("also", never, { state: "confirmed" })]), part("rules", "The rules", [...rest, fact("reach.company.exclude", never, { state: "confirmed", detail: true })])];
    const text = sheetLines(t.f, buildSheet(t.f, "acme", parts), 80).join(" ").replace(/\s+/g, " ");
    expect(text.split(never).length - 1).toBe(2);
    approveSheet(t.f, "acme", { parts, expect: buildSheet(t.f, "acme", parts).hash });
    expect(files()["sheet-approvals.jsonl"]).toContain(never);
    expect(clientFactsMarkdown(t.f, "acme", "9999")).toContain(never);
  });

  test("a part that refuses its correction undoes the parts before it", () => {
    const parts = [icp(), part("reps", "Its reps", [fact("ada", "Ada Park")], { accept: (f, client) => { writeFileSync(join(clientDir(f, client), "reps.json"), "half"); throw new Error("no such rep"); } })];
    const before = files();
    expect(() => approveSheet(t.f, "acme", { parts, expect: buildSheet(t.f, "acme", parts).hash })).toThrow("no such rep");
    expect(files()).toEqual(before);
  });

  test("a part that can't be read is a gap that doesn't hold up the rest", async () => {
    const broken = part("audiences", "What its audiences mean", null, { collect: async () => { throw new Error("Clay timed out"); } });
    const unreadable = part("reps", "Its reps", null, { section: () => { throw new Error("reps.json line 3 isn't JSON"); } });
    const parts = [icp(), broken, unreadable];
    await collectSheet(t.f, "acme", { parts });
    const sheet = buildSheet(t.f, "acme", parts);
    expect(sheet.gaps).toEqual([{ id: "audiences", title: "What its audiences mean", why: "couldn't read it: Clay timed out" }, { id: "reps", title: "Its reps", why: "reps.json line 3 isn't JSON" }]);
    expect(sheetLines(t.f, sheet, 80).join("\n")).toContain("Not known\n  What its audiences mean: couldn't read it: Clay timed out");
    expect(approveSheet(t.f, "acme", { parts, expect: sheet.hash })).toMatchObject({ kind: "approved" });
    expect(broken.accepted).toEqual([]);
  });

  test("a correction every count depends on is saved alone, read again and shown; the other words wait in the next command", async () => {
    const profile = part("icp", "Who the client sells to", [fact("size", "50 to 1,000 employees"), fact("deal_type", "New business is unknown", { state: "gap" })], { rereads: ["deal_type"] });
    let reads = 0;
    profile.collect = async () => { reads++; profile.facts = [fact("size", "20 to 500 employees"), profile.facts![1]!]; return []; };
    const team = reps();
    let after = 0;
    team.collect = async () => { after++; return []; };
    let before = 0;
    const parts = [part("fields", "Fields", [fact("tier", "Tier")], { collect: async () => { before++; return []; } }), profile, team];
    const done = await approve(t.f, "acme", { parts, expect: buildSheet(t.f, "acme", parts).hash, corrections: ["reps.ada=Ada left", "deal_type=New Logo"] });
    expect(profile.accepted).toEqual([{ deal_type: "New Logo" }]);
    expect([before, reads, after]).toEqual([0, 1, 1]); // the parts after it may build on what changed
    expect(done.lines.join("\n")).toContain("20 to 500 employees");
    expect(done.next).toBe(`gw client approve acme --expect ${buildSheet(t.f, "acme", parts).hash} --correct "reps.ada=Ada left"`);
    expect(files()["sheet-approvals.jsonl"]).toBeUndefined();
  });

  test("a standard another part owns is on the page once, and that part has the last word on it", () => {
    writeFileSync(join(clientDir(t.f, "acme"), "standards.proposed.json"), JSON.stringify({ standards: [{ key: "icp.company.default", rule: "research's words" }, { key: "persona.default", rule: "Finance leaders" }] }));
    const profile = part("icp", "Who the client sells to", [fact("rule", "50 to 1,000 employees")], { standards: ["icp.company.default"] });
    profile.accept = (f, client, _, by) => void setStandard(f, client, { key: "icp.company.default", rule: "50 to 1,000 employees", by });
    const parts = [rulesPart, profile];
    const sheet = buildSheet(t.f, "acme", parts);
    expect(sheet.sections.find((s) => s.id === "rules")!.facts.map((x) => x.key)).not.toContain("icp.company.default");
    approveSheet(t.f, "acme", { parts, expect: sheet.hash });
    expect(loadStandards(t.f, "acme").find((s) => s.key === "icp.company.default")!.rule).toBe("50 to 1,000 employees");
    expect(buildSheet(t.f, "acme", parts).approved!.current).toBe(true);
  });

  test("a guess keeps its evidence, plain evidence is left out, every line is whole, and --all shows everything", () => {
    const long = "Companies in the United States and Canada with 50 to 1,000 employees that run their own field service team";
    const parts = [part("icp", "Who the client sells to", [fact("rule", long, { settled: true }), fact("size", "50 to 1,000 employees"), fact("country", long, { state: "confirmed" })])];
    const sheet = buildSheet(t.f, "acme", parts);
    const page = sheetLines(t.f, sheet, 80);
    expect(page[0]).toContain("2 known, 1 guess, 0 gaps");
    const at = page.indexOf("Who the client sells to");
    const whole = [expect.stringMatching(/^ {2}known {2}Companies in /), expect.stringMatching(/^ {9}.*field service team$/)];
    expect(page.slice(at + 1, at + 7)).toEqual(["  guess  50 to 1,000 employees", "         icp.size; 12 of 40", ...whole, ...whole]);
    expect(page.filter((l) => l.length > 80)).toEqual([]);
    expect(page.join("\n")).toContain("gw client sheet acme --all");
    expect(sheetLines(t.f, sheet, 80, true).join(" ").replace(/\s+/g, " ")).toContain(`${long} icp.rule; 12 of 40`);
  });

  test("a question shows its options and no more; the known lines behind it are counted and in --all, but never a guess or a gap", () => {
    const ask = { question: "Acme wins most outside its stated profile. Is that on purpose?", options: ["Focus: 60% of wins", "Widen: 90% of wins", "Keep: 40% of wins"], recommended: "Widen: 90% of wins" };
    const detail = { detail: true };
    const parts = [part("icp", "Who the client sells to", [fact("rule", "The profile", { ask, evidence: "Counted: 91 won and 340 lost companies." }), fact("size", "Size: 50 to 1,000", { ...detail, settled: true }), fact("country", "Country: US", { ...detail, settled: true }), fact("industry", "Industry: any", detail), fact("deal_type", "Renewals may be in these counts", { ...detail, state: "gap" })])];
    const sheet = buildSheet(t.f, "acme", parts);
    const page = sheetLines(t.f, sheet, 80).join("\n");
    for (const shown of [ask.question, "2. Widen: 90% of wins (recommended)", "3. Keep", "Renewals may be in these counts", "Industry: any", "icp.industry; 12 of 40", "and 2 more lines, all known, which approving covers too:", '--correct "icp.rule=<number>"']) expect(page).toContain(shown);
    for (const behind of ["Size: 50", "Country: US", "91 won"]) expect(page).not.toContain(behind);
    const all = sheetLines(t.f, sheet, 80, true).join("\n");
    for (const shown of ["Size: 50", "Country: US", "91 won"]) expect(all).toContain(shown);
    // Nothing but a part's own details is ever left out, however long the section.
    const long = part("reps", "Its reps", [...Array.from({ length: 12 }, (_, i) => fact(`r${i}`, `Rep ${i}`)), fact("left", "Nobody knows who left", { state: "gap" })]);
    const cut = sheetLines(t.f, buildSheet(t.f, "acme", [long]), 80).join("\n");
    expect(cut).toContain("Nobody knows who left");
    for (let i = 0; i < 12; i++) expect(cut).toContain(`Rep ${i}`);
    expect(cut).not.toContain("more lines");
    // What is behind the line is still part of what a yes covers.
    parts[0]!.facts![1]!.says = "Size: 50 to 5,000";
    expect(buildSheet(t.f, "acme", parts).hash).not.toBe(sheet.hash);
  });

  test("is a person's: refused inside a stage", () => {
    process.env.GW_STAGE = "plan";
    expect(() => approveSheet(t.f, "acme", { parts: [icp()], expect: "x" })).toThrow("needs a person at the terminal");
  });

  test("somebody's contact details and passwords are refused before anything is written", () => {
    const parts = [icp()];
    const { hash } = buildSheet(t.f, "acme", parts);
    const before = files();
    expect(() => approveSheet(t.f, "acme", { parts, expect: hash, corrections: ["size=ask pat@buyer.example"] })).toThrow("gw client suppression acme");
    expect(() => approveSheet(t.f, "acme", { parts, expect: hash, corrections: ["size=AKIAABCDEFGHIJKLMNOP"] })).toThrow("nothing was saved");
    expect(files()).toEqual(before);
  });
});

test("a correction that names no line, an unclear one, two for one line or none at all is refused in words", () => {
  const parts = [icp(), part("reps", "Its reps", [fact("size", "4 reps")])];
  const sheet = buildSheet(t.f, "acme", parts);
  const said = (...c: string[]) => { try { parseCorrections(sheet, c); return ""; } catch (e) { return e instanceof CorrectionError ? e.message : "?"; } };
  expect(said("icp.sise=x")).toContain("did you mean icp.size?");
  expect(said("size=x")).toBe('"size" is on the sheet twice; say which: icp.size or reps.size');
  expect(said("country=x", "icp.country=y")).toContain("corrected twice");
  expect(said("country=")).toContain("say what is right");
  expect(said("only the US please")).toContain("a correction names a line of the sheet");
});

describe("the page", () => {
  const audiences = () => part("audiences", "What its audiences mean", Array.from({ length: 69 }, (_, i) => fact(`a${i}`, `Audience ${i} holds what its name says`, i === 60 ? { ask: { question: '"All customers" leaves out 25 customers. Use it?', options: ["No, build the cut from won deals", "Yes, as it is"], recommended: "No, build the cut from won deals" } } : i === 66 ? { says: "Audience 66 is a guess" } : { state: "confirmed", detail: true })));

  test("questions come first, guesses are marked, and a client with 69 audiences still fits a page", () => {
    const parts = [icp(), audiences(), reps()];
    const lines = sheetLines(t.f, buildSheet(t.f, "acme", parts), 80);
    expect(lines[0]).toBe("Acme: 1 question for you, 67 known, 4 guesses, 0 gaps (read 2026-12-01)");
    const at = (s: string) => lines.findIndex((l) => l.includes(s));
    expect(at("? \"All customers\" leaves out 25 customers")).toBeGreaterThan(0);
    expect(at("? \"All customers\"")).toBeLessThan(at("Who the client sells to"));
    expect(at("1. No, build the cut from won deals (recommended)")).toBeGreaterThan(0);
    // The guess in the long section is shown; what was left out is counted, with how to see it.
    expect(at("  guess  Audience 66 is a guess")).toBeGreaterThan(0);
    expect(at("and 67 more lines")).toBeGreaterThan(0);
    expect(lines.length).toBeLessThan(60);
    expect(lines.filter((l) => l.length > 80)).toEqual([]);
    expect(lines.at(-1)).toBe(`next: gw client approve acme --expect ${buildSheet(t.f, "acme", parts).hash}`);
    expect(sheetLines(t.f, buildSheet(t.f, "acme", parts), 80, true).filter((l) => /^ {2}(known|guess) {2}Audience/.test(l))).toHaveLength(68);
  });

  test("approving takes the recommended answer, or the number a person gives", () => {
    const parts = [audiences()];
    approveSheet(t.f, "acme", { parts, expect: buildSheet(t.f, "acme", parts).hash, corrections: ["audiences.a60=2"] });
    expect(parts[0]!.accepted).toEqual([{ a60: "Yes, as it is" }]);
  });
});

test("reading again: no change asks nothing, a change shows only itself, and a part that fails then changes nothing", async () => {
  const parts = [icp(), reps()];
  expect((await refreshSheet(t.f, "acme", parts)).changes).toBeNull();
  approveSheet(t.f, "acme", { parts, expect: buildSheet(t.f, "acme", parts).hash });
  expect((await refreshSheet(t.f, "acme", parts)).changes).toEqual([]);
  parts[1]!.facts = [...parts[1]!.facts!, fact("ravi", "Ravi Moss is new")];
  expect((await refreshSheet(t.f, "acme", parts)).changes).toEqual([{ key: "reps.ravi", before: null, after: "Ravi Moss is new" }]);
  parts[1]!.facts = null;
  expect((await refreshSheet(t.f, "acme", parts)).changes).toEqual([]);
});

test("a client set up before the sheet is offered it once, and stays ready without it", () => {
  expect(offerSheetOnce(t.f, "acme")).toBe(false); // nothing onboarded yet: there is no sheet to offer
  setStandard(t.f, "acme", { key: "customer.definition", rule: "Active" });
  expect(offerSheetOnce(t.f, "acme")).toBe(true);
  expect(offerSheetOnce(t.f, "acme")).toBe(false);
  expect(clientReadiness(t.f, "acme").items.find((i) => i.key === "sheet")).toMatchObject({ required: false, state: "missing" });
});

describe("setup's review step", () => {
  const typed = (...lines: Array<string | null>) => async () => lines.shift() ?? null;
  beforeEach(() => writeFileSync(join(clientDir(t.f, "acme"), "standards.proposed.json"), JSON.stringify({ standards: [{ key: "persona.default", rule: "Finance leaders" }] })));

  test("takes corrections one at a time, keeps the good ones past a bad one, and approves on Enter", async () => {
    const log: string[] = [];
    expect(await reviewSheet(t.f, "acme", typed("persona.default=CFO", "nonsense", "customer.definition=Active subscription", ""), (l) => log.push(l))).toBe(true);
    const all = JSON.parse(files()["standards.json"]!).standards.map((s: { key: string; rule: string }) => `${s.key}: ${s.rule}`);
    // What Clay says of its customers is a question, so the yes saves that it isn't known yet.
    expect(all).toEqual(["customer.definition: Active subscription", expect.stringMatching(/^icp\.company\.default: Not known yet: /), "persona.default: CFO"]);
    expect(log.join("\n")).toContain("Not taken: Owner 005SIM000000001AAA: the work email is");
  });

  test("stopping saves nothing and gives the typed words back in the command", async () => {
    const log: string[] = [];
    expect(await reviewSheet(t.f, "acme", typed("persona.default=CFO", "n"), (l) => log.push(l))).toBe(false);
    expect(existsSync(join(clientDir(t.f, "acme"), "standards.json"))).toBe(false);
    expect(log.at(-1)!.replace(/ \\\n\s+/g, " ")).toContain(`--correct "persona.default=CFO"`);
  });
});

test("the command to send again quotes the words for the shell", () => {
  expect(approveCommand("acme", "abc", ['icp.size=the "$1M" ones'])).toBe(`gw client approve acme --expect abc --correct 'icp.size=the "$1M" ones'`);
});

describe("gw client sheet, approve and refresh", () => {
  const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
  function gw(...args: string[]) {
    const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd: t.f.root, env: { ...process.env, COLUMNS: "80", NO_COLOR: "1", GW_TWIN_WORKSPACE: "seeded", USER: "dana" } });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  }

  test("the whole path: read, a stale page, a correction, and a quiet refresh", () => {
    setStandard(t.f, "acme", { key: "persona.default", rule: "Finance leaders" });
    // Existing client: refresh offers the sheet once, then never again.
    expect(gw("client", "refresh", "acme").out).toContain("next: gw client sheet acme");
    expect(gw("client", "refresh", "acme").out).not.toContain("client sheet");

    const page = gw("client", "sheet", "acme");
    expect(page.out.split("\n").filter((l) => l.length > 80)).toEqual([]);
    expect(page.out).toContain('Closed-won means the deal field "Stage" is "Closed Won".');
    const code = /--expect (\w+)/.exec(page.out)![1]!;

    const none = gw("client", "approve", "acme", "--correct", "persona.default=CFO");
    expect([none.code, none.err]).toEqual([2, expect.stringContaining('--correct "persona.default=CFO"')]);

    setStandard(t.f, "acme", { key: "reach.company.exclude", rule: "No competitors" });
    const stale = gw("client", "approve", "acme", "--expect", code, "--correct", "persona.default=CFO");
    expect(stale.code).toBe(1);
    expect(stale.out).toContain("Nothing was approved: acme's sheet changed since you read it.\n\n  rules.reach.company.exclude\n    was: Not set: which companies must never be contacted.\n    now: No competitors.");
    expect(stale.out.replace(/ \\\n\s+/g, " ")).toMatch(/next: gw client approve acme --expect \w+ --correct "persona.default=CFO"/);
    expect(existsSync(join(clientDir(t.f, "acme"), "sheet-approvals.jsonl"))).toBe(false);

    const fresh = /--expect (\w+)/.exec(stale.out)![1]!;
    const wrong = gw("client", "approve", "acme", "--expect", fresh, "--correct", "closed_won=Paid");
    expect(wrong.code).toBe(1);
    expect(wrong.err).toContain('holds no value "Paid"');
    expect(wrong.err).toContain(`next: gw client approve acme --expect ${fresh} --correct "closed_won=Paid"`);

    const yes = gw("client", "approve", "acme", "--expect", fresh, "--correct", "persona.default=CFO");
    expect(yes.code).toBe(0);
    expect(yes.out.split("\n")[0]).toMatch(/^✓ Approved acme's sheet: \d+ facts\. Every play started from now on uses it\.$/);
    const again = gw("client", "refresh", "acme");
    expect(again.out).toContain("Nothing changed on the client's sheet since dana approved it");
    expect(again.out).not.toContain("next:");

    // A count against a line that was approved without it is printed, though the line reads the same.
    writeFileSync(join(clientDir(t.f, "acme"), "fields.yaml"), "fields:\n  customer:\n    entityType: companies\n    id: audf_customer\n    name: Active Customer\n    dataType: boolean\n");
    const mapped = /--expect (\w+)/.exec(gw("client", "sheet", "acme").out)![1]!;
    expect(gw("client", "approve", "acme", "--expect", mapped).code).toBe(0);
    const log = join(clientDir(t.f, "acme"), "sheet-approvals.jsonl");
    writeFileSync(log, readFileSync(log, "utf8").replace(/,"against":\[[^\]]*\]/g, ""));
    const grown = gw("client", "refresh", "acme").out;
    expect(grown).not.toContain("Nothing changed");
    expect(grown).toContain("  fields.customer_value\n    was: nothing\n    now: no, or not filled in, for 2 of 2 companies with a closed-won\n           deal\n");
    expect(grown).toMatch(/next: gw client approve acme --expect \w+\n/);

    const json = JSON.parse(gw("client", "sheet", "acme", "--json").out);
    expect(json).toMatchObject({ client: "acme", approved: { by: "dana", current: true }, next: null, approve: `gw client approve acme --expect ${json.hash}` });
  });

  test("a client whose files gw can't read still gets its page", () => {
    writeFileSync(join(clientDir(t.f, "acme"), "standards.json"), "{ broken");
    const page = gw("client", "sheet", "acme");
    expect(page.code).toBe(0);
    expect(page.out).toContain("Not known");
    expect(page.out).toContain("The rules every play follows: acme's standards.json can't be read");
    rmSync(join(clientDir(t.f, "acme"), "standards.json"));
  });
});
