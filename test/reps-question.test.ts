import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { createComponent } from "solid-js";
import { renderReps } from "../src/cli/client-reps.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { BUILT_GRAPH, writeBuiltGraph } from "../src/core/built-graph.ts";
import { advance } from "../src/core/engine.ts";
import { clientDir, type Factory, loadFactory, PACKAGE_ROOT } from "../src/core/factory.ts";
import { gateAList, noteAudienceChanges } from "../src/core/gate-asks.ts";
import { decisionErrors, gateDecisions } from "../src/core/gate-decisions.ts";
import { decideGate, GATE_ARTIFACTS, type GateDecision, gateHash, loadApproval, reviewGate, ruledAtGateA } from "../src/core/gates.ts";
import { leasePath } from "../src/core/lease.ts";
import { appendEvent, createPlay, loadPlay, playDir, readEvents, savePlay } from "../src/core/play.ts";
import { repsBasis, repsGateLines, repsGraphErrors } from "../src/core/play-reps.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { followReps } from "../src/core/reps-question.ts";
import { FIND_NODE, type FoundOwner, loadReps, namelessLine, readRep, type RepsRecord, saveReps, WHO_NODE, whoCode } from "../src/core/reps.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { App } from "../src/tui/App.tsx";
import { handoffPlay } from "./handoff-play.ts";
import { approveShown, cutShort, readBy, tempFactory, type TempFactory } from "./helpers.ts";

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
afterEach(() => t.cleanup());

