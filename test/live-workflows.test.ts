import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayUnavailableError } from "../src/clay/clayx.ts";
import { advance } from "../src/core/engine.ts";
import { loadApproval } from "../src/core/gates.ts";
import { liveSiblings } from "../src/core/live-workflows.ts";
import { nextStep, renderNext, waysOf } from "../src/core/next.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { validateStage } from "../src/core/validate.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideConfirmed as decideGate, decideShown, fakeClayBin, tempFactory, type TempFactory } from "./helpers.ts";

let t: TempFactory;
const original = process.env.GW_CLAY_BIN;
afterEach(() => {
  t?.cleanup();
  if (original === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = original;
});

const runner = new ScriptedRunner("lookalikes");

/** A play taken through Gate A and Verify to Gate B. */
async function toGateB(id: string, idea: string) {
  const ref = createPlay(t.f, "acme", idea, { id });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Twin fixture without holdouts" });
  await advance(t.f, ref, { runner });
  return ref;
}

const twinState = () => join(t.f.root, ".greenware", "twin", "state.json");

test("a change play does not leave v1 live unnoticed: Gate B lists it and refuses without --ack-live", async () => {
  t = tempFactory();
  const v1 = await toGateB("lookalikes-01", "lookalikes off last 45 days of closed-won, routed to AEs");
  decideShown(t.f, v1, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  await advance(t.f, v1, { runner });
  const v1Workflow = JSON.parse(readFileSync(join(playDir(t.f, v1), "published.json"), "utf8")).workflowId as string;

  const v2 = await toGateB("lookalikes-02", "change Closed-won lookalikes to the last 30 days");
  const gate = loadPlay(t.f, v2);
  expect(gate.statusMessage).toContain(`still live next to this one: ${v1Workflow} "Closed-won lookalikes" (same name and audience)`);
  expect(gate.statusMessage).toContain(`--ack-live ${v1Workflow}`);

  const next = nextStep(t.f, gate);
  // Keeping it live is the person's choice: never the one command, and named in the way that does it.
  expect(next.command).toBeNull();
  const [alone, beside] = waysOf(next);
  expect(alone!.command).not.toContain("--ack-live");
  expect(alone!.reason).toStartWith(`unpublish ${v1Workflow} "Closed-won lookalikes" in Clay first`);
  expect(beside!.command).toEndWith(`--ack-live ${v1Workflow}`);
  expect(beside!.reason).toContain("still published next to the new workflow");
  expect(renderNext(next)).toContain(v1Workflow);

  expect(() => decideShown(t.f, v2, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true })).toThrow(`--ack-live ${v1Workflow}`);
  expect(loadApproval(t.f, v2, "B")).toBeNull();
  expect(() => decideShown(t.f, v2, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackLive: ["wf_other"], ackNoStandards: true })).toThrow(`--ack-live ${v1Workflow}`);
  expect(() => decideGate(t.f, v2, { gate: "B", decision: "rejected", comment: "redo", ackLive: [v1Workflow] })).toThrow("--ack-live applies only");

  decideShown(t.f, v2, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackLive: [v1Workflow], ackNoStandards: true });
  expect(loadApproval(t.f, v2, "B")?.acknowledgedLive).toEqual([{ id: v1Workflow, name: "Closed-won lookalikes", reasons: ["name", "audience"] }]);
  await advance(t.f, v2, { runner });
  const ops = readFileSync(join(playDir(t.f, v2), "ops.md"), "utf8");
  expect(ops).toContain("## Still live; unpublish in Clay");
  expect(ops).toContain(`- ${v1Workflow} "Closed-won lookalikes" (same name and audience): still live; unpublish in Clay`);
  expect(readFileSync(join(playDir(t.f, v1), "ops.md"), "utf8")).not.toContain("Still live");
}, 90_000);

