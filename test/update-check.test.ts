import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  claudeHookOutput,
  compareVersions,
  DAY_MS,
  type Fetch,
  finishUpdateNotice,
  latestRelease,
  noticeAllowed,
  noticeText,
  startUpdateNotice,
  versionCheckLine,
  versionReport,
} from "../src/cli/update-check.ts";
import type { InstallKind } from "../src/cli/update.ts";
import { VERSION } from "../src/version.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const ENV = { GW_UPDATE_URL: "https://example.test/releases/latest" };
const TTY = { stdout: true, stderr: true };
const RELEASE: () => InstallKind = () => ({ kind: "release", label: "installed release", path: "/opt/gw" });
const NEWER = "999.0.0";

let saved: string | undefined;
let dir = "";
beforeEach(() => {
  saved = process.env.GREENWARE_STATE_DIR;
  dir = mkdtempSync(join(tmpdir(), "gw-update-"));
  process.env.GREENWARE_STATE_DIR = dir;
});
afterEach(() => {
  process.env.GREENWARE_STATE_DIR = saved;
  rmSync(dir, { recursive: true, force: true });
});

/** A fake GitHub: answers with `tag` (or throws), and counts requests. */
function fakeGitHub(tag: string | Error) {
  const calls: { url: string; headers: Record<string, string> }[] = [];
  const fetch: Fetch = async (url, init) => {
    calls.push({ url, headers: init.headers });
    if (tag instanceof Error) throw tag;
    return new Response(JSON.stringify({ tag_name: tag, body: "notes" }), { status: 200 });
  };
  return { fetch, calls };
}

function clock(start = Date.parse("2026-11-01T09:00:00Z")) {
  let t = start;
  return { now: () => t, advance: (ms: number) => (t += ms) };
}

test("versions compare numerically, with or without a v, and a prerelease sorts before its release", () => {
  expect(compareVersions("0.10.0", "0.9.9")).toBeGreaterThan(0);
  expect(compareVersions("v0.7.0", "0.7.0")).toBe(0);
  expect(compareVersions("0.7.0", "0.8.0")).toBeLessThan(0);
  expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBeLessThan(0);
  expect(compareVersions("1.0.0", "1.0.0-rc.1")).toBeGreaterThan(0);
  expect(compareVersions("nonsense", "1.0.0")).toBe(0);
});

test("the release check asks GitHub at most once a day and serves the cache in between", async () => {
  const gh = fakeGitHub("v0.8.0");
  const c = clock();
  const first = await latestRelease({ fetch: gh.fetch, now: c.now, env: ENV });
  expect(first).toMatchObject({ latest: "0.8.0", fromCache: false });
  c.advance(DAY_MS - 60_000);
  expect(await latestRelease({ fetch: gh.fetch, now: c.now, env: ENV })).toMatchObject({ latest: "0.8.0", fromCache: true });
  expect(gh.calls).toHaveLength(1);
  c.advance(120_000); // a day and a minute after the first check
  await latestRelease({ fetch: gh.fetch, now: c.now, env: ENV });
  expect(gh.calls).toHaveLength(2);
  // Unauthenticated, generic, nothing about the user.
  expect(gh.calls[0]!.url).toBe(ENV.GW_UPDATE_URL);
  expect(Object.keys(gh.calls[0]!.headers).sort()).toEqual(["Accept", "User-Agent"]);
  expect(gh.calls[0]!.headers["User-Agent"]).toBe("greenware-cli");
});

test("the default endpoint is GitHub's latest release for the release repo", async () => {
  const gh = fakeGitHub("v0.7.0");
  await latestRelease({ fetch: gh.fetch, env: {} });
  expect(gh.calls[0]!.url).toBe("https://api.github.com/repos/orchidautomation/greenware/releases/latest");
});

test("offline is silent: no throw, no notice, and one attempt a day", async () => {
  const gh = fakeGitHub(new TypeError("Unable to connect"));
  const c = clock();
  const r = await latestRelease({ fetch: gh.fetch, now: c.now, env: ENV });
  expect(r.latest).toBeNull();
  expect(r.error).toContain("Unable to connect");
  expect(noticeText(r.latest)).toBeNull();
  c.advance(60_000);
  await latestRelease({ fetch: gh.fetch, now: c.now, env: ENV });
  expect(gh.calls).toHaveLength(1);
});

test("a failed check keeps the last known release", async () => {
  const c = clock();
  await latestRelease({ fetch: fakeGitHub("v0.8.0").fetch, now: c.now, env: ENV });
  c.advance(DAY_MS + 1);
  const r = await latestRelease({ fetch: fakeGitHub(new Error("boom")).fetch, now: c.now, env: ENV });
  expect(r).toMatchObject({ latest: "0.8.0", error: "boom" });
});

