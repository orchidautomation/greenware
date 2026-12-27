/** The audience map and what a play publishes keep nobody's address in a file git takes: which field, how and how many, and the values on this machine only (ORCHID-746, ORCHID-765). */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { audienceMapMarkdown, audienceMapWarnings, audiencesPart as part, loadAudienceMap, recheckAudienceMap } from "../src/core/audience-map.ts";
import { hiddenWords } from "../src/core/audience-map-hidden.ts";
import { completeAudienceResolution } from "../src/core/audience-resolution.ts";
import { prepareStageContext } from "../src/core/context.ts";
import { type Factory, loadClient, loadFactory } from "../src/core/factory.ts";
import { ensureSigningKey } from "../src/core/integrity.ts";
import { leavesOutKept, planLeavesOut, publishedApplies, savedNow } from "../src/core/leaves-out.ts";
import { appendEvent, createPlay, loadPlay, playDir, type PlayRef, readEvents, savePlay } from "../src/core/play.ts";
import { gateReviewLines, playsWithoutOptOuts } from "../src/core/review.ts";
import { validateStage } from "../src/core/validate.ts";
import { readWorkspaceFacts, refreshWorkspace } from "../src/core/workspace.ts";
import { and, aud, fakeWorkspace, type FakeWorkspace, messyWorkspace, person } from "./fake-workspace.ts";
import { tempFactory } from "./helpers.ts";

setDefaultTimeout(180_000);
const undo: Array<() => void> = [];
const before = process.env.GW_CLAY_BIN;
afterEach(() => {
  if (before === undefined) delete process.env.GW_CLAY_BIN;
  else process.env.GW_CLAY_BIN = before;
  for (const u of undo.splice(0)) u();
});

const MAIN = join(import.meta.dir, "../src/cli/main.ts");
const ADDRESS = "Jo.Stop@Quiet.Example";
const DOMAIN = "never-again.example";
const WORD = "Marmalade";
const VALUES = [ADDRESS, DOMAIN, WORD];
const any = (...items: unknown[]) => ({ type: "GroupOp", combinationMode: "Or", items });
const STOP = any(person("email", "Equal", ADDRESS), person("audf_domain", "Equal", DOMAIN), person("audf_src", "Equal", WORD));

