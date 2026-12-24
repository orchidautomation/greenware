import { join } from "node:path";
import type { Factory } from "../core/factory.ts";
import type { FactoryConfig } from "../core/schemas.ts";
import { claudeVersionBelowMinimum, claudeVersionLine, inheritedAdditionalDirectories, managedSettingsWidening, MIN_CLAUDE_CODE_VERSION, sweepStageSettings, unmatchableFolderText, unmatchableRuleFolders } from "./headless.ts";

/**
 * What the engine asks about the program behind a runner, so it never names one itself: may a stage start, and what
 * did earlier runs leave behind. A runner with its own start-up checks adds them here.
 */

/** The Claude Code binary a runner starts, or null when it starts none. A new runner doesn't compile until it answers here. */
function claudeBinary(runner: FactoryConfig["runner"]): string | null {
  switch (runner) {
    case "scripted":
      return null;
    case "headless":
      return process.env.GW_CLAUDE_BIN ?? "claude";
    case "herdr":
      return "claude";
    default:
      throw new Error(`no start-up checks for runner ${runner satisfies never}`);
  }
}

/**
 * Why `runner` (factory.yaml `runner`) must not start a stage on this machine, or null when it may. `title` is the
 * stage's title, `ref` its play (`<client>/<play>`) and `root` the factory; the reason names both and what to do.
 */
export function harnessProblem(runner: FactoryConfig["runner"], title: string, ref: string, root: string): string | null {
  const files = (found: Array<{ file: string; entries: string[] }>) => found.map((w) => `${w.file} (${w.entries.join(", ")})`).join("; ");
  // Claude Code merges `permissions.additionalDirectories` from managed settings, so a stage's own empty list cannot
  // keep it inside its play folder. Refuse to run, whatever the runner, rather than leave the boundary silent.
  const widened = inheritedAdditionalDirectories();
  if (widened.length)
    return `${title} did not run: Claude Code's settings give stage agents working directories outside their play folder (${files(widened)}), so one play could read or write another's files. Remove permissions.additionalDirectories from ${widened.length === 1 ? "that file" : "those files"}, then gw retry ${ref}.`;
  // A runner that starts no Claude Code (scripted) can't be widened by anything below.
  const claude = claudeBinary(runner);
  if (claude === null) return null;
  // The stage's path rules must match the folders they name. A client's folder in plays/ can be a link to elsewhere.
  const folder = unmatchableRuleFolders(root, join(root, "plays", ref))[0];
  if (folder) {
    const { why, fix } = unmatchableFolderText(folder);
    return `${title} did not run: ${why}, so a stage could change files only gw may write. ${fix}, then gw retry ${ref}.`;
  }
  // Stages load no settings files, but managed settings always apply, and their allow rules would auto-approve
  // tools (a shell outside gw clay) in the stage's dontAsk mode (ORCHID-234).
  const managed = managedSettingsWidening();
  if (managed.length)
    return `${title} did not run: Claude Code's managed settings would let stage agents use tools outside their rules (${files(managed)}), so a stage could run commands that skip gw clay. Ask whoever manages Claude Code on this machine to remove those permissions.allow rules or that defaultMode, then gw retry ${ref}.`;
  // Older Claude Code ignores both working-directory blocks instead of refusing them, so it must not run a stage.
  const old = claudeVersionBelowMinimum(claudeVersionLine(claude));
  if (old)
    return `${title} did not run: Claude Code ${old} is older than ${MIN_CLAUDE_CODE_VERSION}, and older versions ignore the settings that keep a stage agent inside its play folder. Update Claude Code (run \`claude update\`), then gw retry ${ref}.`;
  return null;
}

/** Remove the files earlier runs left behind when they were killed too hard to clean up; returns how many stage files went. */
export function sweepHarnessFiles(f: Pick<Factory, "root">): number {
  return sweepStageSettings(f);
}
