import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { resolveBlueprints } from "../src/core/blueprints.ts";
import { pipelineFor, type StageDef } from "../src/core/pipeline.ts";
import { createPlay } from "../src/core/play.ts";
import { Deliverable } from "../src/core/schemas.ts";
import { insertToolText, PROMPTS_DIR, renderStagePrompt, renderTemplate } from "../src/runner/prompt.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// The tool wording in the shared stage prompt comes from prompts/tools/<harness>/ (ORCHID-705).
//
// The stored copy (__snapshots__/prompt-tools.test.ts.snap) is what Claude Code is sent, so moving wording between
// files can't change it unnoticed. It holds the shared part once and each stage's own part once. After a prompt edit
// you meant to make, refresh it and review its diff with the edit:
//
//   bun test ./test/prompt-tools.test.ts -u

let t: TempFactory;
afterEach(() => t?.cleanup());

/** Every stage an agent runs, for every kind of play. */
const STAGES = Deliverable.options.flatMap((kind) =>
  pipelineFor(kind).flatMap((def) => (def.prompt ? [{ kind, def, file: def.prompt }] : [])));

/** Where a stage's own part starts, after the shared part. */
const BODY = "\n\n## Your job: ";

/** The prompt for one stage of a fixed play, with this machine's paths and the shipped blueprint list replaced. */
function rendered(kind: Deliverable, def: StageDef): string {
  t = tempFactory();
  try {
    const play = { ...createPlay(t.f, "acme", "lookalikes off closed-won", { id: "fixed" }), deliverable: kind, blueprint: "lookalikes" };
    return renderStagePrompt(t.f, play, def.id, [])
      .replaceAll(t.f.root, "<factory>")
      .replaceAll(PACKAGE_ROOT, "<package>")
      .replaceAll(resolveBlueprints(t.f.root).map((b) => b.id).join(", "), "<blueprints>");
  } finally {
    t.cleanup();
  }
}

/** The shared part with the two values that differ by stage replaced; each must be there exactly once. */
function sharedPart(text: string, def: StageDef): string {
  return [
    [`# Greenware · ${def.title} stage · `, "# Greenware · <stage> stage · "],
    [`command classes: **${def.clay.join(", ")}**.`, "command classes: **<classes>**."],
  ].reduce((out, [from, to]) => {
    expect(out.split(from!)).toHaveLength(2);
    return out.replace(from!, () => to!);
  }, text);
}

test("every stage's prompt for Claude Code matches the stored copy", () => {
  const shared = new Set<string>();
  const bodies = new Map<string, Set<string>>();
  for (const { kind, def, file } of STAGES) {
    const parts = rendered(kind, def).split(BODY);
    expect(parts).toHaveLength(2);
    shared.add(sharedPart(parts[0]!, def));
    bodies.set(file, (bodies.get(file) ?? new Set()).add(parts[1]!));
  }
  expect(shared.size).toBe(1);
  expect([...shared][0]).toMatchSnapshot("shared part");
  for (const [file, texts] of bodies) {
    expect(texts.size).toBe(1);
    expect([...texts][0]).toMatchSnapshot(file);
  }
});

/**
 * A Claude Code tool named as a tool. Glob, Grep, Bash and WebFetch are never ordinary words here. Read, Write and
 * Edit are, so they count only in code marks, before "tool(s)" or "call(s)", in a list of tools, or after a word like
 * "the" or "use"; "Write to Audiences" is a Clay node.
 */
