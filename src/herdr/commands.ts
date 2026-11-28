import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Factory, FactoryError, PACKAGE_ROOT } from "../core/factory.ts";
import { writeYaml } from "../core/fsutil.ts";
import { listPlays, loadPlay, parseRef, refString } from "../core/play.ts";
import type { PlayState } from "../core/schemas.ts";
import { HerdrError } from "./cli.ts";
import { ensurePlayTab, herdrFor } from "./layout.ts";
import { factoryViewParams, socketRequest } from "./socket.ts";
import { clientPopup, gatesPopup, ideaPopup, inboxPopup } from "./interactive.ts";

export const PLUGIN_ID = "greenware";
export const PLUGIN_DIR = join(PACKAGE_ROOT, "herdr-plugin");

export function usingHerdr(f: Factory): boolean {
  return f.config.runner === "herdr";
}

/** Open (or re-open) a play's tab; its viewer pane drives the engine from then on. */
export function openPlay(f: Factory, play: PlayState): void {
  const h = herdrFor(f);
  if (!h.available()) {
    throw new FactoryError(`Herdr is not running${h.session ? ` (session ${h.session})` : ""}. Start it with \`herdr\`, or use runner=headless.`);
  }
  const p = ensurePlayTab(f, h, play);
  console.log(`${refString(p)} is running in Herdr: workspace gw:${p.client}, tab ${p.id} (${p.herdr.tabId}).`);
}

const KEYS_SNIPPET = `# Add to your Herdr config (herdr --default-config shows where it lives):
[[keys.command]]
key = "prefix+i"
type = "plugin_action"
command = "${PLUGIN_ID}.idea"
description = "Greenware: new idea"

[[keys.command]]
key = "prefix+a"
type = "plugin_action"
command = "${PLUGIN_ID}.inbox"
description = "Greenware: answer questions"

# prefix+g is Herdr's goto, so gates sit on y.
[[keys.command]]
key = "prefix+y"
type = "plugin_action"
command = "${PLUGIN_ID}.gates"
description = "Greenware: review gates"

[[keys.command]]
key = "prefix+m"
type = "plugin_action"
command = "${PLUGIN_ID}.board"
description = "Greenware: board"`;

async function setFactoryView(f: Factory, source: string): Promise<string> {
  const h = herdrFor(f);
  try {
    await socketRequest(h.socketPath(), "agent.view.set", factoryViewParams(source));
    return "Factory view installed in the Agents sidebar";
  } catch (e) {
    return `Factory view not installed: ${(e as Error).message}`;
  }
}

export async function herdrCommand(f: Factory, positional: string[], flags: Record<string, string | true>): Promise<number> {
  const [sub, arg] = positional;
  const h = herdrFor(f);
  switch (sub) {
    case "setup": {
      if (!h.available()) throw new FactoryError("Herdr is not running. Start `herdr` first, then re-run `gw herdr setup`.");
      const steps: string[] = [];
      try {
        h.call(["plugin", "link", PLUGIN_DIR]);
        steps.push(`Linked the Greenware plugin from ${PLUGIN_DIR}`);
      } catch (e) {
        if (e instanceof HerdrError && /already|exists/i.test(e.message)) steps.push("Greenware plugin already linked");
        else throw e;
      }
      const cfg = h.call(["plugin", "config-dir", PLUGIN_ID]);
      const dir = String((cfg as { path?: string; config_dir?: string; text?: string }).path ?? (cfg as { config_dir?: string }).config_dir ?? (cfg as { text?: string }).text ?? "").trim();
      if (dir) {
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "factory-root"), f.root);
        steps.push(`Plugin actions now open this factory (${f.root})`);
      }
      steps.push(await setFactoryView(f, `plugin:${PLUGIN_ID}`));
      if (f.config.runner !== "herdr") {
        writeYaml(join(f.root, "factory.yaml"), { ...f.config, runner: "herdr" });
        steps.push("Switched factory.yaml to runner: herdr (stages now run as live Claude Code panes)");
      }
      for (const s of steps) console.log(`✓ ${s}`);
      console.log("\nOne-time: Claude Code asks you to trust a folder the first time. Trusting the factory folder covers every play.");
      console.log("Optional: `herdr integration install claude` lets Herdr resume stage sessions after a restart.");
      console.log(`Optional: phone approvals via Herdr plugins such as eliasstravik/shepherdr or 0cv/herdr-mobile-relay.\n\n${KEYS_SNIPPET}`);
      return 0;
    }
    case "view": {
      // Startup hook: runs inside the plugin (source must be plugin:<id>) or from a terminal.
      const source = process.env.HERDR_PLUGIN_ID ? `plugin:${process.env.HERDR_PLUGIN_ID}` : "greenware";
      console.log(await setFactoryView(f, source));
      return 0;
    }
    case "open": {
      openPlay(f, loadPlay(f, parseRef(arg ?? "")));
      return 0;
    }
    case "open-pane": {
      const entry = arg ?? "board";
      h.call(["plugin", "pane", "open", "--plugin", PLUGIN_ID, "--entrypoint", entry]);
      return 0;
    }
    case "inbox":
      return inboxPopup(f);
    case "gates":
      return gatesPopup(f);
    case "idea":
      return ideaPopup(f, (play) => {
        if (usingHerdr(f)) openPlay(f, play);
      });
    case "client":
      return clientPopup(f);
    case "doctor": {
      const up = h.available();
      console.log(`herdr binary: ${h.bin} · session: ${h.session ?? "default"} · server: ${up ? "running" : "not running"}`);
      console.log(`factory: ${f.root} · runner: ${f.config.runner}`);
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
        const live = up && p.herdr.viewerPaneId ? h.paneExists(p.herdr.viewerPaneId) : false;
        console.log(`  ${refString(p).padEnd(32)} ${p.status.padEnd(14)} tab=${p.herdr.tabId ?? "-"} viewer=${live ? "live" : "gone"}`);
      }
      if (!existsSync(PLUGIN_DIR)) console.log(`warning: plugin folder missing at ${PLUGIN_DIR}`);
      return 0;
    }
    default:
      throw new FactoryError("Usage: gw herdr setup | view | open <client>/<play> | open-pane <idea|inbox|gates|board|client> | inbox | gates | idea | client | doctor");
  }
}
