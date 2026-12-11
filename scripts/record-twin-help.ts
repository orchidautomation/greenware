import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { writeAtomic } from "../src/core/fsutil.ts";
import { TWIN_COMMANDS, TWIN_COMMANDS_1_32, TWIN_PROBES, TWIN_PROBES_1_32 } from "./twin-probes.ts";

/**
 * Records what the real Clay CLI says about the commands the twin models: each command's arguments and options
 * (from `--help`) and the exit code and message of probes that fail before any network call. The twin reads the
 * result to refuse what live Clay refuses; test/twin-conformance.test.ts holds the twin to the probes.
 *
 *   bun scripts/record-twin-help.ts <clay binary>      (npm pack @clay-run/cli@<version>, unpack, pass dist/index.js)
 *
 * It only reads help and refusals that come before any request: no login, and HOME is a fresh empty folder.
 */
const bin = process.argv[2] ?? process.env.GW_CLAY_BIN ?? "clay";
const home = mkdtempSync(join(tmpdir(), "gw-clay-record-"));
const run = (args: string[]) => spawnSync(bin, args, { encoding: "utf8", env: { ...process.env, HOME: home, CLAY_CONFIG_HOME: home }, timeout: 30_000 });

const version = (run(["--version"]).stdout ?? "").trim();
if (!/^\d+\.\d+\.\d+/.test(version)) throw new Error(`Could not read a Clay CLI version from ${bin}`);
// What 1.32.0 added is recorded only from 1.32.0 or later: an older CLI has none of it.
const [major, minor] = version.split(".").map(Number) as [number, number];
const has132 = major > 1 || (major === 1 && minor >= 32);

const commands: Record<string, { arguments: { name: string; required: boolean }[]; options: { flag: string; arg: "required" | "optional" | null; placeholder?: string }[] }> = {};
for (const command of [...TWIN_COMMANDS, ...(has132 ? TWIN_COMMANDS_1_32 : [])]) {
  const r = run([...command.split(" "), "--help"]);
  const text = r.stdout || r.stderr;
  const usage = /^Usage: clay (.*)$/m.exec(text)?.[1];
  if (!usage?.startsWith(command)) throw new Error(`Unexpected help for clay ${command}`);
  const args = [...usage.slice(command.length).matchAll(/([<[])([\w-]+)(?:\.\.\.)?[>\]]/g)].filter((m) => m[2] !== "options").map((m) => ({ name: m[2]!, required: m[1] === "<" }));
  const block = /^Options:\n((?:  .*\n?|\n(?=  ))*)/m.exec(text)?.[1] ?? "";
  const options = block.split("\n").flatMap((line) => {
    const m = /^ {2}(?:-\w, )?(--[\w-]+)(?: ([<[][^>\]]*[>\]]))?(?: {2,}|$)/.exec(line);
    return m && m[1] !== "--help" ? [{ flag: m[1]!, arg: m[2] ? (m[2].startsWith("<") ? "required" as const : "optional" as const) : null, ...(m[2] ? { placeholder: m[2] } : {}) }] : [];
  });
  commands[command] = { arguments: args, options };
}

const probes = [...TWIN_PROBES, ...(has132 ? TWIN_PROBES_1_32 : [])].map((argv) => {
  const r = run(argv);
  const error = (JSON.parse(r.stderr || r.stdout) as { error: { code: string; message: string } }).error;
  if (r.status !== 2 || error.code !== "validation_error") throw new Error(`Probe ${JSON.stringify(argv)} was not a pre-network validation error: exit ${r.status} ${error.code}`);
  return { argv, exit: r.status, code: error.code, message: error.message };
});

writeAtomic(join(PACKAGE_ROOT, "fixtures", "twin", `clay-${version}.json`), `${JSON.stringify({ version, commands, probes }, null, 1)}\n`);
console.log(`Clay ${version}: recorded ${Object.keys(commands).length} commands and ${probes.length} probes`);
