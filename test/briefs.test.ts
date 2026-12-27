import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { BRIEF_HEADINGS, BRIEF_ROLES, briefInputs, briefPath, flowBlock, parseMermaid, readStamp, renderBrief, renderFlow, staleBriefs, validateBriefs } from "../src/core/briefs.ts";
import { decide } from "../src/core/decisions.ts";
import { advance } from "../src/core/engine.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, type PlayRef } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { setStandard } from "../src/core/standards.ts";
import { validateStage } from "../src/core/validate.ts";
import { readSuppressionCsv, saveSuppressionList } from "../src/core/suppression.ts";
import { refreshWorkspace } from "../src/core/workspace.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideShown, type TempFactory, tempFactory } from "./helpers.ts";

/** ORCHID-279: every published workflow play gets three role briefs, each opening with a flow, stamped with its inputs. */

setDefaultTimeout(60_000);

let t: TempFactory;
afterEach(() => t?.cleanup());

async function toGateA(): Promise<PlayRef> {
  t = tempFactory();
  const runner = new ScriptedRunner("lookalikes");
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-01" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  return ref;
}

async function published(): Promise<PlayRef> {
  const ref = await toGateA();
  const runner = new ScriptedRunner("lookalikes");
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Twin fixture without holdouts" });
  await advance(t.f, ref, { runner });
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  const play = await advance(t.f, ref, { runner });
  expect(play).toMatchObject({ stage: "document", status: "done" });
  return ref;
}

const PLAN_FIELDS = (dir: string) => (JSON.parse(readFileSync(join(dir, "prereqs.json"), "utf8")) as { fields: Array<{ name: string }> }).fields.map((f) => f.name);

test("a published twin play has all three briefs, each opening with a flow and stamped with its current inputs", async () => {
  const ref = await published();
  const dir = playDir(t.f, ref);
  const play = loadPlay(t.f, ref);
  const inputs = briefInputs(t.f, play)!;
  const { publishedSnapshotId } = JSON.parse(readFileSync(join(dir, "published.json"), "utf8")) as { publishedSnapshotId: string };
  expect(inputs.publishedSnapshotId).toBe(publishedSnapshotId);
  for (const role of BRIEF_ROLES) {
    const text = readFileSync(briefPath(dir, role), "utf8");
    expect(text.startsWith("# "), role).toBe(true);
    expect(readStamp(text), role).toEqual(inputs);
    const flow = flowBlock(text);
    expect(flow, role).not.toBeNull();
    expect(flow!).toMatch(/[▶▼]/);
    for (const h of BRIEF_HEADINGS[role]) expect(text, `${role} ${h}`).toContain(`\n${h}\n`);
  }
  // The CRM admin brief names every field the plan writes, exactly (the play's own status field included).
  const admin = readFileSync(briefPath(dir, "crm-admin"), "utf8");
  expect(PLAN_FIELDS(dir)).toContain("[GREENWARE] lookalikes-01: Status");
  for (const name of PLAN_FIELDS(dir)) expect(admin).toContain(name);
  expect(admin).not.toContain("<workflow>");
  expect(staleBriefs(t.f, play)).toEqual([]);
});

test("a twin play on a workspace without Audiences gets its briefs too", async () => {
  t = tempFactory();
  process.env.GW_SCENARIO = "no-audiences";
  try {
    await refreshWorkspace(t.f, "acme");
    writeFileSync(join(t.f.root, "customers.csv"), "domain\nacme.com\n");
    saveSuppressionList(t.f, "acme", readSuppressionCsv("customers", join(t.f.root, "customers.csv")));
  } finally {
    delete process.env.GW_SCENARIO;
  }
  const runner = new ScriptedRunner("no-audiences");
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-csv" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Twin fixture without holdouts" });
  await advance(t.f, ref, { runner });
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "document", status: "done" });
  for (const role of BRIEF_ROLES) expect(readStamp(readFileSync(briefPath(playDir(t.f, ref), role), "utf8")), role).not.toBeNull();
});