test("unpublishing v1 in Clay clears the check: no acknowledgement is needed and ops.md says nothing", async () => {
  t = tempFactory();
  const v1 = await toGateB("lookalikes-01", "lookalikes off last 45 days of closed-won, routed to AEs");
  decideShown(t.f, v1, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  await advance(t.f, v1, { runner });
  const v1Workflow = JSON.parse(readFileSync(join(playDir(t.f, v1), "published.json"), "utf8")).workflowId as string;
  const v2 = await toGateB("lookalikes-02", "change Closed-won lookalikes to the last 30 days");

  const state = JSON.parse(readFileSync(twinState(), "utf8"));
  state.workflows[v1Workflow].publishedSnapshotId = null;
  writeFileSync(twinState(), JSON.stringify(state));

  decideShown(t.f, v2, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  expect(loadApproval(t.f, v2, "B")?.acknowledgedLive).toBeUndefined();
  await advance(t.f, v2, { runner });
  expect(readFileSync(join(playDir(t.f, v2), "ops.md"), "utf8")).not.toContain("Still live");
}, 90_000);

test("the Gate B popup shows v1 and approves only when the person types keep", async () => {
  t = tempFactory();
  const v1 = await toGateB("lookalikes-01", "lookalikes off last 45 days of closed-won, routed to AEs");
  decideShown(t.f, v1, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  await advance(t.f, v1, { runner });
  const v2 = await toGateB("lookalikes-02", "change Closed-won lookalikes to the last 30 days");
  const popup = (...answers: string[]) => gatesPopup(t.f, { asker: { question: async () => answers.shift() ?? null, close() {} } });
  await popup("approve", "Twin demo has no holdouts", "yes", "");
  expect(loadApproval(t.f, v2, "B")).toBeNull();
  await popup("approve", "Twin demo has no holdouts", "yes", "keep", "no standards");
  expect(loadApproval(t.f, v2, "B")?.acknowledgedLive?.map((x) => x.id)).toEqual(["wf_twin1"]);
}, 90_000);

test("a first play for a client has nothing to acknowledge", async () => {
  t = tempFactory();
  const ref = await toGateB("lookalikes-01", "lookalikes off last 45 days of closed-won, routed to AEs");
  expect(loadPlay(t.f, ref).statusMessage).not.toContain("still live");
  expect(existsSync(join(playDir(t.f, ref), "live-workflows.json"))).toBe(true);
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  expect(loadApproval(t.f, ref, "B")?.acknowledgedLive).toBeUndefined();
}, 60_000);

test("siblings are found by name (ignoring case and a version tag) or by a shared trigger source, never by trigger type alone", () => {
  t = tempFactory();
  t.f.config.clay = "live";
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "new" });
  const published = (id: string, name: string, snap: string | null = "snap_1") => `{"id":"${id}","name":"${name}","publishedSnapshotId":${snap === null ? "null" : `"${snap}"`}}`;
  const list = [
    published("wf_new", "Closed-won lookalikes", null),
    published("wf_v1", "closed-won  Lookalikes v1"),
    published("wf_seg", "Weekly AE routing"),
    published("wf_hook", "Inbound webhook"),
    published("wf_flat", "Flat source"),
    published("wf_draft", "Closed-won lookalikes", null),
    published("wf_other", "Something else"),
  ].join(",");
  // `triggers list` nests settings; `triggers get` (and older fixtures) is flat. Both must yield the source.
  const triggers: Record<string, string> = {
    wf_new: '{"triggerType":"audience_scheduled","settings":{"segmentId":"audseg_9"}},{"triggerType":"webhook"}',
    wf_seg: '{"triggerType":"audience_segment","settings":{"segmentId":"audseg_9"}}',
    wf_hook: '{"triggerType":"webhook"}',
    wf_flat: '{"triggerType":"audience_segment","segmentId":"audseg_9"}',
    wf_other: '{"triggerType":"audience_segment","settings":{"segmentId":"audseg_2"}}',
    wf_v1: "",
  };
  process.env.GW_CLAY_BIN = fakeClayBin(
    t.f.root,
    `"workflows list") echo '{"data":[${list}]}';;
"workflows get") echo '{"id":"wf_new","name":"Closed-won lookalikes","publishedSnapshotId":null}';;
"workflows triggers") case "$*" in ${Object.entries(triggers).map(([id, items]) => `*--workflow-id\\ ${id}*|*${id}) echo '{"data":[${items}]}';;`).join("\n")} *) echo '{"data":[]}';; esac;;`,
  );
  expect(liveSiblings(t.f, ref, "wf_new")).toEqual([
    { id: "wf_v1", name: "closed-won  Lookalikes v1", reasons: ["name"] },
    { id: "wf_seg", name: "Weekly AE routing", reasons: ["trigger"] },
    { id: "wf_flat", name: "Flat source", reasons: ["trigger"] },
  ]);
});

test("a Clay read that fails is an error, never an empty list", () => {
  t = tempFactory();
  t.f.config.clay = "live";
  const ref = createPlay(t.f, "acme", "lookalikes", { id: "new" });
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"workflows list") echo '{"error":{"code":"server_error","message":"boom"}}' >&2; exit 1;;`);
  expect(() => liveSiblings(t.f, ref, "wf_new")).toThrow("Cannot check the client's other published workflows");
  // Clay being away says nothing about the workflows, so it is said as that.
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"workflows list") echo '{"error":{"code":"network_error","message":"connection reset"}}' >&2; exit 5;;`);
  expect(() => liveSiblings(t.f, ref, "wf_new")).toThrow(ClayUnavailableError);
  expect(() => liveSiblings(t.f, ref, "wf_new")).toThrow("Clay is unavailable, so the client's other published workflows can't be checked");
});

test("Document refuses a README whose 'How to change it' leaves out unpublishing the old workflow", async () => {
  t = tempFactory();
  const ref = await toGateB("lookalikes-01", "lookalikes off last 45 days of closed-won, routed to AEs");
  decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  await advance(t.f, ref, { runner });
  const dir = playDir(t.f, ref);
  const readme = join(dir, "deliverables", "README.md");
  expect(validateStage("document", dir, t.f.config, "acme/lookalikes-01", "workflow")).toEqual([]);
  writeFileSync(readme, readFileSync(readme, "utf8").replace(/## How to change it[\s\S]*$/, "## How to change it\nStart a new play; the published version stays live until a new one passes Gate B.\n"));
  expect(validateStage("document", dir, t.f.config, "acme/lookalikes-01", "workflow").join(" ")).toContain("unpublished in Clay");
}, 60_000);
