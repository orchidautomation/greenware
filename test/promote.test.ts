import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { resolveBlueprints } from "../src/core/blueprints.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient, saveClient } from "../src/core/factory.ts";
import { createPlay, playDir, type PlayRef } from "../src/core/play.ts";
import { DRAFT_FILE, draftBlueprint, findLeaks, promoteRefusal, REPORT_FILE, saveDraft, scrubTerms } from "../src/core/promote.ts";
import { acceptAllDefaults, answerQuestion } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideConfirmed as decideGate, decideShown, type TempFactory, tempFactory } from "./helpers.ts";

const MAIN = resolve(import.meta.dir, "..", "src", "cli", "main.ts");
const SHIPPED_LOOKALIKES = resolve(import.meta.dir, "..", "blueprints", "lookalikes");
const scripted = new ScriptedRunner("lookalikes");
/** A person's own answer to Q1: a literal that must not survive into a blueprint. */
const Q1_ANSWER = "EMEA only, 200-2000 employees, regulated fintech";
/** Every client-specific thing the fixture plants in the play; none may appear in the draft. */
const FORBIDDEN = [/\baudseg_/, /\bwf_/, /\bt_[A-Za-z0-9]/, /\bf_[A-Za-z0-9]/, /\bws_[A-Za-z0-9]/, /acme/i, /globex/i, /jane\.doe/i, /Jane Doe/, /EMEA only/, /regulated fintech/, /lookalikes-01/];

let t: TempFactory;
afterEach(() => t?.cleanup());

async function toGateB(): Promise<PlayRef> {
  t = tempFactory();
  saveClient(t.f, { ...loadClient(t.f, "acme"), domain: "acme.com", clayWorkspaceName: "Globex Ops", clayWorkspaceConfirmed: true });
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-01" });
  await advance(t.f, ref, { runner: scripted });
  answerQuestion(t.f, ref, "Q1", Q1_ANSWER);
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  // What a real play's agents write about a client, planted where promote reads (the plan before its approval, which holds only for the plan as it was).
  const dir = playDir(t.f, ref);
  const plan = readFileSync(join(dir, "plan.md"), "utf8").replace(
    "## Gates\n",
    `## Gates\n- Acme's hard filters (${Q1_ANSWER}) run in rules before any paid node; ws_demo table t_0abc123, field f_9xyz on wf_twin1.\n- Ask Jane Doe (jane.doe@acme.com) at acme.com before changing the Globex Ops suppression list.\n`,
  );
  writeFileSync(join(dir, "plan.md"), plan);
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Exercise the twin with the available holdout data" });
  await advance(t.f, ref, { runner: scripted });
  const build = readFileSync(join(dir, "build.md"), "utf8").replace("## Deviations from plan\n", "## Deviations from plan\nAcme's AE field is f_owner2 on t_0abc123.\n");
  writeFileSync(join(dir, "build.md"), build);
  return ref;
}

async function passedGateB(): Promise<PlayRef> {
  const ref = await toGateB();
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  await advance(t.f, ref, { runner: scripted });
  return ref;
}

/** The text of a `## Heading…` section, up to the next `## ` (as the shipped-blueprint structure test reads it). */
function section(md: string, heading: string): string {
  const lines = md.split("\n");
  const start = lines.findIndex((l) => l.startsWith(heading));
  if (start < 0) return "";
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((l) => l.startsWith("## "));
  return (end < 0 ? rest : rest.slice(0, end)).join("\n");
}

const REQUIRED_SECTIONS = ["## Trigger and source", "## Node graph", "## Intake questions", "## Gates", "## Cost levers", "## Contract (starting assertions)", "## Reusable functions"];

