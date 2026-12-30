import { afterEach, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BRIEF_HEADINGS, BRIEF_MAX_WORDS, BRIEF_ROLES, briefPath, validateBriefs } from "../src/core/briefs.ts";
import { asList, asNumber, asText, foldName, saysNothing } from "../src/core/lenient.ts";
import { deltaReasons, draftTriggerId, type GraphDifference, type PathScope, pathTriggers, type RecordedDelta, resolvePathNode, uncoveredDifferences } from "../src/core/plan-graph.ts";
import { FactoryConfig } from "../src/core/schemas.ts";
import { validateStage } from "../src/core/validate.ts";
import { recordRealRows } from "../src/core/verify-evidence.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";

/** ORCHID-733: a check accepts an answer that has only one meaning, and still refuses one that is wrong or has two. */

const config = FactoryConfig.parse({ schema: "greenware.factory/v1" });
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const temp = () => {
  const d = mkdtempSync(join(tmpdir(), "gw-one-meaning-"));
  dirs.push(d);
  return d;
};

describe("reading a value that has one meaning", () => {
  test("a number as text, digits as a number, one item as a list; anything with two readings is left alone", () => {
    expect(asText(40)).toBe("40");
    expect(asText(true)).toBe(true);
    expect(asNumber("3")).toBe(3);
    for (const x of ["1,234", "~40", "3 rows", "", "-1", "1e3"]) expect(asNumber(x)).toBe(x);
    expect(asList("one")).toEqual(["one"]);
    expect(asList({ kind: "node-added" })).toEqual([{ kind: "node-added" }]);
    for (const x of [null, "", "none", "None.", "n/a"]) expect(asList(x)).toBe(x);
    expect(saysNothing("<why>")).toBe(true);
    expect(saysNothing("merged with the fit check")).toBe(false);
    expect(foldName("`Fit ≥ 70`")).toBe(foldName("fit >=  70"));
    expect(foldName("Fit > 70")).not.toBe(foldName("Fit >= 70"));
  });
});

describe("planDeltas name a difference the engine already computed (fix 1)", () => {
  const edge = (kind: "edge-added" | "edge-removed", from: string, to: string): GraphDifference => ({ kind, key: `${from.toLowerCase()}>${to.toLowerCase()}`, from, to }) as GraphDifference;
  const added = edge("edge-added", "Fit score", "Run output: held");
  const left = (d: GraphDifference[], deltas: RecordedDelta[]) => uncoveredDifferences(d, deltas).length;

  test("a connection as from/to, or as `A -> B` in node, is the same connection", () => {
    for (const x of [
      { from: "Fit score", to: "Run output: held" },
      { node: "Fit score -> Run output: held" },
      { node: "fit score → run output: held" },
      { node: "`Fit score`->`Run output: held`" },
    ]) expect({ x, left: left([added], [{ kind: "edge-added", ...x, reason: "each route ends in a run output" }]) }).toEqual({ x, left: 0 });
  });

  test("the reverse, one wrong end, the other kind, no reason or two possible connections still fail", () => {
    const why = "each route ends in a run output";
    for (const delta of [
      { kind: "edge-added", node: "Run output: held -> Fit score", reason: why },
      { kind: "edge-added", node: "Fit score -> Run output", reason: why },
      { kind: "edge-added", node: "Fit score", reason: why },
      { kind: "edge-removed", node: "Fit score -> Run output: held", reason: why },
      { kind: "edge-added", from: "Suppression", node: "Fit score -> Run output: held", reason: why },
      { kind: "edge-added", node: "Fit score -> Run output: held" },
      { kind: "edge-added", node: "Fit score -> Run output: held", reason: " " },
      { kind: "edge-added", node: "Fit score -> Run output: held", reason: "<why>" },
    ] as RecordedDelta[]) expect({ delta, left: left([added], [delta]) }).toEqual({ delta, left: 1 });
    // "A -> B -> C" reads as A to "B -> C", or as "A -> B" to C.
    const two = [edge("edge-added", "A", "B -> C"), edge("edge-added", "A -> B", "C")];
    expect(left(two, [{ kind: "edge-added", node: "A -> B -> C", reason: why }])).toBe(2);
  });

  test("a retyped node needs no type: the built graph has it", () => {
    const retyped = { kind: "node-retyped", key: "score", node: "Score", plannedType: "code", builtType: "tool" } as unknown as GraphDifference;
    expect(left([retyped], [{ kind: "node-retyped", node: "Score", reason: "the function does it" }])).toBe(0);
    expect(deltaReasons([retyped], [{ kind: "node-retyped", node: "Score", reason: "the function does it" }]).size).toBe(1);
    expect(left([retyped], [{ kind: "node-retyped", node: "Score" }])).toBe(1);
    expect(left([retyped], [{ kind: "node-retyped", node: "Other", reason: "x" }])).toBe(1);
  });
});

