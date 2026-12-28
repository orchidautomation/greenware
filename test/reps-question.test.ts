import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { testRender } from "@opentui/solid";
import { createComponent } from "solid-js";
import { ClayTwin } from "../src/clay/twin.ts";
import { askingOfAddresses } from "../src/cli/person.ts";
import { renderReps } from "../src/cli/client-reps.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { BUILT_GRAPH, writeBuiltGraph } from "../src/core/built-graph.ts";
import { forget, hear } from "../src/core/addresses.ts";
import { readFrom } from "../src/core/client-facts.ts";
import { acceptFindings, advance, stopPlay } from "../src/core/engine.ts";
import { clayConfigHome, clientDir, type Factory, loadClient, loadFactory, PACKAGE_ROOT } from "../src/core/factory.ts";
import { gateAList, noteAudienceChanges, previewAudienceChanges, withConsents } from "../src/core/gate-asks.ts";
import { decisionErrors, gateDecisions } from "../src/core/gate-decisions.ts";
import { correctReading, decideGate, GATE_ARTIFACTS, gateChangesSince, type GateDecision, gateHash, loadApproval, ReasonShown, reopenGate, reviewGate, ruledAtGateA } from "../src/core/gates.ts";
import { acknowledge } from "../src/core/inbox-acks.ts";
import { listInbox } from "../src/core/inbox.ts";
import { AddressError, refuseClientAddresses } from "../src/core/kept-addresses.ts";
import { readSuppressionCsv, saveSuppressionList } from "../src/core/suppression.ts";
import { recordPersonTodoDone } from "../src/core/setup.ts";
import { acceptProposedStandards, loadStandards } from "../src/core/standards.ts";
import { CODES } from "../src/core/typed-flags.ts";
import { SPECS } from "../src/cli/args.ts";
import { decide, decisionLog } from "../src/core/decisions.ts";
import { writeAtomic } from "../src/core/fsutil.ts";
import { leasePath } from "../src/core/lease.ts";
import { pickUpStep } from "../src/core/pick-up.ts";
import { appendEvent, createPlay, loadPlay, playDir, readEvents, savePlay } from "../src/core/play.ts";
import { repsBasis, repsGateLines, repsGraphErrors } from "../src/core/play-reps.ts";
import { acceptAllDefaults, answerQuestion, loadQuestions, questionPrint } from "../src/core/questions.ts";
import { linesOf } from "../src/core/reasons.ts";
import { followReps } from "../src/core/reps-question.ts";
import { FIND_NODE, type FoundOwner, loadReps, namelessLine, readRep, type RepsRecord, saveReps, WHO_NODE, whoCode } from "../src/core/reps.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { App } from "../src/tui/App.tsx";
import { employees } from "./everything.ts";
import { handoffPlay } from "./handoff-play.ts";
import { approveShown, auditedPlay, builtPlay, cutShort, readBy, tempFactory, type TempFactory } from "./helpers.ts";

/** Gate A's question about a client's reps follows their list while the play waits, and never quietly holds everyone (ORCHID-793). */
setDefaultTimeout(110_000);
const REF = { client: "acme", id: "p-01" };
/** Six owners, the busiest first. */
const OWNERS = [1, 2, 3, 4, 5, 6].map((i) => `005SIM00000010${i}AAA`);
const NAMES = ["Ana", "Ben", "Cleo", "Dev", "Eli", "Fay"];
const FOUND: FoundOwner[] = OWNERS.map((ownerId, i) => ({ ownerId, won: 30 - i, open: i }));
const active = (i: number) => `${NAMES[i]} Novak, ${NAMES[i]!.toLowerCase()}@acme.example, active`;
const LEAD = "Without this, nothing will be handed off";
const MOVED = "acme's rep list changed, and with it what Gate A asks about their reps or who gets the work";

let atGate: Factory;
const roots: string[] = [];
let t: TempFactory;
beforeAll(async () => {
  const fixture = handoffPlay();
  const made = tempFactory({ gold: true });
  roots.push(made.f.root, fixture);
  const run = () => advance(made.f, ref, { runner: new ScriptedRunner("lookalikes", { overlay: fixture }) });
  const ref = createPlay(made.f, "acme", "hand lookalikes of our last wins to the AEs", { id: "p-01" });
  await run();
  acceptAllDefaults(made.f, ref);
  expect(await run()).toMatchObject({ stage: "gate_a", status: "gate" });
  // Another question of the plan's own, so an answer to it can be lost or land on the reps.
  const path = join(playDir(made.f, ref), "prereqs.json");
  const raw = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...raw, decisions: [WATCH, ...raw.decisions] }));
  atGate = made.f;
  t = made;
  list(FOUND);
  reviewGate(made.f, ref, "A");
});
afterAll(() => roots.forEach((r) => rmSync(r, { recursive: true, force: true })));
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "gw-test-"));
  cpSync(atGate.root, root, { recursive: true });
  t = { f: loadFactory(root), cleanup: () => rmSync(root, { recursive: true, force: true }) };
});
afterEach(() => (forget(), t.cleanup()));

const WATCH = { id: "watch-scope", question: "Who is watched?", options: [{ id: "everyone", action: "approve", what: "Watch everyone" }, { id: "champions", action: "approve", what: "Watch champions" }], recommended: "everyone" };
const dir = () => playDir(t.f, REF);
const play = () => loadPlay(t.f, REF);
/** The client's list as a read of the deals that found these owners leaves it, with these reps on it. */
function list(owners: FoundOwner[] | null, reps: RepsRecord["reps"] = [], more: object = {}): void {
  const { mac: _, ...was } = loadReps(t.f, "acme");
  writeSignedRecord(t.f, join(clientDir(t.f, "acme"), "reps", "reps.json"), "reps.json", { ...was, versions: [], reps, found: owners && { at: "2026-12-25T00:00:00.000Z", ...readFrom(loadClient(t.f, "acme")), owners, noOwner: 0, partial: false, ...more } });
}
const confirm = (...said: [number, string][]) => saveReps(t.f, "acme", said.map(([i, words]) => readRep(OWNERS[i]!, words)), "dana");
const everyone = () => confirm(...OWNERS.map((_, i): [number, string] => [i, active(i)]));
const asked = () => gateDecisions(dir(), "workflow").find((d) => d.id === "client-reps");
const owners = () => (JSON.parse(readFileSync(join(dir(), "prereqs.json"), "utf8")).decisions as { id: string; owners?: string[] }[]).find((d) => d.id === "client-reps")?.owners;
const approve = (more: Partial<GateDecision>) => decideGate(t.f, REF, { gate: "A", decision: "approved", by: "dana", ...more });

/** gw as a person types it: the line goes to a real shell, exactly as printed. */
function type(line: string): string {
  const cli = join(PACKAGE_ROOT, "src", "cli", "main.ts");
  const r = spawnSync("/bin/bash", ["--norc", "-c", `gw() { "${process.execPath}" "${cli}" "$@"; }; ${line}`], { cwd: t.f.root, encoding: "utf8", env: { ...process.env, GW_CLAY: "twin", GW_RUNNER: "scripted", COLUMNS: "100" } });
  return `${r.stdout}${r.stderr}`;
}
/** The last command that approves this gate in what gw printed. */
const printed = (out: string): string => [...out.matchAll(/gw approve acme\/p-01 --gate A .*?--expect [0-9a-f]{64}/g)].at(-1)![0];

test("a list filled in while the gate waits: the question is gone, the command from before is refused once, and the new one approves handing the work out", () => {
  const before = printed(type("gw show acme/p-01"));
  // Nobody can be handed anything: the command has a hole where a person has to say so, and nothing fills it in.
  expect(before).toContain('--comment "2: <your ruling>; rest as recommended"');
  expect(type(before)).toContain("Replace <your ruling> with your reason");
  expect(type('gw approve acme/p-01 --gate A --comment "all as recommended"')).toContain(LEAD);
  expect(loadApproval(t.f, REF, "A")).toBeNull();

  const saved = type(`gw client reps acme ${OWNERS.map((o, i) => `--rep '${o} = ${active(i)}'`).join(" ")}`);
  expect(saved).toContain("acme/p-01 waits at Gate A and will be built with the new one. It asks nothing more about the reps. To see it and approve: gw show acme/p-01");
  const old = type(before.replace("2: <your ruling>; rest", "all"));
  expect(old).toContain(MOVED);
  expect(old).not.toContain("deal owner");
  const now = printed(old);
  expect(now).toContain('--comment "all as recommended"');
  const shown = type("gw show acme/p-01");
  expect(printed(shown)).toBe(now);
  expect(shown).not.toContain(LEAD);
  type(`${now} --no-run`);
  expect(loadApproval(t.f, REF, "A")).toMatchObject({ decision: "approved", comment: "all as recommended" });
  expect([...ruledAtGateA(t.f, play()).keys()]).toEqual(["1", "watch-scope"]);
});

test("a list partly filled in: it asks about the others alone, and as recommended uses the list", () => {
  const before = printed(type("gw show acme/p-01"));
  confirm([0, active(0)], [1, "left, Ana Novak takes over"]);
  const shown = type("gw show acme/p-01").replace(/\s+/g, " ");
  expect(owners()).toEqual(OWNERS.slice(2));
  expect(shown).toContain("recommended: Use the client's rep list as it is: 2 deal owners on it have somebody who gets the work, and what these 4 owners have is held for review");
  expect(shown).not.toContain(LEAD);
  expect(shown).not.toContain("hold-their-accounts");
  // Who left, and where their accounts go, whatever the plan does with accounts that nobody has.
  expect(shown).toContain(`owner ${OWNERS[1]} left, so every account they own goes to Ana Novak, ana@acme.example (new since you last saw this) (29 won and 1 open deal there), before any split or other rule of the plan. To change it: gw client reps acme`);
  expect(type(before.replace("2: <your ruling>; rest", "all"))).toContain(MOVED);
  const now = printed(type("gw show acme/p-01"));
  expect(now).toContain('--comment "all as recommended"');
  type(`${now} --no-run`);
  expect(loadApproval(t.f, REF, "A")).toMatchObject({ decision: "approved" });
  expect(ruledAtGateA(t.f, play()).get("client-reps")).toContain("as recommended: Use the client's rep list as it is");
});

test("a list emptied again: the question is back about everyone, and the command from before can't approve holding them all", () => {
  everyone();
  const before = printed(type("gw show acme/p-01"));
  expect(asked()).toBeUndefined();
  expect(before).toContain('--comment "all as recommended"');
  list(FOUND);
  const refused = type(before);
  expect(refused).toContain(MOVED);
  expect(refused).toContain(LEAD);
  expect(owners()).toEqual(OWNERS);
  expect(printed(refused)).toContain("<your ruling>");
  expect(type(printed(refused))).toContain("Replace <your ruling>");
  expect(loadApproval(t.f, REF, "A")).toBeNull();
  // The two ways forward are named, and saying the second one is enough.
  expect(refused).toContain('Answer question 2, or fill in the list: gw client reps acme. To approve a play that hands nothing to anyone, answer "2: hold-their-accounts"');
  type(`${printed(refused).replace("<your ruling>", "hold-their-accounts")} --no-run`);
  expect(loadApproval(t.f, REF, "A")).toMatchObject({ decision: "approved", comment: expect.stringContaining("2: hold-their-accounts") });
});

