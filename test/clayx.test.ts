import { ledgerPath } from "../src/core/ledger.ts";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classify } from "../src/clay/classes.ts";
import {
  type ClayCallResult,
  clayx,
  clayxReads,
  clayPinProblem,
  clampWait,
  definitelyNotAccepted,
  extractTestRuns,
  commandTimeoutMs,
  EXIT_BUDGET,
  EXIT_DENIED,
  EXIT_TIMEOUT,
  EXIT_TWIN_UNSUPPORTED,
  EXIT_WORKSPACE,
  factoryAudiences,
  permittedStages,
  readRetry,
} from "../src/clay/clayx.ts";
import { ClayTargetError, renderClayTargetError, resolveClayTarget, splitClientFlag } from "../src/clay/target.ts";
import { bunProcess } from "../src/cli/drive.ts";
import { stageEnv } from "../src/core/engine.ts";
import { addClient, clientDir, loadClient } from "../src/core/factory.ts";
import known from "../src/clay/commands.json" with { type: "json" };
import { signRecord } from "../src/core/integrity.ts";
import { loadResources } from "../src/clay/resources.ts";
import { manageTestData } from "../src/core/test-data.ts";
import { createPlay, loadPlay, playDir, readEvents, savePlay } from "../src/core/play.ts";
import { STAGES } from "../src/core/schemas.ts";
import { readMeter } from "../src/core/meter.ts";
import { CLAY_VERSION_LINE, fakeClayBin, type TempFactory, tempFactory, callRecord, metered } from "./helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

let t: TempFactory;
afterEach(() => t?.cleanup());

/** The `{"error":{…}}` line clayx writes on stderr. */
function errorOf(r: { stderr: string }): { code: string; message: string; details?: Record<string, any> } {
  return (JSON.parse(r.stderr.trim()) as { error: { code: string; message: string; details?: Record<string, any> } }).error;
}

describe("classify (fails closed)", () => {
  const cases: Array<[string, string]> = [
    ["whoami", "read"],
    ["workflows actions list", "read"],
    ["workflows get wf_abc123", "read"],
    ["workflows estimate-credits wf_1", "read"],
    ["sequences list", "read"],
    ["workflows create --name X", "build"],
    ["workflows nodes update wf_1 n_1 --input {}", "build"],
    ["workflows snapshots restore wf_1 snap_1", "build"],
    ["workflows runs test wf_1", "spend"],
    ["workflows test-data run wf_1", "spend"],
    ["routines runs start function:t_1", "spend"],
    ["workflows publish wf_1", "gated"],
    ["workflows groups publish-as-function wf_1 g_1", "gated"],
    ["approvals approve req_1", "gated"],
    ["sequences update seq_1", "gated"],
    ["credits top-up once", "never"],
    ["api-keys create", "never"],
    ["login", "never"],
    ["workspaces switch ws_2", "never"],
    ["frobnicate everything", "gated"],
    // Regressions from the first live run: free-text args are not subcommands; listing connections is a read.
    ["workflows actions search salesforce --limit 10", "read"],
    ["workflows actions search send data to CRM", "read"],
    ["app-accounts list", "read"],
    ["audiences records search-count --audience-id seg_1", "read"],
    // Saved segments are free list-building; archiving and schema changes stay gated.
    ["audiences create --entity-type companies --name X --filter {}", "segment"],
    ["audiences update audseg_1 --name X", "segment"],
    ["audiences archive audseg_1", "gated"],
    ["audiences fields create --name X", "schema"],
    ["audiences fields update audf_1 --name X", "gated"],
    ["audiences fields delete audf_1", "gated"],
    ["audiences list --entity-type companies", "read"],
    // Security review 2026-11-27: "--" can hide the real subcommand from the path; publishing a function
    // is gated wherever its words appear.
    ["workflows groups -- publish-as-function wf_x grp_y", "gated"],
    ["workflows groups publish-as-function wf_x grp_y", "gated"],
    ["sequences steps -- edit seq_1", "gated"],
    ["workflows -- publish wf_1", "gated"],
    ["workflows groups create wf_1 --node-ids n1", "build"],
    ["workflows groups add-nodes wf_1 g_1", "build"],
    // Typos and bare groups stay fail-closed (refused as unknown_command by clayx).
    ["workflow list", "gated"],
    ["workflows lst", "gated"],
    ["workflows", "gated"],
    ["credits top-up oncee", "never"], // a typo under a never family stays never
    // GREE-16 #20: reads that sat under build or gated families, and a link that starts no run.
    ["workflows views list wf_1", "read"],
    ["workflows views get wf_1 v_1", "read"],
    ["workflows views create wf_1 --name X", "build"],
    ["audiences fields segments fld_1 --entity-type people", "read"],
    ["app-accounts resources aa_1", "read"],
    ["ad-syncs get-by-source --source-id audseg_1 --entity-type people", "read"],
    ["ad-syncs pause sync_1", "gated"],
    ["workflows triggers update trg_1 --input {\"status\":\"live\"}", "gated"],
    ["workflows triggers update trg_1 --input {\"skipWhileRunsActive\":true}", "build"],
    ["workflows triggers update trg_1 --input {\"skipWhileRunsActive\":true} --input {\"status\":\"live\"}", "gated"],
    ["workflows triggers update trg_1 --input {\"status\":\"live\"} --input {\"skipWhileRunsActive\":true}", "gated"],
    ["workflows triggers update trg_1 --input {\"batchProcessing\":null} --resume-paused-runs", "gated"],
    ["workflows triggers csv upload trg_1 --file leads.csv", "build"],
    ["workflows triggers csv remove trg_1", "build"],
    ["workflows triggers csv run trg_1", "spend"],
  ];
  for (const [cmd, cls] of cases) {
    test(`clay ${cmd} → ${cls}`, () => expect(classify(cmd.split(" ")).cls).toBe(cls as never));
  }
});

/** The Clay CLI's flags that any command takes, each as separate words and joined. */
const GLOBAL_FLAGS = [["--intent", "x"], ["--intent=x"], ["--approval", "aar_1"], ["--approval=aar_1"], ["--version"], ["-v"]];

describe("a flag between a command group and its subcommand", () => {
  test("every catalog command, with every global flag between any two of its words, keeps its class or is refused", () => {
    let checked = 0;
    const loose: string[] = [];
    for (const command of known.commands) {
      const words = command.split(" ");
      const plain = classify(words);
      for (let at = 1; at < words.length; at++) {
        for (const flag of GLOBAL_FLAGS) {
          checked++;
          const c = classify([...words.slice(0, at), ...flag, ...words.slice(at)]);
          if (!c.unknown && c.cls !== plain.cls) loose.push(`${command} with ${flag.join(" ")} after word ${at}: ${c.cls}, plain ${plain.cls}`);
          if (plain.cls === "never" && c.cls !== "never") loose.push(`${command} with ${flag.join(" ")} after word ${at}: ${c.cls}, plain never`);
        }
      }
    }
    expect(loose).toEqual([]);
    expect(checked).toBeGreaterThan(2000);
  });

  test("the commands Greenware never runs stay never, and a gated one is no longer a read", () => {
    for (const args of [["sequences", "--intent", "x", "launch"], ["credits", "--intent", "x", "top-up"], ["workspaces", "--intent=x", "switch", "ws_2"], ["approvals", "tier", "--intent", "x", "set"], ["approvals", "--intent", "x", "tier", "set"]]) {
      expect([args.join(" "), classify(args).cls]).toEqual([args.join(" "), "never"]);
    }
    expect(classify(["sequences", "steps", "edit", "st_1"]).cls).toBe("gated");
    expect(classify(["sequences", "steps", "--intent", "x", "edit", "st_1"])).toMatchObject({ unknown: true, misplacedFlag: "--intent" });
  });

  test("an empty word after a group is refused like any other word that isn't its subcommand", () => {
    expect(classify(["sequences", "steps", "", "edit", "st_1"])).toMatchObject({ cls: "gated", unknown: true });
  });

  test("flags, ids and values after a complete command, and help on a group, classify as before", () => {
    for (const [args, cls] of [
      [["workflows", "list", "--intent", "x"], "read"],
      [["workflows", "runs", "get", "run_1", "--intent=x"], "read"],
      [["workflows", "nodes", "update", "wf_1", "n_1", "--input", "{}", "--intent", "x"], "build"],
      [["workflows", "nodes", "update", "--input", "{}", "wf_1", "n_1"], "build"],
      [["workflows", "runs", "test", "wf_1", "--wait"], "spend"],
      [["sequences", "launch", "--intent", "x"], "never"],
    ] as const) {
      const c = classify([...args]);
      expect([args.join(" "), c.cls, c.unknown]).toEqual([args.join(" "), cls, undefined]);
    }
    for (const args of [["workflows", "--help"], ["sequences", "steps", "-h"], ["workflows", "--intent", "x", "--help"]]) expect(classify(args)).toMatchObject({ cls: "read", help: true });
  });

  test("clayx calls nothing for any of them, in every stage, and says where the flag goes", () => {
    t = tempFactory();
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, "");
    try {
      const client = loadClient(t.f, "acme");
      const play = createPlay(t.f, "acme", "lookalikes");
      const hidden = [
        ["sequences", "steps", "--intent", "x", "edit", "st_1"],
        ["sequences", "steps", "--intent=x", "edit", "st_1"],
        ["sequences", "--intent", "x", "launch", "seq_1"],
        ["credits", "--intent", "x", "top-up"],
        ["workspaces", "--intent", "x", "switch", "ws_2"],
        ["approvals", "tier", "--intent", "x", "set"],
        ["workflows", "--intent", "x", "publish", "wf_1"],
        ["sequences", "steps", "--approval", "aar_1", "edit", "st_1"],
        ["sequences", "steps", "--", "edit", "st_1"],
        ["sequences", "--", "launch", "seq_1"],
      ];
      for (const stage of [...STAGES, "human"] as const) {
        for (const args of hidden) {
          const r = clayx(args, { factory: t.f, client, stage, play, mode: "live" });
          expect([stage, args.join(" "), r.exitCode]).toEqual([stage, args.join(" "), EXIT_DENIED]);
        }
      }
      expect(existsSync(join(t.f.root, "clay-calls.txt"))).toBe(false);
      const e = errorOf(clayx(hidden[0]!, { factory: t.f, client, stage: "research", play, mode: "live" }));
      expect(e).toMatchObject({ code: "unknown_command", details: { retryable: true, permittedStages: [] } });
      expect(e.message).toBe("`clay sequences steps --intent` is not a Clay command: flags go after the full command, as in `clay sequences steps <subcommand> --intent …`");
      expect(e.details!.subcommands).toContain("edit");
      // The same words in the right order do reach Clay, so the fake above would have recorded a call.
      expect(clayx(["sequences", "steps", "spam-check", "st_1", "--intent", "x"], { factory: t.f, client, stage: "research", play, mode: "live" }).exitCode).toBe(0);
      expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8")).toContain("sequences steps spam-check st_1 --intent x");
    } finally {
      delete process.env.GW_CLAY_BIN;
    }
  });

  test("a flag before the whole command only ever runs Clay's help", () => {
    t = tempFactory();
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, "");
    try {
      for (const args of [["--intent", "x", "sequences", "launch", "seq_1"], ["--intent=x", "workflows", "create", "--name", "y"], ["--approval", "aar_1", "credits", "top-up"]]) {
        rmSync(join(t.f.root, "clay-calls.txt"), { force: true });
        clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage: "human", mode: "live" });
        const calls = existsSync(join(t.f.root, "clay-calls.txt")) ? readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").trim().split("\n") : [];
        expect([args.join(" "), calls.filter((c) => c !== "whoami" && c !== "--help")]).toEqual([args.join(" "), []]);
      }
    } finally {
      delete process.env.GW_CLAY_BIN;
    }
  });
});

