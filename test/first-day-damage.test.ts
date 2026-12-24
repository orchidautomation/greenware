/**
 * One damaged file affects only the play or client it belongs to (ORCHID-759): every list still shows the others, and
 * the damaged one is named with what is wrong and a next step. Never dropped, never repaired, never approvable.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderBoard, renderStatus } from "../src/cli/board.ts";
import { runDoctor } from "../src/cli/doctor.ts";
import { statusItem } from "../src/cli/views.ts";
import { advance } from "../src/core/engine.ts";
import { addClient } from "../src/core/factory.ts";
import { inFlightReplans } from "../src/core/gate-replan.ts";
import { decideGate } from "../src/core/gates.ts";
import { acknowledge } from "../src/core/inbox-acks.ts";
import { damagedPlays, inboxLine, listInbox } from "../src/core/inbox.ts";
import { createPlay, listPlays, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

let t: TempFactory;
const home = process.env.GW_HOME;
afterEach(() => {
  t?.cleanup();
  if (home === undefined) delete process.env.GW_HOME;
  else process.env.GW_HOME = home;
});

const state = (ref: PlayRef) => join(playDir(t.f, ref), "state.json");
const status = () => renderStatus(t.f, listPlays(t.f), { width: 160, links: false, damaged: damagedPlays(t.f) });
const doctor = () => {
  process.env.GW_HOME = t.f.root;
  return runDoctor();
};

/** acme/gated waits at Gate A, and bravo/fine is ready to run. */
async function twoClients(): Promise<PlayRef> {
  t = tempFactory({ gold: true });
  addClient(t.f, { id: "bravo", clayWorkspaceId: "ws_demo2" });
  createPlay(t.f, "bravo", "another idea", { id: "fine" });
  const ref = createPlay(t.f, "acme", "Find lookalikes of recent wins", { id: "gated" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  expect(loadPlay(t.f, ref).status).toBe("gate");
  return ref;
}

describe("a state.json that can't be read", () => {
  for (const [what, text, says] of [
    ["torn", '{"schema":', "plays/acme/bad/state.json: JSON Parse error"],
    ["not a play state", '{"schema":"greenware.play/v1","status":"nope"}', "plays/acme/bad/state.json doesn't match its schema"],
  ] as const) {
    test(`${what}: the inbox and the board name it, with the file, and keep the other play`, () => {
      t = tempFactory();
      createPlay(t.f, "acme", "good idea", { id: "good" });
      const bad = createPlay(t.f, "acme", "bad idea", { id: "bad" });
      writeFileSync(state(bad), text);

      const items = listInbox(t.f);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ kind: "stopped", client: "acme", play: "acme/bad", next: "gw doctor", damaged: true });
      expect(items[0]!.title).toContain(says);
      expect(items[0]!.title).not.toContain(t.f.root);
      expect(inboxLine(items)).toBe("gw: 1 stopped");

      const lines = status().split("\n");
      expect(lines[1]).toMatch(/^acme\/bad\s+damaged · plays\/acme\/bad\/state\.json/);
      expect(lines[2]).toContain("acme/good");
      expect(status()).toContain("next: gw run acme/good --detach");
      expect(lines.at(-1)).toMatch(/^next: gw doctor\b.*1 damaged play\b/);
      expect(readFileSync(state(bad), "utf8")).toBe(text); // shown, not repaired
    });
  }

  test("as the only play it still needs you, and an acknowledgement can't hide it", () => {
    t = tempFactory();
    const bad = createPlay(t.f, "acme", "bad idea", { id: "bad" });
    writeFileSync(state(bad), "{");
    const [item] = listInbox(t.f, { client: "acme" });
    expect(item).toMatchObject({ play: "acme/bad", damaged: true });
    acknowledge(t.f, item!, "I know about this one");
    expect(listInbox(t.f)).toHaveLength(1);
    expect(renderStatus(t.f, [], { width: 160, links: false, damaged: damagedPlays(t.f) })).toContain("acme/bad");
  });
});

