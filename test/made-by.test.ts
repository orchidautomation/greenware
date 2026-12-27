/** What a create that got no clear answer may be taken to have made, and what a person settles (ORCHID-787). */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canBeMadeBy, CLOCKS_APART_MS, foundLine, whyNot } from "../src/clay/made-by.ts";
import { addResource, dropPendingResource, loadResources, type ResourceKind } from "../src/clay/resources.ts";
import { retirePlay } from "../src/core/actions.ts";
import { loadClient } from "../src/core/factory.ts";
import { appendJsonl } from "../src/core/fsutil.ts";
import { ledgerPath } from "../src/core/ledger.ts";
import { createPlay, loadPlay, refString, setStatus } from "../src/core/play.ts";
import { recordAnswer } from "../src/core/said-done.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(30_000);
let t: TempFactory | undefined;
const original = process.env.GW_CLAY_BIN;
afterEach(() => {
  t?.cleanup();
  t = undefined;
  if (original === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = original;
});

const SENT = "2026-12-27T12:00:00.000Z";
const at = (ms: number) => new Date(Date.parse(SENT) + ms).toISOString();

describe("canBeMadeBy", () => {
  const read = (live: unknown[] = [], get?: Record<string, unknown>) => (args: string[]) => (args[1] === "get" ? get : { scope: "live", data: live });
  const why = (kind: ResourceKind, row: Record<string, unknown>, since: string | undefined = SENT, r = read(), until: string | undefined = at(5000)) => {
    const x = canBeMadeBy({ kind, row: { id: "x_1", name: "one", ...row }, since, until, read: r });
    return "unread" in x ? "unread" : (x.found.why ?? "ours");
  };

  test("only what was made while the create could have been running is ours, two minutes either way, whatever its kind", () => {
    for (const kind of ["workflow", "audience", "field", "signal", "schedule", "alert", "routine", "function"] as const) {
      const row = kind === "workflow" ? { publishedSnapshotId: null } : {};
      expect([kind, why(kind, { ...row, createdAt: at(1000) }), why(kind, { ...row, createdAt: at(-CLOCKS_APART_MS) }), why(kind, { ...row, createdAt: at(-CLOCKS_APART_MS - 1) })]).toEqual([kind, "ours", "ours", "older"]);
      expect([kind, why(kind, { ...row, createdAt: at(5000 + CLOCKS_APART_MS) }), why(kind, { ...row, createdAt: at(5000 + CLOCKS_APART_MS + 1) }), why(kind, { ...row, createdAt: at(3 * 24 * 3600_000) })]).toEqual([kind, "ours", "later", "later"]);
      if (kind !== "workflow") expect([kind, why(kind, {}), why(kind, { createdAt: at(0) }, "not a time"), why(kind, { createdAt: at(0) }, SENT, read(), "not a time")]).toEqual([kind, "undated", "send time unknown", "send time unknown"]);
    }
  });

  test("a person reads which of the two times is unknown", () => {
    const line = (row: Record<string, unknown>, since: string | undefined) => {
      const x = canBeMadeBy({ kind: "signal", row: { id: "x_1", name: "one", ...row }, since, until: at(5000), read: read() });
      return "found" in x ? `${foundLine(x.found)}, and ${whyNot(x.found)}` : "";
    };
    expect(line({ createdAt: "2025-01-01T00:00:00.000Z" }, undefined)).toBe('"one" (x_1), created 2025-01-01 00:00 UTC, and Greenware has no record of when this call was sent');
    expect(line({ runStatus: "Active" }, SENT)).toBe('"one" (x_1), created at a time Clay doesn\'t say, active, and Clay doesn\'t say when it was created');
  });

  test("a workflow that runs, or that Clay doesn't say doesn't, is never ours", () => {
    const now = { createdAt: at(0) };
    expect(why("workflow", { ...now, publishedSnapshotId: "snap_1" })).toBe("published");
    expect(why("workflow", { ...now, publishedSnapshotId: null }, SENT, read([{ id: "trg_1" }]))).toBe("published");
    expect(why("workflow", now, SENT, read([], { id: "x_1" }))).toBe("publication unknown");
    expect(why("workflow", now, SENT, read([], { id: "x_1", publishedSnapshotId: null }))).toBe("ours");
    expect(why("workflow", now, SENT, () => undefined)).toBe("unread");
    // Clay publishes a function as it makes it.
    expect(why("function", { ...now, publishedSnapshotId: "snap_1" })).toBe("ours");
  });
});

/** Of each kind: its create, its list in Clay, and what retiring one of the play's own does. */
const KINDS = [
  ["field", ["audiences", "fields", "create", "--entity-type", "companies", "--name", "Tier"], "audiences fields", "audiences fields update x_1", { entityType: "companies" }],
  ["signal", ["signals", "create", "--name", "Tier"], "signals list", "signals pause x_1", {}],
  ["schedule", ["schedules", "create", "--input", '{"name":"Tier"}'], "schedules list", "schedules update x_1", {}],
  ["alert", ["workflows", "alerts", "create", "wf_1", "--input", '{"name":"Tier"}'], "workflows alerts", null, { workflowId: "wf_1" }],
  ["routine", ["routines", "create", "--input", '{"name":"Tier"}'], "routines list", null, {}],
] as const;

describe("retiring a play after an unclear create", () => {
  /** `row`: what else Clay shows of the "Tier" it lists. `others`: more rows of that list. */
  function unclear([kind, args, list, , more]: (typeof KINDS)[number], row: string, others = "") {
    t = tempFactory();
    const { f } = t;
    f.config.clay = "live";
    const client = loadClient(f, "acme");
    const play = createPlay(f, "acme", "watch accounts", { id: "watch" });
    setStatus(f, loadPlay(f, play), "stopped", "done with it");
    process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"${list}") case "$3" in update) echo '{"ok":true}';; *) echo '{"data":[{"id":"x_1","name":"Tier"${row}}${others}]}';; esac;;
"signals pause"|"schedules update") echo '{"id":"x_1"}';;`);
    appendJsonl(ledgerPath(f, "acme"), { ts: at(5000), play: refString(play), stage: "build", mode: "live", args, class: "build", exitCode: 81, callId: "c1", unanswered: true });
    addResource(f, client, { kind, id: `pending:${kind}:Tier`, name: "Tier", pending: true, call: "c1", since: SENT, play: refString(play), stage: "build", createdAt: at(5000), workspaceId: "ws_demo", mode: "live", ...more });
    const changes = () => (existsSync(join(f.root, "clay-calls.txt")) ? readFileSync(join(f.root, "clay-calls.txt"), "utf8").split("\n") : []).filter((c) => /pause|update|archive|delete/.test(c));
    const ledger = () => readFileSync(ledgerPath(f, "acme"), "utf8");
    return { f, client, play, ledger, retire: (confirm = true) => retirePlay(f, play, confirm).join(" "), changes };
  }

  for (const k of KINDS) {
    const [kind, , , cleanup] = k;
    test(`one ${kind} Clay doesn't date is asked about, never touched`, () => {
      const { f, client, retire, changes } = unclear(k, "");
      const said = retire();
      expect(said).toContain('"Tier" (x_1), created at a time Clay doesn\'t say, and Clay doesn\'t say when it was created. Nothing was done to it');
      expect(said).toContain("If that is what the create made: gw client resolve-call acme c1 happened --use x_1. If it isn't: gw client resolve-call acme c1 did-not-happen");
      expect([changes(), loadResources(f, client).map((r) => r.pending)]).toEqual([[], [true]]);
      // A "happened" that names none changes nothing, and may still be completed.
      recordAnswer(f, "acme", "c1", "happened", { by: "pat" });
      expect(retire()).toContain("happened --use x_1");
      expect(changes()).toEqual([]);
      recordAnswer(f, "acme", "c1", "happened", { by: "pat", use: "x_1" });
      retire();
      expect(loadResources(f, client)).toMatchObject([{ kind, id: "x_1" }]);
      if (cleanup) expect(changes()).toEqual([expect.stringContaining(cleanup)]);
      else expect(changes()).toEqual([]);
    });

    test(`a ${kind} of the person's own, named by a wrong id, is refused with nothing recorded and never touched`, () => {
      const theirs = ',{"id":"x_2","name":"Client renewal alerts","runStatus":"Active","status":"active","enabled":true}';
      const { f, client, ledger, retire, changes } = unclear(k, "", theirs);
      const before = ledger();
      const use = (id: string) => () => recordAnswer(f, "acme", "c1", "happened", { by: "pat", use: id });
      expect(use("x_2")).toThrow(`Clay shows the ${kind} "Client renewal alerts" (x_2), created at a time Clay doesn't say, active, and the create asked for one named "Tier". Greenware doesn't use it. Nothing was recorded. If the create made nothing: gw client resolve-call acme c1 did-not-happen`);
      // Something of another kind, or nothing at all.
      expect(use("y_9")).toThrow(`Clay lists no ${kind} with the id "y_9", and the create was for a ${kind} named "Tier". Nothing was recorded.`);
      expect(ledger()).toBe(before);
      // An answer an earlier gw took without looking: the name still has to be the one asked for.
      appendJsonl(ledgerPath(f, "acme"), { phase: "resolved", callId: "c1", ts: at(9000), outcome: "happened", by: "pat", use: "x_2" });
      expect(retire()).toContain('x_2 is called "Client renewal alerts" there, not "Tier". Nothing was done to it');
      expect([changes(), loadResources(f, client).map((r) => r.pending)]).toEqual([[], [true]]);
      const right = recordAnswer(f, "acme", "c1", "happened", { by: "pat", use: "x_1" });
      expect(right.tells).toContain(`Greenware will use the ${kind} "Tier" (x_1), created at a time Clay doesn't say. If that isn't what the create made, say so before anything else runs for this play: gw client resolve-call acme c1 did-not-happen`);
      // It can still be taken back.
      recordAnswer(f, "acme", "c1", "did-not-happen", { by: "pat" });
      retire();
      expect([changes(), loadResources(f, client)]).toEqual([[], []]);
    });

    test(`a ${kind} Clay can't show is not recorded, and one made after the create had ended is asked about`, () => {
      const { f, ledger, retire, changes } = unclear(k, `,"createdAt":"${at(3 * 24 * 3600_000)}"`);
      const before = ledger();
      const fake = process.env.GW_CLAY_BIN;
      process.env.GW_CLAY_BIN = join(f.root, "no-such-clay");
      expect(() => recordAnswer(f, "acme", "c1", "happened", { by: "pat", use: "x_1" })).toThrow(/Greenware couldn't look "x_1" up in Clay\. .*Try again when Clay answers\. Nothing was recorded\./);
      expect(ledger()).toBe(before);
      process.env.GW_CLAY_BIN = fake;
      const said = retire();
      expect(said).toContain("and it was created after this call had ended. Nothing was done to it. If that is what the create made: gw client resolve-call acme c1 happened --use x_1. If it isn't");
      expect(changes()).toEqual([]);
    });

    test(`one ${kind} that isn't the play's stays as it is`, () => {
      const { f, client, retire, changes } = unclear(k, "");
      retire();
      recordAnswer(f, "acme", "c1", "did-not-happen", { by: "pat" });
      retire();
      expect([changes(), loadResources(f, client)]).toEqual([[], []]);
    });
  }

  for (const [kind, , list, cleanup, more] of KINDS) {
    test(`a ${kind} is shown under the name Clay has now, before and as it is retired`, () => {
      const { f, client, play, retire, changes } = unclear(KINDS[1], "", "");
      dropPendingResource(f, client, loadResources(f, client)[0]!);
      addResource(f, client, { kind, id: "x_1", name: "Tier", play: refString(play), stage: "build", createdAt: at(0), workspaceId: "ws_demo", mode: "live", ...more });
      const answers = (rows: string) => void (process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"${list}") case "$3" in update) echo '{"ok":true}';; *) ${rows};; esac;;\n"signals pause"|"schedules update") echo '{"id":"x_1"}';;`));
      answers("exit 5");
      expect(retire(false)).toContain("x_1 (its name in Clay couldn't be read; Greenware recorded it as Tier)");
      if (cleanup) expect(() => retire()).toThrow(`Greenware couldn't read what Clay calls ${kind} x_1 now`);
      expect(changes()).toEqual([]);
      answers(`echo '{"data":[{"id":"x_1","name":"Client renewal alerts"}]}'`);
      for (const confirm of [false, true]) expect(retire(confirm)).toContain("x_1 (Client renewal alerts; Greenware recorded it as Tier)");
      expect(changes()).toEqual(cleanup ? [expect.stringContaining(cleanup)] : []);
    });
  }

  test("one Clay dates needs no question: ours is cleaned up, an older one isn't", () => {
    const ours = unclear(KINDS[1], `,"createdAt":"${at(2000)}"`);
    ours.retire();
    expect(ours.changes()).toEqual([expect.stringContaining("signals pause x_1")]);
    t!.cleanup();
    const older = unclear(KINDS[1], ',"createdAt":"2025-01-01T00:00:00.000Z"');
    expect(older.retire()).toContain("was in Clay before it, so it stays as it is");
    expect(older.changes()).toEqual([]);
  });
});
