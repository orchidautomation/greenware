/**
 * Every command gw prints for an approved play that waits at Publish gets it further, or its answer says what a person
 * does first, and the next step had already said so (ORCHID-770). Each state such a play can be in is made here, with what v0.20.1 left behind. From each, every
 * command that the next step, its alternatives and the stop's own text name is run as a person runs it, and again from
 * where that leads, until no new place turns up. Every place has to lead to a published play.
 */
import { afterAll, beforeAll, expect, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
import { waysNamed } from "../src/core/next.ts";
import { createPlay, listPlays, loadPlay, type PlayRef, playDir, readEvents, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { loadSetup, missingValues, recordPersonTodoDone } from "../src/core/setup.ts";
import { soundStep } from "../src/cli/views.ts";
import { nowLines } from "../src/tui/now.ts";
import { decideConfirmed as decideGate, decideShown, tempFactory } from "./helpers.ts";
import { EXTRA, json, type Kind, olderPlan, OWNER, runner, save, stages, TODO } from "./settings-play.ts";

export const ref: PlayRef = { client: "acme", id: "p" };
const REASON = "The client has no closed-won history yet";

const made: string[] = [];
export const base = {} as Record<Kind, string>;
export const copy = (root: string): Factory => {
  const to = mkdtempSync(join(tmpdir(), "gw-ways-"));
  made.push(to);
  cpSync(root, to, { recursive: true });
  return loadFactory(to);
};
const setupFile = (f: Factory) => join(playDir(f, ref), "setup.json");
/** Signs setup.json with a to-do as v0.20.1 could leave it: open, or done at a time. */
const sign = (f: Factory, todo: object, key = TODO) => {
  const { mac: _, ...setup } = json(playDir(f, ref), "setup.json");
  writeSignedRecord(f, setupFile(f), "setup.json", { ...setup, external: setup.external.map((x: { key: string }) => (x.key === key ? { ...x, ...todo } : x)) });
};

/** The same play at Gate B, before anything was said there. */
const atGate = {} as Record<Kind, string>;

/** Approved at Gate B with the to-do open and nothing said about it, as v0.20.1 let a person do. */
async function approvedOpen(kind: Kind): Promise<string> {
  const t = tempFactory();
  made.push(t.f.root);
  const settings = kind === "value";
  const r = runner(stages(kind, () => t.f));
  createPlay(t.f, "acme", "lookalikes", { id: ref.id });
  await advance(t.f, ref, { runner: r });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: r });
  if (!settings) olderPlan(playDir(t.f, ref), EXTRA[kind].external);
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: REASON });
  await advance(t.f, ref, { runner: r, maxSteps: 30 });
  if (loadPlay(t.f, ref).stage !== "gate_b") throw new Error(`the play stopped: ${loadPlay(t.f, ref).statusMessage}`);
  atGate[kind] = copy(t.f.root).root;
  const open = readFileSync(setupFile(t.f), "utf8");
  if (kind === "answer") sign(t.f, { status: "done", value: null, doneBy: "dana", doneAt: "2020-01-01T00:00:00.000Z" }, OWNER);
  sign(t.f, { status: "done", value: settings ? "C1" : null, noValue: true, doneBy: "dana", doneAt: "2020-01-01T00:00:00.000Z" });
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: REASON, ackNoStandards: true });
  writeFileSync(setupFile(t.f), open);
  savePlay(t.f, { ...loadPlay(t.f, ref), attempts: loadPlay(t.f, ref).attempts.map((a) => ({ ...a, engine: "0.20.1" })) });
  if (!isGateApproved(t.f, ref, "B") || loadPlay(t.f, ref).stage !== "publish") throw new Error("not approved at Gate B");
  return t.f.root;
}
/** Makes the approved play of this kind before a file's tests, and removes every copy after them. */
const useBase = (kind: Kind) => {
  beforeAll(async () => void (base[kind] = await approvedOpen(kind)), 60_000);
  afterAll(() => {
    for (const x of made) rmSync(x, { recursive: true, force: true });
  }, 60_000);
};

