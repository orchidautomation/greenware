import { afterEach, expect, test } from "bun:test";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { loadApproval } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults, loadQuestions, questionsPath } from "../src/core/questions.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideRead as decideGate, type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

async function atGateA() {
  t = tempFactory({ gold: true });
  const ref = createPlay(t.f, "acme", "lookalikes off the last 45 days of closed-won, routed to AEs by territory", { id: "lookalikes" });
  const scripted = new ScriptedRunner("lookalikes");
  await advance(t.f, ref, { runner: scripted });
  acceptAllDefaults(t.f, ref);
  await advance(t.f, ref, { runner: scripted });
  expect(loadPlay(t.f, ref).status).toBe("gate");
  return ref;
}

/** The person reads the review, walks away; meanwhile `meanwhile` happens; they come back and press keys. */
function popupWithWalkAway(keys: string[], meanwhile: () => void, asked: string[] = []) {
  let first = true;
  return gatesPopup(t.f, {
    asker: {
      question: async (q: string) => {
        asked.push(q);
        if (first) {
          first = false;
          meanwhile();
        }
        return keys.shift() ?? null;
      },
      close() {},
    },
  });
}

test("a gates popup left open does not approve a plan that changed while the person was away", async () => {
  const ref = await atGateA();
  const log = console.log;
  const lines: string[] = [];
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    // Replanned from the CLI or the maestro while the popup sat open: what the popup showed is no longer the plan.
    await popupWithWalkAway(["approve"], () => appendFileSync(join(playDir(t.f, ref), "plan.md"), "\n- Route every lead to one AE instead of by territory.\n"));
  } finally {
    console.log = log;
  }
  expect(loadApproval(t.f, ref, "A")).toBeNull();
  expect(loadPlay(t.f, ref).status).toBe("gate");
  expect(lines.join("\n")).toContain("changed while this popup was open");
}, 30_000);

test("a gates popup approves the plan it showed when nothing changed", async () => {
  const ref = await atGateA();
  const log = console.log;
  console.log = () => {};
  try {
    await popupWithWalkAway(["approve"], () => {});
  } finally {
    console.log = log;
  }
  expect(loadApproval(t.f, ref, "A")).not.toBeNull();
}, 30_000);

test("one key never approves in the gates popup: a bare a asks for the whole word and leaves the gate open", async () => {
  const ref = await atGateA();
  const log = console.log;
  const lines: string[] = [];
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    await popupWithWalkAway(["a"], () => {});
  } finally {
    console.log = log;
  }
  expect(loadApproval(t.f, ref, "A")).toBeNull();
  expect(loadPlay(t.f, ref).status).toBe("gate");
  expect(lines.join("\n")).toContain("Type approve in full");
}, 30_000);

test("a plan whose figures pass the credit limit warns of nothing at Gate A: the popup states the one limit on real spend (ORCHID-740)", async () => {
  const ref = await atGateA();
  t.f.config.maxCreditsPerPlay = 30; // the scripted plan guesses ~40 credits a run
  const log = console.log;
  const lines: string[] = [];
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    await popupWithWalkAway(["s"], () => {});
  } finally {
    console.log = log;
  }
  const out = lines.join("\n");
  expect(out).not.toMatch(/Warning|refused before/);
  expect(out.replace(/\s+/g, " ")).toContain("up to 30 metered credits for all of this play's tests");
  expect(loadPlay(t.f, ref).status).toBe("gate");
}, 30_000);

test("the popup and gw show print all the planner wrote itself, however long, with nothing in it that can repaint the screen", async () => {
  const ref = await atGateA();
  const aside = Array.from({ length: 80 }, (_, i) => `Line ${i + 1} of the note`).join("\n");
  savePlay(t.f, { ...loadPlay(t.f, ref), planAsks: { wrote: [], aside } });
  // Even when the file has lost it.
  writeFileSync(join(playDir(t.f, ref), "needs-ruling.md"), "1. **Who is watched?**\n   **Recommended:** Everyone\u001b[2J\n");
  const log = console.log;
  const lines: string[] = [];
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    await popupWithWalkAway(["s"], () => {});
  } finally {
    console.log = log;
  }
  const env = { ...process.env, GREENWARE_STATE_DIR: join(t.f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", NO_COLOR: "1" };
  const show = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), "show", "acme/lookalikes"], { cwd: t.f.root, env }).stdout.toString();
  for (const out of [lines.join("\n"), show]) {
    expect(out).not.toContain("\u001b[2J");
    expect(out.replace(/\s+/g, " ")).toContain("The planner also wrote this.");
    for (let i = 1; i <= 80; i++) expect(out).toContain(`> Line ${i} of the note`);
  }
  expect(loadPlay(t.f, ref).status).toBe("gate");
}, 30_000);

