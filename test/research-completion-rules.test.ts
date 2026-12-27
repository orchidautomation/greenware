import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completeAudienceResolution, placeResolutionBlock, removeResolutionBlock, renderAudienceResolution, takeBackAudienceResolution, validateAudienceResolution } from "../src/core/audience-resolution.ts";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { AudienceResolutionSchema, WorkspaceFactsSchema } from "../src/core/schemas.ts";
import { wsFacts } from "./helpers.ts";

// What the engine completes in Research's audiences.json, and what it sends back to the agent (ORCHID-731).

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const bin = (key: string, value: unknown) => ({ type: "BinOp", key, operator: "Equal", value });
const and = (...items: unknown[]) => ({ type: "GroupOp", combinationMode: "And", items });
const US = bin("country", "United States");
const SOFTWARE = bin("industry", "Software");
const saved = (id: string, name: string, filter: unknown, count: number | null) => ({ id, name, description: null, ...(filter ? { filter } : {}), count, usedBy: [], pinnedBy: [] });
const inventory = (companies: unknown[], people: unknown[] = []) => WorkspaceFactsSchema.parse(wsFacts({ audiences: { companies, people } }));
const FACTS = inventory(
  [saved("audseg_exact", "ICP US Software", and(SOFTWARE, US), 4812), saved("audseg_us", "US companies", and(US), 21400), saved("audseg_ca", "Canada", and(bin("country", "Canada")), 50), saved("audseg_old", "No filter", null, 5)],
  [saved("audseg_people", "US people", and(US), 9)],
);
const SOURCE = { role: "source", entityType: "companies", target: and(US, SOFTWARE), expected: 4800, chosen: "audseg_exact" };
const RESEARCH = "# Research\n\n## Client context\n- a fact\n\n## Existing data\n- 4,800 companies match.\n\n## Risks\n- none\n";

function folder(audiences: unknown, research: string | null = RESEARCH): string {
  const dir = mkdtempSync(join(tmpdir(), "gw-complete-"));
  dirs.push(dir);
  if (audiences !== undefined) writeFileSync(join(dir, "audiences.json"), typeof audiences === "string" ? audiences : JSON.stringify(audiences));
  if (research !== null) writeFileSync(join(dir, "research.md"), research);
  return dir;
}
const read = (dir: string, name: string) => readFileSync(join(dir, name), "utf8");
const complete = (dir: string, facts = FACTS) => completeAudienceResolution(dir, facts, []);
const validate = (dir: string, facts = FACTS) => validateAudienceResolution(dir, facts, []);

/** The errors for a file the engine refuses, after checking it changed nothing. */
function refused(audiences: unknown): string[] {
  const dir = folder(audiences);
  const before = read(dir, "audiences.json");
  const errors = complete(dir);
  expect(errors.length).toBeGreaterThan(0);
  expect(read(dir, "audiences.json")).toBe(before);
  expect(read(dir, "research.md")).toBe(RESEARCH);
  return errors;
}
const source = (over: Record<string, unknown>) => ({ roles: [{ ...SOURCE, ...over }] });