describe("what a pathNode names (fixes 2 and 3)", () => {
  const scope = (over: Partial<PathScope> = {}): PathScope => ({
    nodes: [
      { name: "audience_scheduled", type: "trigger" },
      { name: "Suppression check", type: "tool" },
      { name: "Hard ICP filters", type: "conditional" },
      { name: "Fit ≥ 70", type: "conditional" },
      { name: "Code: fit score", type: "code" },
    ],
    triggers: [{ name: "won-companies", type: "audience_scheduled" }],
    triggerRows: ["audience_scheduled"],
    ...over,
  });

  test("a trigger by its plan name, its type or its Graph row", () => {
    for (const name of ["Won companies trigger", "won companies", "audience_scheduled", "Trigger: Won companies", "audience scheduled trigger"]) {
      expect({ name, target: resolvePathNode(name, scope()) }).toEqual({ name, target: { kind: "trigger", trigger: { name: "won-companies", type: "audience_scheduled" } } });
    }
    expect(resolvePathNode("Daily sweep", scope({ triggerRows: ["Daily sweep"] })).kind).toBe("trigger");
  });

  test("a trigger the plan doesn't have, or a name two triggers share, is not resolved", () => {
    expect(resolvePathNode("Lost companies trigger", scope()).kind).toBe("none");
    const two = scope({ triggers: [{ name: "won-companies", type: "audience_scheduled" }, { name: "lost_companies", type: "audience_scheduled" }], triggerRows: ["Won", "Lost"] });
    expect(resolvePathNode("audience_scheduled", two).kind).toBe("ambiguous");
    expect(resolvePathNode("the trigger", two).kind).toBe("ambiguous");
    expect(resolvePathNode("Won companies trigger", two)).toEqual({ kind: "trigger", trigger: { name: "won-companies", type: "audience_scheduled" } });
    // The recorded trigger wins; two of one type with no record is unknown.
    const draft = [{ id: "trg_1", type: "audience_scheduled" }, { id: "trg_2", type: "audience_scheduled" }];
    expect(draftTriggerId(two.triggers[0]!, draft, new Map())).toBeNull();
    expect(draftTriggerId(two.triggers[0]!, draft, new Map([["won-companies", "trg_2"]]))).toBe("trg_2");
    expect(draftTriggerId(two.triggers[0]!, draft, new Map([["won-companies", "trg_gone"]]))).toBeNull();
  });

  test("a node written another way, or several joined, resolves; a resemblance never does", () => {
    const names = (raw: string, s = scope()) => {
      const target = resolvePathNode(raw, s);
      return target.kind === "nodes" ? target.names : target.kind;
    };
    expect(names("fit score")).toEqual(["Code: fit score"]);
    expect(names("Fit >= 70")).toEqual(["Fit ≥ 70"]);
    expect(names("Hard ICP filters + fit >= 70")).toEqual(["Hard ICP filters", "Fit ≥ 70"]);
    expect(names("Fit > 70")).toBe("none");
    expect(names("Suppression")).toBe("none");
    expect(names("Hard ICP filters + send email")).toBe("none");
    expect(names("Tool: fit score")).toBe("none");
    const twins = scope({ nodes: [{ name: "Code: score", type: "code" }, { name: "Function: score", type: "function" }] });
    expect(names("score", twins)).toBe("ambiguous");
    expect(names("Code: score", twins)).toEqual(["Code: score"]);
    // A node that shares the trigger's name exactly is the node; one that only resembles it is ambiguous.
    const shared = scope({ nodes: [{ name: "Code: Won companies", type: "code" }] });
    expect(names("Won companies", shared)).toBe("ambiguous");
  });
});

/** The sample play's Plan stage with its contract beside it. */
function planDir(paths: Record<string, string> = {}): string {
  const dir = temp();
  cpSync(join(SCRIPTED_DIR, "lookalikes", "plan"), dir, { recursive: true });
  const contract = JSON.parse(readFileSync(join(SCRIPTED_DIR, "lookalikes", "spec", "contract.json"), "utf8")) as { assertions: { id: string; pathNode: string }[] };
  for (const a of contract.assertions) a.pathNode = paths[a.id] ?? "Suppression check";
  writeFileSync(join(dir, "contract.json"), JSON.stringify(contract));
  return dir;
}
const aboutPaths = (errors: string[]) => errors.filter((e) => /pathNode|node table/.test(e));

