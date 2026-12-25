import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPlay, loadPlay, refString, savePlay } from "../src/core/play.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { clientToken, playChrome, refFromLink, toastFor, toastSnapshot } from "../src/herdr/chrome.ts";
import { clickedLink, focusPlay, setupChrome } from "../src/herdr/commands.ts";
import { AGENT_ROW, chromeEdit, chromeStatus, type ConfigCheck, HerdrConfigError, herdrConfigCheck, SPACE_ROW, writeHerdrConfig, writeTabBarScript } from "../src/herdr/herdr-config.ts";
import { clientViewParams } from "../src/herdr/socket.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(30_000);

const FAKE = join(import.meta.dir, "fake-herdr.ts");
// An installed Herdr, when there is one: only `config check` runs against it (on scratch files, no server).
const REAL_HERDR = [Bun.which("herdr"), "/opt/homebrew/bin/herdr", "/usr/local/bin/herdr"].find(
  (b) => b && existsSync(b) && /^herdr \d/.test(Bun.spawnSync([b, "--version"], { stderr: "ignore" }).stdout.toString()),
);
const SCRIPT = "/home/x/.config/herdr/plugins/config/greenware/gw-tab-bar";

let t: TempFactory | undefined;
let scratch: string;
const savedEnv = { HERDR_BIN_PATH: process.env.HERDR_BIN_PATH, HERDR_CONFIG_PATH: process.env.HERDR_CONFIG_PATH, FAKE_HERDR_LOG: process.env.FAKE_HERDR_LOG };
beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "gw-chrome-"));
  // Every Herdr call in this file goes to the fake: never the person's running Herdr or config.
  process.env.HERDR_BIN_PATH = FAKE;
  process.env.HERDR_CONFIG_PATH = join(scratch, "config.toml");
  process.env.FAKE_HERDR_LOG = join(scratch, "herdr-calls.log");
  writeFileSync(process.env.FAKE_HERDR_LOG, "");
});
afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t?.cleanup();
  t = undefined;
  rmSync(scratch, { recursive: true, force: true });
});
const calls = () => readFileSync(process.env.FAKE_HERDR_LOG!, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);

function play(over: Partial<PlayState> = {}): PlayState {
  t ??= tempFactory();
  const p = loadPlay(t.f, createPlay(t.f, "acme", "lookalikes off closed-won"));
  return { ...p, ...over };
}

describe("what the chrome says about a play", () => {
  test("at Gate A: the sidebar says Gate A in the needs-you color, the board title says it needs you", () => {
    const p = play({ stage: "gate_a", status: "gate" });
    const c = playChrome(p, { open: 0 });
    expect(c.displayName).toBe(`acme · ${p.id}`);
    expect(c.state).toBe("Gate A");
    expect(c.tone).toBe("needs");
    expect(c.boardTitle).toBe(`acme/${p.id} · Gate A · needs you`);
    expect(c.maestroTitle).toBe("maestro · Gate A review");
    expect(c.windowTitle).toBe(`Greenware · acme/${p.id} · Gate A`);
    // Herdr shows this instead of "blocked".
    expect(c.stateLabels.blocked).toBe("Gate A");
    expect(c.tokens).toEqual({ gw_name: `acme · ${p.id}`, gw_stage: "Gate A", gw_state: "Gate A" });
  });

  test("questions waiting: the count, and the maestro says which one it's asking", () => {
    const p = play({ stage: "clarify", status: "waiting_human" });
    expect(playChrome(p, { open: 3 }).state).toBe("3 questions");
    expect(playChrome(p, { open: 1 }).state).toBe("1 question");
    // Only what's left: the answered and assumed ones aren't asked (ORCHID-781).
    expect(playChrome(p, { open: 2, asking: "Q3" }).maestroTitle).toBe("maestro · asking Q3 · 2 open");
    expect(playChrome(p, { open: 3 }).maestroTitle).toBe("maestro · 3 questions");
    expect(playChrome(p, { open: 3 }).boardTitle).toEndWith(" · 3 questions · needs you");
  });

  test("stopped is red, done is green, a running stage is blue and named", () => {
    expect(playChrome(play({ status: "manual", stage: "plan" }), { open: 0 })).toMatchObject({ state: "stopped", tone: "stopped", maestroTitle: "maestro · stopped" });
    expect(playChrome(play({ status: "blocked" }), { open: 0 }).tone).toBe("stopped");
    expect(playChrome(play({ status: "done", stage: "document" }), { open: 0 })).toMatchObject({ state: "done", tone: "done" });
    const running = playChrome(play({ status: "running", stage: "plan" }), { open: 0 });
    expect(running).toMatchObject({ state: "Plan", tone: "working" });
    expect(running.boardTitle).toEndWith("· Plan · working");
    expect(running.stateLabels.working).toBe("Plan");
  });

  test("a stage agent that needs the person (trust prompt) reads 'needs you', whatever the status", () => {
    expect(playChrome(play({ status: "running", attention: "trust the factory folder" }), { open: 0 })).toMatchObject({ state: "needs you", tone: "needs", boardTitle: expect.stringMatching(/[^u] · needs you$/) });
  });

  test("a client's workspace token counts plays waiting on the person, leaving out retired ones", () => {
    const ps = [play({ status: "gate" }), play({ status: "waiting_human" }), play({ status: "running" }), play({ status: "done" }), play({ status: "manual" }), play({ status: "retired" })];
    expect(clientToken(ps)).toBe("3 waiting · 5 plays");
    expect(clientToken([play({ status: "running" })])).toBe("1 play");
    expect(clientToken([])).toBe("0 plays");
  });
});

