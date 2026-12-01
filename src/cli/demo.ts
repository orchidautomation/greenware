import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../core/engine.ts";
import { addClient, initFactory, stateDir } from "../core/factory.ts";
import { decideGate } from "../core/gates.ts";
import { stageDef } from "../core/pipeline.ts";
import { createPlay, loadReading, playDir, readingLines } from "../core/play.ts";
import { acceptAllDefaults, loadQuestions, openQuestions } from "../core/questions.ts";
import type { PlayState } from "../core/schemas.ts";

type Log = (line: string) => void;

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
  const step = (play: PlayState, note: string) => log(`  ${(play.status === "done" ? "Done" : stageDef(play.stage).title).padEnd(9)} ${note}`);

  log(`Demo: a full play on a simulated Clay workspace (no account, no cost).\n`);
  log(`  Idea      "${IDEA}"`);
  const ref = createPlay(f, "acme", IDEA, { id: "lookalikes" });
  let play = await advance(f, ref);
  const reading = loadReading(f, ref);
  if (reading) for (const l of readingLines(reading)) log(`            ${l}`);
  const open = openQuestions(loadQuestions(f, play));
  step(play, `${open.length} question${open.length === 1 ? "" : "s"} only you can answer, e.g. "${open[0]?.question ?? ""}"`);
  log(`            → you'd answer them (or take the defaults); the demo takes the defaults`);
  acceptAllDefaults(f, ref);
  play = await advance(f, ref);
  step(play, "Research → Spec → Plan done: a spec, a pass/fail contract, the workflow graph and its credit cost");
  log(`            → you approve the plan and budget (Gate A); the demo explicitly waives its missing holdout`);
  decideGate(f, ref, { gate: "A", decision: "approved", by: "demo", waiveGold: "Simulated play without client holdouts; leave the backtest unverified." });
  play = await advance(f, ref);
  step(play, "Build → Verify → Audit done: built through the Clay CLI, tested against the contract, audited");
  log(`            → you approve publishing this exact version (Gate B); the demo approves`);
  decideGate(f, ref, { gate: "B", decision: "approved", by: "demo", acceptUnverified: "Simulated play without client holdouts; the backtest stays unverified." });
  play = await advance(f, ref);
  step(play, play.status === "done" ? "Published (sequences never launched) and documented for the client" : `stopped: ${play.statusMessage ?? play.status}`);
  const dir = playDir(f, ref);
  log("");
  log(`Everything the play wrote is in ${dir}`);
  log("  spec.md · contract.json · plan.md · workflow.mmd · verification.md · audit.md · deliverables/");
  return { dir, play };
}