test("at Gate B the popup names each check that needs the one reason, and says why (ORCHID-782)", async () => {
  const ref = await atGateA();
  decideGate(t.f, ref, { gate: "A", decision: "approved" });
  expect((await advance(t.f, ref, { runner: new ScriptedRunner("lookalikes"), maxSteps: 30 })).stage).toBe("gate_b");
  const file = join(playDir(t.f, ref), "verification.json");
  const report = JSON.parse(readFileSync(file, "utf8"));
  report.verdicts = report.verdicts.map((v: { id: string }) => ({ id: v.id, status: "step_tested", evidence: "nodes test" }));
  writeFileSync(file, JSON.stringify(report));
  const asked: string[] = [];
  const keys = ["approve"];
  const log = console.log;
  const shown: string[] = [];
  console.log = (...a: unknown[]) => void shown.push(a.join(" "));
  try {
    await gatesPopup(t.f, { asker: { question: async (q: string) => (asked.push(q), keys.shift() ?? null), close() {} } });
  } finally {
    console.log = log;
  }
  expect(asked.at(-1)).toBe("Type accept, or your reason (blank = wait) › ");
  const text = shown.join("\n").replace(/\x1b\[\d+m/g, "").replace(/\s+/g, " ");
  expect(text).toContain("To publish with A2, A1, A3, A4 unverified, type accept, or a reason of your own. A reason is only kept on record. It limits and delays nothing: everything shown goes live right away. Enter with nothing typed leaves without approving");
  // Shown whole beside the question, not only in the review above it.
  const step = text.split("Not confirmed on real records: A2, A1, A3, A4.")[1]!;
  expect(step).toContain("A1, A2, A3, A4 are confirmed only by step tests on made-up inputs");
}, 60_000);

test("the popup shows an answer about the planner's text back before it counts, and never sets it aside", async () => {
  const ref = await atGateA();
  savePlay(t.f, { ...loadPlay(t.f, ref), planAsks: { wrote: [], aside: "People who opted out are in the list." } });
  // approve alone, or a yes, isn't a choice here: nothing else answers the planner's text.
  const asked: string[] = [];
  await popupWithWalkAway(["1: none of it", "approve", "yes", "c"], () => {}, asked);
  expect(asked.slice(1)).toEqual(Array(3).fill("type as is to approve with exactly these words · [r]eject with your words · [c]ancel › "));
  expect(loadPlay(t.f, ref).status).toBe("gate");
  await popupWithWalkAway(["1: leave them out", "as is"], () => {});
  expect(loadApproval(t.f, ref, "A")).toMatchObject({ decision: "approved", comment: "1: leave them out" });
}, 30_000);

/** Two plays at Gate A; `meanwhile` runs at the first key press while the first one is read. */
async function twoPlays(meanwhile: (first: Ref, second: Ref) => void) {
  const first = await atGateA();
  const second = createPlay(t.f, "acme", "lookalikes off the last 45 days of closed-won, routed to AEs by territory", { id: "zz-second" });
  const scripted = new ScriptedRunner("lookalikes");
  await advance(t.f, second, { runner: scripted });
  acceptAllDefaults(t.f, second);
  await advance(t.f, second, { runner: scripted });
  expect(loadPlay(t.f, second).status).toBe("gate");
  const asked: string[] = [];
  const lines: string[] = [];
  let pressed = 0;
  const log = console.log;
  console.log = (...a: unknown[]) => void lines.push(a.join(" "));
  try {
    const question = async (q: string) => {
      asked.push(q);
      if (!pressed++) meanwhile(first, second);
      return q.includes("enter for more") ? "" : "s";
    };
    await gatesPopup(t.f, { asker: { question, close() {} }, size: () => ({ columns: 100, rows: 20 }) } as never);
  } finally {
    console.log = log;
  }
  return { first, second, asked, text: lines.join(" ").replace(/\s+/g, " ") };
}
type Ref = ReturnType<typeof createPlay>;
/** Somebody rejects it elsewhere, and the new run writes other answers. */
const sentBack = (ref: Ref) => {
  decideGate(t.f, ref, { gate: "A", decision: "rejected", comment: "only accounts in the US" });
  const now = loadQuestions(t.f, ref)!;
  writeFileSync(questionsPath(t.f, ref), JSON.stringify({ ...now, questions: now.questions.map((q) => ({ ...q, answer: "something else" })) }));
};

test("a play that leaves its gate while it is read in the popup is skipped, and the next one is shown", async () => {
  const { text, asked } = await twoPlays((first) => sentBack(first));
  expect(text).toContain("acme/lookalikes left Gate A while you had it open here, so nothing was decided. gw show acme/lookalikes says where it is now.");
  expect(text).not.toContain("here is its review again");
  expect(text).toContain("Gate A · acme/zz-second");
  expect(text).toContain("acme/zz-second stays at Gate A");
  expect(asked.at(-1)).toContain("Enter to close");
}, 60_000);

test("a play that left its gate before its turn in the popup is named, not reviewed", async () => {
  const { text, second } = await twoPlays((_, other) => sentBack(other));
  expect(text).toContain("acme/lookalikes stays at Gate A");
  expect(text).toContain("acme/zz-second isn't waiting at a gate any more, so there is nothing to decide on it here.");
  expect(text).not.toContain("Gate A · acme/zz-second");
  expect(loadPlay(t.f, second).status).not.toBe("gate");
}, 60_000);
