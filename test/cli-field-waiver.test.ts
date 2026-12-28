import { expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadApproval } from "../src/core/gates.ts";
import { loadPlay, playDir, readEvents } from "../src/core/play.ts";
import { loadSetup } from "../src/core/setup.ts";
import { tempFactory, callRecord } from "./helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

test("scripted twin: a person waives the reviewed field proposal, publishes, and confirms an independent action", () => {
  const { f, cleanup } = tempFactory();
  const gw = (...args: string[]) => {
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), ...args], {
      env: { ...process.env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" },
    });
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
  };
  try {
    const ref = { client: "acme", id: "small" };
    expect(gw("idea", "acme", "lookalikes off closed-won", "--id", "small").code).toBe(0);
    expect(gw("answer", "small", "--defaults").code).toBe(0);
    const path = join(playDir(f, ref), "prereqs.json");
    const prereqs = JSON.parse(readFileSync(path, "utf8"));
    const extra = Array.from({ length: 6 }, (_, i) => ({
      entityType: "companies", name: `[GREENWARE] Exception ${i + 1}`, dataType: "text", purpose: "Reviewed routing key",
    }));
    writeFileSync(path, JSON.stringify({ ...prereqs, fields: [...prereqs.fields, ...extra], fieldBudgetRequest: "Six additional visible routing keys" }));
    const approve = (...args: string[]) => gw("approve", "small", "--gate", "A", ...args);
    const ledger = join(f.root, "clients", "acme", "ledger.jsonl");
    const creates = () => (existsSync(ledger) ? readFileSync(ledger, "utf8") : "").split("\n").filter((line) => callRecord(line) && line.includes('"gate_a"') && line.includes('"create"')).length;
    // Nobody was shown the review: the command under it leaves out a token typed for another proposal, and a yes to it covers the fields it lists.
    const unseen = approve("--waive-gold", "Going ahead without past results", "--waive-field-budget", "0");
    expect([unseen.code, creates()]).toEqual([1, 0]);
    expect(unseen.err.replace(/\s+/g, " ")).toContain("7 new fields, over this factory's limit of 5");
    expect(unseen.err).toMatch(/gw approve \S+ --gate A .*--expect [a-f0-9]{64}/);
    expect(unseen.err).not.toContain("--waive-field-budget");
    // A token typed for another proposal is refused, with this one's.
    const held = approve("--waive-gold", "Going ahead without past results", "--waive-field-budget", "0");
    expect(held.code).not.toBe(0);
    expect(creates()).toBe(0);
    expect(loadSetup(f, ref)).toBeNull();
    const token = /--waive-field-budget ([a-f0-9]+)/.exec(held.err)?.[1];
    expect(token).toBeDefined();
    expect(loadPlay(f, ref).status).toBe("gate");
    expect(loadApproval(f, ref, "A")).toBeNull();
    // The gate lists the fields, so approving accepts exactly those, and the record says it was shown, not typed.
    const shown = gw("show", "small").out;
    expect(shown.replace(/\s+/g, " ")).toContain("7 new fields, over this factory's limit of 5: companies:[GREENWARE] Exception 1,");
    const reviewed = /gw approve \S+ --gate A .*--expect ([a-f0-9]{64})/.exec(shown)?.[1];
    expect(reviewed).toBeDefined();
    const ok = approve("--waive-gold", "Going ahead without past results", "--expect", reviewed!);
    expect(ok.code).toBe(0);
    expect(creates()).toBeGreaterThan(0);
    expect(loadApproval(f, ref, "A")?.waiveGold).toBe("Going ahead without past results");
    const setup = loadSetup(f, ref)!;
    expect(new Set(extra.map(({ name }) => setup.fields[name])).size).toBe(6);
    expect(loadApproval(f, ref, "A")?.fieldBudgetWaiver?.token).toBe(token!);
    const build = JSON.parse(readFileSync(join(playDir(f, ref), "build.json"), "utf8"));
    const graph = gw("clay", "--client", "acme", "workflows", "graph", "get", build.workflowId, "--mode", "full");
    expect(graph.code).toBe(0);
    const nodes = JSON.parse(graph.out).nodes as Array<{ id: string; name: string; tools?: { inputMappingConfig: Record<string, unknown> }[]; incomingEdges: unknown[] }>;
    const write = nodes.find((n) => n.name === "Write to Audiences: held:pending_ae_review")!;
    const mapping = write.tools![0]!.inputMappingConfig;
    expect(mapping[`recordFields|${setup.fields["[GREENWARE] Play Status"]}`]).toEqual({ type: "static", value: "small:held:pending_ae_review" });
    expect(mapping["recordFields|selectedRecordFields"]).toMatchObject({ value: expect.arrayContaining(["audf_play", "audf_status", "audf_at", "audf_mode", "audf_receipt"]) });
    expect(nodes.find((n) => n.name === "Run output: held:pending_ae_review")?.incomingEdges).toEqual(expect.arrayContaining([
      expect.objectContaining({ isDefaultRoute: true }), expect.objectContaining({ sourceNode: write.id }),
    ]));
    gw("show", "small");
    expect(gw("approve", "small", "--gate", "B", "--accept-unverified", "Accepted without confirmation on real records: A2", "--ack-no-standards").code).toBe(0);
    expect(loadPlay(f, ref).status).toBe("done");
    expect(readEvents(f, ref).some((e) => e.data.confirmedBy)).toBe(false);
    expect(gw("action", "small", "--confirm", "--acknowledge-unowned", "audseg_closedwon45d", "--", "signals", "create", "--type", "JobChange", "--input", '{"entityType":"CONTACT","segmentIds":["audseg_closedwon45d"]}').out).toContain("Paused");
    const heldCleanup = gw("retire", "small", "--confirm");
    expect(heldCleanup.code).not.toBe(0);
    expect(heldCleanup.err).toContain("Unpublish workflow");
    expect(heldCleanup.err).toContain("No cleanup was performed");
  } finally {
    cleanup();
  }
}, 60_000);
