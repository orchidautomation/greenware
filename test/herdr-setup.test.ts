import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { herdrCommand, setupHerdr } from "../src/herdr/commands.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

const saved = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
const made: TempFactory[] = [];
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const t of made.splice(0)) t.cleanup();
});

function scratchHome(): string {
  const home = mkdtempSync(join(tmpdir(), "gw-herdr-setup-"));
  process.env.HOME = home;
  process.env.XDG_CONFIG_HOME = join(home, ".config");
  return home;
}

const factoryRoot = (home: string) => readFileSync(join(home, ".config", "herdr", "plugins", "config", "greenware", "factory-root"), "utf8");

test("gw herdr setup in a second factory says the popups and keys leave the first one, and how to switch back", async () => {
  const home = scratchHome();
  const a = tempFactory();
  const b = tempFactory();
  made.push(a, b);
  const first = await setupHerdr(a.f);
  expect(first.join("\n")).not.toContain("instead of");
  expect(factoryRoot(home)).toBe(a.f.root);

  const second = (await setupHerdr(b.f)).join("\n");
  expect(factoryRoot(home)).toBe(b.f.root);
  // One Herdr has one factory for its popups, board key and startup hook: moving it is said out loud.
  expect(second).toContain(`instead of ${a.f.root}`);
  expect(second).toContain(`gw herdr setup in ${a.f.root}`);

  // Running it again in the same factory moves nothing, so says nothing about it.
  expect((await setupHerdr(b.f)).join("\n")).not.toContain("instead of");
  expect(realpathSync(factoryRoot(home))).toBe(realpathSync(b.f.root));
});

test("gw herdr doctor says which factory Herdr's popups and keys open", async () => {
  scratchHome();
  const a = tempFactory();
  const b = tempFactory();
  made.push(a, b);
  const doctor = async (f: TempFactory["f"]) => {
    const log = console.log;
    const lines: string[] = [];
    console.log = (...x: unknown[]) => void lines.push(x.join(" "));
    try {
      await herdrCommand(f, "doctor", []);
    } finally {
      console.log = log;
    }
    return lines.join("\n");
  };
  expect(await doctor(a.f)).toContain("popups and keys open: no factory recorded (run gw herdr setup in your factory)");
  await setupHerdr(a.f);
  expect(await doctor(a.f)).toContain("popups and keys open: this factory");
  expect(await doctor(b.f)).toContain(`popups and keys open: ${a.f.root}, not this factory (gw herdr setup here switches them)`);
});
