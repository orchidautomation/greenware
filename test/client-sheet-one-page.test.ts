/**
 * ORCHID-763: the ideal customer profile and the reps on the one page a person approves. Nothing is saved that wasn't
 * shown, a correction's reading is shown first, and the preview needs no Clay login.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approve, reviewSheet, sheetLines } from "../src/cli/client-sheet.ts";
import { type ClientPart, factsHash, MADE_FROM, madeFrom, type SheetFact } from "../src/core/client-facts.ts";
import { clientParts } from "../src/core/client-parts.ts";
import { approveSheet, buildSheet, clientFactsMarkdown, collectSheet, previewSheet } from "../src/core/client-sheet.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { clientDir } from "../src/core/factory.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { loadMeanings } from "../src/core/field-meanings.ts";
import { approvedProfile, ICP_STANDARD } from "../src/core/icp.ts";
import { loadReps, readRep, saveReps } from "../src/core/reps.ts";
import { loadStandards, setStandard } from "../src/core/standards.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";
import { fakeCrm, type Scenario } from "./icp-clay.ts";

setDefaultTimeout(60_000);
const RILEY = "005SIM000000001AAA";
const env = { GW_CLAY_BIN: process.env.GW_CLAY_BIN, GW_TWIN_WORKSPACE: process.env.GW_TWIN_WORKSPACE };
let t: TempFactory;
let log = "";
beforeEach(() => { t = tempFactory(); });
afterEach(() => {
  t.cleanup();
  // Every file of a run shares one process: another's workspace is put back, not removed.
  for (const [key, was] of Object.entries(env)) if (was === undefined) delete process.env[key]; else process.env[key] = was;
});

/** A live client whose Clay answers only with the login in the client's own folder, as the real CLI does. */
async function live(s: Scenario["name"], stated: string | null = "200-2,000 employees"): Promise<void> {
  t.f.config.clay = "live";
  const crm = fakeCrm(t.f.root, { name: s });
  log = crm.log;
  const guarded = join(t.f.root, "clay-with-login");
  writeFileSync(guarded, `#!/bin/sh\n[ "$1" = --version ] || [ -f "$CLAY_CONFIG_HOME/login" ] || { echo '{"error":{"code":"auth_required","message":"log in first"}}' >&2; exit 3; }\nexec ${JSON.stringify(crm.bin)} "$@"\n`);
  chmodSync(guarded, 0o755);
  process.env.GW_CLAY_BIN = guarded;
  mkdirSync(file(".clay"), { recursive: true });
  writeFileSync(file(".clay/login"), "a login");
  if (stated) setStandard(t.f, "acme", { key: ICP_STANDARD, rule: stated });
  await collectSheet(t.f, "acme");
}
const calls = () => readFileSync(log, "utf8").split("\n").length;
const file = (name: string) => join(clientDir(t.f, "acme"), name);
const sheet = (parts?: readonly ClientPart[]) => buildSheet(t.f, "acme", parts);
const fact = (full: string) => sheet().sections.flatMap((s) => s.facts.map((x) => ({ ...x, full: `${s.id}.${x.key}` }))).find((x) => x.full === full);
const yes = (corrections: string[] = [], expectCode = sheet().hash, parts?: readonly ClientPart[]) => approveSheet(t.f, "acme", { expect: expectCode, corrections, by: "dana", ...(parts ? { parts } : {}) });
const flat = (lines: string[]) => lines.join(" ").replace(/\s+/g, " ");
const reps = () => loadReps(t.f, "acme").reps.map(({ name, email, status }) => [name, email, status]);
const riley = () => saveReps(t.f, "acme", [readRep(RILEY, "Riley Novak, riley@acme.example")], "sam");