describe("a tsconfig.json or jsconfig.json in the play folder", () => {
  const withClay = async (run: (calls: () => string[]) => unknown) => {
    t = tempFactory();
    const log = join(t.f.root, "clay-starts.txt");
    // Records every start, the version check included (fakeClayBin leaves that one out).
    process.env.GW_CLAY_BIN = join(t.f.root, "recording-clay");
    writeFileSync(process.env.GW_CLAY_BIN, `#!/bin/sh\necho "$*" >> '${log}'\n[ "$1" = --version ] && { echo ${known.version}; exit 0; }\necho '{"workspace":{"id":"ws_demo"},"data":[]}'\n`, { mode: 0o755 });
    try {
      await run(() => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []));
    } finally {
      delete process.env.GW_CLAY_BIN;
    }
  };

  for (const name of ["tsconfig.json", "jsconfig.json", "TSCONFIG.json", "dangling link"]) {
    test(`${name}: clayx starts no Clay for a stage, the engine or a bulk read, and names the file`, () => withClay(async (calls) => {
      const play = createPlay(t.f, "acme", "lookalikes");
      const file = join(playDir(t.f, play), name === "dangling link" ? "tsconfig.json" : name);
      if (name === "dangling link") symlinkSync("nowhere", file);
      else writeFileSync(file, "{}");
      const o = { factory: t.f, client: loadClient(t.f, "acme"), play, mode: "live" as const };
      for (const r of [
        ...(["research", "plan", "gate_a", "build", "verify", "publish"] as const).map((stage) => clayx(["workflows", "list"], { ...o, stage })),
        clayx(["workflows", "create", "--help"], { ...o, stage: "build" }),
        clayx(["workflows", "create", "--name", "x"], { ...o, stage: "build" }),
        ...(await clayxReads([["workflows", "list"], ["users", "list"]], { ...o, stage: "research" })),
      ]) {
        expect(r.exitCode).toBe(EXIT_DENIED);
        expect(errorOf(r)).toMatchObject({ code: "play_folder_config", details: { retryable: false } });
        expect(errorOf(r).message).toContain(`Delete ${file},`);
        expect(definitelyNotAccepted(r)).toBe(true);
      }
      expect(calls()).toEqual([]);
      rmSync(file);
      expect(clayx(["workflows", "list"], { ...o, stage: "research" }).exitCode).toBe(0);
      expect(calls()).toContain("workflows list");
    }));
  }

  test("a person's call is refused when gw itself runs in the play folder or below it; the engine's version check runs elsewhere", () => withClay((calls) => {
    const play = createPlay(t.f, "acme", "lookalikes");
    const dir = playDir(t.f, play);
    mkdirSync(join(dir, "build", "deep"), { recursive: true });
    writeFileSync(join(dir, "build", "tsconfig.json"), "{}");
    const cwd = process.cwd();
    try {
      process.chdir(join(dir, "build", "deep"));
      expect(errorOf(clayx(["workflows", "list"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "human", mode: "live" })).code).toBe("play_folder_config");
      expect(calls()).toEqual([]);
      expect(clayPinProblem()).toBeNull();
      expect(calls()).toEqual(["--version"]);
    } finally {
      process.chdir(cwd);
    }
  }));

  test("a factory kept inside a TypeScript project still works", () => withClay((calls) => {
    const play = createPlay(t.f, "acme", "lookalikes");
    for (const at of [t.f.root, join(t.f.root, "plays"), join(t.f.root, "plays", "acme")]) writeFileSync(join(at, "tsconfig.json"), "{}");
    writeFileSync(join(t.f.root, "state.json"), '{"version":4}'); // another tool's state file
    expect(clayx(["workflows", "list"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "research", play, mode: "live" }).exitCode).toBe(0);
    expect(calls()).toContain("workflows list");
  }));

  test("--output can't write either file or a factory.yaml, in any letter case, anywhere in the play folder", () => withClay((calls) => {
    const play = createPlay(t.f, "acme", "lookalikes");
    mkdirSync(join(playDir(t.f, play), "build"));
    for (const out of ["tsconfig.json", "jsconfig.json", "TSCONFIG.JSON", "build/JsConfig.json", "build/new/tsconfig.json", "tscon\uFB01g.json", "factory.yaml", "build/Factory.yaml"]) {
      const r = clayx(["workflows", "runs", "export", "get", "exp_1", "--output", out], { factory: t.f, client: loadClient(t.f, "acme"), stage: "verify", play, mode: "live" });
      expect([out, errorOf(r).code]).toEqual([out, "output_protected"]);
    }
    expect(calls()).toEqual([]);
  }));
});

test("a relative GW_CLAY_BIN is one program: the version check, a call, a bulk read, a stage and a background run agree", async () => {
  t = tempFactory();
  const cwd = process.cwd();
  const saved = process.env.GW_CLAY_BIN;
  const log = join(t.f.root, "clay-starts.txt");
  const play = createPlay(t.f, "acme", "lookalikes");
  const here = join(t.f.root, "here");
  // The same relative path leads to another program from the folder the calls start in.
  for (const [at, name] of [[here, "mine"], [playDir(t.f, play), "other"], [t.f.root, "other"]] as const) {
    mkdirSync(join(at, "tools"), { recursive: true });
    writeFileSync(join(at, "tools", "clay"), `#!/bin/sh\necho "${name} $1" >> '${log}'\n[ "$1" = --version ] && { echo ${known.version}; exit 0; }\necho '{"workspace":{"id":"ws_demo"},"data":[]}'\n`, { mode: 0o755 });
  }
  const calls = () => readFileSync(log, "utf8").trim().split("\n");
  try {
    process.chdir(here);
    process.env.GW_CLAY_BIN = "tools/clay";
    const o = { factory: t.f, client: loadClient(t.f, "acme"), play, stage: "build" as const, mode: "live" as const };
    expect(clayPinProblem()).toBeNull();
    expect(clayx(["workflows", "list"], o).exitCode).toBe(0);
    expect((await clayxReads([["workflows", "list"], ["users", "list"]], { ...o, stage: "research" })).map((r) => r.exitCode)).toEqual([0, 0]);
    expect(calls()).toContain("mine --version");
    expect(calls()).toContain("mine users");
    expect(calls().filter((c) => !c.startsWith("mine "))).toEqual([]);
    // Both start in another folder, so they get the program's full path.
    const bin = join(process.cwd(), "tools", "clay");
    expect(stageEnv(t.f, loadPlay(t.f, play)).GW_CLAY_BIN).toBe(bin);
    expect(bunProcess(t.f, []).env.GW_CLAY_BIN).toBe(bin);
    process.env.GW_CLAY_BIN = "clay"; // a name is looked up in PATH, wherever it runs
    expect(stageEnv(t.f, loadPlay(t.f, play)).GW_CLAY_BIN).toBe("clay");
    delete process.env.GW_CLAY_BIN;
    expect(stageEnv(t.f, loadPlay(t.f, play)).GW_CLAY_BIN).toBeUndefined();
  } finally {
    process.chdir(cwd);
    if (saved === undefined) delete process.env.GW_CLAY_BIN;
    else process.env.GW_CLAY_BIN = saved;
  }
});

