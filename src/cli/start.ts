import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { addClient, BUN_RUN_FLAGS, type Factory, findFactoryRoot, initFactory, listClients, loadClient, loadFactory, normalizeDomain, PACKAGE_ROOT, rememberFactory } from "../core/factory.ts";
import { clientReadiness, factoryOnboarded, holdoutsOffer } from "../core/readiness.ts";
import { acceptProposedStandards } from "../core/standards.ts";
import { herdrBin } from "../herdr/cli.ts";
import type { Asker } from "../herdr/interactive.ts";
import { HERDR_UPDATE_FIX, herdrTooOld, herdrTooOldMessage, herdrVersionLine } from "../herdr/version.ts";
import { clayBin, CLAY_VERSION, clayVersion, ensureClayCli } from "./claycli.ts";
import { syncClayAssets } from "./clay-maintenance.ts";
import { clientLogin, proposedStandards, recommendedIdeas, researchClient } from "./client-setup.ts";
import { runDemo } from "./demo.ts";
import { bold, dim, green, nextLine, red, yellow } from "./format.ts";
import { ttyAsker } from "./tty.ts";

type Log = (line: string) => void;

const done = (s: string) => `  ${green("✓")} ${s}`;
const failed = (s: string) => `  ${red("✗")} ${s}`;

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
  /** `herdr --version`'s first line, read only when Herdr is installed. */
  herdrVersion?: () => string | null;
  hasClay?: () => boolean;
  installClay?: () => string;
  syncClay?: (bin: string) => Promise<void>;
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
    log(dim("Each step is skipped once it's done: run gw start again to pick up here.\n"));

    // 1. Tools
    log(bold("1. Tools"));
    // A twin factory never calls the Clay CLI, and the scripted runner never calls Claude Code.
    const existing = findFactoryRoot();
    const config = existing ? loadFactory(existing).config : undefined;
    const twinFactory = config?.clay === "twin";
    const claude = (deps.hasClaude ?? (() => has("claude")))();
    if (claude) log(done("Claude Code"));
    else if (config?.runner === "scripted") log(dim("  · No Claude Code (not needed: this factory replays recorded agents)"));
    else {
      log(failed("Claude Code isn't installed, and agents run on it"));
      log(dim("    Install it from https://code.claude.com and sign in, then gw start again."));
    }
    let clay = (deps.hasClay ?? (() => clayVersion() === CLAY_VERSION))();
    let installedClayBin: string | null = null;
    if (clay) log(done("Clay CLI"));
    else if (twinFactory) log(dim("  · No Clay CLI (not needed: this factory runs on the Clay twin)"));
    else {
      log(dim("  The pinned Clay CLI is needed for real Clay workspaces."));
      if (await yes("  Install it now?")) {
        if (deps.installClay) {
          installedClayBin = deps.installClay();
          log(done(`Clay CLI → ${installedClayBin}`));
        } else {
          installedClayBin = ensureClayCli((l) => log(`  ${l}`));
        }
        clay = true;
      }
    }
    if (clay && !twinFactory) {
      if (deps.syncClay) {
        await deps.syncClay(installedClayBin ?? clayBin());
      } else if (!deps.hasClay && !deps.installClay) {
        try {
          await syncClayAssets(installedClayBin ?? clayBin(), (l) => log(`  ${l}`));
        } catch (e) {
          log(`  ${yellow("!")} Couldn't refresh Clay catalog/skills (${e instanceof Error ? e.message : String(e)}); run gw doctor --fix to retry.`);
        }
      }
    }
    const herdrInstalled = (deps.hasHerdr ?? (() => has("herdr")))();
    // A Herdr older than the minimum is treated as absent: the factory runs headless and setup doesn't link the plugin.
    const herdrOld = herdrInstalled ? herdrTooOld((deps.herdrVersion ?? (() => herdrVersionLine(herdrBin())))()) : null;
    const herdr = herdrInstalled && !herdrOld;
    if (herdrOld) log(`  ${yellow("!")} ${herdrTooOldMessage(herdrOld)}. Plays run in this terminal; ${HERDR_UPDATE_FIX}.`);
    else log(herdr ? done("Herdr: plays open as tabs with live agent panes") : dim("  · No Herdr (optional, https://herdr.dev): plays run in this terminal"));

    // 2. Demo
    let root = findFactoryRoot();
    if (!root) {
      log(bold("\n2. See it work"));
      log(dim("  A whole play on a simulated Clay workspace: no account, no cost."));
      if (await yes("  Run the 1-minute demo first?")) {
        log("");
        await (deps.demo ?? (() => runDemo((l) => log(`  ${l}`))))();
      }
    }

    // 3. Factory
    log(bold("\n3. Your factory"));
    if (root) log(done(root));
    else {
      log(dim("  One folder holds your clients and plays (a private git repo keeps history)."));
      const fallback = deps.defaultDir ?? join(process.env.HOME ?? "~", "factory");
      const dir = resolve((await ask(`  Where should it live? [${fallback}]`)).replace(/^~(?=$|\/)/, process.env.HOME ?? "~") || fallback);
      mkdirSync(dir, { recursive: true });
      const made = !existsSync(join(dir, "factory.yaml"));
      root = made ? initFactory(dir, { runner: herdr ? "herdr" : "headless", clay: "live" }).root : dir;
      log(done(root));
      if (made) {
        log(dim(`  It runs real agents (runner: ${herdr ? "herdr" : "headless"}) on real Clay workspaces (clay: live),`));
        log(dim("  so the next step signs in to Clay. No Clay account yet? Stop here and try"));
        log(dim("  a twin factory: gw init ~/twin-factory --runner scripted --clay twin"));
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
    else if (id) log(done(`${id} is ready`));
    else {
      const domainIn = await ask("  The client's company domain (e.g. acme.com; blank to stop here)");
      if (!domainIn) return finish(log, "gw client add <id> --domain <company.com>");
      const domain = normalizeDomain(domainIn);
      const suggested = domain.split(".")[0]!.replace(/[^a-z0-9-]/g, "");
      id = (await ask(`  A short id for it [${suggested}]`)) || suggested;
      addClient(f, { id, name: suggested.charAt(0).toUpperCase() + suggested.slice(1), domain });
      log(done(`Added ${id}`));
    }
    const cid: string = id!;
    const missing = (key: string) => clientReadiness(f, cid).items.find((i) => i.key === key)?.state !== "done";
    if (missing("login")) {
      if (!clay && f.config.clay !== "twin") {
        log(failed("The Clay CLI is needed to sign in"));
        return finish(log, "gw doctor --fix", cid, "installs the pinned Clay CLI; then gw start again");
      }
      if (!(await yes(`  Sign in to ${cid}'s Clay workspace now?`))) return finish(log, `gw client login ${cid}`, cid);
      try {
        await (deps.login ?? ((ff, i) => clientLogin(ff, i, { log: (l) => log(`  ${l}`), ask: (q) => r.question(`  ${q}`) })))(f, cid);
      } catch (e) {
        log(failed((e as Error).message));
        return finish(log, `gw client login ${cid}`, cid);
      }
    }
    if (missing("context") || missing("workspace") || missing("functions")) {
      // Scripted research replays fixtures, so only real agents need Claude Code.
      if (!claude && f.config.runner !== "scripted") return finish(log, `gw client research ${cid}`, cid, "once Claude Code is installed");
      log(dim("  Agents read the website and the Clay workspace (read-only), 5–10 minutes."));
      if (!(await yes(`  Research ${loadClient(f, cid).domain ?? cid} and its workspace now?`))) {
        return finish(log, `gw client research ${cid}`, cid);
      }
      await (deps.research ?? ((ff, i) => researchClient(ff, i, { log: (l) => log(`  ${l}`) })))(f, cid);
    }
    const proposed = proposedStandards(f, cid);
    if (proposed.length) {
      log("\n  Research proposed these standards, rules every play for this client follows:");
      for (const s of proposed) log(`   · ${s}`);
      log(dim("  (confirm) marks an inference; change any later with gw client standard."));
      if (await yes("  Accept them?")) {
        acceptProposedStandards(f, cid);
        log(done("Standards accepted"));
      } else return finish(log, `gw client standards ${cid} --accept`, cid, `after reviewing clients/${cid}/standards.proposed.json`);
    }
    const readiness = clientReadiness(f, cid);
    if (!readiness.ready) {
      const todo = readiness.items.filter((x) => x.required && x.state !== "done");
      log(`\n  ${cid} needs a few more things before its first play:`);
      for (const i of todo) log(`  ${failed(i.title)}${i.next ? dim(`  ${i.next}`) : ""}`);
      return finish(log, todo.find((i) => i.next?.startsWith("gw "))?.next ?? `gw client status ${cid}`, cid);
    }
    log(done(`${cid} is ready for plays`));
    for (const l of holdoutsOffer(f, cid)) log(dim(`  ${l}`));
    factoryOnboarded(f);

    // 5. First play
    log(bold("\n5. Your first play"));
    const ideas = recommendedIdeas(f, cid);
    if (ideas.length) {
      log("  Research recommends:");
      ideas.forEach((idea, n) => log(`   ${n + 1}. ${idea}`));
    }
    const pick = await ask(`  ${ideas.length ? "Pick a number, or describe" : "Describe"} the play in your own words (blank to stop here)`);
    if (!pick) return finish(log, `gw idea ${cid} "<the raw ask>"`, cid);
    const idea = /^\d+$/.test(pick) && ideas[Number(pick) - 1] ? ideas[Number(pick) - 1]! : pick;
    (deps.startPlay ?? startPlay)(f, cid, idea);
    return finish(log, `gw status ${cid}`, cid, "where the play is and what it's waiting on");
  } finally {
    r.close();
  }
}

