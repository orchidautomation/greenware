import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClayTwin } from "../src/clay/twin.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { decideGate, reopenGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { nextStep } from "../src/core/next.ts";
import { validateStage } from "../src/core/validate.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory, wsFacts, callRecord } from "./helpers.ts";

/** S7: Publish records only what Clay confirms, retries after a crash never publish twice, and every route ends with a handoff. */

setDefaultTimeout(30_000);

let t: TempFactory;
const realExec = ClayTwin.prototype.exec;
afterEach(() => {
  ClayTwin.prototype.exec = realExec;
  delete process.env.GW_TWIN_PUBLISH_APPROVAL;
  t?.cleanup();
});
const runner = new ScriptedRunner("lookalikes");
const calls = (...keys: string[]) => {
  const ledger = readFileSync(join(t.f.root, "clients/acme/ledger.jsonl"), "utf8").trim().split("\n").filter(callRecord).map((l) => JSON.parse(l) as { stage: string; args: string[]; exitCode: number });
  return ledger.filter((e) => e.stage === "publish" && keys.includes(e.args.slice(0, 2).join(" ")));
};

async function toPublish(): Promise<ReturnType<typeof createPlay>> {
  t = tempFactory();
  const ref = createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: "lookalikes-01" });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "A", decision: "approved", waiveGold: "Twin fixture without holdouts" });
  await advance(t.f, ref, { runner });
  decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  return ref;
}

test("Publish never records a publication Clay did not confirm (GREE-15 #9)", async () => {
  const ref = await toPublish();
  ClayTwin.prototype.exec = function (args, cwd, scenario) {
    if (args.slice(0, 2).join(" ") === "workflows publish") return { exitCode: 0, stdout: '{"ok":true}\n', stderr: "" };
    return realExec.call(this, args, cwd, scenario);
  };
  const play = await advance(t.f, ref, { runner });
  expect(play).toMatchObject({ stage: "publish", status: "blocked" });
  expect(play.statusMessage).toContain("still shows no published version");
  expect(existsSync(join(playDir(t.f, ref), "published.json"))).toBe(false);
  expect(existsSync(join(playDir(t.f, ref), "ops.md"))).toBe(false);
});

test("Publish refuses a workflow Clay shows published at a snapshot Gate B never approved", async () => {
  const ref = await toPublish();
  ClayTwin.prototype.exec = function (args, cwd, scenario) {
    const r = realExec.call(this, args, cwd, scenario);
    if (args.slice(0, 2).join(" ") === "workflows get" && r && r.exitCode === 0) {
      const body = JSON.parse(r.stdout) as Record<string, unknown>;
      if (body.publishedSnapshotId) return { ...r, stdout: JSON.stringify({ ...body, publishedSnapshotId: "snap_other" }) + "\n" };
    }
    return r;
  };
  const play = await advance(t.f, ref, { runner });
  expect(play).toMatchObject({ stage: "publish", status: "blocked" });
  expect(play.statusMessage).toContain("not the snapshot");
  expect(existsSync(join(playDir(t.f, ref), "published.json"))).toBe(false);
});

for (const approvalMode of [false, true]) {
  test(`a crash between Clay's confirmation and the record is recorded on retry, never published twice (publish approval ${approvalMode}) (GREE-15 #12)`, async () => {
    const ref = await toPublish();
    if (approvalMode) process.env.GW_TWIN_PUBLISH_APPROVAL = "1";
    const confirming = approvalMode ? "approvals approve" : "workflows publish";
    let crashed = false;
    ClayTwin.prototype.exec = function (args, cwd, scenario) {
      const r = realExec.call(this, args, cwd, scenario);
      if (!crashed && args.slice(0, 2).join(" ") === confirming && r?.exitCode === 0) {
        crashed = true;
        throw new Error("SIGKILL after Clay confirmed the publish");
      }
      return r;
    };
    await advance(t.f, ref, { runner }).catch(() => undefined);
    expect(crashed).toBe(true);
    expect(existsSync(join(playDir(t.f, ref), "published.json"))).toBe(false);

    let resumed = await advance(t.f, ref, { runner });
    if (resumed.status === "blocked") {
      resetForRetry(t.f, ref);
      resumed = await advance(t.f, ref, { runner });
    }
    expect(resumed).toMatchObject({ stage: "document", status: "done" });
    // The one confirmation died with the process before the ledger saw it; a resume that publishes again would log a second.
    expect(calls("workflows publish", "approvals approve").filter((e) => e.exitCode === 0)).toHaveLength(0);
    const published = JSON.parse(readFileSync(join(playDir(t.f, ref), "published.json"), "utf8"));
    expect(published).toMatchObject({ workflowId: expect.any(String), publishedSnapshotId: expect.any(String), recoveredAfterInterruption: true });
    const ops = readFileSync(join(playDir(t.f, ref), "ops.md"), "utf8");
    expect(ops).toContain("Clay already showed it live");
    expect(ops).not.toContain("Published version: 2");
  });
}

