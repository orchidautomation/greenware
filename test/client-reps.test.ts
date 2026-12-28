/** A client's rep list (ORCHID-772): the file, what a person says about a rep, the step it becomes, and reading Clay. */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { runHandlers } from "../src/clay/twin-code.ts";
import { clientReps, renderReps, repsJson } from "../src/cli/client-reps.ts";
import { unreadSays } from "../src/core/client-facts.ts";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { addClient, clientDir, FACTORY_GITIGNORE, loadClient, loadFactory } from "../src/core/factory.ts";
import { changedReps, HOLD_FOR_NOW, handsTo, loadReps, OWNER_FIELD, proposedReps, readRep, type Rep, repOf, repsPart, saveReps, sheetKeys, unknownOwners, whoCode } from "../src/core/reps.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
const RILEY = "005SIM000000001AAA";
const SAM = "005SIM000000002AAA";
const PAT = "005SIM000000003AAA";
const LEE = "005SIM000000004AAA";

let t: TempFactory;
const env = { ...process.env };
beforeEach(() => { t = tempFactory(); });
afterEach(() => { t.cleanup(); for (const k of ["GW_CLAY_BIN", "GW_STAGE"]) if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; });

const say = (...entries: [string, string][]) => saveReps(t.f, "acme", entries.map(([id, words]) => readRep(id, words)), "dana");
const reps = () => loadReps(t.f, "acme").reps;
/** What the step gives for these inputs, run as Clay runs it. */
const run = (code: string, ...inputs: object[]) => runHandlers({ root: t.f.root, budget: { spent: 0 }, code, calls: inputs.map((x) => ({ inputs: x as Record<string, unknown> })) }).map((r) => {
  if (!r.ok) throw new Error(r.error);
  return r.output as Record<string, string>;
});
/** Salesforce's answer about a user, as the simulated and the real lookup give it. */
const user = (Id: string, IsActive: unknown = true) => ({ success: true, result: { records: [{ Id, IsActive }] } });
/** What it gives for these owners when the CRM has whoever it is asked about as active. */
const step = (list: readonly Rep[], ...owners: unknown[]) => {
  const first = run(whoCode(list), ...owners.map((owner_id) => ({ owner_id })));
  return run(whoCode(list), ...owners.map((owner_id, i) => ({ owner_id, crm: user(first[i]!.look_up!) })));
};

test("one person confirms a rep, and the list keeps who and when", () => {
  say([RILEY, "Riley Novak, Riley@Acme.example"]);
  expect(reps()).toEqual([{ ownerId: RILEY, name: "Riley Novak", email: "riley@acme.example", status: "active", by: "dana", at: expect.stringMatching(/^\d{4}-/) }]);
});

test("a password typed in --rep is refused, and nothing is saved", async () => {
  await expect(clientReps(t.f, "acme", { refresh: false, accept: false, rep: [`${RILEY} = Riley Novak password: Tr0ub4dor-and-3, riley@acme.example`], by: "dana" })).rejects.toThrow("--rep looks like it holds");
  expect(reps()).toEqual([]);
});

test("a file someone edited is refused, never read as no reps", () => {
  say([RILEY, "Riley Novak, riley@acme.example"]);
  const path = join(clientDir(t.f, "acme"), "reps", "reps.json");
  writeFileSync(path, readFileSync(path, "utf8").replace("riley@acme.example", "mallory@evil.example"));
  expect(() => loadReps(t.f, "acme")).toThrow("edited by hand");
});

test("a stage can't change who gets what", () => {
  process.env.GW_STAGE = "build";
  expect(() => say([RILEY, "Riley Novak, riley@acme.example"])).toThrow("is a person's to decide");
  expect(existsSync(join(clientDir(t.f, "acme"), "reps"))).toBe(false);
});

test("what a person writes about a rep", () => {
  const plain = (words: string) => { const { name, email, status, next } = readRep(RILEY, words); return [name, email, status, next]; };
  expect(plain("Riley Novak, riley@acme.example")).toEqual(["Riley Novak", "riley@acme.example", "active", null]);
  expect(plain("Riley Novak <riley@acme.example>")).toEqual(["Riley Novak", "riley@acme.example", "active", null]);
  expect(plain("riley@acme.example, Riley Novak, active")).toEqual(["Riley Novak", "riley@acme.example", "active", null]);
  expect(plain("left")).toEqual([null, null, "left", null]);
  expect(plain("left, Pat Osei takes over")).toEqual([null, null, "left", "Pat Osei"]);
  expect(plain("Riley Novak, has left, replaced by pat@acme.example")).toEqual(["Riley Novak", null, "left", "pat@acme.example"]);
  for (const [words, why] of [["Riley Novak", "work email is missing"], ["riley@acme.example", "the name is missing"], ["Riley Novak, riley@acme", "isn't an email address"], ["Riley Novak, Pat Osei, riley@acme.example", "more than one name"], ["", "name and work email is missing"]] as const) expect(() => readRep(RILEY, words)).toThrow(why);
  expect(() => readRep("a b", "left")).toThrow("isn't a CRM owner ID");
});

test("someone described as gone, or in doubt, is never taken for an active rep", () => {
  for (const words of ["Sam Idris (left), sam@acme.example", "Sam Idris has left, sam@acme.example", "Sam Idris left, sam@acme.example", "left in March, sam@acme.example", "inactive, sam@acme.example", "quit, sam@acme.example", "unsure, sam@acme.example", "former: Sam Idris, sam@acme.example", "Sam Idris - no longer here, sam@acme.example", "Sam Idris (left), sam@acme.example, active", "Sam Idris?, sam@acme.example", "Sam Idris left, sam@acme.example, active"]) {
    expect(() => readRep(SAM, words)).toThrow();
  }
  for (const words of ["left, nobody takes over", "left, hold their accounts", "left"]) expect(readRep(SAM, words)).toMatchObject({ status: "left", next: null });
  for (const name of ["Seán O’Brien", "Anne-Marie Noé", "José Leftwich", "J. R. Holden", "李 小龙"]) expect(readRep(SAM, `${name}, sam@acme.example`).name).toBe(name);
});