async function agreed() {
  const w: FakeWorkspace = messyWorkspace({ audiences: [aud("stop", "Do not contact", STOP, "people"), aud("web", "Webinar", and(person("audf_dnc", "False")), "people")] });
  w.fields.people!.push({ id: "audf_domain", name: "Domain", dataType: "text" }, { id: "audf_src", name: "Source", dataType: "text" });
  for (const r of w.records.people) Object.assign(r.fields, { audf_dnc: false, audf_domain: r.id === 2 ? DOMAIN : "fine.example", audf_src: r.id === 3 ? WORD : "Web", ...(r.id === 1 ? { email: ADDRESS } : {}) });
  const t = tempFactory();
  undo.push(t.cleanup);
  const f = loadFactory(t.f.root);
  f.config.clay = "live";
  const clay = fakeWorkspace(f.root, w);
  process.env.GW_CLAY_BIN = clay.bin;
  await part.collect(f, loadClient(f, "acme"));
  part.accept(f, "acme", { expect: part.section(f, "acme")!.hash, never_contact: "also Do not contact" }, "dana");
  return { f, clay };
}
const never = (f: Factory) => loadAudienceMap(f, "acme")!.entries.find((e) => e.key === "never_contact")!;
/** Each file `git add -A` would take that holds one of them, in any capitals. prereqs.json and plan.md are the plan a person approves, cut included. */
function committed(f: Factory): string[] {
  Bun.spawnSync(["git", "init", "-q"], { cwd: f.root });
  const files = Bun.spawnSync(["git", "ls-files", "--others", "--exclude-standard", "-z"], { cwd: f.root }).stdout.toString().split("\0").filter((x) => x && !/^(?:clay|fake)/.test(x));
  expect(files).toContain("clients/acme/audience-map.json");
  return files.flatMap((path) => {
    if (/(?:prereqs\.json|plan\.md)$/.test(path)) return [];
    const text = readFileSync(join(f.root, path), "utf8").toLowerCase();
    return VALUES.filter((v) => text.includes(v.toLowerCase())).map((v) => `${path}: ${v}`);
  });
}
/** A play that leaves them out by a new audience, through Research, its plan and Publish's record. */
function play(f: Factory): PlayRef {
  const ref = createPlay(f, "acme", "write to people", { id: "p-01" });
  prepareStageContext(f, loadPlay(f, ref));
  const dir = playDir(f, ref);
  const client = join(dir, ".greenware", "context", "client");
  const map = JSON.parse(readFileSync(join(client, "audience-map.json"), "utf8"));
  const filter = map.entries.find((e: { key: string }) => e.key === "never_contact").cut.filter;
  // The stage reads the values: it writes the plan from them.
  expect(JSON.stringify(filter)).toContain(ADDRESS);
  for (const v of VALUES) expect(readFileSync(join(client, "audience-map.md"), "utf8")).toContain(v);
  writeFileSync(join(dir, "research.md"), "# Research\n\n## Existing data\n\nSaved audiences.\n");
  const facts = readWorkspaceFacts(join(client, "workspace.json"))!;
  const roles = [{ role: "source", entityType: "people", target: and(person("audf_dnc", "False")), expected: 40, chosen: "audseg_web", reason: "x", whyNotMap: "Webinar guests aren't on the map" }, { role: "suppression", entityType: "people", target: filter, expected: 3, chosen: "new", reason: "x" }];
  writeFileSync(join(dir, "audiences.json"), JSON.stringify({ roles: [roles[0]] }));
  const owed = completeAudienceResolution(dir, facts, [], map);
  expect(owed.join()).toContain("doesn't leave out never_contact");
  appendEvent(f, ref, "note", { errors: owed });
  writeFileSync(join(dir, "audiences.json"), JSON.stringify({ roles, leftIn: ["customers", "open_deals", "contacted_recently"].map((entry) => ({ entry, why: "An invitation that existing accounts asked to get" })) }));
  expect(completeAudienceResolution(dir, facts, [], map)).toEqual([]);
  writeFileSync(join(dir, "plan.md"), "# Plan\n\n## Audiences\n\n| Role | Audience |\n|---|---|\n| suppression | `[GREENWARE] Opted out` |\n");
  writeFileSync(join(dir, "prereqs.json"), JSON.stringify({ fields: [], audiences: [{ name: "[GREENWARE] Opted out", entityType: "people", role: "suppression", description: "Who opted out", query: "count from people", filter }] }));
  appendEvent(f, ref, "note", { errors: validateStage("plan", dir, f.config, "acme/p-01") });
  savePlay(f, { ...loadPlay(f, ref), deliverable: "workflow", stage: "document" });
  return ref;
}

test("an address, a domain and an ordinary word that say who opted out are in no file git takes, and everything still works from this machine", async () => {
  const { f, clay } = await agreed();
  expect(never(f)).toMatchObject({ state: "confirmed", cut: { count: 3 } });
  expect(JSON.stringify(never(f).cut!.filter)).toContain(DOMAIN);
  // What a person needs: the fields, how they are compared, and how many values.
  const file = readFileSync(join(f.root, "clients/acme/audience-map.json"), "utf8");
  for (const what of ["audf_domain", '"Equal"', "1 opt-out value"]) expect(file).toContain(what);
  expect(committed(f)).toEqual([]);

  const ref = play(f);
  const record = leavesOutKept(f, ref);
  writeFileSync(join(playDir(f, ref), "published.json"), JSON.stringify({ ...record, publishedAt: new Date().toISOString() }));
  expect(record.leavesOutHash).toMatch(/^[0-9a-f]{64}$/);
  expect(publishedApplies(playDir(f, ref), savedNow(f, "acme"))!.filters).toEqual(planLeavesOut(f, ref).filters);
  expect(playsWithoutOptOuts(f, "acme").published).toEqual([]);

  // Something new, so there is a line for the event log to keep.
  clay.edit((w) => { w.audiences.find((a) => a.id === "audseg_stop")!.filter = any(...(STOP.items as unknown[]), person("audf_src", "Equal", "Web")); });
  const map = (await recheckAudienceMap(f, "acme", {}))!;
  const warnings = audienceMapWarnings(map);
  expect(warnings.length).toBeGreaterThan(0);
  appendEvent(f, ref, "note", { audienceMap: hiddenWords(map, warnings) });
  await refreshWorkspace(f, "acme");
  expect(committed(f)).toEqual([]);
});

