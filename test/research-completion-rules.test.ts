import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { completeAudienceResolution, placeResolutionBlock, renderAudienceResolution, validateAudienceResolution } from "../src/core/audience-resolution.ts";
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
    const wrong = ['audiences.json: source calls audseg_us ("US companies") "reuse", but its saved filter makes it "remix" (missing: industry Equal "Software"). Choose it knowing that and leave verdict out, or choose another'];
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
    const row = '- **chosen** 1. remix US companies (audseg_us) 21,400 (+16,600 vs expected) · missing: industry Equal "Software" · why: the workflow filters industry itself\n';
    expect(read(dir, "research.md")).toContain(row);
    expect(validate(dir, facts)).toEqual([]);
    const once = read(dir, "research.md");
    expect(complete(dir, facts)).toEqual([]);
    expect(read(dir, "research.md")).toBe(once);
  });

  test("the validator refuses a resolution heading or choice the engine didn't write for this file", () => {
    const dir = folder([SOURCE]);
    expect(complete(dir)).toEqual([]);
    const good = read(dir, "research.md");
    const stale = "- **chosen** 1. reuse Old list (audseg_old) 9 (+0 vs expected)";
    const dup = "### Audience resolution: source (companies)";
    for (const line of [stale, dup, "### Audience resolution: suppression (people)"]) {
      writeFileSync(join(dir, "research.md"), `${good}\n${line}\n`);
      expect(validate(dir)).toEqual([expect.stringContaining(`research.md has audience-resolution lines the engine didn't write for this audiences.json: ${JSON.stringify(line)}`)]);
      writeFileSync(join(dir, "research.md"), `${good}\n\`\`\`\n${line}\n\`\`\`\n`); // quoted, not claimed
      expect(validate(dir)).toEqual([]);
      writeFileSync(join(dir, "research.md"), `${good}\n${line}\n`);
      expect(complete(dir)).toEqual([]); // the engine repairs it without the agent
      expect(validate(dir)).toEqual([]);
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

describe("where the rows go in research.md", () => {
  const BLOCK = "### Audience resolution: source (companies)\n- target: all records · expected 3\n- **chosen** 1. new: new audience from the target cut · expected 3";
  const OLD = "### Audience resolution: source (companies)\n- target: x · expected 9\n- 1. reuse Old (audseg_1) 9\n- why not rank 1: y";
  /** Places the block, and checks a second run changes nothing. */
  const place = (text: string) => {
    const out = placeResolutionBlock(text, BLOCK);
    if (out !== null) expect(placeResolutionBlock(out, BLOCK)).toBe(out);
    return out;
  };

  test("at the end of the section, leaving the rest alone", () => {
    expect(place("## Existing data\n- a  \n\n\n## Risks\n- r")).toBe(`## Existing data\n- a  \n\n${BLOCK}\n\n\n## Risks\n- r`);
    expect(place("## Existing data\n- a\n## Risks\n")).toBe(`## Existing data\n- a\n\n${BLOCK}\n\n## Risks\n`);
    expect(place("## Existing data\n- a")).toBe(`## Existing data\n- a\n\n${BLOCK}\n`);
  });

  test("in place of an earlier block, keeping what the agent wrote around and under it", () => {
    expect(place(`## Existing data\n- a\n\n${OLD}\n- note: checked by id\n\nmore\n\n## Risks\n`)).toBe(`## Existing data\n- a\n\n${BLOCK}\n- note: checked by id\n\nmore\n\n## Risks\n`);
    expect(place(`## Existing data\n${OLD}\n\n${OLD.replace("source", "suppression")}\n`)).toBe(`## Existing data\n${BLOCK}\n`);
    // One left in another section moves; there is never a second, contradicting copy.
    expect(place(`## Client context\n${OLD}\n\n## Existing data\n- a\n`)).toBe(`## Client context\n\n## Existing data\n- a\n\n${BLOCK}\n`);
  });

  test("the whole earlier block goes, however it was spaced or wrapped, and the agent's words stay", () => {
    const [h, target, chosen, why] = ["### Audience resolution: source (companies)", '- target: country Equal "US" AND industry Equal "Software" · expected 9', "- **chosen** 1. reuse Old (audseg_1) 9 (+0 vs expected)", "- why not rank 1: y"];
    const other = '- 2. remix Older (audseg_2) 90 (+81 vs expected) · missing: industry Equal "Software"';
    const done = (rest = "") => `## Existing data\n- a\n\n${BLOCK}\n${rest}\n## Risks\n- r\n`;
    const from = (body: string) => place(`## Existing data\n- a\n\n${body}\n\n## Risks\n- r\n`);
    expect(from([h, "", target, "", chosen, "", other].join("\n"))).toBe(done());
    expect(from([h, "I sized both by id.", "", target, chosen, other].join("\n"))).toBe(done("\nI sized both by id.\n\n"));
    expect(from([h, target, "Then I looked at the ids.", "", chosen, why].join("\n"))).toBe(done("\nThen I looked at the ids.\n\n"));
    // Rows wrapped at different points.
    expect(from([h, '- target: country Equal "US" AND', '  industry Equal "Software" · expected 9', "- **chosen** 1. reuse Old", "  (audseg_1) 9 (+0 vs expected)", "- 2. remix Older (audseg_2) 90 (+81 vs expected) · missing: industry", '  Equal "Software"'].join("\n"))).toBe(done());
    // A note under a row, a note after one, and a list that only looks like one.
    expect(from([h, chosen, "  I checked this by id.", `${other.split(" · ")[0]} - counted twice`, "- 1. new accounts go to AEs"].join("\n"))).toBe(done("\n  I checked this by id.\n- counted twice\n- 1. new accounts go to AEs\n"));
    // A choice moved under another heading would contradict the new one.
    expect(from(["### Notes", "- b", chosen].join("\n"))).toBe(`## Existing data\n- a\n\n### Notes\n- b\n\n${BLOCK}\n\n## Risks\n- r\n`);
  });

  test("a heading of the agent's own is not the engine's", () => {
    const own = "### Audience resolution: how I chose\nBy id, not name.\n";
    expect(place(`## Existing data\n${own}\n## Risks\n`)).toBe(`## Existing data\n${own}\n${BLOCK}\n\n## Risks\n`);
  });

  test("a heading quoted in a closed fence stays a quote", () => {
    const quote = "```md\n## Existing data\n- like this\n```";
    expect(place(`## Client context\n${quote}\n\n## Existing data\n- a\n`)).toBe(`## Client context\n${quote}\n\n## Existing data\n- a\n\n${BLOCK}\n`);
  });

  test("line endings follow the file", () => {
    expect(place("## Existing data\r\n- a\r\n")).toBe(`## Existing data\r\n- a\r\n\r\n${BLOCK.replaceAll("\n", "\r\n")}\r\n`);
  });

  test("a # inside a code fence is no heading", () => {
    const fence = "```bash\n# size the cut\ngw clay audiences list\n```";
    expect(place(`## Existing data\n${fence}\n\n## Risks\n`)).toBe(`## Existing data\n${fence}\n\n${BLOCK}\n\n## Risks\n`);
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