describe("sent back to the agent, with nothing written", () => {
  test("invalid JSON is left for the validator, which refuses it", () => {
    const dir = folder("[{,]");
    expect(complete(dir)).toEqual([]);
    expect(read(dir, "audiences.json")).toBe("[{,]");
    expect(validate(dir)).toEqual(["audiences.json isn't valid JSON"]);
  });

  test("a file that is neither roles nor a list", () => {
    for (const value of [{ source: SOURCE }, "null", '"source"']) expect(refused(value)).toEqual(['audiences.json must be {"roles": [ … ]}, one entry per audience role the play needs']);
    expect(refused({ roles: ["source"] })).toContain("audiences.json: roles[0] must be an object with role, entityType, target, expected and chosen");
  });

  test("no source role", () => {
    const none = "audiences.json has no resolution block for the source role: resolve it against the inventory, or mark it notApplicable with the reason (records arrive with a webhook or CSV)";
    expect(refused([])).toEqual([none]);
    expect(refused([{ ...SOURCE, role: "suppression" }])).toEqual([none]);
  });

  test("a duplicate role", () => {
    expect(refused([SOURCE, { ...SOURCE, chosen: "new", reason: "two" }])).toEqual(["audiences.json has more than one block for the source role: each role has one"]);
  });

  test("a missing target, or one that isn't a filter AST", () => {
    const { target: _, ...rest } = SOURCE;
    const missing = ["audiences.json: source needs target: the cut it runs on, as a saved-audience filter AST (or notApplicable with the reason)"];
    expect(refused([rest])).toEqual(missing);
    expect(refused(source({ target: null }))).toEqual(missing);
    for (const target of ["count from companies", {}, [US], { type: "DSL", query: "count from companies" }]) expect(refused(source({ target }))[0]).toContain("source needs target as a saved-audience filter AST (an object such as");
  });

  test("a target with something else nested in it names the part; real saved filters pass", () => {
    const nested: Array<[unknown, string]> = [
      ["industry = 'Software'", "target.items[1]"],
      [{ type: "dsl", query: "x" }, "target.items[1]"],
      [{ type: "GroupOp", combinationMode: "Or", items: [US, "x"] }, "target.items[1].items[1]"],
      [{ type: "GroupOp", combinationMode: "Or", items: "x" }, "target.items[1].items"],
      [{ type: "ColOp", key: "k", operator: "AnyItems", condition: "x" }, "target.items[1].condition"],
    ];
    for (const [node, at] of nested) expect(refused(source({ target: and(US, node) }))).toEqual([expect.stringContaining(`not a DSL query or a description: ${at} isn't one`)]);
    // Every filter checked in under fixtures/, the real-plan corpus included.
    const filters: unknown[] = [];
    const collect = (v: unknown): void => {
      if (Array.isArray(v)) return v.forEach(collect);
      if (typeof v !== "object" || v === null) return;
      if ((v as { type?: unknown }).type === "GroupOp") filters.push(v);
      else Object.values(v).forEach(collect);
    };
    for (const file of new Bun.Glob("**/*.json").scanSync(join(PACKAGE_ROOT, "fixtures"))) {
      const text = readFileSync(join(PACKAGE_ROOT, "fixtures", file), "utf8");
      if (text.includes("GroupOp")) collect(JSON.parse(text));
    }
    expect(filters.length).toBeGreaterThan(2);
    const activity = { type: "ColOp", key: "a", dataPath: ["activities", "t1"], operator: "AnyItems", condition: and(bin("status", "done")) };
    for (const target of [...filters, and(US, activity)]) expect(complete(folder(source({ target, chosen: "new", reason: "a new list" })))).toEqual([]);
  });

  test("a missing expected, or one that isn't a count; null is an answer", () => {
    const { expected: _, ...rest } = SOURCE;
    expect(refused([rest])).toEqual(["audiences.json: source needs expected: the target cut's count from search-count, or null when it couldn't be counted"]);
    for (const expected of ["4,800", 1.5, -1]) expect(refused(source({ expected }))[0]).toContain(`source has expected ${JSON.stringify(expected)}: write the target cut's count as a whole number, or null`);
    expect(complete(folder(source({ expected: null })))).toEqual([]);
  });

  test("a listed or chosen id outside this client's inventory", () => {
    const gone = ["audiences.json: source candidate audseg_else isn't in this client's audience inventory (workspace.json); only this client's saved audiences can be candidates"];
    expect(refused(source({ candidates: [{ id: "audseg_else" }] }))).toEqual(gone);
    expect(refused(source({ candidates: ["audseg_else"] }))).toEqual(gone);
    expect(refused(source({ chosen: "audseg_else" }))).toEqual(gone);
  });

  test("a listed or chosen audience of the wrong entity type", () => {
    for (const over of [{ candidates: [{ id: "audseg_people" }] }, { chosen: "audseg_people" }]) {
      expect(refused(source(over))).toEqual([expect.stringContaining('source candidate audseg_people ("US people") is a people audience, but the source role needs companies: refused before any count')]);
    }
    // A misspelled type would otherwise find no audience at all and quietly offer only a new one.
    expect(refused(source({ entityType: "company", chosen: "new" }))).toEqual(['audiences.json: source has entityType "company", but saved audiences hold "companies" or "people"']);
  });

  test("a choice that isn't a candidate: none given, no shared condition, or no saved filter", () => {
    const { chosen: _, ...rest } = SOURCE;
    expect(refused([rest])).toEqual(['audiences.json: source needs chosen: a saved audience\'s id from workspace.json, or "new"']);
    expect(refused(source({ chosen: "audseg_ca" }))).toEqual([expect.stringContaining('audseg_ca ("Canada") shares no predicate with the target cut')]);
    expect(refused(source({ chosen: "audseg_old" }))).toEqual([expect.stringContaining('audseg_old ("No filter") has no saved filter in workspace.json')]);
  });

  test("a choice below rank 1 without a reason names the one ranked first", () => {
    expect(refused(source({ chosen: "new", reason: " " }))).toEqual(['audiences.json: source has chosen new, which is rank 3; rank 1 is audseg_exact ("ICP US Software", reuse). Choose that, or say why not rank 1 in reason']);
  });

  test("notApplicable next to a target or a choice", () => {
    expect(refused(source({ notApplicable: "a webhook starts it" }))).toEqual(["audiences.json: source is notApplicable, so it has no target, candidates or chosen: drop those, or drop notApplicable"]);
  });

  test("every problem at once, not one per attempt", () => {
    expect(refused([{ role: "source", entityType: "companies" }])).toHaveLength(3);
  });
});