/** Start a play exactly as `gw idea` does (Herdr tab, or this terminal). */
function startPlay(f: Factory, client: string, idea: string): void {
  spawnSync(process.execPath, [...BUN_RUN_FLAGS, join(PACKAGE_ROOT, "src", "cli", "main.ts"), "idea", client, idea], { stdio: "inherit", env: { ...process.env, GW_HOME: f.root } });
}

/** The close of every run: the everyday commands (with the client filled in when there is one), then what to run next. */
function finish(log: Log, next: string, client?: string, why = "or run gw start again"): number {
  const c = client ?? "<client>";
  const everyday: [string, string][] = [
    ["gw status", "every play and what it's waiting on"],
    [`gw questions ${c}/<play>`, "answer what a play needs from you"],
    [`gw approve ${c}/<play> --gate A`, "approve a plan (Gate B: publishing)"],
    [`gw idea ${c} "<ask>"`, "start another play"],
  ];
  const w = Math.max(...everyday.map(([cmd]) => cmd.length));
  log(`\n${bold("Everyday commands")}`);
  for (const [cmd, what] of everyday) log(`  ${cmd.padEnd(w)}  ${dim(what)}`);
  log(dim("  In Herdr: prefix+m board · u questions · y gates · i new idea"));
  log(dim('  Or open Claude Code and ask "what\'s waiting on me?"'));
  log(`\n${nextLine(next, why)}`);
  return 0;
}