describe("clayx", () => {
  test("test run receipts normalize Clay workflow and legacy function response shapes", () => {
    expect(extractTestRuns({ result: { status: 200, body: { runs: [{ rowId: "wfts_2", workflowRunId: "wfr_2" }], failedRowIds: [] } } }))
      .toEqual([{ rowId: "wfts_2", runId: "wfr_2" }]);
    expect(extractTestRuns({ result: { status: 200, body: { data: [{ row: { id: "wfts_legacy" }, run: { id: "wfr_legacy" } }] } } }))
      .toEqual([{ rowId: "wfts_legacy", runId: "wfr_legacy" }]);
    expect(extractTestRuns({ data: [{ row: { id: "wfts_1" }, run: { id: "wfr_1" } }] }))
      .toEqual([{ rowId: "wfts_1", runId: "wfr_1" }]);
    // A workflow-level receipt carries a run and no row: metering must still count it.
    expect(extractTestRuns({ runs: [{ workflowRunId: "wfr_rowless" }] }))
      .toEqual([{ rowId: null, runId: "wfr_rowless" }]);
    // Each run is counted once, whatever shape repeats it.
    expect(extractTestRuns({ runs: [{ rowId: "wfts_2", workflowRunId: "wfr_2" }, { workflowRunId: "wfr_2" }] }))
      .toEqual([{ rowId: "wfts_2", runId: "wfr_2" }]);
  });

  test("AC4: the Plan stage may not create a workflow (denied, logged in the ledger)", () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes");
    const r = clayx(["workflows", "create", "--name", "x"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "plan", play, mode: "twin" });
    expect(r.exitCode).toBe(EXIT_DENIED);
    expect(r.stderr).toContain("stage_permission_denied");
    const ledger = readFileSync(join(clientDir(t.f, "acme"), "ledger.jsonl"), "utf8").trim().split("\n").filter(callRecord).map((l) => JSON.parse(l));
    expect(ledger.at(-1)).toMatchObject({ stage: "plan", class: "build", exitCode: EXIT_DENIED });
    expect(readEvents(t.f, play).some((e) => e.type === "clay.call")).toBe(true);
  });

  test("reads work in research and return the twin recording", () => {
    t = tempFactory();
    const r = clayx(["workflows", "actions", "list"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "research", mode: "twin" });
    expect(r.exitCode).toBe(0);
    expect((r.json as { data: unknown[] }).data.length).toBeGreaterThan(0);
  });

  test("'never' commands are refused even in Build", () => {
    t = tempFactory();
    const r = clayx(["credits", "top-up", "once"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "build", mode: "twin" });
    expect(r.exitCode).toBe(EXIT_DENIED);
  });

  describe("audiences (list building)", () => {
    const create = (name: string) => ["audiences", "create", "--entity-type", "companies", "--name", name, "--filter", '{"type":"GroupOp","combinationMode":"And","items":[]}'];

    test("a human may save a [GREENWARE] audience; the factory records it as its own", () => {
      t = tempFactory();
      const client = loadClient(t.f, "acme");
      const r = clayx(create("[GREENWARE] Closed-won companies, last 12 months"), { factory: t.f, client, stage: "human", mode: "twin" });
      expect(r.exitCode).toBe(0);
      expect(factoryAudiences(t.f, client)).toMatchObject([{ id: "audseg_twin1", entityType: "companies", stage: "human", play: null }]);
    });

    test("an audience without the [GREENWARE] prefix is refused before Clay is called", () => {
      t = tempFactory();
      const client = loadClient(t.f, "acme");
      const r = clayx(create("Customers"), { factory: t.f, client, stage: "human", mode: "twin" });
      expect(r.exitCode).toBe(EXIT_DENIED);
      expect(r.stderr).toContain("segment_denied");
      expect(factoryAudiences(t.f, client)).toEqual([]);
      // --name=value spelling is checked the same way.
      expect(clayx(["audiences", "create", "--entity-type=companies", "--name=Customers"], { factory: t.f, client, stage: "human", mode: "twin" }).exitCode).toBe(EXIT_DENIED);
    });

    test("only audiences the factory created may be updated, and they keep the prefix", () => {
      t = tempFactory();
      const client = loadClient(t.f, "acme");
      const o = { factory: t.f, client, stage: "build" as const, mode: "twin" as const };
      // Someone else's audience in the workspace.
      expect(clayx(["audiences", "update", "audseg_closedwon45d", "--description", "x"], o).exitCode).toBe(EXIT_DENIED);
      expect(clayx(create("[GREENWARE] Seeds"), o).exitCode).toBe(0);
      expect(clayx(["audiences", "update", "audseg_twin1", "--description", "updated"], o).exitCode).toBe(0);
      expect(clayx(["audiences", "update", "audseg_twin1", "--name", "Seeds"], o).exitCode).toBe(EXIT_DENIED);
    });

    test("a stage may only update its own play's audiences; a person may update any factory audience", () => {
      t = tempFactory();
      const client = loadClient(t.f, "acme");
      const p1 = createPlay(t.f, "acme", "play one", { id: "p1" });
      const p2 = createPlay(t.f, "acme", "play two", { id: "p2" });
      expect(clayx(create("[GREENWARE] p1: suppression"), { factory: t.f, client, stage: "build", play: p1, mode: "twin" }).exitCode).toBe(0);
      const upd = ["audiences", "update", "audseg_twin1", "--filter", JSON.stringify({ type: "GroupOp", combinationMode: "And", items: [] })];
      const other = clayx(upd, { factory: t.f, client, stage: "build", play: p2, mode: "twin" });
      expect(other.exitCode).toBe(EXIT_DENIED);
      expect(other.stderr).toContain("belongs to acme/p1");
      expect(clayx(upd, { factory: t.f, client, stage: "build", play: p1, mode: "twin" }).exitCode).toBe(0);
      expect(clayx(upd, { factory: t.f, client, stage: "human", mode: "twin", audienceChecked: true }).exitCode).toBe(0);
    });

    test("pre-approval stages cannot save audiences; Gate A can", () => {
      t = tempFactory();
      const client = loadClient(t.f, "acme");
      for (const stage of ["decompose", "clarify", "research", "spec", "plan", "audit"] as const) {
        expect(clayx(create("[GREENWARE] X"), { factory: t.f, client, stage, mode: "twin" }).exitCode).toBe(EXIT_DENIED);
      }
      expect(clayx(create("[GREENWARE] X"), { factory: t.f, client, stage: "gate_a", mode: "twin" }).exitCode).toBe(0);
    });

    test("saving an audience needs a pinned workspace", () => {
      t = tempFactory({ workspaceId: null });
      const r = clayx(create("[GREENWARE] X"), { factory: t.f, client: loadClient(t.f, "acme"), stage: "human", mode: "twin" });
      expect(r.exitCode).toBe(EXIT_WORKSPACE);
    });
  });

  describe("resource registry", () => {
    test("adding a [GREENWARE] field is a schema change people and an approved Gate A may make; stages may not", () => {
      t = tempFactory();
      const client = loadClient(t.f, "acme");
      const field = (name: string) => ["audiences", "fields", "create", "--entity-type", "people", "--name", name, "--data-type", "text"];
      expect(clayx(field("Outcome"), { factory: t.f, client, stage: "human", mode: "twin" }).stderr).toContain("segment_denied");
      expect(clayx(field("[GREENWARE] Play Outcome"), { factory: t.f, client, stage: "build", mode: "twin" }).exitCode).toBe(EXIT_DENIED);
      expect(clayx(field("[GREENWARE] Play Outcome"), { factory: t.f, client, stage: "gate_a", mode: "twin" }).exitCode).toBe(0);
      expect(loadResources(t.f, client)).toMatchObject([{ kind: "field", id: "audf_twin_new", name: "[GREENWARE] Play Outcome", entityType: "people", dataType: "text", stage: "gate_a" }]);
    });

    test("workflows the factory creates are recorded; the S8 audiences.json is migrated on first read", () => {
      t = tempFactory();
      const client = loadClient(t.f, "acme");
      writeFileSync(join(clientDir(t.f, "acme"), "audiences.json"), JSON.stringify({ audiences: [{ id: "audseg_old", name: "[GREENWARE] Old", createdAt: "x", stage: "human", play: null }] }));
      clayx(["workflows", "create", "--name", "[GREENWARE] X"], { factory: t.f, client, stage: "build", mode: "twin" });
      const all = loadResources(t.f, client);
      expect(all.map((r) => r.kind).sort()).toEqual(["audience", "workflow"]);
      expect(existsSync(join(clientDir(t.f, "acme"), "audiences.json"))).toBe(false);
      expect(factoryAudiences(t.f, client).map((a) => a.id)).toEqual(["audseg_old"]);
    });
  });

  test("a human at the terminal cannot build", () => {
    t = tempFactory();
    const r = clayx(["workflows", "create", "--name", "Test workflow"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "human", mode: "twin" });
    expect(r.exitCode).toBe(EXIT_DENIED);
  });

  test("AC3: a login that resolves to another workspace stops every call", () => {
    t = tempFactory({ workspaceId: "ws_someone_else" });
    const r = clayx(["workflows", "actions", "list"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "research", mode: "twin" });
    expect(r.exitCode).toBe(EXIT_WORKSPACE);
    expect(r.stderr).toContain("workspace_mismatch");
    expect(r.stdout).toBe("");
  });

  test("non-read commands require a pinned workspace", () => {
    t = tempFactory({ workspaceId: null });
    const r = clayx(["workflows", "create", "--name", "Test workflow"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "build", mode: "twin" });
    expect(r.exitCode).toBe(EXIT_WORKSPACE);
    expect(r.stderr).toContain("workspace_unpinned");
  });

  test("AC6: graph validate exiting 0 with valid=false becomes a real failure", () => {
    t = tempFactory();
    const o = { factory: t.f, client: loadClient(t.f, "acme"), stage: "build" as const, mode: "twin" as const };
    const wf = (clayx(["workflows", "create", "--name", "x"], o).json as { id: string }).id;
    const r = clayx(["workflows", "graph", "validate", wf], o); // no trigger: valid=false, exit 0 upstream
    expect(r.exitCode).toBe(2);
    expect(r.stderr).toContain("valid=false");
  });

  test("a command the twin doesn't model is twin_unsupported (its own exit code), never Clay's not_found", () => {
    t = tempFactory();
    const client = loadClient(t.f, "acme");
    const play = createPlay(t.f, "acme", "lookalikes");
    const wf = (clayx(["workflows", "create", "--name", "Test workflow"], { factory: t.f, client, stage: "build", play, mode: "twin" }).json as { id: string }).id;
    for (const [stage, args] of [
      ["research", ["folders", "list"]],
      ["research", ["users", "list"]],
      ["verify", ["workflows", "analysis", "runs", wf]],
    ] as Array<["research" | "verify", string[]]>) {
      const r = clayx(args, { factory: t.f, client, stage, play, mode: "twin" });
      expect(r.exitCode).toBe(EXIT_TWIN_UNSUPPORTED);
      expect(r.exitCode).not.toBe(6);
      const e = errorOf(r);
      expect(e.code).toBe("twin_unsupported");
      expect(e.message).toContain("simulated Clay doesn't model");
      expect(e.message).toContain("treat the result as unknown");
    }
    // routines list now has a recording.
    expect(clayx(["routines", "list"], { factory: t.f, client, stage: "research", mode: "twin" }).exitCode).toBe(0);
  });
});

