/**
 * Every group that leaves somebody out, but opt-outs (test/audience-opt-outs-rule.test.ts), against everything that can happen
 * in Clay to what a person agreed to (ORCHID-746). The cases are made: a group × what says it × what changes, with a play at
 * each stage, planned before the change and planned again after it. Of each: whoever is reached against the agreement is named
 * on the page and at both gates, a plan with the map's own filters passes, and every command printed works the first time.
 */
import { afterAll, afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseCommand, UsageError } from "../src/cli/args.ts";
import { audienceMapCommand } from "../src/cli/audience-map.ts";
import { owedExclusions, refusedErrors } from "../src/core/audience-exclusions.ts";
import { audienceMapWarnings, audiencesPart, loadAudienceMap, recheckAudienceMap } from "../src/core/audience-map.ts";
import { type Factory, loadClient } from "../src/core/factory.ts";
import { decideGate } from "../src/core/gates.ts";
import { planLeavesOut } from "../src/core/leaves-out.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { gateReviewLines, playsWithoutOptOuts } from "../src/core/review.ts";
import { loadPrereqs } from "../src/core/setup.ts";
import { planApplies } from "../src/core/validate.ts";
import { readWorkspaceFacts } from "../src/core/workspace.ts";
import { and, aud, company, deal, type FakeClay, fakeWorkspace, type FakeWorkspace, messyWorkspace, person } from "./fake-workspace.ts";
import { tempFactory } from "./helpers.ts";

const map = (f: Factory) => loadAudienceMap(f, "acme")!;
export const flat = (x: string) => x.replace(/\u001b\[[0-9;]*m/g, "").replace(/\s+/g, " ");
/** Ask the simulated Clay itself: whom this filter, or this saved audience, holds, or null when Clay refuses it. */
export function heldBy(clay: FakeClay, entity: string, what: { filter: unknown } | { id: string }): number[] | null {
  const r = spawnSync(clay.bin, ["audiences", "records", "search-ids", "--entity-type", entity, ...("id" in what ? ["--audience-id", what.id] : ["--filter", JSON.stringify(what.filter)])], { encoding: "utf8" });
  return r.status === 0 ? (JSON.parse(r.stdout) as { data: number[] }).data : null;
}
async function said(run: () => Promise<unknown>): Promise<string[]> {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...x: unknown[]) => void lines.push(x.join(" "));
  try {
    await run();
  } finally {
    console.log = log;
  }
  return lines.map((l) => l.replace(/\u001b\[[0-9;]*m/g, ""));
}
export const page = (f: Factory) => said(() => audienceMapCommand(f, "acme", { accept: false, refresh: false, details: false, json: false, set: [] }, () => {}));
/** The words of a printed command, as a shell would hand them on. */
const words = (command: string): string[] => spawnSync("sh", ["-c", `for x in ${command.replace(/^gw /, "")}; do printf '%s\\0' "$x"; done`], { encoding: "utf8" }).stdout.split("\0").slice(0, -1);
/** Run a printed command as it stands. It throws when gw refuses it. */
export async function runs(f: Factory, command: string): Promise<string[]> {
  const [cmd, ...rest] = words(command) as [string, ...string[]];
  const p = parseCommand(cmd, rest, () => new UsageError(`no such command: ${command}`));
  if (cmd === "reject") {
    const [client, id] = p.positional[0]!.split("/") as [string, string];
    return said(async () => decideGate(f, { client, id }, { gate: p.str("gate") as "A" | "B", decision: "rejected", to: p.str("to"), comment: p.str("comment") }));
  }
  expect(rest.slice(0, 3)).toEqual(["audience", "map", "acme"]);
  return said(() => audienceMapCommand(f, "acme", { accept: p.bool("accept"), expect: p.str("expect"), refresh: p.bool("refresh"), details: false, json: false, set: p.list("set") }, () => {}));
}

interface Group {
  key: string;
  title: string;
  entity: "companies" | "people";
  /** What the field that says it is called and where it is. */
  field: { owner: "companies" | "people" | "deals"; id: string };
  asks: unknown;
  list: string;
  /** Who it holds, in the world below, and who another list of the client's adds. */
  held: number[];
  more: { asks: unknown; held: number[] };
}
/** 30 companies: 1-8 are customers and 11-13 have an open deal; 40 people: 1-10 were contacted this month. Segment X is 20-22. */
export const GROUPS = {
  customers: { key: "customers", title: "Customers", entity: "companies", field: { owner: "companies", id: "audf_cust" }, asks: company("audf_cust", "True"), list: "Customers", held: [1, 2, 3, 4, 5, 6, 7, 8], more: { asks: company("seg", "Equal", "X"), held: [20, 21, 22] } },
  "open deals": { key: "open_deals", title: "Open deals", entity: "companies", field: { owner: "deals", id: "is_closed" }, asks: deal("is_closed", "False"), list: "Open pipeline", held: [11, 12, 13], more: { asks: company("seg", "Equal", "X"), held: [20, 21, 22] } },
  "contacted recently": { key: "contacted_recently", title: "Contacted recently", entity: "people", field: { owner: "people", id: "audf_last" }, asks: { ...person("audf_last", "WithinLast", 30), timeUnit: "day" }, list: "Just emailed", held: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10], more: { asks: person("seg", "Equal", "X"), held: [20, 21, 22] } },
} as const satisfies Record<string, Group>;

