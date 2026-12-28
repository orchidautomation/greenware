import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { factoryTrustCheck } from "../src/cli/doctor.ts";
import { advance } from "../src/core/engine.ts";
import { createPlay, loadPlay, playDir, readEvents } from "../src/core/play.ts";
import { Herdr } from "../src/herdr/cli.ts";
import { claudeConfigFile, folderTrusted, offerPaneTrust, offerTrust, PANE_TRUST_HINT, TrustError, trustFolder } from "../src/runner/claude-trust.ts";
import { HerdrRunner, TRUST_ATTENTION } from "../src/runner/herdr.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";
import { until } from "./run-helpers.ts";

// The Herdr stage runs call a real subprocess (the fake herdr); bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

let t: TempFactory | undefined;
const made: string[] = [];
afterEach(() => {
  t?.cleanup();
  t = undefined;
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A Claude Code config dir (CLAUDE_CONFIG_DIR, set by the test preload) holding `config`, or none. */
function claudeConfig(config: unknown | null): string {
  const file = claudeConfigFile();
  rmSync(file, { force: true });
  if (config !== null) writeFileSync(file, typeof config === "string" ? config : JSON.stringify(config, null, 2));
  return file;
}

function folder(): string {
  // Real path: Claude Code keys trust by it, and macOS's temp dir /var/… is really /private/var/….
  const d = realpathSync(mkdtempSync(join(tmpdir(), "gw-trust-")));
  made.push(d);
  mkdirSync(join(d, "plays", "acme", "p1"), { recursive: true });
  return d;
}

test("trust covers the folder and everything under it; anything else, or an unreadable config, is untrusted", () => {
  const root = folder();
  claudeConfig({ projects: { [root]: { hasTrustDialogAccepted: true } } });
  expect(folderTrusted(root)).toBe(true);
  expect(folderTrusted(join(root, "plays", "acme", "p1"))).toBe(true);
  expect(folderTrusted(folder())).toBe(false);
  claudeConfig({ projects: { [root]: { hasTrustDialogAccepted: false } } });
  expect(folderTrusted(root)).toBe(false);
  claudeConfig("{ not json");
  expect(folderTrusted(root)).toBe(false);
  claudeConfig(null);
  expect(folderTrusted(root)).toBe(false);
});

test("trusting a folder changes only its flag, keeps every other key, and backs the file up first", () => {
  const root = folder();
  const before = { numStartups: 42, oauthAccount: { emailAddress: "x@example.com" }, projects: { "/elsewhere": { allowedTools: ["Bash"], hasTrustDialogAccepted: true }, [root]: { lastCost: 1.5 } } };
  const file = claudeConfig(before);
  chmodSync(file, 0o600);
  const original = readFileSync(file, "utf8");
  const r = trustFolder(join(root));
  expect(r.dir).toBe(root);
  expect(readFileSync(r.backup, "utf8")).toBe(original);
  const after = JSON.parse(readFileSync(file, "utf8"));
  expect(after).toEqual({ ...before, projects: { ...before.projects, [root]: { lastCost: 1.5, hasTrustDialogAccepted: true } } });
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(folderTrusted(join(root, "plays", "acme", "p1"))).toBe(true);
});

test("trust refuses to write when Claude Code never ran or its config isn't JSON, and leaves the file as it was", () => {
  const root = folder();
  claudeConfig(null);
  expect(() => trustFolder(root)).toThrow(TrustError);
  const file = claudeConfig("{ not json");
  expect(() => trustFolder(root)).toThrow(/isn't valid JSON/);
  expect(readFileSync(file, "utf8")).toBe("{ not json");
});

test("a factory set up for Herdr panes is offered trust when a person can answer, and told how when nobody can", async () => {
  claudeConfig({ projects: {} });
  const log: string[] = [];
  const asked: string[] = [];
  // Headless or scripted stages never show the prompt: nothing to offer.
  await offerPaneTrust(folder(), "headless", async (q) => (asked.push(q), "y"), (l) => log.push(l));
  expect(asked).toEqual([]);
  // No terminal (an agent running gw init for the person): the exact fix, and nothing written.
  const quiet = folder();
  await offerPaneTrust(quiet, "herdr", null, (l) => log.push(l));
  expect(log.at(-1)).toBe(PANE_TRUST_HINT);
  expect(folderTrusted(quiet)).toBe(false);
  // A person at the terminal says yes: the factory is trusted, so no play's first stage pane waits on the prompt.
  const root = folder();
  await offerPaneTrust(root, "herdr", async (q) => (asked.push(q), "y"), (l) => log.push(l));
  expect(asked).toHaveLength(1);
  expect(folderTrusted(join(root, "plays", "acme", "p1"))).toBe(true);
  await offerPaneTrust(root, "herdr", async (q) => (asked.push(q), "y"), (l) => log.push(l));
  expect(asked).toHaveLength(1); // already trusted: not asked again
});

test("trusting through a symlinked config (dotfiles) updates the linked file and keeps the link", () => {
  const root = folder();
  const dotfiles = folder();
  const target = join(dotfiles, "claude.json");
  writeFileSync(target, JSON.stringify({ numStartups: 7, projects: {} }));
  chmodSync(target, 0o600);
  const file = claudeConfigFile();
  rmSync(file, { force: true });
  symlinkSync(target, file);
  trustFolder(root);
  expect(lstatSync(file).isSymbolicLink()).toBe(true);
  expect(realpathSync(file)).toBe(realpathSync(target));
  expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ numStartups: 7, projects: { [realpathSync(root)]: { hasTrustDialogAccepted: true } } });
  expect(statSync(target).mode & 0o777).toBe(0o600);
  expect(folderTrusted(root)).toBe(true);
  rmSync(file, { force: true });
});

test("setup's offer writes nothing on no, trusts on yes, and doesn't ask again once trusted", async () => {
  const root = folder();
  const file = claudeConfig({ projects: {} });
  const asked: string[] = [];
  const lines: string[] = [];
  const ask = (a: string) => async (q: string) => (asked.push(q), a);
  expect(await offerTrust(root, ask(""), (l) => lines.push(l))).toBe(false);
  expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ projects: {} });
  expect(await offerTrust(root, ask("y"), (l) => lines.push(l))).toBe(true);
  expect(folderTrusted(root)).toBe(true);
  expect(await offerTrust(root, ask("y"), (l) => lines.push(l))).toBe(true);
  expect(asked).toHaveLength(2);
});