describe("toasts: once per transition, never on the first look", () => {
  const ref = "acme/la-01";
  const snap = (over: Partial<PlayState>, open = 0) => toastSnapshot(play(over), open);

  test("the first look is not news", () => {
    expect(toastFor(null, snap({ status: "gate", stage: "gate_a" }), ref)).toBeNull();
  });
  test("reaching Gate A, then Gate B", () => {
    const a = toastFor(snap({ status: "running", stage: "plan" }), snap({ status: "gate", stage: "gate_a" }), ref)!;
    expect(a.title).toBe("Gate A · acme/la-01");
    expect(a.sound).toBe("request");
    const b = toastFor(snap({ status: "running", stage: "audit" }), snap({ status: "gate", stage: "gate_b" }), ref)!;
    expect(b.title).toBe("Gate B · acme/la-01");
    // Staying at the gate says nothing again.
    expect(toastFor(snap({ status: "gate", stage: "gate_a" }), snap({ status: "gate", stage: "gate_a" }), ref)).toBeNull();
  });
  test("new questions: the number that arrived, not the total", () => {
    expect(toastFor(snap({ status: "running", stage: "clarify" }), snap({ status: "waiting_human", stage: "clarify" }, 3), ref)!.title).toBe("3 new questions · acme/la-01");
    expect(toastFor(snap({ status: "waiting_human", stage: "clarify" }, 3), snap({ status: "waiting_human", stage: "clarify" }, 4), ref)!.title).toBe("1 new question · acme/la-01");
    // Answering one is not a toast.
    expect(toastFor(snap({ status: "waiting_human", stage: "clarify" }, 3), snap({ status: "waiting_human", stage: "clarify" }, 2), ref)).toBeNull();
  });
  test("stopped and done", () => {
    const s = toastFor(snap({ status: "running", stage: "build" }), snap({ status: "manual", stage: "build" }), ref, "Build failed validation 2 times")!;
    expect(s).toMatchObject({ title: "Stopped · acme/la-01", body: "Build failed validation 2 times", sound: "request" });
    expect(toastFor(snap({ status: "manual", stage: "build" }), snap({ status: "manual", stage: "build" }), ref)).toBeNull();
    expect(toastFor(snap({ status: "gate", stage: "gate_b" }), snap({ status: "done", stage: "document" }), ref)).toMatchObject({ title: "Done · acme/la-01", sound: "done" });
  });
});

