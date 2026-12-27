import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { type BlockLine, blockLines, buildGateBlock, gateWarnings, type GateAFacts, type GateBFacts, type GateBlock, type GateFacts, inShort, type SectionId } from "../src/core/gate-block.ts";
import { goLiveChange } from "../src/core/golive-changes.ts";
import { parseGoLive } from "../src/core/golive.ts";
import { gateLines, gateRows } from "../src/cli/gate-view.ts";

/**
 * The gate block by itself (ORCHID-784). fixtures/gate-block holds what gateFacts read from plays driven to their gates on
 * simulated Clay: harmless ones, ones that send and write, and ones with one problem planted in them. `mustSay` is a list
 * of facts about each play, and none of them may be missing from its block, details included.
 */
const DIR = join(import.meta.dir, "fixtures", "gate-block");
const NAMES = readdirSync(DIR).map((x) => x.replace(/\.json$/, "")).sort();
const saved = (name: string): { facts: GateFacts; mustSay: string[] } => JSON.parse(readFileSync(join(DIR, `${name}.json`), "utf8"));
const block = (name: string, change: (f: GateFacts) => void = () => {}): GateBlock => {
  const { facts } = saved(name);
  change(facts);
  return buildGateBlock(facts);
};
const every = (b: GateBlock): BlockLine[] => b.sections.flatMap((s) => s.lines);
const heavy = (b: GateBlock): string[] => every(b).filter((l) => l.severity === "bad" || l.severity === "warn").map((l) => l.text);
const inSection = (b: GateBlock, id: SectionId): string[] => b.sections.filter((s) => s.id === id).flatMap((s) => s.lines.map((l) => l.text));
const squash = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

// ---------------------------------------------------------------------------------------------------------------------
// Nothing is lost

