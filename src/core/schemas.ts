import { z } from "zod";
import { closest } from "./fsutil.ts";
import { asList, asNumber, asText, AUDIT_AREAS, auditFinding } from "./lenient.ts";
import { isSavedKind, withoutErrorText } from "./error-kind.ts";
import { fieldKey, SHARED_LEDGER_FIELDS } from "./field-budget.ts";
import { DEFAULT_MAX_UNVERIFIED_SHARE, DEFAULT_MIN_REAL_ROWS, RECORD_ORIGINS } from "./coverage.ts";
import { TRIGGER_NEEDS } from "./trigger-plan.ts";
import { TRIGGER_TYPES } from "../clay/triggers.ts";

/** What a file git takes says of an error: its kind and the run it was in, never its text (private-errors.ts). */
const ErrorNamed = { errorKind: z.string().refine(isSavedKind).optional().catch(undefined), runId: z.string().optional().catch(undefined) };

/** Stages in pipeline order. S1 implements decompose → gate_a; later slices add the rest. */
export const STAGES = [
  "decompose",
  "clarify",
  "research",
  "spec",
  "plan",
  "gate_a",
  "build",
  "verify",
  "audit",
  "gate_b",
  "publish",
  "document",
] as const;
export const StageId = z.enum(STAGES);
export type StageId = z.infer<typeof StageId>;

export const Deliverable = z.enum(["workflow", "segment", "function", "one_off_search", "routine"]);
export type Deliverable = z.infer<typeof Deliverable>;

/**
 * Play status.
 * - ready: the engine may run the current stage
 * - running: a runner is executing the current stage
 * - waiting_human: the stage needs answers (Clarify) before it can finish
 * - gate: waiting on a human approval (Gate A / Gate B)
 * - manual: the engine gave up after retries; a human must intervene
 * - blocked: an external prerequisite is missing (auth, wrong workspace, unimplemented stage)
 * - done: the pipeline finished
 * - retired: `gw retire --confirm` began cleaning up the play's Clay resources; terminal, nothing resumes it
 */
export const PlayStatus = z.enum(["ready", "running", "waiting_human", "gate", "manual", "blocked", "done", "stopped", "retired"]);
export type PlayStatus = z.infer<typeof PlayStatus>;

/**
 * Outcome of one stage attempt (Vercel software-factory outcomes plus needs_clarification). `interrupted`:
 * the run's process died or was stopped before the stage finished; it never counts toward the retry budget.
 */
export const Outcome = z.enum(["success", "flawed", "blocked", "manual", "needs_clarification", "interrupted"]);
export type Outcome = z.infer<typeof Outcome>;