describe("the ideal customer profile", () => {
  test("is a section of the page, and one yes saves the profile that was shown", async () => {
    await live("smaller");
    expect(sheet().sections.map((s) => s.id)).toContain("icp");
    // Its one home: the rules don't show the same standard a second time.
    expect(fact(`rules.${ICP_STANDARD}`)).toBeUndefined();
    const page = flat(sheetLines(t.f, sheet(), 80));
    expect(page).toContain("should plays also target 51–199 employees?");
    expect(page).toContain("Plays target: 51–2,000 employees");
    expect(yes()).toMatchObject({ kind: "approved" });
    expect(approvedProfile(t.f, "acme")!.rule.size).toEqual({ min: 51, max: 2000 });
    expect(clientFactsMarkdown(t.f, "acme", "9999")).toContain("51–2,000 employees");
  });

  test("the same yes again saves nothing in any part, also once Clay was read again with the same answer", async () => {
    await live("smaller");
    expect(yes()).toMatchObject({ kind: "approved", saves: true });
    const files = () => ["sheet-approvals.jsonl", "standards.json", "icp.json", "field-meanings.json", "reps/reps.json"].map((x) => (existsSync(file(x)) ? readFileSync(file(x), "utf8") : null));
    const before = files();
    expect(before.filter((x) => x !== null).length).toBeGreaterThan(3);
    expect(yes()).toMatchObject({ kind: "approved", saves: false, already: { by: "dana" } });
    expect(files()).toEqual(before);
    await collectSheet(t.f, "acme");
    expect(yes()).toMatchObject({ kind: "approved", saves: false, already: { by: "dana" } });
  });

  test("a correction is read back with its count, and only the code printed with it saves it", async () => {
    await live("smaller");
    const page = sheet().hash;
    const first = await approve(t.f, "acme", { expect: page, corrections: ["icp.size=50-1,000"], width: 80 });
    expect(first.outcome).toMatchObject({ kind: "read", again: false });
    expect(flat(first.lines)).toContain("Nothing is saved yet. Your words would save this:");
    expect(flat(first.lines)).toContain("companies in Clay match it");
    expect(approvedProfile(t.f, "acme")).toBeNull();
    const code = /--expect (\w+)/.exec(first.next)![1]!;
    expect(code).not.toBe(page);
    // The page's own code again, or that code with other words, says yes to nothing.
    expect(yes(["icp.size=50-1,000"], page)).toMatchObject({ kind: "read" });
    expect(yes(["icp.size=60-1,000"], code)).toMatchObject({ kind: "read", again: true });
    expect(approvedProfile(t.f, "acme")).toBeNull();
    // The same words are answered from what was read: nothing is asked of Clay to show them twice.
    const before = calls();
    expect(yes(["icp.size=50-1,000"], page)).toMatchObject({ kind: "read", hash: code });
    expect(calls()).toBe(before);
    expect(yes(["icp.size=50-1,000"], code)).toMatchObject({ kind: "approved" });
    expect(approvedProfile(t.f, "acme")!.rule.size).toEqual({ min: 50, max: 1000 });
  });

  test("setup shows that reading before it asks for Enter", async () => {
    await live("smaller");
    const said: string[] = [];
    const asked: string[] = [];
    const answers = ["icp.size=50-1,000", ""];
    expect(await reviewSheet(t.f, "acme", async (q) => { asked.push(flat(said)); void q; return answers.shift() ?? null; }, (l) => said.push(l))).toBe(true);
    expect(asked[0]).not.toContain("Your words would save this:");
    expect(asked[1]).toContain("Your words would save this:");
    expect(approvedProfile(t.f, "acme")!.rule.size).toEqual({ min: 50, max: 1000 });
  });

  test("stopping after that reading prints the command that saves exactly it", async () => {
    await live("smaller");
    const said: string[] = [];
    const answers = ["icp.size=50-1,000", "n"];
    expect(await reviewSheet(t.f, "acme", async () => answers.shift() ?? null, (l) => said.push(l))).toBe(false);
    const code = /--expect (\w+)/.exec(said.at(-1)!)![1]!;
    expect(code).not.toBe(sheet().hash);
    expect(yes(["icp.size=50-1,000"], code).kind).toBe("approved");
  });

  test("which deal types are new business is corrected once, in the field meanings, and the profile is counted again", async () => {
    await live("opaqueTypes");
    expect(fact("icp.deal_type")!.evidence).toContain("correct the line fields.new_business");
    const o = await approve(t.f, "acme", { expect: sheet().hash, corrections: ["fields.new_business=0125g000000AbCd"], width: 80 });
    expect(o.outcome.kind).toBe("reread");
    expect(loadMeanings(t.f, "acme")!.new_business!.values).toEqual(["0125g000000AbCd"]);
    expect(approvedProfile(t.f, "acme")).toBeNull();
    expect(fact("icp.deal_type")!.says).toBe("New business is counted apart from renewals and expansions.");
    for (const name of readdirSync(clientDir(t.f, "acme")).filter((x) => x.startsWith("icp"))) expect(readFileSync(file(name), "utf8")).not.toContain("0125g000000AbCd");
  });
});