export const gw = async (f: Factory, kind: Kind, args: string[]) => {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(HERDR|GW|GREENWARE)_/.test(k)));
  const p = Bun.spawn(["bun", join(import.meta.dir, "settings-gw.ts"), ...args], { cwd: f.root, env: { ...env, NO_COLOR: "1", GW_NO_UPDATE_CHECK: "1", GREENWARE_STATE_DIR: join(f.root, "state"), PLAY_KIND: kind }, stdout: "pipe", stderr: "pipe" });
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
  const n = soundStep(f, play);
  const found = inFlightReplans(f, listPlays(f)).map((x) => x.command);
  return [...new Set([n.command, ...(n.alternatives ?? []).map((a) => a.command), ...(play.status === "gate" ? [] : waysNamed(play)), ...found].filter((c): c is string => !!c).map((c) => c.replace(" --detach", "")))];
}
/** Where a play is, as far as what a person can do from there goes. */
const place = (f: Factory) => {
  const p = loadPlay(f, ref);
  // Before Gate B has a draft again, a to-do is only open or done: what it brought back makes no difference there.
  const early = ["gate_a", "build", "verify"].includes(p.stage);
  const todos = loadSetup(f, ref)?.external.flatMap((x) => (early ? [x.status] : [x.status, x.value, ...(x.noValue ? ["no value"] : [])]));
  const at = [p.stage, p.status, isEdited(f) ? EDITED : todos];
  // What gw saw in the draft: a play that was built again is another place, though it may read the same until it is approved.
  if (p.status === "done") return JSON.stringify(["published", p.status]);
  at.push(isEdited(f) || early ? "" : missingValues(f, ref).map((x) => `${x.key}: ${x.how}`));
  // Past a reopening the usual road leads on: only what the to-do is there makes a difference.
  if (p.stage === "gate_b") return JSON.stringify([...at, printed(f, p)]);
  if (p.stage !== "publish") return JSON.stringify([...at, p.status === "blocked" || p.status === "manual" ? p.statusMessage : ""]);
  return JSON.stringify([...at, printed(f, p), p.statusMessage]);
};

interface Way { did: string; to: string; says: string; code: number; told: string }
/** What a person is told to do first, when a command got the play no further: in its answer, and in the next step before they ran it. */
const FIRST = [/undo(?:es)? the edit|setup\.json failed signature verification .*(?:next: gw doctor|next: restore \S+setup\.json from git|gw doctor says how to put it back)/i, /unpublish it/i, /is there a value to give|doesn't say whether it brings a value back/, /Recorded \S+ done|waited for is recorded|^\S+ was supplied after|^gw can't see /, /still missing: |supplied after this draft was built|gw can't see /];
/** The answer names something to do first, and what printed the command (`told`) had named the same thing. */
const saidFirst = (w: Way): boolean => {
  const says = w.says.replace(/\s+/g, " "); // gw doctor breaks its lines
  return FIRST.some((x) => x.test(says) && (!w.told || x.test(w.told)));
};

/** A person at a gate: reads it and says yes, also to publishing without what may stay open. */
async function approve(f: Factory, play: PlayState, kind: Kind): Promise<{ code: number; text: string }> {
  try {
    if (play.stage === "gate_a") decideShown(f, ref, { gate: "A", decision: "approved", waiveGold: REASON });
    else decideShown(f, ref, { gate: "B", decision: "approved", acceptUnverified: REASON, ackNoStandards: true, ackTodos: kind === "value" ? undefined : loadSetup(f, ref)?.external.filter((x) => x.status !== "done").map((x) => x.key) });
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

/** The places found so far, with the ways out of each and how each was first reached. */
interface Walk { ways: Map<string, Way[]>; name: Map<string, string> }

/** Adds every place that can be reached from the states by what gw prints, and the ways out of each. One already in `walk` was followed then. */
async function explore(kind: Kind, { ways, name }: Walk, starts: [string, Factory][]): Promise<void> {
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
        const n = soundStep(f, play);
        const listed = inFlightReplans(f, listPlays(f));
        const about = (command: string) => (play.status === "gate" ? "" : [n.reason, ...[...(n.alternatives ?? []), ...listed.map((x) => ({ command: x.command, reason: x.checks.join(". ") }))].flatMap((x) => (x.command === command ? [x.reason] : []))].join(". "));
        const go = async (did: string, act: (f: Factory) => Promise<{ code: number; text: string }>) => {
          const to = copy(f.root);
          const { code, text } = await act(to);
          ways.get(key)!.push({ did, to: add(to, `${from} > ${did}`), says: `${text}\n${loadPlay(to, ref).statusMessage}`, code, told: about(did) });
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
          let said = "";
          await go(command, async (x) => {
            const r = await type(x, kind, command);
            said = r.code ? r.text : "";
            return r;
          });
          // Asked whether there is a value: both answers are printed, and both have to work.
          for (const answer of said.replace(/\s+/g, " ").match(/gw todo done \S+ \S+ --(?:no-value|value '<your answer>')/g) ?? []) await go(answer, (x) => gw(x, kind, typed(answer)));
        }
      } finally {
        running--;
      }
    }
  };
  let running = 0;
  await Promise.all([work(), work(), work(), work()]);
}

