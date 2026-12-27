/**
 * What a yes at Gate A may cover (ORCHID-739): only what the person was shown. The approval names the review it answers;
 * when something else stands there now, it is refused once, with the list as it is and the command that says yes to it.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { ClayTwin } from "../src/clay/twin.ts";
import { wrapColumns } from "../src/cli/format.ts";
import { showToEnd } from "../src/cli/read-to-end.ts";
import { advance } from "../src/core/engine.ts";
import { clayConfigHome, loadClient } from "../src/core/factory.ts";
import { gateAList, previewAudienceChanges } from "../src/core/gate-asks.ts";
import { renderDecisions, settledInClarify } from "../src/core/gate-decisions.ts";
import { type GateDecision, decideGate, loadApproval, reopenGate, reviewGate } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner, StageContext } from "../src/runner/types.ts";
import { App } from "../src/tui/App.tsx";
import { detailLines } from "../src/tui/model.ts";
import { approveShown, factoryAtGateA, readBy, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

let t: TempFactory;
const exec = ClayTwin.prototype.exec;
afterEach(() => {
  ClayTwin.prototype.exec = exec;
  delete process.env.GW_SCENARIO;
  t?.cleanup();
});

type Raw = Record<string, any>;
const REF: PlayRef = { client: "acme", id: "p-01" };
const flat = (s: string) => s.replace(/\s+/g, " ").trim();
const file = (name: string) => join(playDir(t.f, REF), name);
const edit = (name: string, change: (x: Raw) => Raw) => writeFileSync(file(name), JSON.stringify(change(JSON.parse(readFileSync(file(name), "utf8")))));
const now = () => loadPlay(t.f, REF);
const list = () => gateAList(t.f, now());
const approve = (d: Partial<GateDecision> = {}) => decideGate(t.f, REF, { gate: "A", decision: "approved", ...d });
const refusal = (run: () => unknown): string => {
  try {
    readBy(run);
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};
/** The words of a command as a shell reads them. */
const argv = (command: string): string[] => Bun.spawnSync(["sh", "-c", `for a in ${command}; do printf '%s\\n' "$a"; done`]).stdout.toString().trimEnd().split("\n");
function gw(...args: string[]) {
  const env = { ...process.env, GW_HOME: t.f.root, GREENWARE_STATE_DIR: join(t.f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", NO_COLOR: "1" };
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), ...args], { cwd: t.f.root, env });
  return { code: r.exitCode, out: r.stdout.toString(), err: flat(r.stderr.toString()) };
}
/** The approval a refusal or a view ends with. */
const commandIn = (text: string) => /gw approve acme\/p-01 --gate A(?: --no-run| --[a-z-]+ (?:"[^"]*"|\S+))*/.exec(flat(text))![0];
const GOLD = "no gold data: A2";
const goldFile = () => join(t.f.root, "clients", "acme", "gold", "closed_won.csv");

// ---------------------------------------------------------------------------------------------------------------------
// The whole visit

test("show, a change, the old approval refused with the new list, and the command it prints approves", async () => {
  t = await factoryAtGateA(false);
  const shown = gw("show", "acme/p-01").out;
  expect(flat(shown)).toContain(GOLD);
  const old = commandIn(shown);
  const RISK = { effect: "build_stops", what: "The first lookup may fail here", youCan: "Run it once in Clay" };
  edit("prereqs.json", (p) => ({ ...p, risks: [RISK] }));

  const late = gw(...argv(old).slice(1), "--no-run");
  expect(late.code).not.toBe(0);
  expect(late.err).toContain("Gate A changed since you reviewed it");
  expect(late.err).toContain("Changed: prereqs.json. What a yes covers changed too.");
  expect(late.err).toContain("Build may stop: The first lookup may fail here. What you can do: Run it once in Clay");
  expect(late.err).toContain(GOLD);
  expect(loadApproval(t.f, REF, "A")).toBeNull();

  // It holds back the run as the refused one did.
  expect(commandIn(late.err)).toContain(" --no-run");
  const pasted = gw(...argv(commandIn(late.err)).slice(1));
  expect([pasted.code, pasted.err]).toEqual([0, ""]);
  expect(loadApproval(t.f, REF, "A")).toMatchObject({ decision: "approved", acceptedByYes: [{ kind: "gold" }] });
});

// ---------------------------------------------------------------------------------------------------------------------
// A bare approval

describe("an approval that names no review", () => {
  test("goes through when a yes covers nothing", async () => {
    t = await factoryAtGateA();
    expect(list()).toMatchObject({ risks: [], accepts: [], settled: null, kept: [], risksSaid: "none" });
    approve();
    expect(loadApproval(t.f, REF, "A")?.decision).toBe("approved");
  });

  const NOBODY = { type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["account", "field", "employees"], key: "employees", operator: "GreaterThan", value: 999_999_999, entityType: "ACCOUNT" }] };
  const covered: [string, () => void, string][] = [
    ["missing expected results", () => renameSync(goldFile(), `${goldFile()}.aside`), GOLD],
    ["a do-not-contact rule that leaves out nobody", () => edit("prereqs.json", (p) => ({ ...p, audiences: [...p.audiences, { entityType: "companies", name: "[GREENWARE] p-01: Do not contact", description: "d", role: "suppression", expectedCount: "0", query: "count from companies where employees > 999999999", filter: NOBODY }] })), "suppression [GREENWARE] p-01: Do not contact: 0 records (plan expected 0)"],
    ["a risk that Build stops", () => edit("prereqs.json", (p) => ({ ...p, risks: [{ effect: "build_stops", what: "The first lookup may fail", youCan: "Run it once" }] })), "Build may stop: The first lookup may fail. What you can do: Run it once"],
    ["a plan that doesn't say what its risks are", () => edit("prereqs.json", ({ risks: _, ...p }) => p), "This plan doesn't say whether Build may stop"],
  ];
  for (const [what, change, line] of covered) {
    test(`is refused once for ${what}, with the list and the command, and nothing is recorded as accepted`, async () => {
      t = await factoryAtGateA();
      change();
      const said = refusal(() => approve());
      expect(flat(said)).toContain(line);
      expect(said).toContain("nothing was approved");
      expect(loadApproval(t.f, REF, "A")).toBeNull();
      expect(existsSync(file("setup.json"))).toBe(false);
      const hash = /--expect ([0-9a-f]{64})/.exec(commandIn(said))![1]!;
      approve({ expectedArtifactHash: hash });
      expect(loadApproval(t.f, REF, "A")?.decision).toBe("approved");
    });
  }

  test("a reason typed for missing data is the person's own word, so it needs no second yes", async () => {
    t = await factoryAtGateA(false);
    approve({ waiveGold: "The client has no closed-won history yet" });
    const a = loadApproval(t.f, REF, "A")!;
    expect([a.waiveGold, a.acceptedByYes ?? []]).toEqual(["The client has no closed-won history yet", []]);
  });
});

