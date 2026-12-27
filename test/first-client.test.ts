/**
 * ORCHID-804: from sign-up to the live workflow, no screen leaves the person without a way on. A plain answer counts at
 * the prompt that asks, two sources that disagree are a question, a correction shows only what it changes, and a
 * published play says where it runs.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pageLines, reviewSheet } from "../src/cli/client-sheet.ts";
import { liveNowLines } from "../src/cli/live-now.ts";
import { runStart } from "../src/cli/start.ts";
import { type ClientPart, factsHash, type SheetFact } from "../src/core/client-facts.ts";
import { buildSheet, previewSheet } from "../src/core/client-sheet.ts";
import { type Factory, loadFactory, stateDir } from "../src/core/factory.ts";
import { listPlays, loadPlay, playDir, refString } from "../src/core/play.ts";
import { savePause } from "../src/core/pause-record.ts";
import { loadReps } from "../src/core/reps.ts";
import { movedBy } from "../src/core/sheet-lines.ts";
import { answeredSize, sizeQuestion } from "../src/core/size-question.ts";
import { loadStandards } from "../src/core/standards.ts";
import { tempFactory } from "./helpers.ts";

setDefaultTimeout(180_000);

const flat = (lines: readonly string[]) => Bun.stripANSI(lines.join(" ")).replace(/\s+/g, " ");
const AT = "2026-12-01T00:00:00.000Z";
const REP = "reps.005SIM000000001AAA";
const RILEY = "Riley Novak, riley@fernwick.example, active";
const CLAY = "Field service companies with 200–2,000 employees in North America";

describe("a first client on the twin, from gw start to the live workflow", () => {
  const env: Record<string, string | undefined> = {};
  let home = "";
  let f: Factory;
  const asked: Array<{ q: string; since: string }> = [];
  let said: string[] = [];
  beforeAll(async () => {
    for (const [k, v] of Object.entries({ GW_CLAY: "twin", GW_RUNNER: "scripted", GW_TWIN_WORKSPACE: "seeded", GW_NO_UPDATE_CHECK: "1" })) {
      env[k] = process.env[k];
      process.env[k] = v;
    }
    rmSync(join(stateDir(), "factory"), { force: true });
    home = mkdtempSync(join(tmpdir(), "gw-first-"));
    const root = join(home, "factory");
    const lines: Array<[RegExp, string]> = [
      [/demo/, "n"], [/folder|Where/i, root], [/domain/, "northwind.example"], [/short id/, ""], [/Sign in/, "y"], [/Research /, "y"],
      [/: answer 1 or 2/, RILEY], [/: answer 1 or 2/, "1"], [/^ *Press Enter to approve with 1 correction/, RILEY], [/^ *Press Enter to approve with 2 corrections/, ""], [/Pick a number/, "1"],
    ];
    let from = 0;
    const code = await runStart({
      asker: { question: async (q) => { asked.push({ q, since: flat(said.slice(from)) }); from = said.length; const i = lines.findIndex(([re]) => re.test(q)); return i < 0 ? null : lines.splice(i, 1)[0]![1]; }, close: () => {} },
      log: (l) => said.push(...Bun.stripANSI(l).split("\n")),
      hasClaude: () => true,
      hasClay: () => true,
      hasHerdr: () => false,
    });
    expect([code, lines.map(([re]) => String(re))]).toEqual([0, []]);
    f = loadFactory(root);
  });
  afterAll(() => {
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(home, { recursive: true, force: true });
    rmSync(join(stateDir(), "factory"), { force: true });
  });
  const gw = (...args: string[]) => {
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "cli", "main.ts"), ...args], { env: { ...process.env, GW_HOME: f.root, COLUMNS: "80", NO_COLOR: "1" } });
    return { code: r.exitCode, lines: r.stdout.toString().trimEnd().split("\n"), err: r.stderr.toString() };
  };

  test("the steps count up without a gap, and the last line names the command for the questions that wait", () => {
    expect(said.filter((l) => /^\d+\. /.test(l))).toEqual(["1. Tools", "2. See it work", "3. Your factory", "4. Your first client", "5. Your first play"]);
    expect(said.at(-1)).toBe(`next: gw questions ${refString(listPlays(f, "northwind")[0]!)}   # answer what the play needs from you`);
  });

  test("Clay's size and research's size are one question that Enter doesn't settle, and the answer saves the client's words", () => {
    const page = asked.find((x) => x.since.includes("Northwind: "))!.since;
    expect(page).toContain("Which company size is right? Clay's business context says 200–2,000 employees, and research proposes 50–1,000 employees.");
    expect(page).toContain(`1. Clay's business context: ${CLAY}`);
    expect(page).toContain("Nothing is approved until you answer 1 of them.");
    expect(loadStandards(f, "northwind").find((x) => x.key === "icp.company.default")!.rule).toStartWith(CLAY);
  });

  test("with two questions open a plain answer is refused with the lines to type, and with one left it is taken", () => {
    const refused = asked.find((x) => x.since.includes("Not taken"))!.since;
    expect(refused).toContain(`${REP}=${RILEY}`);
    expect(asked.map((x) => x.since).join(" ")).not.toContain("--correct");
    expect(loadReps(f, "northwind").reps).toMatchObject([{ name: "Riley Novak", email: "riley@fernwick.example", status: "active" }]);
  });

  test("a rep's correction shows that rep, and no line about anything else", () => {
    const shown = asked.find((x) => x.q.includes("Press Enter to approve with 2 corrections"))!.since;
    expect(shown).toContain(`${REP} was: `);
    expect(shown.match(/ was: /g)).toHaveLength(2); // the size that was answered, and the rep
    expect(flat(said)).not.toContain("Changed with it:");
    expect(flat(said)).not.toMatch(/icp\.check_\d was:/);
  });

  test("a line that the yes itself changes isn't shown as changed by a rep's correction", () => {
    for (const args of [["add", "globex", "--domain", "globex.example"], ["login", "globex"], ["research", "globex"]]) expect([args, gw("client", ...args).code]).toEqual([args, 0]);
    const path = join(f.root, "clients", "globex", "standards.proposed.json");
    const { standards } = JSON.parse(readFileSync(path, "utf8")) as { standards: Array<{ key: string; rule: string }> };
    // Research names no size, so there is nothing to ask: the yes takes its words, and the reading of Clay's is an old one by that.
    writeFileSync(path, JSON.stringify({ standards: standards.map((x) => (x.key === "icp.company.default" ? { ...x, rule: "Mid-market field service businesses" } : x)) }));
    const { hash } = buildSheet(f, "globex");
    const says = (corrections: string[]) => {
      const o = previewSheet(f, "globex", { expect: hash, corrections });
      if (o.kind !== "approved") throw new Error(o.kind);
      return { moved: o.moved, corrected: o.corrected.map((c) => c.key), checks: o.sheet.sections.flatMap((x) => x.facts).filter((x) => x.key.startsWith("check_")).map((x) => x.says) };
    };
    const { moved, corrected, checks } = says([`${REP}=${RILEY}`]);
    expect([moved, corrected]).toEqual([[], [REP]]);
    // In words, and with no command: the sheet is corrected at a prompt too.
    expect(checks[0]).toBe("The stated profile changed since this reading: the icp.company.default standard (v1) now says something else. The counts here are from before that.");
    expect(checks.join(" ")).not.toContain("gw client");
  });

  test("once published, the last screen and gw show have the link, the first live check and a next step that isn't gw show again", () => {
    const ref = refString(listPlays(f, "northwind")[0]!);
    expect(gw("answer", ref, "--defaults").code).toBe(0);
    gw("show", ref);
    expect(gw("approve", ref, "--gate", "A", "--waive-gold", "Twin fixture without holdouts").code).toBe(0);
    expect(liveNowLines(f, loadPlay(f, listPlays(f, "northwind")[0]!), 80)).toEqual([]); // nothing is live at Gate B
    gw("show", ref);
    const done = gw("approve", ref, "--gate", "B", "--accept-unverified", "Twin rehearsal", "--ack-no-standards");
    const { url } = JSON.parse(readFileSync(join(playDir(f, listPlays(f, "northwind")[0]!), "published.json"), "utf8")) as { url: string };
    for (const { lines } of [done, gw("show", ref), gw("run", ref)]) {
      const at = lines.indexOf("Live in Clay:");
      expect(lines[at + 1]).toBe(`  ${url}`);
      expect(lines).toContain("First live check");
      expect(flat(lines)).toContain("1. Pick records where a wrong message or record does no harm");
      expect(lines.filter((l) => l.startsWith("next: "))).toEqual(["next: gw check northwind   # reads in Clay what runs now"]);
      expect(lines.at(-1)).toStartWith("next: ");
    }
    expect(flat(done.lines)).toContain("is done: read deliverables/README.md");
  });

  test("a play that is paused, wrong or without a confirmed version is never called live", () => {
    const play = listPlays(f, "northwind")[0]!;
    const says = (p = play) => flat(liveNowLines(f, p, 80));
    expect(says()).toStartWith("Live in Clay: ");
    expect(says({ ...play, status: "retired" })).toBe("");
    expect(says({ ...play, liveNotes: { wrong: true, lines: ["x"] } })).toStartWith("Published, but not all of it runs");
    const path = join(playDir(f, play), "published.json");
    const record = readFileSync(path, "utf8");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(record), publishedSnapshotId: null }));
    expect(says()).toStartWith("Not confirmed live: its publish record names no version.");
    writeFileSync(path, JSON.stringify({ ...JSON.parse(record), workflowId: "wf_other" }));
    expect(says()).toStartWith("Not confirmed live: published.json names wf_other");
    rmSync(path);
    expect(says()).toStartWith("Not confirmed live: it finished, but its publish record");
    writeFileSync(path, record);
    const pause = { play: refString(play), client: "northwind", mode: "twin" as const, workspaceId: "ws_demo", workflowId: "wf_twin1", by: "dana", pausedAt: AT, verifiedAt: AT, problems: [], starts: [], states: [], schedules: [], sequences: [] };
    savePause(f, play, { ...pause, proven: true });
    expect(says()).toStartWith("Published, and paused with gw pause on 2026-12-01. To start it again: gw resume ");
    savePause(f, play, { ...pause, proven: false });
    expect(says()).toContain("couldn't prove that everything that starts it is stopped");
    savePause(f, play, { ...pause, proven: true, resuming: ["trg"] });
    expect(says()).toContain("Its resume didn't finish");
  });
});

describe("the prompt under a client's page", () => {
  const fact = (key: string, over: Partial<SheetFact> = {}): SheetFact => ({ key, says: `${key} is so`, evidence: `${key} evidence`, state: "proposed", asOf: AT, ...over });
  const who = (key: string, over: Partial<NonNullable<SheetFact["ask"]>> = {}) => fact(key, { state: "gap", ask: { question: `Who is ${key}?`, options: ["hold for now"], recommended: "hold for now", form: "Riley Novak, active", ...over } });
  /** What setup does with these lines and answers. */
  async function setup(facts: SheetFact[], answers: Array<string | null>, rows: number | null = null) {
    const t = tempFactory();
    try {
      const got: Record<string, string> = {};
      const parts: ClientPart[] = [{ id: "fields", collect: async () => [], section: () => ({ id: "fields", title: "Fields", facts, hash: factsHash(facts) }), accept: (_f, _c, words, _by, _shown, preview) => { if (!preview) Object.assign(got, words); } }];
      const log: string[] = [];
      const asks: string[] = [];
      const done = await reviewSheet(t.f, "acme", async (q) => { asks.push(q); return answers.shift() ?? null; }, (l) => log.push(l), parts, () => ({ columns: 80, rows }));
      return { done, got, said: flat(log), asks };
    } finally {
      t.cleanup();
    }
  }

  test("one open question takes the answer as it is typed, in words or as its number", async () => {
    const words = await setup([who("a"), fact("b")], ["Pat Osei, active", ""]);
    expect(words.asks[0]).toBe("Press Enter to approve, type your answer, or fix a line (<line>=<what is right>) › ");
    expect(words.said).toContain("To answer, type for example: Riley Novak, active");
    expect([words.done, words.got]).toEqual([true, { a: "Pat Osei, active" }]);
    const must = await setup([who("a", { options: ["one", "two"], recommended: undefined })], ["two of them", ""]);
    expect([must.done, must.got]).toEqual([true, { a: "two of them" }]);
    expect((await setup([who("a", { options: ["one", "two"], recommended: undefined })], ["2", ""])).got).toEqual({ a: "two" });
  });

  test("and takes it in the middle of the page, while a yes there still means nothing", async () => {
    const long = [who("a"), ...Array.from({ length: 40 }, (_, i) => fact(`b${i}`))];
    const r = await setup(long, ["yes", "Pat Osei, active", ...Array(12).fill("")], 24);
    expect(r.said).toContain("Read it to the end first");
    expect([r.done, r.got]).toEqual([true, { a: "Pat Osei, active" }]);
  });

  test("words that hold a line's name or an = go to no other line", async () => {
    const r = await setup([who("a"), fact("closed_won")], ["closed won = Closed Won", "closed_won=Closed Won", "", ""]);
    expect(r.said).toContain("Not taken: gw can't tell which line that is for.");
    expect([r.done, r.got]).toEqual([true, { closed_won: "Closed Won" }]);
  });

  test("with several open, or none, the refusal shows lines that work right there", async () => {
    const two = await setup([who("a"), who("b")], ["Pat Osei, active", "fields.b=Pat Osei, active", "Lou Ray, active", ""]);
    expect(two.asks[0]).toContain("answer a question (fields.a=<your answer>)");
    expect(two.said).toContain("one of these: fields.a=Pat Osei, active fields.b=Pat Osei, active");
    expect(two.said).toContain("To answer, type for example: fields.a=Riley Novak, active");
    expect(two.got).toEqual({ a: "Lou Ray, active", b: "Pat Osei, active" });
    const none = await setup([fact("b")], ["nonsense", "", ""]);
    expect(none.said).toContain("Type the line's name before it, for example: fields.b=nonsense");
    // Enter right after a refusal may be meant for a page that has the words, so it takes a second one.
    expect([none.done, none.asks]).toEqual([true, Array(3).fill("Press Enter to approve, or fix a line (<line>=<what is right>) › ")]);
    expect(none.said + two.said).not.toContain("--correct");
  });

  test("the page counts what waits for the person first, once, and says that the rest needs nothing", () => {
    const t = tempFactory();
    try {
      const page = (facts: SheetFact[]) => pageLines(buildSheet(t.f, "acme", [{ id: "fields", collect: async () => [], section: () => ({ id: "fields", title: "Fields", facts, hash: factsHash(facts) }), accept: () => {} }]), 80).map((l) => Bun.stripANSI(l));
      const asks = page([fact("g1", { state: "gap" }), who("a"), fact("g2", { state: "gap" }), fact("b")]);
      expect(asks[0]).toStartWith("Acme: 1 question for you, 0 known, 1 guess, 2 gaps");
      expect(flat(asks)).toMatch(/Who is a\?.*Nothing below needs an answer from you\. .*it doesn't stop you from approving\. Fields/);
      const none = page([fact("b")]);
      expect(none[0]).toStartWith("Acme: 0 known, 1 guess, 0 gaps");
      expect(flat(none)).toContain("Nothing here needs an answer from you.");
    } finally {
      t.cleanup();
    }
  });
});

