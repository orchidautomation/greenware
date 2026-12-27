import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { diskRunner, type Factory, FactoryError, PACKAGE_ROOT, setDiskRunner } from "../core/factory.ts";
import { damagedPlays } from "../core/inbox.ts";
import { listPlays, loadPlay, parseRef, refString } from "../core/play.ts";
import { driverOf } from "../core/lease.ts";
import type { PlayState } from "../core/schemas.ts";
import { UsageError } from "../cli/args.ts";
import { dim, nextLine } from "../cli/format.ts";
import { folderTrusted, offerTrust } from "../runner/claude-trust.ts";
import { HerdrError } from "./cli.ts";
import { HERDR_RESTART_FIX, HERDR_UPDATE_FIX, herdrServerTooOldMessage, herdrTooOld, herdrTooOldMessage, herdrVersionLine, parseHerdrVersion } from "./version.ts";
import { boardPanes, clientsInHerdr, ensurePlayTab, herdrFor, leftPanes, openClientBoard, restoreBoard, tidyLeftWindows, viewerState } from "./layout.ts";
import { onlyShell, paneShell } from "./pane-use.ts";
import { refFromLink } from "./chrome.ts";
import { chromeEdit, chromeSnippet, chromeStatus, type ConfigCheck, HerdrConfigError, herdrConfigCheck, herdrConfigPath, writeHerdrConfig, writeTabBarScript } from "./herdr-config.ts";
import { clientViewParams, factoryViewParams, socketRequest } from "./socket.ts";
import { clientPopup, gatesPopup, ideaPopup, inboxPopup } from "./interactive.ts";
import { envScope, FACTORY, GREENWARE_KEYS, keyContext, type KeyContext, type KeyScope, keyScope, keysSnippet, parseScope, SCOPE_ENV, scopeClient, scopeText, shadowedGreenwareKeys, takenKeys } from "./keys.ts";

export const PLUGIN_ID = "greenware";
export const PLUGIN_DIR = join(PACKAGE_ROOT, "herdr-plugin");

export function usingHerdr(f: Factory): boolean {
  return f.config.runner === "herdr";
}

/** How long a command waits for the process in a play's window to report in (tests set GW_HERDR_REPORT_MS, where no window runs one). */
export const REPORT_IN_MS = Number(process.env.GW_HERDR_REPORT_MS ?? 10_000);
const pause = new Int32Array(new SharedArrayBuffer(4));

/**
 * Open (or re-open) a play's tab; its viewer pane drives the engine from then on. Says that the play runs only once that
 * process has reported in (lease.ts driverOf), waited for until `until`: a window can open and never start it.
 */
export function openPlay(f: Factory, play: PlayState, until = Date.now() + REPORT_IN_MS): void {
  const h = herdrFor(f);
  if (!h.available()) {
    throw new FactoryError(`Herdr is not running${h.session ? ` (session ${h.session})` : ""}. Start it with \`herdr\`, or use runner=headless.`);
  }
  const p = ensurePlayTab(f, h, play);
  while (!driverOf(f, p) && Date.now() < until) Atomics.wait(pause, 0, 0, 100);
  const at = `workspace gw:${p.client}, tab ${p.id} (${p.herdr.tabId})`;
  console.log(
    driverOf(f, p)
      ? `${refString(p)} is running in Herdr: ${at}.`
      : `${refString(p)} hasn't started yet: its window in Herdr is still starting (${at}). It goes on by itself once the window is up. If it still hasn't in a minute: gw herdr open ${refString(p)}`,
  );
}

/** The Agents sidebar's two Greenware views: every play (factory) and the focused client's plays (this client). */
async function setFactoryView(f: Factory, source: string): Promise<string> {
  const h = herdrFor(f);
  try {
    const socket = h.socketPath();
    await socketRequest(socket, "agent.view.set", factoryViewParams(source));
    await socketRequest(socket, "agent.view.set", clientViewParams(source));
    return "Factory and this-client views installed in the Agents sidebar";
  } catch (e) {
    return `Factory views not installed: ${(e as Error).message}`;
  }
}

