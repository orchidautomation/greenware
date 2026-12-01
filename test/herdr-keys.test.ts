import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { keyLines } from "../src/herdr/commands.ts";
import { configBindings, GREENWARE_KEYS, keysSnippet, shadowedGreenwareKeys, takenKeys } from "../src/herdr/keys.ts";

const root = join(import.meta.dir, "..");
const cfg = "/home/x/.config/herdr/config.toml";

const projects = `[keys]
# goto = "prefix+u"
prefix = "ctrl+b"

[[keys.command]]
key = "prefix+a"
type = "plugin_action"
command = "herdr-projects.open-popup"
`;

const greenware = (key: string, action: string) => `
[[keys.command]]
key = "${key}"
type = "plugin_action"
command = "greenware.${action}"
`;

test("bindings are read from [keys] and [[keys.command]] in file order, comments ignored", () => {
  expect(configBindings(projects + greenware("prefix+a", "inbox"))).toEqual([
    { key: "ctrl+b", where: "keys.prefix" },
    { key: "prefix+a", where: "keys.command[0]", command: "herdr-projects.open-popup" },
    { key: "prefix+a", where: "keys.command[1]", command: "greenware.inbox" },
  ]);
});

test("a Greenware key behind another plugin's binding is named with what holds it and a free default", () => {
  const text = projects + greenware("prefix+i", "idea") + greenware("prefix+a", "inbox");
  expect(shadowedGreenwareKeys(text).map((s) => [s.binding.where, s.by.where])).toEqual([["keys.command[2]", "keys.command[0]"]]);
  const lines = keyLines(cfg, text);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("prefix+a for greenware.inbox does nothing: keys.command[0]");
  expect(lines[0]).toContain('change it to "prefix+u"');
  // A running Herdr only applies config.toml on reload; `herdr config check` alone leaves the key dead.
  expect(lines[0]).toContain("herdr server reload-config");
});

test("no warnings when Greenware's keys are clear", () => {
  const text = projects + GREENWARE_KEYS.map((k) => greenware(k.key, k.action)).join("");
  expect(keyLines(cfg, text)).toEqual([]);
});

test("the snippet for a config without Greenware keys leaves out taken keys and says so", () => {
  const text = projects.replace('"prefix+a"', '"prefix+u"');
  expect([...takenKeys(text).keys()]).toEqual(["ctrl+b", "prefix+u"]);
  const lines = keyLines(cfg, text);
  expect(lines[0]).toContain('command = "greenware.idea"');
  expect(lines[0]).not.toContain("greenware.inbox");
  expect(lines[1]).toContain("Left out prefix+u (answer questions): keys.command[0] already binds it");
  expect(keyLines(cfg, "")[0]).toContain(keysSnippet());
  expect(keyLines(cfg, "")[0]).toContain("herdr server reload-config");
});

test("Greenware's default keys clash with neither Herdr's defaults nor herdr-projects", () => {
  const keys = GREENWARE_KEYS.map((k) => k.key);
  expect(new Set(keys).size).toBe(keys.length);
  for (const used of ["prefix+a", "prefix+g", "prefix+q", "prefix+s", "prefix+w", "prefix+o", "prefix+e", "prefix+c"]) expect(keys).not.toContain(used);
});

test("install.sh and the example config bind the same keys as GREENWARE_KEYS", () => {
  const install = readFileSync(join(root, "scripts", "install.sh"), "utf8");
  for (const k of GREENWARE_KEYS) expect(install).toContain(`"${k.key.slice("prefix+".length)} ${k.action} ${k.description}"`);
  const example = configBindings(readFileSync(join(root, "examples", "herdr", "keys.toml"), "utf8"));
  expect(example.map((b) => [b.key, b.command])).toEqual(GREENWARE_KEYS.map((k) => [k.key, `greenware.${k.action}`]));
});
