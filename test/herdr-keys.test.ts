import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { addClient } from "../src/core/factory.ts";
import { createPlay, loadPlay, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults, loadQuestions, openQuestions } from "../src/core/questions.ts";
import { herdrCommand, keyLines } from "../src/herdr/commands.ts";
import { gatesPopup, ideaPopup, inboxPopup } from "../src/herdr/interactive.ts";
import { configBindings, envScope, FACTORY, GREENWARE_KEYS, keyContext, keyScope, keysSnippet, parseScope, SCOPE_ENV, scopeText, shadowedGreenwareKeys, takenKeys } from "../src/herdr/keys.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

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

// ORCHID-285: a key acts on where it was pressed (a play's tab, a client's workspace, or the whole factory).
describe("keys act on where you are", () => {
  setDefaultTimeout(60_000);
  const FAKE = join(import.meta.dir, "fake-herdr.ts");
  let t: TempFactory;
  const saved = { ...process.env };
  afterEach(() => {
    t?.cleanup();
    for (const k of ["HERDR_BIN_PATH", "FAKE_HERDR_LOG", "FAKE_HERDR_SCRIPT", "HERDR_PLUGIN_CONTEXT_JSON", SCOPE_ENV]) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  });
  const asker = (answers: string[]) => ({ question: async () => answers.shift() ?? null, close: () => {} });
  /** Everything a popup printed, colour stripped. */
  async function printed(fn: () => Promise<unknown>): Promise<string> {
    const spy = spyOn(console, "log").mockImplementation(() => {});
    try {
      await fn();
      return spy.mock.calls.map((c) => String(c[0] ?? "")).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
    } finally {
      spy.mockRestore();
    }
  }
  /** acme/p1 and acme/p2 and globex/g1, each advanced to its first stop, acme/p1 in Herdr tab w1:t2 of workspace w1. */
  async function plays(o: { gateA?: boolean } = {}) {
    t = tempFactory({ gold: o.gateA });
    addClient(t.f, { id: "globex", name: "Globex", clayWorkspaceId: "ws_demo2" });
    const refs = [createPlay(t.f, "acme", "lookalikes", { id: "p1" }), createPlay(t.f, "acme", "lookalikes", { id: "p2" }), createPlay(t.f, "globex", "lookalikes", { id: "g1" })];
    for (const r of refs) {
      const runner = new ScriptedRunner("lookalikes");
      await advance(t.f, r, { runner });
      if (o.gateA && r.client === "acme") {
        acceptAllDefaults(t.f, r);
        await advance(t.f, r, { runner });
      }
    }
    savePlay(t.f, { ...loadPlay(t.f, refs[0]!), herdr: { workspaceId: "w1", tabId: "w1:t2", viewerPaneId: "w1:p3" } });
    return refs;
  }
  const inP1 = { workspaceId: "w1", workspaceLabel: "gw:acme", tabId: "w1:t2", tabLabel: "p1" };
  const open = (ref: { client: string; id: string }) => openQuestions(loadQuestions(t.f, ref)!).length;

  test("a play's tab is that play, a gw:<client> workspace that client, anything else the factory", async () => {
    await plays();
    expect(keyScope(t.f, inP1)).toEqual({ kind: "play", client: "acme", play: "acme/p1" });
    expect(keyScope(t.f, { ...inP1, tabId: "w1:t9", tabLabel: "notes" })).toEqual({ kind: "client", client: "acme" });
    expect(keyScope(t.f, { workspaceId: "w4", workspaceLabel: "my-repo", tabId: "w4:t1" })).toEqual(FACTORY);
    expect(keyScope(t.f, { workspaceId: "w5", workspaceLabel: "gw:nobody" })).toEqual(FACTORY);
    expect(keyScope(t.f, null)).toEqual(FACTORY);
    // Herdr ids repeat across sessions: the same tab id in another client's workspace is not acme/p1.
    expect(keyScope(t.f, { ...inP1, workspaceLabel: "gw:globex", tabLabel: "g1" })).toEqual({ kind: "client", client: "globex" });
    expect(keyScope(t.f, { ...inP1, tabLabel: "renamed" })).toEqual({ kind: "client", client: "acme" });
  });

  test("Herdr's plugin context is read from HERDR_PLUGIN_CONTEXT_JSON; none or garbage is no context", () => {
    expect(keyContext({ HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ workspace_id: "w1", workspace_label: "gw:acme", tab_id: "w1:t2", tab_label: "p1", focused_pane_id: "w1:p3" }) })).toEqual(inP1);
    expect(keyContext({})).toBeNull();
    expect(keyContext({ HERDR_PLUGIN_CONTEXT_JSON: "{not json" })).toBeNull();
  });

  test("the inbox key in a play's tab answers only that play's questions; in a client's workspace only that client's; elsewhere all", async () => {
    const [p1, p2, g1] = await plays();
    const before = [open(p1!), open(p2!), open(g1!)];
    expect(before.every((n) => n > 0)).toBe(true);
    const out = await printed(() => inboxPopup(t.f, { scope: keyScope(t.f, inP1), asker: asker(Array(60).fill("")) }));
    expect(out).toContain("you in acme/p1, worst first");
    expect(out).not.toContain("acme/p2");
    expect([open(p1!), open(p2!), open(g1!)]).toEqual([0, before[1]!, before[2]!]);
    await printed(() => inboxPopup(t.f, { scope: keyScope(t.f, { workspaceId: "w1", workspaceLabel: "gw:acme" }), asker: asker(Array(60).fill("")) }));
    expect([open(p2!), open(g1!)]).toEqual([0, before[2]!]);
    await printed(() => inboxPopup(t.f, { scope: keyScope(t.f, null), asker: asker(Array(60).fill("")) }));
    expect(open(g1!)).toBe(0);
  });

  test("the gates key in a play's tab at Gate A opens that play's Gate A review alone, and deciding still needs typing", async () => {
    const [p1, p2] = await plays({ gateA: true });
    expect([loadPlay(t.f, p1!).stage, loadPlay(t.f, p2!).stage]).toEqual(["gate_a", "gate_a"]);
    const out = await printed(() => gatesPopup(t.f, { scope: keyScope(t.f, inP1), asker: asker([]) }));
    expect(out).toContain("Gate A · acme/p1");
    expect(out).not.toContain("Gate A · acme/p2");
    // Opening the review (the key) decided nothing.
    expect(loadPlay(t.f, p1!).stage).toBe("gate_a");
  });

  test("the gates key in a play's tab with no gate says what that play needs instead", async () => {
    const [, , g1] = await plays();
    savePlay(t.f, { ...loadPlay(t.f, g1!), herdr: { workspaceId: "w2", tabId: "w2:t2", viewerPaneId: "w2:p3" } });
    const out = await printed(() => gatesPopup(t.f, { scope: keyScope(t.f, { workspaceId: "w2", workspaceLabel: "gw:globex", tabId: "w2:t2", tabLabel: "g1" }), asker: asker([]) }));
    expect(out).toContain("globex/g1 isn't waiting at a gate.");
    expect(out).toMatch(/globex\/g1.*question/i);
  });

  test("the idea key in a client's workspace starts the idea for that client without asking which", async () => {
    await plays();
    let made = "";
    await printed(() => ideaPopup(t.f, (p) => (made = `${p.client}/${p.id}`), { client: "globex", asker: asker(["route inbound demos"]) }));
    expect(made).toStartWith("globex/");
  });

  test("open-pane hands the popup where the key was pressed, and nothing extra when it's the factory", async () => {
    await plays();
    const log = join(t.f.root, "herdr-calls.log");
    writeFileSync(log, "");
    Object.assign(process.env, { HERDR_BIN_PATH: FAKE, FAKE_HERDR_LOG: log, FAKE_HERDR_SCRIPT: "{}" });
    const calls = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]).filter((c) => c[0] !== "status");
    const ctx = (c: object) => (process.env.HERDR_PLUGIN_CONTEXT_JSON = JSON.stringify(c));
    ctx({ workspace_id: "w1", workspace_label: "gw:acme", tab_id: "w1:t2", tab_label: "p1" });
    await herdrCommand(t.f, "open-pane", ["inbox"]);
    await herdrCommand(t.f, "open-pane", ["gates"]);
    await herdrCommand(t.f, "open-pane", ["idea"]);
    ctx({ workspace_id: "w7", workspace_label: "scratch", tab_id: "w7:t1" });
    await herdrCommand(t.f, "open-pane", ["inbox"]);
    delete process.env.HERDR_PLUGIN_CONTEXT_JSON;
    await herdrCommand(t.f, "open-pane", ["gates"]);
    expect(calls()).toEqual([
      ["plugin", "pane", "open", "--plugin", "greenware", "--entrypoint", "inbox", "--env", `${SCOPE_ENV}=acme/p1`],
      ["plugin", "pane", "open", "--plugin", "greenware", "--entrypoint", "gates", "--env", `${SCOPE_ENV}=acme/p1`],
      ["plugin", "pane", "open", "--plugin", "greenware", "--entrypoint", "idea", "--env", `${SCOPE_ENV}=acme`],
      ["plugin", "pane", "open", "--plugin", "greenware", "--entrypoint", "inbox"],
      ["plugin", "pane", "open", "--plugin", "greenware", "--entrypoint", "gates"],
    ]);
  });

  test("the board key in a client's workspace brings up its board; when its tab was closed, in a new one there", async () => {
    await plays();
    const log = join(t.f.root, "herdr-calls.log");
    writeFileSync(log, "");
    const tabs = [{ tab_id: "w1:t2", number: 2, label: "p1" }, { tab_id: "w1:t1", number: 1, label: "board" }];
    Object.assign(process.env, { HERDR_BIN_PATH: FAKE, FAKE_HERDR_LOG: log, FAKE_HERDR_SCRIPT: JSON.stringify({ tabList: tabs, restored: { "w1:p1": { tab: "w1:t1" } } }), HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ workspace_id: "w1", workspace_label: "gw:acme", tab_id: "w1:t2", tab_label: "p1" }) });
    const calls = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]).filter((c) => c[0] !== "status" && !["list", "get", "process-info"].includes(c[1]!));
    await herdrCommand(t.f, "open-pane", ["board"]);
    expect(calls()).toEqual([["workspace", "focus", "w1"], ["tab", "focus", "w1:t1"]]);
    // Only play tabs left (the board tab was closed): a new one opens, with the client's board in it, in front.
    writeFileSync(log, "");
    process.env.FAKE_HERDR_SCRIPT = JSON.stringify({ tabList: tabs.slice(0, 1), gonePanes: ["w1:p1"] });
    await herdrCommand(t.f, "open-pane", ["board"]);
    const made = calls();
    expect(made.map((c) => c.slice(0, 2).join(" "))).toEqual(["tab create", "pane run", "workspace focus", "tab focus"]);
    expect(made[1]![3]).toEndWith("board --client 'acme'");
  });

  test("the board and client keys open their tab in front of the person; a popup needs no telling (ORCHID-781)", async () => {
    await plays();
    const log = join(t.f.root, "herdr-calls.log");
    writeFileSync(log, "");
    Object.assign(process.env, { HERDR_BIN_PATH: FAKE, FAKE_HERDR_LOG: log, FAKE_HERDR_SCRIPT: "{}", HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ workspace_id: "w7", workspace_label: "scratch", tab_id: "w7:t1" }) });
    for (const entry of ["board", "client", "inbox"]) await herdrCommand(t.f, "open-pane", [entry]);
    const open = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]).filter((c) => c[2] === "open");
    expect(open.map((c) => [c[6], c.includes("--focus")])).toEqual([["board", true], ["client", true], ["inbox", false]]);
  });

  test("a popup's scope: typed after it, else GW_HERDR_SCOPE; a play that's gone covers the factory and says so", async () => {
    await plays();
    expect(parseScope(t.f, "acme/p1")).toEqual({ kind: "play", client: "acme", play: "acme/p1" });
    expect(parseScope(t.f, "globex")).toEqual({ kind: "client", client: "globex" });
    expect(parseScope(t.f, "")).toEqual(FACTORY);
    expect(() => parseScope(t.f, "nobody")).toThrow(/No client nobody/);
    expect(() => parseScope(t.f, "acme/gone")).toThrow();
    expect(envScope(t.f, { [SCOPE_ENV]: "acme/p1" }).scope).toEqual({ kind: "play", client: "acme", play: "acme/p1" });
    expect(envScope(t.f, { [SCOPE_ENV]: "acme/gone" })).toEqual({ scope: FACTORY, note: expect.stringContaining("acme/gone isn't in this factory") });
    expect(scopeText({ kind: "play", client: "acme", play: "acme/p1" })).toBe("acme/p1");
  });
});
