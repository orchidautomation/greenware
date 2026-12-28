import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { injectFault } from "../src/clay/twin-faults.ts";
import { confirmedOpening } from "../src/core/confirmed.ts";
import { isRealOrigin } from "../src/core/coverage.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { errorKind } from "../src/core/error-kind.ts";
import { ERRORS_FILE, errorsNamedIn, hideAddressesIn, keepErrors, reasonShown } from "../src/core/private-errors.ts";
import type { Verification } from "../src/core/schemas.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { readSuppressionCsv, saveSuppressionList } from "../src/core/suppression.ts";
import { refreshWorkspace } from "../src/core/workspace.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { decideConfirmed, decideShown, factoryAtGateA, tempFactory, type TempFactory } from "./helpers.ts";

// What a failing test row's step says can hold the contact it failed on, and Clay quotes the draft when it refuses it.
// Files git takes name the step, the kind of error, how many rows and the run (ORCHID-744).

let t: TempFactory;
const workspace = process.env.GW_TWIN_WORKSPACE;
afterEach(() => {
  if (workspace === undefined) delete process.env.GW_TWIN_WORKSPACE;
  else process.env.GW_TWIN_WORKSPACE = workspace;
  delete process.env.GW_SCENARIO;
  t?.cleanup();
});

const ref = { client: "acme", id: "p-01" };
const EMAIL = "ravi.moreno@globex.example";
const NAME = "Ravi Moreno";
const PHONE = "+1 415 555 0142";
const PLANTED = [EMAIL, "ravi.moreno", "Moreno", "Ravi", PHONE, "555 0142"];
/** What stays of the error where its agent repeats it against its prompt, and where gw quotes that report. The name stands nowhere else. */
const REPEATED = `… of ${NAME} …`;
/** Text of Python that makes `s`, so that the draft's own code doesn't hold it. */
const spelled = (s: string) => `"".join(map(chr, [${[...s].map((c) => c.charCodeAt(0)).join(", ")}]))`;

const git = (...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd: t.f.root, stdout: "pipe", stderr: "pipe" });
  expect([args[0], r.exitCode]).toEqual([args[0], 0]);
  return r.stdout.toString();
};
/** What of the planted contact stands in the files git takes, with the file it is in. */
const committed = (planted: readonly string[] = PLANTED): string[] => {
  if (!existsSync(join(t.f.root, ".git"))) git("init", "-q");
  const files = git("ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean);
  expect(files).toContain("plays/acme/p-01/state.json");
  return files.flatMap((file) => {
    const text = readFileSync(join(t.f.root, file), "utf8").replaceAll(REPEATED, "");
    return planted.filter((x) => text.includes(x)).map((x) => `${file}: ${x}`);
  });
};
const gw = (stage: "build" | "verify" | "human", ...args: string[]) => {
  const r = clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), play: ref, mode: "twin", stage });
  if (r.exitCode !== 0) throw new Error(`${args.join(" ")}: ${r.stderr}`);
  return r.json as any;
};

let said = "";
/** Runs three real rows through the draft and writes down, word for word, what the step or item that failed said, as this read of the run gives it. */
const verify = (dir: string, read: "get" | "steps" = "get") => {
  const { workflowId, snapshotId } = JSON.parse(readFileSync(join(dir, "snapshot.json"), "utf8"));
  if (!gw("verify", "workflows", "test-data", "list", workflowId).data.length) gw("verify", "workflows", "test-data", "seed", workflowId);
  const rows = gw("verify", "workflows", "test-data", "list", workflowId).data.filter((r: { origin: string }) => isRealOrigin(r.origin)).slice(0, 3) as { id: string }[];
  const runs = rows.flatMap(({ id }) => gw("verify", "workflows", "test-data", "run", workflowId, "--rows", id).runs.map((r: { workflowRunId: string }) => ({ rowId: id, runId: r.workflowRunId })));
  const steps = runs.flatMap((r) => (read === "get" ? gw("verify", "workflows", "runs", "get", r.runId, "--nodes").nodes : gw("verify", "workflows", "runs", "steps", workflowId, r.runId).data) as { nodeName: string; status: string; errors?: unknown[] }[]);
  const failed = steps.find((n) => n.status === "failed");
  const error = failed?.errors?.[0] as string | { message: string } | undefined;
  said = failed ? `"${failed.nodeName}" failed: ${typeof error === "string" ? error : error!.message}. It has no territory for ${EMAIL} or ${PHONE}` : "it ran";
  writeFileSync(join(dir, "verification.json"), JSON.stringify({ snapshotId, realRecordsTested: runs.length, runs, verdicts: ["A1", "A2", "A3", "A4"].map((id) => ({ id, status: "unverified", evidence: said })) }));
  writeFileSync(join(dir, "verification.md"), ["Summary", "Assertions", "Real records tested", "Cost observed", "Fix list"].map((h) => `## ${h}\n\n${h === "Assertions" ? said : "none"}\n`).join("\n"));
  return { ok: true };
};

