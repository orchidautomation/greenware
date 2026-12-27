/**
 * The list of play files gw puts in git by itself (src/core/play-files.ts, ORCHID-753). It names files exactly, so a new
 * file that gw or a stage writes has to be added. These tests run whole plays and fail when one was forgotten, which would
 * otherwise show as "Greenware didn't write it" on a file it did write.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { ARTIFACTS } from "../src/cli/views.ts";
import { advance } from "../src/core/engine.ts";
import { decideGate } from "../src/core/gates.ts";
import { pipelineFor } from "../src/core/pipeline.ts";
import { createPlay, loadPlay, playDir, type PlayRef } from "../src/core/play.ts";
import { playFileKind } from "../src/core/play-files.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { Deliverable } from "../src/core/schemas.ts";
import { ENGINE_OWNED_PLAY_FILES } from "../src/runner/stage-policy.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { tempFactory, type TempFactory, wsFacts } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
afterEach(() => t?.cleanup());

const filesIn = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((x) => !x.isDirectory()).map((x) => relative(dir, join(x.parentPath, x.name)));
const loose = (paths: Iterable<string>) => [...paths].filter((x) => playFileKind(x) === "loose");

/** Runs a play to its end and gives every file seen in its folder after each step. A person sends each gate back once first. */
async function wholePlay(kind: string): Promise<{ ref: PlayRef; seen: Set<string> }> {
  t = tempFactory({ gold: true });
  if (kind === "function" || kind === "routine") writeFileSync(join(t.f.root, "clients/acme/workspace.json"), JSON.stringify(wsFacts({ audiencesAvailable: false })));
  const ref = createPlay(t.f, "acme", "lookalikes off the last 45 days of closed-won", { id: "p-01" });
  const runner = new ScriptedRunner(kind);
  const seen = new Set<string>();
  const sentBack = new Set<string>();
  for (let i = 0; i < 20; i++) {
    const p = await advance(t.f, ref, { runner });
    for (const x of filesIn(playDir(t.f, ref))) seen.add(x);
    if (p.status === "waiting_human" && p.stage === "clarify") acceptAllDefaults(t.f, ref);
    else if (p.status === "gate") {
      const gate = p.stage === "gate_a" ? "A" : "B";
      const back = !sentBack.has(gate);
      sentBack.add(gate);
      decideGate(t.f, ref, back ? { gate, decision: "rejected", comment: "Look at the filter again" } : { gate, decision: "approved", comment: "", ...(gate === "B" ? { acceptUnverified: "The fixture's holdout is unverified", ...(kind === "lookalikes" ? { ackNoStandards: true } : {}) } : {}) });
    } else break;
    for (const x of filesIn(playDir(t.f, ref))) seen.add(x);
  }
  return { ref, seen };
}

for (const [kind, end] of [["lookalikes", "document"], ["function", "publish"], ["routine", "publish"], ["segment", "gate_a"], ["search", "publish"]] as const) {
  test(`every file a whole ${kind} play writes is on the list of what is sent or of what stays`, async () => {
    const { ref, seen } = await wholePlay(kind);
    const p = loadPlay(t.f, ref);
    expect(`${p.stage} ${p.status}: ${p.statusMessage ?? ""}`).toStartWith(`${end} done`);
    for (const s of pipelineFor(p.deliverable)) for (const x of s.outputs) expect(seen).toContain(x);
    expect(loose(seen)).toEqual([]);
    // The two lists aren't one: what holds client rows stays.
    expect(playFileKind("state.json")).toBe("saved");
    for (const x of seen) if (/rows|results|^evidence|^\./.test(x)) expect(`${x}: ${playFileKind(x)}`).toBe(`${x}: kept here`);
  });
}

test("every play file the code names is on one of the lists too", () => {
  const src = join(import.meta.dir, "../src");
  const named = filesIn(src).filter((x) => x.endsWith(".ts")).flatMap((x) => [...readFileSync(join(src, x), "utf8").matchAll(/playDir\([^()]*\), "([^"]+\.[a-z]+)"/g)].map((m) => m[1]!));
  expect(named.length).toBeGreaterThan(30);
  expect(loose(new Set(named))).toEqual([]);
  expect(loose(ENGINE_OWNED_PLAY_FILES.filter((x) => !x.includes("*")))).toEqual([]);
  expect(loose(ARTIFACTS)).toEqual([]);
  for (const kind of Deliverable.options) expect(loose(pipelineFor(kind).flatMap((s) => s.outputs))).toEqual([]);
});
