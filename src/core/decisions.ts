import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { appendJsonl, nowIso, writeAtomic } from "./fsutil.ts";
import { requireSubstance } from "./reasons.ts";

/**
 * Client decisions (`gw client decide`): keyed, append-only, attributed. A decision a person makes once
 * ("plays hand off to Instantly", "no read-back nodes") is recorded here, not patched into CLAUDE.md.
 * The latest entry per key wins; every stage gets the rendered decisions.md in its context snapshot.
 */

export interface Decision {
  key: string;
  value: string;
  note?: string;
  by: string;
  at: string;
  /** Set when the decision came from a play (a ruling at a gate). */
  play?: string;
}

const KEY = /^[a-z][a-z0-9_-]*(\.[a-z0-9_-]+)+$/;

function logPath(f: Factory, clientId: string): string {
  return join(clientDir(f, clientId), "decisions.jsonl");
}

/** Every decision ever recorded, oldest first. */
export function decisionLog(f: Factory, clientId: string): Decision[] {
  const p = logPath(f, clientId);
  if (!existsSync(p)) return [];
  return readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as Decision);
}

/** The decision in force for each key (the latest one). */
export function currentDecisions(f: Factory, clientId: string): Decision[] {
  const latest = new Map<string, Decision>();
  for (const d of decisionLog(f, clientId)) latest.set(d.key, d);
  return [...latest.values()].sort((a, b) => a.key.localeCompare(b.key));
}

export function decide(f: Factory, clientId: string, d: { key: string; value: string; note?: string; by?: string; play?: string }): Decision {
  loadClient(f, clientId);
  if (!KEY.test(d.key)) throw new FactoryError(`decision key ${JSON.stringify(d.key)} must be dotted lowercase, like outreach.sequencer or reach.company.cooldown`);
  if (!d.value.trim()) throw new FactoryError("a decision needs a value");
  if (d.key === HOLDOUTS_KEY) checkHoldoutsValue(d.value, clientId);
  const rec: Decision = { key: d.key, value: d.value.trim(), by: d.by ?? process.env.USER ?? "human", at: nowIso() };
  if (d.note?.trim()) rec.note = d.note.trim();
  if (d.play) rec.play = d.play;
  appendJsonl(logPath(f, clientId), rec);
  renderDecisions(f, clientId);
  return rec;
}

/** clients/<id>/decisions.md: what agents read. Regenerated on every decision; never edit it by hand. */
export function renderDecisions(f: Factory, clientId: string): void {
  const rows = currentDecisions(f, clientId);
  const body = rows.length
    ? rows.map((d) => `- \`${d.key}\`: ${d.value}${d.note ? ` (${d.note})` : ""}. ${d.by}, ${d.at.slice(0, 10)}${d.play ? `, from ${d.play}` : ""}`).join("\n")
    : "- none yet";
  writeAtomic(
    join(clientDir(f, clientId), "decisions.md"),
    `# Decisions\n\nRecorded by people with \`gw client decide\`. These override anything older in CLAUDE.md or a house convention. Generated from decisions.jsonl; don't edit.\n\n${body}\n`,
  );
}

/**
 * `verify.holdouts`: whether this client has holdouts (golden records Verify backtests against). A person records
 * once that it has none, `none: <reason>`; while that stands, Gate A doesn't ask for --waive-gold and Gate B doesn't
 * ask for --accept-unverified for the holdouts alone. `required` revokes it, and the gates ask again.
 */
export const HOLDOUTS_KEY = "verify.holdouts";
const HOLDOUTS_NONE = /^none\s*:\s*(\S[\s\S]*)$/i;

function checkHoldoutsValue(value: string, clientId: string): void {
  // The standing decision stands in for a person's waiver at two gates: an agent inside a play can't record it.
  if (process.env.GW_STAGE || process.env.GW_PLAY) throw new FactoryError(`${HOLDOUTS_KEY} needs a person at the terminal, outside a play stage.`);
  const none = HOLDOUTS_NONE.exec(value.trim());
  if (none) return requireSubstance(none[1]!, `${HOLDOUTS_KEY} "none: <reason>"`);
  if (value.trim().toLowerCase() === "required") return;
  throw new FactoryError(`${HOLDOUTS_KEY} is "none: <why this client has no holdouts>" or "required" (revokes it). Example: gw client decide ${clientId} ${HOLDOUTS_KEY} "none: no closed-won history yet"`);
}

export interface HoldoutsDecision {
  by: string;
  at: string;
  reason: string;
}

/** The client's standing "no holdouts" decision, or null when there is none or it was revoked. */
export function holdoutsDecision(f: Factory, clientId: string): HoldoutsDecision | null {
  const d = currentDecisions(f, clientId).find((x) => x.key === HOLDOUTS_KEY);
  const none = d ? HOLDOUTS_NONE.exec(d.value) : null;
  return d && none ? { by: d.by, at: d.at, reason: none[1]!.trim() } : null;
}

/** What both gates show while the decision stands. */
export function holdoutsDecisionLine(d: HoldoutsDecision): string {
  return `Proceeding without holdouts: client decision by ${d.by} on ${d.at.slice(0, 10)}: ${d.reason}`;
}