test("the approval is of the list that was shown, also when the question stays as it was or is gone", () => {
  everyone();
  const { hash } = reviewGate(t.f, REF, "A");
  confirm([5, "left, Ana Novak takes over"]);
  expect(asked()).toBeUndefined();
  expect(() => approve({ expectedArtifactHash: hash, comment: "all as recommended" })).toThrow(MOVED);
  // Without a hash it is about the last review shown.
  expect(() => readBy(() => approve({ comment: "all as recommended" }))).toThrow(MOVED);
  // That refusal showed them the list as it is now: once is enough.
  approve({ comment: "all as recommended" });
  expect(loadApproval(t.f, REF, "A")).toMatchObject({ decision: "approved" });
});

test("a refusal says that the rep list changed, and names no file for it", () => {
  const { hash } = reviewGate(t.f, REF, "A");
  confirm([0, active(0)]);
  let said = "";
  try { approve({ expectedArtifactHash: hash, comment: "1: champions; rest as recommended" }); } catch (e) { said = (e as Error).message; }
  expect(said).toStartWith(`Gate A changed since you reviewed it. ${MOVED}. Review it again`);
  expect(said).toContain(`What you typed with it wasn't saved: "1: champions; rest as recommended"`);
  // Another file that changed is still named.
  writeFileSync(join(dir(), "spec.md"), `${readFileSync(join(dir(), "spec.md"), "utf8")}\nMore.\n`);
  expect(() => approve({ expectedArtifactHash: hash })).toThrow("Changed: spec.md.");
});

/** Clay's own word for who the first two owners are, a third who left, and where their accounts go. */
const clay = (ana = "Ana Novak", email = "ana@acme.example"): FoundOwner[] => [{ ...FOUND[0]!, name: ana, email, from: "the CRM" }, { ...FOUND[1]!, name: "Ben Novak", email: "ben@acme.example", from: "the CRM" }] as FoundOwner[];
const saysOf = (act: () => unknown): string => { try { readBy(act); } catch (e) { return (e as Error).message; } return "approved"; };
/** What Clay says now, with the client's own list as it was. */
const clayNow = (owners: FoundOwner[]) => { const { mac: _, ...was } = loadReps(t.f, "acme"); writeSignedRecord(t.f, join(clientDir(t.f, "acme"), "reps", "reps.json"), "reps.json", { ...was, found: { ...was.found!, owners } }); };
/** Cleo left, and somebody who is active has their accounts. */
const cleoTo = (name: string) => confirm([3, active(3)], [4, active(4)], [2, `Cleo Novak, left, ${name} takes over`]);
const CHANGES: [string, () => void, string[]][] = [
  ["another name from Clay", () => clayNow(clay("Zoe Quist")), [`Clay says owner ${OWNERS[0]} is Zoe Quist, ana@acme.example`, "(was Ana Novak, ana@acme.example, active)"]],
  ["another email from Clay", () => clayNow(clay("Ana Novak", "a.novak@acme.example")), [`Clay says owner ${OWNERS[0]} is Ana Novak, a.novak@acme.example`, "(was Ana Novak, ana@acme.example, active)"]],
  ["somebody else takes over", () => cleoTo("Eli Novak"), ["Cleo Novak left, so every account they own goes to Eli Novak, eli@acme.example (was Cleo Novak, left. Dev Novak, dev@acme.example, takes over)"]],
];

test.each(CHANGES)("%s after the review: every refusal that prints the next command shows it in full, beside what was shown before", async (_, change, lines) => {
  list(clay());
  cleoTo("Dev Novak");
  const { hash } = reviewGate(t.f, REF, "A");
  const all = { comment: "all as recommended" };
  // With the hash of the review they read, and with none: each time the command that saves the new list comes with it.
  const before = readFileSync(join(dir(), ".greenware", "gate-preview", "A.json"), "utf8");
  change();
  for (const given of [{ ...all, expectedArtifactHash: hash }, all]) {
    writeFileSync(join(dir(), ".greenware", "gate-preview", "A.json"), before);
    const said = saysOf(() => approve(given));
    for (const line of [MOVED, ...lines]) expect([line, said.split(line).length - 1]).toEqual([line, 1]);
    expect(printed(said)).toContain("--expect");
  }
  // The popup shows the gate as it is now, and has the same lines.
  writeFileSync(join(dir(), ".greenware", "gate-preview", "A.json"), before);
  const seen = await popup([]);
  for (const line of lines) expect(seen).toContain(line);
  expect(loadApproval(t.f, REF, "A")).toBeNull();
  expect(readFileSync(join(clientDir(t.f, "acme"), "reps", "reps.json"), "utf8")).not.toContain('"by":"gw"');
});

test("what a person was shown holds who gets whose work, and names stay where git doesn't look, also when gw was stopped in the approval", async () => {
  everyone();
  reviewGate(t.f, REF, "A");
  const { previews: [kept] } = JSON.parse(readFileSync(join(dir(), ".greenware", "gate-preview", "A.json"), "utf8"));
  expect(Object.values(kept.repsShown)).toContain("Ana Novak, ana@acme.example, active");
  expect(kept.reps).toBeString();
  const names = () => spawnSync("grep", ["-rlE", "(Ana|Ben|Cleo|Dev|Eli) Novak|(ana|ben|cleo|dev|eli)@acme", clientDir(t.f, "acme"), join(t.f.root, "plays"), "--exclude-dir=.greenware", "--exclude-dir=reps"], { encoding: "utf8" }).stdout;
  const before = play();
  approve({ comment: "all as recommended" });
  // Killed before it was applied, and one rep is somebody else by then: the yes no longer counts, and the record says why without a name.
  savePlay(t.f, before);
  confirm([5, "left, Ana Novak takes over"]);
  await advance(t.f, REF, { maxSteps: 0 });
  expect(loadApproval(t.f, REF, "A")).toMatchObject({ decision: "rejected", voided: { why: expect.not.stringContaining("\n") } });
  expect(names()).toBe("");
});

test("a saved audience somebody changes in Clay once the approval has made something there: the history says why, and names no rep", () => {
  list(clay());
  cleoTo("Dev Novak");
  const client = loadClient(t.f, "acme");
  const exec = ClayTwin.prototype.exec;
  const inClay = (...args: string[]) => {
    const r = exec.call(new ClayTwin(t.f.root, { workspaceName: `${client.name} (twin)`, configHome: clayConfigHome(t.f, client) }), args, t.f.root, "lookalikes")!;
    expect([r.exitCode, r.stderr]).toEqual([0, ""]);
    return JSON.parse(r.stdout);
  };
  const big = { entityType: "companies", name: "Big accounts", description: "the client's own" };
  const id = inClay("audiences", "create", "--entity-type", big.entityType, "--name", big.name, "--description", big.description, "--filter", JSON.stringify(employees("GreaterThan", 50))).id;
  const path = join(dir(), "prereqs.json");
  const plan = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...plan, audiences: [...plan.audiences, { ...big, id, query: "count from companies where employees >= 100", filter: employees("GreaterThanOrEqual", 100) }] }));
  previewAudienceChanges(t.f, play());
  const { hash } = reviewGate(t.f, REF, "A");
  let changed = false;
  ClayTwin.prototype.exec = function (args, ...rest) {
    const made = exec.call(this, args, ...rest);
    if (!changed && args[0] === "audiences" && args.includes("create")) {
      changed = true;
      inClay("audiences", "update", id, "--filter", JSON.stringify(employees("GreaterThan", 300)));
    }
    return made;
  };
  let said = "";
  try {
    approve({ expectedArtifactHash: hash, comment: "all as recommended", ...withConsents(gateAList(t.f, play()).asks) });
  } catch (e) {
    said = (e as Error).message;
  } finally {
    ClayTwin.prototype.exec = exec;
  }
  // The person gets all of it, with who gets the work now.
  expect(said).toContain("Someone changed the saved audience");
  for (const name of ["Ana Novak", "Cleo Novak"]) expect(said).toContain(name);
  const partial = readEvents(t.f, REF).map((e) => e.data.setupPartial as { created: string[]; error: string } | undefined).find(Boolean)!;
  expect(partial.created.length).toBeGreaterThan(0);
  expect(partial.error).toMatch(/^Someone changed the saved audience "Big accounts" .*This is the change now:$/);
  const history = readFileSync(join(dir(), "events.jsonl"), "utf8");
  for (const n of NAMES) expect(history).not.toContain(`${n} Novak`);
});

test("a play that hands nothing to a rep is shown nothing of their list, so a change there asks nothing again", () => {
  everyone();
  const plan = join(dir(), "plan.md");
  writeFileSync(plan, readFileSync(plan, "utf8").replaceAll(WHO_NODE, "Sort the rows"));
  reviewGate(t.f, REF, "A");
  const since = () => { const { hash } = reviewGate(t.f, REF, "A"); confirm([0, "left, Ben Novak takes over"]); return gateChangesSince(t.f, REF, "A", hash); };
  expect(since()).toMatchObject({ same: true, reps: false, rest: [] });
});

test("a popup that was open while the list changed shows who a yes saves now, before it says yes to anything", async () => {
  list(clay());
  cleoTo("Dev Novak");
  reviewGate(t.f, REF, "A");
  const said = await popup(["all as recommended", "approve"], () => { clayNow(clay("Zoe Quist")); cleoTo("Eli Novak"); });
  expect(said).not.toContain("Approved Gate A");
  expect(loadApproval(t.f, REF, "A")).toBeNull();
  expect(loadReps(t.f, "acme").reps.map((r) => r.name)).not.toContain("Zoe Quist");
  // Whatever it printed, a command in it has the names with it.
  if (said.includes("--expect")) for (const w of ["Zoe Quist, ana@acme.example", "eli@acme.example"]) expect(said).toContain(w);
});

test("with no review on record, a yes that saves Clay's names shows them first, once", () => {
  list(clay());
  followReps(t.f, REF);
  // The list is as Plan left it.
  appendEvent(t.f, REF, "note", { repsAtPlan: repsBasis(t.f, play()) }, "plan");
  rmSync(join(dir(), ".greenware", "gate-preview"), { recursive: true });
  const said = saysOf(() => approve({ comment: "all as recommended" }));
  for (const w of ["Ana Novak, ana@acme.example", "Ben Novak, ben@acme.example"]) expect(said).toContain(w);
  expect([loadApproval(t.f, REF, "A"), loadReps(t.f, "acme").reps]).toEqual([null, []]);
  type(`${printed(said)} --no-run`);
  expect(loadApproval(t.f, REF, "A")).toMatchObject({ decision: "approved" });
  expect(loadReps(t.f, "acme").reps.map((r) => r.name).sort()).toEqual(["Ana Novak", "Ben Novak"]);
});

