/**
 * ORCHID-763: a numbered answer is the person or the words that stood at that number on the page it was typed for, on
 * whatever page it is sent with later; and a yes that says somebody still works there says so where it is given.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { join } from "node:path";
import { approve, reviewSheet, sheetLines } from "../src/cli/client-sheet.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { type ClientPart, factsHash, type SheetFact } from "../src/core/client-facts.ts";
import { clientParts } from "../src/core/client-parts.ts";
import { type ClientSheet, buildSheet, recordShown, refreshSheet, withoutNumbers } from "../src/core/client-sheet.ts";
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
const found = (owners: FoundOwner[], reps = loadReps(t.f, "acme").reps) => writeSignedRecord(t.f, join(clientDir(t.f, "acme"), "reps", "reps.json"), "reps.json", { reps, found: { at: AT, owners, noOwner: 0, partial: false }, versions: loadReps(t.f, "acme").versions });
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
  const page = sheetLines(show(repsOnly()), 80).map((l) => Bun.stripANSI(l));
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
  expect((await refreshSheet(t.f, "acme", repsOnly())).changes!.map((c) => c.key)).toEqual(["reps.own4"]);
});