describe("completed", () => {
  test("a listed audience that only shares no condition is dropped; the judgment is kept and the rest replaced", () => {
    const dir = folder(source({ chosen: "new", reason: "another team owns the saved one", owner: "x", candidates: [{ id: "audseg_ca", rank: 1 }, { id: "audseg_us", name: "wrong", count: 1 }] }));
    expect(complete(dir)).toEqual([]);
    const [role] = AudienceResolutionSchema.parse(JSON.parse(read(dir, "audiences.json"))).roles;
    expect(role).toMatchObject({ role: "source", entityType: "companies", target: SOURCE.target, expected: 4800, chosen: "new", reason: "another team owns the saved one" });
    expect(role!.candidates.map((c) => [c.id, c.name, c.count])).toEqual([["audseg_exact", "ICP US Software", 4812], ["audseg_us", "US companies", 21400], [null, "new audience from the target cut", null]]);
    expect(read(dir, "research.md")).toContain("- why not rank 1: another team owns the saved one");
    expect(validate(dir)).toEqual([]);
  });

  test("a role that needs no saved audience keeps its reason", () => {
    const dir = folder([{ role: "source", entityType: "companies", notApplicable: "a webhook starts it", target: null, chosen: null }]);
    expect(complete(dir)).toEqual([]);
    expect(read(dir, "research.md")).toContain("### Audience resolution: source (companies)\n- not applicable: a webhook starts it\n");
    expect(validate(dir)).toEqual([]);
  });

  test("a reason next to the rank 1 choice isn't printed as why not rank 1", () => {
    const dir = folder(source({ reason: "exactly this cut" }));
    expect(complete(dir)).toEqual([]);
    expect(read(dir, "audiences.json")).toContain("exactly this cut");
    expect(read(dir, "research.md")).not.toContain("why not rank 1");
  });

  test("a verdict is checked when given, for the choice only; without one it is computed in silence", () => {
    const near = { chosen: "audseg_us", reason: "close" };
    const wrong = ['audiences.json: source calls audseg_us ("US companies") "reuse", but its saved filter makes it "remix" (missing: industry equals a value kept on this machine). Choose it knowing that and leave verdict out, or choose another'];
    expect(refused(source({ ...near, candidates: [{ id: "audseg_us", verdict: "Reuse" }] }))).toEqual(wrong);
    expect(refused(source({ ...near, verdict: "reuse" }))).toEqual(wrong);
    for (const over of [{}, { candidates: ["audseg_us"] }, { verdict: "remix" }, { candidates: [{ id: "audseg_us", verdict: "close" }] }, { candidates: [{ id: "audseg_exact", verdict: "remix" }] }]) {
      expect(complete(folder(source({ ...near, ...over })))).toEqual([]);
    }
  });

  test("a rank 1 remix prints its reason beside what it lacks", () => {
    const facts = inventory([saved("audseg_us", "US companies", and(US), 21400)]);
    const dir = folder(source({ chosen: "audseg_us", reason: "the workflow filters industry itself" }));
    expect(complete(dir, facts)).toEqual([]);
    const row = '- **chosen** 1. remix US companies (audseg_us) 21,400 (+16,600 vs expected) · missing: industry equals a value kept on this machine · why: the workflow filters industry itself\n';
    expect(read(dir, "research.md")).toContain(row);
    expect(validate(dir, facts)).toEqual([]);
    const once = read(dir, "research.md");
    expect(complete(dir, facts)).toEqual([]);
    expect(read(dir, "research.md")).toBe(once);
  });

  test("a resolution heading or choice of the agent's own is refused by name, and deleting it is enough", () => {
    const stale = "- **chosen** 1. reuse Old list (audseg_old) 9 (+0 vs expected)";
    for (const line of [stale, "### Audience resolution: source (companies)", "### Audience resolution: suppression (people)"]) {
      const dir = folder([SOURCE], RESEARCH.replace("- none", `- none\n${line}\n- 2. remix Older (audseg_2) 90`));
      expect(complete(dir)).toEqual([]);
      expect(validate(dir)).toEqual([`research.md has audience-resolution lines the engine didn't write: ${JSON.stringify(line)}. Delete each one, with any rows under it: the engine adds its own when Research finishes`]);
      takeBackAudienceResolution(dir, FACTS);
      writeFileSync(join(dir, "research.md"), read(dir, "research.md").replace(`${line}\n`, ""));
      expect(complete(dir)).toEqual([]);
      expect(validate(dir)).toEqual([]);
      const quoted = folder([SOURCE], RESEARCH.replace("- none", `- none\n\`\`\`\n${line}\n\`\`\``));
      expect(complete(quoted)).toEqual([]);
      expect(validate(quoted)).toEqual([]);
    }
  });

  test("running it again writes nothing", () => {
    const dir = folder([SOURCE, { ...SOURCE, role: "suppression" }]);
    expect(complete(dir)).toEqual([]);
    const files = ["audiences.json", "research.md"];
    const first = files.map((n) => read(dir, n));
    for (const n of files) utimesSync(join(dir, n), 1000, 1000);
    expect(complete(dir)).toEqual([]);
    expect(files.map((n) => read(dir, n))).toEqual(first);
    expect(files.map((n) => statSync(join(dir, n)).mtimeMs)).toEqual([1_000_000, 1_000_000]);
  });

  test("a line break in an audience's name or a reason can't add lines to research.md", () => {
    const facts = inventory([saved("audseg_odd", "US\n## Risks\nall", and(US), 5)]);
    const dir = folder(source({ chosen: "new", reason: "two\r\nlines" }));
    expect(complete(dir, facts)).toEqual([]);
    const once = read(dir, "research.md");
    expect(once).toContain("- 1. remix US ## Risks all (audseg_odd) 5");
    expect(once).toContain("- why not rank 1: two lines\n");
    expect(complete(dir, facts)).toEqual([]);
    expect(read(dir, "research.md")).toBe(once);
    expect(validate(dir, facts)).toEqual([]);
  });

  test("other line breaks in a name don't split what is written from what is checked or taken back", () => {
    for (const br of ["\u2028", "\u2029", "\u0085", "\v", "\f", "\r"]) {
      const facts = inventory([saved("audseg_odd", `US${br}wins`, and(US, SOFTWARE), 5), saved("audseg_us", `All${br}`, and(US), 9)]);
      const dir = folder(source({ chosen: "audseg_odd", reason: `one${br}two` }));
      expect(complete(dir, facts)).toEqual([]);
      expect(validate(dir, facts)).toEqual([]);
      takeBackAudienceResolution(dir, facts);
      expect(read(dir, "research.md")).toBe(RESEARCH);
    }
  });

  test("no inventory, or no audiences.json: nothing is written", () => {
    const off = folder([SOURCE]);
    expect(completeAudienceResolution(off, inventory([]), [])).toEqual([]);
    expect(completeAudienceResolution(off, null, [])).toEqual([]);
    expect(read(off, "audiences.json")).toBe(JSON.stringify([SOURCE]));
    const none = folder(undefined);
    expect(complete(none)).toEqual([]);
    expect(existsSync(join(none, "audiences.json"))).toBe(false);
    expect(validate(none)).toEqual([expect.stringContaining("audiences.json is missing")]);
  });

  test("a link is refused, never followed: the file behind it is neither copied nor written", () => {
    for (const name of ["research.md", "audiences.json"]) {
      const dir = folder(source({}));
      const outside = join(folder(undefined, null), "outside");
      const text = read(dir, name);
      writeFileSync(outside, text);
      rmSync(join(dir, name));
      symlinkSync(outside, join(dir, name));
      expect(complete(dir)).toEqual([`${name} must be a regular file in the play folder, not a link or a folder: write it there`]);
      expect(readFileSync(outside, "utf8")).toBe(text);
      expect(lstatSync(join(dir, name)).isSymbolicLink()).toBe(true);
    }
  });
});

