import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { addClient, cleanClientId, type Factory, findFactoryRoot, homeDir, initFactory, listClients, loadClient, loadFactory, lostFactory, newIdProblem, parseDomain, rememberFactory } from "../core/factory.ts";
import { FactoryError } from "../core/fsutil.ts";
import { nextStep } from "../core/next.ts";
import { listPlays, refString } from "../core/play.ts";
import { printable } from "../core/printable.ts";
import { clientReadiness, factoryOnboarded, holdoutsOffer } from "../core/readiness.ts";
import { herdrBin } from "../herdr/cli.ts";
import type { Asker } from "../herdr/interactive.ts";
import { HERDR_UPDATE_FIX, herdrTooOld, herdrTooOldMessage, herdrVersionLine } from "../herdr/version.ts";
import { clayBin, CLAY_VERSION, clayVersion, ensureClayCli } from "./claycli.ts";
import { syncClayAssets } from "./clay-maintenance.ts";
import { clientLogin, proposedStandards, recommendedIdeas, researchClient } from "./client-setup.ts";
import { runDemo } from "./demo.ts";
import { gwProcess } from "./drive.ts";
import { bold, dim, green, nextLine, red, yellow } from "./format.ts";
import { type TtyAsker, ttyAsker } from "./tty.ts";
import { saidYes, yesOr } from "./yes.ts";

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

/**
 * The new client's domain and id. A slip never ends setup: a domain that isn't one is asked for again, and an id is
 * tidied ("Acme" is acme) or offered back in a form gw takes ("Beta Corp" as beta-corp). Null: the person stopped.
 */