test("Document fails validation on a brief without its sections, its flow or the plan's fields", async () => {
  const ref = await published();
  const dir = playDir(t.f, ref);
  expect(validateStage("document", dir, t.f.config)).toEqual([]);
  const file = (role: (typeof BRIEF_ROLES)[number]) => briefPath(dir, role);
  const good = Object.fromEntries(BRIEF_ROLES.map((r) => [r, readFileSync(file(r), "utf8")])) as Record<(typeof BRIEF_ROLES)[number], string>;
  const errorsWith = (role: (typeof BRIEF_ROLES)[number], text: string | null) => {
    if (text === null) rmSync(file(role));
    else writeFileSync(file(role), text);
    const errors = validateStage("document", dir, t.f.config).join("\n");
    writeFileSync(file(role), good[role]);
    return errors;
  };

  expect(errorsWith("reps", null)).toContain("deliverables/briefs/reps.md is missing");
  expect(errorsWith("decision-maker", good["decision-maker"].replace("## Cost\n", "## Price\n"))).toContain('decision-maker.md is missing the heading "## Cost"');
  expect(errorsWith("reps", good.reps.replace(/## Example\n[^\n]+\n/, "## Example\n\n"))).toContain('reps.md: "## Example" is empty');
  // The flow has to come first: a picture after the first section doesn't open the brief.
  const flow = /```text\n[\s\S]*?```\n/.exec(good["decision-maker"])![0];
  expect(errorsWith("decision-maker", good["decision-maker"].replace(flow, "").replace("## Who benefits\n", `## Who benefits\n${flow}`))).toContain("must open with its flow");
  expect(errorsWith("decision-maker", good["decision-maker"].replace(flow, "```text\nTrigger, then a list\n```\n"))).toContain("the flow block must draw the flow");
  expect(errorsWith("reps", good.reps.replace("You review each one", `You review each one${"-".repeat(80)}`))).toContain("reps.md: flow line 7 is 117 characters");
  // Every field the plan writes, named exactly.
  expect(errorsWith("crm-admin", good["crm-admin"].replaceAll("[GREENWARE] Play Receipt", "the receipt field"))).toContain('"[GREENWARE] Play Receipt" (companies, text) is missing');
  // One page for the decision maker.
  expect(errorsWith("decision-maker", `${good["decision-maker"]}\n${"word ".repeat(600)}`)).toMatch(/decision-maker\.md is \d+ words/);
  expect(validateStage("document", dir, t.f.config)).toEqual([]);
});

test("a changed plan, standard, decision or published version makes the briefs stale; a refresh rewrites and restamps them", async () => {
  const ref = await published();
  const dir = playDir(t.f, ref);
  const play = () => loadPlay(t.f, ref);

  decide(t.f, "acme", { key: "budget.credits", value: "2000 a month" });
  expect(staleBriefs(t.f, play()).map((s) => [s.role, s.changed])).toEqual(BRIEF_ROLES.map((r) => [r, ["decisionsVersion"]]));

  setStandard(t.f, "acme", { key: "customer.definition", rule: "Any account with a closed-won opportunity" });
  writeFileSync(join(dir, "plan.md"), `${readFileSync(join(dir, "plan.md"), "utf8")}\n- one more risk\n`);
  const pub = join(dir, "published.json");
  writeFileSync(pub, JSON.stringify({ ...JSON.parse(readFileSync(pub, "utf8")), publishedSnapshotId: "snap_new" }));
  expect(staleBriefs(t.f, play()).find((s) => s.role === "crm-admin")?.changed.sort()).toEqual(["decisionsVersion", "planHash", "publishedSnapshotId", "standardsVersion"]);

  // A brief without a stamp counts every input as changed.
  writeFileSync(briefPath(dir, "reps"), readFileSync(briefPath(dir, "reps"), "utf8").replace(/^<!-- greenware:brief-inputs .*\n/m, ""));
  expect(staleBriefs(t.f, play()).find((s) => s.role === "reps")?.changed).toHaveLength(4);

  const { refreshBriefs } = await import("../src/core/briefs.ts");
  refreshBriefs(t.f, play());
  expect(staleBriefs(t.f, play())).toEqual([]);
  // The deterministic rewrite passes the same checks Document's own briefs do, budget included.
  expect(validateBriefs(dir)).toEqual([]);
  expect(readFileSync(briefPath(dir, "decision-maker"), "utf8")).toContain("2000 a month");
  for (const name of PLAN_FIELDS(dir)) expect(readFileSync(briefPath(dir, "crm-admin"), "utf8")).toContain(name);
});

test("a brief isn't written to git with the text of a file that is kept out of it", async () => {
  const ref = await published();
  const dir = playDir(t.f, ref);
  const { refreshBriefs } = await import("../src/core/briefs.ts");
  const before = readFileSync(briefPath(dir, "reps"), "utf8");
  writeFileSync(join(dir, ".gitignore"), "/plan.md\n");
  expect(() => refreshBriefs(t.f, loadPlay(t.f, ref))).toThrow("The briefs repeat what plan.md of acme/lookalikes-01 says");
  expect(readFileSync(briefPath(dir, "reps"), "utf8")).toBe(before);
  // The line the message gives keeps them here, and then they are written.
  writeFileSync(join(dir, ".gitignore"), "/plan.md\ndeliverables/briefs/\n");
  refreshBriefs(t.f, loadPlay(t.f, ref));
});

test("before publish a brief is drawn from the plan, with no stamp to compare and nothing written", async () => {
  const ref = await toGateA();
  const play = loadPlay(t.f, ref);
  expect(briefInputs(t.f, play)?.publishedSnapshotId).toBeNull();
  expect(staleBriefs(t.f, play)).toEqual([]);
  const text = renderBrief(t.f, play, "decision-maker");
  expect(flowBlock(text)).toContain("suppression_check");
  // 4 or 5 boxes for the decision maker, however long the graph.
  expect(flowBlock(text)!.split("\n").filter((l) => /^ \S/.test(l)).length).toBeLessThanOrEqual(5);
  // The admin sees objects and fields; the rep sees where they come in.
  expect(renderFlow(t.f, play, "crm-admin")).toContain("companies.[GREENWARE] lookalikes-01: Status (text)");
  expect(renderFlow(t.f, play, "reps")).toContain("You review it: approve or deny");
});

test("parseMermaid reads the node shapes and edge labels Greenware's graphs use", () => {
  const g = parseMermaid(`flowchart TD\n  t(["audience_scheduled"])\n  a("Find similar") --> b{"Fit?"}\n  b -->|fit| c[["Run output: x"]]\n  b -- default --> d[Rejected]\n  %% a comment\n  t --> a`);
  expect([...g.nodes]).toEqual([["t", "audience_scheduled"], ["a", "Find similar"], ["b", "Fit?"], ["c", "Run output: x"], ["d", "Rejected"]]);
  expect(g.edges).toEqual([
    { from: "a", to: "b", label: "" },
    { from: "b", to: "c", label: "fit" },
    { from: "b", to: "d", label: "default" },
    { from: "t", to: "a", label: "" },
  ]);
});

test("the Document prompt names every heading the brief check requires", () => {
  const prompt = readFileSync(join(import.meta.dir, "..", "prompts", "stages", "document.md"), "utf8");
  for (const role of BRIEF_ROLES) {
    expect(prompt).toContain(`\`${role}.md\``);
    for (const h of BRIEF_HEADINGS[role]) expect(prompt, h).toContain(`\`${h}\``);
  }
});

// --- gw brief, on the twin with a fixed width

function gw(...args: string[]) {
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...args], {
    env: { ...process.env, GW_HOME: t.f.root, GW_CLAY: "twin", GW_RUNNER: "scripted", GW_NO_UPDATE_CHECK: "1", COLUMNS: "80", NO_COLOR: "1" },
  });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
const fits = (out: string) => expect(out.split("\n").filter((l) => [...l].length > 80 && !l.startsWith("|"))).toEqual([]);

test("gw brief prints a current brief, says when it's out of date, and --refresh rewrites it", async () => {
  await published();
  let r = gw("brief", "acme/lookalikes-01", "--for", "reps");
  expect(r.code, r.err).toBe(0);
  expect(r.out.split("\n")[0]).toBe("acme/lookalikes-01: the reps brief, for the BDRs, SDRs and AEs");
  expect(r.out).toContain("✓ Current");
  expect(r.out).not.toContain("greenware:brief-inputs");
  expect(r.out).not.toContain("next:");
  fits(r.out);

  r = gw("brief", "acme/lookalikes-01", "--for", "decision-maker", "--flow");
  expect(r.out).toContain("──▶");
  expect(r.out).not.toContain("## The outcome");

  decide(t.f, "acme", { key: "outreach.sequencer", value: "instantly" });
  r = gw("brief", "acme/lookalikes-01", "--for", "crm-admin");
  expect(r.out).toContain("Out of date: the client's decisions changed since it was written.");
  expect(r.out.trimEnd().split("\n").at(-1)).toContain("next: gw brief acme/lookalikes-01 --for crm-admin --refresh");
  fits(r.out);

  const json = JSON.parse(gw("brief", "acme/lookalikes-01", "--for", "crm-admin", "--json").out) as Record<string, unknown>;
  expect(json).toMatchObject({ play: "acme/lookalikes-01", role: "crm-admin", published: true, stale: true, changed: ["decisionsVersion"] });

  r = gw("brief", "acme/lookalikes-01", "--refresh");
  expect(r.code, r.err).toBe(0);
  expect(r.out.split("\n")[0]).toBe("✓ Rewrote the three briefs for acme/lookalikes-01 from its current files");
  fits(r.out);
  expect(gw("brief", "acme/lookalikes-01", "--for", "crm-admin").out).toContain("✓ Current");
});

test("gw brief draws an unpublished play from its plan, refuses --refresh, and names the roles on a bad --for", async () => {
  await toGateA();
  let r = gw("brief", "acme/lookalikes-01", "--for", "crm-admin");
  expect(r.code, r.err).toBe(0);
  expect(r.out.split("\n")[1]).toBe("Not published yet (Gate A): drawn from the plan.");
  expect(r.out).toContain("## Objects and fields");
  fits(r.out);

  r = gw("brief", "acme/lookalikes-01", "--refresh");
  expect(r.code).toBe(1);
  expect(r.err + r.out).toContain("isn't published yet");

  r = gw("brief", "acme/lookalikes-01", "--for", "boss");
  expect(r.code).toBe(2);
  expect(r.err + r.out).toContain("--for must be one of decision-maker, crm-admin, reps");

  r = gw("brief", "acme/lookalikes-01");
  expect(r.code).toBe(2);
  expect(r.err + r.out).toContain("Missing --for");
});