/** Signed execution identity recorded on each stage attempt at start (ORCHID-424). */
export const AttemptStamp = z.object({
  engine: z.string(),
  promptHash: z.string().nullable(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  clayVersion: z.string().nullable(),
  mode: z.enum(["twin", "live"]),
  workspaceId: z.string().nullable(),
});
export type AttemptStamp = z.infer<typeof AttemptStamp>;

/** Where the client's ledger ended when a run began, and what it held until then: the lines after it are the run's (src/core/ledger-mark.ts). */
export const LedgerMark = z.object({ bytes: z.number().int().nonnegative(), sha: z.string() });
export type LedgerMark = z.infer<typeof LedgerMark>;

export const StageAttempt = z.object({
  stage: StageId,
  attempt: z.number().int().positive(),
  startedAt: z.string(),
  /** When the attempt that wrote the files began, on one that only checked them again after Clay was away. */
  wroteFrom: z.string().optional(),
  /** Where the ledger ended when it began. Older plays lack it. */
  ledger: LedgerMark.optional(),
  endedAt: z.string().optional(),
  outcome: Outcome.optional(),
  errors: z.array(z.string()).default([]),
  runner: z.string(),
  sessionId: z.string().optional(),
  /** The `advance` run that started this attempt; it matches the run lease (src/core/lease.ts). Older plays lack it. */
  runId: z.string().optional(),
  /**
   * The gw version the attempt ran under, so the artifacts a stage wrote say which gw's checks they were written for
   * (ORCHID-569). Attempts recorded before it read as unknown; their stage.started event may still name it.
   */
  engine: z.string().optional(),
  /** Signed execution identity: engine, prompt hash, model/effort, Clay version, mode and workspace (ORCHID-424). */
  stamp: AttemptStamp.optional(),
  /** The `gw` process that ran the attempt. Its start time and boot tell it apart from whatever holds the pid now. */
  owner: z.object({ pid: z.number().int(), host: z.string(), bootId: z.string().optional(), start: z.string().optional() }).optional(),
  /** The stage agent's process (its own process group), so a recovery can kill it. */
  childPid: z.number().int().optional(),
  /** The stage agent's start time: a signal is sent only while the pid still has it. Older plays lack it. */
  childStart: z.string().optional(),
  testDataRows: z.array(z.object({ id: z.string(), origin: z.string() })).optional(),
});
export type StageAttempt = z.infer<typeof StageAttempt>;

/** What a play waits for by itself after a failure that passes with time (src/core/wait-out.ts), or the login it waits for a person to renew. */
export const PlayWait = z.object({
  kind: z.enum(["network", "server", "rate_limit", "usage_limit", "lock", "login"]),
  source: z.enum(["clay", "model"]),
  stage: StageId,
  /** The first failure of this run of tries. For a login: when it was first asked for, the same through every try gw makes by itself. */
  since: z.string(),
  /** When the stage is tried again. Null while a try is on. */
  until: z.string().nullable(),
  /** Tries that ended this way, the first included. */
  tries: z.number().int().positive(),
  /** The waiting planned so far. A usage limit's is not in it: that ends at a time the model names. */
  waitedMs: z.number().nonnegative(),
  /** Agent runs that ended this way. */
  runs: z.number().int().nonnegative().default(0),
  /** Failed looks since the last agent run: reads that found the service still away, and nothing started. */
  checks: z.number().int().nonnegative().default(0),
  /** How often the stage starts over by itself after it had paid for test runs. */
  paid: z.number().int().nonnegative().default(0),
  /** The process that sits the wait out. Without a live one, the next `gw run`, the board or cron picks the play up. */
  by: z.object({ pid: z.number().int(), host: z.string(), bootId: z.string().optional(), start: z.string().nullable().optional() }).optional(),
});
export type PlayWait = z.infer<typeof PlayWait>;

/** A stage stopped because it needs an environment, permission, or person-owned prerequisite, or (`plan`) another plan: the approved one can't be built or tested as written. */
export const BlockedReport = z.object({
  blocked: z.literal(true),
  kind: z.enum(["environment", "permission", "person_todo", "plan"]),
  blockedReason: z.string().trim().min(1, "blockedReason must say why the stage stopped"),
  personAction: z.string().trim().min(1).optional(),
  prereq: z.string().regex(/^[a-z][a-z0-9_.-]*$/, "prereq must be a prereqs.json external key, e.g. signal.news").optional(),
});
export type BlockedReport = z.infer<typeof BlockedReport>;

/** Whose word it is that the draft stays as it is after a person's ruling on what Audit found: Build's, with its reason, or the person's. */
const DraftKept = z.object({ by: z.enum(["build", "person"]), reason: z.string().optional() });

/**
 * A person's ruling on a finding Verify or Audit stopped on (`gw accept`). It is keyed by the snapshot it was
 * made on, so Gate B shows it only for the draft it was about.
 */
export const Ruling = z.object({
  /** The assertion id (A3) or audit finding id (F1) it rules on; null when a whole stop (a spent loop budget) was accepted. */
  finding: z.string().nullable(),
  stage: z.enum(["verify", "audit"]),
  text: z.string(),
  /** The finding as the stage worded it when the person ruled: a later pass that raises the same id with the same words is carried under this ruling. */
  findingText: z.string().optional(),
  /** What Audit filed it under and how serious it said it was: a later finding that cites this ruling has to match both (underRuling). */
  area: z.string().optional(),
  severity: z.string().optional(),
  /** The person's own words, and who they are. */
  said: z.string().optional(),
  by: z.string().optional(),
  /** The snapshot the finding was raised on; null on a play recorded before rulings were keyed by snapshot. */
  snapshotId: z.string().nullable(),
  /** The hash of the Gate A approval it was given under: a later plan's A3 is another assertion (settledItems). */
  plan: z.string().optional(),
  /** `--fix` entries: "sent" to Build until a later run passes without raising the finding, then "fixed". */
  state: z.enum(["sent", "fixed"]).optional(),
  /** The snapshot a later passing run confirmed the fix on. */
  fixedAt: z.string().nullable().optional(),
  /** Build changed nothing in the draft for it, and whose word that is, so it is never shown as fixed. */
  kept: DraftKept.optional(),
});
export type Ruling = z.infer<typeof Ruling>;

/** A needs-a-human finding nobody has ruled on yet, kept after a `gw accept --fix` that named other findings. */
export const Unruled = z.object({
  /** The id it had when the stage raised it (A3, F2). */
  finding: z.string(),
  stage: z.enum(["verify", "audit"]),
  /** The finding as the stage worded it: a later run that raises the same words again lists it in its own report. */
  findingText: z.string(),
  area: z.string().optional(),
  severity: z.string().optional(),
  /** The snapshot it was raised on. */
  snapshotId: z.string().nullable(),
});
export type Unruled = z.infer<typeof Unruled>;

/** Plays recorded before rulings were structured stored each as one line of text. */
const rulings = (legacy: Pick<Ruling, "state">) =>
  z.array(z.preprocess((x) => (typeof x === "string" ? { finding: null, stage: /^audit\b/i.test(x) ? "audit" : "verify", text: x, snapshotId: null, ...legacy } : x), Ruling));

/** What a person said when a gate sent the play to Build, as they typed it. */
export const PersonWords = z.object({ gate: z.enum(["A", "B"]), did: z.enum(["reopened", "rejected", "approved"]), at: z.string(), text: z.string() });
export type PersonWords = z.infer<typeof PersonWords>;

/** A draft by its parts, each with a name and a fingerprint (draft-parts.ts). */
export const DraftParts = z.record(z.string(), z.object({ name: z.string(), hash: z.string() }));
export type DraftParts = z.infer<typeof DraftParts>;

/** A Clay workbook as `gw idea --workbook` read it (source-workbook.json): columns and their settings, never rows. */
export const WorkbookSnapshot = z.object({
  schema: z.literal("greenware.workbook/v1"),
  readAt: z.string(),
  mode: z.enum(["live", "twin"]),
  workspaceId: z.string().min(1),
  workbook: z.object({ id: z.string().min(1), name: z.string(), description: z.string().nullable() }),
  tables: z.array(z.object({
    id: z.string().min(1), name: z.string(), description: z.string().nullable(), rowCount: z.number().nullable(),
    /** `settings` and `sources` are Clay's own, whose shape its help doesn't fix, less the secrets gw took out. */
    columns: z.array(z.object({ id: z.string().min(1), name: z.string(), type: z.string().min(1), settings: z.unknown().optional(), sources: z.unknown().optional() })),
  })),
  /** Tables of the workbook that were not read, and why. */
  skipped: z.array(z.object({ id: z.string(), name: z.string(), why: z.string() })),
  /** Columns whose settings held a password, key, webhook address, email address or phone number, and what kind. Never the value. */
  redacted: z.array(z.object({ table: z.string(), column: z.string(), what: z.array(z.string()) })),
});
export type WorkbookSnapshot = z.infer<typeof WorkbookSnapshot>;

/** conversion.json: what the plan does with each column of the workbook it rebuilds. */
export const Conversion = z.object({
  columns: z.array(z.object({
    table: z.string().min(1),
    column: z.string().min(1),
    outcome: z.enum(["node", "trigger", "reused_function", "dropped", "manual"]),
    /** The node, trigger or function id that does the column's job. */
    target: z.string().optional(),
    /** Why nothing in the workflow does. */
    reason: z.string().optional(),
  })),
});
export type Conversion = z.infer<typeof Conversion>;

export const PlayState = z.object({
  schema: z.literal("greenware.play/v1"),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  /** Same rule as ClientConfig.id: it becomes part of paths and Herdr commands. */
  client: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  idea: z.string().min(1),
  /** The workbook this play rebuilds, and the hash of the source-workbook.json the engine wrote for it. */
  workbook: z.object({ id: z.string(), sha256: z.string() }).optional(),
  deliverable: Deliverable.default("workflow"),
  blueprint: z.string().nullable().default(null),
  /** The version of `blueprint` Decompose matched: its source and content hash, from the play's context snapshot (src/core/blueprints.ts). */
  blueprintVersion: z.object({ source: z.enum(["package", "factory"]), hash: z.string() }).optional(),
  stage: StageId,
  status: PlayStatus,
  statusMessage: z.string().optional(),
  /** Set while a running stage's agent needs a human in its pane (e.g. a trust or permission prompt). */
  attention: z.string().optional(),
  attempts: z.array(StageAttempt).default([]),
  /** Monotonic across retries and gate rewinds; `attempt` remains the number within the current visit. */
  attemptSeq: z.number().int().nonnegative().default(0),
  clarifyRounds: z.number().int().nonnegative().default(0),
  buildLoops: z.number().int().nonnegative().default(0),
  /** The latest gate ruling Build and Verify must act on: `rowIds` are the test rows a person named with `--rows`; `gate` is the gate whose decision it came from. */
  gateFeedback: z.object({ at: z.string(), rowIds: z.array(z.string()), buildPending: z.boolean(), gate: z.enum(["A", "B"]).optional(), /** Set by a Verify or Audit loop back to Build: that Build must change the draft, but a retest isn't what it waits for. */ loop: z.boolean().optional(), /** That loop has only findings of Audit's a person ruled on, and none that Build has to fix: the draft may stay as it is. */ ruled: z.boolean().optional(), /** That loop is the one for a first step no real row got past (`firstStepSent`): Build may answer that the step is right. */ firstStep: z.boolean().optional(),
    /** Set by `gw test-more`: runs of this draft since `since` still count, and these checks are proven. Each has a hash of its verdict; the words stay in verification.json, because they may name people. */
    goesOn: z.object({
      since: z.string().optional(),
      runs: z.array(z.object({ runId: z.string(), rowId: z.string() })),
      proven: z.array(z.object({ id: z.string(), rowIds: z.array(z.string()), hash: z.string() })),
    }).optional() }).optional(),
  /**
   * The first step that failed on every real row and went back to Build for it, once for each plan (a hash of plan.md): the
   * step, its error, and Build's answer when it changed nothing. Gate B says so while plan, step and error are the same (ORCHID-782).
   */
  firstStepSent: z.preprocess(withoutErrorText, z.object({ plan: z.string(), step: z.string(), ...ErrorNamed, answer: z.string().optional() }).optional()).catch(undefined),
  /** For each stage, the stop a person last started the play again from, and how often in a row it was that one (same-stop.ts). */
  startedAgain: z.array(z.object({ stage: StageId, key: z.string(), times: z.number().int().positive(), /** The stage's output had passed its checks, and the play stopped after that. */ passed: z.boolean().optional(), /** A reopening was tried at this stop, whatever came later. */ reopened: z.boolean().optional() })).optional().catch(undefined),
  /** Checks that failed in an accepted report and that none has proven on real records since (failed-checks.ts), each with a hash of what the contract asks. Missing: no report was accepted since gw keeps this. `at`: when it was recorded; only runs since then can clear it. `draft`: only a read of this draft showed the failure. `unread`: the earlier report can't be read, so nobody knows. */
  failedChecks: z.array(z.object({ id: z.string(), asks: z.string(), at: z.string().optional(), draft: z.string().optional(), unread: z.literal(true).optional() })).optional().catch(undefined),
  /** Credits a person let this play's tests use beyond `maxCreditsPerPlay` (`gw test-more --credits`). */
  testCredits: z.array(z.object({ credits: z.number().int().positive(), by: z.string(), at: z.string() })).optional(),
  /**
   * The sample Verify tests of the source (test-sample.ts): `rows` it aims at, and how many records the source holds.
   * `uncounted`: why that number isn't known. `stopped`: a limit ended the tests with checks unproven; `assumed` is the part
   * of `used` Clay hasn't shown, and `add` what going on needs beyond the credits left.
   */
  testSample: z.object({
    snapshotId: z.string(),
    rows: z.number().int().nonnegative(),
    /** Steps no test of this draft reaches: writes behind a live-run check. */
    off: z.array(z.string()).optional(),
    source: z.object({ count: z.number().int().nonnegative(), what: z.enum(["people", "companies", "records"]) }).optional(),
    uncounted: z.enum(["no_audience", "no_answer"]).optional(),
    stopped: z.object({ why: z.enum(["credits", "rows"]), used: z.number(), assumed: z.number().optional(), share: z.number(), add: z.number().int().positive().optional() }).optional(),
  }).optional().catch(undefined),
  /** Why no test could take a real record through this draft, when none did (untested.ts): Gate B says it. `fixes`: what of it Build can put right. */
  untested: z.object({ snapshotId: z.string(), steps: z.array(z.string()), fixes: z.array(z.enum(["field", "gate"])), /** Clay didn't show the draft, so nobody knows. */ unread: z.boolean().optional() }).optional().catch(undefined),
  /** The plan (a hash of plan.md) whose Build was sent those causes, which happens once. */
  untestedSent: z.string().optional().catch(undefined),
  /** Every change a person asked for in words since a draft was last published (kept-draft.ts). `start`: which of `buildStarts` is the draft Build first started from after that. */
  asked: z.array(PersonWords.extend({ start: z.number().int().optional() })).optional(),
  /** The play's workflows as they were when Build started, by id; null for one that couldn't be read. */
  buildStarts: z.array(z.record(z.string(), DraftParts.nullable())).optional(),
  /** Keys of requirements.json that were blocked when Research finished: leaving blocked takes a person's ruling that names the key. */
  blockedAtResearch: z.array(z.string()).optional(),
  /**
   * needs-ruling.md between Plan's attempts: hashes of the paragraphs Greenware wrote there last, and all
   * the planner wrote there itself (`aside`), which Gate A shows word for word and asks about. Dropped once a person has answered it and the plan goes back.
   */
  planAsks: z.object({
    wrote: z.array(z.string()),
    aside: z.string().min(1).optional(),
  }).optional(),
  verifiedReportHash: z.string().optional(),
  /** Each file Gate B rests on Audit for (audit.json, audit.md, build.json), hashed as it was when Audit's result passed its checks (audited.ts). */
  auditedHashes: z.record(z.string(), z.string()).optional(),
  /** The draft the last Build recorded in snapshot.json, so a snapshot of another workflow or version is told apart (src/core/snapshot.ts). */
  builtDraft: z.object({ workflowId: z.string(), snapshotId: z.string(), takenAt: z.string() }).optional(),
  /** The version Publish put live, and the draft it was made of: what Build recorded of that draft says nothing about any other version (ORCHID-762). */
  wentLive: z.object({ workflowId: z.string(), snapshotId: z.string(), builtSnapshotId: z.string() }).optional(),
  /**
   * Legacy (before ORCHID-298): an older Greenware applied golive.md in a go-live pass before Gate B. No play enters
   * it now: Publish applies golive.md after Gate B (src/core/golive.ts), and a play found "applying" is sent back to
   * Build to restore the tested values.
   */
  goLive: z.enum(["applying", "done"]).optional(),
  testedDraft: z.object({
    workflowId: z.string(), snapshotId: z.string(), takenAt: z.string(), verifiedAt: z.string(),
    /** The tested draft's node fingerprints and trigger settings: the go-live pass is diffed against them. */
    draftNodes: z.record(z.string(), z.object({ name: z.string(), hash: z.string() })).optional(),
    triggerSettings: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
    workflowSettings: z.record(z.string(), z.unknown()).optional(),
  }).optional(),
  /** Saved opt-out lists a person decided at Gate A don't apply to this play (`--without-list`), by name. No stage's agent sets it. */
  withoutLists: z.record(z.string(), z.object({ by: z.string(), at: z.string(), /** The list they decided about, by its fingerprint: another one under the name is asked about again. */ list: z.string().optional() })).optional(),
  /** Findings a person accepted with `gw accept` (shown at Gate B for the snapshot they were made on). */
  accepted: rulings({}).optional(),
  /** Needs-a-human findings a person sent back to Build to fix with `gw accept --fix`: "sent to Build" until a later passing run confirms them. */
  fixed: rulings({ state: "sent" }).optional(),
  /**
   * Needs-a-human findings a `gw accept --fix` left unruled (it named others). Each stays here until a person rules on
   * it: the stage it came from stops on it again even when a later run doesn't raise it, and Gate B refuses approval.
   */
  unruled: z.array(Unruled).optional(),
  /**
   * Build could only finish on a new plan, so the play went back to Plan by itself (ORCHID-739). That happens once: while
   * this is on record, the next plan Build can't finish on stops for a person. `kept` is what the person had already
   * said at Gate A and is not asked for again, until they decide on the play once more; `unseen` until they have decided the gate the new plan came back to.
   */
  replanned: z.object({
    at: z.string(),
    why: z.string(),
    /** What Build's checks said, for the planner. */
    errors: z.array(z.string()),
    unseen: z.boolean(),
    kept: z.object({ waiveGold: z.string().optional(), gaps: z.array(z.string()), todos: z.array(z.object({ key: z.string(), what: z.string() })), tables: z.array(z.string()) }),
    /** The plan's Graph rows when Build sent it back, to show only what changed on the replan (GitHub #464). */
    rows: z.array(z.object({ name: z.string(), type: z.string().nullable(), goes: z.array(z.object({ to: z.string(), on: z.string().nullable() })), gets: z.string() })).optional(),
  }).optional(),
  /** The workflow a reopening found deleted in Clay: until Build has recorded another one, it makes a new one (ORCHID-794). */
  builtGone: z.string().optional(),
  /**
   * The last draft Clay refused to publish (ORCHID-770), kept until a version is published: Gate B says why it asks
   * again and what changed, a version that lands late is looked for, and the same refusal twice stops for a person.
   */
  publishRefused: z.object({
    at: z.string(),
    workflowId: z.string(),
    snapshotId: z.string(),
    /** The draft's steps Clay named and what is wrong with each, in Greenware's words: Clay's own are in the play's private file (private-errors.ts). */
    reasons: z.array(z.string()),
    /** A keyed hash of Clay's first reason, to know it again. */
    same: z.string().optional(),
    /** Clay gave the same reason for the draft before this one. */
    repeated: z.boolean().optional(),
    /** The refused draft as Build recorded it. */
    draftNodes: z.record(z.string(), z.object({ name: z.string(), hash: z.string() })).optional(),
    triggers: z.record(z.string(), z.string()).optional(),
  }).optional(),
  /**
   * Clay refused this draft and the play couldn't leave Publish yet (ORCHID-770): another publish of it could still go
   * live, or a read or the restore of golive.md's tested values failed. Publish goes on from here, and doesn't publish
   * again to hear it twice; after a refusal about access it does, and this only keeps Clay's reasons for a reopening.
   */
  refusalWaits: z.object({
    snapshotId: z.string(),
    /** The Gate B approval it was published under. */
    approvedAt: z.string(),
    failure: z.string(),
    about: z.enum(["draft", "unnamed", "argument", "access"]),
    reasons: z.array(z.string()),
    same: z.string().optional(),
  }).optional(),
  /**
   * What Clay showed when Publish last read it: the live version no play recorded, and each approval request. `sent`: how
   * many publishes the ledger held then; with more now, it says nothing of the last. `gone`: the
   * workflow was deleted, so nothing sent for it can go live. `approvedLive`: the live version is the approved one, and only
   * a failed read kept it off the record. earlier-publish.ts reads it.
   */
  publishSeen: z.object({ live: z.string().nullable(), requests: z.record(z.string(), z.enum(["undecided", "unread", "approved", "denied", "refused"])), sent: z.number().int().nonnegative().optional(), gone: z.literal(true).optional(), approvedLive: z.literal(true).optional() }).optional(),
  /** When a person last said go for Publish, until a run of it begins. */
  publishGo: z.string().optional(),
  /** What Publish found of steps that stay off in the version that is live. `wrong`: the run mode keeps one off, which nobody can mean. `unsure`: what it couldn't tell, because Clay gave no answer. */
  liveNotes: z.object({ wrong: z.literal(true).optional(), lines: z.array(z.string()), unsure: z.array(z.string()).optional() }).optional(),
  /** Publish came back to Gate B with this reason: said when the gate asks again, so a gw killed on the way there says it too. */
  askAgain: z.string().optional(),
  /** Set after a failure that passes with time, until the stage ends another way. */
  wait: PlayWait.optional(),
  /** When Publish, which has no attempts, last began: where the ledger ended then. */
  began: z.object({ stage: StageId, ledger: LedgerMark }).optional(),
  /** How often gw died while running this stage, with no other outcome since, and how often test runs had been paid for by then. The first is carried on by itself. */
  died: z.object({ stage: StageId, times: z.number().int().positive(), paid: z.number().int().nonnegative().default(0) }).optional(),
  /** Calls to Clay a person recorded as "happened", by call id: `seen` once gw found what they made, `cleared` once the person removed what gw can't tell apart. `at` is the answer's time: a later answer is looked up again (src/clay/said.ts). */
  said: z.record(z.string(), z.object({ how: z.enum(["seen", "cleared"]), at: z.string(), ids: z.array(z.string()).default([]) })).optional(),
  autoApprove: z.object({ gate: z.enum(["A", "B"]), by: z.string(), at: z.string(), comment: z.string(), expected: z.record(z.string(), z.string().nullable()).optional(), /** The client's decisions when it was given: it covers no later one. */ decided: z.record(z.string(), z.string()).optional() }).optional(),
  /** The client's decisions, by key, as they were when Spec and Plan last started to write their files (decided.ts). Older plays lack them. */
  decidedThen: z.object({ spec: z.record(z.string(), z.string()).optional(), plan: z.record(z.string(), z.string()).optional() }).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  spend: z
    .object({
      estimatedCredits: z.number().nullable().default(null),
      estimatedActionCredits: z.number().nullable().default(null),
      /** Metered data and action credits from finished runs (each run counted once). */
      actualCredits: z.number().default(0),
      countedRuns: z.array(z.string()).default([]),
      buildTestCredits: z.number().nonnegative().default(0),
      buildTestPending: z.object({ workflowId: z.string(), runId: z.string() }).optional(),
    })
    .prefault({}),
  herdr: z
    .object({
      workspaceId: z.string().optional(),
      tabId: z.string().optional(),
      viewerPaneId: z.string().optional(),
      /** When gw last typed the viewer's command there (ms). */
      viewerTypedAt: z.number().optional(),
      stagePaneId: z.string().optional(),
      stageAgent: z.string().optional(),
    })
    .default({}),
  /** Engine signature (src/core/integrity.ts). */
  mac: z.string().optional(),
});
export type PlayState = z.infer<typeof PlayState>;

export const PlayEvent = z.object({
  ts: z.string(),
  play: z.string(),
  stage: StageId.optional(),
  type: z.enum([
    "play.created",
    "stage.started",
    "stage.ended",
    "stage.retry",
    "status.changed",
    "agent.text",
    "agent.tool",
    "agent.result",
    "clay.call",
    "question.answered",
    "gate.decided",
    "gate.reopened",
    "note",
  ]),
  data: z.record(z.string(), z.unknown()).default({}),
});
export type PlayEvent = z.infer<typeof PlayEvent>;

/** Decompose output, machine-readable half (breakdown.json). */
export const Breakdown = z.object({
  requestType: Deliverable,
  blueprint: z.string().nullable(),
  blueprintConfidence: z.enum(["high", "medium", "low"]),
  job: z.string().trim().min(1),
  trigger: z.string().trim().min(1),
  destinations: z.array(z.string().trim().min(1)).min(1),
  /** What the plan still needs to know. Cited by position as U1, U2, …: Clarify (or a native spec's Assumptions) settles each. */
  unknowns: z.preprocess(asList, z.array(z.string().trim().min(1))),
});
export type Breakdown = z.infer<typeof Breakdown>;

export const Question = z.object({
  id: z.string().regex(/^Q\d+$/),
  question: z.string().min(1),
  why: z.string().min(1),
  /** Recommended default: the answer used if the human accepts defaults. */
  default: z.string().min(1),
  /** auto: answered from client context/Clay; human: must be asked. */
  source: z.enum(["auto", "human"]),
  priority: z.enum(["P0", "P1", "P2"]),
  status: z.enum(["open", "answered", "assumed"]),
  /** The Decompose unknowns this question settles, as U1, U2, … (by position in breakdown.json). */
  unknowns: z.array(z.string().regex(/^U\d+$/)).optional(),
  /** The keys of the client's standing answers (answers.md) that this question is about: `--defaults` leaves it to the person. */
  standingAnswers: z.array(z.string().min(1)).optional(),
  answer: z.string().optional(),
  answeredBy: z.enum(["agent", "human", "default"]).optional(),
  /** The person said this answer holds for every later play of the client: Gate B records it as precedent. */
  standing: z.boolean().optional(),
  /** Answers this one replaced, oldest first. */
  history: z.array(z.object({ status: z.enum(["answered", "assumed"]), answer: z.string(), answeredBy: z.enum(["agent", "human", "default"]), standing: z.boolean().optional(), replacedAt: z.string() })).optional(),
});
export type Question = z.infer<typeof Question>;

export const QuestionsFile = z.object({
  round: z.preprocess(asNumber, z.number().int().positive()),
  questions: z.array(Question),
});
export type QuestionsFile = z.infer<typeof QuestionsFile>;

/** What gw saved of everything the play's person agreed to (kept.ts, `.greenware/agreed.json`). */
export const KeptAgreed = z.object({
  /** breakdown.json, as Decompose left it. */
  reading: z.string().optional(),
  /** Every settled question, whole. */
  questions: z.array(Question),
  /** The `agreed` list of requirements.json and contract.json, as the stage that wrote it left it. */
  stated: z.object({ research: z.unknown().optional(), spec: z.unknown().optional() }),
  mac: z.string(),
});

/** The whole statement of a cost cap. The engine compares these with metered spend itself, so they need no tool. */
const COST_CAP_STATEMENT = /^cost:\s*\d+(?:\.\d+)?\/(?:run|month)$/;

export const Assertion = z.object({
  pathNode: z.string().trim().min(1).optional(),
  id: z.string().regex(/^A\d+$/),
  statement: z.string().trim().min(1),
  kind: z.enum(["deterministic", "holdout", "judgment"]),
  evidence: z.string().trim().min(1),
  /** Required on every assertion except a `cost:<credits>/run` or `cost:<credits>/month` cap (see Assertion below). */
  tool: z.string().trim().min(1).optional(),
  threshold: z.string().optional(),
  status: z.enum(["pending", "claimed", "passed", "step_tested", "failed", "unverified"]).default("pending"),
  /** Set only by the engine from the Verify stage's verdicts. */
  verdictEvidence: z.string().optional(),
  /**
   * The Clarify questions (Q1, Q2, …) whose answers the person gave this assertion tests (ORCHID-241). Every
   * answer the person typed is cited here by some assertion, or listed under spec.md "## Answers not tested".
   */
  answers: z.array(z.string().regex(/^Q\d+$/)).optional(),
}).superRefine((a, ctx) => {
  if (a.tool === undefined && !COST_CAP_STATEMENT.test(a.statement.trim())) {
    ctx.addIssue({ code: "custom", path: ["tool"], message: "Invalid input: expected string, received undefined" });
  }
});
export type Assertion = z.infer<typeof Assertion>;

export const Contract = z.object({
  schema: z.literal("greenware.contract/v1"),
  play: z.string(),
  assertions: z.array(Assertion).min(3),
  /** Where Spec has each thing the person agreed to, or why not. Read by agreed.ts, which says what is wrong with it. */
  agreed: z.unknown().optional(),
  /** What a function's or routine's spec leaves to the person at Gate A. Read by gate-decisions.ts, which says what is wrong with one. */
  decisions: z.unknown().optional(),
});
export type Contract = z.infer<typeof Contract>;

/**
 * A structural difference between the graph Gate A approved and the draft Build made, with why it is there.
 * Build writes one for each difference it means to keep; `postBuildChecks` fails the stage on an unrecorded one. The
 * engine computes the differences, so an entry only has to say which one it means and why (ORCHID-733): an edge by `from`
 * and `to` or as `"node": "A -> B"`, a retyped node without its new `type`. An entry with no reason parses and
 * acknowledges nothing, so the error can name the difference and the JSON to write (plan-graph.ts).
 */
export const PlanDelta = z.object({
  kind: z.enum(["node-added", "node-dropped", "node-retyped", "edge-added", "edge-removed"]),
  node: z.string().trim().optional(),
  from: z.string().trim().optional(),
  to: z.string().trim().optional(),
  type: z.string().trim().optional(),
  reason: z.string().trim().optional(),
});
export type PlanDelta = z.infer<typeof PlanDelta>;

/** Build stage output (build.json): what was built, so later stages and humans can find it. */
export const BuildRecord = z.object({
  workflowId: z.string().min(1),
  functionGroupId: z.string().min(1).optional(),
  workflowName: z.string().min(1),
  triggerIds: z.array(z.string()).min(1),
  /** Each plan trigger's `name` (prereqs.json) and the draft trigger id Build created for it, so a named go-live edit resolves by id. */
  triggers: z.array(z.object({ name: z.string().trim().min(1), id: z.string().trim().min(1) })).optional(),
  nodes: z.array(z.object({ id: z.string(), name: z.string(), nodeType: z.string() })).min(1),
  /** Contract assertion ids the builder believes the graph satisfies (claims, not verdicts). */
  claims: z.array(z.string()).default([]),
  /** Structural changes from the graph Gate A approved, each with why. An unrecorded difference fails Build. */
  planDeltas: z.preprocess(asList, z.array(PlanDelta)).default([]),
  notes: z.string().optional(),
  /** Set only when the ruling leaves nothing to change in the draft (it calls for new test runs, or the draft already does what Gate A approved again): the reason. The play goes on to Verify instead of failing Build's no-change check. */
  retestOnly: z.string().trim().min(1).optional(),
  /** A Build that stopped on a person's to-do writes BuildBlocked instead: whatever else such a file holds, it never counts as built. */
  blocked: z.literal(false, { error: () => "a build.json with \"blocked\": true is a stop on a person's to-do, never a built workflow" }).optional(),
});
export type BuildRecord = z.infer<typeof BuildRecord>;

/**
 * build.json when Build stopped because a person's to-do it needs isn't done (a signal to create, an id only a person
 * has). The engine stops the play as blocked, names the to-do and what the person does, and never retries the agent.
 */
export const BuildBlocked = z.object({
  blocked: z.literal(true),
  /** Why Build can't go on, in a sentence a person reads in `gw show`. */
  blockedReason: z.string().trim().min(1, "blockedReason must say why Build stopped"),
  /** The prereqs.json `external` key of the to-do Build is waiting on. */
  prereq: z.string().regex(/^[a-z][a-z0-9_.-]*$/, "prereq must be a prereqs.json external key, e.g. signal.news").optional(),
  /** What the person does: a command or a short instruction. Defaults to the to-do's own text. */
  personAction: z.string().trim().min(1).optional(),
});
export type BuildBlocked = z.infer<typeof BuildBlocked>;

/** What became of one change a person asked for (kept-draft.ts). */
const KeptDraft = PersonWords.extend({
  /** What Build changed in the draft since, by name. */
  changed: z.array(z.string()),
  /** Of a draft that is as it was, whose word that is: Build's, the person's who kept it, or nobody's (it went to Verify only). */
  by: z.enum(["build", "person", "verify"]),
  /** Build's own reason for changing nothing. */
  reason: z.string().optional(),
  /** Build did send Clay changes, and nothing in the draft is different. */
  wrote: z.literal(true).optional(),
  /** Build made this draft after that: the first one, or `anew`, in another workflow than the one before (`changed` is then the steps by name). */
  made: z.enum(["first", "anew"]).optional(),
  /** The draft couldn't be read when Build started, so nobody can say what changed. */
  unread: z.literal(true).optional(),
  /** What is different without any command of Build's. */
  elsewhere: z.array(z.string()).optional(),
});
export type KeptDraft = z.infer<typeof KeptDraft>;
export const DraftSend = z.object({
  id: z.string(),
  step: z.string(),
  /** The plan's "Who gets it", or null when it doesn't say. */
  says: z.string().nullable(),
  uses: z.array(z.string()),
  /** One of the values is the record's own owner. */
  owner: z.literal(true).optional(),
  /** It makes a Salesforce record without one. */
  noOwner: z.literal(true).optional(),
  /** Where the plan names the field: the step's other fields that hold an address or the record's owner, or whose name says who gets it. */
  also: z.array(z.string()).optional(),
  /** Where the plan names the field: every other field whose value changes by row. */
  varies: z.array(z.string()).optional(),
  /** A Clay rep task, which goes to a Clay user. */
  task: z.literal(true).optional(),
  /**
   * Whom a rep task goes to, by what the draft does (send-to.ts). `owner`: the record's owner, as `step` reads it, by ID or
   * by address. `list`: whom the rep list's step names. `fixed`: `value`, whatever the record. Absent for a draft an earlier gw built.
   */
  assignee: z.discriminatedUnion("by", [
    z.object({ by: z.literal("owner"), step: z.string(), what: z.enum(["id", "address"]) }),
    z.object({ by: z.literal("list"), what: z.enum(["id", "address"]) }),
    z.object({ by: z.literal("fixed"), value: z.string() }),
    z.object({ by: z.literal("unknown") }),
  ]).optional(),
  /** What Greenware can't tell: who the step writes to at all, which field says it, or whether it is the Clay user the plan names. */
  blind: z.enum(["who", "field", "user"]).optional(),
  /** The plan says who gets it, and as built it sends nothing outside Clay. */
  idle: z.literal(true).optional(),
});
export type DraftSend = z.infer<typeof DraftSend>;

/** Which opt-out fields on people and which email lists a draft reads. `problem`: Clay has no such field, it isn't yes-or-no, or Clay's fields couldn't be read. */
const OptOutUse = z.object({
  fields: z.array(z.object({ id: z.string(), name: z.string().optional(), problem: z.enum(["missing", "type", "unread"]).optional() })),
  lists: z.array(z.string()),
});
export type OptOutUse = z.infer<typeof OptOutUse>;

/** Engine-written after Build: the exact draft that Verify, Audit and Gate B review. */
export const SnapshotRecord = z.object({
  play: z.string().optional(),
  workflowId: z.string(),
  snapshotId: z.string(),
  functionTarget: z.object({
    play: z.string(),
    mode: z.enum(["live", "twin"]),
    workspaceId: z.string().min(1),
    groupId: z.string().min(1),
    nodeIds: z.array(z.string().min(1)).min(2),
    tested: z.object({ runIds: z.array(z.string()).min(1), artifactsHash: z.string() }).optional(),
  }).optional(),
  hash: z.string().optional(),
  /**
   * Each trigger's settings (`triggers get`) as Build left them. Live Clay takes no snapshot for a settings-only trigger
   * edit, so the snapshot id can't show one: Gate B and Publish compare these to the live triggers instead.
   */
  triggerSettings: z.record(z.string(), z.record(z.string(), z.unknown())).optional(),
  /**
   * Keyed hashes of each trigger's settings as Clay has them, by setting and by the path of every value `triggerSettings`
   * hides (core/trigger-record.ts). Drift is decided on these. A snapshot without them holds the raw settings.
   */
  triggerHashes: z.record(z.string(), z.record(z.string(), z.string())).optional(),
  /**
   * Each trigger id → the plan trigger `name` (prereqs.json) Build tied it to, signed here so a named golive.md edit
   * resolves through this record, never an unsigned build.json (ORCHID-431).
   */
  planTriggers: z.record(z.string(), z.string()).optional(),
  /** The workflow's budget and failure handling as Build left them (the settings only Build may change after Gate A). */
  workflowSettings: z.record(z.string(), z.unknown()).optional(),
  /** A keyed hash of each planned factory suppression list's generated code when Build recorded this snapshot (ORCHID-248); a plain SHA-256 before ORCHID-765. */
  suppressionHashes: z.record(z.string(), z.string()).optional(),
  /** Which version of the client's rep list the draft holds (ORCHID-772); absent when the play hands nothing to a rep. */
  repsHash: z.string().optional(),
  /** The opt-out fields and lists the draft reads as tested, and as it goes live with golive.md's edits (ORCHID-792). */
  optOuts: z.object({ tested: OptOutUse, live: OptOutUse }).optional(),
  /** Audiences the plan leaves people out by that no step or trigger going live is set to. */
  unusedSuppressions: z.array(z.string()).optional(),
  /** The draft hands work to a rep without asking a CRM whether they still work there: it uses none. */
  repsUnchecked: z.literal(true).optional(),
  /** The field a record's owner should come from, where no step of the draft names it, so nobody can tell from the draft that it does. */
  ownerFieldUnseen: z.array(z.string()).optional(),
  /** Each step that may act outside Clay, who the plan says gets it, and what it really uses (send-to.ts). Absent for a draft an earlier gw built. */
  sends: z.array(DraftSend).optional(),
  /** Set when `suppressionHashes` are the lists the draft's steps hold, all of them. An earlier gw recorded a workflow's planned ones only. */
  suppressionFrom: z.literal("steps").optional(),
  /** Why Build couldn't tell which opt-out lists some steps hold (Clay didn't show their code): a person answers for it at Gate B. */
  uncheckedLists: z.array(z.string()).optional(),
  /** All of `uncheckedLists` is hidden steps nobody named for a list: while no list is saved, there is nothing to ask about them. */
  uncheckedUnnamed: z.literal(true).optional(),
  /**
   * Lists whose answer a later step reads, while Greenware can't see that anything stops whoever is on them (list-use.ts):
   * or anything that somebody it cleared is contacted at the address it looked up (recipients.ts). Gate B says "checks",
   * never "applies", with why, and the step to look at. `caller`: spec.md leaves it to whoever calls the function. The rest
   * is as in `appliedLists`.
   */
  onlyCheckedLists: z.record(z.string(), z.object({ why: z.string(), node: z.string(), caller: z.literal(true).optional(), checked: z.array(z.string()).optional(), reaches: z.array(z.string()).optional(), aside: z.array(z.string()).optional() })).optional(),
  /**
   * Lists nobody gets past whom they don't clear, on every path and with the go-live edits applied (list-use.ts): Gate B
   * says "applies". `from`: the list step. `by`: what it looks people up by (email, domain), and
   * `checked`: the fields that come from (`$.email of the trigger`). `reaches`: steps outside Clay
   * that people it stops still get to, which only tell the client's own team. `aside`: the ids of the steps only they get to.
   */
  appliedLists: z.record(z.string(), z.object({ from: z.string(), by: z.array(z.string()).optional(), checked: z.array(z.string()).optional(), reaches: z.array(z.string()).optional(), aside: z.array(z.string()).optional() })).optional(),
  /** The ids of the steps that hold each list. */
  listSteps: z.record(z.string(), z.array(z.string())).optional(),
  /**
   * What Verify's runs say of each list (list-tests.ts): test rows it cleared, found, or couldn't check and why, and the
   * ones whose answer Clay didn't show. `untested`: the ids of steps only people it stops get to, which no run got to.
   */
  listTests: z.object({
    lists: z.record(z.string(), z.object({ cleared: z.number(), listed: z.number(), unread: z.number(), unchecked: z.record(z.string(), z.number()) })),
    untested: z.array(z.string()).optional(),
  }).optional(),
  /**
   * A keyed fingerprint (plain before ORCHID-765) of every node and edge in the draft, so the go-live pass can be diffed against the tested draft.
   * `nodeType` and `tools` are what the node is, as Build left it: Gate B labels each go-live edit one-way or
   * two-way from them (golive.ts editDoor). A snapshot recorded without them labels every node edit one-way.
   */
  draftNodes: z.record(z.string(), z.object({
    name: z.string(),
    hash: z.string(),
    nodeType: z.string().optional(),
    /** Each tool the node calls, as `<toolType>:<packageId>/<actionKey>` (missing parts empty); a message or rep task as `message` or `rep_task`. */
    tools: z.array(z.string()).optional(),
    /** The ids of the nodes wired into it, so Gate B can tell which steps run after an edited one. Without it, every step counts. */
    from: z.array(z.string()).optional(),
  })).optional(),
  /** The draft by its parts, to say by name what is different later. */
  draftParts: DraftParts.optional(),
  /** What became of each change a person asked for since a draft was last published, the oldest first (kept-draft.ts). */
  keptDraft: z.array(KeptDraft).optional(),
  /** Build changed nothing in the draft after a person's ruling on what Audit found: the snapshot they ruled on, and whose word it is. */
  ruledUnchanged: DraftKept.extend({ snapshotId: z.string() }).optional(),
  /**
   * The structural differences between the graph Gate A approved and the draft, as Build recorded them. Empty
   * differences mean the draft is the approved graph. Gate B shows these beside the graph.
   */
  planGraph: z.object({
    source: z.literal("table"),
    differences: z.array(z.string()).default([]),
  }).optional(),
  /**
   * The functions the draft calls that hold a waterfall, at any depth, and those of which Clay didn't show enough to tell:
   * `estimatedCredits` is then the least a record costs. Not there when Build was run by an older gw.
   */
  waterfallsInFunctions: z.object({ holds: z.array(z.string()), unsure: z.array(z.string()) }).optional(),
  takenAt: z.string(),
  estimatedCredits: z.object({ data: z.number().nullable(), action: z.number().nullable(), hasFanOut: z.boolean() }).nullable(),
  mac: z.string().optional(),
});
export type SnapshotRecord = z.infer<typeof SnapshotRecord>;

/**
 * A person's yes about opt-out lists Greenware can't check (ORCHID-762), so it is asked once and not at every start. It
 * is about one live version of one workflow and the saved lists as they were: another version, or a list saved again,
 * asks again. Signed, and kept in the factory's private folder, where no stage may read or write.
 */
export const ListCheck = z.object({
  client: z.string(),
  workflowId: z.string(),
  /** The versions that ran, joined when a trigger was pinned to an older one. */
  version: z.string().min(1),
  /** The saved lists it is about, with their hashes: all of them while nobody could tell which one a step holds, and otherwise the ones whose step is gone. */
  lists: z.record(z.string(), z.string()),
  /** What the person was told. */
  why: z.string(),
  by: z.string(),
  at: z.string(),
});
export type ListCheck = z.infer<typeof ListCheck>;

/**
 * What a play needs to exist in the client's workspace before Build (prereqs.json, written by Plan and
 * approved at Gate A). On approval the engine creates the fields and audiences (never an agent) and records
 * their ids in setup.json. External items (a sequencer campaign, a Slack channel) are for people.
 */
const GreenwareName = z.string().regex(/^\[GREENWARE\] \S/, "must start with \"[GREENWARE] \"");
export const AUDIENCE_COUNT_QUERY = /^count\s+from\s+(people|companies)(?:\s+where\s+(\S[\s\S]*))?$/i;
/** An audience id a plan reuses as existing: audseg_ in a live workspace, seg_ in the twin's fixtures. */
export const SAVED_AUDIENCE_ID = /^(?:audseg|seg)_[A-Za-z0-9_]+$/;
/** An exclusion of the client's audience map a play doesn't apply, and why it may reach those people (ORCHID-746). */
export const LeftIn = z.object({ entry: z.string().min(1), why: z.string().trim().min(1) }).strict();
export type LeftIn = z.infer<typeof LeftIn>;
const AudiencePrereq = z.object({
  /**
   * A saved audience this plan reuses and reviews a filter for, whoever created it: `name` is then its current name
   * in Clay, and Gate A never creates it. A filter that differs is applied only with `--update-audience <id>`.
   */
  id: z.string().regex(SAVED_AUDIENCE_ID).optional(),
  entityType: z.enum(["people", "companies"]),
  name: z.string().min(1),
  description: z.string().min(1),
  role: z.enum(["source", "suppression", "staging", "held", "output"]).optional(),
  expectedCount: z.preprocess(asText, z.string()).optional(),
  /** The audience's key in plan.md's `## Audiences` table (ORCHID-419): `audience.<role>.<slug>`, stable across plays. */
  key: z.string().regex(/^audience\.(source|suppression|staging|held|output)\.[a-z0-9][a-z0-9-]*$/, "use audience.<role>.<slug> (lowercase letters, digits and dashes)").optional(),
  /** Why this cut: a recipe, a `std:` key, a Research candidate, or why no candidate fits (the plan row's Justification). */
  justification: z.string().min(1).optional(),
}).and(z.union([
  z.object({
    query: z.string().trim().regex(AUDIENCE_COUNT_QUERY, "use count from people|companies [where …]"),
    filter: z.looseObject({ type: z.literal("GroupOp"), combinationMode: z.enum(["And", "Or"]), items: z.array(z.unknown()) }),
  }),
  z.object({
    query: z.never().optional(),
    filter: z.string().regex(/^field:.+=.*$/),
  }),
])).refine((a) => !a.query || AUDIENCE_COUNT_QUERY.exec(a.query)?.[1]?.toLowerCase() === a.entityType, {
  message: "query must count the same entity type as the saved audience",
  path: ["query"],
}).refine((a) => a.id !== undefined || GreenwareName.safeParse(a.name).success, {
  message: 'must start with "[GREENWARE] " (only an entry with the "id" of an existing audience keeps another name)',
  path: ["name"],
}).refine((a) => a.id === undefined || a.query !== undefined, {
  message: 'an existing audience (with "id") needs a DSL "query" and its "filter" AST',
  path: ["query"],
});
const NonEmptyObject = z.record(z.string(), z.unknown()).refine((o) => Object.keys(o).length > 0, "must hold at least one key");

/** One real signal event for `gw test-data add --signal-event`: the watched record's fields and the event Clay would hand the run. */
export const SignalEvent = z.strictObject({ fields: NonEmptyObject, signal: NonEmptyObject, label: z.string().min(1).optional() });
/** A file holds one event or up to 50, Clay's cap on a test dataset. */
export const SignalEvents = z.union([SignalEvent.transform((e) => [e]), z.array(SignalEvent).min(1).max(50)]);

/** The signal types `clay signals create --type` takes (clay 1.23.0 `signals create --help`). */
export const SIGNAL_TYPES = ["JobChange", "Promotion", "NewHire", "JobPost", "News", "PersonTopicIntent", "CompanyTopicIntent"] as const;
/** The cadences `signals create --schedule` takes (intent types take weekly to quarterly; Clay refuses the rest). */
export const SIGNAL_SCHEDULES = ["daily", "weekly", "biweekly", "monthly", "quarterly"] as const;
/** A watched audience Gate A creates, named in an engine signal's `segmentIds` before it has an id: `audience:<its prereqs.json name>`. */
export const SIGNAL_AUDIENCE_REF = /^audience:(.+)$/;
/**
 * A signal the engine creates paused after Gate A approves the plan (prereqs.json `signals`): exactly the
 * `clay signals create --type <type> --name <name> --input <input> [--schedule] [--filter]` it runs, never with
 * --activate. It satisfies the `external` to-do with the same key; resuming it (which spends) stays a person's.
 */
const SignalPrereq = z.strictObject({
  key: z.string().regex(/^[a-z][a-z0-9_.-]*$/),
  type: z.enum(SIGNAL_TYPES),
  // One line: Gate A prints it as the exact create the person approves.
  name: GreenwareName.max(200).refine((n) => !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(n), "the signal name must be one line of plain text"),
  input: z.record(z.string(), z.unknown()),
  schedule: z.enum(SIGNAL_SCHEDULES).optional(),
  filter: z.record(z.string(), z.unknown()).optional(),
});
export type SignalPrereq = z.infer<typeof SignalPrereq>;
const SegmentEntity = z.enum(["people", "companies"]);
const SegmentGolden = z.strictObject({
  standard: z.string().min(1),
  recordId: z.number().int().positive(),
  membership: z.enum(["include", "exclude"]),
});
const DataPath = z.array(z.union([z.string(), z.number()])).min(1);
const FilterEntity = z.enum(["ACCOUNT", "CONTACT", "CUSTOM"]).optional();
const FieldAddress = { key: z.string().optional(), dataPath: DataPath, rawPathPrefix: z.string().optional(), entityType: FilterEntity };
const SegmentFilter: z.ZodType<Record<string, unknown>> = z.lazy(() => z.strictObject({
  type: z.literal("GroupOp"),
  combinationMode: z.enum(["And", "Or"]),
  items: z.array(z.union([
    SegmentFilter,
    z.strictObject({
      type: z.literal("BinOp"), ...FieldAddress, operator: z.string().min(1), value: z.unknown().optional(),
      subFieldKey: z.string().optional(), timeUnit: z.enum(["day", "week", "month"]).optional(), companyRole: z.enum(["current", "former"]).optional(),
    }),
    z.strictObject({ type: z.literal("ColOp"), ...FieldAddress, operator: z.enum(["AllItems", "AnyItems", "NoItems"]), condition: SegmentFilter }),
    z.strictObject({
      type: z.literal("AggOp"), entityType: FilterEntity, expression: SegmentFilter,
      aggregation: z.strictObject({ key: z.string().optional(), groupByPath: DataPath, operator: z.string().optional(), value: z.number().optional() }),
    }),
  ])),
}));
/** Which of the client's approved field meanings this play uses differently, and why. Gate A shows it (ORCHID-763). */
const DepartsFrom = z.record(z.string().regex(/^fields\.[a-z][a-z0-9_]*$/), z.string().trim().min(1));

export const SegmentContract = z.strictObject({
  name: GreenwareName,
  entityType: SegmentEntity,
  /** The canonical cut, counted with `search-count --query`; `filter` is its savable AST twin. */
  query: z.string().trim().regex(AUDIENCE_COUNT_QUERY, "use count from people|companies [where …]"),
  filter: SegmentFilter,
  count: z.strictObject({ min: z.number().int().nonnegative(), max: z.number().int().nonnegative() })
    .refine((b) => b.max >= b.min, "max must be at least min (inclusive bounds)"),
  golden: z.array(SegmentGolden).default([]),
  departsFrom: DepartsFrom.optional(),
}).refine((s) => AUDIENCE_COUNT_QUERY.exec(s.query)?.[1]?.toLowerCase() === s.entityType, {
  message: "query must count the same entity type as the segment",
  path: ["query"],
});
export type SegmentContract = z.infer<typeof SegmentContract>;

/** routine.json: how the tested workflow function is registered as a Clay routine (`routines create workflow`). */
export const RoutineContract = z.strictObject({
  name: z.string().trim().min(6).max(100),
  description: z.string().trim().min(1).max(500).optional(),
});
export type RoutineContract = z.infer<typeof RoutineContract>;

export const SEARCH_SELECT_QUERY = /^\s*select\s+from\s+(people|companies)\b/i;
/** search.json: one Clay Search query to page once, up to maxResults records, as run output. */
export const SearchContract = z.strictObject({
  entityType: SegmentEntity,
  query: z.string().trim().regex(SEARCH_SELECT_QUERY, "use select from people|companies where …"),
  maxResults: z.number().int().positive(),
  departsFrom: DepartsFrom.optional(),
}).refine((s) => SEARCH_SELECT_QUERY.exec(s.query)?.[1]?.toLowerCase() === s.entityType, {
  message: "query must select the same entity type as the search",
  path: ["query"],
});
export type SearchContract = z.infer<typeof SearchContract>;

/** Engine-signed sizing of a search contract, bound to the Spec attempt that wrote it. */
export const SearchSize = z.strictObject({
  play: z.string(),
  workspace: z.string(),
  mode: z.enum(["live", "twin"]),
  specRun: z.string(),
  contractHash: z.string(),
  sizedAt: z.string(),
  totalCount: z.number().int().nonnegative().nullable(),
  unknownReason: z.string().optional(),
  mac: z.string(),
});
export type SearchSize = z.infer<typeof SearchSize>;

export const SegmentCount = z.strictObject({
  play: z.string(),
  workspace: z.string(),
  mode: z.enum(["live", "twin"]),
  specRun: z.string(),
  contractHash: z.string(),
  countedAt: z.string(),
  count: z.number().int().nonnegative(),
  golden: z.array(SegmentGolden),
  mac: z.string(),
});

/**
 * When a person must have done an `external` prerequisite. `launch` (before go-live) unless a plan says otherwise;
 * `after_launch` is for what can only follow the publish, and is the one that doesn't hold it;
 * `build` needs a reason the engine checks in Clay, and an older plan's `gate_a` is read as `launch` (open-settings.ts).
 */
export const NEEDED_BY = ["gate_a", "build", "verify", "gate_b", "launch", "after_launch"] as const;
const NeededBy = z.enum(NEEDED_BY, { error: () => `neededBy must be one of ${NEEDED_BY.join(", ")}: launch = before go-live, the default and almost always right (e.g. "neededBy":"launch"); build = Build can't start without it, only with "reason" connection_missing or clay_login; after_launch = only possible once the workflow is live, like resuming its signal, so it doesn't hold the publish; verify and gate_b = before those stages; gate_a is no longer used` });
const TableUses = z.array(z.string().regex(/^(source|destination):t_[A-Za-z0-9]+$/, "expected source:t_<id> or destination:t_<id> with a real Clay table id (e.g. destination:t_abc123). A table that doesn't exist yet has no id: leave it out of existingTables, send results to the run export, and list creating it in external (key table.<name>, neededBy after_launch)"))
  .refine((uses) => new Set(uses).size === uses.length, "duplicate table use");
/** One trigger the plan builds: its plan-level handle, the role need it serves, Clay type, and its test-row origin. */
export const PlanTrigger = z.strictObject({
  name: z.string().regex(/^[a-z][a-z0-9_-]{0,63}$/, "use lowercase letters, digits, _ or -, starting with a letter (golive.md names the trigger by it)"),
  need: z.enum(TRIGGER_NEEDS, { error: () => `need must be one of ${TRIGGER_NEEDS.join(", ")}: the role this trigger serves` }),
  type: z.enum(TRIGGER_TYPES, { error: () => `type must be a Clay trigger type: ${TRIGGER_TYPES.join(", ")}` }),
  recordOrigin: z.enum(RECORD_ORIGINS, { error: () => `recordOrigin must be one of ${RECORD_ORIGINS.join(", ")}: the origin Clay gives this trigger's test rows` }),
});
export type PlanTrigger = z.infer<typeof PlanTrigger>;

/** A concept in a client's field map (clients/<id>/fields.yaml), like icp_score. */
export const FieldConcept = z.string().regex(/^[a-z][a-z0-9_-]*$/, "a concept is lowercase letters, digits, _ and -, like icp_score");

/** Where a play reads a record's owner: a field of the deal or the company in Clay, or one the CRM is asked for. */
export const OwnerFrom = z.strictObject({ on: z.enum(["deals", "companies", "crm"]), field: z.string().regex(/^[A-Za-z][\w.]{0,127}$/, "a field's ID, as Clay or the CRM writes it") });
export type OwnerFrom = z.infer<typeof OwnerFrom>;

export const Prereqs = z.object({
  /** For a play that hands work to reps: every field it reads a record's owner from, as a fact Plan states instead of prose the engine reads (ORCHID-793). */
  ownerFrom: z.array(OwnerFrom).min(1).optional(),
  /** For the same play: the audiences whose records go to their owners, by the name in `audiences` or the ID of an existing one. Gate A asks about those owners alone. Left out where the records come from anywhere else. */
  repRecords: z.array(z.string().trim().min(1)).min(1).optional(),
  fieldBudgetRequest: z.string().trim().min(1).optional(),
  /** New fields that duplicate a mapped client field, each with the reason a person approves at Gate A (ORCHID-286). */
  fieldMapRequest: z.array(z.object({ field: GreenwareName, concept: FieldConcept, reason: z.string().trim().min(1) })).optional(),
  existingTables: TableUses.default([]),
  /** Where the plan has each thing the person agreed to, or why not. Read by agreed.ts, which says what is wrong with it. */
  agreed: z.unknown().optional(),
  /**
   * Every trigger Build creates, as a fact Plan states instead of prose the engine sniffs (ORCHID-431): its plan-level
   * `name`, the role `need` it serves (ORCHID-422's table), Clay's `type`, and the `recordOrigin` of its test rows.
   */
  triggers: z.array(PlanTrigger).default([]),
  fields: z
    .array(
      z.object({
        entityType: z.enum(["people", "companies"]),
        name: GreenwareName,
        dataType: z.enum(["text", "number", "date", "boolean", "url", "email"]).default("text"),
        purpose: z.string().min(1),
        /** The field-map concept this field holds, so Plan can catch a duplicate whatever the field is called. */
        concept: FieldConcept.optional(),
      }),
    )
    .default([]),
  audiences: z.array(AudiencePrereq).default([]),
  records: z
    .array(z.object({ key: z.string().regex(/^[a-z][a-z0-9_.-]*$/), entityType: z.enum(["people", "companies"]), recordId: z.number().int().positive(), purpose: z.string().min(1) }))
    .default([]),
  external: z
    .array(z.object({ key: z.string().regex(/^[a-z][a-z0-9_.-]*$/), what: z.string().min(1), neededBy: NeededBy.default("launch") }))
    .default([]),
  signals: z.array(SignalPrereq).default([]),
  leftIn: z.array(LeftIn).optional(),
}).superRefine((p, ctx) => {
  p.triggers.forEach((t, i) => {
    if (p.triggers.findIndex((x) => x.name === t.name) !== i) ctx.addIssue({ code: "custom", path: ["triggers", i, "name"], message: `two triggers are named "${t.name}"; each needs its own name so golive.md can name one` });
  });
  for (const [i, s] of p.signals.entries()) signalPrereqIssues(p, s, i).forEach((message) => ctx.addIssue({ code: "custom", path: ["signals", i], message }));
  const fields = new Map<string, string>();
  for (const [i, f] of p.fields.entries()) {
    const k = fieldKey(f.entityType, f.name);
    if (/\b(draft (subject|body|recipient|reviewer)|payload preview|loss record|probe (data|result|output))s?$/.test(f.name.toLowerCase().replace(/[_-]/g, " ").trim())) {
      ctx.addIssue({ code: "custom", path: ["fields", i, "name"], message: "keep draft, payload, loss and probe details in run outputs or the approved destination, not record fields" });
    }
    const expected = SHARED_LEDGER_FIELDS.get(f.name) ?? fields.get(k);
    if (expected && expected !== f.dataType) ctx.addIssue({ code: "custom", path: ["fields", i, "dataType"], message: `${k} requires data type ${expected}` });
    fields.set(k, f.dataType);
  }
  for (const [i, a] of p.audiences.entries()) {
    if (a.id !== undefined && p.audiences.findIndex((x) => x.id === a.id) !== i) ctx.addIssue({ code: "custom", path: ["audiences", i, "id"], message: `two entries name the audience ${a.id}; it has one reviewed filter` });
    if (typeof a.filter !== "string") continue;
    const fieldName = /^field:(.+?)=/.exec(a.filter)?.[1];
    if (!fieldName || !fields.has(fieldKey(a.entityType, fieldName))) {
      ctx.addIssue({ code: "custom", path: ["audiences", i, "filter"], message: "the symbolic filter must use a field created by this plan on the same entity type" });
    } else if (a.role === "source" || a.role === "suppression") {
      ctx.addIssue({ code: "custom", path: ["audiences", i, "filter"], message: "a source or suppression cut needs a DSL query and a verified AST" });
    }
  }
});
export type Prereqs = z.infer<typeof Prereqs>;

const AUDIENCE_KEY = /^(segment|audience)Ids?$/i;

/**
 * Why an engine signal in prereqs.json can't be created as written. The engine creates a signal only on this play's
 * own audiences, so its input names them in a top-level `segmentIds` (with `entityType`), never a table, `ALL`, or
 * an audience id anywhere else; and it satisfies one `external` to-do a person would otherwise do after Gate A.
 */
function signalPrereqIssues(p: { external: Array<{ key: string; neededBy: string }>; audiences: Array<{ name: string; entityType: string }>; signals: SignalPrereq[] }, s: SignalPrereq, i: number): string[] {
  const issues: string[] = [];
  if (p.signals.findIndex((x) => x.key === s.key) !== i) issues.push(`two signals have key ${s.key}; each to-do is created once`);
  const todo = p.external.find((x) => x.key === s.key);
  if (!todo) issues.push(`key ${s.key} must be the key of the "external" to-do this signal satisfies, e.g. {"key":"${s.key}","what":"Create the signal paused","neededBy":"build"}`);
  else if (todo.neededBy === "gate_a") issues.push(`the to-do ${s.key} is needed by gate_a, but the engine creates signals after Gate A approves: use neededBy build`);
  const entity = s.input.entityType;
  if (entity !== "ACCOUNT" && entity !== "CONTACT") issues.push('input.entityType must be "ACCOUNT" (companies) or "CONTACT" (people)');
  const ids = s.input.segmentIds;
  if (!Array.isArray(ids) || !ids.length) issues.push('input.segmentIds must list the audiences it watches: "audience:<a prereqs.json audience name>" or an existing audseg_ id the plan reuses');
  if ("tableId" in s.input || "viewId" in s.input) issues.push("the engine creates signals on this play's audiences only, never a table: drop tableId/viewId");
  const nested = (node: unknown, top: boolean): boolean =>
    Array.isArray(node) ? node.some((x) => nested(x, false)) : !!node && typeof node === "object" && Object.entries(node).some(([k, v]) => (!top || k !== "segmentIds") && (AUDIENCE_KEY.test(k) || nested(v, false)));
  if (nested(s.input, true)) issues.push("name watched audiences only in the top-level input.segmentIds");
  for (const id of Array.isArray(ids) ? ids : []) {
    const ref = typeof id === "string" ? SIGNAL_AUDIENCE_REF.exec(id) : null;
    if (ref) {
      const a = p.audiences.find((x) => x.name === ref[1]);
      if (!a) issues.push(`${id} names no audience in this prereqs.json`);
      else if ((a.entityType === "companies") !== (entity === "ACCOUNT")) issues.push(`${id} holds ${a.entityType}, but input.entityType is ${String(entity)}`);
    } else if (typeof id !== "string" || !SAVED_AUDIENCE_ID.test(id)) issues.push(`segmentIds entry ${JSON.stringify(id)} must be "audience:<name>" or an audseg_ id (never ALL: the engine watches only this play's audiences)`);
  }
  return issues;
}

export const ClayRecordIds = z.object({ data: z.array(z.number().int().positive()) });
export const ClayFields = z.object({ data: z.array(z.object({ id: z.string(), name: z.string() })) });
export const ClayFieldValues = z.object({
  data: z.array(z.object({ value: z.union([z.string(), z.number(), z.null()]), count: z.number().int().nonnegative() })),
  truncated: z.boolean(),
});
export const ClayActivitySummary = z.object({ data: z.array(z.object({
  activityType: z.string(),
  activityTypeId: z.string().nullable(),
  source: z.string().nullable(),
  activityCount: z.number().int().nonnegative(),
  matchedEntityCount: z.number().int().nonnegative(),
})) });
export const ClaySignals = z.object({ data: z.array(z.object({
  id: z.string(),
  name: z.string(),
  runStatus: z.string(),
  signal: z.object({ id: z.string(), type: z.string() }),
})) });

/** The engine's record of an applied prereqs.json (setup.json). */
/**
 * What a to-do asked when it was recorded done, beside its wording: the record answers that and nothing else. A replan
 * that changes any of it leaves the to-do open (standing, setup.ts).
 */
export const TodoAsks = z.object({
  mode: z.enum(["live", "twin"]),
  workspace: z.string(),
  required: z.boolean(),
  reason: z.string().optional(),
  connection: z.string().optional(),
  setting: z.object({ name: z.string(), where: z.string(), kind: z.string() }).optional(),
  /** The prereqs.json `signals` entry the to-do stands for. */
  signal: z.record(z.string(), z.unknown()).optional(),
});
export type TodoAsks = z.infer<typeof TodoAsks>;

/** A signal already in Clay that a person kept for a plan describing another one (engine-signals.ts). */
export const KeptSignal = z.object({
  /** The prereqs.json entry it was made from, and the audience ids it watches. Absent when nothing on file says. */
  config: z.record(z.string(), z.unknown()).optional(),
  watches: z.array(z.string()).optional(),
  /** The audience ids the plan's own signal would watch, from the approval it was kept for. Absent until Gate A is approved again. */
  plan: z.array(z.string()).optional(),
});
export type KeptSignal = z.infer<typeof KeptSignal>;

export const SetupRecord = z.object({
  /** The play Gate A wrote it for (`client/id`): signed, so another play's record is never read as this one's. Absent on older records. */
  play: z.string().optional(),
  appliedAt: z.string(),
  /** The Clay mode and workspace these ids were created in: an approval made under another one doesn't cover them. */
  mode: z.enum(["live", "twin"]).optional(),
  workspaceId: z.string().nullable().optional(),
  fields: z.record(z.string(), z.string()),
  audiences: z.record(z.string(), z.string()),
  /** Each audience's filter as saved at setup (`audiences get`): Gate B and Publish re-read the live filters and compare. */
  audienceFilters: z.record(z.string(), z.unknown()).default({}),
  /** For a filter with opt-outs or contacts in it, which `audienceFilters` hides: the keyed hash of the one Clay saved (core/kept-filter.ts). */
  audienceFilterHashes: z.record(z.string(), z.string()).optional(),
  /** Audience ids this play's plan reuses as `existing` (it didn't create them): other plays' cleanup keeps them. */
  existingAudiences: z.array(z.string()).default([]),
  /** Member count of each audience right after setup (null when Clay couldn't count it). */
  audienceCounts: z.record(z.string(), z.number().nullable()).default({}),
  records: z.record(z.string(), z.number()),
  external: z.array(z.object({
    key: z.string(),
    what: z.string(),
    neededBy: z.string(),
    status: z.enum(["pending", "done"]),
    value: z.string().nullable(),
    /** Who recorded a person's to-do done, and when (`gw todo done`); absent on gate_a ones and older records. */
    doneBy: z.string().optional(),
    doneAt: z.string().optional(),
    /** The person said there is no value to give, or that no step has to hold the one on record (`--no-value`). */
    noValue: z.literal(true).optional(),
    /** What it asked when it was recorded done; absent on a record from before this was kept. */
    asks: TodoAsks.optional(),
    kept: KeptSignal.optional(),
  })),
  /** Signals a person recorded that no to-do holds any more: still in Clay, as far as gw knows (leftoverSignals). */
  oldSignals: z.array(z.object({ key: z.string(), id: z.string() })).optional(),
});
export type SetupRecord = z.infer<typeof SetupRecord>;

/** Verify stage output (verification.json): one verdict per contract assertion. */
export const Verification = z.object({
  snapshotId: z.string().min(1),
  runs: z.array(z.object({ runId: z.string().min(1), rowId: z.string().min(1) })).default([]),
  verdicts: z
    .array(
      z.object({
        id: z.string().regex(/^A\d+$/),
        /**
         * step_tested (ORCHID-782): a test of that code or conditional step alone, on made-up inputs, showed its logic. It
         * is its own result, never a pass on real records. The engine decides which of the two a verdict earned.
         */
        status: z.enum(["passed", "step_tested", "failed", "unverified"]),
        evidence: z.string().min(1),
        nodeId: z.string().min(1).optional(),
        rowIds: z.array(z.string().min(1)).default([]),
        /** Written by the engine: what a pass rests on; `file` and `copied` are rows nobody can show are the client's own (row-source.ts). A report from before this was kept has none (confirmed.ts works it out). */
        confirmedBy: z.enum(["records", "made_events", "graph", "file", "copied"]).optional().catch(undefined),
        /**
         * Written by the engine, and only what it finds itself counts: enough different real records got through the check's
         * step, each in a run of its own started since the check last failed (failed-checks.ts).
         */
        onRecords: z.literal(true).optional().catch(undefined),
        /** Written by the engine: what simulated Clay assumed in the steps this verdict's rows went through (`simulatorAssumption`). */
        assumptions: z.array(z.string()).optional().catch(undefined),
        /** Written by the engine: why it couldn't tell what the runs behind this verdict rest on, so it isn't counted as confirmed. */
        unread: z.string().optional().catch(undefined),
        fix: z.string().optional(),
        /** A failed check only a person can resolve (access, an action, a decision): stop instead of looping. */
        needsHuman: z.boolean().optional(),
        /** With `needsHuman`: no change to the draft and no ruling settles it, only another plan (a source, a step or a check the approved one doesn't have). */
        needsPlan: z.boolean().optional(),
      }),
    )
    .min(1),
  /** Tests Verify says were meant to stop, each with words of the approved plan or contract it says ask for the stop (expected-stops.ts). */
  expectedStops: z.array(z.preprocess(withoutErrorText, z.object({
    nodeId: z.string().min(1), runId: z.string().min(1),
    /** Words of the error the step had to stop with. The engine takes them out as Verify ends and keeps them in the play's private file (private-errors.ts). */
    says: z.string().trim().min(8).optional(),
    line: z.string().trim().min(12),
    /** Written by the engine: the kind of error the step really stopped with. */
    errorKind: ErrorNamed.errorKind,
  }))).optional(),
  creditsUsed: z.number().nonnegative().default(0),
  /** The engine counts these itself and writes its number here when Verify passes, so nothing Verify writes can be wrong. */
  realRecordsTested: z.preprocess(asNumber, z.number().int().nonnegative()).catch(0),
  /** Written by the engine: how many of those rows came from a CSV file, and the files agents linked. Nobody can show that such a file is a person's own. */
  csvRows: z.object({ rows: z.number().int(), files: z.array(z.string()) }).optional().catch(undefined),
  /** Written by the engine: the ones of a person's own test-rows file, and the ones copied from an earlier run. */
  ownRows: z.number().int().positive().optional().catch(undefined),
  runRows: z.number().int().positive().optional().catch(undefined),
  /**
   * Written by the engine from every test run it has a receipt for on this draft, cited by Verify or not: the step where the
   * most rows failed (empty when Clay named none), and `failed` when more failed elsewhere. `kind: other`: not real records.
   * `others`: the other test rows, when real records failed. `first`: no row got past the first step, so none was tested.
   * `passedLater`: how many of `rows` completed every step they failed at, in a run that finished after their last failure;
   * `morePassedLater`, of the ones that failed elsewhere. `notReached`: how many of `rows` had later runs, none of which reached `step`.
   */
  stopped: z.preprocess(withoutErrorText, z.object({
    step: z.string(), rows: z.number().int().positive(), of: z.number().int().positive(), first: z.boolean(), ...ErrorNamed,
    failed: z.number().int().positive().optional(), kind: z.literal("other").optional(),
    passedLater: z.number().int().positive().optional(), notReached: z.number().int().positive().optional(), morePassedLater: z.number().int().positive().optional(),
    others: z.object({ rows: z.number().int().positive(), of: z.number().int().positive(), passedLater: z.number().int().positive().optional() }).optional(),
  }).optional()).catch(undefined),
  /** Written by the engine: how many of those runs it couldn't read, or hadn't finished. */
  runsUnread: z.number().int().positive().optional().catch(undefined),
  /** Written by the engine: it read who supplied each row it counted. Missing when an older gw counted them by Clay's label alone. */
  suppliersRead: z.literal(true).optional().catch(undefined),
  /** Written by the engine: how many of `realRecordsTested` Clay lists in the saved audience the draft runs on. Missing when nobody can say. */
  fromSource: z.number().int().nonnegative().optional().catch(undefined),
});
export type Verification = z.infer<typeof Verification>;

/** Audit stage output (audit.json). */
export const AuditRecord = z.object({
  verdict: z.enum(["pass", "changes_requested"]),
  findings: z.preprocess(asList, z.array(
    z.preprocess(auditFinding, z.object({
      area: z.enum(AUDIT_AREAS),
      /** needs_human: only a person can resolve it (access, a decision); another build loop won't help. A credits finding is always read as a suggestion (adviseOnCredits). */
      severity: z.enum(["blocker", "needs_human", "suggestion"]),
      finding: z.string(),
      fix: z.string().optional(),
    })),
  )),
});
export type AuditRecord = z.infer<typeof AuditRecord>;

/** Something Gate A shows before the person approves, which a plain approval accepts. */
export const AcceptedByYes = z.object({ kind: z.enum(["gold", "field_budget", "empty_cut"]), what: z.string().min(1) });
export type AcceptedByYes = z.infer<typeof AcceptedByYes>;

/** What a yes at Gate A covers with no word of the person's on it, as a surface showed it. */
export const Covered = z.object({
  risks: z.array(z.string()),
  /** What leaves every row with nobody until the person does it. */
  waits: z.array(z.string()).default([]),
  /** What the person asked for or agreed to that the plan leaves out or doesn't account for (agreed.ts). Absent when there is none. */
  leftOut: z.array(z.string()).optional(),
  settled: z.array(z.string()),
  accepts: z.array(AcceptedByYes),
  kept: z.array(z.object({ kind: z.enum(["gold", "todo", "table"]), key: z.string(), text: z.string() })),
  audiences: z.array(z.object({ id: z.string(), saved: z.string(), reviewed: z.string(), reach: z.string().optional() })),
});
export type Covered = z.infer<typeof Covered>;

const CostNow = z.object({ low: z.number(), high: z.number(), atLeast: z.array(z.string()) });
const CostOverTime = z.union([z.object({ runs: z.number(), by: z.enum(["plan", "expects", "today", "batch"]), atLeast: z.array(z.string()), how: z.string(), cost: CostNow }), z.object({ why: z.string(), then: z.string().optional() })]);
/** What a play costs once live, as Gate B showed it: the figures, and the same in words. */
export const ApprovedCosts = z.object({
  record: CostNow.extend({ notes: z.array(z.string()) }).nullable(),
  pass: CostOverTime.nullable(),
  month: CostOverTime,
  lines: z.array(z.object({ text: z.string(), short: z.string() })),
});
export type ApprovedCosts = z.infer<typeof ApprovedCosts>;

export const Approval = z.object({
  gate: z.enum(["A", "B"]),
  decision: z.enum(["approved", "rejected"]),
  by: z.string(),
  at: z.string(),
  comment: z.string().optional(),
  waiveGold: z.string().min(1).optional(),
  /** Gate A: what approving accepted with no flag and no reason. It was on the gate's list, and none of it is the person's words. */
  acceptedByYes: z.array(AcceptedByYes).optional(),
  /** Gate A: the holdouts whose gold data the client didn't have when this was approved. Gate B says "not checked" of these alone. */
  missingGold: z.array(z.string()).optional(),
  /** The client's standing `verify.holdouts` "none" decision this approval relied on instead of --waive-gold (Gate A) or --accept-unverified for the holdouts (Gate B). */
  holdoutsDecision: z.object({ by: z.string(), at: z.string(), reason: z.string().min(1) }).optional(),
  acceptUnverified: z.string().min(1).optional(),
  /** Gate B: the person's reason for publishing with assertions that failed (accepted at Verify). */
  acceptFailed: z.string().min(1).optional(),
  /** Gate A: the person-owned to-dos Build needs that were still pending when the person approved, each named in --ack-todo. Gate B: the ones they published without. Not a claim they're done. */
  acknowledgedTodos: z.array(z.string()).optional(),
  /** Gate B: what a person said yes to at a terminal: opt-out lists Greenware can't check, of the draft or of what it calls, and paused plays it calls. */
  uncheckedCalls: z.array(z.object({
    id: z.string(), why: z.string(),
    /** The version (of a paused play: the pause) and the saved lists (name to hash) the yes was about: with another of either, it is asked again. */
    version: z.string().optional(), lists: z.record(z.string(), z.string()).optional(),
  })).optional(),
  /** Other published workflows of the client that stayed live when this was approved at Gate B. */
  acknowledgedLive: z.array(z.object({ id: z.string(), name: z.string(), reasons: z.array(z.enum(["name", "trigger", "audience", "named", "unreadable"])) })).optional(),
  /** Gate B: the review said the draft was live in Clay already and a yes publishes nothing. Publish then only puts it on record, and never sends one (ORCHID-794). */
  onlyRecords: z.literal(true).optional(),
  /** Gate B: the person explicitly acknowledged publishing a workflow with zero applied client standards (--ack-no-standards, ORCHID-439). */
  acknowledgedNoStandards: z.boolean().optional(),
  tableConsent: z.object({ play: z.string(), mode: z.enum(["twin", "live"]), workspaceId: z.string(), uses: TableUses }).optional(),
  /** Gate A: the saved opt-out lists the person said, with this decision, don't apply to the play (--without-list). */
  withoutLists: z.array(z.string()).optional(),
  /** The client's saved opt-out lists as they were when this was decided, by fingerprint. What was said about them covers no other. */
  savedLists: z.record(z.string(), z.string()).optional(),
  /** The most items one input fans out to, in approvals signed before ORCHID-740. Never written or used now; kept so those approvals still load and verify. */
  maxFanout: z.int().positive().optional(),
  /** sha256 of the reviewed artifacts; approval is void if they change afterwards. */
  artifactHash: z.string(),
  /** Gate B: the review of the draft's steps this approval covers, and when it was shown. Without a hash it is what the play reached the gate with. */
  review: z.object({ hash: z.string().optional(), at: z.string().optional() }).optional(),
  /** Gate B: the steps shown as staying off after publishing, [] when there were none. Missing in an approval made before Gate B showed them. */
  staysOff: z.array(z.object({ id: z.string(), name: z.string(), why: z.string() })).optional(),
  /** Gate B: what it said this costs once live. The counts behind it are taken again later, so what is written after the approval keeps to these. Missing in an approval made before gw kept them. */
  costs: ApprovedCosts.optional(),
  /** Gate A: the hash the person approved with (--expect), which also holds what the gate's list said a yes covers. Finishing this approval again takes this one. */
  reviewHash: z.string().optional(),
  /** Gate A: the saved audiences whose filter the person let this approval change (--update-audience). */
  updatedAudiences: z.array(z.string()).optional(),
  fieldBudgetWaiver: z.object({ limit: z.number().int(), newFields: z.array(z.string()), playFields: z.array(z.string()), token: z.string() }).optional(),
  /** The new fields that duplicate mapped client fields, which a person allowed at Gate A (ORCHID-286). */
  fieldMapWaiver: z.object({ token: z.string(), fields: z.array(z.object({ field: z.string(), concept: z.string(), reason: z.string() })) }).optional(),
  /** An approval: sha256 of each part the gate showed besides the files in artifactHash (shown.ts). Only one that still matches is finished after a kill. */
  shown: z.record(z.string(), z.string()).optional(),
  /** A rejection or a reopening: the rest of what was typed with it, to suggest the same command again after a kill. */
  sentBack: z.object({ to: z.string().optional(), rows: z.array(z.string()).optional(), approve: z.boolean().optional(), asIs: z.boolean().optional() }).optional(),
  /** An approval that was never applied and no longer counts. `by`, `comment` and the reasons stay the person's own. */
  voided: z.object({ at: z.string(), why: z.string() }).optional(),
  mac: z.string().optional(),
});
export type Approval = z.infer<typeof Approval>;

export const ClientConfig = z.object({
  schema: z.literal("greenware.client/v1"),
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
  name: z.string(),
  /** The client's primary web domain (e.g. acme.com); onboarding research starts from it. */
  domain: z
    .string()
    .regex(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/)
    .optional(),
  /** Clay workspace id this client maps to (one client = one login = one workspace). */
  clayWorkspaceId: z.string().nullable().default(null),
  /** The pinned workspace's name in Clay, as of the last pin (shown in status; checked against the client's name). */
  clayWorkspaceName: z.string().optional(),
  /** A person confirmed the pinned workspace is this client's although its name doesn't look like it. */
  clayWorkspaceConfirmed: z.boolean().optional(),
  /** CLAY_CONFIG_HOME for this client's isolated Clay login. Relative paths resolve from the client dir. */
  clayConfigHome: z.string().default(".clay"),
});
export type ClientConfig = z.infer<typeof ClientConfig>;

/** Model tiers. Each pipeline stage has one (src/core/pipeline.ts); so does each agent outside it. */
export const TIERS = ["strong", "mid"] as const;
export type Tier = (typeof TIERS)[number];
/** Stages that run an agent (gates and Publish don't, so a model or effort for them would do nothing). */
export const AGENT_STAGES = ["decompose", "clarify", "research", "spec", "plan", "build", "verify", "audit", "document"] as const satisfies readonly StageId[];
/** Agents outside the pipeline: client research, the function shortlist, the Herdr maestro pane. */
export const OTHER_AGENTS = ["onboarding", "shortlist", "maestro"] as const;
export type AgentKey = (typeof AGENT_STAGES)[number] | (typeof OTHER_AGENTS)[number];
export const AGENT_KEYS: readonly AgentKey[] = [...AGENT_STAGES, ...OTHER_AGENTS];
/** Keys factory.yaml accepts under `models` and `agents.effort`. */
export const SETTING_KEYS: readonly string[] = [...TIERS, ...AGENT_KEYS];
export const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORT_LEVELS)[number];
/** Built-in values for a tier factory.yaml doesn't set. */
export const DEFAULT_MODELS: Record<Tier, string> = { strong: "opus", mid: "sonnet" };
export const DEFAULT_EFFORT: Record<Tier, Effort> = { strong: "medium", mid: "medium" };