const WATCH = { id: "watch-scope", question: "Who is watched?", options: [{ id: "everyone", action: "approve", what: "Watch everyone" }, { id: "champions", action: "approve", what: "Watch champions" }], recommended: "everyone" };
const dir = () => playDir(t.f, REF);
const play = () => loadPlay(t.f, REF);
/** The client's list as a read of the deals that found these owners leaves it, with these reps on it. */
function list(owners: FoundOwner[] | null, reps: RepsRecord["reps"] = [], more: object = {}): void {
  const { mac: _, ...was } = loadReps(t.f, "acme");
  writeSignedRecord(t.f, join(clientDir(t.f, "acme"), "reps", "reps.json"), "reps.json", { ...was, versions: [], reps, found: owners && { at: "2026-12-25T00:00:00.000Z", owners, noOwner: 0, partial: false, ...more } });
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
    expect(said).toContain(MOVED);
    for (const line of lines) expect(said).toContain(line);
    expect(printed(said)).toContain("--expect");
  }
  // The popup shows the gate as it is now, and has the same lines.
  writeFileSync(join(dir(), ".greenware", "gate-preview", "A.json"), before);
  const seen = await popup([]);
  for (const line of lines) expect(seen).toContain(line);
  expect(loadApproval(t.f, REF, "A")).toBeNull();
  expect(readFileSync(join(clientDir(t.f, "acme"), "reps", "reps.json"), "utf8")).not.toContain('"by":"gw"');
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
async function boardRejects(gate: "A" | "B", words: string): Promise<string> {
  const s = await testRender(() => createComponent(App, { factory: t.f, refreshMs: 60_000, links: false, actions: { kick: () => {}, retry: () => {}, quit: () => {} } } as never), { width: 230, height: 90 });
  const draw = async () => { for (let i = 0; i < 3; i++) await s.renderOnce(); return s.captureCharFrame(); };
  try {
    await draw();
    s.mockInput.pressKey("x");
    expect(await draw()).toContain(`Gate ${gate}`);
    await s.mockInput.typeText(words);
    s.mockInput.pressEnter();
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
/** Answers about a rep in ways gw can't read whole, each with an address. */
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

for (const [surface, reject] of Object.entries(REJECTS)) {
  test(`${surface}: a rejection keeps every reason, whoever it is about, and never drops a word unsaid`, async () => {
    const fresh = readFileSync(join(dir(), "state.json"), "utf8");
    // Each is the person's reason, though it starts like an answer about a rep.
    for (const [gate, words] of [
      ["A", `${OWNERS[0]}: leave this owner out, it is a house account; Make the message shorter`],
      ["A", `${OWNERS[0]}: leave this owner out, it is a house account`],
      ["A", "2: Use Account Owner, not deal owner"],
      ["B", `${OWNERS[0]}: these rows were held, though this owner is on the list; Test more rows`],
    ] as const) {
      writeFileSync(join(dir(), "state.json"), fresh);
      if (gate === "B") {
        // A rejection reads none of them: they only have to be there.
        for (const x of GATE_ARTIFACTS.B) writeFileSync(join(dir(), x), x.endsWith(".json") ? "{}\n" : "# Checked\n");
        savePlay(t.f, { ...play(), stage: "gate_b" });
      }
      const said = await reject(gate, words);
      expect([words, said.includes("Left out"), loadApproval(t.f, REF, gate)?.comment?.split(/\n|; /)]).toEqual([words, false, words.split("; ")]);
      for (const w of words.split("; ")) expect(committed()).toContain(w);
    }

    // An answer and a reason in one line: nothing is recorded, the line is shown, and the command it prints keeps the reason alone.
    writeFileSync(join(dir(), "state.json"), fresh);
    rmSync(join(dir(), "approvals"), { recursive: true, force: true });
    const said = await reject("A", `2: ${RILEY}. ${LONG}`);
    for (const x of ["Nothing was rejected, and nothing was saved", `"2: ${RILEY}. ${LONG}" says who a rep is and something else, as far as Greenware can tell`, "Give the reason on a line of its own"]) expect(said).toContain(x);
    expect([loadApproval(t.f, REF, "A"), play().stage, kept()]).toEqual([null, "gate_a", ""]);
    // The board breaks its lines inside a word at a hyphen, so spaces don't count.
    const command = `gw reject acme/p-01 --gate A${surface === "gw reject" ? " --no-run" : ""} --comment "${LONG}"`;
    expect(said.replace(/\s/g, "")).toContain(command.replace(/\s/g, ""));
    // Without --no-run it would go on to Plan, which writes another plan.
    type(surface === "gw reject" ? command : `${command} --no-run`);
    expect(loadApproval(t.f, REF, "A")).toMatchObject({ decision: "rejected", comment: LONG });

    // An answer gw can't read whole is shown the same way, beside a reason or alone. An address in a reason of its own is the person's.
    rmSync(join(dir(), "approvals"), { recursive: true, force: true });
    writeFileSync(join(dir(), "state.json"), fresh);
    for (const line of UNREAD) {
      const said = (await reject("A", `${line}; ${CUT}`)).replace(/\s/g, "");
      for (const x of ["Nothing was rejected, and nothing was saved", `"${line}" says who a rep is`, `--comment "${CUT}"`, "If it names no rep, leave out the number or the owner ID in front, and the words are kept"]) expect(said).toContain(x.replace(/\s/g, ""));
      expect([line, loadApproval(t.f, REF, "A"), kept(), committed().includes("riley@acme.example")]).toEqual([line, null, "", false]);
    }
    const ops = "Send alerts to ops@acme.example instead of the owner";
    expect(await reject("A", ops)).not.toContain("Nothing was rejected");
    expect(loadApproval(t.f, REF, "A")).toMatchObject({ decision: "rejected", comment: ops });

    // Nothing but an answer is left out, and shown whole, on the screen alone.
    writeFileSync(join(dir(), "state.json"), fresh);
    const left = await reject("A", `2: ${RILEY}; ${LONG}`);
    expect(left.replace(/\s/g, "")).toContain(`Left out of the rejection, because it only says who a rep is: "2: ${RILEY}". It isn't saved anywhere`.replace(/\s/g, ""));
    expect([loadApproval(t.f, REF, "A")?.comment, kept()]).toEqual([LONG, ""]);
  });
}

test("a rejection leaves out each way to say who a rep is, and asks where only the person can tell", () => {
  const told: string[] = [];
  const reject = (comment: string) => saysOf(() => decideGate(t.f, REF, { gate: "A", decision: "rejected", by: "dana", comment, report: (l) => void told.push(l) }));
  const refused = saysOf(() => approve({ comment: `2: ${OWNERS.map((o, i) => `${o} = ${active(i)}`).join(" | ")}; the wait is too long` }));
  for (const [, back] of refused.matchAll(/(gw (?:reject|stop) [^\n]*)/g)) expect(back).not.toMatch(/Novak|@acme/);
  // The command a refused approval prints has none of them either, however they were typed.
  const printed: string[] = [];
  for (const line of UNREAD) {
    const said = saysOf(() => approve({ comment: `${line}; ${LONG}` }));
    const back = [...said.matchAll(/gw (?:reject|stop) [^\n]*/g)].map((m) => m[0]).join("\n");
    expect([line, /Novak|acme\.example/.test(back)]).toEqual([line, false]);
    if (back.includes(`--comment "${LONG}"`)) printed.push(line);
  }
  expect(printed).toEqual(expect.arrayContaining([UNREAD[8], "1: champions, 2 Riley Novak, riley@acme.example, active", "2： Riley Novak, riley@acme.example, active"]));
  for (const [words, command] of [
    [`${LONG}. ${RILEY}`, `${LONG}.`], [`2: ${RILEY} and ${LONG}`, LONG], ["2: Zoe Quist, left. Ask for fewer owners", "Ask for fewer owners"],
    [`2: ${RILEY} | ${OWNERS[1]} = Zoe Quist, left. ${LONG}`, LONG], ["2: Casey Doe; Make it shorter", "Make it shorter"],
    // A reason in any script is a reason, also with nothing gw knows between it and the answer.
    [`待ち時間が長すぎます。${RILEY}`, "待ち時間が長すぎます。"], [`2: Срок слишком долгий. ${RILEY}`, "Срок слишком долгий."],
  ]) {
    const said = reject(words!);
    expect(said).toContain("Nothing was rejected, and nothing was saved");
    expect(said).toEndWith(`gw reject acme/p-01 --gate A --comment "${command}"`);
  }
  expect(reject(`2: ${active(0)}`)).toContain(`Nothing was rejected: "2: ${active(0)}" only says who the client's reps are`);
  expect([play().stage, told]).toEqual(["gate_a", []]);
  const who = [`2: ${OWNERS.map((o, i) => `${o} = ${active(i)}`).join(" | ")}`, `${OWNERS[0]} = Zoe Quist, zoe@acme.example, active`, "2: Zoe Quist, left", `${OWNERS[1]}: left, Zoe Quist takes over`, "2: Casey Doe | Dana Fox"];
  reject([...who, LONG, "2: ask about fewer owners, the first two are enough"].join("\n"));
  expect(loadApproval(t.f, REF, "A")).toMatchObject({ decision: "rejected", comment: `${LONG}\n2: ask about fewer owners, the first two are enough` });
  expect(committed()).not.toMatch(/Zoe|Novak|Casey|@acme\.example/);
  for (const line of who) expect(told.join("\n")).toContain(`"${line}"`);
  expect(told.at(-1)).toBe("Who the client's reps are goes on their own private list: gw client reps acme");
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

test("the committed record of the built graph has the reps' owner IDs, and none of their names or addresses", () => {
  confirm([0, active(0)], [1, "left, Ana Novak takes over"], [2, "left, nobody takes over"]);
  writeBuiltGraph(t.f, REF, { workflowId: "wf_1", snapshotId: "s_1" }, { nodes: [{ id: "who", name: WHO_NODE, nodeType: "code", code: whoCode(loadReps(t.f, "acme").reps) }] });
  const kept = readFileSync(join(dir(), BUILT_GRAPH), "utf8");
  for (const o of OWNERS.slice(0, 3)) expect(kept).toContain(`"${o.slice(0, 15)}\\"`);
  expect(kept).not.toMatch(/Novak|acme\.example/);
});
