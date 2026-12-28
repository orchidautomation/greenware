/** No file git takes holds a value of any field: which field, how it is compared and how many, and the values on this machine only. Without them, who opted out is a gap, never silence (ORCHID-746, ORCHID-765). */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { audienceMapCommand } from "../src/cli/audience-map.ts";
import { audienceMapNote, audienceMapWarnings, audiencesPart as part, loadAudienceMap, recheckAudienceMap } from "../src/core/audience-map.ts";
import { completeAudienceResolution } from "../src/core/audience-resolution.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { type Factory, loadClient, loadFactory } from "../src/core/factory.ts";
import { ensureSigningKey } from "../src/core/integrity.ts";
import { leavesOutKept, planLeavesOut, publishedApplies, savedNow } from "../src/core/leaves-out.ts";
import { appendEvent, createPlay, loadPlay, playDir, type PlayRef, savePlay } from "../src/core/play.ts";
import { gateBlock } from "../src/core/gate-block.ts";
import { playsWithoutOptOuts } from "../src/core/review.ts";
import { validateStage } from "../src/core/validate.ts";
import { readWorkspaceFacts, refreshWorkspace } from "../src/core/workspace.ts";
import { and, aud, company, deal, fakeWorkspace, type FakeWorkspace, messyWorkspace, person } from "./fake-workspace.ts";
import { gateText, tempFactory } from "./helpers.ts";

