import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  accept,
  compare,
  CORPUS_DIR,
  draftEntry,
  evaluateEntry,
  type Expected,
  expectedProblems,
  leakText,
  listEntries,
  loadExpected,
  residualIdsAndEmails,
  saveEntry,
} from "../src/core/real-plans.ts";

// ORCHID 566: every Gate A plan in fixtures/real-plans must still get the verdict expected.json records, from Plan
// validation and from Gate A's own re-check (gateAArtifactErrors). A check change that moves a verdict fails here,
// naming the entry and the errors that appeared or went, until expected.json records the change and why.

const SCRIPT = join(import.meta.dir, "..", "scripts", "real-plans.ts");
const entries = listEntries();
const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "gw-real-plans-test-"));
  temps.push(d);
  return d;
};

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? filesUnder(join(dir, n)) : [join(dir, n)]));
}

test("the corpus has its seed entries", () => {
  expect(entries).toEqual(expect.arrayContaining(["baseline-lookalikes", "function-output-read-by-code", "contract-waived-status"]));
});

describe("every corpus plan keeps its verdict", () => {
  for (const entry of entries) {
    test(entry, () => {
      const e = loadExpected(entry);
      expect(expectedProblems(e)).toEqual([]);
      const outcome = compare(entry, e, evaluateEntry(entry));
      if (outcome.status === "changed") throw new Error(`Corpus plan verdict changed:\n${outcome.report}`);
      expect(["same", "known_failure"]).toContain(outcome.status);
    });
  }
});

describe("no corpus entry holds a Clay id or an email", () => {
  for (const entry of entries) {
    test(entry, () => {
      const found = filesUnder(join(CORPUS_DIR, entry)).flatMap((path) => residualIdsAndEmails(leakText(path, readFileSync(path, "utf8"))).map((l) => `${path.slice(CORPUS_DIR.length + 1)}: ${l}`));
      expect(found).toEqual([]);
    });
  }
});

describe("the verdict check", () => {
  const base = (): Expected => ({ summary: "s", origin: "synthetic", captured: { plan: "pass", gateA: "pass" }, verdictChanges: [], plan: [], gateA: [] });

  test("a plan that starts failing is reported with the entry, the verdicts and the new error", () => {
    const o = compare("tam", base(), { plan: ["plan.md: node 6 calls t_synth0002"], gateA: [] });
    expect(o.status).toBe("changed");
    if (o.status !== "changed") return;
    expect(o.report).toContain("tam: VERDICT CHANGED Plan pass, Gate A pass -> Plan fail, Gate A pass");
    expect(o.report).toContain("Plan now reports: plan.md: node 6 calls t_synth0002");
    expect(o.report).toContain('accept tam --reason "');
  });

  test("different errors with the same verdict are still a change, without a reason needed", () => {
    const o = compare("tam", { ...base(), captured: { plan: "fail", gateA: "pass" }, plan: ["old wording"] }, { plan: ["new wording"], gateA: [] });
    expect(o.status).toBe("changed");
    if (o.status !== "changed") return;
    expect(o.report).toContain("same verdict (Plan fail, Gate A pass), different errors");
    expect(o.report).toContain("bun scripts/real-plans.ts accept tam\n".trimEnd());
  });

  test("a known failure is accepted only with exactly its recorded errors", () => {
    const e: Expected = { ...base(), knownFailure: { issue: "ORCHID 1", pr: "PR #1", reason: "until the fix lands", plan: ["bug"], gateA: [] } };
    expect(compare("x", e, { plan: ["bug"], gateA: [] }).status).toBe("known_failure");
    expect(compare("x", e, { plan: ["bug", "another"], gateA: [] }).status).toBe("changed");
    expect(compare("x", e, { plan: [], gateA: [] }).status).toBe("same");
  });

  test("expected.json whose verdict moved without a recorded reason is a problem", () => {
    expect(expectedProblems({ ...base(), plan: ["now failing"] })[0]).toContain("A verdict change needs a reason");
    const recorded: Expected = { ...base(), plan: ["now failing"], verdictChanges: [{ from: { plan: "pass", gateA: "pass" }, to: { plan: "fail", gateA: "pass" }, reason: "the new check is right for this plan" }] };
    expect(expectedProblems(recorded)).toEqual([]);
  });

  test("accept rewrites expected.json, and refuses a verdict change without a reason", () => {
    const root = temp();
    // The folder name is the play id the contract names, so the copy keeps it.
    cpSync(join(CORPUS_DIR, "lookalikes-planned-paths"), join(root, "lookalikes-planned-paths"), { recursive: true });
    const path = join(root, "lookalikes-planned-paths", "expected.json");
    const e = JSON.parse(readFileSync(path, "utf8")) as Expected;
    writeFileSync(path, JSON.stringify({ ...e, captured: { plan: "fail", gateA: "fail" }, plan: ["stale"], gateA: ["stale"] }));
    expect(() => accept("lookalikes-planned-paths", undefined, root)).toThrow("the verdict changes (Plan fail, Gate A fail -> Plan pass, Gate A pass); give --reason");
    const next = accept("lookalikes-planned-paths", "the stale errors came from a check that was wrong", root);
    expect(next.plan).toEqual([]);
    expect(next.verdictChanges.at(-1)).toEqual({ from: { plan: "fail", gateA: "fail" }, to: { plan: "pass", gateA: "pass" }, reason: "the stale errors came from a check that was wrong" });
    expect(expectedProblems(loadExpected("lookalikes-planned-paths", root))).toEqual([]);
  });
});

