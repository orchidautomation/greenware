/** What both gates say of the client's saved opt-out lists, as `gw show` prints it and as the board draws it (ORCHID-803). */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { advance } from "../src/core/engine.ts";
import type { Factory } from "../src/core/factory.ts";
import { decideGate, type GateDecision, ReasonShown, reviewGate, showWordsBack } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { suppressionListHash, readSuppressionCsv, saveSuppressionList } from "../src/core/suppression.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { App } from "../src/tui/App.tsx";
import { approveShown, decideShown, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(120_000);
const runner = new ScriptedRunner("saved-list");
const ref: PlayRef = { client: "acme", id: "p" };
const waive = { waiveGold: "The twin has no holdout data" };
let t: TempFactory;
const save = (name: string, entry = "northwind.example") => {
  const csv = join(t.f.root, `${name}.csv`);
  writeFileSync(csv, `domain\n${entry}\n`);
  saveSuppressionList(t.f, "acme", readSuppressionCsv(name, csv));
};
beforeAll(async () => {
  t = tempFactory();
  for (const name of ["do-not-contact", "customers", "vendors"]) save(name);
  createPlay(t.f, "acme", "lookalikes off last 45 days of closed-won", { id: ref.id });
  // The plan applies do-not-contact. A person left the two others out.
  const by = { by: "pat", at: "2026-12-20T10:00:00.000Z" };
  savePlay(t.f, { ...loadPlay(t.f, ref), withoutLists: Object.fromEntries(["customers", "vendors"].map((x) => [x, { ...by, list: suppressionListHash(t.f, "acme", x)! }])) });
  await advance(t.f, ref, { runner });
  acceptAllDefaults(t.f, ref);
  expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_a", status: "gate" });
});
afterAll(() => t?.cleanup());

async function show(f: Factory): Promise<string> {
  const env = { ...process.env, GW_HOME: f.root, GREENWARE_STATE_DIR: join(f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", NO_COLOR: "1" };
  const p = Bun.spawn(["bun", join(import.meta.dir, "../src/cli/main.ts"), "show", "acme/p"], { cwd: f.root, env, stdout: "pipe", stderr: "pipe" });
  return new Response(p.stdout).text();
}
async function board(f: Factory): Promise<string> {
  const s = await testRender(() => <App factory={f} refreshMs={60_000} links={false} actions={{ kick: () => {}, retry: () => {}, quit: () => {} }} />, { width: 700, height: 200 });
  try {
    for (let i = 0; i < 3; i++) await s.renderOnce();
    return s.captureCharFrame();
  } finally {
    s.renderer.destroy();
  }
}
const TITLES = ["READ THIS FIRST", "DOES", "ONCE LIVE", "WHEN YOU APPROVE", "WHO", "COST", "COULD GO WRONG", "YOUR ANSWER", "VERDICT", "MORE"];
/** The section of the gate a sentence stands in. */
function under(screen: string, says: string): string | null {
  let at: string | null = null;
  // `gw show` breaks a long line: the sentence is looked for in the whole section.
  const parts = new Map<string, string>();
  for (const l of screen.split("\n")) {
    // The board's own column is the last one with text in it.
    const text = l.split("│").map((x) => x.trim()).filter(Boolean).at(-1) ?? "";
    at = TITLES.find((x) => text === x || text.startsWith(`${x} `)) ?? at;
    if (at) parts.set(at, `${parts.get(at) ?? ""} ${text}`.replace(/\s+/g, " "));
  }
  return [...parts].find(([, text]) => text.includes(says))?.[0] ?? null;
}
async function both(expected: [string, string][]) {
  for (const [name, screen] of [["gw show", await show(t.f)], ["the board", await board(t.f)]] as const) {
    expect([name, expected.map(([, says]) => [under(screen, says), says])] as unknown).toEqual([name, expected]);
  }
}

test("both gates draw the saved lists on the command line and on the board, each where a person looks for it", async () => {
  save("customers", "globex.example"); // changed since pat left it out
  save("partners", "hooli.example"); // nobody decided about it
  await both([
    ["READ THIS FIRST", "Opt-out list vendors: not applied, as pat decided on 2026-12-20. People on it can be contacted"],
    ["WHO", "Opt-out lists this plan checks before every step that contacts somebody, hands a record over or writes outside Clay: do-not-contact"],
    ["YOUR ANSWER", "pat decided on 2026-12-20 that the opt-out list customers doesn't apply to this play, and the list has changed since"],
    ["YOUR ANSWER", "this plan has no step for the saved opt-out list partners"],
  ]);
  // Both are the person's to answer, and the yes is for these lists.
  expect(() => approveShown(t.f, ref, waive)).toThrow("--without-list");
  expect(() => approveShown(t.f, ref, { ...waive, withoutLists: ["partners"] })).toThrow("customers");
  // So does the question at a terminal name each.
  const accepts = (d: GateDecision) => {
    try { return showWordsBack(t.f, loadPlay(t.f, ref), d, d, [{ flag: "--waive-gold", words: "x" }]); } catch (e) { return (e as ReasonShown).accepts.filter((x) => x.includes("opt-out list")); }
  };
  expect(accepts({ gate: "A", decision: "approved", expectedArtifactHash: reviewGate(t.f, ref, "A").hash, ...waive, withoutLists: ["customers", "partners"] })).toEqual(["the opt-out list customers not applied", "the opt-out list partners not applied"]);
  approveShown(t.f, ref, { ...waive, withoutLists: ["customers", "partners"], by: "sam" });

  expect(await advance(t.f, ref, { runner })).toMatchObject({ stage: "gate_b", status: "gate" });
  save("partners", "initech.example");
  save("resellers", "umbrella.example");
  await both([
    ["WHO", "Opt-out lists this workflow applies: do-not-contact"],
    ["WHO", "Opt-out list vendors: not applied, as pat decided on 2026-12-20"],
    ["WHO", "Opt-out list partners: not applied. sam decided that on"],
    ["WHO", "This workflow doesn't apply the saved opt-out lists partners, resellers: people on them can be contacted"],
    ["YOUR ANSWER", "Approving also says that the saved opt-out list partners doesn't apply to this play, which has changed since sam decided that"],
    ["YOUR ANSWER", "Approving also says that the saved opt-out list resellers doesn't apply to this play, which nobody has decided yet"],
  ]);
  const read = reviewGate(t.f, ref, "B").hash;
  save("resellers", "wonka.example");
  const yes = { gate: "B", decision: "approved", acceptUnverified: "The twin has no holdout data", ackNoStandards: true } as const;
  expect(() => decideGate(t.f, ref, { ...yes, confirmed: [yes.acceptUnverified], expectedArtifactHash: read })).toThrow("resellers was saved again");
  const now = { ...yes, expectedArtifactHash: reviewGate(t.f, ref, "B").hash };
  expect(accepts(now)).toEqual(["the opt-out list partners not applied", "the opt-out list resellers not applied"]);
  decideShown(t.f, ref, now);
  expect((await advance(t.f, ref, { runner })).status).toBe("done");
});