test("gw doctor: an untrusted factory is a failure when stages run in Herdr panes, a note otherwise", () => {
  t = tempFactory();
  claudeConfig({ projects: {} });
  t.f.config.runner = "herdr";
  expect(factoryTrustCheck(t.f)).toMatchObject({ ok: false, fix: expect.stringContaining("gw doctor --fix") });
  trustFolder(t.f.root);
  expect(factoryTrustCheck(t.f).ok).toBe(true);
  claudeConfig({ projects: {} });
  t.f.config.runner = "headless";
  t.f.config.herdr.maestro = false;
  expect(factoryTrustCheck(t.f).ok).toBeNull();
  // `herdr.maestro` defaults on; a headless or scripted factory must not fail doctor because of it.
  t.f.config.herdr.maestro = true;
  expect(factoryTrustCheck(t.f).ok).toBeNull();
  t.f.config.runner = "scripted";
  expect(factoryTrustCheck(t.f).ok).toBeNull();
});

test("a stage pane showing the trust prompt says so on the play right away, and clears once the person accepts", async () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won");
  const decompose = join(SCRIPTED_DIR, "lookalikes", "decompose");
  const log = join(t.f.root, "herdr-calls.log");
  writeFileSync(log, "");
  process.env.FAKE_HERDR_LOG = log;
  process.env.FAKE_HERDR_CWD = playDir(t.f, play);
  // The start is held (the person is reading the prompt) until the play shows the warning, then succeeds as if they accepted.
  const release = join(t.f.root, "release-start");
  process.env.FAKE_HERDR_SCRIPT = JSON.stringify({ startUntilFile: release, paneText: " Quick safety check: Is this a project you created or one you trust?\n ❯ No, exit\n   Yes, I trust this folder", onPrompt: `cp "${decompose}"/* .` });
  const run = advance(t.f, play, { runner: new HerdrRunner(new Herdr({ bin: join(import.meta.dir, "fake-herdr.ts") }), 50), maxSteps: 1 });
  const f = t.f;
  await until(() => loadPlay(f, play).attention === TRUST_ATTENTION);
  writeFileSync(release, "");
  const next = await run;
  expect(next.stage).toBe("clarify");
  expect(loadPlay(t.f, play).attention).toBeUndefined();
  const notes = readEvents(t.f, play).filter((e) => e.type === "note" && "attention" in e.data).map((e) => (e.data as { attention?: string | null }).attention);
  expect(notes).toContain(TRUST_ATTENTION);
  expect(TRUST_ATTENTION).toContain("this play only"); // accepting in a pane trusts the play folder, not the factory (verified live)
  expect(notes.at(-1)).toBeNull();
});