/** Herdr's per-plugin config folder; the same path `herdr plugin config-dir greenware` prints. */
function pluginConfigDir(h: ReturnType<typeof herdrFor>): string {
  if (h.available()) {
    try {
      const cfg = h.call(["plugin", "config-dir", PLUGIN_ID]) as { path?: string; config_dir?: string; text?: string };
      const dir = String(cfg.path ?? cfg.config_dir ?? cfg.text ?? "").trim();
      if (dir) return dir;
    } catch {
      /* fall through to the default location */
    }
  }
  return join(process.env.XDG_CONFIG_HOME ?? join(process.env.HOME ?? "~", ".config"), "herdr", "plugins", "config", PLUGIN_ID);
}

/** Where `gw herdr setup` records the socket of the Herdr session it set up, next to factory-root. */
export const SESSION_FILE = "factory-session";

/** The Herdr session (its socket path) the startup hook belongs to, or null when setup recorded none. */
export function startupSession(h: ReturnType<typeof herdrFor>): string | null {
  const file = join(pluginConfigDir(h), SESSION_FILE);
  const v = existsSync(file) ? readFileSync(file, "utf8").trim() : "";
  return v || null;
}

/**
 * Point Herdr at this factory: link the plugin (when Herdr is running), record the factory for plugin
 * actions, install the Factory view, and run stages as live panes. Works with Herdr stopped; the view is
 * installed by the plugin's startup hook the next time Herdr starts. Returns the lines to show.
 */
export async function setupHerdr(f: Factory, o: { chromeHint?: boolean } = {}): Promise<string[]> {
  const h = herdrFor(f);
  // An old Herdr is refused before anything changes (no plugin link, no factory recorded, runner untouched).
  const cliLine = herdrVersionLine(h.bin);
  const old = herdrTooOld(cliLine);
  if (old) throw new FactoryError(`${herdrTooOldMessage(old)}. Nothing was set up; ${HERDR_UPDATE_FIX}.`);
  // The server links the plugin, and it can still run an older build than the binary on disk.
  const server = h.serverStatus();
  const running = server.running;
  if (server.version && herdrTooOld(server.version)) {
    throw new FactoryError(`${herdrServerTooOldMessage(server.version, parseHerdrVersion(cliLine)?.join(".") ?? null)}. Nothing was set up; ${HERDR_RESTART_FIX}.`);
  }
  const out: string[] = [];
  if (running) {
    try {
      h.call(["plugin", "link", PLUGIN_DIR]);
      out.push(`✓ Linked the Greenware plugin from ${PLUGIN_DIR}`);
    } catch (e) {
      if (!(e instanceof HerdrError)) throw e;
      if (/already|exists/i.test(e.message)) out.push("✓ Greenware plugin already linked");
      // Herdr refused the plugin (its own min_herdr_version check, a bad path): that's Herdr's answer, not a Greenware bug.
      else throw new FactoryError(`Herdr couldn't link the Greenware plugin from ${PLUGIN_DIR}: ${e.message}. Nothing was set up; fix that, then run gw herdr setup again.`);
    }
  }
  const dir = pluginConfigDir(h);
  mkdirSync(dir, { recursive: true });
  const rootFile = join(dir, "factory-root");
  // One Herdr install records one factory for every session's popups, keys, board and startup hook.
  const before = existsSync(rootFile) ? readFileSync(rootFile, "utf8").trim() : "";
  writeFileSync(rootFile, f.root);
  out.push(`✓ Herdr's Greenware actions open this factory (${f.root})`);
  // The plugin's config folder is shared by every Herdr session, so the startup hook would open this factory's
  // plays in any session (a named test session included). Record the session this setup is for (ORCHID-237).
  if (running) {
    try {
      writeFileSync(join(dir, SESSION_FILE), h.socketPath());
    } catch {
      /* no session to record: the startup hook then runs in every session, as before */
    }
  }
  if (before && before !== f.root && existsSync(before)) {
    out.push(`! Herdr's popups, keys and startup hook now open this factory instead of ${before}. Plays there keep their open tabs, but the popups no longer list them. To switch back: gw herdr setup in ${before}.`);
  }
  if (running) out.push(`✓ ${await setFactoryView(f, `plugin:${PLUGIN_ID}`)}`);
  // Only the runner key changes, and only against what factory.yaml says: GW_CLAY or GW_RUNNER set in this shell are overrides, not settings to save.
  if (diskRunner(f.root) !== "herdr") {
    setDiskRunner(f.root, "herdr");
    out.push("✓ Stages now run as live Claude Code panes in Herdr (runner: herdr)");
  }
  const cfg = herdrConfigPath();
  const cfgText = existsSync(cfg) ? readFileSync(cfg, "utf8") : "";
  out.push(...keyLines(cfg, cfgText));
  // gw start sets Herdr up without asking about its config; gw herdr setup asks right after (setupChrome).
  if (o.chromeHint !== false) out.push(...chromeHint(cfgText));
  if (!running) out.push("\nHerdr isn't running. Start it with `herdr`: the Greenware board and your plays appear there.");
  out.push(
    folderTrusted(f.root)
      ? "✓ Claude Code trusts the factory folder: stages start without its trust prompt"
      : "Claude Code asks you to trust each new play's folder in its first stage pane. Trust the whole factory once instead: gw doctor --fix.",
  );
  return out;
}

