/**
 * The walkthroughs on simulated Clay (the twin) are the first thing a new user types. Run them as written, in the
 * shell a new user has: the installed layout (`gw` on PATH, the package in ~/.greenware/app), an empty home folder and
 * no GW_* variable but what the page itself exports. A page Gate A or B would refuse, or one whose factory comes out
 * live, fails here. A page marks its block with a comment: `walkthrough: <name>`.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { parse } from "yaml";

const ROOT = join(import.meta.dir, "..");
const INSTALL = join(import.meta.dir, "..", "docs", "install.mdx");
const PLAYBOOK = join(import.meta.dir, "..", "docs", "guides", "agency-playbook.mdx");
const NO_AUDIENCES = join(import.meta.dir, "..", "docs", "guides", "no-audiences.mdx");
const COOKBOOK = join(import.meta.dir, "..", "docs", "cookbook", "index.md");
const NO_AUDIENCES_RECIPE = join(import.meta.dir, "..", "docs", "cookbook", "05-no-audiences.md");
const FACTORY_CHECK = join(import.meta.dir, "..", "examples", "automation", "factory-check.yml");

// Real subprocesses, run side by side; bun's 5 s default is too tight.
setDefaultTimeout(120_000);

/** The first ```bash block after `after` (a walkthrough mark, a heading or a sentence). */
function block(doc: string, after: string): string {
  const text = readFileSync(doc, "utf8");
  const at = text.indexOf(after);
  expect(at, `${relative(ROOT, doc)} has no "${after}"`).toBeGreaterThanOrEqual(0);
  return /```bash\n([\s\S]*?)\n```/.exec(text.slice(at))![1]!;
}

/** A new user's machine: a home folder with Greenware installed the way scripts/install.sh lays it out. */
class Machine {
  readonly home = realpathSync(mkdtempSync(join(tmpdir(), "gw-walk-")));
  constructor() {
    for (const dir of [".local/bin", ".greenware", "tmp"]) mkdirSync(join(this.home, dir), { recursive: true });
    symlinkSync(ROOT, join(this.home, ".greenware", "app"));
    writeFileSync(join(this.home, ".local/bin/gw"), `#!/bin/sh\nexec bun "${join(ROOT, "src", "cli", "main.ts")}" "$@"\n`, { mode: 0o755 });
  }

  /** Paste `script` into a new terminal: nothing carries over from an earlier one. The first failing line fails it. */
  async terminal(script: string): Promise<string> {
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
      terminal: { cols: 200, rows: 50, data: (_tty, chunk) => void (output += Buffer.from(chunk).toString()) },
    });
    try {
      expect(await child.exited, output).toBe(0);
      return output;
    } finally {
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
const STATUS = '\necho "PLAYS $(gw status --json | tr -d "\\n")"';
function plays(output: string): Record<string, string> {
  const json = /^PLAYS (\[.*\])\r?$/m.exec(output)![1]!;
  return Object.fromEntries((JSON.parse(json) as { ref: string; status: string }[]).map((p) => [p.ref, p.status]));
}

test.concurrent("docs/install.mdx: step by step in twin mode, through both gates", async () => {
  using machine = new Machine();
  const out = await machine.terminal(block(INSTALL, "## Step by step in twin mode") + STATUS);
  expect(plays(out)).toEqual({ "acme/lookalikes-01": "done" });
  expect(machine.factories()).toEqual(["twin-factory: scripted on twin Clay"]);
});

test.concurrent("agency playbook: the rehearsal is simulated, leaves your own factory alone, and says how to go back to it", async () => {
  using machine = new Machine();
  await machine.terminal("gw init ~/factory");
  const out = await machine.terminal(block(PLAYBOOK, "walkthrough: rehearsal") + STATUS);
  expect(plays(out)).toEqual({ "kestrel/lookalikes-01": "done" });
  expect(machine.factories()).toEqual(["factory-rehearsal: scripted on twin Clay", "factory: headless on live Clay"]);
  expect(machine.remembered()).toBe("factory");
  // Someone whose gw remembers the rehearsal follows the way back.
  await machine.terminal("gw init ~/factory-rehearsal --remember");
  expect(machine.remembered()).toBe("factory-rehearsal");
  await machine.terminal(block(PLAYBOOK, "**Go back to your own factory"));
  expect(machine.remembered()).toBe("factory");
  expect(machine.factories()).toHaveLength(2);
});

test.concurrent("workspaces without Audiences: the twin walk, through both gates", async () => {
  using machine = new Machine();
  const out = await machine.terminal(block(NO_AUDIENCES, "walkthrough: no-audiences") + STATUS);
  expect(plays(out)).toEqual({ "initech/lookalikes-csv": "done" });
  expect(machine.factories()).toEqual(["noaud-factory: scripted on twin Clay"]);
});

test.concurrent("cookbook: the practice factory, then the no-Audiences recipe with the installed sample files", async () => {
  using machine = new Machine();
  const setup = block(COOKBOOK, "walkthrough: practice-factory");
  const out = await machine.terminal(`${setup}\nexport GW_SCENARIO=no-audiences\n${block(NO_AUDIENCES_RECIPE, "walkthrough: no-audiences-recipe")}${STATUS}`);
  expect(plays(out)).toEqual({ "acme/csv-01": "done" });
  expect(machine.factories()).toEqual(["temp: scripted on twin Clay"]);
});

test.concurrent("examples/automation/factory-check.yml: the smoke play finishes and the factory files load", async () => {
  using machine = new Machine();
  const steps = (parse(readFileSync(FACTORY_CHECK, "utf8")) as { jobs: { check: { steps: { name?: string; run?: string }[] } } }).jobs.check.steps;
  const step = (name: string) => steps.find((s) => s.name?.startsWith(name))!.run!;
  const files = join(machine.home, "tmp", "files-step.sh");
  writeFileSync(files, step("Factory files load"));
  // CI checks out a clone of the factory repo, which never holds the signing secret; then one with a broken play file.
  const out = await machine.terminal(`${step("Twin smoke run")}${STATUS}
cd "$GW_HOME" && git init -q && git add -A && git commit -qm "factory: initial" && git clone -q . "$HOME/clone"
export GW_HOME="$HOME/clone"
bash -e "${files}"
echo "{" > "$HOME/clone/plays/smoke/smoke-01/state.json"
if bash -e "${files}"; then echo "a broken state.json passed"; exit 1; fi`);
  expect(plays(out)).toEqual({ "smoke/smoke-01": "done" });
  expect(machine.factories().sort()).toEqual(["clone: scripted on twin Clay", "temp: scripted on twin Clay"]);
});
