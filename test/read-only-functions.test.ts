/** A person says once that a table function only reads; every later play of the client uses it (ORCHID-739). */
import { afterEach, describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkDeclarations, openDeclarations, readToDeclare } from "../src/core/declarations.ts";
import { gateReviewLines } from "../src/core/review.ts";
import { covers, declareReadOnly, loadReadOnly, whatClayShows } from "../src/core/read-only-functions.ts";
import { answerOf, clayx } from "../src/clay/clayx.ts";
import { loadClient, PACKAGE_ROOT } from "../src/core/factory.ts";
import { createPlay, loadPlay, playDir, type PlayRef, readEvents } from "../src/core/play.ts";
import { claygentWrites, draftFacts, tableWrites } from "../src/core/draft-reach.ts";
import { signRecord } from "../src/core/integrity.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
/** What `gw` prints, on both streams. */
const cli = (args: string[], root: string): string => {
  const r = Bun.spawnSync([process.execPath, join(PACKAGE_ROOT, "src/cli/main.ts"), ...args], { cwd: root, env: { ...process.env, GREENWARE_STATE_DIR: join(root, ".state"), NO_COLOR: "1" } });
  return `${r.stdout}${r.stderr}`.replace(/\s+/g, " "); // it wraps long lines
};
afterEach(() => t?.cleanup());
/** Clay as a person's login reads it. */
const read = (args: string[]): unknown => {
  return answerOf(clayx(args, { factory: t.f, client: loadClient(t.f, "acme"), stage: "human", mode: t.f.config.clay }));
};
/** A table shown in full: one HTTP column with this method. */
const table = (method: string, more: object[] = []) => () => ({ data: [{ id: "f_1", type: "action", name: "Partner list", updatedAt: "1", settings: { actionPackageId: "pkg_clay", actionKey: "http-api-v2", inputsBinding: [{ name: "method", formulaText: method }] } }, ...more] });
const ids = () => loadReadOnly(t.f, "acme").functions.map((x) => x.id);
const file = () => join(t.f.root, "clients", "acme", "read-only-functions.json");
const catalog = () => writeFileSync(join(t.f.root, "clients", "acme", "functions.json"), JSON.stringify({ functions: [{ id: "function:t_suppress", name: "Suppression check" }, { id: "t_other", name: "Other" }] }));
/** A plan for a play on a signal, with these rows under Function reuse. */
const plan = (play: PlayRef, reuse: string, primitives = "") => {
  const dir = playDir(t.f, play);
  writeFileSync(join(dir, "plan.md"), `# Plan\n\n## Function reuse\n\n${reuse}\n\n## Primitives\n\n${primitives}\n\n## Graph\n\nt_graph_only\n`);
  copyFileSync(join(PACKAGE_ROOT, "fixtures/plays/champion-change/prereqs.json"), join(dir, "prereqs.json"));
};

test("declared of a table Clay shows in full, it holds for every play of that client and no other, until it changes or is taken back", () => {
  t = tempFactory();
  catalog();
  const vouch = '"Partner list" (http-api-v2) sends nothing and changes nothing, as that column is set up now';
  expect(declareReadOnly(t.f, "acme", "function:t_suppress", { note: "a lookup", by: "pat", play: "asks", read: table("GET") })).toEqual({ id: "t_suppress", name: "Suppression check", vouch, changed: true });
  expect(declareReadOnly(t.f, "acme", "t_suppress", { read: table("GET") }).changed).toBe(false);
  const holds = (now: () => unknown) => covers(loadReadOnly(t.f, "acme").functions, "t_suppress", whatClayShows("t_suppress", now), "any");
  expect([holds(table("GET")), holds(table("POST")), holds(table("GET", [{ id: "f_2", type: "basic", name: "New", settings: {} }]))]).toEqual([true, false, false]);
  // Said again of what it is now, it replaces the old word.
  expect(declareReadOnly(t.f, "acme", "t_suppress", { read: table("POST") }).changed).toBe(true);
  expect([holds(table("GET")), holds(table("POST")), ids().length]).toEqual([false, true, 1]);
  declareReadOnly(t.f, "acme", "t_suppress", { note: "a lookup", by: "pat", read: table("GET") });
  expect(loadReadOnly(t.f, "acme").functions).toMatchObject([{ id: "t_suppress", name: "Suppression check", note: "a lookup", by: "pat" }]);
  const play = createPlay(t.f, "acme", "lookalikes", { id: "later" });
  plan(play, "| suppression | `function:t_suppress` |\n| other | t_other |\n| spare | t_spare | not used |");
  expect(openDeclarations(t.f, play)).toEqual([{ id: "t_other", name: "Other" }]);
  expect(declareReadOnly(t.f, "acme", "t_suppress", { revoke: true, read }).changed).toBe(true);
  expect(ids()).toEqual([]);
});