test("a list that changed since Plan, with no review on record, is shown before a first approval counts", () => {
  list(clay());
  cleoTo("Dev Novak");
  followReps(t.f, REF);
  appendEvent(t.f, REF, "note", { repsAtPlan: repsBasis(t.f, play()) }, "plan");
  rmSync(join(dir(), ".greenware", "gate-preview"), { recursive: true });
  // It told the play already, so the question is the one of the new list.
  cleoTo("Eli Novak");
  followReps(t.f, REF);
  const said = saysOf(() => approve({ comment: "all as recommended" }));
  expect(said).toContain(MOVED);
  for (const w of ["Ana Novak, ana@acme.example", "Ben Novak, ben@acme.example", "Cleo Novak left, so every account they own goes to Eli Novak, eli@acme.example"]) expect(said).toContain(w);
  expect(loadApproval(t.f, REF, "A")).toBeNull();
});

/** Everything of the play that git keeps, and what the next Plan reads. */
const committed = () => {
  const files = spawnSync("find", [dir(), "-type", "f", "-not", "-path", "*/.greenware/*"], { encoding: "utf8" }).stdout.split("\n").filter(Boolean);
  return files.map((p) => readFileSync(p, "utf8")).join("\n");
};

/** The board, with these words typed into its box for a rejection. */
async function boardRejects(gate: "A" | "B", words: string, reply?: string): Promise<string> {
  const s = await testRender(() => createComponent(App, { factory: t.f, refreshMs: 60_000, links: false, actions: { kick: () => {}, retry: () => {}, quit: () => {} } } as never), { width: 230, height: 90 });
  const draw = async () => { for (let i = 0; i < 3; i++) await s.renderOnce(); return s.captureCharFrame(); };
  try {
    await draw();
    s.mockInput.pressKey("x");
    expect(await draw()).toContain(`Gate ${gate}`);
    await s.mockInput.typeText(words);
    s.mockInput.pressEnter();
    if (reply !== undefined) {
      expect(await draw()).toContain("Keep the address?");
      await s.mockInput.typeText(reply);
      s.mockInput.pressEnter();
    }
    return (await draw()).replace(/[│┃]/g, " ").replace(/\s+/g, " ");
  } finally {
    s.renderer.destroy();
  }
}
/** A rejection typed on each of the three surfaces, and what it printed there. */
const REJECTS: Record<string, (gate: "A" | "B", words: string) => Promise<string> | string> = {
  "gw reject": (gate, words) => type(`gw reject acme/p-01 --gate ${gate} --no-run --comment '${words}'`).replace(/\s+/g, " "),
  popup: (gate, words) => popup(["reject", words, gate === "A" ? "n" : "build"]),
  board: boardRejects,
};
const RILEY = `${OWNERS[0]} = Riley Novak, riley@acme.example, active`;
const LONG = "The wait between the steps is too long, cut it to 3 days";
/** Answers about a rep in ways a person types them, each with an address. */
const UNREAD = [
  "2: Riley Novak riley@acme.example active", "2: Riley Novak (riley@acme.example)", `2: ${OWNERS[0]} is Riley Novak, riley@acme.example, active`, "2: Riley Novak - riley@acme.example - active",
  "2: Riley Novak, email riley@acme.example, active", `${OWNERS[0]} = Riley Novak riley@acme.example active`, "2. Riley Novak <riley@acme.example> active", "client-reps: riley@acme.example is Riley Novak",
  `${OWNERS[0]}: Riley Novak at riley@acme.example`, `${OWNERS[0]} is Riley Novak, riley@acme.example`, "2: Riley Novak, riley@acme.example, active. The next one is Riley Novak too, riley@acme.example",
  // Behind another answer, without a colon, and the number written in other ways.
  ...["1: champions, 2:", "1: champions 2:", "1: champions and 2:", "1: champions, client-reps:", "2", "2 is", "1: champions, 2", "Q2", "**2:**", "2："].map((x) => `${x} Riley Novak, riley@acme.example, active`), "2: Riley Novak, riley＠acme.example, active",
];
const CUT = "Cut the wait to 3 days";
/** Everything the play keeps, its scratch included. */
const kept = () => spawnSync("grep", ["-rl", "Riley Novak", dir()], { encoding: "utf8" }).stdout;

/** A play at the gate with nothing decided, again. */
function again(): void {
  cpSync(join(playDir(atGate, REF)), dir(), { recursive: true, force: true });
  for (const x of ["approvals", "feedback"]) rmSync(join(dir(), x), { recursive: true, force: true });
  rmSync(join(clientDir(t.f, "acme"), "reps"), { recursive: true, force: true });
  cpSync(join(clientDir(atGate, "acme"), "reps"), join(clientDir(t.f, "acme"), "reps"), { recursive: true });
}
const reject = (comment: string, more: Partial<GateDecision> = {}) => decideGate(t.f, REF, { gate: "A", decision: "rejected", by: "dana", comment, ...more });
/** Every address in what the play or git keeps, whatever its case or its sign. */
const ADDRESSED = /(?:riley|zoe|ops)\s*[@＠]/i;
const commands = (said: string) => [...said.matchAll(/\bgw (?:approve|reject|reopen|stop|answer|accept|idea|todo|client (?:decide|standard)) [^\n]*/g)].map((m) => m[0]).join("\n");
const NOTHING = [null, "gate_a", false] as const;
const state = () => [loadApproval(t.f, REF, "A"), play().stage, ADDRESSED.test(committed())];

for (const [surface, rejects] of Object.entries(REJECTS)) {
  test(`${surface}: words without an address are kept as typed, and one with an address asks the person once`, async () => {
    // Each is the person's reason, though it starts like an answer about a rep, or names one.
    for (const words of [`${OWNERS[0]}: leave this owner out, it is a house account; Make the message shorter`, "2: Zoe Quist, left. Ask for fewer owners", `Riley Novak said the wait is too long`]) {
      again();
      const said = await rejects("A", words);
      expect([words, said.includes("email address"), loadApproval(t.f, REF, "A")?.comment?.split(/\n|; /)]).toEqual([words, false, words.split("; ")]);
    }

    // An address in a reason: nothing is saved, the line is shown, and so are the two ways on.
    const line = `Cut the wait, 2: Riley Novak, riley@acme.example, active`;
    again();
    const said = (await rejects("A", line)).replace(/\s/g, "");
    for (const x of [`"${line}" has an email address`, "on the client's own rep list, not in the play's history, which goes to git", ...(surface === "gw reject" ? [`gw client reps acme --rep "${OWNERS[0]} = <name>, <work email>, active"`, `gw reject acme/p-01 --gate A --no-run --comment "<the same words>"`, "run this in your own terminal"] : [])]) expect(said).toContain(x.replace(/\s/g, ""));
    expect(state()).toEqual([...NOTHING]);
    expect(kept()).toBe("");
  });
}

test("one yes keeps an address in the reason, and only a person gives it: at the terminal, in the popup or on the board", async () => {
  const words = "1: champions, alerts to ops@acme.example, 2: none";
  const keeps = () => expect([loadApproval(t.f, REF, "A")?.decision, loadApproval(t.f, REF, "A")?.comment]).toEqual(["rejected", words]);
  expect(await popup(["reject", words, "n", "y"])).toContain("Rejected Gate A");
  keeps();
  again();
  expect(await popup(["reject", words, "n", "n"])).toContain(`Your words: "${words}"`);
  expect(state()).toEqual([...NOTHING]);
  await boardRejects("A", words, "yes");
  keeps();
  again();
  await boardRejects("A", words, "no");
  expect(state()).toEqual([...NOTHING]);
  // The terminal's one question, and what a no leaves.
  const asked: string[] = [];
  const at = (reply: string) => ({ tty: true, print: (l: string) => void asked.push(l), ask: () => ({ question: async (q: string) => (asked.push(q), reply), close: () => {} }) });
  const run = (address: readonly string[]) => reject(words, { vouched: { address } });
  expect(await askingOfAddresses(run, at("n"))).toBeNull();
  expect(state()).toEqual([...NOTHING]);
  expect(asked.join(" ").replace(/\s+/g, " ")).toContain("gw client reps acme --rep");
  asked.length = 0;
  await askingOfAddresses(run, at("y"));
  expect(asked.filter((x) => x.includes("[y/N]"))).toHaveLength(1);
  keeps();
  // Their yes was about that address: another one asks again.
  again();
  expect(() => reject("Send alerts to ops@acme.example and riley@acme.example", { vouched: { address: ["Send alerts to ops@acme.example"] } })).toThrow("has an email address");
  // A stage's agent gives no yes, whatever it types.
  const vouched = { address: [words] };
  process.env.GW_STAGE = "plan";
  const waiting = listInbox(t.f, { client: "acme" }).find((x) => x.key === "waiting:acme/p-01")!;
  try {
    expect(() => acknowledge(t.f, waiting, words, { vouched })).toThrow("has an email address");
    asked.length = 0;
    await expect(askingOfAddresses((address) => acknowledge(t.f, waiting, words, { vouched: { address } }), at("y"))).rejects.toThrow("has an email address");
    expect(asked).toEqual([]);
    for (const act of [() => reject(words, { asIs: true }), () => reject(words, { vouched }), () => approve({ comment: words, asIs: true, vouched }), () => stopPlay(t.f, REF, { comment: words, vouched })]) expect(act).toThrow("a person's to decide");
  } finally {
    delete process.env.GW_STAGE;
  }
  expect(state()).toEqual([...NOTHING]);
});

const REPLIES = [
  ...UNREAD, `${CUT}, 2: Riley Novak, riley@acme.example, active`, "1 champions, 2: Riley Novak, riley@acme.example, active", "1 yes, 2: Riley Novak, riley@acme.example, active", "The wait is too long and 2: Riley Novak, riley@acme.example, active",
  "Cut the wait, Riley Novak, riley@acme.example, active", "Riley Novak riley@acme.example", "cut the wait 2 riley @ acme.example", "all as recommended, 2: Riley Novak, riley@acme.example, active, and cut the wait", `${LONG}. 2: ${RILEY}`, `2: ${RILEY}. ${LONG}`, `2: ${RILEY}; ${LONG}`,
  // Reasons in seven languages, before and behind it.
  "Die Wartezeit ist zu lang, 2: Riley Novak, riley@acme.example, active", "Le délai est trop long, 2 : Riley Novak, riley@acme.example, active", "La espera es demasiado larga y 2: Riley Novak, riley@acme.example, active", "A espera é longa demais, 2: Riley Novak, riley@acme.example, active",
  "待ち時間が長すぎます。2：Riley Novak、riley@acme.example、active", "等待时间太长，2：Riley Novak，riley@acme.example，active", "Срок слишком долгий, 2: Riley Novak, riley@acme.example, active", "2: Riley Novak, riley@acme.example, active 待ち時間が長すぎます",
];
test("an address in any reason or half-read answer is never saved without that yes, and no command repeats it", () => {
  for (const line of REPLIES) {
    for (const [verb, act] of [["reject", (more: Partial<GateDecision>) => reject(line, more)], ["approve", (more: Partial<GateDecision>) => approve({ comment: line, ...more })]] as const) {
      again();
      let refused = "";
      try { readBy(() => act({})); } catch (e) { refused = (e as Error).message; }
      const list = loadReps(t.f, "acme").reps.length > 0;
      // Read whole as an answer, an approval puts them on the client's list.
      expect([verb, line, refused !== "" || (verb === "approve" && list), ADDRESSED.test(committed()), ADDRESSED.test(commands(refused))]).toEqual([verb, line, true, false, false]);
      if (verb === "approve") continue;
      expect([line, loadApproval(t.f, REF, "A")]).toEqual([line, null]);
      if (refused.includes("only says who")) continue;
      for (const x of linesOf(line).filter((x) => ADDRESSED.test(x))) expect(refused).toContain(`"${x}"`);
      act({ vouched: { address: [line] } });
      expect(loadApproval(t.f, REF, "A")?.comment).toBe(line);
    }
  }
});

