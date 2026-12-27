import { cpSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join, relative } from "node:path";
import { clayConfigHome, clientDir, type Factory, FactoryError, loadClient } from "../core/factory.ts";
import { functionsProposalBase } from "../core/functions.ts";
import { sha256 } from "../core/fsutil.ts";
import { ProposedStandards, shownRule } from "../core/standards.ts";
import { resolveFieldProposal } from "../core/fields.ts";
import { otherClientsPinning, sharedWorkspaceMessage } from "../core/workspace-owner.ts";
import { contextProposalBase, loginWorkspaces, onboardClient, pinWorkspace, recordContextBaseline, signedInElsewhere, type SignedInWorkspace, workspaceMismatch, workspaceRefusal } from "../core/onboard.ts";
import type { ClientConfig } from "../core/schemas.ts";
import { clayVersion, runClay } from "./claycli.ts";
import { dim, fields, green, yellow } from "./format.ts";

/** A path relative to where the person is, when it's under there; else the full path. */
const shown = (path: string) => (relative(process.cwd(), path).startsWith("..") ? path : relative(process.cwd(), path));

type Log = (line: string) => void;

export interface LoginOptions {
  log?: Log;
  /** Asks the person at the keyboard; without it, anything that needs a person fails with the flag to pass instead. */
  ask?: (prompt: string) => Promise<string | null>;
  /** The workspace to pin, when the client's login is signed in to several (`--workspace <id>`). */
  workspace?: string;
  /** Pin a workspace whose name doesn't look like the client's without asking (`--yes`). */
  yes?: boolean;
}

function signIn(f: Factory, c: ClientConfig, log: Log): void {
  if (!clayVersion()) throw new FactoryError("The Clay CLI isn't installed. Run `gw doctor --fix` to install the pinned version.");
  log(`Sign in to ${c.name ?? c.id}'s Clay workspace. A browser code follows; this login is used only for ${c.id}.`);
  const r = runClay(["login", "--device"], { env: { ...process.env, CLAY_CONFIG_HOME: clayConfigHome(f, c) }, stdio: "inherit" });
  if (r.status !== 0) throw new FactoryError(`Clay sign-in didn't finish. Try again: gw client login ${c.id}`);
}

/**
 * Point the client's own login at another of its signed-in workspaces. A person at the terminal does this,
 * like `clay login`; clayx refuses `workspaces switch` to everyone else, so agents never move a login.
 */
function switchWorkspace(f: Factory, c: ClientConfig, workspaceId: string): void {
  if (f.config.clay === "twin") throw new FactoryError("The twin has one workspace; there is nothing to switch to.");
  const r = runClay(["workspaces", "switch", workspaceId], { env: { ...process.env, CLAY_CONFIG_HOME: clayConfigHome(f, c) } });
  if (r.status !== 0) throw new FactoryError(`Couldn't switch ${c.id}'s Clay login to ${workspaceId}: ${(r.stderr ?? "").trim().slice(0, 200)}`);
}

const label = (w: { id: string; name: string | null }) => `${w.id}${w.name ? ` (${w.name})` : ""}`;

/**
 * Which signed-in workspace the client should use: the pinned one, --workspace, the person's pick among
 * several, or the only one. Returns that one, and how many workspaces the login is signed in to.
 */
