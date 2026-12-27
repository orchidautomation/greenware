/** What a create that got no clear answer may be taken to have made, and what a person settles (ORCHID-787). */
import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { canBeMadeBy, CLOCKS_APART_MS, foundLine, whyNot } from "../src/clay/made-by.ts";
import { checkUse, reconcilePending } from "../src/clay/clayx.ts";
import { addResource, dropPendingResource, loadResources, resourcesPath, type ResourceKind } from "../src/clay/resources.ts";
import { retirePlay, runPersonAction } from "../src/core/actions.ts";
import { loadClient } from "../src/core/factory.ts";
import { appendJsonl } from "../src/core/fsutil.ts";
import { acquireLease, newRunId } from "../src/core/lease.ts";
import { ledgerPath } from "../src/core/ledger.ts";
import { createPlay, loadPlay, playDir, refString, setStatus } from "../src/core/play.ts";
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
    const retire = (confirm = true, shown?: string) => retirePlay(f, play, confirm, shown).join(" ");
    /** Confirms with the code its preview prints. */
    const confirmed = () => retire(true, /--shown ([0-9a-f]{6})$/.exec(retire(false))![1]);
    return { f, client, play, ledger, retire, confirmed, changes };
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
      expect(use("x_2")).toThrow(`Clay shows the ${kind} "Client renewal alerts" (x_2), created at a time Clay doesn't say, active, and the create asked for one named "Tier". Greenware doesn't use it. If it is what the create made, give it the name "Tier" again in Clay, then run this again. Nothing was recorded. If the create made nothing: gw client resolve-call acme c1 did-not-happen`);
      // Something of another kind, or nothing at all.
      expect(use("y_9")).toThrow(`Clay lists no ${kind} with the id "y_9", and the create was for a ${kind} named "Tier". Nothing was recorded.`);
      expect(ledger()).toBe(before);
      // An answer an earlier gw took without looking: the name still has to be the one asked for.
      appendJsonl(ledgerPath(f, "acme"), { phase: "resolved", callId: "c1", ts: at(9000), outcome: "happened", by: "pat", use: "x_2" });
      expect(retire()).toContain('x_2 is called "Client renewal alerts" there, not "Tier". Nothing was done to it. If somebody renamed what the create made, give it the name "Tier" again in Clay, then run this again. If the create made nothing: gw client resolve-call acme c1 did-not-happen');
      expect([changes(), loadResources(f, client).map((r) => r.pending)]).toEqual([[], [true]]);
      const right = recordAnswer(f, "acme", "c1", "happened", { by: "pat", use: "x_1" });
      expect(right.tells).toContain(`Greenware will use the ${kind} "Tier" (x_1), created at a time Clay doesn't say. If that isn't what the create made, you can correct it until something in Clay is changed with it: gw client resolve-call acme c1 did-not-happen, or for another one gw client resolve-call acme c1 happened --use "<the id of the one it made>"`);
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

  for (const k of KINDS) {
    const [kind, , , cleanup] = k;
    const dated = `,"createdAt":"${at(60_000)}"`;
    const record = "gw client resolve-call acme c1";

    test(`a ${kind} made by hand a minute later: the preview settles nothing, and did-not-happen holds`, () => {
      const { f, client, play, retire, changes } = unclear(k, dated);
      const files = () => [resourcesPath(f, "acme"), join(playDir(f, play), "state.json"), join(playDir(f, play), "events.jsonl")].map((x) => readFileSync(x, "utf8"));
      const before = files();
      const preview = retire(false);
      expect(files()).toEqual(before);
      expect(preview).toContain(`Greenware judged ${kind} x_1 to be this play's own from its name and the time it was created, and nobody has confirmed it. If it isn't: ${record} did-not-happen`);
      recordAnswer(f, "acme", "c1", "did-not-happen", { by: "pat" });
      expect(retire()).toContain(`A person recorded that the create of ${kind} "Tier" made nothing, so whatever has that name in Clay stays as it is.`);
      expect([changes(), loadResources(f, client)]).toEqual([[], []]);
    });

    test(`a ${kind} gw had already taken: did-not-happen holds, or is refused once something was changed with it`, () => {
      for (const used of [false, true]) {
        const { f, client, play, ledger, retire, changes } = unclear(k, dated);
        reconcilePending({ factory: f, client, play, stage: "build", mode: "live" }, loadResources(f, client)[0]!);
        expect(loadResources(f, client)).toMatchObject([{ id: "x_1", fromCall: "c1" }]);
        if (used) appendJsonl(ledgerPath(f, "acme"), { ts: new Date().toISOString(), play: refString(play), stage: "build", mode: "live", args: ["workflows", "nodes", "update", "wf_1", "--note", "x_1"], class: "build", exitCode: 0, callId: "c2" });
        const before = ledger();
        const say = () => recordAnswer(f, "acme", "c1", "did-not-happen", { by: "pat" });
        if (used) {
          expect(say).toThrow(`acme/watch has changed something in Clay with the ${kind} x_1 since. If it isn't this play's, put that back in Clay yourself`);
          expect(say).toThrow("Nothing was recorded.");
          expect(ledger()).toBe(before);
          if (cleanup) expect(retire(false)).toContain("The play has changed something in Clay with it since, so if it isn't this play's, don't confirm this.");
        } else {
          expect(say().tells).toBe(`Greenware no longer counts the ${kind} x_1 as this play's, and leaves it as it is. This answer is final`);
          retire();
          expect([changes(), loadResources(f, client)]).toEqual([[], []]);
        }
        t!.cleanup();
      }
    });

    test(`an answer about a ${kind} can be corrected after a preview and after gw took it, until something in Clay is changed with it`, () => {
      const { f, client, play, retire, changes } = unclear(k, "", ',{"id":"x_3","name":"Tier"}');
      const o = { factory: f, client, play, stage: "build" as const, mode: "live" as const };
      const use = (id: string) => recordAnswer(f, "acme", "c1", "happened", { by: "pat", use: id });
      const taken = () => loadResources(f, client).map((r) => (r.pending ? "open" : r.id));
      expect(use("x_1").tells).toContain("you can correct it until something in Clay is changed with it");
      expect(retire(false)).not.toContain("nobody has confirmed it");
      reconcilePending(o, loadResources(f, client)[0]!);
      expect(taken()).toEqual(["x_1"]);
      expect(use("x_3").second).toMatchObject({ by: "pat" });
      expect(taken()).toEqual(["open"]);
      reconcilePending(o, loadResources(f, client)[0]!);
      expect(taken()).toEqual(["x_3"]);
      if (cleanup) {
        retire();
        expect(changes()).toEqual([expect.stringContaining(cleanup.replace("x_1", "x_3"))]);
        for (const late of [() => use("x_1"), () => recordAnswer(f, "acme", "c1", "did-not-happen", { by: "pat" })]) expect(late).toThrow(`the ${kind} x_3 was cleaned up with this play since`);
      } else {
        recordAnswer(f, "acme", "c1", "did-not-happen", { by: "pat" });
        expect(taken()).toEqual([]);
      }
    });

    test(`a ${kind} renamed in Clay: gw offers its name back, and doesn't say that the create never finished`, () => {
      const { f, client, retire, changes } = unclear(k, dated);
      const fake = readFileSync(process.env.GW_CLAY_BIN!, "utf8");
      const named = (name: string) => writeFileSync(process.env.GW_CLAY_BIN!, fake.replaceAll('"name":"Tier"', `"name":"${name}"`));
      named("Renamed");
      const preview = retire(false);
      expect(preview).toContain(`Clay shows no ${kind} named "Tier" now, and the create of it got no clear answer. If somebody renamed what the create made, give it the name "Tier" again in Clay, then run this again.`);
      expect(preview).not.toContain("never finished");
      expect(() => recordAnswer(f, "acme", "c1", "happened", { by: "pat", use: "x_1" })).toThrow('If it is what the create made, give it the name "Tier" again in Clay, then run this again.');
      named("Tier");
      expect(retire(false)).toContain(`Found ${kind} x_1 (Tier)`);
      named("Renamed");
      expect(retire()).toContain("Greenware no longer looks for it.");
      expect([changes(), loadResources(f, client)]).toEqual([[], []]);
    });

    test(`two of a ${kind}'s name: the commands that settle it are printed, and nobody is told to remove one`, () => {
      const { f, client, play, retire, changes } = unclear(k, "", ',{"id":"x_3","name":"Tier"}');
      const said = retire(false);
      expect(said).toContain(`If x_1 is what the create made: ${record} happened --use x_1. If x_3 is what the create made: ${record} happened --use x_3. If none of them is: ${record} did-not-happen. Then run this again.`);
      expect(said).not.toMatch(/[Rr]emove the extras/);
      expect(() => retire()).toThrow(`${record} happened --use x_3`);
      recordAnswer(f, "acme", "c1", "happened", { by: "pat", use: "x_3" });
      expect(reconcilePending({ factory: f, client, play, stage: "human", mode: "live" }, loadResources(f, client)[0]!)).toMatchObject({ state: "adopted", resource: { id: "x_3" } });
      expect(changes()).toEqual([]);
    });
  }

  /** What a person does to an item of each kind with `gw action`. */
  const ACTIONS: Record<string, string[]> = {
    field: ["audiences", "fields", "update", "x_1", "--entity-type", "companies", "--hidden", "true"], signal: ["signals", "pause", "x_1"], schedule: ["schedules", "update", "x_1", "--input", '{"status":"paused"}'],
  };
  /** Runs `fn` while another gw holds the registry, without waiting the 15 seconds for it. */
  function whileLocked(f: TempFactory["f"], fn: () => void) {
    const lease = acquireLease(f, { client: "acme", id: "resources.registry" }, newRunId());
    const real = Date.now;
    let ahead = 0;
    const [now, wait] = [spyOn(Date, "now").mockImplementation(() => real() + ahead), spyOn(Atomics, "wait").mockImplementation(() => ((ahead += 16_000), "timed-out"))];
    try {
      fn();
    } finally {
      now.mockRestore();
      wait.mockRestore();
      if ("release" in lease) lease.release();
    }
  }

  for (const k of KINDS) {
    const [kind, , , cleanup, more] = k;
    const dated = `,"createdAt":"${at(60_000)}"`;
    const other = `,{"id":"x_3","name":"Tier","createdAt":"${at(24 * 3600_000)}"}`;
    const record = "gw client resolve-call acme c1";
    const o = (x: ReturnType<typeof unclear>) => ({ factory: x.f, client: x.client, play: x.play, stage: "build" as const, mode: "live" as const });

    for (const use of [undefined, "x_3"]) for (const cut of ["gw died", "the registry was locked"]) {
      test(`${kind}: ${use ? "--use another one" : "did-not-happen"} is saved and ${cut}: everything after goes by the answer`, () => {
        const x = unclear(k, dated, other);
        const { f, client, play, ledger, retire, changes } = x;
        reconcilePending(o(x), loadResources(f, client)[0]!);
        expect(loadResources(f, client)).toMatchObject([{ id: "x_1", fromCall: "c1" }]);
        const say = () => recordAnswer(f, "acme", "c1", use ? "happened" : "did-not-happen", { by: "pat", use });
        const registry = () => readFileSync(resourcesPath(f, "acme"), "utf8");
        const before = registry();
        if (cut === "gw died") appendJsonl(ledgerPath(f, "acme"), { phase: "resolved", callId: "c1", ts: new Date().toISOString(), outcome: use ? "happened" : "did-not-happen", by: "pat", ...(use ? { use, showed: use } : {}), not: ["x_1"] });
        else whileLocked(f, () => {
          expect(say).toThrow(/^Your answer is recorded in the ledger\. pat recorded on \S+ that call c1 made (nothing|x_3), and Greenware couldn't bring resources\.json in line with that: The resource registry of client acme is locked/);
          expect(() => retire()).toThrow("Nothing was changed in Clay.");
        });
        expect([registry(), changes()]).toEqual([before, []]);
        const answers = ledger();
        const preview = retire(false);
        expect(registry()).toBe(before);
        expect(preview).not.toMatch(/\bx_1 \(/);
        expect(preview).not.toContain("nobody has confirmed it");
        if (use) expect(preview).toContain(`Found ${kind} x_3 (Tier)`);
        // By hand it is no longer the play's to pause either.
        if (cleanup) expect(runPersonAction(f, play, ACTIONS[kind]!, true).exitCode).not.toBe(0);
        expect(changes()).toEqual([]);
        // The same answer again succeeds, adds nothing, and the registry follows it.
        const lines = ledger().split("\n").filter((l) => l.includes('"resolved"'));
        expect(say()).toMatchObject({ same: true });
        expect(answers.split("\n").filter((l) => l.includes('"resolved"'))).toEqual(lines);
        expect(ledger().split("\n").filter((l) => l.includes('"resolved"'))).toEqual(lines);
        expect(loadResources(f, client)).toMatchObject(use ? [{ pending: true, call: "c1" }] : []);
        writeFileSync(resourcesPath(f, "acme"), before);
        retire();
        expect(changes()).toEqual(use && cleanup ? [expect.stringContaining(cleanup.replace("x_1", "x_3"))] : []);
        expect(loadResources(f, client).map((r) => r.id)).toEqual(use ? ["x_3"] : []);
      });
    }

    test(`a saved answer about a ${kind} the play has changed since: that one stays as it is, and gw says why`, () => {
      const state = { field: ',"hidden":false', signal: ',"runStatus":"Active"', schedule: ',"status":"active"', alert: ',"enabled":true', routine: "" }[kind];
      const x = unclear(k, `${dated}${state}`);
      const { f, client, play, retire, confirmed, changes } = x;
      reconcilePending(o(x), loadResources(f, client)[0]!);
      appendJsonl(ledgerPath(f, "acme"), { ts: new Date().toISOString(), play: refString(play), stage: "build", mode: "live", args: ["workflows", "nodes", "update", "wf_1", "--note", "x_1"], class: "build", exitCode: 0, callId: "c2" });
      appendJsonl(ledgerPath(f, "acme"), { phase: "resolved", callId: "c1", ts: new Date().toISOString(), outcome: "did-not-happen", by: "pat" });
      const why = `that call c1 made nothing, but Greenware had taken the ${kind} x_1 for it, and acme/watch has changed something in Clay with it since. It isn't this play's, so Greenware leaves it as it is.`;
      expect(() => recordAnswer(f, "acme", "c1", "did-not-happen", { by: "pat" })).toThrow(why);
      expect(() => retire()).toThrow(why);
      const now = { field: ", shown now", signal: ", active now", schedule: ", active now", alert: ", enabled now", routine: ", and doesn't say whether it runs" }[kind];
      const line = `${why} Put back in Clay yourself what was changed. Clay shows it as "Tier"${now}.`;
      expect(retire(false)).toContain(line);
      expect(confirmed()).toContain(line);
      expect([changes(), loadPlay(f, play).status]).toEqual([[], "retired"]);
    });

    test(`a ${kind} an earlier gw took without noting the call: did-not-happen holds, or is refused when nothing says which call made it`, () => {
      const old = (createdAt: string, ledgerLines: object[] = []) => {
        const x = unclear(k, dated);
        dropPendingResource(x.f, x.client, loadResources(x.f, x.client)[0]!);
        addResource(x.f, x.client, { kind, id: "x_1", name: "Tier", play: refString(x.play), stage: "build", createdAt, workspaceId: "ws_demo", mode: "live", ...more });
        for (const l of ledgerLines) appendJsonl(ledgerPath(x.f, "acme"), l);
        return { ...x, say: () => recordAnswer(x.f, "acme", "c1", "did-not-happen", { by: "pat" }) };
      };
      const beside = old(at(5010));
      expect(beside.retire(false)).toContain(`nobody has confirmed it. If it isn't: ${record} did-not-happen`);
      expect(beside.say().tells).toContain(`Greenware no longer counts the ${kind} x_1 as this play's`);
      beside.retire();
      expect([beside.changes(), loadResources(beside.f, beside.client)]).toEqual([[], []]);
      t!.cleanup();
      const unsure = old(at(3600_000));
      const before = unsure.ledger();
      expect(unsure.say).toThrow(`Greenware has the ${kind} "Tier" (x_1) on record for acme/watch, and can't tell whether call c1 made it. If it did: ${record} happened --use x_1.`);
      expect(unsure.ledger()).toBe(before);
      expect(() => unsure.retire()).toThrow("without noting for which create, and nobody has confirmed it");
      expect(unsure.changes()).toEqual([]);
      recordAnswer(unsure.f, "acme", "c1", "happened", { by: "pat", use: "x_1" });
      expect(unsure.retire(false)).not.toContain("nobody has confirmed it");
      t!.cleanup();
      // Clay answered a later create with it, so it was never what c1 made.
      const clean = old(at(3600_000), [{ ts: at(3600_000), play: "acme/watch", stage: "build", mode: "live", args: [...k[1]], class: "build", exitCode: 0, callId: "c2" }]);
      clean.say();
      expect(loadResources(clean.f, clean.client)).toMatchObject([{ id: "x_1" }]);
      expect(clean.retire(false)).not.toContain("nobody has confirmed it");
    });

    test(`a ${kind} Clay named in its answer just before gw was cut off: did-not-happen is refused, and one saved earlier never hides it`, () => {
      const { f, client, play, ledger, retire, confirmed, changes } = unclear(k, dated);
      const line = { ts: at(5000), callId: "c1", phase: "started", play: refString(play), stage: "build", mode: "live", args: [...k[1]], class: "build", pid: 1, host: "elsewhere", deadline: at(120_000) };
      writeFileSync(ledgerPath(f, "acme"), `${JSON.stringify(line)}\n`);
      dropPendingResource(f, client, loadResources(f, client)[0]!);
      addResource(f, client, { kind, id: "x_1", name: "Tier", play: refString(play), stage: "build", createdAt: at(6000), workspaceId: "ws_demo", mode: "live", ...more });
      const clock = spyOn(Date, "now").mockImplementation(() => Date.parse(at(3600_000)));
      try {
        const before = ledger();
        expect(() => recordAnswer(f, "acme", "c1", "did-not-happen", { by: "pat" })).toThrow(`Clay answered call c1 with the ${kind} x_1, so it did happen, and that is what it made. Nothing was recorded.`);
        expect(ledger()).toBe(before);
        appendJsonl(ledgerPath(f, "acme"), { phase: "resolved", callId: "c1", ts: at(3000_000), outcome: "did-not-happen", by: "pat" });
        const why = `pat recorded on ${at(3000_000).slice(0, 10)} that call c1 made nothing, but Clay's own answer to that call named the ${kind} x_1, so it is this play's and may still be in use or running`;
        expect(() => recordAnswer(f, "acme", "c1", "did-not-happen", { by: "pat" })).toThrow(why);
        const preview = retire(false);
        expect(preview).toContain(`${why}. Look at it in Clay before you confirm.`);
        expect(preview).toContain("x_1 (Tier)");
        expect(() => retire()).toThrow(why);
        expect([changes(), loadResources(f, client).map((r) => r.id)]).toEqual([[], ["x_1"]]);
        confirmed();
        expect(changes()).toEqual(cleanup ? [expect.stringContaining(cleanup)] : []);
      } finally {
        clock.mockRestore();
      }
    });

    test(`a ${kind} nobody has confirmed: --confirm needs the code its preview prints`, () => {
      const { f, play, retire, confirmed, changes } = unclear(k, dated);
      expect(() => retire()).toThrow(`Greenware judged ${kind} x_1 to be this play's own from its name and the time it was created, and nobody has confirmed it. If it isn't: ${record} did-not-happen. No cleanup was performed. Look at it first: gw retire acme/watch shows it, and prints the command that confirms it.`);
      expect([changes(), loadPlay(f, play).status]).toEqual([[], "stopped"]);
      confirmed();
      expect(changes()).toEqual(cleanup ? [expect.stringContaining(cleanup)] : []);
    });

    for (const taken of [true, false]) test(`a ${kind} the person said isn't theirs is never taken for a later create (${taken ? "after gw took it" : "asked about"})`, () => {
      const x = unclear(k, taken ? dated : "");
      const { f, client, play, retire, changes } = x;
      if (taken) reconcilePending(o(x), loadResources(f, client)[0]!);
      recordAnswer(f, "acme", "c1", "did-not-happen", { by: "pat" });
      if (!taken) reconcilePending(o(x), loadResources(f, client)[0]!);
      expect(loadResources(f, client)).toEqual([]);
      const c2 = { ts: at(90_000), play: refString(play), stage: "build", mode: "live", args: [...k[1]], class: "build", exitCode: 81, callId: "c2", unanswered: true };
      appendJsonl(ledgerPath(f, "acme"), c2);
      addResource(f, client, { kind, id: `pending:${kind}:Tier`, name: "Tier", pending: true, call: "c2", since: at(80_000), play: refString(play), stage: "build", createdAt: at(90_000), workspaceId: "ws_demo", mode: "live", ...more });
      expect(() => recordAnswer(f, "acme", "c2", "happened", { by: "pat", use: "x_1" })).toThrow("and a person recorded that it isn't this play's. Greenware doesn't use it.");
      expect(retire(false)).toContain(`x_1 has the name of the ${kind} "Tier", and a person recorded that it isn't this play's, so it stays as it is.`);
      expect(reconcilePending(o(x), loadResources(f, client)[0]!)).toEqual({ state: "gone", theirs: ["x_1"] });
      retire();
      expect([changes(), loadResources(f, client)]).toEqual([[], []]);
    });

    if (kind === "signal" || kind === "schedule") for (const [by, not, what] of [["this gw", { not: ["x_1"] }, "it isn't acme/watch's"], ["an earlier gw, which names nothing", {}, "an earlier create of this kind made nothing, so it may not be acme/watch's"]] as const) test(`an answer (${by}) that a ${kind} isn't the play's lands while --confirm runs: it stays, and no way around the answer is offered`, () => {
      const x = unclear(k, dated);
      const { f, client, play, retire, changes } = x;
      reconcilePending(o(x), loadResources(f, client)[0]!);
      const code = /--shown ([0-9a-f]{6})$/.exec(retire(false))![1];
      // The person answers in another terminal as this run reads the names, after it looked for saved answers.
      const answer = JSON.stringify({ phase: "resolved", callId: "c1", ts: new Date().toISOString(), outcome: "did-not-happen", by: "pat", ...not });
      const list = kind === "signal" ? "signals list" : "schedules list";
      const fake = readFileSync(process.env.GW_CLAY_BIN!, "utf8");
      writeFileSync(process.env.GW_CLAY_BIN!, fake.replace('case "$1 $2" in', `if [ "$1 $2" = "${list}" ] && ! grep -q '"resolved"' "${ledgerPath(f, "acme")}"; then echo '${answer}' >> "${ledgerPath(f, "acme")}"; fi\ncase "$1 $2" in`));
      let said = "";
      try {
        retire(true, code);
      } catch (e) {
        said = (e as Error).message;
      }
      expect(said).toContain(`Refusing to change ${kind} x_1: a person recorded that ${what}. It stays as it is. If you checked in Clay that it's the client's and you mean to change it, see --acknowledge-unowned in gw help action.`);
      expect(said).not.toContain("--acknowledge-unowned x_1");
      expect(changes()).toEqual([]);
      expect(play.id).toBe("watch");
    });

    test(`--use never takes a ${kind} another play owns, or one of an entry that names no call either`, () => {
      const { f, client, ledger } = unclear(k, dated);
      const mine = loadResources(f, client)[0]!;
      const { call: _call, ...uncalled } = mine;
      for (const [pending, play] of [[mine, "acme/other"], [mine, "acme/watch"], [uncalled, "acme/watch"], [uncalled, "acme/other"]] as const) {
        writeFileSync(resourcesPath(f, "acme"), JSON.stringify({ resources: [pending, { kind, id: "x_1", name: "Tier", play, stage: "build", createdAt: at(-3600_000), workspaceId: "ws_demo", mode: "live", ...more }] }));
        const before = ledger();
        expect(checkUse({ factory: f, client, stage: "human", mode: "live" }, pending, "x_1")).toMatchObject({ refused: expect.stringContaining("it belongs to something else Greenware made"), not: true });
        expect(() => recordAnswer(f, "acme", "c1", "happened", { by: "pat", use: "x_1" })).toThrow("it belongs to something else Greenware made");
        expect(ledger()).toBe(before);
      }
    });

    test(`a ${kind} gw stopped looking for before it made a second one is named when the play is retired`, () => {
      const x = unclear(k, dated);
      const { f, client, play, retire, confirmed } = x;
      const fake = readFileSync(process.env.GW_CLAY_BIN!, "utf8");
      writeFileSync(process.env.GW_CLAY_BIN!, fake.replaceAll('"name":"Tier"', '"name":"Renamed"'));
      expect(reconcilePending(o(x), loadResources(f, client)[0]!)).toEqual({ state: "gone" });
      addResource(f, client, { kind, id: "x_2", name: "Tier", play: refString(play), stage: "build", createdAt: at(3600_000), workspaceId: "ws_demo", mode: "live", ...more });
      appendJsonl(ledgerPath(f, "acme"), { ts: at(3600_000), play: refString(play), stage: "build", mode: "live", args: [...k[1]], class: "build", exitCode: 0, callId: "c2" });
      const said = `Look in Clay for ${kind === "alert" ? "an" : "a"} ${kind} that was named "Tier": an earlier create of it (sent 2026-12-27 12:00 UTC) got no clear answer, and Greenware stopped looking when Clay showed none of that name that could be this play's. What it made may still be ${kind === "field" ? "there" : "running"} under another name, and Greenware doesn't change it. If the create made nothing: ${record} did-not-happen`;
      expect(retire(false)).toContain(said);
      expect(confirmed()).toContain(said);
      expect(() => recordAnswer(f, "acme", "c1", "happened", { by: "pat", use: "x_1" })).toThrow(`Greenware no longer looks for what call c1 made`);
      recordAnswer(f, "acme", "c1", "did-not-happen", { by: "pat" });
      expect(retire(false)).not.toContain("that was named");
      // The answer is final, and gw says why at once instead of asking for a "happened" it then refuses.
      expect(() => recordAnswer(f, "acme", "c1", "happened", { by: "pat", use: "x_1" })).toThrow(/already recorded as did-not-happen by pat at \S+\. That answer is final, because the play has made x_2 instead since, and one create never counts for two\. So Greenware doesn't use x_1, and leaves it as it is\./);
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
      const preview = retire(false);
      expect(preview).toContain("x_1 (Client renewal alerts; Greenware recorded it as Tier)");
      const code = /gw retire acme\/watch --confirm --shown ([0-9a-f]{6})$/.exec(preview)![1]!;
      if (cleanup) {
        // Without the code nothing says that the person saw that name, and with it another name stops the run.
        expect(() => retire()).toThrow(`Clay calls ${kind} x_1 "Client renewal alerts" now, and Greenware recorded it as "Tier". No cleanup was performed.`);
        answers(`echo '{"data":[{"id":"x_1","name":"Renamed since"}]}'`);
        expect(() => retire(true, code)).toThrow("What Clay shows isn't what the preview showed you");
        answers(`echo '{"data":[{"id":"x_1","name":"Tier"}]}'`);
        expect(() => retire(true, code)).toThrow("Look again: gw retire acme/watch");
        expect([changes(), loadPlay(f, play).status]).toEqual([[], "stopped"]);
        answers(`echo '{"data":[{"id":"x_1","name":"Client renewal alerts"}]}'`);
      }
      expect(retire(true, code)).toContain("x_1 (Client renewal alerts; Greenware recorded it as Tier)");
      expect(changes()).toEqual(cleanup ? [expect.stringContaining(cleanup)] : []);
    });
  }

  test("one Clay dates needs no question: ours is cleaned up, an older one isn't", () => {
    const ours = unclear(KINDS[1], `,"createdAt":"${at(2000)}"`);
    ours.confirmed();
    expect(ours.changes()).toEqual([expect.stringContaining("signals pause x_1")]);
    t!.cleanup();
    const older = unclear(KINDS[1], ',"createdAt":"2025-01-01T00:00:00.000Z"');
    expect(older.retire()).toContain('x_1 of that name was in Clay before the create of signal "Tier", so it stays as it is');
    expect(older.changes()).toEqual([]);
  });
});
