import { afterEach, expect, test } from "bun:test";
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decide } from "../src/core/decisions.ts";
import { advance } from "../src/core/engine.ts";
import { clientDir } from "../src/core/factory.ts";
import { checkFieldMap, fieldDuplicates, type FieldMap } from "../src/core/fields.ts";
import { applyAutoApprove, gateApprovalProblem, gateHash, isGateApproved, loadApproval } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { Prereqs } from "../src/core/schemas.ts";
import { validateStage } from "../src/core/validate.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { withClientFields } from "./field-facts.ts";
import { consentAsks } from "../src/core/gate-asks.ts";
import { cutShort, decideRead as decideGate, type TempFactory, tempFactory } from "./helpers.ts";

// ORCHID-286: Plan refuses a duplicate of a mapped field, and Gate A binds the map.
let t: TempFactory;
afterEach(() => t?.cleanup());

async function gateA(map: Record<string, string> = {}): Promise<PlayRef> {
  t = tempFactory({ gold: true });
  await withClientFields(t.f);
  for (const [concept, value] of Object.entries(map)) decide(t.f, "acme", { key: `fields.${concept}`, value, by: "sam" });
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "fieldmap" });
  const runner = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  expect(loadPlay(t.f, ref)).toMatchObject({ stage: "gate_a", status: "gate" });
  return ref;
}

const prereqsPath = (ref: PlayRef) => join(playDir(t.f, ref), "prereqs.json");
const readPrereqs = (ref: PlayRef) => JSON.parse(readFileSync(prereqsPath(ref), "utf8")) as { fields: Array<Record<string, string>>; fieldMapRequest?: unknown };
const writePrereqs = (ref: PlayRef, value: unknown) => writeFileSync(prereqsPath(ref), JSON.stringify(value));
function addField(ref: PlayRef, field: Record<string, string>, request?: Array<Record<string, string>>) {
  const p = readPrereqs(ref);
  writePrereqs(ref, { ...p, fields: [...p.fields, { entityType: "companies", dataType: "text", purpose: "Score shown to AEs", ...field }], ...(request ? { fieldMapRequest: request } : {}) });
}
const planErrors = (ref: PlayRef) => validateStage("plan", playDir(t.f, ref), t.f.config, "acme/fieldmap", "workflow").join("\n");

test("Plan rejects [GREENWARE] ICP Score while the client's fit score is mapped, naming the mapped field", async () => {
  const ref = await gateA({ icp_score: "Fit Score (Salesforce)" });
  addField(ref, { name: "[GREENWARE] ICP Score", dataType: "number" });
  expect(planErrors(ref)).toContain('"[GREENWARE] ICP Score" duplicates the client\'s own field "Fit Score (Salesforce)" (fields.icp_score, companies, f_fit_score)');
  expect(planErrors(ref)).toContain("fieldMapRequest");
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/duplicates the client's own field/);
});

test("a duplicate is caught by the concept the plan tags or by the name, never by one generic word", () => {
  const mapped = (entityType: "companies" | "people", name: string) => ({ entityType, id: `id_${name}`, name, dataType: "text", writable: false });
  const map: FieldMap = { tier: mapped("companies", "Account Tier"), owner: mapped("companies", "Account Owner"), lifecycle_stage: mapped("companies", "Stage"), renewal_risk: mapped("companies", "Churn Risk"), icp_score: { none: "no score" } };
  const field = (name: string, extra: Record<string, unknown> = {}) => ({ entityType: "companies" as const, name, dataType: "text" as const, purpose: "p", ...extra });
  const hit = (...fields: ReturnType<typeof field>[]) => fieldDuplicates(map, fields).map((d) => d.concept);
  expect(hit(field("[GREENWARE] Account Grade", { concept: "tier" }))).toEqual(["tier"]);
  expect(hit(field("[GREENWARE] Account Tier (0-3)"), field("[GREENWARE] outbound: Account Owner"), field("[GREENWARE] Renewal Risk"))).toEqual(["tier", "owner", "renewal_risk"]);
  // "stage", "status" and a phrase that only contains an alias are not duplicates; nor is another entity's field, or a concept with none.
  expect(hit(field("[GREENWARE] Stage"), field("[GREENWARE] outbound: Status"), field("[GREENWARE] Play Owner Email"), field("[GREENWARE] ICP Score"), field("[GREENWARE] Tier", { entityType: "people" }), field("[GREENWARE] Play Status", { concept: "tier" }))).toEqual([]);
});

test("every scripted fixture's plan passes against a client with all the common concepts mapped, and without a map nothing is checked", async () => {
  const ref = await gateA({ icp_score: "f_fit_score", tier: "f_tier", owner: "f_owner_co" });
  const root = join(import.meta.dir, "..", "fixtures", "scripted");
  let checked = 0;
  for (const scenario of readdirSync(root)) {
    let text: string;
    try {
      text = readFileSync(join(root, scenario, "plan", "prereqs.json"), "utf8").replaceAll("{{ledgerPlay}}", "fieldmap");
    } catch {
      continue;
    }
    checked++;
    expect(checkFieldMap(playDir(t.f, ref), Prereqs.parse(JSON.parse(text)))).toEqual([]);
  }
  expect(checked).toBeGreaterThanOrEqual(3);
  const bare = tempFactory();
  try {
    expect(checkFieldMap(bare.f.root, { fields: [{ entityType: "companies", name: "[GREENWARE] ICP Score", dataType: "number", purpose: "p" }] })).toEqual([]);
  } finally {
    bare.cleanup();
  }
});