describe("the reps", () => {
  beforeEach(() => { process.env.GW_TWIN_WORKSPACE = "empty"; riley(); });

  test("are a section, and words that leave something open are read back first", () => {
    expect(fact(`reps.${RILEY}`)!.says).toContain("Riley Novak");
    const loose = [`reps.${RILEY}=Pat Osei, pat@acme.example`];
    const o = yes(loose);
    expect(o).toMatchObject({ kind: "read", reads: [{ keys: [`reps.${RILEY}`], lines: [expect.stringContaining("Pat Osei still works there and gets the work, at pat@acme.example")] }], corrections: [`reps.${RILEY}=Pat Osei, pat@acme.example, active`] });
    expect(reps()).toEqual([["Riley Novak", "riley@acme.example", "active"]]);
    if (o.kind !== "read") throw new Error("not read back");
    expect(yes(o.corrections, o.hash)).toMatchObject({ kind: "approved" });
    expect(reps()).toEqual([["Pat Osei", "pat@acme.example", "active"]]);
  });

  test("their names and addresses are on the page, and in no file a person commits", () => {
    expect(yes([`reps.${RILEY}=Pat Osei, pat@acme.example, active`]).kind).toBe("approved");
    const written = [readFileSync(file("sheet-approvals.jsonl"), "utf8"), clientFactsMarkdown(t.f, "acme", "9999")!];
    for (const text of written) expect(text).not.toMatch(/Riley|Pat Osei|acme\.example, active|pat@/);
    // Nothing changed since, and a change is still noticed.
    expect(sheet().approved!.current).toBe(true);
    riley();
    expect(sheet().approved!.current).toBe(false);
    // Anybody's address is still refused on every other line.
    setStandard(t.f, "acme", { key: "customer.definition", rule: "Active" });
    expect(() => yes(["customer.definition=ask pat@buyer.example"])).toThrow("somebody's contact detail");
  });

  test("a list that changed after the page was read isn't approved", () => {
    const { hash } = sheet();
    saveReps(t.f, "acme", [readRep(RILEY, "Lee Park, lee@acme.example")], "sam");
    expect(yes([], hash).kind).toBe("changed");
    // Between the check and the part's own turn, too.
    const meddler: ClientPart = { id: "rules", collect: async () => [], section: () => { const facts: SheetFact[] = [{ key: "x", says: "Any", evidence: "", state: "proposed", asOf: "2026-12-01" }]; return { id: "rules", title: "Rules", facts, hash: factsHash(facts) }; }, accept: () => riley() };
    const parts = [meddler, ...clientParts().filter((p) => p.id === "reps")];
    expect(() => yes([], sheet(parts).hash, parts)).toThrow("changed while this was being approved");
  });

  test("an approval a later part refuses puts the list back", () => {
    const refuses: ClientPart = { id: "audiences", collect: async () => [], section: () => { const facts: SheetFact[] = [{ key: "a", says: "Any", evidence: "", state: "proposed", asOf: "2026-12-01" }]; return { id: "audiences", title: "Audiences", facts, hash: factsHash(facts) }; }, accept: () => { throw new Error("no"); } };
    const parts = [...clientParts().filter((p) => p.id === "reps"), refuses];
    expect(() => yes([`reps.${RILEY}=Pat Osei, pat@acme.example, active`], sheet(parts).hash, parts)).toThrow("no");
    expect(reps()).toEqual([["Riley Novak", "riley@acme.example", "active"]]);
  });
});