test("thirty reasons with an address of the client's own: one yes, and each is kept as typed", () => {
  const forms = ["1: champions, alerts to ADDR, 2: none", "1: champions, alerts to ADDR", "Send alerts to ADDR instead of the owner", "2: hold them, and tell ADDR", "alerts to ADDR; 1: champions", `${CUT}; copy ADDR on every one`, "Use ADDR as the sender, not a rep", "1 champions, 2 none, ADDR gets the errors", "The digest goes to ADDR, who reads it on Mondays", "ADDR"];
  const cases = forms.flatMap((x) => ["ops@acme.example", "Sales.Ops+gw@acme.example", "ops＠acme.example"].map((a) => x.replace("ADDR", a)));
  expect(cases).toHaveLength(30);
  for (const words of cases) {
    again();
    let e: unknown;
    try { reject(words); } catch (x) { e = x; }
    expect([words, e instanceof AddressError]).toEqual([words, true]);
    expect(state()).toEqual([...NOTHING]);
    reject(words, { vouched: { address: (e as AddressError).lines } });
    expect(loadApproval(t.f, REF, "A")?.comment).toBe(words);
    expect(loadApproval(t.f, REF, "A")?.sentBack?.asIs).toBeUndefined();
    expect(committed()).toContain(words.split("; ")[0]!);
  }
  // On an approval too, and the yes says nothing of the gate: a line that is more than an answer is still asked about.
  again();
  const both = "1: champions, alerts to ops@acme.example\n2: hold-their-accounts";
  expect(saysOf(() => approve({ comment: both }))).toContain("has an email address");
  const vouched = { address: ["1: champions, alerts to ops@acme.example"] };
  expect(saysOf(() => approve({ comment: both, vouched }))).toContain("Nothing was approved yet: Build would be told exactly this, in your words");
  expect(state()).toEqual([...NOTHING]);
  approveShown(t.f, REF, { by: "dana", comment: both, asIs: true, vouched });
  expect(loadApproval(t.f, REF, "A")).toMatchObject({ decision: "approved", comment: both });
});

/** What a person says at the terminal, one reply for each question gw asks there. */
const terminal = (replies: string[], seen: string[]) => ({ tty: true, print: (l: string) => void seen.push(l), ask: () => ({ question: async (q: string) => (seen.push(q), replies.shift() ?? ""), close: () => {} }) });

test("the yes to an address says nothing of the gate: a wait, a stop or a no beside it is asked about as if it held none", async () => {
  const answers = "1: champions\n2: hold-their-accounts";
  for (const words of ["not yet, ask riley@acme.example first", "wait for riley@acme.example to confirm", "don't build this before riley@acme.example agrees", "stop, riley@acme.example has to see it"]) {
    again();
    const seen: string[] = [];
    const run = (address: readonly string[]) => approve({ comment: `${words}\n${answers}`, vouched: { address } });
    const refused = await askingOfAddresses(run, terminal(["y"], seen)).then(() => "", (e: Error) => e.message);
    expect([words, seen.filter((x) => x.includes("[y/N]")).length, refused.includes("isn't a plain yes"), refused.includes(words.split(" riley")[0]!), ADDRESSED.test(commands(refused)), state()]).toEqual([words, 1, true, true, false, [...NOTHING]]);
  }
  // In the popup it is shown again after that yes, and is on the approval when they approve all the same.
  again();
  const words = "not yet, ask riley@acme.example first";
  const said = await popup([`${words}; 1: champions; 2: hold-their-accounts`, "y"]);
  expect(said).toContain("isn't a plain yes");
  expect(state()).toEqual([...NOTHING]);
  expect(await popup([`${words}; 1: champions; 2: hold-their-accounts`, "y", "approve", "approve"])).toContain("Approved Gate A");
  expect(loadApproval(t.f, REF, "A")?.comment).toContain(words);
  // Gate B reads its words by the same rule.
  again();
  approveShown(t.f, REF, { by: "dana", comment: "1: champions; 2: hold-their-accounts" });
  confirm([0, "Riley Novak, riley@acme.example, active"]);
  for (const x of GATE_ARTIFACTS.B) if (!/^(?:audit|build|snapshot)\./.test(x)) writeFileSync(join(dir(), x), x.endsWith(".json") ? "{}\n" : "# Checked\n");
  writeFileSync(join(dir(), "verification.json"), JSON.stringify({ snapshotId: "snap-1", verdicts: [{ id: "A1", status: "passed", evidence: "40 of 40 rows matched" }] }));
  writeSignedRecord(t.f, join(dir(), "snapshot.json"), "snapshot.json", { play: "acme/p-01", workflowId: "wf_1", snapshotId: "snap-1", takenAt: "2026-12-25T00:00:00.000Z", estimatedCredits: null });
  savePlay(t.f, auditedPlay(t.f, { ...play(), stage: "gate_b", status: "gate" }));
  expect(saysOf(() => decideGate(t.f, REF, { gate: "B", decision: "approved", by: "dana", comment: words, vouched: { address: [words] } }))).toContain("isn't a plain yes");
  expect(loadApproval(t.f, REF, "B")).toBeNull();
});

test("no flag is the yes to an address, whoever types it", () => {
  const line = "Too early, 2: Riley Novak, riley@acme.example, active";
  for (const command of [`gw approve acme/p-01 --gate A --no-run --comment "${line}"`, `gw reject acme/p-01 --gate A --no-run --comment "${line}"`, `gw stop acme/p-01 --comment "${line}"`, `gw answer acme/p-01 reading "${line}"`, `gw inbox ack waiting:acme/p-01 --reason "${line}"`]) {
    const out = type(`${command} --as-is`).replace(/\s+/g, " ");
    expect([command, /has an email address|--as-is approves|[Uu]nknown (?:flag|option)[^.]*as-is|doesn't take --as-is|--as-is isn't/.test(out), state(), /--as-is|--confirm/.test(commands(type(command)).replace(/gw approve[^\n]*/g, ""))]).toEqual([command, true, [...NOTHING], false]);
  }
  expect(existsSync(join(clientDir(t.f, "acme"), "inbox-acks.json"))).toBe(false);
});

test("a reason of their own is shown back with its address named, and that one yes is about both", async () => {
  // Without past results there is a reason to give at Gate A.
  rmSync(join(clientDir(t.f, "acme"), "gold"), { recursive: true, force: true });
  list(FOUND);
  const { hash } = reviewGate(t.f, REF, "A");
  const words = "No list of past results yet, riley@acme.example has it";
  const run = (more: Partial<GateDecision> = {}) => approve({ expectedArtifactHash: hash, comment: "1: champions; 2: hold-their-accounts", waiveGold: words, ...more });
  let back: unknown;
  try { run(); } catch (e) { back = e; }
  expect(back).toBeInstanceOf(ReasonShown);
  const { shown, yes, message } = back as ReasonShown;
  expect(shown.replace(/\s+/g, " ")).toContain("It holds an email address, which is saved with it in the play's history, and that goes to git.");
  expect(ADDRESSED.test(commands(message))).toBe(false);
  expect(state()).toEqual([...NOTHING]);
  const confirmed = yes!.confirmed as string;
  // Other words or another address need another yes, and a stage's agent has none to give.
  for (const other of [`${words}.`, words.replace("riley", "zoe")]) expect(() => run({ waiveGold: other, confirmed })).toThrow("Nothing was approved yet");
  process.env.GW_STAGE = "plan";
  try { expect(() => run({ confirmed })).toThrow("a person's to decide"); } finally { delete process.env.GW_STAGE; }
  expect(state()).toEqual([...NOTHING]);
  expect(() => run({ waiveGold: "No list of past results yet, <the same address> has it", confirmed })).toThrow("is a blank to fill in");
  run({ confirmed });
  expect(loadApproval(t.f, REF, "A")).toMatchObject({ decision: "approved", waiveGold: words });
});

test("the board asks about an address on its own Enter, and a no or Esc leaves the words in the box", async () => {
  const words = "not yet, ask riley@acme.example first";
  const s = await testRender(() => createComponent(App, { factory: t.f, refreshMs: 60_000, links: false, actions: { kick: () => {}, retry: () => {}, quit: () => {} } } as never), { width: 230, height: 90 });
  const draw = async () => { for (let i = 0; i < 3; i++) await s.renderOnce(); return s.captureCharFrame().replace(/[│┃]/g, " ").replace(/\s+/g, " "); };
  const esc = async () => { s.mockInput.pressEscape(); await Bun.sleep(80); return draw(); };
  try {
    await draw();
    for (const [key, open] of [["a", "Approve"], ["x", "Gate A"]] as const) {
      s.mockInput.pressKey(key);
      expect(await draw()).toContain(open);
      await s.mockInput.typeText(words);
      s.mockInput.pressEnter();
      expect(await draw()).toContain("Keep the address?");
      // Another Enter with nothing typed is no answer either.
      s.mockInput.pressEnter();
      expect(await draw()).toContain("Keep the address?");
      await s.mockInput.typeText("no");
      s.mockInput.pressEnter();
      const no = await draw();
      expect([key, no.includes("Keep the address?"), no.includes("Nothing was saved"), no.includes(`${words}`)]).toEqual([key, false, true, true]);
      s.mockInput.pressEnter();
      expect(await draw()).toContain("Keep the address?");
      const left = await esc();
      // The question's own text quotes them, so it has to be gone too.
      expect([key, left.includes("Keep the address?"), left.includes("Nothing was saved. If"), left.includes(words)]).toEqual([key, false, true, true]);
      expect(state()).toEqual([...NOTHING]);
      await esc();
    }
    // A yes on the approval, and the wait beside it is asked about next.
    s.mockInput.pressKey("a");
    await draw();
    await s.mockInput.typeText(`${words}; 1: champions; 2: hold-their-accounts`);
    s.mockInput.pressEnter();
    await draw();
    await s.mockInput.typeText("yes");
    s.mockInput.pressEnter();
    expect(await draw()).toContain("isn't a plain yes");
    expect(state()).toEqual([...NOTHING]);
  } finally {
    s.renderer.destroy();
  }
});

