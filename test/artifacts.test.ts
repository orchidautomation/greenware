import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SHARED_ARTIFACTS, sharedArtifactStamps, stageArtifactErrors, writeArtifact } from "../src/core/artifacts.ts";
import { advance } from "../src/core/engine.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { tempFactory, type TempFactory } from "./helpers.ts";

let t: TempFactory | undefined;
let scratch: string | undefined;
afterEach(() => {
  t?.cleanup();
  t = undefined;
  if (scratch) rmSync(scratch, { recursive: true, force: true });
  scratch = undefined;
});
const scripted = new ScriptedRunner("lookalikes");
const ROOT = join(import.meta.dir, "..");

async function gateA() {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "p1" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  return ref;
}

/** The 2026-12-11 shape: a contract whose second assertion says "waived". */
function waived(contract: { assertions: { status?: string }[] }) {
  contract.assertions[1]!.status = "waived";
  return contract;
}

test("the writer refuses a contract with a status its readers reject, names the field and the fix, and writes nothing", async () => {
  const ref = await gateA();
  const dir = playDir(t!.f, ref);
  const before = readFileSync(join(dir, "contract.json"), "utf8");
  const bad = waived(JSON.parse(before));
  expect(() => writeArtifact(dir, "contract.json", bad)).toThrow(/assertions\.1\.status: .*--waive-gold "<reason>"/);
  expect(() => writeArtifact(dir, "contract.json", bad)).toThrow(/leave A2 pending/);
  expect(readFileSync(join(dir, "contract.json"), "utf8")).toBe(before);
  // A valid value goes through.
  writeArtifact(dir, "contract.json", JSON.parse(before));
});

test("a stage that writes an artifact in a shape its readers reject can't succeed: it retries with the error, then stops", async () => {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "p1" });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  // Plan's agent marks A2 waived in contract.json, as a replan did on 2026-12-11.
  const runner: Runner = {
    name: "waives",
    runStage: async (ctx) => {
      const r = await scripted.runStage(ctx);
      if (ctx.stage === "plan") {
        const path = join(ctx.dir, "contract.json");
        writeFileSync(path, JSON.stringify(waived(JSON.parse(readFileSync(path, "utf8"))), null, 2));
      }
      return r;
    },
  };
  const play = await advance(t.f, ref, { runner });
  const plans = play.attempts.filter((a) => a.stage === "plan");
  expect(plans.map((a) => a.outcome)).toEqual(["flawed", "flawed"]);
  for (const a of plans) {
    expect(a.errors.join("\n")).toContain("contract.json: assertions.1.status");
    expect(a.errors.join("\n")).toContain("--waive-gold");
  }
  expect(play).toMatchObject({ stage: "plan", status: "manual" });
});

test("only what the attempt wrote is judged: an older play's untouched artifact doesn't fail the stage", () => {
  scratch = mkdtempSync(join(tmpdir(), "gw-artifacts-"));
  // A contract.json in a shape today's schema rejects (as from an older gw), which the stage never touches.
  writeFileSync(join(scratch, "contract.json"), JSON.stringify({ nonsense: true }));
  const before = sharedArtifactStamps(scratch);
  expect(stageArtifactErrors(scratch, before)).toEqual([]);
  // The stage writes a broken build.json, and rewrites contract.json in another bad shape: both are its writes.
  writeFileSync(join(scratch, "build.json"), "{ not json");
  writeFileSync(join(scratch, "contract.json"), JSON.stringify({ nonsense: 1 }));
  const errors = stageArtifactErrors(scratch, before);
  expect(errors.some((e) => e.startsWith("build.json was written by this stage but isn't valid JSON"))).toBe(true);
  expect(errors.some((e) => e.startsWith("contract.json: "))).toBe(true);
});

test("engine code writes the shared artifacts only through the one writer", () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((n) => {
      const p = join(dir, n);
      return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
    });
  const names = SHARED_ARTIFACTS.map((n) => n.replace(".", "\\."));
  const direct = new RegExp(`\\b(writeJson|writeAtomic|writeFileSync)\\([^\\n]*(${names.join("|")}|questionsPath\\()`);
  const offenders = [...files(join(ROOT, "src", "core")), ...files(join(ROOT, "src", "cli"))]
    .filter((p) => !p.endsWith(join("core", "artifacts.ts")))
    .flatMap((p) => readFileSync(p, "utf8").split("\n").map((line, i) => ({ p, i, line })))
    .filter((x) => direct.test(x.line))
    .map((x) => `${x.p.slice(ROOT.length + 1)}:${x.i + 1}`);
  expect(offenders).toEqual([]);
});