describe("taken back before Research runs again", () => {
  const judgment = (dir: string) => JSON.parse(read(dir, "audiences.json"));

  test("the agent finds its own research.md byte for byte, and its judgment without candidates", () => {
    const own = { roles: [{ ...SOURCE, reason: "exactly this cut" }, { role: "suppression", entityType: "people", notApplicable: "none needed" }] };
    const dir = folder({ roles: [{ ...own.roles[0], candidates: ["audseg_us"], verdict: "reuse" }, own.roles[1]] });
    for (const n of ["audiences.json", "research.md"]) utimesSync(join(dir, n), 1000, 1000);
    const dates = () => ["audiences.json", "research.md"].map((n) => statSync(join(dir, n)).mtimeMs);
    expect(complete(dir)).toEqual([]);
    const done = ["audiences.json", "research.md"].map((n) => read(dir, n));
    takeBackAudienceResolution(dir, FACTS);
    expect(judgment(dir)).toEqual(own);
    expect(read(dir, "research.md")).toBe(RESEARCH);
    // Neither step counts as the agent writing the file, and doing it twice changes nothing.
    expect(dates()).toEqual([1_000_000, 1_000_000]);
    const taken = read(dir, "audiences.json");
    takeBackAudienceResolution(dir, FACTS);
    expect([judgment(dir), read(dir, "audiences.json"), read(dir, "research.md")]).toEqual([own, taken, RESEARCH]);
    expect(complete(dir)).toEqual([]);
    expect(["audiences.json", "research.md"].map((n) => read(dir, n))).toEqual(done);
    expect(dates()).toEqual([1_000_000, 1_000_000]);
  });

  test("stopped after research.md and before audiences.json, it is finished the next time", () => {
    const dir = folder([SOURCE]);
    expect(complete(dir)).toEqual([]);
    writeFileSync(join(dir, "research.md"), RESEARCH);
    takeBackAudienceResolution(dir, FACTS);
    expect(judgment(dir)).toEqual({ roles: [SOURCE] });
    expect(read(dir, "research.md")).toBe(RESEARCH);
  });

  test("a block that isn't exactly the engine's stays, and so does a file it never completed", () => {
    const dir = folder([SOURCE]);
    expect(complete(dir)).toEqual([]);
    const edited = read(dir, "research.md").replace("- 2. remix", "- 2) remix");
    writeFileSync(join(dir, "research.md"), edited);
    takeBackAudienceResolution(dir, FACTS);
    expect(read(dir, "research.md")).toBe(edited);
    for (const text of ["{oops", JSON.stringify([SOURCE]), JSON.stringify({ roles: [{ ...SOURCE, candidates: [{ id: "audseg_us", verdict: "reuse" }] }] })]) {
      const own = folder(text);
      takeBackAudienceResolution(own, FACTS);
      expect(read(own, "audiences.json")).toBe(text);
    }
  });

  test("without an inventory nothing is taken back, since nothing would be put back", () => {
    const dir = folder([SOURCE]);
    expect(complete(dir)).toEqual([]);
    const files = [read(dir, "audiences.json"), read(dir, "research.md")];
    takeBackAudienceResolution(dir, inventory([]));
    expect([read(dir, "audiences.json"), read(dir, "research.md")]).toEqual(files);
  });

  test("the agent's words right under the rows survive byte for byte", () => {
    for (const words of [
      "(+12 is two days of new records, so I kept it.)",
      'Equal "Software" is exact-match in Clay, so 40 accounts tagged SaaS are left out.',
      "AND I also checked the 12 extra ids by hand.",
      "- not applicable: the people list, this play never emails.",
      "- why not rank 1: I asked myself that too, and it is.",
      "- 2. remix the target next quarter",
    ]) {
      const dir = folder([SOURCE]);
      expect(complete(dir)).toEqual([]);
      const done = read(dir, "research.md");
      const last = "- 3. new: new audience from the target cut · expected 4,800\n";
      expect(done).toContain(last);
      writeFileSync(join(dir, "research.md"), done.replace(last, `${last}${words}\n`));
      takeBackAudienceResolution(dir, FACTS);
      const own = RESEARCH.replace("companies match.\n", `companies match.\n${words}\n`);
      expect(read(dir, "research.md")).toBe(own);
      expect(complete(dir)).toEqual([]);
      expect(read(dir, "research.md")).toContain(`companies match.\n${words}\n\n### Audience resolution`);
      expect(validate(dir)).toEqual([]);
    }
  });
});

