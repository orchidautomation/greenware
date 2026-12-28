/**
 * A person's approval is signed only over the review that was last shown to them (ORCHID-793). With none shown, or with
 * anything in it different since, it is refused, and the refusal prints the review as it is now, what changed and the
 * command that approves that. No flag switches this off, and what changes by itself never asks for the same yes again.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withReason } from "../src/cli/person.ts";
import { decide } from "../src/core/decisions.ts";
import { advance } from "../src/core/engine.ts";
import { clientDir, type Factory, loadFactory } from "../src/core/factory.ts";
import { coveredLines, gateAList } from "../src/core/gate-asks.ts";
import { gateReviewLines, marked } from "../src/core/gate-block.ts";
import { decideGate, type GateDecision, isGateApproved, loadApproval, openReview, reviewGate } from "../src/core/gates.ts";
import { WITHOUT_RESULTS } from "../src/core/no-data.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { refusalPrinted } from "../src/core/printed.ts";
import { acceptAllDefaults, answerQuestion } from "../src/core/questions.ts";
import { readyReason } from "../src/core/ready-reason.ts";
import { gateReviewFiles } from "../src/core/review.ts";
import { recordPersonTodoDone } from "../src/core/setup.ts";
import { onlyRecounted, seenAtGate } from "../src/core/shown.ts";
import { reportHash } from "../src/core/verify-evidence.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { everythingAtB } from "./everything.ts";
import { saveSuppressionList } from "../src/core/suppression.ts";
import { auditedPlay, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(120_000);
type Gate = "A" | "B";
const REF = { client: "acme", id: "all-01" };
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const made: string[] = [];
const bases: TempFactory[] = [];
let plain: Factory; // Gate A with past results: its list asks nothing and covers nothing
let noGold: Factory; // the same without them, which --waive-gold settles
let atB: Factory;
let live = "";
beforeAll(async () => {
  delete process.env.GW_SCENARIO;
  const make = (gold: boolean) => {
    bases.push(tempFactory({ gold }));
    return bases.at(-1)!.f;
  };
  const toA = async (f: Factory) => {
    const runner = new ScriptedRunner("lookalikes");
    createPlay(f, REF.client, "lookalikes off last 45 days of closed-won", { id: REF.id });
    await advance(f, REF, { runner });
    answerQuestion(f, REF, "Q1", "companies over 50 employees");
    acceptAllDefaults(f, REF);
    await advance(f, REF, { runner });
    return f;
  };
  plain = await toA(make(true));
  noGold = await toA(make(false));
  live = (await everythingAtB((atB = make(false)))).live;
  const list = gateAList(plain, loadPlay(plain, REF));
  expect([list.asks, coveredLines(list, {})]).toEqual([[], []]);
});
afterAll(() => {
  for (const t of bases) t.cleanup();
  for (const root of made) rmSync(root, { recursive: true, force: true });
});
const copy = (f: Factory): Factory => {
  const root = mkdtempSync(join(tmpdir(), "gw-test-"));
  made.push(root);
  cpSync(f.root, root, { recursive: true, preserveTimestamps: true });
  return loadFactory(root);
};
const at = (gate: Gate): Factory => copy(gate === "A" ? plain : atB);
/** All that Gate B needs said by name, so nothing but the review can be in the way. */
const all = (gate: Gate): Partial<GateDecision> => (gate === "A" ? {} : { acceptFailed: readyReason("--accept-failed", ["A1"]), acceptUnverified: readyReason("--accept-unverified", ["A2"]), ackNoStandards: true, ackTodos: ["crm.owner"], ackLive: [live] });
const path = (f: Factory, name: string) => join(playDir(f, REF), name);
const approve = (f: Factory, gate: Gate, d: Partial<GateDecision> = {}) => decideGate(f, REF, { gate, decision: "approved", ...d });
function refusal(f: Factory, gate: Gate, d: Partial<GateDecision>, what = ""): Error {
  try {
    approve(f, gate, d);
  } catch (e) {
    expect([what, loadApproval(f, REF, gate)]).toEqual([what, null]);
    expect([what, loadPlay(f, REF).status]).toEqual([what, "gate"]);
    return e as Error;
  }
  throw new Error(`${what}: it was approved`);
}
/** The refusal prints the review as it is now, whole, and its command is for exactly that one. */
function showsNow(f: Factory, gate: Gate, said: string, what = ""): void {
  const now = openReview(f, REF, gate); // as gw show reads it, and not kept as shown
  // An approval counts again, and puts the counts back when it is refused for something else.
  const whenever = (text: string) => text.replace(/\d{4}-\d\d-\d\d \d\d:\d\d UTC/g, "then");
  const lines = whenever(said).split("\n");
  expect([what, gateReviewLines(f, loadPlay(f, REF), gate, now).map((l) => whenever(marked(l).text)).filter((l) => !lines.includes(l))]).toEqual([what, []]);
  expect([what, [...said.matchAll(/gw approve .*--expect ([0-9a-f]{64})/g)].map((m) => m[1])]).toEqual([what, [now.hash]]);
  expect([what, said]).toEqual([what, expect.stringMatching(/nothing was approved/i)]);
}
const addFinding = (f: Factory) => {
  const file = path(f, "audit.json");
  const audit = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...audit, findings: [...audit.findings, { ...audit.findings[0], finding: "Emails every contact twice" }] }));
  passed(f);
};
/** As when Verify and Audit ran again on it: a report or an audit that anything else wrote is refused for that alone (audited.test.ts). */
const passed = (f: Factory) => void savePlay(f, auditedPlay(f, { ...loadPlay(f, REF), verifiedReportHash: reportHash(f, REF) }));