test("a surname that is such a word goes through in quotes, once gw has said how it reads", async () => {
  const flag = (words: string) => clientReps(t.f, "acme", { refresh: false, accept: false, rep: [`${SAM} = ${words}`], by: "dana" });
  await expect(flag("Jordan Left, jordan@acme.example, active")).rejects.toThrow(`put it in quotes: ${SAM} = "Jordan Left", jordan@acme.example, active`);
  expect(reps()).toEqual([]);
  await flag('"Jordan Left", jordan@acme.example, active');
  expect(reps()).toMatchObject([{ name: "Jordan Left", status: "active" }]);
});

test("--rep and the sheet show how the words read, and save only words that say all of it", async () => {
  const flag = (words: string) => clientReps(t.f, "acme", { refresh: false, accept: false, rep: [`${SAM} = ${words}`], by: "dana" });
  // No word on any list gives these away: the reading does.
  await expect(flag("Sam Idris moved on, sam@acme.example")).rejects.toThrow(`Sam Idris moved on still works there and gets the work, at sam@acme.example (owner ${SAM}). Nothing was saved yet. If that is right: gw client reps acme --rep "${SAM} = Sam Idris moved on, sam@acme.example, active"`);
  await expect(flag("left")).rejects.toThrow(`Owner ${SAM} left, and nobody gets their work: it is held. Nothing was saved yet`);
  say([RILEY, "Riley Novak, riley@acme.example"], [SAM, "Sam Idris, sam@acme.example"]);
  expect(() => repsPart.accept(t.f, "acme", { [RILEY]: "Pat Osei, pat@acme.example" }, "dana")).toThrow(`Pat Osei still works there and gets the work, at pat@acme.example (owner ${RILEY})`);
  expect(reps().map((r) => r.name)).toEqual(["Riley Novak", "Sam Idris"]);
  await flag("left, Riley Novak takes over");
  expect(repOf(reps(), SAM)).toMatchObject({ status: "left", replacedBy: RILEY });
});

test("a name from Clay that says someone left, or isn't a name, is asked about and never proposed", () => {
  const riley = { ownerId: RILEY, won: 1, open: 0, email: "riley@acme.example", from: "Clay's users" };
  for (const name of ["Riley Novak (left)", "X".repeat(3000), "Former AE"]) {
    const r = { reps: [], versions: [], found: { at: "2026-12-25T00:00:00.000Z", noOwner: 0, partial: false, owners: [{ ...riley, name }] } };
    expect(proposedReps(r)).toEqual([]);
    expect(unknownOwners(r)).toEqual([{ ownerId: RILEY, won: 1, open: 0 }]);
  }
});

test("Salesforce IDs that differ only in case are two owners", () => {
  say(["005SIM0000000aB", "Riley Novak, riley@acme.example"], [SAM, "Sam Idris, sam@acme.example"]);
  expect(() => say([SAM, "left, 005SIM0000000Ab takes over"])).toThrow("isn't on the rep list");
  say([SAM, "left, 005SIM0000000aBAAA takes over"]);
  expect(repOf(reps(), SAM)!.replacedBy).toBe("005SIM0000000aB");
});

test("who takes over has to be on the list, active and someone else", () => {
  say([RILEY, "Riley Novak, riley@acme.example"], [PAT, "Pat Osei, pat@acme.example"], [LEE, "left"]);
  const before = reps();
  for (const [words, why] of [["left, Nobody Known takes over", "isn't on the rep list"], ["left, Riley Novak takes over", "from themselves"], [`left, ${LEE} takes over`, "left too"]] as const) expect(() => say([RILEY, words])).toThrow(why);
  expect(reps()).toEqual(before);
  // Named in the same breath as the person they replace.
  say([RILEY, "left, Sam Idris takes over"], [SAM, "Sam Idris, sam@acme.example"]);
  expect(repOf(reps(), RILEY)).toMatchObject({ name: "Riley Novak", status: "left", replacedBy: SAM });
});

test("the step hands a row to its rep, and never to one who left", () => {
  say([RILEY, "Riley Novak, riley@acme.example"], [SAM, "Sam Idris, sam@acme.example"], [LEE, "Lee Park, lee@acme.example"]);
  say([SAM, "left, Riley Novak takes over"], [LEE, "left"]);
  const [riley, short, sam, lee, stranger, blank, none] = step(reps(), RILEY, RILEY.slice(0, 15), SAM, LEE, PAT, "", null);
  expect(riley).toEqual({ send_to: RILEY, send_to_email: "riley@acme.example", rep_name: "Riley Novak", took_over_from: "", look_up: RILEY, reason: "" });
  expect(short).toEqual(riley!);
  expect(sam).toEqual({ ...riley!, took_over_from: "Sam Idris" });
  expect(lee).toEqual({ send_to: "", send_to_email: "", rep_name: "", took_over_from: "", look_up: "000000000000000AAA", reason: "held: Lee Park left and nobody is named to take over" });
  expect(stranger!.reason).toBe(`held: owner ${PAT.slice(0, 15)} isn't on the client's rep list`);
  expect([blank!.reason, none!.reason]).toEqual(Array(2).fill("held: this record has no owner"));
  expect(whoCode(reps())).not.toContain("sam@acme.example");
});