test("ops.md names the client in every gw clay command (GREE-15 #20)", async () => {
  const ref = await toPublish();
  await advance(t.f, ref, { runner });
  const ops = readFileSync(join(playDir(t.f, ref), "ops.md"), "utf8");
  const commands = ops.split("\n").filter((l) => l.includes("gw clay"));
  expect(commands.length).toBeGreaterThanOrEqual(3);
  for (const line of commands) expect(line).toContain("gw clay --client acme ");
});

test("Document checks the runbook's ids, not just its headings (GREE-15 #18)", async () => {
  const ref = await toPublish();
  const play = await advance(t.f, ref, { runner });
  expect(play).toMatchObject({ stage: "document", status: "done" });
  const dir = playDir(t.f, ref);
  const { workflowId } = JSON.parse(readFileSync(join(dir, "published.json"), "utf8")) as { workflowId: string };
  expect(validateStage("document", dir, t.f.config)).toEqual([]);

  const readme = join(dir, "deliverables", "README.md");
  const good = readFileSync(readme, "utf8");
  writeFileSync(readme, good.replaceAll(workflowId, "<workflow>"));
  expect(validateStage("document", dir, t.f.config).join(" ")).toContain(`must name this workflow's ID (${workflowId}`);
  writeFileSync(readme, good.replace("gw clay --client acme workflows runs list", "gw clay workflows runs list"));
  expect(validateStage("document", dir, t.f.config).join(" ")).toContain("every gw clay command names the client");
  writeFileSync(readme, good);
  writeFileSync(join(dir, "ops.md"), `${readFileSync(join(dir, "ops.md"), "utf8")}\n## Still live; unpublish in Clay\n\n- wf_old "Old": still live; unpublish in Clay\n`);
  expect(validateStage("document", dir, t.f.config).join(" ")).toContain("must list wf_old");

  const mmd = join(dir, "deliverables", "workflow.mmd");
  rmSync(join(dir, "ops.md"));
  writeFileSync(mmd, "");
  expect(validateStage("document", dir, t.f.config).join(" ")).toContain("must be a Mermaid flowchart");
  writeFileSync(mmd, "not a diagram\n");
  expect(validateStage("document", dir, t.f.config).join(" ")).toContain("must be a Mermaid flowchart");

  const prereqs = join(dir, "prereqs.json");
  writeFileSync(prereqs, JSON.stringify({ ...JSON.parse(readFileSync(prereqs, "utf8")), existingTables: ["destination:t_lead01"] }));
  writeFileSync(mmd, "flowchart LR\n  A --> B\n");
  expect(validateStage("document", dir, t.f.config).join(" ")).toContain("table destination t_lead01");
});

function gw(kind: string, ...args: string[]) {
  const r = Bun.spawnSync([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...args], {
    env: { ...process.env, GW_HOME: t.f.root, GW_CLAY: "twin", GW_RUNNER: "scripted", GW_SCENARIO: kind, GW_NO_UPDATE_CHECK: "1" },
  });
  expect(r.exitCode, `${r.stdout.toString()}\n${r.stderr.toString()}`).toBe(0);
  return r.stdout.toString();
}