test("a correction of the reading with an address is asked about first and written once", async () => {
  const text = "It is for the AEs, ask riley@acme.example";
  const files = () => ["questions.json", "questions.md"].map((x) => readFileSync(join(dir(), x), "utf8"));
  const before = files();
  for (let i = 0; i < 2; i++) expect(() => correctReading(t.f, REF, text)).toThrow("has an email address");
  expect(files()).toEqual(before);
  await askingOfAddresses((address) => correctReading(t.f, REF, text, { address }), terminal(["y"], []));
  expect(loadApproval(t.f, REF, "A")).toMatchObject({ decision: "rejected", comment: `Reading correction: ${text}` });
  expect(files()[0]!.split("riley@acme.example")).toHaveLength(2);
});

test("an address broken at its sign is asked about, and a rep's address on record elsewhere stays a rep's", async () => {
  for (const words of ["Too long, ask riley@\nacme.example", "Too long, ask riley@;acme.example", "Too long, ask riley@ ; acme.example", "Too long, ask riley\n@acme.example"]) {
    again();
    const refused = saysOf(() => reject(words));
    expect([words, refused.includes("has an email address"), /riley\s*@/.test(commands(refused)), loadApproval(t.f, REF, "A")]).toEqual([words, true, false, null]);
    expect(saysOf(() => approve({ comment: `${words}\n1: champions` }))).toContain("has an email address");
    reject(words, { vouched: { address: [words] } });
    expect(loadApproval(t.f, REF, "A")?.decision).toBe("rejected");
  }
  // gw client decide writes to decisions.jsonl, and a person may paste one into the settings: only the rep list says whose it is.
  again();
  confirm([0, "Riley Novak, riley@acme.example, active"]);
  decide(t.f, "acme", { key: "outreach.sequencer", value: "ask riley@acme.example or zoe@acme.example" });
  writeFileSync(join(clientDir(t.f, "acme"), "CLAUDE.md"), "Ask riley@acme.example\n");
  expect(() => reject("Too long, ask riley@acme.example")).toThrow("has an email address");
  rmSync(join(clientDir(t.f, "acme"), "CLAUDE.md"));
  expect(() => reject("Too long, ask zoe@acme.example")).toThrow("has an email address");
});

test("after a no in the popup, everything typed is shown again", async () => {
  const said = await popup(["1: champions; not yet, ask riley@acme.example first; 2: hold-their-accounts", "n"]);
  expect(said).toContain('Your words, not saved: "1: champions; not yet, ask riley@acme.example first; 2: hold-their-accounts"');
  expect(state()).toEqual([...NOTHING]);
});

test("an address that already stands in the plan or the client's settings needs no yes", () => {
  const words = "Send alerts to ops@acme.example instead of the owner";
  for (const path of [join(dir(), "plan.md"), join(clientDir(t.f, "acme"), "CLAUDE.md")]) {
    again();
    const was = existsSync(path) ? readFileSync(path, "utf8") : "";
    writeFileSync(path, `${was}\nAlerts go to Ops@acme.example.\n`);
    reject(words);
    expect(loadApproval(t.f, REF, "A")?.comment).toBe(words);
    writeFileSync(path, was);
  }
  // Another one on the same line still does.
  again();
  writeFileSync(join(dir(), "plan.md"), `${readFileSync(join(dir(), "plan.md"), "utf8")}\nAlerts go to ops@acme.example.\n`);
  expect(() => reject(`${words}, and to riley@acme.example`)).toThrow("has an email address");
});

test("answers and nothing else are read as before: an approval puts the rep on the list, a rejection leaves them out and says so", () => {
  const told: string[] = [];
  const who = `2: ${OWNERS.map((o, i) => `${o} = ${active(i)}`).join(" | ")}`;
  const report = (l: string) => void told.push(l);
  expect(saysOf(() => reject(who))).toContain(`Nothing was rejected: "${who}" only says who the client's reps are`);
  reject(`1: champions\n${who}`, { report });
  expect(loadApproval(t.f, REF, "A")).toMatchObject({ decision: "rejected", comment: "1: champions" });
  expect(told.join("\n")).toContain(`Left out of the rejection, because it only says who a rep is: "${who}". It isn't saved anywhere`);
  expect(committed()).not.toMatch(/Novak|ana@/);
  // A reason on a line of its own beside it is more than an answer.
  again();
  expect(saysOf(() => reject(`${who}\n${LONG}`))).toContain("has an email address");
  readBy(() => approve({ comment: `1: champions\n${who}`, asIs: true }));
  expect(loadApproval(t.f, REF, "A")?.comment).toBe("1: champions\n2: use-the-list");
  expect(loadReps(t.f, "acme").reps.map((r) => r.email)).toContain("ana@acme.example");
  expect(committed()).not.toMatch(/Novak|ana@/);
  // Its words in a refusal: a command leaves a blank for the address, and saves nothing with it left in.
  again();
  const refused = saysOf(() => approve({ comment: `2: ${OWNERS[0]} = Riley Novak, riley@acme.example, active\n1: ?` }));
  expect([ADDRESSED.test(commands(refused)), state()]).toEqual([false, [...NOTHING]]);
  expect(() => reject("Send it to <the same address>, it is too long")).toThrow("is a blank to fill in");
});

test("the same rule for a stop, a reopening, an answer and a correction, and for the command a cut-off rejection prints", async () => {
  const line = "Too early, 2: Riley Novak, riley@acme.example, active";
  expect(() => stopPlay(t.f, REF, { comment: line })).toThrow(/gw stop acme\/p-01 --comment "<the same words>"$/);
  expect(() => correctReading(t.f, REF, `It is for the AEs, ask riley@acme.example`)).toThrow(/gw answer acme\/p-01 reading "<the same words>"$/);
  const waiting = listInbox(t.f, { client: "acme" }).find((x) => x.key === "waiting:acme/p-01")!;
  expect(() => acknowledge(t.f, waiting, line)).toThrow(/gw inbox ack waiting:acme\/p-01 --reason "<the same words>"$/);
  // A snooze keeps how long, so the same command does the same.
  expect(type(`gw inbox snooze waiting:acme/p-01 --for 3d --reason "${line}"`).replace(/\s+/g, " ")).toContain('gw inbox snooze waiting:acme/p-01 --reason "<the same words>" --for 3d');
  expect(existsSync(join(clientDir(t.f, "acme"), "inbox-acks.json"))).toBe(false);
  expect(acknowledge(t.f, waiting, line, { vouched: { address: [line] } }).reason).toBe(line);
  expect(play()).toMatchObject({ stage: "gate_a", status: "gate" });
  expect(type(`gw stop acme/p-01 --comment "${line}"`)).toContain("wasn't stopped");
  stopPlay(t.f, REF, { comment: line, vouched: { address: [line] } });
  expect(committed()).toContain(line);
  again();
  stopPlay(t.f, REF, { comment: "Waiting for the client's answer" });
  const q = loadQuestions(t.f, REF)!.questions[0]!;
  const answer = (vouched = {}) => answerQuestion(t.f, REF, q.id, "The owners riley@acme.example knows", { expect: questionPrint(q), vouched, report: () => {} });
  expect(() => answer()).toThrow(new RegExp(`gw answer acme/p-01 ${q.id} "<the same words>"$`));
  expect(committed()).not.toMatch(ADDRESSED);
  answer({ address: ["The owners riley@acme.example knows"] });
  expect(loadQuestions(t.f, REF)!.questions[0]!.answer).toBe("The owners riley@acme.example knows");
  // gw was stopped between the record and the move: the same decision again, with a blank where the address was.
  again();
  const before = readFileSync(join(dir(), "state.json"), "utf8");
  reject(line, { vouched: { address: [line] } });
  writeFileSync(join(dir(), "state.json"), before);
  expect(pickUpStep(t.f, play())?.command).toBe('gw reject acme/p-01 --gate A --comment "Too early, 2: Riley Novak, <the same address>, active"');
  // Past Gate A nothing is asked, but what a reopening says is read where the question is asked again.
  again();
  approveShown(t.f, REF, { by: "dana", comment: "1: champions; 2: hold-their-accounts" });
  savePlay(t.f, { ...play(), status: "blocked" });
  const reopen = (more = {}) => reopenGate(t.f, REF, { gate: "A", comment: line, ...more });
  expect(() => reopen()).toThrow(/gw reopen acme\/p-01 --gate A --comment "<the same words>"$/);
  expect(committed()).not.toMatch(ADDRESSED);
  expect(() => reopen({ asIs: true })).toThrow("--as-is goes with --approve");
  expect(() => reopen({ asIs: true, approve: true })).toThrow("has an email address");
  reopen({ vouched: { address: [line] } });
  expect(loadApproval(t.f, REF, "A")?.comment).toEndWith(line);
  // Gate B, and a stop after it: an address beside an owner's ID, or of somebody on the list, is still a rep's.
  again();
  confirm([0, `Riley Novak, riley@acme.example, active`]);
  for (const x of GATE_ARTIFACTS.B) writeFileSync(join(dir(), x), x.endsWith(".json") ? "{}\n" : "# Checked\n");
  savePlay(t.f, { ...play(), stage: "gate_b" });
  const atB = (comment: string) => decideGate(t.f, REF, { gate: "B", decision: "rejected", by: "dana", comment });
  for (const words of ["Riley (riley@acme.example) got none of the rows", `${OWNERS[1]} is zoe@acme.example, their rows were held`]) expect(() => atB(words)).toThrow("deal owners");
  expect(committed()).not.toMatch(ADDRESSED);
  atB("Send alerts to ops@acme.example instead of the owner");
  expect(loadApproval(t.f, REF, "B")?.comment).toContain("ops@acme.example");
});

/** The play where Audit stopped on two findings for a person. */
function atAudit(): void {
  builtPlay(t.f, play());
  writeFileSync(join(dir(), "audit.md"), "# Audit\n");
  savePlay(t.f, { ...play(), stage: "audit", status: "manual", statusMessage: "Needs a human", attempts: [{ stage: "audit", attempt: 1, startedAt: "2026-12-25T00:00:00Z", endedAt: "2026-12-25T00:01:00Z", runner: "scripted", errors: [], outcome: "success" }] });
  writeFileSync(join(dir(), "verification.json"), JSON.stringify({ snapshotId: "snap_1", verdicts: [{ id: "A1", status: "passed", evidence: "run 1" }] }));
  writeFileSync(join(dir(), "audit.json"), JSON.stringify({ verdict: "changes_requested", findings: [{ area: "safety", severity: "needs_human", finding: "who gets the alerts" }, { area: "style", severity: "needs_human", finding: "pick the sender" }] }));
}
/** The play past Gate A, with a to-do whose value it still waits for. */
function withTodo(): void {
  savePlay(t.f, { ...play(), stage: "build", status: "blocked" });
  writeSignedRecord(t.f, join(dir(), "setup.json"), "setup.json", { appliedAt: "2026-12-25T00:00:00Z", fields: {}, audiences: {}, records: {}, external: [{ key: "slack.alerts", what: "The address the alerts go to", neededBy: "publish", status: "pending", value: null }] });
}