test("test data deleted after the list was shown isn't accepted by the old yes", async () => {
  t = await factoryAtGateA();
  const { hash } = reviewGate(t.f, REF, "A");
  renameSync(goldFile(), `${goldFile()}.aside`);
  const said = refusal(() => approve({ expectedArtifactHash: hash }));
  expect(said).toContain("What a yes covers changed.");
  expect(flat(said)).toContain(GOLD);
  expect(loadApproval(t.f, REF, "A")).toBeNull();
});

test("a hash alone doesn't prove the list was shown: its signed preview has to hold the same items", async () => {
  t = await factoryAtGateA(false);
  const { hash } = reviewGate(t.f, REF, "A");
  const preview = join(playDir(t.f, REF), ".greenware", "gate-preview", "A.json");
  const kept = readFileSync(preview, "utf8");
  expect(JSON.parse(kept).previews[0].covers.accepts).toEqual([{ kind: "gold", what: expect.stringContaining("no gold data") }]);
  // Edited by hand: it no longer counts, and the approval shows the list itself.
  writeFileSync(preview, kept.replace("no gold data", "nothing at all"));
  const said = refusal(() => approve({ expectedArtifactHash: hash }));
  expect(said).toContain("has no record of showing you its list");
  expect(flat(said)).toContain(GOLD);
  approve({ expectedArtifactHash: hash }); // that refusal just showed it
  expect(loadApproval(t.f, REF, "A")?.decision).toBe("approved");
});