describe("what a play reads of a line corrected since the approval", () => {
  const SAM = "005SIM000000002AAA";
  const TODAY = new Date().toISOString().slice(0, 10);
  const save = async (...said: Array<[string, string]>) => { await Bun.sleep(5); saveReps(t.f, "acme", said.map(([id, words]) => readRep(id, words)), "sam"); await Bun.sleep(5); };
  const context = (id: string) => {
    const ref = existsSync(join(t.f.root, "plays", "acme", id)) ? { client: "acme", id } : createPlay(t.f, "acme", `lookalikes for ${id}`, { id });
    prepareStageContext(t.f, loadPlay(t.f, ref));
    const at = (name: string) => join(playDir(t.f, ref), ".greenware", "context", "client", name);
    const read = (name: string) => (existsSync(at(name)) ? readFileSync(at(name), "utf8") : "");
    return { facts: read("client-facts.md"), reps: read("reps/reps.json"), standards: read("standards.md"), line: (key: string) => read("client-facts.md").split("\n").find((l) => l.startsWith(`- \`${key}\``)) };
  };
  const lineOf = (id: string, when: string) => `- \`reps.${id}\`: who this owner is, and who takes over if they left, is in \`reps/reps.json\`. **(corrected on ${TODAY} by sam${when})**`;
  const [BEFORE, AFTER] = ["; the page had not been approved again when this play started", ", after this play started"];

  test("a rep: marked by owner ID until the page is approved again, with the list beside it that holds", async () => {
    process.env.GW_TWIN_WORKSPACE = "empty";
    await save([RILEY, "Riley Novak, riley@acme.example"]);
    expect(yes().kind).toBe("approved");
    expect(context("before").facts).not.toContain("corrected");
    // Confirming the same person again is no correction.
    await save([RILEY, "Riley Novak, riley@acme.example"]);
    expect(context("same").facts).not.toContain("corrected");
    await save([RILEY, "Pat Osei, pat@acme.example"], [SAM, "Sam Idris, sam@acme.example"]);
    const now = context("between");
    expect(now.line(`reps.${RILEY}`)).toBe(lineOf(RILEY, BEFORE));
    // Somebody who wasn't on the page at all is no approved line either.
    expect(now.line(`reps.${SAM}`)).toBe(lineOf(SAM, BEFORE));
    expect(now.facts).toContain("Nobody had approved the page with it when this play started.");
    expect(now.facts).not.toMatch(/Riley|Pat Osei|Sam Idris|@/);
    expect(now.reps).toContain("Pat Osei");
    // A running play gets the list as it is now, because its step has to: the line says it is newer than the play.
    const running = context("before");
    expect(running.line(`reps.${RILEY}`)).toBe(lineOf(RILEY, AFTER));
    expect(running.reps).toContain("Pat Osei");
    expect(yes().kind).toBe("approved");
    await Bun.sleep(5);
    expect(context("after").facts).not.toContain("corrected");
  });

  test("a rep whose replacement left since is marked too, though nobody touched their own entry", async () => {
    process.env.GW_TWIN_WORKSPACE = "empty";
    await save([SAM, "Sam Idris, sam@acme.example"], [RILEY, "Riley Novak, riley@acme.example, left, Sam Idris takes over"]);
    expect(yes().kind).toBe("approved");
    await save([SAM, "left, nobody takes over"]);
    const now = context("between");
    expect([now.line(`reps.${RILEY}`), now.line(`reps.${SAM}`)]).toEqual([lineOf(RILEY, BEFORE), lineOf(SAM, BEFORE)]);
  });

  test("a rep list that can't be read is said as not known", async () => {
    process.env.GW_TWIN_WORKSPACE = "empty";
    await save([RILEY, "Riley Novak, riley@acme.example"]);
    expect(yes().kind).toBe("approved");
    writeFileSync(file("reps/reps.json"), "{}");
    expect(context("p").line("reps.list")).toContain("not known. The rep list can't be read");
  });

  test("the ideal customer: the rule in force takes the place of the approved lines, marked, as standards.md has it", async () => {
    await live("smaller");
    expect(yes().kind).toBe("approved");
    const approved = context("before");
    expect(approved.line("icp.rule")).not.toContain("corrected");
    expect(approved.line("icp.size")).toContain("51–2,000 employees");
    await Bun.sleep(5);
    setStandard(t.f, "acme", { key: ICP_STANDARD, rule: "Companies with 500 or more employees.", by: "sam" });
    await Bun.sleep(5);
    const now = context("between");
    expect(now.standards).toContain("Companies with 500 or more employees.");
    expect(now.line("icp.rule")).toBe(`- \`icp.rule\`: Companies with 500 or more employees. **(corrected on ${TODAY} by sam${BEFORE})**`);
    expect(now.facts).not.toContain("51–2,000 employees");
  });
});