test.each<[string, string, () => void, (words: string, address?: readonly string[]) => unknown, () => unknown]>([
  ["gw accept", "accept", atAudit, (comment, address) => acceptFindings(t.f, REF, { comment, by: "dana", vouched: { address } }), () => [play().stage, play().status]],
  ["gw accept --fix", "accept acme/p-01 --fix F1", atAudit, (comment, address) => acceptFindings(t.f, REF, { comment, fix: ["f1"], by: "dana", vouched: { address } }), () => [play().stage, play().status]],
  ["gw todo done", "todo done acme/p-01 slack.alerts", withTodo, (value, address) => recordPersonTodoDone(t.f, REF, "slack.alerts", { value, by: "dana", vouched: { address } }), () => play().status],
])("%s asks once about a rep's address, saves nothing before the yes, and keeps the words after it", async (_, command, there, run, at) => {
  everyone();
  there();
  const before = [at(), readEvents(t.f, REF).length];
  const typed = "Send them to ana@acme.example";
  const refused = saysOf(() => run(typed));
  for (const x of ["nothing was saved", "it names one of acme's deal owners", `gw ${command}`]) expect(refused).toContain(x);
  expect(commands(refused)).not.toContain("@");
  const seen: string[] = [];
  expect(await askingOfAddresses((address) => run(typed, address), terminal(["n"], seen))).toBeNull();
  expect([at(), readEvents(t.f, REF).length, committed().includes("ana@acme.example")]).toEqual([...before, false]);
  seen.length = 0;
  expect(await askingOfAddresses((address) => run(typed, address), terminal(["y"], seen))).not.toBeNull();
  expect(seen.filter((x) => x.includes("[y/N]"))).toEqual(["Does the address belong there, and in git with the play? [y/N] › "]);
  expect(committed()).toContain(typed);
  // One of nobody on the list is saved as typed.
  again();
  everyone();
  there();
  run("ops@acme.example takes the alerts");
  expect(committed()).toContain("ops@acme.example takes the alerts");
});

test("a client's decision or standard with an address: nothing is saved without the person's yes, and what stands beside no rep is saved as typed", async () => {
  const kept = () => [decisionLog(t.f, "acme").length, loadStandards(t.f, "acme").length];
  const none = kept();
  // The question about the reps is open in the play that waits, so any address may be the answer to it.
  for (const command of [`gw client decide acme alerts.to "Riley is riley@acme.example"`, `gw client decide acme alerts.to "Riley" --note "riley@acme.example"`, `gw client standard acme alerts.rule --rule "Send alerts to riley＠acme.example"`]) {
    const said = type(command).replace(/\s+/g, " ");
    for (const x of ["nothing was saved", "is open", "acme/p-01, question 2", "in acme's settings, which every stage reads and which go to git"]) expect([command, said.includes(x) || x]).toEqual([command, true]);
    expect(commands(said)).not.toMatch(/riley[@＠]/);
    expect(kept()).toEqual(none);
  }
  // A standard never holds an ordinary address, so nobody is asked about one: a yes would change nothing.
  expect(type(`gw client standard acme alerts.rule --rule "Send alerts to riley@acme.example"`).replace(/\s+/g, " ")).toContain("a client's rules never hold one");
  expect(kept()).toEqual(none);
  expect(type(`gw client standard acme alerts.rule --rule "Send alerts to riley＠acme.example" --golden "companies:7=excluded"`).replace(/\s+/g, " ")).toContain(`gw client standard acme alerts.rule --rule "<the same words>" --golden "companies:7=excluded"`);
  expect(type(`gw client decide acme alerts.to "Send them to <the same address>"`)).toContain("is a blank to fill in");
  // The yes is asked once, about the settings, and only a person at a terminal gives it.
  const seen: string[] = [];
  const o = { nothing: "alerts.to wasn't decided", again: "gw client decide acme alerts.to" };
  const run = (address: readonly string[]) => (refuseClientAddresses(t.f, "acme", ["Riley is riley@acme.example"], { ...o, vouched: { address } }), "kept");
  expect(await askingOfAddresses(run, terminal(["n"], seen))).toBeNull();
  expect(seen.join(" ")).toContain("Nothing was saved. If it says who a rep is");
  seen.length = 0;
  expect(await askingOfAddresses(run, terminal(["y"], seen))).toBe("kept");
  expect(seen.filter((x) => x.includes("[y/N]"))).toEqual(["Does the address belong there, and in git with acme's settings? [y/N] › "]);
  // With nobody left to ask about, only an address of the list, or beside an owner's ID, is asked about.
  everyone();
  followReps(t.f, REF);
  type(`gw client decide acme alerts.to "Send them to ops@acme.example"`);
  type(`gw client standard acme alerts.rule --rule "Riley Novak gets no alerts"`);
  expect([decisionLog(t.f, "acme").at(-1)?.value, loadStandards(t.f, "acme").find((x) => x.key === "alerts.rule")?.rule]).toEqual(["Send them to ops@acme.example", "Riley Novak gets no alerts"]);
  for (const words of ["Send them to Ana@acme.example", `${OWNERS[2]} is zoe@acme.example`]) expect(type(`gw client decide acme alerts.to "${words}"`).replace(/\s+/g, " ")).toContain("deal owners");
  expect(decisionLog(t.f, "acme").at(-1)?.value).toBe("Send them to ops@acme.example");
});

test("research's proposed standards ask about an address too, and nothing is accepted before the yes", async () => {
  const proposed = join(clientDir(t.f, "acme"), "standards.proposed.json");
  const before = loadStandards(t.f, "acme");
  for (const [rule, says] of [["Send alerts to riley@acme.example", "a client's rules never hold one"], ["Send alerts to riley＠acme.example", "gw client standards acme --accept"]] as const) {
    writeFileSync(proposed, JSON.stringify({ standards: [{ key: "alerts.rule", rule }] }));
    const said = type("gw client standards acme --accept").replace(/\s+/g, " ");
    for (const x of ["Nothing was accepted", "email address", says]) expect([rule, said.includes(x) || x]).toEqual([rule, true]);
    expect([loadStandards(t.f, "acme"), existsSync(proposed)]).toEqual([before, true]);
  }
  const accept = (address: readonly string[]) => acceptProposedStandards(t.f, "acme", "dana", undefined, (texts) => refuseClientAddresses(t.f, "acme", texts, { nothing: "Nothing was accepted", again: "gw client standards acme --accept", vouched: { address } }));
  expect(await askingOfAddresses(accept, terminal(["n"], []))).toBeNull();
  expect(loadStandards(t.f, "acme")).toEqual(before);
  expect((await askingOfAddresses(accept, terminal(["y"], [])))?.map((x) => x.key)).toEqual(["alerts.rule"]);
});

test("more than one play waiting with the question: each is named, and every owner they ask about is in the command", () => {
  const more = (n: number) => {
    for (let i = 2; i <= n; i++) {
      cpSync(dir(), join(dir(), "..", `p-0${i}`), { recursive: true });
      savePlay(t.f, { ...play(), id: `p-0${i}` });
    }
    return saysOf(() => refuseClientAddresses(t.f, "acme", ["Riley is riley@acme.example"], { nothing: "alerts.to wasn't decided", again: "gw client decide acme alerts.to" }));
  };
  expect(more(2)).toContain("(acme/p-01, question 2; acme/p-02, question 2) is open");
  // One asks about an owner the other doesn't.
  const other = join(dir(), "..", "p-02", "prereqs.json");
  writeFileSync(other, readFileSync(other, "utf8").replaceAll(OWNERS[0]!, "005SIM000000199AAA"));
  const said = more(1);
  for (const owner of [...OWNERS, "005SIM000000199AAA"]) expect(said).toContain(owner);
  expect(more(5)).toContain("; and 2 more) is open");
});

/**
 * Every flag of the commands that keep a person's words in git, with an address in the shape the flag takes. `says`: the
 * refusal of a flag that takes only gw's own ids. A flag that isn't here fails the test: add it, with a value it would take.
 */
const RILEY_AT = "riley@acme.example";
/** Past Gate A the question is answered: an address is a rep's when it is on the client's list. */
const ANA_AT = "ana@acme.example";
const listed = (there: () => void) => () => { everyone(); there(); };
const NEVER = "a client's rules never hold one";
/** Refused at Gate A before anything is read. */
const AT_B = "applies only to approv";
const FLAGS: Record<string, { there?: () => void; line: (flags: string) => string; flags: Record<string, { value: string; says?: string }> }> = {
  "client standard": {
    line: (flags) => `gw client standard acme alerts.rule${flags.includes("--rule") ? "" : ' --rule "Send alerts to the owner"'}${flags}`,
    flags: {
      rule: { value: `Send alerts to ${RILEY_AT}`, says: NEVER }, impl: { value: `to ${RILEY_AT}`, says: NEVER }, golden: { value: `companies:7=goes to ${RILEY_AT}`, says: NEVER },
      "requires-input": { value: `t_abc123:Owner email=${RILEY_AT}`, says: NEVER }, "requires-input-regex": { value: `t_abc123:Owner email=${RILEY_AT}`, says: NEVER },
      precedes: { value: `t_abc123 before ${RILEY_AT}`, says: NEVER }, "write-switch": { value: `wf_crmsave:${RILEY_AT}=true`, says: NEVER }, uses: { value: RILEY_AT, says: NEVER },
    },
  },
  "client decide": { line: (flags) => `gw client decide acme alerts.to "Riley"${flags}`, flags: { note: { value: `Riley is ${RILEY_AT}` }, entity: { value: RILEY_AT } } },
  accept: { there: listed(atAudit), line: (flags) => `gw accept acme/p-01 --no-run${flags.includes("--comment") ? "" : ' --comment "Send the alerts to the owner"'}${flags}`, flags: { comment: { value: `Send them to ${ANA_AT}` }, fix: { value: ANA_AT, says: "isn't one" } } },
  "todo done": { there: listed(withTodo), line: (flags) => `gw todo done acme/p-01 slack.alerts${flags}`, flags: { value: { value: `Ana is ${ANA_AT}` } } },
  approve: {
    line: (flags) => `gw approve acme/p-01 --no-run${flags.includes("--gate") ? "" : " --gate A"}${flags.includes("--comment") ? "" : ' --comment "1: champions; 2: hold-their-accounts"'}${flags}`,
    flags: {
      gate: { value: RILEY_AT }, comment: { value: `Build it, and tell ${RILEY_AT}` }, "waive-field-budget": { value: `${RILEY_AT} said so` }, "waive-field-map": { value: `${RILEY_AT} said so` }, "waive-gold": { value: `${RILEY_AT} said so` },
      "accept-unverified": { value: `${RILEY_AT} said so`, says: AT_B }, "accept-failed": { value: `${RILEY_AT} said so`, says: AT_B }, confirm: { value: RILEY_AT }, expect: { value: RILEY_AT }, "max-fanout": { value: RILEY_AT },
      "allow-table": { value: RILEY_AT }, "ack-live": { value: RILEY_AT, says: AT_B }, "ack-todo": { value: RILEY_AT }, "update-audience": { value: RILEY_AT }, "without-list": { value: RILEY_AT, says: "no saved opt-out list by that name" },
    },
  },
};
/** All that the client and its plays keep, but for gw's scratch and the private list. */
const inGit = () => spawnSync("grep", ["-rhoiE", "(riley|ana) ?[@＠][^\"]*", clientDir(t.f, "acme"), join(t.f.root, "plays"), "--exclude-dir=.greenware", "--exclude-dir=reps"], { encoding: "utf8" }).stdout;

