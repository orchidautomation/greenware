/**
 * Gate A in one visit (ORCHID-739): one list of everything it needs, the same in `gw show`, the popup, the board and
 * `next`; one refusal that names all of it; and one command that answers all of it, right as printed.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { ClayTwin } from "../src/clay/twin.ts";
import { type CutCount, emptyCuts, expectsNone } from "../src/core/cuts.ts";
import { decide } from "../src/core/decisions.ts";
import { advance } from "../src/core/engine.ts";
import { clayConfigHome, loadClient } from "../src/core/factory.ts";
import { askLines, audienceChangesPath, gateAList, previewAudienceChanges, rulingsFor } from "../src/core/gate-asks.ts";
import { renderDecisions } from "../src/core/gate-decisions.ts";
import { applyAutoApprove, gateAArtifactProblem, gateACommand, loadApproval, reviewGate } from "../src/core/gates.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { loadSetup } from "../src/core/setup.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { readSuppressionCsv, saveSuppressionList } from "../src/core/suppression.ts";
import { refreshWorkspace } from "../src/core/workspace.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { App } from "../src/tui/App.tsx";
import { withClientFields } from "./field-facts.ts";
import { decideConfirmed as decideGate, readBy, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

let t: TempFactory;
afterEach(() => {
  t?.cleanup();
  delete process.env.GW_SCENARIO;
  if (WORKSPACE === undefined) delete process.env.GW_TWIN_WORKSPACE;
  else process.env.GW_TWIN_WORKSPACE = WORKSPACE;
});
const WORKSPACE = process.env.GW_TWIN_WORKSPACE;

const flat = (s: string) => s.replace(/\s+/g, " ").trim();
/** The words of a command as a shell reads them. */
const argv = (command: string): string[] => (Bun.spawnSync(["sh", "-c", `for a in ${command}; do printf '%s\\n' "$a"; done`]).stdout.toString().trimEnd().split("\n"));
function gw(...args: string[]) {
  const env = { ...process.env, GW_HOME: t.f.root, GREENWARE_STATE_DIR: join(t.f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", NO_COLOR: "1" };
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), ...args], { cwd: t.f.root, env });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
/** A play driven from its idea to Gate A, with every question left at its default. */
async function toGateA(runner: Runner, id: string): Promise<PlayRef> {
  const ref = createPlay(t.f, "acme", "an idea", { id });
  await advance(t.f, ref, { runner });
  if (loadPlay(t.f, ref).stage === "clarify") {
    acceptAllDefaults(t.f, ref);
    await advance(t.f, ref, { runner });
  }
  return ref;
}
const lastCommand = (shown: string) => shown.trimEnd().split("\n").at(-1)!.replace(/^next: /, "");

// ---------------------------------------------------------------------------------------------------------------------
// One visit

