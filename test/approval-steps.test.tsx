/**
 * What an approval needs besides the word approve (ORCHID-781): the board and the gates popup ask for each on its own,
 * in plain words, and nothing but its word or a reason gives it. And a plan that needs a replan says so before either
 * asks for an approval.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { testRender } from "@opentui/solid";
import { ClayTwin } from "../src/clay/twin.ts";
import { approvalSteps, takeStep } from "../src/core/approval-steps.ts";
import { decide } from "../src/core/decisions.ts";
import { advance } from "../src/core/engine.ts";
import { clayConfigHome, loadClient, loadFactory } from "../src/core/factory.ts";
import { gateAList } from "../src/core/gate-asks.ts";
import { loadApproval } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gatesPopup, rl } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { App } from "../src/tui/App.tsx";
import { withClientFields } from "./field-facts.ts";
import { decideConfirmed as decideGate, decideShown, type TempFactory, tempFactory } from "./helpers.ts";
import { twinWithout } from "./twin-connections.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
let setup: Awaited<ReturnType<typeof testRender>> | undefined;
let reconnect = () => {};
afterEach(() => {
  setup?.renderer.destroy();
  setup = undefined;
  reconnect();
  reconnect = () => {};
  t?.cleanup();
});

const scripted = new ScriptedRunner("lookalikes");
const REASON = "Twin demo has no holdouts";

async function gateA(id = "p-01"): Promise<PlayRef> {
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id });
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  return ref;
}
const editPrereqs = (ref: PlayRef, edit: (p: Record<string, any>) => object) => {
  const path = join(playDir(t.f, ref), "prereqs.json");
  writeFileSync(path, JSON.stringify(edit(JSON.parse(readFileSync(path, "utf8")))));
};

const employees = (operator: string, value: number) => ({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["account", "field", "employees"], key: "employees", operator, value, entityType: "ACCOUNT" }] });

/** A Gate A that needs all of it: no gold data, a to-do Build needs, a field the client already has, too many fields, and a saved audience to change. */
async function gateAWithEverything(): Promise<PlayRef> {
  t = tempFactory();
  reconnect = twinWithout("hubspot");
  await withClientFields(t.f);
  decide(t.f, "acme", { key: "fields.tier", value: "Account Tier", by: "sam" });
  const c = loadClient(t.f, "acme");
  const made = new ClayTwin(t.f.root, { workspaceName: `${c.name} (twin)`, configHome: clayConfigHome(t.f, c) }).exec(["audiences", "create", "--entity-type", "companies", "--name", "Closed won", "--description", "the client's own", "--filter", JSON.stringify(employees("GreaterThan", 200))], t.f.root, "lookalikes")!;
  const audience = JSON.parse(made.stdout).id as string;
  const ref = await gateA();
  editPrereqs(ref, (p) => ({
    ...p,
    fields: [...p.fields, { entityType: "companies", dataType: "text", purpose: "Score shown to AEs", name: "[GREENWARE] Account Tier" }, ...Array.from({ length: 6 }, (_, i) => ({ entityType: "companies", name: `[GREENWARE] Key ${i + 1}`, dataType: "text", purpose: "Reviewed routing key" }))],
    fieldMapRequest: [{ field: "[GREENWARE] Account Tier", concept: "tier", reason: "AEs must not overwrite the CRM tier" }],
    fieldBudgetRequest: "Six visible routing keys",
    external: [...(p.external ?? []), { key: "crm.hubspot", what: "Connect HubSpot in Clay", neededBy: "build", reason: "connection_missing", connection: "hubspot" }],
    audiences: [...p.audiences, { id: audience, entityType: "companies", name: "Closed won", description: "the client's own", query: "count from companies where employees >= 100", filter: employees("GreaterThanOrEqual", 100) }],
  }));
  return ref;
}
/** A Gate B next to a live workflow, with an unverified holdout, no standards and a to-do nobody did. */
async function gateBWithEverything(): Promise<PlayRef> {
  t = tempFactory();
  reconnect = twinWithout("slack");
  const v1 = await gateA("v1");
  decideGate(t.f, v1, { gate: "A", decision: "approved", waiveGold: REASON });
  await advance(t.f, v1, { runner: scripted });
  decideShown(t.f, v1, { gate: "B", decision: "approved", acceptUnverified: REASON, ackNoStandards: true });
  await advance(t.f, v1, { runner: scripted });
  const ref = await gateA("p-01");
  editPrereqs(ref, (p) => ({ ...p, external: [{ key: "slack.connect", what: "Connect Slack in Clay", neededBy: "launch" }] }));
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: REASON });
  await advance(t.f, ref, { runner: scripted, maxSteps: 30 });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
  return ref;
}
/** A Gate B with a reason and an acknowledgement to give. */
async function gateB(): Promise<PlayRef> {
  t = tempFactory();
  const ref = await gateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: REASON });
  await advance(t.f, ref, { runner: scripted, maxSteps: 30 });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
  return ref;
}
const GATE_B: [says: string, type: string][] = [
  ["To publish with A2 unverified, type accept, or a reason of your own", REASON],
  ["Type yes to approve everything shown, with that reason on record", "yes"],
  ["Type keep to approve with these still live", "keep"],
  ["Type no standards to publish without them", "no standards"],
  ["Type without to publish without it", "without"],
];