test("nobody gets a row unless the CRM's own answer says that this very person is active", () => {
  say([RILEY, "Riley Novak, riley@acme.example"], ["9001", "Pat Osei, pat@acme.example"]);
  const gets = (owner_id: unknown, crm?: unknown) => { const [x] = run(whoCode(reps()), { owner_id, ...(crm === undefined ? {} : { crm }) }); return [x!.send_to, x!.send_to_email, x!.reason]; };
  const riley = [RILEY, "riley@acme.example", ""];
  for (const yes of [user(RILEY), user(RILEY.slice(0, 15), "true"), { Id: RILEY, IsActive: true }]) expect(gets(RILEY, yes)).toEqual(riley);
  expect(gets(RILEY, user(RILEY, false))).toEqual(["", "", `held: the CRM says owner ${RILEY} isn't active`]);
  // No answer, somebody else, a failed lookup, no word on it, another word, and two answers that disagree.
  for (const none of [undefined, null]) expect(gets(RILEY, none)).toEqual(["", "", `not decided yet: ask the CRM about owner ${RILEY}`]);
  for (const unclear of ["", {}, { success: true, result: null }, user(SAM), { ...user(RILEY), success: false }, { Id: RILEY }, user(RILEY, null), user(RILEY, "yes")]) expect([unclear, gets(RILEY, unclear)]).toEqual([unclear, ["", "", `held: the CRM didn't say whether owner ${RILEY} is active`]]);
  expect(gets(RILEY, [user(RILEY), user(RILEY, false)])[0]).toBe("");
  // HubSpot counts in numbers, and says archived.
  for (const owner of ["9001", 9001, 9001.0]) expect(gets(owner, { success: true, result: { id: 9001, archived: false } })).toEqual(["9001", "pat@acme.example", ""]);
  expect(gets("9001", { result: { id: "9001", archived: true } })[2]).toBe("held: the CRM says owner 9001 isn't active");
  // Whoever took over is the one who has to work there.
  say([SAM, "left, Riley Novak takes over"]);
  expect(gets(SAM, user(SAM))[0]).toBe("");
  expect(gets(SAM, user(RILEY))).toEqual(riley);
  // A lookup of nothing would stop the run, so with nobody to ask about it asks for an ID nobody has.
  expect(run(whoCode(reps()), { owner_id: "" }, { owner_id: "42" }).map((x) => x.look_up)).toEqual(["000000000000000AAA", "0"]);
  // Without a CRM in the workflow, the list decides.
  expect(run(whoCode(reps(), false), { owner_id: RILEY })[0]).toMatchObject({ send_to: RILEY, reason: "" });
});

test("when who took over leaves too, the accounts are held, not passed on again, and the list asks", async () => {
  say([RILEY, "Riley Novak, riley@acme.example"], [SAM, "Sam Idris, sam@acme.example"], [PAT, "Pat Osei, pat@acme.example"]);
  say([SAM, "left, Riley Novak takes over"]);
  say([RILEY, "left, Pat Osei takes over"]);
  expect(step(reps(), RILEY)[0]!.rep_name).toBe("Pat Osei");
  expect(step(reps(), SAM)[0]).toMatchObject({ send_to: "", reason: "held: Sam Idris left, and so did Riley Novak, who was to take over" });
  expect(renderReps("acme", { record: loadReps(t.f, "acme"), problems: [], saved: [], plays: [], settled: [] })).toContain("Sam Idris left, and so did Riley Novak, who was to take over, so what they own is held. Who takes over?");
  expect(repsPart.section(t.f, "acme")!.facts.find((x) => x.key === SAM)!.ask!.question).toBe("Who takes over from Sam Idris?");
});

test("a name can't end the code it is written into", () => {
  saveReps(t.f, "acme", [{ ownerId: RILEY, name: `Riley "; import os\\ Novak`, email: "riley@acme.example", status: "active", next: null }], "dana");
  expect(step(reps(), RILEY)[0]!.rep_name).toBe(`Riley "; import os\\ Novak`);
});

test("numeric owner IDs, as HubSpot has them", () => {
  say(["4021", "Riley Novak, riley@acme.example"]);
  expect(step(reps(), 4021, 4021.0, "4021", ["4021"]).map((x) => x.rep_name)).toEqual(Array(4).fill("Riley Novak"));
});

// ------------------------------------------------------------------------------------------------------- reading Clay

test("simulated Clay: owners of won and open deals with their counts, and one line that they have no name yet", async () => {
  expect(repsPart.section(t.f, "acme")).toBeNull();
  const problems = await repsPart.collect(t.f, loadClient(t.f, "acme"));
  expect(problems).toEqual(["Clay's users couldn't be read, so no name or email is proposed"]);
  expect(loadReps(t.f, "acme").found!.owners).toEqual([{ ownerId: RILEY, won: 2, open: 0 }]);
  const s = repsPart.section(t.f, "acme")!;
  expect(s.facts).toMatchObject([{ key: "unnamed", state: "proposed", settled: true, says: expect.stringContaining("1 owner has no name yet. What this owner has stays held until somebody names them."), evidence: `${RILEY} (2 won and 0 open deals)` }]);
  expect(s.facts[0]!.ask).toBeUndefined();
});

/** A client whose Clay links its users to their Salesforce owner IDs, as `users external-ids --help` documents. */
function liveClay(over = ""): void {
  t.cleanup();
  t = tempFactory();
  writeFileSync(join(t.f.root, "factory.yaml"), readFileSync(join(t.f.root, "factory.yaml"), "utf8").replace(/clay: twin/, "clay: live"));
  t.f = loadFactory(t.f.root);
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `${over}
  "audiences fields") echo '{"data":[{"id":"f_own","name":"Opportunity Owner ID"},{"id":"f_stage","name":"Stage"}]}';;
  "audiences records") case "$*" in
    *is_won*--cursor*) echo '{"data":[3]}';;
    *is_won*) echo '{"data":[1,2],"cursor":"c2"}';;
    *is_closed*) echo '{"data":[4]}';;
    *"--ids 4") echo '{"data":[{"recordId":4,"fields":{"f_own":"${SAM}"}}]}';;
    *) echo '{"data":[{"recordId":1,"fields":{"f_own":"${RILEY}"}},{"recordId":2,"fields":{"f_own":"${RILEY.slice(0, 15)}"}},{"recordId":3,"fields":{"f_own":null}}]}';;
  esac;;
  "users list") echo '{"data":[{"id":"7","name":"Riley Novak","email":"riley@acme.example","status":"active"},{"id":"8","name":"Ops","email":"ops@acme.example","status":"active"}]}';;
  "users external-ids") [ "$3" = 7 ] && echo '{"identities":[{"source":"salesforce","externalId":"${RILEY}"}]}' || echo '{"identities":[]}';;`);
}