describe("bulk reads", () => {
  /** A stand-in `clay` that logs each call and answers as workspace ws_demo. */
  function fakeClay(root: string, opts: { barrier?: number } = {}): string {
    const bin = join(root, "fake-clay");
    const hold = opts.barrier
      ? `if [ "$1" = functions ]; then
  echo + >> "${root}/clay-inflight.txt"
  for _ in $(seq 100); do [ "$(grep -c + "${root}/clay-inflight.txt")" -ge ${opts.barrier} ] && break; sleep 0.02; done
  if [ "$(grep -c + "${root}/clay-inflight.txt")" -ge ${opts.barrier} ]; then echo met >> "${root}/clay-barrier.txt"; else echo missed >> "${root}/clay-barrier.txt"; fi
fi
`
      : "";
    writeFileSync(
      bin,
      `#!/usr/bin/env bash
${CLAY_VERSION_LINE}
echo "$*" >> "${root}/clay-calls.txt"
${hold}sleep 0.2
echo '{"workspace":{"id":"ws_demo"},"id":"'"$3"'","ok":true}'
`,
    );
    chmodSync(bin, 0o755);
    return bin;
  }
  afterEach(() => delete process.env.GW_CLAY_BIN);

  test("clayxReads runs reads in parallel, in order, with one workspace check; writes still check every time", async () => {
    t = tempFactory();
    process.env.GW_CLAY_BIN = fakeClay(t.f.root, { barrier: 4 });
    const client = loadClient(t.f, "acme");
    const o = { factory: t.f, client, stage: "human" as const, mode: "live" as const };
    const r = await clayxReads(["t_1", "t_2", "t_3", "t_4", "t_5", "t_6", "t_7", "t_8"].map((id) => ["functions", "get", id]), o, 4);
    // Every read waits (up to 2 s) until four reads are in flight at once: run one after another, the first would miss that.
    expect(readFileSync(join(t.f.root, "clay-barrier.txt"), "utf8").trim().split("\n")).toEqual(Array(8).fill("met"));
    expect(r.map((x) => (x.json as { id: string }).id)).toEqual(["t_1", "t_2", "t_3", "t_4", "t_5", "t_6", "t_7", "t_8"]);
    const calls = () => readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").trim().split("\n");
    expect(calls().filter((c) => c === "whoami").length).toBe(1);
    // A segment write re-checks the login even right after a passed check.
    clayx(["audiences", "create", "--entity-type", "companies", "--name", "[GREENWARE] X", "--filter", JSON.stringify({ type: "GroupOp", combinationMode: "And", items: [] })], o);
    expect(calls().filter((c) => c === "whoami").length).toBe(2);
  });

  /** Clay whose record searches take a moment, note when each starts and ends, and break for the first `breaks` of them. */
  const searches = (breaks: number) => fakeClayBin(t.f.root, `"audiences records") echo + >> "${t.f.root}/open.txt"; n=$(grep -c + "${t.f.root}/open.txt"); sleep 0.15; echo - >> "${t.f.root}/open.txt"
    if [ "$n" -le ${breaks} ]; then echo '{"error":{"code":"internal_error","message":"Internal server error"}}' >&2; exit 5; fi; echo '{"count":7}';;
  "functions get") echo x >> "${t.f.root}/small.txt"; echo '{"id":"'"$3"'"}';;`);
  const counts = (n: number) => Array.from({ length: n }, (_, i) => ["audiences", "records", "search-count", "--query", `count from people where employees = ${i}`]);
  const mostAtOnce = () => { let [open, most] = [0, 0]; for (const x of readFileSync(join(t.f.root, "open.txt"), "utf8").trim().split("\n")) most = Math.max(most, (open += x === "+" ? 1 : -1)); return most; };

  test("searches of companies and people go out two at a time, whoever asks, and small reads don't wait for them", async () => {
    t = tempFactory();
    process.env.GW_CLAY_BIN = searches(0);
    const o = { factory: t.f, client: loadClient(t.f, "acme"), stage: "human" as const, mode: "live" as const };
    const [a, b] = await Promise.all([clayxReads([...counts(5), ["functions", "get", "t_1"]], o), clayxReads(counts(3), o, 6)]);
    expect([...a.slice(0, 5), ...b].map((r) => (r.json as { count: number }).count)).toEqual(Array(8).fill(7));
    expect((a[5]!.json as { id: string }).id).toBe("t_1");
    expect(mostAtOnce()).toBe(2);
  });

  test("counts of deals are small: they don't wait for the large ones, and no more than six small reads go out at once", async () => {
    t = tempFactory();
    process.env.GW_CLAY_BIN = searches(0);
    const o = { factory: t.f, client: loadClient(t.f, "acme"), stage: "human" as const, mode: "live" as const };
    const deals = (where: string) => ["audiences", "records", "search-count", "--query", `count from opportunities where ${where}`];
    const eight = Array.from({ length: 8 }, (_, i) => deals(`stage = "${i}"`));
    await Promise.all([clayxReads(eight, o, 8), clayxReads(eight, o, 8)]);
    expect(mostAtOnce()).toBe(6);
    rmSync(join(t.f.root, "open.txt"));
    // By companies that have such a deal, it is a search of the companies.
    await clayxReads(Array.from({ length: 5 }, () => ["audiences", "records", "search-count", "--query", "count from companies where opportunities.exists(is_won = true)"]), o, 6);
    expect(mostAtOnce()).toBe(2);
  });

  test("a count Clay breaks on is asked again, and one that keeps breaking is a failure with no count", async () => {
    t = tempFactory();
    const before = readRetry.waitsMs;
    readRetry.waitsMs = [10, 20, 30];
    try {
      const o = { factory: t.f, client: loadClient(t.f, "acme"), stage: "human" as const, mode: "live" as const };
      const reset = (breaks: number) => { rmSync(join(t.f.root, "open.txt"), { force: true }); process.env.GW_CLAY_BIN = searches(breaks); };
      for (const once of [async () => clayx(counts(1)[0]!, o), async () => (await clayxReads(counts(1), o))[0]!]) {
        reset(3);
        const back = await once();
        expect([back.exitCode, back.json]).toEqual([0, { count: 7 }]);
        reset(99);
        const gone = await once();
        expect([gone.exitCode, gone.json, errorOf(gone).message]).toEqual([5, undefined, "Internal server error"]);
        expect(readFileSync(join(t.f.root, "open.txt"), "utf8").match(/\+/g)).toHaveLength(4);
      }
    } finally {
      readRetry.waitsMs = before;
    }
  });

  test("any read Clay breaks on while others are out is asked again alone, and when Clay is down the rest aren't", async () => {
    t = tempFactory();
    const before = readRetry.waitsMs;
    readRetry.waitsMs = [10, 10];
    const ids = ["t_1", "t_2", "t_3", "t_4", "t_5", "t_6", "t_7", "t_8"];
    const o = { factory: t.f, client: loadClient(t.f, "acme"), stage: "human" as const, mode: "live" as const };
    const asked = () => readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").split("\n").filter((x) => x.startsWith("functions get"));
    const broken = `echo '{"error":{"code":"internal_error","message":"Internal server error"}}' >&2; exit 1`;
    try {
      // Odd ones break the first time.
      process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"functions get") if [ $(( \${3#t_} % 2 )) = 1 ] && [ ! -e "${t.f.root}/$3" ]; then touch "${t.f.root}/$3"; ${broken}; fi; echo '{"id":"'"$3"'"}';;`);
      const back = await clayxReads(ids.map((id) => ["functions", "get", id]), o);
      expect(back.map((r) => (r.json as { id: string }).id)).toEqual(ids);
      expect(asked().slice(8)).toEqual(["functions get t_1", "functions get t_3", "functions get t_5", "functions get t_7"]);
      rmSync(join(t.f.root, "clay-calls.txt"));
      process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"functions get") ${broken};;`);
      const down = await clayxReads(ids.map((id) => ["functions", "get", id]), o);
      expect(down.map((r) => [r.exitCode, errorOf(r).message])).toEqual(ids.map(() => [1, "Internal server error"]));
      // Two more tries for three of them, and none for the other five.
      expect(asked()).toHaveLength(8 + 6);
    } finally {
      readRetry.waitsMs = before;
    }
  });

  test("an argument no program can be given is refused with its size, live and simulated, and Clay isn't asked", async () => {
    t = tempFactory();
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"audiences records") echo '{"count":7}';;`);
    const filter = JSON.stringify({ type: "GroupOp", combinationMode: "Or", items: Array.from({ length: 40_000 }, (_, i) => ({ type: "BinOp", key: "id", operator: "Equal", value: i })) });
    const args = ["audiences", "records", "search-count", "--entity-type", "companies", "--filter", filter];
    for (const mode of ["live", "twin"] as const) {
      const o = { factory: t.f, client: loadClient(t.f, "acme"), stage: "human" as const, mode };
      for (const r of [clayx(args, o), (await clayxReads([args], o))[0]!]) {
        expect([mode, r.exitCode, errorOf(r).code]).toEqual([mode, EXIT_DENIED, "argument_too_long"]);
        expect(errorOf(r).message).toMatch(/^the value of --filter is \d\.\d MB, and this computer passes a program at most \d+ KB in one argument, so Clay was not asked$/);
      }
    }
    expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8")).not.toContain("search-count");
  });

  test("a passed workspace check is shared across processes for reads (agent gw clay calls are separate processes)", () => {
    t = tempFactory();
    process.env.GW_CLAY_BIN = fakeClay(t.f.root);
    const client = loadClient(t.f, "acme");
    const run = (args: string[]) =>
      Bun.spawnSync(["bun", "-e", `const { clayx } = await import(${JSON.stringify(join(import.meta.dir, "../src/clay/clayx.ts"))}); const { loadFactory, loadClient } = await import(${JSON.stringify(join(import.meta.dir, "../src/core/factory.ts"))}); const f = loadFactory(${JSON.stringify(t.f.root)}); process.exit(clayx(${JSON.stringify(args)}, { factory: f, client: loadClient(f, "acme"), stage: "human", mode: "live" }).exitCode);`], { env: process.env });
    expect(run(["functions", "get", "t_1"]).exitCode).toBe(0);
    expect(run(["functions", "get", "t_2"]).exitCode).toBe(0);
    const calls = () => readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").trim().split("\n");
    expect(calls().filter((c) => c === "whoami").length).toBe(1);
    // A write in a new process still checks.
    expect(run(["audiences", "create", "--entity-type", "companies", "--name", "[GREENWARE] X", "--filter", JSON.stringify({ type: "GroupOp", combinationMode: "And", items: [] })]).exitCode).toBe(0);
    expect(calls().filter((c) => c === "whoami").length).toBe(2);
    void client;
  });

  test("clayxReads refuses anything that isn't a read, and keeps every guard", async () => {
    t = tempFactory();
    process.env.GW_CLAY_BIN = fakeClay(t.f.root);
    const client = loadClient(t.f, "acme");
    const [seg, build] = await clayxReads(
      [["audiences", "create", "--name", "[GREENWARE] X"], ["workflows", "create", "--name", "x"]],
      { factory: t.f, client, stage: "human", mode: "live" },
    );
    expect(seg!.exitCode).toBe(EXIT_DENIED);
    expect(seg!.stderr).toContain("not_a_read");
    expect(build!.exitCode).toBe(EXIT_DENIED);
    expect(build!.stderr).toContain("stage_permission_denied");
  });
});

test("Research can read Clay records, deal distributions, counts and activity summaries", () => {
  t = tempFactory();
  const call = (args: string[]) => clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage: "research", mode: "twin" });
  expect(call(["audiences", "records", "get", "--entity-type", "people", "--ids", "101"]).exitCode).toBe(0);
  expect(call(["audiences", "records", "search-count", "--entity-type", "people"]).json).toMatchObject({ count: 3 });
  expect(call(["audiences", "fields", "list-values", "stage", "--entity-type", "deals"]).json).toMatchObject({ data: [{ value: "Closed Won", count: 2 }, { value: "Rejected", count: 1 }] });
  expect(call(["audiences", "activities", "summary", "--entity-type", "companies", "--entity-ids", "101"]).json).toMatchObject({ data: [{ activityType: "call", source: "GONG" }] });
  for (const args of [["audiences", "archive", "audseg_old"], ["workflows", "delete", "wf_old"], ["workflows", "unpublish", "wf_old"]]) {
    expect(call(args).exitCode).toBe(EXIT_DENIED);
  }
});