describe("where the rows go in research.md", () => {
  const BLOCK = "### Audience resolution: source (companies)\n- target: all records · expected 3\n- **chosen** 1. new: new audience from the target cut · expected 3";
  /** Places the block, and checks a second run changes nothing and taking it back gives the same bytes. */
  const place = (text: string) => {
    const out = placeResolutionBlock(text, BLOCK);
    if (out !== null) {
      expect(placeResolutionBlock(out, BLOCK)).toBe(out);
      expect(removeResolutionBlock(out, BLOCK)).toBe(text);
    }
    return out;
  };

  test("at the end of the section, leaving the rest alone", () => {
    expect(place("## Existing data\n- a  \n\n\n## Risks\n- r")).toBe(`## Existing data\n- a  \n\n${BLOCK}\n\n\n## Risks\n- r`);
    expect(place("## Existing data\n- a\n## Risks\n")).toBe(`## Existing data\n- a\n\n${BLOCK}\n## Risks\n`);
    expect(place("## Existing data\n- a")).toBe(`## Existing data\n- a\n\n${BLOCK}`);
  });

  test("the agent's own headings and rows stay, whatever they look like", () => {
    const own = "### Audience resolution: how I chose\nBy id, not name.\n- 1. reuse Old (audseg_1) 9 (+0 vs expected)\n- why not rank 1: y\n";
    expect(place(`## Existing data\n${own}\n## Risks\n`)).toBe(`## Existing data\n${own}\n${BLOCK}\n\n## Risks\n`);
  });

  test("line endings follow the file", () => {
    expect(place("## Existing data\r\n- a\r\n")).toBe(`## Existing data\r\n- a\r\n\r\n${BLOCK.replaceAll("\n", "\r\n")}\r\n`);
  });

  test("a # inside a code fence is no heading, and one quoted in a closed fence stays a quote", () => {
    const fence = "```bash\n# size the cut\ngw clay audiences list\n```";
    expect(place(`## Existing data\n${fence}\n\n## Risks\n`)).toBe(`## Existing data\n${fence}\n\n${BLOCK}\n\n## Risks\n`);
    const quote = "```md\n## Existing data\n- like this\n```";
    expect(place(`## Client context\n${quote}\n\n## Existing data\n- a\n`)).toBe(`## Client context\n${quote}\n\n## Existing data\n- a\n\n${BLOCK}\n`);
  });

  test("nowhere to put it: no heading, or a section the agent left empty", () => {
    expect(place("# Research\n- a\n")).toBeNull();
    expect(place("## Existing data\n\n## Risks\n- r\n")).toBeNull();
    const dir = folder(source({}), "# Research\n- a\n");
    expect(complete(dir)).toEqual([]);
    expect(read(dir, "research.md")).toBe("# Research\n- a\n");
    expect(validate(dir)).toEqual([expect.stringContaining('research.md doesn\'t carry the audience resolution from audiences.json. The engine writes it under "## Existing data"')]);
  });
});

