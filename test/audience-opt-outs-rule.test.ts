/**
 * What a person agreed to leave out, against everything that can happen to it in Clay (ORCHID-746). The cases are made, not
 * written: each kind of entry × each change × where a play stands. Of each, three things have to hold: the filter plans get is
 * one Clay takes, nobody drops out of the opt-out without a line that says so and names the plays, and a plan that follows
 * what is printed passes.
 */
import { afterAll, afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { audienceMapCommand } from "../src/cli/audience-map.ts";
import { owedExclusions } from "../src/core/audience-exclusions.ts";
import { audienceMapWarnings, audiencesPart, loadAudienceMap, recheckAudienceMap } from "../src/core/audience-map.ts";
import { type Factory, loadClient } from "../src/core/factory.ts";
import { planLeavesOut } from "../src/core/leaves-out.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { gateReviewLines, playsWithoutOptOuts } from "../src/core/review.ts";
import { loadPrereqs } from "../src/core/setup.ts";
import { planApplies } from "../src/core/validate.ts";
import { readWorkspaceFacts } from "../src/core/workspace.ts";
import { and, aud, type FakeClay, fakeWorkspace, type FakeWorkspace, messyWorkspace, person } from "./fake-workspace.ts";
import { tempFactory } from "./helpers.ts";

setDefaultTimeout(180_000);

const undo: Array<() => void> = [];
const bin = process.env.GW_CLAY_BIN;
afterEach(() => {
  bin === undefined ? delete process.env.GW_CLAY_BIN : (process.env.GW_CLAY_BIN = bin);
  for (const u of undo.splice(0)) u();
});

const map = (f: Factory) => loadAudienceMap(f, "acme")!;
const never = (f: Factory) => map(f).entries.find((e) => e.key === "never_contact")!;
const accept = (f: Factory, said: Record<string, string> = {}) => audiencesPart.accept(f, "acme", { expect: audiencesPart.section(f, "acme")!.hash, ...said }, "dana");
const reread = (f: Factory) => recheckAudienceMap(f, "acme", {});

/** 40 people: 1-4 are marked on `mark`, 5-14 on `sub`, and nobody on both. Everybody on `mark` is also on the saved list, where there is one. */
const MARKED = [1, 2, 3, 4];
const SUBSCRIBED = [5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
const YES: Record<string, unknown> = { boolean: true, text: "Global", select: "Global" };
type Type = "boolean" | "text" | "select";
const asks = (type: Type) => (type === "boolean" ? person("mark", "True") : person("mark", "Equal", "Global"));
function world(type: Type, listed: boolean): FakeWorkspace {
  const w = messyWorkspace({ audiences: listed ? [aud("dnc", "Do not contact", and(asks(type)), "people")] : [] });
  // The other groups of a map aren't in question here, and each costs calls.
  w.fields.companies = w.fields.companies!.slice(0, 2);
  w.fields.deals = [];
  for (const c of w.records.companies) delete c.deals;
  w.fields.people = [{ id: "email", name: "Email", dataType: "text" }, { id: "mark", name: "Do Not Contact", dataType: type }, { id: "sub", name: "Email Subscription Status", dataType: "text" }, { id: "last", name: "Last Contacted", dataType: "date" }, { id: "tier", name: "Tier", dataType: "text" }];
  for (const r of w.records.people) r.fields = { email: `p${r.id}@example.com`, mark: MARKED.includes(r.id) ? YES[type] : type === "boolean" ? false : null, sub: SUBSCRIBED.includes(r.id) ? "Unsubscribed" : r.id <= 30 ? "Subscribed" : null, last: "2026-01-01", tier: r.id % 2 ? "A" : "B" };
  return w;
}

/** Ask the simulated Clay itself: whom this filter (null: the saved list) holds, or null when Clay refuses it. */
function heldBy(clay: FakeClay, filter: unknown): number[] | null {
  const r = spawnSync(clay.bin, ["audiences", "records", "search-ids", "--entity-type", "people", ...(filter === null ? ["--audience-id", "audseg_dnc"] : ["--filter", JSON.stringify(filter)])], { encoding: "utf8" });
  return r.status === 0 ? (JSON.parse(r.stdout) as { data: number[] }).data : null;
}

const KINDS = {
  "a field": { listed: false, field: true, answer: "only Do Not Contact; also Email Subscription Status except Subscribed" },
  "a list": { listed: true, field: false, answer: "only audseg_dnc; also Email Subscription Status except Subscribed" },
  "a list and the field it asks about": { listed: true, field: true, answer: "only audseg_dnc; also mark; also Email Subscription Status except Subscribed" },
  "who a list held before it changed": { listed: true, field: false, old: true, answer: "only audseg_dnc; also Email Subscription Status except Subscribed" },
} as const;
type Kind = (typeof KINDS)[keyof typeof KINDS];

const mark = (w: FakeWorkspace) => w.fields.people!.find((x) => x.id === "mark")!;
const dropField = (w: FakeWorkspace) => { w.fields.people = w.fields.people!.filter((x) => x.id !== "mark"); for (const r of w.records.people) delete r.fields.mark; };
const dropList = (w: FakeWorkspace) => { w.audiences = w.audiences.filter((a) => a.id !== "audseg_dnc"); };
/** What happens in Clay. `list`: it happens to the saved list, so there has to be one. `unread`: Clay can't be asked at all. */
const CHANGES: Record<string, { edit: (w: FakeWorkspace) => void; list?: true; unread?: true }> = {
  "the field is deleted": { edit: dropField },
  "the list is deleted": { edit: dropList, list: true },
  "the list is deleted, and then the field": { edit: (w) => { dropList(w); dropField(w); }, list: true },
  "the field is renamed": { edit: (w) => { mark(w).name = "Marketing state"; } },
  "the list is renamed": { edit: (w) => { w.audiences.find((a) => a.id === "audseg_dnc")!.name = "Quiet people"; }, list: true },
  "the field is a list type now": { edit: (w) => { mark(w).dataType = "list"; } },
  "the field gives no values": { edit: (w) => { w.unlisted = ["mark"]; } },
  "Clay refuses every condition on the field": { edit: (w) => { w.refuses = ["mark"]; } },
  "Clay refuses the list's filter alone": { edit: (w) => { w.audiences.find((a) => a.id === "audseg_dnc")!.filter = and(person("nosuch", "True")); }, list: true },
  "Clay can't be reached": { edit: (w) => { w.down = true; }, unread: true },
  "Clay gives no audiences": { edit: (w) => { w.noAudiences = true; }, unread: true },
  "Clay can't count by a filter": { edit: (w) => { w.fails = ["search-count --entity-type people --filter"]; }, unread: true },
};

/** What a plan is warned of about opt-outs. A field nobody agreed to leave out, and Clay refuses to count by, stays named as unread. */
const warned = (f: Factory) => audienceMapWarnings(map(f)).filter((x) => !x.startsWith("Fits the profile") && !/: The field "[^"]*" couldn't be read; not left out\. In all/.test(x));

const PLAN = "# Plan\n\n## Audiences\n\n| Role | Audience |\n|---|---|\n| suppression | `[GREENWARE] Opted out` |\n";
/** A play whose plan leaves out what the map says at that moment. `reuses`: it does so by the client's own saved list as well. */
function plan(f: Factory, id: string, stage: "plan" | "gate_a" | "build" | "document", published = false) {
  const play = createPlay(f, "acme", "x", { id });
  savePlay(f, { ...loadPlay(f, play), deliverable: "workflow", stage });
  if (id in REUSE) ownPlan(f, id);
  else replan(f, id);
  if (published) writeFileSync(join(playDir(f, play), "published.json"), JSON.stringify({ leavesOut: planLeavesOut(f, play), publishedAt: new Date().toISOString() }));
}
function replan(f: Factory, id: string) {
  const dir = playDir(f, { client: "acme", id });
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "plan.md"), PLAN);
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ fields: [], audiences: [{ name: "[GREENWARE] Opted out", entityType: "people", description: "Who opted out", query: "count from people where sub is not null", filter: never(f).cut!.filter }] }));
}
/** What the plan's own check says of it, with the facts it reads. */
const refusedPlan = (f: Factory, id: string) => {
  const dir = playDir(f, { client: "acme", id });
  return owedExclusions(map(f), planApplies(dir, readWorkspaceFacts(join(f.root, "clients/acme/workspace.json")), loadPrereqs(dir))).map((d) => d.entry.key).filter((key) => key === "never_contact");
};
const PLAYS = { "p-plan": "plan", "p-wait": "gate_a", "p-built": "build", "p-live": "document" } as const;
/** The same two that are past Gate A, planned with the client's own saved list instead of a filter of their own. */
const REUSE = { "p-own-built": "build", "p-own-live": "document" } as const;
const ownPlan = (f: Factory, id: string) => {
  const dir = playDir(f, { client: "acme", id });
  writeFileSync(join(dir, "plan.md"), "# Plan\n\n## Audiences\n\n| Role | Audience | Origin |\n|---|---|---|\n| suppression | `audseg_dnc` (Do not contact) | existing |\n| suppression | `[GREENWARE] Unsubscribed` | new |\n");
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ fields: [], audiences: [{ name: "[GREENWARE] Unsubscribed", entityType: "people", description: "Who unsubscribed", query: "count from people where sub is not null", filter: and(person("sub", "NotEmpty"), person("sub", "NotEqual", "Subscribed")) }] }));
};

