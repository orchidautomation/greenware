/** The same accidents as first-day-damage.test.ts, through the CLI a person types (ORCHID-759). */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseCommand } from "../src/cli/args.ts";
import { diskProblem } from "../src/core/disk.ts";
import { advance } from "../src/core/engine.ts";
import { addClient } from "../src/core/factory.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
let t: TempFactory;
const closed: string[] = [];
afterEach(() => {
  for (const p of closed.splice(0)) chmodSync(p, 0o755);
  t?.cleanup();
});

function gw(...args: string[]) {
  const r = Bun.spawnSync([process.execPath, MAIN, ...args], { cwd: t.f.root, env: { ...process.env, GW_HOME: t.f.root, GW_CLAY: "twin", GW_RUNNER: "scripted", GW_NO_UPDATE_CHECK: "1", COLUMNS: "160" } });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
const close = (path: string) => {
  chmodSync(path, 0o000);
  closed.push(path);
};
/** Permissions don't stop root, so these say nothing there. */
const asUser = process.getuid?.() === 0 ? test.skip : test;

test("a torn state.json as the only play: status, board, inbox and recheck all show it", () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "one", { id: "bad" });
  writeFileSync(join(playDir(t.f, ref), "state.json"), "{");

  const status = gw("status");
  expect(status.code).toBe(1);
  expect(status.out).toMatch(/acme\/bad +damaged · plays\/acme\/bad\/state\.json/);
  expect(status.out).toContain("next: gw doctor");
  expect(status.out).not.toContain("No plays yet");
  expect(status.err).toContain("gw: warning: skipped acme/bad"); // what a factory's CI check looks for
  const json = gw("status", "--json");
  expect(JSON.parse(json.out)).toMatchObject([{ ref: "acme/bad", status: "damaged", stage: null, damaged: { file: "plays/acme/bad/state.json" }, next: { action: "repair", command: "gw doctor", needsHuman: true } }]);
  expect(json.err).toContain("gw: warning: skipped acme/bad");
  for (const board of [gw("board", "--plain"), gw("board", "--plain", "--client", "acme")]) expect(board.out).toContain("damaged · plays/acme/bad/state.json");

  const inbox = gw("inbox");
  expect(inbox.out).toContain("1 thing needs you");
  expect(inbox.out).not.toContain("gw inbox ack");
  const ack = gw("inbox", "ack", "stopped:acme/bad:damaged", "--reason", "seen it");
  expect(ack.code).toBe(1);
  expect(ack.err).toContain("can't be hidden while it is damaged");

  const recheck = gw("recheck");
  expect(recheck.out).toContain("1 damaged play couldn't be checked:");
  expect(recheck.out).not.toContain("passes gw");
});

test("gw client list keeps the other clients when one's client.yaml is invalid", () => {
  t = tempFactory();
  addClient(t.f, { id: "bravo", clayWorkspaceId: "ws_demo2" });
  writeFileSync(join(t.f.root, "clients", "acme", "client.yaml"), "id: acme\nname: [oops\n");
  const list = gw("client", "list");
  expect(list.code).toBe(1);
  expect(list.out).toContain("2 clients: 0 ready for plays, 1 still onboarding, 1 damaged");
  expect(list.out).toMatch(/^bravo .*ws_demo2/m);
  expect(list.err).toContain("gw: warning: acme can't be read: clients/acme/client.yaml is not valid YAML");
  expect(list.out).toContain("next: gw doctor");
  const json = gw("client", "list", "--json");
  expect(json.code).toBe(1);
  const rows = JSON.parse(json.out);
  expect(rows).toMatchObject([{ id: "acme", ready: false, next: "gw doctor", damaged: { problem: expect.stringContaining("clients/acme/client.yaml") } }, { id: "bravo", workspaceId: "ws_demo2" }]);
  expect(rows[1].damaged).toBeUndefined();
});

