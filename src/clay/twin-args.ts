import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE_ROOT } from "../core/factory.ts";
import catalog from "./commands.json" with { type: "json" };

interface Recorded {
  arguments: { name: string; required: boolean }[];
  options: { flag: string; arg: "required" | "optional" | null; placeholder?: string }[];
}

const recordings = new Map<string, Record<string, Recorded>>();

/** The Clay CLI version a twin models unless told otherwise: the pinned catalog's. */
export const PINNED_CLAY_VERSION: string = catalog.version;

/** Every command `clay --help` declared in a version's recording (scripts/record-twin-help.ts). */
export function recordedCommands(version = PINNED_CLAY_VERSION): Record<string, Recorded> {
  let recorded = recordings.get(version);
  if (!recorded) {
    recorded = (JSON.parse(readFileSync(join(PACKAGE_ROOT, "fixtures", "twin", `clay-${version}.json`), "utf8")) as { commands: Record<string, Recorded> }).commands;
    recordings.set(version, recorded);
  }
  return recorded;
}

/** What `clay <command> --help` declares in a version of the CLI (the pinned one by default). */
export function recordedCommand(command: string, version = PINNED_CLAY_VERSION): Recorded | undefined {
  return Object.hasOwn(recordedCommands(version), command) ? recordedCommands(version)[command] : undefined;
}

export interface ParsedArgs {
  flags: Map<string, string | true>;
  positionals: string[];
}

/**
 * Commander's own refusals, in its words: unknown options, options missing their value, missing or surplus
 * arguments. Live Clay raises these before any request, so they come first. Null means the twin has no
 * recording of the command, and the caller carries on without checking.
 */
export function parseClayArgs(command: string, args: string[], version = PINNED_CLAY_VERSION): ParsedArgs | { error: string } | null {
  const spec = recordedCommand(command, version);
  if (!spec) return null;
  const flags = new Map<string, string | true>();
  const positionals: string[] = [];
  for (let i = command.split(" ").length; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--")) {
      positionals.push(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq === -1 ? a : a.slice(0, eq);
    const option = spec.options.find((o) => o.flag === name);
    if (!option) return { error: `unknown option '${name}'` };
    if (!option.arg) {
      flags.set(name, true);
      continue;
    }
    const next = eq === -1 ? args[i + 1] : a.slice(eq + 1);
    const takesNext = eq === -1 && next !== undefined && (option.arg === "required" || !next.startsWith("-"));
    if (eq === -1 && !takesNext) {
      if (option.arg === "required") return { error: `option '${name} ${option.placeholder}' argument missing` };
      flags.set(name, true);
      continue;
    }
    flags.set(name, next!);
    if (eq === -1) i++;
  }
  const required = spec.arguments.filter((x) => x.required);
  if (positionals.length < required.length) return { error: `missing required argument '${required[positionals.length]!.name}'` };
  if (positionals.length > spec.arguments.length) {
    const plural = spec.arguments.length === 1 ? "" : "s";
    return { error: `too many arguments for '${command.split(" ").at(-1)}'. Expected ${spec.arguments.length} argument${plural} but got ${positionals.length}.` };
  }
  return { flags, positionals };
}

/** The message commander and Clay's option parsers give a flag value they refuse. */
export function invalidOption(command: string, flag: string, value: string, why: string, version = PINNED_CLAY_VERSION): string {
  const option = recordedCommand(command, version)?.options.find((o) => o.flag === flag);
  return `option '${flag} ${option?.placeholder ?? ""}' argument '${value}' is invalid. ${why}`.replace(" ' argument", "' argument");
}