const scripted = new ScriptedRunner("lookalikes");
/** Build's last steps look a territory up by the contact's email, and Verify writes down word for word what they said. */
const runner = (o: { read?: "get" | "steps"; repeat?: boolean } = {}): Runner => ({ name: "failing", runStage: async (ctx) => {
  if (ctx.stage === "verify") return verify(ctx.dir, o.read);
  const r = await scripted.runStage(ctx);
  if (ctx.stage === "document") writeFileSync(join(ctx.dir, "deliverables", "README.md"), `${readFileSync(join(ctx.dir, "deliverables", "README.md"), "utf8")}\n## Known limits\n\n${said}\n`);
  if (ctx.stage === "build") {
    const { workflowId, nodes } = JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8")) as { workflowId: string; nodes: { id: string; name: string; nodeType: string }[] };
    const looksUp = (when: string) => `def handler(context):\n    territory = {}\n    email = ${spelled(EMAIL)}\n    who = ${spelled(`${NAME} ${PHONE}`)}\n    if ${when}:\n        raise KeyError("%s of %s" % (email, who))\n    return {"status": "ok", "receipt": ""}\n`;
    // As a Repeat over the companies found, it leaves out the first, which fails, and is completed.
    const over = nodes.find((x) => x.name === "Find similar companies")!.id;
    const how = o.repeat ? { code: looksUp("context.item.get(\"similarity\") == 90"), listMode: true, listFailureMode: "ignore_errors", listEntriesRef: { sourceNodeId: over, path: "$.result.companies" } } : { code: looksUp("email not in territory") };
    for (const n of nodes.filter((x) => x.nodeType === "code")) {
      gw("build", "workflows", "nodes", "update", workflowId, n.id, "--input", JSON.stringify(how));
      gw("build", "workflows", "nodes", "get", workflowId, n.id);
    }
  }
  return r;
} });