test("a garbage answer is an error, not a version", async () => {
  const fetch: Fetch = async () => new Response(JSON.stringify({ message: "API rate limit exceeded" }), { status: 403 });
  const r = await latestRelease({ fetch, env: ENV });
  expect(r.latest).toBeNull();
  expect(r.error).toContain("403");
});

test("the notice names the new version, the current one and the command, only when newer", () => {
  expect(noticeText("0.8.0", "0.7.0")).toBe("Greenware 0.8.0 is available (you have 0.7.0): gw upgrade");
  expect(noticeText("0.7.0", "0.7.0")).toBeNull();
  expect(noticeText("0.6.0", "0.7.0")).toBeNull();
  expect(noticeText(null, "0.7.0")).toBeNull();
});

test("the notice never runs in stage agents, pipes, JSON output, CI, the opt-out or quiet commands", () => {
  expect(noticeAllowed(["status"], {}, TTY)).toBe(true);
  expect(noticeAllowed(["status"], { GW_STAGE: "build" }, TTY)).toBe(false);
  expect(noticeAllowed(["status"], { GW_PLAY: "acme/p" }, TTY)).toBe(false);
  expect(noticeAllowed(["status"], { GW_NO_UPDATE_CHECK: "1" }, TTY)).toBe(false);
  expect(noticeAllowed(["status"], { CI: "true" }, TTY)).toBe(false);
  expect(noticeAllowed(["status"], {}, { stdout: false, stderr: true })).toBe(false);
  expect(noticeAllowed(["status"], {}, { stdout: true, stderr: false })).toBe(false);
  expect(noticeAllowed(["status", "--json"], {}, TTY)).toBe(false);
  expect(noticeAllowed(["start", "--check"], {}, TTY)).toBe(false);
  for (const cmd of ["clay", "doctor", "update", "upgrade", "version", "--version", "board", "watch", "herdr"]) expect(noticeAllowed([cmd], {}, TTY)).toBe(false);
  expect(noticeAllowed([], {}, TTY)).toBe(false);
});

test("a stage agent's gw call makes no request and prints nothing", async () => {
  const gh = fakeGitHub(`v${NEWER}`);
  const pending = startUpdateNotice(["clay", "workflows", "list"], { fetch: gh.fetch, env: { ...ENV, GW_STAGE: "build", GW_PLAY: "acme/p" }, tty: TTY, kind: RELEASE });
  expect(pending).toBeNull();
  const out: string[] = [];
  await finishUpdateNotice(pending, 10, (s) => out.push(s));
  expect(out).toEqual([]);
  expect(gh.calls).toHaveLength(0);
});

test("an interactive command prints one dim line on stderr when a newer release is out", async () => {
  const out: string[] = [];
  await finishUpdateNotice(startUpdateNotice(["status"], { fetch: fakeGitHub(`v${NEWER}`).fetch, env: ENV, tty: TTY, kind: RELEASE }), 1000, (s) => out.push(s));
  expect(out).toHaveLength(1);
  expect(out[0]).toContain(`Greenware ${NEWER} is available (you have ${VERSION}): gw upgrade`);
  expect(out[0]!.split("\n").filter(Boolean)).toHaveLength(1);
});

test("no notice when up to date, offline, or on a development checkout", async () => {
  for (const [tag, kind] of [[`v${VERSION}`, RELEASE], [new Error("offline"), RELEASE], [`v${NEWER}`, () => ({ ...RELEASE(), kind: "development" as const })]] as const) {
    rmSync(join(dir, "update-check.json"), { force: true });
    const out: string[] = [];
    await finishUpdateNotice(startUpdateNotice(["status"], { fetch: fakeGitHub(tag).fetch, env: ENV, tty: TTY, kind }), 1000, (s) => out.push(s));
    expect(out).toEqual([]);
  }
});

test("a slow GitHub never holds the command up past the wait", async () => {
  const slow: Fetch = () => new Promise(() => {});
  const t0 = Date.now();
  const out: string[] = [];
  await finishUpdateNotice(startUpdateNotice(["status"], { fetch: slow, env: ENV, tty: TTY, kind: RELEASE }), 50, (s) => out.push(s));
  expect(Date.now() - t0).toBeLessThan(10_000);
  expect(out).toEqual([]);
});