describe("what a correction moved", () => {
  const page = (...checks: string[]) => new Map([["fields.x", "x"], ...checks.map((c, i): [string, string] => [`icp.check_${i + 1}`, c])]);
  const changes = (a: Map<string, string>, b: Map<string, string>) => [...new Set([...a.keys(), ...b.keys()])].map((key) => ({ key, before: a.get(key) ?? null, after: b.get(key) ?? null })).filter((c) => c.before !== c.after);
  const moved = (a: Map<string, string>, b: Map<string, string>, plain: Map<string, string> | null) => movedBy(changes(a, b), a, b, plain);

  test("a line that comes or goes doesn't list every line after it", () => {
    const [before, after] = [page("one", "two", "three"), page("new", "one", "two", "three")];
    expect(moved(before, after, before)).toEqual([{ key: "icp.check_1", before: null, after: "new" }]);
    expect(moved(after, before, after)).toEqual([{ key: "icp.check_1", before: "new", after: null }]);
    expect(moved(before, after, null)).toEqual([{ key: "icp.check_1", before: null, after: "new" }]);
  });
  test("what the yes itself changes isn't put on the correction, and what the correction changes is", () => {
    const [before, after] = [page("one", "two"), page("new", "one", "two")];
    expect(moved(before, after, after)).toEqual([]);
    const both = new Map([...after, ["fields.x", "y"]]);
    expect(moved(before, both, after)).toEqual([{ key: "fields.x", before: "x", after: "y" }]);
  });
});

