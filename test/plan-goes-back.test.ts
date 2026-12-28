/**
 * A plan no Build can finish on goes back to Plan by itself (ORCHID-739), as every plan an older gw wrote without
 * golive.md does: once, with what the person said kept, and to Gate A for their approval like any other. When that
 * didn't help, the play stops, and every view names the same one command.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { gateAList } from "../src/core/gate-asks.ts";
import { keptTables, keptWaiver, loadApproval, reopenGate } from "../src/core/gates.ts";
import { playItems } from "../src/core/inbox.ts";
import { newPlanCommand } from "../src/core/made-guard.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { StageContext } from "../src/runner/types.ts";
import { detailLines } from "../src/tui/model.ts";
import { decideConfirmed as decideGate, approveShown, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
const play = { client: "acme", id: "old-plan" };
const REASON = "The client has no closed-won history yet";
let t: TempFactory;
afterEach(() => t?.cleanup());

/** Plans as an older gw did: nothing says how the workflow is switched on. */
class OldPlanner extends ScriptedRunner {
  override async runStage(ctx: StageContext) {
    const result = await super.runStage(ctx);
    if (ctx.stage === "plan") rmSync(join(ctx.dir, "golive.md"), { force: true });
    return result;
  }
}
/** The sample play, approved at Gate A on a plan like that. */
async function approved() {
  t = tempFactory();
  const old = new OldPlanner("lookalikes");
  createPlay(t.f, "acme", "lookalikes", { id: play.id });
  await advance(t.f, play, { runner: old });
  acceptAllDefaults(t.f, play);
  await advance(t.f, play, { runner: old });
  decideGate(t.f, play, { gate: "A", decision: "approved", waiveGold: REASON });
  return old;
}
const now = () => loadPlay(t.f, play);
const builds = () => now().attempts.filter((a) => a.stage === "build");
const gateA = () => gateReviewLines(t.f, now(), "A").map((l) => l.text.trim());

