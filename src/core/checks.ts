import { existsSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../clay/clayx.ts";
import { workflowScope } from "../clay/resources.ts";
import { type Factory, loadClient } from "./factory.ts";
import { nowIso, readJson, writeAtomic, writeJson } from "./fsutil.ts";
import { isGateApproved, loadApproval } from "./gates.ts";
import { type PlayRef, playDir, refString } from "./play.ts";
import { clientDir } from "./factory.ts";
import { signRecord, verifyRecord } from "./integrity.ts";
import { readFileSync } from "node:fs";
import { AuditRecord, BuildRecord, Contract, type PlayState, SnapshotRecord, type StageId, Verification } from "./schemas.ts";

/**
 * Deterministic checks the engine runs itself after an agent stage. Agents claim; the engine verifies.
 */

function clay(f: Factory, play: PlayState, stage: StageId, args: string[]) {
  return clayx(args, { factory: f, client: loadClient(f, play.client), stage, play, mode: f.config.clay });
}

/** The approval request id in a Clay `approval_required` error, if that's what this is. */
function approvalRequestId(stderr: string): string | null {
  try {
    const e = (JSON.parse(stderr.trim()) as { error?: { code?: string; details?: { actionApprovalRequestId?: string } } }).error;
    return e?.code === "approval_required" && e.details?.actionApprovalRequestId ? e.details.actionApprovalRequestId : null;
  } catch {
    const m = /"actionApprovalRequestId"\s*:\s*"(aar_[A-Za-z0-9]+)"/.exec(stderr);
    return stderr.includes("approval_required") && m ? m[1]! : null;
  }
}

function errorMessage(stderr: string): string {
  try {
    return (JSON.parse(stderr.trim().split("\n").at(-1)!) as { error: { message: string } }).error.message;
  } catch {
    return stderr.trim().slice(0, 200);
  }
}

/**
 * After Build: the graph must validate, every `nodes update` must have been read back, and the engine
 * records the exact draft (snapshot id, credit estimate, diagram) that Verify, Audit and Gate B review.
 */
export function postBuildChecks(f: Factory, play: PlayState, attemptStartedAt: string): string[] {
  const dir = playDir(f, play);
  const build = readJson(join(dir, "build.json"), BuildRecord);
  const errors: string[] = [];
  const wf = build.workflowId;
  if (!workflowScope(f, loadClient(f, play.client), play).ids.has(wf)) return [`workflow ${wf} does not belong to this play; use the workflow created by this play`];

  const v = clay(f, play, "build", ["workflows", "graph", "validate", wf]);
  if (v.exitCode !== 0) {
    const issues = ((v.json as { errors?: Array<{ message: string }> } | undefined)?.errors ?? []).map((e) => e.message);
    errors.push(...(issues.length ? issues.map((m) => `graph validate: ${m}`) : [`graph validate failed: ${errorMessage(v.stderr)}`]));
  }

  // Read-back discipline: `nodes update` replaces incomingEdges wholesale, so every update must be followed
  // by a read of that node (or the graph) before the stage ends. Read from the client's ledger, which clayx
  // writes outside the play folder (the play's events.jsonl is agent-writable).
  const ledgerPath = join(clientDir(f, play.client), "ledger.jsonl");
  const buildCalls = (existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8").split("\n").filter(Boolean) : [])
    .map((l) => JSON.parse(l) as { ts: string; play: string | null; stage: string; args: string[]; class: string; exitCode: number; changedRows?: boolean })
    .filter((e) => e.play === refString(play) && e.stage === "build");
  const feedback = play.gateFeedback;
  const calls = buildCalls.filter((e) => e.ts >= attemptStartedAt);
  calls.forEach((e, i) => {
    const args = e.args ?? [];
    // A help call (`nodes update --help`) edits nothing; only a real update with a node id needs a read-back.
    const isHelp = args.includes("--help") || args.includes("-h");
    if (args[0] === "workflows" && args[1] === "nodes" && args[2] === "update" && e.exitCode === 0 && !isHelp && args[4]) {
      const node = args[4];
      const readBack = calls.slice(i + 1).some((later) => {
        const a = later.args ?? [];
        return (a[1] === "nodes" && a[2] === "get" && a[4] === node) || (a[1] === "graph" && a[2] === "get");
      });
      if (!readBack) errors.push(`node ${node} was updated but never read back (nodes update replaces incomingEdges wholesale)`);
    }
  });
  if (errors.length) return errors;

  const snaps = clay(f, play, "build", ["workflows", "snapshots", "list", wf]);
  const latest = (snaps.json as { data?: Array<{ id: string; hash?: string }> } | undefined)?.data?.[0];
  if (snaps.exitCode !== 0 || !latest) return [`could not read the workflow's snapshots: ${errorMessage(snaps.stderr)}`];
  if (feedback?.buildPending) {
    const before = snapshotOf(f, play);
    const changedDraft = !before || before.workflowId !== wf || (before.hash && latest.hash ? before.hash !== latest.hash : before.snapshotId !== latest.id);
    const changed = buildCalls.some((e) => e.ts >= feedback.at && e.exitCode === 0 && !e.args.some((arg) => /^--dry-run(?:=|$)/.test(arg)) &&
      (e.class === "segment" || (e.class === "build" && e.args.includes(wf) && (changedDraft || e.changedRows))));
    if (!changed) return ["No Clay changes since the last rejection or Gate A ruling. Apply the feedback to the draft and read it back."];
  }
  const est = clay(f, play, "build", ["workflows", "estimate-credits", wf, "--snapshot-id", latest.id]);
  const ec = SnapshotRecord.shape.estimatedCredits.safeParse((est.json as { estimatedCredits?: unknown } | undefined)?.estimatedCredits);
  writeJson(
    join(dir, "snapshot.json"),
    signSnapshot(f, {
      play: refString(play),
      workflowId: wf,
      snapshotId: latest.id,
      hash: latest.hash,
      takenAt: nowIso(),
      estimatedCredits: est.exitCode === 0 && ec.success ? ec.data : null,
    }),
  );
  const d = clay(f, play, "build", ["workflows", "diagram", wf]);
  const diagram = (d.json as { diagram?: string } | undefined)?.diagram;
  if (diagram) writeAtomic(join(dir, "workflow.built.mmd"), `${diagram}\n`);
  return [];
}

export interface VerificationOutcome {
  failed: Verification["verdicts"];
  unverified: Verification["verdicts"];
}

/** A finding Verify or Audit stopped on for a person, with the id `gw accept --fix` names it by. */
export interface HumanFinding {
  /** Verify: the assertion id (A3). Audit: F<n>, the finding's place in audit.json (F1 first). */
  id: string;
  text: string;
}

/** The needs-a-human findings in the result of the play's current stage (Verify or Audit). */
export function humanFindings(f: Factory, play: PlayState): HumanFinding[] {
  const dir = playDir(f, play);
  if (play.stage === "verify") {
    return readJson(join(dir, "verification.json"), Verification)
      .verdicts.filter((x) => x.status === "failed" && x.needsHuman)
      .map((x) => ({ id: x.id, text: x.fix ?? x.evidence }));
  }
  if (play.stage !== "audit") return [];
  return readAudit(f, play).findings.flatMap((x, i) => (x.severity === "needs_human" ? [{ id: `F${i + 1}`, text: `[${x.area}] ${x.finding}${x.fix ? ` → ${x.fix}` : ""}` }] : []));
}

/** For views: what a play stopped at Verify or Audit waits on a person for; empty otherwise, or when the stage's result can't be read. */
export function stoppedOn(f: Factory, play: PlayState): HumanFinding[] {
  if (play.status !== "manual" || (play.stage !== "verify" && play.stage !== "audit")) return [];
  try {
    return humanFindings(f, play);
  } catch {
    return [];
  }
}

/** Only the engine writes verdicts into the frozen contract, from the Verify stage's verification.json. */
export function applyVerification(f: Factory, play: PlayState): VerificationOutcome {
  const dir = playDir(f, play);
  const v = readJson(join(dir, "verification.json"), Verification);
  const contract = readJson(join(dir, "contract.json"), Contract);
  for (const a of contract.assertions) {
    const verdict = v.verdicts.find((x) => x.id === a.id)!;
    a.status = verdict.status;
    a.verdictEvidence = verdict.evidence;
  }
  writeJson(join(dir, "contract.json"), contract);
  return { failed: v.verdicts.filter((x) => x.status === "failed"), unverified: v.verdicts.filter((x) => x.status === "unverified") };
}

export function readAudit(f: Factory, play: PlayState): AuditRecord {
  return readJson(join(playDir(f, play), "audit.json"), AuditRecord);
}

function signSnapshot(f: Factory, s: Record<string, unknown>) {
  return signRecord(f.root, SnapshotRecord.parse(s) as unknown as Record<string, unknown>);
}

/** The engine-recorded draft under review; an unsigned or edited snapshot.json is ignored. */
export function snapshotOf(f: Factory, ref: PlayRef): SnapshotRecord | null {
  const p = join(playDir(f, ref), "snapshot.json");
  if (!existsSync(p)) return null;
  const raw = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
  return verifyRecord(f.root, raw) ? SnapshotRecord.parse(raw) : null;
}

/** Cost uncertainty is advisory: a person can approve, but the missing estimate is never treated as zero. */
export function gateCreditWarning(f: Factory, ref: PlayRef, gate: "A" | "B"): string | null {
  if (gate === "A") {
    const path = join(playDir(f, ref), "plan.md");
    const cost = existsSync(path) ? readFileSync(path, "utf8").split(/^## Cost estimate[ \t]*\r?$/m)[1]?.split(/^## /m)[0] : undefined;
    const totals = cost?.trimStart().split("\n", 1)[0]?.match(/^Estimate: (\d+(?:\.\d+)?) credits\/run; (\d+(?:\.\d+)?) credits\/month[ \t]*\r?$/);
    if (totals && totals.slice(1).every((value) => Number.isFinite(Number(value)))) return null;
    return "Warning: no complete plan credit estimate; the proposed credit ceiling is unverified.";
  }
  if (snapshotOf(f, ref)?.estimatedCredits?.data != null) return null;
  return "Warning: no draft credit estimate; spending limits relative to the estimate could not be checked. Check gw doctor and the workflow's pricing.";
}

/**
 * Publish (a system stage, no agent): only with a Gate B approval of the current artifacts, only if the
 * workflow's latest snapshot is still the one Gate B approved, and never launching draft sequences.
 */
export function runPublish(f: Factory, play: PlayState): { ok: true; versionNumber: number | null } | { ok: false; error: string } {
  if (!isGateApproved(f, play, "B")) return { ok: false, error: "Gate B is not approved for the current artifacts" };
  const snap = snapshotOf(f, play);
  if (!snap) return { ok: false, error: "snapshot.json is missing or was not written by the engine" };
  const snaps = clay(f, play, "publish", ["workflows", "snapshots", "list", snap.workflowId]);
  const latest = (snaps.json as { data?: Array<{ id: string }> } | undefined)?.data?.[0]?.id;
  if (latest !== snap.snapshotId) {
    return { ok: false, error: `the draft changed after Gate B (approved ${snap.snapshotId}, latest ${latest ?? "unknown"}); re-verify and re-approve` };
  }
  let r = clay(f, play, "publish", ["workflows", "publish", snap.workflowId, "--no-launch-sequences", "--name", `greenware ${play.id}`]);
  let out = r.json as { workflow?: { publishedSnapshotId?: string; url?: string }; publishedVersion?: { id: string; number: number | null } } | undefined;
  // Workspaces that require approval for publishing answer with an approval request. Gate B is the
  // person's consent to publish this exact draft, so approve it (clayx checks action, workflow and Gate B).
  const pending = approvalRequestId(r.stderr);
  if (r.exitCode !== 0 && pending) {
    r = clay(f, play, "publish", ["approvals", "approve", pending]);
    if (r.exitCode !== 0) return { ok: false, error: `publish needs Clay approval ${pending}, and approving it failed: ${errorMessage(r.stderr)}` };
    const result = (r.json as { result?: { body?: unknown } | null } | undefined)?.result;
    out = ((result as { body?: unknown } | null)?.body ?? result ?? {}) as typeof out;
    if (!out?.workflow?.publishedSnapshotId) {
      const wf = clay(f, play, "publish", ["workflows", "get", snap.workflowId]).json as { publishedSnapshotId?: string | null; url?: string } | undefined;
      if (!wf?.publishedSnapshotId) return { ok: false, error: `approved ${pending}, but ${snap.workflowId} still shows no published version` };
      out = { ...out, workflow: { publishedSnapshotId: wf.publishedSnapshotId, url: wf.url } };
    }
  } else if (r.exitCode !== 0) return { ok: false, error: `publish failed: ${errorMessage(r.stderr)}` };
  out = out ?? {};
  const dir = playDir(f, play);
  const approval = loadApproval(f, play, "B");
  writeJson(join(dir, "published.json"), {
    workflowId: snap.workflowId,
    publishedSnapshotId: out.workflow?.publishedSnapshotId ?? snap.snapshotId,
    version: out.publishedVersion ?? null,
    url: out.workflow?.url ?? null,
    publishedAt: nowIso(),
    approvedBy: approval?.by ?? null,
    sequencesLaunched: false,
  });
  writeAtomic(
    join(dir, "ops.md"),
    `# Operations\n\n- Workflow: ${snap.workflowId}${out.workflow?.url ? ` (${out.workflow.url})` : ""}\n- Published version: ${out.publishedVersion?.number ?? "?"} from snapshot ${snap.snapshotId}\n- Approved at Gate B by: ${approval?.by ?? "?"} at ${approval?.at ?? "?"}\n- Draft sequences were **not** launched (\`--no-launch-sequences\`). Launch them deliberately in Clay.\n- Estimated credits per run: ${snap.estimatedCredits?.data ?? "unknown"} data, ${snap.estimatedCredits?.action ?? "unknown"} action${snap.estimatedCredits?.hasFanOut ? " (fan-out: per-item floor)" : ""}\n\n## Watch it\n\n- \`gw clay workflows runs list ${snap.workflowId}\`\n- \`gw clay workflows analysis runs ${snap.workflowId}\`\n- Roll back: \`gw clay workflows snapshots list ${snap.workflowId}\` then restore in Clay\n`,
  );
  return { ok: true, versionNumber: out.publishedVersion?.number ?? null };
}