describe("the preview", () => {
  test("works on a live client without its Clay login, asks Clay nothing, and never holds the login or a key", async () => {
    await live("smaller");
    riley();
    const seen: string[] = [];
    /** A section whose yes reads Clay again, as the audiences do; in a preview it goes by what the page read. */
    const facts: SheetFact[] = [{ key: "won", says: "Won accounts: 100", evidence: "", state: "proposed", asOf: "2026-12-01" }];
    const reads: ClientPart = {
      id: "audiences",
      collect: async () => [],
      section: () => madeFrom({ id: "audiences", title: "Audiences", facts, hash: factsHash(facts) }, { count: 100 }),
      accept: (f, client, _c, _by, shown, preview) => {
        const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? [e.name, ...walk(join(dir, e.name))] : [e.name]));
        if (preview) seen.push(...walk(f.root), `count ${(shown![MADE_FROM] as { count: number }).count}`);
        else if (!existsSync(join(clientDir(f, client), ".clay", "login"))) throw new Error("log in first");
      },
    };
    const parts = [...clientParts().slice(0, 3), reads, ...clientParts().slice(3)];
    const { hash } = sheet(parts);
    const before = calls();
    const o = previewSheet(t.f, "acme", { expect: hash, parts });
    expect(o.kind).toBe("approved");
    expect(calls()).toBe(before);
    expect(seen).toContain("count 100");
    expect(seen).toContain("reps.json");
    expect(seen.filter((x) => x === ".clay" || x === "login" || /key|secret/i.test(x))).toEqual([]);
    // Nothing of the client's was touched, and the copy is gone.
    expect(approvedProfile(t.f, "acme")).toBeNull();
    expect(readdirSync(join(t.f.root, ".greenware")).filter((x) => x.startsWith("preview-"))).toEqual([]);
    // With a correction that Clay has to count: read with the client's own login first, then previewed without it.
    expect(previewSheet(t.f, "acme", { expect: hash, corrections: ["icp.size=50-1,000"], parts })).toMatchObject({ kind: "approved", corrected: expect.arrayContaining([expect.objectContaining({ key: "icp.size" })]) });
    expect(approvedProfile(t.f, "acme")).toBeNull();
  });
});

