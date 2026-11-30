import { copyFileSync, existsSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

/**
 * Claude Code's folder trust. An interactive session in a folder nobody trusted yet opens with "Is this a
 * project you created or one you trust?", and a Herdr stage pane then waits for a person. Trust is kept per
 * folder in Claude Code's global config (`~/.claude.json`, `projects["<dir>"].hasTrustDialogAccepted`) and
 * covers every folder under it, so trusting the factory root covers every play. Accepting the prompt in a
 * stage pane trusts only that play's folder (the pane's working directory), so the next play asks again.
 *
 * That file is Claude Code's, not a documented contract: Greenware only reads it, and writes the one flag
 * when a person agreed to it (setup or `gw doctor --fix`), after a backup, keeping every other key.
 */

/** Claude Code's global config file (CLAUDE_CONFIG_DIR moves it, as it does for Claude Code). */
export function claudeConfigFile(): string {
  return join(process.env.CLAUDE_CONFIG_DIR ?? homedir(), ".claude.json");
}

/** Claude Code keys trust by the session's working directory, which is the folder's real path. */
function realDir(dir: string): string {
  try {
    return realpathSync(dir);
  } catch {
    return resolve(dir);
  }
}

type Projects = Record<string, { hasTrustDialogAccepted?: unknown } & Record<string, unknown>>;

function readConfig(file: string): Record<string, unknown> | null {
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
}

/** True when Claude Code trusts `dir` or a folder above it. An unreadable config trusts nothing. */
export function folderTrusted(dir: string, file = claudeConfigFile()): boolean {
  let projects: Projects;
  try {
    projects = (readConfig(file)?.projects ?? {}) as Projects;
  } catch {
    return false;
  }
  for (let d = realDir(dir); ; d = dirname(d)) {
    if (projects[d]?.hasTrustDialogAccepted === true) return true;
    if (dirname(d) === d) return false;
  }
}

export class TrustError extends Error {}

/**
 * Mark `dir` trusted in Claude Code's config. Only after a person agreed. Backs the file up first
 * (`.claude.json.greenware-backup`), changes nothing but this folder's flag, and swaps the file in whole (at a
 * symlink's target, so the link stays).
 * Refuses when Claude Code has never run (no config yet) or the config isn't valid JSON.
 */
export function trustFolder(dir: string, file = claudeConfigFile()): { dir: string; backup: string } {
  let config: Record<string, unknown> | null;
  try {
    config = readConfig(file);
  } catch (e) {
    throw new TrustError(`${file} isn't valid JSON (${(e as Error).message}); left it alone. Trust the folder in Claude Code instead.`);
  }
  if (!config) throw new TrustError(`Claude Code hasn't run on this machine yet (no ${file}). Start \`claude\` once, then try again.`);
  const real = realDir(dir);
  const backup = `${file}.greenware-backup`;
  copyFileSync(file, backup);
  const projects = (config.projects && typeof config.projects === "object" ? config.projects : {}) as Projects;
  const next = { ...config, projects: { ...projects, [real]: { ...(projects[real] ?? {}), hasTrustDialogAccepted: true } } };
  // A symlinked config (dotfiles) is swapped at its target: renaming over the link would replace it with a copy.
  const target = realpathSync(file);
  const tmp = `${target}.greenware-${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: statSync(target).mode & 0o777 });
  renameSync(tmp, target);
  return { dir: real, backup };
}

/** Claude Code's trust prompt, as a stage pane shows it (current wording and the older one). */
export const TRUST_PROMPT = /Yes, I trust this folder|Is this a project you created or one you trust|Do you trust the files in this folder/i;

/**
 * Ask once whether Greenware's agents may work in `dir` without Claude Code's trust prompt, and trust it
 * on yes. Nothing is written without a yes. Returns whether the folder is trusted afterwards.
 */
export async function offerTrust(dir: string, ask: (q: string) => Promise<string | null>, log: (l: string) => void): Promise<boolean> {
  if (folderTrusted(dir)) return true;
  const a = ((await ask(`Let Greenware's agents work in ${dir} without Claude Code's "trust this folder?" prompt? It changes only that folder's flag in ${claudeConfigFile()}, after a backup. [y/N] › `)) ?? "").trim();
  if (!/^y(es)?$/i.test(a)) {
    log("Left as is: the first stage asks you to trust the folder in its pane (or run gw doctor --fix later).");
    return false;
  }
  try {
    const r = trustFolder(dir);
    log(`✓ Claude Code trusts ${r.dir} (backup: ${r.backup})`);
    return true;
  } catch (e) {
    if (!(e instanceof TrustError)) throw e;
    log(e.message);
    return false;
  }
}

/** What a factory set up for Herdr stage panes says when nobody can be asked to trust it. */
export const PANE_TRUST_HINT =
  "Herdr stage panes stop at Claude Code's \"trust this folder?\" prompt (its cursor starts on \"No, exit\") until a person answers. Trust the whole factory once: gw herdr setup at a terminal asks, or gw doctor --fix does it.";

/**
 * After a factory is set up to run stages in Herdr panes: offer to trust it when a person can answer (`ask`), or
 * say how when nobody can. Factories whose stages run headless never show the prompt, so nothing is said.
 */
export async function offerPaneTrust(dir: string, runner: string, ask: ((q: string) => Promise<string | null>) | null, log: (l: string) => void): Promise<void> {
  if (runner !== "herdr" || folderTrusted(dir)) return;
  if (!ask) return log(PANE_TRUST_HINT);
  await offerTrust(dir, ask, log);
}