async function chooseWorkspace(f: Factory, c: ClientConfig, opts: LoginOptions, log: Log): Promise<{ chosen: string; count: number }> {
  if (opts.workspace && c.clayWorkspaceId && opts.workspace !== c.clayWorkspaceId) {
    throw new FactoryError(`${c.id} is already pinned to workspace ${c.clayWorkspaceId}. To move it, fix clayWorkspaceId in client.yaml first.`);
  }
  const { active, all } = loginWorkspaces(f, c.id);
  const want = opts.workspace ?? c.clayWorkspaceId;
  let target: SignedInWorkspace | undefined;
  if (want) {
    target = all.find((w) => w.id === want);
    if (!target) {
      throw new FactoryError(
        c.clayWorkspaceId
          ? `${c.id} is pinned to workspace ${want}, but its Clay login isn't signed in to it (signed in: ${all.map(label).join(", ")}). Sign in to the right workspace, or fix clayWorkspaceId in client.yaml.`
          : `${c.id}'s Clay login isn't signed in to ${want}. Signed in: ${all.map(label).join(", ")}`,
      );
    }
  } else if (all.length > 1) {
    const list = all.map((w, i) => `  ${i + 1}. ${label(w)}${w.active ? " (active)" : ""}`).join("\n");
    if (!opts.ask) throw new FactoryError(`${c.id}'s Clay login is signed in to ${all.length} workspaces:\n${list}\nChoose one: gw client login ${c.id} --workspace <id>`);
    log(`${c.id}'s Clay login is signed in to ${all.length} workspaces:\n${list}`);
    const n = all.findIndex((w) => w.active) + 1;
    const typed = await opts.ask(`Which one is ${c.name}'s? [${n}] › `);
    // Enter takes the active one; Ctrl-D, Esc or a closed window takes none.
    if (typed === null) throw new FactoryError(`No workspace was chosen. Nothing was pinned. Choose one: gw client login ${c.id}`);
    const answer = typed.trim();
    target = answer ? (all[Number(answer) - 1] ?? all.find((w) => w.id === answer)) : active;
    if (!target) throw new FactoryError(`"${answer}" isn't one of the listed workspaces. Nothing was pinned.`);
  }
  // One workspace = one client (ORCHID-243): refuse before switching the login, so nothing changes.
  const others = otherClientsPinning(f, (target ?? active).id, c.id);
  if (others.length) throw new FactoryError(sharedWorkspaceMessage(c.id, (target ?? active).id, others));
  if (target && target.id !== active.id) {
    switchWorkspace(f, c, target.id);
    log(`Switched ${c.id}'s Clay login to ${label(target)}.`);
  }
  return { chosen: (target ?? active).id, count: all.length };
}

/**
 * Choose, check and pin the client's workspace once its login is signed in. A workspace whose name doesn't
 * look like the client's (a personal workspace, or no shared name) is pinned only after a person confirms
 * it, and the confirmation is kept in client.yaml so it is asked once.
 */
export async function pinClientWorkspace(f: Factory, id: string, opts: LoginOptions = {}): Promise<{ id: string; name?: string }> {
  const log = opts.log ?? console.log;
  const c = loadClient(f, id);
  const { chosen, count } = await chooseWorkspace(f, c, opts, log);
  const { active } = loginWorkspaces(f, id);
  // The login can move while the list is open: what follows is about the workspace they chose, or nothing is pinned.
  if (active.id !== chosen) throw new FactoryError(signedInElsewhere(id));
  const doubt = c.clayWorkspaceConfirmed ? null : workspaceMismatch(c, active.name);
  if (doubt) {
    log(`! ${label(active)} may not be ${c.name}'s workspace: ${doubt}. Every play for ${id} would read and build there.`);
    let ok = opts.yes === true;
    if (!ok && opts.ask) ok = /^y(es)?$/i.test(((await opts.ask(`Pin it to ${id} anyway? [y/N] › `)) ?? "").trim());
    if (!ok) {
      throw new FactoryError(
        opts.ask ? `Not pinned. Sign ${id} in to ${c.name}'s own Clay workspace (it is kept alongside this one), then run gw client login ${id} again.` : workspaceRefusal(c, active, doubt, count > 1),
      );
    }
  }
  // Checked again as it is pinned: the yes above was for that workspace too.
  const { workspace } = pinWorkspace(f, id, { confirmed: true, only: chosen });
  log(`✓ ${id} → Clay workspace ${workspace.id}${workspace.name ? ` (${workspace.name})` : ""}${doubt ? ", confirmed as theirs" : ""}`);
  return workspace;
}

