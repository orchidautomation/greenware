/**
 * Every command gw prints for an approved play that waits at Publish gets it further, or its answer says what a person
 * does first, and the next step had already said so (ORCHID-770). Each state such a play can be in is made here, with what v0.20.1 left behind. From each, every
 * command that the next step, its alternatives and the stop's own text name is run as a person runs it, and again from
 * where that leads, until no new place turns up. Every place has to lead to a published play.
 */
import { afterAll, beforeAll, expect } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { advance } from "../src/core/engine.ts";
import { type Factory, loadClient, loadFactory } from "../src/core/factory.ts";
import { isGateApproved, loadApproval, reopenGate } from "../src/core/gates.ts";
import { inFlightReplans } from "../src/core/gate-replan.ts";
import { listInbox } from "../src/core/inbox.ts";
import { acquireLease } from "../src/core/lease.ts";
import { nextStep, waysNamed } from "../src/core/next.ts";
import { createPlay, listPlays, loadPlay, type PlayRef, playDir, readEvents, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { loadSetup, recordPersonTodoDone } from "../src/core/setup.ts";
import { nowLines } from "../src/tui/now.ts";
import { decideConfirmed as decideGate, decideShown, tempFactory } from "./helpers.ts";
import { buildSettings, json, planWith, runner, save } from "./settings-play.ts";

export const ref: PlayRef = { client: "acme", id: "p" };
const REASON = "The client has no closed-won history yet";
const TODO = "slack.channel";
export type Kind = "value" | "word";
const EXTRA: Record<Kind, { external: object[]; testCases?: object[] }> = {
  value: {
    external: [{ key: TODO, what: "The Slack channel id reviews go to", neededBy: "launch", setting: { name: "review_channel", where: "Slack > the channel > About", kind: "id" } }],
    testCases: [{ id: "no-channel", holds: "review_channel", inputs: { domain: "northwind.example" }, expect: "is posted for review" }],
  },
  word: { external: [{ key: TODO, what: "Invite the Clay app to the review channel", neededBy: "launch" }] },
};

const made: string[] = [];
export const base = {} as Record<Kind, string>;
export const copy = (root: string): Factory => {
  const to = mkdtempSync(join(tmpdir(), "gw-ways-"));
  made.push(to);
  cpSync(root, to, { recursive: true });
  return loadFactory(to);
};
const setupFile = (f: Factory) => join(playDir(f, ref), "setup.json");
/** Signs setup.json with the to-do as v0.20.1 could leave it: open, or done at a time. */
const sign = (f: Factory, todo: object) => {
  const { mac: _, ...setup } = json(playDir(f, ref), "setup.json");
  writeSignedRecord(f, setupFile(f), "setup.json", { ...setup, external: setup.external.map((x: { key: string }) => (x.key === TODO ? { ...x, ...todo } : x)) });
};

/** Approved at Gate B with the to-do open and nothing said about it, as v0.20.1 let a person do. */
async function approvedOpen(kind: Kind): Promise<string> {
  const t = tempFactory();
  made.push(t.f.root);
  const settings = kind === "value";
  const r = runner({ plan: planWith(EXTRA[kind], settings), ...(settings ? { build: buildSettings(() => t.f) } : {}) });
  createPlay(t.f, "acme", "lookalikes", { id: ref.id });
  await advance(t.f, ref, { runner: r });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: r });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: REASON });
  await advance(t.f, ref, { runner: r, maxSteps: 30 });
  if (loadPlay(t.f, ref).stage !== "gate_b") throw new Error(`the play stopped: ${loadPlay(t.f, ref).statusMessage}`);
  const open = readFileSync(setupFile(t.f), "utf8");
  sign(t.f, { status: "done", value: settings ? "C1" : null, doneBy: "dana", doneAt: "2020-01-01T00:00:00.000Z" });
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: REASON, ackNoStandards: true });
  writeFileSync(setupFile(t.f), open);
  savePlay(t.f, { ...loadPlay(t.f, ref), attempts: loadPlay(t.f, ref).attempts.map((a) => ({ ...a, engine: "0.20.1" })) });
  if (!isGateApproved(t.f, ref, "B") || loadPlay(t.f, ref).stage !== "publish") throw new Error("not approved at Gate B");
  return t.f.root;
}
/** Makes the approved play of this kind before a file's tests, and removes every copy after them. */
export const useBase = (kind: Kind) => {
  beforeAll(async () => void (base[kind] = await approvedOpen(kind)), 60_000);
  afterAll(() => {
    for (const x of made) rmSync(x, { recursive: true, force: true });
  }, 60_000);
};

export const gw = async (f: Factory, kind: Kind, args: string[]) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(HERDR|GW|GREENWARE)_/.test(k)));
  const p = Bun.spawn(["bun", join(import.meta.dir, "settings-gw.ts"), ...args], { cwd: f.root, env: { ...env, NO_COLOR: "1", GW_NO_UPDATE_CHECK: "1", GREENWARE_STATE_DIR: join(f.root, "state"), PLAY_EXTRA: JSON.stringify(EXTRA[kind]) }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, text: `${out}\n${err}` };
};