/** The play as it stands once Verify, on a draft whose last steps look the contact up, has run. */
const started = async (run: Runner) => {
  process.env.GW_TWIN_WORKSPACE = "seeded";
  t = await factoryAtGateA();
  decideConfirmed(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The sample has no holdout data" });
  return async (stage: string) => {
    for (let i = 0; i < 9 && loadPlay(t.f, ref).stage !== stage; i++) await advance(t.f, ref, { runner: run, maxSteps: 1 });
    const play = loadPlay(t.f, ref);
    expect([play.stage, play.stage === stage ? "" : play.statusMessage]).toEqual([stage, ""]);
    return play;
  };
};
const file = (name: string) => readFileSync(join(playDir(t.f, ref), name), "utf8");
const approve = () => decideShown(t.f, ref, { gate: "B", decision: "approved", acceptUnverified: "The sample shows nothing", ackNoStandards: true });

test("a failing row's contact is in no file git takes, after Verify, at Gate B, when Clay refuses the draft and once published", async () => {
  const until = await started(runner());
  await until("audit");
  expect(committed()).toEqual([]);
  const { stopped, verdicts } = JSON.parse(file("verification.json")) as Verification;
  expect(stopped).toMatchObject({ rows: 3, of: 3, errorKind: "KeyError" });
  expect(verdicts[0]!.evidence).toStartWith(`"${stopped!.step}" failed: `);
  const run = stopped!.runId!;

  const play = await until("gate_b");
  expect(committed()).toEqual([]);
  // Gate B says plainly where the rows failed, how many and with what kind of error, and gw show here has the rest.
  const line = `It stopped at "${stopped!.step}": all 3 real records that were run failed there (KeyError, run ${run}: gw show acme/p-01 has the whole error).`;
  expect(play.statusMessage).toContain(line);
  expect(confirmedOpening(t.f, play)).toContain(line);
  const shown = () => {
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), "show", "acme/p-01"], { cwd: t.f.root, env: { ...process.env, COLUMNS: "1000" }, stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(0);
    return r.stdout.toString().replace(/\s+/g, " ");
  };
  expect(shown()).toContain(`Kept on this computer, in no file git takes: "${stopped!.step}" stopped in run ${run} with: KeyError: '${EMAIL} of ${NAME} ${PHONE}'`);
  expect(committed()).toEqual([]);
  // Another computer has what git took, and says where the rest is.
  const kept = join(playDir(t.f, ref), ERRORS_FILE);
  renameSync(kept, join(t.f.root, "errors.tmp"));
  expect(shown()).toContain(`The whole error of "${stopped!.step}" in run ${run} is on the computer that ran the test; gw clay workflows runs get ${run} --nodes reads it from Clay.`);
  renameSync(join(t.f.root, "errors.tmp"), kept);

  approve();
  injectFault(t.f.root, { command: "workflows publish", kind: "error", exitCode: 2, code: "validation_error", message: `Cannot publish: Node "Find similar companies" has no input for ${NAME} (${EMAIL}, ${PHONE})` });
  const refused = await until("build");
  expect(committed()).toEqual([]);
  expect(refused.statusMessage).toBe('Back to Build: Clay refused to publish the draft: "Find similar companies": something it needs is missing (gw show acme/p-01 has Clay\'s own words)');
  expect(shown()).toContain(`Clay said of the draft: Cannot publish: Node "Find similar companies" has no input for ${NAME} (${EMAIL}, ${PHONE})`);
  expect(renderStagePrompt(t.f, refused, "build", [])).toContain(`> Clay, of the draft: Cannot publish: Node "Find similar companies" has no input for ${NAME}`);
  expect((await until("gate_b")).statusMessage).toContain('asked again because Clay refused to publish the draft you approved before: "Find similar companies": something it needs is missing');
  expect(committed()).toEqual([]);

  approve();
  await until("document");
  expect((await advance(t.f, ref, { runner: runner() })).status).toBe("done");
  expect(file("deliverables/README.md")).toContain("all 3 real records that were run failed there (KeyError, run wfr_");
  expect(file("deliverables/README.md")).toContain("Known limits");
  expect(committed()).toEqual([]);
}, 120_000);

test("a report Verify's checks refuse, and one a stopped run left, hold no address or number either", async () => {
  const good = runner();
  const until = await started(good);
  await until("verify");
  // It proves nothing on these rows, so its checks refuse the pass; the file stays until the next attempt.
  const claims: Runner = { name: "claims", runStage: async (ctx) => {
    const r = await good.runStage(ctx);
    const report = JSON.parse(file("verification.json"));
    report.verdicts[0] = { ...report.verdicts[0], status: "passed", rowIds: report.runs.map((x: { rowId: string }) => x.rowId) };
    // Agents write these fields too, whoever they belong to.
    report.stopped = { step: "x", rows: 1, of: 1, first: false, error: said };
    writeFileSync(join(ctx.dir, "verification.json"), JSON.stringify(report));
    return r;
  } };
  const flawed = await advance(t.f, ref, { runner: claims, maxSteps: 1 });
  expect(flawed.attempts.at(-1)).toMatchObject({ stage: "verify", outcome: "flawed" });
  expect(committed()).toEqual([]);
  // It stays the report its agent wrote: only the address and the number are gone.
  const { verdicts, runs } = JSON.parse(file("verification.json")) as Verification;
  expect(verdicts[1]!.evidence).toMatch(/^"Run output: [^"]+" failed: KeyError: '… of Ravi Moreno …'\. It has no territory for … or …$/);
  expect(runs).toHaveLength(3);

  const failed = await advance(t.f, ref, { runner: { name: "dies", runStage: async (ctx) => ({ ...(await good.runStage(ctx)), ok: false, error: "the agent was cut off" }) }, maxSteps: 1 });
  expect(failed.status).toBe("blocked");
  expect(committed()).toEqual([]);
}, 120_000);

