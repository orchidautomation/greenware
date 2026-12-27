/**
 * What test/walkthrough.test.ts and test/walkthrough-cookbook.test.ts share: reading a page's block, and a new user's
 * machine to paste it into. The walkthroughs on simulated Clay (the twin) are the first thing a new user types. Run them
 * as written, in the shell a new user has: the installed layout (`gw` on PATH, the package in ~/.greenware/app), an empty
 * home folder and no GW_* variable but what the page itself exports. A page Gate A or B would refuse, or one whose
 * factory comes out live, fails here. A page marks its block with a comment: `walkthrough: <name>`.
 */
import { expect } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { parse } from "yaml";

const ROOT = join(import.meta.dir, "..");

/** Each walkthrough is many gw processes: this many run at once, so a laptop (or a machine others share) stays usable. */
const AT_ONCE = 4;
let running = 0;
const waiting: (() => void)[] = [];
async function slot<T>(run: () => Promise<T>): Promise<T> {
  if (running < AT_ONCE) running++;
  else await new Promise<void>((go) => waiting.push(go)); // the one that finishes hands its slot over
  try {
    return await run();
  } finally {
    const next = waiting.shift();
    if (next) next();
    else running--;
  }
}

/** The first ```bash block after `after` (a walkthrough mark, a heading or a sentence). */
export function block(doc: string, after: string): string {
  const text = readFileSync(doc, "utf8");
  const at = text.indexOf(after);
  expect(at, `${relative(ROOT, doc)} has no "${after}"`).toBeGreaterThanOrEqual(0);
  return /```bash\n([\s\S]*?)\n```/.exec(text.slice(at))![1]!;
}

/** A new user's machine: a home folder with Greenware installed the way scripts/install.sh lays it out. */
export class Machine {
  readonly home = realpathSync(mkdtempSync(join(tmpdir(), "gw-walk-")));
  constructor() {
    for (const dir of [".local/bin", ".greenware", "tmp"]) mkdirSync(join(this.home, dir), { recursive: true });
    symlinkSync(ROOT, join(this.home, ".greenware", "app"));
    writeFileSync(join(this.home, ".local/bin/gw"), `#!/bin/sh\nexec bun "${join(ROOT, "src", "cli", "main.ts")}" "$@"\n`, { mode: 0o755 });
  }

  /** Paste `script` into a new terminal: nothing carries over from an earlier one. The first failing line fails it. A page that stops at each screenful is read on with Enter. */
  terminal(script: string, limitMs = 300_000): Promise<string> {
    return slot(() => this.paste(script, limitMs));
  }

  private async paste(script: string, limitMs: number): Promise<string> {
    const file = join(this.home, "tmp", "walkthrough.sh");
    writeFileSync(file, `set -eo pipefail\n${script}\n`);
    let output = "";
    const child = Bun.spawn(["bash", "-v", file], {
      cwd: this.home,
      env: {
        HOME: this.home, TMPDIR: join(this.home, "tmp"), TERM: "dumb", NO_COLOR: "1", GW_NO_UPDATE_CHECK: "1",
        PATH: [join(this.home, ".local/bin"), dirname(process.execPath), "/usr/local/bin", "/usr/bin", "/bin"].join(":"),
        GIT_AUTHOR_NAME: "New User", GIT_AUTHOR_EMAIL: "new@example.com", GIT_COMMITTER_NAME: "New User", GIT_COMMITTER_EMAIL: "new@example.com",
        // Outside the page's control: never the developer's own Claude Code, Herdr or remembered factory.
        CLAUDE_CONFIG_DIR: join(this.home, "claude"), XDG_CONFIG_HOME: join(this.home, "xdg"), HERDR_BIN_PATH: "/nonexistent/herdr", GREENWARE_STATE_DIR: join(this.home, ".greenware"),
      },
      terminal: { cols: 200, rows: 50, data: (tty, chunk) => {
        const text = Buffer.from(chunk).toString();
        output += text;
        if (text.includes("Enter for more")) tty.write("\n");
      } },
    });
    let stopped = "";
    const timer = setTimeout(() => {
      stopped = `\nStopped: still running after ${limitMs / 1000} s.`;
      child.kill("SIGKILL");
    }, limitMs);
    try {
      expect(await child.exited, output + stopped).toBe(0);
      return output;
    } finally {
      clearTimeout(timer);
      child.terminal?.close();
    }
  }

  /** Every factory made on this machine, as `<folder>: <runner> on <clay> Clay`. */
  factories(dir = this.home): string[] {
    if (existsSync(join(dir, "factory.yaml"))) {
      const { runner, clay } = parse(readFileSync(join(dir, "factory.yaml"), "utf8")) as { runner: string; clay: string };
      const name = relative(this.home, dir);
      return [`${name.startsWith("tmp/") ? "temp" : name}: ${runner} on ${clay} Clay`];
    }
    // Not through ~/.greenware/app, the link to this checkout.
    return readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).flatMap((e) => this.factories(join(dir, e.name))).sort();
  }

  remembered(): string {
    return relative(this.home, readFileSync(join(this.home, ".greenware", "factory"), "utf8").trim());
  }

  [Symbol.dispose]() {
    rmSync(this.home, { recursive: true, force: true });
  }
}

/** Appended to a page's block, in its shell: the plays it left, by status. */
export const STATUS = '\necho "PLAYS $(gw status --json | tr -d "\\n")"';
export function plays(output: string): Record<string, string> {
  const json = /^PLAYS (\[.*\])\r?$/m.exec(output)![1]!;
  return Object.fromEntries((JSON.parse(json) as { ref: string; status: string }[]).map((p) => [p.ref, p.status]));
}