setDefaultTimeout(180_000);
const undo: Array<() => void> = [];
const before = process.env.GW_CLAY_BIN;
afterEach(() => {
  if (before === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = before;
  for (const u of undo.splice(0)) u();
});

const any = (...items: unknown[]) => ({ type: "GroupOp", combinationMode: "Or", items });
/** One value of each kind, each for a place of its own. None is a word anything else here says. */
const V = {
  address: "Jo.Stop@Quiet.Example", domain: "never-again.example", word: "Marmalade", phone: 491512345678, quoted: 'the "Zebrafish" list', slashed: "Q3\\Kumquat", date: "1987-03-14",
  owner: "Dana Whitfield", country: "Liechtenstein", stage: "Customer Rhubarb", reason: "Told Perpetua Oyelaran to stop", company: "Quince & Daughters", days: 4173, only: "Persimmon", why: "Ask Bartholomew first",
  sharing: "Perpetua Sharing", error: "Tamarind", named: "Rosalind.Name@Quiet.Example",
} as const;
const STOP = any(
  person("email", "Equal", V.address), person("audf_domain", "Equal", V.domain), person("audf_src", "Equal", V.word), person("audf_mobile", "Equal", V.phone), person("audf_src", "Equal", V.quoted),
  person("audf_src", "ContainAny", [V.slashed, V.only]), person("audf_since", "Equal", V.date),
);
/** Every way one can be written in a file: as it is, in JSON, in JSON inside JSON, in a URL. */
const written = (v: string | number): string[] => {
  const once = JSON.stringify(String(v)).slice(1, -1);
  return [...new Set([String(v), once, JSON.stringify(once).slice(1, -1), encodeURIComponent(String(v)), String(v).replace(/["`]/g, "'")])].map((x) => x.toLowerCase());
};
/**
 * Where a value stands in a text, or -1. A number counts where it is the only one in its word ("4173", "4173d"): the same
 * digits inside a longer number, or among the other digits of a hash or an id, are there by chance.
 */
function found(text: string, v: string | number): number {
  if (typeof v === "string") return Math.max(...written(v).map((x) => text.indexOf(x)));
  for (const word of text.matchAll(/[0-9a-z]+/g)) if (word[0].match(/\d+/g)?.join() === String(v)) return word.index;
  return -1;
}

async function agreed() {
  const w: FakeWorkspace = messyWorkspace();
  w.audiences.push(
    aud("stop", "Do not contact, by hand", STOP, "people"), aud("web", "Webinar", and(person("audf_dnc", "False"), person("audf_owner", "Equal", V.owner)), "people"),
    aud("land", "One country", and(company("audf_country", "NotEqual", V.country), company("org_name", "Equal", V.company), company("audf_since", "WithinLast", V.days, "day"), deal("audf_amount", "GreaterThan", V.phone))),
    aud("named", `Friends of ${V.named}`, and(person("audf_dnc", "False")), "people"),
    aud("bad", "Broken", and(person("audf_src", "Equal", V.error)), "people"),
  );
  w.fields.people!.push({ id: "audf_domain", name: "Domain", dataType: "text" }, { id: "audf_src", name: "Source", dataType: "text" }, { id: "audf_mobile", name: "Mobile", dataType: "number" }, { id: "audf_since", name: "Since", dataType: "text" }, { id: "audf_owner", name: "Account Owner", dataType: "text" }, { id: "audf_reason", name: "Opt-out Reason", dataType: "text" }, { id: "audf_named", name: `Knows ${V.named}`, dataType: "boolean" });
  w.fields.companies!.push({ id: "audf_country", name: "Country", dataType: "text" }, { id: "audf_stage", name: "Lifecycle Stage", dataType: "text" });
  for (const r of w.records.people) Object.assign(r.fields, { audf_dnc: false, audf_owner: V.owner, audf_domain: r.id === 2 ? V.domain : "fine.example", audf_src: r.id === 3 ? V.word : "Web", audf_mobile: r.id === 4 ? V.phone : r.id, audf_reason: r.id === 5 ? V.reason : null, ...(r.id === 1 ? { email: V.address } : {}) });
  // A second record of somebody who opted out, which only its email says.
  Object.assign(w.records.people[8]!.fields, { email: "twice@example.com", audf_src: V.word });
  Object.assign(w.records.people[9]!.fields, { email: "twice@example.com", full_name: V.sharing });
  for (const r of w.records.companies) Object.assign(r.fields, { org_name: r.id === 20 ? V.company : r.fields.org_name, audf_country: V.country, audf_stage: r.id < 4 ? V.stage : "Lead" });
  w.answers = [{ to: "--audience-id audseg_bad", exit: 2, code: "validation_error", message: `"${V.error}" is no value of it` }];
  const t = tempFactory();
  undo.push(t.cleanup);
  const f = loadFactory(t.f.root);
  f.config.clay = "live";
  const clay = fakeWorkspace(f.root, w);
  process.env.GW_CLAY_BIN = clay.bin;
  await part.collect(f, loadClient(f, "acme"));
  part.accept(f, "acme", { expect: part.section(f, "acme")!.hash, never_contact: "also Do not contact, by hand; also Opt-out Reason", open_deals: `none: ${V.why}` }, "dana");
  return { f, clay };
}
const entry = (f: Factory, key = "never_contact") => loadAudienceMap(f, "acme")!.entries.find((e) => e.key === key)!;
/** Each file `git add -A` would take that holds one of them, however it is written there. prereqs.json and plan.md are the plan a person approves, cut included. */
function committed(f: Factory): string[] {
  Bun.spawnSync(["git", "init", "-q"], { cwd: f.root });
  const files = Bun.spawnSync(["git", "ls-files", "--others", "--exclude-standard", "-z"], { cwd: f.root }).stdout.toString().split("\0").filter((x) => x && !/^(?:clay|fake)/.test(x));
  for (const name of ["audience-map.json", "audience-map.md", "workspace.json"]) expect(files).toContain(`clients/acme/${name}`);
  return files.flatMap((path) => {
    if (/(?:prereqs\.json|plan\.md)$/.test(path)) return [];
    const text = readFileSync(join(f.root, path), "utf8").toLowerCase();
    return Object.entries(V).flatMap(([kind, v]) => {
      const at = found(text, v);
      return at < 0 ? [] : [`${path}: ${kind} ${v}, in: ${text.slice(Math.max(0, at - 60), at + 60)}`];
    });
  });
}
/** A play that leaves them out by a new audience, through Research, its plan and Publish's record. */
function play(f: Factory, id = "p-01"): PlayRef {
  const ref = createPlay(f, "acme", "write to people", { id });
  prepareStageContext(f, loadPlay(f, ref));
  const dir = playDir(f, ref);
  const client = join(dir, ".greenware", "context", "client");
  const map = JSON.parse(readFileSync(join(client, "audience-map.json"), "utf8"));
  const filter = map.entries.find((e: { key: string }) => e.key === "never_contact").cut.filter;
  // The stage reads the values: it writes the plan from them.
  expect(JSON.stringify(filter)).toContain(V.address);
  for (const v of [V.domain, V.word]) expect(readFileSync(join(client, "audience-map.md"), "utf8")).toContain(v);
  writeFileSync(join(dir, "research.md"), "# Research\n\n## Existing data\n\nSaved audiences.\n");
  const facts = readWorkspaceFacts(join(client, "workspace.json"))!;
  const roles = [{ role: "source", entityType: "people", target: and(person("audf_dnc", "False")), expected: 40, chosen: "audseg_web", reason: "x", whyNotMap: "Webinar guests aren't on the map" }, { role: "suppression", entityType: "people", target: filter, expected: 3, chosen: "new", reason: "x" }];
  writeFileSync(join(dir, "audiences.json"), JSON.stringify({ roles: [roles[0]] }));
  const owed = completeAudienceResolution(dir, facts, [], map);
  expect(owed.join()).toContain("doesn't leave out never_contact");
  appendEvent(f, ref, "note", { errors: owed });
  writeFileSync(join(dir, "audiences.json"), JSON.stringify({ roles, leftIn: ["customers", "open_deals", "contacted_recently"].map((x) => ({ entry: x, why: "An invitation that existing accounts asked to get" })) }));
  expect(completeAudienceResolution(dir, facts, [], map)).toEqual([]);
  writeFileSync(join(dir, "plan.md"), "# Plan\n\n## Audiences\n\n| Role | Audience |\n|---|---|\n| suppression | `[GREENWARE] Opted out` |\n");
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ fields: [], audiences: [{ name: "[GREENWARE] Opted out", entityType: "people", role: "suppression", description: "Who opted out", query: "count from people", filter }] }));
  appendEvent(f, ref, "note", { errors: validateStage("plan", dir, f.config, `acme/${id}`) });
  // As the engine keeps them: with the attempt that failed, and in what the play says.
  const attempts = [{ stage: "research" as const, attempt: 1, runner: "scripted", startedAt: new Date().toISOString(), outcome: "flawed" as const, errors: owed }];
  savePlay(f, { ...loadPlay(f, ref), deliverable: "workflow", stage: "document", attempts, statusMessage: owed.join("; ") });
  return ref;
}
const publish = (f: Factory, ref: PlayRef) => writeFileSync(join(playDir(f, ref), "published.json"), JSON.stringify({ ...leavesOutKept(f, ref), publishedAt: new Date().toISOString() }));
const gate = (f: Factory, ref: PlayRef, g: "A" | "B") => gateText(f, { ...loadPlay(f, ref), stage: g === "A" ? "gate_a" : "gate_b" }, g).map((l) => l.text).filter((x) => x.startsWith("Audience map:")).join("\n");
async function page(f: Factory, refresh = false): Promise<string> {
  const said: string[] = [];
  const log = console.log;
  console.log = (x: unknown) => void said.push(String(x));
  try {
    await audienceMapCommand(f, "acme", { accept: false, refresh, details: false, json: false, set: [] }, () => {}, {});
  } finally {
    console.log = log;
  }
  return said.join("\n").replace(/\s+/g, " ");
}
const REFRESH = "gw client audience map acme --refresh";

test("a value of any kind, from any place it can come from, is in no file git takes, and everything still works from this machine", async () => {
  const { f, clay } = await agreed();
  await recheckAudienceMap(f, "acme", {});
  expect(entry(f).state).toBe("confirmed");
  const whole = JSON.stringify(loadAudienceMap(f, "acme"));
  // Each is somewhere the committed file could have taken it from.
  for (const v of [V.address, V.domain, V.word, V.phone, V.date, V.owner, V.country, V.stage, V.reason, V.why, V.only, V.sharing]) expect(whole).toContain(String(v));
  const raw = readFileSync(join(f.root, ".greenware/workspace/acme.json"), "utf8");
  for (const v of [V.quoted, V.slashed, V.company, V.days, V.error, V.named]) expect(raw).toContain(JSON.stringify(String(v)).slice(1, -1));
  // What a person needs: the fields, how they are compared, and how many values.
  const file = readFileSync(join(f.root, "clients/acme/audience-map.json"), "utf8");
  for (const what of ["audf_domain", '"Mobile"', '"Equal"', "1 value]", "2 values]"]) expect(file).toContain(what);
  expect(readFileSync(join(f.root, "clients/acme/audience-map.md"), "utf8")).toContain('"Mobile" is a value kept on this machine');
  expect(committed(f)).toEqual([]);

  const ref = play(f);
  publish(f, ref);
  expect(publishedApplies(playDir(f, ref), savedNow(f, "acme"))!.filters).toEqual(planLeavesOut(f, ref).filters);
  expect(playsWithoutOptOuts(f, "acme")).toMatchObject({ published: [], cantTell: [] });
  expect(readFileSync(join(playDir(f, ref), "research.md"), "utf8")).toContain("equals a value kept on this machine");
  // A stage hears how many share an email with one of them, and no name.
  const context = ["json", "md"].map((x) => readFileSync(join(playDir(f, ref), ".greenware/context/client", `audience-map.${x}`), "utf8")).join("\n");
  expect(context).toContain("1 person more shares an email");
  expect(context).not.toContain(V.sharing);

  // Something new in somebody's own words: Gate A shows it, and the play's log says only that there is something.
  const words = "Bartholomew Quill rang, furious";
  clay.edit((w) => { w.records.people[20]!.fields.audf_reason = words; });
  const map = (await recheckAudienceMap(f, "acme", {}))!;
  expect(gate(f, ref, "A")).toContain(words);
  const warnings = audienceMapWarnings(map).length;
  expect(warnings).toBeGreaterThan(0);
  appendEvent(f, ref, "note", { audienceMap: audienceMapNote(warnings, "acme") });
  await refreshWorkspace(f, "acme");
  expect(committed(f)).toEqual([]);
  expect(readFileSync(join(playDir(f, ref), "events.jsonl"), "utf8")).not.toContain("Quill");
  // The search itself: a number that got into the play's record is found, in a sentence, in a setting and beside a line break.
  const record = readFileSync(join(playDir(f, ref), "state.json"), "utf8");
  for (const leak of [{ statusMessage: `within the last ${V.days} days` }, { asked: { value: V.days } }, { statusMessage: `Left out:\n${V.days}` }, { unit: `${V.days}d` }]) {
    writeFileSync(join(playDir(f, ref), "state.json"), JSON.stringify({ ...JSON.parse(record), ...leak }));
    expect(committed(f)).toEqual([expect.stringMatching(/^plays\/acme\/p-01\/state\.json: days 4173, in: /)]);
  }
  for (const chance of [{ mac: `a18ad0${V.days}dee4525` }, { at: 176684173123 }, { id: "aar_9x4173k2" }]) {
    writeFileSync(join(playDir(f, ref), "state.json"), JSON.stringify({ ...JSON.parse(record), ...chance }));
    expect(committed(f)).toEqual([]);
  }
  writeFileSync(join(playDir(f, ref), "state.json"), record);
  const facts = readWorkspaceFacts(join(f.root, "clients/acme/workspace.json"))!;
  expect(facts.audiences.people!.find((a) => a.id === "audseg_stop")!.filter).toEqual(STOP);
  expect([facts.audiences.people!.find((a) => a.id === "audseg_named")!.name, facts.fields.people!.find((x) => x.id === "audf_named")!.name]).toEqual([`Friends of ${V.named}`, `Knows ${V.named}`]);
});

test("a whole map and a published play from before this open as they were; one git puts back has its values, and one somebody edited doesn't", async () => {
  const { f } = await agreed();
  const file = join(f.root, "clients/acme/audience-map.json");
  const whole = loadAudienceMap(f, "acme")!;
  const ref = play(f);
  const published = join(playDir(f, ref), "published.json");
  const old = JSON.stringify({ leavesOut: planLeavesOut(f, ref), publishedAt: new Date().toISOString() });
  writeFileSync(published, old);
  writeFileSync(file, JSON.stringify(whole));
  expect(loadAudienceMap(f, "acme")).toEqual(whole);
  expect(playsWithoutOptOuts(f, "acme").published).toEqual([]);
  await recheckAudienceMap(f, "acme", {});
  const shown = JSON.parse(readFileSync(file, "utf8"));
  expect(shown.kept).toBeString();
  // One git puts back still has its values here, after a later map was saved.
  await recheckAudienceMap(f, "acme", {});
  expect(JSON.parse(readFileSync(file, "utf8")).kept).not.toBe(shown.kept);
  writeFileSync(file, JSON.stringify(shown));
  expect(entry(f).state).toBe("confirmed");
  expect(readFileSync(published, "utf8")).toBe(old);
  // One somebody edits after that is not read as it was before the edit, whichever part they changed.
  writeFileSync(file, JSON.stringify({ ...shown, entries: shown.entries.filter((e: { key: string }) => e.key !== "customers") }));
  expect(entry(f)).toMatchObject({ state: "gap", gap: expect.stringContaining("was edited, merged, or written by another version") });
  for (const g of ["A", "B"] as const) expect(gate(f, ref, g)).toContain("was edited, merged, or written by another version");
  expect(await page(f)).toContain(`can't tell whether this play leaves out everyone who opted out: acme/p-01 (published)`);
});

test("a map gw can't read, or that an earlier version wrote, stops nothing: a play goes on with what can't be told, and --refresh replaces it", async () => {
  const { f } = await agreed();
  const file = join(f.root, "clients/acme/audience-map.json");
  const shown = JSON.parse(readFileSync(file, "utf8"));
  const none = shown.entries.map((e: { none?: boolean }) => (e.none ? { ...e, none: "Nobody has one yet" } : e));
  expect(none).not.toEqual(shown.entries);
  const ref = createPlay(f, "acme", "write to people", { id: "p-old" });
  savePlay(f, { ...loadPlay(f, ref), deliverable: "workflow", stage: "document" });
  publish(f, ref);
  for (const [text, why] of [[JSON.stringify({ ...shown, entries: none }), "written by another version"], ["<<<<<<< HEAD\n{}", "audience-map.json can't be read"], [JSON.stringify({ ...shown, entries: "x" }), "audience-map.json can't be read"]] as const) {
    writeFileSync(file, text);
    expect(loadAudienceMap(f, "acme")!.away).toContain(why);
    // Of a file nobody can read, gw can't say what it holds either.
    expect(part.section(f, "acme")!.facts[0]!.evidence).toBe(why.startsWith("written") ? "audience-map.json counts its values and doesn't hold them" : why);
    prepareStageContext(f, loadPlay(f, ref));
    for (const g of ["A", "B"] as const) expect(gate(f, ref, g)).toContain(why);
    expect(playsWithoutOptOuts(f, "acme").cantTell).toEqual(["acme/p-old (published)"]);
    expect(await page(f)).toContain(`next: ${REFRESH}`);
    await page(f, true);
    expect(loadAudienceMap(f, "acme")!.away).toBeUndefined();
    expect(playsWithoutOptOuts(f, "acme").cantTell).toEqual(["acme/p-old (published)"]);
  }
  // Before a play's Research it is left as it is: a person may still repair it.
  writeFileSync(file, "{");
  expect((await recheckAudienceMap(f, "acme", {}))!.away).toContain("can't be read");
  expect(readFileSync(file, "utf8")).toBe("{");
});

for (const [what, opted] of [["values that say who", agreed], ["a yes/no field alone, which hides nothing", async () => {
  const t = tempFactory();
  undo.push(t.cleanup);
  const f = loadFactory(t.f.root);
  f.config.clay = "live";
  const clay = fakeWorkspace(f.root, messyWorkspace());
  process.env.GW_CLAY_BIN = clay.bin;
  await part.collect(f, loadClient(f, "acme"));
  part.accept(f, "acme", { expect: part.section(f, "acme")!.hash }, "dana");
  return { f, clay };
}]] as const) {
  test(`on a clone, opt-outs by ${what} are a gap: both gates and the page say so with the command, and nothing has a ✓`, async () => {
    const { f, clay } = await opted();
    // Past Research with a plan that leaves nobody out; one that was published; and one that is being planned again since.
    // A second apart: gw lists plays oldest first, and two made in the same millisecond have no order of their own.
    let made = Date.now() - 60_000;
    const bare = (id: string, stage: "gate_a" | "document" | "plan", live: boolean) => {
      const ref = createPlay(f, "acme", "write to people", { id });
      writeFileSync(join(playDir(f, ref), "plan.md"), "# Plan\n\n## Audiences\n\n| Role | Audience |\n|---|---|\n| source | `audseg_web` |\n");
      savePlay(f, { ...loadPlay(f, ref), createdAt: new Date((made += 1000)).toISOString(), deliverable: "workflow", stage });
      if (live) publish(f, ref);
      return ref;
    };
    const [planned, live] = [bare("p-planned", "gate_a", false), bare("p-live", "document", true)];
    bare("p-again", "plan", true);
    for (const g of ["A", "B"] as const) expect(gate(f, planned, g)).toContain("this plan doesn't leave out never contact");
    expect((await page(f))).toContain("acme/p-live");
    renameSync(join(f.root, ".greenware"), join(f.root, ".greenware-away"));
    const map = readFileSync(join(f.root, "clients/acme/audience-map.json"), "utf8");

    for (const key of ["never_contact", "never_contact_companies"]) expect(entry(f, key)).toMatchObject({ state: "gap", cut: null, gap: expect.stringContaining("aren't on this machine") });
    for (const g of ["A", "B"] as const) {
      const said = gate(f, planned, g);
      expect(said).toContain("Who opted out, and who else no play may contact, can't be told here");
      expect(said).toContain(REFRESH);
      expect(said).toContain("nothing shows whom this play fails to leave out");
      expect(said).toContain("acme/p-live (published)");
    }
    expect(gateBlock(f, { ...loadPlay(f, live), stage: "gate_b", status: "gate" }, "B").notLeftOut).toContain("who opted out can't be told here");
    const facts = part.section(f, "acme")!.facts;
    expect(facts.filter((x) => x.state !== "gap")).toEqual([]);
    const said = await page(f);
    expect(said).not.toContain("✓");
    expect(said).toContain("Greenware can't tell whether these plays leave out everyone who opted out: acme/p-live (published), acme/p-again (published)");
    expect(said).toContain(`next: ${REFRESH}`);
    expect(() => part.accept(f, "acme", { expect: part.section(f, "acme")!.hash }, "dana")).toThrow(REFRESH);

    // Clay that doesn't answer changes nothing in the file: it isn't replaced by one that knows nothing.
    clay.edit((w) => { w.down = true; });
    expect((await recheckAudienceMap(f, "acme", {}))!.away).toBeString();
    expect(readFileSync(join(f.root, "clients/acme/audience-map.json"), "utf8")).toBe(map);
    clay.edit((w) => { delete w.down; });

    ensureSigningKey(f.root, undefined);
    const from = clay.calls().length;
    await recheckAudienceMap(f, "acme", {});
    expect(clay.calls().slice(from).filter((c) => c.includes("hidden-by-greenware"))).toEqual([]);
    expect(loadAudienceMap(f, "acme")!.away).toBeUndefined();
    expect(entry(f).state).not.toBe("confirmed");
    // Nobody has answered on this machine, and a reading of Clay is no answer: both gates still say it, with the plays.
    const unknown = ["acme/p-again (published)", "acme/p-live (published)"];
    const still = async () => {
      expect(playsWithoutOptOuts(f, "acme").cantTell.sort()).toEqual(unknown);
      for (const g of ["A", "B"] as const) {
        expect(gate(f, planned, g)).toContain("Opt-outs aren't settled");
        for (const x of unknown) expect(gate(f, planned, g)).toContain(x);
      }
      expect(gateBlock(f, { ...loadPlay(f, live), stage: "gate_b", status: "gate" }, "B").notLeftOut).toContain("who opted out isn't settled");
      expect(await page(f)).toContain("Greenware can't tell whether these plays leave out everyone who opted out");
    };
    await still();
    await recheckAudienceMap(f, "acme", {});
    await still();
    part.accept(f, "acme", { expect: part.section(f, "acme")!.hash, never_contact: "also Do Not Contact" }, "dana");
    expect(playsWithoutOptOuts(f, "acme").cantTell).toEqual([]);
    expect(gate(f, planned, "B")).not.toContain("Opt-outs aren't settled");
  });
}