const flat = (s: string) => s.replace(/\s+/g, " ");

/** The gates popup with these replies; what it printed. */
async function popup(replies: string[]): Promise<string> {
  return flat((await popupLines(replies)).join("\n"));
}
async function popupLines(replies: string[]): Promise<string[]> {
  const log = console.log;
  const lines: string[] = [];
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    await gatesPopup(t.f, { asker: { question: async (p) => (lines.push(p), replies.shift() ?? null), close() {} } });
  } finally {
    console.log = log;
  }
  return lines;
}

async function board(size = { width: 180, height: 110 }) {
  setup?.renderer.destroy();
  const s = (setup = await testRender(() => <App factory={t.f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, size));
  const frame = async () => {
    for (let i = 0; i < 3; i++) await s.renderOnce();
    return flat(s.captureCharFrame());
  };
  await frame();
  return {
    frame,
    key: async (k: string) => (s.mockInput.pressKey(k), await Bun.sleep(5), frame()),
    say: async (text: string) => {
      if (text) await s.mockInput.typeText(text);
      s.mockInput.pressEnter();
      await Bun.sleep(5);
      return frame();
    },
  };
}

describe("each thing an approval needs is asked for on its own, and only its word or a reason gives it (ORCHID-781)", () => {
  /**
   * Gate A asks nothing on its own: its review lists everything and approve answers all of it (ORCHID-739). Here someone
   * changed a saved audience after that list was made, so only the approval's own read of Clay finds it: nothing is
   * approved until they have read the list with the change in it.
   */
  const recordedAtA = (ref: PlayRef) => {
    const a = loadApproval(t.f, ref, "A")!;
    expect(a).toMatchObject({ acknowledgedTodos: ["crm.hubspot"], fieldMapWaiver: { fields: [{ field: "[GREENWARE] Account Tier" }] } });
    // Shown and accepted by the yes, never recorded as a reason they typed.
    expect(a.acceptedByYes?.map((x) => x.kind)).toEqual(["gold", "field_budget"]);
    expect(a.waiveGold).toBeUndefined();
    expect(a.fieldBudgetWaiver?.token).toBeString();
  };

  test("the board, Gate A", async () => {
    const ref = await gateAWithEverything();
    const b = await board();
    for (let i = 0; i < 3 && !(await b.frame()).includes("▸ acme/p-01"); i++) await b.key("j");
    await b.key("a");
    for (const no of ["", "yes"]) {
      await b.say(no);
      expect(loadApproval(t.f, ref, "A")).toBeNull();
    }
    await b.key("a");
    expect(await b.say("approve")).toContain("Gate A won't change a saved audience without your consent");
    expect(loadApproval(t.f, ref, "A")).toBeNull();
    expect(await b.key("a")).toContain('approving changes a saved audience: audience "Closed won"');
    expect(await b.say("approve")).toContain("Approved Gate A for acme/p-01");
    recordedAtA(ref);
  });

  test("the popup, Gate A", async () => {
    const ref = await gateAWithEverything();
    for (const no of ["", "yes"]) {
      await popup([no]);
      expect(loadApproval(t.f, ref, "A")).toBeNull();
    }
    expect(await popup(["approve"])).toContain("Gate A won't change a saved audience without your consent");
    expect(loadApproval(t.f, ref, "A")).toBeNull();
    expect(await popup(["approve"])).toContain('approving changes a saved audience: audience "Closed won"');
    recordedAtA(ref);
  });

  for (const [gate, make, steps] of [["B", gateBWithEverything, GATE_B]] as const) {
    const recorded = (ref: PlayRef) => {
      const a = loadApproval(t.f, ref, gate)!;
      expect(a).toMatchObject({ acceptUnverified: REASON, acknowledgedNoStandards: true, acknowledgedTodos: ["slack.connect"] });
      expect(a.acknowledgedLive).toHaveLength(1);
    };

    test(`the board, Gate ${gate}`, async () => {
      const ref = await make();
      const b = await board();
      // The board lists every play: move to this one.
      for (let i = 0; i < 3 && !(await b.frame()).includes("▸ acme/p-01"); i++) await b.key("j");
      // Enter alone, a yes, and the step's word in the wrong place give nothing.
      for (const no of ["", "yes", "approve"]) {
        for (let n = 0; n < steps.length; n++) {
          if ((steps[n]![1] === REASON && no === "approve") || steps[n]![1] === no) continue; // a reason is any words that say something
          expect(await b.key("a")).toContain("Type approve to confirm");
          let shown = await b.say("approve");
          for (const [, type] of steps.slice(0, n)) shown = await b.say(type);
          expect(shown).toContain(steps[n]![0]);
          shown = await b.say(no);
          expect(loadApproval(t.f, ref, gate)).toBeNull();
          expect(shown).toContain(no ? steps[n]![0] : `Nothing was approved: acme/p-01 stays at Gate ${gate}`);
          if (no) {
            setup!.mockInput.pressEscape();
            await Bun.sleep(60);
            expect(await b.frame()).toContain("Nothing was approved");
          }
        }
      }
      await b.key("a");
      let shown = await b.say("approve");
      for (const [says, type] of steps) {
        expect(loadApproval(t.f, ref, gate)).toBeNull();
        expect(shown).toContain(says);
        shown = await b.say(type);
      }
      recorded(ref);
    });

    test(`the popup, Gate ${gate}`, async () => {
      const ref = await make();
      for (const no of ["", "yes"]) {
        for (let n = 0; n < steps.length; n++) {
          if (steps[n]![1] === no) continue;
          const out = await popup(["approve", ...steps.slice(0, n).map((x) => x[1]), no]);
          expect(out).toContain(steps[n]![0]);
          expect(out).toContain(`Nothing was decided: acme/p-01 stays at Gate ${gate}`);
          expect(loadApproval(t.f, ref, gate)).toBeNull();
        }
      }
      await popup(["approve", ...steps.map((x) => x[1])]);
      recorded(ref);
    });
  }

  test("typing accept records exactly the checks the step names, on the board", async () => {
    const ready = "Accepted without confirmation on real records: A2";
    const onBoard = await gateB();
    const b = await board();
    await b.key("a");
    const asked = await b.say("approve");
    expect(asked).toContain(`Typing accept records: "${ready}"`);
    for (const x of ["Accept.", "no standards"]) await b.say(x);
    expect(loadApproval(t.f, onBoard, "B")).toMatchObject({ acceptUnverified: ready, acknowledgedNoStandards: true });
    expect(loadApproval(t.f, onBoard, "B")).not.toHaveProperty("asIs", true);
  });

  test("and in the popup", async () => {
    const ref = await gateB();
    const out = await popup(["approve", "accept", "no standards"]);
    expect(out).toContain('Typing accept records: "Accepted without confirmation on real records: A2"');
    expect(loadApproval(t.f, ref, "B")).toMatchObject({ acceptUnverified: "Accepted without confirmation on real records: A2" });
  });

  test("tables are on the list approve answers at Gate A, and a failed check is asked for at Gate B", async () => {
    t = tempFactory({ gold: true });
    const ref = await gateA();
    const path = join(playDir(t.f, ref), "verification.json");
    editPrereqs(ref, (p) => ({ ...p, existingTables: ["source:t_demo123"] }));
    expect(approvalSteps(t.f, loadPlay(t.f, ref), "A")).toEqual([]);
    expect(gateAList(t.f, loadPlay(t.f, ref)).asks).toContainEqual(expect.objectContaining({ kind: "table", flag: { name: "--allow-table", value: "source:t_demo123" } }));

    editPrereqs(ref, ({ existingTables: _, ...p }) => p);
    decideGate(t.f, ref, { gate: "A", decision: "approved" });
    await advance(t.f, ref, { runner: scripted, maxSteps: 30 });
    const report = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...report, verdicts: report.verdicts.map((v: { id: string }) => (v.id === "A1" ? { ...v, status: "failed" } : v)) }));
    const failed = approvalSteps(t.f, loadPlay(t.f, ref), "B").find((x) => x.key === "failed")!;
    expect(failed).toMatchObject({ word: null });
    for (const no of ["yes", "ok", ""]) expect(takeStep(failed, no)).toHaveProperty("problem");
    // Their own words only ask for a yes to exactly them.
    const asked = takeStep(failed, REASON);
    if (!("confirm" in asked)) throw new Error("the reason was taken at once");
    for (const no of [REASON, "as is", "ok", ""]) expect(takeStep(asked.confirm, no)).toHaveProperty("problem");
    expect(takeStep(asked.confirm, "yes")).toEqual({ gives: { acceptFailed: REASON, confirmed: [REASON] } });
  });
});

