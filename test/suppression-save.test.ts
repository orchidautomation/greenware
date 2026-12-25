import { afterEach, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderListSaved } from "../src/cli/suppression-save.ts";
import { advance, releasePlaysWaitingOnLists } from "../src/core/engine.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, type PlayRef } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { goLiveProblem, pendingBuildTodos, personTodos } from "../src/core/setup.ts";
import { readSuppressionCsv, saveSuppressionList } from "../src/core/suppression.ts";
import { refreshWorkspace } from "../src/core/workspace.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => {
  t?.cleanup();
  delete process.env.GW_SCENARIO;
});

const row = (n: string) => `| suppression | \`suppression/${n}\` | list: from gw client suppression | as saved |`;

/** Two plays on the no-Audiences twin, both waiting on lists: A needs customers + own-domains, B needs customers + recently-touched. */
async function twoWaitingPlays(listsB = ["customers", "recently-touched"]) {
  t = tempFactory();
  process.env.GW_SCENARIO = "no-audiences";
  await refreshWorkspace(t.f, "acme");
  const runner = new ScriptedRunner("no-audiences");
  const need = (id: string, lists: string[]) => async () => {
    const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id });
    await advance(t.f, ref, { runner });
    acceptAllDefaults(t.f, ref);
    expect((await advance(t.f, ref, { runner })).status).toBe("waiting_human");
    const file = join(playDir(t.f, ref), "plan.md");
    writeFileSync(file, readFileSync(file, "utf8").replace(row("customers"), lists.map(row).join("\n")));
    return ref;
  };
  const a = await need("tam-01", ["customers", "own-domains"])();
  const b = await need("inbound-01", listsB)();
  return { a, b };
}

function save(name: string) {
  const file = join(t.f.root, `${name}.csv`);
  writeFileSync(file, `domain\n${name}.example.com\n`);
  const list = readSuppressionCsv(name, file);
  const saved = saveSuppressionList(t.f, "acme", list);
  const rechecks = releasePlaysWaitingOnLists(t.f, "acme");
  return { rechecks, out: renderListSaved("acme", { name, kind: list.kind, count: list.values.length, csv: saved.csv }, rechecks) };
}