describe("a held test run is approved by a person, never by Verify", () => {
  /** A stand-in `clay` with pending approval requests and a published/unpublished switch. */
  function fakeClay(root: string, opts: { published?: boolean } = {}): string {
    const bin = join(root, "fake-clay");
    const request = (id: string, action: string, input: object, decision = "null") =>
      `      aar_${id}) echo '{"workspace":{"id":"ws_demo"},"id":"aar_${id}","action":"${action}","decision":${decision},"input":${JSON.stringify(input)}}';;`;
    writeFileSync(
      bin,
      `#!/usr/bin/env bash
${CLAY_VERSION_LINE}
echo "$*" >> "${root}/clay-calls.txt"
case "$1 $2" in
  "whoami ") echo '{"workspace":{"id":"ws_demo"}}';;
  "approvals get")
    case "$3" in
${request("test", "workflows.test-data.run", { workflowId: "wf_own", input: { triggerId: "trg_1", rowIds: ["wfts_1"] } })}
${request("big", "workflows.test-data.run", { workflowId: "wf_own", input: { triggerId: "trg_1", rowIds: ["wfts_1", "wfts_2", "wfts_3"] } })}
${request("segment", "workflows.runs.test", { workflowId: "wf_own", input: { audienceSegmentId: "audseg_1", recordIds: ["1", "2"] } })}
${request("vague", "workflows.runs.test", { workflowId: "wf_own", input: { audienceSegmentId: "audseg_1" } })}
${request("other", "workflows.test-data.run", { workflowId: "wf_someone", input: { rowIds: ["wfts_1"] } })}
${request("pub", "workflows.publish", { workflowId: "wf_own" })}
${request("done", "workflows.run", { workflowId: "wf_own" }, '"approved"')}
    esac;;
  "workflows get") echo '{"workspace":{"id":"ws_demo"},"id":"wf_own","publishedSnapshotId":${opts.published ? '"snap_1"' : "null"}}';;
  "workflows graph") echo '{"workspace":{"id":"ws_demo"},"summary":{"workflowId":"wf_own","triggers":[{"id":"trg_1"}],"edges":[]},"nodes":[{"id":"nd_1","name":"Score","nodeType":"code"}]}';;
  "workflows runs") echo '{"workspace":{"id":"ws_demo"},"data":[]}';;
  "approvals approve") echo '{"workspace":{"id":"ws_demo"},"id":"'"$3"'","decision":"approved"}';;
  *) echo '{"workspace":{"id":"ws_demo"}}';;
esac
`,
    );
    chmodSync(bin, 0o755);
    return bin;
  }
  afterEach(() => delete process.env.GW_CLAY_BIN);

  function setup(published = false) {
    t = tempFactory();
    t.f.config.clay = "live";
    process.env.GW_CLAY_BIN = fakeClay(t.f.root, { published });
    const play = createPlay(t.f, "acme", "champion job change");
    writeFileSync(
      join(t.f.root, "plays", "acme", play.id, "snapshot.json"),
      JSON.stringify(signRecord(t.f.root, { play: `acme/${play.id}`, workflowId: "wf_own", snapshotId: "wfs_1", takenAt: "2026-11-27T00:00:00Z", estimatedCredits: null })),
    );
    return { play, o: { factory: t.f, client: loadClient(t.f, "acme"), stage: "verify" as const, play, mode: "live" as const } };
  }
  /** The receipts of runs this person started and Clay held. */
  const started = (play: ReturnType<typeof createPlay>, held: Record<string, string>) => {
    for (const [id, rows] of Object.entries(held)) appendFileSync(ledgerPath(t.f, "acme"), `${JSON.stringify({ ts: "2026-11-27T00:00:00Z", play: `acme/${play.id}`, stage: "human", mode: "live", args: ["workflows", "test-data", "run", "wf_own", `--rows=${rows}`], class: "spend", exitCode: 1, denied: null, started: [], heldRequest: id })}\n`);
  };
  const approve = (play: ReturnType<typeof createPlay>, id: string) => manageTestData(t.f, play, { operation: "run", approvalId: id, confirmed: false });
  const approved = () => readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").match(/^approvals approve .+$/gm) ?? [];

  test("Verify is refused for every request, with the person's command as the next step, and Clay is never asked", () => {
    const { o, play } = setup();
    for (const id of ["aar_test", "aar_segment", "aar_other", "aar_pub", "aar_done"]) {
      const r = clayx(["approvals", "approve", id], o);
      expect(r.exitCode).toBe(EXIT_DENIED);
      const e = errorOf(r);
      expect(e.code).toBe("approval_requires_person");
      expect(e.details!.hint).toContain(`gw test-data acme/${play.id} run --approve ${id}`);
    }
    expect(errorOf(clayx(["approvals", "approve", "aar_test", "--always-allow"], o)).code).toBe("approval_requires_person");
    expect(clayx(["approvals", "approve", "aar_test"], { ...o, stage: "build" }).exitCode).toBe(EXIT_DENIED);
    expect(clayx(["approvals", "approve", "aar_test"], { ...o, stage: "human", play: undefined }).exitCode).toBe(EXIT_DENIED);
    expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8")).not.toContain("approvals approve");
  });

  test("a person approves a held run of the play's own unpublished draft; it is limited and billed", () => {
    const { play } = setup();
    started(play, { aar_test: "wfts_1" });
    expect(approve(play, "aar_test").exitCode).toBe(0);
    expect(approved()).toEqual(["approvals approve aar_test"]);
    expect(metered(t.f, play, "live").credits).toBe(0);
  });

  test("a person's approval is refused when it isn't their draft's test run, or is a standing rule", () => {
    const { play } = setup();
    expect(approve(play, "aar_other").stderr).toContain("not this play's draft");
    expect(approve(play, "aar_pub").stderr).toContain("not test-data run");
    expect(approve(play, "aar_done").stderr).toContain("already approved");
    expect(approved()).toEqual([]);
    const published = setup(true);
    expect(approve(published.play, "aar_test").stderr).toContain("published");
    expect(approved()).toEqual([]);
  });

  test("a held first run of more than one row is refused before Clay approves it", () => {
    const { play } = setup();
    started(play, { aar_test: "wfts_1", aar_big: "wfts_1,wfts_2,wfts_3" });
    const r = approve(play, "aar_big");
    expect(r.exitCode).toBe(EXIT_BUDGET);
    expect(errorOf(r).code).toBe("budget_would_exceed");
    expect(approve(play, "aar_vague").stderr).toContain("budget_unbounded");
    expect(approve(play, "aar_segment").stderr).toContain("budget_would_exceed");
    expect(approved()).toEqual([]);
    expect(approve(play, "aar_test").exitCode).toBe(0);
    expect(approved()).toEqual(["approvals approve aar_test"]);
  });

  test("an exhausted budget stops a person's approval", () => {
    const { play } = setup();
    const p = loadPlay(t.f, play);
    savePlay(t.f, { ...p, spend: { ...p.spend, actualCredits: t.f.config.maxCreditsPerPlay } });
    expect(approve(play, "aar_test").exitCode).toBe(EXIT_BUDGET);
  });
});

