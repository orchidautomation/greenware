/**
 * A play whose plan has `decisions` and whose requirements.json has blocked ones: whatever `main` refuses on the same
 * files, before this read the plan's data, is still refused (ORCHID-739). A question that only mentions a requirement in
 * passing never answers it.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FactoryError } from "../src/core/factory.ts";
import { decideGate, openDecisions } from "../src/core/gates.ts";
import { renderDecisions } from "../src/core/gate-decisions.ts";
import { loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { factoryAtGateA, type TempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
/** "yes to all" means "all as recommended" (ORCHID-775), which `main` refused. On these questions it could also mean something else, so it is shown back first, as it is for any requirement whose recommendation isn't a yes. */
const YES_COULD_BE_EITHER = ["named first", "recommends in the question", "a yes, after another recommendation", "a no", "two, both name it"];
const REF: PlayRef = { client: "acme", id: "p-01" };
let t: TempFactory;
const kept = () => join(t.f.root, "at-gate-a");
beforeAll(async () => {
  t = await factoryAtGateA();
  cpSync(playDir(t.f, REF), kept(), { recursive: true });
});
afterAll(() => t?.cleanup());

/** The plan's questions, each with its recommended option. `consent.eu` is the blocked requirement. */
const QUESTIONS: Record<string, [question: string, what: string][]> = {
  "named first": [["consent.eu: may we email EU contacts?", "Leave EU contacts out"]],
  "named in a later sentence": [["Where should the alert go? The EU rows stay out until consent.eu is settled.", "Post it in Slack"]],
  "named in a later line": [["Where should the alert go?\nThe EU rows wait for consent.eu.", "Post it in Slack"]],
  "named in brackets": [["Where should the alert go (consent.eu is separate)?", "Post it in Slack"]],
  "named in the option": [["Where should the alert go?", "Post it in Slack, whatever consent.eu says"]],
  "not named": [["Where should the alert go?", "Post it in Slack"]],
  "a longer key": [["consent.eu.email: which address?", "The work email"]],
  "two, named in the second": [["Where should the alert go?", "Post it in Slack"], ["Keep the cap? consent.eu decides the rest.", "Yes, 25"]],
  "two, both name it": [["Who signs off? consent.eu needs one.", "The seed AE"], ["consent.eu: include them?", "No"]],
  "recommends in the question": [["Which channel do you recommend? I recommend asking about consent.eu.", "Post it in Slack"]],
  "a yes": [["Post it in Slack?", "Yes, in #sales"]],
  "a yes, after another recommendation": [["Post it in Slack? I recommend asking the team first.", "Yes, in #sales"]],
  "a no": [["Build it? consent.eu is open.", "Don't approve this version"]],
};
/** What requirements.json recommends for the blocked requirement. */
const RECOMMENDED: Record<string, string> = {
  "a no": "Don't approve until legal confirms the EU basis",
  "a wait": "Hold off until legal signs",
  "a default": "Leave EU contacts out",
  "a yes": "Yes, include them",
  nothing: "",
};
const WORDS = ["", "yes", "all as recommended", "yes to all", "1 as recommended", "1: post it in Slack; 2: no", "1: post it in Slack; rest as recommended", "1: no; 2: no; consent.eu: leave them out"];

/** The WORDS `main` (0484d348) approves on, with needs-ruling.md as Greenware writes it. It refuses every other one. */
const MAIN_APPROVES: Record<string, Record<string, number[]>> = {
  "named first": { "a no": [2, 4, 6], "a wait": [2, 4, 6], "a default": [2, 4, 6], "a yes": [2, 4, 6] },
  "named in a later sentence": { "a default": [2, 6], "a yes": [2, 6] },
  "named in a later line": { "a default": [2, 6], "a yes": [2, 6] },
  "named in brackets": { "a no": [2, 4, 6], "a wait": [2, 4, 6], "a default": [2, 4, 6], "a yes": [2, 4, 6] },
  "named in the option": { "a default": [2, 6], "a yes": [2, 6] },
  "not named": { "a default": [2, 6], "a yes": [2, 6] },
  "a longer key": { "a default": [2, 6], "a yes": [2, 6] },
  "two, named in the second": { "a no": [7], "a wait": [7], "a default": [2, 6, 7], "a yes": [2, 6, 7] },
  "two, both name it": { "a no": [2, 5, 6, 7], "a wait": [2, 5, 6, 7], "a default": [2, 5, 6, 7], "a yes": [2, 5, 6, 7] },
  "recommends in the question": { "a default": [2, 6], "a yes": [2, 6] },
  "a yes": { "a default": [2, 6], "a yes": [2, 3, 6] },
  "a yes, after another recommendation": { "a default": [2, 6], "a yes": [2, 6] },
  "a no": { "a default": [6], "a yes": [6] },
};