const setPrereqs = (ref: PlayRef, external: unknown[]) => {
  const file = join(playDir(t.f, ref), "prereqs.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), external }));
};
const todo = (key: string) => ({ key, what: "Save the suppression lists", neededBy: "build" });

test("saving one list while two plays wait prints one line per play naming only the missing lists, and each command once", async () => {
  await twoWaitingPlays();
  const { out } = save("customers");
  const lines = out.split("\n");
  expect(lines[0]).toMatch(/^✓ Saved acme "customers" \(1 domain\) → /);
  expect(lines[1]).toBe("  acme/tam-01      still needs: own-domains");
  expect(lines[2]).toBe("  acme/inbound-01  still needs: recently-touched");
  // The per-play lines carry no command; each missing list's exact command follows once.
  expect(lines.slice(1, 3).join("\n")).not.toContain("gw client suppression");
  expect(lines.slice(3).join("\n")).toContain("gw client suppression acme own-domains --csv <file>");
  expect(lines.slice(3).join("\n")).toContain("gw client suppression acme recently-touched --csv <file>");
  expect(out).not.toContain("still waits");
  expect(out.match(/gw client suppression acme customers/g)).toBeNull();
});

test("a list two plays both miss has its command printed once", async () => {
  await twoWaitingPlays(["customers", "own-domains"]);
  const { out } = save("customers");
  expect(out.match(/gw client suppression acme own-domains --csv <file>/g)).toHaveLength(1);
  expect(out.match(/still needs: own-domains/g)).toHaveLength(2);
});

test("the save that releases a play prints its state and gw show, not the Gate A message", async () => {
  const { a, b } = await twoWaitingPlays();
  save("customers");
  const planRuns = (r: PlayRef) => loadPlay(t.f, r).attempts.filter((x) => x.stage === "plan").length;
  const before = planRuns(a);
  const { out } = save("own-domains");
  expect(out.split("\n")).toEqual([expect.stringMatching(/^✓ Saved acme "own-domains"/), "  acme/tam-01      ready for Gate A · next: gw show acme/tam-01", "  acme/inbound-01  still needs: recently-touched", "next: gw client suppression acme recently-touched --csv <file>"]);
  expect(out).not.toMatch(/requirements:|--ack-todo|Gate A: /);
  expect(loadPlay(t.f, a).stage).toBe("gate_a");
  expect(planRuns(a)).toBe(before);
  const last = save("recently-touched");
  expect(last.out.split("\n")).toEqual([expect.stringMatching(/^✓ Saved acme "recently-touched"/), "  acme/inbound-01  ready for Gate A · next: gw show acme/inbound-01"]);
  expect(loadPlay(t.f, b).stage).toBe("gate_a");
});

test("a save no play waits on prints only the saved line", async () => {
  t = tempFactory();
  process.env.GW_SCENARIO = "no-audiences";
  await refreshWorkspace(t.f, "acme");
  const { out } = save("customers");
  expect(out.split("\n")).toHaveLength(1);
  expect(out).toContain('✓ Saved acme "customers" (1 domain) → ');
});

test("a suppression-save to-do counts as done once its lists are saved, and Gate A needs no --ack-todo for it", async () => {
  const { a } = await twoWaitingPlays();
  setPrereqs(a, [todo("suppression.save")]);
  expect(personTodos(t.f, a)[0]).toMatchObject({ done: false });
  save("customers");
  expect(personTodos(t.f, a)[0]!.done).toBe(false); // own-domains is still missing
  save("own-domains");
  expect(personTodos(t.f, a)[0]).toMatchObject({ done: true, savedLists: ["customers", "own-domains"] });
  expect(pendingBuildTodos(t.f, a)).toEqual([]);
  const play = loadPlay(t.f, a);
  expect(play.stage).toBe("gate_a");
  expect(play.statusMessage).not.toContain("--ack-todo");
  decideGate(t.f, a, { gate: "A", decision: "approved", waiveGold: "Twin fixture without holdouts" });
});

test("a to-do for one named list is done when that list is saved", async () => {
  const { a } = await twoWaitingPlays();
  setPrereqs(a, [{ ...todo("suppression.own-domains"), what: "Save the own-domains list" }]);
  save("customers");
  expect(personTodos(t.f, a)[0]!.done).toBe(false);
  save("own-domains");
  expect(personTodos(t.f, a)[0]).toMatchObject({ done: true, savedLists: ["own-domains"] });
});

test("a to-do keyed to one list whose text asks for more of them waits for each", async () => {
  const { a } = await twoWaitingPlays();
  save("customers");
  for (const what of ["Save both suppression lists", "Save all the lists", "Save customers and own-domains", "Save the lists"]) {
    setPrereqs(a, [{ ...todo("suppression.customers"), what }]);
    expect([what, personTodos(t.f, a)[0]!.done]).toEqual([what, false]);
  }
  setPrereqs(a, [{ ...todo("suppression.customers"), what: "Save the suppression list" }]);
  expect(personTodos(t.f, a)[0]).toMatchObject({ done: true, savedLists: ["customers"] });
  save("own-domains");
  setPrereqs(a, [{ ...todo("suppression.customers"), what: "Save both suppression lists" }]);
  expect(personTodos(t.f, a)[0]).toMatchObject({ done: true, savedLists: ["customers", "own-domains"] });
});

test("a to-do that asks for more than saving the lists stays the person's", async () => {
  const { a } = await twoWaitingPlays();
  save("customers");
  save("own-domains");
  for (const [what, done] of [
    ["Save the suppression lists", true], ["Save the customers and own-domains lists.", true], ["Save customers as a CSV file", true],
    ["Save the suppression lists, then have legal confirm the EU rows are out", false], ["Confirm the lists are the client's current ones", false], ["Don't save the suppression lists", false], ["Save the lists in Salesforce", false],
    ["Save the lists", true], ["Save all suppression lists as CSV files for this client", true], ["Save both suppression lists.", true], ["Save customers, and own-domains", true],
    // One more word, in any script, may ask for something nobody here can see.
    ["Save the lists, 并请法务确认名单完整", false], ["Save the lists и проверьте их", false], ["Save the lists ✅ 確認", false],
    ["Save a list of all this client's client files", false], ["Save the file", false], ["Save customers and prospects", false], ["Save the customers list of the client", false],
  ] as const) {
    setPrereqs(a, [{ ...todo("suppression.save"), what }]);
    expect([what, personTodos(t.f, a)[0]!.done]).toEqual([what, done]);
  }
});

test("a to-do that only starts with suppression stays the person's", async () => {
  const { a } = await twoWaitingPlays();
  setPrereqs(a, [todo("suppression.dnc-sync")]);
  save("customers");
  save("own-domains");
  expect(personTodos(t.f, a)[0]!.done).toBe(false);
  // Due before go-live (ORCHID-739): it doesn't stop Build, and Gate B waits for it.
  expect(pendingBuildTodos(t.f, a)).toEqual([]);
  expect(goLiveProblem(t.f, a, new Date().toISOString(), "approve again")).toContain("suppression.dnc-sync (Save the suppression lists)");
});

test("a to-do keyed plain suppression stays the person's even when every list is saved", async () => {
  const { a } = await twoWaitingPlays();
  setPrereqs(a, [todo("suppression")]);
  save("customers");
  save("own-domains");
  expect(personTodos(t.f, a)[0]!.done).toBe(false);
  // Due before go-live (ORCHID-739): it doesn't stop Build, and Gate B waits for it.
  expect(pendingBuildTodos(t.f, a)).toEqual([]);
  expect(goLiveProblem(t.f, a, new Date().toISOString(), "approve again")).toContain("suppression (Save the suppression lists)");
});

test("a plan with no saved lists never completes the to-do", async () => {
  const { a } = await twoWaitingPlays();
  setPrereqs(a, [todo("suppression.save")]);
  const file = join(playDir(t.f, a), "plan.md");
  writeFileSync(file, readFileSync(file, "utf8").replace(row("customers"), "").replace(row("own-domains"), ""));
  expect(personTodos(t.f, a)[0]!.done).toBe(false);
});