describe("Greenware's entries in Herdr's config.toml", () => {
  // The shape herdr-projects writes (multi-line rows, comments, its own tab-bar entry and key), cut down.
  const THEIRS = `onboarding = false

[ui.sidebar.agents]
row_gap = 0
rows = [[{ token = "$hp_top_n", fg = "#f38ba8", bold = true }],
  ["state_icon", "$title"], # usagebar
  [{ token = "$hp_gap" }]
]

[ui.sidebar.spaces]
rows = [["state_icon", { token = "workspace", rules = [{ contains = "⠀", hide = true }] }], [{ token = "$hp_gap" }]]

[[keys.command]]
key = "prefix+a"
type = "plugin_action"
command = "herdr-projects.popup"

[ui]
tab_bar_right = [{ type = "command", command = "/x/herdr-projects needs-you --line", interval_seconds = 15, timeout_seconds = 5 }]
`;

  test("adds the rows and the counter after what's there, once; other plugins' rows and keys stay as written", () => {
    const e = chromeEdit(THEIRS, { tabBarCommand: SCRIPT });
    expect(e.changes).toHaveLength(3);
    expect(e.text).toContain(`  [{ token = "$hp_gap" }], ${AGENT_ROW}\n]`);
    expect(e.text).toContain(`[{ token = "$hp_gap" }], ${SPACE_ROW}]`);
    expect(e.text).toContain(`needs-you --line", interval_seconds = 15, timeout_seconds = 5 }, { type = "command", command = "${SCRIPT}"`);
    expect(e.text).toContain(`["state_icon", "$title"], # usagebar`);
    expect(e.text).toContain(`command = "herdr-projects.popup"`);
    expect(chromeStatus(e.text)).toEqual({ agentRow: true, spaceRow: true, tabBar: true, toasts: "off" });
    // Again: nothing to do.
    const again = chromeEdit(e.text, { tabBarCommand: SCRIPT });
    expect(again.text).toBe(e.text);
    expect(again.changes).toEqual([]);
  });

  test("--undo-chrome takes back exactly what it added", () => {
    const added = chromeEdit(THEIRS, { tabBarCommand: SCRIPT }).text;
    const back = chromeEdit(added, { tabBarCommand: SCRIPT, remove: true });
    expect(back.text).toBe(THEIRS);
    expect(back.changes).toEqual(["the sidebar row under each play", "the row under each client workspace", "the tab-bar counter"]);
  });

  test("a config with none of these tables gets Herdr's built-in rows first, so Herdr's own rows stay", () => {
    const e = chromeEdit("", { tabBarCommand: SCRIPT, toasts: true });
    expect(e.text).toContain(`[ui.sidebar.agents]\nrows = [["state_icon", "machine", "workspace", "tab"], ["agent"], ${AGENT_ROW}]`);
    expect(e.text).toContain(`[ui.sidebar.spaces]\nrows = [["state_icon", "workspace"], ["branch", "git_status"], ${SPACE_ROW}]`);
    expect(e.text).toContain(`[ui.toast]\ndelivery = "herdr"`);
    expect(chromeEdit(e.text, { tabBarCommand: SCRIPT, remove: true }).text).not.toContain("$gw_");
  });

  test("toasts: an existing [ui.toast] delivery is changed in place; already on, nothing changes", () => {
    const off = `[ui.toast]\n# how\ndelivery = "off"\ndelay_seconds = 1\n`;
    const on = chromeEdit(off, { tabBarCommand: SCRIPT, rows: false, toasts: true });
    expect(on.text).toBe(`[ui.toast]\n# how\ndelivery = "herdr"\ndelay_seconds = 1\n`);
    expect(on.changes).toEqual([`toasts on ([ui.toast] delivery = "herdr", was "off")`]);
    expect(chromeEdit(on.text, { tabBarCommand: SCRIPT, rows: false, toasts: true }).changes).toEqual([]);
  });

  test("a config gw can't read is refused, not guessed at", () => {
    expect(() => chromeEdit(`[ui.sidebar.agents]\nrows = [["agent"]`, { tabBarCommand: SCRIPT })).toThrow(HerdrConfigError);
    expect(() => chromeEdit(`[ui.sidebar.agents]\nrows = "agent"\n`, { tabBarCommand: SCRIPT })).toThrow(HerdrConfigError);
    const full = `[ui.sidebar.agents]\nrows = [${Array.from({ length: 16 }, () => `["agent"]`).join(", ")}]\n`;
    expect(() => chromeEdit(full, { tabBarCommand: SCRIPT })).toThrow("Herdr allows 16");
  });

  test.skipIf(!REAL_HERDR)("the installed Herdr accepts the edited config, and rejects a broken one (herdr config check on a scratch copy)", () => {
    const check = herdrConfigCheck(REAL_HERDR!);
    expect(check(THEIRS).ok).toBe(true);
    expect(check(chromeEdit(THEIRS, { tabBarCommand: SCRIPT, toasts: true }).text)).toMatchObject({ ok: true });
    expect(check(chromeEdit("", { tabBarCommand: SCRIPT, toasts: true }).text)).toMatchObject({ ok: true });
    expect(check(readFileSync(join(import.meta.dir, "..", "examples", "herdr", "chrome.toml"), "utf8")).ok).toBe(true);
    // Herdr 0.9.1 refuses rows_by_agent for an agent it doesn't know: that's why the rows are shared.
    expect(check(`[ui.sidebar.agents.rows_by_agent]\ngreenware = [${AGENT_ROW}]\n`).ok).toBe(false);
  });

  test("the example in examples/herdr/chrome.toml is the same rows gw writes", () => {
    const example = readFileSync(join(import.meta.dir, "..", "examples", "herdr", "chrome.toml"), "utf8");
    expect(example).toContain(AGENT_ROW);
    expect(example).toContain(SPACE_ROW);
  });

  test("a write backs the old file up first and goes through Herdr's check; a rejected edit writes nothing", () => {
    const path = join(scratch, "config.toml");
    writeFileSync(path, THEIRS);
    const ok: ConfigCheck = () => ({ ok: true, message: "config: ok" });
    const next = chromeEdit(THEIRS, { tabBarCommand: SCRIPT }).text;
    const { backup } = writeHerdrConfig(path, next, ok, new Date("2026-12-01T10:20:30Z"));
    expect(backup).toBe(`${path}.bak-greenware-20261201-102030`);
    expect(readFileSync(backup!, "utf8")).toBe(THEIRS);
    expect(readFileSync(path, "utf8")).toBe(next);

    writeFileSync(path, THEIRS);
    const rejects: ConfigCheck = (text) => (text === THEIRS ? { ok: true, message: "config: ok" } : { ok: false, message: "unknown field" });
    expect(() => writeHerdrConfig(path, next, rejects, new Date("2026-12-01T11:00:00Z"))).toThrow("Herdr rejects the edited config, so nothing was written: unknown field");
    expect(readFileSync(path, "utf8")).toBe(THEIRS);
    expect(readdirSync(scratch).filter((n) => n.includes("bak-greenware-20261201-110000"))).toEqual([]);
  });

  test("the tab-bar script opens the factory Herdr records and prints gw inbox --line", () => {
    const path = writeTabBarScript(join(scratch, "plugin"), { bun: "/opt/bun", main: "/pkg/src/cli/main.ts" });
    expect(statSync(path).mode & 0o111).toBeTruthy();
    const body = readFileSync(path, "utf8");
    expect(body).toContain(`cat "$(dirname "$0")/factory-root"`);
    // Greenware's own Bun config and no .env files (ORCHID-332).
    expect(body).toContain(`exec '/opt/bun' '--config=/pkg/src/runtime.bunfig.toml' --no-env-file '/pkg/src/cli/main.ts' inbox --line`);
  });
});