test.each(Object.keys(FLAGS))("gw %s: no flag it takes saves an address unasked", (command) => {
  const { there, line, flags } = FLAGS[command]!;
  const spec = SPECS[command]!;
  expect(Object.keys(flags).sort()).toEqual([...(spec.value ?? []), ...(spec.int ?? []), ...(spec.repeatable ?? [])].sort());
  there?.();
  for (const [flag, { value, says = "email address" }] of Object.entries(flags)) {
    const out = type(line(` --${flag} "${value}"`));
    const said = out.replace(/\s+/g, " ");
    expect([flag, inGit(), CODES.has(flag) || said.includes(says) || said]).toEqual([flag, "", true]);
    if (!CODES.has(flag)) expect([flag, commands(out).includes("@")]).toEqual([flag, false]);
  }
});

test("a flag that is added later is read for an address before anybody lists it", () => {
  const vouched = { typed: [["added-later", `Riley is ${RILEY_AT}`]] as const };
  const o = { nothing: "Nothing was saved", again: "gw", vouched };
  expect(() => refuseClientAddresses(t.f, "acme", [], o)).toThrow("has an email address");
  expect(() => approve({ comment: "1: champions; 2: hold-their-accounts", vouched })).toThrow("has an email address");
  expect(() => reject(CUT, { vouched })).toThrow("has an email address");
  everyone();
  vouched.typed = [["added-later", "Send them to ana@acme.example"]] as never;
  atAudit();
  expect(() => acceptFindings(t.f, REF, { comment: "Send the alerts to the owner", by: "dana", vouched })).toThrow("has an email address");
  withTodo();
  expect(() => recordPersonTodoDone(t.f, REF, "slack.alerts", { value: "the owner", by: "dana", vouched })).toThrow("has an email address");
});

test("whatever is typed: no address reaches a file that git takes without the person's yes, and no word is lost unseen", () => {
  let seed = 793;
  const next = (n: number) => ((seed = (seed * 48271) % 2147483647) >>> 7) % n;
  const one = <T,>(all: readonly T[]): T => all[next(all.length)]!;
  const PARTS = [
    () => one(["1: champions", "1 yes", "1: everyone", "all as recommended", "rest as recommended", "1. champions"]),
    () => one([CUT, "The wait is too long", "待ち時間が長すぎます", "Срок слишком долгий", "Die Wartezeit ist zu lang", "Make the message shorter"]),
    () => one(["2:", "2", "Q2:", `${OWNERS[0]} =`, "client-reps:", "", "2："]) + ` ${one(["Riley Novak", "riley", "Zoe Quist"])}${one([", ", " ", " <", " - "])}${one(["riley", "Zoe", "ops"])}${one(["@", "＠", " @ "])}${one(["acme.example", "mail.acme.example"])}${one([", active", "", ">", " active"])}`,
    () => `2: ${OWNERS.map((o, i) => `${o} = ${active(i)}`).join(" | ")}`,
    () => one(["alerts to ops@acme.example", "2: hold-their-accounts", "2: Zoe Quist, left"]),
  ];
  const SEP = ["; ", "\n", ", ", ". ", " and ", " "];
  const HELD = /(?:riley|zoe|ops|ana)\s*[@＠]/i;
  const seen = { kept: 0, refused: 0, left: 0 };
  for (let i = 0; i < 120; i++) {
    const words = Array.from({ length: 1 + next(4) }, () => one(PARTS)()).reduce((s, x) => `${s}${one(SEP)}${x}`);
    const approving = next(3) === 0;
    again();
    const told: string[] = [];
    let refused = "";
    try { readBy(() => (approving ? approve({ comment: words, asIs: next(2) === 0 && !HELD.test(words), report: (l) => void told.push(l) }) : reject(words, { report: (l) => void told.push(l) }))); } catch (e) { refused = (e as Error).message; }
    expect([words, HELD.test(committed()), HELD.test(commands(refused))]).toEqual([words, false, false]);
    const comment = loadApproval(t.f, REF, "A")?.comment ?? "";
    if (refused) {
      seen.refused++;
      expect([words, comment]).toEqual([words, ""]);
      continue;
    }
    // Each line is in the record, on the client's list as an answer about the reps, or shown as left out.
    for (const line of linesOf(words).filter((x) => !comment.includes(x))) {
      const listed = approving && loadReps(t.f, "acme").reps.length > 0 && comment.includes("use the client's list");
      if (!listed) seen.left++;
      expect([words, line, listed || told.join("\n").includes("Left out of the rejection")]).toEqual([words, line, true]);
    }
    seen.kept++;
  }
  // The mixes reach every way through.
  for (const n of Object.values(seen)) expect(n).toBeGreaterThan(0);
});

test("an answer to another question never lands on the reps, or the other way round", () => {
  // The other question keeps its number, whatever becomes of this one.
  for (const change of [() => confirm([0, active(0)]), everyone, () => list(FOUND)]) {
    change();
    followReps(t.f, REF);
    expect(gateDecisions(dir(), "workflow")[0]).toMatchObject({ name: "1", id: "watch-scope" });
  }
  // Where the reps came first, their going gives the others new numbers. An answer typed by the old ones is refused, with their words.
  const path = join(dir(), "prereqs.json");
  const raw = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...raw, decisions: [...raw.decisions].reverse() }));
  rmSync(join(dir(), ".greenware", "gate-preview"), { recursive: true });
  everyone();
  writeFileSync(path, JSON.stringify({ ...raw, decisions: [...raw.decisions].reverse() }));
  expect(() => readBy(() => approve({ comment: "1: champions; 2: everyone" }))).toThrow(`What you typed with it wasn't saved: "1: champions; 2: everyone"`);
  expect(loadApproval(t.f, REF, "A")).toBeNull();
  approve({ comment: "1: champions" });
  expect(ruledAtGateA(t.f, play()).get("watch-scope")).toContain("champions");
});

test("the question is left alone after an approval, for a stage, and while another gw has the play", async () => {
  confirm([0, active(0)]);
  const before = play();
  approveShown(t.f, REF, { by: "dana", comment: "all as recommended" });
  // gw was stopped before it applied the approval: the play still waits, and the approval is of this question.
  savePlay(t.f, before);
  const bound = gateHash(t.f, REF, "A");
  everyone();
  expect([followReps(t.f, REF), gateHash(t.f, REF, "A"), owners()?.length]).toEqual([false, bound, 5]);

  rmSync(join(dir(), "approvals", "A.json"));
  process.env.GW_STAGE = "build";
  try { expect(followReps(t.f, REF)).toBe(false); } finally { delete process.env.GW_STAGE; }
  writeFileSync(leasePath(t.f, REF), JSON.stringify({ runId: "other", pid: process.ppid, host: require("node:os").hostname(), startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() }));
  expect([followReps(t.f, REF), owners()?.length]).toEqual([false, 5]);
  rmSync(leasePath(t.f, REF));
  expect([followReps(t.f, REF), owners()]).toEqual([true, undefined]);
});

test("an approval gw was stopped in, given on a list that asks nothing, is finished as it was given", async () => {
  everyone();
  const { play: after, given, resumed } = await cutShort(t.f, REF, () => approveShown(t.f, REF, { by: "dana", comment: "all as recommended" }));
  expect(resumed).toEqual(given);
  expect(after).toMatchObject({ stage: "build" });
});

test("everything else the gate shows stays when the question changes, and the play says what it waits for", () => {
  noteAudienceChanges(t.f, play(), [{ id: "aud_1", name: "Customers", lines: ["Customers: 3 → 4 filters"], saved: { a: 1 }, reviewed: { a: 2 }, reach: ["acme/other"] } as never]);
  const audience = () => gateAList(t.f, play()).asks.filter((a) => a.kind === "audience").map((a) => a.text);
  const said = audience();
  expect(said).toHaveLength(1);
  writeFileSync(join(dir(), "plan.md"), readFileSync(join(dir(), "plan.md"), "utf8"));
  everyone();
  expect(audience()).toEqual(said);
  expect(readFileSync(join(dir(), "plan.md"), "utf8")).not.toContain(LEAD);
  expect(readFileSync(join(dir(), "needs-ruling.md"), "utf8")).not.toContain("deal owner");
  expect(play().statusMessage).toContain("needs a ruling");
  // With no question left there is no ruling to ask for.
  list(FOUND);
  followReps(t.f, REF);
  expect(readFileSync(join(dir(), "plan.md"), "utf8")).toContain(LEAD);
  const path = join(dir(), "prereqs.json");
  const raw = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...raw, decisions: raw.decisions.slice(1) }));
  everyone();
  expect(play().statusMessage).toStartWith("Gate A: review spec, contract and plan, then approve or reject");
  expect(readEvents(t.f, REF).map((e) => String(e.data.message)).filter((m) => m.includes("Gate A's question"))).toHaveLength(4);
  // Also where nothing told the play that the list changed: gw show reads it first.
  const listed = join(clientDir(t.f, "acme"), "reps", "reps.json");
  const full = readFileSync(listed, "utf8");
  list(FOUND);
  followReps(t.f, REF);
  expect(play().statusMessage).toStartWith("Gate A: the planner needs a ruling");
  writeFileSync(listed, full);
  expect(type("gw show acme/p-01").replace(/\s+/g, " ")).not.toContain("the planner needs a ruling");
  // Who they are stays on the client's list: the log says how many.
  expect(JSON.stringify(readEvents(t.f, REF))).not.toContain("Novak");
});

/** The Herdr popup, with these keys typed; `meanwhile` happens after it drew the gate and before the first one. */
async function popup(keys: string[], meanwhile = () => {}): Promise<string> {
  const log = console.log;
  const lines: string[] = [];
  let first = true;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    await gatesPopup(t.f, { asker: { question: async () => { if (first) meanwhile(); first = false; return keys.shift() ?? null; }, close() {} } });
  } finally {
    console.log = log;
  }
  return lines.join("\n").replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, " ");
}

test("the popup draws the question as the list has it, and shows back what was typed when the list changes under it", async () => {
  confirm([1, active(1)]);
  reviewGate(t.f, REF, "A");
  // Changed by something that doesn't tell the play, such as a list copied from another computer.
  list(FOUND, [{ ownerId: OWNERS[0]!, name: "Ana Novak", email: "ana@acme.example", status: "active", by: "dana", at: "2026-12-25T00:00:00.000Z" } as never]);
  const said = await popup(["1: champions", "approve"], everyone);
  expect(said).toContain("what these 5 owners have is held for review");
  expect(said).not.toContain(LEAD);
  expect(said).toContain('acme/p-01 changed while this popup was open, so nothing was decided. Open the gates popup again to review what is there now. Your words: "1: champions');
  expect(loadApproval(t.f, REF, "A")).toBeNull();
});