const TOOL_NAMES = [
  /\b(?:Glob|Grep|Bash|WebFetch)\b/,
  /`(?:Read|Write|Edit)(?:\([^`]*\))?`/,
  /\b(?:Read|Write|Edit)\b(?=,? (?:and |or )?(?:Read|Write|Edit)\b| (?:tool|call)s?\b)/,
  /\b(?:[Tt]he|[Aa]n?|[Yy]our|[Ww]ith|[Vv]ia|[Uu]s(?:e|ing)) (?:Read|Write|Edit)\b(?! to Audiences)/,
];
const toolLines = (text: string) => text.split("\n").filter((l) => TOOL_NAMES.some((re) => re.test(l)));

test("no stage prompt names a Claude Code tool", () => {
  const files = readdirSync(PROMPTS_DIR).filter((f) => f.endsWith(".md"));
  expect(files).toContain("_common.md");
  expect(files.flatMap((f) => toolLines(readFileSync(join(PROMPTS_DIR, f), "utf8")).map((l) => `${f}: ${l}`))).toEqual([]);
});

test("the tool-name check catches tool wording and leaves ordinary words and Clay's own names alone", () => {
  const named = [
    "to keep a response, save it with the Write tool.",
    "Use Read for files.",
    "Read, Write and Edit work on absolute paths.",
    "Save it with `Write`.",
    "(several Bash calls in one message)",
    "Raw `clay`, `curl` and WebFetch are blocked.",
  ];
  expect(toolLines(named.join("\n"))).toEqual(named);
  expect(toolLines([
    "1. Read `plan.md` and write the file.",
    "Write each output file once.",
    "use no `gw clay audiences` command and no Write to Audiences node.",
    "- Write switch: `Production`=true",
  ].join("\n"))).toEqual([]);
});

test("a harness without tool files fails, naming the missing file", () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won");
  expect(() => renderStagePrompt(t.f, play, "decompose", [], undefined, "missing")).toThrow(join("prompts", "tools", "missing", "tool-guide.md"));
  expect(renderStagePrompt(t.f, play, "decompose", [], undefined, "claude")).toBe(renderStagePrompt(t.f, play, "decompose", []));
});

test("another harness's wording replaces Claude's, is taken literally and may use the prompt's own values", () => {
  const dir = mkdtempSync(join(tmpdir(), "gw-tools-"));
  try {
    mkdirSync(join(dir, "other"));
    writeFileSync(join(dir, "other", "tool-guide.md"), "- Files: read_file in {{playDir}}, never $& or $1.\n");
    writeFileSync(join(dir, "other", "parallel-calls.md"), "several shell calls at once\n");
    const text = "{{toolGuide}}\n({{parallelCalls}}) {{blockedTools}}";
    expect(() => insertToolText(text, "other", dir)).toThrow(join("other", "blocked-tools.md"));
    writeFileSync(join(dir, "other", "blocked-tools.md"), "Raw `clay` is blocked.\n");
    expect(renderTemplate(insertToolText(text, "other", dir), { playDir: "/plays/x" }))
      .toBe("- Files: read_file in /plays/x, never $& or $1.\n(several shell calls at once) Raw `clay` is blocked.");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("whoever decides where a deal fact comes from is told that Look up in Audiences never returns deals, and what does", () => {
  const read = (path: string) => readFileSync(join(PACKAGE_ROOT, path), "utf8");
  const mechanics = read("knowledge/synthesis/01-clay-workflows-mechanics.md");
  const section = mechanics.slice(mechanics.indexOf("### 2.3a "), mechanics.indexOf("\n### ", mechanics.indexOf("### 2.3a ") + 5));
  for (const said of ["never tells a step about deals", "`fields`, `signals`, `related_ids` and `connectedSources`", "opportunities.exists", "company field", "account agent", "read-only Salesforce query", "question at Clarify or an open decision at Gate A"]) expect(section).toContain(said);
  // Clarify asks for the place, Research names it, Plan uses it: each says so in its own prompt.
  for (const stage of ["plan", "research"]) expect([stage, read(`prompts/stages/${stage}.md`)]).toEqual([stage, expect.stringMatching(/Look up in Audiences never returns deals/)]);
  expect(read("prompts/stages/clarify.md")).toContain("A decision that needs a deal fact");
  // The two files a planner opens for the action itself point there.
  for (const path of ["knowledge/synthesis/03-workflow-blueprints.md", "knowledge/synthesis/06-requirement-keys.md"]) expect([path, read(path)]).toEqual([path, expect.stringMatching(/[Nn]ever returns deals \(01 §2\.3a\)/)]);
});