test("a fieldMapRequest that names no duplicate is refused", async () => {
  const ref = await gateA({ tier: "f_tier" });
  writePrereqs(ref, { ...readPrereqs(ref), fieldMapRequest: [{ field: "[GREENWARE] Play", concept: "tier", reason: "no reason" }] });
  expect(planErrors(ref)).toContain('fieldMapRequest names "[GREENWARE] Play" for fields.tier');
});

test("a requested exception needs the person's --waive-field-map token at Gate A", async () => {
  const ref = await gateA({ tier: "f_tier" });
  addField(ref, { name: "[GREENWARE] Account Tier" }, [{ field: "[GREENWARE] Account Tier", concept: "tier", reason: "AEs must not overwrite the CRM tier with a play's guess" }]);
  expect(planErrors(ref)).toBe("");
  expect(gateReviewLines(t.f, loadPlay(t.f, ref), "A").map((l) => l.text).join("\n")).toContain('approving creates new fields that duplicate ones the client has: "[GREENWARE] Account Tier" (fields.tier: AEs must not overwrite');

  let token = "";
  try {
    decideGate(t.f, ref, { gate: "A", decision: "approved" });
  } catch (e) {
    token = /--waive-field-map ([a-f0-9]{64})/.exec((e as Error).message)?.[1] ?? (e as Error).message;
  }
  expect(token).toMatch(/^[a-f0-9]{64}$/);
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", waiveFieldMap: "0".repeat(64) })).toThrow(new RegExp(`--waive-field-map ${token}`));
  process.env.GW_STAGE = "build";
  try {
    expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", waiveFieldMap: token })).toThrow(/requires a person at the terminal/);
  } finally {
    delete process.env.GW_STAGE;
  }
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  // A standing approval can't grant it either.
  savePlay(t.f, { ...loadPlay(t.f, ref), autoApprove: { gate: "A", by: "sam", at: new Date().toISOString(), comment: "approve the replan" } });
  applyAutoApprove(t.f, loadPlay(t.f, ref));
  expect(isGateApproved(t.f, ref, "A")).toBe(false);

  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveFieldMap: token });
  expect(loadApproval(t.f, ref, "A")?.fieldMapWaiver).toMatchObject({ token, fields: [{ field: "[GREENWARE] Account Tier", concept: "tier" }] });
  expect(isGateApproved(t.f, ref, "A")).toBe(true);
});

test("--waive-field-map is refused when the plan asks for none", async () => {
  const ref = await gateA();
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved", waiveFieldMap: "0".repeat(64) })).toThrow(/asks for no field-map exception/);
});

test("Gate A refuses when fields.yaml changed after Plan", async () => {
  const ref = await gateA({ icp_score: "f_fit_score" });
  decide(t.f, "acme", { key: "fields.icp_score", value: "f_fit_score", writable: true });
  expect(() => decideGate(t.f, ref, { gate: "A", decision: "approved" })).toThrow(/Client field map changed since the plan was written: `fields.icp_score`/);
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
});

test("a map change after Gate A voids the approval and says why", async () => {
  const ref = await gateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  decide(t.f, "acme", { key: "fields.tier", value: "f_tier" });
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  expect(gateApprovalProblem(t.f, ref, "A")).toContain("field map changed since Gate A was approved (fields.tier)");
  expect(gateApprovalProblem(t.f, ref, "A")).toContain("gw reopen acme/fieldmap --gate A");
});

test("an unreadable fields.yaml fails closed and is named, not blamed on the plan", async () => {
  const ref = await gateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  writeFileSync(join(clientDir(t.f, "acme"), "fields.yaml"), "fields:\n  tier: 3\n");
  expect(isGateApproved(t.f, ref, "A")).toBe(false);
  expect(gateApprovalProblem(t.f, ref, "A")).toContain("clients/acme/fields.yaml can't be read: fields.tier");
});

test("a client without a map hashes exactly as before: an empty fields.yaml adds nothing, and who decided doesn't either", async () => {
  const ref = await gateA();
  const without = gateHash(t.f, ref, "A");
  writeFileSync(join(clientDir(t.f, "acme"), "fields.yaml"), "fields: {}\n");
  expect(gateHash(t.f, ref, "A")).toBe(without);
  decide(t.f, "acme", { key: "fields.tier", value: "f_tier", by: "sam" });
  const mapped = gateHash(t.f, ref, "A");
  expect(mapped).not.toBe(without);
  decide(t.f, "acme", { key: "fields.tier", value: "f_tier", by: "alex" });
  expect(gateHash(t.f, ref, "A")).toBe(mapped);
});

test("an approval with --waive-field-map that gw was killed in is finished with it", async () => {
  const ref = await gateA({ tier: "f_tier" });
  addField(ref, { name: "[GREENWARE] Account Tier" }, [{ field: "[GREENWARE] Account Tier", concept: "tier", reason: "AEs must not overwrite the CRM tier with a play's guess" }]);
  const token = consentAsks(t.f, loadPlay(t.f, ref)).find((a) => a.kind === "field_map")!.flag!.value;
  const { play, given, resumed } = await cutShort(t.f, ref, () => decideGate(t.f, ref, { gate: "A", decision: "approved", waiveFieldMap: token }));
  expect(given.fieldMapWaiver?.token).toBe(token);
  expect(resumed).toEqual(given);
  expect(play).toMatchObject({ stage: "build", status: "ready" });
});
