import { afterEach, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { loadApproval } from "../src/core/gates.ts";
import { createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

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
function popupWithWalkAway(keys: string[], meanwhile: () => void) {
  let first = true;
  return gatesPopup(t.f, {
    asker: {
      question: async () => {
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
  expect(out.replace(/\s+/g, " ")).toContain("30 metered credits for the whole play");
  expect(loadPlay(t.f, ref).status).toBe("gate");
}, 30_000);
