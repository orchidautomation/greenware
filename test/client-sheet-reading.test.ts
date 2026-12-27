/**
 * ORCHID-763: nobody says yes to a line of the client sheet they weren't shown, or that read as settled when it is a
 * guess. The page and a refresh stop at each screenful, say how sure each line is, and count what is still open beside
 * the yes.
 */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { approve, readThrough, reviewSheet, sheetLines, sinceLines } from "../src/cli/client-sheet.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { type ClientPart, factsHash, type SheetFact } from "../src/core/client-facts.ts";
import { clientParts } from "../src/core/client-parts.ts";
import { approveSheet, buildSheet, previewSheet, refreshSheet } from "../src/core/client-sheet.ts";
import { clientDir } from "../src/core/factory.ts";
import { createPlay, playDir, readEvents } from "../src/core/play.ts";
import { type FoundOwner, loadReps, readRep, saveReps, WHO_NODE } from "../src/core/reps.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
beforeEach(() => { t = tempFactory(); });
afterEach(() => t.cleanup());

const AT = "2026-12-01T00:00:00.000Z";
const flat = (lines: readonly string[]) => Bun.stripANSI(lines.join(" ")).replace(/\s+/g, " ");
/** What the client's deals say, with nobody's word on it. */
const found = (owners: FoundOwner[]) => writeSignedRecord(t.f, join(clientDir(t.f, "acme"), "reps", "reps.json"), "reps.json", { reps: loadReps(t.f, "acme").reps, found: { at: AT, workspace: "ws_demo", owners, noOwner: 0, partial: false }, versions: loadReps(t.f, "acme").versions });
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
  expect(said).toContain("reps.unnamed was: nothing now: 1 owner has no name yet. What this owner has stays held until somebody names them.");
  expect(said).toContain("own3 (3 won and 1 open deal)");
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
  // Twelve who left with nobody to take over are questions.
  const gone = [...Array(40)].flatMap((_, i) => (i % 10 < 3 ? [`own${i + 1}`] : []));
  saveReps(t.f, "acme", gone.map((id) => readRep(id, "left, nobody takes over")), "sam");
  found([...Array(40)].map((_, i) => (i % 10 < 3 ? owner(i + 1) : known(i + 1))));
  const early = await setup([""]);
  // One Enter used to approve all of it.
  expect([early.approved, loadReps(t.f, "acme").reps.length]).toEqual([false, 12]);
  const all = await setup([...Array(40)].map(() => ""));
  expect(all.approved).toBe(true);
  expect(loadReps(t.f, "acme").reps).toHaveLength(40);
  const last = all.asked.at(-1)!;
  expect(all.asked.slice(0, -1).every((x) => /^\d+ of \d+ lines shown · Enter for more, n to stop, or fix a line › $/.test(x.q) && x.since.length <= 20)).toBe(true);
  expect(all.asked[0]!.since.join("\n")).toContain("12 questions first");
  expect(last.q).toStartWith("Press Enter to approve");
  expect(last.since.length).toBeLessThanOrEqual(22);
  expect(flat(last.since)).toContain("12 questions still open. What 12 owners own stays held until you say who they are.");
});

/** An owner the deals name one way and Clay's user link another. */
const disputed = (n: number, won = 9, second = "Pat Osei"): FoundOwner => owner(n, { won, open: 1, says: [{ name: "Riley Novak", email: "riley@acme.example", won, open: 0 }, { name: second, email: "pat@acme.example", won: 0, open: 1 }] });

