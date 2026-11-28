import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { classify } from "../src/clay/classes.ts";
import { clayx, clayxReads, EXIT_BUDGET, EXIT_DENIED, EXIT_WORKSPACE, factoryAudiences } from "../src/clay/clayx.ts";
import { clientDir, loadClient } from "../src/core/factory.ts";
import { signRecord } from "../src/core/integrity.ts";
import { loadResources } from "../src/clay/resources.ts";
import { createPlay, loadPlay, readEvents, savePlay } from "../src/core/play.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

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
  ];
  for (const [cmd, cls] of cases) {
    test(`clay ${cmd} → ${cls}`, () => expect(classify(cmd.split(" ")).cls).toBe(cls as never));
  }
});

describe("clayx", () => {
  test("AC4: the Plan stage may not create a workflow (denied, logged in the ledger)", () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes");
    const r = clayx(["workflows", "create", "--name", "x"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "plan", play, mode: "twin" });
    expect(r.exitCode).toBe(EXIT_DENIED);
    expect(r.stderr).toContain("stage_permission_denied");
    const ledger = readFileSync(join(clientDir(t.f, "acme"), "ledger.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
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
      expect(factoryAudiences(t.f, client)).toMatchObject([{ id: "audseg_twin_new", entityType: "companies", stage: "human", play: null }]);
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
      expect(clayx(["audiences", "update", "seg_closed_won_45d", "--description", "x"], o).exitCode).toBe(EXIT_DENIED);
      expect(clayx(create("[GREENWARE] Seeds"), o).exitCode).toBe(0);
      expect(clayx(["audiences", "update", "audseg_twin_new", "--description", "updated"], o).exitCode).toBe(0);
      expect(clayx(["audiences", "update", "audseg_twin_new", "--name", "Seeds"], o).exitCode).toBe(EXIT_DENIED);
    });

    test("a stage may only update its own play's audiences; a person may update any factory audience", () => {
      t = tempFactory();
      const client = loadClient(t.f, "acme");
      const p1 = createPlay(t.f, "acme", "play one", { id: "p1" });
      const p2 = createPlay(t.f, "acme", "play two", { id: "p2" });
      expect(clayx(create("[GREENWARE] p1: suppression"), { factory: t.f, client, stage: "research", play: p1, mode: "twin" }).exitCode).toBe(0);
      const upd = ["audiences", "update", "audseg_twin_new", "--filter", "{}"];
      const other = clayx(upd, { factory: t.f, client, stage: "research", play: p2, mode: "twin" });
      expect(other.exitCode).toBe(EXIT_DENIED);
      expect(other.stderr).toContain("belongs to acme/p1");
      expect(clayx(upd, { factory: t.f, client, stage: "build", play: p1, mode: "twin" }).exitCode).toBe(0);
      expect(clayx(upd, { factory: t.f, client, stage: "human", mode: "twin" }).exitCode).toBe(0);
    });

    test("stages that only read (decompose, clarify, audit) cannot save audiences; research can", () => {
      t = tempFactory();
      const client = loadClient(t.f, "acme");
      for (const stage of ["decompose", "clarify", "audit"] as const) {
        expect(clayx(create("[GREENWARE] X"), { factory: t.f, client, stage, mode: "twin" }).exitCode).toBe(EXIT_DENIED);
      }
      expect(clayx(create("[GREENWARE] X"), { factory: t.f, client, stage: "research", mode: "twin" }).exitCode).toBe(0);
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
    const r = clayx(["workflows", "create"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "human", mode: "twin" });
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
    const r = clayx(["workflows", "create"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "build", mode: "twin" });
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

  test("a twin miss is a clean not_found, not a crash", () => {
    t = tempFactory();
    const r = clayx(["claygents", "list"], { factory: t.f, client: loadClient(t.f, "acme"), stage: "research", mode: "twin" });
    expect(r.exitCode).toBe(6);
    expect(r.stderr).toContain("twin has no recording");
  });
});

describe("bulk reads", () => {
  /** A stand-in `clay` that logs each call and answers as workspace ws_demo. */
  function fakeClay(root: string): string {
    const bin = join(root, "fake-clay");
    writeFileSync(
      bin,
      `#!/usr/bin/env bash
echo "$*" >> "${root}/clay-calls.txt"
sleep 0.2
echo '{"workspace":{"id":"ws_demo"},"id":"'"$3"'","ok":true}'
`,
    );
    chmodSync(bin, 0o755);
    return bin;
  }
  afterEach(() => delete process.env.GW_CLAY_BIN);

  test("clayxReads runs reads in parallel, in order, with one workspace check; writes still check every time", async () => {
    t = tempFactory();
    process.env.GW_CLAY_BIN = fakeClay(t.f.root);
    const client = loadClient(t.f, "acme");
    const o = { factory: t.f, client, stage: "human" as const, mode: "live" as const };
    const started = Date.now();
    const r = await clayxReads(["t_1", "t_2", "t_3", "t_4", "t_5", "t_6", "t_7", "t_8"].map((id) => ["functions", "get", id]), o, 4);
    expect(Date.now() - started).toBeLessThan(8 * 200); // concurrent, not one after another
    expect(r.map((x) => (x.json as { id: string }).id)).toEqual(["t_1", "t_2", "t_3", "t_4", "t_5", "t_6", "t_7", "t_8"]);
    const calls = () => readFileSync(join(t.f.root, "clay-calls.txt"), "utf8").trim().split("\n");
    expect(calls().filter((c) => c === "whoami").length).toBe(1);
    // A segment write re-checks the login even right after a passed check.
    clayx(["audiences", "create", "--entity-type", "companies", "--name", "[GREENWARE] X", "--filter", "{}"], o);
    expect(calls().filter((c) => c === "whoami").length).toBe(2);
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
    expect(run(["audiences", "create", "--entity-type", "companies", "--name", "[GREENWARE] X", "--filter", "{}"]).exitCode).toBe(0);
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

describe("web-enabled stages can't read record contents", () => {
  test("Research (web tools) is refused record reads; Build, Verify and people aren't", () => {
    t = tempFactory();
    const client = loadClient(t.f, "acme");
    const get = ["audiences", "records", "get", "--entity-type", "people", "--ids", "101"];
    const r = clayx(get, { factory: t.f, client, stage: "research", mode: "twin" });
    expect(r.exitCode).toBe(EXIT_DENIED);
    expect(r.stderr).toContain("record_read_denied");
    expect(clayx(["audiences", "records", "search-count", "--entity-type", "people"], { factory: t.f, client, stage: "research", mode: "twin" }).exitCode).toBe(0);
    expect(clayx(get, { factory: t.f, client, stage: "verify", mode: "twin" }).exitCode).toBe(0);
    expect(clayx(get, { factory: t.f, client, stage: "human", mode: "twin" }).exitCode).toBe(0);
    // With MCP off for research, the read is allowed again.
    t.f.config.agents.mcpStages = [];
    expect(clayx(get, { factory: t.f, client, stage: "research", mode: "twin" }).exitCode).toBe(0);
  });
});

describe("Verify approves its own test runs", () => {
  /** A stand-in `clay` with two pending approval requests and a published/unpublished switch. */
  function fakeClay(root: string, opts: { published?: boolean } = {}): string {
    const bin = join(root, "fake-clay");
    writeFileSync(
      bin,
      `#!/usr/bin/env bash
echo "$*" >> "${root}/clay-calls.txt"
ws='"workspace":{"id":"ws_demo"}'
case "$1 $2" in
  "whoami ") echo "{$ws}";;
  "approvals get")
    case "$3" in
      aar_test) echo "{$ws,\\"id\\":\\"aar_test\\",\\"action\\":\\"workflows.test-data.run\\",\\"decision\\":null,\\"input\\":{\\"workflowId\\":\\"wf_own\\"}}";;
      aar_other) echo "{$ws,\\"id\\":\\"aar_other\\",\\"action\\":\\"workflows.test-data.run\\",\\"decision\\":null,\\"input\\":{\\"workflowId\\":\\"wf_someone\\"}}";;
      aar_pub) echo "{$ws,\\"id\\":\\"aar_pub\\",\\"action\\":\\"workflows.publish\\",\\"decision\\":null,\\"input\\":{\\"workflowId\\":\\"wf_own\\"}}";;
      aar_done) echo "{$ws,\\"id\\":\\"aar_done\\",\\"action\\":\\"workflows.run\\",\\"decision\\":\\"approved\\",\\"input\\":{\\"workflowId\\":\\"wf_own\\"}}";;
    esac;;
  "workflows get") echo "{$ws,\\"id\\":\\"wf_own\\",\\"publishedSnapshotId\\":${opts.published ? '\\"snap_1\\"' : "null"}}";;
  "workflows runs") echo "{$ws,\\"data\\":[]}";;
  "approvals approve") echo "{$ws,\\"id\\":\\"$3\\",\\"decision\\":\\"approved\\"}";;
  *) echo "{$ws}";;
esac
`,
    );
    chmodSync(bin, 0o755);
    return bin;
  }
  afterEach(() => delete process.env.GW_CLAY_BIN);

  function setup(published = false) {
    t = tempFactory();
    process.env.GW_CLAY_BIN = fakeClay(t.f.root, { published });
    const play = createPlay(t.f, "acme", "champion job change");
    // The engine records the draft under review (signed); agent-written build.json is not trusted.
    writeFileSync(join(t.f.root, "plays", "acme", play.id, "build.json"), JSON.stringify({ workflowId: "wf_someone" }));
    writeFileSync(
      join(t.f.root, "plays", "acme", play.id, "snapshot.json"),
      JSON.stringify(signRecord(t.f.root, { workflowId: "wf_own", snapshotId: "wfs_1", takenAt: "2026-11-27T00:00:00Z", estimatedCredits: null })),
    );
    return { play, o: { factory: t.f, client: loadClient(t.f, "acme"), stage: "verify" as const, play, mode: "live" as const } };
  }

  test("a pending test run of the play's own unpublished draft is approved and metered as spend", () => {
    const { o } = setup();
    const r = clayx(["approvals", "approve", "aar_test"], o);
    expect(r.exitCode).toBe(0);
    expect(r.classified.cls).toBe("spend");
    expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8")).toContain("approvals approve aar_test");
  });

  test("anything else is refused before Clay is asked to approve", () => {
    const { o } = setup();
    const cases: Array<[string[], string]> = [
      [["approvals", "approve", "aar_other"], "not this play's draft"],
      [["approvals", "approve", "aar_pub"], "not a test run"],
      [["approvals", "approve", "aar_done"], "already approved"],
      [["approvals", "approve", "aar_test", "--always-allow"], "standing rules"],
    ];
    for (const [args, why] of cases) {
      const r = clayx(args, o);
      expect(r.exitCode).toBe(EXIT_DENIED);
      expect(r.stderr).toContain(why);
    }
    // Other stages and people at the terminal can't approve at all.
    expect(clayx(["approvals", "approve", "aar_test"], { ...o, stage: "build" }).exitCode).toBe(EXIT_DENIED);
    expect(clayx(["approvals", "approve", "aar_test"], { ...o, stage: "human", play: undefined }).exitCode).toBe(EXIT_DENIED);
    expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8")).not.toContain("approvals approve");
  });

  test("an unsigned or edited snapshot.json doesn't count", () => {
    const { o, play } = setup();
    const p = join(t.f.root, "plays", "acme", play.id, "snapshot.json");
    writeFileSync(p, readFileSync(p, "utf8").replace("wf_own", "wf_someone"));
    const r = clayx(["approvals", "approve", "aar_test"], o);
    expect(r.exitCode).toBe(EXIT_DENIED);
    expect(r.stderr).toContain("engine-recorded draft");
  });

  test("a published workflow's test runs are never approved by the factory", () => {
    const { o } = setup(true);
    const r = clayx(["approvals", "approve", "aar_test"], o);
    expect(r.exitCode).toBe(EXIT_DENIED);
    expect(r.stderr).toContain("unpublished drafts only");
  });

  test("an exhausted budget stops the approval", () => {
    const { o, play } = setup();
    const p = loadPlay(t.f, play);
    savePlay(t.f, { ...p, spend: { ...p.spend, actualCredits: t.f.config.maxCreditsPerPlay } });
    expect(clayx(["approvals", "approve", "aar_test"], o).exitCode).toBe(EXIT_BUDGET);
  });
});