test("a correction and then no saves nothing, with the client's folder, the approvals or the reps kept elsewhere", async () => {
  const elsewhere = mkdtempSync(join(tmpdir(), "gw-elsewhere-"));
  // All but the records of what was read from Clay.
  const texts = (dir: string) => Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && !["ledger.jsonl", "icp.proposed.json"].includes(e.name)).map((e) => [join(e.parentPath, e.name), readFileSync(join(e.parentPath, e.name), "utf8")]));
  try {
    riley();
    writeFileSync(file("sheet-approvals.jsonl"), "");
    for (const name of ["sheet-approvals.jsonl", "reps"]) { renameSync(file(name), join(elsewhere, name)); symlinkSync(join(elsewhere, name), file(name)); }
    renameSync(clientDir(t.f, "acme"), join(elsewhere, "acme"));
    symlinkSync(join(elsewhere, "acme"), clientDir(t.f, "acme"));
    await live("smaller");
    const before = texts(elsewhere);
    for (const words of ["icp.size=50-1,000", `reps.${RILEY}=Pat Osei, pat@acme.example`]) {
      const answers = [words, "n"];
      const said: string[] = [];
      expect(await reviewSheet(t.f, "acme", async () => answers.shift() ?? null, (l) => said.push(l))).toBe(false);
      expect(flat(said)).toContain("Your words would save this:");
      expect(texts(elsewhere)).toEqual(before);
    }
    expect(approvedProfile(t.f, "acme")).toBeNull();
    expect(reps()).toEqual([["Riley Novak", "riley@acme.example", "active"]]);
  } finally {
    rmSync(elsewhere, { recursive: true, force: true });
  }
});

test("a section with only gaps doesn't stop the yes to the rest", async () => {
  await live("few", "founders we like");
  setStandard(t.f, "acme", { key: "customer.definition", rule: "Active" });
  const before = loadStandards(t.f, "acme").find((s) => s.key === ICP_STANDARD)!.version;
  if (fact("icp.rule")!.state !== "gap") throw new Error("the scenario has a profile to approve");
  expect(yes().kind).toBe("approved");
  expect(loadStandards(t.f, "acme").find((s) => s.key === ICP_STANDARD)!.version).toBe(before);
});

describe("a stated profile gw can't make a filter from", () => {
  const WORDS = "Founders we like, whoever they are";
  const propose = () => writeFileSync(file("standards.proposed.json"), JSON.stringify({ standards: [{ key: ICP_STANDARD, rule: WORDS }] }));
  const standard = () => loadStandards(t.f, "acme").find((s) => s.key === ICP_STANDARD)?.rule;
  beforeEach(async () => {
    process.env.GW_TWIN_WORKSPACE = "seeded";
    propose();
    await collectSheet(t.f, "acme");
  });

  test("is on the page as the rule plays follow, and the one yes adopts it", () => {
    expect(fact("icp.rule")!.state).toBe("gap");
    expect(fact(`rules.${ICP_STANDARD}`)).toMatchObject({ state: "proposed", says: expect.stringContaining(WORDS), evidence: expect.stringContaining("plays follow the words as they stand") });
    expect(yes().kind).toBe("approved");
    expect(standard()).toBe(WORDS);
    expect(existsSync(file("standards.proposed.json"))).toBe(false);
    expect(approvedProfile(t.f, "acme")).toBeNull();
  });

  test("gives way to the profile a person words in the same yes", async () => {
    await live("few", null);
    expect(fact(`rules.${ICP_STANDARD}`)!.says).toContain(WORDS);
    // The client's words are a question, so a size alone doesn't answer it. The page has a line for each part of the answer.
    await expect(approve(t.f, "acme", { expect: sheet().hash, corrections: ["icp.size=50-1,000"], width: 80 })).rejects.toThrow("Which are targets, and which never?");
    expect(fact("icp.never")).toMatchObject({ state: "gap", says: expect.stringContaining("not settled") });
    const words = ["icp.size=50-1,000", "icp.countries=any", "icp.industries=any", "icp.never=none"];
    const first = await approve(t.f, "acme", { expect: sheet().hash, corrections: words, width: 80 });
    expect(first.outcome.kind).toBe("read");
    expect(standard()).toBeUndefined();
    expect(yes(words, /--expect (\w+)/.exec(first.next)![1]!).kind).toBe("approved");
    expect(approvedProfile(t.f, "acme")!.rule.size).toEqual({ min: 50, max: 1000 });
    expect(standard()).toBe(approvedProfile(t.f, "acme")!.sentence);
    expect(existsSync(file("standards.proposed.json"))).toBe(false);
  });
});