// ---------------------------------------------------------------------------------------------------------------------
// The board

const CAP = { id: "who", question: "Who gets the accounts?", recommended: "owners", options: [{ id: "owners", action: "approve", what: "Only the account's owner" }, { id: "none", action: "replan", what: "Nobody yet" }] };
const nextOnBoard = () => detailLines(t.f, now(), "Now", 1_000).map((l) => l.text).filter((x) => x.includes("gw approve"));

test("the command on the board approves only the plan it stood beside", async () => {
  t = await factoryAtGateA();
  const ask = (what: string) => {
    edit("prereqs.json", (p) => ({ ...p, decisions: [{ ...CAP, options: [{ ...CAP.options[0], what }, CAP.options[1]] }] }));
    renderDecisions(playDir(t.f, REF), "workflow");
  };
  ask("Only the account's owner");
  const printed = nextOnBoard();
  expect(printed.length).toBeGreaterThan(0);
  for (const line of printed) expect(line).toMatch(/--expect [0-9a-f]{64}/);
  ask("Every contact at the company");
  const late = gw(...argv(commandIn(printed.at(-1)!)).slice(1), "--no-run");
  expect(late.code).not.toBe(0);
  expect(late.err).toContain("(recommended: Every contact at the company)");
  expect(loadApproval(t.f, REF, "A")).toBeNull();
  const again = gw(...argv(commandIn(nextOnBoard().at(-1)!)).slice(1), "--no-run");
  expect([again.code, again.err]).toEqual([0, ""]);
});

/** The board with its confirm step open, on a screen this size. */
async function confirmStep(width: number, height: number) {
  const s = await testRender(() => <App factory={t.f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width, height });
  const draw = async () => {
    for (let i = 0; i < 3; i++) await s.renderOnce();
    return s.captureCharFrame();
  };
  await draw();
  s.mockInput.pressKey("a");
  return {
    ...s,
    draw,
    async type(text: string) {
      await s.mockInput.typeText(text);
      s.mockInput.pressEnter();
      return draw();
    },
    /** Press PgDn to the end, and return every screen on the way. */
    async read() {
      const screens = [await draw()];
      while (screens.length < 60) {
        s.mockInput.pressKey("\x1b[6~");
        const next = await draw();
        if (next === screens.at(-1)) break;
        screens.push(next);
      }
      return screens;
    },
  };
}
const TODO = "Connect Attio in Clay, so Build can write to it";
/** A plan with a decision, a to-do Build needs and missing test data: more than a small screen holds. */
async function long() {
  t = await factoryAtGateA(false);
  edit("prereqs.json", (p) => ({ ...p, risks: [1, 2, 3, 4].map((i) => ({ effect: "nothing_sent", what: `Team ${i} may have no AE mapped to Slack yet, so its companies are held for a person to assign`, youCan: "Check the list of AEs before you approve" })), external: [{ key: "crm.attio", what: TODO, neededBy: "build", reason: "connection_missing", connection: "attio" }] }));
}
const ITEMS = ["Team 1 may have no AE mapped", "Team 4 may have no AE mapped", TODO, "Gate B asks you for a reason"];
const squeezed = (s: string) => s.replace(/\s/g, "");

for (const [width, height] of [[80, 24], [68, 19], [120, 40]] as const) {
  test(`the board takes approve at ${width}x${height} only once all of the list has been on screen`, async () => {
    await long();
    const s = await confirmStep(width, height);
    try {
      const first = await s.draw();
      const shown: string[] = [];
      expect(first).toContain("approve to confirm");
      const whole = ITEMS.every((x) => squeezed(first).includes(squeezed(x)));
      if (!whole) {
        expect(first).toContain("read to the end to approve");
        shown.push(first);
        expect(squeezed(await s.type("approve"))).toContain("Notapprovedyet");
        expect(loadApproval(t.f, REF, "A")).toBeNull();
        // It said to read on: the first page turned puts the review where it stood.
        s.mockInput.pressKey("\x1b[6~");
        expect(squeezed(await s.draw())).not.toContain("Notapprovedyet");
      }
      // Every item is somewhere on the way down, and none is cut.
      const seen = squeezed([...shown, ...await s.read()].join("\n"));
      for (const item of ITEMS) expect(seen).toContain(squeezed(item));
      await s.type("approve");
      expect(loadApproval(t.f, REF, "A")).toMatchObject({ decision: "approved", acknowledgedTodos: ["crm.attio"], acceptedByYes: [{ kind: "gold" }] });
    } finally {
      s.renderer.destroy();
    }
  });
}

