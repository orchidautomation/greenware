/** What a create that got no clear answer may be taken to have made, and what a person settles (ORCHID-787). */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canBeMadeBy, CLOCKS_APART_MS } from "../src/clay/made-by.ts";
import { addResource, loadResources, type ResourceKind } from "../src/clay/resources.ts";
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
  const why = (kind: ResourceKind, row: Record<string, unknown>, since: string | undefined = SENT, r = read()) => {
    const x = canBeMadeBy({ kind, row: { id: "x_1", name: "one", ...row }, since, read: r });
    return "unread" in x ? "unread" : (x.found.why ?? "ours");
  };

  test("the age counts for every kind, two minutes either way", () => {
    for (const kind of ["workflow", "audience", "field", "signal", "schedule", "alert", "routine", "function"] as const) {
      const row = kind === "workflow" ? { publishedSnapshotId: null } : {};
      expect([kind, why(kind, { ...row, createdAt: at(1000) }), why(kind, { ...row, createdAt: at(-CLOCKS_APART_MS) }), why(kind, { ...row, createdAt: at(-CLOCKS_APART_MS - 1) })]).toEqual([kind, "ours", "ours", "older"]);
      if (kind !== "workflow") expect([kind, why(kind, {}), why(kind, { createdAt: at(0) }, "not a time")]).toEqual([kind, "undated", "undated"]);
    }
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
  function unclear([kind, args, list, , more]: (typeof KINDS)[number], row: string) {
    t = tempFactory();
    const { f } = t;
    f.config.clay = "live";
    const client = loadClient(f, "acme");
    const play = createPlay(f, "acme", "watch accounts", { id: "watch" });
    setStatus(f, loadPlay(f, play), "stopped", "done with it");
    process.env.GW_CLAY_BIN = fakeClayBin(f.root, `"${list}") case "$3" in update) echo '{"ok":true}';; *) echo '{"data":[{"id":"x_1","name":"Tier"${row}}]}';; esac;;
"signals pause"|"schedules update") echo '{"id":"x_1"}';;`);
    appendJsonl(ledgerPath(f, "acme"), { ts: at(5000), play: refString(play), stage: "build", mode: "live", args, class: "build", exitCode: 81, callId: "c1", unanswered: true });
    addResource(f, client, { kind, id: `pending:${kind}:Tier`, name: "Tier", pending: true, call: "c1", since: SENT, play: refString(play), stage: "build", createdAt: at(5000), workspaceId: "ws_demo", mode: "live", ...more });
    const changes = () => (existsSync(join(f.root, "clay-calls.txt")) ? readFileSync(join(f.root, "clay-calls.txt"), "utf8").split("\n") : []).filter((c) => /pause|update|archive|delete/.test(c));
    return { f, client, retire: () => retirePlay(f, play, true).join(" "), changes };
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

    test(`one ${kind} that isn't the play's stays as it is`, () => {
      const { f, client, retire, changes } = unclear(k, "");
      retire();
      recordAnswer(f, "acme", "c1", "did-not-happen", { by: "pat" });
      retire();
      expect([changes(), loadResources(f, client)]).toEqual([[], []]);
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
