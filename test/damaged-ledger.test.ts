/**
 * A ledger that is a link whose file is gone, has broken lines, or belongs to somebody else (ORCHID-742): it never reads
 * as "nothing was spent", nothing puts an empty one in its place, and what `gw doctor` says to do works.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { openAgain } from "../src/cli/file-fix.ts";
import { spentCredits } from "../src/core/credits.ts";
import { advance } from "../src/core/engine.ts";
import { appendJsonl } from "../src/core/fsutil.ts";
import { loadApproval, reviewGate } from "../src/core/gates.ts";
import { damagedPlays } from "../src/core/inbox.ts";
import { readLedger } from "../src/core/ledger.ts";
import { ledgerSince, markLedger } from "../src/core/ledger-mark.ts";
import { loadPlay, type PlayRef } from "../src/core/play.ts";
import { gateBlock, gateReviewLines, gateWarnings } from "../src/core/gate-block.ts";
import * as setup from "../src/core/setup.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideConfirmed as decideGate, factoryAtGateA, type TempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
const asUser = process.getuid?.() === 0 ? test.skip : test;

let t: TempFactory;
const P: PlayRef = { client: "acme", id: "p-01" };
const ledger = () => join(t.f.root, "clients", "acme", "ledger.jsonl");
const kept = () => join(t.f.root, "kept", "ledger.jsonl");
const REASON = "Going ahead without past results";
beforeEach(async () => void (t = await factoryAtGateA()));
afterEach(() => t.cleanup());

const gw = (...args: string[]) => {
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...args], { stdin: "ignore", env: { ...process.env, COLUMNS: "80", GW_HOME: t.f.root, GREENWARE_STATE_DIR: join(t.f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", GW_WAIT_IDLE_MS: "50" } as Record<string, string> });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), all: `${r.stdout}${r.stderr}` };
};
const words = (s: string) => s.replace(/\s+/g, " ");
const approve = () => gw("approve", "acme/p-01", "--gate", "A", "--waive-gold", REASON, "--no-run");

/** One test run of the play that cost `credits`, as clayx writes it. */
function spend(credits: number): void {
  const ts = new Date().toISOString();
  const base = { ts, play: "acme/p-01", stage: "verify", mode: "twin", args: ["workflows", "test-data", "run", "wf_1"], class: "spend" };
  appendJsonl(ledger(), { ...base, phase: "started", callId: "c1", starts: { workflowId: "wf_1", runs: 1, kind: "full", shape: null }, pid: 1, host: "h", deadline: ts });
  appendJsonl(ledger(), { ...base, callId: "c1", exitCode: 0, started: ["run_1"] });
  appendJsonl(ledger(), { ts, phase: "metered", play: "acme/p-01", mode: "twin", args: [], runs: [{ id: "run_1", workflowId: "wf_1", status: "completed", cost: { data: credits, action: 0 }, final: true }] });
}
/** Moves the ledger to `kept()` and leaves a link to it. */
function link(): void {
  fs.mkdirSync(dirname(kept()), { recursive: true });
  fs.renameSync(ledger(), kept());
  fs.symlinkSync(kept(), ledger());
}

