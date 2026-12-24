import { afterEach, expect, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { factoryBlueprintsDir, PACKAGE_BLUEPRINTS_DIR, readBlueprintSnapshot, resolveBlueprints, snapshotBlueprints } from "../src/core/blueprints.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { advance } from "../src/core/engine.ts";
import { initFactory } from "../src/core/factory.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { validateStage } from "../src/core/validate.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const SHIPPED = readFileSync(join(PACKAGE_BLUEPRINTS_DIR, "lookalikes", "blueprint.md"), "utf8");

let t: TempFactory;
let other: TempFactory | undefined;
afterEach(() => {
  t?.cleanup();
  other?.cleanup();
  other = undefined;
});

function addBlueprint(root: string, id: string, body: string): void {
  mkdirSync(join(factoryBlueprintsDir(root), id), { recursive: true });
  writeFileSync(join(factoryBlueprintsDir(root), id, "blueprint.md"), body);
}

test("the resolver: shipped blueprints, plus the factory's own; a factory id equal to a shipped one replaces it", () => {
  t = tempFactory();
  expect(resolveBlueprints(t.f.root).find((b) => b.id === "lookalikes")).toMatchObject({ source: "package", overrides: false, title: "closed-won lookalikes" });
  addBlueprint(t.f.root, "renewal-risk", "# Blueprint: renewal risk watch (`renewal-risk`)\n\nBody.\n");
  addBlueprint(t.f.root, "lookalikes", "# Blueprint: our own lookalikes (`lookalikes`)\n");
  mkdirSync(join(factoryBlueprintsDir(t.f.root), "notes")); // no blueprint.md: not a blueprint
  mkdirSync(join(factoryBlueprintsDir(t.f.root), ".drafts", "x"), { recursive: true });
  writeFileSync(join(factoryBlueprintsDir(t.f.root), ".drafts", "blueprint.md"), "# hidden\n");
  const set = resolveBlueprints(t.f.root);
  expect(set.map((b) => b.id)).toEqual([...resolveBlueprints(null).map((b) => b.id), "renewal-risk"].sort());
  expect(set.find((b) => b.id === "renewal-risk")).toMatchObject({ source: "factory", overrides: false, title: "renewal risk watch" });
  expect(set.find((b) => b.id === "lookalikes")).toMatchObject({ source: "factory", overrides: true, title: "our own lookalikes", dir: join(factoryBlueprintsDir(t.f.root), "lookalikes") });
  // No factory: the shipped set, untouched.
  expect(resolveBlueprints(null).find((b) => b.id === "lookalikes")).toMatchObject({ source: "package" });
});

test("a factory lookalikes replaces the shipped one in that factory's play snapshots only, and the snapshot records the source", () => {
  t = tempFactory();
  other = tempFactory();
  addBlueprint(t.f.root, "lookalikes", "# Blueprint: our own lookalikes (`lookalikes`)\n\nAgency rules.\n");
  const ours = prepareStageContext(t.f, loadPlay(t.f, createPlay(t.f, "acme", "lookalikes off closed-won")));
  expect(readFileSync(join(ours.blueprints, "lookalikes", "blueprint.md"), "utf8")).toContain("Agency rules.");
  expect(readBlueprintSnapshot(ours.blueprints)?.find((b) => b.id === "lookalikes")).toEqual({ id: "lookalikes", title: "our own lookalikes", source: "factory", overrides: true });
  const theirs = prepareStageContext(other.f, loadPlay(other.f, createPlay(other.f, "acme", "lookalikes off closed-won")));
  expect(readFileSync(join(theirs.blueprints, "lookalikes", "blueprint.md"), "utf8")).toBe(SHIPPED);
  expect(readBlueprintSnapshot(theirs.blueprints)?.find((b) => b.id === "lookalikes")).toMatchObject({ source: "package", overrides: false });
  // The shipped folder itself is never written.
  expect(readFileSync(join(PACKAGE_BLUEPRINTS_DIR, "lookalikes", "blueprint.md"), "utf8")).toBe(SHIPPED);
});

test("a snapshot copies a factory blueprint's symlinked file as content, never as a link out of the play", () => {
  t = tempFactory();
  addBlueprint(t.f.root, "renewal-risk", "# Blueprint: renewal risk (`renewal-risk`)\n\nRead [the notes](notes.md) first.\n");
  const outside = join(t.f.root, "outside.md");
  writeFileSync(outside, "shared notes\n");
  Bun.spawnSync(["ln", "-s", outside, join(factoryBlueprintsDir(t.f.root), "renewal-risk", "notes.md")]);
  const dest = join(t.f.root, "snap");
  snapshotBlueprints(t.f.root, dest);
  const copied = join(dest, "renewal-risk", "notes.md");
  expect(readFileSync(copied, "utf8")).toBe("shared notes\n");
  expect(Bun.spawnSync(["test", "-L", copied]).exitCode).toBe(1);
});

test("a twin play whose idea matches a factory-only blueprint gets that id from Decompose and passes validation", async () => {
  t = tempFactory();
  addBlueprint(t.f.root, "renewal-risk", "# Blueprint: renewal risk watch (`renewal-risk`)\n\n**Matches ideas like:** \"flag accounts at renewal risk\".\n");
  const ref = createPlay(t.f, "acme", "flag accounts at renewal risk and route them to the CSM");
  let prompt = "";
  // A Decompose agent: reads the blueprint list its prompt names and the snapshot it was given, then writes
  // the recorded lookalikes breakdown with the blueprint it matched.
  const runner: Runner = {
    name: "decompose-spy",
    runStage: async (ctx) => {
      if (ctx.stage !== "decompose") return { ok: false, error: "stop after decompose" };
      prompt = ctx.prompt;
      const snapshot = join(ctx.dir, ".greenware", "context", "blueprints");
      expect(existsSync(join(snapshot, "renewal-risk", "blueprint.md"))).toBe(true);
      cpSync(join(SCRIPTED_DIR, "lookalikes", "decompose"), ctx.dir, { recursive: true });
      const file = join(ctx.dir, "breakdown.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), blueprint: "renewal-risk" }, null, 2));
      return { ok: true };
    },
  };
  const play = await advance(t.f, ref, { runner, maxSteps: 1 });
  expect(prompt).toContain("renewal-risk");
  expect(play.blueprint).toBe("renewal-risk");
  expect(play.stage).not.toBe("decompose");
  expect(validateStage("decompose", playDir(t.f, ref), t.f.config)).toEqual([]);
  expect(readBlueprintSnapshot(join(playDir(t.f, ref), ".greenware", "context", "blueprints"))?.find((b) => b.id === "renewal-risk")).toMatchObject({ source: "factory" });
});

test("Decompose validation: without a snapshot it checks the factory's set; an unknown id still fails and names what exists", () => {
  t = tempFactory();
  addBlueprint(t.f.root, "renewal-risk", "# Blueprint: renewal risk (`renewal-risk`)\n");
  const ref = createPlay(t.f, "acme", "x", { id: "p1" });
  const dir = playDir(t.f, ref);
  cpSync(join(SCRIPTED_DIR, "lookalikes", "decompose"), dir, { recursive: true });
  const set = (id: string) => {
    const file = join(dir, "breakdown.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), blueprint: id }, null, 2));
  };
  set("renewal-risk");
  expect(validateStage("decompose", dir, t.f.config)).toEqual([]);
  set("renewal-risks");
  expect(validateStage("decompose", dir, t.f.config)[0]).toContain('blueprint "renewal-risks" has no folder under blueprints/');
  expect(validateStage("decompose", dir, t.f.config)[0]).toContain("renewal-risk");
});

test("gw blueprints lists both sources and marks an override; --json carries id, title, source and overrides", () => {
  t = tempFactory();
  addBlueprint(t.f.root, "renewal-risk", "# Blueprint: renewal risk watch (`renewal-risk`)\n");
  const run = (...args: string[]) => {
    const env: Record<string, string | undefined> = { ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" };
    for (const k of ["HERDR_ENV", "HERDR_BIN_PATH", "HERDR_SOCKET_PATH", "HERDR_PANE_ID", "HERDR_WORKSPACE_ID", "HERDR_TAB_ID"]) delete env[k];
    const r = Bun.spawnSync(["bun", MAIN, "blueprints", ...args], { env });
    return { code: r.exitCode, out: r.stdout.toString() };
  };
  const text = run();
  expect(text.code).toBe(0);
  expect(text.out).toMatch(/^lookalikes\s+shipped\s+0 plays\s+closed-won lookalikes$/m);
  expect(text.out).toMatch(/^renewal-risk\s+factory\s+0 plays\s+renewal risk watch$/m);
  addBlueprint(t.f.root, "lookalikes", "# Blueprint: our lookalikes (`lookalikes`)\n");
  expect(run().out).toMatch(/^lookalikes\s+factory, replaces shipped\s+0 plays\s+our lookalikes$/m);
  const json = JSON.parse(run("--json").out) as { factoryDir: string; blueprints: Array<Record<string, unknown>> };
  expect(json.factoryDir).toBe(factoryBlueprintsDir(t.f.root));
  expect(json.blueprints.find((b) => b.id === "lookalikes")).toMatchObject({ title: "our lookalikes", source: "factory", overrides: true });
  expect(json.blueprints.find((b) => b.id === "renewal-risk")).toMatchObject({ title: "renewal risk watch", source: "factory", overrides: false });
});

test("a new factory keeps blueprints/ in git (the factory .gitignore doesn't ignore it)", () => {
  const root = mkdtempSync(join(tmpdir(), "gw-bp-git-"));
  try {
    initFactory(root, { runner: "scripted", clay: "twin" });
    addBlueprint(root, "renewal-risk", "# Blueprint: renewal risk (`renewal-risk`)\n");
    Bun.spawnSync(["git", "-C", root, "init", "-q"]);
    const r = Bun.spawnSync(["git", "-C", root, "check-ignore", "-q", "blueprints/renewal-risk/blueprint.md"]);
    expect(r.exitCode).toBe(1); // 1: not ignored
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