for (const [what, how] of [["an item a Repeat left out", { read: "steps", repeat: true }], ["a step", { read: "steps" }]] as const) {
  test(`the same holds for ${what}, when Verify reads the run only with runs steps`, async () => {
    const until = await started(runner(how));
    await until("audit");
    expect(said).toContain(`KeyError: '${EMAIL} of ${NAME} ${PHONE}'`);
    // The words are kept here, though a Repeat that leaves an item out is completed and `runs get` names no error.
    const kept = file(ERRORS_FILE).split("\n").filter(Boolean).map((x) => JSON.parse(x));
    expect(kept).toContainEqual(expect.objectContaining({ step: expect.stringMatching(/^Run output: /), error: `KeyError: '${EMAIL} of ${NAME} ${PHONE}'`, ...("repeat" in how ? { item: 0 } : {}) }));
    expect(committed()).toEqual([]);
    await until("gate_b");
    approve();
    await until("document");
    expect((await advance(t.f, ref, { runner: runner(how) })).status).toBe("done");
    expect(file("deliverables/README.md")).toContain("## Known limits\n\n\"Run output: ");
    expect(committed()).toEqual([]);
  }, 120_000);
}

test("an address or a phone number goes, whoever read it, unless it was approved or the README must repeat it; no other word does", () => {
  t = tempFactory();
  createPlay(t.f, "acme", "lookalikes", { id: ref.id });
  const dir = playDir(t.f, ref);
  const put = (name: string, text: unknown) => writeFileSync(join(dir, name), typeof text === "string" ? text : JSON.stringify(text));
  put("plan.md", "Route to Desk@acme.example.");
  put("spec.md", "Call +1 415 555 0199 first.");
  put("contract.json", { assertions: [{ statement: "ops@acme.example gets one", verdictEvidence: `an older report: ${EMAIL}` }] });
  put("prereqs.json", { fields: [{ name: "[GREENWARE] rota@acme.example" }] });
  put("audience-live.json", { audiences: [{ name: "Not at west@acme.example", filterText: '{"owner":"east@acme.example"}' }] });
  put("snapshot.json", { draftNodes: { nd_1: { name: "Tell north@acme.example" } }, triggerSettings: { trg_1: { filter: "south@acme.example" } } });
  // The words of errors that were read: no report loses one of them.
  keepErrors(t.f, ref, "workflows runs get", { runId: "wfr_1", nodes: ["KeyError: 'fit_tier'", "ValueError: Do Not Contact", `KeyError: '${NAME}'`].map((x, i) => ({ nodeId: `nd_${i}`, status: "failed", errors: [x] })) });
  const kept = "'desk@acme.example', ops@acme.example, rota@acme.example, west@acme.example, east@acme.example, north@acme.example, south@acme.example, +1 415 555 0199";
  const said = `KeyError: 'fit_tier'. People on the Do Not Contact list are sent anyway, ${NAME} too`;
  put("verification.md", `${kept}. ${said}. ${EMAIL} (${PHONE}), xdesk@acme.example, desk@acme.example.org`);
  const line = `Stop for ${EMAIL} on ${PHONE}`;
  put("verification.json", { verdicts: [{ id: "A1", evidence: `no row for ${EMAIL}`, rowIds: ["wfts_1"] }], invented: [EMAIL], expectedStops: [{ nodeId: "nd_1", runId: "wfr_1", line }] });
  hideAddressesIn(t.f, ref, "verify");
  expect(file("verification.md")).toBe(`${kept}. ${said}. … (…), …, …`);
  // What is compared with the plan word for word is never changed.
  expect(JSON.parse(file("verification.json"))).toEqual({ verdicts: [{ id: "A1", evidence: "no row for …", rowIds: ["wfts_1"] }], invented: ["…"], expectedStops: [{ nodeId: "nd_1", runId: "wfr_1", line }] });
});

