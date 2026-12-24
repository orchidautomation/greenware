import { afterEach, describe, expect, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { factoryBlueprintsDir, resolveBlueprints, snapshotBlueprints } from "../src/core/blueprints.ts";
import { constraintDecisionsIn, currentDecisions, decide, decisionLog, renderDecisions } from "../src/core/decisions.ts";
import { clientDir } from "../src/core/factory.ts";
import { loadFieldMap } from "../src/core/fields.ts";
import { acknowledge, loadAcks } from "../src/core/inbox-acks.ts";
import type { InboxItem } from "../src/core/inbox.ts";
import { acquireLease, newRunId } from "../src/core/lease.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { createPlay, loadPlay } from "../src/core/play.ts";
import { checkStandards, ClientFileError, confirmSaved, loadStandards, setStandard, standardsIn, withClientLock } from "../src/core/standards.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// ORCHID-767: many clients share one factory. Nothing private to one reaches another's play, and what gw says it saved
// is saved. The blueprint scrub is in test/promote.test.ts and test/client-isolation-scrub.test.ts.

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
let t: TempFactory;
afterEach(() => t?.cleanup());

const file = (name: string) => join(clientDir(t.f, "acme"), name);
const gwEnv = () => ({ ...process.env, GW_HOME: t.f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" });
function gw(...args: string[]) {
  const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd: t.f.root, env: gwEnv(), stdin: "ignore" });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

describe("a blueprint's unreviewed files stay in the factory", () => {
  function blueprint(id: string, files: Record<string, string>) {
    const dir = join(factoryBlueprintsDir(t.f.root), id);
    for (const [name, text] of Object.entries(files)) {
      mkdirSync(join(dir, name, ".."), { recursive: true });
      writeFileSync(join(dir, name), text);
    }
    return dir;
  }

  test("a play's context gets blueprint.md and the files it links to, never the draft, its report or a stray note", () => {
    t = tempFactory();
    blueprint("renewal-risk", {
      "blueprint.md": "# Blueprint: renewal risk (`renewal-risk`)\n\nRead [the personas](personas.md) and [a sample](samples/one%20row.json#top). Not [this](../../clients/acme/CLAUDE.md), [that](.notes.md) or [the draft](blueprint.draft.md). `stray.md` is only mentioned.\n",
      "personas.md": "RevOps lead\n",
      "samples/one row.json": "{}\n",
      "blueprint.draft.md": "Globex pays 40k\n",
      "scrub-report.md": "- Globex: line 3\n",
      "stray.md": "Globex notes\n",
      ".notes.md": "Globex\n",
    });
    const dirs = prepareStageContext(t.f, loadPlay(t.f, createPlay(t.f, "acme", "flag renewal risk")));
    const got = (readdirSync(join(dirs.blueprints, "renewal-risk"), { recursive: true }) as string[]).sort();
    expect(got).toEqual(["blueprint.md", "personas.md", "samples", "samples/one row.json"]);
  });

  test("a draft waiting beside a blueprint isn't an edit: the version plays record stays the same", async () => {
    t = tempFactory();
    const { blueprintHash, snapshotVersion, undeclaredFiles } = await import("../src/core/blueprints.ts");
    const dir = blueprint("renewal-risk", { "blueprint.md": "# Blueprint: renewal risk (`renewal-risk`)\n" });
    const before = blueprintHash(dir);
    blueprint("renewal-risk", { "blueprint.draft.md": "draft\n", "old/notes.md": "x\n" });
    expect(blueprintHash(dir)).toBe(before);
    expect(undeclaredFiles(dir)).toEqual(["blueprint.draft.md", "old/notes.md"]);
    const dest = join(t.f.root, "snap");
    snapshotBlueprints(t.f.root, dest);
    expect(snapshotVersion(dest, "renewal-risk")).toEqual({ source: "factory", hash: before });
    for (const b of resolveBlueprints(null)) expect(undeclaredFiles(b.dir), b.id).toEqual([]);
  });
});

describe("changes made at the same time are all saved", () => {
  test("standards, decisions, the field map and acknowledgements from four processes at once all survive", async () => {
    t = tempFactory();
    const start = String(Date.now() + 2_000);
    const who = ["a", "b", "c", "d"];
    const rounds = 6;
    const procs = who.map((w) => Bun.spawn(["bun", join(import.meta.dir, "client-isolation-worker.ts"), t.f.root, w, start, String(rounds)], { env: gwEnv(), stderr: "pipe" }));
    for (const p of procs) expect({ code: await p.exited, err: await new Response(p.stderr).text() }).toEqual({ code: 0, err: "" });
    const all = who.flatMap((w) => Array.from({ length: rounds }, (_, i) => `${w}${i}`)).sort();
    expect(loadStandards(t.f, "acme").map((s) => s.key.slice(5)).sort()).toEqual(all);
    expect(currentDecisions(t.f, "acme").map((d) => d.key.slice(7)).sort()).toEqual(all);
    expect(Object.keys(loadFieldMap(t.f, "acme")).map((k) => k.slice(8)).sort()).toEqual(all);
    expect(Object.keys(loadAcks(t.f, "acme")).map((k) => k.slice(5)).sort()).toEqual(all);
    // What agents read is written from the same state: the last writer's page holds everyone's rules.
    for (const x of all) {
      expect(readFileSync(file("standards.md"), "utf8")).toContain(`\`rule.${x}\``);
      expect(readFileSync(file("decisions.md"), "utf8")).toContain(`\`choice.${x}\``);
    }
  }, 60_000);

  test("the lock is the resource registry's, it can be taken again inside itself, and it is released after a failure", () => {
    t = tempFactory();
    const registry = { client: "acme", id: "resources.registry" };
    const busy = () => {
      const l = acquireLease(t.f, registry, newRunId());
      if ("busy" in l) return true;
      l.release();
      return false;
    };
    expect(withClientLock(t.f, "acme", () => withClientLock(t.f, "acme", busy))).toBe(true);
    expect(() => withClientLock(t.f, "acme", () => { throw new Error("no"); })).toThrow("no");
    expect(busy()).toBe(false);
  });

  test("a write that isn't in the file afterwards is an error, not a success", () => {
    expect(() => confirmSaved("acme", "standards.json", "geo.default", { v: 1 }, { v: 1 })).not.toThrow();
    for (const holds of [undefined, { v: 2 }]) expect(() => confirmSaved("acme", "standards.json", "geo.default", { v: 1 }, holds)).toThrow(/^Not saved: clients\/acme\/standards\.json doesn't hold geo\.default/);
  });
});

describe("a client file nobody can read names the client, the file, the line and the way out", () => {
  const caught = (fn: () => unknown): ClientFileError => {
    try {
      fn();
    } catch (e) {
      expect(e).toBeInstanceOf(ClientFileError);
      return e as ClientFileError;
    }
    throw new Error("it was read");
  };

  test("decisions.jsonl: a merge conflict, a torn line and a line that is no decision", () => {
    t = tempFactory();
    decide(t.f, "acme", { key: "outreach.sequencer", value: "instantly", by: "sam" });
    const good = readFileSync(file("decisions.jsonl"), "utf8");
    writeFileSync(file("decisions.jsonl"), `${good}<<<<<<< HEAD\n${good}=======\n${good}>>>>>>> theirs\n`);
    expect(caught(() => decisionLog(t.f, "acme"))).toMatchObject({ client: "acme", file: "decisions.jsonl", line: 2 });
    expect(caught(() => decisionLog(t.f, "acme")).message).toBe(
      "acme's decisions.jsonl can't be read: line 2 has an unresolved git merge conflict. Open clients/acme/decisions.jsonl, keep the lines you want from both sides, delete the <<<<<<<, ======= and >>>>>>> lines, then run the command again. Until then nothing that depends on it goes ahead.",
    );
    writeFileSync(file("decisions.jsonl"), `${good}\n${good.slice(0, 30)}`);
    expect(caught(() => currentDecisions(t.f, "acme")).message).toContain("line 3 isn't JSON (it may have been cut short). Fix clients/acme/decisions.jsonl, or restore it from git");
    for (const line of ["null", '{"key":"a.b"}']) {
      writeFileSync(file("decisions.jsonl"), `${good}${line}\n`);
      expect(caught(() => currentDecisions(t.f, "acme")).message).toContain("line 2 doesn't fit what gw writes there");
    }
  });

  test("a decision isn't added to a log nobody can read, and decisions.md isn't rewritten from it", () => {
    t = tempFactory();
    decide(t.f, "acme", { key: "outreach.sequencer", value: "instantly", by: "sam" });
    appendFileSync(file("decisions.jsonl"), '{"key":"reach.cool');
    const before = [readFileSync(file("decisions.jsonl"), "utf8"), readFileSync(file("decisions.md"), "utf8")];
    expect(() => decide(t.f, "acme", { key: "a.b", value: "x", by: "sam" })).toThrow(ClientFileError);
    expect(() => renderDecisions(t.f, "acme")).toThrow(ClientFileError);
    expect([readFileSync(file("decisions.jsonl"), "utf8"), readFileSync(file("decisions.md"), "utf8")]).toEqual(before);
  });

  test("standards.json: a merge conflict, a syntax error, a cut-off file and a wrong value each name their line", () => {
    t = tempFactory();
    setStandard(t.f, "acme", { key: "geo.default", rule: "US only", by: "sam" });
    setStandard(t.f, "acme", { key: "reach.cooldown", rule: "Wait 30 days", by: "sam" });
    const good = readFileSync(file("standards.json"), "utf8");
    const lines = good.split("\n");
    const lineOf = (text: string) => lines.findIndex((l) => l.includes(text)) + 1;
    const broken = (text: string) => {
      writeFileSync(file("standards.json"), text);
      const e = caught(() => loadStandards(t.f, "acme"));
      expect(e).toMatchObject({ client: "acme", file: "standards.json" });
      expect(() => setStandard(t.f, "acme", { key: "a.b", rule: "x y z" })).toThrow(ClientFileError);
      expect(readFileSync(file("standards.json"), "utf8")).toBe(text);
      return e;
    };
    const conflict = broken([...lines.slice(0, 5), "<<<<<<< HEAD", ...lines.slice(5)].join("\n"));
    expect([conflict.line, conflict.problem]).toEqual([6, "has an unresolved git merge conflict"]);
    const comma = broken(good.replace('"reach.cooldown",', '"reach.cooldown"'));
    expect([comma.line, comma.problem]).toEqual([lineOf("reach.cooldown") + 1, "isn't valid JSON"]);
    const at = good.indexOf("Wait 30");
    expect(broken(good.slice(0, at))).toMatchObject({ line: lineOf("Wait 30") });
    expect(broken("")).toMatchObject({ line: 1, problem: "ends before the JSON is complete (the file is empty or was cut short)" });
    const wrong = broken(good.replace('"rule": "Wait 30 days"', '"rule": 30'));
    expect(wrong.line).toBe(lineOf("Wait 30"));
    expect(wrong.problem).toContain("standards.1.rule");
  });

  test("a play whose snapshot can't be read is never checked as if the client had no rules", () => {
    t = tempFactory();
    const dir = join(t.f.root, "plays", "acme", "p1");
    const snapshot = join(dir, ".greenware", "context", "client");
    mkdirSync(snapshot, { recursive: true });
    expect(standardsIn(dir)).toEqual([]);
    writeFileSync(join(snapshot, "standards.json"), '{"standards": [');
    expect(caught(() => standardsIn(dir))).toMatchObject({ client: "acme", line: 1 });
    expect(() => checkStandards(dir, "# Plan\n", "plan.md")).toThrow(ClientFileError);
    writeFileSync(join(snapshot, "decisions.jsonl"), "<<<<<<< HEAD\n");
    expect(constraintDecisionsIn(dir)).toEqual({ decisions: [], problem: "decisions.jsonl line 1 has an unresolved git merge conflict" });
  });

  test("inbox-acks.json: the inbox still shows every item, and a new acknowledgement never replaces the others", () => {
    t = tempFactory();
    const item = { client: "acme", key: "k1", title: "a failed run" } as InboxItem;
    acknowledge(t.f, item, "Fixed overnight by the CRM team");
    const torn = readFileSync(file("inbox-acks.json"), "utf8").slice(0, -4);
    writeFileSync(file("inbox-acks.json"), torn);
    expect(loadAcks(t.f, "acme")).toEqual({});
    expect(() => acknowledge(t.f, { ...item, key: "k2" }, "Also fixed overnight")).toThrow(/acme's inbox-acks\.json can't be read: line \d+/);
    expect(readFileSync(file("inbox-acks.json"), "utf8")).toBe(torn);
  });

  test("fields.yaml: a merge conflict is called one, with its line", () => {
    t = tempFactory();
    writeFileSync(file("fields.yaml"), "fields:\n<<<<<<< HEAD\n  tier:\n    none: no\n=======\n>>>>>>> theirs\n");
    expect(() => loadFieldMap(t.f, "acme")).toThrow("clients/acme/fields.yaml can't be read: line 2 has an unresolved git merge conflict");
  });

  test("the CLI prints the line and the next step, not an internal error", () => {
    t = tempFactory();
    writeFileSync(file("decisions.jsonl"), "<<<<<<< HEAD\n");
    writeFileSync(file("standards.json"), "{\n");
    for (const [cmd, name] of [["decisions", "decisions.jsonl"], ["standards", "standards.json"]] as const) {
      const r = gw("client", cmd, "acme");
      expect(r.code).toBe(1);
      expect(r.err).toContain(`gw: acme's ${name} can't be read: line 1 `);
      expect(r.err).not.toContain("internal error");
    }
    expect(existsSync(file("decisions.md"))).toBe(false);
  });
});