/** The ones with less left to say come first, so each test walks its own part. */
const STATES = {
  closed: (f: Factory, kind: Kind) => sign(f, { status: "done", value: kind === "value" ? "C1" : null, doneBy: "dana", doneAt: "2020-01-01T00:00:00.000Z" }),
  "closed late": (f: Factory, kind: Kind) => void recordPersonTodoDone(f, ref, TODO, { by: "dana", ...(kind === "value" ? { value: "C0999" } : { noValue: true }) }),
  "closed late with a value, then not needed": (f: Factory) => {
    for (const said of [{ value: "C0123" }, { noValue: true }] as const) recordPersonTodoDone(f, ref, TODO, { by: "dana", ...said });
  },
  // Asked whether there is a value, the person gave one.
  "closed late with a value": (f: Factory) => void recordPersonTodoDone(f, ref, TODO, { by: "dana", value: "C0123" }),
  open: () => {},
  [EDITED]: (f: Factory) => {
    writeFileSync(join(f.root, "setup.before"), readFileSync(setupFile(f), "utf8"));
    edit(f);
  },
  "approved files changed": (f: Factory) => {
    const p = join(playDir(f, ref), "verification.md");
    writeFileSync(p, `${readFileSync(p, "utf8")}\nedited\n`);
  },
} satisfies Record<string, (f: Factory, kind: Kind) => void>;

/** Nothing on file says what the draft holds, as for one an older gw built. */
const forget = (f: Factory) => rmSync(join(playDir(f, ref), ".greenware", "draft-values.json"), { force: true });
const given = (f: Factory, key: string, doneAt: string) => sign(f, { status: "done", value: "005FAKE00001", doneBy: "dana", doneAt }, key);
const [LONG_AGO, LATER] = ["2020-01-01T00:00:00.000Z", "2099-01-01T00:00:00.000Z"];

/** An older play's to-dos that bring a value: one the draft doesn't show, by any date, with the other open or closed. The ones with less left to say come first, so each test walks its own part. */
async function answerStates(): Promise<[string, Factory][]> {
  const from = (root: string, make: (f: Factory) => void) => {
    const f = copy(root);
    make(f);
    forget(f);
    return f;
  };
  const late = (f: Factory) => given(f, OWNER, LATER);
  const unseen = (f: Factory) => given(f, OWNER, LONG_AGO);
  const notNeeded = (f: Factory) => (late(f), void recordPersonTodoDone(f, ref, OWNER, { by: "dana", noValue: true }));
  const answered = (f: Factory) => void recordPersonTodoDone(f, ref, TODO, { by: "dana", value: "C0123" });
  const both = (first: (f: Factory) => void) => (f: Factory) => (first(f), answered(f));
  const [gate, approved] = [atGate.answer, base.answer];
  const out: [string, Factory][] = [
    ["at Gate B, one not needed and the other answered", from(gate, both(notNeeded))],
    ["at Gate B, one late and the other answered", from(gate, both(late))],
    ["at Gate B, one that the draft doesn't show and the other answered", from(gate, both(unseen))],
    ["at Gate B, one not needed and the other open", from(gate, notNeeded)],
    ["at Gate B, one open and another late", from(gate, late)],
    ["at Gate B, one open and another that the draft doesn't show", from(gate, unseen)],
    ["approved, one not needed and the other answered", from(approved, both(notNeeded))],
    ["approved, one late and the other answered", from(approved, both(late))],
    ["approved, one not needed and the other open", from(approved, notNeeded)],
    ["approved, one open and another late", from(approved, late)],
    ["approved, and a value that the draft doesn't show", from(approved, (f) => (unseen(f), sign(f, { status: "done", value: null, doneBy: "dana", doneAt: LONG_AGO })))],
  ];
  const stoppedAt = async (what: string) => {
    const f = copy(out.find(([x]) => x === what)![1].root);
    await advance(f, ref, { runner: runner({}), maxSteps: 1 });
    if (loadPlay(f, ref).status !== "blocked") throw new Error(`published: ${what}`);
    return f;
  };
  const open = await stoppedAt("approved, one not needed and the other open");
  const since = (make: (f: Factory) => void) => {
    const f = copy(open.root);
    make(f);
    return f;
  };
  const as = (status: "manual" | "stopped") => since((f) => (answered(f), savePlay(f, { ...loadPlay(f, ref), status })));
  out.splice(8, 0,
    ["stopped by the user, one answered since and the other not needed", as("stopped")],
    ["left to a person, one answered since and the other not needed", as("manual")],
    ["stopped on one that is answered since, the other not needed", since(answered)],
    ["stopped on one that isn't needed since, nor the other", since((f) => void recordPersonTodoDone(f, ref, TODO, { by: "dana", noValue: true }))],
    ["stopped on one still open, the other not needed", open]);
  out.splice(-1, 0, ["stopped on a value that the draft doesn't show", await stoppedAt("approved, and a value that the draft doesn't show")]);
  return out;
}

