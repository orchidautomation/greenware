import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classify } from "../src/clay/classes.ts";
import reviewed from "../src/clay/commands.json" with { type: "json" };
import { refreshOfficialClaySkills } from "../src/clay/official.ts";
import { refreshClayCatalog } from "../src/cli/clay-maintenance.ts";
import { clayVersion, installClayCli } from "../src/cli/claycli.ts";
import { BUN_RUN_FLAGS } from "../src/core/factory.ts";

let root: string;
beforeEach(() => { root = mkdtempSync(join(tmpdir(), "gw-clay-maintenance-")); });
afterEach(() => rmSync(root, { recursive: true, force: true }));

test("Clay install requests the exact catalog version and never replaces an unmanaged launcher", () => {
  const env = { dir: process.env.GREENWARE_STATE_DIR, bin: process.env.GREENWARE_BIN };
  process.env.GREENWARE_STATE_DIR = join(root, "state");
  process.env.GREENWARE_BIN = join(root, "bin");
  try {
    const bun = join(root, "fake-bun");
    writeFileSync(bun, `#!/bin/sh
case "$1" in
  add) printf '%s\n' "$@" > args;;
  --config=*) printf '%s\n' "$@" > '${join(root, "probe-args")}'; printf '%s\n' '${reviewed.version}';;
  --bun) printf '%s\n' '${reviewed.version}';;
  *) exit 1;;
esac
`, { mode: 0o755 });
    const launcher = installClayCli(undefined, bun);
    expect(readFileSync(join(root, "state/clay-cli/args"), "utf8")).toBe(`add\n--exact\n@clay-run/cli@${reviewed.version}\n`);
    expect(clayVersion(launcher)).toBe(reviewed.version);
    // The launcher and the install-time probe both run Bun with Greenware's empty config and no .env (ORCHID-448).
    expect(readFileSync(launcher, "utf8")).toBe(`#!/bin/sh\nexec '${bun}' ${BUN_RUN_FLAGS.map((f) => `'${f}'`).join(" ")} --bun '${join(root, "state/clay-cli/node_modules/@clay-run/cli/dist/index.js")}' "$@"\n`);
    expect(readFileSync(join(root, "probe-args"), "utf8").split("\n").slice(0, 3)).toEqual([...BUN_RUN_FLAGS, "--bun"]);
    expect(installClayCli(undefined, bun)).toBe(launcher);
    const unmanaged = "#!/bin/sh\necho 1.20.0\n";
    writeFileSync(launcher, unmanaged);
    expect(() => installClayCli(undefined, bun)).toThrow("Not replacing the unmanaged Clay launcher");
    expect(readFileSync(launcher, "utf8")).toBe(unmanaged);
  } finally {
    if (env.dir === undefined) delete process.env.GREENWARE_STATE_DIR;
    else process.env.GREENWARE_STATE_DIR = env.dir;
    if (env.bin === undefined) delete process.env.GREENWARE_BIN;
    else process.env.GREENWARE_BIN = env.bin;
  }
});

/** A fake Clay CLI whose help lists exactly the reviewed commands; every call is appended to `log`. */
function fakeClay(log: string) {
  const paths = ["", ...reviewed.commands];
  const cases = paths.map((path) => {
    const prefix = path ? `${path} ` : "";
    const children = reviewed.commands.filter((cmd) => cmd.startsWith(prefix) && !cmd.slice(prefix.length).includes(" "))
      .map((cmd) => `  ${cmd.slice(prefix.length)}     command description`);
    return `  '${prefix}--help') cat <<'HELP'
Usage: clay${path ? ` ${path}` : ""} [options]
${children.length ? `\nCommands:\n${children.join("\n")}` : ""}
HELP
  ;;`;
  }).join("\n");
  return (version: string) => `#!/bin/sh
echo "$*" >> '${log}'
case "$*" in
  --version) echo '${version}';;
${cases}
  *) exit 2;;
esac
`;
}

