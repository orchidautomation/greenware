/**
 * What an approval needs besides the word approve (ORCHID-781): the board and the gates popup ask for each on its own,
 * in plain words, and nothing but its word or a reason gives it. And a plan that needs a replan says so before either
 * asks for an approval.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { ClayTwin } from "../src/clay/twin.ts";
import { approvalSteps, takeStep } from "../src/core/approval-steps.ts";
import { decide } from "../src/core/decisions.ts";
import { advance } from "../src/core/engine.ts";
import { clayConfigHome, loadClient } from "../src/core/factory.ts";
import { gateAList } from "../src/core/gate-asks.ts";
import { decideGate, loadApproval } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { App } from "../src/tui/App.tsx";
import { withClientFields } from "./field-facts.ts";
import { decideShown, type TempFactory, tempFactory } from "./helpers.ts";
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
  ["To publish with A2 unverified, type accept, or your own reason", REASON],
  ["Type keep to approve with these still live", "keep"],
  ["Type no standards to publish without them", "no standards"],
  ["Type without to publish without it", "without"],
];

const flat = (s: string) => s.replace(/\s+/g, " ");

/** The gates popup with these replies; what it printed. */
async function popup(replies: string[]): Promise<string> {
  const log = console.log;
  const lines: string[] = [];
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    await gatesPopup(t.f, { asker: { question: async (p) => (lines.push(p), replies.shift() ?? null), close() {} } });
  } finally {
    console.log = log;
  }
  return flat(lines.join("\n"));
}

async function board() {
  setup?.renderer.destroy();
  const s = (setup = await testRender(() => <App factory={t.f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 180, height: 60 }));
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
          if (steps[n]![1] === REASON && no === "approve") continue; // a reason is any words that say something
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

  test("a reason that reads like a wait is asked about again on the board, and stands only on as is", async () => {
    const ref = await gateB();
    const b = await board();
    await b.key("a");
    for (const x of ["approve", "once Sam is back"]) await b.say(x);
    let shown = await b.say("no standards");
    expect(shown).toContain('"once Sam is back" could mean a wait');
    expect(shown).toContain("type as is to keep that reason");
    expect(loadApproval(t.f, ref, "B")).toBeNull();
    // A better reason replaces it.
    shown = await b.say(REASON);
    expect(loadApproval(t.f, ref, "B")?.acceptUnverified).toBe(REASON);
  });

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

  test("as is keeps the reason, word for word", async () => {
    const ref = await gateB();
    const b = await board();
    await b.key("a");
    for (const x of ["approve", "once Sam is back", "no standards", "as is"]) await b.say(x);
    expect(loadApproval(t.f, ref, "B")?.acceptUnverified).toBe("once Sam is back");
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
    expect(takeStep(failed, REASON)).toEqual({ gives: { acceptFailed: REASON } });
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
