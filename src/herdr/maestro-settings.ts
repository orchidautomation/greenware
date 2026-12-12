/**
 * The maestro's name and the settings file it was started with, in a leaf module so the stage-settings sweep
 * (src/runner/headless.ts) can use them without importing the maestro, which imports that file.
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { type PlayRef, refString } from "../core/play.ts";
import { agentName, herdrBin } from "./cli.ts";

/** Deterministic per play, so a restarted driver finds the live maestro again. ≤32 chars. */
export function maestroName(ref: PlayRef): string {
  const tag = createHash("sha256").update(refString(ref)).digest("hex").slice(0, 4);
  return agentName(["gwm", ref.id.slice(0, 20), tag]);
}

/** A file this young is never stale: its maestro may still be starting and not yet have its Herdr name. */
export const MAESTRO_SETTINGS_GRACE_MS = 5 * 60_000;

const SETTINGS_FILE = /^settings\.json(?:\.[^/]*\.tmp)?$/;

/** One `herdr` command against one server (or the caller's own); null when it couldn't run at all. */
function herdr(args: string[], socket?: string): { status: number | null; output: string } | null {
  const env = { ...process.env };
  if (socket) {
    env.HERDR_SOCKET_PATH = socket;
    delete env.HERDR_SESSION;
  }
  const r = spawnSync(herdrBin(), args, { encoding: "utf8", env, timeout: 5000 });
  return r.error ? null : { status: r.status, output: `${r.stdout ?? ""}\n${r.stderr ?? ""}` };
}

/** The sockets of the Herdr servers that are running, or null when Herdr can't list its sessions. */
function runningServers(): string[] | null {
  const r = herdr(["session", "list", "--json"]);
  if (r?.status !== 0) return null;
  try {
    const { sessions } = JSON.parse(r.output) as { sessions?: Array<{ running?: boolean; socket_path?: unknown }> };
    if (!Array.isArray(sessions) || !sessions.length) return null;
    const running = sessions.filter((s) => s.running !== false).map((s) => s.socket_path);
    return running.every((s): s is string => typeof s === "string" && s !== "") ? (running as string[]) : null;
  } catch {
    return null;
  }
}

/** Whether a server says it has no agent of this name. Any other answer, an error included, is not a no. */
function noSuchAgent(name: string, socket: string): boolean {
  const r = herdr(["agent", "get", name], socket);
  if (!r || r.status === 0) return false;
  try {
    const line = r.output.trim().split("\n").at(-1)!;
    return (JSON.parse(line) as { error?: { code?: string } }).error?.code === "agent_not_found";
  } catch {
    return false;
  }
}

/**
 * Maestro settings files nothing is using. They carry the user's sign-in settings like a stage's, but a maestro
 * outlives every run: it idles beside a play waiting at a gate, holding no lease, and losing its file would lose
 * its deny rules. So a file is stale only when it is past the grace period, its play has no live run, and every
 * running Herdr server answers that it has no such maestro. `live` holds the folders (`<client>--<play>`) with a
 * run lease.
 */
export function staleMaestroSettings(root: string, live: () => Set<string>, now = Date.now()): string[] {
  const dir = join(root, ".greenware", "maestro");
  const listed: Array<{ folder: string; path: string }> = [];
  try {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      for (const name of readdirSync(join(dir, entry.name))) {
        const path = join(dir, entry.name, name);
        if (SETTINGS_FILE.test(name) && now - statSync(path).mtimeMs > MAESTRO_SETTINGS_GRACE_MS) listed.push({ folder: entry.name, path });
      }
    }
  } catch {
    return [];
  }
  if (!listed.length) return [];
  const servers = runningServers();
  if (!servers) return [];
  const running = live();
  const gone = new Map<string, boolean>();
  const isGone = (folder: string) => {
    // A client id may itself hold "--", so try every place the folder name could split.
    const parts = folder.split("--");
    const refs = parts.slice(1).map((_, i) => ({ client: parts.slice(0, i + 1).join("--"), id: parts.slice(i + 1).join("--") }));
    return refs.length > 0 && refs.every((ref) => servers.every((socket) => noSuchAgent(maestroName(ref), socket)));
  };
  return listed
    .filter((x) => {
      if (running.has(x.folder)) return false;
      if (!gone.has(x.folder)) gone.set(x.folder, isGone(x.folder));
      return gone.get(x.folder)!;
    })
    .map((x) => x.path);
}
