import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { addClient, type Factory, findFactoryRoot, initFactory, listClients, loadClient, loadFactory, normalizeDomain, PACKAGE_ROOT, rememberFactory } from "../core/factory.ts";
import { clientReadiness, factoryOnboarded } from "../core/readiness.ts";
import { acceptProposedStandards } from "../core/standards.ts";
import type { Asker } from "../herdr/interactive.ts";
import { CLAY_VERSION, clayVersion, ensureClayCli, launcherDir } from "./claycli.ts";
import { clientLogin, proposedStandards, recommendedIdeas, researchClient } from "./client-setup.ts";
import { runDemo } from "./demo.ts";
import { ttyAsker } from "./tty.ts";

type Log = (line: string) => void;

const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;

function has(bin: string): boolean {
  try {
    return spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 20_000 }).status === 0;
  } catch {
    return false;
  }
}

/** Everything `gw start` touches outside its own logic, so tests can drive it without Clay, Claude or Herdr. */
export interface StartDeps {
  asker?: Asker;
  log?: Log;
  hasClaude?: () => boolean;
  hasHerdr?: () => boolean;
  hasClay?: () => boolean;
  installClay?: () => string;
  demo?: () => Promise<unknown>;
  login?: (f: Factory, id: string) => unknown;
  research?: (f: Factory, id: string) => Promise<void>;
  setupHerdr?: (f: Factory) => Promise<string[]>;
  startPlay?: (f: Factory, client: string, idea: string) => void;
  /** Where a new factory goes unless the person says otherwise. */
  defaultDir?: string;
}

/**
 * `gw start`: the guided first run. Tools, an optional demo, the factory, the first client (Clay login,
 * research, standards) and the first play, each step skipped when it's already done, so running it again
 * picks up where the person left off.
 */