test("the Claude Code hook speaks only when outdated, and never inside a stage", async () => {
  const outdated = await claudeHookOutput({ fetch: fakeGitHub(`v${NEWER}`).fetch, env: ENV, kind: RELEASE });
  const hook = JSON.parse(outdated) as { systemMessage: string; hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  expect(hook.hookSpecificOutput.hookEventName).toBe("SessionStart");
  expect(hook.hookSpecificOutput.additionalContext).toContain(`Greenware ${NEWER} is available`);
  expect(hook.hookSpecificOutput.additionalContext).toContain("gw upgrade");
  expect(hook.systemMessage).toBe(`Greenware ${NEWER} is available (you have ${VERSION}): gw upgrade`);

  rmSync(join(dir, "update-check.json"));
  expect(await claudeHookOutput({ fetch: fakeGitHub(`v${VERSION}`).fetch, env: ENV, kind: RELEASE })).toBe("");
  const gh = fakeGitHub(`v${NEWER}`);
  expect(await claudeHookOutput({ fetch: gh.fetch, env: { ...ENV, GW_STAGE: "verify" }, kind: RELEASE })).toBe("");
  expect(await claudeHookOutput({ fetch: gh.fetch, env: { ...ENV, GW_NO_UPDATE_CHECK: "1" }, kind: RELEASE })).toBe("");
  expect(gh.calls).toHaveLength(0);
});

test("doctor's version line: up to date is a pass, newer or offline is a note, never a failure", async () => {
  const install = RELEASE();
  const newer = versionCheckLine(await versionReport({ fetch: fakeGitHub(`v${NEWER}`).fetch, env: ENV, install, force: true }));
  expect(newer).toMatchObject({ ok: null, detail: `${VERSION} · ${NEWER} is available`, fix: "gw upgrade" });
  const current = versionCheckLine(await versionReport({ fetch: fakeGitHub(`v${VERSION}`).fetch, env: ENV, install, force: true }));
  expect(current).toMatchObject({ ok: true, detail: `${VERSION} · up to date` });
  const offline = versionCheckLine(await versionReport({ fetch: fakeGitHub(new Error("offline")).fetch, env: ENV, install, force: true }));
  expect(offline.ok).toBeNull();
  expect(offline.detail).toContain("couldn't check");
  const off = versionCheckLine(await versionReport({ env: { ...ENV, GW_NO_UPDATE_CHECK: "1" }, install }));
  expect(off.ok).toBeNull();
  expect(off.detail).toContain("GW_NO_UPDATE_CHECK");
});

// The real CLI, against a fake endpoint (a file URL) and an isolated state dir.
function gw(args: string[], env: Record<string, string> = {}) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { env: { ...process.env, GREENWARE_STATE_DIR: dir, ...env } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function fakeRelease(tag: string): string {
  const p = join(dir, "latest.json");
  writeFileSync(p, JSON.stringify({ tag_name: tag }));
  return `file://${p}`;
}

test("gw version --check --json and gw upgrade --check report current vs latest without installing", () => {
  const url = fakeRelease(`v${NEWER}`);
  const r = gw(["version", "--check", "--json"], { GW_UPDATE_URL: url });
  expect(r.code).toBe(0);
  expect(JSON.parse(r.out)).toMatchObject({ version: VERSION, latest: NEWER, updateAvailable: true, upgrade: "gw upgrade" });
  const u = gw(["upgrade", "--check"], { GW_UPDATE_URL: url });
  expect(u.code).toBe(0);
  const lines = u.out.trimEnd().split("\n");
  expect(lines[0]).toBe(`Greenware ${NEWER} is available (you have ${VERSION}).`);
  expect(lines.at(-1)).toBe("next: gw upgrade");
  expect(JSON.parse(readFileSync(join(dir, "update-check.json"), "utf8"))).toMatchObject({ latest: NEWER });
});

test("gw version --check says when it couldn't reach GitHub, and exits 1", () => {
  const r = gw(["version", "--check"], { GW_UPDATE_URL: `file://${join(dir, "missing.json")}` });
  expect(r.code).toBe(1);
  expect(r.out).toStartWith("Couldn't check for a newer release");
  expect(r.out.trimEnd().split("\n").at(-1)).toBe("next: gw version --check   # try again once GitHub is reachable");
});

test("gw --version stays the bare version; gw version names the copy", () => {
  expect(gw(["--version"]).out).toBe(`${VERSION}\n`);
  expect(gw(["version"]).out).toMatch(new RegExp(`^gw ${VERSION.replace(/\./g, "\\.")} · .+ · /`));
});

test("piped commands never print the notice, even when a newer release is out", () => {
  const r = gw(["help", "status"], { GW_UPDATE_URL: fakeRelease(`v${NEWER}`) });
  expect(r.err).toBe("");
  const s = gw(["status"], { GW_UPDATE_URL: fakeRelease(`v${NEWER}`), GW_HOME: dir });
  expect(s.err).not.toContain("is available");
});
