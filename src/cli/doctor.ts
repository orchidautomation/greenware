import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { clayConfigHome, type Factory, findFactoryRoot, listClients, loadClient, loadFactory, PACKAGE_ROOT } from "../core/factory.ts";
import { Herdr } from "../herdr/cli.ts";

export interface Check {
  name: string;
  ok: boolean | null; // null = optional and absent
  detail: string;
  fix?: string;
}

function version(bin: string, args = ["--version"]): string | null {
  try {
    const r = spawnSync(bin, args, { encoding: "utf8", timeout: 10_000 });
    return r.status === 0 ? (r.stdout || r.stderr).trim().split("\n")[0]! : null;
  } catch {
    return null;
  }
}

function git(dir: string, args: string[]): string | null {
  const r = spawnSync("git", ["-C", dir, ...args], { encoding: "utf8", timeout: 10_000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * Which copy of Greenware this `gw` runs. A live factory must run released code: a development checkout
 * switched to a feature branch, or with uncommitted edits, would run half-written engine code on client plays.
 * `live` makes a bad checkout a failure; otherwise (twin, development) it is a note.
 */
export function toolCheckout(dir: string, live: boolean): Check {
  const name = "greenware checkout";
  const head = git(dir, ["rev-parse", "--short", "HEAD"]);
  if (!head) return { name, ok: true, detail: `${dir} (installed package, not a git checkout)` };
  const branch = git(dir, ["rev-parse", "--abbrev-ref", "HEAD"]) ?? "?";
  const dirty = (git(dir, ["status", "--porcelain", "--untracked-files=no"]) ?? "").split("\n").filter(Boolean).length;
  const hasMain = git(dir, ["rev-parse", "--verify", "--quiet", "origin/main"]) !== null;
  const onMain = branch === "main" || (hasMain && git(dir, ["merge-base", "--is-ancestor", "HEAD", "origin/main"]) !== null);
  const behind = hasMain ? Number(git(dir, ["rev-list", "--count", "HEAD..origin/main"]) ?? "0") : 0;
  const where = `${dir} · ${branch === "HEAD" ? "detached" : branch} @ ${head}${behind ? ` · ${behind} commit${behind === 1 ? "" : "s"} behind origin/main` : ""}`;
  if (!dirty && onMain) return { name, ok: true, detail: where };
  const problem = [dirty ? `${dirty} uncommitted change${dirty === 1 ? "" : "s"}` : "", onMain ? "" : "not on main"].filter(Boolean).join(", ");
  return {
    name,
    ok: live ? false : null,
    detail: `${where} · ${problem}`,
    fix: "run live plays from an installed release (curl -fsSL https://github.com/orchidautomation/greenware/releases/latest/download/install.sh | bash), or a clean checkout of main separate from development (git worktree add --detach ~/.greenware/live origin/main)",
  };
}

/** Everything a new GTM engineer needs, checked in one place, with the fix for each gap. */
export function runDoctor(): Check[] {
  const checks: Check[] = [];
  checks.push({ name: "bun", ok: true, detail: Bun.version });
  const claude = version(process.env.GW_CLAUDE_BIN ?? "claude");
  checks.push({ name: "claude (Claude Code)", ok: Boolean(claude), detail: claude ?? "not found", fix: "Install Claude Code and sign in: https://code.claude.com" });
  const clayBin = process.env.GW_CLAY_BIN ?? "clay";
  const clay = version(clayBin);
  checks.push({
    name: "clay (official Clay CLI)",
    ok: clay ? true : null,
    detail: clay ?? "not installed (fine for twin mode)",
    fix: "In Claude Code: /plugin marketplace add clay-run/agent-plugins, then /plugin install clay@clay-plugins (or npm i -g @clay-run/cli)",
  });
  const h = new Herdr();
  const herdr = version(h.bin);
  checks.push({ name: "herdr", ok: herdr ? (h.available() ? true : null) : null, detail: herdr ? `${herdr}${h.available() ? " · server running" : " · server not running"}` : "not installed (optional)", fix: "https://herdr.dev, then `gw herdr setup` inside your factory" });

  const root = findFactoryRoot();
  if (!root) {
    checks.push({ name: "factory", ok: false, detail: "no factory.yaml here or above", fix: "gw init (in the folder that will hold your clients and plays)" });
    return checks;
  }
  let f: Factory;
  try {
    f = loadFactory();
  } catch (e) {
    checks.push({ name: "factory", ok: false, detail: (e as Error).message });
    return checks;
  }
  checks.push({ name: "factory", ok: true, detail: `${f.root} · runner=${f.config.runner} · clay=${f.config.clay}` });
  checks.push(toolCheckout(PACKAGE_ROOT, f.config.clay === "live"));
  const clients = listClients(f);
  if (!clients.length) checks.push({ name: "clients", ok: false, detail: "none yet", fix: "gw client add <id> --workspace-id <clay-workspace-id>" });
  for (const id of clients) {
    const c = loadClient(f, id);
    const home = clayConfigHome(f, c);
    if (f.config.clay === "twin") {
      checks.push({ name: `client ${id}`, ok: true, detail: "twin mode (no Clay login needed)" });
      continue;
    }
    if (!c.clayWorkspaceId) {
      checks.push({ name: `client ${id}`, ok: false, detail: "no clayWorkspaceId pinned", fix: `set clayWorkspaceId in clients/${id}/client.yaml` });
      continue;
    }
    if (!clay) {
      checks.push({ name: `client ${id}`, ok: false, detail: "live mode needs the clay CLI", fix: "install the Clay CLI (see above)" });
      continue;
    }
    const r = spawnSync(clayBin, ["whoami"], { encoding: "utf8", env: { ...process.env, CLAY_CONFIG_HOME: home }, timeout: 30_000 });
    let ws: string | undefined;
    try {
      ws = (JSON.parse(r.stdout) as { workspace?: { id?: string } }).workspace?.id;
    } catch {
      /* not signed in */
    }
    checks.push(
      ws === c.clayWorkspaceId
        ? { name: `client ${id}`, ok: true, detail: `signed in to ${ws}` }
        : {
            name: `client ${id}`,
            ok: false,
            detail: ws ? `signed in to ${ws}, expected ${c.clayWorkspaceId}` : `not signed in (${existsSync(home) ? "login expired?" : "no login yet"})`,
            fix: `CLAY_CONFIG_HOME=${home} clay login --device`,
          },
    );
  }
  return checks;
}

export function printDoctor(checks: Check[]): number {
  for (const c of checks) {
    const mark = c.ok === true ? "✓" : c.ok === null ? "·" : "✗";
    console.log(`${mark} ${c.name.padEnd(26)} ${c.detail}`);
    if (c.ok !== true && c.fix) console.log(`  ${" ".repeat(26)} → ${c.fix}`);
  }
  return checks.some((c) => c.ok === false) ? 1 : 0;
}
