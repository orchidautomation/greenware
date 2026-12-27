/**
 * The cookbook recipes that say they run on simulated Clay, run as their pages say (test/walkthrough-machine.ts has the
 * rules). Its own file, so CI runs it beside test/walkthrough.test.ts.
 */
import { expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { block, Machine, plays, STATUS } from "./walkthrough-machine.ts";

const COOKBOOK = join(import.meta.dir, "..", "docs", "cookbook");

// Machine.terminal has the real limit. A test's own time also counts waiting for its turn, which a busy machine makes long.
setDefaultTimeout(1_800_000);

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
  const out = await machine.terminal(`${block(cookbook("08-agency-many-clients.md"), "walkthrough: two-clients -->")}\n${block(cookbook("08-agency-many-clients.md"), "walkthrough: two-clients-rest")}`);
  expect(out).toContain("Enter for more");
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
