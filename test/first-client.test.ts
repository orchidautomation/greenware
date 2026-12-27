/**
 * ORCHID-804: from sign-up to the live workflow, no screen leaves the person without a way on. A plain answer counts at
 * the prompt that asks, two sources that disagree are a question, a correction shows only what it changes, and a
 * published play says where it runs.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { approve, pageLines, reviewSheet } from "../src/cli/client-sheet.ts";
import { liveNowLines } from "../src/cli/live-now.ts";
import { runStart } from "../src/cli/start.ts";
import { type ClientPart, factsHash, type SheetFact } from "../src/core/client-facts.ts";
import { buildSheet, previewSheet } from "../src/core/client-sheet.ts";
import { type Factory, loadFactory, stateDir } from "../src/core/factory.ts";
import { listPlays, loadPlay, playDir, refString } from "../src/core/play.ts";
import { savePause } from "../src/core/pause-record.ts";
import { loadReps, readRep, saveReps } from "../src/core/reps.ts";
import { movedBy } from "../src/core/sheet-lines.ts";
import { numberIn, plainAnswer } from "../src/core/plain-answer.ts";
import { answeredSize, sizeQuestion } from "../src/core/size-question.ts";
import { acceptProposedStandards, loadStandards, setStandard } from "../src/core/standards.ts";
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
  const gwIn = (root: string, ...args: string[]) => {
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "..", "src", "cli", "main.ts"), ...args], { env: { ...process.env, GW_HOME: root, COLUMNS: "80", NO_COLOR: "1" } });
    return { code: r.exitCode, lines: r.stdout.toString().trimEnd().split("\n"), err: r.stderr.toString() };
  };
  const gw = (...args: string[]) => gwIn(f.root, ...args);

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

  const SIZE = "rules.icp.company.default";
  /** Its own factory: simulated Clay holds a business context for a factory's first client only. */
  let g: Factory;
  /** A client nobody has answered anything for, each time from the same files, with these of its questions open. */
  const fresh = (() => {
    let kept = "";
    return (open: { size?: boolean; rep?: boolean; rule?: boolean }): string => {
      const root = join(home, "second");
      const dir = join(root, "clients", "initech");
      if (!kept) {
        expect(gwIn(home, "init", root, "--runner", "scripted", "--clay", "twin").code).toBe(0);
        g = loadFactory(root);
        for (const args of [["add", "initech", "--domain", "initech.example"], ["login", "initech"], ["research", "initech"]]) expect([args, gwIn(g.root, "client", ...args).code]).toEqual([args, 0]);
        cpSync(dir, (kept = join(home, "initech")), { recursive: true });
      }
      rmSync(dir, { recursive: true, force: true });
      cpSync(kept, dir, { recursive: true });
      const path = join(dir, "standards.proposed.json");
      const { standards } = JSON.parse(readFileSync(path, "utf8")) as { standards: Array<{ key: string; rule: string }> };
      if (!open.size) writeFileSync(path, JSON.stringify({ standards: standards.map((x) => (x.key === "icp.company.default" ? { ...x, rule: "Mid-market field service businesses" } : x)) }));
      if (open.rule) setStandard(g, "initech", { key: "customer.definition", rule: "Whoever pays us", by: "dana" });
      if (!open.rep) saveReps(g, "initech", [readRep(REP.slice(5), RILEY)], "dana");
      return dir;
    };
  })();
  const prompt = async (answers: Array<string | null>) => {
    const log: string[] = [];
    const asks: string[] = [];
    const done = await reviewSheet(g, "initech", async (q) => { asks.push(q); return answers.shift() ?? null; }, (l) => log.push(Bun.stripANSI(l)), undefined, () => ({ columns: 80, rows: null }));
    const from = log.findIndex((l) => l.includes("Not taken: "));
    return { done, asks, log, said: flat(log), refused: from >= 0, lines: from < 0 ? [] : log.slice(from).flatMap((l) => /^ {4}((?:rules|reps|fields|icp)\.\S+=.*)$/.exec(l)?.[1] ?? []) };
  };

  test("every line gw suggests is taken when it is typed as printed, and stray words are never a rule, whatever is open", async () => {
    const typed = ["help", "research", "1", "option 2", "9", RILEY, "300-900", "HVAC companies with 300-900 employees", "no idea", "wait for Dana, 200-2000 employees"];
    const suggested = new Set<string>();
    for (const [size, rep, rule] of [[1, 1, 1], [1, 1, 0], [1, 0, 1], [1, 0, 0], [0, 1, 1], [0, 1, 0], [0, 0, 1], [0, 0, 0]].map((x) => x.map(Boolean))) {
      fresh({ size, rep, rule });
      for (const words of typed) {
        const at = `${[size, rep, rule]} ${words}`;
        const first = await prompt([words, null]);
        for (const line of first.lines) {
          suggested.add(line);
          const again = await prompt([line, null]);
          expect([at, line, again.refused, again.said.includes("On Enter this will be saved")]).toEqual([at, line, false, true]);
        }
        const all = first.said + first.lines.join(" ");
        expect([at, /(?:now|says): (?:help|no idea|research|1|9|300-900|Riley)/.test(all)]).toEqual([at, false]);
        if (words === "help" || words === "no idea") expect([at, first.refused, first.lines]).toEqual([at, true, []]);
        // Refused words come with the question again, or with how its answer is written.
        if (first.refused && !first.lines.length && (size || rep || rule)) expect([at, /Which company size|Who is owner|The rule in force and|Write "Riley Novak/.test(first.said.slice(first.said.indexOf("Not taken")))]).toEqual([at, true]);
      }
    }
    // While the prompt names a question, a bare number is its answer: what is asked back is which line the others are for.
    expect([...suggested].map((x) => x.replace(/=Research: .*/, "=Research: …")).sort()).toEqual([
      `${REP}=1`, `${REP}=${RILEY}`, `${SIZE}="HVAC companies with 300-900 employees"`, `${SIZE}="wait for Dana, 200-2000 employees"`, `${SIZE}=research`,
      "rules.customer.definition=1", "rules.customer.definition=Research: …",
    ].sort());
  });

  test("a bare number changes an answer given before when only one question has it, and else gw asks which", async () => {
    fresh({ size: true, rep: true });
    const r = await prompt(["1", "2", "1", null]);
    expect(r.said).toContain("Research's size kept: rules.icp.company.default says: Field service businesses");
    expect(r.said).not.toContain("no change to");
    expect(r.said).not.toMatch(/icp\.check_\d was:/);
    expect(r.lines).toEqual([`${SIZE}=1`, `${REP}=1`]);
    fresh({ size: true });
    const back = await prompt(["2", "1.", ""]);
    expect([back.done, back.refused]).toEqual([true, false]);
    expect(loadStandards(g, "initech").find((x) => x.key === "icp.company.default")!.rule).toStartWith(CLAY);
  });

  test("the size question takes a source's name and a whole rule in double quotes, and a line about the reading isn't shown for either", async () => {
    for (const [words, rule] of [["Clay", CLAY], ["research", "Field service businesses in North America"], ['"HVAC companies with 300-900 employees"', "HVAC companies with 300-900 employees"]] as const) {
      fresh({ size: true });
      const r = await prompt([words, ""]);
      expect([words, r.done, /icp\.check_\d was:/.test(r.said), r.said.includes("Changed with it")]).toEqual([words, true, false, false]);
      expect(loadStandards(g, "initech").find((x) => x.key === "icp.company.default")!.rule).toStartWith(rule);
    }
    // In a command, refused words are a blank again, not a command that is refused the same way.
    fresh({ size: true });
    const { hash } = buildSheet(g, "initech");
    for (const words of ["help", RILEY, "300-900"]) expect(approve(g, "initech", { expect: hash, corrections: [`${SIZE}=${words}`] })).rejects.toThrow(`next: gw client approve initech --expect ${hash} --correct "${SIZE}=<1 or 2>"`);
  });

  test("a size with other words around it is no rule until it is in double quotes, and gw prints that line", async () => {
    const DOUBT = "wait for Dana, 200-2000 employees";
    const saved = () => loadStandards(g, "initech").find((x) => x.key === "icp.company.default")?.rule;
    // The one open question: asked again, and the words in quotes are taken as they are.
    fresh({ size: true });
    const one = await prompt([DOUBT, `"${DOUBT}"`, ""]);
    expect(one.said).toMatch(/Not taken: .*has other words around the size.*Which company size is right\?.*put them in double quotes/);
    expect([one.done, one.said.includes(`now: ${DOUBT}`), saved()]).toEqual([true, true, DOUBT]);
    // Beside others gw prints the line whole.
    fresh({ size: true, rep: true });
    const two = await prompt([DOUBT, null]);
    expect([two.lines, two.said.includes("Which company size is right?")]).toEqual([[`${SIZE}="${DOUBT}"`], true]);
    const typed = await prompt([two.lines[0]!, ""]);
    expect([typed.refused, typed.done, saved()]).toEqual([false, true, DOUBT]);
    // A command: nothing is saved, and the printed one with the quotes works in a shell.
    fresh({ size: true });
    const { hash } = buildSheet(g, "initech");
    const said = await approve(g, "initech", { expect: hash, corrections: [`${SIZE}=${DOUBT}`] }).then(() => "", (e: Error) => e.message);
    expect([saved(), said]).toEqual([undefined, expect.stringContaining(`next: gw client approve initech --expect ${hash} --correct "${SIZE}=<1 or 2>"`)]);
    expect(said).toContain("With your exact words as the rule:\n  gw client approve");
  });

  test("a size gw can't take asks again with a line that works, with one question open and with two", async () => {
    for (const typed of ["about 300", "300 employees", "50+", "under 500", "<=500", ">=50", "!=200-2000", "1-5k", "≠200-2000 employees"]) {
      fresh({ size: true });
      const one = await prompt([typed, null]);
      expect([typed, one.refused, one.said.includes("Which company size is right?"), one.said.includes("the sheet has no line")]).toEqual([typed, true, true, false]);
      // The last one it names, in the quotes it is typed in.
      const rule = one.said.slice(one.said.indexOf("Not taken")).match(/(?:for example:|such as) ("[^"]+")/)![1]!;
      expect([typed, rule, (await prompt([rule, null])).refused]).toEqual([typed, rule, false]);
      fresh({ size: true, rep: true });
      const two = await prompt([typed, null]);
      const line = two.log.slice(two.log.findIndex((l) => l.includes("Not taken"))).map((l) => l.trim()).find((l) => l.startsWith(`${SIZE}="`)) ?? "none"; // unbroken
      expect([typed, line, (await prompt([line, null])).refused]).toEqual([typed, `${SIZE}="HVAC companies with 300-900 employees"`, false]);
    }
    // The page a command prints has it as a command takes it.
    fresh({ size: true });
    expect(gwIn(g.root, "client", "sheet", "initech").lines).toContain(`    --correct '${SIZE}="HVAC companies with 300-900 employees"'`);
  });

  test("double quotes around a rule aren't saved with it, whichever question is open", async () => {
    const rule = (key: string) => loadStandards(g, "initech").find((x) => x.key === key)?.rule;
    fresh({ rule: true });
    const r = await prompt([`${SIZE}="HVAC companies with 300-900 employees"`, 'rules.customer.definition="Whoever signs"', ""]);
    expect([r.done, r.refused, rule("icp.company.default"), rule("customer.definition")]).toEqual([true, false, "HVAC companies with 300-900 employees", "Whoever signs"]);
    fresh({});
    await prompt([`${SIZE}="Growing" firms that sell "tech"`, ""]);
    expect(rule("icp.company.default")).toBe('"Growing" firms that sell "tech"');
  });

  test("the lines gw prints with a person's exact words are safe to paste, whatever signs the words hold", async () => {
    const SIGNS = "hold on, \"Dana\" said $HOME, $(echo ran) and `echo ran` aren't \\ it! 200-2000 employees";
    const saved = () => loadStandards(g, "initech").find((x) => x.key === "icp.company.default")?.rule;
    // At gw's own prompt no shell reads the line.
    fresh({ size: true, rep: true });
    const { lines } = await prompt([SIGNS, null]);
    expect(lines).toEqual([`${SIZE}="${SIGNS}"`]);
    expect([(await prompt([lines[0]!, ""])).done, saved()]).toEqual([true, SIGNS]);
    // In a shell, the command as the CLI prints it, with the shell's own `!` on.
    fresh({ size: true });
    const { hash } = buildSheet(g, "initech");
    const { err } = gwIn(g.root, "client", "approve", "initech", "--expect", hash, "--correct", `${SIZE}=${SIGNS}`);
    const command = /With your exact words as the rule:\n {2}(gw .*)/.exec(err)?.[1] ?? err;
    const shell = `gw() { bun "$MAIN" "$@"; }\nset -o history -o histexpand\n${command}\n`;
    const r = Bun.spawnSync(["bash"], { stdin: Buffer.from(shell), env: { ...process.env, MAIN: join(import.meta.dir, "..", "src", "cli", "main.ts"), GW_HOME: g.root, NO_COLOR: "1" } });
    expect([command, r.exitCode, saved()]).toEqual([command, 0, SIGNS]);
  });

  test("no email address reaches a client's standards: not typed, not from Clay, not proposed", async () => {
    const dir = fresh({ size: true });
    const held = () => readdirSync(dir).filter((x) => x.startsWith("standards") && x !== "standards.proposed.json").map((x) => readFileSync(join(dir, x), "utf8")).join("\n");
    const { hash } = buildSheet(g, "initech");
    for (const email of ["riley@initech.example", "pat@buyer.example"]) {
      for (const line of [SIZE, "rules.customer.definition", "icp.also"]) expect(() => previewSheet(g, "initech", { expect: hash, corrections: [`${line}=Companies with 50-500 employees, ask ${email}`] })).toThrow("Reps go on the rep list: gw client reps initech");
      expect(gwIn(g.root, "client", "standard", "initech", "persona.default", "--rule", `VPs, ask ${email}`).err).toContain("Reps go on the rep list");
      expect(() => setStandard(g, "initech", { key: "persona.default", rule: "VPs", implementation: `ask ${email}` })).toThrow("Reps go on the rep list");
    }
    const path = join(dir, "standards.proposed.json");
    const { standards } = JSON.parse(readFileSync(path, "utf8")) as { standards: Array<{ key: string; rule: string }> };
    writeFileSync(path, JSON.stringify({ standards: standards.map((x) => (x.key === "persona.default" ? { ...x, rule: "VPs, as riley@initech.example said" } : x)) }));
    expect(() => acceptProposedStandards(g, "initech")).toThrow("take it out of clients/initech/standards.proposed.json");
    expect(existsSync(join(dir, "standards.json"))).toBe(false);
    const reading = join(dir, "icp.proposed.json");
    writeFileSync(reading, readFileSync(reading, "utf8").replaceAll(CLAY, `${CLAY}, ask riley@initech.example`));
    const page = buildSheet(g, "initech");
    expect(page.sections.flatMap((s) => s.facts).find((x) => x.key === "persona.default")).toMatchObject({ state: "gap", says: expect.stringContaining("holds an email address, so approving doesn't save it") });
    expect((await prompt(["1", ""])).done).toBe(true);
    expect(held()).toContain("200–2,000");
    expect(held()).not.toMatch(/@(?:initech|buyer)/);
  });

  test("taking all of research's standards at once names both sizes, says which it takes, and its command takes the other", () => {
    fresh({ size: true });
    const { lines } = gwIn(g.root, "client", "standards", "initech", "--accept");
    expect(flat(lines)).toContain("Two company sizes: Clay's business context says 200–2,000 employees, and research proposes 50–1,000 employees. This took research's.");
    const command = lines.find((l) => l.includes(" --rule ") && l.includes("icp.company.default"))!;
    const args = Bun.spawnSync(["/bin/bash", "-c", `gw() { printf '%s\\0' "$@"; }; ${command}`]).stdout.toString().split("\0").slice(0, -1);
    expect(gwIn(g.root, ...args).code).toBe(0);
    expect(loadStandards(g, "initech").find((x) => x.key === "icp.company.default")).toMatchObject({ rule: expect.stringContaining("200–2,000"), version: 2 });
    fresh({});
    expect(flat(gwIn(g.root, "client", "standards", "initech", "--accept").lines)).not.toContain("Two company sizes");
  });

  test("once published, the last screen and gw show have the link, the first live check and a next step that isn't gw show again", () => {
    const ref = refString(listPlays(f, "northwind")[0]!);
    // A reason in somebody's own words takes one plain yes: the command gw prints for it.
    const approved = (gate: string, ...flags: string[]) => {
      const args = ["approve", ref, "--gate", gate, ...flags];
      const { err } = gw(...args);
      return gw(...args, "--expect", / --expect (\w+)/.exec(err)![1]!, "--confirm", / --confirm (\w+)/.exec(err)![1]!);
    };
    expect(gw("answer", ref, "--defaults").code).toBe(0);
    gw("show", ref);
    expect(approved("A", "--waive-gold", "Twin fixture without holdouts").code).toBe(0);
    expect(liveNowLines(f, loadPlay(f, listPlays(f, "northwind")[0]!), 80)).toEqual([]); // nothing is live at Gate B
    gw("show", ref);
    const done = approved("B", "--accept-unverified", "Twin rehearsal", "--ack-no-standards");
    const { url } = JSON.parse(readFileSync(join(playDir(f, listPlays(f, "northwind")[0]!), "published.json"), "utf8")) as { url: string };
    for (const { lines } of [done, gw("show", ref), gw("run", ref)]) {
      const at = lines.indexOf("Live in Clay:");
      expect(lines[at + 1]).toBe(`  ${url}`);
      expect(lines).toContain("First live check");
      expect(flat(lines)).toContain("1. Pick records where a wrong message or record does no harm");
      expect(flat(lines)).toContain(`stop it first: gw pause ${ref}.`);
      expect(flat(lines)).not.toMatch(/pause (?:it|the trigger) in Clay/i);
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
    expect(r.said).toContain("Not taken: that answers no open question. It asks: ? Who is a?");
    expect([r.done, r.got]).toEqual([true, { closed_won: "Closed Won" }]);
  });

  test("with several open, or none, the refusal shows lines that work right there", async () => {
    const two = await setup([who("a"), who("b")], ["Pat Osei, active", "fields.b=Pat Osei, active", "Lou Ray, active", ""]);
    expect(two.asks[0]).toContain("answer a question (fields.a=<your answer>)");
    expect(two.said).toContain("one of these: fields.a=Pat Osei, active fields.b=Pat Osei, active");
    expect(two.said).toContain("To answer, type for example: fields.a=Riley Novak, active");
    expect(two.got).toEqual({ a: "Lou Ray, active", b: "Pat Osei, active" });
    const none = await setup([fact("b")], ["nonsense", "", ""]);
    expect(none.said).toContain("Not taken: no question is open. To fix a line, start with its name: <line>=<what is right>");
    expect(none.said).not.toContain("=nonsense");
    // Enter right after a refusal may be meant for a page that has the words, so it takes a second one.
    expect([none.done, none.asks]).toEqual([true, Array(3).fill("Press Enter to approve, or fix a line (<line>=<what is right>) › ")]);
    expect(none.said + two.said).not.toContain("--correct");
  });

  test("with more than three open, the lines past the third are named too, and one of them takes the words", async () => {
    const page = ["a", "b", "c", "d", "e"].map((k) => who(k));
    const r = await setup(page, ["Pat Osei, active", "fields.d=Pat Osei, active", ""]);
    expect(r.said).toContain("fields.a=Pat Osei, active fields.b=Pat Osei, active fields.c=Pat Osei, active 2 more lines take it too: fields.d, fields.e. If it is for one of those, type it the same way: fields.d=<your answer>");
    expect([r.done, r.got]).toEqual([true, { d: "Pat Osei, active" }]);
    expect((await setup(page.slice(0, 4), ["Pat Osei, active", null])).said).toContain("1 more line takes it too: fields.d. If it is for that one, type it the same way: fields.d=<your answer>");
    expect((await setup(page.slice(0, 3), ["Pat Osei, active", null])).said).not.toContain("more line");
    // Words no line takes: the questions again, with the names of those that aren't repeated.
    expect((await setup(page, ["that one = won", null])).said).toContain("and 2 more, on the page above: fields.d, fields.e. To answer one, start with its name: fields.d=<your answer>");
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

test("words typed without a line's name: a number in any form, and for a rule only an option", () => {
  for (const [typed, n] of [["2", "2"], ["2.", "2"], ["option 12", "12"], ["#1", "1"], ["0", null], ["200", null], ["1 of them", null]] as const) expect([typed, numberIn(typed)]).toEqual([typed, n]);
  const ask = { question: "?", options: ["Keep: whoever pays", "Research: whoever signed"], recommended: "Keep: whoever pays" };
  expect(["keep", "Research", "help", "whoever"].map((x) => plainAnswer("rules.customer.definition", ask, x))).toEqual([...ask.options, null, null]);
  expect(plainAnswer("fields.closed_won", ask, "Won")).toBe("Won");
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
    for (const typed of ["1", "1.", "Option 1", "Clay", "clay's business context", "I think Clay's is right"]) expect([typed, answer(typed)]).toEqual([typed, { rule: CLAY, clays: true }]);
    for (const typed of ["2", "2)", "research", "the research", "use research's size"]) expect([typed, answer(typed)]).toEqual([typed, { rule: RESEARCH, clays: false }]);
    for (const typed of ["help", "3", "yes", "both", RILEY, "Riley Novak", "not Clay", "Clay or research", "research's 200-2,000", "Clay 50-1,000", "mid-market", "I don't know", "HVAC", "HVAC 7", "?"]) expect([typed, answer(typed)]).toEqual([typed, null]);
    // One plain size in any of its usual forms, and what gw would write for it.
    for (const [typed, size] of [["300 employees", "300 employees"], ["300 employees.", "300 employees"], ["50 plus", "50 or more employees"], ["50+", "50 or more employees"], [">=50", "50 or more employees"], ["over 50", "51 or more employees"], ["500 or fewer", "up to 500 employees"], ["<=500", "up to 500 employees"], ["under 500", "up to 499 employees"], ["1k-5k", "1,000–5,000 employees"]] as const) expect([typed, answer(typed)]).toEqual([typed, { alone: `Field service businesses, mid-market (about ${size})` }]);
    for (const typed of ["200-2,000.", "200 to 2,000 employees.", "between 200 and 2,000 people"]) expect([typed, answer(typed)]).toEqual([typed, { rule: CLAY, clays: true }]);
    // Any other sign may say no, and some sizes read two ways.
    for (const typed of ["≠200-2000", "≠200-2000 employees", "!=200-2000", "~200-2000", "-200-2000", "200-2000!", "2000-200", "≠Clay", "1-5k", "1-5k employees", "1.000-5.000", "1.000-5.000 employees", "about 300", "300", '"1-5k employees"']) expect([typed, answer(typed)]).toEqual([typed, null]);
    // Any other word around a size: only double quotes say that all of it is the rule.
    for (const typed of ["HVAC companies with 300-900 employees", "Companies in Canada with 200-2,000 employees", "Market research firms with 50-200 employees", "hold on, 200-2000 employees", "wait for Dana, 200-2000 employees", "not sure, maybe 200-2000 employees?", "neither, 100-500 employees", "not 200-2,000 employees", "about 200-2,000 employees", "I think Clay's 200-2,000 employees is right", '"Growing" firms with 300-900 employees in "tech"', '5" pipe makers with 300-900 employees']) {
      expect([typed, answer(typed)]).toEqual([typed, { worded: true }]);
      expect([typed, answer(`"${typed}"`)]).toEqual([typed, { rule: typed, clays: false }]);
    }
    expect(answer('"200-2,000 employees"')).toEqual({ rule: CLAY, clays: true });
    for (const typed of ["200-2,000 employees?", "Clay?", "maybe Clay's", "maybe?", '"help"', '"not sure"']) expect([typed, answer(typed)]).toEqual([typed, null]);
  });
});