const KINDS = {
  "a field": { list: false, more: false },
  "a list": { list: true, more: false },
  "a list beside another": { list: true, more: true },
  "who a list held before it changed": { list: true, more: false, old: true },
} as const;
type Kind = (typeof KINDS)[keyof typeof KINDS];

function world(g: Group, kind: Kind): FakeWorkspace {
  const w = messyWorkspace();
  w.audiences = [...(kind.list ? [aud("main", g.list, and(g.asks), g.entity)] : []), ...(kind.more ? [aud("more", "Handed to partners", and(g.more.asks), g.entity)] : [])];
  // Each world has the fields of its own group alone, so nothing else is asked and nobody is held by two.
  const own = (owner: keyof FakeWorkspace["fields"], id: string) => g.field.owner === owner && g.field.id === id;
  w.fields.companies = w.fields.companies!.filter((x) => x.id === "org_name" || own("companies", x.id)).concat({ id: "seg", name: "Segment", dataType: "text" });
  w.fields.people = w.fields.people!.filter((x) => x.id === "email" || own("people", x.id)).concat({ id: "seg", name: "Segment", dataType: "text" });
  w.fields.deals = w.fields.deals!.filter((x) => own("deals", x.id));
  for (const r of [...w.records.companies, ...w.records.people]) r.fields.seg = r.id >= 20 && r.id <= 22 ? "X" : "Y";
  return w;
}

const drop = (g: Group) => (w: FakeWorkspace) => { w.fields[g.field.owner] = w.fields[g.field.owner]!.filter((x) => x.id !== g.field.id); };
const dropList = (w: FakeWorkspace) => { w.audiences = w.audiences.filter((a) => a.id !== "audseg_main"); };
const field = (g: Group, w: FakeWorkspace) => w.fields[g.field.owner]!.find((x) => x.id === g.field.id)!;
const main = (w: FakeWorkspace) => w.audiences.find((a) => a.id === "audseg_main")!;
/** `list`: it happens to the saved list, so there has to be one. `unread`: Clay can't be asked. `goneField`: the field is deleted. */
const CHANGES: Record<string, { edit: (g: Group) => (w: FakeWorkspace) => void; list?: true; unread?: true; goneField?: true }> = {
  "the field is deleted": { edit: drop, goneField: true },
  "the list is deleted": { edit: () => dropList, list: true },
  "the list is deleted, and then the field": { edit: (g) => (w) => { dropList(w); drop(g)(w); }, list: true, goneField: true },
  "the field is renamed": { edit: (g) => (w) => { field(g, w).name = "Marketing state"; } },
  "the list is renamed": { edit: () => (w) => { main(w).name = "Quiet ones"; }, list: true },
  "the field is a list type now": { edit: (g) => (w) => { field(g, w).dataType = "list"; } },
  "the field gives no values": { edit: (g) => (w) => { w.unlisted = [g.field.id]; } },
  "Clay refuses every condition on the field": { edit: (g) => (w) => { w.refuses = [g.field.id]; } },
  "Clay refuses the list's filter alone": { edit: (g) => (w) => { main(w).filter = and(g.entity === "people" ? person("nosuch", "True") : company("nosuch", "True")); }, list: true },
  "Clay can't be reached": { edit: () => (w) => { w.down = true; }, unread: true },
  "Clay gives no audiences": { edit: () => (w) => { w.noAudiences = true; }, unread: true },
  "Clay can't count by a filter": { edit: (g) => (w) => { w.fails = [`search-count --entity-type ${g.entity} --filter`]; }, unread: true },
  "Clay can't find the workspace": { edit: () => (w) => { w.answers = ["records search-", "audiences get "].map((to) => ({ to, exit: 6, code: "not_found", message: "workspace not found" })); for (const a of w.audiences) Object.assign(a, { description: "somebody edited it, so gw reads it again" }); }, unread: true },
  "the simulated Clay doesn't answer such a filter": { edit: () => (w) => { w.answers = [{ to: "--filter", exit: 80, code: "twin_not_modeled", message: "not modelled" }]; }, unread: true },
};