test("an owner Clay names two ways: the page shows both and recommends neither, and one Enter holds the work", async () => {
  found([disputed(1), known(2)]);
  const { approved, log, asked } = await setup([...Array(9)].map(() => ""));
  const page = flat(log);
  expect(page).toContain("Riley Novak, riley@acme.example (9 won deals); Pat Osei, pat@acme.example (1 open deal)");
  expect(page).toContain("1. Riley Novak, riley@acme.example, active 2. Pat Osei, pat@acme.example, active 3. hold for now (recommended)");
  expect(page).toContain('To pick another: --correct "reps.own1=<number>". In your own words, for example: --correct "reps.own1=Riley Novak, riley@acme.example, active"');
  expect(flat(asked.at(-1)!.since)).toContain("1 question still open. What 1 owner owns stays held until you say who that is.");
  expect(approved).toBe(true);
  expect(loadReps(t.f, "acme").reps.map((r) => r.ownerId)).toEqual(["own2"]);
  // More deals make no other question, though another rep changed too; another person on it does.
  const since = async (...owners: FoundOwner[]) => { found(owners); return (await refreshSheet(t.f, "acme", reps())).changes!.map((c) => c.key); };
  expect(await since(disputed(1, 12), known(2), owner(3))).toEqual(["reps.unnamed"]);
  expect(await since(disputed(1, 9, "Sam Idris"), known(2))).toEqual(["reps.own1"]);
  // The number of a person picks them, in full.
  expect(yes("reps.own1=2").kind).toBe("approved");
  expect(loadReps(t.f, "acme").reps.find((r) => r.ownerId === "own1")).toMatchObject({ name: "Sam Idris", email: "pat@acme.example", status: "active" });
});

test("sixty owners without a name are one line of the page: no question, no gap, and nobody recorded as anything", async () => {
  found([...Array(60)].map((_, i) => owner(i + 1)));
  const page = sheet();
  expect(page.sections[0]!.facts).toHaveLength(1);
  const { approved, log } = await setup([...Array(9)].map(() => ""));
  const at = log.findIndex((l) => l.includes("Sales reps"));
  const lines = log.slice(at, log.findIndex((l, i) => i > at && !l.trim()));
  expect(lines.length).toBeLessThan(9);
  expect(flat(lines)).toContain("60 owners have no name yet. What these owners have stays held until somebody names them. Nothing waits for that until a play sends work to one of them: its Gate A asks then. To name them now: gw client reps acme");
  expect(flat(log)).not.toMatch(/questions? (?:first|still open)|[1-9]\d* gap/);
  expect(approved).toBe(true);
  expect(loadReps(t.f, "acme").reps).toEqual([]);
  expect(() => yes("reps.own1=Sam Idris, sam@acme.example, active")).toThrow('The page has no line "reps.own1" to correct, so nothing was saved. Who an owner is goes on the rep list: gw client reps acme');
  // The page that was approved keeps no word about each of them either.
  expect(readdirSync(clientDir(t.f, "acme"), { recursive: true }).filter((x) => !String(x).startsWith("reps") && statSync(join(clientDir(t.f, "acme"), String(x))).isFile() && /hold for now/.test(readFileSync(join(clientDir(t.f, "acme"), String(x)), "utf8")))).toEqual([]);
});

test("a confirmed rep Clay now calls someone else waits for a decision, and isn't counted among the held", () => {
  saveReps(t.f, "acme", [readRep("own1", "Riley Novak, riley@acme.example")], "sam");
  found([owner(1, { says: [{ name: "Pat Osei", email: "pat@acme.example", won: 1, open: 1 }] }), owner(2)]);
  const page = flat(sheetLines(t.f, sheet(), 80));
  expect(page).toContain("Riley Novak keeps getting this work until you choose");
  expect(page).toContain("1 question still open. 1 owner waits for your decision: the rep who has the work now keeps it until you choose.");
  const o = yes();
  expect(o).toMatchObject({ kind: "approved", sheet: { approved: { current: true } } });
  expect(loadReps(t.f, "acme").reps).toMatchObject([{ name: "Riley Novak", by: "sam" }]);
  // Someone who left with nobody to take over gets nothing meanwhile, whatever Clay calls them.
  saveReps(t.f, "acme", [readRep("own1", "left, nobody takes over")], "sam");
  expect(flat(sheetLines(t.f, sheet(), 80))).toMatch(/What 1 owner owns stays held until you say who that is\. (?!.*waits for your decision)/);
});

