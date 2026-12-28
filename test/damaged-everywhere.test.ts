/**
 * One answer to "can this play be read?" (`playDamage`), wherever a play is listed or offered (ORCHID-742): the inbox, the
 * gates, a notice, Herdr's popups and sidebar. Above all: no gate is approved while the record of what was spent can't be read.
 */
import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { loadApproval, reviewGate } from "../src/core/gates.ts";
import { signRecord } from "../src/core/integrity.ts";
import { damagedPlays, listInbox } from "../src/core/inbox.ts";
import { loadSetup } from "../src/core/setup.ts";
import type { Machine } from "../src/core/notice-channels.ts";
import { notifyWaiting } from "../src/core/notices.ts";
import { createPlay, loadPlay, playDir, type PlayRef, savePlay } from "../src/core/play.ts";
import { clientToken } from "../src/herdr/chrome.ts";
import { Herdr } from "../src/herdr/cli.ts";
import { herdrCommand } from "../src/herdr/commands.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { runWatch } from "../src/herdr/watch.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { loadBoard } from "../src/tui/model.ts";
import { decideConfirmed as decideGate, decideShown, factoryAtGateA, type TempFactory, tempFactory, wsFacts } from "./helpers.ts";

setDefaultTimeout(60_000);

let t: TempFactory;
const env = { ...process.env };
afterEach(() => {
  for (const k of ["HERDR_BIN_PATH", "FAKE_HERDR_LOG", "FAKE_HERDR_SCRIPT", "HERDR_SOCKET_PATH"]) if (env[k] === undefined) delete process.env[k];
  t?.cleanup();
});