/**
 * Sign a client in to Clay and pin its workspace, in one step. Each client has its own Clay login
 * (CLAY_CONFIG_HOME under the client folder). Already signed in: just pins. Twin mode: just pins.
 */
export async function clientLogin(f: Factory, id: string, opts: LoginOptions = {}): Promise<{ id: string; name?: string }> {
  const log = opts.log ?? console.log;
  const c = loadClient(f, id);
  if (f.config.clay !== "twin") {
    let signedIn = false;
    try {
      loginWorkspaces(f, id);
      signedIn = true;
    } catch (e) {
      if (!(e instanceof FactoryError) || !/not signed in/.test(e.message)) throw e;
    }
    if (!signedIn) signIn(f, c, log);
  }
  return pinClientWorkspace(f, id, { ...opts, log });
}

/**
 * Everything `gw client research` does: company and workspace research, workspace facts, the function shortlist.
 * Result lines go to `log` (stdout by default); progress goes to `progress` (stderr by default, or `log` when
 * only `log` is given), so a script reading stdout gets just the result.
 */
export async function researchClient(f: Factory, id: string, opts: { domain?: string; model?: string; skipFunctions?: boolean; log?: Log; progress?: Log } = {}): Promise<void> {
  const log = opts.log ?? console.log;
  const progress = opts.progress ?? opts.log ?? console.error;
  const r = await onboardClient(f, id, {
    domain: opts.domain,
    model: opts.model,
    log: progress,
    onEvent: (type, data) => {
      if (type !== "agent.tool") return;
      const input = (data.input ?? {}) as Record<string, unknown>;
      const what = input.url ?? input.query ?? input.file_path ?? input.pattern ?? "";
      progress(`  · ${String(data.name)} ${String(what).slice(0, 110)}`);
    },
  });
  const dir = join(f.root, "clients", id);
  const { audiencesNote, refreshWorkspace } = await import("../core/workspace.ts");
  const note = audiencesNote(await refreshWorkspace(f, id));
  log("");
  log(`${green("✓")} Researched ${id}${r.costUsd ? ` ($${r.costUsd.toFixed(2)})` : ""}.`);
  const context = r.installed === "CLAUDE.md" ? join(dir, "CLAUDE.md") : join(dir, "CLAUDE.proposed.md");
  const files = fields([
    [r.installed === "CLAUDE.md" ? "  client context" : "  proposed context", shown(context)],
    ["  research brief", shown(r.briefPath)],
    ["  workspace facts", shown(join(dir, "workspace.json"))],
    ["  evidence", shown(r.workDir)],
  ]);
  for (const l of files.split("\n")) log(l);
  if (r.installed !== "CLAUDE.md") {
    const why = r.contextReason === "edited" ? "CLAUDE.md was edited by hand and kept" : "a newer research proposal is waiting";
    log(`  ${yellow("!")} ${why}: ${shown(join(dir, "CLAUDE.proposed.md"))}`);
    log(dim(`    accept it: gw client research ${id} --accept-proposal`));
    log(dim(`    discard it: gw client research ${id} --discard-proposal`));
  }
  if (note) log(`  ${yellow("!")} ${note}`);
  if (r.proposedFields.length) {
    log(`  ${yellow("!")} proposed field map: ${shown(join(dir, "fields.proposed.yaml"))}`);
    for (const line of r.proposedFields) log(`      ${line}`);
    log(dim(`    accept it: gw client research ${id} --accept-proposal`));
    log(dim(`    discard it: gw client research ${id} --discard-proposal`));
  }
  if (r.profileRead) {
    log(`  ${yellow("!")} the client's own customer profile was read, clause by clause. Approve it before the proposed standards: accepting those puts research's rewording in force instead.`);
    log(dim(`    see it: gw client icp ${id}`));
  }
  const { holdoutsOffer } = await import("../core/readiness.ts");
  for (const l of holdoutsOffer(f, id)) log(`  ${l}`);
  if (!opts.skipFunctions) {
    log("");
    await runShortlist(f, id, opts.model, false, log, progress);
  }
}

