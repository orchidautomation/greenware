/**
 * ORCHID-763: a numbered answer is the person or the words that stood at that number on the page it was typed for, on
 * whatever page it is sent with later; a yes that says somebody still works there says so where it is given; and a yes
 * saves every guess it covers, also one that was held at the yes before.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { approve, reviewSheet, sheetLines } from "../src/cli/client-sheet.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { type ClientPart, factsHash, type SheetFact } from "../src/core/client-facts.ts";
import { clientParts } from "../src/core/client-parts.ts";
import { type ClientSheet, buildSheet, previewSheet, recordShown, refreshSheet, withoutNumbers } from "../src/core/client-sheet.ts";
import { clientDir } from "../src/core/factory.ts";
import { type FoundOwner, loadReps, readRep, saveReps } from "../src/core/reps.ts";
import { sheetApprovals } from "../src/core/sheet-approvals.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(100_000);
let t: TempFactory;
beforeEach(() => { t = tempFactory(); });
afterEach(() => t.cleanup());

const AT = "2026-12-01T00:00:00.000Z";
const flat = (lines: readonly string[]) => Bun.stripANSI(lines.join(" ")).replace(/\s+/g, " ");
const found = (owners: FoundOwner[], reps = loadReps(t.f, "acme").reps) => writeSignedRecord(t.f, join(clientDir(t.f, "acme"), "reps", "reps.json"), "reps.json", { reps, found: { at: AT, workspace: "ws_demo", owners, noOwner: 0, partial: false }, versions: loadReps(t.f, "acme").versions });
const owner = (n: number, over: Partial<FoundOwner> = {}): FoundOwner => ({ ownerId: `own${n}`, won: n, open: 1, ...over });
const POOL = ["Kim Lee", "Lou Ray", "Mia Ott", "Ned Fox", "Ola Berg", "Pia Holm"];
const mail = (name: string) => `${name.split(" ")[0]!.toLowerCase()}@acme.example`;
/** An owner for whom Clay names these people, each with so many won deals. */
const between = (people: Array<[string, number]>, id = 1) => owner(id, { won: people.reduce((n, [, w]) => n + w, 0), open: 0, says: people.map(([name, won]) => ({ name, email: mail(name), won, open: 0 })) });
const repsOnly = (): ClientPart[] => clientParts().filter((p) => p.id === "reps").map((p) => ({ ...p, collect: async () => [] }));
const fact = (key: string, over: Partial<SheetFact> = {}): SheetFact => ({ key, says: `${key} is so`, evidence: `${key} evidence`, state: "proposed", asOf: AT, ...over });
const show = (parts: ClientPart[]): ClientSheet => { const sheet = buildSheet(t.f, "acme", parts); recordShown(t.f, sheet); return sheet; };
/** What a printed command sends when somebody runs it. */
const sent = (next: string) => {
  const words = Bun.spawnSync(["/bin/bash", "-c", `gw() { printf '%s\\0' "$@"; }; ${next}`]).stdout.toString().split("\0").slice(0, -1);
  return { expect: words[words.indexOf("--expect") + 1]!, corrections: words.flatMap((w, i) => (words[i - 1] === "--correct" ? [w] : [])) };
};
const BARE = /=\s*\d+\s*(?:["']|$)/;

/** The same numbers every time. */
const dice = (seed: number) => { let x = seed * 2654435761 >>> 0; return (n: number) => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x % n; }; };
const shuffled = <T>(all: readonly T[], roll: (n: number) => number): T[] => { const out = [...all]; for (let i = out.length - 1; i > 0; i--) { const j = roll(i + 1); [out[i], out[j]] = [out[j]!, out[i]!]; } return out; };
/** Two to five of them, in whatever order the deals now put them. */
const some = <T>(all: readonly T[], roll: (n: number) => number) => shuffled(all, roll).slice(0, 2 + roll(4));

/** Send it, and run whatever command is printed, as a person who only presses Enter does. */
async function sendUntilTaken(parts: () => ClientPart[], expectCode: string, typed: string, between: () => void) {
  let send = { expect: expectCode, corrections: [typed] };
  const said: string[] = [];
  for (let i = 0; i < 4; i++) {
    if (i < 2) between();
    const o = await approve(t.f, "acme", { ...send, parts: parts(), width: 80 });
    said.push(...o.lines);
    if (o.outcome.kind === "approved") return { said, taken: true };
    expect(o.next).not.toMatch(BARE);
    send = sent(o.next);
    if (send.corrections.some((x) => x.includes("=<"))) return { said, taken: false };
  }
  return { said, taken: false };
}

/** Guided setup: type it, let the page change under it, and press Enter until it is approved. */
async function enterUntilTaken(parts: () => ClientPart[], typed: (sheet: ClientSheet) => string, between: () => void, rows: number | null) {
  const log: string[] = [];
  let step = 0;
  const approved = await reviewSheet(t.f, "acme", async (q) => {
    // Typed while reading on, or at the end.
    if (step === 0) {
      step = 1;
      const words = typed(buildSheet(t.f, "acme", parts()));
      // Clay may have changed since the page came up, before anything was typed.
      if (rows === null) between();
      return words;
    }
    if (/Enter for more/.test(q)) return "";
    if (step > 8 || /: answer /.test(q)) return null;
    if (step++ < 3) between();
    return "";
  }, (l) => log.push(l), parts(), () => ({ columns: 80, rows }));
  return { approved, said: log.map((l) => Bun.stripANSI(l)) };
}

for (const how of ["on the command line", "in guided setup"] as const) {
  test(`${how}, a rep's number saves the person who stood there, or nobody, however Clay changes before the yes`, async () => {
    let [kept, dropped] = [0, 0];
    for (let seed = 1; seed <= 24; seed++) {
      const roll = dice(seed);
      const mix = () => found([between(some(POOL, roll).map((x) => [x, 1 + roll(9)])), owner(2, { name: "Zed Orr", email: "zed@acme.example", from: "Clay's users" })]);
      found([], []);
      mix();
      const pick = 1 + roll(2);
      const whoAt = (sheet: ClientSheet) => sheet.sections[0]!.facts.find((x) => x.key === "own1")!.ask!.options[pick - 1]!;
      let shown = "";
      const first = show(repsOnly());
      const typed = (sheet: ClientSheet) => { shown = whoAt(sheet); return `reps.own1=${pick}`; };
      const { said } = how === "in guided setup" ? await enterUntilTaken(repsOnly, typed, mix, seed % 2 ? 14 : null) : await sendUntilTaken(repsOnly, first.hash, typed(first), mix);
      const saved = loadReps(t.f, "acme").reps.find((r) => r.ownerId === "own1");
      expect([seed, saved ? `${saved.name}, ${saved.email}, active` : shown]).toEqual([seed, shown]);
      expect(flat(said)).not.toMatch(/reps\.own1=\d/);
      // Nobody else is ever said to be what a yes would save, or did.
      expect(flat(said).split("own1 is ").slice(1).filter((x) => !x.startsWith(shown))).toEqual([]);
      if (saved) kept++; else { dropped++; expect(flat(said)).toContain(`Not kept: reps.own1=${shown}.`); }
    }
    // Both happen, or this says nothing.
    expect(Math.min(kept, dropped)).toBeGreaterThan(2);
  });

  test(`${how}, the same goes for every other numbered question, whether or not it has a recommended answer`, async () => {
    const OPTIONS = ["Yes means a customer", "No means a customer", "Keep: nobody in \"legal\"", "Research: $5 & up", "As neither; ask at Gate A", "As closed-won"];
    let [kept, dropped] = [0, 0];
    for (let seed = 1; seed <= 24; seed++) {
      const roll = dice(seed + 100);
      let options = some(OPTIONS, roll);
      let question = "Which?";
      const got: string[] = [];
      const parts = (): ClientPart[] => {
        const facts = [fact("a", { state: "gap", ask: { question, options, ...(seed % 2 ? { recommended: options[0]! } : {}) } }), fact("b")];
        return [{ id: "fields", collect: async () => [], section: () => ({ id: "fields", title: "Fields", facts, hash: factsHash(facts) }), accept: (_f, _c, said, _by, _shown, preview) => { if (!preview && said.a) got.push(said.a); } }];
      };
      const mix = () => { options = some(OPTIONS, roll); if (roll(4) === 0) question = `Which of ${roll(90)}?`; };
      const pick = 1 + roll(2);
      let shown = "";
      const typed = (sheet: ClientSheet) => { shown = sheet.sections[0]!.facts[0]!.ask!.options[pick - 1]!; return `a=${pick}`; };
      const first = show(parts());
      const live = parts();
      // The page is drawn from whatever holds at that moment, as it is for real.
      const now = (): ClientPart[] => [{ ...live[0]!, section: () => parts()[0]!.section(t.f, "acme") }];
      const { said } = how === "in guided setup" ? await enterUntilTaken(now, typed, mix, null) : await sendUntilTaken(now, first.hash, typed(first), mix);
      expect([seed, got.filter((x) => x !== shown)]).toEqual([seed, []]);
      expect(flat(said)).not.toMatch(/\ba=\d/);
      if (got.length) kept++; else dropped++;
    }
    expect(Math.min(kept, dropped)).toBeGreaterThan(2);
  });
}

test("the answer that swapped places: the printed command names the person, and an answer that is gone is said to be", async () => {
  found([between([["Kim Lee", 5], ["Lou Ray", 2]])]);
  const code = show(repsOnly()).hash;
  found([between([["Kim Lee", 5], ["Lou Ray", 9]])]);
  const swapped = await approve(t.f, "acme", { expect: code, corrections: ["reps.own1=1"], parts: repsOnly(), width: 80 });
  expect(swapped.next).toContain('--correct "reps.own1=Kim Lee, kim@acme.example, active"');
  found([between([["Mia Ott", 5], ["Lou Ray", 9]])]);
  const gone = await approve(t.f, "acme", { ...sent(swapped.next), parts: repsOnly(), width: 80 });
  expect(gone.outcome).toMatchObject({ kind: "changed", kept: [], dropped: ["reps.own1=Kim Lee, kim@acme.example, active"] });
  expect(flat(gone.lines)).toContain("The page doesn't ask that any more, or no longer has that answer. Answer it again on the page as it is now.");
  expect(gone.next).not.toContain("--correct");
  // A code this computer knows nothing of: words stand for themselves, and a number for nobody.
  const old = await approve(t.f, "acme", { expect: "0123456789ab", corrections: ["reps.own1=1", "own1=Kim Lee, kim@acme.example, active"], parts: repsOnly(), width: 80 });
  expect(old.outcome).toMatchObject({ kind: "changed", dropped: ["reps.own1=1"], kept: ["own1=Kim Lee, kim@acme.example, active"] });
  // One that is no answer is a blank in the command, which isn't taken either.
  const now = show(repsOnly()).hash;
  const refused = await approve(t.f, "acme", { expect: now, corrections: ["reps.own1=7"], parts: repsOnly(), width: 80 }).then(() => "", (e: Error) => e.message);
  expect(refused).toContain('--correct "reps.own1=<your answer>"');
  await expect(approve(t.f, "acme", { ...sent(refused.split("next: ")[1]!), parts: repsOnly(), width: 80 })).rejects.toThrow("still has the blank");
  expect(withoutNumbers(["reps.own1=2", "icp.size=50-1,000"])).toEqual(["reps.own1=<your answer>", "icp.size=50-1,000"]);
  expect(loadReps(t.f, "acme").reps).toEqual([]);
});

test("a yes that says people still work there names all of them beside the yes, in the prompt and in the result", async () => {
  const people = [...Array(30)].map((_, i) => owner(i + 1, { name: `Rep ${"ABCDEFGHIJKLMNOPQRSTUVWXYZ"[i % 26]}${i > 25 ? "b" : "a"}`, email: `rep${i}@acme.example`, from: "Clay's users", ...(i === 4 ? { active: true as const } : {}) }));
  found(people);
  const names = people.filter((x) => !x.active).map((x) => `${x.name} (${x.ownerId})`);
  const page = sheetLines(t.f, show(repsOnly()), 80, false, repsOnly()).map((l) => Bun.stripANSI(l));
  const beside = flat(page.slice(page.findIndex((l) => l.startsWith("Approving says"))));
  expect(beside).toStartWith(`Approving says these 29 reps still work there and gives each the work they own: ${names.join(", ")}.`);
  expect(beside).toContain("--expect");
  const log: string[] = [];
  const asked: string[] = [];
  const answers = [`reps.own1=left, nobody takes over`];
  await reviewSheet(t.f, "acme", async (q) => { asked.push(q); return answers.shift() ?? ""; }, (l) => log.push(l), repsOnly(), () => ({ columns: 80, rows: null }));
  expect(asked[0]).toContain("Press Enter to approve, saying 29 reps still work there, or fix");
  expect(asked[1]).toContain("with 1 correction, saying 28 reps still work there");
  const rest = names.slice(1);
  expect(flat(log)).toContain(`Approving says these 28 reps still work there and gives each the work they own: ${rest.join(", ")}.`);
  const result = flat(log.slice(log.findIndex((l) => l.includes("Approved acme's sheet"))));
  expect(result).toContain(`This yes says these 28 reps still work there: ${rest.join(", ")}.`);
  // Everybody it confirmed is named, the one Clay shows as active too.
  for (const x of people.slice(1)) expect(result).toContain(`${x.ownerId} is ${x.name}, ${x.email}, active`);
  // The same yes once more: nothing to approve, and nothing more in the log.
  const again = await approve(t.f, "acme", { expect: show(repsOnly()).hash, corrections: [], parts: repsOnly(), width: 80 });
  expect(flat(again.lines)).toContain("and nothing changed since: there was nothing to approve again.");
  expect(sheetApprovals(t.f, "acme")).toHaveLength(1);
  // One that does change something is on record.
  await approve(t.f, "acme", { expect: show(repsOnly()).hash, corrections: ["reps.own2=left, nobody takes over"], parts: repsOnly(), width: 80 });
  expect(sheetApprovals(t.f, "acme")).toHaveLength(2);
});

test("another person isn't said to be kept, 'Hold for now.' holds, and a refresh is silent about a rep who didn't change", async () => {
  found([between([["Kim Lee", 5], ["Lou Ray", 2]])]);
  saveReps(t.f, "acme", [readRep("own1", "Kim Lee, kim@acme.example")], "sam");
  found([between([["Kim Lee", 5], ["Lou Ray", 9]]), between([["Mia Ott", 5], ["Ned Fox", 2]], 2), owner(3)]);
  const yes = (correct: string) => approve(t.f, "acme", { expect: show(repsOnly()).hash, corrections: [correct], parts: repsOnly(), width: 80 });
  const other = await yes("reps.own1=Lou Ray, lou@acme.example, active");
  expect(flat(other.lines)).not.toContain("Kept as you said");
  expect(flat(other.lines)).toContain("Lou Ray, lou@acme.example, active");
  expect((await yes("reps.own2=Hold for now.")).outcome.kind).toBe("approved");
  expect(loadReps(t.f, "acme").reps.map((r) => r.ownerId)).toEqual(["own1"]);
  // The deals now put owner 2's people the other way round, and somebody new turns up.
  found([between([["Kim Lee", 5], ["Lou Ray", 9]]), between([["Mia Ott", 2], ["Ned Fox", 5]], 2), owner(3), owner(4)]);
  expect((await refreshSheet(t.f, "acme", repsOnly())).changes!.map((c) => c.key)).toEqual(["reps.unnamed"]);
});

// ------------------------------------------------------------------ what a yes saves is what it says, however often it is given

const WAYS = ["on the command line", "in guided setup"] as const;
/** Who a page or a prompt last said still works there. */
const announced = (lines: readonly string[]): string[] => [...flat(lines).matchAll(/Approving says (?:this rep still works|these \d+ reps still work) there and gives (?:them|each) the work they own: (.*?)\. If one left/g)].at(-1)?.[1]!.split(", ") ?? [];

/** One yes with these corrections, as a person gives it: whom it said beside the yes, and what came back. */
async function yesWith(how: typeof WAYS[number], parts: ClientPart[], corrections: string[]): Promise<{ beside: string[] | null; said: string }> {
  if (how === "on the command line") {
    const page = sheetLines(t.f, show(parts), 80, false, parts);
    const sent = await approve(t.f, "acme", { expect: buildSheet(t.f, "acme", parts).hash, corrections, parts, width: 80 });
    expect(sent.outcome.kind).toBe("approved");
    // With corrections there is no page in between: the result says it.
    return { beside: corrections.length ? null : announced(page), said: flat(sent.lines) };
  }
  const log: string[] = [];
  const answers = [...corrections];
  let [beside, from] = [[] as string[], 0];
  const approved = await reviewSheet(t.f, "acme", async (q) => {
    const typed = answers.shift();
    if (typed !== undefined) return typed;
    const count = Number(/, saying (\d+) reps? still works? there/.exec(q)?.[1] ?? 0);
    beside = count ? announced(log) : [];
    expect([q, beside.length]).toEqual([q, count]);
    from = log.length;
    return "";
  }, (l) => log.push(l), parts, () => ({ columns: 80, rows: null }));
  expect(approved).toBe(true);
  return { beside, said: flat(log.slice(from)) };
}
const NOTHING = "there was nothing to approve again";

test("a file of the client's that can't be copied: the page still gives its code, and names every rep it marks", () => {
  found([owner(1, { name: "Pat Osei", email: "pat@acme.example", from: "Clay's users" }), owner(2, { name: "Kim Lee", email: "kim@acme.example", from: "Clay's users" })]);
  const parts = repsOnly();
  const locked = join(clientDir(t.f, "acme"), "notes-of-a-colleague.txt");
  writeFileSync(locked, "a note");
  chmodSync(locked, 0o000);
  try {
    expect(() => previewSheet(t.f, "acme", { parts, expect: buildSheet(t.f, "acme", parts).hash })).toThrow(/EACCES/);
    const page = sheetLines(t.f, show(parts), 80, false, parts);
    expect(announced(page).sort()).toEqual(["Kim Lee (own2)", "Pat Osei (own1)"]);
    expect(flat(page)).toContain(`gw client approve acme --expect ${buildSheet(t.f, "acme", parts).hash}`);
  } finally {
    chmodSync(locked, 0o600);
  }
});

for (const how of WAYS) {
  test(`${how}, a plain yes after a rep was held saves that rep, and the next one says there is nothing left`, async () => {
    found([owner(1, { name: "Pat Osei", email: "pat@acme.example", from: "Clay's users" }), owner(2, { name: "Kim Lee", email: "kim@acme.example", from: "Clay's users", active: true })]);
    const held = await yesWith(how, repsOnly(), ["reps.own1=hold for now"]);
    expect(held.said).not.toContain("still works there");
    expect(loadReps(t.f, "acme").reps.map((r) => r.ownerId)).toEqual(["own2"]);
    const plain = await yesWith(how, repsOnly(), []);
    expect(plain.beside).toEqual(["Pat Osei (own1)"]);
    expect(plain.said).not.toContain(NOTHING);
    expect(plain.said).toContain("This yes says this rep still works there: Pat Osei (own1).");
    expect(loadReps(t.f, "acme").reps.map((r) => [r.ownerId, r.name, r.status]).sort()).toEqual([["own1", "Pat Osei", "active"], ["own2", "Kim Lee", "active"]]);
    const log = sheetApprovals(t.f, "acme").length;
    const again = await yesWith(how, repsOnly(), []);
    expect([again.beside, sheetApprovals(t.f, "acme").length]).toEqual([[], log]);
    expect(again.said).toContain(NOTHING);
  });

  test(`${how}, whatever is held, guessed, confirmed or corrected: each yes saves what it says, and says there is nothing only when it saves nothing`, async () => {
    /** Another part with guesses that can be held: what it saved, by line. */
    const NOTES = "notes.json";
    const notes = (f: typeof t.f): Record<string, string> => { const at = join(clientDir(f, "acme"), NOTES); return existsSync(at) ? JSON.parse(readFileSync(at, "utf8")) : {}; };
    const lines = ["n1", "n2", "n3"];
    const notesPart = (): ClientPart => ({
      id: "fields", collect: async () => [],
      section: (f) => {
        const facts = lines.map((key) => fact(key, notes(f)[key] ? { says: notes(f)[key]!, state: "confirmed" } : { says: `${key} as guessed`, ...(key === "n3" ? { ask: { question: "Which?", options: ["n3 as guessed", "hold"], recommended: "n3 as guessed" } } : {}) }));
        return { id: "fields", title: "Fields", facts, hash: factsHash(facts) };
      },
      accept: (f, _c, said) => writeFileSync(join(clientDir(f, "acme"), NOTES), JSON.stringify(Object.fromEntries(lines.flatMap((key) => { const is = said[key] === "hold" ? notes(f)[key] : said[key] ?? notes(f)[key] ?? `${key} as guessed`; return is ? [[key, is]] : []; })))),
    });
    const parts = () => [notesPart(), ...repsOnly()];
    let [nothing, afterHold, people] = [0, 0, 0];
    for (let seed = 1; seed <= (how === "in guided setup" ? 14 : 30); seed++) {
      t.cleanup();
      t = tempFactory();
      const roll = dice(seed + (how === "in guided setup" ? 500 : 0));
      const owners = shuffled(POOL, roll).map((name, i) => owner(i + 1, { name, email: mail(name), from: "Clay's users", ...(roll(3) === 0 ? { active: true as const } : {}) }));
      found(owners, []);
      const known = owners.filter(() => roll(4) === 0);
      if (known.length) saveReps(t.f, "acme", known.map((o) => readRep(o.ownerId, `${o.name}, ${o.email}, active`)), "sam");
      const now = () => ({ reps: Object.fromEntries(loadReps(t.f, "acme").reps.map((r) => [r.ownerId, r.status === "left" ? "left" : `${r.name}, ${r.email}`])), notes: notes(t.f) });
      // Two yeses in a row with corrections or without, and a plain one after them.
      for (let round = 0; round < 3; round++) {
        const plain = round === 2 || roll(4) === 0;
        const before = now();
        const want = structuredClone(before);
        const corrections: string[] = [];
        const still: string[] = [];
        for (const o of owners) {
          const act = plain ? 9 : roll(6);
          const other = `New ${"ABCDEF"[o.won - 1]}by, new${o.won}@acme.example`;
          if (act < 3) corrections.push(`reps.${o.ownerId}=hold for now`);
          else if (act === 3) { corrections.push(`reps.${o.ownerId}=left, nobody takes over`); want.reps[o.ownerId] = "left"; }
          else if (act === 4) { corrections.push(`reps.${o.ownerId}=${other}, active`); want.reps[o.ownerId] = other; }
          else if (!before.reps[o.ownerId]) { want.reps[o.ownerId] = `${o.name}, ${o.email}`; if (!o.active) still.push(`${o.name} (${o.ownerId})`); }
        }
        for (const key of lines) {
          const act = plain ? 9 : roll(5);
          if (act === 0) corrections.push(`fields.${key}=hold`);
          else if (act === 1) { corrections.push(`fields.${key}=${key} in my words`); want.notes[key] = `${key} in my words`; }
          else if (!before.notes[key]) want.notes[key] = `${key} as guessed`;
        }
        const { beside, said } = await yesWith(how, parts(), corrections);
        const at = `${how} ${seed}.${round} ${corrections.join(" | ")}`;
        expect([at, now()]).toEqual([at, want]);
        if (beside) expect([at, beside.sort()]).toEqual([at, still.sort()]);
        const result = /This yes says (?:this rep still works|these \d+ reps still work) there: (.*?)\. If one left/.exec(said)?.[1]!.split(", ") ?? [];
        expect([at, result.sort()]).toEqual([at, still.sort()]);
        const same = Bun.deepEquals(before, want);
        if (!corrections.length) expect([at, said.includes(NOTHING)]).toEqual([at, round > 0 && same]);
        if (round === 2 && !same) afterHold++;
        if (still.length) people++;
      }
      const log = sheetApprovals(t.f, "acme").length;
      const last = await yesWith(how, parts(), []);
      expect([seed, last.said.includes(NOTHING), last.beside, sheetApprovals(t.f, "acme").length]).toEqual([seed, true, [], log]);
      nothing++;
    }
    // Each of them happens, or this says nothing.
    expect(Math.min(nothing, afterHold, people)).toBeGreaterThan(3);
  });
}

test("after an answer was dropped, typing another line leaves the extra Enter; answering again takes it away", async () => {
  const start = () => { found([between([["Kim Lee", 5], ["Lou Ray", 2]]), owner(2, { name: "Zed Orr", email: "zed@acme.example", from: "Clay's users", active: true })], []); };
  const setup = async (then: string[]) => {
    start();
    const log: string[] = [];
    const answers = ["reps.own1=1", "", ...then];
    let asked = 0;
    const approved = await reviewSheet(t.f, "acme", async () => {
      if (asked === 1) found([between([["Mia Ott", 5], ["Lou Ray", 2]]), owner(2, { name: "Zed Orr", email: "zed@acme.example", from: "Clay's users", active: true })], []);
      return answers[asked++] ?? null;
    }, (l) => log.push(l), repsOnly(), () => ({ columns: 80, rows: null }));
    expect(flat(log)).toContain("Not kept: reps.own1=Kim Lee, kim@acme.example, active.");
    return { approved, held: flat(log).includes("One of your answers wasn't kept"), asked };
  };
  expect(await setup(["reps.own2=left, nobody takes over", ""])).toEqual({ approved: false, held: true, asked: 5 });
  expect(await setup(["reps.own2=left, nobody takes over", "", ""])).toEqual({ approved: true, held: true, asked: 5 });
  t.cleanup();
  t = tempFactory();
  expect(await setup(["own1=1", ""])).toEqual({ approved: true, held: false, asked: 4 });
});