/** One line on Greenware's sidebar rows, tab-bar counter and toasts when any is missing (empty when all are there). */
function chromeHint(text: string): string[] {
  let st;
  try {
    st = chromeStatus(text);
  } catch {
    return [];
  }
  const missing = [!st.agentRow || !st.spaceRow ? "sidebar rows" : null, !st.tabBar ? "tab-bar counter" : null, st.toasts === "off" ? "toasts" : null].filter(Boolean);
  if (!missing.length) return ["✓ Greenware's sidebar rows, tab-bar counter and toasts are in your Herdr config"];
  return [`Greenware's ${missing.join(", ")} aren't in your Herdr config yet. gw herdr setup asks before adding them (or: gw herdr setup --chrome --toasts).`];
}

export interface ChromeSetupOptions {
  /** Add the rows and the tab-bar counter without asking. */
  chrome?: boolean;
  /** Turn on toast delivery without asking. */
  toasts?: boolean;
  /** Take Greenware's rows and counter back out. */
  undo?: boolean;
  /** Ask the person a yes/no question (a terminal); without it, nothing is added unless a flag says so. */
  ask?: (question: string) => Promise<boolean>;
  /** Herdr's own check of a candidate config (tests pass a fake). */
  check?: ConfigCheck;
  configPath?: string;
  /** Herdr's per-plugin config folder (where the tab-bar script lives). */
  pluginDir?: string;
}

/**
 * Greenware's chrome in the person's Herdr config: sidebar rows, the tab-bar counter and toast delivery.
 * Nothing is written without consent (a flag or a yes), a backup is made first, and Herdr's own check
 * must accept the result. Returns the lines to show.
 */