test("live reads: every page, one owner per ID however long, and a name only where Clay links one", async () => {
  liveClay();
  const v = await clientReps(t.f, "acme", { refresh: false, accept: false, rep: [], by: "dana" });
  expect(v.problems).toEqual([]);
  expect(v.record.found).toMatchObject({ noOwner: 1, partial: false, owners: [{ ownerId: RILEY, won: 2, open: 0, name: "Riley Novak", email: "riley@acme.example", from: "Clay's users", active: true }, { ownerId: SAM, won: 0, open: 1 }] });
  // Nothing Clay says counts until a person does.
  expect(v.record.reps).toEqual([]);
  expect(repsPart.section(t.f, "acme")!.facts.map((x) => [x.key, x.state])).toEqual([[RILEY, "proposed"], ["unnamed", "proposed"]]);
  const expectHash = /--expect (\S+)/.exec(renderReps("acme", v))![1]!;
  // A yes to names nobody was shown, or to other names than those, saves nothing and shows them.
  for (const expect_ of [undefined, "0000"]) await expect(clientReps(t.f, "acme", { refresh: false, accept: true, expect: expect_, rep: [], by: "dana" })).rejects.toThrow(`Riley Novak still works there and gets the work, at riley@acme.example (owner ${RILEY})`);
  expect(reps()).toEqual([]);

  const yes = await clientReps(t.f, "acme", { refresh: false, accept: true, expect: expectHash, rep: [`${SAM} = left, Riley Novak takes over`], by: "dana" });
  expect(yes.record.reps.map((r) => [r.ownerId, r.status, r.by])).toEqual([[RILEY, "active", "dana"], [SAM, "left", "dana"]]);
  expect(unknownOwners(yes.record)).toEqual([]);
  expect(repsJson("acme", yes).reps.map((r) => r.receives)).toEqual([RILEY, RILEY]);
  const calls = readFileSync(join(t.f.root, "clay-calls.txt"), "utf8");
  expect(calls).not.toMatch(/create|update|write|export start/);
});

test("a read that fails keeps what an earlier one found, and says so", async () => {
  liveClay();
  await repsPart.collect(t.f, loadClient(t.f, "acme"));
  const before = loadReps(t.f, "acme");
  expect(before.found!.owners).toHaveLength(2);
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"audiences fields") echo '{"data":[{"id":"f_own","name":"Owner ID"}]}';;
  "audiences records") echo '{"error":{"code":"x","message":"down"}}' >&2; exit 5;;`);
  expect(await repsPart.collect(t.f, loadClient(t.f, "acme"))).toEqual(["Who owns acme's deals: Clay couldn't list the won deals"]);
  expect(loadReps(t.f, "acme")).toEqual(before);
});

test("two fields that could be the owner are a person's to settle, once, and never a guess", async () => {
  const fields = (deals: object[]) => `"audiences fields") case "$*" in *deals*) echo '${JSON.stringify({ data: deals })}';; *) echo '{"data":[]}';; esac;;`;
  const both = [{ id: "owner_id", name: "Owner ID" }, { id: "crm_owner_id", name: "CRM Owner ID" }];
  liveClay(fields(both));
  const open = await clientReps(t.f, "acme", { refresh: true, accept: false, rep: [], by: "dana" });
  expect(open.problems).toEqual(['Clay has 2 fields that could hold who owns acme\'s records, and only a person can say which one does: on deals owner_id ("Owner ID"), crm_owner_id ("CRM Owner ID"). Choose it once for this client, and every play goes by it']);
  // The page doesn't read again for it: only a person settles it.
  expect(await repsPart.collect(t.f, loadClient(t.f, "acme"))).toEqual(open.problems.map((lasting) => ({ lasting })));
  const shown = renderReps("acme", open);
  for (const id of ["owner_id", "crm_owner_id"]) expect(shown).toContain(`gw client reps acme --owner-from "deals:${id}"`);
  expect(shown).not.toMatch(/recommend|likel/i);
  expect(repsPart.section(t.f, "acme")!.facts).toMatchObject([{ key: OWNER_FIELD, state: "gap", ask: { options: ['deals:owner_id ("Owner ID")', 'deals:crm_owner_id ("CRM Owner ID")', HOLD_FOR_NOW], recommended: HOLD_FOR_NOW } }]);
  await expect(clientReps(t.f, "acme", { refresh: false, accept: false, ownerFrom: "deals:stage", rep: [], by: "dana" })).rejects.toThrow("Nothing was chosen.");
  expect(loadReps(t.f, "acme").chosen).toBeUndefined();
  // Chosen once: every later read goes by it, and asks nothing.
  for (const o of [{ ownerFrom: "deals:crm_owner_id", refresh: false }, { refresh: true }]) {
    const { record } = await clientReps(t.f, "acme", { accept: false, rep: [], by: "dana", ...o });
    expect(record).toMatchObject({ chosen: { on: "deals", field: "crm_owner_id", by: "dana" }, found: { from: { on: "deals", field: "crm_owner_id" } } });
    expect(repsPart.section(t.f, "acme")!.facts.some((x) => x.key === OWNER_FIELD)).toBe(false);
  }
  // Gone from Clay: the last read stays, and the choice is open again.
  const found = loadReps(t.f, "acme").found;
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, fields([both[0]!, { id: "account_rep", name: "Account Rep" }]));
  const gone = await clientReps(t.f, "acme", { refresh: true, accept: false, rep: [], by: "dana" });
  expect(gone.problems).toEqual([expect.stringMatching(/^Clay no longer has the deal field crm_owner_id \("CRM Owner ID"\), which dana chose for acme's owners\. Clay has 2 fields/)]);
  expect([gone.record.found, gone.record.chosen]).toEqual([found, undefined]);
});

/** A client whose deals hold these values, by field ID, and whose Clay users are linked to these owner IDs. */
async function read(o: { fields: Record<string, string>; won: Record<string, string>[]; open?: Record<string, string>[]; users?: { name?: string; email?: string; status?: string; owner: string; source?: string }[] }) {
  const users = o.users ?? [];
  const q = (x: unknown) => JSON.stringify(x).replaceAll("'", "");
  const ids = (from: number, n: number) => q({ data: Array.from({ length: n }, (_, i) => from + i) });
  const deals = (from: number, all: Record<string, string>[]) => q({ data: all.map((fields, i) => ({ recordId: from + i, fields })) });
  if (t.f.config.clay !== "live") liveClay();
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, `"audiences fields") echo '${q({ data: Object.entries(o.fields).map(([id, name]) => ({ id, name })) })}';;
  "audiences records") case "$*" in
    *is_won*) echo '${ids(1, o.won.length)}';;
    *is_closed*) echo '${ids(501, o.open?.length ?? 0)}';;
    *"--ids 501"*) echo '${deals(501, o.open ?? [])}';;
    *) echo '${deals(1, o.won)}';;
  esac;;
  "users list") echo '${q({ data: users.map(({ owner: _, source: _s, ...u }, i) => ({ id: String(i), ...u })) })}';;
  "users external-ids") case "$3" in