test("declared of one Clay doesn't show in full, it holds for the play it names, and another play asks again", () => {
  t = tempFactory();
  catalog();
  // Clay names the function and shows none of its columns.
  const hidden = (args: string[]) => (args[0] === "functions" ? { id: "t_suppress", name: "Suppression check" } : null);
  expect(() => declareReadOnly(t.f, "acme", "t_suppress", { read: hidden })).toThrow("gw client read-only acme t_suppress --play <play>");
  expect(declareReadOnly(t.f, "acme", "t_suppress", { read: hidden, play: "one" })).toMatchObject({ play: "one", changed: true });
  const mine = createPlay(t.f, "acme", "lookalikes", { id: "one" });
  const next = createPlay(t.f, "acme", "lookalikes", { id: "two" });
  for (const p of [mine, next]) plan(p, "| suppression | t_suppress |");
  expect([openDeclarations(t.f, mine).length, openDeclarations(t.f, next).length]).toEqual([0, 1]);
  declareReadOnly(t.f, "acme", "t_suppress", { read: hidden, play: "two" });
  expect([openDeclarations(t.f, mine).length, openDeclarations(t.f, next).length]).toEqual([0, 0]);
  // Taking it back takes back every word about it.
  declareReadOnly(t.f, "acme", "t_suppress", { revoke: true, read });
  expect(ids()).toEqual([]);
});

test("only a person can say it, only of a function that is there, and an edited file says nothing", () => {
  t = tempFactory();
  catalog();
  for (const key of ["GW_STAGE", "GW_PLAY", "GW_STAGE_PROOF"]) {
    process.env[key] = "x";
    try {
      expect(() => declareReadOnly(t.f, "acme", "t_suppress", { read })).toThrow("a person's to decide");
    } finally {
      delete process.env[key];
    }
  }
  expect(existsSync(file())).toBe(false);
  expect(() => declareReadOnly(t.f, "acme", "wf_1", { read })).toThrow("reads its steps itself");
  expect(() => declareReadOnly(t.f, "acme", "t_nope", { read })).toThrow("isn't in acme's function catalog");
  expect(() => declareReadOnly(t.f, "acme", "../x", { read })).toThrow("isn't the id of a table function");
  declareReadOnly(t.f, "acme", "t_suppress", { read: table("GET") });
  writeFileSync(file(), readFileSync(file(), "utf8").replace("t_suppress", "t_other"));
  expect(ids()).toEqual([]);
  expect(() => declareReadOnly(t.f, "acme", "t_other", { read })).toThrow("edited by hand");
});

test("while Clay can't be read nothing is declared, and nothing declared before counts", () => {
  t = tempFactory();
  catalog();
  const down = () => undefined;
  for (const id of ["t_suppress", "c_abc123"]) for (const play of [undefined, "one"]) expect(() => declareReadOnly(t.f, "acme", id, { read: down, ...(play ? { play } : {}) })).toThrow(`Clay gave no answer about ${id}`);
  expect(existsSync(file())).toBe(false);
  // An answer an older gw took while Clay was down fits nothing, not even the next time Clay is down.
  const seen = whatClayShows("t_suppress", down).seen;
  expect(covers([{ id: "t_suppress", by: "pat", at: "2026-01-01T00:00:00Z", seen, showed: "none of its columns", play: "one" }], "t_suppress", whatClayShows("t_suppress", down), "one")).toBe(false);
  // Taking one back needs nothing from Clay.
  declareReadOnly(t.f, "acme", "t_suppress", { read: table("GET") });
  expect(declareReadOnly(t.f, "acme", "t_suppress", { revoke: true, read: down }).changed).toBe(true);
});

