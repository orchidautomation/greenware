/**
 * The guides, the install page and the examples that run on simulated Clay, run as written
 * (test/walkthrough-machine.ts has the rules). The cookbook's are in test/walkthrough-cookbook.test.ts.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse } from "yaml";
import { block, Machine, plays, STATUS } from "./walkthrough-machine.ts";

const INSTALL = join(import.meta.dir, "..", "docs", "install.mdx");
const PLAYBOOK = join(import.meta.dir, "..", "docs", "guides", "agency-playbook.mdx");
const NO_AUDIENCES = join(import.meta.dir, "..", "docs", "guides", "no-audiences.mdx");
const EXAMPLES = join(import.meta.dir, "..", "examples", "README.md");
const FACTORY_CHECK = join(import.meta.dir, "..", "examples", "automation", "factory-check.yml");

// Machine.terminal has the real limit. A test's own time also counts waiting for its turn, which a busy machine makes long.
setDefaultTimeout(1_800_000);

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
