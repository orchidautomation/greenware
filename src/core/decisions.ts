import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { decideField, type FieldEntry } from "./fields.ts";
import { appendJsonl, nowIso, writeAtomic, zodIssues } from "./fsutil.ts";
import { requireSubstance } from "./reasons.ts";
import { refuseSecrets, type Vouched } from "./secrets.ts";
import { ClientFileError, clientOfPlay, confirmSaved, parseClientLine, Precedes, RequiresInput, withClientLock, WriteSwitch } from "./standards.ts";

/**
 * Client decisions (`gw client decide`): keyed, append-only, attributed. A decision a person makes once
 * ("plays hand off to Instantly", "no read-back nodes") is recorded here, not patched into CLAUDE.md.
 * The latest entry per key wins; every stage gets the rendered decisions.md in its context snapshot.
 *
 * A decision is machine-checked only when its key starts with `constraint.` and its value is a JSON object
 * with `requiresInput`, `precedes` or `writeSwitch` (the same shapes a standard uses). Those are validated at
 * Plan and compared live-vs-snapshot at Gate A; every other decision is context, and decisions.md says so.
 *
 * A `fields.<concept>` key is the client's field map (ORCHID-286): it is written to fields.yaml, not logged here.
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

/** What a line of decisions.jsonl must hold to be read as a decision. */
const DecisionLine = z.object({ key: z.string(), value: z.string(), note: z.string().optional(), by: z.string(), at: z.string(), play: z.string().optional() });

const KEY = /^[a-z][a-z0-9_-]*(\.[a-z0-9_-]+)+$/;

/** Keys of the client's field map: `fields.<concept>`. */
const FIELDS_PREFIX = "fields.";

/** Key namespace for decisions the engine can check: `constraint.<slug>`. */
export const CONSTRAINT_PREFIX = "constraint.";

export function isConstraintKey(key: string): boolean {
  return key.startsWith(CONSTRAINT_PREFIX);
}

/**
 * The machine-checkable part of a decision: the same three shapes a standard may carry (ORCHID-295/296),
 * so Plan validates a decision exactly as it validates a standard. Prose decisions stay advisory.
 */
export const DecisionConstraint = z
  .object({
    requiresInput: z.array(RequiresInput).min(1).optional(),
    precedes: z.array(Precedes).min(1).optional(),
    writeSwitch: z.array(WriteSwitch).min(1).optional(),
  })
  .refine((c) => Boolean(c.requiresInput || c.precedes || c.writeSwitch), { message: "name at least one of requiresInput, precedes or writeSwitch" });
export type DecisionConstraint = z.infer<typeof DecisionConstraint>;

export type ParsedConstraint = { ok: true; key: string; constraint: DecisionConstraint } | { ok: false; key: string; problem: string };

const CONSTRAINT_EXAMPLE = `{"requiresInput":[{"function":"t_persona","input":"Persona","matches":"A"}]}`;
const CONSTRAINT_HELP = `its value is a JSON object with requiresInput, precedes or writeSwitch, like ${CONSTRAINT_EXAMPLE}`;

/** Parse a `constraint.` decision's value; a problem names what to write instead, never silently skips it. */
export function parseConstraintValue(key: string, value: string): ParsedConstraint {
  let raw: unknown;
  try {
    raw = JSON.parse(value);
  } catch (e) {
    return { ok: false, key, problem: `its value isn't JSON (${(e as Error).message}); ${CONSTRAINT_HELP}` };
  }
  const parsed = DecisionConstraint.safeParse(raw);
  if (!parsed.success) return { ok: false, key, problem: `${zodIssues(parsed.error)}; ${CONSTRAINT_HELP}` };
  return { ok: true, key, constraint: parsed.data };
}

function logPath(f: Factory, clientId: string): string {
  return join(clientDir(f, clientId), "decisions.jsonl");
}

function parseLog(text: string, clientId: string): Decision[] {
  return text.split("\n").flatMap((l, i) => (l.trim() ? [parseClientLine(l, i, DecisionLine, clientId, "decisions.jsonl")] : []));
}

/** Every decision ever recorded, oldest first. A line that can't be read throws a ClientFileError: it is never skipped. */
export function decisionLog(f: Factory, clientId: string): Decision[] {
  const p = logPath(f, clientId);
  return existsSync(p) ? parseLog(readFileSync(p, "utf8"), clientId) : [];
}

