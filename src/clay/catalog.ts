import { execFile, spawnSync } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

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
  const r = spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 20_000 });
  return r.status === 0 ? withoutBuildMetadata((r.stdout || r.stderr).trim()) || null : null;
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
      const { stdout, stderr } = await exec(bin, [...path, "--help"], { timeout: 20_000 }).catch((e: unknown) => {
        throw new Error(`Could not read help for ${command}`, { cause: e });
      });
      const text = (stdout || stderr).trim();
      const usage = text.match(/^Usage: (.*)$/m)?.[1];
      if (!usage || !(usage === command || usage.startsWith(`${command} `))) throw new Error(`Unexpected help for ${command}`);
      return { path, text };
    }));
    for (const { path, text } of pages) {
      help.set(path.join(" "), text);
      const group = text.match(/^Commands:[ \t]*\r?\n((?:[ \t][^\n]*\n?)*)/m)?.[1];
      const subcommands = new Set((group?.split("\n") ?? []).flatMap((line) => line.match(/^ {2}([a-z][a-z0-9-]*)(?:\s|\|)/)?.[1] ?? []));
      for (const sub of subcommands) if (sub !== "help") paths.push([...path, sub]);
    }
  }
  const commands = [...help.keys()].filter(Boolean).sort();
  if (!commands.length) throw new Error("The Clay CLI help listed no commands");
  const reference = `# Clay CLI reference (clay --version: ${version})\n\n` +
    [...help].map(([path, text]) => `## clay${path ? ` ${path}` : ""}\n\n\`\`\`\n${text}\n\`\`\`\n`).join("\n");
  return { catalog: { source: "clay --help (@clay-run/cli)", version, count: commands.length, commands }, reference };
}