${users.map((u, i) => `    ${i}) echo '${q({ identities: [{ ...(u.source === "" ? {} : { source: u.source ?? "salesforce" }), externalId: u.owner }] })}';;`).join("\n")}
    *) echo '{"identities":[]}';;
  esac;;`);
  const problems = (await repsPart.collect(t.f, loadClient(t.f, "acme"))).map(unreadSays);
  return { problems, record: loadReps(t.f, "acme"), facts: repsPart.section(t.f, "acme")!.facts, shown: renderReps("acme", { record: loadReps(t.f, "acme"), problems, saved: [], plays: [], settled: [] }) };
}
const OWN = { f_own: "Opportunity Owner ID", f_name: "Opportunity Owner Name", f_mail: "Opportunity Owner Email" };
const deal = (name: string, email: string, own = RILEY) => ({ f_own: own, f_name: name, f_mail: email });
const nine = Array.from({ length: 9 }, () => deal("Riley Novak", "riley@acme.example"));

test("deals that disagree on who an owner is make a question with each person and their deals, and pick nobody", async () => {
  const { record, facts, shown } = await read({ fields: OWN, won: nine, open: [deal("Pat Osei", "pat@acme.example")] });
  expect(proposedReps(record)).toEqual([]);
  const both = "Riley Novak, riley@acme.example (9 won deals); Pat Osei, pat@acme.example (1 open deal)";
  expect(facts).toMatchObject([{ key: RILEY, state: "gap", ask: { options: ["Riley Novak, riley@acme.example, active", "Pat Osei, pat@acme.example, active", HOLD_FOR_NOW], recommended: HOLD_FOR_NOW, form: "Riley Novak, riley@acme.example, active" } }]);
  expect(facts[0]!.ask!.question).toContain(`Who is owner ${RILEY}? Clay names 2 people: ${both}. What they own stays held until somebody chooses.`);
  expect(shown).toContain(`! Clay names 2 people for owner ${RILEY}: ${both}. What they own is held until you say who it is.`);
  expect(shown).not.toContain("--accept");
  // One Enter, with the recommended answer or none, holds the owner and picks nobody.
  for (const yes of [{}, { [RILEY]: facts[0]!.ask!.recommended! }] as Record<string, string>[]) {
    repsPart.accept(t.f, "acme", yes, "dana");
    expect(reps()).toEqual([]);
    expect(whoCode(reps(), false)).not.toContain(RILEY.slice(0, 15));
  }
  // Picking one saves them, and the deals that say otherwise don't ask again.
  repsPart.accept(t.f, "acme", { [RILEY]: facts[0]!.ask!.options[0]! }, "dana");
  expect(reps()).toMatchObject([{ name: "Riley Novak", email: "riley@acme.example", status: "active" }]);
  const again = await read({ fields: OWN, won: nine, open: [deal("Pat Osei", "pat@acme.example")] });
  expect([changedReps(again.record), again.facts[0]!.state, again.facts[0]!.ask]).toEqual([[], "confirmed", undefined]);
});

test("only the fields about the owner whose ID is used are read, and Clay's user link is asked whatever the deals say", async () => {
  const sam = { name: "Sam Idris", email: "sam@acme.example", status: "active", owner: RILEY };
  const other = { f_own: "Opportunity Owner ID", f_prev: "Previous Owner Name", f_acc: "Account Owner Email" };
  const seven = Array.from({ length: 7 }, () => ({ f_own: RILEY, f_prev: "Pat Osei", f_acc: "pat@acme.example" }));
  const { record, facts, shown } = await read({ fields: other, won: seven, users: [sam] });
  expect(facts).toMatchObject([{ says: `${RILEY} is Sam Idris, sam@acme.example, active`, evidence: "Clay's users; 7 won and 0 open deals", state: "proposed" }]);
  expect(JSON.stringify(record) + shown).not.toContain("Pat");
  // The deals agree with each other, and Clay's link is somebody else.
  const against = await read({ fields: OWN, won: nine, users: [sam] });
  expect(proposedReps(against.record)).toEqual([]);
  expect(against.facts[0]!.ask!.question).toContain("Riley Novak, riley@acme.example (9 won deals); Sam Idris, sam@acme.example (Clay's user link)");
  // All of it agrees.
  const agree = await read({ fields: OWN, won: nine, users: [{ ...sam, name: "Riley  novak", email: "Riley@acme.example" }] });
  expect(agree.facts).toMatchObject([{ says: `${RILEY} is Riley Novak, riley@acme.example, active`, evidence: "the deals themselves and Clay's users; 9 won and 0 open deals", state: "proposed" }]);
});

test("which name and email fields belong to the owner ID", async () => {
  const names = async (fields: Record<string, string>) => (await read({ fields, won: [Object.fromEntries(Object.keys(fields).map((id, i) => [id, i ? (i === 1 ? "Pat Osei" : "pat@acme.example") : RILEY]))] })).record.found!.owners[0]!.name ?? null;
  for (const [id, name, email] of [["Owner ID", "Deal Owner Name", "Owner Email"], ["Opportunity Owner ID", "Owner Full Name", "Owner Email Address"], ["SFDC Owner ID", "Salesforce Owner Name", "SFDC Owner Email"]] as const) expect([id, await names({ a: id, b: name, c: email })]).toEqual([id, "Pat Osei"]);
  for (const [id, name, email] of [["Owner ID", "Previous Owner Name", "Previous Owner Email"], ["Salesforce Owner ID", "HubSpot Owner Name", "HubSpot Owner Email"], ["HubSpot Owner ID", "Owner Name", "Owner Email"], ["Owner ID", "Account Owner Name", "Account Owner Email"]] as const) expect([id, await names({ a: id, b: name, c: email })]).toEqual([id, null]);
  for (const label of ["HubSpot Owner ID", "Hubspot Owner Id"]) expect([label, await names({ a: label, b: "HubSpot Owner Name", c: "HubSpot Owner Email" })]).toEqual([label, "Pat Osei"]);
  // Renamed since: what people read says that it isn't the owner's name.
  expect(await names({ a: "Owner ID", owner_name: "Original AE", c: "Owner Email" })).toBeNull();
  // The ID says one thing and the name another, or two fields fit: nobody can tell.
  expect(await names({ a: "Owner ID", previous_owner_name: "Owner Name", c: "Owner Email" })).toBeNull();
  expect(await names({ a: "Owner ID", b: "Owner Name", c: "Owner Email", d: "Deal Owner Name" })).toBeNull();
});

test("two Clay users linked to one owner are both shown, and a number linked in another tool isn't the CRM's", async () => {
  const users = [{ name: "Riley Novak", email: "riley@acme.example", status: "active", owner: RILEY }, { name: "Sam Idris", email: "sam@acme.example", status: "active", owner: RILEY }];
  const { facts } = await read({ fields: { f_own: "Owner ID" }, won: [{ f_own: RILEY }], users });
  expect(facts[0]).toMatchObject({ state: "gap", ask: { question: expect.stringContaining("Riley Novak, riley@acme.example (Clay's user link); Sam Idris, sam@acme.example (Clay's user link)"), recommended: HOLD_FOR_NOW } });
  const number = async (source: string) => (await read({ fields: { f_own: "Owner ID" }, won: [{ f_own: "9001" }], users: [{ ...users[0]!, owner: "9001", source }] })).facts[0]!.key;
  expect([await number("hubspot"), await number(""), await number("outreach")]).toEqual(["9001", "9001", "unnamed"]);
});

test("nobody is called active unless Clay has them so", async () => {
  const link = (status?: string) => ({ name: "Riley Novak", email: "riley@acme.example", owner: RILEY, ...(status ? { status } : {}) });
  for (const users of [[], [link()]]) {
    const { facts, shown } = await read({ fields: OWN, won: nine, users });
    expect(facts[0]).toMatchObject({ says: `${RILEY} is Riley Novak, riley@acme.example, not known whether they still work there`, state: "proposed" });
    expect(shown).toContain(`* Not known whether they still work there: Riley Novak (${RILEY}). If one left, say so with --rep instead of --accept.`);
  }
  const { record, facts } = await read({ fields: OWN, won: nine, users: [link("deactivated")] });
  expect(proposedReps(record)).toEqual([]);
  expect(facts[0]).toMatchObject({ state: "gap", ask: { question: expect.stringContaining("Clay has them as not active: Riley Novak, riley@acme.example (9 won deals; Clay's user link, not active in Clay)"), recommended: HOLD_FOR_NOW } });
});

test("the mark for somebody who may have left is on their row at any width, and never on one Clay has as active", async () => {
  const { record } = await read({ fields: OWN, won: [...nine, deal("Pat Osei", "pat@acme.example", PAT)], users: [{ name: "Riley Novak", email: "riley@acme.example", status: "active", owner: RILEY }] });
  const was = process.env.COLUMNS;
  try {
    for (const width of [80, 100, 120]) {
      process.env.COLUMNS = String(width);
      const rows = renderReps("acme", { record, problems: [], saved: [], plays: [], settled: [] }).split("\n");
      const row = (id: string) => rows.find((x) => x.startsWith(id))!;
      expect([width, / held \* /.test(row(PAT)), / held \* /.test(row(RILEY)), row(RILEY).includes(" held ")]).toEqual([width, true, false, true]);
      expect(rows).toContain(`* Not known whether they still work there: Pat Osei (${PAT}). If one left, say so with --rep instead of --accept.`);
    }
  } finally {
    if (was === undefined) delete process.env.COLUMNS; else process.env.COLUMNS = was;
  }
});

test("a settled difference is asked again when more stands behind it, and not when less does", async () => {
  const pat = { name: "Pat Osei", email: "pat@acme.example", status: "active", owner: RILEY };
  const riley = { name: "Riley Novak", email: "riley@acme.example", status: "active", owner: RILEY };
  const says = async (won: Record<string, string>[], users: Parameters<typeof read>[0]["users"] = [], open: Record<string, string>[] = []) => (await read({ fields: OWN, won, users, open })).record;
  const names = (r: ReturnType<typeof loadReps>) => changedReps(r).flatMap((x) => x.now.map((c) => c.name));
  const keep = () => say([RILEY, "Riley Novak, riley@acme.example"]);
  const one = [deal("Pat Osei", "pat@acme.example")];
  await says(nine, [], one);
  // The save says what it settles.
  expect(keep().settled).toEqual([`Kept as you said: owner ${RILEY} is Riley Novak, riley@acme.example, active. Clay says Pat Osei, pat@acme.example (1 open deal). You are asked again only when more in Clay says so`]);
  expect(names(await says(nine, [], [...one, ...one]))).toEqual([]);
  // Most deals; and apart from that, Clay's own user.
  const ten = Array.from({ length: 10 }, () => one[0]!);
  expect(names(await says([...nine, ...ten]))).toEqual(["Pat Osei"]);
  expect(names(await says(nine, [pat], one))).toEqual(["Pat Osei"]);
  // Settled with all of that behind it, less of it asks nothing.
  await says([...nine, ...ten], [pat]);
  keep();
  expect([names(await says([...nine, ...ten], [pat])), names(await says(nine, [], one))]).toEqual([[], []]);

  // The rep's own user in Clay goes away. A read that failed says nothing about it.
  await says(nine, [riley]);
  keep();
  expect(names(await says(nine, [riley]))).toEqual([]);
  const gone = await says(nine, []);
  expect(names(gone)).toEqual(["Riley Novak"]);
  expect(renderReps("acme", { record: gone, problems: [], saved: [], plays: [], settled: [] })).toContain("and Clay now says Riley Novak, riley@acme.example (Clay no longer has a user for them). Riley Novak keeps getting this work until you choose.");
  const { users: _, ...failed } = gone.found!;
  expect(names({ ...gone, found: failed })).toEqual([]);
  keep();
  expect(names(await says(nine, []))).toEqual([]);
});

test("--refresh with --rep settles nothing the person hadn't been shown", async () => {
  await read({ fields: OWN, won: nine });
  say([RILEY, "Riley Novak, riley@acme.example"]);
  // Clay is read again by the very command that keeps Riley, and says something new.
  await read({ fields: OWN, won: nine });
  const before = loadReps(t.f, "acme").found;
  await read({ fields: OWN, won: nine, open: [deal("Pat Osei", "pat@acme.example")] });
  const said = [readRep(RILEY, "Riley Novak, riley@acme.example")];
  const saved = saveReps(t.f, "acme", said, "dana", undefined, before);
  expect([saved.settled, changedReps(saved.record).map((x) => x.now[0]!.name)]).toEqual([[], ["Pat Osei"]]);
  const { mac: _, ...clean } = saved.record;
  writeSignedRecord(t.f, join(clientDir(t.f, "acme"), "reps", "reps.json"), "reps.json", { ...clean, found: before });
  const v = await clientReps(t.f, "acme", { refresh: true, accept: false, rep: [`${RILEY} = Riley Novak, riley@acme.example, active`], by: "dana" });
  expect(renderReps("acme", v)).toContain(`! Changed: the list says ${RILEY} is Riley Novak, riley@acme.example, active, and Clay now says Pat Osei, pat@acme.example (1 open deal).`);
  expect(renderReps("acme", v)).not.toContain("Kept as you said");
  // Shown now, so the same words settle it, and the save says so.
  const kept = await clientReps(t.f, "acme", { refresh: false, accept: false, rep: [`${RILEY} = Riley Novak, riley@acme.example, active`], by: "dana" });
  expect(renderReps("acme", kept)).toContain("Kept as you said: owner");
  expect(changedReps(kept.record)).toEqual([]);
});

test("somebody confirmed whom Clay now calls someone else is reported as changed, and nothing changes until a person says", async () => {
  liveClay();
  say([RILEY, "Riley Novak, riley@acme.example"], [SAM, "left, Riley Novak takes over"]);
  const three = Array.from({ length: 3 }, () => deal("Pat Osei", "pat@acme.example"));
  const { record, facts, shown } = await read({ fields: OWN, won: three });
  expect(changedReps(record).map((x) => x.rep.ownerId)).toEqual([RILEY]);
  const ask = facts.find((x) => x.key === RILEY)!;
  expect(ask).toMatchObject({ says: `Changed: the list says ${RILEY} is Riley Novak, riley@acme.example, active. Clay now says Pat Osei, pat@acme.example`, state: "proposed", ask: { options: ["Riley Novak, riley@acme.example, active", "Pat Osei, pat@acme.example, active", "decide later"], recommended: "decide later" } });
  expect(ask.ask!.question).toContain("Clay now says Pat Osei, pat@acme.example (3 won deals). Riley Novak keeps getting this work until you choose.");
  expect(shown).toContain(`! Changed: the list says ${RILEY} is Riley Novak, riley@acme.example, active, and Clay now says Pat Osei, pat@acme.example (3 won deals). Riley Novak keeps getting this work until you choose.`);
  // One Enter leaves the list as it is, and asks again.
  for (const yes of [{}, { [RILEY]: ask.ask!.recommended! }] as Record<string, string>[]) repsPart.accept(t.f, "acme", yes, "sam");
  expect(repOf(reps(), RILEY)).toMatchObject({ name: "Riley Novak", by: "dana" });
  expect(changedReps(loadReps(t.f, "acme"))).toHaveLength(1);
  // Keeping them settles it for what Clay says now, and for nothing it says later.
  repsPart.accept(t.f, "acme", { [RILEY]: ask.ask!.options[0]! }, "dana");
  expect(changedReps((await read({ fields: OWN, won: three })).record)).toEqual([]);
  expect(changedReps((await read({ fields: OWN, won: [...three, deal("Lee Park", "lee@acme.example")] })).record).map((x) => x.now.map((c) => c.name))).toEqual([["Lee Park"]]);
  // The same address is the same person, whatever the name.
  expect(changedReps((await read({ fields: OWN, won: [deal("R. Novak", "riley@acme.example")] })).record)).toEqual([]);
  expect(changedReps((await read({ fields: OWN, won: [deal("Riley Novak", "riley@acme.example")], users: [{ name: "Riley Novak", email: "riley@acme.example", status: "suspended", owner: RILEY }] })).record)).toHaveLength(1);
});

test("two owners whose IDs differ only in case have keys of their own on the sheet, and each can be corrected", async () => {
  const [one, two] = ["005SIM0000000aB", "005SIM0000000Ab"];
  const { record } = await read({ fields: { f_own: "Owner ID" }, won: [{ f_own: one }, { f_own: two }] });
  const keys = [...sheetKeys(unknownOwners(record).map((o) => o.ownerId)).values()];
  expect(new Set(keys.map((x) => x.toLowerCase())).size).toBe(2);
  // Salesforce's own long form of each.
  expect(keys.sort()).toEqual(["005SIM0000000AbYBI", "005SIM0000000aBYBQ"].sort());
  repsPart.accept(t.f, "acme", { [keys.find((x) => x.startsWith(one))!]: "Riley Novak, riley@acme.example, active", [keys.find((x) => x.startsWith(two))!]: "Sam Idris, sam@acme.example, active" }, "dana");
  expect([one, two].map((id) => repOf(reps(), id)!.name)).toEqual(["Riley Novak", "Sam Idris"]);
  expect([...sheetKeys(["ab", "AB", "cd"]).values()]).toEqual(["ab.2", "AB.1", "cd"]);
});

// ------------------------------------------------------------------------------------------------------- the review sheet

test("the sheet: a yes confirms the proposals, a correction replaces one, and a key it doesn't have is refused", async () => {
  liveClay();
  await repsPart.collect(t.f, loadClient(t.f, "acme"));
  expect(() => repsPart.accept(t.f, "acme", { [PAT]: "left" }, "dana")).toThrow(`no owner ${PAT}`);
  repsPart.accept(t.f, "acme", { [SAM]: "Sam Idris, sam@acme.example, active" }, "dana");
  expect(reps().map((r) => r.name)).toEqual(["Riley Novak", "Sam Idris"]);
  expect(repsPart.section(t.f, "acme")!.facts.every((x) => x.state === "confirmed")).toBe(true);
});

test("the sheet: the recommended answer records nobody as gone, so the next play asks again", async () => {
  await repsPart.collect(t.f, loadClient(t.f, "acme"));
  repsPart.accept(t.f, "acme", {}, "dana");
  expect(reps()).toEqual([]);
  expect(unknownOwners(loadReps(t.f, "acme")).map((o) => o.ownerId)).toContain(RILEY);
  say([RILEY, "Riley Novak, riley@acme.example"], [SAM, "left"]);
  repsPart.accept(t.f, "acme", { [SAM]: repsPart.section(t.f, "acme")!.facts.find((x) => x.key === SAM)!.ask!.recommended! }, "dana");
  expect(reps().map((r) => [r.ownerId, r.status])).toEqual([[RILEY, "active"], [SAM, "left"]]);
});

test("the sheet's hash moves with who someone is, never with the deal counts", async () => {
  await repsPart.collect(t.f, loadClient(t.f, "acme"));
  const gap = repsPart.section(t.f, "acme")!.hash;
  await repsPart.collect(t.f, loadClient(t.f, "acme"));
  expect(repsPart.section(t.f, "acme")!.hash).toBe(gap);
  say([RILEY, "Riley Novak, riley@acme.example"]);
  const known = repsPart.section(t.f, "acme")!.hash;
  expect(known).not.toBe(gap);
  say([RILEY, "Riley Novak, riley@acme.example"]);
  expect(repsPart.section(t.f, "acme")!.hash).toBe(known);
});

// ------------------------------------------------------------------------------------------------------- where it may go

test("git leaves the list out, and a person's choice to commit it holds", () => {
  expect(FACTORY_GITIGNORE).toContain("clients/*/reps/\n");
  // A factory made before the list existed has no such line: the folder ignores itself.
  writeFileSync(join(t.f.root, ".gitignore"), "");
  say([RILEY, "Riley Novak, riley@acme.example"]);
  spawnSync("git", ["init", "-q"], { cwd: t.f.root });
  const ignored = () => spawnSync("git", ["check-ignore", "-q", "clients/acme/reps/reps.json"], { cwd: t.f.root }).status === 0;
  expect(ignored()).toBe(true);
  rmSync(join(clientDir(t.f, "acme"), "reps", ".gitignore"));
  say([SAM, "Sam Idris, sam@acme.example"]);
  expect(ignored()).toBe(false);
});

test("one client's reps never answer for another's", () => {
  addClient(t.f, { id: "globex", name: "Globex", clayWorkspaceId: "ws_other" });
  say([RILEY, "Riley Novak, riley@acme.example"]);
  expect(loadReps(t.f, "globex").reps).toEqual([]);
  expect(proposedReps(loadReps(t.f, "globex"))).toEqual([]);
  expect(handsTo(reps(), reps()[0]!)).toEqual({ to: reps()[0]! });
});