test("the popup approves what it drew when the list changed before it opened", async () => {
  list(FOUND, [{ ownerId: OWNERS[0]!, name: "Ana Novak", email: "ana@acme.example", status: "active", by: "dana", at: "2026-12-25T00:00:00.000Z" } as never]);
  expect(await popup(["all as recommended", "approve"])).toContain("Approved Gate A for acme/p-01");
  expect(ruledAtGateA(t.f, play()).get("client-reps")).toContain("Use the client's rep list as it is: 1 deal owner on it");
});

test("an answer the question doesn't offer now is said to be that, and never read as somebody's name", () => {
  const says = (comment: string) => { try { readBy(() => approve({ comment })); return "approved"; } catch (e) { return (e as Error).message; } };
  // Nobody can be handed anything, so there is no list to use.
  expect(says("1: everyone; 2: use-the-list")).toContain('acme\'s rep list hands work to nobody yet. Fill it in with gw client reps acme, or answer question 2 with who they are. To approve a play that hands nothing to anyone: "2: hold-their-accounts".');
  confirm([0, active(0)]);
  reviewGate(t.f, REF, "A");
  expect(says("1: everyone; 2: hold-their-accounts")).toContain('question 2 doesn\'t offer "hold-their-accounts" now, because acme\'s rep list changed. gw show acme/p-01 shows what it offers.');
  expect([loadApproval(t.f, REF, "A"), loadReps(t.f, "acme").reps.length]).toEqual([null, 1]);
});

test("a list that lost its owners keeps the question it had, and one where everybody left asks who takes over", () => {
  // The list's file is gone, so nothing says who owns the deals: the question still does.
  rmSync(join(clientDir(t.f, "acme"), "reps"), { recursive: true });
  followReps(t.f, REF);
  expect(owners()).toEqual(OWNERS);
  list(FOUND.slice(0, 1));
  confirm([0, "left, nobody takes over"]);
  expect(asked()).toMatchObject({ question: expect.stringContaining(`Who takes over from this deal owner, who left? Write "left, " and who takes over. ${OWNERS[0]} (30 won)`), pick: null });
  confirm([1, active(1)], [0, "left, Ben Novak takes over"]);
  expect(asked()).toBeUndefined();
  // None of it is the planner's to get right, so a next plan isn't sent back for it.
  list(FOUND);
  followReps(t.f, REF);
  expect(decisionErrors(dir(), "workflow")).toEqual([]);
});

test("an owner without a name says why, and one whom Clay only half knows is shown as Clay's word", () => {
  const view = () => renderReps("acme", { record: loadReps(t.f, "acme"), problems: [], saved: [], plays: [], settled: [] });
  const gate = () => repsGateLines(t.f, play());
  const why = "Clay gave no name for 6 deal owners: the deals it holds have only the owner's ID, and it couldn't say whether one of its users is linked to those IDs. The CRM has the names, but Clay reads them only in a workflow step, and running one isn't free, so Greenware asks you";
  expect(gate()).toContain(why);
  expect(view()).toContain(`${why}.`);
  list(FOUND, [], { users: true });
  expect(namelessLine(loadReps(t.f, "acme"))).toContain("none of its users is linked to those IDs");
  list([{ ...FOUND[0]!, says: [{ name: "Ana Novak", won: 30, open: 0 }] }]);
  expect(namelessLine(loadReps(t.f, "acme"))).toBeNull();
  expect(view()).toMatch(new RegExp(`${OWNERS[0]} +Ana Novak +\\? +held +30 won and 0 open deals +no: from Clay`));
  expect(gate()).toContain(`Clay says owner ${OWNERS[0]} is Ana Novak (30 won deals), and gives no work email; nobody has confirmed it`);
  // It is still a question: Clay's word puts nobody on the list.
  followReps(t.f, REF);
  expect([owners(), asked()!.pick]).toEqual([[OWNERS[0]!], null]);
});

test("a lookup that reads an escaped copy of the ID passes Build: the step that decides checks whom the CRM's answer is about", () => {
  confirm([0, active(0)]);
  const code = whoCode(loadReps(t.f, "acme").reps);
  const pin = (sourceNodeId: string, sourcePath: string) => ({ type: "string", sourceNodeId, sourcePath });
  const nodes = [
    { id: "find", name: FIND_NODE, nodeType: "code", code },
    { id: "esc", name: "Escape the ID", nodeType: "code", code: "def handler(context):\n    return {'look_up_soql': context.get_input('look_up').replace(\"'\", \"\\\\'\")}\n", inputSchema: { type: "object", properties: { look_up: pin("find", "$.look_up") } } },
    { id: "look", name: "Look them up", nodeType: "tool", inputSchema: { type: "object", properties: { id: pin("esc", "$.look_up_soql") } }, tools: [{ toolType: "clay_action", actionKey: "salesforce-lookup-via-soql", inputMappingConfig: { soql_query: { type: "reference", expression: "SELECT Id, IsActive FROM User WHERE Id = '{{id}}' LIMIT 1" } } }] },
    { id: "who", name: WHO_NODE, nodeType: "code", code, inputSchema: { type: "object", properties: { crm: pin("look", "$") } } },
  ];
  const errors = (graph: object) => repsGraphErrors(t.f, REF, graph, new Date().toISOString()).errors;
  expect(errors({ nodes })).toEqual([]);
  // The answer itself still has to come straight from the lookup.
  expect(errors({ nodes: nodes.map((n) => (n.id === "who" ? { ...n, inputSchema: { type: "object", properties: { crm: pin("esc", "$") } } } : n)) }).join()).toContain("doesn't get the CRM's own answer");
});

test("the committed record of the built graph has none of the reps' names or addresses", () => {
  confirm([0, active(0)], [1, "left, Ana Novak takes over"], [2, "left, nobody takes over"]);
  writeBuiltGraph(t.f, REF, { workflowId: "wf_1", snapshotId: "s_1" }, { nodes: [{ id: "who", name: WHO_NODE, nodeType: "code", code: whoCode(loadReps(t.f, "acme").reps) }] });
  const kept = readFileSync(join(dir(), BUILT_GRAPH), "utf8");
  expect(kept).not.toMatch(/Novak|acme\.example/);
});

test("a rep's address given at Gate A stops nothing that a stage writes later in the same process: Verify runs once and Gate B is reached", () => {
  const fixture = handoffPlay({ files: { "verify/notes.txt": "" } });
  roots.push(fixture);
  writeFileSync(join(fixture, "base"), "lookalikes\n");
  const script = join(fixture, "verify", "script.ts");
  const text = readFileSync(script, "utf8");
  const evidence = "evidence: `graph get: suppression precedes";
  expect(text).toContain(evidence);
  writeFileSync(script, text.replace(evidence, "evidence: `The row went to ana@acme.example. Suppression precedes"));
  list(FOUND.slice(0, 1));
  type("gw show acme/p-01");
  const cli = join(PACKAGE_ROOT, "src", "cli", "main.ts");
  const r = spawnSync(process.execPath, [cli, "approve", "acme/p-01", "--gate", "A", "--comment", `1: champions; 2: ${active(0)}`, "--as-is"], { cwd: t.f.root, encoding: "utf8", env: { ...process.env, GW_CLAY: "twin", GW_RUNNER: "scripted", GW_SCENARIO: relative(join(PACKAGE_ROOT, "fixtures", "scripted"), fixture), COLUMNS: "100" } });
  const runs = readFileSync(join(clientDir(t.f, "acme"), "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, any>);
  // The report is there, without the address: what an agent writes loses each one the plan doesn't have (private-errors.ts).
  const report = readFileSync(join(dir(), "verification.json"), "utf8");
  expect([report.includes("The row went to …. Suppression precedes"), report.includes("ana@acme.example")]).toEqual([true, false]);
  expect([r.status, play().stage, play().status, r.stderr.includes("nothing was saved")]).toEqual([0, "gate_b", "gate", false]);
  expect(play().attempts.filter((x) => x.stage === "verify")).toHaveLength(1);
  // Each paid test run of Verify is paid once.
  expect(runs.filter((x) => x.stage === "verify" && x.phase === "started" && x.args[2] === "run")).toHaveLength(2);
});

test("in the popup and on the board, a rep's address that was saved holds up nothing written after it", async () => {
  const later = () => writeAtomic(join(dir(), "later.md"), "The row went to ana@acme.example\n");
  const words = `1: champions; 2: ${active(0)}`;
  const start = () => (forget(), list(FOUND.slice(0, 1)), reviewGate(t.f, REF, "A"));
  start();
  const keys = [words, "as is", "approve"];
  const log = console.log;
  console.log = () => {};
  try {
    // Heard as the popup's own prompt hears it.
    await gatesPopup(t.f, { asker: { question: async () => { const x = keys.shift() ?? null; hear(x); return x; }, close() {} } });
  } finally {
    console.log = log;
  }
  expect([loadReps(t.f, "acme").reps.length, play().stage]).toEqual([1, "build"]);
  later();
  // On the board.
  t.cleanup();
  const root = mkdtempSync(join(tmpdir(), "gw-test-"));
  cpSync(atGate.root, root, { recursive: true });
  t = { f: loadFactory(root), cleanup: () => rmSync(root, { recursive: true, force: true }) };
  start();
  const s = await testRender(() => createComponent(App, { factory: t.f, refreshMs: 60_000, links: false, actions: { kick: () => {}, retry: () => {}, quit: () => {} } } as never), { width: 230, height: 90 });
  const draw = async () => { for (let i = 0; i < 3; i++) await s.renderOnce(); return s.captureCharFrame(); };
  try {
    await draw();
    s.mockInput.pressKey("a");
    for (const x of [words, "as is"]) {
      await draw();
      await s.mockInput.typeText(x);
      s.mockInput.pressEnter();
    }
    expect(await draw()).toContain("Approved Gate A");
  } finally {
    s.renderer.destroy();
  }
  expect(loadReps(t.f, "acme").reps).toHaveLength(1);
  later();
});

test("Gate A shows who gets the work, each saved opt-out list and what of theirs the plan holds, each once, before the yes", () => {
  confirm([0, active(0)]);
  list(FOUND.slice(0, 1), loadReps(t.f, "acme").reps);
  writeFileSync(join(t.f.root, "list.csv"), "email\nzoe@quist.example\n");
  saveSuppressionList(t.f, "acme", readSuppressionCsv("do-not-contact", join(t.f.root, "list.csv")));
  const shown = type("gw show acme/p-01").replace(/\s+/g, " ");
  const yes = shown.indexOf("next: gw approve");
  for (const x of ["Ana Novak, ana@acme.example", "this plan has no step for the saved opt-out list do-not-contact", "things you asked for or agreed to; gw didn't check"]) {
    expect([x, shown.split(x).length - 1, shown.indexOf(x) < yes]).toEqual([x, 1, true]);
  }
});