/** A map keyed by tier or agent; any other key is an error naming the valid ones. */
function settingsMap<V extends z.ZodType>(value: V) {
  return z
    .record(z.string(), value)
    .superRefine((map, ctx) => {
      for (const key of Object.keys(map)) {
        if (!SETTING_KEYS.includes(key)) {
          ctx.addIssue({ code: "custom", path: [key], message: `unknown key "${key}"; use ${TIERS.join(" or ")}, a stage (${AGENT_STAGES.join(", ")}) or ${OTHER_AGENTS.join(", ")}` });
        }
      }
    })
    .transform((map) => map as Partial<Record<Tier | AgentKey, z.infer<V>>>);
}

/** How long a stage agent may run before the engine stops it (headless: agents.stageTimeoutMs, Herdr: herdr.stageTimeoutMs). */
export const DEFAULT_STAGE_TIMEOUT_MS = 45 * 60_000;

/** An object that rejects keys it doesn't define and names the nearest valid one, so a misspelled setting (a spend cap, say) can't silently do nothing. */
function configObject<T extends z.ZodRawShape>(shape: T) {
  const known = Object.keys(shape);
  return z.strictObject(shape, {
    error: (iss) => {
      if (iss.code !== "unrecognized_keys") return undefined;
      return iss.keys
        .map((key) => {
          const near = closest(key, known);
          return `unknown key "${key}"; ${near ? `did you mean "${near}"?` : `valid keys: ${known.join(", ")}`}`;
        })
        .join("; ");
    },
  });
}