for (const gate of ["A", "B"] as const) {
  test(`Gate ${gate}: with no review ever shown nothing is approved, and the review is printed`, () => {
    const f = at(gate);
    const e = refusal(f, gate, all(gate));
    expect(e.message).toContain("haven't been shown this review yet.");
    showsNow(f, gate, e.message);
    // Nothing printed it, so it still wasn't shown. Printed, it was, and the same words approve it.
    refusal(f, gate, all(gate), "not printed");
    refusalPrinted(e);
    expect(approve(f, gate, all(gate)).decision).toBe("approved");
  });

  test(`Gate ${gate}: a change of any file the gate shows is refused by name, and the review is printed`, () => {
    const base = at(gate);
    reviewGate(base, REF, gate);
    const files = [...gateReviewFiles(base, loadPlay(base, REF), gate), "questions.json"];
    expect(files).toEqual(expect.arrayContaining(gate === "A" ? ["spec.md", "contract.json", "plan.md", "workflow.mmd", "prereqs.json", "golive.md"] : ["verification.md", "verification.json", "audit.md", "audit.json", "snapshot.json", "golive.md"]));
    const ended: string[] = [];
    for (const name of files) {
      const f = copy(base);
      appendFileSync(path(f, name), "\n");
      if (gate === "B") passed(f);
      const e = refusal(f, gate, all(gate), name);
      // A file of Gate A's ends that approval, so nothing here can approve it: only a new plan does.
      if (gate === "B" && !isGateApproved(f, REF, "A")) {
        expect([name, e.message]).toEqual([name, expect.stringMatching(/gw reject acme\/all-01 --gate B --to (?:plan|spec) /)]);
        expect([name, e.message]).toEqual([name, expect.not.stringContaining("gw approve")]);
        ended.push(name);
        continue;
      }
      expect([name, e.message]).toEqual([name, expect.stringMatching(new RegExp(`Changed: [^\\n]*\\b${name.replace(".", "\\.")}`))]);
      showsNow(f, gate, e.message, name);
      refusalPrinted(e);
      expect([name, approve(f, gate, all(gate)).decision]).toEqual([name, "approved"]);
    }
    expect(ended).toEqual(gate === "A" ? [] : ["golive.md"]);
  });

  test(`Gate ${gate}: no flag, alone or with the rest, skips the check`, () => {
    const base = at(gate);
    const read = reviewGate(base, REF, gate).hash;
    if (gate === "A") appendFileSync(path(base, "plan.md"), "\nBuild also emails every contact it finds.\n");
    else addFinding(base);
    const flags: Record<string, Partial<GateDecision>> = {
      "no flag": {}, "--comment ok": { comment: "ok" }, "--as-is": { asIs: true }, "--comment --as-is": { comment: "do not publish yet", asIs: true, confirmed: ["do not publish yet"] }, "--expect": { expectedArtifactHash: read },
      ...(gate === "A"
        ? { "--waive-gold": { waiveGold: WITHOUT_RESULTS }, "--waive-gold, confirmed": { waiveGold: "once Sam is back", confirmed: ["once Sam is back"] }, "--comment recommended": { comment: "all as recommended" } }
        : Object.fromEntries(Object.entries(all("B")).map(([key, value]) => [key, { [key]: value }]))),
    };
    for (const [name, d] of Object.entries(flags)) {
      refusal(copy(base), gate, d, `${name} alone`);
      const f = copy(base);
      const e = refusal(f, gate, { ...all(gate), ...d }, name);
      expect([name, e.message]).toEqual([name, expect.stringMatching(gate === "A" ? /Changed: plan\.md/ : /Changed: audit\.json/)]);
      showsNow(f, gate, e.message, name);
    }
  });

  test(`Gate ${gate}: the command a refusal prints approves at once, and so does the same yes again, with and without a terminal`, async () => {
    const base = at(gate);
    reviewGate(base, REF, gate);
    const changed = gate === "A" ? "golive.md" : "verification.md";
    appendFileSync(path(base, changed), "\nOne more line.\n");
    // Without a terminal: the real command line, and the command as it was printed.
    const f = copy(base);
    const gw = async (line: string) => {
      const p = Bun.spawn(["bash", "-c", `gw() { bun ${JSON.stringify(MAIN)} "$@"; }\n${line} --no-run`], { stdout: "pipe", stderr: "pipe", env: { ...process.env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" } });
      const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
      return { code: await p.exited, out, err };
    };
    const typed = gate === "A" ? "" : ` --accept-failed '${all("B").acceptFailed}' --accept-unverified '${all("B").acceptUnverified}' --ack-no-standards --ack-todo crm.owner --ack-live ${live}`;
    const no = await gw(`gw approve acme/all-01 --gate ${gate}${typed}`);
    expect([no.code, no.err, `${no.out}${no.err}`]).toEqual([1, expect.stringContaining(`Changed: ${changed}`), expect.not.stringContaining("This approval covers")]);
    const command = /gw approve acme\/all-01 .*--expect [0-9a-f]{64}.*/.exec(no.err)![0];
    const yes = await gw(command);
    expect([yes.code, yes.err]).toEqual([0, expect.not.stringContaining("gw: ")]);
    expect(loadApproval(f, REF, gate)!.decision).toBe("approved");
    // At a terminal, where the refusal is printed and the same yes is given again.
    const g = copy(base);
    const person = { tty: true, print: () => {}, ask: () => ({ question: async () => "y", close() {} }) };
    const again = () => withReason(async (y) => approve(g, gate, { ...all(gate), ...y }), person);
    const e = await again().then(() => null, (x) => x);
    expect(e?.message).toContain(`Changed: ${changed}`);
    refusalPrinted(e);
    expect(await again()).toMatchObject({ decision: "approved" });
  });

  test(`Gate ${gate}: what changes by itself asks for no second yes, and what doesn't does`, () => {
    const base = at(gate);
    reviewGate(base, REF, gate);
    // Another play of the client has started. (Its name stands in the review.)
    createPlay(base, "acme", "Another idea altogether", { id: "other" });
    expect(approve(copy(base), gate, all(gate)).decision).toBe("approved");
    // The notes on the client get older, which a review of a live client says in days.
    const notes = join(clientDir(base, "acme"), "workspace.json");
    if (!existsSync(notes)) writeFileSync(notes, "{}");
    const onLive = { ...base, config: { ...base.config, clay: "live" as const } };
    const play = loadPlay(base, REF);
    const after = (days: number) => {
      utimesSync(notes, new Date(), new Date(Date.now() - days * 86_400_000 - 60_000));
      return { seen: seenAtGate(onLive, play, gate), says: gateReviewLines(onLive, play, gate, null, { others: false }).map((l) => l.text).join("\n") };
    };
    const [then, now] = [after(20), after(23)];
    if (gate === "A") expect([then.says, now.says]).toEqual([expect.stringContaining("20 days old"), expect.stringContaining("23 days old")]);
    expect(now.seen).toEqual(then.seen);
    expect(Object.keys(then.seen).length).toBeGreaterThan(5);
    // A limit somebody set, a decision of the client's, and an opt-out list it saved.
    for (const [name, change] of [
      ["limits", (f: Factory) => writeFileSync(join(f.root, "factory.yaml"), `${readFileSync(join(f.root, "factory.yaml"), "utf8").replace(/^maxNewFieldsPerPlay.*\n/gm, "")}\nmaxNewFieldsPerPlay: 77\n`)],
      ["decision", (f: Factory) => void decide(f, "acme", { key: "contacts.do_not_contact", value: "northwind.example", by: "sam" })],
      ["list", (f: Factory) => void saveSuppressionList(f, "acme", { name: "dnc", kind: "domain", values: ["listed.example"], skipped: 0, source: "dnc.csv" })],
    ] as const) {
      const f = copy(base);
      change(f);
      const g = loadFactory(f.root);
      const e = refusal(g, gate, all(gate), name);
      expect([name, e.message]).toEqual([name, expect.stringContaining({ limits: "the limits in factory.yaml", decision: "contacts.do_not_contact is new", list: "saved opt-out lists changed: dnc is new" }[name])]);
      showsNow(g, gate, e.message, name);
      refusalPrinted(e);
      expect([name, approve(g, gate, { ...all(gate), ...(name === "list" && gate === "A" ? { withoutLists: ["dnc"] } : {}) }).decision]).toEqual([name, "approved"]);
    }
  });
}

test("Gate B: a finding added to the audit is never approved unseen, and gw says which review an approval covers only when it does", () => {
  const f = at("B");
  const read = reviewGate(f, REF, "B").hash;
  addFinding(f);
  const said: string[] = [];
  const e = refusal(f, "B", { ...all("B"), report: (l) => void said.push(l) });
  expect(e.message).toContain("Emails every contact twice");
  expect(said.join("\n")).not.toContain("This approval covers");
  refusalPrinted(e);
  const now = openReview(f, REF, "B").hash;
  expect(now).not.toBe(read);
  approve(f, "B", { ...all("B"), report: (l) => void said.push(l) });
  expect(said.join("\n")).toMatch(new RegExp(`This approval covers the Gate B review shown at .*, hash ${now}`));
});

test("Gate A without past results: --waive-gold and a comment leave nothing on the list, and still don't approve a plan that changed", () => {
  for (const d of [{ waiveGold: WITHOUT_RESULTS }, { comment: "we have no past results" }]) {
    const f = copy(noGold);
    refusal(f, "A", d, "never shown");
    reviewGate(f, REF, "A");
    appendFileSync(path(f, "plan.md"), "\nBuild also emails every contact it finds.\n");
    const e = refusal(f, "A", d);
    expect(e.message).toContain("Changed: plan.md.");
    showsNow(f, "A", e.message);
    refusalPrinted(e);
    expect(approve(f, "A", d)).toMatchObject({ decision: "approved", waiveGold: expect.any(String) });
  }
});

test("a to-do done after the review leaves it read, so the command that was printed for both works; any other change with it doesn't", () => {
  const done = (f: Factory) => void recordPersonTodoDone(f, REF, "crm.owner", { by: "sam", noValue: true });
  const { ackTodos: _, ...rest } = all("B");
  const f = at("B");
  const expectedArtifactHash = reviewGate(f, REF, "B").hash;
  done(f);
  expect(approve(f, "B", { ...rest, expectedArtifactHash }).decision).toBe("approved");
  const g = at("B");
  reviewGate(g, REF, "B");
  addFinding(g);
  done(g);
  expect(refusal(g, "B", rest).message).toContain("Changed: audit.json");
});

test("an approval's own count of an audience that only drifted leaves the review read; one that moved more, or fell to none, doesn't", () => {
  const f = at("A");
  const file = path(f, "audience-counts.json");
  const counted = (dsl: number) => {
    writeFileSync(file, JSON.stringify({ at: new Date().toISOString(), cuts: [{ name: "audseg_closedwon45d", origin: "existing", entityType: "companies", role: "source", expected: "~40 seeds", dsl, ast: null }] }));
    return seenAtGate(f, loadPlay(f, REF), "A");
  };
  const then = counted(40);
  expect([42, 40, 60, 0].map((n) => [n, onlyRecounted(then, counted(n))])).toEqual([[42, true], [40, true], [60, false], [0, false]]);
});