describe("the command gw show ends with approves as it is printed", () => {
  for (const scenario of ["lookalikes", "inbound", "signal", "engine-signal", "blocked-build", "no-audiences", "function", "routine"]) {
    test(scenario, async () => {
      t = tempFactory({ gold: false });
      if (scenario === "inbound") process.env.GW_TWIN_WORKSPACE = "empty";
      if (scenario === "no-audiences") {
        process.env.GW_SCENARIO = scenario;
        await refreshWorkspace(t.f, "acme");
        writeFileSync(join(t.f.root, "customers.csv"), "domain\nacme.com\n");
        saveSuppressionList(t.f, "acme", readSuppressionCsv("customers", join(t.f.root, "customers.csv")));
      }
      const ref = await toGateA(new ScriptedRunner(scenario), "once-01");
      expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
      const shown = gw("show", "acme/once-01");
      const command = lastCommand(shown.out);
      expect(command).toMatch(/^gw approve acme\/once-01 --gate A .*--expect [0-9a-f]{64}$/);
      expect(command).not.toMatch(/<|--waive-gold|--as-is/);
      const pasted = gw(...argv(command).slice(1), "--no-run");
      expect([pasted.code, pasted.err]).toEqual([0, ""]);
      expect(loadApproval(t.f, ref, "A")?.decision).toBe("approved");
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// A play that lacks one of everything

const TABLE = "source:t_demo123";
const TODO = "Connect Attio in Clay, so Build can write to it";
const REASON = "AEs must not overwrite the CRM tier with a play's guess";
const employees = (operator: string, value: number) => ({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", dataPath: ["account", "field", "employees"], key: "employees", operator, value, entityType: "ACCOUNT" }] });

/** At Gate A with a decision, a blocked requirement, a to-do Build needs, a table, a duplicate field, a saved audience to change, more fields than the limit and no gold data. */
async function everything(): Promise<{ ref: PlayRef; audience: string }> {
  t = tempFactory({ gold: false });
  await withClientFields(t.f);
  decide(t.f, "acme", { key: "fields.tier", value: "f_tier", by: "sam" });
  // Research finds a requirement only a person can settle; everything else is the shipped sample.
  const sample = new ScriptedRunner("lookalikes");
  const ref = await toGateA({
    name: "blocked",
    runStage: async (ctx) => {
      const r = await sample.runStage(ctx);
      const file = join(ctx.dir, "requirements.json");
      if (ctx.stage === "research") {
        const found = JSON.parse(readFileSync(file, "utf8"));
        found.requirements.push({ key: "consent.eu", decisions: ["D5"], need: "Legal basis for EU contacts", status: "blocked", answer: "", source: "none", evidence: "", recommendation: "Leave EU contacts out" });
        writeFileSync(file, JSON.stringify(found));
      }
      return r;
    },
  }, "all-01");
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  process.env.GW_SCENARIO = "table-handoff";
  const dir = playDir(t.f, ref);
  const c = loadClient(t.f, "acme");
  const made = new ClayTwin(t.f.root, { workspaceName: `${c.name} (twin)`, configHome: clayConfigHome(t.f, c) }).exec(["audiences", "create", "--entity-type", "companies", "--name", "Big accounts", "--description", "the client's own", "--filter", JSON.stringify(employees("GreaterThan", 200))], t.f.root, "lookalikes")!;
  const audience = JSON.parse(made.stdout).id as string;
  const plan = join(dir, "plan.md");
  writeFileSync(plan, readFileSync(plan, "utf8").replace(/^\| source .*$/m, "| source | Accounts CSV | audience.source.accounts-csv | table: t_demo123 | 10 | no candidate fits: the accounts arrive in a table |"));
  const p = JSON.parse(readFileSync(join(dir, "prereqs.json"), "utf8"));
  const field = (name: string) => ({ entityType: "companies", name, dataType: "text", purpose: "Shown to AEs" });
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({
    ...p,
    fields: [...p.fields, field("[GREENWARE] Account Tier"), ...[1, 2, 3, 4, 5].map((i) => field(`[GREENWARE] Key ${i}`))],
    fieldMapRequest: [{ field: "[GREENWARE] Account Tier", concept: "tier", reason: REASON }],
    fieldBudgetRequest: "Each key routes one team",
    existingTables: [TABLE],
    external: [{ key: "crm.attio", what: TODO, neededBy: "build", reason: "connection_missing", connection: "attio" }],
    audiences: [...p.audiences, { id: audience, entityType: "companies", name: "Big accounts", description: "the client's own", query: "count from companies where employees >= 100", filter: employees("GreaterThanOrEqual", 100) }],
    decisions: [{ id: "cap", question: "Keep the cap of 25 per seed?", recommended: "keep", options: [{ id: "keep", action: "approve", what: "Keep 25" }, { id: "no-cap", action: "replan", what: "No cap" }] }],
  }));
  renderDecisions(dir, "workflow");
  previewAudienceChanges(t.f, loadPlay(t.f, ref));
  return { ref, audience };
}

/** What each item is recognized by, in the order it is listed. */
const NAMES = (audience: string) => ["1. Keep the cap of 25 per seed?", "consent.eu: Legal basis for EU contacts", `crm.attio: Build stops until you do this: ${TODO}`, `${TABLE}: the workflow reads this table's rows`, `"[GREENWARE] Account Tier" (fields.tier: ${REASON})`, `audience "Big accounts" (${audience}, companies): saved 1 → reviewed 2 records`];
const ACCEPTS = ["no gold data: A2", "new fields, over this factory's limit of 5"];

const refusal = (run: () => unknown): string => {
  try {
    readBy(run);
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};

test("an approval that lacks everything is refused once, with all of it, and its command then approves", async () => {
  const { ref, audience } = await everything();
  expect(gateAArtifactProblem(t.f, ref, loadPlay(t.f, ref))).toBeNull();
  const said = refusal(() => decideGate(t.f, ref, { gate: "A", decision: "approved" }));
  for (const name of NAMES(audience)) expect(flat(said)).toContain(name);
  expect(existsSync(join(playDir(t.f, ref), "setup.json"))).toBe(false);
  const command = /(gw approve acme\/all-01 --gate A .*?)\. Change any answer first/.exec(flat(said))![1]!;
  expect(command).toContain('--comment "all as recommended"');
  const pasted = gw(...argv(command).slice(1), "--no-run");
  expect([pasted.code, pasted.err]).toEqual([0, ""]);
  const a = loadApproval(t.f, ref, "A")!;
  expect(a).toMatchObject({ comment: "all as recommended", acknowledgedTodos: ["crm.attio"], tableConsent: { uses: [TABLE] }, fieldMapWaiver: { fields: [{ field: "[GREENWARE] Account Tier" }] }, fieldBudgetWaiver: { limit: 5 } });
  expect(a.acceptedByYes!.map((x) => x.kind)).toEqual(["gold", "field_budget"]);
  expect(a.waiveGold).toBeUndefined();
  expect(loadSetup(t.f, ref)?.audiences["Big accounts"]).toBe(audience);
});

test("each consent still needs its own yes: leaving out one is refused for that one alone", async () => {
  const { ref, audience } = await everything();
  // Approved from the review they read: only then does naming a saved audience say yes to this change to it.
  const all = { gate: "A" as const, decision: "approved" as const, comment: "all as recommended", expectedArtifactHash: reviewGate(t.f, ref, "A").hash };
  const token = gateAList(t.f, loadPlay(t.f, ref)).asks.find((x) => x.kind === "field_map")!.flag!.value;
  const consents = { ackTodos: ["crm.attio"], allowTables: [TABLE], waiveFieldMap: token, updateAudiences: [audience] };
  const names = NAMES(audience).slice(2);
  for (const [i, left] of (["ackTodos", "allowTables", "waiveFieldMap", "updateAudiences"] as const).entries()) {
    const said = flat(refusal(() => decideGate(t.f, ref, { ...all, ...consents, [left]: undefined })));
    expect(said).toStartWith("Gate A needs your yes to one more thing, so nothing was approved.");
    for (const [j, name] of names.entries()) expect([left, name, said.includes(name)]).toEqual([left, name, i === j]);
    // The command it prints gives that one too, keeps the others, and is bound to this plan.
    const flags = [/--ack-todo crm\.attio/, /--allow-table source:t_demo123/, /--waive-field-map [0-9a-f]{64}/, /--update-audience audseg_/, /--expect [0-9a-f]{64}/, /--comment "all as recommended"/];
    const command = /this says yes to it: (gw approve .*?) To change/.exec(said)![1]!;
    expect([left, flags.filter((x) => !x.test(command))]).toEqual([left, []]);
  }
  // A plain yes to the decisions gives none of them, and says so for all four at once.
  const said = flat(refusal(() => decideGate(t.f, ref, all)));
  expect(said).toStartWith("Gate A needs your yes to 4 more things");
  for (const name of names) expect(said).toContain(name);
  expect(existsSync(join(playDir(t.f, ref), "setup.json"))).toBe(false);
  expect(refusal(() => decideGate(t.f, ref, { ...all, ...consents }))).toBe("");
});

test("gw show, next, the popup and the board list the same things, and one approve there says yes to them", async () => {
  const { ref, audience } = await everything();
  const play = loadPlay(t.f, ref);
  const list = gateAList(t.f, play);
  const lines = askLines(list).map((l) => flat(l.text));
  expect(list.asks.map((a) => a.kind)).toEqual(["decision", "decision", "todo", "table", "field_map", "audience"]);
  const first = lines.indexOf("Gate A needs your yes to these 6:") + 1;
  expect(first).toBeGreaterThan(0);
  for (const [i, name] of NAMES(audience).entries()) expect(lines[first + i]).toContain(name);
  for (const x of ACCEPTS) expect(lines.some((l) => l.includes(x))).toBe(true);

  const show = gw("show", "acme/all-01").out;
  for (const l of lines) expect(flat(show)).toContain(l);
  const hash = reviewGate(t.f, ref, "A").hash;
  expect(lastCommand(show)).toBe(gateACommand(t.f, play, list.asks, hash));

  // For an agent: the list as data, and a command whose every consent is a place for the person's word.
  const next = JSON.parse(gw("show", "acme/all-01", "--json").out).next;
  expect(next.gate).toEqual(JSON.parse(JSON.stringify(list)));
  expect(next.command).toBe('gw approve acme/all-01 --gate A --allow-table "<use 1, only if the user approved it>" --ack-todo "<to-do 1, once the user has seen it>" --waive-field-map "<the token, only if the user approved it>" --update-audience "<audience 1, only if the user approved it>" --comment "<the user\'s rulings>" --expect ' + hash);
  expect(gw(...argv(next.command).slice(1)).code).not.toBe(0);

  const popped: string[] = [];
  const log = console.log;
  console.log = (...a: unknown[]) => void popped.push(a.join(" "));
  const keys = ["all as recommended", "s"];
  try {
    await gatesPopup(t.f, { asker: { question: async (q) => (popped.push(q), keys.shift() ?? null), close() {} } });
  } finally {
    console.log = log;
  }
  for (const l of lines) expect(flat(popped.join(" "))).toContain(l);
  expect(loadApproval(t.f, ref, "A")).toBeNull();

  const s = await testRender(() => <App factory={t.f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 230, height: 130 });
  const draw = async () => {
    for (let i = 0; i < 3; i++) await s.renderOnce();
    return s.captureCharFrame();
  };
  try {
    await draw();
    s.mockInput.pressKey("a");
    // The play's pane, without its borders and scrollbar, wherever it wraps.
    const pane = (await draw()).split("\n").map((row) => row.split("││")[1]?.replace(/[█▀▄]?│\s*$/, "") ?? "").join("").replace(/\s/g, "");
    for (const l of lines) expect(pane).toContain(l.replace(/\s/g, ""));
    for (const text of ["all as recommended", "approve"]) {
      await s.mockInput.typeText(text);
      s.mockInput.pressEnter();
      await draw();
    }
  } finally {
    s.renderer.destroy();
  }
  expect(loadApproval(t.f, ref, "A")).toMatchObject({ comment: "all as recommended", acknowledgedTodos: ["crm.attio"], tableConsent: { uses: [TABLE] }, fieldMapWaiver: {}, acceptedByYes: [{ kind: "gold" }, { kind: "field_budget" }] });
});

test("the popup's one approve says yes to the whole list, and asks for nothing the list showed", async () => {
  const { ref } = await everything();
  const asked: string[] = [];
  const keys = ["all as recommended", "approve"];
  await gatesPopup(t.f, { asker: { question: async (q) => (asked.push(q), keys.shift() ?? null), close() {} } });
  expect(asked).toHaveLength(2);
  expect(loadApproval(t.f, ref, "A")).toMatchObject({ comment: "all as recommended", acknowledgedTodos: ["crm.attio"], tableConsent: { uses: [TABLE] }, fieldMapWaiver: {} });
});

// ---------------------------------------------------------------------------------------------------------------------
// What a plain yes never covers

test("a changed plan has a new list: the audience change read for the old one is dropped, and so is one gw didn't sign", async () => {
  const { ref } = await everything();
  const kinds = () => gateAList(t.f, loadPlay(t.f, ref)).asks.map((a) => a.kind);
  expect(kinds()).toContain("audience");
  const file = audienceChangesPath(t.f, ref);
  const signed = readFileSync(file, "utf8");
  writeFileSync(file, signed.replace("reviewed 2 records", "reviewed 1 records"));
  expect(kinds()).not.toContain("audience");
  writeFileSync(file, signed);
  const plan = join(playDir(t.f, ref), "plan.md");
  writeFileSync(plan, `${readFileSync(plan, "utf8")}\nOne more line.\n`);
  expect(kinds()).not.toContain("audience");
  // The approval reads Clay itself, so it still stops on the change, with the whole command.
  const { asks } = gateAList(t.f, loadPlay(t.f, ref));
  const token = asks.find((x) => x.kind === "field_map")!.flag!.value;
  const said = refusal(() => decideGate(t.f, ref, { gate: "A", decision: "approved", comment: "all as recommended", ackTodos: ["crm.attio"], allowTables: [TABLE], waiveFieldMap: token, expectedArtifactHash: reviewGate(t.f, ref, "A").hash }));
  expect(said).toContain("won't change a saved audience without your consent");
  // What else a yes with that command covers stands above it.
  expect(said).toMatch(/\nA yes here also covers this:\n[^]+\nTo apply the reviewed filter, /);
  expect(said).toMatch(/this approves with it: gw approve acme\/all-01 --gate A --comment "all as recommended" --ack-todo crm\.attio --allow-table source:t_demo123 --update-audience audseg_\w+ --waive-field-map [0-9a-f]{64} --expect [0-9a-f]{64}\n/);
});

test("the command leaves a place for a ruling where the plan recommends nothing", () => {
  const ask = (name: string, recommended: boolean) => ({ kind: "decision" as const, text: name, decision: { name, recommended } });
  expect(rulingsFor([ask("1", true), ask("2", false)])).toBe("2: <your ruling>\nrest as recommended");
  expect(rulingsFor([ask("2", false)])).toBe("2: <your ruling>");
  expect(rulingsFor([ask("1", true), ask("2", true)])).toBe("all as recommended");
});

test("a standing --approve gets none of what a plain yes accepts", async () => {
  t = tempFactory({ gold: true });
  const ref = await toGateA(new ScriptedRunner("lookalikes"), "auto-01");
  const standing = () => {
    savePlay(t.f, { ...loadPlay(t.f, ref), autoApprove: { gate: "A", by: "sam", at: new Date().toISOString(), comment: "Plan limit: cap 25 -> 10" } });
    expect(applyAutoApprove(t.f, loadPlay(t.f, ref))).toBe(false);
    expect(loadApproval(t.f, ref, "A")).toBeNull();
    return loadPlay(t.f, ref).statusMessage;
  };
  const counts = join(playDir(t.f, ref), "audience-counts.json");
  const before = readFileSync(counts, "utf8");
  const cut: CutCount = { name: "audseg_none", origin: "existing", entityType: "people", role: "source", expected: "0", dsl: 0, ast: null };
  writeFileSync(counts, JSON.stringify({ at: "2026-12-25T00:00:00Z", cuts: [cut] }));
  expect(gateAList(t.f, loadPlay(t.f, ref)).accepts).toEqual([{ kind: "empty_cut", what: "source audseg_none: 0 records (plan expected 0): the workflow runs on nobody until it has some" }]);
  expect(standing()).toContain("audseg_none matches no records, which only you can approve");
  writeFileSync(counts, before);
  const gold = join(t.f.root, "clients", "acme", "gold", "closed_won.csv");
  mkdirSync(join(t.f.root, "aside"), { recursive: true });
  cpSync(gold, join(t.f.root, "aside", "closed_won.csv"));
  writeFileSync(gold, "");
  expect(standing()).toContain("gold data is missing");
});

test("an empty cut needs no ruling only when the plan expected exactly none", () => {
  for (const expected of ["0", " 0 ", "0 records", "0 rows", "0 today", "0 now", "0 rows today", "0 Records"]) expect([expected, expectsNone({ expected })]).toEqual([expected, true]);
  for (const expected of ["", "~0", "0-5", "0 to 40", "0 or more", "0.5k", "05", "10", "few", "none", "about 0 records or 40", "0 records at first, then 40 by Friday", "0 grows", "0 → grows", "0 -> grows", "0 (fills as signals arrive)", "0 (or 400)", "0 today, 900 tomorrow", "0 todayish"]) expect([expected, expectsNone({ expected })]).toEqual([expected, false]);
  const cut: CutCount = { name: "a", origin: "new", entityType: "people", role: "source", expected: "0", dsl: 0, ast: 0 };
  expect(emptyCuts([cut])).toEqual([cut]);
});