async function states(kind: Kind): Promise<[string, Factory][]> {
  if (kind === "answer") return answerStates();
  const out: [string, Factory][] = [];
  if (kind === "word") for (const [what, said] of [["said not to be needed", { noValue: true }], ["answered", { value: "C0123" }], ["open", null]] as const) {
    const f = copy(atGate.word);
    if (said) recordPersonTodoDone(f, ref, TODO, { by: "dana", ...said });
    out.push([`at Gate B, ${what}`, f]);
  }
  for (const [what, make] of Object.entries(STATES)) {
    if (what.startsWith("closed late with a value") && kind !== "word") continue;
    const ready = copy(base[kind]);
    make(ready, kind);
    const at = out.push([`${what}, ready`, ready]) - 1;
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
      // The places with the most ahead of them come last, so each test walks its own part.
      out.push(...out.splice(at).reverse());
    }
  }
  return out;
}

/**
 * One test for each state, by name: every command that is printed from there on gets the play further. Then one over all
 * of them: each place leads to a published play. A place several states lead to is followed once, by the first of them.
 */
export function everyWayOn(kind: Kind, names: string[]): void {
  useBase(kind);
  let starts: [string, Factory][] = [];
  const left = new Set(names);
  const walk: Walk = { ways: new Map(), name: new Map() };
  const follow = async (what: string) => {
    if (!left.delete(what)) return;
    await explore(kind, walk, starts.filter(([x]) => x === what));
  };
  beforeAll(async () => void (starts = await states(kind)), 60_000);

  test.each(names)("from %s: every command gw prints gets the play further, or says what comes first", async (what) => {
    const known = new Set(walk.ways.keys());
    await follow(what);
    const wrong: string[] = [];
    for (const [key, out] of walk.ways) {
      if (known.has(key)) continue;
      for (const w of out) if (w.to === key && !saidFirst(w)) wrong.push(`${walk.name.get(key)}\n    ${key.slice(0, 700)}\n  ${w.did} changed nothing (exit ${w.code}), and the next step had said "${w.told.slice(0, 200)}": ${w.says.trim().slice(0, 600)}`);
    }
    expect(wrong.join("\n\n")).toBe("");
  }, 120_000);

  test("every place those commands lead to has a way to a published play", async () => {
    expect(starts.map(([x]) => x)).toEqual(names);
    for (const what of names) await follow(what); // run alone, nothing was followed yet
    const { ways, name } = walk;
    // Walk back from the published ones: any place not met has no way to one.
    const ends = new Set([...ways.keys()].filter((k) => JSON.parse(k)[1] === "done"));
    for (let grew = true; grew; ) {
      grew = false;
      for (const [key, out] of ways) if (!ends.has(key) && out.some((w) => ends.has(w.to))) grew = Boolean(ends.add(key));
    }
    expect([...ways.keys()].filter((k) => !ends.has(k)).map((k) => `no way on from ${name.get(k)}\n    ${k.slice(0, 700)}`).join("\n\n")).toBe("");
    expect(ways.size).toBeGreaterThan(10);
    expect(ways.size).toBeLessThan(MOST);
  }, 240_000);
}