describe("a ledger that is a link whose file is gone", () => {
  let was: Buffer;
  beforeEach(() => {
    spend(219);
    link();
    was = fs.readFileSync(kept());
    fs.rmSync(kept());
  });

  test("gw doctor names what the link leads to, never the client's folder or git; doing it brings the spend back", () => {
    const doctor = words(gw("doctor").all);
    expect(doctor).toContain("next: clients/acme/ledger.jsonl is a link to");
    expect(doctor).toContain("put that file back, or put a backup of the ledger at clients/acme/ledger.jsonl in place of the link");
    expect(doctor).not.toMatch(/put the client's folder back|from git/);
    expect(approve().code).toBe(1);
    fs.writeFileSync(kept(), was);
    expect(spentCredits(t.f, P).total).toBe(219);
    reviewGate(t.f, P, "A");
    expect(approve().code).toBe(0);
  });

  test("nothing writes a new, empty ledger through the link: not an append, not a rejection's replan, not a standing approval", async () => {
    expect(() => appendJsonl(ledger(), { ts: "x" })).toThrow("is a link to a file that isn't there");
    const rejected = gw("reject", "acme/p-01", "--gate", "A", "--comment", "Cap it at 25 rows per run");
    expect(rejected.all).toContain("Rejected Gate A");
    expect(rejected.all).toMatch(/→ gw doctor$/m);
    expect(rejected.all).not.toContain("gw run");
    expect(rejected.code).toBe(3);
    expect(loadPlay(t.f, P)).toMatchObject({ stage: "plan", status: "ready" }); // not started, so no attempt is spent
    // A stage already under way, or one Herdr starts, meets the same refusal at its first Clay call.
    await advance(t.f, P, { runner: new ScriptedRunner("lookalikes") }).catch(() => {});
    expect([fs.existsSync(kept()), fs.lstatSync(ledger()).isSymbolicLink()]).toEqual([false, true]);
    expect(() => spentCredits(t.f, P)).toThrow("is a link to a file that isn't there");
    expect(() => readLedger(t.f, "acme")).toThrow("is a link to a file that isn't there");
    expect(loadApproval(t.f, P, "A")?.decision).not.toBe("approved");
  });

  test("a rejection with a standing --approve is no way round it", async () => {
    decideGate(t.f, P, { gate: "A", decision: "rejected", approveReplan: true, comment: "Plan limit: cap 25 -> 10" });
    await advance(t.f, P, { runner: new ScriptedRunner("lookalikes") }).catch(() => {});
    expect(fs.existsSync(kept())).toBe(false);
    expect(loadPlay(t.f, P).stage).not.toBe("build");
    expect(loadApproval(t.f, P, "A")?.decision).not.toBe("approved");
  });

  test("a link that leads back to itself is damaged the same way", () => {
    fs.rmSync(ledger());
    fs.symlinkSync("ledger.jsonl", ledger());
    expect(damagedPlays(t.f)).toMatchObject([{ ref: "acme/p-01", file: "clients/acme/ledger.jsonl", problem: expect.stringContaining("is a link to a file that isn't there") }]);
    expect(approve().code).toBe(1);
    expect(words(gw("doctor").all)).toContain("clients/acme/ledger.jsonl is a link to ledger.jsonl: put that file back");
  });
});

test("where a run's calls begin is never told from a ledger whose file is gone", () => {
  spend(12);
  const mark = markLedger(t.f, "acme");
  fs.rmSync(ledger());
  fs.symlinkSync("gone.jsonl", ledger());
  expect(() => markLedger(t.f, "acme")).toThrow("is a link to a file that isn't there");
  expect(ledgerSince(t.f, "acme", mark)).toBeNull();
});

test("a link whose file is there is written through and read like any ledger", () => {
  spend(12);
  link();
  appendJsonl(ledger(), { ts: "2026-01-01T00:00:00.000Z" });
  expect(fs.readFileSync(kept(), "utf8")).toEndWith('{"ts":"2026-01-01T00:00:00.000Z"}\n');
  expect(spentCredits(t.f, P).total).toBe(12);
  reviewGate(t.f, P, "A");
  expect(approve().code).toBe(0);
});

test("a damaged play's gate isn't offered by gw run, gw wait or gw questions, and --json says next: once", () => {
  fs.rmSync(ledger(), { force: true });
  fs.mkdirSync(ledger());
  for (const args of [["run", "acme/p-01"], ["wait", "acme/p-01"], ["questions", "acme/p-01"]]) {
    const text = gw(...args);
    const json = gw(...args, "--json");
    expect([args, text.all.includes("gw doctor"), text.all.includes("gw approve")]).toEqual([args, true, false]);
    expect([args, JSON.parse(json.out).next, json.out.includes("gw approve")]).toEqual([args, expect.objectContaining({ action: "repair", command: "gw doctor" }), false]);
    if (args[0] !== "questions") expect([args, text.code, json.code]).toEqual([args, 3, 3]);
  }
  for (const args of [["show", "acme/p-01"], ["approve", "acme/p-01", "--gate", "A"]]) {
    const r = gw(...args, "--json");
    expect([args, JSON.parse(r.out).error.message.match(/next: gw doctor/g), r.err.match(/next: gw doctor/g)]).toEqual([args, ["next: gw doctor"], ["next: gw doctor"]]);
  }
});

test("a folder in its place: gw doctor says a backup copied into the folder isn't read", () => {
  fs.rmSync(ledger(), { force: true });
  fs.mkdirSync(ledger());
  expect(words(gw("doctor").all)).toContain("take it out of there (a backup copied into it isn't read), then put a backup of the ledger at clients/acme/ledger.jsonl");
});

test("a ledger that goes bad while an approval is being worked out stops it before it is recorded", () => {
  const { applySetup } = setup;
  const spy = spyOn(setup, "applySetup").mockImplementation((...args) => {
    const done = applySetup(...args); // everything Clay is asked for has gone through
    fs.rmSync(ledger(), { force: true });
    fs.mkdirSync(ledger());
    return done;
  });
  try {
    expect(() => decideGate(t.f, P, { gate: "A", decision: "approved", waiveGold: REASON })).toThrow(/^Gate A: nothing was approved, .*ledger\.jsonl/);
    expect(spy).toHaveBeenCalledTimes(1);
  } finally {
    spy.mockRestore();
  }
  expect(loadApproval(t.f, P, "A")?.decision).not.toBe("approved");
  expect(loadPlay(t.f, P)).toMatchObject({ stage: "gate_a", status: "gate" });
});

describe("the command that gives a ledger back to this user", () => {
  const command = (doctor: string) => doctor.split("\n").map((l) => /next: (chmod .*?|sudo .*?)(?:\s+# .*)?$/.exec(l)?.[1]).find(Boolean);

  asUser("is printed on one line however long the path is, for the file a link leads to, and works", () => {
    spend(7);
    link();
    fs.chmodSync(kept(), 0);
    const found = command(gw("doctor").all);
    expect(found).toBe(`chmod -R u+rwX '${fs.realpathSync(dirname(kept()))}/ledger.jsonl'`);
    expect(Bun.spawnSync(["sh", "-c", found!]).exitCode).toBe(0);
    expect(damagedPlays(t.f)).toEqual([]);
    reviewGate(t.f, P, "A");
    expect(approve().code).toBe(0);
  });

  asUser("changes the owner when another user has it: chmod alone would give it back to them", () => {
    spend(7);
    fs.chmodSync(ledger(), 0);
    const [damage] = damagedPlays(t.f);
    expect(openAgain(t.f, damage!, "clients/acme")).toStartWith(`chmod -R u+rwX '${join(t.f.root, "clients", "acme")}'`);
    expect(openAgain(t.f, damage!, "clients/acme", process.getuid!() + 1)).toStartWith(`sudo chown -R "$(id -un)" '${ledger()}' && chmod -R u+rwX '${ledger()}'  # another user owns it`);
  });
});

describe("lines of the ledger that hold no record", () => {
  test("are counted, and said first at the gate and by gw doctor", () => {
    spend(12);
    const lines = fs.readFileSync(ledger(), "utf8").trimEnd().split("\n");
    const at = lines.length - 1; // the line before the last
    fs.writeFileSync(ledger(), [...lines.slice(0, at), '{"ts":"2026-01-01T0', "<<<<<<< HEAD", "42", ...lines.slice(at)].join("\n") + "\n");
    const said = `3 lines of clients/acme/ledger.jsonl can't be read (lines ${at + 1}, ${at + 2}, ${at + 3})`;
    const first = gateBlock(t.f, loadPlay(t.f, P), "A").sections[0]!;
    expect([first.id, first.lines[0]]).toEqual(["first", { text: expect.stringContaining(said), severity: "bad" }]);
    // Gate B says it above the verdict, and an agent hears it at both.
    const block = gateBlock(t.f, loadPlay(t.f, P), "B");
    expect(block.sections.map((s) => s.id).slice(0, 1)).toEqual(["first"]);
    expect(gateWarnings(block)[0]).toContain(said);
    expect(words(gw("show", "acme/p-01").all)).toContain(said);
    const doctor = gw("doctor");
    expect(words(doctor.all)).toContain(`client acme ledger ${said}`);
    expect(doctor.all).not.toContain("play acme/p-01"); // still a ledger that reads
  });

  test("a file filled with NUL bytes is one, and a whole ledger none", () => {
    spend(12);
    expect(readLedger(t.f, "acme").unread).toEqual([]);
    expect(gateReviewLines(t.f, loadPlay(t.f, P), "A").map((l) => l.text).join("\n")).not.toContain("ledger.jsonl");
    fs.writeFileSync(ledger(), Buffer.alloc(400));
    expect(readLedger(t.f, "acme").unread).toEqual([1]);
  });
});