test("checkout upgrades regenerate from installed help and refuse catalog drift", async () => {
  const bin = join(root, "clay");
  const output = join(root, "knowledge");
  const cache = join(root, "cache");
  const shell = fakeClay(join(root, "calls"));
  writeFileSync(bin, shell(reviewed.version), { mode: 0o755 });
  expect(await refreshClayCatalog(bin, output, cache)).toBe("checked");
  const old = readFileSync(join(output, "commands.json"), "utf8");
  expect(JSON.parse(old)).toEqual(reviewed);
  expect(readFileSync(join(output, "cli-reference.md"), "utf8")).toContain("## clay workflows estimate-credits");
  writeFileSync(bin, shell(reviewed.version).replace("  estimate-credits     command description\n", ""));
  await expect(refreshClayCatalog(bin, output, cache)).rejects.toThrow("differs from Greenware's reviewed");
  expect(readFileSync(join(output, "commands.json"), "utf8")).toBe(old);
  expect(classify(["workflows", "graph", "diagram", "wf_test"]).unknown).toBe(true);
  expect(classify(["workflows", "diagram", "wf_test"]).cls).toBe("read");
}, 30_000);

test("an update with the same Clay binary and reviewed catalog reuses the checked catalog without running clay per command", async () => {
  const bin = join(root, "clay");
  const calls = join(root, "calls");
  const cache = join(root, "cache");
  writeFileSync(bin, fakeClay(calls)(reviewed.version), { mode: 0o755 });
  expect(await refreshClayCatalog(bin, join(root, "first"), cache)).toBe("checked");
  const helpCalls = () => readFileSync(calls, "utf8").split("\n").filter((l) => l.endsWith("--help")).length;
  const checked = helpCalls();
  expect(checked).toBe(reviewed.commands.length + 1);

  // A fresh app folder, as after gw update: the catalog is reused, with no help calls.
  const second = join(root, "second");
  expect(await refreshClayCatalog(bin, second, cache)).toBe("reused");
  expect(helpCalls()).toBe(checked);
  expect(JSON.parse(readFileSync(join(second, "commands.json"), "utf8"))).toEqual(reviewed);
  expect(readFileSync(join(second, "cli-reference.md"), "utf8")).toContain("## clay workflows estimate-credits");

  // The installer passes a bare `clay` found on PATH: it resolves to the same binary and the same saved result.
  const path = process.env.PATH;
  process.env.PATH = `${root}:${path}`;
  try {
    expect(await refreshClayCatalog("clay", join(root, "bare"), cache)).toBe("reused");
  } finally {
    process.env.PATH = path;
  }
  expect(helpCalls()).toBe(checked);

  // The binary changed (a reinstall touches it): the help is checked again, and only the new key is kept.
  utimesSync(bin, new Date(), new Date(Date.now() + 60_000));
  expect(await refreshClayCatalog(bin, join(root, "third"), cache)).toBe("checked");
  expect(helpCalls()).toBe(checked * 2);
  expect(readdirSync(cache)).toHaveLength(1);
}, 30_000);

test("a saved catalog that differs from the reviewed one is refused and nothing is written", async () => {
  const bin = join(root, "clay");
  const cache = join(root, "cache");
  writeFileSync(bin, fakeClay(join(root, "calls"))(reviewed.version), { mode: 0o755 });
  await refreshClayCatalog(bin, join(root, "first"), cache);
  const [key] = readdirSync(cache);
  const saved = join(cache, key!, "commands.json");
  const tampered = { ...reviewed, commands: [...reviewed.commands, "workflows delete-everything"] };
  writeFileSync(saved, JSON.stringify(tampered));
  const out = join(root, "second");
  await expect(refreshClayCatalog(bin, out, cache)).rejects.toThrow("refusing to use it");
  expect(existsSync(join(out, "commands.json"))).toBe(false);
}, 30_000);