describe("help is inert", () => {
  const twin = (stage: "research" | "decompose" | "build" | "human", extra: Partial<Parameters<typeof clayx>[1]> = {}) => ({
    factory: t.f,
    client: loadClient(t.f, "acme"),
    stage,
    mode: "twin" as const,
    ...extra,
  });

  test("twin: every help form for `workflows create` from Research answers from the command list and creates nothing", () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes");
    const forms = [
      ["workflows", "create", "--help"],
      ["workflows", "create", "-h"],
      ["help", "workflows", "create"],
      ["workflows", "create", "--name", "--help"],
    ];
    for (const args of forms) {
      const r = clayx(args, twin("research", { play }));
      expect(r.exitCode).toBe(0);
      expect(r.json).toMatchObject({ command: "clay workflows create", simulated: true, class: "build", thisStageMayRun: false, permittedStages: ["build"] });
    }
    expect((clayx(["workflows", "list"], twin("research")).json as { data: unknown[] }).data).toEqual([]);
    expect(existsSync(join(t.f.root, ".greenware", "twin", "state.json"))).toBe(false);
    expect(loadResources(t.f, loadClient(t.f, "acme"))).toEqual([]);
    expect(metered(t.f, play)).toMatchObject({ credits: 0, runs: [] });
    // Logged as reads, never as builds.
    const ledger = readFileSync(join(clientDir(t.f, "acme"), "ledger.jsonl"), "utf8").trim().split("\n").filter(callRecord).map((l) => JSON.parse(l));
    expect(ledger.filter((e) => e.args.includes("create")).every((e) => e.class === "read" && e.exitCode === 0)).toBe(true);
  });

  test("twin: `gw clay --help` and `help` list the top-level commands; a group lists its subcommands", () => {
    t = tempFactory();
    for (const args of [["--help"], ["help"], ["-h"]]) {
      const r = clayx(args, twin("human"));
      expect(r.exitCode).toBe(0);
      expect((r.json as { subcommands: string[] }).subcommands).toContain("workflows");
    }
    const g = clayx(["workflows", "runs", "--help"], twin("research"));
    expect(g.exitCode).toBe(0);
    expect((g.json as { subcommands: string[] }).subcommands).toContain("workflows runs list");
  });

  test("negative: without --help Research still can't create, and Build still can", () => {
    t = tempFactory();
    const r = clayx(["workflows", "create", "--name", "x"], twin("research"));
    expect(r.exitCode).toBe(EXIT_DENIED);
    expect(errorOf(r).code).toBe("stage_permission_denied");
    expect(clayx(["workflows", "create", "--name", "x"], twin("build")).exitCode).toBe(0);
  });

  test("live: help output is never metered or recorded as a resource, whatever the CLI prints", () => {
    t = tempFactory();
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `  *) echo '{"workspace":{"id":"ws_demo"},"id":"wf_live1","workflow":{"id":"wf_live1"},"runId":"run_1","status":"completed","dataCreditsUsed":50,"actionCreditsUsed":0}';;`);
    try {
      const play = createPlay(t.f, "acme", "lookalikes");
      const o = { factory: t.f, client: loadClient(t.f, "acme"), stage: "verify" as const, play, mode: "live" as const };
      expect(clayx(["workflows", "create", "--help"], o).exitCode).toBe(0);
      expect(clayx(["workflows", "runs", "get", "run_1", "--help"], o).exitCode).toBe(0);
      expect(loadResources(t.f, o.client)).toEqual([]);
      expect(readMeter(t.f, play, "live").runs.size).toBe(0);
      const calls = readFileSync(join(t.f.root, "clay-calls.txt"), "utf8");
      expect(calls).toContain("workflows create --help");
      // Control: the same answer to the real command is metered.
      expect(clayx(["workflows", "create", "--name", "Test workflow"], { ...o, stage: "build" }).exitCode).toBe(0);
      expect(clayx(["workflows", "runs", "get", "run_1"], o).exitCode).toBe(0);
      expect(readMeter(t.f, play, "live").runs.get("run_1")?.cost?.data).toBe(50);
    } finally {
      delete process.env.GW_CLAY_BIN;
    }
  });
});