describe("a plan that needs a replan says so before anyone types approve (ORCHID-781)", () => {
  async function stale(): Promise<PlayRef> {
    t = tempFactory({ gold: true });
    const ref = await gateA();
    const plan = join(playDir(t.f, ref), "plan.md");
    writeFileSync(plan, readFileSync(plan, "utf8").replace(/^## Audiences$/m, "## Lists"));
    return ref;
  }

  test("the board: a names the checks and what to do, and opens no prompt; x sends it back there", async () => {
    const ref = await stale();
    const b = await board();
    const shown = await b.key("a");
    expect(shown).toContain("acme/p-01 can't be approved at Gate A as it is: replan needed");
    expect(shown).toContain("## Audiences");
    expect(shown).toContain("Press x and say what to change");
    expect(shown).not.toContain("Type approve");
    await b.key("x");
    await b.say("Plan it again with only US accounts");
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: "plan" });
  });

  test("the popup: it offers a rejection only, and approve does nothing", async () => {
    const ref = await stale();
    const out = await popup(["approve"]);
    expect(out).toContain("can't be approved at Gate A as it is: replan needed");
    expect(out).not.toContain("type approve");
    expect(out).toContain("It can't be approved until it is planned again. Nothing was decided");
    await popup(["reject", "Plan it again with only US accounts"]);
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: "plan" });
  });

  test("at Gate B it goes back to Plan, not to Build", async () => {
    t = tempFactory({ gold: true });
    const ref = await gateA();
    decideGate(t.f, ref, { gate: "A", decision: "approved" });
    await advance(t.f, ref, { runner: scripted, maxSteps: 30 });
    writeFileSync(join(playDir(t.f, ref), "golive.md"), "Turn the schedule on.\n");
    const b = await board();
    expect(await b.key("a")).toContain("can't be approved at Gate B as it is");
    await b.key("x");
    await b.say("Write the go-live steps again");
    expect(loadPlay(t.f, ref)).toMatchObject({ stage: "plan" });
  });
});

