/**
 * ORCHID-763: nobody says yes to a line of the client sheet they weren't shown, or that read as settled when it is a
 * guess. The page and a refresh stop at each screenful, say how sure each line is, and count what is still open beside
 * the yes.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { approve, readThrough, reviewSheet, sheetLines, sinceLines } from "../src/cli/client-sheet.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { type ClientPart, factsHash, type SheetFact } from "../src/core/client-facts.ts";
import { clientParts } from "../src/core/client-parts.ts";
import { approveSheet, buildSheet, refreshSheet } from "../src/core/client-sheet.ts";
import { clientDir } from "../src/core/factory.ts";
import { type FoundOwner, loadReps, readRep, saveReps } from "../src/core/reps.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
beforeEach(() => { t = tempFactory(); });
afterEach(() => t.cleanup());

const AT = "2026-12-01T00:00:00.000Z";
const flat = (lines: readonly string[]) => Bun.stripANSI(lines.join(" ")).replace(/\s+/g, " ");
/** What the client's deals say, with nobody's word on it. */
const found = (owners: FoundOwner[]) => writeSignedRecord(t.f, join(clientDir(t.f, "acme"), "reps", "reps.json"), "reps.json", { reps: loadReps(t.f, "acme").reps, found: { at: AT, owners, noOwner: 0, partial: false }, versions: loadReps(t.f, "acme").versions });
const owner = (n: number, over: Partial<FoundOwner> = {}): FoundOwner => ({ ownerId: `own${n}`, won: n, open: 1, ...over });
const known = (n: number) => owner(n, { name: `Person ${"ABCDEFGHIJKLMNOPQRSTUVWXYZ"[n % 26]}${"abcdefghijklmnopqrstuvwxyz"[Math.floor(n / 26)]}`, email: `person${n}@acme.example`, from: "Clay's users" });
/** The reps as they are kept, read from no Clay. */
const reps = (): ClientPart[] => clientParts().filter((p) => p.id === "reps").map((p) => ({ ...p, collect: async () => [] }));
const sheet = () => buildSheet(t.f, "acme", reps());
const yes = (...corrections: string[]) => approveSheet(t.f, "acme", { expect: sheet().hash, corrections, by: "dana", parts: reps() });
const part = (id: ClientPart["id"], ...facts: SheetFact[]): ClientPart => ({ id, collect: async () => [], section: () => ({ id, title: id, facts, hash: factsHash(facts) }), accept: () => undefined });
const fact = (key: string, over: Partial<SheetFact> = {}): SheetFact => ({ key, says: `${key} is so`, evidence: `${key} evidence`, state: "proposed", asOf: AT, ...over });