export async function setupChrome(f: Factory, o: ChromeSetupOptions = {}): Promise<string[]> {
  const h = herdrFor(f);
  const path = o.configPath ?? herdrConfigPath();
  const dir = o.pluginDir ?? pluginConfigDir(h);
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  const script = join(dir, "gw-tab-bar");
  const out: string[] = [];
  let edit;
  try {
    const st = chromeStatus(text);
    if (o.undo) edit = chromeEdit(text, { tabBarCommand: script, remove: true });
    else {
      const rows = chromeEdit(text, { tabBarCommand: script });
      let wantRows = rows.changes.length > 0 && (o.chrome ?? false);
      if (rows.changes.length && !o.chrome && o.ask) {
        out.push("", "Greenware can show your plays in Herdr's own chrome:", ...rows.changes.map((c) => `  · ${c}`));
        for (const l of out.splice(0)) console.log(l);
        wantRows = await o.ask(`Add these to ${path}? A backup is saved next to it first. [Y/n] `);
      }
      let wantToasts = st.toasts !== "herdr" && (o.toasts ?? false);
      if (st.toasts !== "herdr" && !o.toasts && o.ask) {
        wantToasts = await o.ask(`Herdr's toasts are ${st.toasts === "off" ? "off (its default)" : `set to "${st.toasts}"`}, so Greenware's alerts for questions, gates, stopped and done plays don't pop up. Turn them on ([ui.toast] delivery = "herdr")? [Y/n] `);
      }
      edit = chromeEdit(text, { tabBarCommand: script, rows: wantRows || (rows.changes.length === 0 && st.agentRow), toasts: wantToasts });
      const later = [!wantRows && rows.changes.length ? "--chrome" : null, !wantToasts && st.toasts !== "herdr" ? "--toasts" : null].filter(Boolean);
      if (later.length) {
        out.push(`Left ${!wantRows && rows.changes.length ? "Herdr's sidebar and tab bar" : ""}${later.length === 2 ? " and " : ""}${!wantToasts && st.toasts !== "herdr" ? `toasts (${st.toasts})` : ""} as they are.`);
        out.push(nextLine(`gw herdr setup ${later.join(" ")}`, "to add them later"));
      }
    }
  } catch (e) {
    if (!(e instanceof HerdrConfigError)) throw e;
    return [`! gw can't edit ${path} safely: ${e.message}.`, `Add Greenware's entries by hand (examples/herdr/chrome.toml has them):`, chromeSnippet(script)];
  }
  if (!edit.changes.length) {
    if (!o.undo && chromeStatus(text).agentRow) writeTabBarScript(dir, { bun: process.execPath, main: join(PACKAGE_ROOT, "src", "cli", "main.ts") });
    return [...out, ...(o.undo ? ["Greenware has no rows or counter in your Herdr config"] : [])];
  }
  try {
    if (!o.undo) writeTabBarScript(dir, { bun: process.execPath, main: join(PACKAGE_ROOT, "src", "cli", "main.ts") });
    const { backup } = writeHerdrConfig(path, edit.text, o.check ?? herdrConfigCheck(h.bin));
    const what = edit.names.length > 1 ? `${edit.names.slice(0, -1).join(", ")} and ${edit.names.at(-1)}` : edit.names[0];
    out.push(`✓ ${o.undo ? "Took Greenware's" : "Added Greenware's"} ${what} ${o.undo ? "out of" : "to"} Herdr's config`);
    out.push(dim(`  config: ${path}`));
    if (backup) out.push(dim(`  backup: ${backup}`));
  } catch (e) {
    if (!(e instanceof HerdrConfigError)) throw e;
    return [...out, `! ${e.message}`];
  }
  if (h.available()) {
    try {
      h.call(["server", "reload-config"]);
      out.push("✓ Herdr reloaded its config");
    } catch (e) {
      out.push(`Herdr didn't reload its config (${(e as Error).message}). next: herdr server reload-config`);
    }
  } else out.push("Herdr picks these up the next time it starts.");
  return out;
}

/**
 * The plugin's link handler: Ctrl-click on a gw:// link (or `gw herdr focus acme/la-01`) brings that
 * play's tab to the front, reopening it when it is gone and the factory runs on Herdr.
 */
export function focusPlay(f: Factory, link: string): string {
  const ref = refFromLink(link);
  if (!ref) throw new UsageError(`Not a play link: ${link}. Links look like gw://play/acme/la-01.`);
  const h = herdrFor(f);
  let play = loadPlay(f, parseRef(ref));
  if (usingHerdr(f)) play = ensurePlayTab(f, h, play);
  else if (!play.herdr.tabId || !play.herdr.viewerPaneId || !h.paneExists(play.herdr.viewerPaneId)) {
    throw new FactoryError(`${ref} has no tab open in Herdr; this factory runs runner=${f.config.runner}. Use gw show ${ref}.`);
  }
  h.focusTab(play.herdr.workspaceId!, play.herdr.tabId!);
  return `${ref} is in front`;
}

/** The link Herdr handed the plugin action, from its context (HERDR_PLUGIN_CONTEXT_JSON's clicked_url). */
export function clickedLink(env: Record<string, string | undefined> = process.env): string | null {
  try {
    const ctx = JSON.parse(env.HERDR_PLUGIN_CONTEXT_JSON ?? "{}") as { clicked_url?: string };
    return ctx.clicked_url ?? null;
  } catch {
    return null;
  }
}

/**
 * What to tell a person about Greenware's keys in their Herdr config: the snippet to add (without keys
 * something else already holds), or which Greenware keys Herdr disables because an earlier binding
 * holds the same key. `herdr config check` reports those as "kept ... disabled ...".
 */
