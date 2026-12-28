/**
 * A reason in the person's own words approves nothing by itself (ORCHID-793). gw doesn't judge what it means: on the
 * board, in the popup and on the command line, every one is shown back with what it doesn't do, and only a second,
 * explicit yes to exactly those words approves. gw's own reasons and `accept` need none.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { advance } from "../src/core/engine.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { decideGate, type GateDecision, loadApproval, ReasonShown, reviewGate, showWordsBack } from "../src/core/gates.ts";
import { WITHOUT_RESULTS } from "../src/core/no-data.ts";
import { changesNothing } from "../src/core/own-reason.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { readyReason } from "../src/core/ready-reason.ts";
import { StepNeeded } from "../src/core/fsutil.ts";
import { reportHash } from "../src/core/verify-evidence.ts";
import { withReason } from "../src/cli/person.ts";
import { approvalSteps, takeStep } from "../src/core/approval-steps.ts";
import { refusalPrinted } from "../src/core/printed.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { App } from "../src/tui/App.tsx";
import { tempFactory } from "./helpers.ts";

setDefaultTimeout(120_000);
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const REF: PlayRef = { client: "acme", id: "p-01" };
/** Limits, waits and noes, some in other languages, and two ordinary reasons: gw treats all of them alike. */
const REASONS = [
  "only the US accounts", "please don't", "don't turn it on until legal signs off", "don't turn it on until legal signs off, and US accounts only", "nein", "I don't accept these", "bitte warten",
  "publish it paused", "waiting for legal", "cancel this", "Sam says no", "not ready", "no publicar", "wait, Sam is exporting the list", "We have no labelled list", "I read every draft myself",
  "we have no export yet", "client has not sent the export", "I accept the backtest wasn't run", "no closed-won export on hand for the backtest; fine for a first run", "once Sam is back", "まだエクスポートがありません",
];
const B_READY = { acceptFailed: readyReason("--accept-failed", ["A1"]), acceptUnverified: readyReason("--accept-unverified", ["A2"]) };

const made: string[] = [];
const bases: Partial<Record<"A" | "B", Factory>> = {};
afterAll(() => made.forEach((root) => rmSync(root, { recursive: true, force: true })));
/** A play waiting at this gate: at Gate A without past results, at Gate B with A1 failed and A2 not confirmed. */
const at = (gate: "A" | "B"): Factory => copyOf(bases[gate]!);
function copyOf(f: Factory): Factory {
  const root = mkdtempSync(join(tmpdir(), "gw-test-"));
  made.push(root);
  cpSync(f.root, root, { recursive: true });
  return loadFactory(root);
}
beforeAll(async () => {
  const runner = new ScriptedRunner("lookalikes");
  const { f } = tempFactory();
  made.push(f.root);
  createPlay(f, "acme", "lookalikes", { id: REF.id });
  await advance(f, REF, { runner });
  acceptAllDefaults(f, REF);
  await advance(f, REF, { runner });
  bases.A = f;
  const b = (bases.B = await toB(at("A")));
  expect([loadPlay(f, REF).stage, loadPlay(b, REF)]).toMatchObject(["gate_a", { stage: "gate_b", status: "gate" }]);
});
/** On from Gate A with the plan as it is there, to Gate B with A1 failed and A2 not confirmed. */
async function toB(b: Factory): Promise<Factory> {
  const runner = new ScriptedRunner("lookalikes");
  decideGate(b, REF, { gate: "A", decision: "approved", expectedArtifactHash: reviewGate(b, REF, "A").hash, waiveGold: WITHOUT_RESULTS });
  await advance(b, REF, { runner, maxSteps: 30 });
  const path = join(playDir(b, REF), "verification.json");
  const report = JSON.parse(readFileSync(path, "utf8"));
  report.verdicts = report.verdicts.map((v: { id: string }) => (v.id === "A1" ? { ...v, status: "failed", evidence: "0 of 40 matched" } : v));
  writeFileSync(path, JSON.stringify(report));
  savePlay(b, { ...loadPlay(b, REF), verifiedReportHash: reportHash(b, REF) });
  return b;
}

