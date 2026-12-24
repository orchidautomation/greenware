import { afterEach, expect, test } from "bun:test";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { resolveBlueprints } from "../src/core/blueprints.ts";
import { pipelineFor, type StageDef } from "../src/core/pipeline.ts";
import { createPlay } from "../src/core/play.ts";
import { Deliverable } from "../src/core/schemas.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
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