function gw(cwd: string, ...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd, env: { ...process.env, GW_HOME: cwd, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" }, stdin: "ignore" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

describe("promoting a play that passed Gate B", () => {
  test("the draft has every required heading and none of the client's ids, names, domain, emails or answers", async () => {
    const ref = await passedGateB();
    const d = draftBlueprint(t.f, ref);
    expect(d.id).toBe("lookalikes");
    expect(d.revises).toBe("lookalikes");
    expect(d.path).toBe(join(t.f.root, "blueprints", "lookalikes", DRAFT_FILE));
    const md = d.markdown;
    expect(md.split("\n")[0]).toBe("# Blueprint: closed-won lookalikes (`lookalikes`)");
    for (const label of ["Job", "Matches ideas like", "Not this blueprint"]) expect(md).toMatch(new RegExp(`^\\*\\*${label}:\\*\\* \\S`, "m"));
    for (const h of REQUIRED_SECTIONS) expect(section(md, h).trim(), h).not.toBe("");
    expect(section(md, "## Node graph")).toContain("```mermaid");
    expect(section(md, "## Intake questions")).toMatch(/^1\. .*\(supplies `\{\{Q1\}\}`\)$/m);
    expect(section(md, "## Contract (starting assertions)")).toMatch(/^- \*\*A1 \(deterministic\):\*\* /m);
    for (const re of FORBIDDEN) expect(md, String(re)).not.toMatch(re);
    expect(d.leaks).toEqual([]);
    // Revising the shipped blueprint (no factory copy): nothing is carried over from it.
    expect(d.kept).toEqual([]);
    // The planted facts are still there, as placeholders.
    expect(section(md, "## Gates")).toContain("{{client}}'s hard filters ({{Q1}}) run in rules before any paid node; {{workspace id 1}} table {{table id 1}}, field {{field id 1}} on {{workflow id 1}}.");
    expect(section(md, "## Gates")).toContain("Ask {{person}} ({{email}}) at {{client domain}} before changing the {{client}} suppression list.");
  }, 60_000);

  test("the scrub report lists each replacement, and the saved one keeps none of the originals", async () => {
    const ref = await passedGateB();
    const d = draftBlueprint(t.f, ref);
    const by = (original: string) => d.replacements.find((r) => r.original.toLowerCase() === original.toLowerCase());
    expect(by("audseg_closedwon45d")).toMatchObject({ kind: "id", placeholder: "{{audience id 1}}", sources: ["plan.md"] });
    expect(by("t_0abc123")).toMatchObject({ kind: "id", placeholder: "{{table id 1}}", count: 2, sources: ["plan.md", "build.md"] });
    expect(by("t_suppress")).toMatchObject({ kind: "id", placeholder: "{{table id 2}}" });
    expect(by("f_owner2")).toMatchObject({ kind: "id", placeholder: "{{field id 2}}", sources: ["build.md"] });
    expect(by("ws_demo")).toMatchObject({ kind: "id", placeholder: "{{workspace id 1}}" });
    expect(by("wf_twin1")).toMatchObject({ kind: "id", placeholder: "{{workflow id 1}}" });
    expect(by("jane.doe@acme.com")).toMatchObject({ kind: "email", placeholder: "{{email}}" });
    expect(by(Q1_ANSWER)).toMatchObject({ kind: "answer", placeholder: "{{Q1}}", suppliedBy: "intake question Q1" });
    expect(by("acme.com")).toMatchObject({ kind: "domain", placeholder: "{{client domain}}" });
    expect(by("Acme")).toMatchObject({ kind: "client", placeholder: "{{client}}" });
    expect(by("Globex Ops")).toMatchObject({ kind: "client", placeholder: "{{client}}" });
    expect(by("lookalikes-01")).toMatchObject({ kind: "play", placeholder: "{{play}}" });
    expect(by("Jane Doe")).toMatchObject({ kind: "person", placeholder: "{{person}}" });
    // "No" (Q2's default) is too short to replace without rewriting unrelated text: listed for a person instead.
    expect(d.unscrubbed).toEqual([{ question: "Q2", value: "No" }]);

    const saved = saveDraft(d);
    const report = readFileSync(saved.report, "utf8");
    for (const p of ["{{audience id 1}}", "{{table id 1}}", "{{email}}", "{{Q1}}", "{{client domain}}", "{{client}}", "{{play}}"]) expect(report).toContain(`\`${p}\``);
    for (const re of FORBIDDEN) expect(report, String(re)).not.toMatch(re);
    expect(report).toContain("Q2");
    expect(report).not.toContain("Kept from the current blueprint.md");
  }, 60_000);

  test("a saved draft is inert: the resolver doesn't offer it until a person renames it, and it is never overwritten", async () => {
    const ref = await passedGateB();
    const d = draftBlueprint(t.f, ref, { as: "lookalikes-emea" });
    expect(d.revises).toBeNull();
    expect(d.markdown.split("\n")[0]).toMatch(/\(`lookalikes-emea`\)$/);
    expect(d.markdown).toContain("**Not this blueprint:** {{fill in:");
    saveDraft(d);
    expect(existsSync(join(t.f.root, "blueprints", "lookalikes-emea", DRAFT_FILE))).toBe(true);
    expect(existsSync(join(t.f.root, "blueprints", "lookalikes-emea", REPORT_FILE))).toBe(true);
    expect(resolveBlueprints(t.f.root).map((b) => b.id)).not.toContain("lookalikes-emea");
    expect(() => saveDraft(d)).toThrow(/already waiting/);
  }, 60_000);

  test("a residual leak refuses the save and writes nothing", async () => {
    const ref = await passedGateB();
    const d = draftBlueprint(t.f, ref);
    const terms = scrubTerms(t.f, ref);
    expect(findLeaks(d.markdown, terms)).toEqual([]);
    const leaky = { ...d, markdown: `${d.markdown}\nSee t_0abc123 for Acme.\n` };
    leaky.leaks = findLeaks(leaky.markdown, terms);
    expect(leaky.leaks).toEqual(['client "Acme"', "client \"acme\"", "id t_0abc123"].sort());
    expect(() => saveDraft(leaky)).toThrow(/still has client specifics/);
    expect(existsSync(join(t.f.root, "blueprints"))).toBe(false);
  }, 60_000);
});

/** The agency's own section, which no play's plan produces. */
const HOUSE_RULE = "## Agency house rule\n\n- Never enrich a contact twice in one week; reuse the last result.\n- A new destination needs a second reviewer.";

/** A factory copy of the shipped lookalikes blueprint with the team's own section appended (the ORCHID-260 twin walk). */
function seedFactoryLookalikes(extra: string): string {
  const dir = join(t.f.root, "blueprints", "lookalikes");
  cpSync(SHIPPED_LOOKALIKES, dir, { recursive: true });
  const md = `${readFileSync(join(dir, "blueprint.md"), "utf8").trimEnd()}\n\n${extra}\n`;
  writeFileSync(join(dir, "blueprint.md"), md);
  return md;
}

describe("revising a factory blueprint keeps the team's own sections", () => {
  test("a section the plan doesn't produce is copied into the draft unchanged and named in the saved report", async () => {
    const ref = await passedGateB();
    const before = seedFactoryLookalikes(HOUSE_RULE);
    const d = draftBlueprint(t.f, ref);
    expect(d.revises).toBe("lookalikes");
    // Only the house rule: every shipped section (Node graph (reference), Intake questions (…), …) is one the draft writes.
    expect(d.kept).toEqual(["## Agency house rule"]);
    expect(d.markdown).toContain(`\n\n${HOUSE_RULE}\n`);
    expect(d.markdown.endsWith(`${HOUSE_RULE}\n`)).toBe(true);
    // Each generated section appears once: a carried section never duplicates one the draft already has.
    for (const h of REQUIRED_SECTIONS) expect(d.markdown.split("\n").filter((l) => l.startsWith(h)).length, h).toBe(1);
    expect(d.leaks).toEqual([]);
    const saved = saveDraft(d);
    expect(readFileSync(saved.report, "utf8")).toContain("Kept from the current blueprint.md (the play's plan doesn't produce these sections; copied into the draft unchanged, at the end):\n\n- ## Agency house rule\n");
    expect(readFileSync(join(t.f.root, "blueprints", "lookalikes", "blueprint.md"), "utf8")).toBe(before);
  }, 60_000);

  test("a kept section is still checked for client specifics: one naming the client refuses the save", async () => {
    const ref = await passedGateB();
    seedFactoryLookalikes("## Agency house rule\n\n- Acme's AEs get every lookalike first.");
    const d = draftBlueprint(t.f, ref);
    expect(d.kept).toEqual(["## Agency house rule"]);
    expect(d.leaks).toEqual(['client "Acme"', 'client "acme"'].sort());
    expect(() => saveDraft(d)).toThrow(/still has client specifics/);
    expect(existsSync(join(t.f.root, "blueprints", "lookalikes", DRAFT_FILE))).toBe(false);
  }, 60_000);

  test("gw blueprint promote prints the kept sections, and --json carries them", async () => {
    const ref = await passedGateB();
    seedFactoryLookalikes(HOUSE_RULE);
    const r = gw(t.f.root, "blueprint", "promote", `${ref.client}/${ref.id}`);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("- Never enrich a contact twice in one week; reuse the last result.");
    expect(r.out).toContain("Kept 1 section from the current blueprint.md (the play's plan doesn't produce them; copied unchanged, at the end of the draft)\n  ## Agency house rule\n");
    const j = JSON.parse(gw(t.f.root, "blueprint", "promote", `${ref.client}/${ref.id}`, "--json").out) as { kept: string[]; markdown: string; choices: unknown[] };
    expect(Array.isArray(j.choices)).toBe(true);
    expect(j.kept).toEqual(["## Agency house rule"]);
    expect(j.markdown).toContain(HOUSE_RULE);
  }, 60_000);
});

test("gw prints the names left to check and each leak with its line, and names the blueprint files no play gets", async () => {
  const ref = await passedGateB();
  seedFactoryLookalikes("## Agency house rule\n\n- Skip Northwind Traders. Ask Acme first. Stay between 200 and 2,000 employees.");
  writeFileSync(join(t.f.root, "blueprints", "lookalikes", "notes.md"), "x\n");
  const r = gw(t.f.root, "blueprint", "promote", `${ref.client}/${ref.id}`);
  expect(r.code).toBe(1);
  expect(r.out).toMatch(/^! check by hand: capitalised names left in the draft.*\n  Northwind Traders \(line \d+\)$/m);
  expect(r.out).toMatch(/^! check by hand: still in the draft from each answer.*\n  Q1: 200-2000 \(lines? \d/m);
  expect(r.out).toMatch(/Still in the draft: client "Acme" on line \d+; client "acme" on line \d+/);
  expect(gw(t.f.root, "blueprint", "show", "lookalikes").out).toContain("not copied to plays (blueprint.md doesn't link to them): notes.md");
}, 60_000);

describe("what promote refuses", () => {
  test("a play waiting at Gate B, a rejected one and one changed after approval are refused with the reason", async () => {
    const ref = await toGateB();
    expect(promoteRefusal(t.f, ref)).toBe("acme/lookalikes-01 hasn't passed Gate B; it is at gate_b (gate). Promote a play after Gate B is approved.");
    expect(() => draftBlueprint(t.f, ref)).toThrow(/hasn't passed Gate B/);

    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
    expect(promoteRefusal(t.f, ref)).toBeNull();
    appendFileSync(join(playDir(t.f, ref), "verification.md"), "\nedited after approval\n");
    expect(promoteRefusal(t.f, ref)).toMatch(/Gate B approval no longer covers its verified artifacts/);
  }, 60_000);

  test("a play rejected at Gate B is refused", async () => {
    const ref = await toGateB();
    decideGate(t.f, ref, { gate: "B", decision: "rejected", comment: "The fit threshold surfaces partners; tighten it before publishing" });
    expect(promoteRefusal(t.f, ref)).toBe("acme/lookalikes-01 was rejected at Gate B; it is at build (ready). Promote a play after Gate B is approved.");
  }, 60_000);

  test("a bad --as id is refused", async () => {
    const ref = await passedGateB();
    expect(() => draftBlueprint(t.f, ref, { as: "../escape" })).toThrow(/lowercase letters, digits and dashes/);
  }, 60_000);
});

describe("gw blueprint promote (the real CLI, no terminal)", () => {
  test("without --accept it prints the draft and the replacements and writes nothing to blueprints/", async () => {
    const ref = await passedGateB();
    const r = gw(t.f.root, "blueprint", "promote", `${ref.client}/${ref.id}`);
    expect(r.err).toBe("");
    expect(r.code).toBe(0);
    expect(r.out).toContain("# Blueprint: closed-won lookalikes (`lookalikes`)");
    expect(r.out).toMatch(/\{\{audience id 1\}\} +← id "audseg_closedwon45d" ×1 \(plan\.md\)/);
    expect(r.out).toContain("Not saved (revises lookalikes)");
    expect(r.out.trimEnd().split("\n").at(-1)).toBe(`next: gw blueprint promote ${ref.client}/${ref.id} --accept   # in your own terminal`);
    expect(existsSync(join(t.f.root, "blueprints"))).toBe(false);
  }, 60_000);

  test("--accept without a terminal is refused and writes nothing", async () => {
    const ref = await passedGateB();
    const r = gw(t.f.root, "blueprint", "promote", `${ref.client}/${ref.id}`, "--accept");
    expect(r.code).toBe(2);
    expect(r.err).toContain("--accept needs a terminal");
    expect(existsSync(join(t.f.root, "blueprints"))).toBe(false);
  }, 60_000);

  test("--json carries the draft and the report; a play before Gate B is refused with the reason", async () => {
    const ref = await toGateB();
    const refused = gw(t.f.root, "blueprint", "promote", `${ref.client}/${ref.id}`);
    expect(refused.code).not.toBe(0);
    expect(refused.err).toContain("hasn't passed Gate B; it is at gate_b (gate)");
    decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
    const r = gw(t.f.root, "blueprint", "promote", `${ref.client}/${ref.id}`, "--json");
    expect(r.code).toBe(0);
    const j = JSON.parse(r.out) as { id: string; saved: boolean; markdown: string; replacements: unknown[]; leaks: string[] };
    expect(j).toMatchObject({ id: "lookalikes", saved: false, leaks: [] });
    expect(j.replacements.length).toBeGreaterThan(5);
    expect(existsSync(join(t.f.root, "blueprints"))).toBe(false);
  }, 60_000);

  test("an existing factory blueprints/ folder is left byte-identical without --accept", async () => {
    const ref = await passedGateB();
    mkdirSync(join(t.f.root, "blueprints", "renewals"), { recursive: true });
    writeFileSync(join(t.f.root, "blueprints", "renewals", "blueprint.md"), "# Blueprint: renewal risk (`renewals`)\n");
    gw(t.f.root, "blueprint", "promote", `${ref.client}/${ref.id}`);
    expect(existsSync(join(t.f.root, "blueprints", "lookalikes"))).toBe(false);
    expect(readFileSync(join(t.f.root, "blueprints", "renewals", "blueprint.md"), "utf8")).toBe("# Blueprint: renewal risk (`renewals`)\n");
  }, 60_000);
});
