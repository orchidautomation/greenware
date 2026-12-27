/** ORCHID-603: the clayx guards around Clay CLI 1.32's flags, verbs and files. */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import twinHelp from "../fixtures/twin/clay-1.32.0.json" with { type: "json" };
import { classify } from "../src/clay/classes.ts";
import { allPages, argParts, BOOLEAN_FLAGS, clayx, type ClayCallOptions, EXIT_DENIED, unsafePathArg } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { advance, runCurrentStage } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { createPlay, playDir, type PlayRef } from "../src/core/play.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

let t: TempFactory;
afterEach(() => t?.cleanup());

const call = (play: PlayRef, stage: ClayCallOptions["stage"], ...args: string[]) =>
  clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), mode: "twin", stage, play });

/** The code on clayx's `{"error":{…}}` line, when clayx itself refused the call. */
const code = (r: { stderr: string; denied?: unknown }) => (r.denied ? (JSON.parse(r.stderr.trim()) as { error: { code: string } }).error.code : undefined);

describe("argParts: a boolean flag never takes the next word", () => {
  test.each([
    [["--nodes", "--rows", "r1"], "--nodes"],
    [["--verbose", "--rows", "r1"], "--verbose"],
    [["--dry-run", "--rows", "r1"], "--dry-run"],
    [["--json", "--rows", "r1"], "--json"],
    [["--include-system", "--rows", "r1"], "--include-system"],
    [["--wait", "--rows", "r1"], "--wait"],
  ])("%j", (words, flag) => {
    const { flags, positionals } = argParts(["workflows", "test-data", "run", "wf_1", ...words], 3);
    expect([flags.get(flag), flags.get("--rows"), positionals]).toEqual(["", "r1", ["wf_1"]]);
  });

  test("a boolean flag before the positional leaves it a positional", () => {
    for (const flag of ["--archived", "--all", "--live", "--replay", "--clear-filter", "--activate", "--resume-paused-runs", "--no-launch-sequences", "--wait"]) {
      expect(argParts(["audiences", "update", flag, "audseg_1"], 2).positionals).toEqual(["audseg_1"]);
    }
  });

  test("--wait takes its seconds, and a flag with a value still takes it", () => {
    const { flags, positionals } = argParts(["workflows", "runs", "get", "wfr_1", "--wait", "90", "--intent", "check it"], 3);
    expect([flags.get("--wait"), flags.get("--intent"), positionals]).toEqual(["90", "check it", ["wfr_1"]]);
  });

  test("--bulk is bare on `routines runs get` and takes a file on `routines runs start`", () => {
    expect(argParts(["routines", "runs", "get", "--bulk", "run_1"], 3).positionals).toEqual(["run_1"]);
    expect(argParts(["routines", "runs", "start", "r_1", "--bulk", "in.jsonl"], 3).positionals).toEqual(["r_1"]);
  });

  test("the flag table agrees with Clay 1.32's own help for every recorded command", () => {
    const wrong: string[] = [];
    for (const [command, { options }] of Object.entries(twinHelp.commands as Record<string, { options: Array<{ flag: string; arg: string | null }> }>)) {
      for (const { flag, arg } of options) {
        if (arg === "optional") continue; // --wait, covered above
        if (flag === "--bulk") continue; // differs by command, covered above
        if ((arg === null) !== BOOLEAN_FLAGS.has(flag)) wrong.push(`${command} ${flag}: ${arg}`);
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe("classification", () => {
  test("an export of sequence email events is gated at every step; reading audience exports stays a read", () => {
    expect(classify(["sequences", "events", "export", "get", "exp_1", "--output", "x.csv"]).cls).toBe("gated");
    expect(classify(["sequences", "events", "export", "start"]).cls).toBe("gated");
    expect(classify(["audiences", "export", "get", "exp_1"]).cls).toBe("read");
  });

  test("--intent rides along on workflows update; other flags still need a person", () => {
    expect(classify(["workflows", "update", "wf_1", "--name", "n", "--intent", "rename it"]).cls).toBe("build");
    expect(classify(["workflows", "update", "wf_1", "--intent", "x", "--default-input", "{}"]).cls).toBe("gated");
  });
});

/** A workflow play in the twin with one workflow and one trigger of its own, as Build would leave them. */
function built() {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes", { id: "p1" });
  const wf = (call(play, "build", "workflows", "create", "--name", "Mine").json as { id: string }).id;
  const trigger = (call(play, "build", "workflows", "triggers", "create", wf, "--input", '{"triggerType":"manual"}').json as { resourceId: string; workflowNodeId: string });
  const trg = trigger.resourceId;
  const input = JSON.stringify({ name: "Score", nodeType: "code", incomingEdges: [{ sourceNode: trigger.workflowNodeId }] });
  const node = (call(play, "build", "workflows", "nodes", "create", wf, "--input", input).json as { nodeId: string }).nodeId;
  call(play, "build", "workflows", "nodes", "update", wf, node, "--input", '{"nodeType":"code","code":"def run(x): return x"}');
  expect([wf, trg, node].every((id) => typeof id === "string")).toBe(true);
  return { play, wf, trg };
}

describe("spend and confirmation", () => {
  test("a trigger's file run is refused, with or without --limit: Clay never names its runs, and test rows do the same by name", () => {
    const { play, trg } = built();
    for (const limit of [[], ["--limit", "0"], ["--limit", "1"], ["--limit", "100000000"]]) {
      const refused = call(play, "verify", "workflows", "triggers", "csv", "run", trg, ...limit);
      expect(refused.denied).toBeTruthy();
      expect(code(refused)).toBe("budget_unbounded");
    }
    expect(call(play, "verify", "workflows", "triggers", "csv", "run", trg, "--", "--limit", "2").denied).toBeTruthy();
    expect(call(play, "verify", "workflows", "triggers", "csv", "run", trg, "--limit", "1").stderr).toContain(`--trigger ${trg} --rows <row ids>`);
  });

  test("a trigger's file run is refused once the workflow is published, which the draft's price says nothing about", () => {
    const { play, wf, trg } = built();
    const published = new ClayTwin(t.f.root).exec(["workflows", "publish", wf], t.f.root)!;
    expect([published.exitCode, published.stderr]).toEqual([0, ""]);
    expect(call(play, "verify", "workflows", "triggers", "csv", "run", trg, "--limit", "2").denied).toBeTruthy();
  });

  test("bulk stop needs a person", () => {
    const { play, wf } = built();
    expect(code(call(play, "verify", "workflows", "runs", "bulk", "stop", wf))).toBe("person_confirmation_required");
  });

  test("runs pause and resume take <workflowId> <runId>, and say so when the workflow id is missing", () => {
    const { play, wf } = built();
    for (const verb of ["pause", "resume"]) {
      expect(code(call(play, "verify", "workflows", "runs", verb, wf, "wfr_1"))).not.toBe("workflow_scope_denied");
      const bare = call(play, "verify", "workflows", "runs", verb, "wfr_1");
      expect(code(bare)).toBe("workflow_scope_denied");
      expect(bare.stderr).toContain("<workflowId> <runId>");
      expect(code(call(play, "verify", "workflows", "runs", verb, "wf_someoneElse", "wfr_1"))).toBe("workflow_scope_denied");
    }
  });
});

describe("--output cannot overwrite what the engine or the stage's tools own", () => {
  const setup = () => {
    t = tempFactory();
    const dir = playDir(t.f, createPlay(t.f, "acme", "lookalikes"));
    mkdirSync(join(dir, "approvals"), { recursive: true });
    mkdirSync(join(dir, "build"), { recursive: true });
    writeFileSync(join(dir, "setup.json"), "{}");
    symlinkSync(join(dir, "setup.json"), join(dir, "build", "link.json"));
    symlinkSync(join(dir, "published.json"), join(dir, "build", "dangling.json"));
    symlinkSync(join(dir, "approvals"), join(dir, "build", "ok-dir"));
    return dir;
  };

  test("engine records, Bun plant files, context and agent settings are refused, however they are spelled", () => {
    const dir = setup();
    const refused = [
      "state.json", "./build/../state.json", "STATE.JSON", "\u017Ftate.json", "bun\uFB01g.toml", "events.jsonl", "snapshot.json", "published.json", "function-contracts.json",
      "approvals/gate-a.json", "feedback/x.md", ".clay-recheck.json", "search-size.json", "segment-count.json", "segment-saved.json", "made-events.json", "setup.json ",
      "bunfig.toml", ".env", ".env.local", "package.json", "build/package.json", "node_modules/x/index.js", "build/node_modules/x.js",
      ".greenware/context/client.json", ".greenware/anything", ".claude/settings.json", "CLAUDE.md", "questions.json", "questions-round-2.json",
      "build/link.json", "build/dangling.json", "build/ok-dir/gate-a.json", join(dir, "state.json"),
    ];
    for (const value of refused) {
      expect([value, unsafePathArg(["--output", value], dir)]).toEqual([value, value]);
      expect([value, unsafePathArg([`--output=${value}`], dir)]).toEqual([value, value]);
    }
  });

  test("an ordinary new file in the play folder is allowed", () => {
    const dir = setup();
    for (const value of ["runs.csv", "build/export.json", "state.json.bak", "questions.md", "-"]) {
      expect([value, unsafePathArg(["--output", value], dir)]).toEqual([value, null]);
    }
    // Only --output writes: the engine's records stay readable as inputs.
    expect(unsafePathArg(["--input", "setup.json"], dir)).toBeNull();
  });

  test("clayx refuses the call and leaves the file alone", () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes");
    const state = join(playDir(t.f, play), "state.json");
    const before = readFileSync(state, "utf8");
    const r = call(play, "verify", "workflows", "runs", "export", "get", "exp_1", "--wait", "--output", "state.json");
    expect([r.exitCode, code(r)]).toEqual([EXIT_DENIED, "output_protected"]);
    expect(readFileSync(state, "utf8")).toBe(before);
  });
});

describe("function plays", () => {
  const runner = new ScriptedRunner("function");

  async function approved() {
    t = tempFactory({ gold: true });
    const ref = createPlay(t.f, "acme", "Normalize incoming domains as a reusable function", { id: "function-01" });
    expect((await advance(t.f, ref, { runner })).stage).toBe("gate_a");
    decideGate(t.f, ref, { gate: "A", decision: "approved" });
    return ref;
  }

  /** Run `body` as the current stage's agent, once: a function play may call Clay only while its stage runs. */
  async function asAgent<T>(ref: PlayRef, body: () => T): Promise<T> {
    let out: { value: T } | undefined;
    const probe: Runner = { name: "probe", async runStage() {
      out ??= { value: body() };
      return { ok: false, error: "probe only" };
    } };
    await runCurrentStage(t.f, ref, { runner: probe });
    return out!.value;
  }

  test("Build may also update the workflow and its triggers and groups, and test code; only on its own workflow", async () => {
    const ref = await approved();
    const other = createPlay(t.f, "acme", "another workflow", { id: "other" });
    const theirs = (call(other, "build", "workflows", "create", "--name", "Theirs").json as { id: string }).id;
    writeFileSync(join(playDir(t.f, ref), "rows.csv"), "domain\na.example\n");
    writeFileSync(join(playDir(t.f, ref), "node.py"), "def handler(context):\n    return {}\n");
    const got = await asAgent(ref, () => {
      const wf = (call(ref, "build", "workflows", "create", "--name", "Fn").json as { id: string }).id;
      const trg = (call(ref, "build", "workflows", "triggers", "create", wf, "--input", '{"triggerType":"manual"}').json as { resourceId: string }).resourceId;
      const refused = (stage: "build" | "verify", ...args: string[]) => code(call(ref, stage, ...args));
      return {
        allowed: [
          ["workflows", "update", wf, "--name", "Fn 2"],
          ["workflows", "triggers", "update", trg, "--input", '{"name":"u"}'],
          ["workflows", "triggers", "csv", "upload", trg, "--file", "rows.csv"],
          ["workflows", "groups", "add-nodes", wf, "wfg_1", "--node-ids", "n_1"],
          ["workflows", "code", "test", "--file", "node.py", "--inputs", "{}"],
        ].map((args) => [args.slice(0, 4).join(" "), refused("build", ...args)]),
        removeNodes: refused("build", "workflows", "groups", "remove-nodes", wf, "wfg_1", "--node-ids", "n_1"),
        theirs: refused("build", "workflows", "update", theirs, "--name", "x"),
        asVerify: refused("verify", "workflows", "code", "test", "--file", "node.py"),
      };
    });
    expect(got.allowed.filter(([, c]) => c !== undefined)).toEqual([]);
    expect(got.removeNodes).toBe("person_confirmation_required"); // removing group members stays a person's call
    expect(got.theirs).toBeDefined();
    expect(got.asVerify).toBeDefined(); // `code test` names no workflow, so it is tied to the stage that is running
  });

  test("Verify may add real test rows and run them with the flags that only shape the answer", async () => {
    const ref = await approved();
    expect((await runCurrentStage(t.f, ref, { runner })).stage).toBe("verify");
    const json = (name: string) => JSON.parse(readFileSync(join(playDir(t.f, ref), name), "utf8"));
    const { workflowId, triggerIds } = json("build.json");
    const got = await asAgent(ref, () => {
      const row = (call(ref, "verify", "workflows", "test-data", "seed", workflowId).json as { data: { id: string }[] }).data[0]!.id;
      const run = (...extra: string[]) => code(call(ref, "verify", "workflows", "test-data", "run", workflowId, "--trigger", triggerIds[0], ...extra, "--rows", row));
      return {
        add: code(call(ref, "verify", "workflows", "test-data", "add", workflowId, "--rows", "rec_1")),
        runs: [["--wait"], ["--nodes"], ["--verbose"], ["--node-id", "n_1"], ["--wait", "30"]].map((extra) => [extra.join(" "), run(...extra)]),
        live: run("--live"),
      };
    });
    expect(got.add).not.toBe("function_target_denied");
    expect(got.runs.filter(([, c]) => c === "function_target_denied")).toEqual([]);
    expect(got.live).toBeDefined(); // a flag that widens the run is still refused
  });
});

describe("allPages", () => {
  const pages = (bodies: unknown[]) => {
    const cursors: string[][] = [];
    const rows = allPages<number>((cursor) => (cursors.push(cursor), bodies[cursors.length - 1]));
    return { rows, cursors };
  };

  test("follows cursors to the end", () => {
    expect(pages([{ data: [1], cursor: "a" }, { data: [2], cursor: "b" }, { data: [3] }])).toEqual({ rows: [1, 2, 3], cursors: [[], ["--cursor", "a"], ["--cursor", "b"]] });
  });

  test.each([
    ["a later page fails", [{ data: [1], cursor: "a" }, undefined]],
    ["a cursor repeats", [{ data: [1], cursor: "a" }, { data: [2], cursor: "a" }]],
    ["a page isn't a list", [{ data: [1], cursor: "a" }, { error: "x" }]],
  ])("never returns part of a list: %s", (_, bodies) => {
    expect(pages(bodies).rows).toBeNull();
  });
});