test("after a resize, approve still waits for the end of the list, wherever the reading had got to", async () => {
  await long();
  const s = await confirmStep(80, 24);
  try {
    expect(await s.draw()).toContain("read to the end to approve");
    s.mockInput.pressKey("\x1b[B");
    s.resize(68, 19);
    // Wrapped anew, so it starts over.
    expect(await s.draw()).toMatch(/ 1-\d+ of \d+ · PgDn/);
    await s.type("approve");
    expect(loadApproval(t.f, REF, "A")).toBeNull();
    const seen = squeezed((await s.read()).join("\n"));
    for (const item of ITEMS) expect(seen).toContain(squeezed(item));
    s.resize(60, 18);
    await s.draw();
    await s.type("approve");
    expect(loadApproval(t.f, REF, "A")?.decision).toBe("approved");
  } finally {
    s.renderer.destroy();
  }
});

test("a screen that can't show the list refuses, and says to read it with gw show", async () => {
  await long();
  const s = await confirmStep(60, 6);
  try {
    expect(await s.draw()).toContain("gw show acme/p-01");
    await s.type("approve");
    expect(loadApproval(t.f, REF, "A")).toBeNull();
  } finally {
    s.renderer.destroy();
  }
});

/** The Herdr popup on a screen this size: what it printed before each question, and what it asked. */
async function popup(rows: number, answer: (question: string, printed: string[]) => string | null) {
  const screens: string[][] = [[]];
  const log = console.log;
  console.log = (...a: unknown[]) => void screens.at(-1)!.push(...a.join(" ").split("\n"));
  const asked: string[] = [];
  try {
    await gatesPopup(t.f, { size: () => ({ columns: 80, rows }), asker: { question: async (q) => {
      asked.push(q);
      const said = answer(q, screens.at(-1)!);
      screens.push([]);
      return said;
    }, close() {} } });
  } finally {
    console.log = log;
  }
  return { screens, asked, all: flat(screens.flat().join(" ")) };
}

test("the popup shows the list a screenful at a time, and takes no approval before its end", async () => {
  await long();
  let early = 0;
  const { screens, asked, all } = await popup(24, (q) => (q.includes("enter for more") ? (early++ === 0 ? "approve" : "") : q.startsWith("type approve") ? "approve" : null));
  expect(asked.filter((q) => q.includes("enter for more")).length).toBeGreaterThan(2);
  // Nothing scrolls off before the person asks for the next page.
  for (const s of screens) expect(s.length).toBeLessThan(24);
  expect(all).toContain("Read it to the end first");
  for (const item of ITEMS) expect(all).toContain(item);
  expect(loadApproval(t.f, REF, "A")).toMatchObject({ decision: "approved", acknowledgedTodos: ["crm.attio"] });
});

test("a popup left before the end, or too small to show it, approves nothing", async () => {
  await long();
  expect((await popup(24, (q) => (q.includes("enter for more") ? null : "approve"))).all).toContain("Nothing was decided");
  expect(loadApproval(t.f, REF, "A")).toBeNull();
  const small = await popup(6, () => "approve");
  expect(small.asked[0]).not.toContain("approve");
  expect(small.all).toContain("too small to show what a yes covers");
  expect(small.all).toContain("gw show acme/p-01");
  expect(loadApproval(t.f, REF, "A")).toBeNull();
});

