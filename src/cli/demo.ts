import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../core/engine.ts";
import { addClient, initFactory, stateDir } from "../core/factory.ts";
import { decideGate, reviewGate } from "../core/gates.ts";
import { stageDef } from "../core/pipeline.ts";
import { createPlay, playDir, readingLines } from "../core/play.ts";
import { currentReading } from "../core/reading.ts";
import { acceptAllDefaults, loadQuestions, openQuestions } from "../core/questions.ts";
import type { PlayState } from "../core/schemas.ts";
import { bold, dim, green, red, termWidth, truncate } from "./format.ts";

type Log = (line: string) => void;

/** gw's own words, not a person's: they need no second yes. */
const WHY = "Simulated play: it has no holdouts, and the backtest stays unverified.";
const IDEA = "lookalikes off last 45 days of closed-won, routed to AEs";

/**
 * `gw demo`: one whole play on the Clay twin with scripted agents, in ~/.greenware/demo. No Clay account,
 * no model calls, no cost. It shows each step a real play takes and stops nowhere: the demo answers the
 * questions with their defaults and approves both gates, saying where a person would decide.
 */
export async function runDemo(log: Log = console.log): Promise<{ dir: string; play: PlayState }> {
  const root = join(stateDir(), "demo");
  process.env.GW_TWIN_WORKSPACE ??= "seeded";
  if (existsSync(root)) rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  const f = initFactory(root, { runner: "scripted", clay: "twin" });
  addClient(f, { id: "acme", domain: "acme.com", clayWorkspaceId: "ws_demo" });
  // Each step: a ✓ (or ✗ where the play stopped), the stage it reached, then indented detail fitted to the width.
  // In gw start the lines are indented two more, so leave room for that.
  const width = termWidth() - 2;
  const step = (play: PlayState, note: string) => {
    const ok = play.status !== "manual" && play.status !== "blocked";
    log(`${ok ? green("✓") : red("✗")} ${(play.status === "done" ? "Done" : stageDef(play.stage).title).padEnd(9)}${truncate(note, width - 11)}`);
  };
  const detail = (line: string) => {
    const m = line.match(/^(\w+):\s+(.*)$/); // a reading line, "makes:    workflow …": keep its label column
    const shown = m ? `${`${m[1]}:`.padEnd(9)}${truncate(m[2]!, width - 20)}` : truncate(line, width - 11);
    log(`${" ".repeat(11)}${shown}`);
  };
  const person = (line: string) => log(dim(`${" ".repeat(11)}→ ${truncate(line, width - 13)}`));

  log(`${bold("Demo:")} one play on a simulated Clay workspace (no account, no cost)`);
  log("");
  log(`${green("✓")} ${"Idea".padEnd(9)}${truncate(IDEA, width - 11)}`);
  const ref = createPlay(f, "acme", IDEA, { id: "lookalikes" });
  let play = await advance(f, ref);
  const reading = currentReading(f, ref);
  if (reading) for (const l of readingLines(reading)) detail(l);
  const open = openQuestions(loadQuestions(f, play));
  step(play, `${open.length} question${open.length === 1 ? "" : "s"} only you can answer`);
  if (open[0]) detail(`e.g. "${open[0].question}"`);
  person("you'd answer them; the demo takes the defaults");
  acceptAllDefaults(f, ref);
  play = await advance(f, ref);
  step(play, "Research → Spec → Plan: spec, contract, graph and paid steps");
  person("you'd approve the plan; the demo does, waiving holdouts");
  decideGate(f, ref, { gate: "A", decision: "approved", by: "demo", expectedArtifactHash: reviewGate(f, ref, "A").hash, waiveGold: WHY, confirmed: [WHY] });
  play = await advance(f, ref);
  step(play, "Build → Verify → Audit: built with the Clay CLI, tested, audited");
  person("you'd approve publishing this exact version; the demo does");
  decideGate(f, ref, { gate: "B", decision: "approved", by: "demo", expectedArtifactHash: reviewGate(f, ref, "B").hash, acceptUnverified: WHY, confirmed: [WHY], ackNoStandards: true });
  play = await advance(f, ref);
  step(play, play.status === "done" ? "published (sequences never launched) and documented" : `stopped: ${play.statusMessage ?? play.status}`);
  const dir = playDir(f, ref);
  // gw start indents every line it relays, so a blank line is its own line, never a leading "\n".
  log("");
  log("Everything the play wrote:");
  log(`  ${dir}`);
  log(dim("  spec.md · contract.json · plan.md · workflow.mmd · verification.md"));
  log(dim("  audit.md · deliverables/"));
  return { dir, play };
}
