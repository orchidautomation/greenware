import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";
import { resolve } from "node:path";
import { PACKAGE_ROOT } from "../core/factory.ts";
import { COMMAND_NAME } from "./classes.ts";

const exec = promisify(execFile);

/**
 * Where the Clay CLI starts for what uses no folder: its version and help here, and runClay's logins (cli/claycli.ts).
 * It runs on Bun, which reads a tsconfig.json from its working folder, and the current one may be a play's, so it starts
 * in Greenware's own (ORCHID-720). A binary given as a relative path still counts from the current folder.
 */
export const CLAY_START_DIR = PACKAGE_ROOT;
export const clayFrom = (bin: string): string => (bin.includes("/") ? resolve(bin) : bin);

/**
 * A version without semver build metadata: `1.23.0+da85d35baf93` is release 1.23.0 (build metadata never makes a
 * different version). Only a trailing `+<dot-separated [0-9A-Za-z-] identifiers>` goes; a prerelease, another
 * release or anything else is left as it is, so it still fails the exact match.
 */
export function withoutBuildMetadata(version: string): string {
  return version.replace(/\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*$/, "");
}

/** The Clay CLI's version, as compared with the reviewed catalog's (build metadata dropped); null when it reports none. */
export function readClayVersion(bin: string): string | null {
  const r = spawnSync(clayFrom(bin), ["--version"], { cwd: CLAY_START_DIR, encoding: "utf8", timeout: 20_000 });
  return r.status === 0 ? withoutBuildMetadata((r.stdout || r.stderr).trim()) || null : null;
}

/**
 * The subcommands a help page lists under `Commands:`. A command's line has the list's smallest indent; a deeper one
 * continues a description. A command line without a name we can read is an error, because nobody reviews a command the
 * catalog leaves out. Commands after a blank line, or under a heading other than `Commands:`, are not seen.
 */
function listedCommands(command: string, text: string): string[] {
  const group = text.match(/^Commands:[ \t]*\r?\n((?:[ \t][^\n]*\n?)*)/m)?.[1] ?? "";
  const lines = group.split("\n").map((line) => line.trimEnd()).filter(Boolean);
  const indentOf = (line: string) => line.search(/\S/);
  const indent = Math.min(...lines.map(indentOf));
  return [...new Set(lines.filter((line) => indentOf(line) === indent).map((line) => {
    const name = line.trim().split(/[\s|]/)[0]!;
    if (!COMMAND_NAME.test(name)) throw new Error(`Could not read a command name from this line of the help for ${command}: ${JSON.stringify(line.trim())}`);
    return name;
  }))];
}

export async function generateClayCatalog(bin: string) {
  const version = readClayVersion(bin);
  if (!version || !/^\d+\.\d+\.\d+(?:[-+][\w.-]+)?$/.test(version)) {
    throw new Error(`Could not read an exact Clay CLI version from ${bin}`);
  }
  const help = new Map<string, string>();
  const paths: string[][] = [[]];
  for (let i = 0; i < paths.length;) {
    const batch = paths.slice(i, i + 8);
    i += batch.length;
    const pages = await Promise.all(batch.map(async (path) => {
      const command = ["clay", ...path].join(" ");
      const { stdout, stderr } = await exec(clayFrom(bin), [...path, "--help"], { cwd: CLAY_START_DIR, timeout: 20_000 }).catch((e: unknown) => {
        throw new Error(`Could not read help for ${command}`, { cause: e });
      });
      const text = (stdout || stderr).trim();
      const usage = text.match(/^Usage: (.*)$/m)?.[1];
      if (!usage || !(usage === command || usage.startsWith(`${command} `))) throw new Error(`Unexpected help for ${command}`);
      return { path, text };
    }));
    for (const { path, text } of pages) {
      help.set(path.join(" "), text);
      for (const sub of listedCommands(["clay", ...path].join(" "), text)) if (sub !== "help") paths.push([...path, sub]);
    }
  }
  const commands = [...help.keys()].filter(Boolean).sort();
  if (!commands.length) throw new Error("The Clay CLI help listed no commands");
  const reference = `# Clay CLI reference (clay --version: ${version})\n\n` +
    [...help].map(([path, text]) => `## clay${path ? ` ${path}` : ""}\n\n\`\`\`\n${text}\n\`\`\`\n`).join("\n");
  return { catalog: { source: "clay --help (@clay-run/cli)", version, count: commands.length, commands }, reference };
}