/**
 * A play folder as a person would export it, with a real-shaped client: the entry every check accepts put back in play-folder
 * form, renamed to client "globex", with real-looking ids, a contact's address and name, and the client's name in prose.
 */
function realishPlay(opts: { answer?: string } = {}): string {
  const dir = join(temp(), "tam-01");
  cpSync(join(CORPUS_DIR, "lookalikes-planned-paths", "play"), dir, { recursive: true });
  cpSync(join(CORPUS_DIR, "lookalikes-planned-paths", "context"), join(dir, ".greenware", "context", "client"), { recursive: true });
  const swaps: Array<[string, string]> = [
    ["client-x/lookalikes-planned-paths", "globex/tam-01"],
    ["lookalikes-planned-paths", "tam-01"],
    ["audseg_synth0001", "audseg_Q9wE8rT7yU"],
    ["t_synth0001", "t_0AbCdEf123GhIj"],
    ["ws_synth0001", "ws_88812"],
    ["audf_synth0001", "audf_k2J9xQ"],
    // The entry's answers are placeholders already; a real play has the person's words.
    ["{{Q1}}", "US + Canada, 50-1000 employees, B2B software"],
    ["{{Q2}}", "No (similar companies only)"],
    ["{{Q3}}", "Opportunity stage = Closed Won"],
    ["{{Q4}}", "The seed account's owner AE"],
    ["{{Q5}}", "No Globex customer names in copy"],
  ];
  for (const path of filesUnder(dir)) {
    let text = readFileSync(path, "utf8");
    for (const [from, to] of swaps) text = text.replaceAll(from, to);
    writeFileSync(path, text);
  }
  const plan = join(dir, "plan.md");
  writeFileSync(plan, `${readFileSync(plan, "utf8").trimEnd()}\n\nRouting owner: jane.doe@globex.com (Jane Doe) at Globex Corp; seeds come from globex.com's CRM.\n`);
  if (opts.answer) {
    const q = JSON.parse(readFileSync(join(dir, "questions.json"), "utf8")) as { questions: Array<{ id: string; answer?: string; status: string }> };
    q.questions[0]!.answer = opts.answer;
    q.questions[0]!.status = "answered";
    writeFileSync(join(dir, "questions.json"), JSON.stringify(q, null, 2));
  }
  writeFileSync(join(dir, "state.json"), JSON.stringify({ schema: "greenware.play/v1", id: "tam-01", client: "globex", deliverable: "workflow", idea: "TAM for Globex Corp" }));
  writeFileSync(join(dir, ".greenware", "context", "client", "client.yaml"), "schema: greenware.client/v1\nid: globex\nname: Globex Corp\ndomain: globex.com\nclayWorkspaceId: ws_88812\n");
  return dir;
}