async function askClient(ask: (q: string) => Promise<string | null>, log: Log): Promise<{ id: string; name: string; domain: string } | null> {
  let typed: string;
  let domain: string | null;
  for (;;) {
    const answer = await ask("  The client's company domain (e.g. acme.com; blank to stop here)");
    if (!answer) return null;
    typed = answer;
    domain = parseDomain(answer);
    if (domain) break;
    log(`  "${printable(answer)}" isn't a web domain; one looks like acme.com.`);
  }
  // From what was typed, not from the web's own form of it: münchen.de suggests munchen, not xn--mnchen-3ya.
  const label = typed.toLowerCase().replace(/^[a-z]+:\/\//, "").replace(/^www\./, "").split(".")[0]!;
  const brand = cleanClientId(label) || cleanClientId(domain.split(".")[0]!);
  let suggested = brand;
  let question = "  A short id for it";
  for (;;) {
    const answer = await ask(`${question} [${suggested}]`);
    if (answer === null) return null;
    // Enter, or "ok" to an id just offered, takes the one in brackets.
    const id = !answer || (suggested !== brand && saidYes(answer)) ? suggested : answer.toLowerCase();
    if (!newIdProblem(id)) return { id, name: brand.charAt(0).toUpperCase() + brand.slice(1), domain };
    suggested = cleanClientId(answer) || brand;
    log(`  An id is lowercase letters, digits and single dashes, so "${printable(answer)}" can't be one.`);
    question = "  Use this one, or type another";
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
  const r: TtyAsker = deps.asker ?? ttyAsker();
  // Null at the end of input (Ctrl-D): never a yes, and never a default the person didn't take.
  const ask = async (q: string, opts?: { lines?: boolean }) => {
    const a = await r.question(`${q} › `, opts);
    if (a === null) log("");
    return a?.trim() ?? null;
  };
  const yes = async (q: string, def = true) => yesOr(await ask(`${q} ${def ? "[Y/n]" : "[y/N]"}`), def);
  try {
    log(bold("Greenware setup"));
    log(dim("Each step is skipped once it's done: run gw start again to pick up here.\n"));

    // The steps are counted as they come: a factory that is there already has no demo.
    let step = 0;
    const title = (what: string) => log(bold(`${step ? "\n" : ""}${++step}. ${what}`));
    title("Tools");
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

    // Demo
    let root = findFactoryRoot();
    if (!root) {
      title("See it work");
      log(dim("  A whole play on a simulated Clay workspace: no account, no cost."));
      if (await yes("  Run the 1-minute demo first?")) {
        log("");
        await (deps.demo ?? (() => runDemo((l) => log(`  ${l}`))))();
      }
    }

    // Factory
    title("Your factory");
    if (root) log(done(root));
    else {
      const was = lostFactory();
      if (was) log(`  ${yellow("!")} Your factory was at ${printable(was)}, but it isn't there now. If you moved it, type its new folder here.`);
      log(dim("  One folder holds your clients and plays (keep it in a private git repo for history)."));
      const fallback = deps.defaultDir ?? join(homeDir(), "factory");
      const where = await ask(`  Where should it live? [${fallback}]`);
      if (where === null) return finish(log, "gw start", undefined, "sets up the rest");
      const dir = resolve(where.replace(/^~(?=$|\/)/, () => homeDir()) || fallback);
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

    // Client
    title("Your first client");
    const unready = listClients(f).find((id) => !clientReadiness(f, id).ready);
    let id = unready ?? listClients(f)[0];
    if (unready) log(`  Continuing with ${unready}.`);
    else if (id) log(done(`${id} is ready`));
    else {
      while (!id) {
        const client = await askClient(ask, log);
        if (!client) return finish(log, "gw client add <id> --domain <company.com>");
        try {
          addClient(f, client);
        } catch (e) {
          // An id whose folders an earlier client left: say so and ask again.
          if (!(e instanceof FactoryError)) throw e;
          log(failed(e.message.split("\n")[0]!));
          continue;
        }
        id = client.id;
        log(done(`Added ${id}`));
      }
    }
    const cid: string = id!;
    const missing = (key: string) => clientReadiness(f, cid).items.find((i) => i.key === key)?.state !== "done";
    if (missing("login")) {
      if (!clay && f.config.clay !== "twin") {
        log(failed("The Clay CLI is needed to sign in"));
        return finish(log, "gw doctor --fix", cid, "installs the pinned Clay CLI, then run gw start again");
      }
      if (!(await yes(`  Sign in to ${cid}'s Clay workspace now?`))) return finish(log, `gw client login ${cid}`, cid);
      try {
        await (deps.login ?? ((ff, i) => clientLogin(ff, i, { log: (l) => log(`  ${l}`), ask: (q) => r.question(`  ${q}`) })))(f, cid);
      } catch (e) {
        log(failed((e as Error).message));
        return finish(log, `gw client login ${cid}`, cid);
      }
    }
    const unresearched = missing("context") || missing("workspace") || missing("functions");
    if (unresearched) {
      // Scripted research replays fixtures, so only real agents need Claude Code.
      if (!claude && f.config.runner !== "scripted") return finish(log, `gw client research ${cid}`, cid, "once Claude Code is installed");
      log(dim("  Agents read the website and the Clay workspace (read-only), 5–10 minutes."));
      if (!(await yes(`  Research ${loadClient(f, cid).domain ?? cid} and its workspace now?`))) {
        return finish(log, `gw client research ${cid}`, cid);
      }
      await (deps.research ?? ((ff, i) => researchClient(ff, i, { log: (l) => log(`  ${l}`) })))(f, cid);
    }
    if (unresearched || proposedStandards(f, cid).length) {
      const { reviewSheet } = await import("./client-sheet.ts");
      const { terminalSize } = await import("./read-to-end.ts");
      log("");
      if (!(await reviewSheet(f, cid, (q) => r.question(`  ${q}`), log, undefined, deps.asker ? undefined : terminalSize))) return finish(log, `gw client sheet ${cid}`, cid);
    } else {
      const { unapprovedLine } = await import("./client-sheet.ts");
      const line = unapprovedLine(f, cid);
      if (line) log(dim(`  · ${line}`));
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

    // First play
    title("Your first play");
    const ideas = recommendedIdeas(f, cid);
    if (ideas.length) {
      log("  Research recommends:");
      ideas.forEach((idea, n) => log(`   ${n + 1}. ${idea}`));
    }
    const pick = await ask(`  ${ideas.length ? "Pick a number, or describe" : "Describe"} the play in your own words (blank to stop here)`, { lines: true });
    if (!pick) return finish(log, `gw idea ${cid} "<the raw ask>"`, cid);
    const idea = /^\d+$/.test(pick) && ideas[Number(pick) - 1] ? ideas[Number(pick) - 1]! : pick;
    const before = new Set(listPlays(f, cid).map(refString));
    (deps.startPlay ?? startPlay)(f, cid, idea);
    // In a Herdr tab it only just began. Here it ran until it needed the person, and what it needs is the next thing to type.
    const [play] = listPlays(f, cid).filter((p) => !before.has(refString(p)));
    if (play && nextStep(f, play).action === "answer") return finish(log, `gw questions ${refString(play)}`, cid, "answer what the play needs from you");
    return finish(log, `gw status ${cid}`, cid, "where the play is and what it is waiting on");
  } finally {
    r.close();
  }
}

/** The most text a command line takes as one argument, with room to spare (Linux: 128 KiB). */
const ARGUMENT_BYTES = 100_000;

/** Start a play exactly as `gw idea` does (Herdr tab, or this terminal). */
function startPlay(f: Factory, client: string, idea: string): void {
  const long = Buffer.byteLength(idea) > ARGUMENT_BYTES;
  const { argv, cwd, env } = gwProcess(f, long ? ["idea", client, "-"] : ["idea", client, "--", idea]);
  spawnSync(argv[0]!, argv.slice(1), { cwd, stdio: [long ? "pipe" : "inherit", "inherit", "inherit"], env, ...(long ? { input: `${idea}\n` } : {}) });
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