/** Nothing approved, nothing published, and the play still waits. */
function untouched(f: Factory, gate: "A" | "B", what: unknown): void {
  expect([what, loadApproval(f, REF, gate), loadPlay(f, REF).stage, loadPlay(f, REF).status, existsSync(join(playDir(f, REF), "published.json"))]).toEqual([what, null, `gate_${gate.toLowerCase()}`, "gate", false]);
}
const refusal = (run: () => unknown): string => {
  try {
    run();
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("it was not refused");
};
async function gw(f: Factory, line: string) {
  const p = Bun.spawn(["bash", "-c", `gw() { bun ${JSON.stringify(MAIN)} "$@"; }\n${line}`], { stdout: "pipe", stderr: "pipe", env: { ...process.env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", COLUMNS: "100", NO_COLOR: "1" } });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}
const quoted = (words: string) => `'${words.replaceAll("'", `'\\''`)}'`;
const yesOf = (said: string): string => /on record: (gw approve .*?)\. To leave it unapproved/.exec(said)?.[1] ?? `no command in: ${said}`;
const FLAGS = [
  { gate: "A", flag: "--waive-gold", key: "waiveGold", rest: {}, typed: "" },
  { gate: "B", flag: "--accept-unverified", key: "acceptUnverified", rest: { acceptFailed: B_READY.acceptFailed, ackNoStandards: true }, typed: `--accept-failed "${B_READY.acceptFailed}" --ack-no-standards` },
  { gate: "B", flag: "--accept-failed", key: "acceptFailed", rest: { acceptUnverified: B_READY.acceptUnverified, ackNoStandards: true }, typed: `--accept-unverified "${B_READY.acceptUnverified}" --ack-no-standards` },
] as const;

for (const { gate, flag, key, rest, typed } of FLAGS) {
  test(`${flag}: every reason is shown back, and only a yes to exactly those words approves`, () => {
    const f = at(gate);
    const d = (more: Partial<GateDecision>): GateDecision => ({ gate, decision: "approved", expectedArtifactHash: reviewGate(f, REF, gate).hash, ...rest, ...more });
    for (const words of REASONS) {
      const said = refusal(() => decideGate(f, REF, d({ [key]: words })));
      expect(said).toStartWith(`Nothing was approved yet. This is your reason: ${flag} "${words}". ${changesNothing(gate)}`);
      // Neither --as-is, a yes to other words, nor a standing approval is a yes to these.
      for (const more of [{ asIs: true }, { asIs: [words] }, { confirmed: [] }, { confirmed: ["other words"] }, { confirmed: "" }, { confirmed: "0123456789ab" }]) refusal(() => decideGate(f, REF, d({ [key]: words, ...more })));
      expect(refusal(() => decideGate(f, REF, { ...d({ [key]: words }), byRuling: true }))).toContain("only on your own approval");
      untouched(f, gate, words);
    }
    decideGate(f, REF, d({ [key]: REASONS[0], confirmed: [REASONS[0]!] }));
    expect(loadApproval(f, REF, gate)).toMatchObject({ decision: "approved", [key]: REASONS[0] });
  });

  test(`${flag} on the command line: the second yes is a printed command for exactly these words and this review`, async () => {
    const f = at(gate);
    await gw(f, "gw show acme/p-01");
    const run = (words: string, more = "", on = f) => gw(on, `gw approve acme/p-01 --gate ${gate} ${flag} ${quoted(words)} ${typed} ${more}`);
    const left = [...REASONS];
    const yes = new Map<string, string>();
    // Four at a time, each on its own copy: a play takes one approval at a time.
    await Promise.all([f, ...Array.from({ length: 3 }, () => copyOf(f))].map(async (on) => {
      for (let words = left.shift(); words; words = left.shift()) {
        const r = await run(words, "", on);
        expect([words, r.code, r.err]).toEqual([words, 1, expect.stringContaining(`Nothing was approved yet. This is your reason: ${flag} "${words}". ${changesNothing(gate)}`)]);
        yes.set(words, yesOf(r.err));
        untouched(on, gate, words);
      }
    }));
    const command = yes.get("only the US accounts")!;
    const { hash } = reviewGate(f, REF, gate);
    expect(command).toContain(`--expect ${hash} --confirm `);
    const [code] = /--confirm \w+$/.exec(command)!;
    // The code is a yes to those words only, and only with the review it was printed for.
    for (const [words, more] of [["only the EU accounts", `--expect ${hash} ${code}`], ["only the US accounts", code], ["please don't", `--expect ${hash} ${code} --as-is`]] as const) {
      const r = await run(words, more);
      expect([words, r.code, r.err]).toEqual([words, 1, expect.stringContaining(`Nothing was approved yet. This is your reason: ${flag} "${words}"`)]);
      if (words !== "only the US accounts") expect(yesOf(r.err)).not.toContain(code!);
    }
    untouched(f, gate, "after a yes to other words");
    const r = await gw(f, `${command} --no-run`);
    expect([r.code, r.err]).toEqual([0, expect.not.stringContaining("gw: ")]);
    expect(loadApproval(f, REF, gate)).toMatchObject({ decision: "approved", [key]: "only the US accounts" });
  });
}

/** Somebody at a terminal who gives these answers; `null` ends the input. */
function person(...answers: (string | null)[]) {
  const said: string[] = [];
  const asked: string[] = [];
  return { said, asked, at: { tty: true, print: (l: string) => void said.push(l), ask: () => ({ question: async (q: string) => (asked.push(q), answers.shift() ?? null), close() {} }) } };
}
for (const gate of ["A", "B"] as const) {
  test(`at a terminal, Gate ${gate} shows what is accepted and the reason word for word, and takes one plain yes`, async () => {
    const approve = (f: Factory, words: string) => async (yes: Partial<GateDecision>) => decideGate(f, REF, { gate, decision: "approved", ...(gate === "A" ? { waiveGold: words } : { acceptUnverified: words, acceptFailed: B_READY.acceptFailed }), ...yes });
    const f = at(gate);
    reviewGate(f, REF, gate);
    for (const words of REASONS) {
      const p = person("");
      expect(await withReason(approve(f, words), p.at)).toBeNull();
      const said = p.said.join(" ").replace(/\s+/g, " ");
      expect([words, said]).toEqual([words, expect.stringContaining(`"${words}". ${changesNothing(gate)} What you accept: A2, `)]);
      // One question, and no command or flag to learn.
      expect([p.asked, said.includes("--as-is") || said.includes("--confirm") || said.includes("command below")]).toEqual([[`Approve with that on record, accepting ${gate === "A" ? "A2 without past results" : "3 things: A1 failed; A2 not confirmed; no client standards"}? [y/N] › `], false]);
      untouched(f, gate, words);
    }
    for (const no of ["n", "no", "accept", "only the EU accounts", null]) {
      expect(await withReason(approve(f, "once Sam is back"), person(no).at)).toBeNull();
      untouched(f, gate, no);
    }
    // Without a terminal the refusal stands, with the command that is the yes.
    await expect(withReason(approve(f, "once Sam is back"), { ...person("yes").at, tty: false })).rejects.toThrow(/on record: gw approve .* --confirm \w{12}\./);
    untouched(f, gate, "no terminal");
    // The one yes also covers what was named with it: at Gate B, that no client standards apply.
    expect(await withReason(approve(f, "まだエクスポートがありません"), person("yes").at)).toMatchObject({ decision: "approved", [gate === "A" ? "waiveGold" : "acceptUnverified"]: "まだエクスポートがありません" });
  });
}

test("a reason that is itself an answer to an open question is refused, and gw asks which was meant", async () => {
  const f = at("A");
  const file = join(playDir(f, REF), "prereqs.json");
  const decisions = [{ id: "seed-cap", question: "How many per company?", recommended: "ten", options: [{ id: "ten", action: "approve", what: "At most 10" }, { id: "more", action: "approve", what: "At most 50" }] }];
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), decisions }));
  const A = (more: Partial<GateDecision>): GateDecision => ({ gate: "A", decision: "approved", expectedArtifactHash: reviewGate(f, REF, "A").hash, ...more });
  for (const words of ["1: ten", "seed-cap: more", "all as recommended", "We have none\n1: ten"]) {
    const said = refusal(() => decideGate(f, REF, A({ waiveGold: words })));
    expect(said).toContain("reads as an answer to an open question, not as a reason. Which did you mean? If it is your answer, it goes in --comment: gw approve acme/p-01 --gate A --comment ");
    untouched(f, "A", words);
  }
  expect(refusal(() => decideGate(f, REF, A({ waiveGold: "Q1: only the EU" })))).toContain("If it is a new answer, it sends the play back: gw reject acme/p-01 --gate A --to research");
  // A number that answers nothing open is a reason like any other.
  expect(refusal(() => decideGate(f, REF, A({ waiveGold: "2 weeks of data is all there is", comment: "1: ten" })))).toStartWith("Nothing was approved yet. This is your reason:");
  // The command it prints is the answer, and works.
  const command = /in --comment: (gw approve .*?)\. If it is your reason/.exec(refusal(() => decideGate(f, REF, A({ waiveGold: "1: ten" }))))![1]!;
  const r = await gw(f, `${command} --no-run`);
  expect([r.code, r.err]).toEqual([0, expect.not.stringContaining("gw: ")]);
  expect(loadApproval(f, REF, "A")).toMatchObject({ comment: "1: ten", waiveGold: WITHOUT_RESULTS });
});

test("gw's own reasons need no second yes, and one with anything added does", () => {
  const a = at("A");
  const A = { gate: "A", decision: "approved", expectedArtifactHash: reviewGate(a, REF, "A").hash } as const;
  expect(refusal(() => decideGate(a, REF, { ...A, waiveGold: `${WITHOUT_RESULTS} once Sam is back` }))).toStartWith("Nothing was approved yet.");
  decideGate(a, REF, { ...A, waiveGold: WITHOUT_RESULTS });
  expect(loadApproval(a, REF, "A")!.waiveGold).toBe(WITHOUT_RESULTS);
  const b = at("B");
  const B = { gate: "B", decision: "approved", expectedArtifactHash: reviewGate(b, REF, "B").hash, ackNoStandards: true, ...B_READY } as const;
  expect(refusal(() => decideGate(b, REF, { ...B, acceptUnverified: `${B_READY.acceptUnverified} once Sam is back` }))).toStartWith("Nothing was approved yet.");
  decideGate(b, REF, B);
  expect(loadApproval(b, REF, "B")).toMatchObject(B_READY);
});

test("a reason used again with --reuse-waive-gold is shown back too, written out", () => {
  const f = at("A");
  const A = () => ({ gate: "A", decision: "approved", expectedArtifactHash: reviewGate(f, REF, "A").hash }) as const;
  decideGate(f, REF, { ...A(), waiveGold: "only the US accounts", confirmed: ["only the US accounts"] });
  savePlay(f, { ...loadPlay(f, REF), stage: "gate_a", status: "gate" });
  const said = refusal(() => decideGate(f, REF, { ...A(), waiveGold: "" }));
  expect(said).toStartWith('Nothing was approved yet. This is your reason: --waive-gold "only the US accounts".');
  expect(yesOf(said)).toMatch(/ --waive-gold "only the US accounts" .*--confirm \w{12}$/);
});

test("nobody was shown the review yet: the refusal shows it with the reason, and its command approves exactly that", async () => {
  const f = at("B");
  const said = refusal(() => decideGate(f, REF, { gate: "B", decision: "approved", acceptUnverified: "please don't" , acceptFailed: "nein" }));
  expect(said).toStartWith(`Nothing was approved yet. These are your reasons: --accept-unverified "please don't" and --accept-failed "nein".`);
  expect(said).toContain("The review now:");
  untouched(f, "B", "first look");
  expect(yesOf(said)).toMatch(/ --ack-no-standards --expect [0-9a-f]{64} --confirm \w{12}$/);
});

test("the review changed after the reason was confirmed: nothing is approved on the old yes", async () => {
  const f = at("B");
  const words = "only the US accounts";
  const command = yesOf(refusal(() => decideGate(f, REF, { gate: "B", decision: "approved", expectedArtifactHash: reviewGate(f, REF, "B").hash, ackNoStandards: true, acceptFailed: B_READY.acceptFailed, acceptUnverified: words })));
  writeFileSync(join(playDir(f, REF), "verification.md"), "Changed since\n");
  const r = await gw(f, `${command} --no-run`);
  expect(r.code).toBe(1);
  untouched(f, "B", r.err);
});

test("one refusal serves every surface: a command, a yes at a terminal, and the step the popup and the board ask", () => {
  const words = "only the US accounts";
  const thrown = (run: () => unknown): ReasonShown => {
    try {
      run();
    } catch (e) {
      expect(e).toBeInstanceOf(ReasonShown);
      // What the popup and the board ask for by themselves (StepNeeded).
      expect(e).toBeInstanceOf(StepNeeded);
      return e as ReasonShown;
    }
    throw new Error("nothing was shown back");
  };
  for (const how of ["the step", "the command"] as const) {
    const f = at("A");
    const d: GateDecision = { gate: "A", decision: "approved", expectedArtifactHash: reviewGate(f, REF, "A").hash, waiveGold: words };
    const back = thrown(() => decideGate(f, REF, d));
    untouched(f, "A", how);
    expect(back.step).toMatchObject({ word: "yes", lines: [`Nothing is approved yet. Your reason: "${words}"`, changesNothing("A"), expect.stringContaining("reject with those words")] });
    decideGate(f, REF, { ...d, ...(how === "the step" ? back.step!.gives("yes") : back.yes!) });
    expect(loadApproval(f, REF, "A")).toMatchObject({ decision: "approved", waiveGold: words });
  }
  // With why, for a caller that noticed something about the words: said once, on every surface.
  const f = at("A");
  const hash = reviewGate(f, REF, "A").hash;
  const why = "It holds an email address, and a question about a rep is open.";
  const said = "dana@acme.example has them";
  const back = thrown(() => showWordsBack(f, loadPlay(f, REF), { gate: "A", decision: "approved", expectedArtifactHash: hash }, { expectedArtifactHash: hash }, [{ flag: "--waive-gold", words: said, why }, { flag: "--comment", words: said, why }]));
  for (const text of [back.shown, back.step!.lines.join("\n")]) {
    expect(text).toContain(said);
    expect(text.split(why)).toHaveLength(2);
    expect(text).toContain(changesNothing("A"));
  }
  expect(back.step!.gives("yes")).toEqual({ confirmed: [said, said] });
  untouched(f, "A", why);
});

test("the one question at a terminal names everything its yes accepts", async () => {
  const f = at("A");
  // In the plan before Gate A: its approval covers this file, so a change after it is a new plan.
  const file = join(playDir(f, REF), "prereqs.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), external: [{ key: "crm.owner", what: "Name the owner in the CRM", neededBy: "launch" }] }));
  await toB(f);
  const p = person("y");
  const approved = await withReason(async (yes) => decideGate(f, REF, { gate: "B", decision: "approved", acceptUnverified: "once Sam is back", ...yes }), p.at);
  expect(p.asked).toEqual(["Approve with that on record, accepting 5 things: A1 failed; A2 not confirmed; no client standards; crm.owner not done; all else listed above? [y/N] › "]);
  expect(p.said.join("\n")).toContain("The review now:");
  // Nothing is recorded as accepted that the question left out.
  expect(approved).toMatchObject({ ...B_READY, acceptUnverified: "once Sam is back", acknowledgedTodos: ["crm.owner"] });
  expect(p.said.join("\n")).toContain("3 things by name, which your yes gives: ");
  expect(p.said.join("\n")).not.toContain("the command below");
});

for (const gate of ["A", "B"] as const) {
  test(`Gate ${gate} changed since the review last shown: the refusal shows it as it is now, and its command approves that`, async () => {
    const f = at(gate);
    const old = reviewGate(f, REF, gate).hash;
    const file = gate === "A" ? "plan.md" : "verification.md";
    const path = join(playDir(f, REF), file);
    const d: GateDecision = { gate, decision: "approved", ...(gate === "A" ? { waiveGold: "please don't" } : { acceptUnverified: "please don't" }) };
    // Unchanged: no second look at what they just read.
    const same = refusal(() => decideGate(f, REF, d));
    expect(same).not.toContain("The review now:");
    if (gate === "B") expect(yesOf(same)).toContain(`--expect ${old} `);
    writeFileSync(path, `${readFileSync(path, "utf8")}\nOne more line.\n`);
    let thrown: unknown;
    await withReason(async (yes) => decideGate(f, REF, { ...d, ...yes }), { ...person().at, tty: false }).catch((e) => (thrown = e));
    const said = (thrown as Error).message;
    expect(said).toContain(`Gate ${gate} changed since the review last shown. Changed: ${file}.\nThe review now:\n`);
    refusalPrinted(thrown);
    const { hash } = reviewGate(f, REF, gate);
    expect(hash).not.toBe(old);
    expect(yesOf(said)).toContain(`--expect ${hash} --confirm `);
    untouched(f, gate, said);
    const r = await gw(f, `${yesOf(said)} --no-run`);
    expect([r.code, r.err]).toEqual([0, expect.not.stringContaining("gw: ")]);
    expect(loadApproval(f, REF, gate)!.decision).toBe("approved");
  });
}

test("a long reason is shown back whole, on every surface", async () => {
  const words = `${"we checked these rows by hand, ".repeat(30)}and only the US accounts`;
  const f = at("B");
  const p = person("");
  await withReason(async (yes) => decideGate(f, REF, { gate: "B", decision: "approved", ...B_READY, acceptUnverified: words, ...yes }), p.at);
  expect(p.said.join(" ").replace(/\s+/g, " ")).toContain(`"${words}"`);
  expect((await popup(f, ["approve", words, ...Array(10).fill("")])).out).toContain(`"${words}"`);
  expect(takeStep(approvalSteps(f, loadPlay(f, REF), "B").find((x) => x.key === "unverified")!, words)).toMatchObject({ confirm: { lines: [`Nothing is approved yet. Your reason: "${words}"`, expect.any(String), expect.any(String)] } });
});

for (const { gate, flag, key, rest } of FLAGS) {
  test(`${flag} "no": the printed reject command works as pasted, with what the no was about`, async () => {
    for (const words of ["no", "nope"]) {
      const f = at(gate);
      const said = refusal(() => decideGate(f, REF, { gate, decision: "approved", expectedArtifactHash: reviewGate(f, REF, gate).hash, ...rest, [key]: words }));
      const command = /with your words: (gw reject .*?")\./.exec(said)?.[1] ?? said;
      expect(command).not.toMatch(/<[^>]*>/);
      expect(command).toEndWith(`${flag === "--waive-gold" ? "Going ahead without past results for A2" : flag === "--accept-failed" ? "Publishing with A1 failed" : "Publishing with A2 not confirmed"}: ${words}"`);
      const r = await gw(f, `${command} --no-run`);
      expect([words, r.code, r.err]).toEqual([words, 0, expect.not.stringContaining("gw: ")]);
      expect(loadPlay(f, REF).stage).not.toBe(`gate_${gate.toLowerCase()}`);
    }
  });
}

async function popup(f: Factory, replies: string[]): Promise<{ out: string; asked: string[] }> {
  const log = console.log;
  const lines: string[] = [];
  const asked: string[] = [];
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  const clean = (s: string) => s.replace(/\u001b\[[0-9;]*m/g, "").replace(/\s+/g, " ");
  try {
    await gatesPopup(f, { asker: { question: async (q) => (asked.push(clean(q)), lines.push(q), replies.shift() ?? null), close() {} } });
  } finally {
    console.log = log;
  }
  return { out: clean(lines.join("\n")), asked };
}

async function board(f: Factory, replies: string[], reads = true): Promise<{ out: string; kicked: number }> {
  let kicked = 0;
  const s = await testRender(() => <App factory={f} refreshMs={60_000} links={false} actions={{ kick: () => void kicked++, retry: () => {}, quit: () => {} }} />, { width: 200, height: 70 });
  let out = "";
  const draw = async () => {
    for (let i = 0; i < 3; i++) await s.renderOnce();
    out += ` ${s.captureCharFrame()}`;
  };
  try {
    await draw();
    s.mockInput.pressKey("a");
    await draw();
    // The review is longer than this window, and approve counts once it was read to its end.
    for (let was = ""; reads && was !== s.captureCharFrame(); await draw()) {
      was = s.captureCharFrame();
      s.mockInput.pressKey("\x1b[6~");
      await s.renderOnce();
    }
    for (const text of replies) {
      if (text) await s.mockInput.typeText(text);
      s.mockInput.pressEnter();
      await Bun.sleep(5);
      await draw();
    }
  } finally {
    s.renderer.destroy();
  }
  return { out: out.replace(/[│┃\s]+/g, " "), kicked };
}

const BEFORE = "type accept, or a reason of your own. A reason is only kept on record. It limits and delays nothing: everything shown goes live right away. Enter with nothing typed leaves without approving";
const AFTER = (words: string) => `Nothing is approved yet. Your reason: "${words}" ${changesNothing("B")}`;
/** What can come after a reason and is no yes to it: nothing, a word that isn't yes, the same or another reason, as is, accept. */
const NOT_YES = ["", "ok", "as is", "accept", "only the EU accounts", "y e s"];

test("popup: the prompt says what a reason doesn't do before it is typed, and only a typed yes approves", async () => {
  const f = at("B");
  for (const words of REASONS) {
    const r = await popup(f, ["approve", words, ""]);
    const [before, after] = r.out.split("Type accept, or your reason (blank = wait) › ");
    expect([words, before]).toEqual([words, expect.stringContaining(`To publish with A1 failed, ${BEFORE}`)]);
    expect([words, after]).toEqual([words, expect.stringContaining(AFTER(words))]);
    expect([words, r.out]).toEqual([words, expect.stringContaining(AFTER(words))]);
    untouched(f, "B", words);
  }
  // The same words again are no yes either.
  for (const no of [...NOT_YES, "only the US accounts"]) {
    await popup(f, ["approve", "only the US accounts", no, "accept", "no standards"]);
    untouched(f, "B", no);
  }
  await popup(f, ["approve", "only the US accounts", "yes", "nein", ""]);
  untouched(f, "B", "a yes to the first reason alone");
  await popup(f, ["approve", "only the US accounts", "yes", "nein", "Yes.", "no standards"]);
  expect(loadApproval(f, REF, "B")).toMatchObject({ decision: "approved", acceptFailed: "only the US accounts", acceptUnverified: "nein" });
});

test("board: the same, and nothing starts before the yes", async () => {
  const f = at("B");
  // Whoever hasn't read the review to its end starts nothing, whatever they type.
  for (const words of [...REASONS, ...NOT_YES, "yes"]) expect([words, (await board(f, ["approve", words, "yes", "yes", "yes"], false)).kicked]).toEqual([words, 0]);
  untouched(f, "B", "typed before the review was read");
  for (const words of REASONS) {
    const r = await board(f, ["approve", words, ""]);
    expect([words, r.out]).toEqual([words, expect.stringContaining(BEFORE)]);
    expect([words, r.out, r.kicked]).toEqual([words, expect.stringContaining(AFTER(words)), 0]);
    untouched(f, "B", words);
  }
  for (const no of NOT_YES) {
    expect([no, (await board(f, ["approve", "only the US accounts", no])).kicked]).toEqual([no, 0]);
    untouched(f, "B", no);
  }
  const r = await board(f, ["approve", "only the US accounts", "yes", "nein", "yes", "no standards"]);
  expect(r.kicked).toBe(1);
  expect(loadApproval(f, REF, "B")).toMatchObject({ decision: "approved", acceptFailed: "only the US accounts", acceptUnverified: "nein" });
});

for (const gate of ["A", "B"] as const) {
  test(`Gate ${gate}: the same words typed where approve goes, or given as --comment, approve nothing either`, async () => {
    const f = at(gate);
    for (const words of REASONS) {
      expect([words, refusal(() => decideGate(f, REF, { gate, decision: "approved", expectedArtifactHash: reviewGate(f, REF, gate).hash, comment: words, ...(gate === "B" ? { ...B_READY, ackNoStandards: true } : {}) }))]).toEqual([words, expect.stringContaining("Nothing was approved")]);
      await popup(f, [words, ""]);
      expect([words, (await board(f, [words, ""])).kicked]).toEqual([words, 0]);
      untouched(f, gate, words);
    }
  });
}