export const FactoryConfig = configObject({
  schema: z.literal("greenware.factory/v1"),
  runner: z.enum(["headless", "herdr", "scripted"]).default("headless"),
  clay: z.enum(["live", "twin"]).default("live"),
  maxClarifyRounds: z.number().int().positive().default(2),
  maxQuestionsPerRound: z.number().int().positive().default(5),
  maxStageAttempts: z.number().int().positive().default(2),
  /** Build → Verify/Audit → Build loops before the play stops for a human. */
  maxBuildLoops: z.number().int().positive().default(3),
  maxUnverifiedShare: z.number().min(0).max(1).default(DEFAULT_MAX_UNVERIFIED_SHARE),
  minRealRowsPerAssertion: z.number().int().positive().default(DEFAULT_MIN_REAL_ROWS),
  /** The one hard limit on the Clay data plus action credits a play's test runs may spend, on what Clay metered (src/core/meter.ts), never on an estimate. */
  maxCreditsPerPlay: z.number().nonnegative().default(500),
  maxNewFieldsPerPlay: z.number().int().nonnegative().default(5),
  /** Hard ceiling on records a one-off search play may page out of Clay Search (each counts against the results quota). */
  maxSearchResultsPerPlay: z.number().int().positive().default(1000),
  /**
   * Claude Code --model per tier (strong, mid), per agent stage (decompose, clarify, research, spec, plan,
   * build, verify, audit, document) or per agent outside the pipeline: onboarding (`gw client research`,
   * strong tier), shortlist (`gw client functions`, mid), maestro (the Herdr play pane, mid). An agent key
   * wins over its tier; a missing tier is opus (strong) or sonnet (mid). `gw models` shows what each agent
   * gets and why. Unknown keys fail, so a typo can't silently do nothing.
   */
  models: settingsMap(z.string().min(1)).default({}),
  agents: configObject({
    /** Retired: play stages never load MCP. Still accepted so older factory.yaml files load; gw doctor names it. */
    mcpStages: z.array(z.string()).optional(),
    /**
     * MCP tools agents may call, as Claude Code permission rules ("mcp__<server>" allows a whole server).
     * MCP tools allowed for client onboarding. Leave out connectors that send or write (mail, LinkedIn, CRM).
     */
    mcpAllow: z.array(z.string().regex(/^mcp__[A-Za-z0-9_-]+$/)).default(["mcp__firecrawl"]),
    /**
     * Claude Code --effort, keyed like `models` (tier, agent stage, onboarding, shortlist, maestro); an
     * agent key wins over its tier. Lower effort thinks less per turn: faster, cheaper. Default: medium.
     * `research` is the Research stage; client research reads `onboarding`, and while that is unset it
     * still honours a `research` key (what older factories set for it).
     */
    effort: settingsMap(z.enum(EFFORT_LEVELS)).default({}),
    /**
     * How long a headless stage agent (`claude -p`) may run before the engine kills it and blocks the
     * stage (ms). Herdr stages use herdr.stageTimeoutMs.
     */
    stageTimeoutMs: z.number().int().positive().default(DEFAULT_STAGE_TIMEOUT_MS),
  })
    .default({ mcpAllow: ["mcp__firecrawl"], effort: {}, stageTimeoutMs: DEFAULT_STAGE_TIMEOUT_MS }),
  herdr: configObject({
    /** Named Herdr session; empty means the default session (or HERDR_SESSION). */
    session: z.string().optional(),
    /** How long a stage agent may run before the runner gives up (ms). */
    stageTimeoutMs: z.number().int().positive().default(DEFAULT_STAGE_TIMEOUT_MS),
    /**
     * A maestro pane in every play tab: a Claude Code session you talk to about the play. It asks you the
     * play's questions, summarises gates and explains failures; stage panes open under it while they run.
     */
    maestro: z.boolean().default(true),
  })
    .default({ stageTimeoutMs: DEFAULT_STAGE_TIMEOUT_MS, maestro: true }),
  /** Notices when a play waits for a person or stops (notice-channels.ts). Unset is on, except in a `scripted` factory. */
  notices: configObject({ desktop: z.boolean().optional(), slack: z.boolean().optional() }).optional(),
});
export type FactoryConfig = z.infer<typeof FactoryConfig>;