const ROUTES = [
  { kind: "segment", idea: "Save a segment of existing companies", gates: ["A"], check: (ops: string, out: Record<string, any>) => [`gw clay --client acme audiences get ${out.saved.id}`, "gw retire acme/native-01 --confirm", "## Who may depend on it"] },
  { kind: "function", idea: "Create a reusable domain-normalization function", gates: ["A", "B"], check: (_: string, out: Record<string, any>) => [`gw clay --client acme workflows get ${out.published.functionId}`, "cannot remove a published function"] },
  { kind: "routine", idea: "Let ops run domain normalization on a list", gates: ["A", "B"], check: (_: string, out: Record<string, any>) => [`gw clay --client acme routines get ${out.published.routineId}`, "Start runs from the routine in Clay"] },
  { kind: "search", idea: "Find financial services companies in the US and Canada", gates: ["A"], check: (_: string, out: Record<string, any>) => ["deliverables/results.csv", `${out.published.count} records`, "never repeated automatically"] },
];

for (const route of ROUTES) {
  test(`a ${route.kind} play ends with an engine-written ops.md that names the client (GREE-15 #17, #20)`, () => {
    t = tempFactory({ gold: true });
    writeFileSync(join(t.f.root, "clients/acme/workspace.json"), JSON.stringify(wsFacts({ audiencesAvailable: false })));
    const ref = createPlay(t.f, "acme", route.idea, { id: "native-01" });
    gw(route.kind, "run", "acme/native-01");
    for (const gate of route.gates) gw(route.kind, "approve", "acme/native-01", "--gate", gate, ...(gate === "B" ? ["--accept-unverified", "Fixture holdout is unverified"] : []));
    expect(loadPlay(t.f, ref).status).toBe("done");
    const dir = playDir(t.f, ref);
    const read = (file: string) => (existsSync(join(dir, file)) ? JSON.parse(readFileSync(join(dir, file), "utf8")) : null);
    const ops = readFileSync(join(dir, "ops.md"), "utf8");
    for (const want of route.check(ops, { published: read("published.json"), saved: read("segment-saved.json") })) expect(ops).toContain(want);
    for (const line of ops.split("\n").filter((l) => l.includes("gw clay"))) expect(line).toContain("gw clay --client acme ");
  }, 30_000);
}

test("the done hint prints gw export only when the workflow has a [GREENWARE] result node (GREE-17 #4)", async () => {
  const ref = await toPublish();
  await advance(t.f, ref, { runner });
  const done = () => nextStep(t.f, loadPlay(t.f, ref)).reason;
  expect(done()).not.toContain("gw export");
  const build = join(playDir(t.f, ref), "build.json");
  const body = JSON.parse(readFileSync(build, "utf8")) as { nodes: Array<Record<string, unknown>> };
  writeFileSync(build, JSON.stringify({ ...body, nodes: [...body.nodes, { ...body.nodes[0], id: "n_result", name: "[GREENWARE] result" }] }));
  expect(done()).toContain("gw export acme/lookalikes-01");
});

test("a draft Clay refuses to publish sends the person to reopen Gate B, and Build is told Clay's reason (ORCHID-759)", async () => {
  const ref = await toPublish();
  const why = 'Cannot publish: Tool node "Write" maps "entity_type", which is not an input of upsert-audiences-record';
  let refusing = true;
  ClayTwin.prototype.exec = function (args, cwd, scenario) {
    if (refusing && args.slice(0, 2).join(" ") === "workflows publish") return { exitCode: 2, stdout: "", stderr: JSON.stringify({ error: { code: "validation_error", message: why } }) + "\n" };
    return realExec.call(this, args, cwd, scenario);
  };
  const play = await advance(t.f, ref, { runner });
  expect(play).toMatchObject({ stage: "publish", status: "blocked" });
  expect(play.statusMessage).toContain("nothing went live");
  const next = nextStep(t.f, play);
  expect(next).toMatchObject({ action: "reopen", needsHuman: true });
  expect(next.command).toBe(`gw reopen acme/lookalikes-01 --gate B --comment "Fix what Clay refused to publish"`);
  // A play an older gw blocked there keeps its own words.
  expect(nextStep(t.f, { ...play, statusMessage: `Publish: publish failed: ${why}` }).command).toBe(next.command);

  reopenGate(t.f, ref, { gate: "B", comment: "Fix what Clay refused to publish" });
  const feedback = join(playDir(t.f, ref), "feedback");
  const note = readdirSync(feedback).find((x) => x.startsWith("gate-B-reopened"))!;
  expect(readFileSync(join(feedback, note), "utf8")).toContain(why);
  refusing = false;
  expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_b", status: "gate" });
  decideGate(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "Twin demo has no holdouts", ackNoStandards: true });
  expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "document", status: "done" });
});
