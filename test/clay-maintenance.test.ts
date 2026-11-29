import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classify } from "../src/clay/classes.ts";
import reviewed from "../src/clay/commands.json" with { type: "json" };
import { refreshOfficialClaySkills } from "../src/clay/official.ts";
import { refreshClayCatalog } from "../src/cli/clay-maintenance.ts";
import { clayVersion, installClayCli } from "../src/cli/claycli.ts";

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
  --bun) printf '%s\n' '${reviewed.version}';;
  *) exit 1;;
esac
`, { mode: 0o755 });
    const launcher = installClayCli(undefined, bun);
    expect(readFileSync(join(root, "state/clay-cli/args"), "utf8")).toBe(`add\n--exact\n@clay-run/cli@${reviewed.version}\n`);
    expect(clayVersion(launcher)).toBe(reviewed.version);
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

test("checkout upgrades regenerate from installed help and refuse catalog drift", async () => {
  const bin = join(root, "clay");
  const output = join(root, "knowledge");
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
  const shell = (version: string) => `#!/bin/sh
case "$*" in
  --version) echo '${version}';;
${cases}
  *) exit 2;;
esac
`;
  writeFileSync(bin, shell(reviewed.version), { mode: 0o755 });
  await refreshClayCatalog(bin, output);
  const old = readFileSync(join(output, "commands.json"), "utf8");
  expect(JSON.parse(old)).toEqual(reviewed);
  expect(readFileSync(join(output, "cli-reference.md"), "utf8")).toContain("## clay workflows estimate-credits");
  writeFileSync(bin, shell(reviewed.version).replace("  estimate-credits     command description\n", ""));
  await expect(refreshClayCatalog(bin, output)).rejects.toThrow("differs from Greenware's reviewed");
  expect(readFileSync(join(output, "commands.json"), "utf8")).toBe(old);
  expect(classify(["workflows", "graph", "diagram", "wf_test"]).unknown).toBe(true);
  expect(classify(["workflows", "diagram", "wf_test"]).cls).toBe("read");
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