describe("gw herdr setup asks before touching Herdr's config", () => {
  const ok: ConfigCheck = () => ({ ok: true, message: "config: ok" });
  const opts = () => ({ configPath: join(scratch, "config.toml"), pluginDir: join(scratch, "plugin"), check: ok });
  const backups = () => readdirSync(scratch).filter((n) => n.includes(".bak-greenware-"));

  test("with no terminal and no flag, nothing is written: it says how to add them", async () => {
    t = tempFactory();
    writeFileSync(opts().configPath, "onboarding = false\n");
    const lines = (await setupChrome(t.f, opts())).join("\n");
    expect(readFileSync(opts().configPath, "utf8")).toBe("onboarding = false\n");
    expect(backups()).toEqual([]);
    expect(lines).toContain("Left Herdr's sidebar and tab bar and toasts (off) as they are.");
    expect(lines).toContain("next: gw herdr setup --chrome --toasts");
  });

  test("a no keeps the config as it was; a yes writes it with a backup and reloads Herdr", async () => {
    t = tempFactory();
    writeFileSync(opts().configPath, "onboarding = false\n");
    const asked: string[] = [];
    await setupChrome(t.f, { ...opts(), ask: async (q) => (asked.push(q), false) });
    expect(asked).toHaveLength(2); // the rows, then toasts
    expect(readFileSync(opts().configPath, "utf8")).toBe("onboarding = false\n");

    const lines = (await setupChrome(t.f, { ...opts(), ask: async () => true })).join("\n");
    const written = readFileSync(opts().configPath, "utf8");
    expect(chromeStatus(written)).toEqual({ agentRow: true, spaceRow: true, tabBar: true, toasts: "herdr" });
    expect(written).toContain(join(scratch, "plugin", "gw-tab-bar"));
    expect(existsSync(join(scratch, "plugin", "gw-tab-bar"))).toBe(true);
    expect(backups()).toHaveLength(1);
    expect(lines).toContain("✓ Herdr reloaded its config");
    expect(calls()).toContainEqual(["server", "reload-config"]);

    // Asked again: nothing left to ask about.
    const again: string[] = [];
    expect(await setupChrome(t.f, { ...opts(), ask: async (q) => (again.push(q), true) })).toEqual([]);
    expect(again).toEqual([]);
  });

  test("--chrome and --toasts add without asking; --undo-chrome takes the rows back out", async () => {
    t = tempFactory();
    await setupChrome(t.f, { ...opts(), chrome: true, toasts: true });
    expect(chromeStatus(readFileSync(opts().configPath, "utf8")).agentRow).toBe(true);
    const lines = (await setupChrome(t.f, { ...opts(), undo: true })).join("\n");
    expect(lines).toContain("✓ Took Greenware's sidebar rows and tab-bar counter out of Herdr's config");
    expect(chromeStatus(readFileSync(opts().configPath, "utf8"))).toEqual({ agentRow: false, spaceRow: false, tabBar: false, toasts: "herdr" });
  });

  test("a config gw can't edit gets the snippet to paste, and is left alone", async () => {
    t = tempFactory();
    writeFileSync(opts().configPath, `[ui.sidebar.agents]\nrows = "agent"\n`);
    const lines = (await setupChrome(t.f, { ...opts(), chrome: true })).join("\n");
    expect(lines).toContain("gw can't edit");
    expect(lines).toContain(AGENT_ROW);
    expect(readFileSync(opts().configPath, "utf8")).toBe(`[ui.sidebar.agents]\nrows = "agent"\n`);
  });
});