/** The words of a printed command, with a person's own where it leaves a blank. */
function typed(command: string): string[] {
  const words = [...command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
  // The test waits for the run itself instead of for one in the background.
  return words.slice(1).filter((w) => w !== "--detach").map((w, i, all) => (!/^<.*>$|…/.test(w) ? w : all[i - 1] === "--value" ? "C0123" : "The channel is ready now, so check the draft again"));
}

const EDITED = "edited by hand";
const edit = (f: Factory) => writeFileSync(setupFile(f), readFileSync(setupFile(f), "utf8").replace(/"value": (null|"[^"]*")/, '"value": "C-BY-HAND"'));
const isEdited = (f: Factory) => loadSetup(f, ref) === null;
const undo = (f: Factory) => writeFileSync(setupFile(f), readFileSync(join(f.root, "setup.before"), "utf8"));

/** Everything gw tells a person to run here. */
function printed(f: Factory, play: PlayState): string[] {
  const n = nextStep(f, play);
  const found = inFlightReplans(f, listPlays(f)).map((x) => x.command);
  return [...new Set([n.command, ...(n.alternatives ?? []).map((a) => a.command), ...(play.status === "gate" ? [] : waysNamed(play)), ...found].filter((c): c is string => !!c).map((c) => c.replace(" --detach", "")))];
}
/** Where a play is, as far as what a person can do from there goes. */
const place = (f: Factory) => {
  const p = loadPlay(f, ref);
  const todo = loadSetup(f, ref)?.external.find((x) => x.key === TODO);
  const at = [p.stage, p.status, isEdited(f) ? EDITED : [todo?.status, todo?.value]];
  // Past a reopening the usual road leads on: only what the to-do is there makes a difference.
  if (p.stage === "gate_b") return JSON.stringify([...at, printed(f, p)]);
  if (p.stage !== "publish") return JSON.stringify([...at, p.status === "blocked" || p.status === "manual" ? p.statusMessage : ""]);
  return JSON.stringify([...at, printed(f, p), p.statusMessage]);
};

interface Way { did: string; to: string; says: string; code: number; told: string }
/** What a person is told to do first, when a command got the play no further: in its answer, and in the next step before they ran it. */
const FIRST = [/undo(?:es)? the edit|setup\.json failed signature verification .*next: (?:gw doctor|restore \S+setup\.json from git)/i, /unpublish it/i, /Recorded \S+ done|waited for is recorded|^\S+ was supplied after/, /still missing: |supplied after this draft was built/];
/** The answer names something to do first, and the next step (`told`) had named the same thing. */
const saidFirst = (w: Way): boolean => {
  const says = w.says.replace(/\s+/g, " "); // gw doctor breaks its lines
  const first = FIRST.find((x) => x.test(says));
  return first !== undefined && (!w.told || first.test(w.told));
};

/** A person at a gate: reads it and says yes, also to publishing without what may stay open. */
async function approve(f: Factory, play: PlayState, kind: Kind): Promise<{ code: number; text: string }> {
  try {
    if (play.stage === "gate_a") decideShown(f, ref, { gate: "A", decision: "approved", waiveGold: REASON });
    else decideShown(f, ref, { gate: "B", decision: "approved", acceptUnverified: REASON, ackNoStandards: true, ackTodos: kind === "word" && loadSetup(f, ref)?.external.some((x) => x.key === TODO && x.status !== "done") ? [TODO] : undefined });
    return { code: 0, text: "" };
  } catch (e) {
    return { code: 1, text: (e as Error).message };
  }
}

/** A printed line as a person types it: each command after the one before went through. An approval among them is their own yes. */
async function type(f: Factory, kind: Kind, line: string): Promise<{ code: number; text: string }> {
  let last = { code: 0, text: "" };
  for (const command of line.split(" && ")) {
    last = /^gw approve /.test(command) ? await approve(f, loadPlay(f, ref), kind) : await gw(f, kind, typed(command));
    if (last.code) return last;
  }
  return last;
}

/** Far more places than there are: two that are one place to a person were told apart. */
const MOST = 80;

/** Every place that can be reached from the states by what gw prints, and the ways out of each. */
async function explore(kind: Kind, starts: [string, Factory][]) {
  const ways = new Map<string, Way[]>();
  const name = new Map<string, string>();
  const todo: { key: string; f: Factory; from: string }[] = [];
  const add = (f: Factory, from: string) => {
    const key = place(f);
    if (!ways.has(key)) {
      ways.set(key, []);
      if (process.env.WAYS_TRACE) console.log(`${ways.size} ${Math.round(performance.now() / 1000)}s ${from}\n   ${key.slice(0, 900)}`);
      name.set(key, from);
      todo.push({ key, f, from });
    }
    return key;
  };
  for (const [from, f] of starts) add(f, from);
  const work = async () => {
    for (let at = todo.shift(); (at || running) && ways.size < MOST; at = todo.shift()) {
      if (!at) {
        await Bun.sleep(20);
        continue;
      }
      running++;
      try {
        const { key, f, from } = at;
        const play = loadPlay(f, ref);
        if (play.status === "done") continue;
        // At a gate the review says it, and the approval is refused with it.
        const told = play.status === "gate" ? "" : nextStep(f, play).reason;
        const go = async (did: string, act: (f: Factory) => Promise<{ code: number; text: string }>) => {
          const to = copy(f.root);
          const { code, text } = await act(to);
          ways.get(key)!.push({ did, to: add(to, `${from} > ${did}`), says: `${text}\n${loadPlay(to, ref).statusMessage}`, code, told });
        };
        if (isEdited(f)) await go("undo the edit", async (x) => (undo(x), { code: 0, text: "" }));
        let refused = "";
        if (play.status === "gate") await go("approve", async (x) => {
          const r = await approve(x, play, kind);
          refused = r.text;
          return r;
        });
        // A refused approval names what comes first, and that has to work as well. What it names after "Then" comes later.
        const named = [...refused.matchAll(/gw (?:todo done \S+ [\w.-]*\w(?: --value "[^"]*")?|reject \S+ --gate B --to build --comment "[^"]*")/g)].map((m) => m[0]).slice(0, 1);
        for (const command of new Set([...printed(f, play), ...named])) {
          if (/^gw (?:show|logs|questions|approve) |^gw reject .*<their words>/.test(command)) continue; // read only, or the gate's own decision, taken above
          await go(command, (x) => type(x, kind, command));
        }
      } finally {
        running--;
      }
    }
  };
  let running = 0;
  await Promise.all([work(), work(), work(), work()]);
  return { ways, name };
}

const STATES = {
  open: () => {},
  closed: (f: Factory, kind: Kind) => sign(f, { status: "done", value: kind === "value" ? "C1" : null, doneBy: "dana", doneAt: "2020-01-01T00:00:00.000Z" }),
  "closed late": (f: Factory, kind: Kind) => void recordPersonTodoDone(f, ref, TODO, { by: "dana", ...(kind === "value" ? { value: "C0999" } : {}) }),
  [EDITED]: (f: Factory) => {
    writeFileSync(join(f.root, "setup.before"), readFileSync(setupFile(f), "utf8"));
    edit(f);
  },
  "approved files changed": (f: Factory) => {
    const p = join(playDir(f, ref), "verification.md");
    writeFileSync(p, `${readFileSync(p, "utf8")}\nedited\n`);
  },
} satisfies Record<string, (f: Factory, kind: Kind) => void>;

async function states(kind: Kind): Promise<[string, Factory][]> {
  const out: [string, Factory][] = [];
  for (const [what, make] of Object.entries(STATES)) {
    const ready = copy(base[kind]);
    make(ready, kind);
    out.push([`${what}, ready`, ready]);
    const blocked = copy(ready.root);
    await advance(blocked, ref, { runner: runner({}), maxSteps: 1 });
    const play = loadPlay(blocked, ref);
    if (play.status !== "blocked") continue; // nothing stops it: it published
    out.push([`${what}, blocked`, blocked]);
    const manual = copy(blocked.root);
    savePlay(manual, { ...play, status: "manual" });
    out.push([`${what}, manual`, manual]);
    const stopped = copy(blocked.root);
    savePlay(stopped, { ...play, status: "stopped", statusMessage: "stopped by the user" });
    out.push([`${what}, stopped`, stopped]);
    // The stop was about the to-do, and the file was edited after it.
    if (what === "open") {
      const later = copy(blocked.root);
      STATES[EDITED](later);
      out.push([`stopped on the to-do, then ${EDITED}`, later]);
    }
  }
  return out;
}

/** Runs all of it, and names each command that did nothing and each place with no way to a published play. */
export async function everyWayOn(kind: Kind): Promise<void> {
  const { ways, name } = await explore(kind, await states(kind));
  const wrong: string[] = [];
  for (const [key, out] of ways) {
    const at = `${name.get(key)}\n    ${key.slice(0, 700)}`;
    for (const w of out) if (w.to === key && !saidFirst(w)) wrong.push(`${at}\n  ${w.did} changed nothing (exit ${w.code}), and the next step had said "${w.told.slice(0, 200)}": ${w.says.trim().slice(0, 600)}`);
  }
  // Walk back from the published ones: any place not met has no way to one.
  const ends = new Set([...ways.keys()].filter((k) => JSON.parse(k)[1] === "done"));
  for (let grew = true; grew; ) {
    grew = false;
    for (const [key, out] of ways) if (!ends.has(key) && out.some((w) => ends.has(w.to))) grew = Boolean(ends.add(key));
  }
  for (const key of ways.keys()) if (!ends.has(key)) wrong.push(`no way on from ${name.get(key)}\n    ${key.slice(0, 700)}`);
  expect(wrong.join("\n\n")).toBe("");
  expect(ways.size).toBeGreaterThan(10);
  expect(ways.size).toBeLessThan(MOST);
}