test("an empty body, an error in place of one, or a list that can't be empty is a failed read, not an answer", () => {
  t = tempFactory();
  catalog();
  const play = createPlay(t.f, "acme", "lookalikes", { id: "one" });
  const agent = { id: "c_abc123", version: { id: "v2", number: 2 }, prompt: "Label it", tools: [] };
  declareReadOnly(t.f, "acme", "t_suppress", { read: table("GET") });
  declareReadOnly(t.f, "acme", "c_abc123", { read: () => agent });
  const kept = readFileSync(file(), "utf8");
  const nothing = [{}, { data: [] }, { data: null }, { error: { code: "internal_error", message: "no" } }, { error: "busy", message: "again" }, { error: { code: "x" }, data: [] }, { data: ["x"] }];
  for (const body of nothing) {
    const facts = draftFacts(t.f, play, () => body);
    const found = [tableWrites("t_suppress", facts), claygentWrites("c_abc123", facts)];
    // It counts as a write for now, and it neither fits what was declared nor ends it.
    expect([body, found]).toMatchObject([body, [[{ failed: true }], [{ failed: true }]]]);
    for (const id of ["t_suppress", "c_abc123"]) {
      expect(whatClayShows(id, () => body).unread).toBe(true);
      expect(() => declareReadOnly(t.f, "acme", id, { read: () => body, play: "one" })).toThrow(`Clay gave no answer about ${id}`);
    }
  }
  // Half an answer isn't one: the columns were hidden, and the function itself couldn't be read.
  expect(whatClayShows("t_other", (args) => (args[0] === "functions" ? {} : null)).unread).toBe(true);
  expect(readFileSync(file(), "utf8")).toBe(kept);
  expect(tableWrites("t_suppress", draftFacts(t.f, play, table("GET")))).toEqual([]);
  // What came through clayx is judged the same way.
  expect([{}, { error: { code: "x", message: "y" } }].map((json) => answerOf({ exitCode: 0, stderr: "", json }))).toEqual([undefined, undefined]);
  // A failed run says so in an `error` beside the rest of it.
  const run = { id: "wfr_1", status: "failed", error: { message: "a step failed" }, nodes: [] };
  expect(answerOf({ exitCode: 0, stderr: "", json: run })).toEqual(run);
});

test("a change of something Clay never showed is told as that", () => {
  t = tempFactory();
  const agent = (name: string) => () => ({ id: "c_abc123", name });
  declareReadOnly(t.f, "acme", "c_abc123", { read: agent("One"), play: "one" });
  const play = createPlay(t.f, "acme", "lookalikes", { id: "one" });
  const why = claygentWrites("c_abc123", draftFacts(t.f, play, agent("Two"))).map((x) => x.why).join();
  expect(why).toContain("when Clay showed none of its tools. Clay has since shown something else about it, though still none of its tools, so that answer is over");
});

test("a record from an earlier version is called that, declares nothing, and is replaced by the next declaration", () => {
  t = tempFactory();
  catalog();
  const old = { functions: [{ id: "t_suppress", by: "pat", at: "2026-12-01T00:00:00Z" }] };
  writeFileSync(file(), JSON.stringify(signRecord(t.f.root, old)));
  expect(loadReadOnly(t.f, "acme")).toMatchObject({ functions: [], older: true });
  const listed = cli(["client", "read-only", "acme"], t.f.root);
  expect(listed).toContain("written by an earlier version of Greenware");
  expect(listed).not.toContain("edited by hand");
  expect(declareReadOnly(t.f, "acme", "t_suppress", { read: table("GET") }).changed).toBe(true);
  expect(ids()).toEqual(["t_suppress"]);
  // One changed since it was signed is still called that.
  writeFileSync(file(), JSON.stringify({ ...signRecord(t.f.root, old), functions: [] }));
  expect(loadReadOnly(t.f, "acme").problem).toContain("edited by hand");
});

test("a note, a play or --revoke without the id it is about is refused, never dropped", () => {
  t = tempFactory();
  catalog();
  for (const lost of [["--note", "a lookup"], ["--play", "asks"], ["--revoke"]]) {
    expect(cli(["client", "read-only", "acme", ...lost], t.f.root)).toContain(`gw client read-only acme with ${lost[0]} needs the function, agent or address it is about, so nothing was saved`);
  }
  expect(cli(["client", "read-only", "acme"], t.f.root)).not.toContain("nothing was saved");
});