describe("unknown commands", () => {
  test("a typo is unknown_command (exit 77, retryable, did-you-mean), not a permission denial", () => {
    t = tempFactory();
    const r = clayx(["workflow", "list"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "research", mode: "twin" });
    expect(r.exitCode).toBe(EXIT_DENIED);
    const e = errorOf(r);
    expect(e.code).toBe("unknown_command");
    expect(e.message).toContain("Did you mean `clay workflows list`");
    expect(e.details).toMatchObject({ retryable: true, stage: "research", suggestions: ["clay workflows list"], permittedStages: [] });
    const lst = errorOf(clayx(["workflows", "lst"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "research", mode: "twin" }));
    expect(lst.code).toBe("unknown_command");
    expect(lst.details!.suggestions[0]).toBe("clay workflows list");
    // The refusal names the word that isn't a command, whatever its spelling, not the group before it.
    for (const [args, typed] of [
      [["workflows", "List_2"], "clay workflows List_2"],
      [["workflow", "list"], "clay workflow list"],
      [["help", "workflows", "lst"], "clay help workflows lst"],
      // An id after a mistyped command is an argument, not part of the command.
      [["wurkflows", "wf_1"], "clay wurkflows"],
      [["help", "wurkflows", "wf_1"], "clay help wurkflows"],
    ] as const) {
      const odd = errorOf(clayx([...args], { factory: t.f, client: loadClient(t.f, "acme"), stage: "research", mode: "twin" }));
      expect(odd.message).toStartWith(`\`${typed}\` is not a Clay command.`);
    }
    // Commands agents guessed, which Clay doesn't have: the refusal names the one that does the job (ORCHID-768).
    for (const [args, does] of [
      [["workflows", "actions", "get", "pkg_1", "find-company"], "workflows actions schema"],
      [["workflows", "runs", "export", "wf_1"], "workflows runs export start"],
      [["workflows", "groups", "list", "wf_1"], "workflows graph get"],
      [["audiences", "count", "--entity-type", "people"], "audiences records search-count"],
    ] as const) {
      const wrong = errorOf(clayx([...args], { factory: t.f, client: loadClient(t.f, "acme"), stage: "research", mode: "twin" }));
      expect(wrong).toMatchObject({ code: "unknown_command", details: { suggestions: [`clay ${does}`] } });
      expect(wrong.message).toEndWith(`Did you mean \`clay ${does}\`?`);
    }
    const bare = errorOf(clayx(["workflows"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "research", mode: "twin" }));
    expect(bare.code).toBe("unknown_command");
    expect(bare.details!.subcommands).toContain("list");
  });

  test("negative: unknown commands call nothing, in every stage (even Publish, which may run gated) and with --help", () => {
    t = tempFactory();
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, "");
    try {
      const client = loadClient(t.f, "acme");
      for (const stage of ["human", "research", "build", "verify", "publish"] as const) {
        for (const args of [["frobnicate", "everything"], ["workflow", "list"], ["workflows", "lst"], ["frobnicate", "--help"], ["help", "workflow", "list"]]) {
          const r = clayx(args, { factory: t.f, client, stage, mode: "live" });
          expect(r.exitCode).toBe(EXIT_DENIED);
          expect(errorOf(r).code).toBe("unknown_command");
        }
      }
      // A typo under a never family stays a never refusal.
      expect(errorOf(clayx(["credits", "top-up", "oncee"], { factory: t.f, client, stage: "publish", mode: "live" })).details).toMatchObject({ class: "never" });
      expect(existsSync(join(t.f.root, "clay-calls.txt"))).toBe(false);
    } finally {
      delete process.env.GW_CLAY_BIN;
    }
  });
});

describe("denials are actionable", () => {
  test("stage_permission_denied keeps code+message and adds stage, class, allowed and permitted stages, retryable and a hint", () => {
    t = tempFactory();
    const client = loadClient(t.f, "acme");
    const e = errorOf(clayx(["workflows", "create", "--name", "x"], { factory: t.f, client, stage: "research", mode: "twin" }));
    expect(e.code).toBe("stage_permission_denied");
    expect(e.message).toContain("stage research may run read/sizing Clay commands");
    expect(e.details).toMatchObject({
      stage: "research",
      class: "build",
      allowedClasses: ["read", "sizing"],
      permittedStages: ["build"],
      retryable: false,
    });
    expect(e.details!.hint).toContain("stages that may run it: build");
    const spend = errorOf(clayx(["workflows", "runs", "test", "wf_1"], { factory: t.f, client, stage: "build", mode: "twin" }));
    expect(spend.details).toMatchObject({ class: "spend", permittedStages: ["verify"] });
    expect(spend.details!.hint).toContain("stages that may run it: verify");
    const gated = errorOf(clayx(["workflows", "publish", "wf_1"], { factory: t.f, client, stage: "build", mode: "twin" }));
    expect(gated.details).toMatchObject({ class: "gated", permittedStages: ["publish"] });
    expect(gated.details!.hint).toContain("after Gate B");
    const never = errorOf(clayx(["credits", "top-up", "once"], { factory: t.f, client, stage: "build", mode: "twin" }));
    expect(never.details).toMatchObject({ class: "never", permittedStages: [] });
  });

  test("argument problems are retryable; workspace problems aren't", () => {
    t = tempFactory();
    const client = loadClient(t.f, "acme");
    const seg = errorOf(clayx(["audiences", "create", "--entity-type", "companies", "--name", "Customers"], { factory: t.f, client, stage: "build", mode: "twin" }));
    expect(seg).toMatchObject({ code: "segment_denied", details: { retryable: true } });
    const path = errorOf(clayx(["workflows", "get", "/etc/passwd"], { factory: t.f, client, stage: "research", mode: "twin" }));
    expect(path).toMatchObject({ code: "path_outside_play", details: { retryable: true } });
    t.cleanup();
    t = tempFactory({ workspaceId: null });
    const unpinned = errorOf(clayx(["workflows", "create", "--name", "Test workflow"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "build", mode: "twin" }));
    expect(unpinned).toMatchObject({ code: "workspace_unpinned", details: { retryable: false } });
    expect(unpinned.details!.hint).toContain("gw client login acme");
    expect(unpinned.details!.hint).toContain("gw client pin acme");
  });
});

describe("denial hints", () => {
  test("a segment denial names the stages permittedStages lists, not a hand-written list", () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "Hint probe");
    for (const stage of ["research", "spec", "plan"] as const) {
      const r = clayx(["audiences", "create", "--entity-type", "companies", "--name", "[GREENWARE] x", "--filter", "{}"], { factory: t.f, client: loadClient(t.f, "acme"), stage, play, mode: "twin" });
      const d = errorOf(r).details!;
      expect(d.permittedStages).toEqual(permittedStages("segment"));
      expect(d.hint).toContain(`stages that may run it: ${permittedStages("segment").join(", ")}`);
      expect(d.hint).not.toMatch(/Research|Spec|Plan/);
    }
  });

  test("every stage-bound class hint carries its stages", () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "Hint probe");
    const denied = (stage: "research" | "plan", args: string[]) => errorOf(clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage, play, mode: "twin" })).details!;
    expect(denied("research", ["workflows", "create", "--name", "x"]).hint).toContain(`stages that may run it: ${permittedStages("build").join(", ")}`);
    expect(denied("plan", ["workflows", "runs", "test", "wf_1"]).hint).toContain(`stages that may run it: ${permittedStages("spend").join(", ")}`);
  });

  test("a gated command Publish can't run names no stage; workflows publish still names Publish (ORCHID-693)", () => {
    t = tempFactory();
    const client = loadClient(t.f, "acme");
    const call = (stage: "human" | "build" | "publish", args: string[]) => clayx(args, { factory: t.f, client, stage, mode: "twin" });
    for (const stage of ["human", "build", "publish"] as const) {
      const d = errorOf(call(stage, ["signals", "publish", "sig_1"])).details!;
      expect(d).toMatchObject({ class: "gated", permittedStages: [] });
      expect(d.hint).not.toContain("stages that may run it");
      expect(d.hint).toContain("gw action");
    }
    expect(errorOf(call("build", ["workflows", "publish", "wf_1"])).details).toMatchObject({ class: "gated", permittedStages: ["publish"] });
    expect(errorOf(call("build", ["workflows", "publish", "wf_1"])).details!.hint).toContain("stages that may run it: publish");
    expect(call("human", ["signals", "publish", "--help"]).json).toMatchObject({ class: "gated", thisStageMayRun: false, permittedStages: [] });
    expect(call("human", ["workflows", "publish", "--help"]).json).toMatchObject({ class: "gated", permittedStages: ["publish"] });
  });
});