export const WorkspaceAudienceSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    description: z.string().nullable(),
    filter: z.unknown().optional(),
    count: z.number().int().nonnegative().nullable().optional(),
    countedAt: z.string().nullable().optional(),
    countError: z.string().optional(),
    owner: z.enum(["factory", "client"]).optional(),
    usedBy: z.array(z.string()).optional(),
    pinnedBy: z.array(z.string()).optional(),
    updatedAt: z.string().nullable().optional(),
  })
  .strict();
export type WorkspaceAudience = z.infer<typeof WorkspaceAudienceSchema>;

/**
 * clients/<id>/workspace.json: the facts `gw client refresh` collects from Clay. gw is the only writer.
 * Strict: a file with an unknown key (a hand-written `note`) or a wrong type fails and is re-collected.
 * The capability fields default to unknown (null); they are never guessed.
 */
export const WorkspaceFactsSchema = z
  .object({
    collectedAt: z.string().min(1),
    workspaceId: z.string().nullable(),
    recordCounts: z.record(z.string(), z.number().nullable()),
    audiences: z.record(z.string(), z.array(WorkspaceAudienceSchema)),
    fields: z.record(z.string(), z.array(z.object({ id: z.string(), name: z.string(), dataType: z.string() }).strict())),
    audiencesAvailable: z.boolean(),
    audiencesUnavailable: z.string().optional(),
    warnings: z.array(z.string()).optional(),
    /** Whether the plan has the Find leads trigger. null = unknown: the Clay CLI can't say. */
    findLeadsEnabled: z.boolean().nullable().default(null),
    /** A fixed Clay fact: workflows can't write rows into a table. */
    workflowsCanWriteTableRows: z.literal(false).default(false),
    /** The Clay plan tier, when readable. null = unknown: the Clay CLI doesn't expose it. */
    planTier: z.string().nullable().default(null),
  })
  .strict();