const PLAYS = { "p-plan": "plan", "p-wait": "gate_a", "p-built": "build", "p-live": "document" } as const;
/** The two past Gate A again, leaving out by the client's own saved list. */
const REUSE = { "p-own-built": "build", "p-own-live": "document" } as const;

export function groupCases(name: keyof typeof GROUPS): void {
  const g: Group = GROUPS[name];
  setDefaultTimeout(180_000);
  const undo: Array<() => void> = [];
  const ends: Array<() => void> = [];
  const bin = process.env.GW_CLAY_BIN;
  afterEach(() => {
    bin === undefined ? delete process.env.GW_CLAY_BIN : (process.env.GW_CLAY_BIN = bin);
    for (const u of undo.splice(0)) u();
  });
  afterAll(() => ends.forEach((end) => end()));

  const entry = (f: Factory) => map(f).entries.find((e) => e.key === g.key)!;
  const accept = (f: Factory, answers: Record<string, string> = {}) => audiencesPart.accept(f, "acme", { expect: audiencesPart.section(f, "acme")!.hash, ...answers }, "dana");
  const reread = (f: Factory) => recheckAudienceMap(f, "acme", {});
  const holds = (clay: FakeClay, filter: unknown) => heldBy(clay, g.entity, { filter });
  /** A plan that leaves out what the map says of this group at that moment, and nobody by it when it says nothing. */
  function replan(f: Factory, id: string) {
    const dir = playDir(f, { client: "acme", id });
    const filter = entry(f).cut?.filter;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "plan.md"), `# Plan\n\n## Audiences\n\n| Role | Audience |\n|---|---|\n${filter ? "| suppression | `[GREENWARE] Left out` |\n" : ""}`);
    writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ fields: [], audiences: filter ? [{ name: "[GREENWARE] Left out", entityType: g.entity, description: "Who is left out", query: `count from ${g.entity} where seg is not null`, filter }] : [] }));
  }
  const ownPlan = (f: Factory, id: string) => {
    const dir = playDir(f, { client: "acme", id });
    writeFileSync(join(dir, "plan.md"), `# Plan\n\n## Audiences\n\n| Role | Audience | Origin |\n|---|---|---|\n| suppression | \`audseg_main\` (${g.list}) | existing |\n`);
    writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ fields: [], audiences: [] }));
  };
  function plan(f: Factory, id: string, stage: "plan" | "gate_a" | "build" | "document") {
    const play = createPlay(f, "acme", "x", { id });
    savePlay(f, { ...loadPlay(f, play), deliverable: "workflow", stage, status: stage === "gate_a" ? "gate" : "ready" });
    // What Gate A is about, so a rejection has something to name.
    if (stage === "gate_a") for (const x of ["spec.md", "contract.json", "workflow.mmd"]) writeFileSync(join(playDir(f, play), x), "{}");
    id in REUSE ? ownPlan(f, id) : replan(f, id);
    if (stage === "document") writeFileSync(join(playDir(f, play), "published.json"), JSON.stringify({ leavesOut: planLeavesOut(f, play), publishedAt: new Date().toISOString() }));
  }
  /** What the plan's own check says of this group, with the facts it reads. */
  const check = (f: Factory, id: string): string[] => {
    const dir = playDir(f, { client: "acme", id });
    const applied = planApplies(dir, readWorkspaceFacts(join(f.root, "clients/acme/workspace.json")), loadPrereqs(dir));
    return [...owedExclusions(map(f), applied).filter((d) => d.entry.key === g.key).map((d) => d.entry.key), ...refusedErrors(map(f), applied, "The plan").map(() => "refused")];
  };
  const byPlay = (clay: FakeClay, f: Factory, id: string): number[] => {
    const { audiences } = JSON.parse(readFileSync(join(playDir(f, { client: "acme", id }), "prereqs.json"), "utf8")) as { audiences: { filter: unknown }[] };
    return [...audiences.flatMap((x) => holds(clay, x.filter) ?? []), ...(id in REUSE ? (heldBy(clay, g.entity, { id: "audseg_main" }) ?? []) : [])];
  };

  const made = new Map<Kind, Promise<Factory>>();
  /** A copy of a factory, with a simulated Clay of its own. */
  function copied(from: Factory): { f: Factory; clay: FakeClay } {
    const { f, cleanup } = tempFactory();
    undo.push(cleanup);
    cpSync(from.root, f.root, { recursive: true });
    f.config.clay = "live";
    const clay = fakeWorkspace(f.root, JSON.parse(readFileSync(join(from.root, "fake-workspace.json"), "utf8")));
    process.env.GW_CLAY_BIN = clay.bin;
    return { f, clay };
  }
  async function settled(kind: Kind): Promise<Factory> {
    const { f, cleanup } = tempFactory();
    ends.push(cleanup);
    const clay = fakeWorkspace(f.root, world(g, kind));
    process.env.GW_CLAY_BIN = clay.bin;
    f.config.clay = "live";
    await audiencesPart.collect(f, loadClient(f, "acme"));
    accept(f, { never_contact: "none: nobody opted out", ...(kind.more ? { [g.key]: "also Handed to partners" } : {}) });
    if ("old" in kind) {
      // Somebody points the list at others, and a person says that whoever it held stays left out too.
      clay.edit((w) => { main(w).filter = and(g.more.asks); });
      await reread(f);
      accept(f);
      expect(entry(f).parts!.filter((p) => p.cut.was)).toHaveLength(1);
    }
    await reread(f);
    expect(entry(f).state).toBe("confirmed");
    expect(holds(clay, entry(f).cut!.filter)).toEqual([...g.held, ...(kind.more || "old" in kind ? g.more.held : [])].sort((a, b) => a - b));
    for (const [id, stage] of Object.entries({ ...PLAYS, ...(kind.list && !kind.more && !("old" in kind) ? REUSE : {}) })) plan(f, id, stage);
    return f;
  }

  for (const [kindName, kind] of Object.entries(KINDS) as Array<[string, Kind]>) {
    for (const [what, change] of Object.entries(CHANGES)) {
      if (change.list && !kind.list) continue;
      test(`${name}: ${kindName}, when ${what}`, async () => {
        if (!made.has(kind)) made.set(kind, settled(kind));
        const { f, clay } = copied(await made.get(kind)!);
        const before = entry(f).cut!.filter;
        const was = holds(clay, before)!;
        const quiet = audienceMapWarnings(map(f));
        clay.edit(change.edit(g));
        await reread(f);
        const gate = (id: string, at: "A" | "B") => gateReviewLines(f, loadPlay(f, { client: "acme", id }), at).filter((l) => l.text.startsWith("Audience map:"));
        const gates = { A: gate("p-wait", "A"), B: gate("p-built", "B") };
        const lines = await page(f);
        const texts = { page: flat(lines.join(" ")), A: gates.A.map((l) => l.text).join("\n"), B: gates.B.map((l) => l.text).join("\n") };
        /** The group's own lines on the page. */
        const own = flat(lines.slice(lines.findIndex((l) => l.slice(2).startsWith(`${g.title}: `))).join(" ")).slice(2);

        if (change.unread) {
          // Nothing changes, for the map or for any play, and each place says that it couldn't be checked.
          expect(entry(f).cut!.filter).toEqual(before);
          expect(entry(f).cut!.count).toBe(was.length);
          for (const [where, text] of Object.entries({ page: own, A: texts.A, B: texts.B })) expect([where, text]).toEqual([where, expect.stringMatching(new RegExp(`${g.title}: .*couldn't (?:check|be read)`, "s"))]);
          for (const text of Object.values(texts)) expect(text).not.toMatch(/you agreed to leave out no longer|so it leaves nobody out|Clay refuses/);
          for (const id of Object.keys(PLAYS)) expect([id, check(f, id)]).toEqual([id, []]);
          return;
        }

        // 1. What plans get is a filter Clay takes, or none, and the number beside it is Clay's.
        const filter = entry(f).cut?.filter;
        const now = filter === undefined ? [] : holds(clay, filter);
        expect(now).not.toBeNull();
        if (filter !== undefined) expect(entry(f).cut!.count).toBe(now!.length);

        // 2. Whoever dropped out is named first, on the page and at both gates, with the answer that settles it.
        const gone = was.filter((id) => !now!.includes(id));
        const number = `${g.title}: ${gone.length} ${g.entity} you agreed to leave out no longer are`;
        for (const [where, at] of Object.entries(gates)) {
          const bad = at.filter((l) => l.tone === "bad");
          expect([where, bad.length]).toEqual([where, gone.length ? 1 : 0]);
          if (!gone.length) continue;
          expect(at[0]).toBe(bad[0]!);
          expect([where, bad[0]!.text]).toEqual([where, expect.stringContaining(number)]);
          expect([where, bad[0]!.text]).toEqual([where, expect.stringMatching(/save an audience in Clay that holds them and answer "also <its name>".* answer "without [^"]+"/)]);
          if (change.goneField) expect([where, bad[0]!.text]).toEqual([where, expect.stringContaining("no longer in Clay")]);
        }
        if (gone.length) expect(own.startsWith(number)).toBe(true);
        if (heldBy(clay, g.entity, { filter: before }) === null) expect(lines.filter((l) => l.startsWith("✓ ") && l.includes(`${g.title}:`))).toEqual([]);
        // A field that is gone has no name any more, and its id isn't one.
        for (const text of Object.values(texts)) expect(text).not.toContain(`"${g.field.id}"`);

        // 3. A play that no longer leaves out whom the map says, or did, is named: on the page, and at each gate.
        const misses = (id: string) => was.some((x) => !byPlay(clay, f, id).includes(x));
        const behind = playsWithoutOptOuts(f, "acme");
        const named = [...behind.refused, ...Object.values(behind.others).flat().map((x) => x.split(" ")[0]!)];
        for (const id of ["p-built", "p-live", ...(kind.list && !kind.more && !("old" in kind) ? Object.keys(REUSE) : [])]) {
          expect([id, named.includes(`acme/${id}`)]).toEqual([id, misses(id)]);
          if (misses(id)) for (const [where, text] of [["page", texts.page], ["A", texts.A], ...(id === "p-built" ? [] : [["B", texts.B]])]) expect([where, text]).toEqual([where, expect.stringContaining(`acme/${id}`)]);
        }

        // 4. A plan with a filter Clay refuses is refused by its own check, and one with the map's own filters passes at once.
        const refused = holds(clay, before) === null;
        for (const id of ["p-plan", "p-wait"]) expect([id, check(f, id).length > 0]).toEqual([id, refused]);
        const follows = (x: Factory) => {
          replan(x, "p-plan");
          expect(check(x, "p-plan")).toEqual([]);
        };
        follows(f);

        // 5. Each command that is printed works as it is printed: to plan again…
        for (const [id, at] of [["p-wait", gates.A], ["p-built", gates.B]] as const) {
          const reject = /gw reject acme\/\S+ --gate [AB] --to plan --comment "([^"]+)"/.exec(at.map((l) => l.text).join("\n"));
          expect([id, Boolean(reject)]).toEqual([id, misses(id)]);
          if (!reject) continue;
          expect(reject[1]).toBe(`leave out ${g.key}`);
          if (at === gates.B) continue;
          await runs(f, reject[0]);
          expect(loadPlay(f, { client: "acme", id }).stage).toBe("plan");
        }
        if (!gone.length) {
          accept(f);
          await reread(f);
          expect(audienceMapWarnings(map(f)).filter((x) => x.startsWith(g.title))).toEqual([]);
          expect(holds(clay, entry(f).cut!.filter)).toEqual(expect.arrayContaining(was));
          follows(f);
          return;
        }
        // …to keep them left out, by an audience that holds them…
        const kept = copied(f);
        kept.clay.edit((w) => {
          w.fields[g.entity]!.push({ id: "keep", name: "Kept", dataType: "boolean" });
          for (const r of w.records[g.entity]) r.fields.keep = gone.includes(r.id);
          w.audiences.push(aud("keep", "Kept ones", and(g.entity === "people" ? person("keep", "True") : company("keep", "True")), g.entity));
        });
        await reread(kept.f);
        accept(kept.f, { [g.key]: "also Kept ones" });
        expect(holds(kept.clay, entry(kept.f).cut!.filter)).toEqual(was);
        await reread(kept.f);
        expect(audienceMapWarnings(map(kept.f)).filter((x) => x.startsWith(g.title))).toEqual([]);
        expect(holds(kept.clay, entry(kept.f).cut!.filter)).toEqual(was);
        follows(kept.f);
        // …or to let them go, which the page prints whole.
        process.env.GW_CLAY_BIN = clay.bin;
        const command = lines.map((l) => l.trim()).find((l) => l.startsWith("gw client audience map acme --accept") && l.includes(`${g.key}=without `));
        expect(command).toBeDefined();
        await runs(f, command!);
        await reread(f);
        const after = entry(f);
        expect([after.lost, after.cut?.filter === undefined ? [] : holds(clay, after.cut.filter)]).toEqual([undefined, now!]);
        expect((await page(f)).filter((l) => l.startsWith("✓ ") && l.includes(`${g.title}:`))).toHaveLength(after.cut ? 1 : 0);
        expect(audienceMapWarnings(map(f)).filter((x) => x.includes("you agreed to leave out no longer") && !quiet.includes(x))).toEqual([]);
        follows(f);
      });
    }
  }
}
