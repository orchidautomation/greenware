/**
 * A command gw prints approves only what the person has read (ORCHID-793). Its hash is the one they named, the one of
 * the review they were shown last while nothing changed, or the one of the review the same refusal prints whole, with
 * what changed. And the question that takes their yes names all that the signed approval then holds.
 */
import { afterAll, afterEach, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClayTwin, twinCatalog } from "../src/clay/twin.ts";
import { withReason } from "../src/cli/person.ts";
import { decide } from "../src/core/decisions.ts";
import { clayConfigHome, type Factory, loadClient, loadFactory } from "../src/core/factory.ts";
import { gateAList, previewAudienceChanges, withConsents } from "../src/core/gate-asks.ts";
import { gateBlock, gateReviewLines, marked } from "../src/core/gate-block.ts";
import { decideGate, type GateDecision, loadApproval, openReview, ReasonShown, reviewGate, showWordsBack } from "../src/core/gates.ts";
import { loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { carryingReviews, onceRefused, refusalPrinted } from "../src/core/printed.ts";
import { readyReason } from "../src/core/ready-reason.ts";
import type { Approval } from "../src/core/schemas.ts";
import { employees, everythingAtA, everythingAtB, TABLE } from "./everything.ts";
import { saveSuppressionList } from "../src/core/suppression.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(120_000);
type Gate = "A" | "B";
const REF = { client: "acme", id: "all-01" };
const made: string[] = [];
const bases: Partial<Record<Gate, TempFactory>> = {};
let audience = "";
let live = "";
beforeAll(async () => {
  live = (await everythingAtB((bases.B = tempFactory()).f)).live;
  audience = (await everythingAtA((bases.A = tempFactory()).f)).audience;
});
afterAll(() => {
  delete process.env.GW_SCENARIO;
  for (const t of Object.values(bases)) t.cleanup();
  for (const root of made) rmSync(root, { recursive: true, force: true });
});
const suppress = twinCatalog().functions.find((x) => x.id === "function:t_suppress") as unknown as { columns: object[] };
const asShipped = [...suppress.columns];
afterEach(() => void (suppress.columns = [...asShipped]));
/** The play that waits at this gate with one of everything, in a copy of its own. */
function at(gate: Gate): Factory {
  if (gate === "A") process.env.GW_SCENARIO = "table-handoff";
  else delete process.env.GW_SCENARIO;
  const root = mkdtempSync(join(tmpdir(), "gw-test-"));
  made.push(root);
  cpSync(bases[gate]!.f.root, root, { recursive: true });
  return loadFactory(root);
}
const thrown = (run: () => unknown): Error => {
  try {
    run();
  } catch (e) {
    return e as Error;
  }
  throw new Error("it was not refused");
};
const file = (f: Factory, name: string) => join(playDir(f, REF), name);
/** Somebody adds a column that sends to the function every sample draft calls. */
const sends = () => void suppress.columns.push({ id: "f_new", name: "Post it", type: "action", settings: { actionPackageId: "pkg_slack", actionKey: "slack-send-message", inputMappingConfig: { text: "x" } } });

// ---------------------------------------------------------------------------------------------------------------------
// The hash in a printed command

const NONE = { acceptFailed: readyReason("--accept-failed", ["A1"]), acceptUnverified: readyReason("--accept-unverified", ["A2"]) };
/** Every way an approval is refused with a command that carries a hash. */
const REFUSED: Record<Gate, [string, Partial<GateDecision>][]> = {
  A: [
    ["nothing typed", {}],
    ["an answer given as a reason", { waiveGold: "1: keep" }],
    ["a reason of their own", { waiveGold: "once Sam is back" }],
    ["a reason of their own beside words kept as they are", { waiveGold: "once Sam is back", comment: "do not publish yet", asIs: true }],
    ["words that are no yes", { comment: "We can't share this" }],
    ["words that say to go on", { comment: "go ahead, we have no such list" }],
    ["a number nothing has", { comment: "9: yes" }],
    ["one answer of two", { comment: "1: keep" }],
    ["an answer that settles nothing", { comment: "1: maybe" }],
    ["an answer of their own words", { comment: "1: keep it at 20\nrest as recommended" }],
    ["a wait", { comment: "yes, but wait until Monday" }],
    ["every answer, and no consent", { comment: "all as recommended", asIs: true }],
  ],
  B: [
    ["a reason of their own", { acceptFailed: "once Sam is back" }],
    ["two reasons beside words kept as they are", { acceptFailed: "once Sam is back", acceptUnverified: "we looked", comment: "do not publish yet", asIs: true }],
    ["words that are no yes", { comment: "do not publish yet" }],
    ["a wait", { comment: "yes, but wait until Monday" }],
    ["gw's reason for other checks", { ...NONE, acceptFailed: readyReason("--accept-failed", ["A3"]) }],
    ["one of the live workflows left out", { ...NONE, ackNoStandards: true, ackTodos: ["crm.owner"], ackLive: ["wf_other"] }],
  ],
};
/** Each hash in a command of this refusal is one they read, or stands beside the whole review it is of. */
function readBefore(f: Factory, gate: Gate, what: string, said: string, read?: string): boolean {
  const hashes = [...said.matchAll(/--expect ([0-9a-f]{64})/g)].map((m) => m[1]!);
  expect([what, hashes.length > 0]).toEqual([what, true]);
  if (hashes.every((h) => h === read)) return true;
  const now = openReview(f, REF, gate); // read as gw show reads it, and not kept as shown
  expect([what, new Set(hashes)]).toEqual([what, new Set([now.hash])]);
  const lines = said.split("\n");
  expect([what, gateReviewLines(f, loadPlay(f, REF), gate, now).map((l) => marked(l).text).filter((l) => !lines.includes(l))]).toEqual([what, []]);
  return false;
}
const refused = (f: Factory, gate: Gate, d: Partial<GateDecision>) => thrown(() => decideGate(f, REF, { gate, decision: "approved", ...d })).message;

for (const gate of ["A", "B"] as const) {
  const changed = gate === "A" ? "plan.md" : "verification.md";
  test(`Gate ${gate}: a refusal's command carries the hash of what they read last, or its review is printed with it`, () => {
    for (const [what, d] of REFUSED[gate]) {
      const f = at(gate);
      // Nobody was shown it.
      expect([what, readBefore(f, gate, what, refused(f, gate, d))]).toEqual([what, false]);
      const read = reviewGate(f, REF, gate).hash;
      expect([what, readBefore(f, gate, what, refused(f, gate, d), read)]).toEqual([what, true]);
      expect([what, readBefore(f, gate, what, refused(f, gate, { ...d, expectedArtifactHash: read }), read)]).toEqual([what, true]);
      // It changed since, in the files.
      appendFileSync(file(f, changed), "\nBuild also emails every contact it finds.\n");
      const said = refused(f, gate, d);
      expect([what, said]).toEqual([what, expect.stringContaining(`Gate ${gate} changed since the review last shown. `)]);
      expect([what, said]).toEqual([what, expect.stringContaining(`Changed: ${changed}.`)]);
      expect([what, readBefore(f, gate, what, said, read)]).toEqual([what, false]);
      // Printed whole, it is what they read last.
      const e = thrown(() => decideGate(f, REF, { gate, decision: "approved", ...d }));
      refusalPrinted(e);
      expect([what, readBefore(f, gate, what, refused(f, gate, d), openReview(f, REF, gate).hash)]).toEqual([what, true]);
      expect([what, loadApproval(f, REF, gate)]).toEqual([what, null]);
    }
  });
}

test("a hash that was named and no longer holds, or a decision of the client's since: the review is printed whole at both gates", () => {
  for (const gate of ["A", "B"] as const) {
    const f = at(gate);
    const read = reviewGate(f, REF, gate).hash;
    decide(f, "acme", { key: "contacts.do_not_contact", value: "northwind.example", by: "sam" });
    for (const named of [undefined, read]) {
      const said = refused(f, gate, { expectedArtifactHash: named, comment: gate === "A" ? "all as recommended" : undefined });
      expect(said).toContain("contacts.do_not_contact is new");
      expect([gate, readBefore(f, gate, "a decision since", said, read)]).toEqual([gate, false]);
    }
  }
  const f = at("A");
  const read = reviewGate(f, REF, "A").hash;
  appendFileSync(file(f, "plan.md"), "\nBuild also emails every contact it finds.\n");
  const said = refused(f, "A", { expectedArtifactHash: read });
  expect(said).toContain("Changed: plan.md.");
  expect(readBefore(f, "A", "a hash of before", said, read)).toBe(false);
});

test("Gate B: Clay shows other steps, and a file changed too: both are said, with the whole review", () => {
  const all: Partial<GateDecision> = { ...NONE, ackNoStandards: true, ackTodos: ["crm.owner"], ackLive: [live] };
  const f = at("B");
  expect(readBefore(f, "B", "never shown", refused(f, "B", all))).toBe(false);
  reviewGate(f, REF, "B");
  sends();
  expect(refused(f, "B", all)).toContain('- "Suppression check"');
  appendFileSync(file(f, "verification.md"), "\nOne more line.\n");
  const said = refused(f, "B", all);
  expect(said).toContain("Changed: verification.md.");
  expect(said).toContain('- "Suppression check"');
  expect(readBefore(f, "B", "steps and a file", said)).toBe(false);
});

test("Gate A: a saved audience someone changed after the review: the command that agrees to it stands under the review as it is now", () => {
  const f = at("A");
  const list = gateAList(f, loadPlay(f, REF));
  const all: Partial<GateDecision> = { comment: "all as recommended", ...withConsents(list.asks) };
  const read = reviewGate(f, REF, "A").hash;
  const c = loadClient(f, "acme");
  const r = new ClayTwin(f.root, { workspaceName: `${c.name} (twin)`, configHome: clayConfigHome(f, c) }).exec(["audiences", "update", audience, "--filter", JSON.stringify(employees("GreaterThan", 300))], f.root, "lookalikes")!;
  expect([r.exitCode, r.stderr]).toEqual([0, ""]);
  const said = refused(f, "A", { ...all, expectedArtifactHash: read });
  expect(said).toContain("Someone changed the saved audience");
  expect(readBefore(f, "A", "a saved audience", said, read)).toBe(false);
});

test("a review whose lines a refusal leaves out never counts as shown", () => {
  const kept: string[] = [];
  const refuse = (message: string) => refusalPrinted(thrown(() => carryingReviews(() => {
    onceRefused(() => void kept.push(message), ["The review now:", "  one line"]);
    throw new Error(message);
  })));
  refuse("Nothing was approved.");
  refuse("Nothing was approved.\nThe review now:");
  expect(kept).toEqual([]);
  refuse("Nothing was approved.\nThe review now:\n  one line\nnext");
  expect(kept).toHaveLength(1);
});

// ---------------------------------------------------------------------------------------------------------------------
// The question and the record

/** An opt-out list the client saved after the plan was made. */
const saveList = (f: Factory) => saveSuppressionList(f, "acme", { name: "dnc", kind: "domain", values: ["listed.example"], skipped: 0, source: "dnc.csv" });
/**
 * Fields of the record that say when, by whom, on what and what was on the screen, or that a question of their own asks for.
 * `savedLists` are the ones the yes was held against: what Gate B's yes says of one is tested in saved-lists-screens.test.tsx.
 */
const NO_CONSENT = ["gate", "decision", "by", "at", "artifactHash", "reviewHash", "review", "shown", "costs", "savedLists", "mac", "uncheckedCalls"];
/** What a signed approval holds, each as the question has to name it. Read from the record alone, field by field. */
function signedFor(a: Approval): string[] {
  const { missingGold = [], ...rest } = a;
  const names: { [K in keyof Approval]?: (x: NonNullable<Approval[K]>) => string[] } = {
    waiveGold: () => [`${missingGold.join(", ")} without past results`],
    acceptedByYes: (xs) => xs.map((x) => (x.kind === "gold" ? `${missingGold.join(", ")} without past results` : x.what.split(": ")[0]!)),
    holdoutsDecision: () => ["by the client's standing decision"],
    acceptFailed: () => ["A1 failed"], acceptUnverified: () => ["A2 not confirmed"], acknowledgedNoStandards: () => ["no client standards"],
    withoutLists: (xs) => xs.map((x) => `the opt-out list ${x} not applied`),
    acknowledgedTodos: (xs) => xs.map((x) => `${x} not done`), acknowledgedLive: (xs) => xs.map((x) => `${x.id} staying live too`),
    tableConsent: (x) => x.uses.map((use) => `the use of ${use}`), updatedAudiences: (xs) => xs.map((x) => `the saved audience ${x}`),
    // A budget kept by a plain yes is among acceptedByYes too.
    fieldBudgetWaiver: () => (a.acceptedByYes?.some((x) => x.kind === "field_budget") ? [] : ["new fields, over this factory's limit"]),
    fieldMapWaiver: () => ["new fields that duplicate ones the client has"], staysOff: (xs) => xs.map((x) => `"${x.name}" staying off`), comment: (x) => [`"${x}"`],
  };
  return Object.entries(rest).filter(([k, v]) => v !== undefined && !NO_CONSENT.includes(k)).flatMap(([k, v]) => {
    const name = names[k as keyof Approval] as ((x: unknown) => string[]) | undefined;
    if (!name) throw new Error(`the record holds ${k}, and no question names it`);
    return name(v);
  });
}
/** The question's list and the record hold the same things, no more and no fewer. */
function same(accepts: readonly string[], a: Approval): void {
  const signed = signedFor(a);
  for (const x of signed) expect([x, accepts.filter((y) => y.includes(x)).length]).toEqual([x, 1]);
  expect([accepts, accepts.length]).toEqual([accepts, signed.length]);
}
/** What the question names for this approval, whatever makes gw ask it. */
const asked = (f: Factory, d: GateDecision): readonly string[] => (thrown(() => showWordsBack(f, loadPlay(f, REF), d, d, [{ flag: "--waive-gold", words: "x" }])) as ReasonShown).accepts;
const answer = (f: Factory, gate: Gate): string => gateBlock(f, loadPlay(f, REF), gate, openReview(f, REF, gate)).sections.find((s) => s.id === "answer")!.lines.map((l) => l.text).join("\n");
/** Approves at a terminal, and gives the one question with what was signed. */
async function atTerminal(f: Factory, d: GateDecision): Promise<{ question: string; accepts: string[]; signed: Approval }> {
  let question = "";
  await withReason(async (yes) => decideGate(f, REF, { ...d, ...yes }), { tty: true, print: () => {}, ask: () => ({ question: async (q) => ((question = q), "y"), close() {} }) });
  return { question, accepts: question.replace(/^.*? accepting (?:\d+ things: )?/, "").replace(/\? \[y\/N\] › $/, "").split("; "), signed: loadApproval(f, REF, gate(d))! };
}
const gate = (d: GateDecision): Gate => d.gate;

test("Gate A: the question names everything the signed approval holds, a plan over the new-field limit and kept words included", async () => {
  const f = at("A");
  saveList(f);
  const list = gateAList(f, loadPlay(f, REF));
  const d: GateDecision = { gate: "A", decision: "approved", expectedArtifactHash: reviewGate(f, REF, "A").hash, waiveGold: "client has no export", comment: "all as recommended", ...withConsents(list.asks) };
  const section = answer(f, "A");
  const { question, accepts, signed } = await atTerminal(f, d);
  expect(question).toMatch(/\d+ new fields, over this factory's limit of 5/);
  expect(Object.keys(signed)).toEqual(expect.arrayContaining(["waiveGold", "acceptedByYes", "acknowledgedTodos", "tableConsent", "updatedAudiences", "fieldMapWaiver", "withoutLists", "comment"]));
  same(accepts, signed);
  for (const said of ["new fields, over this factory's limit of 5", "crm.attio", TABLE, audience, "[GREENWARE] Account Tier", "dnc"]) expect(section).toContain(said);
});

test("Gate A: a list the plan expects empty, and what was kept after gw sent the play back to Plan, are named as they are signed", () => {
  const f = at("A");
  const play = loadPlay(f, REF);
  const todo = gateAList(f, play).asks.find((a) => a.kind === "todo")!;
  const prereqs = JSON.parse(readFileSync(file(f, "prereqs.json"), "utf8"));
  savePlay(f, { ...play, replanned: { at: new Date().toISOString(), why: "Build could not finish", errors: [], unseen: false, kept: { waiveGold: "client has no export", gaps: ["A2"], todos: [{ key: todo.flag!.value, what: prereqs.external[0].what }], tables: [TABLE] } } });
  const asks = withConsents(gateAList(f, loadPlay(f, REF)).asks);
  expect(asks).not.toHaveProperty("ackTodos");
  expect(asks).not.toHaveProperty("allowTables");
  const d = (): GateDecision => ({ gate: "A", decision: "approved", expectedArtifactHash: reviewGate(f, REF, "A").hash, comment: "all as recommended", ...asks, confirmed: [] });
  const accepts = asked(f, d());
  const section = answer(f, "A");
  decideGate(f, REF, d());
  const signed = loadApproval(f, REF, "A")!;
  expect(signed).toMatchObject({ acknowledgedTodos: [todo.flag!.value], tableConsent: { uses: [TABLE] } });
  same(accepts, signed);
  for (const said of [todo.flag!.value, TABLE]) expect(section).toContain(said);
});

test("the client's standing decision on past results is named at both gates, as it is signed", () => {
  for (const g of ["A", "B"] as const) {
    const f = at(g);
    decide(f, "acme", { key: "verify.holdouts", value: "none: no closed-won history yet", by: "sam" });
    if (g === "A") previewAudienceChanges(f, loadPlay(f, REF));
    const more: Partial<GateDecision> = g === "A" ? { comment: "all as recommended", ...withConsents(gateAList(f, loadPlay(f, REF)).asks) } : { ...NONE, ackNoStandards: true, ackTodos: ["crm.owner"], ackLive: [live] };
    const d: GateDecision = { gate: g, decision: "approved", expectedArtifactHash: reviewGate(f, REF, g).hash, ...more, confirmed: [] };
    const accepts = asked(f, d);
    const section = answer(f, g);
    decideGate(f, REF, d);
    expect(loadApproval(f, REF, g)!.holdoutsDecision).toBeDefined();
    same(accepts, loadApproval(f, REF, g)!);
    expect(section).toContain("no closed-won history yet");
  }
});

test("Gate B: the question names everything the signed approval holds, and shows a comment kept with --as-is", async () => {
  const f = at("B");
  const d: GateDecision = { gate: "B", decision: "approved", expectedArtifactHash: reviewGate(f, REF, "B").hash, ...NONE, acceptUnverified: "we looked at each", ackNoStandards: true, ackTodos: ["crm.owner"], ackLive: [live], comment: "do not publish yet", asIs: true };
  const section = answer(f, "B");
  const { question, accepts, signed } = await atTerminal(f, d);
  expect(question).toContain('your comment "do not publish yet", which is only kept on record');
  expect(Object.keys(signed)).toEqual(expect.arrayContaining(["acceptFailed", "acceptUnverified", "acknowledgedNoStandards", "acknowledgedTodos", "acknowledgedLive", "comment"]));
  same(accepts, signed);
  for (const said of ["A1 failed", "A2", "crm.owner", live, "--ack-no-standards"]) expect(section).toContain(said);
});

for (const g of ["A", "B"] as const) {
  test(`Gate ${g} changed since the review last shown: the question also takes all else that was listed`, async () => {
    const f = at(g);
    reviewGate(f, REF, g);
    const d: GateDecision = { gate: g, decision: "approved", ...(g === "A" ? { waiveGold: "client has no export", comment: "all as recommended", ...withConsents(gateAList(f, loadPlay(f, REF)).asks.filter((a) => a.kind !== "audience" && a.kind !== "field_map")) } : { ...NONE, acceptUnverified: "we looked at each" }) };
    appendFileSync(file(f, g === "A" ? "plan.md" : "verification.md"), "\nOne more line.\n");
    const back = thrown(() => decideGate(f, REF, d));
    expect(back).toBeInstanceOf(ReasonShown);
    expect((back as ReasonShown).accepts.at(-1)).toBe("all else listed above");
  });
}
