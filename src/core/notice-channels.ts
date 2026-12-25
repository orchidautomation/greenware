/**
 * Where a notice can go: the desktop of the person at this machine, and a Slack channel. This file only delivers.
 * What is said, and to whom it was said already, is notices.ts.
 *
 * Play names come from ideas other people wrote, so text reaches a program as its own argument, never inside a script
 * or a shell line. The Slack address is a password: anyone who has it can post. It is read from the environment when a
 * notice is sent, and no message here repeats it, or an error that could hold it.
 */
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import type { FactoryConfig } from "./schemas.ts";

/**
 * The variable that holds the Slack address. No agent gets it: headless ones start with it empty (engine.ts, stageEnv,
 * and runClaude), Herdr's panes empty it before the agent starts (factory.ts, shimExportCommand), and every agent's
 * settings file empties it for what the agent runs (headless.ts, writeAgentSettings). A `~/.zshenv` or BASH_ENV file that
 * exports it still hands it to the `gw` an agent starts, though not to the agent: the guides say where to put it instead.
 */
export const SLACK_ENV = "GW_SLACK_WEBHOOK_URL";

export type Channel = "desktop" | "slack";

export interface Notice {
  /** `acme/lookalikes-01 needs you`. */
  title: string;
  /** What it needs, in one or two sentences. */
  need: string;
  /** The one command to run. */
  command: string;
}

export interface Destination {
  channel: Channel;
  /** Null once it was sent, else why it wasn't. Aborting `signal` ends whatever it started. */
  send(n: Notice, signal: AbortSignal): Promise<string | null>;
}

/** The machine a notice is sent from. Tests pass their own, so no test ever sends a real one. */
export interface Machine {
  env: Record<string, string | undefined>;
  platform: NodeJS.Platform;
  /** Runs a program with these arguments, no shell. Its exit code. */
  run(argv: string[], env: Record<string, string | undefined>, signal: AbortSignal): Promise<number>;
  /** Posts JSON to an address. The HTTP status. */
  post(url: string, body: string, signal: AbortSignal): Promise<number>;
  which(program: string): string | null;
  /** macOS: this user is the one logged in at the screen. */
  atScreen(): boolean;
}

export const thisMachine = (): Machine => ({
  env: process.env,
  platform: process.platform,
  run(argv, env, signal) {
    // A process group of its own, so a notifier that hangs ends with everything it started.
    const p = Bun.spawn(argv, { stdin: "ignore", stdout: "ignore", stderr: "ignore", cwd: "/", env, detached: true });
    const end = () => {
      try {
        process.kill(-p.pid, "SIGKILL");
      } catch {
        p.kill("SIGKILL");
      }
    };
    signal.addEventListener("abort", end, { once: true });
    return p.exited.finally(() => signal.removeEventListener("abort", end));
  },
  async post(url, body, signal) {
    const res = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body, redirect: "manual", signal });
    await res.body?.cancel();
    return res.status;
  },
  which: (program) => Bun.which(program, { PATH: process.env.PATH ?? "" }),
  atScreen() {
    try {
      return statSync("/dev/console").uid === process.getuid?.();
    } catch {
      return false;
    }
  },
});

/** `on run argv` receives the texts as values: nothing in them is ever read as AppleScript. */
const APPLESCRIPT = ["on run argv", "display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)", "end run"];

/** The program and its arguments that show a notice here, or null when there is no desktop to show it on. */
export function desktopCommand(n: Notice, m: Machine): string[] | null {
  const body = `${n.need} Run: ${n.command}`;
  if (m.platform === "darwin") return m.atScreen() ? ["/usr/bin/osascript", ...APPLESCRIPT.flatMap((line) => ["-e", line]), body, "Greenware", n.title] : null;
  if (m.platform !== "linux" || !(m.env.DISPLAY || m.env.WAYLAND_DISPLAY)) return null;
  if (!m.env.DBUS_SESSION_BUS_ADDRESS && !(m.env.XDG_RUNTIME_DIR && existsSync(join(m.env.XDG_RUNTIME_DIR, "bus")))) return null;
  const program = m.which("notify-send");
  return program ? [program, "--app-name=Greenware", "--", n.title, body] : null;
}

/** `s` with the characters Slack reads as a mention or a link made plain. */
const plain = (s: string) => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

export const slackBody = (n: Notice): string => JSON.stringify({ text: plain(`Greenware: ${n.title}. ${n.need}\nRun: \`${n.command}\``) });

/** An https address, or this machine's own (a relay, a test). */
function usableAddress(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" || (u.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname));
  } catch {
    return false;
  }
}

const SAMPLE: Notice = { title: "", need: "", command: "" };

/**
 * Where notices of this factory go from this machine. Empty is no error: a server has no desktop, and Slack is off until
 * its address is set. A `scripted` factory replays recorded plays that nobody waits for, so it sends nothing unless
 * factory.yaml turns a channel on. A stage agent never sends any, and GW_NO_NOTICES turns them off (the test suite).
 */
export function destinations(config: FactoryConfig, m: Machine): Destination[] {
  if (m.env.GW_STAGE || m.env.GW_PLAY || m.env.GW_NO_NOTICES) return [];
  const on = (c: Channel) => config.notices?.[c] ?? config.runner !== "scripted";
  const out: Destination[] = [];
  if (on("desktop") && desktopCommand(SAMPLE, m)) {
    const { [SLACK_ENV]: _, ...env } = m.env;
    out.push({
      channel: "desktop",
      async send(n, signal) {
        const argv = desktopCommand(n, m)!;
        const name = argv[0]!.split("/").at(-1)!;
        try {
          const code = await m.run(argv, env, signal);
          return code === 0 ? null : `${name} exited ${code}`;
        } catch {
          return `${name} could not be started`;
        }
      },
    });
  }
  const address = m.env[SLACK_ENV]?.trim();
  if (on("slack") && address) {
    out.push({
      channel: "slack",
      async send(n, signal) {
        if (!usableAddress(address)) return `${SLACK_ENV} isn't an https address`;
        try {
          const status = await m.post(address, slackBody(n), signal);
          return status >= 200 && status < 300 ? null : `Slack answered ${status}`;
        } catch {
          return "Slack could not be reached";
        }
      },
    });
  }
  return out;
}