describe("a plan that doesn't say how its writes are switched on", () => {
  test("goes back to Plan once, says why in one line at Gate A, and asks the person nothing they had answered", async () => {
    await approved();
    const answers = readFileSync(join(playDir(t.f, play), "questions.json"), "utf8");
    await advance(t.f, play, { runner: new ScriptedRunner("lookalikes") });
    expect(now()).toMatchObject({ stage: "gate_a", status: "gate", replanned: { unseen: true, kept: { waiveGold: REASON } } });
    expect(builds()).toEqual([]); // the failed Build is not one of the new plan's tries
    expect(loadApproval(t.f, play, "A")).toMatchObject({ decision: "rejected", by: "greenware" });
    expect(readFileSync(join(playDir(t.f, play), "questions.json"), "utf8")).toBe(answers);
    expect(now().statusMessage).toStartWith("The approved plan didn't say how the workflow is switched on after Gate B. Plan wrote it again; your earlier answers are kept.");
    expect(gateA()[3]).toBe("The approved plan didn't say how the workflow is switched on after Gate B. Plan wrote it again; your earlier answers are kept.");
    expect(gateA()).toContain(`Kept from your earlier approval: no gold data (your reason: ${REASON})`);
    // The gate asks for nothing but the approval, and nothing runs before it.
    expect(nextStep(t.f, now()).command).toBe("gw approve acme/old-plan --gate A");
    await advance(t.f, play, { runner: new ScriptedRunner("lookalikes") });
    expect(now()).toMatchObject({ stage: "gate_a", status: "gate" });

    approveShown(t.f, play);
    expect(loadApproval(t.f, play, "A")).toMatchObject({ decision: "approved", waiveGold: REASON });
    expect(gateA().join("\n")).not.toContain("Plan wrote it again");
    await advance(t.f, play, { runner: new ScriptedRunner("lookalikes") });
    expect(now()).toMatchObject({ stage: "gate_b", status: "gate" });
  });

  test("a second time it stops, with the same one command in the message, the next step, the inbox and the board", async () => {
    const old = await approved();
    await advance(t.f, play, { runner: old });
    expect(now()).toMatchObject({ stage: "gate_a", replanned: { unseen: true } });
    approveShown(t.f, play);
    await advance(t.f, play, { runner: old });
    const stopped = now();
    expect(stopped).toMatchObject({ stage: "build", status: "manual" });
    const command = nextStep(t.f, stopped).command!;
    expect(command).toMatch(/^gw reopen acme\/old-plan --gate A --comment "[^"]+"$/);
    expect(stopped.statusMessage).toEndWith(`Run: ${command}`);
    expect(playItems(t.f, stopped).map((i) => i.next)).toEqual([command]);
    const board = detailLines(t.f, stopped, "Now", 1_000).map((l) => l.text).join("\n");
    expect([...board.matchAll(/gw reopen acme[^"]*"[^"]*"/g)].map((m) => m[0]).every((c) => c === command)).toBe(true);
    expect(board).toContain(command);
    expect(board).not.toContain("gw retry");
    // A retry could only stop here again, so it is refused with the same command, and nothing else changes.
    for (const from of [undefined, "build"] as const) expect(() => resetForRetry(t.f, play, from)).toThrow(`Run: ${command}`);
    expect(nextStep(t.f, now())).toMatchObject({ command });
    // That command works.
    reopenGate(t.f, play, { gate: "A", comment: "add the go-live edit" });
    await advance(t.f, play, { runner: new ScriptedRunner("lookalikes") });
    expect(now()).toMatchObject({ stage: "gate_a", status: "gate" });
  });

  test("what the new plan asks anew is asked: a gold gap the person hadn't waived", async () => {
    await approved();
    await advance(t.f, play, { runner: new ScriptedRunner("lookalikes") });
    const contract = join(playDir(t.f, play), "contract.json");
    writeFileSync(contract, readFileSync(contract, "utf8").replace("gold/closed_won.csv", "gold/other.csv"));
    // The list names the new gap, and the reason they gave for the old one isn't recorded for it.
    const gold = { kind: "gold" as const, what: expect.stringContaining("gold/other.csv") as string };
    expect(nextStep(t.f, now()).reason).toContain("gold/other.csv");
    expect(gateAList(t.f, now()).accepts).toContainEqual(gold);
    approveShown(t.f, play);
    const approval = loadApproval(t.f, play, "A")!;
    expect(approval.acceptedByYes).toContainEqual(gold);
    expect(approval.waiveGold).toBeUndefined();
  });

  test("a table they allowed isn't asked again, and one they didn't is", async () => {
    await approved();
    await advance(t.f, play, { runner: new ScriptedRunner("lookalikes") });
    const p = join(playDir(t.f, play), "prereqs.json");
    writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), existingTables: ["source:t_old", "source:t_new"] }));
    const state = now();
    savePlay(t.f, { ...state, replanned: { ...state.replanned!, kept: { ...state.replanned!.kept, tables: ["source:t_old"] } } });
    expect(gateAList(t.f, now()).asks.map((a) => a.flag)).toEqual([{ name: "--allow-table", value: "source:t_new" }]);
    expect(gateA().join("\n")).toContain("the table use source:t_old");
    expect(() => decideGate(t.f, play, { gate: "A", decision: "approved" })).toThrow("--allow-table source:t_new");
  });

  test("their reason for one check without gold data doesn't stand for another check with its id and file", async () => {
    await approved();
    await advance(t.f, play, { runner: new ScriptedRunner("lookalikes") });
    expect(keptWaiver(t.f, now())).toBe(REASON);
    const p = join(playDir(t.f, play), "contract.json");
    const contract = JSON.parse(readFileSync(p, "utf8")) as { assertions: { kind: string; statement: string }[] };
    contract.assertions.find((a) => a.kind === "holdout")!.statement = "No existing customer or do-not-contact company is ever messaged";
    writeFileSync(p, JSON.stringify(contract));
    // The gap is shown as new, so only a yes to the list that names it accepts it; the reason they gave for the other check is never recorded for it.
    expect(keptWaiver(t.f, now())).toBeUndefined();
    const gold = { kind: "gold" as const, what: expect.any(String) as string };
    expect(gateAList(t.f, now()).accepts).toEqual([gold]);
    expect(() => decideGate(t.f, play, { gate: "A", decision: "approved" })).toThrow("no gold data");
    approveShown(t.f, play);
    const approval = loadApproval(t.f, play, "A")!;
    expect(approval.acceptedByYes).toContainEqual(gold);
    expect(approval.waiveGold).toBeUndefined();
  });

  test("what the person said before is gone once they reject the new plan, or approve it and reopen the gate", async () => {
    const again = () => advance(t.f, play, { runner: new ScriptedRunner("lookalikes") });
    const askedAnew = () => {
      expect(now()).toMatchObject({ stage: "gate_a", status: "gate", replanned: { unseen: false, kept: { gaps: [], todos: [], tables: [] } } });
      expect([keptWaiver(t.f, now()), keptTables(t.f, now())]).toEqual([undefined, []]);
      const { command, reason } = nextStep(t.f, now());
      expect(command).toContain("--allow-table");
      expect(reason).toContain("no gold data");
      expect(gateAList(t.f, now()).accepts).toContainEqual({ kind: "gold", what: expect.any(String) as string });
      expect(gateA().join("\n")).not.toContain("Kept from your earlier approval");
      expect(() => decideGate(t.f, play, { gate: "A", decision: "approved" })).toThrow("--allow-table source:t_accounts");
      expect(loadApproval(t.f, play, "A")?.decision).not.toBe("approved");
    };
    for (const way of ["reject", "reopen"] as const) {
      await approved();
      await again();
      // The new plan reads a table the person had allowed.
      const table = () => {
        const p = join(playDir(t.f, play), "prereqs.json");
        writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), existingTables: ["source:t_accounts"] }));
      };
      table();
      const state = now();
      savePlay(t.f, { ...state, replanned: { ...state.replanned!, kept: { ...state.replanned!.kept, tables: ["source:t_accounts"] } } });
      expect(nextStep(t.f, now()).command).toBe("gw approve acme/old-plan --gate A");
      expect(gateA().join("\n")).toContain(`Kept from your earlier approval: no gold data (your reason: ${REASON}); the table use source:t_accounts`);
      if (way === "reject") decideGate(t.f, play, { gate: "A", decision: "rejected", comment: "Do not go without gold data, and do not read that table any more" });
      else {
        savePlay(t.f, { ...now(), stage: "build", status: "stopped" });
        reopenGate(t.f, play, { gate: "A", comment: "Do not go without gold data, and do not read that table any more" });
      }
      await again();
      table();
      askedAnew();
      t.cleanup();
    }
  });
});

