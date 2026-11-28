import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clayConfigHome, clientDir, type Factory, FactoryError, loadClient } from "../core/factory.ts";
import { ProposedStandards } from "../core/standards.ts";
import { onboardClient, pinWorkspace } from "../core/onboard.ts";
import { clayBin, clayVersion } from "./claycli.ts";

type Log = (line: string) => void;

/**
 * Sign a client in to Clay and pin its workspace, in one step. Each client has its own Clay login
 * (CLAY_CONFIG_HOME under the client folder). Already signed in: just pins. Twin mode: just pins.
 */
export function clientLogin(f: Factory, id: string, log: Log = console.log): { id: string; name?: string } {
  const c = loadClient(f, id);
  if (f.config.clay !== "twin") {
    let signedIn = false;
    try {
      pinWorkspace(f, id);
      signedIn = true;
    } catch (e) {
      if (!(e instanceof FactoryError) || !/not signed in/.test(e.message)) throw e;
    }
    if (!signedIn) {
      if (!clayVersion()) throw new FactoryError("The Clay CLI isn't installed. Run `gw start`, or install it: bun add -g @clay-run/cli");
      log(`Sign in to ${c.name ?? id}'s Clay workspace. A browser code follows; this login is used only for ${id}.`);
      const r = spawnSync(clayBin(), ["login", "--device"], { env: { ...process.env, CLAY_CONFIG_HOME: clayConfigHome(f, c) }, stdio: "inherit" });
      if (r.status !== 0) throw new FactoryError(`Clay sign-in didn't finish. Try again: gw client login ${id}`);
    }
  }
  const { workspace } = pinWorkspace(f, id);
  log(`✓ ${id} → Clay workspace ${workspace.id}${workspace.name ? ` (${workspace.name})` : ""}`);
  return workspace;
}

/** Everything `gw client research` does: company and workspace research, workspace facts, the function shortlist. */
export async function researchClient(f: Factory, id: string, opts: { domain?: string; model?: string; skipFunctions?: boolean; log?: Log } = {}): Promise<void> {
  const log = opts.log ?? console.log;
  const r = await onboardClient(f, id, {
    domain: opts.domain,
    model: opts.model,
    log,
    onEvent: (type, data) => {
      if (type !== "agent.tool") return;
      const input = (data.input ?? {}) as Record<string, unknown>;
      const what = input.url ?? input.query ?? input.file_path ?? input.pattern ?? "";
      log(`  · ${String(data.name)} ${String(what).slice(0, 110)}`);
    },
  });
  const dir = join(f.root, "clients", id);
  log(`\nDone${r.costUsd ? ` ($${r.costUsd.toFixed(2)})` : ""}.`);
  log(
    r.installed === "CLAUDE.md"
      ? `  Client context: ${join(dir, "CLAUDE.md")}`
      : `  Proposed context: ${join(dir, "CLAUDE.proposed.md")} (your CLAUDE.md was edited by hand, so it was left alone; diff and merge)`,
  );
  log(`  Research brief: ${r.briefPath}`);
  log(`  Evidence:       ${r.workDir}`);
  const { audiencesNote, refreshWorkspace } = await import("../core/workspace.ts");
  const note = audiencesNote(await refreshWorkspace(f, id));
  log(`  Workspace facts: ${join(dir, "workspace.json")}`);
  if (note) log(`  ! ${note}`);
  if (!opts.skipFunctions) {
    log("");
    await runShortlist(f, id, opts.model, false, log);
  }
}

export async function runShortlist(f: Factory, clientId: string, model?: string, force = false, log: Log = console.log): Promise<void> {
  const { shortlistFunctions } = await import("../core/functions.ts");
  const r = await shortlistFunctions(f, clientId, {
    model,
    force,
    log,
    onEvent: (type, data) => {
      if (type !== "agent.tool") return;
      const input = (data.input ?? {}) as Record<string, unknown>;
      log(`  · ${String(data.name)} ${String(input.file_path ?? input.pattern ?? "").slice(0, 110)}`);
    },
  });
  log(`Function shortlist${r.costUsd ? ` ($${r.costUsd.toFixed(2)})` : ""}: ${r.path}`);
  if (r.installed === "functions.proposed.md") log("  Your functions.md was edited by hand, so it was left alone; diff and merge the proposal.");
  log(`  ${r.functions} functions placed. Plans read it and must say which they reuse.`);
}

/** The standards onboarding proposed and a person hasn't accepted yet, as "key: rule" lines. */
export function proposedStandards(f: Factory, id: string): string[] {
  const p = join(clientDir(f, id), "standards.proposed.json");
  if (!existsSync(p)) return [];
  try {
    return ProposedStandards.parse(JSON.parse(readFileSync(p, "utf8"))).standards.map((s) => `${s.key}: ${s.rule}`);
  } catch {
    return [];
  }
}

/** The paste-ready ideas from the research brief's "## Recommended plays" (the quoted text of each `gw idea` line). */
export function recommendedIdeas(f: Factory, id: string): string[] {
  const p = join(clientDir(f, id), "research", "brief.md");
  if (!existsSync(p)) return [];
  const md = readFileSync(p, "utf8");
  const section = md.split(/^## /m).find((s) => s.startsWith("Recommended plays")) ?? "";
  return [...section.matchAll(/gw idea\s+\S+\s+["“]([^"”]+)["”]/g)].map((m) => m[1]!.trim());
}