test("gw show: a dead run is not running, and `approve with` is the gate's whole command", async () => {
  t = tempFactory();
  const dead = createPlay(t.f, "acme", "one", { id: "dead" });
  savePlay(t.f, { ...loadPlay(t.f, dead), status: "running" });
  expect(gw("show", "acme/dead").out).toMatch(/^acme\/dead stopped partway through Decompose: nothing is running it/);

  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "gated" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  const shown = gw("show", "acme/gated").out;
  const command = shown.match(/approve with: gw (.+--expect [0-9a-f]+)$/m)?.[1];
  // No gold data in this factory, so the gate refuses an approval without a waiver.
  expect(command).toContain('--waive-gold "<your reason>"');
  const [name, ...args] = command!.match(/"[^"]*"|\S+/g)!;
  expect(parseCommand(name!, args, () => new Error("no subcommand") as never).str("expect")).toMatch(/^[0-9a-f]+$/);
  // Pasted with a reason filled in, it approves.
  const pasted = gw(name!, ...args.map((a) => (a.startsWith('"') ? "no closed-won data yet" : a)), "--no-run");
  expect([pasted.code, pasted.err]).toEqual([0, ""]);
  expect(shown).not.toMatch(/or: gw [^#\n]*\(/); // the reason is a comment, so the line pastes
});

describe("what the disk refuses", () => {
  asUser("a play or client folder this user can't open is listed as damaged, not dropped", () => {
    t = tempFactory();
    addClient(t.f, { id: "bravo", clayWorkspaceId: "ws_demo2" });
    const ref = createPlay(t.f, "acme", "one", { id: "shut" });
    createPlay(t.f, "acme", "two", { id: "open" });
    close(playDir(t.f, ref));
    const status = gw("status");
    expect(status.out).toMatch(/acme\/shut +damaged · .*no permission to read/);
    expect(status.out).toMatch(/acme\/open +/);
    close(join(t.f.root, "clients", "bravo"));
    const list = gw("client", "list");
    expect(list.out).toMatch(/bravo.*damaged/);
    expect(list.err).toContain("bravo can't be read: clients/bravo/client.yaml: your user has no permission to read it");
    // Restoring it from git wouldn't help: doctor gives the command that opens it again.
    expect(gw("doctor").out.replace(/\s+/g, "")).toContain(`chmod-Ru+rwX'${playDir(t.f, ref)}'`);
  });

  asUser("no permission names the folder and the command that gives it back, without a stack", () => {
    t = tempFactory();
    const plays = join(t.f.root, "plays");
    createPlay(t.f, "acme", "one", { id: "p1" });
    chmodSync(join(plays, "acme"), 0o555);
    closed.push(join(plays, "acme"));
    const r = gw("idea", "acme", "another", "--id", "p2", "--no-run");
    expect(r.code).toBe(1);
    expect(r.err).toContain(`no permission to use ${join(plays, "acme")}`);
    expect(r.err).toContain(`chmod u+rwX ${join(plays, "acme")}`);
    expect(r.err).not.toContain("internal error");
  });

  test("a full disk says so and where; a program that won't start is not a disk problem", () => {
    t = tempFactory();
    if (existsSync("/dev/full")) {
      let real: Error | null = null;
      try {
        writeFileSync("/dev/full", "x");
      } catch (e) {
        real = e as Error;
      }
      expect(diskProblem(real!, [t.f.root])).toMatchObject({ code: "disk_full", message: expect.stringContaining("the disk is full") });
    }
    const full = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC", syscall: "write" });
    expect(diskProblem(full, [undefined, t.f.root])?.message).toContain(`couldn't write in ${t.f.root}. Free some space`);
    expect(diskProblem(Object.assign(new Error("x"), { code: "EROFS", path: join(t.f.root, "plays/new/x") }), [])?.code).toBe("read_only");
    expect(diskProblem(Object.assign(new Error("x"), { code: "EACCES", syscall: "posix_spawn", path: "clay" }), [])).toBeNull();
    expect(diskProblem(Object.assign(new Error("x"), { code: "ENOENT", path: t.f.root }), [])).toBeNull();
    expect(diskProblem(new Error("a bug"), [])).toBeNull();
  });
});