describe("links and views", () => {
  test("a play link names the play; anything else doesn't", () => {
    expect(refFromLink("gw://play/acme/la-01")).toBe("acme/la-01");
    expect(refFromLink("gw://acme/la-01/")).toBe("acme/la-01");
    expect(refFromLink("acme/la-01")).toBe("acme/la-01");
    expect(refFromLink("https://example.com/acme/la-01")).toBeNull();
    expect(refFromLink("gw://play/acme")).toBeNull();
    expect(clickedLink({ HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ clicked_url: "gw://play/acme/la-01" }) })).toBe("gw://play/acme/la-01");
    expect(clickedLink({ HERDR_PLUGIN_CONTEXT_JSON: "not json" })).toBeNull();
  });

  test("Ctrl-click on a play's link brings its tab to the front", () => {
    const p = play();
    savePlay(t!.f, { ...p, herdr: { workspaceId: "w7", tabId: "w7:t2", viewerPaneId: "w7:p3" } });
    expect(focusPlay(t!.f, `gw://play/${refString(p)}`)).toBe(`${refString(p)} is in front`);
    expect(calls()).toEqual(expect.arrayContaining([["workspace", "focus", "w7"], ["tab", "focus", "w7:t2"]]));
  });

  test("a play with no tab, in a factory that doesn't run on Herdr, says so instead of opening one", () => {
    const p = play();
    expect(() => focusPlay(t!.f, refString(p))).toThrow("has no tab open in Herdr");
    expect(calls().some((c) => c[0] === "tab" && c[1] === "create")).toBe(false);
  });

  test("the this-client view shows Greenware plays in the focused workspace", () => {
    const v = clientViewParams("plugin:greenware") as { label: string; filter: { filters: unknown[] } };
    expect(v.label).toBe("this client");
    expect(v.filter.filters).toContainEqual({ op: "eq", field: "workspace_id", value: { context: "current_workspace_id" } });
  });
});