describe("a pathNode the plan doesn't have is caught at Plan (fix 3)", () => {
  test("names with a clear match pass, the trigger's among them", () => {
    const dir = planDir({ A2: "hard ICP filters + fit ≥ 70" });
    const trigger = (JSON.parse(readFileSync(join(dir, "prereqs.json"), "utf8")) as { triggers: { name: string }[] }).triggers[0]!.name;
    expect(aboutPaths(validateStage("plan", dir, config))).toEqual([]);
    expect(aboutPaths(validateStage("plan", planDir({ A1: `${trigger} trigger` }), config))).toEqual([]);
  });

  test("a step and its trigger sharing a name says to rename one, not to pick one (GitHub #460)", () => {
    const dir = planDir();
    const plan = readFileSync(join(dir, "plan.md"), "utf8");
    writeFileSync(join(dir, "plan.md"), plan.replace('1. Trigger: audience_scheduled, weekly, segment "Closed-won last 45d".', "1. Trigger (audience_scheduled): Suppression check."));
    const errors = validateStage("plan", dir, config).filter((e) => e.includes("calls both a step and its trigger"));
    expect(errors.length).toBeGreaterThan(0);
    expect(errors[0]).toContain('the plan calls both a step and its trigger "Suppression check"');
    expect(errors[0]).toContain("Rename one of them everywhere it appears: the numbered trigger step, workflow.mmd, prereqs.json and the Graph table");
  });

  test("a name with no match fails with the names it may use, and so does a Graph section without its table", () => {
    const errors = aboutPaths(validateStage("plan", planDir({ A4: "Run output: approved" }), config));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain('A4 names pathNode "Run output: approved"');
    expect(errors[0]).toContain('"Suppression check"');
    const dir = planDir();
    const plan = readFileSync(join(dir, "plan.md"), "utf8");
    writeFileSync(join(dir, "plan.md"), plan.replace(/(## Graph\n)[\s\S]*?(?=\n## )/, "$1\nSee workflow.mmd.\n"));
    const missing = aboutPaths(validateStage("plan", dir, config));
    expect(missing).toHaveLength(1);
    expect(missing[0]).toContain("| Node | Type | Goes to |");
  });
});

describe("the name the plan itself gives its trigger (fixes 2 and 3)", () => {
  const won = { name: "closed-won", type: "audience_scheduled" };
  const lost = { name: "closed-lost", type: "audience_scheduled" };
  const move = { name: "champion-move", type: "audience_signal" };
  /** What a pathNode names in a plan with these trigger steps, picture and extra Graph rows. */
  const named = (pathNode: string, o: { steps?: string[]; picture?: string; triggers?: { name: string; type: string }[]; rows?: string[] }) => {
    const dir = temp();
    const triggers = o.triggers ?? [won];
    const steps = [...(o.steps ?? []), "Code: `Score`; outputs: `$.fit`."].map((s, i) => `${i + 1}. ${s}`).join("\n");
    const rows = [...triggers.map((t) => `| ${t.type} | trigger | Score |`), "| Score | code | — |", ...(o.rows ?? [])].join("\n");
    const nodes = `| Node | Type | Goes to |\n|---|---|---|\n${rows}\n`;
    writeFileSync(join(dir, "plan.md"), `# Plan\n\n## Primitives\n${steps}\n\n## Graph\n${nodes}`);
    writeFileSync(join(dir, "workflow.mmd"), `flowchart LR\n  ${o.picture ?? 'T(["Start"])'} --> S["Score"]\n`);
    const target = resolvePathNode(pathNode, { nodes: [{ name: "Score", type: "code" }, ...(o.rows ?? []).map((r) => ({ name: r.split("|")[1]!.trim(), type: "code" }))], ...pathTriggers(dir, triggers) });
    return target.kind === "trigger" ? target.trigger.name : target.kind;
  };

  test("its numbered step, or the start node of the picture, as real plans write them", () => {
    expect(named("Job change event", { triggers: [move], steps: ["Trigger (audience_signal, `CONTACT`): the contract's `Job change event`. Bound to the new JobChange signal; one run per move."] })).toBe("champion-move");
    expect(named("Job change event", { triggers: [move], picture: 'T(["Job change event (audience_signal)"])' })).toBe("champion-move");
    expect(named("Weekly closed-won seeds", { steps: ["Trigger (audience_scheduled): Weekly closed-won seeds. Mondays 08:00 America/New_York."] })).toBe("closed-won");
    expect(named("Weekly closed-won seeds", { picture: 'T(["Weekly closed-won seeds: Monday, one seed"])' })).toBe("closed-won");
    // Two triggers: the step's type, or the name it holds, says which.
    expect(named("Job change event", { triggers: [won, move], steps: ["Trigger (audience_scheduled): Weekly seeds.", "Trigger (audience_signal): Job change event."] })).toBe("champion-move");
    expect(named("Lost seeds", { triggers: [won, lost], steps: ["Trigger (audience_scheduled): Won seeds, closed-won.", "Trigger (audience_scheduled): Lost seeds, closed-lost."] })).toBe("closed-lost");
  });

  test("a name for both the trigger and a node, or for two triggers, still fails", () => {
    const step = "Trigger (audience_scheduled): Weekly seeds.";
    expect(named("Weekly seeds", { steps: [step], rows: ["| Weekly seeds | code | — |"] })).toBe("ambiguous");
    expect(named("Weekly seeds", { steps: [step], rows: ["| Code: Weekly seeds | code | — |"] })).toBe("ambiguous");
    expect(named("Weekly seeds", { steps: [step], triggers: [won, lost] })).toBe("ambiguous");
    expect(named("Weekly seeds", { steps: [step, "Trigger (audience_signal): Weekly seeds."], triggers: [won, move] })).toBe("ambiguous");
  });

  test("other words in the step, another trigger's type, or a picture that starts at a node name no trigger", () => {
    const step = "Trigger (audience_scheduled): Weekly closed-won seeds. Reads `Closed Won Date`; goes to `Score`.";
    for (const name of ["Closed Won Date", "seeds", "closed-won seeds", "Weekly"]) expect({ name, is: named(name, { steps: [step] }) }).toEqual({ name, is: "none" });
    expect(named("Weekly seeds", { steps: ["Trigger (audience_signal): Weekly seeds."] })).toBe("none");
    expect(named("Weekly seeds", { steps: ["Code: Weekly seeds."] })).toBe("none");
    // The step's words point at a node here; they don't name the trigger.
    expect(named("Score", { steps: ["Trigger (audience_scheduled): starts `Score`."], picture: 'T["Score"]' })).toBe("nodes");
  });

  test("a note in brackets on one side is the same node; two different notes are not", () => {
    const find = (raw: string, ...names: string[]) => resolvePathNode(raw, { nodes: names.map((name) => ({ name, type: "tool" })), triggers: [] });
    expect(find("Find buyers by persona", "Find buyers by persona (max 3)")).toEqual({ kind: "nodes", names: ["Find buyers by persona (max 3)"] });
    expect(find("Suppression check (t_suppress)", "Suppression check")).toEqual({ kind: "nodes", names: ["Suppression check"] });
    expect(find("Score (people)", "Score (companies)").kind).toBe("none");
    expect(find("Score", "Score (companies)", "Score (people)").kind).toBe("ambiguous");
  });
});

describe("an empty Fix list when nothing failed (fix 5)", () => {
  const verifyDir = (fixList: string, statuses: string[]) => {
    const dir = temp();
    writeFileSync(join(dir, "verification.md"), `# Verification\n\n## Verdicts\nx\n\n## Real records tested\n3\n\n## Fix list\n${fixList}\n`);
    writeFileSync(join(dir, "verification.json"), JSON.stringify({ snapshotId: "wfs_1", realRecordsTested: 3, runs: [], verdicts: statuses.map((status, i) => ({ id: `A${i + 1}`, status, evidence: "x" })) }));
    return validateStage("verify", dir, config).filter((e) => e.includes("Fix list"));
  };

  test("blank, none and None. all say there is nothing to fix", () => {
    for (const text of ["", "none", "None."]) expect({ text, errors: verifyDir(text, ["passed", "unverified"]) }).toEqual({ text, errors: [] });
  });

  test("blank beside a failed verdict, an unknown status or no verdicts still fails", () => {
    for (const statuses of [["passed", "failed"], ["passed", "pass?"], []]) expect({ statuses, n: verifyDir("", statuses).length }).toEqual({ statuses, n: 1 });
  });
});

describe("the engine's count of real records is the one people see (fix 8)", () => {
  const report = (realRecordsTested: unknown) => {
    const dir = temp();
    writeFileSync(join(dir, "verification.json"), JSON.stringify({ snapshotId: "wfs_1", ...(realRecordsTested === undefined ? {} : { realRecordsTested }), verdicts: [] }));
    writeFileSync(join(dir, "verification.md"), "# Verification\n\n## Real records tested\n12 records.\n\n## Fix list\nnone\n");
    return dir;
  };
  const read = (dir: string) => ({ json: JSON.parse(readFileSync(join(dir, "verification.json"), "utf8")).realRecordsTested as unknown, md: readFileSync(join(dir, "verification.md"), "utf8") });

  test("a wrong, missing or worded number is replaced, and the report says so", () => {
    for (const [said, note] of [[12, "verification.json said 12"], [undefined, "verification.json gave no number"], ["about a dozen", "verification.json gave no number"]] as const) {
      const dir = report(said);
      recordRealRows(dir, 3);
      expect(read(dir).json).toBe(3);
      expect(read(dir).md).toContain(`## Real records tested\nGreenware counted 3 distinct real records in the cited runs (${note}).`);
    }
  });

  test("a right number changes nothing, and a second count leaves one line", () => {
    const right = report(3);
    const before = read(right).md;
    recordRealRows(right, 3);
    expect(read(right).md).toBe(before);
    const dir = report(12);
    recordRealRows(dir, 3);
    recordRealRows(dir, 4);
    expect(read(dir).md.match(/Greenware counted/g)).toHaveLength(1);
    expect(read(dir).md).toContain("Greenware counted 4");
  });
});

describe("a brief's length is its prose (fix 9)", () => {
  const role = "decision-maker";
  const cap = BRIEF_MAX_WORDS[role]!;
  const errorsFor = (words: number, flow: string) => {
    const dir = temp();
    mkdirSync(join(dir, "deliverables", "briefs"), { recursive: true });
    for (const r of BRIEF_ROLES) {
      const heads = BRIEF_HEADINGS[r];
      const each = r === role ? words - (heads.length - 1) : 1;
      writeFileSync(briefPath(dir, r), `# A brief\n\n\`\`\`text\n${flow}\n\`\`\`\n\n${heads.map((h, i) => `${h}\n${"word ".repeat(i ? 1 : each).trim()}`).join("\n\n")}\n`);
    }
    return validateBriefs(dir).filter((e) => /is \d+ words/.test(e));
  };
  const picture = Array.from({ length: 60 }, () => "a b c ──▶ d e f").join("\n");

  test("exactly the limit passes whatever the flow picture and headings hold", () => {
    expect(errorsFor(cap, picture)).toEqual([]);
  });

  test("one word of prose over the limit still fails, with the count", () => {
    expect(errorsFor(cap + 1, "a\n▼\nb")).toEqual([expect.stringContaining(`is ${cap + 1} words, headings and flow picture not counted`)]);
  });
});

describe("a wrong audience filter says which part is wrong (fix 11)", () => {
  const good = { entityType: "companies", name: "[GREENWARE] Test cut", description: "Test", query: 'count from companies where country = "US"', filter: { type: "GroupOp", combinationMode: "And", items: [] } };
  const errorFor = (audience: Record<string, unknown>) => {
    const dir = planDir();
    writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ audiences: [audience] }));
    return validateStage("plan", dir, config).filter((e) => e.includes("audiences.0"));
  };

  test("the wrong part, what it holds, and a filter that works", () => {
    for (const [change, part] of [
      [{ filter: { type: "GroupOp", combinationMode: "Xor", items: [] } }, "filter.combinationMode is wrong"],
      [{ filter: undefined }, "filter is wrong"],
      [{ query: undefined }, "query is wrong"],
      [{ filter: "country = US" }, "can't stand beside a query"],
    ] as const) {
      const errors = errorFor({ ...good, ...change });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(part);
      expect(errors[0]).not.toContain("Invalid input");
      expect(errors[0]).toContain('"[GREENWARE] Test cut"');
    }
  });

  test("the example it shows passes the same check, for companies and for people", () => {
    for (const entityType of ["companies", "people"]) {
      const error = errorFor({ ...good, entityType, filter: undefined })[0]!;
      const example = JSON.parse(/e\.g\. (\{.*\}); only a staging/.exec(error)![1]!) as Record<string, unknown>;
      expect(errorFor({ ...good, entityType, ...example })).toEqual([]);
    }
  });
});