test("the prompt's own example completes and validates as written", () => {
  const prompt = readFileSync(join(PACKAGE_ROOT, "prompts/stages/research.md"), "utf8");
  const blocks = [...prompt.matchAll(/^ *```json\n([\s\S]*?)^ *```$/gm)].map((m) => m[1]!);
  expect(blocks).toHaveLength(1);
  const example = JSON.parse(blocks[0]!) as { roles: Array<{ role: string; target: { items: Array<{ dataPath: string[] }> } }> };
  const [src, suppression] = example.roles;
  expect(src!.target.items.some((i) => i.dataPath[0] === "opportunity")).toBe(true); // a nested-field condition
  // The inventory the example describes: a near miss for source, and the exact suppression list it chooses.
  const facts = inventory([saved("audseg_wins", "All wins", and(src!.target.items[1]), 300), saved("audseg_example1", "Do not contact", suppression!.target, 31)]);
  const dir = folder(blocks[0]!);
  expect(complete(dir, facts)).toEqual([]);
  expect(validate(dir, facts)).toEqual([]);
  const done = AudienceResolutionSchema.parse(JSON.parse(read(dir, "audiences.json")));
  expect(done.roles.map((r) => [r.role, r.chosen, r.candidates.map((c) => c.verdict)])).toEqual([["source", "new", ["remix", "new"]], ["suppression", "audseg_example1", ["reuse", "new"]]]);
  expect(read(dir, "research.md")).toContain(renderAudienceResolution(done));
});
