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
const COOKBOOK = join(import.meta.dir, "..", "docs", "cookbook");
const EXAMPLES = join(import.meta.dir, "..", "examples", "README.md");
const FACTORY_CHECK = join(import.meta.dir, "..", "examples", "automation", "factory-check.yml");

// Real subprocesses, all side by side: about 20 s on CI, minutes on a busy laptop.
setDefaultTimeout(300_000);

/** The first ```bash block after `after` (a walkthrough mark, a heading or a sentence). */
function block(doc: string, after: string): string {
  const text = readFileSync(doc, "utf8");
  const at = text.indexOf(after);
  expect(at, `${relative(ROOT, doc)} has no "${after}"`).toBeGreaterThanOrEqual(0);
  return /```bash\n([\s\S]*?)\n```/.exec(text.slice(at))![1]!;
}

const cookbook = (page: string) => join(COOKBOOK, page);
/** The cookbook's practice factory: every recipe's practice run starts with it, in the same terminal. */
const PRACTICE_FACTORY = `${block(cookbook("index.md"), "walkthrough: practice-factory")}\n`;

/**
 * A recipe as its page says to practice it: "The commands, in order" without the lines the page says to skip, then the
 * two gate lines the page gives instead.
 */
function practice(page: string, skip: RegExp[]): string {
  let lines = block(cookbook(page), "## The commands, in order").split("\n");
  for (const re of [...skip, /^gw approve /]) {
    expect(lines.some((l) => re.test(l)), `${page} has no line matching ${re}`).toBe(true);
    lines = lines.filter((l) => !re.test(l));
  }
  return [...lines, block(cookbook(page), "walkthrough: practice-gates")].join("\n");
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
  const out = await machine.terminal(`${PRACTICE_FACTORY}export GW_SCENARIO=no-audiences\n${block(cookbook("05-no-audiences.md"), "walkthrough: no-audiences-recipe")}${STATUS}`);
  expect(plays(out)).toEqual({ "acme/csv-01": "done" });
  expect(machine.factories()).toEqual(["temp: scripted on twin Clay"]);
});

for (const [page, play, skip] of [
  ["01-closed-won-lookalikes.md", "acme/lookalikes-01", [/^gw client gold /, /^gw board/]],
  ["02-champion-job-change.md", "acme/champions-01", [/^gw client gold /]],
  ["03-stacked-signals.md", "acme/heat-01", [/^gw client gold /, / Q6 /]],
  ["04-inbound-demo-routing.md", "acme/inbound-01", [/ Q7 /]],
] as const) {
  test.concurrent(`cookbook ${page}: its commands on a practice run, through both gates`, async () => {
    using machine = new Machine();
    const out = await machine.terminal(PRACTICE_FACTORY + practice(page, [...skip]) + STATUS);
    expect(plays(out)).toEqual({ [play]: "done" });
    expect(machine.factories()).toEqual(["temp: scripted on twin Clay"]);
  });
}

test.concurrent("cookbook 06-golden-records-and-holdouts.md: a practice run stops at Plan, as the page says", async () => {
  using machine = new Machine();
  const recipe = join(machine.home, "tmp", "recipe.sh");
  writeFileSync(recipe, block(cookbook("06-golden-records-and-holdouts.md"), "## The commands, in order"));
  // gw exits 3 when a play stops for a person: here, at the answer that runs Plan.
  const out = await machine.terminal(`${PRACTICE_FACTORY}bash -eo pipefail "${recipe}" || [ $? = 3 ]${STATUS}`);
  expect(plays(out)).toEqual({ "acme/lookalikes-02": "manual" });
  expect(out).toContain("contract.json needs an assertion tagged");
  expect(machine.factories()).toEqual(["temp: scripted on twin Clay"]);
});

test.concurrent("cookbook 07-reopen-gates-with-rulings.md: the moves, one after another", async () => {
  using machine = new Machine();
  const out = await machine.terminal(PRACTICE_FACTORY + block(cookbook("07-reopen-gates-with-rulings.md"), "walkthrough: rulings") + STATUS);
  expect(plays(out)).toEqual({ "acme/rule-01": "done" });
  expect(out).toContain("Rejected Gate B for acme/rule-01: back to Build");
});

test.concurrent("cookbook 08-agency-many-clients.md: two clients, each with its own simulated workspace", async () => {
  using machine = new Machine();
  const out = await machine.terminal(block(cookbook("08-agency-many-clients.md"), "walkthrough: two-clients"));
  expect(out).toMatch(/^kestrel .* ws_demo +ready/m);
  expect(out).toMatch(/^orbitly .* ws_demo2 +onboarding/m);
  expect(machine.factories()).toEqual(["agency-practice: scripted on twin Clay"]);
});

test.concurrent("cookbook 12-model-and-effort-tuning.md: the bench suite that comes with Greenware", async () => {
  using machine = new Machine();
  const out = await machine.terminal(PRACTICE_FACTORY + block(cookbook("12-model-and-effort-tuning.md"), "walkthrough: bench"));
  expect(out).toContain("every trial completed");
  expect(machine.factories()).toEqual(["temp: scripted on twin Clay"]);
});

test.concurrent("examples/README.md: the sample files on simulated Clay", async () => {
  using machine = new Machine();
  const out = await machine.terminal(block(EXAMPLES, "walkthrough: examples"));
  expect(out).toContain('from "gold-closed-won.csv"');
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
