/** A person says once that a table function only reads; every later play of the client uses it (ORCHID-739). */
import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkDeclarations, openDeclarations } from "../src/core/declarations.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { declareReadOnly, loadReadOnly, readOnlyIds } from "../src/core/read-only-functions.ts";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { createPlay, loadPlay, playDir, type PlayRef, readEvents } from "../src/core/play.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());
const file = () => join(t.f.root, "clients", "acme", "read-only-functions.json");
const catalog = () => writeFileSync(join(t.f.root, "clients", "acme", "functions.json"), JSON.stringify({ functions: [{ id: "function:t_suppress", name: "Suppression check" }, { id: "t_other", name: "Other" }] }));
/** A plan for a play on a signal, with these rows under Function reuse. */
const plan = (play: PlayRef, reuse: string, primitives = "") => {
  const dir = playDir(t.f, play);
  writeFileSync(join(dir, "plan.md"), `# Plan\n\n## Function reuse\n\n${reuse}\n\n## Primitives\n\n${primitives}\n\n## Graph\n\nt_graph_only\n`);
  copyFileSync(join(PACKAGE_ROOT, "fixtures/plays/champion-change/prereqs.json"), join(dir, "prereqs.json"));
};

test("declared once, it holds for every play of that client and no other, until it is taken back", () => {
  t = tempFactory();
  catalog();
  expect(declareReadOnly(t.f, "acme", "function:t_suppress", { note: "a lookup", by: "pat" })).toEqual({ id: "t_suppress", name: "Suppression check", changed: true });
  expect(declareReadOnly(t.f, "acme", "t_suppress").changed).toBe(false);
  expect(loadReadOnly(t.f, "acme").functions).toMatchObject([{ id: "t_suppress", name: "Suppression check", note: "a lookup", by: "pat" }]);
  const play = createPlay(t.f, "acme", "lookalikes", { id: "later" });
  plan(play, "| suppression | `function:t_suppress` |\n| other | t_other |\n| spare | t_spare | not used |");
  expect(openDeclarations(t.f, play)).toEqual([{ id: "t_other", name: "Other" }]);
  expect(declareReadOnly(t.f, "acme", "t_suppress", { revoke: true }).changed).toBe(true);
  expect(readOnlyIds(t.f, "acme").size).toBe(0);
});

test("only a person can say it, only of a function that is there, and an edited file says nothing", () => {
  t = tempFactory();
  catalog();
  for (const key of ["GW_STAGE", "GW_PLAY", "GW_STAGE_PROOF"]) {
    process.env[key] = "x";
    try {
      expect(() => declareReadOnly(t.f, "acme", "t_suppress")).toThrow("a person's to decide");
    } finally {
      delete process.env[key];
    }
  }
  expect(existsSync(file())).toBe(false);
  expect(() => declareReadOnly(t.f, "acme", "wf_1")).toThrow("reads its steps itself");
  expect(() => declareReadOnly(t.f, "acme", "t_nope")).toThrow("isn't in acme's function catalog");
  expect(() => declareReadOnly(t.f, "acme", "../x")).toThrow("isn't the id of a table function");
  declareReadOnly(t.f, "acme", "t_suppress");
  writeFileSync(file(), readFileSync(file(), "utf8").replace("t_suppress", "t_other"));
  expect(readOnlyIds(t.f, "acme").size).toBe(0);
  expect(() => declareReadOnly(t.f, "acme", "t_other")).toThrow("edited by hand");
});

test("a saved Claygent is declared by its own id, which no catalog holds", () => {
  t = tempFactory();
  catalog();
  expect(declareReadOnly(t.f, "acme", "c_abc123", { by: "pat" })).toEqual({ id: "c_abc123", changed: true });
  expect(readOnlyIds(t.f, "acme")).toEqual(new Set(["c_abc123"]));
});