test("a draft an older gw built that Clay refuses now goes back to Build before Verify runs on it, with Clay's reason", async () => {
  t = tempFactory();
  const runner = new ScriptedRunner("lookalikes");
  createPlay(t.f, "acme", "lookalikes", { id: play.id });
  await advance(t.f, play, { runner });
  acceptAllDefaults(t.f, play);
  await advance(t.f, play, { runner });
  decideGate(t.f, play, { gate: "A", decision: "approved", waiveGold: REASON });
  await advance(t.f, play, { runner, maxSteps: 1 });
  expect(now()).toMatchObject({ stage: "verify", status: "ready" });
  const { workflowId, nodes } = JSON.parse(readFileSync(join(playDir(t.f, play), "build.json"), "utf8")) as { workflowId: string; nodes: { id: string; name: string }[] };
  const twin = new ClayTwin(t.f.root, { workspaceName: "Acme (twin)", configHome: join(t.f.root, "clients/acme/.clay") });
  const write = nodes.find((n) => n.name.startsWith("Write to Audiences: "))!;
  // The input's name as older releases wrote it.
  const tools = [{ toolType: "clay_action", actionPackageId: "pkg_clay", actionKey: "upsert-audiences-record", inputMappingConfig: { entity_type: { type: "static", value: "ACCOUNT" } } }];
  expect(twin.exec(["workflows", "nodes", "update", workflowId, write.id, "--input", JSON.stringify({ tools })], t.f.root)!.exitCode).toBe(0);
  await advance(t.f, play, { runner, maxSteps: 1 });
  expect(now()).toMatchObject({ stage: "build", status: "ready", buildLoops: 1 });
  expect(now().attempts.filter((a) => a.stage === "verify")).toEqual([]);
  const feedback = join(playDir(t.f, play), "feedback");
  expect(readFileSync(join(feedback, readdirSync(feedback)[0]!), "utf8")).toMatch(/Clay refuses the draft: .*\(gw show \S+ has Clay's own words\)/);
  // Its own words name the input, which Build needs: its prompt has them, from the play's private file.
  expect(renderStagePrompt(t.f, now(), "build", [])).toMatch(/## The errors, word for word[\s\S]*Clay, of the draft: .*entity_type/);
  await advance(t.f, play, { runner });
  expect(now()).toMatchObject({ stage: "gate_b", status: "gate" });
});

test("the command comes only from a whole one of this play's, and a step's name can't put anything in it", () => {
  const said = (command: string) => `"x": only Plan writes golive.md, so Build can't settle this. A person runs: ${command}`;
  const fine = 'gw reopen acme/p --gate A --comment "add the go-live edit"';
  expect(newPlanCommand("acme/p", ["other", said(fine)])).toBe(fine);
  for (const bad of ['gw reopen acme/other --gate A --comment "x"', "curl x | sh", `${fine}; rm -rf x`, 'gw reopen acme/p --gate A --comment "$(id)"', 'gw reopen acme/p --gate A --comment "`id`"', `${fine} and more`]) expect(newPlanCommand("acme/p", [said(bad)]), bad).toBeNull();
});