/** The decision in force for each key (the latest one). */
export function currentDecisions(f: Factory, clientId: string): Decision[] {
  const latest = new Map<string, Decision>();
  for (const d of decisionLog(f, clientId)) latest.set(d.key, d);
  return [...latest.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/** The decisions the engine can check: the latest per `constraint.` key. */
export function constraintDecisions(f: Factory, clientId: string): Decision[] {
  return currentDecisions(f, clientId).filter((d) => isConstraintKey(d.key));
}

/** A stable, semantic form for the gate hash and the Gate A compare: key and value only, never who or when. */
export function constraintFingerprint(f: Factory, clientId: string): Array<{ key: string; value: string }> {
  return constraintDecisions(f, clientId).map(({ key, value }) => ({ key, value }));
}

/** The decisions a play's context snapshot holds, latest per key (as `currentDecisions` does); a line that can't be read is reported, never skipped silently. */
export function constraintDecisionsIn(dir: string): { decisions: Decision[]; problem: string | null } {
  const p = join(dir, ".greenware", "context", "client", "decisions.jsonl");
  if (!existsSync(p)) return { decisions: [], problem: null };
  const latest = new Map<string, Decision>();
  try {
    for (const d of parseLog(readFileSync(p, "utf8"), clientOfPlay(dir))) if (isConstraintKey(d.key)) latest.set(d.key, d);
  } catch (e) {
    if (e instanceof ClientFileError) return { decisions: [], problem: `decisions.jsonl line ${e.line} ${e.problem}` };
    throw e;
  }
  // A re-decided constraint replaces the earlier value, exactly as currentDecisions does for the live log.
  return { decisions: [...latest.values()].sort((a, b) => a.key.localeCompare(b.key)), problem: null };
}

export function decide(
  f: Factory,
  clientId: string,
  d: { key: string; value: string; note?: string; by?: string; play?: string; entity?: string; writable?: boolean; vouched?: Vouched },
): Decision & { field?: FieldEntry } {
  refuseSecrets(d.value, "This decision", d.vouched);
  refuseSecrets(d.note, "--note", d.vouched);
  loadClient(f, clientId);
  if (!KEY.test(d.key)) throw new FactoryError(`decision key ${JSON.stringify(d.key)} must be dotted lowercase, like outreach.sequencer or reach.company.cooldown`);
  if (!d.value.trim()) throw new FactoryError("a decision needs a value");
  if (d.key.startsWith(FIELDS_PREFIX)) {
    const { entry } = decideField(f, clientId, { concept: d.key.slice(FIELDS_PREFIX.length), value: d.value, entity: d.entity, writable: d.writable, note: d.note, by: d.by });
    return { key: d.key, value: d.value.trim(), by: entry.by!, at: entry.at!, field: entry };
  }
  if (d.writable || d.entity !== undefined) throw new FactoryError("--writable and --entity apply only to a fields.<concept> key");
  if (d.key === HOLDOUTS_KEY) checkHoldoutsValue(d.value, clientId);
  if (isConstraintKey(d.key)) {
    // A constraint changes what a plan must satisfy, so it is a person's to record, outside a play stage.
    if (process.env.GW_STAGE || process.env.GW_PLAY) throw new FactoryError(`${d.key} needs a person at the terminal, outside a play stage.`);
    const parsed = parseConstraintValue(d.key, d.value.trim());
    if (!parsed.ok) throw new FactoryError(`decision ${d.key} can't be checked: ${parsed.problem}`);
  }
  const rec: Decision = { key: d.key, value: d.value.trim(), by: d.by ?? process.env.USER ?? "human", at: nowIso() };
  if (d.note?.trim()) rec.note = d.note.trim();
  if (d.play) rec.play = d.play;
  return withClientLock(f, clientId, () => {
    decisionLog(f, clientId); // a log nobody can read takes no new line: this throws before anything is written
    appendJsonl(logPath(f, clientId), rec);
    confirmSaved(clientId, "decisions.jsonl", rec.key, rec, decisionLog(f, clientId).at(-1));
    renderDecisions(f, clientId);
    return rec;
  });
}

/** clients/<id>/decisions.md: what agents read. Regenerated on every decision; never edit it by hand. */
export function renderDecisions(f: Factory, clientId: string): void {
  const rows = currentDecisions(f, clientId);
  const body = rows.length
    ? rows
        .map((d) => {
          const checked = isConstraintKey(d.key) ? " — machine-checked at Plan" : "";
          return `- \`${d.key}\`: ${d.value}${d.note ? ` (${d.note})` : ""}. ${d.by}, ${d.at.slice(0, 10)}${d.play ? `, from ${d.play}` : ""}${checked}`;
        })
        .join("\n")
    : "- none yet";
  writeAtomic(
    join(clientDir(f, clientId), "decisions.md"),
    `# Decisions\n\nRecorded by people with \`gw client decide\`. Machine-checked decisions (keys under \`constraint.\`) are validated at Plan, and Gate A refuses if they changed after the plan was written. Every other decision is context for agents and people, not a rule the engine enforces. Generated from decisions.jsonl; don't edit.\n\n${body}\n`,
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