describe("--wait clamp", () => {
  const calls = () => readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").trim().split("\n").filter((l) => l.startsWith("workflows runs get"));
  const get = (...wait: string[]) => clayx(["workflows", "runs", "get", "run_1", ...wait], { factory: t.f, client: loadClient(t.f, "acme"), stage: "research", mode: "live" });

  test("clampWait gives Clay a wait that ends inside clayx's own limit (bare --wait waits forever in Clay)", () => {
    expect(clampWait(["runs", "get", "r1", "--wait"])).toEqual(["runs", "get", "r1", "--wait", "570"]);
    expect(clampWait(["runs", "get", "r1", "--wait", "--nodes"])).toEqual(["runs", "get", "r1", "--wait", "570", "--nodes"]);
    expect(clampWait(["runs", "get", "r1", "--wait", "600"])).toEqual(["runs", "get", "r1", "--wait", "570"]);
    expect(clampWait(["runs", "get", "r1", "--wait=3600", "--nodes"])).toEqual(["runs", "get", "r1", "--wait=570", "--nodes"]);
    expect(clampWait(["runs", "get", "r1", "--wait", "90", "--nodes"])).toEqual(["runs", "get", "r1", "--wait", "90", "--nodes"]);
    expect(clampWait(["runs", "get", "r1", "--wait=570"])).toEqual(["runs", "get", "r1", "--wait=570"]);
    expect(clampWait(["runs", "get", "r1"])).toEqual(["runs", "get", "r1"]);
  });

  test("clayx runs Clay with the clamped wait", () => {
    t = tempFactory();
    t.f.config.clay = "live";
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `  "workflows runs") echo '{"id":"run_1","status":"completed"}';;`);
    expect(get("--wait").exitCode).toBe(0);
    expect(get("--wait", "600").exitCode).toBe(0);
    expect(get("--wait=90").exitCode).toBe(0);
    expect(calls()).toEqual(["workflows runs get run_1 --wait 570", "workflows runs get run_1 --wait 570", "workflows runs get run_1 --wait=90"]);
  });
});

describe("Clay call time limit", () => {
  test("--wait sets the limit: wait + 30 s, never below 120 s or above 600 s", () => {
    expect(commandTimeoutMs(["workflows", "runs", "get", "run_1"])).toBe(120_000);
    expect(commandTimeoutMs(["workflows", "runs", "get", "run_1", "--wait", "300"])).toBe(330_000);
    expect(commandTimeoutMs(["workflows", "runs", "export", "start", "wf_1", "--wait=240"])).toBe(270_000);
    expect(commandTimeoutMs(["workflows", "runs", "get", "run_1", "--wait", "3600"])).toBe(600_000);
    expect(commandTimeoutMs(["workflows", "runs", "get", "run_1", "--wait", "10"])).toBe(120_000);
    expect(commandTimeoutMs(["workflows", "runs", "get", "run_1", "--wait", "soon"])).toBe(120_000);
  });

  test("a call that runs out of time is `timeout` (its own exit code), not a network error", async () => {
    t = tempFactory();
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `  "workflows runs") sleep 5; echo '{}';;`);
    try {
      const o = { factory: t.f, client: loadClient(t.f, "acme"), stage: "human" as const, mode: "live" as const, timeoutMs: 400 };
      const r = clayx(["workflows", "runs", "get", "run_1"], o);
      expect(r.exitCode).toBe(EXIT_TIMEOUT);
      expect(errorOf(r)).toMatchObject({ code: "timeout", details: { retryable: false } });
      const [a] = await clayxReads([["workflows", "runs", "list", "wf_1"]], o);
      expect(a!.exitCode).toBe(EXIT_TIMEOUT);
      expect(errorOf(a!).code).toBe("timeout");
    } finally {
      delete process.env.GW_CLAY_BIN;
    }
  });
});

describe("resolveClayTarget", () => {
  const err = (fn: () => unknown): ClayTargetError => {
    try {
      fn();
    } catch (e) {
      if (e instanceof ClayTargetError) return e;
      throw e;
    }
    throw new Error("expected a ClayTargetError");
  };

  test("one client, no env: that client, as a person", () => {
    t = tempFactory();
    const r = resolveClayTarget(t.f, {});
    expect(r.client.id).toBe("acme");
    expect(r.stage).toBe("human");
    expect(r.play).toBeUndefined();
  });

  test("an unknown or miscased GW_STAGE is refused, never downgraded to human", () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes");
    for (const s of ["Research", "reserch", "VERIFY"]) {
      const e = err(() => resolveClayTarget(t.f, { GW_STAGE: s, GW_PLAY: `acme/${play.id}` }));
      expect(e.code).toBe("unknown_stage");
      expect(e.message).toContain("research");
    }
  });

  test("a stage without GW_PLAY is refused (no play means no budget); human needs none", () => {
    t = tempFactory();
    expect(err(() => resolveClayTarget(t.f, { GW_STAGE: "verify" })).code).toBe("stage_without_play");
    expect(resolveClayTarget(t.f, { GW_STAGE: "human" }).stage).toBe("human");
    const play = createPlay(t.f, "acme", "lookalikes");
    expect(resolveClayTarget(t.f, { GW_STAGE: "verify", GW_PLAY: `acme/${play.id}` })).toMatchObject({ stage: "verify", play: { client: "acme", id: play.id }, client: { id: "acme" } });
  });

  test("several clients and none named is client_ambiguous; --client beats GW_CLIENT; unknown ids are refused", () => {
    t = tempFactory();
    addClient(t.f, { id: "beta", name: "Beta", clayWorkspaceId: "ws_demo2" });
    const e = err(() => resolveClayTarget(t.f, {}));
    expect(e.code).toBe("client_ambiguous");
    expect(e.details.clients).toEqual(["acme", "beta"]);
    expect(e.details.hint).toContain("gw clay --client <id>");
    expect(e.details.hint).toContain("GW_CLIENT=<id>");
    expect(resolveClayTarget(t.f, { GW_CLIENT: "beta" }).client.id).toBe("beta");
    expect(resolveClayTarget(t.f, { GW_CLIENT: "beta" }, { client: "acme" }).client.id).toBe("acme");
    expect(err(() => resolveClayTarget(t.f, { GW_CLIENT: "gamma" })).code).toBe("unknown_client");
    expect(err(() => resolveClayTarget(t.f, {}, { client: "../acme" })).code).toBe("unknown_client");
  });

  test("GW_PLAY decides the client: a different client is a mismatch; a bad or missing play is refused", () => {
    t = tempFactory();
    addClient(t.f, { id: "beta", name: "Beta", clayWorkspaceId: "ws_demo2" });
    const play = createPlay(t.f, "acme", "lookalikes");
    expect(resolveClayTarget(t.f, { GW_PLAY: `acme/${play.id}` }).client.id).toBe("acme");
    expect(err(() => resolveClayTarget(t.f, { GW_PLAY: `acme/${play.id}`, GW_CLIENT: "beta" })).code).toBe("client_mismatch");
    // A GW_PLAY left over in the shell is the usual cause: the hint says how to reach the client the person named (ORCHID-231).
    const mismatch = err(() => resolveClayTarget(t.f, { GW_PLAY: `acme/${play.id}` }, { client: "beta" }));
    expect(mismatch.code).toBe("client_mismatch");
    expect(mismatch.details.hint).toContain("to work as client beta, unset GW_PLAY");
    expect(mismatch.details.hint).toContain(`to work in acme/${play.id}, drop --client`);
    expect(err(() => resolveClayTarget(t.f, { GW_PLAY: "acme/nope" })).code).toBe("unknown_play");
    expect(err(() => resolveClayTarget(t.f, { GW_PLAY: "not a ref" })).code).toBe("invalid_play");
  });

  test("a factory with no clients says how to add one", () => {
    t = tempFactory();
    rmSync(join(t.f.root, "clients", "acme"), { recursive: true });
    expect(err(() => resolveClayTarget(t.f, {})).code).toBe("no_client");
  });

  test("errors render as the clayx {error:{code,message,details}} line: 77 for stage problems, 2 for client choice", () => {
    t = tempFactory();
    addClient(t.f, { id: "beta", name: "Beta", clayWorkspaceId: "ws_demo2" });
    const amb = renderClayTargetError(err(() => resolveClayTarget(t.f, {})));
    expect(amb.exitCode).toBe(2);
    expect(JSON.parse(amb.stderr)).toMatchObject({ error: { code: "client_ambiguous", details: { retryable: true, clients: ["acme", "beta"] } } });
    expect(amb.stderr.endsWith("\n")).toBe(true);
    const stage = renderClayTargetError(err(() => resolveClayTarget(t.f, { GW_STAGE: "Research" })));
    expect(stage.exitCode).toBe(EXIT_DENIED);
    expect(JSON.parse(stage.stderr).error.code).toBe("unknown_stage");
  });

  test("splitClientFlag takes only a leading --client", () => {
    expect(splitClientFlag(["--client", "beta", "whoami"])).toEqual({ client: "beta", rest: ["whoami"] });
    expect(splitClientFlag(["--client=beta", "whoami"])).toEqual({ client: "beta", rest: ["whoami"] });
    expect(splitClientFlag(["workflows", "list", "--client", "x"])).toEqual({ rest: ["workflows", "list", "--client", "x"] });
    expect(() => splitClientFlag(["--client"])).toThrow(ClayTargetError);
  });
});

test("only a refusal is a definite non-acceptance; a network error, timeout or generic failure may have been accepted", () => {
  for (const exitCode of [2, 3, 4, 6, 77, 78, 79, 80]) expect(definitelyNotAccepted({ exitCode })).toBe(true);
  expect(definitelyNotAccepted({ exitCode: 1, denied: "refused by clayx" })).toBe(true);
  for (const exitCode of [0, 1, 5, EXIT_TIMEOUT]) expect(definitelyNotAccepted({ exitCode })).toBe(false);
});