function decide(questions: string, recommendation: string, comment: string, settles?: string, asIs?: true): string | null {
  const dir = playDir(t.f, REF);
  rmSync(dir, { recursive: true, force: true });
  cpSync(kept(), dir, { recursive: true });
  const file = join(dir, "prereqs.json");
  const decisions = QUESTIONS[questions]!.map(([question, what], i) => ({ id: `d-${i + 1}`, question, recommended: "rec", options: [{ id: "rec", action: "approve", what }, { id: "other", action: "later", what: "Ask again next month" }], ...(settles && i === 0 ? { settles } : {}) }));
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), decisions }));
  renderDecisions(dir, "workflow");
  const reqs = join(dir, "requirements.json");
  const all = JSON.parse(readFileSync(reqs, "utf8"));
  all.requirements.push({ key: "consent.eu", decisions: [all.decisions[0].id], need: "Legal basis for EU contacts", status: "blocked", answer: "", source: "none", evidence: "", recommendation: RECOMMENDED[recommendation] || "ask" });
  if (!RECOMMENDED[recommendation]) all.requirements.at(-1).recommendation = "";
  writeFileSync(reqs, JSON.stringify(all));
  try {
    decideGate(t.f, REF, { gate: "A", decision: "approved", comment: comment || undefined, asIs });
    return null;
  } catch (e) {
    if (!(e instanceof FactoryError)) throw e;
    return e.message;
  }
}

test("a question that mentions a blocked requirement after its first sentence doesn't answer it", () => {
  const refused = decide("named in a later sentence", "a no", "all as recommended");
  expect(refused).toContain("Still open: consent.eu: Legal basis for EU contacts");
  expect(openDecisions(t.f, REF).filter((d) => d.asked).map((d) => d.name)).toEqual(["1", "consent.eu"]);
  expect(loadPlay(t.f, REF).stage).toBe("gate_a");
});

/** Whether it approves, at once or after the person has seen their own words shown back. */
const approves = (q: string, r: string, w: string, settles?: string): boolean => {
  const refused = decide(q, r, w, settles);
  return refused === null || (refused.includes("Build would be told exactly this, in your words") && decide(q, r, w, settles, true) === null);
};

test("whatever main refuses, this refuses, but for a yes to all where main takes all as recommended", () => {
  const looser: string[] = [];
  const stricter: string[] = [];
  for (const q of Object.keys(QUESTIONS)) for (const r of Object.keys(RECOMMENDED)) for (const [i, w] of WORDS.entries()) {
    const approved = decide(q, r, w) === null;
    const onMain = MAIN_APPROVES[q]?.[r]?.includes(i) ?? false;
    if (approved && !onMain) looser.push([q, r, w].join(" | "));
    if (onMain && !approves(q, r, w)) stricter.push([q, r, w].join(" | "));
  }
  const all = Object.keys(QUESTIONS).filter((q) => !YES_COULD_BE_EITHER.includes(q)).flatMap((q) => ["a yes"].filter((r) => MAIN_APPROVES[q]?.[r]?.includes(2) && !MAIN_APPROVES[q]![r]!.includes(3)).map((r) => [q, r, "yes to all"].join(" | ")));
  // A question that names the requirement in passing doesn't answer it any more, so its own recommendation counts too: a no or a wait is refused.
  expect(looser).toEqual(all.filter((x) => !stricter.includes(x.replace("yes to all", "all as recommended"))));
  // main took a requirement's key in a question's title as its answer. The plan now says so itself, in `settles`.
  expect([...new Set(stricter.map((x) => x.split(" | ")[0]))]).toEqual(["named first", "named in brackets", "two, both name it"]);
});

test("a question that settles the requirement answers it, on the same words as main", () => {
  for (const r of Object.keys(RECOMMENDED).filter((x) => MAIN_APPROVES["named first"]![x])) {
    expect([r, WORDS.flatMap((w, i) => (approves("named first", r, w, "consent.eu") ? [i] : []))]).toEqual([r, MAIN_APPROVES["named first"]![r]!]);
  }
});