describe("two sources for one size", () => {
  const same = (s: string) => s;
  const RESEARCH = "Field service businesses, mid-market (about 50 to 1,000 employees)";
  test("asks only where both give one size in numbers and they differ", () => {
    expect(sizeQuestion(CLAY, RESEARCH, same)).toMatchObject({ options: [`Clay's business context: ${CLAY}`, `Research: ${RESEARCH}`] });
    expect(sizeQuestion(CLAY, RESEARCH, same)).not.toHaveProperty("recommended");
    for (const other of ["Field service, 200 to 2,000 employees", "Mid-market field service", "50-100 or 500-900 employees", "Never under 50 employees", "Deals over $50k"]) expect([other, sizeQuestion(CLAY, other, same)]).toEqual([other, null]);
  });
  test("a size alone picks the text that has it, and a third one is no rule by itself", () => {
    const options = sizeQuestion(CLAY, RESEARCH, same)!.options;
    const answer = (typed: string) => answeredSize(typed, options, CLAY, RESEARCH);
    for (const typed of [options[0]!, "200-2,000", "200 to 2000 employees"]) expect(answer(typed)).toEqual({ rule: CLAY, clays: true });
    for (const typed of [options[1]!, "50-1000"]) expect(answer(typed)).toEqual({ rule: RESEARCH, clays: false });
    expect(answer("300-900")).toEqual({ alone: "Field service businesses, mid-market (about 300–900 employees)" });
    expect(answer("HVAC companies with 300-900 employees")).toEqual({ rule: "HVAC companies with 300-900 employees", clays: false });
  });
});