test("the to-dos Gate B records as seen are all on screen before the popup asks for the word", async () => {
  t = await factoryAtGateA();
  const todos = Array.from({ length: 14 }, (_, i) => ({ key: `slack.channel_${i + 1}`, what: `Create the Slack channel number ${i + 1} for the AEs who work that region, and invite each of them`, neededBy: "launch" }));
  edit("prereqs.json", (p) => ({ ...p, external: todos }));
  approveShown(t.f, REF);
  await advance(t.f, REF, { runner: new ScriptedRunner("lookalikes") });
  expect(now()).toMatchObject({ stage: "gate_b", status: "gate" });
  // The review and what the approval asks each have their own words for a page that isn't the last.
  const isPage = (q: string) => /enter for (more|the rest)/.test(q);
  const { screens, asked } = await popup(24, (q) => (isPage(q) ? "" : q.startsWith("type approve") ? "approve" : q.startsWith("Publish without") || q.includes("Type without") ? "without" : q.includes("no standards") ? "no standards" : q.startsWith("Reason") ? "The client will check these rows by hand" : "y"));
  for (const s of screens) expect(s.length).toBeLessThan(24);
  const first = asked.findIndex((q) => q.startsWith("type approve"));
  expect(asked.slice(first).filter(isPage).length).toBeGreaterThan(0);
  const shown = flat(screens.slice(first + 1).flat().join(" "));
  for (const x of todos) expect(shown).toContain(`${x.key}: ${x.what}`);
  expect(loadApproval(t.f, REF, "B")?.decision).toBe("approved");
});

test("a line longer than a whole screen, and a screen made narrower between two pages, lose nothing", async () => {
  const words = Array.from({ length: 300 }, (_, i) => `w${i}`);
  const lines = [{ text: words.slice(0, 200).join(" ") }, { text: words.slice(200).join(" "), indent: 2 }];
  const printed: string[] = [];
  let columns = 60;
  const end = await showToEnd(lines, { size: () => ({ columns, rows: 10 }), print: (row) => void printed.push(row), more: async () => ((columns = 30), true) });
  expect(end).toBe(true);
  for (const w of words) expect(printed.join(" ").split(/\s+/)).toContain(w);
  expect(await showToEnd(lines, { size: () => ({ columns, rows: 10 }), print: () => {}, more: async () => false })).toBe(false);
  expect(await showToEnd(lines, { size: () => ({ columns, rows: 5 }), print: () => {}, more: async () => true })).toBe(false);
});