test("a map and a published play from before this open as they were, are written hidden, and the old record isn't written again", async () => {
  const { f } = await agreed();
  const file = join(f.root, "clients/acme/audience-map.json");
  const whole = loadAudienceMap(f, "acme")!;
  const ref = play(f);
  writeFileSync(file, JSON.stringify(whole));
  writeFileSync(join(f.root, "clients/acme/audience-map.md"), audienceMapMarkdown(whole));
  const published = join(playDir(f, ref), "published.json");
  const old = JSON.stringify({ leavesOut: planLeavesOut(f, ref), publishedAt: new Date().toISOString() });
  writeFileSync(published, old);
  expect(loadAudienceMap(f, "acme")).toEqual(whole);
  expect(playsWithoutOptOuts(f, "acme").published).toEqual([]);
  appendEvent(f, ref, "note", { audienceMap: [`"Email" is "${ADDRESS}", "Domain" is "${DOMAIN}", "Source" is "${WORD}"`] });
  const logged = JSON.stringify(readEvents(f, ref));
  expect(VALUES.slice(1).filter((v) => !logged.includes(v))).toEqual([]);
  for (const args of [["logs", "acme/p-01"], ["logs", "acme/p-01", "--json"], ["show", "acme/p-01"], ["show", "acme/p-01", "--json"], ["status"]]) {
    const r = Bun.spawnSync(["bun", MAIN, ...args], { cwd: f.root, env: { ...process.env, GW_HOME: f.root, COLUMNS: "4000", GW_RUNNER: "scripted" } });
    const said = r.stdout.toString() + r.stderr.toString();
    expect(said).toContain(args[0] === "logs" ? "hidden-by-greenware: an opt-out value" : "acme");
    expect(VALUES.filter((v) => said.toLowerCase().includes(v.toLowerCase())).map((v) => `${args.join(" ")}: ${v}`)).toEqual([]);
  }
  rmSync(join(playDir(f, ref), "events.jsonl"));
  await recheckAudienceMap(f, "acme", {});
  // One somebody edits after that is not read as it was before the edit.
  const shown = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...shown, entries: shown.entries.filter((e: { key: string }) => e.key !== "customers") }));
  expect(never(f)).toMatchObject({ state: "gap", gap: expect.stringContaining("was edited or merged since") });
  // One git puts back still has its values here, after a later map was saved.
  writeFileSync(file, JSON.stringify(shown));
  await recheckAudienceMap(f, "acme", {});
  expect(JSON.parse(readFileSync(file, "utf8")).kept).not.toBe(shown.kept);
  writeFileSync(file, JSON.stringify(shown));
  expect(never(f).state).toBe("confirmed");
  expect(committed(f)).toEqual(VALUES.map((v) => `plays/acme/p-01/published.json: ${v}`));
  expect(readFileSync(published, "utf8")).toBe(old);
});

test("on a clone the values aren't there: opt-outs aren't settled, the gate says so, and no mark is asked of Clay", async () => {
  const { f, clay } = await agreed();
  const ref = play(f);
  writeFileSync(join(playDir(f, ref), "published.json"), JSON.stringify({ ...leavesOutKept(f, ref), publishedAt: new Date().toISOString() }));
  renameSync(join(f.root, ".greenware"), join(f.root, ".greenware-away"));
  const entry = never(f);
  expect(entry).toMatchObject({ state: "gap", cut: null, gap: expect.stringContaining("aren't on this machine") });
  expect(publishedApplies(playDir(f, ref), savedNow(f, "acme"))).toBeNull();
  const said = gateReviewLines(f, { ...loadPlay(f, ref), stage: "gate_a" }, "A").map((l) => l.text).join("\n");
  expect(said).toContain("aren't on this machine");
  ensureSigningKey(f.root, undefined);
  const from = clay.calls().length;
  await recheckAudienceMap(f, "acme", {});
  expect(clay.calls().slice(from).filter((c) => c.includes("hidden-by-greenware"))).toEqual([]);
  expect(never(f).state).not.toBe("confirmed");
});