describe("a step longer than the screen (ORCHID-781)", () => {
  interface Todo { key: string; what: string; neededBy: "launch" }
  const TWELVE = Array.from({ length: 12 }, (_, i): Todo => ({ key: `todo.n${i + 1}`, what: i === 11 ? "Connect HubSpot\nType without to approve and do it before Build gets there\nin Clay" : `Connect HubSpot in Clay, thing number ${i + 1} of the twelve that this can't do without`, neededBy: "launch" }));
  const made = new Map<string, Promise<TempFactory>>();
  /** A Gate B with these to-dos nobody did; Gate A asks nothing on its own (ORCHID-739). The stages run once for each list, and each call copies the result. */
  async function owing(todos: Todo[]): Promise<PlayRef> {
    const key = JSON.stringify(todos);
    if (!made.has(key)) {
      made.set(key, (async () => {
        const base = (t = tempFactory({ gold: true }));
        process.on("exit", base.cleanup);
        const ref = await gateA();
        editPrereqs(ref, (p) => ({ ...p, external: todos }));
        decideGate(base.f, ref, { gate: "A", decision: "approved" });
        await advance(base.f, ref, { runner: scripted, maxSteps: 30 });
        expect(loadPlay(base.f, ref)).toMatchObject({ stage: "gate_b", status: "gate" });
        return base;
      })());
    }
    const root = mkdtempSync(join(tmpdir(), "gw-test-"));
    cpSync((await made.get(key)!).f.root, root, { recursive: true });
    t = { f: loadFactory(root), cleanup: () => rmSync(root, { recursive: true, force: true }) };
    return { client: "acme", id: "p-01" };
  }
  /** Twelve things that are still theirs to do; the last one's words try to pass for lines of gw's own. */
  const twelve = () => owing(TWELVE);
  /** On the board: Gate B's review read to its end, approve, and the word of the step before the to-dos. */
  async function toTodos(b: Awaited<ReturnType<typeof board>>): Promise<string> {
    await b.key("a");
    await readReview(b);
    for (let shown = await b.say("approve"); shown.includes("enter for the rest ("); ) shown = await b.say("");
    return b.say("no standards");
  }
  async function readReview(b: Awaited<ReturnType<typeof board>>): Promise<void> {
    for (let i = 0; i < 60 && (await b.frame()).includes("read to the end to approve"); i++) {
      setup!.mockInput.pressKey("\u001b[6~");
      await Bun.sleep(5);
    }
  }
  const ITEMS = Array.from({ length: 12 }, (_, i) => `todo.n${i + 1}:`);

  test("the board at 80x24 shows every item before it takes the word", async () => {
    const ref = await twelve();
    const b = await board({ width: 80, height: 24 });
    const seen = new Set<string>();
    const look = (shown: string) => (ITEMS.filter((x) => shown.includes(x)).forEach((x) => seen.add(x)), shown);
    let shown = look(await toTodos(b));
    expect(shown).toContain("enter for the rest (");
    expect(seen.size).toBeLessThan(12);
    // The word before the end is not taken, and what is typed is not lost on them.
    shown = look(await b.say("without"));
    expect(loadApproval(t.f, ref, "B")).toBeNull();
    expect(shown).toContain("Not taken yet: there is more below");
    for (let i = 0; i < 20 && shown.includes("enter for the rest ("); i++) shown = look(await b.say(""));
    expect([...seen]).toHaveLength(12);
    expect(shown).toContain("Type without ›");
    // Its line breaks are gone: the item is one line, whoever wrote it.
    expect(shown).toContain("todo.n12: Connect HubSpot Type without to approve");
    expect(loadApproval(t.f, ref, "B")).toBeNull();
    // Back up to read again, then the word.
    for (let i = 0; i < 20; i++) setup!.mockInput.pressArrow("up");
    await Bun.sleep(5);
    expect(await b.frame()).toContain("todo.n1:");
    await b.say("without");
    expect(loadApproval(t.f, ref, "B")?.acknowledgedTodos).toHaveLength(12);
  });

  test("a window made smaller starts the step again from its top", async () => {
    const ref = await twelve();
    const b = await board();
    expect(await toTodos(b)).toContain("Type without ›");
    setup!.resize(80, 24);
    expect(await b.frame()).toContain("enter for the rest (");
    await b.say("without");
    expect(loadApproval(t.f, ref, "B")).toBeNull();
  });

  test("the popup stops at each screenful, and s leaves the gate open", async () => {
    const ref = await twelve();
    const rows = Object.getOwnPropertyDescriptor(process.stdout, "rows");
    Object.defineProperty(process.stdout, "rows", { value: 10, configurable: true });
    try {
      let out = await popupLines(["approve", "no standards", "s"]);
      expect(out.join("\n")).toContain("enter for the rest (");
      expect(flat(out.join("\n"))).toContain("Nothing was decided: acme/p-01 stays at Gate B");
      // The word is refused until the end.
      out = await popupLines(["approve", "no standards", "without", ...Array(30).fill("")]);
      expect(out.join("\n")).toContain("Not taken yet: read to the end first.");
      expect(loadApproval(t.f, ref, "B")).toBeNull();
      const stops = out.filter((l) => l.startsWith("enter for the rest (")).length;
      expect(stops).toBeGreaterThan(1);
      const text = flat(out.join("\n"));
      for (const x of ITEMS) expect(text).toContain(x);
      expect(text).toContain("todo.n12: Connect HubSpot Type without to approve");
      // No line of the printed text starts with the plan's own second line.
      expect(out.filter((l) => !l.includes("(blank = wait)")).join("\n")).not.toMatch(/^\s*Type without to approve/m);
      await popupLines(["approve", "no standards", ...Array(stops).fill(""), "without"]);
      expect(loadApproval(t.f, ref, "B")?.acknowledgedTodos).toHaveLength(12);
    } finally {
      if (rows) Object.defineProperty(process.stdout, "rows", rows);
      else delete (process.stdout as { rows?: number }).rows;
    }
  });

  /** Eight warnings in wide characters; each ends in a mark of its own, which only a row drawn whole shows. */
  const WIDE = ["警告：この計画は顧客の全レコードを上書きします。元に戻せません", "경고: 이 계획은 모든 기록을 덮어씁니다. 되돌릴 수 없습니다", "👨‍👩‍👧‍👦 👍🏽 🇯🇵 e\u0301 警告：削除されたデータは復元できません"];
  async function wide(): Promise<{ ref: PlayRef; whats: string[] }> {
    const whats = Array.from({ length: 8 }, (_, i) => `${WIDE[i % 3]!.repeat(4)}終${i + 1}了`);
    const ref = await owing(whats.map((what, i) => ({ key: `todo.n${i + 1}`, what, neededBy: "launch" })));
    return { ref, whats };
  }
  const bare = (x: string) => x.replace(/[\s\u200d\ufe0f]/g, "");

  test("the board at 80x24 draws every character of wide text before it takes the word", async () => {
    const { ref, whats } = await wide();
    const b = await board({ width: 80, height: 24 });
    let all = "";
    let shown = await toTodos(b);
    /** The step's rows: from under the board's box to the prompt. */
    const rows = () => {
      const lines = setup!.captureCharFrame().split("\n");
      const end = lines.findIndex((l) => /enter for the rest|Type without ›/.test(l));
      return bare(lines.slice(lines.map((l) => l.includes("╯")).lastIndexOf(true) + 1, end).join(""));
    };
    for (let i = 0; i < 30 && shown.includes("enter for the rest ("); i++) {
      all += rows();
      shown = await b.say("");
    }
    all += rows();
    for (const w of whats) expect(all).toContain(bare(w));
    await b.say("without");
    expect(loadApproval(t.f, ref, "B")?.acknowledgedTodos).toHaveLength(8);
  });

  test("the popup's pages of wide text fit the screen, prompt included, with nothing left out", async () => {
    const { whats } = await wide();
    const was = (["rows", "columns"] as const).map((k) => [k, Object.getOwnPropertyDescriptor(process.stdout, k)] as const);
    Object.defineProperty(process.stdout, "rows", { value: 24, configurable: true });
    Object.defineProperty(process.stdout, "columns", { value: 80, configurable: true });
    try {
      const out = await popupLines(["approve", "no standards", ...Array(30).fill("")]);
      const from = out.findIndex((l) => l.includes("Still needs you: todo.n1"));
      let page = 0;
      let all = "";
      for (const l of out.slice(from)) {
        expect(l.includes(" › ") || Bun.stringWidth(l) <= 80).toBe(true);
        page += Math.ceil((Bun.stringWidth(l) + (l.includes(" › ") ? 1 : 0)) / 80) || 1; // the cursor stands behind a prompt
        if (!l.includes(" › ")) all += bare(l);
        if (l.startsWith("enter for the rest (") || l.includes("(blank = wait)")) {
          expect(page).toBeLessThanOrEqual(24);
          page = 0;
        }
        if (l.includes("(blank = wait)")) break;
      }
      for (const w of whats) expect(all).toContain(bare(w));
    } finally {
      for (const [k, d] of was) if (d) Object.defineProperty(process.stdout, k, d);
      else delete (process.stdout as unknown as Record<string, unknown>)[k];
    }
  });

  test("a word typed ahead of the drawing gives nothing, and enters pressed ahead skip no page", async () => {
    const ref = await owing(TWELVE.slice(0, 1));
    const b = await board({ width: 80, height: 24 });
    await b.key("a");
    await readReview(b);
    // One burst, before anything can be drawn.
    const burst = async (on: typeof b, ...words: string[]) => {
      for (const w of words) {
        for (const c of w) setup!.mockInput.pressKey(c);
        setup!.mockInput.pressEnter();
      }
      await Bun.sleep(5);
      return on.frame();
    };
    let shown = await burst(b, "approve", "no standards");
    expect(loadApproval(t.f, ref, "B")).toBeNull();
    expect(shown).toContain("Not taken yet: you typed it before this was on screen");
    await b.say("no standards");
    await b.say("without");
    expect(loadApproval(t.f, ref, "B")?.acknowledgedTodos).toEqual(["todo.n1"]);

    t.cleanup();
    const long = await twelve();
    const c = await board({ width: 80, height: 16 });
    const first = await toTodos(c);
    expect(first).toContain("todo.n1:");
    shown = await burst(c, "", "", "", "", "", "without");
    expect(loadApproval(t.f, long, "B")).toBeNull();
    // Only the first of them turned a page: the next one hadn't been drawn yet.
    expect(shown).toContain("enter for the rest (");
    expect(shown).not.toContain("todo.n12:");
  });

  test("a window too small to draw a step takes nothing for it, and says so", async () => {
    const ref = await twelve();
    const b = await board({ width: 80, height: 24 });
    await toTodos(b);
    // Just enough room: the text alone, with nothing showing through it.
    setup!.resize(80, 7);
    expect(await b.frame()).toContain("Still needs you: todo.n1: Connect HubSpot in Clay, thing number 1");
    setup!.resize(80, 5);
    expect(await b.frame()).toContain("This window is too small to show it");
    for (let i = 0; i < 30; i++) await b.say("");
    await b.say("without");
    expect(loadApproval(t.f, ref, "B")).toBeNull();
    // Larger again, it goes on.
    setup!.resize(80, 60);
    expect(await b.frame()).toContain("Type without ›");
    await b.say("without");
    expect(loadApproval(t.f, ref, "B")?.acknowledgedTodos).toHaveLength(12);
  });

  /** A program that opens the gates popup itself, as Herdr runs it. */
  function popupProgram(): string {
    const script = join(t.f.root, "popup.ts");
    const src = (x: string) => JSON.stringify(join(import.meta.dir, x));
    writeFileSync(script, `import { loadFactory } from ${src("../src/core/factory.ts")};
import { gatesPopup } from ${src("../src/herdr/interactive.ts")};
await gatesPopup(loadFactory(${JSON.stringify(t.f.root)}));
process.exit(0);
`);
    return script;
  }
  const popupEnv = () => ({ ...process.env, TERM: "xterm-256color", GW_CLAY: "twin", NO_COLOR: "1" });
  /** … in a terminal of its own. */
  async function inTerminal(cols: number, rows: number) {
    const script = popupProgram();
    let screen = "";
    const proc = Bun.spawn([process.execPath, script], { env: popupEnv(), terminal: { cols, rows, data: (_, d) => void (screen += Buffer.from(d).toString("utf8")) } });
    ended.push(() => (proc.kill("SIGKILL"), proc.terminal!.close()));
    let from = 0;
    /** What came on the screen up to and with the first of `texts`, since the last thing waited for. */
    const says = async (...texts: string[]): Promise<string> => {
      for (let i = 0; i < 500; i++) {
        const [end] = texts.map((x) => screen.indexOf(x, from) + (screen.includes(x, from) ? x.length : 0)).filter((at) => at >= 0).sort((a, b) => a - b);
        if (end !== undefined) {
          const out = screen.slice(from, end);
          from = end;
          return out.replaceAll("\r", "").replace(/\u001b\[[0-9;?]*[a-zA-Z]/g, "");
        }
        await Bun.sleep(20);
      }
      throw new Error(`the popup never said ${texts.join(" or ")}:\n${screen.slice(from)}`);
    };
    /** The review above the first prompt, a screenful at a time to its end. */
    const read = async () => {
      while (!(await says("type approve", "enter for more")).endsWith("type approve")) proc.terminal!.write("\r");
    };
    /** … then approve and the word of the step before the to-dos. */
    const toTodos = async () => {
      await read();
      for (const word of ["approve\r", "no standards\r"]) {
        proc.terminal!.write(word);
        if (word.startsWith("approve")) while (!(await says(WORD, MORE)).endsWith(WORD)) proc.terminal!.write("\r");
      }
    };
    return { says, read, toTodos, type: (x: string) => proc.terminal!.write(x), resize: (c: number, r: number) => proc.terminal!.resize(c, r) };
  }
  const ended: (() => void)[] = [];
  afterEach(() => ended.splice(0).forEach((x) => x()));
  const MORE = "s to stop › ";
  const WORD = "(blank = wait) › ";

  test.if(process.platform !== "win32")("in a real terminal, words typed in one burst give nothing for a step nobody has seen", async () => {
    const ref = await twelve();
    // All of it at the first prompt, and all the rest at the first step: one burst is one answer (src/cli/tty.ts), and no step's word.
    for (const start of ["read", "step"]) {
      const p = await inTerminal(100, 60);
      await p.read();
      if (start === "step") {
        p.type("approve\r");
        await p.says(WORD);
      }
      p.type(`${start === "read" ? "approve\r" : ""}no standards\rwithout\rwithout\r`);
      if (start === "step") await p.says("Nothing was decided");
      await Bun.sleep(400);
      expect(loadApproval(t.f, ref, "B")).toBeNull();
    }
    const p = await inTerminal(100, 24);
    await p.toTodos();
    expect(await p.says(MORE)).toContain("todo.n1:");
    // Enter and the word in one burst: the next page is drawn, and the word went nowhere.
    for (let last = false; !last; ) {
      p.type("\rwithout\r");
      last = (await p.says(WORD, MORE)).endsWith(WORD);
    }
    await Bun.sleep(400);
    expect(loadApproval(t.f, ref, "B")).toBeNull();
    p.type("without\r");
    await p.says("Approved Gate B");
    expect(loadApproval(t.f, ref, "B")?.acknowledgedTodos).toHaveLength(12);
  });

  test("a word typed ahead without its Enter, or sent down a pipe with approve, gives nothing either", async () => {
    const ref = await twelve();
    const piped = Bun.spawn([process.execPath, popupProgram()], { env: popupEnv(), stdin: new Blob(["approve\nno standards\n"]), stdout: "pipe" });
    expect(await new Response(piped.stdout).text()).toContain("Type no standards");
    expect(loadApproval(t.f, ref, "B")).toBeNull();
    if (process.platform === "win32") return;
    const p = await inTerminal(100, 60);
    await p.toTodos();
    await p.says(WORD);
    p.type("with");
    await Bun.sleep(200);
    p.type("\r");
    await p.says("Nothing was decided");
    expect(loadApproval(t.f, ref, "B")).toBeNull();
  });

  test.if(process.platform !== "win32")("in a real terminal, a window made smaller is measured again, and its word counts only after all of it was shown at that size", async () => {
    const ref = await twelve();
    const p = await inTerminal(100, 60);
    await p.toTodos();
    expect(await p.says(WORD)).toContain("todo.n12:");
    p.resize(100, 10);
    await Bun.sleep(100);
    p.type("without\r");
    await p.says("Not taken yet: the window changed size, so here it is again from the top.");
    let shown = "";
    let pages = 0;
    for (let page = ""; !page.endsWith(WORD); pages++) {
      if (page) p.type("\r");
      page = (await p.says(WORD, MORE)).trimStart();
      expect(page.split("\n").length).toBeLessThanOrEqual(10);
      shown += page;
    }
    expect(pages).toBeGreaterThan(2);
    for (const x of ITEMS) expect(shown).toContain(x);
    expect(loadApproval(t.f, ref, "B")).toBeNull();
    // Too small for a line of it: nothing can be taken, and it says so.
    p.resize(100, 2);
    await Bun.sleep(100);
    p.type("without\r");
    await p.says("too small to show what the approval needs: make it larger.");
    expect(loadApproval(t.f, ref, "B")).toBeNull();
  });

  test("answers from a pipe: lines that came in early count, but not for a question that wants a fresh one", async () => {
    const input = new PassThrough();
    const r = rl(input, new PassThrough());
    input.write("one\ntwo\nthree\n");
    expect(await r.question("a › ")).toBe("one");
    expect(await r.question("b › ")).toBe("two");
    const fresh = r.question("c › ", { fresh: true });
    setTimeout(() => input.write("four\n"), 300);
    expect(await fresh).toBe("four");
    input.end();
    expect(await r.question("d › ")).toBeNull();
    r.close();
  });
});