export function keyLines(cfg: string, text: string): string[] {
  const taken = takenKeys(text);
  if (!text.includes(`${PLUGIN_ID}.`)) {
    const skipped = GREENWARE_KEYS.filter((k) => taken.has(k.key));
    const lines = [`\nAdd Greenware's keys to ${cfg} (the installer does this when Herdr is installed first), then run \`herdr server reload-config\` so a running Herdr picks them up:\n${keysSnippet(new Set(taken.keys()))}`];
    for (const k of skipped) lines.push(`Left out ${k.key} (${k.description}): ${taken.get(k.key)!.where} already binds it. Bind greenware.${k.action} to a free key.`);
    return lines;
  }
  return shadowedGreenwareKeys(text).map(({ binding, by }) => {
    const action = binding.command!.slice(PLUGIN_ID.length + 1);
    const preferred = GREENWARE_KEYS.find((k) => k.action === action)?.key;
    const hint = preferred && preferred !== binding.key && !taken.has(preferred) ? `change it to "${preferred}"` : "change it to a free key";
    return `! ${binding.key} for ${binding.command} does nothing: ${by.where} in ${cfg} binds it first. In ${binding.where}, ${hint}, then run \`herdr server reload-config\` (a running Herdr reads its config only at start or reload; it names any key still in conflict).`;
  });
}

/** Greenware's plugin panes that open as a tab (herdr-plugin.toml `placement`); the others are popups. */
const TAB_ENTRIES = new Set(["board", "client"]);

/** A restored shell reads its startup files before it takes a command: how long, and how often, a board waits for that. */
const BOARD_WAIT_MS = 10_000;
const BOARD_LOOK_MS = 1000;

/** … and a play's window: opened in a new tab before that, it would leave its old one behind. */
const SHELLS_WAIT_MS = 30_000;

/** Wait until the shells Herdr brought back are through their start-up files. `also` are only looked at, for what tidyLeftWindows can tell later. */
async function shellsUp(h: ReturnType<typeof herdrFor>, panes: string[], also: string[] = []): Promise<void> {
  // A shell with a program of its start-up files in front; a viewer or a Claude that runs there is up.
  const busy = (id: string) => {
    const p = paneShell(h, id);
    return Boolean(p?.foreground.length) && !onlyShell(p) && !p!.foreground.some((x) => x.argv.includes("watch") || x.argv.some((a) => /(?:^|\/)claude$/.test(a)));
  };
  for (const until = Date.now() + SHELLS_WAIT_MS; ; await Bun.sleep(BOARD_LOOK_MS)) {
    for (const id of also) paneShell(h, id);
    if (panes.filter(busy).length === 0 || Date.now() >= until) return;
  }
}

/** Herdr just started: every client's board runs again, unless its shell is in use (layout.ts restoreBoard). */
export async function restoreBoards(f: Factory, h: ReturnType<typeof herdrFor>, waitMs = BOARD_WAIT_MS): Promise<void> {
  let clients = clientsInHerdr(f);
  for (const until = Date.now() + waitMs; ; ) {
    clients = clients.filter((client) => {
      try {
        return restoreBoard(f, h, client) === "busy";
      } catch {
        return false; // one client's board failing must not stop the others
      }
    });
    if (!clients.length || Date.now() >= until) return;
    await Bun.sleep(Math.min(BOARD_LOOK_MS, waitMs));
  }
}

/**
 * Bring up a client's board, running, in its gw:<client> workspace (layout.ts openClientBoard). Returns false when Herdr
 * refuses; the caller then opens the factory board instead.
 */
export function focusClientBoard(f: Factory, h: ReturnType<typeof herdrFor>, client: string, ctx: KeyContext | null): boolean {
  // The workspace the key was pressed in, when it is this client's (its label says so): Herdr ids are per session.
  const ws = ctx?.workspaceLabel === `gw:${client}` ? ctx.workspaceId : undefined;
  if (!ws) return false;
  try {
    openClientBoard(f, h, client, ws);
    return true;
  } catch (e) {
    if (e instanceof HerdrError) return false;
    throw e;
  }
}