test("a line is wrapped by the columns it takes, and nothing in it is dropped", () => {
  for (const line of ["  a plain line of words that is longer than the row", "見込み客のリストをクレイに追加する", `x${"y".repeat(50)}z`, "👩‍👩‍👧 family 👩‍👩‍👧 family", ""]) {
    for (const width of [10, 17, 80]) {
      const rows = wrapColumns(line, width);
      expect(squeezed(rows.join(""))).toBe(squeezed(line));
      for (const row of rows) expect([row, Bun.stringWidth(row) <= width]).toEqual([row, true]);
    }
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// A saved audience

const employees = (value: number) => ({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["account", "field", "employees"], key: "employees", operator: "GreaterThan", value, entityType: "ACCOUNT" }] });
describe("a saved audience someone else changes", () => {
  let id = "";
  const clay = (...args: string[]) => {
    const c = loadClient(t.f, "acme");
    const r = exec.call(new ClayTwin(t.f.root, { workspaceName: `${c.name} (twin)`, configHome: clayConfigHome(t.f, c) }), args, t.f.root, "lookalikes")!;
    expect([r.exitCode, r.stderr]).toEqual([0, ""]);
    return JSON.parse(r.stdout) as Raw;
  };
  const saved = () => (clay("audiences", "get", id).filter as Raw).items[0].value;
  const colleague = (value: number) => clay("audiences", "update", id, "--filter", JSON.stringify(employees(value)));
  /** The plan changes "Big accounts" from over 200 employees to over 100. */
  const NAME = "Big \u202eaccounts\u001b[2J";
  async function changes() {
    t = await factoryAtGateA();
    id = clay("audiences", "create", "--entity-type", "companies", "--name", NAME, "--description", "the client's own", "--filter", JSON.stringify(employees(200))).id;
    edit("prereqs.json", (p) => ({ ...p, audiences: [...p.audiences, { id, entityType: "companies", name: NAME, description: "the client's own", query: "count from companies where employees > 100", filter: employees(100) }] }));
    previewAudienceChanges(t.f, now());
    const ask = list().asks.find((a) => a.kind === "audience")!;
    expect(ask.text).toContain("GreaterThan 200");
    return { updateAudiences: [id], expectedArtifactHash: reviewGate(t.f, REF, "A").hash };
  }

  test("after the list was shown is left as it is: the new difference is shown, and its own yes applies the plan's", async () => {
    const yes = await changes();
    colleague(5000);
    const said = refusal(() => approve(yes));
    expect(said).toContain("Someone changed the saved audience");
    expect(said).toContain("GreaterThan 5000");
    expect([saved(), loadApproval(t.f, REF, "A")]).toEqual([5000, null]);
    // A name is Clay's text: nothing in it acts on the terminal.
    expect(said).not.toMatch(/[\u001b\u202e\u200b]/);
    const pasted = gw(...argv(commandIn(said)).slice(1), "--no-run");
    expect([pasted.code, pasted.err]).toEqual([0, ""]);
    expect(saved()).toBe(100);
    // What a gw that finishes this approval later has to give again.
    expect(loadApproval(t.f, REF, "A")).toMatchObject({ updatedAudiences: [id], reviewHash: /--expect ([0-9a-f]{64})/.exec(commandIn(said))![1]! });
  });

  /** Run `then` right after the approval's first read of the saved filter. */
  const afterFirstRead = (then: (n: number) => ReturnType<typeof exec> | void) => {
    let reads = 0;
    ClayTwin.prototype.exec = function (args, ...rest) {
      const own = exec.call(this, args, ...rest);
      return args[0] === "audiences" && args[1] === "get" && args[2] === id ? then(++reads) || own : own;
    };
  };

  test("between the approval's own read and its write is left as it is too", async () => {
    const yes = await changes();
    afterFirstRead((n) => void (n === 1 && colleague(5000)));
    const said = refusal(() => approve(yes));
    expect(said).toContain("Someone changed the saved audience");
    expect(said).toContain("GreaterThan 5000");
    expect([saved(), loadApproval(t.f, REF, "A")]).toEqual([5000, null]);
  });

  test("and one Clay doesn't show right before the write is not replaced", async () => {
    const yes = await changes();
    afterFirstRead((n) => (n > 1 ? { stdout: "", stderr: '{"error":{"code":"internal","message":"try again"}}', exitCode: 1 } : undefined));
    const said = refusal(() => approve(yes));
    expect(said).toContain("Clay didn't show the saved filter");
    expect(said).toContain("nothing was approved");
    expect([saved(), loadApproval(t.f, REF, "A")]).toEqual([200, null]);
  });

  test("a bare approval that names the audience is shown the change first", async () => {
    await changes();
    const said = refusal(() => approve({ updateAudiences: [id] }));
    expect(said).toContain("GreaterThan 200");
    expect(commandIn(said)).toMatch(/--update-audience \S+ --expect [0-9a-f]{64}/);
    expect(saved()).toBe(200);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// What an earlier approval left

describe("what a person allowed before the play went back to Plan by itself", () => {
  const REASON = "The client has no closed-won history yet";
  /** At Gate A again after the play went back by itself, with the reason and the table kept from the first approval. */
  async function keptOver() {
    t = tempFactory();
    createPlay(t.f, "acme", "lookalikes", { id: REF.id });
    // The first plan doesn't say how the workflow is switched on, so Build can't start on it.
    const old = new (class extends ScriptedRunner {
      override async runStage(ctx: StageContext) {
        const r = await super.runStage(ctx);
        if (ctx.stage === "plan") rmSync(join(ctx.dir, "golive.md"), { force: true });
        return r;
      }
    })("lookalikes");
    await advance(t.f, REF, { runner: old });
    acceptAllDefaults(t.f, REF);
    await advance(t.f, REF, { runner: old });
    approveShown(t.f, REF, { waiveGold: REASON });
    await advance(t.f, REF, { runner: new ScriptedRunner("lookalikes") });
    expect(now()).toMatchObject({ stage: "gate_a", status: "gate", replanned: { unseen: true, kept: { waiveGold: REASON } } });
    edit("prereqs.json", (p) => ({ ...p, existingTables: ["source:t_demo123"] }));
    savePlay(t.f, { ...now(), replanned: { ...now().replanned!, kept: { ...now().replanned!.kept, tables: ["source:t_demo123"] } } });
  }

  test("is on the list in every view, and a bare approval never gives it again without a word", async () => {
    await keptOver();
    const line = `Kept from your earlier approval: no gold data (your reason: ${REASON}); the table use source:t_demo123`;
    expect(gateReviewLines(t.f, now(), "A").map((l) => l.text.trim())).toContain(line);
    expect(refusal(() => approve())).toContain(line);
    savePlay(t.f, { ...now(), replanned: { ...now().replanned!, unseen: false } });
    expect(gateReviewLines(t.f, now(), "A").map((l) => l.text.trim())).toContain(line);
    process.env.GW_SCENARIO = "table-handoff"; // the twin has that table there
    approveShown(t.f, REF);
    expect(loadApproval(t.f, REF, "A")).toMatchObject({ waiveGold: REASON, tableConsent: { uses: ["source:t_demo123"] } });
  });

  test("is gone once the person rejects: the next plan asks for it anew", async () => {
    await keptOver();
    decideGate(t.f, REF, { gate: "A", decision: "rejected", comment: "Only watch companies in Germany" });
    await advance(t.f, REF, { runner: new ScriptedRunner("lookalikes") });
    edit("prereqs.json", (p) => ({ ...p, existingTables: ["source:t_demo123"] }));
    expect(now()).toMatchObject({ stage: "gate_a", status: "gate" });
    expect(list().kept).toEqual([]);
    expect(list().asks.map((a) => a.flag?.value)).toContain("source:t_demo123");
    expect(list().accepts.map((x) => x.kind)).toContain("gold");
    expect(refusal(() => approve())).toContain("--allow-table source:t_demo123");
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// A plan's risks

test("a new plan says what its risks are, or that it has none; one that says neither fails Plan", async () => {
  const plan = (change: (p: Raw) => Raw): Runner => {
    const sample = new ScriptedRunner("lookalikes");
    return {
      name: "risks",
      runStage: async (ctx) => {
        const r = await sample.runStage(ctx);
        const at = join(ctx.dir, "prereqs.json");
        if (ctx.stage === "plan") writeFileSync(at, JSON.stringify(change(JSON.parse(readFileSync(at, "utf8")))));
        return r;
      },
    };
  };
  t = tempFactory({ gold: true });
  createPlay(t.f, "acme", "lookalikes", { id: REF.id });
  const silent = plan(({ risks: _, ...p }) => p);
  await advance(t.f, REF, { runner: silent });
  acceptAllDefaults(t.f, REF);
  await advance(t.f, REF, { runner: silent });
  expect(now()).toMatchObject({ stage: "plan", status: "manual" });
  expect(now().attempts.at(-1)!.errors.join("\n")).toContain('prereqs.json: "risks" is missing');
});

test("Gate A says whether the plan names no risk or doesn't say, and a plan that doesn't say can still be approved", async () => {
  t = await factoryAtGateA();
  const line = (says: string) => gateReviewLines(t.f, now(), "A").find((l) => l.text.trim().startsWith(says));
  // It is no warning that a plan names none. That it doesn't say is one.
  expect(line("The plan names no risk that Build stops, or that nothing is sent or found.")).toMatchObject({ tone: undefined });
  edit("prereqs.json", ({ risks: _, ...p }) => p);
  expect(line("The plan names no risk")).toBeUndefined();
  expect(line("This plan doesn't say")).toEqual({ tone: "warn", text: `  This plan doesn't say whether Build may stop, or whether nothing may be sent or found. Read "## Risks" in plan.md before you approve` });
  approveShown(t.f, REF);
  expect(loadApproval(t.f, REF, "A")?.decision).toBe("approved");
});

// ---------------------------------------------------------------------------------------------------------------------
// An answer from Clarify

describe("an answer the person gave in Clarify", () => {
  const WHO = { id: "who-gets-it", question: "Which AE gets each company?", recommended: "owner", clarify: { question: "Q1", answer: "owner" }, options: [{ id: "owner", action: "approve", what: "The deal's owner" }, { id: "territory", action: "replan", what: "By territory" }] };
  const runner = (): Runner => {
    const sample = new ScriptedRunner("lookalikes");
    return {
      name: "settled",
      runStage: async (ctx) => {
        const r = await sample.runStage(ctx);
        const at = join(ctx.dir, "prereqs.json");
        if (ctx.stage === "plan") writeFileSync(at, JSON.stringify({ ...JSON.parse(readFileSync(at, "utf8")), decisions: [WHO] }));
        return r;
      },
    };
  };
  const settled = () => settledInClarify(playDir(t.f, REF), "workflow").map((d) => d.id);
  async function atGate() {
    t = tempFactory({ gold: true });
    createPlay(t.f, "acme", "lookalikes", { id: REF.id });
    await advance(t.f, REF, { runner: runner() });
    answerQuestion(t.f, REF, "Q1", "The deal's owner");
    acceptAllDefaults(t.f, REF);
    await advance(t.f, REF, { runner: runner() });
    expect([now().stage, settled()]).toEqual(["gate_a", ["who-gets-it"]]);
  }

  for (const [how, send] of [
    ["rejected Gate A", () => decideGate(t.f, REF, { gate: "A", decision: "rejected", comment: "Route them by territory instead" })],
    ["reopened Gate A", () => (approveShown(t.f, REF), savePlay(t.f, { ...now(), status: "manual" }), reopenGate(t.f, REF, { gate: "A", comment: "Route them by territory instead" }))],
    ["rejected Gate B back to Plan", async () => {
      approveShown(t.f, REF);
      await advance(t.f, REF, { runner: runner() });
      expect([now().stage, settled()]).toEqual(["gate_b", ["who-gets-it"]]);
      decideGate(t.f, REF, { gate: "B", decision: "rejected", to: "plan", comment: "Route them by territory instead" });
    }],
  ] as const) {
    test(`is asked, not settled, once they ${how} in plain words`, async () => {
      await atGate();
      await send();
      await advance(t.f, REF, { runner: runner() });
      expect(now()).toMatchObject({ stage: "gate_a", status: "gate" });
      expect([settled(), list().settled]).toEqual([[], null]);
      expect(list().asks.map((a) => a.text)).toEqual([`1. Which AE gets each company? (recommended: The deal's owner). Earlier you answered Q1 in Clarify, before you last sent the plan back: "The deal's owner".`]);
      expect(refusal(() => approve())).toContain("Which AE gets each company?");
    });
  }

  test("counts again once they give it again, and an approval or a replan without their words leaves it settled", async () => {
    await atGate();
    decideGate(t.f, REF, { gate: "A", decision: "rejected", to: "research", comment: "Q1: The deal's owner, as I said" });
    await advance(t.f, REF, { runner: runner() });
    expect([now().stage, settled()]).toEqual(["gate_a", ["who-gets-it"]]);
    approveShown(t.f, REF, { comment: "approve" });
    expect(settled()).toEqual(["who-gets-it"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
// The terminal

test("no line about a refused approval carries a to-do's terminal codes", async () => {
  t = await factoryAtGateA();
  const codes = "\x1b[2J\x1b[31mConnect\x07 Attio\x1b]0;owned\x07 in Clay";
  edit("prereqs.json", (p) => ({ ...p, external: [{ key: "crm.attio", what: codes, neededBy: "build", reason: "connection_missing", connection: "attio" }] }));
  const next = nextStep(t.f, now());
  const said = [refusal(() => approve()), next.reason, next.command, JSON.stringify(list().asks.map((a) => a.text)), gateReviewLines(t.f, now(), "A").map((l) => l.text).join("\n")].join("\n");
  expect(said).toContain("Attio");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what must not be there
  expect(said.match(/[\x00-\x09\x0b-\x1f\x7f-\x9f]/g)).toBeNull();
  expect(gw("approve", "acme/p-01", "--gate", "A").err).not.toContain("\x1b");
});

test("at 60 columns the row that says where you are still says to read to the end", async () => {
  await long();
  const s = await confirmStep(60, 20);
  try {
    expect(await s.draw()).toMatch(/ 1-\d+ of \d+ · PgDn · read to the end to approve/);
  } finally {
    s.renderer.destroy();
  }
});