test("a play's own damaged artifact affects that play only: board, --json, inbox and doctor all name the file", async () => {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won, routed to AEs", { id: "asks" });
  await advance(t.f, ref, { runner: new ScriptedRunner("many-p0s") });
  createPlay(t.f, "acme", "good idea", { id: "good" });
  writeFileSync(join(playDir(t.f, ref), "questions.json"), '{"questions": [');

  const file = "plays/acme/asks/questions.json";
  expect(listInbox(t.f).map((x) => [x.play, x.damaged])).toEqual([["acme/asks", true]]);
  expect(renderBoard(listPlays(t.f), { width: 160, links: false, factory: t.f })).toMatch(/acme\/asks .*damaged · plays\/acme\/asks\/questions\.json is not valid JSON/);
  const items = listPlays(t.f).map((p) => statusItem(t.f, p));
  expect(items.find((x) => x.id === "asks")).toMatchObject({ ref: "acme/asks", stage: "clarify", status: "waiting_human", damaged: { file }, next: { action: "repair", command: "gw doctor", needsHuman: true } });
  expect(items.find((x) => x.id === "good")).toMatchObject({ next: { action: "run" } });
  const checks = doctor().filter((c) => c.name === "play acme/asks");
  expect(checks).toHaveLength(1);
  expect(checks[0]).toMatchObject({ ok: false, detail: expect.stringContaining(file), fix: expect.stringContaining(`restore ${file} from git`) });
});

describe("a client file that can't be read stops only that client's plays, and its gate stays closed", () => {
  const damage: Array<[string, () => void]> = [
    ["a merge conflict in decisions.jsonl", () => writeFileSync(join(t.f.root, "clients/acme/decisions.jsonl"), '<<<<<<< HEAD\n{"key":"a"}\n=======\n')],
    ["a torn standards.json", () => writeFileSync(join(t.f.root, "clients/acme/standards.json"), '{"standards": [')],
    ["an invalid client.yaml", () => writeFileSync(join(t.f.root, "clients/acme/client.yaml"), "id: acme\nname: [oops\n")],
    ["a client folder renamed by hand", () => renameSync(join(t.f.root, "clients/acme"), join(t.f.root, "clients/acme-old"))],
  ];
  for (const [what, breakIt] of damage) {
    test(what, async () => {
      const ref = await twoClients();
      breakIt();

      const out = status();
      expect(out).toMatch(/acme\/gated .*damaged · /);
      expect(out).not.toContain("review and decide");
      expect(out).toContain("next: gw run bravo/fine --detach");
      expect(listInbox(t.f)).toMatchObject([{ play: "acme/gated", damaged: true, next: "gw doctor" }]);
      if (what.includes("renamed")) expect(listInbox(t.f)[0]!.title).toContain("clients/acme/client.yaml is missing: the client's folder was renamed");
      expect(listInbox(t.f, { client: "bravo" })).toEqual([]);
      const items = listPlays(t.f).map((p) => statusItem(t.f, p));
      expect(items.find((x) => x.client === "acme")).toMatchObject({ next: { action: "repair" } });
      expect(items.find((x) => x.client === "bravo")).toMatchObject({ next: { action: "run" } });

      // Checked, not counted as passing.
      expect(inFlightReplans(t.f, listPlays(t.f))).toMatchObject([{ ref: "acme/gated", damaged: true, command: "gw doctor" }]);

      const checks = doctor();
      expect(checks.some((c) => c.name === "play acme/gated" && c.ok === false)).toBe(true);
      expect(checks.some((c) => c.name.startsWith("client acme") && c.ok === false)).toBe(true);
      expect(checks.find((c) => c.name === "client bravo")?.ok).toBe(true);

      expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", by: "sam", comment: "approve the plan as written" })).toThrow();
      expect(existsSync(join(playDir(t.f, ref), "approvals", "A.json"))).toBe(false);
      expect(listPlays(t.f).find((p) => p.id === "gated")!.status).toBe("gate");
    });
  }
});