export type WorkspaceFacts = z.infer<typeof WorkspaceFactsSchema>;

/**
 * One audience recipe (ORCHID-421): a source or suppression cut a person approved at Gate B, kept for the client's
 * next plays. Plan cites it as `recipe <slug>`; Gate A reviews the saved audience against its filter and DSL, so the
 * plan never re-types the AST. `superseded` means the saved audience changed or is gone: no play reuses it.
 */
export const AudienceRecipeSchema = z.object({
  key: z.string().regex(/^audience\.(source|suppression)\.[a-z0-9][a-z0-9-]*$/),
  /** The saved audience's name in Clay when Gate B recorded it. */
  name: z.string().min(1),
  audienceId: z.string().regex(SAVED_AUDIENCE_ID),
  entityType: z.enum(["people", "companies"]),
  /** The saved filter AST, as Clay returned it at Gate B. */
  filter: z.record(z.string(), z.unknown()),
  /** With opt-outs or contacts in the filter or the query, which are then hidden here: the keyed hash of both as they were (core/kept-filter.ts). */
  cutHash: z.string().optional(),
  /** The canonical DSL count query of the same cut, when the play had one (a new audience, or a reviewed existing one). */
  dsl: z.string().regex(AUDIENCE_COUNT_QUERY).nullable(),
  /** Member count when Gate B recorded the recipe (null when Clay couldn't count it), and the day it was counted. */
  countAt: z.number().int().nonnegative().nullable(),
  countOn: z.string().nullable(),
  role: z.enum(["source", "suppression"]),
  /** `std:` keys the plan's justification cited for this cut. */
  standards: z.array(z.string()).default([]),
  /** Functions the play's plan reused (`## Function reuse`), next to this cut. */
  functions: z.array(z.string()).default([]),
  /** The plan row's justification: why this cut. */
  why: z.string(),
  /** The play whose Gate B recorded it, and when. */
  play: z.string().min(1),
  at: z.string().min(1),
  status: z.enum(["active", "superseded"]).default("active"),
  /** Why and when a refresh marked it superseded. */
  supersededWhy: z.string().optional(),
  supersededAt: z.string().optional(),
});
export type AudienceRecipe = z.infer<typeof AudienceRecipeSchema>;
/** clients/<id>/audience-recipes.json: engine-signed, so Gate A trusts only recipes the engine wrote. */
export const AudienceRecipesFile = z.object({ recipes: z.array(AudienceRecipeSchema), mac: z.string().optional() });
export type AudienceRecipesFile = z.infer<typeof AudienceRecipesFile>;