async function page(f: Factory): Promise<string[]> {
  const said: string[] = [];
  const log = console.log;
  console.log = (...x: unknown[]) => void said.push(x.join(" "));
  try {
    await audienceMapCommand(f, "acme", { accept: false, refresh: false, details: false, json: false, set: [] }, () => {});
  } finally {
    console.log = log;
  }
  return said;
}
const flat = (x: string) => x.replace(/\u001b\[[0-9;]*m/g, "").replace(/\s+/g, " ");

/** A client whose map is settled, with a play at each stage: made once for each kind, and every case works on a copy. */
const made = new Map<string, Promise<Factory>>();
const ends: Array<() => void> = [];
afterAll(() => ends.forEach((end) => end()));
async function start(kind: Kind, type: Type) {
  const key = JSON.stringify([kind, type]);
  if (!made.has(key)) made.set(key, settled(kind, type));
  const from = await made.get(key)!;
  const { f, cleanup } = tempFactory();
  undo.push(cleanup);
  cpSync(from.root, f.root, { recursive: true });
  f.config.clay = "live";
  const clay = fakeWorkspace(f.root, JSON.parse(readFileSync(join(from.root, "fake-workspace.json"), "utf8")));
  process.env.GW_CLAY_BIN = clay.bin;
  return { f, clay };
}
async function settled(kind: Kind, type: Type): Promise<Factory> {
  const { f, cleanup } = tempFactory();
  ends.push(cleanup);
  const clay = fakeWorkspace(f.root, world(type, kind.listed));
  process.env.GW_CLAY_BIN = clay.bin;
  f.config.clay = "live";
  await audiencesPart.collect(f, loadClient(f, "acme"));
  accept(f, { never_contact: kind.answer });
  if ("old" in kind) {
    // Somebody points the list at others, and a person says that whoever it held stays left out too.
    clay.edit((w) => { w.audiences[0]!.filter = and(person("tier", "Equal", "Z")); });
    await reread(f);
    accept(f);
    expect(map(f).optOuts!.settled!.items.filter((i) => i.old)).toHaveLength(1);
  }
  await reread(f);
  expect(audienceMapWarnings(map(f))).toEqual([]);
  expect(heldBy(clay, never(f).cut!.filter)).toEqual([...MARKED, ...SUBSCRIBED]);
  for (const [id, stage] of Object.entries({ ...PLAYS, ...(kind.listed && !("old" in kind) ? REUSE : {}) })) plan(f, id, stage, stage === "document");
  return f;
}

/** The people a play really leaves out, by its files and what the simulated Clay answers: none by a filter it refuses, or by a saved list that is gone. */
const byPlay = (clay: FakeClay, f: Factory, id: string): number[] => {
  const { audiences } = JSON.parse(readFileSync(join(playDir(f, { client: "acme", id }), "prereqs.json"), "utf8")) as { audiences: { filter: unknown }[] };
  return [...audiences.flatMap((x) => heldBy(clay, x.filter) ?? []), ...(id in REUSE ? (heldBy(clay, null) ?? []) : [])];
};

for (const [kindName, kind] of Object.entries(KINDS) as Array<[string, Kind]>) {
  for (const type of kindName === "a field" ? (["boolean", "text", "select"] as const) : (["boolean", "text"] as const)) {
    for (const [what, change] of Object.entries(CHANGES)) {
      if (change.list && !kind.listed) continue;
      test(`${kindName} (${type}), when ${what}`, async () => {
        const { f, clay } = await start(kind, type);
        const before = never(f).cut!.filter;
        const was = [...MARKED, ...SUBSCRIBED];
        clay.edit(change.edit);
        await reread(f);
        const gates = { A: gateReviewLines(f, loadPlay(f, { client: "acme", id: "p-wait" }), "A"), B: gateReviewLines(f, loadPlay(f, { client: "acme", id: "p-built" }), "B") };
        const texts = { page: flat((await page(f)).join(" ")), A: gates.A.map((l) => l.text).join("\n"), B: gates.B.map((l) => l.text).join("\n") };

        if (change.unread) {
          // Nothing changes, for the map or for any play, and each place says why.
          expect(never(f).cut!.filter).toEqual(before);
          for (const [where, text] of Object.entries(texts)) expect([where, text]).toEqual([where, expect.stringMatching(/couldn't check/i)]);
          for (const text of Object.values(texts)) expect(text).not.toMatch(/no longer|leaves nobody out|refuse/);
          for (const id of Object.keys(PLAYS)) expect([id, refusedPlan(f, id)]).toEqual([id, []]);
          return;
        }

        // 1. The filter plans get is one Clay takes, and the number beside it is Clay's.
        const now = heldBy(clay, never(f).cut!.filter);
        expect(now).not.toBeNull();
        expect(never(f).cut!.count).toBe(now!.length);
        for (const id of SUBSCRIBED) expect(now).toContain(id);

        // 2. Whoever dropped out is the first thing said, with how many, and so is every play that leaves them out no longer.
        const gone = was.filter((id) => !now!.includes(id));
        const bad = { A: gates.A.filter((l) => l.tone === "bad" && l.text.startsWith("Audience map:")), B: gates.B.filter((l) => l.tone === "bad" && l.text.startsWith("Audience map:")) };
        const number = `${gone.length} people you agreed to leave out no longer are`;
        for (const gate of ["A", "B"] as const) {
          if (gone.length) expect(bad[gate]).toHaveLength(1);
          else expect(texts[gate]).not.toContain("you agreed to leave out no longer");
          if (bad[gate].length) expect(gates[gate].find((l) => l.text.startsWith("Audience map:"))).toBe(bad[gate][0]);
          if (gone.length) expect(bad[gate][0]!.text).toContain(number);
        }
        if (gone.length) expect(texts.page).toMatch(new RegExp(`^acme's audience map: [^?✓]*\\? Never contact: ${number}`));
        // A person said that the list is an opt-out, whatever Clay does to it since.
        expect(texts.page).not.toMatch(/"Do not contact" \([^)]*\), which a person said isn't one/);
        const misses = (id: string) => was.some((x) => !byPlay(clay, f, id).includes(x));
        const behind = playsWithoutOptOuts(f, "acme");
        const own = kind.listed && !("old" in kind) ? ([["p-own-live", behind.published], ["p-own-built", behind.pastGateA]] as const) : [];
        for (const [id, list] of [["p-live", behind.published], ["p-built", behind.pastGateA], ...own] as const) {
          // Its filter was written before the change: it leaves out everybody still, or it is named.
          expect([id, list.includes(`acme/${id}`)]).toEqual([id, misses(id)]);
          // In the very line that says who dropped out, where somebody did; a gate also lists the client's other plays, which says nothing of this.
          const named = (gate: "A" | "B") => (gone.length ? bad[gate] : gates[gate].filter((l) => l.text.startsWith("Audience map:"))).map((l) => l.text).join("\n");
          if (misses(id)) for (const [where, text] of [["page", texts.page], ["A", named("A")], ...(id === "p-built" ? [] : [["B", named("B")]])]) expect([where, text]).toEqual([where, expect.stringContaining(`acme/${id}`)]);
        }
        if (misses("p-built")) expect(texts.B).toMatch(/Clay refuses a filter this plan leaves people out by|this plan doesn't leave out never contact/);

        // 3. A plan Clay would refuse is refused by its own check, and one written by what is printed passes.
        for (const id of ["p-plan", "p-wait"]) if (heldBy(clay, before) === null) expect([id, refusedPlan(f, id)]).toEqual([id, ["never_contact"]]);
        const follows = () => {
          replan(f, "p-plan");
          expect(refusedPlan(f, "p-plan")).toEqual([]);
          expect(heldBy(clay, never(f).cut!.filter)).not.toBeNull();
        };
        follows();
        if (gone.length) {
          // The advice printed: an audience in Clay that holds them, named in the answer. Then nobody is let go, and nothing is left to say.
          expect(texts.page).toContain('save an audience in Clay that holds them and answer "also <its name>"');
          clay.edit((w) => {
            w.fields.people!.push({ id: "keep", name: "Kept", dataType: "boolean" });
            for (const r of w.records.people) r.fields.keep = gone.includes(r.id);
            w.audiences.push(aud("keep", "Kept opt-outs", and(person("keep", "True")), "people"));
          });
          await reread(f);
          accept(f, { never_contact: "also Kept opt-outs" });
          expect(heldBy(clay, never(f).cut!.filter)!.sort((a, b) => a - b)).toEqual(was);
          await reread(f);
        }
        if (warned(f).length) {
          // A yes, or the answer a line gives in words, and it is said no more.
          const says = /answer "(without [^"]+)"/.exec(warned(f).join(" "))?.[1];
          accept(f, says ? { never_contact: says } : {});
          await reread(f);
        }
        expect(warned(f)).toEqual([]);
        follows();
      });
    }
  }
}