test("a saved Claygent is declared by its own id, which no catalog holds", () => {
  t = tempFactory();
  catalog();
  const agent = () => ({ id: "c_abc123", version: { id: "v2", number: 2 }, prompt: "Label it", tools: [] });
  expect(declareReadOnly(t.f, "acme", "c_abc123", { by: "pat", read: agent })).toEqual({ id: "c_abc123", changed: true, vouch: "this agent sends nothing and changes nothing, with no tools now, at version 2 and at the older ones a step may still use" });
  expect(ids()).toEqual(["c_abc123"]);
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
      `"functions get") echo '{"id":"'$3'"}';;`,
    ].join("\n"));
    t.f.config.clay = "live";
  }
  const asked = (play: PlayRef) => gateReviewLines(t.f, loadPlay(t.f, play), "A").map((l) => l.text.slice(2)).filter((x) => x.includes("client read-only") || x.startsWith("If "));

  test("columns and tools that settle it are not asked about; what is left has its command and the warning", () => {
    t = tempFactory();
    clay();
    const play = createPlay(t.f, "acme", "lookalikes", { id: "asks" });
    plan(play, "| a | t_reads |\n| b | t_writes |\n| c | t_http |\n| d | t_closed |", "4. Agent (Claygent `c_first1`): label\n5. Agent (Claygent `c_older3`): research");
    checkDeclarations(t.f, play);
    expect(openDeclarations(t.f, play)).toMatchObject([{ id: "t_http", name: "t_http" }, { id: "t_closed", name: "t_closed" }, { id: "c_older3", name: "Old agent" }]);
    expect(asked(play)).toEqual([
      expect.stringContaining("Nothing waits for this. Say it only of one that changes nothing and sends nothing: a wrong declaration could let a test send something real."),
      "  gw client read-only acme t_http --play asks", "  gw client read-only acme t_closed --play asks", "  gw client read-only acme c_older3 --play asks",
    ]);
    // Each says what the person vouches for, and for how long.
    const shown = gateReviewLines(t.f, loadPlay(t.f, play), "A").map((l) => l.text.slice(2));
    expect(shown).toContain('  you\'d vouch that "Partner list" (http-api-v2) sends nothing and changes nothing, as that column is set up now. It holds for this play, until Clay shows a change:');
    expect(shown).toContain("  Old agent: you'd vouch that this agent sends nothing and changes nothing, with no tools now, at version 3 and at the older ones a step may still use. It holds for this play, until Clay shows a change:");
    declareReadOnly(t.f, "acme", "c_older3", { read, play: "asks" });
    expect(asked(play)).toHaveLength(3);
  });

  // The champion-change play as Plan left it: one table function, and an agent Build makes.
  test("a moment's outage of one read refuses the declaration; Clay's own no to it doesn't", () => {
    t = tempFactory();
    catalog();
    const answer = (code: string, exit: number) => clay([`"tables columns") echo '{"error":{"code":"${code}","message":"no"}}' >&2; exit ${exit};;`, `"functions get") echo '{"id":"t_suppress","name":"Suppression check"}';;`]);
    const declare = () => declareReadOnly(t.f, "acme", "t_suppress", { play: "one", read: readToDeclare(t.f, "acme", "t_suppress") });
    for (const [code, exit] of [["network_error", 5], ["rate_limited", 4], ["auth_expired", 3], ["internal_error", 1]] as const) {
      answer(code, exit);
      expect(declare).toThrow("Clay gave no answer about t_suppress");
    }
    expect(ids()).toEqual([]);
    for (const [code, exit] of [["plan_upgrade_required", 1], ["auth_forbidden", 3]] as const) {
      answer(code, exit);
      expect(declare()).toMatchObject({ play: "one", changed: true });
      declareReadOnly(t.f, "acme", "t_suppress", { revoke: true, read });
    }
  });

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
    // Clay shows nothing of it, so the word given for one play isn't used for the next.
    clay();
    declareReadOnly(t.f, "acme", "t_suppress", { read, play: "closed" });
    expect(openDeclarations(t.f, loadPlay(t.f, { client: "acme", id: "closed" }))).toEqual([]);
    expect(openDeclarations(t.f, champion("next")).map((x) => x.id)).toEqual(["t_suppress"]);
  });

  test("once Clay has shown something else, the word is over in every play, and Gate A and the list say what changed", () => {
    t = tempFactory();
    catalog();
    const answers = (columns: string) => clay([`"tables columns") ${columns};;`, `"functions get") echo '{"id":"t_suppress"}';;`]);
    const NO = `echo '{"error":{"code":"auth_forbidden","message":"no"}}' >&2; exit 3`;
    answers(NO);
    const [one, two] = ["one", "two"].map((id) => createPlay(t.f, "acme", "lookalikes", { id }));
    for (const p of [one!, two!]) {
      plan(p, "| suppression | t_suppress |");
      declareReadOnly(t.f, "acme", "t_suppress", { play: p.id, read });
    }
    // No answer at the gate asks nobody again: the word may still fit, and it is checked before every test.
    answers("exit 5");
    checkDeclarations(t.f, one!);
    expect(openDeclarations(t.f, one!)).toEqual([]);
    // A task column: known to write, so there is nothing to ask. Hidden again, both plays ask.
    answers(`echo '${JSON.stringify({ data: [column("Task", "salesforce-create-task")] })}'`);
    checkDeclarations(t.f, one!);
    expect(openDeclarations(t.f, one!)).toEqual([]);
    answers(NO);
    const today = new Date().toISOString().slice(0, 10);
    const over = `A person said on ${today} that it only reads, when Clay showed none of its columns. Clay has since shown the column "Task" (salesforce-create-task), so that answer is over`;
    for (const p of [one!, two!]) {
      checkDeclarations(t.f, p);
      expect(openDeclarations(t.f, p)).toMatchObject([{ id: "t_suppress", ended: over }]);
      expect(gateReviewLines(t.f, loadPlay(t.f, p), "A").map((l) => l.text)).toContain(`  Suppression check: ${over}.`);
    }
    const listed = cli(["client", "read-only", "acme"], t.f.root);
    expect(listed).toContain("over (one)");
    expect(listed).toContain(`t_suppress in one: ${over}. A play that needs it asks again.`);
    // Said again for one play, the other still asks.
    expect(declareReadOnly(t.f, "acme", "t_suppress", { play: "one", read }).changed).toBe(true);
    expect([openDeclarations(t.f, one!).length, openDeclarations(t.f, two!).length]).toEqual([0, 1]);
    declareReadOnly(t.f, "acme", "t_suppress", { revoke: true, read });
    expect(ids()).toEqual([]);
  });

  test("declared for every play of a table shown in full: hiding it ends nothing, another setting does, and for good", () => {
    t = tempFactory();
    catalog();
    declareReadOnly(t.f, "acme", "t_suppress", { read: table("GET") });
    const play = createPlay(t.f, "acme", "lookalikes", { id: "whole" });
    const writes = (answer: unknown) => tableWrites("t_suppress", draftFacts(t.f, play, (a) => (a[0] === "tables" ? answer : null))).map((x) => x.why);
    const failed = tableWrites("t_suppress", draftFacts(t.f, play, () => undefined));
    expect(failed).toMatchObject([{ failed: true }]);
    expect([writes(table("GET")()), writes(null).length, writes(table("GET")())]).toEqual([[], 1, []]);
    expect(writes(table("POST")())).toEqual([expect.stringContaining('when Clay showed the column "Partner list" (http-api-v2). Clay has since shown the column "Partner list" (http-api-v2), set up differently, so that answer is over')]);
    expect(writes(table("GET")())).toEqual([expect.stringContaining("so that answer is over")]);
  });

  test("a play that listens to no signal is asked too, because no test of it runs through a function that may write (ORCHID-752)", () => {
    t = tempFactory();
    clay();
    const play = createPlay(t.f, "acme", "lookalikes", { id: "plain" });
    plan(play, "| a | t_reads |\n| d | t_closed |");
    writeFileSync(join(playDir(t.f, play), "prereqs.json"), readFileSync(join(playDir(t.f, play), "prereqs.json"), "utf8").replaceAll("audience_signal", "audience_scheduled"));
    checkDeclarations(t.f, play);
    expect(openDeclarations(t.f, play).map((x) => x.id)).toEqual(["t_closed"]);
    expect(asked(play)).toEqual([expect.stringContaining("won't run a test through it"), "  gw client read-only acme t_closed --play plain"]);
    // A plan that reuses nothing costs no read and is asked nothing.
    const bare = createPlay(t.f, "acme", "lookalikes", { id: "bare" });
    plan(bare, "None.");
    checkDeclarations(t.f, bare);
    expect(readEvents(t.f, bare).filter((e) => "declarations" in (e.data ?? {}))).toEqual([]);
  });
});

test("a declaration says that Gate B of a play that is already built goes by its last Build", () => {
  t = tempFactory();
  catalog();
  createPlay(t.f, "acme", "lookalikes", { id: "p-01" });
  const said = cli(["client", "read-only", "acme", "t_suppress", "--play", "p-01"], t.f.root);
  expect(said).toContain("What Gate B says of a draft that is already built comes from its last Build, so this counts there from the next one.");
});