/** Where one entry of the audience map gets its records. `filter` is Greenware's own, which no saved audience holds yet. */
export const AudienceMapSource = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("audience"), id: z.string().min(1), name: z.string() }).strict(),
  z.object({ kind: z.literal("filter") }).strict(),
  /** Saved suppression lists (`gw client suppression`), on a plan with no Audiences. */
  z.object({ kind: z.literal("lists"), names: z.array(z.string().min(1)).min(1) }).strict(),
  z.object({ kind: z.literal("table"), id: z.string().min(1), name: z.string(), column: z.string() }).strict(),
]);
export type AudienceMapSource = z.infer<typeof AudienceMapSource>;

/** One cut an entry stands for, or could. `count` is null when it couldn't be counted, never 0. */
const mapCut = {
  source: AudienceMapSource,
  entityType: z.enum(["companies", "people"]),
  filter: z.unknown().optional(),
  /** The filter in words. */
  says: z.string(),
  count: z.number().int().nonnegative().nullable(),
  countedAt: z.string().nullable(),
  /** Why this cut, from its filter, its count and who uses it. */
  why: z.string(),
  /** Where Clay can't count all of it at once: at least and at most how many it holds. `count` is null then. */
  between: z.tuple([z.number().int().nonnegative(), z.number().int().nonnegative()]).optional(),
  /** For a field that is asked for everybody but its fine values: the same people by the values it has today. */
  today: z.unknown().optional(),
  /** The fields its filter asks about, by id, as they were called then: one that is deleted since has no other name. */
  uses: z.record(z.string(), z.string()).optional(),
  /** The saved audience this filter was of, which is deleted or says something else since. */
  was: z.string().optional(),
  /** How many of a recent-wins cut won new business; null when Clay's deals don't say. */
  newBusiness: z.number().int().nonnegative().nullable().optional(),
};
export const AudienceMapCut = z.object(mapCut).strict();
export type AudienceMapCut = z.infer<typeof AudienceMapCut>;

/** One list or field of an exclusion. */
export const AudienceMapPart = z
  .object({
    cut: AudienceMapCut,
    /** How many only this one holds: whom dropping it lets back in. Null when it couldn't be counted. */
    alone: z.number().int().nonnegative().nullable(),
    /** What two of those are called. */
    like: z.array(z.string()).optional(),
    /** Lists that hold the very same records as this one, itself included, and whom dropping all of them lets back in. */
    same: z.object({ ids: z.array(z.string()), alone: z.number().int().nonnegative() }).strict().optional(),
    /** Set until a person has said yes to it: why it is here now and wasn't when they agreed. It is left out meanwhile. */
    new: z.string().optional(),
    /** Why it may not mean this, until a person says yes: it is left out, and said to be doubtful. */
    doubt: z.string().optional(),
  })
  .strict();
export type AudienceMapPart = z.infer<typeof AudienceMapPart>;

/** How somebody is told apart who was let back in, or refused: by the audience's id and its filter as it was then. */
const refusedCut = z.object({ id: z.string(), filter: z.string(), label: z.string(), count: z.number().int().nonnegative().nullable() }).strict();
/** A list or field gw can't read the meaning of. `says` names it with its size. */
export const AudienceMapUnsure = refusedCut.extend({ name: z.string(), says: z.string(), field: z.string().optional() }).strict();
export type AudienceMapUnsure = z.infer<typeof AudienceMapUnsure>;

export const AudienceMapEntry = z
  .object({
    /** The role's name (`customers`, …), or the key of a recipe that is no role's. */
    key: z.string().min(1),
    title: z.string().min(1),
    entityType: z.enum(["companies", "people"]),
    state: z.enum(["confirmed", "proposed", "gap"]),
    cut: AudienceMapCut.nullable(),
    /** Why the entry can't be established. */
    gap: z.string().optional(),
    /** A person's word that the client has no such records, and why. */
    none: z.string().optional(),
    /** Entries whose records a play that starts here must leave out, and how many of them it holds now (null: not counted). */
    leaveOut: z.array(z.object({ entry: z.string(), count: z.number().int().nonnegative().nullable() }).strict()).optional(),
    /** An exclusion is everyone on any of these; `cut` is all of them together. */
    parts: z.array(AudienceMapPart).optional(),
    /** What a person agreed to and Clay refuses now, so it leaves nobody out: said first until they answer. `had` is how many the entry held before. */
    lost: z.object({ had: z.number().int().nonnegative().nullable(), parts: z.array(z.object({ cut: AudienceMapCut, why: z.string() }).strict()).min(1) }).strict().optional(),
    /** Lists a person let back in, with how many that was when they said so (`count`) and how many it is now. */
    dropped: z.array(refusedCut.extend({ now: z.number().int().nonnegative().nullable().optional() }).strict()).optional(),
    /** What a person answered "none of these" to, so it isn't offered again unless something new turns up. */
    rejected: z.array(refusedCut).optional(),
    /** Fields and lists that might mean the same, and gw can't tell: a person hears of each by name. */
    unsure: z.array(AudienceMapUnsure).optional(),
    /** Those of them a person was shown when they answered: a play's gate names only the others. */
    seen: z.array(z.string()).optional(),
    /** A fingerprint of the records its cut holds, so as many other ones don't pass for the same. Missing when there are too many to read. */
    who: z.string().optional(),
    /** A person said there were none, and there are some now. */
    saidNone: z.object({ why: z.string(), by: z.string(), at: z.string() }).strict().optional(),
    /** People who aren't on the lists but share an email with somebody who is. Null: too many to check. */
    sameEmail: z.object({ count: z.number().int().nonnegative().nullable(), names: z.array(z.string()) }).strict().optional(),
    /** Smaller cuts of the same thing, and what else a reader should know. */
    notes: z.array(z.string()).default([]),
    /** The recipe an approved play left for this cut (audience-recipes.json). */
    recipe: z.string().optional(),
    by: z.string().optional(),
    at: z.string().optional(),
    /** What was last agreed: a change is measured against it. */
    base: z.object({ filter: z.unknown().optional(), count: z.number().int().nonnegative().nullable(), name: z.string().optional(), at: z.string() }).strict().optional(),
    flag: z.object({ kind: z.enum(["filter", "count", "gone", "unread", "name", "new"]), says: z.string(), count: z.number().int().nonnegative().nullable().optional(), at: z.string() }).strict().optional(),
    /** The first option is the recommended one. A null cut is "none of these". */
    ask: z.object({ question: z.string(), options: z.array(z.object({ label: z.string(), cut: AudienceMapCut.nullable() }).strict()).min(2) }).strict().optional(),
  })
  .strict();
export type AudienceMapEntry = z.infer<typeof AudienceMapEntry>;

/** A real company shown to a person: what Greenware would do with it, and what they said about that. */
export const AudienceMapExample = z
  .object({
    recordId: z.number().int().positive(),
    name: z.string(),
    side: z.enum(["target", "leave_out"]),
    /** The entry that decided it. */
    entry: z.string(),
    why: z.string(),
    confirmed: z.boolean().default(false),
    /** What the person said instead, and the standard whose golden records hold it. `filed` once they do. */
    correction: z.object({ side: z.enum(["target", "leave_out"]), reason: z.string(), standard: z.string(), filed: z.boolean(), by: z.string(), at: z.string() }).strict().optional(),
  })
  .strict();
export type AudienceMapExample = z.infer<typeof AudienceMapExample>;

export const OptOutValue = z.object({ value: z.union([z.string(), z.number(), z.boolean()]), count: z.number().int().nonnegative() }).strict();
export type OptOutValue = z.infer<typeof OptOutValue>;
/** A saved audience, or a field, that could say somebody must not be contacted, as Clay has it. */
export const OptOutItem = z
  .object({
    id: z.string().min(1),
    kind: z.enum(["audience", "field"]),
    entityType: z.enum(["companies", "people"]),
    name: z.string(),
    /** An audience's filter, and the same in words. Missing when Clay gave none. */
    filter: z.unknown().optional(),
    says: z.string().optional(),
    /** The fields that filter asks about, by id: renaming one changes what the audience says. */
    uses: z.record(z.string(), z.string()).optional(),
    dataType: z.string().optional(),
    /** Who is on it, or who the field says something of. Null when it couldn't be counted. */
    count: z.number().int().nonnegative().nullable(),
    /** What a field holds; a yes/no field's yes. All of it, unless `different` says how many there are. */
    values: z.array(OptOutValue).optional(),
    /** Why its filter or values couldn't be read. */
    failed: z.string().optional(),
    /** What its name and values suggest. It decides the order and what is preselected, never whether a person sees it. */
    guess: z.enum(["out", "check", "rest"]),
    /** The values that don't mean it: the suggested ones, then the ones a person marked. */
    fine: z.array(OptOutValue.shape.value).optional(),
    /** The only values that do mean it, in a field with too many to mark the rest. */
    only: z.array(OptOutValue.shape.value).optional(),
    /** Why its values aren't here: too many to list, none, a date, or a field or audience Greenware made itself. */
    plain: z.enum(["many", "empty", "date", "own"]).optional(),
    /** How many different values it has, when they aren't all here. `partly`: Greenware stopped reading before the last. */
    different: z.number().int().positive().optional(),
    partly: z.boolean().optional(),
    /** Clay never gives the values of this kind of field (a list, another record), so reading it again doesn't help. */
    unlisted: z.boolean().optional(),
    /** Clay refuses this audience's own filter, as when a field it asks about is gone. */
    refused: z.boolean().optional(),
    /** Its filter is every value but the fine ones, so one added later counts too. Without it, a select is asked for today's values alone. */
    later: z.boolean().optional(),
  })
  .strict();
export type OptOutItem = z.infer<typeof OptOutItem>;
/** How many a list over a window that moves holds without its dates, and with any date in their place: what tells people who aged out from people somebody let back in. */
const Undated = z.object({ without: z.number().int().nonnegative().nullable(), dated: z.number().int().nonnegative().nullable() }).strict();
/** The same as a person answered it. `shown`: they saw every value it held, so a new one is news. `old`: who a list held before it changed or was deleted, still left out. */
export const OptOutAnswer = OptOutItem.extend({ out: z.boolean(), old: z.boolean().optional(), shown: z.boolean().optional(), undated: Undated.optional() }).strict();
export type OptOutAnswer = z.infer<typeof OptOutAnswer>;
const OptOutSizes = z.object({ people: z.number().int().nonnegative().nullable(), companies: z.number().int().nonnegative().nullable() }).strict();
export const RefusedCut = z.object({ entityType: z.enum(["companies", "people"]), all: z.array(z.string()).min(1) }).strict();
export type RefusedCut = z.infer<typeof RefusedCut>;
/** Who opted out: everything that could say it, and the one answer that settled the whole list. `settled.unread` is what that answer didn't cover, `settled.most` where a person agreed to leaving out more than half. */
export const OptOuts = z
  .object({
    items: z.array(OptOutItem),
    /** The lists of audiences or fields Clay didn't give, so nobody knows what is on them. */
    unread: z.array(z.object({ entityType: z.enum(["companies", "people"]), kind: z.enum(["audience", "field"]) }).strict()),
    /** How many people and companies the client has, for the share an opt-out leaves out. */
    totals: z.object({ people: z.number().int().nonnegative().nullable(), companies: z.number().int().nonnegative().nullable() }).strict(),
    /** How many are left out as of this reading; `settled.leaves` when a person agreed. */
    leaves: OptOutSizes.optional(),
    /** The same, as it was last read with everything a person agreed to in use. */
    last: OptOutSizes.optional(),
    /** How many a filter a person agreed to holds today, where its list or field is gone or isn't what it was. */
    still: z.record(z.string(), z.object({ count: z.number().int().nonnegative().nullable() }).strict()).optional(),
    /** The same of a list over a window that moves and holds fewer than was agreed, as it is counted without its dates. */
    undated: z.record(z.string(), Undated).optional(),
    /** What Clay refuses now, of all that is agreed to and all that a play leaves people out by: conditions that stand together, by their keys. One of them in a filter and Clay refuses the whole filter. */
    refused: z.array(RefusedCut).optional(),
    /** Why Clay couldn't be asked that: then what was known stands. */
    unchecked: z.string().optional(),
    settled: z.object({ by: z.string(), at: z.string(), leaves: OptOutSizes.optional(), none: z.string().optional(), items: z.array(OptOutAnswer), unread: z.array(z.string()), /** What a person was asked about and has yet to answer by name. */ asked: z.array(z.string()).optional(), most: z.array(z.enum(["companies", "people"])).default([]), sameEmail: z.number().int().nonnegative().nullable().optional() }).strict().optional(),
  })
  .strict();