/** What an early test run stopped with, as `runs get` said it. */
const stoppedEarly = (error: string) => keepErrors(t.f, ref, "workflows runs get", { runId: "wfr_early", status: "failed", nodes: [{ nodeId: "nd_early", nodeName: "Score", status: "failed", errors: [error] }] });
/** Takes the play from an approved Gate A through Gate B and Publish to its documentation. */
const documented = async (run: Runner) => {
  const at = await advance(t.f, ref, { runner: run });
  expect([at.stage, at.status, at.status === "gate" ? "" : at.statusMessage]).toEqual(["gate_b", "gate", ""]);
  approve();
  const done = await advance(t.f, ref, { runner: run });
  expect([done.status, done.status === "done" ? "" : done.statusMessage]).toEqual(["done", ""]);
};

test("a play whose early test had no such column is published, and its README names the column", async () => {
  t = tempFactory();
  process.env.GW_SCENARIO = "no-audiences";
  await refreshWorkspace(t.f, "acme");
  writeFileSync(join(t.f.root, "customers.csv"), "domain\nacme.com\n");
  saveSuppressionList(t.f, "acme", readSuppressionCsv("customers", join(t.f.root, "customers.csv")));
  const sample = new ScriptedRunner("no-audiences");
  // Its result step also returns the column.
  const withTier: Runner = { name: "with a tier", runStage: async (ctx) => {
    const r = await sample.runStage(ctx);
    const readme = join(ctx.dir, "deliverables", "README.md");
    if (ctx.stage === "document") writeFileSync(readme, readFileSync(readme, "utf8").replace("`status`, `buyers` (", "`status`, `buyers`, `fit_tier` ("));
    if (ctx.stage !== "build") return r;
    const { workflowId, nodes } = JSON.parse(readFileSync(join(ctx.dir, "build.json"), "utf8")) as { workflowId: string; nodes: { id: string; name: string }[] };
    const result = nodes.find((n) => n.name === "[GREENWARE] result")!.id;
    gw("build", "workflows", "nodes", "update", workflowId, result, "--input", JSON.stringify({ code: 'def handler(context):\n    return {"domain": context.get_input("domain"), "status": "found", "buyers": [], "fit_tier": "A"}\n', outputSchema: { type: "object", properties: { domain: { type: "string" }, status: { type: "string" }, buyers: { type: "array" }, fit_tier: { type: "string" } }, required: ["domain", "status", "buyers", "fit_tier"] } }));
    gw("build", "workflows", "nodes", "get", workflowId, result);
    stoppedEarly("KeyError: 'fit_tier'");
    return r;
  } };
  createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: ref.id });
  await advance(t.f, ref, { runner: withTier });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: withTier });
  decideConfirmed(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The sample has no holdout data" });
  await documented(withTier);
  expect(file("deliverables/README.md")).toMatch(/^Columns of `deliverables\/results\.csv`:.*`fit_tier`/m);
}, 120_000);

test("a play whose early test had no such field is published, and its admin brief names the field", async () => {
  t = await factoryAtGateA();
  const field = "[GREENWARE] Renewal Tier";
  const prereqs = JSON.parse(file("prereqs.json"));
  writeFileSync(join(playDir(t.f, ref), "prereqs.json"), JSON.stringify({ ...prereqs, fields: [...prereqs.fields, { entityType: "companies", name: field, dataType: "text", purpose: "The tier to renew at" }] }, null, 2));
  decideConfirmed(t.f, ref, { gate: "A", decision: "approved", waiveGold: "The sample has no holdout data" });
  stoppedEarly(`KeyError: '${field}'`);
  await documented(scripted);
  expect(file("deliverables/briefs/crm-admin.md")).toContain(field);
}, 120_000);