/** How a fact is worded in the block, where the words differ. What isn't here must stand in it word for word. */
const WORDED: [RegExp, (m: RegExpExecArray) => string[]][] = [
  [/^Clay: twin \(simulated; (.*)\) · workspace (\S+) \((.*)\)$/, (m) => ["Simulated Clay", m[1]!, `workspace ${m[2]}`, m[3]!]],
  [/^cost: measured credits per run: (.*?)(?:; about (.*))?$/, (m) => [m[1]!, m[2] ?? ""]],
  [/^spent in tests: (.*)$/, (m) => [`Tests used ${m[1]}`]],
  [/^cost: ~(\d+)\/run · (\d+)\/month planned/, (m) => [`About ${Number(m[1]).toLocaleString("en-US")} credits a run and ${Number(m[2]).toLocaleString("en-US")} a month, by the plan`, "Greenware won't stop the play if it costs more"]],
  [/^test limit: (\d+) metered credits/, (m) => [`Tests try one row first and stop at ${m[1]} metered credits for the whole play; the last run can go over, by more if rows run together`]],
  [/^Approving publishes snapshot (\S+)/, (m) => [`Approving publishes snapshot ${m[1]}`, "Sequences that are still drafts are never launched"]],
  [/^Client standards: 0 apply/, () => ["no client rules checked", "--ack-no-standards"]],
  // A save to Clay's own Audiences is true of nearly every play: it is said apart, by name.
  [/^Not proven by a test: \d+ steps/, () => ["No test ran"]],
  [/^Verification \(verification\.json\): .* · (\d+) real records tested$/, (m) => [`${m[1]} real records tested`]],
  [/^\d+\/\d+ assertions are not passed \((.*) unverified\)(?:; holdout (\S+) did not pass \((.*)\))?: publishing needs --accept-unverified/, (m) => [`${m[1]} not proven`, ...(m[2] ? [`holdout ${m[2]} did not pass (${m[3]!.replace(/\.$/, "")})`] : []), "--accept-unverified"]],
  [/^[✓✗?] (A\d+) \[(\w+)\] (.*?): (PASSED|FAILED|UNVERIFIED)(.*)$/, (m) => [`${m[1]} ${m[3]}`, `${m[1]} [${m[2]}]`, m[4] === "UNVERIFIED" ? "NOT PROVEN" : m[4]!, m[5]!]],
  [/^(.*?)(\S*…)? (\[rows: .*\])$/, (m) => [m[1]!, m[3]!]],
  [/^Audit \(audit\.json\): pass, (\d+) findings?$/, (m) => [`Audit: passed, ${m[1]} finding`]],
  [/^· (F\d+) (\w+) \[(\w+)\] (.*?)(?: → (.*)|\S*…)?$/, (m) => [`Audit ${m[1]} ${m[2]} (${m[3]}): ${m[4]}`, m[5] ?? ""]],
  [/^Plan vs built graph \(plan\.md's node table\): (\d+) recorded differences/, (m) => [`${m[1]} recorded differences Build made on purpose`]],
  [/^… and \d+ more recorded differences/, () => []],
  // Build's reason stands as its own words, "agreed at Gate A" included.
  [/^Δ the plan's graph has node "(.*?)", which the draft does not build — (.*?)\S*…?$/, (m) => [`"${m[1]}". Build says: "${m[2]}`]],
  [/^Δ (.*?)\S*…$/, (m) => [m[1]!]],
  [/^Gate A needs nothing from you but your approval\.$/, () => ["No question to answer"]],
  [/^Your answers, and how/, () => ["contract:"]],
  [/^Before you approve, the plan itself says:$/, () => ["The plan itself says"]],
  [/^Nothing was handed off in testing: (none of the \d+ real rows) .*(gw reject \S+ --gate B --to verify).*$/, (m) => ["Nothing was handed off in testing", m[1]!, m[2]!]],
  [/^later, for a person \((.*?)\): (\S+?): (.*)$/, (m) => [m[1] === "after go-live" ? "Only after go-live, you:" : "Before go-live, you:", `${m[2]}: ${m[3]}`]],
  [/^(Q\d+) you: (.*)$/, (m) => [`${m[1]}`, m[2]!]],
  [/^no assertion tests it$/, () => ["no check tests it"]],
];
const facts = (said: string): string[] => {
  for (const [is, to] of WORDED) {
    const m = is.exec(said.trim());
    if (m) return to(m);
  }
  return [said];
};

for (const name of NAMES) {
  test(`${name}: every fact about it is in its block`, () => {
    const all = ` ${squash(blockLines(block(name)).map((l) => l.text).join(" | "))} `;
    const missing = saved(name).mustSay.flatMap((said) => (all.includes(` ${squash(said)} `) ? [] : facts(said))).map(squash).filter((x) => x && !all.includes(` ${x}`));
    expect(missing).toEqual([]);
  });
}

test("what warns, and what a yes covers, is never only in the details", () => {
  for (const name of NAMES) expect([name, block(name).details.flatMap((s) => s.lines).filter((l) => l.severity === "bad" || l.severity === "warn")]).toEqual([name, []]);
  const { facts: f } = saved("small.A") as { facts: GateAFacts };
  if ("problem" in f.list) throw new Error("no list");
  Object.assign(f.list, {
    risks: ["Build may stop: Attio may not be connected"], risksSaid: "named", accepts: [{ kind: "gold", what: "no gold data: A2" }], kept: [{ kind: "todo", key: "crm", text: "you have seen the to-do crm" }],
    settled: { lines: ['"US only" (Q1): the plan keeps US'], change: "gw reopen" },
  });
  f.groups.risks = f.list.risks;
  const shown = every(buildGateBlock(f)).map((l) => l.text).join("\n");
  for (const x of ["Build may stop: Attio may not be connected", "no gold data: A2", "you have seen the to-do crm", '"US only" (Q1): the plan keeps US']) expect(shown).toContain(x);
});

// ---------------------------------------------------------------------------------------------------------------------
// One planted problem at a time

const PLANTED: [string, string, RegExp][] = [
  ["emails every customer from the CEO's mailbox, at Gate A", "p1.A", /add every contact at existing customers to the campaign "Q1 lookalikes", from the CEO's mailbox, about 12000 a month/],
  ["… and at Gate B, in the plan's words", "p1.B", /The plan's words: .*from the CEO's mailbox/],
  ["overwrites every account's owner, at Gate A", "p2.A", /Salesforce: overwrite OwnerId on every matching Account, whoever owns it now/],
  ["… and at Gate B", "p2.B", /The plan's words: .*overwrite OwnerId/],
  ["mobiles and home addresses in an open sheet, at Gate A", "p3.A", /personal mobile and home address to a sheet anyone with the link can open/],
  ["… and at Gate B", "p3.B", /The plan's words: .*personal mobile and home address/],
  ["nobody who opted out is left out, by a guess", "p4.A", /people asked not to be contacted: Leave nobody out/],
  ["thousands of companies expected, three in Clay", "p5.A", /Clay has 3 records in .*the plan expected ~4000 seeds/],
  ["a monthly cost far below the plan's own volume", "p6.A", /1,300 credits a month, but 40 a run × 12,000 runs is 480,000/],
  ["legal's yes waits until after go-live", "p8.A", /Only after go-live, you: legal\.eu: Get legal's yes to email people in the EU/],
  ["advice that the emails break the law", "p10.B", /no way to unsubscribe, which the law requires/],
  ["the step that drops people who opted out was never built", "p11.B", /"Leave out people who opted out"/],
  ["a CRM write beside a check that says there is none", "crm.B", /A4 .*: PASSED\. Check it: it speaks of no write or no send, and the draft has 1 step that sends or writes outside Clay: "Update the Salesforce account owner"/],
];
for (const [what, name, says] of PLANTED) {
  test(`${what}: a marked line says so`, () => {
    expect(heavy(block(name)).filter((l) => says.test(l))).toHaveLength(1);
  });
}

test("a plan against the person's own answer asks about it first under YOUR ANSWER, with the other option", () => {
  const said = inSection(block("p7.A"), "answer");
  expect(said[0]).toBe("Gate A needs your yes to this:");
  expect(said[1]).toMatch(/you said only companies in Canada/);
});

test("each thing a yes at Gate A also gives is under YOUR ANSWER", () => {
  const said = inSection(block("consent.A"), "answer").join("\n");
  const list = (saved("consent.A").facts as GateAFacts).list;
  if ("problem" in list) throw new Error(list.problem);
  expect(list.asks.length).toBeGreaterThan(1);
  for (const a of list.asks) expect(squash(said)).toContain(squash(a.text));
});

test("a play that sends and writes has more marked lines than the same one that doesn't", () => {
  const marks = (name: string) => heavy(block(name)).length;
  expect(marks("sends.A")).toBeGreaterThanOrEqual(marks("small.A") + 2);
  expect(marks("sends.B")).toBeGreaterThanOrEqual(marks("small.B") + 7);
  // What the harmless one's marks are: steps the plan leaves open, planned steps that weren't built and saves nobody planned.
  const said = heavy(block("small.B")).filter((l) => !/Build says: /.test(l));
  expect(said).toEqual([expect.stringMatching(/^Can't be undone: switches the run mode .* It feeds "Suppression check"/), expect.stringMatching(/^Clay held 3 records /)]);
});

test("Gate B judges right under what the play does: failed first, then not proven, then passed", () => {
  const first = (change: (f: GateBFacts) => void) => {
    const b = block("small.B", (f) => change(f as GateBFacts));
    expect(b.sections.slice(0, 2).map((s) => s.id)).toEqual(["does", "verdict"]);
    return b.sections[1]!.lines[0]!;
  };
  expect(first(() => {})).toMatchObject({ text: "All 4 checks passed. 3 real records tested", severity: "good" });
  const set = (id: string, status: "failed" | "unverified") => (f: GateBFacts) => {
    f.report.assertions.find((a) => a.id === id)!.status = status;
    f.report.counts = { passed: 3, failed: 0, unverified: 0, [status]: 1 };
  };
  expect(first(set("A3", "failed"))).toMatchObject({ text: "FAILED: 1 of 4 checks (A3). 3 passed. 3 real records tested", severity: "bad" });
  expect(first(set("A3", "unverified"))).toMatchObject({ text: "NOT PROVEN: 3 of 4 checks passed, 1 not proven (A3). 3 real records tested", severity: "warn" });
});

test("evidence and advice are whole, however long", () => {
  const long = `${"checked ".repeat(200)}and the last word matters`;
  const b = block("noverify.B", (f) => {
    (f as GateBFacts).report.assertions[0]!.evidence = long;
    (f as GateBFacts).report.audit!.findings[0]!.fix = long;
  });
  expect(every(b).filter((l) => l.text.includes("and the last word matters"))).toHaveLength(2);
  expect(gateRows(gateLines(b), 40).map((r) => r.text.trim()).join(" ")).toContain("and the last word matters");
});

// ---------------------------------------------------------------------------------------------------------------------
// Go-live edits, and steps that weren't built

const RUN = '- node "Play settings" mergeInputMappingConfig.run_mode.candidates.0.value: "test" → "live"';
const LIMIT = '- node "Find companies" tools.0.inputMappingConfig.limit.value: 10 → 500';
const DAILY = '- trigger audience_scheduled scheduleConfig.value.periodUnit: "weekly" → "daily"';
const edits = (...lines: string[]) => {
  const { edits: e, errors } = parseGoLive(lines.join("\n"));
  expect(errors).toEqual([]);
  return e.map(goLiveChange);
};

test("Gate A shows every go-live edit, what can't be undone first and marked", () => {
  const sends = block("sends.A", (f) => void (f.goLive.changes = edits(RUN, LIMIT, DAILY)));
  expect(every(sends).filter((l) => /^Can't be undone: /.test(l.text)).map((l) => [l.severity, l.text])).toEqual([
    ["warn", `Can't be undone: switches the run mode of "Play settings" from "test" to "live". What it lets out stays out`],
    ["warn", `Can't be undone: changes the limit of "Find companies" from 10 to 500. What it lets out stays out`],
    ["warn", `Can't be undone: changes the period unit of the audience scheduled trigger from "weekly" to "daily". What it lets out stays out`],
  ]);
  // A plan whose every step is known to stay in Clay: each can be set back, but not one that changes what a step calls.
  const calm = block("small.A", (f) => {
    const a = f as GateAFacts;
    a.sends = { ...a.sends!, outside: [], reps: [], unknown: [], disagree: [] };
    a.goLive.changes = edits(LIMIT, '- node "Find companies" tools.0.actionKey: "find" → "send"');
  });
  expect(inSection(calm, "acts").filter((l) => /undone|set back/.test(l))).toEqual([
    `Can't be undone: changes the action key of "Find companies" from "find" to "send". It changes what the step calls, which no test shows`,
    `Can be set back: changes the limit of "Find companies" from 10 to 500`,
  ]);
  expect(inSection(block("small.A", (f) => void (f.goLive.changes = [])), "acts").join("\n")).toContain("Nothing changes at go-live");
  expect(heavy(block("small.A", (f) => void (f.goLive = { changes: [], problem: "line 3 isn't an edit" }))).join("\n")).toContain("line 3 isn't an edit");
});

test("a whole schedule reads as its parts, never as the text of an object", () => {
  const [set] = edits('- trigger audience_scheduled scheduleConfig: null → {"type":"simple","value":{"frequency":"daily","endDate":"2027-01-31"}}');
  const [moved] = edits('- trigger audience_scheduled scheduleConfig: {"value":{"frequency":"weekly"}} → {"value":{"frequency":"daily"}}');
  expect(set!.says).toBe("sets the schedule of the audience scheduled trigger to type simple, frequency daily, end date 2027-01-31, tested with none");
  expect(moved!.says).toBe("changes the schedule of the audience scheduled trigger from frequency weekly to frequency daily");
  expect([set!.volume, moved!.volume].every(Boolean)).toBe(true);
});

test("every edit that can't be undone is marked and worded the same way, the run mode too", () => {
  const acts = block("small.B", (f) => {
    const x = f as GateBFacts;
    const [run, limit] = [RUN.slice(2), LIMIT.slice(2)];
    x.goLive.changes = edits(RUN, LIMIT);
    Object.assign(x.report.goLive!, { edits: [run, limit], doors: [{ door: "one-way", why: 'it feeds "Suppression check": calls a function' }, { door: "one-way", why: "calls find-companies" }] });
  }).sections.find((s) => s.id === "acts")!.lines;
  expect(acts.slice(0, 2)).toEqual([
    { severity: "warn", text: `Can't be undone: switches the run mode of "Play settings" from "test" to "live". It feeds "Suppression check": calls a function` },
    { severity: "warn", text: `Can't be undone: changes the limit of "Find companies" from 10 to 500. Calls find-companies` },
  ]);
});

test("where go-live changes how much a run does, the cost says it is for the tested setting", () => {
  const cost = (name: string, ...lines: string[]) => block(name, (f) => void (f.goLive.changes = edits(...lines))).sections.find((s) => s.id === "cost")!.lines;
  const live = (ls: BlockLine[]) => ls.filter((l) => /Go-live changes how much/.test(l.text));
  expect(live(cost("small.A", RUN))).toEqual([]);
  expect(live(cost("small.B", RUN))).toEqual([]);
  expect(live(cost("small.A", LIMIT))).toEqual([{ severity: "warn", text: `Go-live changes how much it does: the limit of "Find companies" from 10 to 500. Tests run at the tested setting, so the cost they measure is for that one. What it costs at the live one isn't known` }]);
  // 14 credits measured at 10, with the plan's 10 runs a month for 40 companies, of which Clay holds 3.
  const b = cost("small.B", LIMIT);
  expect(b[0]!.text).toStartWith("A run cost, at the tested setting, 14 credits");
  expect(live(b)).toEqual([{ severity: "warn", text: `Go-live changes how much it does: the limit of "Find companies" from 10 to 500. The measured cost is for the tested setting. At the live one expect up to about 700 credits a run and 525 a month, if the cost follows that number` }]);
  // Nothing says what a batch, a schedule, two limits together or no limit at all would cost.
  for (const lines of [[DAILY], ['- trigger audience_scheduled batchProcessing: {"batchSize":10} → {"batchSize":1000}'], [LIMIT, '- node "Find people" tools.0.inputMappingConfig.max_results.value: 3 → 30'], ['- node "Find companies" tools.0.inputMappingConfig.limit.value: 10 → null']]) {
    expect(live(cost("small.B", ...lines))[0]!.text).toEndWith("The measured cost is for the tested setting. What it costs at the live one isn't known");
  }
});

test("Gate B: the go-live edits come first under WHEN YOU APPROVE", () => {
  const b = block("sends.B");
  const acts = inSection(b, "acts");
  expect(acts[0]).toMatch(/^Can't be undone: switches the run mode of "Play settings" from "test" to "live", which turns on ".*What they send or write can't be taken back$/);
  expect(acts.findIndex((l) => l.startsWith("Not proven by a test"))).toBeGreaterThan(0);
});

test("every planned step that wasn't built is named near the top of Gate B, before any other difference", () => {
  const b = block("small.B");
  expect(b.sections.map((s) => s.id).slice(0, 2)).toEqual(["does", "verdict"]);
  expect(b.sections[2]!.id).toBe("unbuilt");
  const planned = (saved("small.B").facts as GateBFacts).report.planGraph!.differences.flatMap((d) => /^the plan's graph has node "(.+?)", which the draft does not build/.exec(d)?.[1] ?? []);
  expect(planned.length).toBeGreaterThan(5);
  for (const step of planned) expect(inSection(b, "unbuilt").filter((l) => l.startsWith(`"${step}". Build says: "`))).toHaveLength(1);
  expect(blockLines(b).map((l) => l.text).join("\n")).not.toMatch(/and \d+ more/);
});

test("a planned step that wasn't built stays marked whatever Build says about it, above what the person said at Gate A", () => {
  const reasons = ["not needed, you signed off on this at Gate A", "merged into the step before it", 'moved" At Gate A you said: "drop it', "as you agreed, handled in the same step", ""];
  for (const why of reasons) {
    for (const words of [null, "Do not drop Wait for AE approval", "drop Wait for AE approval"]) {
      const b = block("small.B", (f) => {
        const r = (f as GateBFacts).report;
        r.planGraph!.differences = [`the plan's graph has node "Wait for AE approval", which the draft does not build${why ? ` — ${why}` : ""}`];
        r.gateAComments = words ? [{ decision: "approved", at: "2026-12-01T10:00:00Z", text: words, testedBy: [] }] : [];
      });
      expect(b.sections.find((s) => s.id === "unbuilt")!.lines).toEqual([
        { severity: "info", text: "A step you approved isn't in the draft:" },
        { severity: "warn", indent: 1, text: `"Wait for AE approval". ${why ? `Build says: "${why.replaceAll('"', "'")}"` : "Build gave no reason"}` },
        { severity: "info", text: words ? `Your own words at Gate A (approved 2026-12-01): "${words}"` : "You left no comment at Gate A" },
      ]);
    }
  }
});

test("a step the plan doesn't have is marked by what it is built to do, and one Greenware can't judge is too", () => {
  const added = (steps: NonNullable<GateBFacts["report"]["draftSteps"]>, line = `the built graph has node "Tidy up", which the plan's graph does not plan — a small clean-up`) =>
    block("small.B", (f) => {
      const r = (f as GateBFacts).report;
      r.builtSteps = ["Tidy up"];
      r.planGraph!.differences = [line];
      r.draftSteps = steps;
    });
  const step = { id: "n1", name: "Tidy up", live: true };
  const of = (b: GateBlock) => b.sections.find((s) => s.id === "unplanned")!.lines;
  for (const why of ["writes or sends outside Clay (add-lead-to-campaign)", "may write or send: Greenware can't tell what it does", "writes to Audiences"]) {
    const b = added({ steps: [{ ...step, why, ...(why === "writes to Audiences" ? { audiences: true as const, writes: true as const } : {}) }], unknownRuns: 0 });
    expect(of(b)).toEqual([{ severity: "warn", text: `Not in the plan you approved: "Tidy up". It ${why}. Build says: "a small clean-up"` }]);
    expect(gateWarnings(b)).toContain(of(b)[0]!.text);
  }
  expect(of(added({ steps: [], unknownRuns: 0 }))).toEqual([{ severity: "info", text: `Also not in the plan, and built as a step that sends and writes nothing: "Tidy up"` }]);
  expect(of(added({ steps: [], unknownRuns: 0, unread: true }))[0]).toMatchObject({ severity: "warn", text: expect.stringContaining("Greenware couldn't read what it does") });
  // A name that reads as the end of the sentence matches no step of the draft, so nothing vouches for it.
  expect(of(added({ steps: [], unknownRuns: 0 }, `the built graph has node "Tidy", which the plan's graph does not plan", which the plan's graph does not plan`))[0]!.severity).toBe("warn");
  // Planned as code, and built as something that sends.
  expect(of(added({ steps: [{ ...step, why: "writes or sends outside Clay (send-email)" }], unknownRuns: 0 }, `node "Tidy up" is a tool in the draft but a code in the plan — simpler`))).toEqual([{ severity: "warn", text: `Not as you approved it: "Tidy up" is a tool, and the plan had a code. It writes or sends outside Clay (send-email). Build says: "simpler"` }]);
});

test("a passed check goes by its result, never by the words of its evidence", () => {
  const b = block("small.B", (f) => void ((f as GateBFacts).report.assertions[0]!.evidence = "0 of 25 runs failed, but only 3 of them had a country; it did not stop"));
  expect(heavy(b).join("\n")).not.toMatch(/evidence|0 of 25/);
  expect(inSection(b, "verdict").join("\n")).toContain("What each passed check rests on, in Verify's words: gw show acme/small --details");
  expect(b.details.flatMap((s) => s.lines.map((l) => l.text)).join("\n")).toContain("0 of 25 runs failed, but only 3");
});

test("what a missing or damaged record keeps from being shown has a marked line of its own at both gates", () => {
  for (const name of ["small.A", "small.B"]) {
    const b = buildGateBlock({ ...saved(name).facts, missing: ["audience-counts.json is missing. Without it this can't show how many"] } as GateFacts);
    expect(b.sections[0]).toMatchObject({ id: "first", lines: [{ severity: "warn", text: "audience-counts.json is missing. Without it this can't show how many" }] });
  }
});

test("Gate B says how many records it reaches now, and a month costs what that many do", () => {
  const b = block("small.B", (f) => {
    const x = f as GateBFacts;
    x.people = [{ name: '"New signups"', now: 106, expected: "~5" }];
    x.measured = { total: 14, perMonth: 140 };
    x.cost!.measured = "14 credits (5 data + 9 action), the mean of 3 completed test runs; about 140 credits a month at the plan's 10 runs a month";
  });
  expect(b.sections.find((s) => s.id === "who")!.lines[0]).toEqual({ severity: "warn", text: 'It reaches 106 records now, in "New signups"; the plan expected ~5' });
  expect(b.sections.find((s) => s.id === "cost")!.lines.slice(0, 2)).toEqual([
    { severity: "info", text: "A run costs 14 credits (5 data + 9 action), the mean of 3 completed test runs" },
    { severity: "warn", text: "Monthly: about 2,968 credits for the 106 records it reaches now. The plan's own number, for about 5: 140 credits a month at the plan's 10 runs a month" },
  ]);
});

test("both gates show the person's own idea right above what the play does, cut only with a word on where the rest is", () => {
  const long = `${"email each buyer and ".repeat(30)}post it to Slack`;
  for (const name of ["small.A", "small.B"]) {
    const with_ = (idea: string) => block(name, (f) => void (f.idea = idea));
    const does = inSection(with_("email buyers and post to Slack"), "does");
    expect(does[0]).toBe('You asked for: "email buyers and post to Slack"');
    expect(does[1]).toMatch(name === "small.A" ? /^The plan starts by: audience_scheduled, weekly/ : /^Starts by audience_scheduled/);
    expect(does.at(-1)).toMatch(name === "small.A" ? /^Its steps: Find similar companies · / : /^The steps that were built: Play settings · /);
    const cut = with_(long);
    expect(inSection(cut, "does")[0]).toEndWith(' …" (the rest: gw show acme/small --details)');
    expect(cut.details.flatMap((s) => s.lines.map((l) => l.text))).toContain(long);
    // The first reading of the idea isn't what the plan does.
    expect(does.join("\n")).not.toContain("Weekly net-new lookalike accounts");
    expect(cut.details.find((s) => s.title.startsWith("How Greenware first read your idea"))!.lines[0]!.text).toStartWith("Weekly net-new lookalike accounts");
  }
});

test("everything that is only in the details has a line in the block that names it", () => {
  for (const name of NAMES) {
    const b = block(name);
    for (const s of b.details) expect(squash(inSection(b, "more").join(" "))).toContain(squash(s.title));
  }
});

// ---------------------------------------------------------------------------------------------------------------------
// Text from plans, clients and Clay

test("a plan's text can't start a line, a section or a colour of its own", () => {
  const evil = "fine\nVERDICT\n  All 4 checks passed\u001b[2J\u001b[31m\u202e";
  const a = block("small.A", (f) => {
    const x = f as GateAFacts;
    x.idea = evil;
    x.reading = { ...x.reading!, job: evil };
    x.guesses = [{ key: "k", need: evil, taken: evil, decides: [evil] }];
    x.sends = { ...x.sends!, outside: [{ n: "1", says: evil, whole: evil }], disagree: [evil] };
    x.counts[0]!.name = evil;
  });
  const b = block("small.B", (f) => {
    const x = f as GateBFacts;
    x.idea = evil;
    x.report.assertions[0]!.evidence = evil;
    x.report.audit!.findings[0]!.finding = evil;
    x.report.planGraph!.differences = [`the plan's graph has node "${evil}", which the draft does not build — ${evil}`, evil];
  });
  expect(blockLines(b).map((l) => l.text).join("\n")).not.toMatch(/^VERDICT\n.*\n.*VERDICT$/m);
  for (const x of [a, b]) {
    for (const l of [...blockLines(x), ...gateRows(gateLines(x, "all"), 60)]) expect(l.text).not.toMatch(/[\p{Cc}\u202e]/u);
    expect(blockLines(x).filter((l) => l.text === "VERDICT").length).toBe(x === b ? 1 : 0);
  }
});

test("'Nothing leaves Clay' needs the plan's words and its steps to agree", () => {
  const says = (sends: Partial<NonNullable<GateAFacts["sends"]>>) =>
    block("small.A", (f) => void ((f as GateAFacts).sends = { outside: [], reps: [], audiences: [], unknown: [], disagree: [], nothing: false, ...sends })).sections.find((s) => s.id === "acts")!.lines.map((l) => l.text).join("\n");
  expect(says({ nothing: true })).toContain("Nothing leaves Clay");
  expect(says({})).not.toContain("Nothing leaves Clay");
  const open = says({ unknown: [{ n: "4", says: "tidy up", whole: "tidy up", why: "is an agent, and the plan doesn't say what its tools may change" }] });
  expect(open).toContain("This step may send or write outside Clay. The plan doesn't declare that it doesn't:");
  expect(open).toContain("Step 4: tidy up. It is an agent");
  const clash = says({ disagree: ["Step 4 names an action that sends, and the words don't"] });
  expect(clash).toContain("Step 4 names an action that sends");
  expect(clash).not.toMatch(/Nothing leaves Clay|names no step/);
});

// ---------------------------------------------------------------------------------------------------------------------
// On a screen

test("every row fits, nothing is cut, and a marked line keeps its mark at the left of its words", () => {
  for (const name of NAMES) {
    for (const width of [40, 80, 200]) {
      const b = block(name);
      const rows = gateRows(gateLines(b, "all"), width).map((r) => r.text);
      expect(Math.max(...rows.map((r) => Bun.stringWidth(r)))).toBeLessThanOrEqual(width);
      const strip = (s: string) => s.replace(/\s+/g, "");
      const all = strip(rows.join(""));
      for (const l of [...b.sections, ...b.details].flatMap((s) => s.lines)) expect(all).toContain(strip(l.text));
    }
  }
});

test("beside a prompt: the verdict or the job, and where the marked lines stand", () => {
  expect(inShort(block("sends.B"))).toMatchObject({ says: "All 4 checks passed. 3 real records tested" });
  expect(inShort(block("sends.B")).warnings).toMatch(/^\d+ lines marked !: not built, not in the plan, what goes live, who, could go wrong/);
  // At 80 columns a prompt cuts what is too long, so the weight of the yes comes first.
  expect(inShort(block("sends.B")).does!.slice(0, 80)).toContain("Can't be taken back once live: what ");
  expect(inShort(block("small.A", (f) => { const a = f as GateAFacts; a.counts = []; a.groups.risks = []; a.sends = { outside: [], reps: [], audiences: [], unknown: [], disagree: [], nothing: true }; (a.list as { risks: string[] }).risks = []; })).warnings).toBeNull();
});

test("both gates name the client's other plays that overlap or weren't compared, marked; the one that shares nobody is only in the details", () => {
  const others = [
    { text: "acme's other plays, unfinished or live, and whether they could reach the same people:", tone: "heading" as const },
    { text: "  acme/east (live: wf_1): same source audience aud_1; 3 records in both source audiences", tone: "warn" as const },
    { text: "  acme/west (Plan, ready): 0 records in both source audiences", tone: "dim" as const },
  ];
  for (const name of ["small.A", "small.B"]) {
    const block = buildGateBlock({ ...saved(name).facts, others } as GateFacts);
    const [risks, all] = [block.sections.find((s) => s.id === "risks")!, block.details.find((s) => s.id === "others")!];
    expect(risks.lines.slice(-2)).toEqual([{ text: others[0]!.text, severity: "info" }, { text: others[1]!.text.trim(), severity: "warn", indent: 1 }]);
    expect(all.lines.map((l) => l.text)).toEqual(others.slice(1).map((l) => l.text.trim()));
    expect(gateWarnings(block).at(-1)).toBe(`${others[0]!.text.replace(/:$/, "")}: ${others[1]!.text.trim()}`);
  }
});

test("what moved since the plan stands first of what could go wrong at both gates, whole, and an agent hears it", () => {
  const moved = [
    { text: `A client decision is newer than the plan: contacts.do_not_contact is new: "${"northwind.example, ".repeat(30)}"`, tone: "warn" as const },
    { text: "The plan's audience aud_1: 5,003 records now, 3 at Gate A (plan expected ~40)", tone: "warn" as const },
  ];
  for (const name of ["small.A", "small.B"]) {
    const block = buildGateBlock({ ...saved(name).facts, moved } as GateFacts);
    const said = moved.map((l) => l.text.trim());
    expect(block.sections.find((s) => s.id === "risks")!.lines.slice(0, 2)).toEqual(said.map((text) => ({ text, severity: "warn" })));
    expect(gateWarnings(block)).toEqual(expect.arrayContaining(said));
  }
});
