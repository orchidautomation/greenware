/**
 * The client's decisions a play was made without (ORCHID-766): a gate compares what they say now with what they said
 * when Spec and Plan started. When a decision was made proves nothing: one can arrive in this checkout with a merged
 * branch, after the plan, and be older than it.
 */
import { afterAll, expect, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { showJson } from "../src/cli/views.ts";
import { decidedSincePlan } from "../src/core/decided.ts";
import { decide } from "../src/core/decisions.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { decideGate as decideUnshown, type GateDecision, isGateApproved, reviewGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, type PlayRef, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateBlock } from "../src/core/gate-block.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { decideConfirmed as decideGate, readBy, tempFactory, wsFacts } from "./helpers.ts";

const ref: PlayRef = { client: "acme", id: "p-01" };
const YES = { A: { gate: "A", decision: "approved" }, B: { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true } } as const satisfies Record<string, GateDecision>;
const scripted = new ScriptedRunner("lookalikes");
const made: string[] = [];
afterAll(() => made.forEach((root) => rmSync(root, { recursive: true, force: true })));

function copy(from: string): Factory {
  const root = mkdtempSync(join(tmpdir(), "gw-late-"));
  made.push(root);
  cpSync(from, root, { recursive: true });
  return loadFactory(root);
}
const log = (f: Factory) => join(f.root, "clients", "acme", "decisions.jsonl");
const fields = (f: Factory) => join(f.root, "clients", "acme", "fields.yaml");

/** The scripted agents, planning a lower cap once told to, and `during` a stage. */
const agents = (during: (stage: string) => void = () => {}, cap?: number): Runner => ({
  name: "scripted",
  async runStage(ctx) {
    const r = await scripted.runStage(ctx);
    during(ctx.stage);
    if (ctx.stage === "plan" && cap) writeFileSync(join(ctx.dir, "plan.md"), readFileSync(join(ctx.dir, "plan.md"), "utf8").replace("cap 25 per seed", `cap ${cap} per seed`));
    return r;
  },
});

/** `gw client decide acme fields.owner "Owner ID" --note …`, with the field in the workspace facts it is looked up in. */
function owner(f: Factory, note: string): void {
  const facts = join(f.root, "clients", "acme", "workspace.json");
  const had = existsSync(facts) ? readFileSync(facts) : null;
  writeFileSync(facts, JSON.stringify(wsFacts({ fields: { companies: [{ id: "f_owner", name: "Owner ID", dataType: "text" }], people: [], deals: [] } })));
  decide(f, "acme", { key: "fields.owner", value: "Owner ID", note, by: "sam" });
  if (had) writeFileSync(facts, had);
  else rmSync(facts);
}

/** The play at both gates. It was specified and planned with two decisions and a field mapping, and one more came while Spec ran. */
const points = (async () => {
  const { f } = tempFactory({ gold: true });
  made.push(f.root);
  decide(f, "acme", { key: "icp.employees", value: "200-2000", by: "sam" });
  decide(f, "acme", { key: "outreach.sequencer", value: "instantly", by: "sam" });
  decide(f, "acme", { key: "fields.icp_score", value: "none", note: "they don't score accounts", by: "sam" });
  owner(f, "the AE who owns the account");
  createPlay(f, "acme", "lookalikes off the last 45 days of closed-won, routed to AEs", { id: ref.id });
  const runner = agents((stage) => void (stage === "spec" && decide(f, "acme", { key: "reach.cooldown", value: "90 days", by: "sam" })));
  await advance(f, ref, { runner });
  acceptAllDefaults(f, ref);
  expect(await advance(f, ref, { runner })).toMatchObject({ stage: "gate_a", status: "gate" });
  const A = copy(f.root).root;
  decideGate(f, ref, { ...YES.A, expectedArtifactHash: reviewGate(f, ref, "A").hash });
  expect(await advance(f, ref, { runner })).toMatchObject({ stage: "gate_b", status: "gate" });
  return { A, B: f.root };
})();

const shown = (f: Factory, gate: "A" | "B") => gateReviewLines(f, loadPlay(f, ref), gate).map((l) => ({ ...l, text: l.text.trim() }));
const lines = (f: Factory, gate: "A" | "B") => shown(f, gate).map((l) => l.text).filter((l) => /^(?:NOT|STILL) IN THIS PLAY/.test(l));
/** A plain yes, with every reason confirmed, from somebody who was shown no review. */
const unshown = (f: Factory, gate: "A" | "B") => decideUnshown(f, ref, { ...YES[gate], confirmed: [YES.B.acceptUnverified] });
const refusal = (step: () => unknown): string => {
  try {
    readBy(step);
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("it wasn't refused");
};

test("Gate B says a decision made after the plan under READ THIS FIRST, with what puts it in the play, and only there", async () => {
  const f = copy((await points).B);
  decide(f, "acme", { key: "contacts.do_not_contact", value: "never contact hospitals", by: "kim" });
  const { sections, details } = gateBlock(f, loadPlay(f, ref), "B");
  const first = sections[0]!;
  expect(first.title).toBe("READ THIS FIRST");
  expect(first.lines).toContainEqual({ severity: "bad", text: 'NOT IN THIS PLAY: the client\'s decision contacts.do_not_contact: "never contact hospitals", which the plan was made without' });
  expect(first.lines.some((l) => l.text.includes("gw reject acme/p-01 --gate B --to spec"))).toBe(true);
  expect([...sections, ...details].flatMap((s) => s.lines).filter((l) => l.text.startsWith("NOT IN THIS PLAY"))).toHaveLength(1);
}, 60_000);

for (const gate of ["A", "B"] as const) {
  test(`Gate ${gate} names a decision that arrived after the plan, whether it is dated before, at or after Plan's start`, async () => {
    const root = (await points)[gate];
    const plan = loadPlay(copy(root), ref).attempts.filter((a) => a.stage === "plan").at(-1)!.startedAt;
    const at = (ms: number) => new Date(Date.parse(plan) + ms).toISOString();
    for (const when of [at(-86_400_000), at(-1), plan, at(1), at(86_400_000)]) {
      const f = copy(root);
      expect(lines(f, gate)).toEqual([]);
      // As `git merge` leaves the log: the line somebody else's gw wrote.
      appendFileSync(log(f), `${JSON.stringify({ key: "contacts.do_not_contact", value: "northwind.example", by: "kim", at: when })}\n`);
      expect([when, lines(f, gate)]).toEqual([when, ['NOT IN THIS PLAY: the client\'s decision contacts.do_not_contact: "northwind.example", which the plan was made without']]);
      expect(refusal(() => unshown(f, gate))).toContain("contacts.do_not_contact");
      expect(loadPlay(f, ref).status).toBe("gate");
    }
  }, 60_000);

  test(`Gate ${gate} names a decision that says something else than the plan went by, and one that is gone, a field mapping included`, async () => {
    const f = copy((await points)[gate]);
    const old = readFileSync(log(f), "utf8").trimEnd().split("\n").map((l) => JSON.parse(l) as { key: string; value: string });
    // The other branch had 50-500 all along, and never had the sequencer.
    writeFileSync(log(f), old.filter((d) => d.key !== "outreach.sequencer").map((d) => `${JSON.stringify(d.key === "icp.employees" ? { ...d, value: "50-500" } : d)}\n`).join(""));
    const mapping = readFileSync(fields(f), "utf8");
    rmSync(fields(f));
    expect(lines(f, gate)).toEqual([
      'STILL IN THIS PLAY: the client\'s decision fields.icp_score, which is gone since the plan was written. It said "none (they don\'t score accounts)"',
      'STILL IN THIS PLAY: the client\'s decision fields.owner, which is gone since the plan was written. It said "Owner ID (companies, f_owner, text, read-only) (the AE who owns the account)"',
      'NOT IN THIS PLAY: the client\'s decision icp.employees: "50-500", which the plan was made without (it went by "200-2000")',
      'STILL IN THIS PLAY: the client\'s decision outreach.sequencer, which is gone since the plan was written. It said "instantly"',
    ]);
    expect(showJson(f, loadPlay(f, ref)).gate!.decidedSincePlan.decisions).toContainEqual({ key: "outreach.sequencer", was: "instantly" });
    writeFileSync(fields(f), mapping); // Gate A refuses a changed field map before anything else
    expect(refusal(() => unshown(f, gate))).toContain("outreach.sequencer");
  }, 60_000);

  test(`Gate ${gate} names a decision made while Spec wrote the contract, which the plan was made with, and what writes the contract again`, async () => {
    const f = copy((await points)[gate]);
    // The first of what could go wrong; at Gate B, where the draft exists already, among what is read first.
    const all = shown(f, gate);
    const from = all.findIndex((l) => l.text === (gate === "A" ? "COULD GO WRONG" : "READ THIS FIRST")) + 1;
    expect(all.slice(from, from + 2)).toEqual([
      { text: 'MAYBE NOT IN THE CONTRACT: the client\'s decision reach.cooldown: "90 days", which wasn\'t there when Spec started to write it. The plan was made with it', tone: "warn" },
      { text: `Approving goes ahead with the contract as it is. Only going back to Spec + Contract makes the play follow that decision: gw reject acme/p-01 --gate ${gate} --to spec --comment "Follow the client's decision reach.cooldown"`, tone: undefined },
    ]);
    // They have been told, so the yes counts; and going back to Spec takes the decision in.
    const { hash } = reviewGate(f, ref, gate);
    decideGate(copy(f.root), ref, { ...YES[gate], expectedArtifactHash: hash });
    decideGate(f, ref, { gate, decision: "rejected", to: "spec", comment: "Follow the client's decision reach.cooldown" });
    const play = await advance(f, ref, { runner: agents() });
    expect(play).toMatchObject({ stage: "gate_a", status: "gate" });
    expect(decidedSincePlan(f, play, "A").decisions).toEqual([]);
  }, 60_000);

  test(`Gate ${gate} names a mapped field whose note changed, and a hash from before the note approves nothing`, async () => {
    const f = copy((await points)[gate]);
    const { hash } = reviewGate(f, ref, gate);
    expect(lines(f, gate)).toEqual([]);
    owner(f, "NOT for EMEA: route those to nobody");
    const field = "Owner ID (companies, f_owner, text, read-only)";
    expect(lines(f, gate)).toEqual([`NOT IN THIS PLAY: the client's decision fields.owner: "${field} (NOT for EMEA: route those to nobody)", which the plan was made without (it went by "${field} (the AE who owns the account)")`]);
    for (const expectedArtifactHash of [hash, undefined]) {
      const g = copy(f.root);
      expect(refusal(() => decideGate(g, ref, { ...YES[gate], expectedArtifactHash }))).toContain("NOT for EMEA: route those to nobody");
      expect(loadPlay(g, ref).status).toBe("gate");
    }
  }, 60_000);

  test(`Gate ${gate} says that a play an older gw planned, or whose contract one wrote, may lack a decision it can't name`, async () => {
    const f = copy((await points)[gate]);
    const said = () => shown(f, gate).map((l) => l.text).filter((l) => l.includes("older gw"));
    expect(said()).toEqual([]);
    const { plan } = loadPlay(f, ref).decidedThen!;
    savePlay(f, { ...loadPlay(f, ref), decidedThen: { plan } });
    expect(said()).toEqual(["The contract was written by an older gw: a decision made since may not be in it, and isn't named here."]);
    savePlay(f, { ...loadPlay(f, ref), decidedThen: undefined });
    expect(said()).toEqual(["Planned by an older gw: a decision merged in later may not be named here."]);
    expect(showJson(f, loadPlay(f, ref)).gate!.warnings).toContain(said()[0]!);
  }, 60_000);

  test(`Gate ${gate}: rulings typed with a yes that is refused are said not to be saved, unless the command it prints has them`, async () => {
    const f = copy((await points)[gate]);
    const { hash } = reviewGate(f, ref, gate);
    decide(f, "acme", { key: "contacts.do_not_contact", value: "northwind.example", by: "kim" });
    if (gate === "B") writeFileSync(join(playDir(f, ref), "verification.md"), "Changed");
    const words = "Skip accounts in EMEA";
    const said = refusal(() => decideGate(f, ref, { ...YES[gate], comment: words, expectedArtifactHash: hash }));
    // At Gate B words are only kept on record, so the command keeps them. At Gate A they may rule on another list.
    expect(said).toContain(gate === "A" ? `What you typed with it wasn't saved: "${words}". Type what still holds of it again.` : ` --comment "${words}" `);
    expect(refusal(() => decideGate(f, ref, { ...YES[gate], comment: "yes", expectedArtifactHash: hash }))).not.toContain("wasn't saved");
  }, 60_000);
}

test("Gate B asks for the yes to no client standards together with the review nobody was shown, so the second try counts", async () => {
  const f = copy((await points).B);
  const { ackNoStandards: _, ...yes } = YES.B;
  const said = refusal(() => decideGate(f, ref, yes));
  expect(said).toContain("you haven't been shown this review yet");
  expect(said).toContain("- It also needs your yes to publishing without client standards, because no client standards apply");
  const command = said.split("\n").at(-1)!;
  expect(command).toContain(" --ack-no-standards");
  // With the review read, only the flag is missing, and nothing else is asked.
  expect(refusal(() => decideGate(copy(f.root), ref, yes))).toStartWith("Gate B: no client standards apply");
  decideGate(f, ref, { ...yes, ackNoStandards: true, expectedArtifactHash: /--expect (\S+)/.exec(command)![1]! });
  expect(loadPlay(f, ref).stage).toBe("publish");
}, 60_000);

const LIMIT = { gate: "A", decision: "rejected", by: "sam", comment: "Plan limit: cap 25 -> 10", approveReplan: true } as const;
const LATE = { key: "contacts.do_not_contact", value: "northwind.example", by: "kim" };

test("a standing --approve doesn't approve past a decision its giver wasn't shown: made before their ruling, before the new plan, or during it", async () => {
  const outcomes: Record<string, unknown> = {};
  for (const when of ["never", "shown", "before the ruling", "before the plan", "during the plan", "during the plan, by an older gw"] as const) {
    const f = copy((await points).A);
    reviewGate(f, ref, "A");
    if (when === "before the ruling" || when === "shown") decide(f, "acme", LATE);
    if (when === "shown") reviewGate(f, ref, "A");
    decideGate(f, ref, LIMIT);
    if (when === "before the plan") decide(f, "acme", LATE);
    if (when.endsWith("older gw")) savePlay(f, { ...loadPlay(f, ref), autoApprove: { ...loadPlay(f, ref).autoApprove!, decided: undefined } });
    const play = await advance(f, ref, { runner: agents((stage) => void (stage === "plan" && when.startsWith("during") && decide(f, "acme", LATE)), 10), maxSteps: 1 });
    outcomes[when] = isGateApproved(f, ref, "A") ? "approved" : [play.stage, play.status, play.autoApprove, /your --approve did not apply: ([^;·]*)/.exec(play.statusMessage!)?.[1]];
  }
  const declined = ["gate_a", "gate", undefined, "the client's decision contacts.do_not_contact came after the review you ruled on, and only your own approval covers it"];
  expect(outcomes).toEqual({ never: "approved", shown: "approved", "before the ruling": declined, "before the plan": declined, "during the plan": declined, "during the plan, by an older gw": [...declined.slice(0, 3), "the client's decisions contacts.do_not_contact, reach.cooldown came after the review you ruled on, and only your own approval covers them"] });
}, 120_000);

test("a decisions file or field map that can't be read stops the play before Spec's agent runs, names the file, and the play goes on once it's repaired", async () => {
  const { f } = tempFactory({ gold: true });
  made.push(f.root);
  createPlay(f, "acme", "lookalikes off the last 45 days of closed-won, routed to AEs", { id: ref.id });
  await advance(f, ref, { runner: scripted });
  acceptAllDefaults(f, ref);
  for (const [path, name] of [[log(f), "decisions.jsonl"], [fields(f), "fields.yaml"]] as const) {
    const was = existsSync(path) ? readFileSync(path) : null;
    writeFileSync(path, "{broken: [\n");
    const ran: string[] = [];
    const play = await advance(f, ref, { runner: agents((stage) => void ran.push(stage)) });
    expect([play.stage, play.status, ran.includes("spec")]).toEqual(["spec", "blocked", false]);
    expect(play.statusMessage).toContain(name);
    expect(play.statusMessage).toContain(`gw retry ${ref.client}/${ref.id}`);
    if (was) writeFileSync(path, was);
    else rmSync(path);
    resetForRetry(f, ref);
  }
  expect(await advance(f, ref, { runner: scripted })).toMatchObject({ stage: "gate_a", status: "gate" });
}, 60_000);