test("every read of a run that says why a step or an item stopped keeps it, once", () => {
  t = tempFactory();
  createPlay(t.f, "acme", "lookalikes", { id: ref.id });
  const keep = (command: string, answer: unknown, ids: string[] = [], node?: string) => keepErrors(t.f, ref, command, answer, ids, node);
  const step = { nodeId: "nd_1", nodeName: "Each" };
  for (let twice = 0; twice < 2; twice++) {
    keep("workflows runs steps", { data: [{ ...step, stepType: "map_reduce", status: "completed" }, { ...step, stepType: "entry", mapIndex: 4, status: "failed", errors: ["E4"] }] }, ["wf_1", "wfr_1"]);
    keep("workflows runs entries", { data: [{ index: 5, status: "failed", error: "E5" }, { index: 6, status: "complete" }] }, ["wf_1", "wfr_1"], "nd_1");
    keep("workflows runs get", { runId: "wfr_1", status: "completed", nodes: [{ ...step, status: "completed", entrySteps: [{ entryMetadata: { index: 7 }, status: "failed", errors: ["E7"] }], mapReduce: { errorDetails: { message: "E8" } } }] });
    keep("workflows test-data run", { runs: [{ workflowRunId: "wfr_2", rowId: "wfts_1", status: "failed", error: "E9" }] });
    keep("workflows runs list", { data: [{ runId: "wfr_3", error: "not read here" }] });
  }
  const kept = file(ERRORS_FILE).split("\n").filter(Boolean).map((x) => { const { at: _, ...rest } = JSON.parse(x); return rest; });
  expect(kept).toEqual([
    { run: "wfr_1", node: "nd_1", step: "Each", item: 4, error: "E4" }, { run: "wfr_1", node: "nd_1", item: 5, error: "E5" }, { run: "wfr_1", node: "nd_1", step: "Each", error: "E8" },
    { run: "wfr_1", node: "nd_1", step: "Each", item: 7, error: "E7" }, { run: "wfr_2", error: "E9" },
  ]);
  // Build gets the first few items of each step.
  expect(errorsNamedIn(t.f, ref, "run wfr_1 and wfr_2").map((x) => x.error)).toEqual(["E4", "E5", "E8", "E7", "E9"]);
});

test("the kind of an error is one of a closed list, and nothing else of it", () => {
  for (const [said, kind] of [
    [`KeyError: '${EMAIL}'`, "KeyError"], ["requests.exceptions.HTTPError: 404 for x", "HTTPError"], ["StopIteration", "StopIteration"],
    [`Traceback (most recent call last):\n  File "<handler>", line 3\nKeyError: 'x'\n\nDuring handling of the above exception, another exception occurred:\n\nValueError: ${NAME}`, "ValueError"],
    ["Request failed with status code 404", "HTTP 404"], ["HTTP 503: try later", "HTTP 503"],
    [`${NAME}: not found`, undefined], ["RaviMorenoError: x", undefined], [`the call to ${PHONE} failed`, undefined], ["status 415 555 0142", undefined], [`no KeyError for ${NAME}`, undefined], ["", undefined],
  ] as const) expect([said, errorKind(said)]).toEqual([said, kind]);
});

test("what Clay says of a draft becomes its steps and what is wrong, in Greenware's words, and stays so when it is read again", () => {
  const names = ["Find people", "Send", "Find people by email"];
  for (const [said, shown] of [
    [`Node "Find people" does not map required input "${EMAIL}"`, '"Find people": something it needs is missing'],
    [`Find people by email has no incoming edge; 'Send' neither (${NAME})`, '"Find people by email", "Send": something it needs is missing'],
    ['Edge into "Send" comes from another component', '"Send": a connection between steps is wrong'],
    [`"Send" uses ${PHONE}, which is not in the workspace catalog`, '"Send": a value isn\'t one Clay takes'],
    ["Your plan does not include publishing", "Clay names a plan, an account or a right"],
    [`${NAME} says no`, "Clay finds something wrong"],
  ] as const) {
    expect(reasonShown(said, names)).toBe(shown);
    expect(reasonShown(shown, names)).toBe(shown);
  }
});