const P: PlayRef = { client: "acme", id: "p-01" };
const ledger = () => join(t.f.root, "clients", "acme", "ledger.jsonl");
/** A folder in its place: not readable by anyone, root included. Returns what puts the file back. */
function unreadable(path: string): () => void {
  const was = fs.existsSync(path) ? fs.readFileSync(path) : null;
  fs.rmSync(path, { force: true });
  fs.mkdirSync(path);
  return () => (fs.rmdirSync(path), was && fs.writeFileSync(path, was));
}
/** Every file of the factory but the lease, with its bytes. */
function contents(): Record<string, string> {
  const files = fs.readdirSync(t.f.root, { recursive: true, encoding: "utf8" }).filter((n) => !n.includes("locks") && fs.statSync(join(t.f.root, n)).isFile() && join(t.f.root, n) !== ledger());
  return Object.fromEntries(files.sort().map((n) => [n, fs.readFileSync(join(t.f.root, n), "utf8")]));
}
const gw = (...args: string[]) => {
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...args], { stdin: "ignore", env: { ...process.env, GW_HOME: t.f.root, GREENWARE_STATE_DIR: join(t.f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" } as Record<string, string> });
  return { code: r.exitCode, out: r.stdout.toString(), all: `${r.stdout}${r.stderr}` };
};
async function printed(fn: () => Promise<unknown>): Promise<string> {
  const spy = spyOn(console, "log").mockImplementation(() => {});
  try {
    await fn();
    return spy.mock.calls.map((c) => String(c[0] ?? "")).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
  } finally {
    spy.mockRestore();
  }
}

describe("no gate is approved while the client's ledger can't be read", () => {
  // What each kind of play needs said at its gates, so that only the ledger is in the way.
  const KINDS = {
    lookalikes: { A: { waiveGold: "Twin fixture without holdouts" }, B: { acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true } },
    segment: { A: {} },
    search: { A: {} },
    function: { A: {}, B: { acceptUnverified: "Fixture holdout is unverified" } },
    routine: { A: {}, B: { acceptUnverified: "Fixture holdout is unverified" } },
  } as const;
  for (const [kind, gates] of Object.entries(KINDS)) {
    test(`${kind}: refused at each gate before anything is written, with the file named; approved once it reads again`, async () => {
      const runner = new ScriptedRunner(kind);
      if (kind === "lookalikes") t = await factoryAtGateA();
      else {
        t = tempFactory({ gold: "B" in gates });
        if ("B" in gates) fs.writeFileSync(join(t.f.root, "clients", "acme", "workspace.json"), JSON.stringify(wsFacts({ audiencesAvailable: false })));
        createPlay(t.f, "acme", "a play that stops at its gates", { id: P.id });
        await advance(t.f, P, { runner });
      }
      for (const [gate, said] of Object.entries(gates) as ["A" | "B", object][]) {
        const approve = () => decideGate(t.f, P, { gate, decision: "approved", ...said });
        const waiting = loadPlay(t.f, P);
        expect(waiting).toMatchObject({ stage: gate === "A" ? "gate_a" : "gate_b", status: "gate" });
        const before = contents();
        const refused = () => {
          expect(approve).toThrow(/^Gate [AB]: nothing was approved, because acme\/p-01 is damaged \(.*clients\/acme\/ledger\.jsonl.*\)\. next: gw doctor$/);
          expect(contents()).toEqual(before);
          expect(loadApproval(t.f, P, gate)).toBeNull();
        };
        const mend = unreadable(ledger());
        refused();
        mend();
        // One gw could still add to, so that recording a call doesn't stop it either. Root reads everything.
        if (process.getuid?.() !== 0) {
          if (!fs.existsSync(ledger())) fs.writeFileSync(ledger(), "");
          fs.chmodSync(ledger(), 0o200);
          refused();
          fs.chmodSync(ledger(), 0o600);
        }
        decideShown(t.f, P, { gate, decision: "approved", ...said });
        expect(loadApproval(t.f, P, gate)).toMatchObject({ decision: "approved" });
        if (gate === "A") await advance(t.f, P, { runner });
      }
    });
  }

  test("a rejection still goes through: it approves nothing, and the person's words are kept", async () => {
    t = await factoryAtGateA();
    unreadable(ledger());
    decideGate(t.f, P, { gate: "A", decision: "rejected", comment: "Cap it at 25 rows" });
    expect(loadPlay(t.f, P).stage).toBe("plan");
  });
});

test("gw inbox, status, show, approve and the board agree, and none of them prints an approval", async () => {
  t = await factoryAtGateA();
  createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p-02" });
  const plan = fs.readFileSync(join(playDir(t.f, P), "plan.md"));
  unreadable(join(playDir(t.f, P), "plan.md"));
  expect(listInbox(t.f)).toMatchObject([{ play: "acme/p-01", damaged: true, next: "gw doctor", title: expect.stringContaining("plays/acme/p-01/plan.md") }]);
  expect([damagedPlays(t.f), loadBoard(t.f).damaged].map((l) => l.map((d) => d.ref))).toEqual([["acme/p-01"], ["acme/p-01"]]);
  // The client's ledger stops all its plays, and reads in none of what a play's next step is worked out from.
  fs.rmdirSync(join(playDir(t.f, P), "plan.md"));
  fs.writeFileSync(join(playDir(t.f, P), "plan.md"), plan);
  unreadable(ledger());
  expect(listInbox(t.f).map((x) => [x.play, x.damaged, x.next])).toEqual([["acme/p-01", true, "gw doctor"], ["acme/p-02", true, "gw doctor"]]);
  const json = JSON.parse(gw("inbox", "--json").out) as { items?: { next?: string }[] };
  expect(JSON.stringify(json)).toContain('"next":"gw doctor"');
  for (const args of [["inbox"], ["inbox", "--json"], ["status"], ["status", "--json"], ["show", "acme/p-01"], ["show", "acme/p-01", "--json"], ["approve", "acme/p-01", "--gate", "A", "--waive-gold", "Going ahead without past results"]]) {
    const { all } = gw(...args);
    expect([args, all.includes("gw doctor"), all.includes("gw approve")]).toEqual([args, true, false]);
  }
  expect(gw("show", "acme/p-01").code).toBe(1);
  // One command, and it says how to put the file back.
  const refusal = gw("approve", "acme/p-01", "--gate", "A");
  expect(refusal.code).toBe(1);
  expect(refusal.all.match(/^.*next: .*$/gm)).toEqual([expect.stringMatching(/^gw: Gate A: nothing was approved, .*clients\/acme\/ledger\.jsonl.* next: gw doctor$/)]);
  const doctor = gw("doctor").all.replace(/\s+/g, " ");
  expect([refusal.all, doctor].join(" ")).not.toMatch(/from git/); // a ledger is never in git, so that would lead nowhere
  expect(doctor).toMatch(/play acme\/p-01 .*look in the folder that stands at clients\/acme\/ledger\.jsonl.* then put a backup of the ledger at clients\/acme\/ledger\.jsonl/);
});

describe("the way out: what gw doctor says to do about the ledger works, and then the same approval goes through", () => {
  const SPENT = `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", note: "kept" })}\n`;
  const approve = () => gw("approve", "acme/p-01", "--gate", "A", "--waive-gold", "Going ahead without past results", "--no-run");
  const ways: [string, () => void, (doctor: string) => void, typeof test][] = [
    ["no permission: its chmod, as printed", () => fs.chmodSync(ledger(), 0), (doctor) => {
      const command = doctor.match(/chmod -R u\+rwX '[^']+'/)![0];
      expect(command).toContain(`'${join(t.f.root, "clients", "acme")}'`);
      expect(Bun.spawnSync(["sh", "-c", command]).exitCode).toBe(0);
    }, process.getuid?.() === 0 ? test.skip : test],
    ["a folder in its place: a backup put there", () => unreadable(ledger()), (doctor) => {
      expect(doctor).toContain("then put a backup of the ledger at clients/acme/ledger.jsonl");
      fs.rmdirSync(ledger());
      fs.writeFileSync(ledger(), SPENT);
    }, test],
  ];
  for (const [how, damage, mend, run] of ways) {
    run(how, async () => {
      t = await factoryAtGateA();
      fs.writeFileSync(ledger(), SPENT);
      reviewGate(t.f, P, "A");
      damage();
      const refused = approve();
      expect([refused.code, refused.all]).toEqual([1, expect.stringMatching(/^gw: Gate A: nothing was approved, .*clients\/acme\/ledger\.jsonl.* next: gw doctor\n/)]);
      mend(gw("doctor").all.replace(/\s+/g, " "));
      expect(gw("doctor").all).not.toContain("play acme/p-01");
      expect(approve()).toMatchObject({ code: 0 });
      expect(loadApproval(t.f, P, "A")).toMatchObject({ decision: "approved" });
      expect(fs.readFileSync(ledger(), "utf8")).toStartWith(SPENT);
    });
  }
});

test("a setup.json that is cut short, edited, another play's, or holds a to-do of the wrong type: every list shows the other plays and names this play and file (ORCHID-787)", async () => {
  t = await factoryAtGateA();
  decideGate(t.f, P, { gate: "A", decision: "approved", waiveGold: "Twin fixture without holdouts" });
  // Waiting for a person, so that the inbox lists it.
  savePlay(t.f, { ...createPlay(t.f, "acme", "the healthy play", { id: "fine" }), status: "blocked", statusMessage: "stopped" });
  const file = join(playDir(t.f, P), "setup.json");
  const whole = fs.readFileSync(file, "utf8");
  const { mac: _, ...record } = JSON.parse(whole);
  const external = [{ key: "signal.x", what: "a signal", neededBy: "launch", status: "done", value: 7 }];
  const damages = [
    { text: whole.slice(0, 200), says: "setup.json isn't valid JSON" },
    { text: JSON.stringify(signRecord(t.f.root, { ...record, external })), says: "setup.json isn't a setup record this version of gw reads (external.0.value: " },
    { text: JSON.stringify(signRecord(t.f.root, { ...record, play: "acme/other" })), says: "setup.json is another play's record (acme/other)" },
    { text: JSON.stringify({ ...JSON.parse(whole), appliedAt: "2026-01-01" }), says: "setup.json failed signature verification (edited by hand?)" },
  ];
  const flat = (s: string) => s.replace(/\x1b\[[0-9;]*m/g, "").replace(/\s+/g, " ");
  for (const { text, says } of damages) {
    fs.writeFileSync(file, text);
    // Still in flight, then retired: `gw show` reads the file of a play no list calls damaged any more.
    savePlay(t.f, { ...loadPlay(t.f, P), stage: "build", status: "blocked", statusMessage: "stopped" });
    for (const command of ["status", "inbox", "recheck"]) {
      const { all } = gw(command);
      expect({ command, all: flat(all) }).toEqual({ command, all: expect.stringContaining(`plays/acme/p-01/${says.slice(0, 30)}`) });
      expect(all).not.toMatch(/internal error|"code":|invalid external/);
      if (command !== "recheck") expect(all).toContain("acme/fine");
    }
    expect(damagedPlays(t.f)).toMatchObject([{ client: "acme", id: "p-01", file: "plays/acme/p-01/setup.json" }]);
    expect(flat(gw("doctor").all)).toContain(`restore plays/acme/p-01/setup.json from git${says.includes("signature") ? " or undo the edit" : ""}, then run gw doctor again`);
    const status = JSON.parse(gw("status", "--json").out);
    expect(JSON.stringify(status)).toContain("fine");
    const board = JSON.stringify(loadBoard(t.f));
    expect(board).toContain("fine");
    expect(board).toContain("plays/acme/p-01/setup.json");
    // The engine reads an edited one as none, so once retired nothing about it stands in the way of the play's page.
    for (const status of says.includes("signature") ? (["blocked"] as const) : (["blocked", "retired"] as const)) {
      savePlay(t.f, { ...loadPlay(t.f, P), status });
      const show = gw("show", "acme/p-01");
      expect({ status, code: show.code, out: flat(show.out) }).toEqual({ status, code: 0, out: expect.stringContaining(`plays/acme/p-01/${says}`) });
      expect(show.out).toContain("next: gw doctor");
    }
    if (!says.includes("signature")) continue;
    // Finished, no run stops on it: its page is whole, and one line says the file isn't counted.
    savePlay(t.f, { ...loadPlay(t.f, P), stage: "document", status: "done", statusMessage: undefined });
    const show = gw("show", "acme/p-01");
    expect({ code: show.code, out: flat(show.out) }).toEqual({ code: 0, out: expect.stringContaining(`${says}, so gw ignores it and the to-dos recorded in it: restore it from git or undo the edit.`) });
    expect(show.out).toContain("credits");
  }
});

test("setup.json says which play Gate A wrote it for: another play's never opens a gate, and a record from before that still reads (ORCHID-787)", async () => {
  t = await factoryAtGateA();
  const file = join(playDir(t.f, P), "setup.json");
  decideGate(t.f, P, { gate: "A", decision: "approved", waiveGold: "Twin fixture without holdouts" });
  const { mac: _, play, ...older } = JSON.parse(fs.readFileSync(file, "utf8"));
  expect(play).toBe("acme/p-01");
  const put = (record: object) => fs.writeFileSync(file, JSON.stringify(signRecord(t.f.root, record as Record<string, unknown>)));
  put(older);
  expect(damagedPlays(t.f)).toEqual([]);
  expect(loadSetup(t.f, P)).toMatchObject({ fields: older.fields, audiences: older.audiences });
  put({ ...older, play: "acme/other" });
  const says = "plays/acme/p-01/setup.json is another play's record (acme/other), so gw can't know any more which signals acme/p-01 already has in Clay";
  expect(() => loadSetup(t.f, P)).toThrow(says);
  // Build doesn't start on it, and says which file.
  const stopped = await advance(t.f, P, { runner: new ScriptedRunner("lookalikes") });
  expect(stopped).toMatchObject({ stage: "build", status: "blocked", statusMessage: expect.stringContaining("setup.json is another play's record (acme/other)") });
  // Back at Gate A, where approving would write it anew from the other play's.
  savePlay(t.f, { ...loadPlay(t.f, P), stage: "gate_a", status: "gate" });
  expect(() => decideGate(t.f, P, { gate: "A", decision: "approved", waiveGold: "Twin fixture without holdouts" })).toThrow(says);
});

test("Herdr's gates popup reviews no damaged play, and in that play's own tab says why", async () => {
  t = await factoryAtGateA();
  unreadable(ledger());
  const asker = { question: async () => "approve", close() {} };
  expect(await printed(() => gatesPopup(t.f, { asker }))).toContain("No play is waiting at a gate.");
  const own = await printed(() => gatesPopup(t.f, { asker, scope: { kind: "play", client: "acme", play: "acme/p-01" } }));
  expect(own).toContain("acme/p-01 can't be decided on now: it is damaged.");
  expect(own).toContain("gw doctor");
  expect(own).not.toContain("isn't waiting at a gate");
  expect(loadPlay(t.f, P)).toMatchObject({ stage: "gate_a", status: "gate" });
});

test("Herdr's sidebar counts a damaged play as waiting, one without a state.json too, and no play twice", async () => {
  t = await factoryAtGateA();
  createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p-02" });
  createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p-03" });
  const gate = loadPlay(t.f, P);
  expect(clientToken([gate, loadPlay(t.f, { client: "acme", id: "p-02" })], ["acme/p-01", "acme/p-03"])).toBe("2 waiting · 3 plays");
  // As a play's window reports it: p-01 waits at its gate, p-02 is damaged, p-03 has lost its record.
  savePlay(t.f, { ...gate, herdr: { ...gate.herdr, workspaceId: "w1" } });
  unreadable(join(playDir(t.f, { client: "acme", id: "p-02" }), "plan.md"));
  fs.rmSync(join(playDir(t.f, { client: "acme", id: "p-03" }), "state.json"));
  const log = join(t.f.root, "herdr-calls.log");
  fs.writeFileSync(log, "");
  Object.assign(process.env, { FAKE_HERDR_LOG: log, FAKE_HERDR_SCRIPT: "{}" });
  await runWatch(t.f, P, { drive: false, herdr: new Herdr({ bin: join(import.meta.dir, "fake-herdr.ts") }), paneId: "w1:p1", maxTicks: 1, intervalMs: 10, render: () => {} });
  expect(fs.readFileSync(log, "utf8")).toContain("gw_client=3 waiting · 3 plays");
});

test("a notice about to be sent says nothing of a gate whose play was damaged meanwhile; the next pass says that", async () => {
  t = await factoryAtGateA();
  t.f.config.notices = { desktop: false, slack: true };
  createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p-02" });
  const lost = join(playDir(t.f, { client: "acme", id: "p-02" }), "state.json");
  fs.rmSync(lost); // listed first, as damaged: its notice goes out before p-01's is written
  const posted: string[] = [];
  const machine: Machine = {
    env: { GW_SLACK_WEBHOOK_URL: "https://hooks.slack.example/services/T0/B0/x" }, platform: "linux", run: async () => 0, which: () => null, atScreen: () => false,
    post: async (_url, body) => {
      if (!posted.length) unreadable(ledger());
      posted.push((JSON.parse(body) as { text: string }).text);
      return 200;
    },
  };
  await notifyWaiting(t.f, { machine });
  expect(posted).toHaveLength(1);
  expect(posted[0]).toContain("acme/p-02");
  await notifyWaiting(t.f, { machine });
  expect(posted).toHaveLength(2);
  expect(posted[1]).toMatch(/acme\/p-01[^]*can't be read[^]*gw doctor/);
});

test("Herdr starting opens no tab for a damaged play", async () => {
  t = await factoryAtGateA();
  createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p-02" });
  unreadable(join(playDir(t.f, { client: "acme", id: "p-02" }), "plan.md"));
  t.f.config.runner = "herdr";
  const log = join(t.f.root, "herdr-calls.log");
  fs.writeFileSync(log, "");
  Object.assign(process.env, { HERDR_BIN_PATH: join(import.meta.dir, "fake-herdr.ts"), FAKE_HERDR_LOG: log, FAKE_HERDR_SCRIPT: "{}" });
  delete process.env.HERDR_SOCKET_PATH;
  await printed(() => herdrCommand(t.f, "view", []));
  const calls = fs.readFileSync(log, "utf8");
  expect(calls).toContain("p-01");
  expect(calls).not.toContain("p-02");
});