describe("Gate A asks only about what Clay doesn't show", () => {
  const before = process.env.GW_CLAY_BIN;
  afterEach(() => void (before === undefined ? delete process.env.GW_CLAY_BIN : (process.env.GW_CLAY_BIN = before)));
  const column = (name: string, actionKey: string) => ({ type: "action", id: `f_${name}`, name, updatedAt: "2026-01-01T00:00:00Z", settings: { actionPackageId: "pkg_clay", actionKey } });
  /** Clay as it answers a login that may read columns: `t_reads` only looks up, `t_writes` makes a task, `t_http` calls the web. */
  function clay(cases: string[] = []) {
    process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, [
      ...cases,
      `"tables columns") case "$4" in t_reads) echo '${JSON.stringify({ data: [column("Find", "lookup-audiences-record")] })}';; t_writes) echo '${JSON.stringify({ data: [column("Task", "salesforce-create-task")] })}';; t_http) echo '${JSON.stringify({ data: [column("Partner list", "http-api-v2")] })}';; *) echo '{"error":{"code":"auth_forbidden","message":"Enterprise"}}' >&2; exit 3;; esac;;`,
      `"claygents get") case "$3" in c_first1) echo '{"id":"c_first1","name":"Labeller","version":{"id":"v1","number":1},"tools":[]}';; *) echo '{"id":"'$3'","name":"Old \\u001b agent","version":{"id":"v3","number":3},"tools":[]}';; esac;;`,
    ].join("\n"));
    t.f.config.clay = "live";
  }
  const asked = (play: PlayRef) => gateReviewLines(t.f, loadPlay(t.f, play), "A").map((l) => l.text).filter((x) => x.includes("client read-only") || x.startsWith("If "));

  test("columns and tools that settle it are not asked about; what is left has its command and the warning", () => {
    t = tempFactory();
    clay();
    const play = createPlay(t.f, "acme", "lookalikes", { id: "asks" });
    plan(play, "| a | t_reads |\n| b | t_writes |\n| c | t_http |\n| d | t_closed |", "4. Agent (Claygent `c_first1`): label\n5. Agent (Claygent `c_older3`): research");
    checkDeclarations(t.f, play);
    expect(openDeclarations(t.f, play)).toEqual([{ id: "t_http", name: "t_http" }, { id: "t_closed", name: "t_closed" }, { id: "c_older3", name: "Old agent" }]);
    expect(asked(play)).toEqual([
      expect.stringContaining("Nothing waits for this. Say it only of one that changes nothing and sends nothing: a wrong declaration could let a test send something real."),
      "  gw client read-only acme t_http", "  gw client read-only acme t_closed", "  gw client read-only acme c_older3",
    ]);
    declareReadOnly(t.f, "acme", "c_older3");
    expect(asked(play)).toHaveLength(3);
  });

  // The champion-change play as Plan left it: one table function, and an agent Build makes.
  test("the champion play needs one declaration at most, and none when Clay shows the table's columns", () => {
    t = tempFactory();
    const champion = (id: string) => {
      const play = createPlay(t.f, "acme", "champion", { id });
      for (const x of ["plan.md", "prereqs.json"]) copyFileSync(join(PACKAGE_ROOT, "fixtures/plays/champion-change", x), join(playDir(t.f, play), x));
      checkDeclarations(t.f, play);
      return play;
    };
    clay();
    expect(openDeclarations(t.f, champion("closed")).map((x) => x.id)).toEqual(["t_suppress"]);
    clay([`"tables columns") echo '${JSON.stringify({ data: [column("Find", "lookup-audiences-record")] })}';;`]);
    expect(openDeclarations(t.f, champion("shown"))).toEqual([]);
    // Said once, it holds for the client's next play too.
    clay();
    declareReadOnly(t.f, "acme", "t_suppress");
    expect(openDeclarations(t.f, champion("next"))).toEqual([]);
  });

  test("a play that listens to no signal is asked too, because no test of it runs through a function that may write (ORCHID-752)", () => {
    t = tempFactory();
    clay();
    const play = createPlay(t.f, "acme", "lookalikes", { id: "plain" });
    plan(play, "| a | t_reads |\n| d | t_closed |");
    writeFileSync(join(playDir(t.f, play), "prereqs.json"), readFileSync(join(playDir(t.f, play), "prereqs.json"), "utf8").replaceAll("audience_signal", "audience_scheduled"));
    checkDeclarations(t.f, play);
    expect(openDeclarations(t.f, play)).toEqual([{ id: "t_closed", name: "t_closed" }]);
    expect(asked(play)).toEqual([expect.stringContaining("won't run a test through it"), "  gw client read-only acme t_closed"]);
    // A plan that reuses nothing costs no read and is asked nothing.
    const bare = createPlay(t.f, "acme", "lookalikes", { id: "bare" });
    plan(bare, "None.");
    checkDeclarations(t.f, bare);
    expect(readEvents(t.f, bare).filter((e) => "declarations" in (e.data ?? {}))).toEqual([]);
  });
});