/**
 * Where a Greenware key was pressed, as a scope (a play's tab, a client's workspace, or the factory), from the
 * context Herdr hands the action. A factory that can't be read here still opens the factory-wide popup.
 */
export function pressedScope(f: Factory, ctx: KeyContext | null = keyContext()): KeyScope {
  try {
    return keyScope(f, ctx);
  } catch {
    return FACTORY;
  }
}

/** A popup's scope: what was typed after it (gw herdr inbox acme/la-01), else what open-pane handed it. */
function popupScope(f: Factory, arg: string | undefined): KeyScope {
  if (arg) return parseScope(f, arg);
  const { scope, note } = envScope(f);
  if (note) console.log(dim(note));
  return scope;
}

/** The popups read a person's keystrokes; without a terminal they would return at once having done nothing. */
function needTerminal(sub: string): void {
  if (!process.stdin.isTTY) throw new UsageError(`herdr ${sub} needs a terminal; use gw answer / gw approve / gw idea`);
}

/** `gw herdr <sub> [arg]`; main.ts has already checked the arguments against the flag spec. */
export async function herdrCommand(f: Factory, sub: string, args: string[], flags: { chrome?: boolean; toasts?: boolean; undoChrome?: boolean } = {}): Promise<number> {
  const [arg] = args;
  const h = herdrFor(f);
  if (sub === "inbox" || sub === "gates" || sub === "idea" || sub === "client") needTerminal(sub);
  switch (sub) {
    case "setup": {
      if (flags.undoChrome) {
        for (const line of await setupChrome(f, { undo: true })) console.log(line);
        return 0;
      }
      for (const line of await setupHerdr(f, { chromeHint: false })) console.log(line);
      const tty = process.stdin.isTTY ? (await import("../cli/tty.ts")).ttyAsker() : null;
      try {
        const ask = tty ? async (q: string) => !/^\s*n/i.test((await tty.question(q)) ?? "") : undefined;
        for (const line of await setupChrome(f, { chrome: flags.chrome, toasts: flags.toasts, ask })) console.log(line);
        if (tty && !folderTrusted(f.root)) await offerTrust(f.root, (q) => tty.question(q), console.log);
      } finally {
        tty?.close();
      }
      return 0;
    }
    case "focus": {
      const link = arg ?? clickedLink();
      if (!link) throw new UsageError("Missing the play: gw herdr focus <client>/<play> (or a gw://play/<client>/<play> link).");
      console.log(focusPlay(f, link));
      return 0;
    }
    case "view": {
      // Startup hook: runs inside the plugin (source must be plugin:<id>) or from a terminal.
      const owner = startupSession(h);
      const here = process.env.HERDR_SOCKET_PATH;
      if (owner && here && owner !== here) {
        console.log(`Greenware opens its plays in the Herdr session gw herdr setup set up (${owner}), not this one. To use this session: gw herdr setup.`);
        return 0;
      }
      const source = process.env.HERDR_PLUGIN_ID ? `plugin:${process.env.HERDR_PLUGIN_ID}` : "greenware";
      console.log(await setFactoryView(f, source));
      // Herdr just started: bring back every active play's tab (live tabs are left as they are), so opening
      // Herdr is all it takes to see and drive your plays. A play tab drives its play, so only a factory that
      // runs on Herdr gets them (as with `gw herdr open`); any other factory drives its plays itself.
      const restored = h.available() ? clientsInHerdr(f).flatMap((client) => leftPanes(f, h, client)) : [];
      if (usingHerdr(f) && h.available()) {
        // Not a damaged one, as with gw run: gw status and the inbox say what it needs.
        const damaged = new Set(damagedPlays(f).map((d) => d.ref));
        const active = listPlays(f).filter((x) => x.status !== "done" && x.status !== "stopped" && x.status !== "retired" && !damaged.has(refString(x)));
        await shellsUp(h, active.flatMap((p) => p.herdr.viewerPaneId ?? []), [...restored, ...boardPanes(f)]);
        for (const p of active) {
          try {
            ensurePlayTab(f, h, p);
          } catch {
            /* one play's tab failing must not stop the others */
          }
        }
      }
      if (h.available()) {
        await restoreBoards(f, h);
        await shellsUp(h, restored);
        for (const client of clientsInHerdr(f)) tidyLeftWindows(f, h, client, restored);
      }
      return 0;
    }
    case "open": {
      if (!arg) throw new UsageError("Missing <client>/<play>. See `gw help herdr open`.");
      // Opening a tab starts the play's driver in Herdr; a factory on another runner drives its plays itself.
      if (!usingHerdr(f)) throw new FactoryError(`herdr open needs runner=herdr; this factory runs runner=${f.config.runner}. Use gw run ${arg}, or gw herdr setup to switch.`);
      openPlay(f, loadPlay(f, parseRef(arg)));
      return 0;
    }
    case "open-pane": {
      // A key acts on where it was pressed: a play's tab, a client's workspace, or (anywhere else) the factory.
      const entry = arg ?? "board";
      const ctx = keyContext();
      let scope = pressedScope(f, ctx);
      // The idea and board keys act on the client; a new idea is never "for this play".
      if ((entry === "idea" || entry === "board") && scope.kind === "play") scope = { kind: "client", client: scope.client };
      if (entry === "client") scope = FACTORY;
      if (entry === "board" && scope.kind === "client" && focusClientBoard(f, h, scope.client, ctx)) return 0;
      const env = scope.kind === "factory" || entry === "board" ? [] : ["--env", `${SCOPE_ENV}=${scopeText(scope)}`];
      // A popup takes the focus by itself; a tab has to be told to, or it opens behind the one the person is in.
      const focus = TAB_ENTRIES.has(entry) ? ["--focus"] : [];
      h.call(["plugin", "pane", "open", "--plugin", PLUGIN_ID, "--entrypoint", entry, ...focus, ...env]);
      return 0;
    }
    case "inbox":
      return inboxPopup(f, { scope: popupScope(f, arg) });
    case "gates":
      return gatesPopup(f, { scope: popupScope(f, arg) });
    case "idea":
      return ideaPopup(f, (play) => {
        if (usingHerdr(f)) openPlay(f, play);
        return usingHerdr(f);
      }, { client: scopeClient(popupScope(f, arg)) });
    case "client":
      return clientPopup(f);
    case "doctor": {
      const up = h.available();
      console.log(`herdr binary: ${h.bin} · session: ${h.session ?? "default"} · server: ${up ? "running" : "not running"}`);
      console.log(`factory: ${f.root} · runner: ${f.config.runner}`);
      const rootFile = join(pluginConfigDir(h), "factory-root");
      const recorded = existsSync(rootFile) ? readFileSync(rootFile, "utf8").trim() : "";
      if (!recorded) console.log("popups and keys open: no factory recorded (run gw herdr setup in your factory)");
      else if (recorded === f.root) console.log("popups and keys open: this factory");
      else console.log(`popups and keys open: ${recorded}, not this factory (gw herdr setup here switches them)`);
      if (up) {
        try {
          console.log(`socket: ${h.socketPath()}`);
          const list = h.call(["plugin", "list", "--json"]) as { plugins?: Array<{ plugin_id?: string; id?: string; enabled?: boolean }> };
          const gw = list.plugins?.find((p) => (p.plugin_id ?? p.id) === PLUGIN_ID);
          console.log(`plugin: ${gw ? (gw.enabled === false ? "linked, disabled" : "linked") : "not linked (run gw herdr setup)"}`);
        } catch (e) {
          console.log(`plugin: unknown (${(e as Error).message})`);
        }
      }
      for (const p of listPlays(f)) {
        const viewer = up ? viewerState(h, p) : "gone";
        console.log(`  ${refString(p).padEnd(32)} ${p.status.padEnd(14)} tab=${p.herdr.tabId ?? "-"} viewer=${viewer}${viewer === "dead" ? ` (gw herdr open ${refString(p)} restarts it)` : ""}`);
      }
      if (!existsSync(PLUGIN_DIR)) console.log(`warning: plugin folder missing at ${PLUGIN_DIR}`);
      return 0;
    }
    default:
      throw new UsageError("Usage: gw herdr setup [--chrome] [--toasts] [--undo-chrome] | view | open <client>/<play> | focus <client>/<play> | open-pane <idea|inbox|gates|board|client> | inbox | gates | idea | client | doctor");
  }
}