export async function runStart(deps: StartDeps = {}): Promise<number> {
  const log = deps.log ?? console.log;
  const r = deps.asker ?? ttyAsker();
  const ask = async (q: string) => ((await r.question(`${q} › `)) ?? "").trim();
  const yes = async (q: string, def = true) => {
    const a = (await ask(`${q} ${def ? "[Y/n]" : "[y/N]"}`)).toLowerCase();
    return a ? a.startsWith("y") : def;
  };
  try {
    log(bold("Greenware setup"));
    log(dim("Each step is skipped once it's done; run `gw start` again any time to pick up where you left off.\n"));

    // 1. Tools
    log(bold("1. Tools"));
    // A twin factory never calls the Clay CLI, and the scripted runner never calls Claude Code.
    const existing = findFactoryRoot();
    const config = existing ? loadFactory(existing).config : undefined;
    const twinFactory = config?.clay === "twin";
    const claude = (deps.hasClaude ?? (() => has("claude")))();
    if (claude) log("  ✓ Claude Code");
    else if (config?.runner === "scripted") log(dim("  · Claude Code not installed (not needed: this factory replays recorded agents)"));
    else log("  ✗ Claude Code isn't installed. Agents run on it: install it from https://code.claude.com and sign in, then run gw start again.");
    let clay = (deps.hasClay ?? (() => clayVersion() === CLAY_VERSION))();
    if (clay) log("  ✓ Clay CLI");
    else if (twinFactory) log(dim("  · Clay CLI not installed (not needed: this factory runs on the Clay twin)"));
    else if (await yes("  The pinned Clay CLI is needed for real Clay workspaces. Install it now?")) {
      if (deps.installClay) {
        log(`  ✓ Clay CLI → ${deps.installClay()}`);
        process.env.PATH = `${launcherDir()}:${process.env.PATH ?? ""}`;
      } else {
        ensureClayCli((l) => log(`  ${l}`));
      }
      clay = true;
    }
    const herdr = (deps.hasHerdr ?? (() => has("herdr")))();
    log(herdr ? "  ✓ Herdr (plays open as tabs with live agent panes)" : dim("  · Herdr not installed (optional: https://herdr.dev). Plays run in this terminal instead."));

    // 2. Demo
    let root = findFactoryRoot();
    if (!root) {
      log(bold("\n2. See it work"));
      if (await yes("  Run the 1-minute demo on a simulated Clay workspace first? (no account, no cost)")) {
        log("");
        await (deps.demo ?? (() => runDemo((l) => log(`  ${l}`))))();
      }
    }

    // 3. Factory
    log(bold("\n3. Your factory"));
    if (root) log(`  ✓ ${root}`);
    else {
      log(dim("  One folder holds your clients and plays. Keep it in its own private git repo if you want history."));
      const fallback = deps.defaultDir ?? join(process.env.HOME ?? "~", "factory");
      const dir = resolve((await ask(`  Where should it live? [${fallback}]`)).replace(/^~(?=$|\/)/, process.env.HOME ?? "~") || fallback);
      mkdirSync(dir, { recursive: true });
      const made = !existsSync(join(dir, "factory.yaml"));
      root = made ? initFactory(dir, { runner: herdr ? "herdr" : "headless", clay: "live" }).root : dir;
      log(`  ✓ ${root}`);
      if (made) {
        log(dim(`  It runs real agents (runner: ${herdr ? "herdr" : "headless"}) against real Clay workspaces (clay: live), so the next step signs in to Clay.`));
        log(dim("  No Clay account yet? Stop here and try a twin factory: gw init ~/twin-factory --runner scripted --clay twin"));
      }
    }
    rememberFactory(root);
    let f = loadFactory(root);
    if (herdr) {
      const { setupHerdr } = await import("../herdr/commands.ts");
      for (const line of await (deps.setupHerdr ?? setupHerdr)(f)) log(`  ${line.replace(/\n/g, "\n  ")}`);
      f = loadFactory(root);
      const { offerTrust } = await import("../runner/claude-trust.ts");
      await offerTrust(f.root, (q) => r.question(`  ${q}`), (l) => log(`  ${l}`));
    }

    // 4. Client
    log(bold("\n4. Your first client"));
    const unready = listClients(f).find((id) => !clientReadiness(f, id).ready);
    let id = unready ?? listClients(f)[0];
    if (unready) log(`  Continuing with ${unready}.`);
    else if (id) log(`  ✓ ${id} is ready.`);
    else {
      const domainIn = await ask("  The client's company domain (e.g. acme.com; blank to stop here)");
      if (!domainIn) return finish(log, "gw client add <id> --domain <company.com>");
      const domain = normalizeDomain(domainIn);
      const suggested = domain.split(".")[0]!.replace(/[^a-z0-9-]/g, "");
      id = (await ask(`  A short id for it [${suggested}]`)) || suggested;
      addClient(f, { id, name: suggested.charAt(0).toUpperCase() + suggested.slice(1), domain });
      log(`  ✓ Added ${id}`);
    }
    const cid: string = id!;
    const missing = (key: string) => clientReadiness(f, cid).items.find((i) => i.key === key)?.state !== "done";
    if (missing("login")) {
      if (!clay && f.config.clay !== "twin") {
        log("  The Clay CLI is needed to sign in. Install it (run gw start again), then continue.");
        return finish(log);
      }
      if (!(await yes(`  Sign in to ${cid}'s Clay workspace now?`))) return finish(log, `gw client login ${cid}`);
      try {
        await (deps.login ?? ((ff, i) => clientLogin(ff, i, { log: (l) => log(`  ${l}`), ask: (q) => r.question(`  ${q}`) })))(f, cid);
      } catch (e) {
        log(`  ${(e as Error).message}`);
        return finish(log, `gw client login ${cid}`);
      }
    }
    if (missing("context") || missing("workspace") || missing("functions")) {
      // Scripted research replays fixtures, so only real agents need Claude Code.
      if (!claude && f.config.runner !== "scripted") return finish(log, `install Claude Code, then gw client research ${cid}`);
      if (!(await yes(`  Research ${loadClient(f, cid).domain ?? cid} and its Clay workspace now? Agents read the website and the workspace (read-only); about 5–10 minutes`))) {
        return finish(log, `gw client research ${cid}`);
      }
      await (deps.research ?? ((ff, i) => researchClient(ff, i, { log: (l) => log(`  ${l}`) })))(f, cid);
    }
    const proposed = proposedStandards(f, cid);
    if (proposed.length) {
      log("\n  Research proposed these standards: rules every play for this client must follow.");
      for (const s of proposed) log(`   · ${s}`);
      log(dim("  Items marked (confirm) are inferences; change any later with gw client standard."));
      if (await yes("  Accept them?")) {
        acceptProposedStandards(f, cid);
        log("  ✓ Standards accepted");
      } else return finish(log, `review clients/${cid}/standards.proposed.json, then gw client standards ${cid} --accept`);
    }
    const readiness = clientReadiness(f, cid);
    if (!readiness.ready) {
      log(`\n  ${cid} needs a few more things before its first play:`);
      for (const i of readiness.items.filter((x) => x.required && x.state !== "done")) log(`   ✗ ${i.title}${i.next ? `: ${i.next}` : ""}`);
      return finish(log);
    }
    log(`  ✓ ${cid} is ready for plays`);
    factoryOnboarded(f);

    // 5. First play
    log(bold("\n5. Your first play"));
    const ideas = recommendedIdeas(f, cid);
    if (ideas.length) {
      log("  Research recommends:");
      ideas.forEach((idea, n) => log(`   ${n + 1}. ${idea}`));
    }
    const pick = await ask(`  ${ideas.length ? "Pick a number, or describe" : "Describe"} the play in your own words (blank to stop here)`);
    if (!pick) return finish(log, `gw idea ${cid} "<the raw ask>"`);
    const idea = /^\d+$/.test(pick) && ideas[Number(pick) - 1] ? ideas[Number(pick) - 1]! : pick;
    (deps.startPlay ?? startPlay)(f, cid, idea);
    return finish(log);
  } finally {
    r.close();
  }
}

/** Start a play exactly as `gw idea` does (Herdr tab, or this terminal). */
function startPlay(f: Factory, client: string, idea: string): void {
  spawnSync(process.execPath, [join(PACKAGE_ROOT, "src", "cli", "main.ts"), "idea", client, idea], { stdio: "inherit", env: { ...process.env, GW_HOME: f.root } });
}

function finish(log: Log, next?: string): number {
  if (next) log(`\n${bold("Next:")} ${next}   ${dim("(or run gw start again)")}`);
  log(`\n${bold("Everyday commands")}`);
  log("  gw status                  every play and what it's waiting on");
  log("  gw questions <play>        answer what a play needs from you (or the maestro asks you, in Herdr)");
  log("  gw approve <play> --gate A approve a plan; Gate B approves publishing");
  log("  gw idea <client> \"<ask>\"   start another play");
  log(dim("  In Herdr: prefix+m board · prefix+u questions · prefix+y gates · prefix+i new idea"));
  log(dim("  Or skip the commands: open Claude Code and ask \"what's waiting on me?\""));
  return 0;
}