test("keeping a rep settles only what the page showed: a code from before Clay said more no longer fits, and the yes says what it settled", async () => {
  saveReps(t.f, "acme", [readRep("own1", "Riley Novak, riley@acme.example")], "sam");
  const clay = (pat: number) => found([owner(1, { says: [{ name: "Riley Novak", email: "riley@acme.example", won: 5, open: 0 }, { name: "Pat Osei", email: "pat@acme.example", won: pat, open: 0 }] })]);
  const keep = "reps.own1=Riley Novak, riley@acme.example, active";
  const say = (expect: string) => approve(t.f, "acme", { expect, corrections: [keep], parts: reps(), width: 80 });
  clay(1);
  const before = sheet().hash;
  // Most deals name Pat now: the line reads the same, but nobody was shown this.
  clay(9);
  expect((await say(before)).outcome.kind).toBe("changed");
  expect(loadReps(t.f, "acme").reps[0]!.despite).toBeUndefined();
  clay(1);
  const done = await say(sheet().hash);
  const { settled } = done.outcome as { settled: string[] };
  expect(settled).toHaveLength(1);
  expect(settled[0]).toStartWith("Kept as you said: owner own1 is Riley Novak");
  expect(flat(done.lines)).toContain(`${settled[0]}.`);
  expect(sheet().sections[0]!.facts[0]!.ask).toBeUndefined();
  clay(9);
  expect(sheet().sections[0]!.facts[0]!.ask!.question).toContain("Pat Osei");
});

test("nobody's page leaves out that a person may not work there any more, at 80 columns and before the yes", () => {
  found([...Array(12)].map((_, i) => (i % 3 ? known(i + 1) : { ...known(i + 1), active: true as const })));
  const lines = sheetLines(t.f, sheet(), 80).map((l) => Bun.stripANSI(l));
  const until = lines.findIndex((l) => l.includes("--expect"));
  expect(lines.slice(0, until).every((l) => l.length <= 80)).toBe(true);
  const page = flat(lines.slice(0, until));
  for (let n = 1; n <= 12; n++) expect(page).toContain(`person${n}@acme.example, ${(n - 1) % 3 ? "not known whether they still work there" : "active"}`);
});

test("the yes says which plays a changed rep touches, as the list tells it, and a preview tells no play", async () => {
  const play = createPlay(t.f, "acme", "hand new accounts to their rep", { id: "p-01" });
  writeFileSync(join(playDir(t.f, play), "plan.md"), `# Plan\n\n## Graph\n\n| Node | Type | Goes to | Who gets it |\n|---|---|---|---|\n| ${WHO_NODE} | code | — | — |\n`);
  const told = () => readEvents(t.f, play).filter((e) => JSON.stringify(e.data).includes("rep list changed")).length;
  found([known(1)]);
  expect(previewSheet(t.f, "acme", { expect: sheet().hash, by: "dana", parts: reps() })).toMatchObject({ kind: "approved", plays: [] });
  expect(told()).toBe(0);
  const done = await approve(t.f, "acme", { expect: sheet().hash, corrections: [], parts: reps(), width: 80 });
  expect(done.outcome).toMatchObject({ kind: "approved", plays: [{ play: "acme/p-01", state: "waiting", sendsToEarlier: false, command: null }] });
  expect(told()).toBe(1);
  const [said] = (done.outcome as { plays: { says: string }[] }).plays;
  expect(flat(done.lines)).toContain(`Plays that hand work to these reps: - ${said!.says}`);
  // The same list again is no change to tell.
  expect(await approve(t.f, "acme", { expect: sheet().hash, corrections: [], parts: reps(), width: 80 })).toMatchObject({ outcome: { plays: [] } });
  // One with something to run has its command whole on a line of its own.
  const command = 'gw idea acme "change acme/p-02: use the current rep list, whatever else it does"';
  const live: ClientPart = { ...part("reps", fact("own1")), accept: () => ({ plays: [{ play: "acme/p-02", state: "published", sendsToEarlier: true, says: "acme/p-02 is published, and still sends to the earlier rep until it's updated", command }] }) };
  expect((await approve(t.f, "acme", { expect: buildSheet(t.f, "acme", [live]).hash, corrections: [], parts: [live], width: 80 })).lines).toContain(`  ${command}`);
  // One whose Publish never finished says how to find out.
  const cut: ClientPart = { ...part("reps", fact("own3")), accept: () => ({ plays: [{ play: "acme/p-03", state: "unknown", sendsToEarlier: false, says: "It isn't known whether acme/p-03 is published: Publish didn't finish", command: "gw retry acme/p-03" }] }) };
  expect((await approve(t.f, "acme", { expect: buildSheet(t.f, "acme", [cut]).hash, corrections: [], parts: [cut], width: 80 })).lines).toContain("  gw retry acme/p-03");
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
  const tail = (...facts: SheetFact[]) => flat(sheetLines(t.f, buildSheet(t.f, "acme", [part("fields", ...facts)]), 80).slice(-7));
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
