import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { prepareStageContext } from "../src/core/context.ts";
import { advance } from "../src/core/engine.ts";
import { clientDir } from "../src/core/factory.ts";
import { createPlay } from "../src/core/play.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

test("the stage context snapshot has client files and knowledge but never holdouts, Clay logins or the ledger", () => {
  t = tempFactory();
  const c = clientDir(t.f, "acme");
  writeFileSync(join(c, "gold", "closed_won.csv"), "domain\nsecret.com\n");
  mkdirSync(join(c, ".clay"), { recursive: true });
  writeFileSync(join(c, ".clay", "token"), "x");
  writeFileSync(join(c, "ledger.jsonl"), "{}\n");
  writeFileSync(join(c, "icp.md"), "# ICP\n");
  const play = createPlay(t.f, "acme", "lookalikes");
  const d = prepareStageContext(t.f, play);
  expect(existsSync(join(d.client, "CLAUDE.md"))).toBe(true);
  expect(existsSync(join(d.client, "icp.md"))).toBe(true);
  expect(existsSync(join(d.client, "gold"))).toBe(false);
  expect(existsSync(join(d.client, ".clay"))).toBe(false);
  expect(existsSync(join(d.client, "ledger.jsonl"))).toBe(false);
  expect(existsSync(join(d.knowledge, "01-clay-workflows-mechanics.md"))).toBe(true);
  expect(existsSync(join(d.blueprints, "lookalikes", "blueprint.md"))).toBe(true);
});

test("stage prompts point at the in-play snapshot and agents get no extra directories", async () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes");
  let seen: StageContext | undefined;
  const runner: Runner = { name: "spy", runStage: async (ctx) => ((seen = ctx), { ok: false, error: "stop" }) };
  await advance(t.f, play, { runner });
  expect(seen!.readDirs).toEqual([]);
  expect(seen!.prompt).toContain(join(seen!.dir, ".greenware", "context", "client", "CLAUDE.md"));
  expect(seen!.prompt).not.toContain(`${clientDir(t.f, "acme")}/CLAUDE.md`);
});

test("a Clay login kept in a custom folder inside the client dir is never copied into stage context", () => {
  t = tempFactory();
  const c = clientDir(t.f, "acme");
  const cfgPath = join(c, "client.yaml");
  writeFileSync(cfgPath, readFileSync(cfgPath, "utf8").replace(/clayConfigHome: .*/, "clayConfigHome: clay-login"));
  mkdirSync(join(c, "clay-login", "clay"), { recursive: true });
  writeFileSync(join(c, "clay-login", "clay", "config.json"), '{"token":"secret"}');
  const d = prepareStageContext(t.f, createPlay(t.f, "acme", "lookalikes"));
  expect(existsSync(join(d.client, "clay-login"))).toBe(false);
  expect(existsSync(join(d.client, "CLAUDE.md"))).toBe(true);
});