/** `gw client functions`: result lines to `log` (stdout), progress to `progress` (stderr unless a `log` is given). */
export async function runShortlist(f: Factory, clientId: string, model?: string, force = false, log: Log = console.log, progress: Log = log === console.log ? console.error : log): Promise<void> {
  const { shortlistFunctions } = await import("../core/functions.ts");
  const r = await shortlistFunctions(f, clientId, {
    model,
    force,
    log: progress,
    onEvent: (type, data) => {
      if (type !== "agent.tool") return;
      const input = (data.input ?? {}) as Record<string, unknown>;
      progress(`  · ${String(data.name)} ${String(input.file_path ?? input.pattern ?? "").slice(0, 110)}`);
    },
  });
  log(`Function shortlist${r.costUsd ? ` ($${r.costUsd.toFixed(2)})` : ""}: ${shown(r.path)}`);
  if (r.installed === "functions.proposed.md") {
    log(`  ${yellow("!")} a newer function shortlist proposal is waiting: ${shown(join(clientDir(f, clientId), "functions.proposed.md"))}`);
    log(dim(`    accept it: gw client functions ${clientId} --accept-proposal`));
    log(dim(`    discard it: gw client functions ${clientId} --discard-proposal`));
  }
  log(`  ${r.functions} functions placed. Plans read it and must say which they reuse.`);
}

/**
 * Accept a newer onboarding proposal as the client's file, or discard it. Accepting replaces the current file
 * with the proposal (which the agent wrote from it as context), so the person never has to merge by hand.
 */
export function resolveProposal(f: Factory, id: string, kind: "context" | "functions", action: "accept" | "discard"): string {
  const dir = clientDir(f, id);
  const [target, proposed, command] = kind === "context"
    ? ["CLAUDE.md", "CLAUDE.proposed.md", `gw client research ${id}`]
    : ["functions.md", "functions.proposed.md", `gw client functions ${id}`];
  const path = join(dir, proposed);
  if (!existsSync(path)) throw new FactoryError(`No ${proposed} to ${action}: run \`${command}\` first.`);
  if (action === "accept") {
    // A proposal was written from the current file as it was then. Refuse if it changed since, so an
    // explicit accept never silently drops a later hand edit.
    const base = kind === "context" ? contextProposalBase(f, id) : functionsProposalBase(f, id);
    if (base && sha256([readFileSync(join(dir, target), "utf8")]) !== base) {
      throw new FactoryError(`${target} changed since this proposal was written (edited by hand?). Rerun \`${command}\` to propose from the current file, or \`${command} --discard-proposal\` to keep it.`);
    }
    cpSync(path, join(dir, target));
    rmSync(path);
    if (kind === "context") recordContextBaseline(f, id);
    return `accepted ${proposed} as ${target}`;
  }
  rmSync(path);
  return `discarded ${proposed}; ${target} is unchanged`;
}

/** `gw client research --accept-proposal|--discard-proposal`: the context proposal, the field-map proposal, or both. */
export function resolveResearchProposal(f: Factory, id: string, action: "accept" | "discard"): string[] {
  const has = (file: string) => existsSync(join(clientDir(f, id), file));
  const fieldsWaiting = has("fields.proposed.yaml");
  // With nothing waiting at all, the context path says so.
  const lines = has("CLAUDE.proposed.md") || !fieldsWaiting ? [resolveProposal(f, id, "context", action)] : [];
  if (fieldsWaiting) lines.push(resolveFieldProposal(f, id, action));
  return lines;
}

/** The standards onboarding proposed and a person hasn't accepted yet, as "key: rule" lines. */
export function proposedStandards(f: Factory, id: string): string[] {
  const p = join(clientDir(f, id), "standards.proposed.json");
  if (!existsSync(p)) return [];
  try {
    return ProposedStandards.parse(JSON.parse(readFileSync(p, "utf8"))).standards.map((s) => `${s.key}: ${shownRule(s.rule)}`);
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