test("a refresh says a new owner is a guess, with why, and never as if somebody had confirmed it", async () => {
  saveReps(t.f, "acme", [readRep("own1", "Riley Novak, riley@acme.example")], "sam");
  expect(yes().kind).toBe("approved");
  found([owner(1), owner(2, { name: "Sam Idris", email: "sam@acme.example", from: "Clay's users" }), owner(3)]);
  const { sheet: now, changes } = await refreshSheet(t.f, "acme", reps());
  const said = flat(sinceLines(now, changes!, 80));
  expect(said).toContain("reps.own2 was: nothing now: own2 is Sam Idris, sam@acme.example, not known whether they still work there guess: Clay's users; 2 won and 1 open deal");
  expect(said).toMatch(/reps\.own3 was: nothing now: own3 isn't on the list, so what they own is held asked: .*3 won and 1 open deal Who is owner own3\?/);
  // The same where a yes finds that the page has changed.
  const old = await approve(t.f, "acme", { expect: "000000000000", corrections: [], parts: reps(), width: 80 });
  expect(old.outcome.kind).toBe("changed");
});

test("every subject says how sure a changed line is, and one a person confirmed says nothing more", async () => {
  const was = [part("icp", fact("rule", { state: "confirmed" })), part("rules", fact("a", { state: "confirmed" }))];
  approveSheet(t.f, "acme", { expect: buildSheet(t.f, "acme", was).hash, parts: was });
  const now = [part("icp", fact("rule", { state: "confirmed", says: "Another rule" })), part("rules", fact("a", { state: "confirmed" }), fact("plain", { settled: true }), fact("hole", { state: "gap", evidence: "" }))];
  const { sheet: s, changes } = await refreshSheet(t.f, "acme", now);
  expect(sinceLines(s, changes!, 80).map((l) => Bun.stripANSI(l))).toEqual([
    "  icp.rule", "    was: rule is so", "    now: Another rule",
    "  rules.plain", "    was: nothing", "    now: plain is so", "    known: plain evidence",
    "  rules.hole", "    was: nothing", "    now: hole is so", "    gap: nobody has confirmed it",
  ]);
});

test("the page a yes no longer fits shows a new guess as one, before the command that approves it", async () => {
  const old = [part("rules", fact("a"))];
  const { recordShown } = await import("../src/core/client-sheet.ts");
  const page = buildSheet(t.f, "acme", old);
  recordShown(t.f, page);
  const o = await approve(t.f, "acme", { expect: page.hash, corrections: [], parts: [part("rules", fact("a"), fact("b"))], width: 80 });
  expect(o.outcome.kind).toBe("changed");
  expect(flat(o.lines)).toContain("rules.b was: nothing now: b is so guess: b evidence");
});

test("an owner nobody has answered for isn't a change because another rep changed", async () => {
  saveReps(t.f, "acme", [readRep("own1", "Riley Novak, riley@acme.example")], "sam");
  found([owner(1), owner(2)]);
  expect(yes().kind).toBe("approved");
  await Bun.sleep(5);
  saveReps(t.f, "acme", [readRep("own1", "Pat Osei, pat@acme.example")], "sam");
  const { changes } = await refreshSheet(t.f, "acme", reps());
  expect(changes!.map((c) => c.key)).toEqual(["reps.own1"]);
  // A question that is another one now still is a change.
  const asks = (question: string) => [part("fields", fact("x", { state: "gap", ask: { question, options: ["one"], recommended: "one" } }), fact("y", { says: question }))];
  approveSheet(t.f, "acme", { expect: buildSheet(t.f, "acme", asks("First?")).hash, parts: asks("First?") });
  expect((await refreshSheet(t.f, "acme", asks("Second?"))).changes!.map((c) => c.key)).toEqual(["fields.x", "fields.y"]);
});

/** Setup on a small screen: what was asked, and what was on the screen by then. */
async function setup(answers: Array<string | null>, rows: number | null = 24) {
  const log: string[] = [];
  const asked: Array<{ q: string; since: string[] }> = [];
  let from = 0;
  const approved = await reviewSheet(t.f, "acme", async (q) => { asked.push({ q, since: log.slice(from).map((l) => Bun.stripANSI(l)) }); from = log.length; return answers.length ? answers.shift()! : null; }, (l) => log.push(l), reps(), () => ({ columns: 80, rows }));
  return { approved, asked, log: log.map((l) => Bun.stripANSI(l)) };
}

test("40 reps: setup stops at each screenful, asks first, and says beside the prompt what is still open and held", async () => {
  found([...Array(40)].map((_, i) => (i % 10 < 3 ? owner(i + 1) : known(i + 1))));
  const early = await setup([""]);
  // One Enter used to approve all of it.
  expect([early.approved, loadReps(t.f, "acme").reps.length]).toEqual([false, 0]);
  const all = await setup([...Array(40)].map(() => ""));
  expect(all.approved).toBe(true);
  expect(loadReps(t.f, "acme").reps).toHaveLength(28);
  const last = all.asked.at(-1)!;
  expect(all.asked.slice(0, -1).every((x) => /^\d+ of \d+ lines shown · Enter for more, n to stop, or fix a line › $/.test(x.q) && x.since.length <= 20)).toBe(true);
  expect(all.asked[0]!.since.join("\n")).toContain("12 questions first");
  expect(last.q).toStartWith("Press Enter to approve");
  expect(last.since.length).toBeLessThanOrEqual(22);
  expect(flat(last.since)).toContain("12 questions still open. What 12 owners own stays held until you say who they are.");
});

test("stopping before the end approves nothing, and keeps what was typed for the code at the end", async () => {
  found([...Array(40)].map((_, i) => known(i + 1)));
  const { approved, log } = await setup(["yes", "reps.own3=Sam Idris, sam@acme.example, active", "n"]);
  expect(approved).toBe(false);
  expect(flat(log)).toContain("Read it to the end first: a yes covers all of it.");
  expect(flat(log.slice(-6))).toContain('nothing was approved. Your words, to send with that code: gw client approve acme --expect <code> --correct "reps.own3=Sam Idris, sam@acme.example, active"');
  expect(log.join("\n")).not.toContain(sheet().hash);
  expect(loadReps(t.f, "acme").reps).toEqual([]);
});

test("a correction typed while reading on is taken once the end was shown", async () => {
  found([...Array(40)].map((_, i) => known(i + 1)));
  const { approved, asked } = await setup(["reps.own3=Sam Idris, sam@acme.example, active", ...[...Array(40)].map(() => "")]);
  expect(approved).toBe(true);
  expect(asked.at(-1)!.q).toStartWith("Press Enter to approve with 1 correction");
  expect(loadReps(t.f, "acme").reps.find((r) => r.ownerId === "own3")!.name).toBe("Sam Idris");
});

test("a window too small to read in approves nothing", async () => {
  found([known(1), known(2)]);
  const { approved, asked, log } = await setup([""], 6);
  expect([approved, asked.length]).toEqual([false, 0]);
  expect(flat(log)).toContain("This window is too small to show what a yes covers");
  expect(await readThrough(["one"], { ask: async () => "", print: () => undefined, size: () => ({ columns: 80, rows: null }) })).toBeNull();
});

test("what is still open is said with the command, and a question that needs an answer isn't called recommended", () => {
  const ask = { question: "Which?", options: ["one", "two"] };
  const tail = (...facts: SheetFact[]) => flat(sheetLines(buildSheet(t.f, "acme", [part("fields", ...facts)]), 80).slice(-7));
  expect(tail(fact("a", { ask }), fact("b", { ask: { ...ask, recommended: "one" } }))).toContain("2 questions still open. Nothing is approved until you answer 1 of them. Approving takes the recommended answer to 1 of them.");
  expect(tail(fact("a", { ask }))).toContain("1 question still open. Nothing is approved until you answer it.");
  expect(tail(fact("a"))).not.toContain("still open");
});

test("gw client sheet in a real terminal gives the code only after the end of the page", async () => {
  found([...Array(40)].map((_, i) => known(i + 1)));
  const state = join(t.f.root, "state");
  mkdirSync(state);
  const run = async (keys: (screen: () => string, type: (s: string) => void) => Promise<void>) => {
    let screen = "";
    const child = Bun.spawn(["bun", join(import.meta.dir, "..", "src", "cli", "main.ts"), "client", "sheet", "acme"], {
      cwd: t.f.root,
      env: { PATH: `${join(process.execPath, "..")}:/usr/bin:/bin`, HOME: state, TERM: "xterm-256color", GW_HOME: t.f.root, GREENWARE_STATE_DIR: state, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_TWIN_WORKSPACE: "empty", GW_NO_UPDATE_CHECK: "1" },
      terminal: { cols: 80, rows: 24, data: (_: unknown, d: Uint8Array) => void (screen += Buffer.from(d).toString("utf8")) },
    } as Parameters<typeof Bun.spawn>[1]);
    const { terminal } = child as unknown as { terminal: { write(s: string): void; close(): void } };
    try {
      await keys(() => screen, (s) => terminal.write(s));
      await child.exited;
      await Bun.sleep(50);
      return Bun.stripANSI(screen);
    } finally {
      child.kill("SIGKILL");
      terminal.close();
    }
  };
  const until = async (is: () => boolean, what: string) => { for (let i = 0; i < 1_000 && !is(); i++) await Bun.sleep(20); if (!is()) throw new Error(`never: ${what}`); };
  const prompts = (s: string) => s.split("Enter for more").length - 1;
  const stopped = await run(async (screen, type) => { await until(() => prompts(screen()) === 1, "a first page"); type("n\r"); });
  expect(flat([stopped])).toContain("nothing was approved");
  expect(stopped).not.toContain("--expect");
  const read = await run(async (screen, type) => {
    for (let n = 1; !screen().includes("--expect"); n++) {
      await until(() => prompts(screen()) >= n || screen().includes("--expect"), `page ${n}`);
      if (!screen().includes("--expect")) type("\r");
    }
  });
  expect(prompts(read)).toBeGreaterThan(2);
  expect(read).toContain("next: gw client approve acme --expect ");
});