describe("adding an entry from a play folder", () => {
  test("the scrub removes the client's ids, names, domain, emails and people, keeps id shapes, and keeps the verdict", () => {
    const dir = realishPlay();
    const root = temp();
    const d = draftEntry(dir, { entry: "tam", summary: "a TAM plan", root });
    expect(d.refusals).toEqual([]);
    const all = [...d.files.values()].join("\n");
    for (const value of ["globex", "Globex", "jane.doe", "Jane Doe", "0AbCdEf123GhIj", "Q9wE8rT7yU", "ws_88812", "audf_k2J9xQ", "tam-01"]) expect(all).not.toContain(value);
    expect(all).toContain("t_synth0001");
    expect(all).toContain("audseg_synth0001");
    expect(all).toContain("Routing owner: {{email}} ({{person}}) at client-x; seeds come from client-x.example's CRM.");
    expect(d.expected).toMatchObject({ origin: "real", captured: { plan: "pass", gateA: "pass" }, plan: [], gateA: [] });
    const saved = saveEntry(d, root);
    expect(compare("tam", loadExpected("tam", root), evaluateEntry("tam", root)).status).toBe("same");
    expect(readFileSync(join(saved, "scrub-report.md"), "utf8")).not.toContain("globex");
    expect(filesUnder(saved).flatMap((p) => residualIdsAndEmails(leakText(p, readFileSync(p, "utf8"))))).toEqual([]);
  });

  test("a scrub that would change what validation reports is refused, and --keep-answer lets a harmless answer through", () => {
    // An answer that is also the trigger type: replacing it breaks prereqs.json, so the copy would test something else.
    const dir = realishPlay({ answer: "audience_scheduled" });
    const refused = draftEntry(dir, { entry: "tam", summary: "s", root: temp() });
    expect(refused.refusals.join("\n")).toContain("the scrub changed what validation reports");
    expect(refused.refusals.join("\n")).toContain("--keep-answer <question id>");
    const kept = draftEntry(dir, { entry: "tam", summary: "s", root: temp(), keepAnswers: [JSON.parse(readFileSync(join(dir, "questions.json"), "utf8")).questions[0].id] });
    expect(kept.refusals).toEqual([]);
  });

  test("a plan waiting on a person's ruling keeps its needs-ruling.md, and its verdict", () => {
    // Plan validation reads needs-ruling.md: a deviation from a person's answer must be put to them there.
    const dir = realishPlay();
    const qPath = join(dir, "questions.json");
    const q = JSON.parse(readFileSync(qPath, "utf8")) as { questions: Array<{ id: string; answeredBy?: string }> };
    q.questions.find((x) => x.id === "Q3")!.answeredBy = "human";
    writeFileSync(qPath, JSON.stringify(q, null, 2));
    const plan = join(dir, "plan.md");
    writeFileSync(plan, `${readFileSync(plan, "utf8").trimEnd()}\n\n## Deviations from your answers\n\n- Q3: seeds also include renewals, not only new Closed Won deals.\n`);
    writeFileSync(join(dir, "needs-ruling.md"), "# Needs your ruling\n\n- Q3: may the seeds include renewals?\n");
    const d = draftEntry(dir, { entry: "tam", summary: "s", root: temp() });
    expect(d.refusals).toEqual([]);
    expect(d.files.get(join("play", "needs-ruling.md"))).toContain("Q3");
    expect(d.expected.plan.join("\n")).not.toContain("needs-ruling.md must ask");
  });

  test("the script refuses a leak and writes nothing", () => {
    const dir = realishPlay();
    // "client" is itself in what the client's name becomes (client-x), so the residual check still finds it.
    const r = spawnSync("bun", [SCRIPT, "add", dir, "--as", "leaky-entry-test", "--summary", "s", "--term", "client"], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Not written.");
    expect(r.stderr).toContain('still has client "client"');
    expect(existsSync(join(CORPUS_DIR, "leaky-entry-test"))).toBe(false);
  });

  test("an existing entry name, a non-workflow play and a folder with no plan are refused", () => {
    const dir = realishPlay();
    const root = temp();
    mkdirSync(join(root, "taken"));
    expect(draftEntry(dir, { entry: "taken", summary: "s", root }).refusals.join("\n")).toContain("already exists");
    // A name is a path segment: it is refused before anything is written, even to a temp folder.
    for (const entry of ["Bad Name", "../escape", "a/b"]) expect(() => draftEntry(dir, { entry, summary: "s", root })).toThrow("lowercase letters, digits and dashes");
    expect(() => evaluateEntry("../lookalikes-planned-paths")).toThrow("lowercase letters, digits and dashes");
    writeFileSync(join(dir, "state.json"), JSON.stringify({ id: "tam-01", client: "globex", deliverable: "segment" }));
    rmSync(join(dir, "plan.md"));
    const refusals = draftEntry(dir, { entry: "tam", summary: "s", root }).refusals.join("\n");
    expect(refusals).toContain("builds a segment; the corpus holds workflow plans");
    expect(refusals).toContain("has no plan.md");
  });
});
