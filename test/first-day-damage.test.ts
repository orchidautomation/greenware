/**
 * One damaged file affects only the play or client it belongs to (ORCHID-759): every list still shows the others, and
 * the damaged one is named with what is wrong and a next step. Never dropped, never repaired, never approvable.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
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
import { createPlay, listPlays, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { readRep, saveReps } from "../src/core/reps.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { loadBoard } from "../src/tui/model.ts";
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
    // With the play unreadable, a rep's address in the reason is still asked about.
    saveReps(t.f, "acme", [readRep("005SIM000000001AAA", "Riley Novak, riley@acme.example, active")], "dana");
    expect(() => acknowledge(t.f, item!, "Riley (riley@acme.example) looks at it")).toThrow("email address");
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

/** What can be wrong with a file besides its text. */
const LOST: [string, (path: string) => void, string][] = [
  ["gone", (p) => rmSync(p), "is missing, though the rest of the"],
  ["a folder", (p) => (rmSync(p), mkdirSync(p)), "is a folder where a file should be"],
  ["a dead link", (p) => (rmSync(p), symlinkSync("/nowhere/file", p)), "is missing, though the rest of the"],
];
/** gw itself, on the factory. */
const gw = (...args: string[]) => {
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), ...args], { stdin: "ignore", env: { ...process.env, GW_HOME: t.f.root, GREENWARE_STATE_DIR: join(t.f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" } as Record<string, string> });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
};
const said = (run: () => unknown): string => {
  try {
    run();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};

describe("a file that is gone, a folder or a dead link (ORCHID-757)", () => {
  for (const [what, breakIt, says] of LOST) {
    test(`state.json ${what}: every view names the play and its file, and the others stay`, () => {
      t = tempFactory();
      createPlay(t.f, "acme", "good idea", { id: "good" });
      const bad = createPlay(t.f, "acme", "bad idea", { id: "bad" });
      breakIt(state(bad));
      expect(listInbox(t.f)).toMatchObject([{ play: "acme/bad", next: "gw doctor", damaged: true, title: expect.stringContaining(`plays/acme/bad/state.json ${says}`) }]);
      expect(status()).toMatch(/acme\/bad\s+damaged[^]*acme\/good/);
      expect(doctor().filter((c) => !c.ok && c.name === "play acme/bad")).toHaveLength(1);
      const error = said(() => loadPlay(t.f, bad));
      expect(error).toContain(`${state(bad)} ${says}`);
      // git takes a folder's contents with it: the error and every view of the play say so.
      if (what === "a folder") for (const text of [error, damagedPlays(t.f)[0]!.problem]) expect(text).toContain("also deletes everything in that folder");
      expect(loadBoard(t.f)).toMatchObject({ rows: [{ ref: "acme/good" }], damaged: [{ ref: "acme/bad" }] });
    });

    test(`client.yaml ${what}: the client is still listed, and nothing offers to add it again`, () => {
      t = tempFactory();
      addClient(t.f, { id: "bravo", clayWorkspaceId: "ws_demo2" });
      createPlay(t.f, "bravo", "another idea", { id: "fine" });
      const yaml = join(t.f.root, "clients", "acme", "client.yaml");
      breakIt(yaml);
      const list = gw("client", "list", "--json");
      expect(JSON.parse(list.out).map((c: { id: string }) => c.id)).toEqual(["acme", "bravo"]);
      const idea = gw("idea", "acme", "lookalikes", "--no-run");
      expect([idea.code, idea.err]).toEqual([1, expect.stringContaining(`clients/acme/client.yaml ${says}`)]);
      expect(idea.err).not.toMatch(/client add|Unknown client|internal/i);
      expect(idea.err).toMatch(/\nnext: gw doctor\ndocs: \S+troubleshooting#a-play-or-a-client-is-damaged\n/);
      expect(doctor().filter((c) => !c.ok && c.detail.includes("clients/acme/client.yaml"))).not.toHaveLength(0);
      expect(gw("idea", "bravo", "lookalikes", "--no-run").code).toBe(0);
    });
  }

  test("a history nobody can read stops its own play in a sentence, and hides no other", () => {
    for (const [what, breakIt, says] of [LOST[1]!, ["a dead link", LOST[2]![1], "is a link to a file that isn't there"] as const]) {
      t?.cleanup();
      t = tempFactory();
      const bad = createPlay(t.f, "acme", "bad idea", { id: "bad", namesClients: [{ id: "globex", name: "Globex" }] });
      createPlay(t.f, "acme", "good idea", { id: "good" });
      breakIt(join(playDir(t.f, bad), "events.jsonl"));
      const items = JSON.parse(gw("status", "--json").out) as { ref: string; damaged?: unknown }[];
      expect([what, items.map((x) => [x.ref, Boolean(x.damaged)]).sort()]).toEqual([what, [["acme/bad", true], ["acme/good", false]]]);
      const run = gw("run", "acme/bad");
      expect([what, run.code, run.err]).toEqual([what, 1, expect.stringContaining(`plays/acme/bad/events.jsonl ${says}`)]);
      expect(run.err).not.toMatch(/internal|EISDIR|ENOENT/);
      expect(run.err).toMatch(/\nnext: gw doctor\ndocs: /);
    }
  });

  test("a binary file's own bytes never reach the terminal", () => {
    t = tempFactory();
    const bad = createPlay(t.f, "acme", "bad idea", { id: "bad" });
    for (const byte of [0, 7, 27]) {
      writeFileSync(state(bad), Buffer.from([byte, 91, 51, 49, 109]));
      for (const text of [said(() => loadPlay(t.f, bad)), damagedPlays(t.f)[0]!.problem, status()]) {
        expect(text).toContain("state.json");
        expect(text).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/);
      }
    }
    writeFileSync(state(bad), Buffer.from([27, 91, 51, 49, 109]));
    const r = gw("status");
    expect(r.out + r.err).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/);
  });

  test("a file this user may not read is a sentence, not the disk's own error", () => {
    if (process.getuid?.() === 0) return; // root reads everything
    t = tempFactory();
    const bad = createPlay(t.f, "acme", "bad idea", { id: "bad" });
    createPlay(t.f, "acme", "good idea", { id: "good" });
    chmodSync(state(bad), 0);
    const r = gw("status");
    expect(r.err).toContain(`no permission to use ${state(bad)}`);
    expect(r.err + r.out).not.toContain("EACCES");
    expect(r.out).toContain("acme/good");
  });
});

test("gw run with no play named starts the others, and names the damaged one and what to run (ORCHID-757)", () => {
  t = tempFactory();
  createPlay(t.f, "acme", "lookalikes off closed-won", { id: "good" });
  const bad = createPlay(t.f, "acme", "bad idea", { id: "bad" });
  writeFileSync(state(bad), "{");
  const r = gw("run");
  expect(r.out).toContain("acme/good");
  expect(r.out).toMatch(/^acme\/bad was not started: it is damaged \(.*\)\. To see how to put it back: gw doctor$/m);
  expect(loadPlay(t.f, { client: "acme", id: "good" }).status).not.toBe("ready");
  const json = JSON.parse(gw("run", "--json").out.trim().split("\n").at(-1)!);
  expect(json.damaged).toMatchObject([{ ref: "acme/bad", file: "plays/acme/bad/state.json" }]);
});

describe("gw run's exit code, with plays it can't start (ORCHID-757)", () => {
  const run = () => {
    const text = gw("run");
    const json = gw("run", "--json");
    return { codes: [text.code, json.code], out: text.out, json: JSON.parse(json.out.trim().split("\n").at(-1)!) as { results: { ref: string; ok: boolean; error?: { code: string; message: string } }[]; damaged?: { ref: string }[] } };
  };
  /** acme/due is ready, and bravo/fine is too. */
  const two = () => {
    t = tempFactory();
    addClient(t.f, { id: "bravo", clayWorkspaceId: "ws_demo2" });
    createPlay(t.f, "bravo", "lookalikes off closed-won", { id: "fine" });
    return createPlay(t.f, "acme", "another idea", { id: "due" });
  };
  const yaml = () => join(t.f.root, "clients", "acme", "client.yaml");
  for (const [what, breakIt] of [
    ["its client.yaml is missing", () => rmSync(yaml())],
    ["its client.yaml is broken", () => writeFileSync(yaml(), "id: acme\nname: [oops\n")],
    ["its history can't be read", (ref: PlayRef) => (rmSync(join(playDir(t.f, ref), "events.jsonl")), mkdirSync(join(playDir(t.f, ref), "events.jsonl")))],
  ] as [string, (ref: PlayRef) => void][]) {
    test(`a ready play whose turn it was, when ${what}: 3, a failed result, and the other play runs`, () => {
      const ref = two();
      breakIt(ref);
      const r = run();
      expect(r.codes).toEqual([3, 3]);
      expect(r.out).toContain("acme/due was not started: it is damaged");
      expect(r.json.results.find((x) => x.ref === "acme/due")).toMatchObject({ ok: false, error: { code: "refused", message: expect.stringContaining("it is damaged: ") } });
      expect(loadPlay(t.f, { client: "bravo", id: "fine" }).status).toBe("waiting_human");
      expect(loadPlay(t.f, ref).status).toBe("ready"); // it runs once its file is back
    });
  }

  test("a damaged play that wasn't due, or whose state nobody can read, is named and fails nothing", () => {
    const ref = two();
    for (const status of ["stopped", "waiting_human", "blocked"] as const) {
      savePlay(t.f, { ...loadPlay(t.f, ref), status });
      const text = readFileSync(yaml(), "utf8");
      rmSync(yaml());
      const r = run();
      writeFileSync(yaml(), text);
      expect([status, r.codes, r.json.damaged?.map((d) => d.ref), r.json.results.some((x) => x.ref === "acme/due")]).toEqual([status, [0, 0], ["acme/due"], false]);
    }
    writeFileSync(state(ref), "{");
    const r = run();
    expect([r.codes, r.json.damaged?.map((d) => d.ref)]).toEqual([[0, 0], ["acme/due"]]);
  });
});

test("gw idea --id with a damaged play's name: refused with its folder, and nothing in it changes (ORCHID-757)", () => {
  t = tempFactory();
  const lost = createPlay(t.f, "acme", "the first idea", { id: "lost" });
  const dir = playDir(t.f, lost);
  rmSync(state(lost));
  const files = () => readdirSync(dir).sort().map((x) => [x, readFileSync(join(dir, x), "utf8")]);
  const before = files();
  for (const idea of ["another idea", "the first idea"]) {
    const r = gw("idea", "acme", idea, "--id", "lost", "--no-run");
    expect([r.code, r.err]).toEqual([1, expect.stringContaining(`${dir} already holds a play, and its state.json is missing`)]);
    expect(r.err).toContain("Restore that file from git, or give the new play another --id.\nnext: gw doctor");
    expect(r.err).not.toMatch(/\b(move|delete|remove|rename)\b/i); // an agent may read this, and the play is a client's
    expect(files()).toEqual(before);
  }
  // Only its idea is left: still somebody's words, unless they are the same ones.
  rmSync(join(dir, "events.jsonl"));
  expect(said(() => createPlay(t.f, "acme", "another idea", { id: "lost" }))).toContain("already holds a play");
  expect(readFileSync(join(dir, "idea.md"), "utf8")).toContain("the first idea");
  expect(createPlay(t.f, "acme", "the first idea", { id: "lost" }).status).toBe("ready");
  expect(createPlay(t.f, "acme", "a free name", { id: "free" }).id).toBe("free");
});

test("gw idea stopped after its first write: the same words finish that play, and other words get their own (ORCHID-757)", () => {
  t = tempFactory();
  for (const id of [undefined, "named"]) {
    const words = `score our TAM by fit ${id ?? ""}`.trim();
    const cut = createPlay(t.f, "acme", words, { id });
    rmSync(state(cut));
    rmSync(join(playDir(t.f, cut), "events.jsonl"));
    // Never in git, so "restore it" alone would lead nowhere.
    expect(doctor().find((c) => c.name === `play acme/${cut.id}`)!.fix).toContain("give gw idea the words in");
    expect(said(() => loadPlay(t.f, cut))).toContain("only its idea was saved. If git has no state.json for it, give gw idea the same words again");
    expect(createPlay(t.f, "acme", `${words}!`).id).not.toBe(cut.id);
    const again = gw("idea", "acme", words, "--no-run");
    expect([again.code, again.out]).toEqual([0, expect.stringContaining(`Created acme/${cut.id}`)]);
    expect(loadPlay(t.f, cut)).toMatchObject({ idea: words, status: "ready" });
    // Finished now, so the same words once more are a play of their own.
    expect(createPlay(t.f, "acme", words).id).not.toBe(cut.id);
    expect(damagedPlays(t.f)).toEqual([]);
  }
  // Stopped while it wrote state.json: gw's own temp files don't count as part of the play. Any other name does.
  const mid = createPlay(t.f, "acme", "find new logos", { id: "mid" });
  for (const file of ["state.json", "events.jsonl"]) rmSync(join(playDir(t.f, mid), file));
  const notes = join(playDir(t.f, mid), "notes.4242.1766851200000.tmp");
  for (const name of ["state.json.4242.1766851200000.tmp", "idea.md.4242.1766851200000.tmp"]) writeFileSync(join(playDir(t.f, mid), name), "{");
  for (const name of [notes, join(playDir(t.f, mid), "state.json.tmp"), join(playDir(t.f, mid), "state.json.mine.tmp")]) {
    writeFileSync(name, "mine");
    expect(said(() => createPlay(t.f, "acme", "find new logos", { id: "mid" }))).toContain("already holds a play");
    rmSync(name);
  }
  expect(said(() => loadPlay(t.f, mid))).toContain("only its idea was saved");
  expect(createPlay(t.f, "acme", "find new logos").id).toBe("mid");
  expect(loadPlay(t.f, mid)).toMatchObject({ idea: "find new logos", status: "ready" });
  expect(damagedPlays(t.f)).toEqual([]);
  // Anything besides the idea in the folder may be somebody's work: it is left as it is.
  const kept = createPlay(t.f, "acme", "a play with a history", { id: "kept" });
  rmSync(state(kept));
  expect(createPlay(t.f, "acme", "a play with a history").id).not.toBe("kept");
  expect(damagedPlays(t.f)).toMatchObject([{ ref: "acme/kept" }]);
});

test("a setup.json that isn't JSON: gw doctor says how to put it back, and that a person looks in Clay first when there is no copy", async () => {
  const ref = await twoClients();
  writeFileSync(join(playDir(t.f, ref), "setup.json"), "{ not json");
  const found = doctor().filter((c) => c.detail.includes("setup.json"));
  expect(found).toHaveLength(1);
  expect(found[0]).toMatchObject({ name: "play acme/gated", ok: false });
  expect(found[0]!.detail).toContain("gw can't know any more which signals acme/gated already has in Clay");
  expect(found[0]!.fix).toMatch(/^restore plays\/acme\/gated\/setup\.json from git, then run gw doctor again\. Without a copy, a person first looks in Clay/);
});