test("refresh downloads only a pinned official archive and rejects different bytes before writing", async () => {
  const cache = join(root, "agent-plugins");
  mkdirSync(cache);
  const old = join(cache, "existing.md");
  writeFileSync(old, "prior skills");
  let requested = "";
  const download: typeof fetch = Object.assign(async (url: string | URL | Request) => {
    requested = String(url);
    return new Response("different archive");
  }, { preconnect: fetch.preconnect });
  await expect(refreshOfficialClaySkills(reviewed.version, root, download)).rejects.toThrow("pinned checksum");
  expect(requested).toMatch(/^https:\/\/codeload\.github\.com\/clay-run\/agent-plugins\/tar\.gz\/[0-9a-f]{40}$/);
  expect(existsSync(old)).toBe(true);
});

test("a Clay launcher from before the pin is rewritten by install and pinned in place by ensureClayCli, without a reinstall", () => {
  const bun = join(root, "fake-bun");
  const adds = join(root, "adds");
  writeFileSync(bun, `#!/bin/sh\ncase "$1" in\n  add) echo add >> '${adds}';;\n  *) printf '%s\\n' '${reviewed.version}';;\nesac\n`, { mode: 0o755 });
  const state = join(root, "state");
  const binDir = join(root, "bin");
  const entry = join(state, "clay-cli/node_modules/@clay-run/cli/dist/index.js");
  mkdirSync(binDir, { recursive: true });
  const launcher = join(binDir, "clay");
  const flags = BUN_RUN_FLAGS.map((f) => `'${f}'`).join(" ");
  const pinned = `#!/bin/sh\nexec '${bun}' ${flags} --bun '${entry}' "$@"\n`;
  const old = `#!/bin/sh\nexec '${bun}' --bun '${entry}' "$@"\n`;
  // ensureClayCli finds a bare `clay` on PATH, which Bun only sees when the process starts with it: run it in a child.
  const ensure = () => {
    const r = Bun.spawnSync([process.execPath, "-e", `import { ensureClayCli } from ${JSON.stringify(join(import.meta.dir, "../src/cli/claycli.ts"))}; console.log(ensureClayCli((l) => console.log(l)));`], {
      env: Object.fromEntries(Object.entries({ ...process.env, PATH: `${binDir}:${process.env.PATH}`, GREENWARE_STATE_DIR: state, GREENWARE_BIN: binDir }).filter(([k]) => k !== "GW_CLAY_BIN")) as Record<string, string>,
    });
    expect(r.exitCode).toBe(0);
    return r.stdout.toString();
  };
  writeFileSync(launcher, old, { mode: 0o755 });
  expect(ensure()).toContain("Pinned Bun's config");
  expect(readFileSync(launcher, "utf8")).toBe(pinned);
  expect(existsSync(adds)).toBe(false);
  // Already pinned: left alone.
  expect(ensure()).not.toContain("Pinned");
  expect(readFileSync(launcher, "utf8")).toBe(pinned);
  // Pinned by another checkout: takes this one's flags, never doubling them.
  writeFileSync(launcher, `#!/bin/sh\nexec '${bun}' '--config=/old/src/runtime.bunfig.toml' '--no-env-file' --bun '${entry}' "$@"\n`);
  expect(ensure()).toContain("Pinned Bun's config");
  expect(readFileSync(launcher, "utf8")).toBe(pinned);
  expect(existsSync(adds)).toBe(false);
  // Install over an old launcher recognises it as ours and rewrites it.
  writeFileSync(launcher, old);
  const env = { dir: process.env.GREENWARE_STATE_DIR, bin: process.env.GREENWARE_BIN };
  process.env.GREENWARE_STATE_DIR = state;
  process.env.GREENWARE_BIN = binDir;
  try {
    expect(installClayCli(undefined, bun)).toBe(launcher);
  } finally {
    if (env.dir === undefined) delete process.env.GREENWARE_STATE_DIR;
    else process.env.GREENWARE_STATE_DIR = env.dir;
    if (env.bin === undefined) delete process.env.GREENWARE_BIN;
    else process.env.GREENWARE_BIN = env.bin;
  }
  expect(readFileSync(launcher, "utf8")).toBe(pinned);
});