export type OptOuts = z.infer<typeof OptOuts>;

/** What each audience a play needs is, for this client (ORCHID-746): the whole map, which stays on this machine. gw is the only writer. */
export const AudienceMapSchema = z
  .object({
    collectedAt: z.string().min(1),
    /** The Clay workspace it was read from. */
    workspace: z.string().optional(),
    entries: z.array(AudienceMapEntry),
    /** What `never_contact` and `never_contact_companies` are made from, where the client has Audiences. */
    optOuts: OptOuts.optional(),
    setAside: z.array(z.object({ id: z.string(), name: z.string(), entityType: z.string(), count: z.number().nullable(), kind: z.string(), why: z.string(), confirmed: z.boolean().default(false) }).strict()),
    /** Audiences a person brought back after gw set them aside. */
    keep: z.array(z.string()).default([]),
    examples: z.array(AudienceMapExample).default([]),
    /** What the last read couldn't tell, in plain words. */
    unread: z.array(z.string()).default([]),
    /** The people lists that ask what somebody's company isn't, and how many people Clay links to no company: such a list never holds them. Null: it can't be told. */
    noCompany: z.object({ people: z.number().int().positive().nullable(), lists: z.array(z.string()).min(1) }).strict().optional(),
    /** When the oldest part of it was read, where that is before `collectedAt`: a yes reads only what it rests on again. */
    oldest: z.string().optional(),
    /** The fields whose values a first reading took from one that was stopped, and when those were read. A yes reads them again. */
    resumed: z.array(z.string()).optional(),
    /** Why its values aren't here, on a clone or in a file somebody edited. Then every entry is a gap, and it is never saved. */
    away: z.string().optional(),
    /** The saved audiences offered for a required entry nothing establishes. */
    choices: z.object({ key: z.string(), audiences: z.array(z.object({ id: z.string(), name: z.string(), filter: z.unknown() }).strict()) }).strict().optional(),
  })
  .strict();
export type AudienceMap = z.infer<typeof AudienceMapSchema>;
/** clients/<id>/audience-map.json, which git takes: names, types, how filters are built and counts, and no value of any field (audience-map-hidden.ts). */
export const AudienceMapKept = z.object({
  /** Which map in `.greenware/audience-maps/` is the whole one. */
  kept: z.uuid(),
  collectedAt: z.string().min(1),
  oldest: z.string().optional(),
  workspace: z.string().optional(),
  entries: z.array(
    z.object({
      key: z.string().min(1),
      title: z.string(),
      entityType: z.enum(["companies", "people"]),
      state: z.enum(["confirmed", "proposed", "gap"]),
      /** A person said there are none. Why is in the whole map; an earlier gw wrote the reason here. */
      none: z.union([z.boolean(), z.string()]).optional(),
      by: z.string().optional(),
      at: z.string().optional(),
      count: z.number().nullable().optional(),
      lists: z.array(z.object({ id: z.string().optional(), name: z.string().optional(), count: z.number().nullable(), /** What each field its filter asks about is called, by `<whose>.<id>`. */ fields: z.record(z.string(), z.string()).optional(), conditions: z.number().optional(), filter: z.unknown().optional() })).default([]),
    }),
  ),
  /** The audiences and fields that say who opted out, or may. `values`: how many a field has. */
  optOuts: z.object({ by: z.string().optional(), at: z.string().optional(), seen: z.number().default(0), items: z.array(z.object({ kind: z.string(), id: z.string(), name: z.string(), entityType: z.string(), dataType: z.string().optional(), count: z.number().nullable(), values: z.unknown().optional(), leftOut: z.boolean().default(false) })) }).optional(),
});
export type AudienceMapKept = z.infer<typeof AudienceMapKept>;
/** .greenware/spent/<client>/<id>.json: engine-signed, the ledger's own lines of a play as they were written (src/core/spent-record.ts). */
export const SpentRecord = z.object({ play: z.string().min(1), createdAt: z.string().min(1), lines: z.array(z.record(z.string(), z.unknown())), mac: z.string().optional() });

/** How a candidate audience serves a role: reuse it as saved, remix it (change its filter), or create a new one. */
export const AUDIENCE_VERDICTS = ["reuse", "remix", "new"] as const;

/**
 * One candidate for a role in `<play>/audiences.json`. Every field but `id` is derived: Research writes it, and the
 * validator recomputes it from the saved filter in workspace.json (src/core/audience-resolution.ts), so a candidate
 * can't claim a verdict, a predicate diff, a count or a rank the inventory doesn't support. `id` is null for `new`.
 */
export const AudienceCandidateSchema = z
  .object({
    id: z.string().min(1).nullable(),
    name: z.string().min(1),
    verdict: z.enum(AUDIENCE_VERDICTS),
    /** 1 = best. Ordered by verdict (reuse, remix, new), then fewer missing+extra predicates, then more standards, more plays using it, then the smallest count delta. */
    rank: z.number().int().positive(),
    /** Predicates of the target cut the candidate's filter lacks. */
    missing: z.array(z.string()),
    /** Predicates of the candidate's filter the target cut doesn't have. */
    extra: z.array(z.string()),
    count: z.number().int().nonnegative().nullable(),
    expected: z.number().int().nonnegative().nullable(),
    /** count - expected, when both are known. */
    delta: z.number().int().nullable(),
    /** `std:<key> v<n>` for each client standard whose implementation names this audience. */
    standards: z.array(z.string()),
    usedBy: z.array(z.string()),
    pinnedBy: z.array(z.string()),
  })
  .strict();
export type AudienceCandidate = z.infer<typeof AudienceCandidateSchema>;

/** One role a play needs an audience for (`source`, `suppression`, …), resolved against the client's inventory. */
export const AudienceRoleSchema = z
  .object({
    role: z.string().regex(/^[a-z][a-z0-9_-]*$/, "a role is a lowercase word like source or suppression"),
    entityType: z.string().min(1),
    /** Why this role needs no saved audience (records arrive with a webhook or CSV run). Then no target, candidates or chosen. */
    notApplicable: z.string().trim().min(1).optional(),
    /** The cut the play needs, as a saved-audience filter AST: what each candidate's filter is diffed against. */
    target: z.unknown().optional(),
    /** The target cut's size from a `search-count` DSL read; null when it couldn't be counted. */
    expected: z.number().int().nonnegative().nullable().optional(),
    candidates: z.array(AudienceCandidateSchema).default([]),
    /** The chosen candidate: an audience id, or "new". */
    chosen: z.string().min(1).optional(),
    /** Why the chosen candidate isn't rank 1 (required then). */
    reason: z.string().trim().min(1).optional(),
    /** The client's audience-map entry the choice came from. The engine writes it. */
    mapEntry: z.string().min(1).optional(),
    /** Why no entry of the client's audience map fits, when the map has some and the choice is none of them. */
    whyNotMap: z.string().trim().min(1).optional(),
  })
  .strict()
  .superRefine((r, ctx) => {
    if (r.notApplicable !== undefined) {
      if (r.target !== undefined || r.candidates.length || r.chosen !== undefined) ctx.addIssue({ code: "custom", message: `role ${r.role} is notApplicable, so it has no target, candidates or chosen` });
      return;
    }
    if (r.target === undefined) ctx.addIssue({ code: "custom", path: ["target"], message: `role ${r.role} needs its target filter AST (or notApplicable with a reason)` });
    if (r.expected === undefined) ctx.addIssue({ code: "custom", path: ["expected"], message: `role ${r.role} needs expected: the target cut's count, or null` });
    if (!r.candidates.length) ctx.addIssue({ code: "custom", path: ["candidates"], message: `role ${r.role} needs candidates` });
    if (r.chosen === undefined) ctx.addIssue({ code: "custom", path: ["chosen"], message: `role ${r.role} needs chosen: a candidate id or "new"` });
  });
export type AudienceRole = z.infer<typeof AudienceRoleSchema>;

/** `<play>/audiences.json`: Research's audience resolution, one block per role (ORCHID-418). */
export const AudienceResolutionSchema = z.object({ roles: z.array(AudienceRoleSchema).min(1), leftIn: z.array(LeftIn).optional() }).strict();
export type AudienceResolution = z.infer<typeof AudienceResolutionSchema>;

/** A name that becomes a folder or a table cell: lowercase letters, digits and dashes (benchmark plays and configurations). */
const BENCH_NAME = /^[a-z0-9][a-z0-9-]*$/;
const benchName = (what: string) => z.string().regex(BENCH_NAME, `${what} names are lowercase letters, digits and dashes, starting with a letter or digit`);

/**
 * One configuration a benchmark compares: the `models` and `agents.effort` it overrides, layered over the factory's
 * own settings. The same keys and the same unknown-key errors as factory.yaml. `{}` means "what this factory runs today".
 */
export const BenchConfiguration = configObject({
  models: settingsMap(z.string().min(1)).default({}),
  agents: configObject({ effort: settingsMap(z.enum(EFFORT_LEVELS)).default({}) }).default({ effort: {} }),
});
export type BenchConfiguration = z.infer<typeof BenchConfiguration>;

/** `<factory>/benchmarks/<suite>/suite.yaml`: the plays to replay, the stage range to measure and the configurations to compare. */
export const BenchSuite = configObject({
  schema: z.literal("greenware.bench/v1"),
  description: z.string().optional(),
  /** First measured stage: the plays replay every stage before it from their recording. An agent stage. */
  start: z.enum(AGENT_STAGES),
  /** Last measured stage, inclusive. An agent stage at or after `start` in each play's pipeline. */
  end: z.enum(AGENT_STAGES),
  /** Who plays the measured stages. `GW_RUNNER` wins. */
  runner: z.enum(["headless", "scripted"]).default("headless"),
  /** Trials per play and configuration. `--trials` wins. */
  trials: z.number().int().positive().default(1),
  plays: z
    .array(configObject({ name: benchName("Play"), recording: z.string().min(1) }))
    .min(1, "name at least one play")
    .superRefine((plays, ctx) => {
      const seen = new Set<string>();
      plays.forEach((p, i) => {
        if (seen.has(p.name)) ctx.addIssue({ code: "custom", path: [i, "name"], message: `duplicate play name "${p.name}"; each play of a suite needs its own` });
        seen.add(p.name);
      });
    }),
  configurations: z
    .record(z.string(), BenchConfiguration)
    .superRefine((all, ctx) => {
      if (!Object.keys(all).length) ctx.addIssue({ code: "custom", message: "name at least one configuration" });
      for (const name of Object.keys(all)) {
        if (!BENCH_NAME.test(name)) ctx.addIssue({ code: "custom", path: [name], message: `configuration "${name}": names are lowercase letters, digits and dashes, starting with a letter or digit` });
      }
    }),
});
export type BenchSuite = z.infer<typeof BenchSuite>;

/** `recording.yaml` in a benchmark recording folder: what a play was asked, for whom, and the twin workspace it replays against. */
export const BenchRecording = configObject({
  schema: z.literal("greenware.bench-recording/v1"),
  idea: z.string().trim().min(1),
  client: configObject({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "client ids are lowercase letters, digits and dashes"),
    name: z.string().min(1).optional(),
    domain: z.string().min(1).optional(),
  }),
  /** What Decompose reads the idea as: the pipeline `start` and `end` are checked against. */
  deliverable: Deliverable.default("workflow"),
  /** The twin workspace the trial starts in (`GW_TWIN_WORKSPACE`). */
  twin: z.enum(["seeded", "empty"]).default("seeded"),
  /** A bundled scripted scenario (fixtures/scripted/<name>) that plays the stages this folder doesn't record. */
  scenario: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/, "a scenario name is a folder under fixtures/scripted").optional(),
});
export type BenchRecording = z.infer<typeof BenchRecording>;

const benchCount = z.number().int().nonnegative();
const benchMean = z.number().nonnegative().nullable();
const benchVerdicts = z.object({ passed: benchCount, stepTested: benchCount.default(0), failed: benchCount, unverified: benchCount });
const benchCredits = z.object({ meanPerRun: benchMean, meanPerMonth: benchMean });

/** One measured stage of one configuration, summed over all of its trials. */
export const BenchStageRow = z.object({
  stage: z.enum(AGENT_STAGES),
  /** What the configuration resolves for this stage (agentSettings), so the file reads the same after factory.yaml changes. */
  model: z.string(),
  effort: z.string(),
  /** Trials of this configuration (plays x trials). */
  trials: benchCount,
  /** Trials that ran this stage at least once. */
  reached: benchCount,
  firstAttemptPass: benchCount,
  firstAttemptPassRate: benchMean,
  attempts: benchCount,
  meanAttempts: benchMean,
  /** Trials that stopped at this stage: `manual` and `blocked` are the play's status; `error` is a gate refusal or the bench's step limit. */
  ended: z.object({ manual: benchCount, blocked: benchCount, error: benchCount }),
  costUsd: z.number().nonnegative().nullable(),
  wallMs: benchCount,
  /** Build only: loops back to Build, summed and averaged over the trials that reached it. */
  buildLoops: z.object({ total: benchCount, mean: benchMean }).nullable(),
  /** Verify only: the final verification.json's verdicts, summed. */
  verdicts: benchVerdicts.nullable(),
  /** Plan (the plan's own estimate) and Build (Clay's price of the built draft): credits per run, averaged over the trials that have one. */
  credits: benchCredits.nullable(),
});
export type BenchStageRow = z.infer<typeof BenchStageRow>;

export const BenchTrial = z.object({
  play: z.string(),
  trial: z.number().int().positive(),
  /** completed: the play got past the last measured stage. failed: it stopped short. setup_failed: the recording's earlier stages didn't replay. */
  result: z.enum(["completed", "failed", "setup_failed"]),
  finalStage: z.string(),
  finalStatus: z.string(),
  message: z.string().nullable(),
  stages: z.array(
    z.object({
      stage: z.enum(AGENT_STAGES),
      attempts: benchCount,
      firstAttemptPass: z.boolean(),
      outcomes: z.array(z.string()),
      costUsd: z.number().nonnegative().nullable(),
      wallMs: benchCount,
      buildLoops: benchCount.nullable(),
      verdicts: benchVerdicts.nullable(),
      creditsPerRun: z.number().nonnegative().nullable(),
      creditsPerMonth: z.number().nonnegative().nullable(),
    }),
  ),
  /** The trial's factory, when `--keep` left it on disk. */
  keptAt: z.string().optional(),
});
export type BenchTrial = z.infer<typeof BenchTrial>;

/** `<factory>/benchmarks/<suite>/results/<timestamp>.json`. */
export const BenchResults = z.object({
  schema: z.literal("greenware.bench-results/v1"),
  suite: z.string(),
  startedAt: z.string(),
  finishedAt: z.string(),
  runner: z.enum(["headless", "scripted"]),
  start: z.enum(AGENT_STAGES),
  end: z.enum(AGENT_STAGES),
  trialsPerPlay: z.number().int().positive(),
  plays: z.array(z.string()),
  configurations: z.array(
    z.object({
      name: z.string(),
      trials: benchCount,
      completed: benchCount,
      failed: benchCount,
      setupFailed: benchCount,
      stages: z.array(BenchStageRow),
      results: z.array(BenchTrial),
    }),
  ),
});
export type BenchResults = z.infer<typeof BenchResults>;
