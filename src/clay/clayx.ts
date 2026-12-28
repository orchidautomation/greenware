import { readBack, readsAsked } from "../core/reading-progress.ts";
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { WORKBOOK_FILE } from "../core/workbook.ts";
import { clayConfigHome, clientDir, type Factory, FactoryError, PACKAGE_ROOT, PLAY_CONFIG_CODE, PLAY_CONFIG_HINT, playConfigFile, playConfigMessage } from "../core/factory.ts";
import { appendJsonl, nowIso, sha256 } from "../core/fsutil.ts";
import { canonical, keyedHash } from "../core/integrity.ts";
import { buildsFunction, type ClayClass, PIPELINE, pipelineFor, stageDef } from "../core/pipeline.ts";
import { type HeldData, type JudgedStep, type LeavingStep, ledgerPath, type LedgerResolution, type LedgerStart, readLedger, resolveCallCommand, unanswered as unansweredCall } from "../core/ledger.ts";
import { GENERATED_VALUE, hiddenArgs, hiddenInWrite, hideArgs, hidePrivate } from "../core/private-data.ts";
import { keepErrors } from "../core/private-errors.ts";
import { keepSpent, requireSpentFolder } from "../core/spent-record.ts";
import { holdsTestDataset } from "../core/trigger-plan.ts";
import { BUILD_TEST_ALLOWANCE, buildTestSpend, costOf, costShape, CREATED_SLACK_MS, creditLimit, creditsSpent, GONE, holdsNext, type MeteredRun, type PlaySpend, readMeter, recordRuns, RELIST_MS, runCost, type RunReading, type RunsListed, nextRunCost, runsThatFit, RUNS_PER_FINISHED, SETTLE_MS, SETTLED_RUN, settlesIn, since, type SpendStart, STOPPED_RUN, unfinished, UNLISTED_RUN_MS, WAITING_HOLD_MS } from "../core/meter.ts";
import { otherClientsPinning, sharedWorkspaceMessage, withoutOtherClients } from "../core/workspace-owner.ts";
import { appendEvent, loadPlay, parseRef, type PlayRef, playDir, refString } from "../core/play.ts";
import type { ClientConfig, StageId } from "../core/schemas.ts";
import { approvedAsBuilt, currentApproval, isGateApproved } from "../core/gates.ts";
import { acquireLease, clearingHint, holderName, hostName, identityFields, newRunId, refreshHeld } from "../core/lease.ts";
import { functionEvidenceHash, snapshotOf } from "../core/snapshot.ts";
import { draftFacts, type ReadJson } from "../core/draft-reach.ts";
import { type HeldCall as HeldReceipt, heldCall, isHeldTest, typedInputNames } from "./held.ts";
import { madeEventRefusal, stepsThatLeave, type TestCall as MadeTestCall } from "../core/made-guard.ts";
import { answered } from "../core/read-only-functions.ts";
import { agentTestRows, rowSources, typedByAgent } from "../core/row-source.ts";
import { roundOf, rowsNamed, sampleOf } from "../core/test-sample.ts";
import { clayPassing, errorOf, type Passing } from "../core/passing.ts";
import known from "./commands.json" with { type: "json" };
import { readClayVersion } from "./catalog.ts";
import { clayBin } from "./bin.ts";
import { type Classified, classify, isKnownCommand, subcommandsOf, suggestCommands } from "./classes.ts";
import { addPendingResource, addResource, dropPendingResource, type FactoryResource, loadResources, markResourceRetired, pendingResource, type ResourceKind, workflowScope } from "./resources.ts";
import { answerShape, type CallPart, callName, callTarget, type ClayReads, isRegistered, lookFor, madeBy, recordedBefore, recordedBy, sentCall, settledAs, stillThere, unreadWords } from "./said.ts";
import { carryOut, type Late, lateLine, notOurs } from "./answers.ts";
import { canBeMadeBy, confirmable, type Found, foundLine, likeliest, stateOf, whyNot } from "./made-by.ts";
import { holdsRecordSamples, RECORD_SAMPLE_REFUSAL, RECORD_SAMPLE_TRIGGERS, SIGNAL_EVENT_TRIGGER, signalEventCommand } from "./triggers.ts";
import { cachedSnapshots, type HeldTest, RUNS, testRefusal } from "../core/test-guard.ts";
import { type DraftHold, holdDrafts, SETTLE_S } from "../core/draft-lock.ts";
import { ClayTwin } from "./twin.ts";
import { sleepSync } from "./twin-store.ts";
import { actionTarget, isPersonAction, personActionDenial, workflowOwner } from "./actions.ts";
import { type LivePause, livePauseDenial } from "./live-pause.ts";
import { loadSetup } from "../core/setup.ts";
import { suppressionListDrift } from "../core/suppression.ts";
import { AGENT_CONFIG_FILES, BUN_PLANT_FILES, ENGINE_OWNED_PLAY_FILES, FACTORY_FILE } from "../runner/stage-policy.ts";
import { approvedSignalCreate, argsHash as signalArgsHash, readSignalClaim, signalClaimPath } from "../core/engine-signals.ts";
import { z } from "zod";

/**
 * Exit codes clayx adds on top of the Clay CLI's own (0 ok, 1 error, 2 validation, 3 auth, 4 rate limit,
 * 5 network, 6 not found). Every clayx refusal happens before Clay is called.
 */
/** Refused: the stage may not run this class, a bad argument (path, name), or not a Clay command. See error.details.retryable. */
export const EXIT_DENIED = 77;
/** The client's Clay login is unpinned, resolves to another workspace, or was rejected (expired session). */
export const EXIT_WORKSPACE = 78;
/** The play's credit budget is spent. */
export const EXIT_BUDGET = 79;
/** Twin mode only: simulated Clay doesn't model this command, so the result is unknown (not Clay's "not found"). */
export const EXIT_TWIN_UNSUPPORTED = 80;
/** The Clay CLI was still running when clayx's time limit ran out and was stopped; it may have finished in Clay. */
export const EXIT_TIMEOUT = 81;
/** The pre-call `whoami` could not be answered (rate limit, network, timeout), so the workspace is unchecked. Nothing was sent; the same call can be retried. */
export const EXIT_WORKSPACE_UNAVAILABLE = 82;

/** Exits that say Clay was unreachable or the workspace could not be confirmed, not that the caller's input was wrong. A 5xx (exit 1) and a lost login (exit 3 with a sign-in code) say so too: clayPassing reads those. */
const UNAVAILABLE_EXITS = new Set([4, 5, EXIT_WORKSPACE, EXIT_TIMEOUT, EXIT_WORKSPACE_UNAVAILABLE]);

export function isClayUnavailableExit(exitCode: number): boolean {
  return UNAVAILABLE_EXITS.has(exitCode);
}

/** A Clay call the engine made for its own checks failed for a reason outside the agent's output (rate limit, network, timeout, login, workspace check). The stage is never flawed: it waits when `passing` says what passes with time, else it blocks. */
export class ClayUnavailableError extends FactoryError {
  constructor(message: string, readonly passing: Passing | null = null) {
    super(message);
    this.name = "ClayUnavailableError";
  }
}

/** The client's pinned workspace is also pinned by another client (ORCHID-243): `gw` reports this `code` in its error line. */
export class WorkspaceSharedError extends FactoryError {
  readonly code = "workspace_shared";
}

/** Throws ClayUnavailableError when a failed call was a transport failure; returns normally for anything the caller should score as a validation problem. */
export function throwIfClayUnavailable(r: Pick<ClayCallResult, "exitCode" | "stderr" | "classified">): void {
  const passing = clayPassing(r);
  if (!passing && !isClayUnavailableExit(r.exitCode)) return;
  throw new ClayUnavailableError(`clay ${r.classified.path.join(" ")} failed (exit ${r.exitCode}): ${r.stderr.trim()}`, passing);
}

/** The CLI's own exits that mean the request was refused or never found its target: validation 2, auth 3, rate limit 4, not found 6. */
const REFUSED_EXITS = new Set([2, 3, 4, 6]);

/**
 * True when a failed call certainly changed nothing in Clay: a clayx refusal (denied, 77-80 and 82, all before Clay is
 * called) or a CLI refusal (2, 3, 4, 6). Exit 1, 5 (network) and 81 (timeout) are ambiguous: Clay may have accepted
 * the request. A write-ahead journal or claim is released on this and kept otherwise.
 */
export function definitelyNotAccepted(r: Pick<ClayCallResult, "exitCode" | "denied">): boolean {
  return r.exitCode !== 0 && (r.denied !== undefined || REFUSED_EXITS.has(r.exitCode) || (r.exitCode >= EXIT_DENIED && r.exitCode <= EXIT_TWIN_UNSUPPORTED));
}

/** Whether Clay said what was asked for doesn't exist. */
export const notFound = (r: Pick<ClayCallResult, "exitCode" | "stderr">): boolean => r.exitCode === 6 || clayErrorCode(r.stderr.trim().split("\n").at(-1) ?? "") === "not_found";

/** Whether a failed `whoami` says the login is gone. A rate limit, an outage or any other failure doesn't. */
export const loginRejected = (r: Pick<ClayCallResult, "exitCode" | "stderr">): boolean => r.exitCode === 3 || (r.exitCode !== 0 && clayErrorCode(r.stderr)?.startsWith("auth_") === true);

export interface ClayCallOptions {
  factory: Factory;
  client: ClientConfig;
  /** The stage making the call, or "human" for a person at the terminal (reads, plus [GREENWARE] segments). */
  stage: StageId | "human";
  personConfirmed?: true;
  /** Ids the person acknowledged the factory doesn't own (`gw action --acknowledge-unowned <id>`). */
  acknowledgedUnowned?: readonly string[];
  play?: PlayRef;
  mode: "live" | "twin";
  scenario?: string;
  engineSegmentSave?: true;
  /** Overrides the time limit for the Clay CLI call (default: from `--wait`, see commandTimeoutMs). */
  timeoutMs?: number;
  engineSubmission?: true;
  /** The engine having Clay draw a CSV trigger's next rows as Verify starts (old-rows.ts): `test-data add --count`, which Verify's agent may not use. */
  engineFreshRows?: true;
  /** The engine's Run search step paging the search handle it just created (only `searches query-mode run <id>`). */
  engineSearchId?: string;
  /**
   * Publish applying golive.md after Gate B: only `workflows nodes update <approved workflow> <node> --input <json>`
   * and `workflows triggers update <trigger of it> --input <json>`, only for a workflow play running Publish with a
   * current Gate B approval. In-process only: `gw clay` never sets it.
   */
  engineGoLive?: true;
  /** With engineGoLive: the edit puts a tested value back, for `gw reopen` while Publish is stopped (ORCHID-770) or for Publish itself. It may, too, when a saved opt-out list the draft holds changed since Gate B (ORCHID-803). */
  restoresTested?: true;
  /**
   * The engine creating one approved signal, paused, before Build (src/core/engine-signals.ts): only
   * `signals create` with exactly the arguments the Gate A-approved prereqs.json gives for this to-do key, for a
   * workflow play at Build whose Gate A approval covers the current artifacts, once per write-ahead claim (the nonce).
   * Never --activate, and no other signal verb. In-process only: `gw clay` never sets it.
   */
  engineSignalCreate?: { key: string; nonce: string };
  /** `gw pause` / `gw resume`: one status change of one start in the play's signed pause record (live-pause.ts). In-process only: `gw clay` never sets it. */
  livePause?: LivePause;
  /**
   * A person's consented Gate A audience update (`gw approve --gate A --update-audience <id>`), and putting the saved
   * filter back when the approval can't be recorded: only `audiences update <id> --filter <filter>` with exactly
   * these, for a workflow play waiting at Gate A, outside any stage. It is the one way to change an audience the
   * factory didn't create. In-process only: `gw clay` never sets it.
   */
  consentedAudienceUpdate?: { id: string; filter: string };
  /** How long to wait for a draft another call holds (tests set it). */
  draftWaitMs?: number;
  /** `gw clay` checked who a person's new audience filter reaches, and asked (src/core/live-lists.ts). In-process only. */
  audienceChecked?: true;
}

export type TestDataOperation = "add" | "delete" | "run";

interface HumanTestData {
  operation: TestDataOperation;
  actor: string;
  confirmed: boolean;
  /** `add --signal-event`: a digest of each submitted event's `inputs`, so the ledger records only those rows. */
  signalInputs?: string[];
}

export interface ClayCallResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  json?: unknown;
  classified: Classified;
  denied?: string;
  /** On a refused test: what the draft's steps were, for the ledger. */
  judged?: JudgedStep[];
}

export const TWIN_DIR = join(PACKAGE_ROOT, "fixtures", "twin");

export function errorEnvelope(code: string, message: string, details?: Record<string, unknown>): string {
  return `${JSON.stringify({ error: details ? { code, message, details } : { code, message } })}\n`;
}

/** What to do instead when a stage may not run a command of this class. The stages that may run it are appended from `permittedStages`. */
const CLASS_HINTS: Record<ClayClass, string> = {
  read: "reads run in every stage that talks to Clay; this one doesn't",
  sizing: "size a net-new search with a preview or query-mode create; never page through results to count them",
  segment: "describe the audience in your artifact instead",
  schema: "a person (or the Gate A setup) adds [GREENWARE] fields; list the field as a prerequisite in your artifact",
  build: "describe it in your artifact instead",
  testdata: "Build and Verify add real test rows to the play's own draft; Verify never edits the graph, so send a draft change back to Build in your fix list",
  spend: "it runs only while the play is under its hard credit limit, and only for as many rows as what was measured says fit; describe the test in your artifact instead",
  gated: "Publish handles the approved workflow after Gate B; for supported operations, ask a person to use gw action with --confirm",
  never: "Greenware never runs this; a person does it in Clay",
};

/** Stages (and "human") whose allowed classes include `cls`, in pipeline order. */
export function permittedStages(cls: ClayClass): Array<StageId | "human"> {
  const out: Array<StageId | "human"> = PIPELINE.filter((s) => s.clay.includes(cls)).map((s) => s.id);
  return allowedClasses("human").includes(cls) ? [...out, "human"] : out;
}

/** The only gated commands the Publish stage itself may run; every other gated command is a person's (gw action). */
const PUBLISH_STAGE_GATED = new Set(["workflows publish", "approvals approve"]);

/** `permittedStages` for one command: Publish's gated class covers only PUBLISH_STAGE_GATED. */
function permittedStagesFor(path: string[], cls: ClayClass): Array<StageId | "human"> {
  const stages = permittedStages(cls);
  return cls === "gated" && !PUBLISH_STAGE_GATED.has(path.join(" ")) ? stages.filter((s) => s !== "publish") : stages;
}

function classHint(cls: ClayClass, path: string[]): string {
  const stages = permittedStagesFor(path, cls);
  return cls === "read" || cls === "never" || !stages.length ? CLASS_HINTS[cls] : `${CLASS_HINTS[cls]} (stages that may run it: ${stages.join(", ")})`;
}

interface DenialDetails {
  retryable: boolean;
  hint: string;
  permittedStages?: Array<StageId | "human">;
  [extra: string]: unknown;
}

/** A refusal before Clay is called. Every one carries details an agent can act on. */
function denial(o: ClayCallOptions, classified: Classified, exitCode: number, code: string, message: string, d: DenialDetails): ClayCallResult {
  const details = {
    stage: o.stage,
    command: `clay ${classified.path.join(" ")}`.trim(),
    class: classified.cls,
    allowedClasses: classesForCall(o),
    permittedStages: permittedStagesFor(classified.path, classified.cls),
    ...d,
  };
  return { exitCode, stdout: "", stderr: errorEnvelope(code, message, details), classified, denied: message };
}

/** The longest Clay call clayx allows, whatever `--wait` asks for. */
export const MAX_CALL_TIMEOUT_MS = 600_000;
const DEFAULT_CALL_TIMEOUT_MS = 120_000;
const WAIT_MARGIN_MS = 30_000;

/**
 * Clay waits for as long as `--wait` says (a bare `--wait` waits indefinitely, a number up to 3600 s), but clayx
 * kills the call at MAX_CALL_TIMEOUT_MS. Pass Clay a wait that ends inside that limit, so it answers before the kill.
 */
export function clampWait(args: string[]): string[] {
  const maxWait = String((MAX_CALL_TIMEOUT_MS - WAIT_MARGIN_MS) / 1000);
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const inline = a.startsWith("--wait=");
    if (a !== "--wait" && !inline) {
      out.push(a);
      continue;
    }
    const next = inline ? a.slice(7) : args[i + 1];
    const bare = !inline && (next === undefined || next.startsWith("-"));
    const numeric = next !== undefined && SECONDS.test(next);
    const value = bare || (numeric && Number(next) > Number(maxWait)) ? maxWait : undefined;
    if (value === undefined) {
      out.push(a);
      continue;
    }
    if (inline) out.push(`--wait=${value}`);
    else out.push(a, value);
    if (!inline && !bare) i++;
  }
  return out;
}

/** Time limit for one Clay CLI call: 120 s, or the (clamped) `--wait <s>` plus 30 s when that is longer, never over 600 s. */
export function commandTimeoutMs(args: string[]): number {
  let wait: number | undefined;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const v = a === "--wait" ? args[i + 1] : a.startsWith("--wait=") ? a.slice(7) : undefined;
    if (v !== undefined && SECONDS.test(v)) wait = Number(v);
  }
  if (wait === undefined) return DEFAULT_CALL_TIMEOUT_MS;
  return Math.min(MAX_CALL_TIMEOUT_MS, Math.max(DEFAULT_CALL_TIMEOUT_MS, wait * 1000 + WAIT_MARGIN_MS));
}

function timeoutResult(args: string[], ms: number): { exitCode: number; stdout: string; stderr: string } {
  const cmd = `clay ${classify(args).path.join(" ")}`;
  return {
    exitCode: EXIT_TIMEOUT,
    stdout: "",
    stderr: errorEnvelope("timeout", `\`${cmd}\` was still running after ${Math.round(ms / 1000)}s and was stopped; it may have finished in Clay`, {
      timeoutSeconds: Math.round(ms / 1000),
      retryable: false,
      hint: "check what happened before running it again (e.g. `gw clay workflows runs list <workflowId>`); runs and writes are not idempotent. Long waits: `--wait <s>` raises the limit to s+30 (at most 600 s)",
    }),
  };
}

/** People at the terminal may read, save [GREENWARE] segments and add [GREENWARE] fields; the rest needs a play stage. */
export function allowedClasses(stage: StageId | "human"): ClayClass[] {
  return stage === "human" ? ["read", "segment", "schema"] : stageDef(stage).clay;
}

function classesForCall(o: ClayCallOptions): ClayClass[] {
  if (!o.play || o.stage === "human") return allowedClasses(o.stage);
  const play = loadPlay(o.factory, o.play);
  if (play.deliverable === "workflow") return allowedClasses(o.stage);
  if (play.stage !== o.stage || (play.status !== "running" && play.status !== "gate")) return [];
  return pipelineFor(play.deliverable).find((s) => s.id === o.stage)?.clay ?? [];
}

/** Every audience the factory creates is named with this prefix, so a person can tell ours from theirs. */
export const SEGMENT_PREFIX = "[GREENWARE]";

/** Audiences this factory created in the client's workspace: the only ones it may update. */
export function factoryAudiences(f: Factory, client: ClientConfig): FactoryResource[] {
  return loadResources(f, client).filter((r) => r.kind === "audience");
}

/**
 * Clay CLI flags that take no value, from 1.32.0's command definitions (1.39.0 adds none) (`--json` isn't declared there; it is
 * listed so it can't swallow a word either). `--bulk` isn't here: `routines runs get` takes it bare, `routines
 * runs start` takes a file.
 */
export const BOOLEAN_FLAGS: ReadonlySet<string> = new Set([
  "--activate", "--all", "--all-preview-rows", "--always-allow", "--archived", "--by-hand", "--check", "--clear",
  "--clear-filter", "--clear-on-node-failure", "--device", "--discard-draft", "--dry-run", "--entries-only",
  "--evaluate-current-accounts", "--from-here", "--has-clay-account", "--has-reports", "--help", "-h",
  "--include-access", "--include-agent-usage", "--include-budgets", "--include-commands", "--include-content",
  "--include-fill-rates", "--include-groups", "--include-options", "--include-system", "--include-transcript",
  "--json", "--live", "--needs-review", "--no-launch-sequences", "--nodes", "--omit-payloads", "--open",
  "--parent-only", "--published", "--replay", "--reset", "--resolve-dynamic", "--resume-paused-runs", "--verbose",
  "--version", "-v", "--with-analytics",
]);

const SECONDS = /^\d+(\.\d+)?$/;

/**
 * Split the words after the command path into flag values and positionals. A flag takes the next word unless it is
 * boolean, or is `--wait` (its seconds are optional) with no number after it.
 */
export function argParts(args: string[], pathLen: number): { flags: Map<string, string>; given: [string, string][]; positionals: string[] } {
  const parts = splitArgs(args, pathLen);
  const given = parts.flatMap((x): [string, string][] => ("flag" in x ? [[x.flag, x.value ?? ""]] : []));
  return { flags: new Map(given), given, positionals: parts.flatMap((x) => ("flag" in x ? [] : [x.word])) };
}

/** Each flag with its value (undefined when it takes none), and each other word, in the order they were given. */
function splitArgs(args: string[], pathLen: number): ({ flag: string; value?: string; raw: string[] } | { word: string })[] {
  const out: ReturnType<typeof splitArgs> = [];
  const rest = args.slice(pathLen);
  const bareBulk = args.slice(0, pathLen).join(" ") === "routines runs get";
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i]!;
    if (a.startsWith("--") && a.includes("=")) out.push({ flag: a.slice(0, a.indexOf("=")), value: a.slice(a.indexOf("=") + 1), raw: [a] });
    else if (!a.startsWith("-")) out.push({ word: a });
    else if (BOOLEAN_FLAGS.has(a) || (a === "--bulk" && bareBulk) || (a === "--wait" && !SECONDS.test(rest[i + 1] ?? ""))) out.push({ flag: a, raw: [a] });
    else out.push({ flag: a, value: rest[++i] ?? "", raw: rest.slice(i - 1, i + 1) });
  }
  return out;
}

/**
 * How a command that isn't a read takes a file on this flag (Clay CLI 1.39.0 help; test/file-once.test.ts holds it to
 * every such command): `json` takes inline JSON, a path or `-`, `path` only a path. Null when it takes no file.
 */
export function fileFlag(command: string, flag: string): "json" | "path" | null {
  if (["--input", "--inputs", "--preset", "--batch", "--output-schema"].includes(flag)) return "json";
  if (flag === "--rows") return command === "workflows test-data add" ? "json" : null;
  if (flag === "--filter") return /^(?:audiences|signals) (?:create|update)$/.test(command) ? "json" : null;
  return flag === "--file" || flag === "--bulk" ? "path" : null;
}

/** The most one inline value may hold. Linux takes 128 KiB for one word; a larger file goes to Clay on its standard input. */
const MAX_INLINE_BYTES = 100_000;

/** A call whose files were read once: the same bytes are judged here and sent to Clay, whatever the files hold later. */
interface FixedCall { args: string[]; stdin?: string }

/**
 * Reads every file this call names, once (ORCHID-752): JSON becomes the inline value, and a file Clay takes only by
 * path is copied to the factory's private folder, which no stage may read or write, until the call is `done`. A string
 * says why it can't.
 */
function readFilesOnce(args: string[], path: string[], o: ClayCallOptions, done: Done[]): FixedCall | string {
  const command = path.join(" ");
  const dir = callDir(o);
  let stdin: string | undefined;
  const out: string[] = args.slice(0, path.length);
  const parts = splitArgs(args, path.length);
  for (const x of parts) {
    if (!("flag" in x)) {
      out.push(x.word);
      continue;
    }
    const kind = x.value === undefined ? null : fileFlag(command, x.flag);
    const given = x.value?.trim() ?? "";
    let value: string | undefined;
    if (kind && given && given !== "-" && !(kind === "json" && /^[{[]/.test(given))) {
      const bytes = readOnce(resolve(dir, given), o.stage === "human" ? null : dir);
      if (!bytes) return `the file ${JSON.stringify(given.slice(0, 80))} given with ${x.flag} can't be read`;
      if (kind === "path") {
        const sent = join(o.factory.root, ".greenware", "sent");
        mkdirSync(sent, { recursive: true, mode: 0o700 });
        const copy = mkdtempSync(join(sent, "call-"));
        done.push(() => rmSync(copy, { recursive: true, force: true }));
        value = join(copy, basename(given));
        writeFileSync(value, bytes, { mode: 0o600 });
      } else {
        const text = bytes.toString("utf8").trim();
        if (!/^[{[]/.test(text)) return `the file ${JSON.stringify(given.slice(0, 80))} given with ${x.flag} doesn't hold a JSON object or list`;
        // The twin runs in this process, so nothing limits what it is given.
        if (o.mode === "twin" || Buffer.byteLength(text) <= MAX_INLINE_BYTES) value = text;
        else if (stdin !== undefined || parts.some((p) => "flag" in p && p.value?.trim() === "-")) return `more than one value of this call is too large to send on the command line (${x.flag} is one)`;
        else [stdin, value] = [text, "-"];
      }
    }
    out.push(...(value === undefined ? x.raw : [x.flag, value]));
  }
  return { args: out, ...(stdin === undefined ? {} : { stdin }) };
}

/** A regular file's bytes, read through one open file. With `inside`, null unless the file opened is in that folder. */
function readOnce(file: string, inside: string | null): Buffer | null {
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK);
    const opened = fstatSync(fd);
    if (!opened.isFile()) return null;
    if (inside) {
      // What was opened, not what the name points at now: a link swapped in after the path check leads outside.
      const real = realpathSync(file);
      const at = statSync(real);
      if (!isInside(realOrSelf(inside), real) || at.ino !== opened.ino || at.dev !== opened.dev) return null;
    }
    return readFileSync(fd);
  } catch {
    return null;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

/** Why a segment or schema command is refused, or null when it may run. */
function segmentDenial(o: ClayCallOptions, args: string[], path: string[]): string | null {
  const { flags, positionals } = argParts(args, path.length);
  const name = flags.get("--name");
  if (path[1] === "fields") {
    return name?.startsWith(SEGMENT_PREFIX) ? null : `fields the factory adds must be named "${SEGMENT_PREFIX} …" (got ${JSON.stringify(name ?? "")})`;
  }
  if (path[1] === "create" && !name?.startsWith(SEGMENT_PREFIX)) {
    return `audiences the factory creates must be named "${SEGMENT_PREFIX} …" (got ${JSON.stringify(name ?? "")})`;
  }
  if (path[1] === "update") {
    const id = positionals[0];
    const own = factoryAudiences(o.factory, o.client).find((a) => a.id === id);
    if (!id || !own) {
      return `audience ${id ?? "(none)"} was not created by this factory; only [GREENWARE] audiences it created may be updated`;
    }
    // A stage may only change its own play's audiences: another play's audiences can be the source or
    // suppression list of a published workflow that a person approved. People at the terminal may change any.
    if (o.stage !== "human" && own.play !== (o.play ? refString(o.play) : null)) {
      return `audience ${id} belongs to ${own.play ?? "no play (created by a person)"}; a stage may only update its own play's audiences`;
    }
    if (name !== undefined && !name.startsWith(SEGMENT_PREFIX)) return `a factory audience keeps its "${SEGMENT_PREFIX}" name prefix`;
    // Gate A approved these cuts and the engine recorded their filters in setup.json: a stage may not replace them.
    if (o.stage !== "human" && (flags.has("--filter") || flags.has("--clear-filter")) && o.play && Object.values(loadSetup(o.factory, o.play)?.audiences ?? {}).includes(id)) {
      return `audience ${id} is one of the saved cuts Gate A approved; a stage can't change its filter. Reject Gate A and replan to change a cut`;
    }
  }
  return null;
}

/**
 * The folder relative file arguments resolve in: a stage's play folder, whatever directory the agent's shell is in,
 * so the path rule and the Clay CLI read the same file. A person (or a stage call with no play) keeps their own.
 */
function callDir(o: ClayCallOptions): string {
  return o.play && o.stage !== "human" ? playDir(o.factory, o.play) : process.cwd();
}

/**
 * The tsconfig.json or jsconfig.json that stops this call (ORCHID-720): the Clay CLI runs on Bun, in callDir.
 * `prepare` refuses the call; `startRefusal` holds the line for the calls that reach the CLI without it (metering,
 * readbacks).
 */
const playConfigOf = (o: ClayCallOptions): string | null => playConfigFile(callDir(o));

function startRefusal(o: ClayCallOptions): { exitCode: number; stdout: string; stderr: string } | null {
  const file = playConfigOf(o);
  return file ? { exitCode: EXIT_DENIED, stdout: "", stderr: errorEnvelope(PLAY_CONFIG_CODE, playConfigMessage(file), { retryable: false, hint: PLAY_CONFIG_HINT }) } : null;
}

type Raw = { exitCode: number; stdout: string; stderr: string };

/**
 * Searches of a whole group of companies or people. Five counts at once over some 700,000 people all came back as "Internal server
 * error"; one at a time each took a few seconds and worked (seen in live Clay, ORCHID-798). So at most two go out at once.
 */
const SEARCHES = /^audiences records search-(?:count|ids)$/;
const AT_ONCE = 2;
const isSearch = (args: readonly string[]) => SEARCHES.test(args.slice(0, 3).join(" "));
/** A client has far fewer deals than companies or people, and none of the small counts read that day broke. */
const OF_DEALS = /^\s*(?:select|count)\s+from\s+(?:opportunities|deals)\b/i;
const isLarge = (args: readonly string[]) => isSearch(args) && !args.some((a, i) => (args[i - 1] === "--query" && OF_DEALS.test(a)) || (args[i - 1] === "--entity-type" && a === "deals"));
/** All other reads, whoever asked for them: parts of a client's page are read side by side, and Clay breaks more often the more go out. */
const SMALL_AT_ONCE = 6;
/**
 * Clay breaks now and then on any read when several go out together (5 of 550, four at a time), and answers the same one
 * when it is asked alone. It is asked again after each of these waits before the failure is reported.
 */
export const readRetry = { waitsMs: [1000, 3000, 6000] };
const brokeInClay = (r: Raw) => r.exitCode !== 0 && /\binternal[ _]server[ _]error\b/i.test(r.stderr);

/** The longest single argument Linux passes to a program, its end mark included. macOS counts them all together. */
const LONGEST_ARG = process.platform === "linux" ? 128 * 1024 : 900 * 1024;
/** A saved audience can hold thousands of record ids, so a filter can be megabytes. Refused here, live and simulated, with the reason: the system's own refusal reads as if Clay had failed. */
function tooLong(args: readonly string[]): Raw | null {
  const at = args.findIndex((a) => Buffer.byteLength(a) >= LONGEST_ARG);
  if (at < 0) return null;
  const what = args[at - 1]?.startsWith("--") ? `the value of ${args[at - 1]}` : /^--[\w-]+(?==)/.exec(args[at]!)?.[0] ?? "one argument";
  const size = Buffer.byteLength(args[at]!);
  return {
    exitCode: EXIT_DENIED, stdout: "",
    stderr: errorEnvelope("argument_too_long", `${what} is ${size >= 1024 * 1024 ? `${(size / 1024 / 1024).toFixed(1)} MB` : `${Math.ceil(size / 1024)} KB`}, and this computer passes a program at most ${LONGEST_ARG / 1024} KB in one argument, so Clay was not asked`, { retryable: false, hint: "ask for less at once (one audience by --audience-id, or fewer record ids)" }),
  };
}

/** How often a read whose answer didn't arrive whole is asked again. */
const CUT_OFF_READS = 2;
/**
 * Whether a call that exited 0 has no answer that can be read: Clay always answers in JSON, and Bun can lose the end of a
 * long one (10 of some 62,600 calls). A read has to answer something; what another command that prints nothing did is
 * for its caller to find out.
 */
function cutOff(args: string[], r: Raw): boolean {
  if (r.exitCode !== 0 || parseJson(r.stdout) !== undefined) return false;
  const c = classify(args);
  return !c.help && (c.cls === "read" || r.stdout.trim() !== "");
}
/** Half an answer is a call without a clear one (exit 5, as when the connection broke), never an empty list or a success. */
function wholeAnswer(args: string[], r: Raw): Raw {
  if (!cutOff(args, r)) return r;
  const c = classify(args);
  const read = c.cls === "read";
  return {
    exitCode: 5, stdout: "",
    stderr: errorEnvelope("answer_cut_off", `Clay's answer to \`clay ${c.path.join(" ")}\` didn't arrive whole, so it can't be read${read ? "" : "; the call may have gone through"}`, {
      retryable: read,
      hint: read ? "run the same command again" : "check in Clay what happened before running it again; runs and writes are not idempotent",
    }),
  };
}
const readAgain = (args: string[], r: Raw): boolean => cutOff(args, r) && classify(args).cls === "read";

function exec(args: string[], o: ClayCallOptions, timeoutMs = o.timeoutMs ?? commandTimeoutMs(args), stdin?: string): Raw {
  let raw = execOnce(args, o, timeoutMs, stdin);
  for (let i = 0; i < CUT_OFF_READS && readAgain(args, raw); i++) raw = execOnce(args, o, timeoutMs, stdin);
  if (isSearch(args)) for (const ms of readRetry.waitsMs) {
    if (!brokeInClay(raw)) break;
    sleepSync(ms);
    raw = execOnce(args, o, timeoutMs, stdin);
  }
  return wholeAnswer(args, raw);
}

function execOnce(args: string[], o: ClayCallOptions, timeoutMs: number, stdin?: string): Raw {
  const refusal = tooLong(args);
  if (refusal) return refusal;
  refreshHeld(timeoutMs);
  if (o.mode === "twin") {
    const scenario = o.scenario ?? process.env.GW_SCENARIO ?? "lookalikes";
    const simulated = new ClayTwin(o.factory.root, {
      workspaceName: `${o.client.name} (twin)`,
      configHome: clayConfigHome(o.factory, o.client),
    }).exec(args, callDir(o), scenario);
    if (simulated) return simulated;
    const path = classify(args).path;
    const key = path.join("_") || "help";
    const parts = argParts(args, path.length);
    const type = parts.flags.get("--entity-type");
    const field = parts.positionals[0];
    const scoped = type === "deals" && key === "audiences_fields_list" ? key + "_deals" :
      type === "deals" && key === "audiences_fields_list-values" && field && /^[a-zA-Z0-9_-]+$/.test(field) ? key + "_deals_" + field : null;
    // Several tables can be recorded for one scenario, each under its own id.
    const table = path[0] === "tables" && parts.positionals.length === 1 && /^t_[A-Za-z0-9]+$/.test(field ?? "") ? `${key}_${field}` : null;
    const candidates = [scenario, "default"].flatMap((name) => (scoped ? [scoped, key] : table ? [table, key] : [key]).map((file) => join(TWIN_DIR, name, "clay", file + ".json")));
    const hit = candidates.find((p) => existsSync(p));
    if (!hit) {
      return {
        exitCode: EXIT_TWIN_UNSUPPORTED,
        stdout: "",
        stderr: errorEnvelope("twin_unsupported", `simulated Clay doesn't model \`clay ${key.replace(/_/g, " ")}\`; treat the result as unknown`, {
          retryable: false,
          hint: "this is a limit of twin mode, not Clay saying the thing is missing; carry on without it and note it in your artifact",
        }),
      };
    }
    const rec = JSON.parse(readFileSync(hit, "utf8")) as { exitCode?: number; stdout?: unknown; stderr?: unknown };
    const code = rec.exitCode ?? 0;
    const out = rec.stdout === undefined ? "" : `${JSON.stringify(rec.stdout)}\n`;
    const err = rec.stderr === undefined ? "" : `${JSON.stringify(rec.stderr)}\n`;
    return { exitCode: code, stdout: out, stderr: err };
  }
  const refused = startRefusal(o);
  if (refused) return refused;
  const bin = clayBin();
  const r = spawnSync(bin, args, {
    cwd: callDir(o),
    encoding: "utf8",
    env: { ...process.env, CLAY_CONFIG_HOME: clayConfigHome(o.factory, o.client) },
    timeout: timeoutMs,
    ...(stdin === undefined ? {} : { input: stdin }),
    maxBuffer: 256 * 1024 * 1024, // records get returns up to 100 full records; Node's 1 MB default is too small
  });
  if (r.error && (r.error as NodeJS.ErrnoException).code === "ETIMEDOUT") return timeoutResult(args, timeoutMs);
  if (r.error) return { exitCode: 5, stdout: "", stderr: errorEnvelope("spawn_failed", `${bin}: ${r.error.message}`) };
  return { exitCode: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

function parseJson(text: string): unknown {
  const t = text.trim();
  if (!t) return undefined;
  try {
    return JSON.parse(t);
  } catch {
    return undefined;
  }
}

/** The `error.code` from a Clay CLI error envelope on stderr, when there is one. */
export function clayErrorCode(stderr: string): string | undefined {
  const err = parseJson(stderr) as { error?: { code?: unknown } } | undefined;
  return typeof err?.error?.code === "string" ? err.error.code : undefined;
}

function workspaceIdOf(json: unknown): string | undefined {
  if (json && typeof json === "object") {
    const ws = (json as { workspace?: { id?: unknown } }).workspace;
    if (ws && typeof ws.id === "string") return ws.id;
    if (ws && typeof ws.id === "number") return String(ws.id);
  }
  return undefined;
}

/**
 * Normalize the two Clay test-run receipt shapes used by workflow and function plays. A run with no row is still a
 * run (metering counts it), so `rowId` is null rather than dropping it.
 */
export function extractTestRuns(json: unknown): { rowId: string | null; runId: string }[] {
  if (!json || typeof json !== "object") return [];
  const value = json as {
    data?: unknown;
    runs?: unknown;
    result?: unknown;
    row?: { id?: unknown };
    run?: { id?: unknown };
    rowId?: unknown;
    workflowRunId?: unknown;
    body?: unknown;
  };
  const nested = value.result;
  const resultBody = nested && typeof nested === "object" ? (nested as { body?: unknown }).body : undefined;
  const candidates = [value.data, value.runs,
    resultBody && typeof resultBody === "object" ? (resultBody as { data?: unknown; runs?: unknown }).data : undefined,
    resultBody && typeof resultBody === "object" ? (resultBody as { runs?: unknown }).runs : undefined,
    nested && typeof nested === "object" ? (nested as { data?: unknown; runs?: unknown }).data ?? (nested as { runs?: unknown }).runs : undefined,
    value.body && typeof value.body === "object" ? (value.body as { runs?: unknown }).runs : undefined];
  const out: { rowId: string | null; runId: string }[] = [];
  for (const candidate of candidates) {
    if (!Array.isArray(candidate)) continue;
    for (const item of candidate) {
      if (!item || typeof item !== "object") continue;
      const row = item as { row?: { id?: unknown }; run?: { id?: unknown }; rowId?: unknown; workflowRunId?: unknown };
      const rowId = typeof row.rowId === "string" ? row.rowId : typeof row.row?.id === "string" ? row.row.id : null;
      const runId = typeof row.workflowRunId === "string" ? row.workflowRunId : row.run?.id;
      if (typeof runId === "string" && !out.some((r) => r.runId === runId)) out.push({ rowId, runId });
    }
  }
  return out;
}

/** Commands that exit 0 even when they fail; clayx turns their JSON verdict into a real failure. */
function falseSuccess(path: string[], json: unknown): string | null {
  const key = path.join(" ");
  if (key === "signals create" && (json as { runStatus?: unknown } | null)?.runStatus !== "Paused") {
    return "Clay did not confirm a paused signal; inspect signals list before any further action. Do not retry the create.";
  }
  if (["audiences archive", "audiences fields update", "audiences fields delete"].includes(key) && (json as { ok?: unknown } | null)?.ok !== true) {
    return "Clay did not confirm success; inspect the resource before retrying";
  }
  if (key === "workflows graph validate" && json && typeof json === "object" && (json as { valid?: unknown }).valid === false) {
    return "graph validate reported valid=false";
  }
  if (key === "workflows code test" && json && typeof json === "object" && (json as { isError?: unknown }).isError === true) {
    return "code test reported isError=true";
  }
  return null;
}

/**
 * An agent's `test-data add` with its rows checked and written again, or why it is refused. Its file was already read
 * (readFilesOnce), into the call or onto `stdin`. Rows Clay derives itself (`--count`) have nothing to check.
 */
function checkedTestRows(args: string[], stdin: string | undefined, mode: ClayCallOptions["mode"]): FixedCall & { recordIds?: number[] } | string {
  const at = args.flatMap((a, i) => (a === "--rows" || a.startsWith("--rows=") ? [i] : []));
  if (!at.length) return { args, stdin };
  if (at.length > 1) return "--rows is given more than once, so which rows Clay would add isn't clear";
  const i = at[0]!;
  const apart = args[i] === "--rows";
  const given = ((apart ? args[i + 1] : args[i]!.slice("--rows=".length)) ?? "").trim();
  if (given === "-" && stdin === undefined) return "Greenware doesn't pass standard input on to Clay, so rows from it can't be read";
  const checked = agentTestRows(given === "-" ? stdin! : given);
  if ("why" in checked) return checked.why;
  const large = mode === "live" && Buffer.byteLength(checked.rows) > MAX_INLINE_BYTES;
  return { args: [...args.slice(0, i), "--rows", large ? "-" : checked.rows, ...args.slice(i + (apart ? 2 : 1))], stdin: large ? checked.rows : undefined, recordIds: checked.ids };
}

/** The arguments the ledger keeps: a person-confirmed action logs only its command path, and inputs, filters and rows are named, not kept. */
function auditedArgs(o: ClayCallOptions, args: string[], classified: Classified): string[] {
  if (o.personConfirmed) return classified.path;
  if (classified.path.join(" ") !== "workflows test-data add") return hideArgs(args);
  return hideArgs(args.map((arg, i) =>
    args[i - 1] === "--rows" || args[i - 1] === "--input" ? "[test rows]" :
      arg.startsWith("--rows=") || arg.startsWith("--input=") ? `${arg.split("=")[0]}=[test rows]` : arg));
}

/**
 * For each input the ledger leaves out, its hash under the factory's secret, so a person can still see that the filter
 * Clay saved is the one that was counted. Not for test rows and person-confirmed actions, which never kept their input.
 */
function inputMacs(o: ClayCallOptions, args: string[], classified: Classified): { inputMacs?: Record<string, string> } {
  if (o.personConfirmed || classified.path.join(" ") === "workflows test-data add") return {};
  const macs = hiddenArgs(args).flatMap(([name, value]) => {
    const mac = keyedHash(o.factory.root, value);
    return mac ? [[name, mac]] : [];
  });
  return macs.length ? { inputMacs: Object.fromEntries(macs) } : {};
}

/** The stages whose agent changes Clay, and may send the same change again when it starts over. */
const AGENT_WRITES = new Set<string>(["build", "verify"]);
/** A call as it goes to Clay, its files read, for comparing it with an earlier one (said.ts). */
const sending = (args: string[], stdin: string | undefined, { path }: Classified) =>
  ({ path, parts: splitArgs(args, path.length) as CallPart[], stdin, isFile: (flag: string) => fileFlag(path.join(" "), flag) === "path" });

/** Reads of Clay outside the ledger, for what a recorded call left there. Another client's workspace is never read. */
export function clayReads(o: ClayCallOptions): ClayReads {
  let refused: string | undefined;
  const json = (args: string[]) => {
    refused = workspaceSharedDenial(o, classify(args))?.denied;
    if (refused) return undefined;
    const r = exec(args, o);
    const body = r.exitCode === 0 ? parseJson(r.stdout) : undefined;
    const from = workspaceIdOf(body);
    if (!from || !o.client.clayWorkspaceId || from === o.client.clayWorkspaceId) return body;
    refused = `Clay answered for workspace ${from}, and ${o.client.id}'s is ${o.client.clayWorkspaceId}. Sign ${o.client.id} in to its own: gw client login ${o.client.id}.`;
    return undefined;
  };
  return { json, rows: (args) => allPages<Record<string, unknown>>((cursor) => json([...args, ...cursor])), owned: loadResources(o.factory, o.client), refused: () => refused };
}

/**
 * The answer to a call a person recorded as already done: Clay isn't asked again (ORCHID-761). A create gives back what the
 * first one made. Null when nothing of the kind is on record, so the call goes out.
 */
function saidDone(o: ClayCallOptions, p: { runArgs: string[]; stdin?: string; classified: Classified }): { result: ClayCallResult; ids: string[] } | null {
  if (!o.play || !AGENT_WRITES.has(o.stage) || inert(p.classified) || p.classified.cls === "sizing" || (p.classified.cls === "spend" && p.classified.path[0] !== "approvals")) return null;
  const play = loadPlay(o.factory, o.play);
  const before = recordedBefore(o.factory, play, sending(p.runArgs, p.stdin, p.classified), (args, n) => splitArgs(args, n) as CallPart[]);
  if (!before) return null;
  const { call } = before;
  // A signal, a schedule or the like that Clay answered unclearly is found again, and asked about, by its pending entry.
  if (!isRegistered(call) && pendingCreate(o, call.callId)) return null;
  const name = callName(call);
  const refuse = (why: string) => ({
    result: denial(o, p.classified, EXIT_DENIED, "recorded_call_unsettled", `${recordedBy(call)} (\`${name}\`), and ${withoutOtherClients(why)}; nothing was sent`, {
      retryable: false, hint: "do not send it another way. Stop and record it as a blocker: a person looks in Clay, and gw retry then settles it before the stage starts",
    }), ids: [],
  });
  if (before.state === "unsure") return refuse("Greenware can't tell this call from that one");
  let ids = settledAs(play, call)?.ids ?? [];
  let gone = false;
  if (!isRegistered(call)) {
    // What was found when the stage started may have been removed since.
    const s = ids.length ? stillThere(o.factory, call, ids, clayReads(o)) : lookFor(o.factory, call, clayReads(o));
    if (s.state === "unread") return refuse(unreadWords(s));
    if (ids.length && s.state === "none") return refuse(`what it made (${ids.join(", ")}) is no longer in Clay. If this play still needs it, a person records that: gw client resolve-call ${o.client.id} ${call.callId} did-not-happen`);
    gone = s.state === "no-trace" && s.gone === true;
  } else if (ids.length) {
    const s = stillThere(o.factory, call, ids, clayReads(o));
    if (s.state === "unread") return refuse(unreadWords(s));
    if (s.state !== "seen") return refuse(`what it made (${ids.join(", ")}) is no longer in Clay. If this play still needs it, a person records that: gw client resolve-call ${o.client.id} ${call.callId} did-not-happen`);
  } else {
    const s = lookFor(o.factory, call, clayReads(o));
    if (s.state !== "seen") return refuse(s.state === "unread" ? unreadWords(s) : "Clay doesn't show one result that is certainly its own");
    if (!s.own && call.resolution.showed !== s.ids[0]) return refuse(`Clay shows ${s.found ? foundLine(s.found) : s.ids[0]}, which nobody has confirmed`);
    ids = s.ids;
    addResource(o.factory, o.client, madeBy(call, ids[0]!, loadResources(o.factory, o.client)));
  }
  const message = `Already done: ${recordedBy(call)}. Nothing was sent. ${gone ? `Workflow ${callTarget(call)} is no longer in Clay, so nothing of it is left: work on the workflow you have now.` : before.changed ? "This call asks for other settings than that one: read what is there and update it." : ids.length ? "Use what is there." : "Read the draft for what it made or changed."}`;
  const json = { ...answerShape(call, ids, () => clayReads(o)), alreadyDone: true, message, ...(call.resolution.note ? { note: call.resolution.note } : {}) };
  return { result: { exitCode: 0, stdout: `${JSON.stringify(json)}\n`, stderr: "", json, classified: p.classified }, ids };
}

/** Help and reads change nothing in Clay and spend nothing, so they need no write-ahead line. */
function inert(classified: Classified): boolean {
  return classified.help || classified.cls === "read";
}

/** Margin past clayx's own time limit after which a started call can no longer be running. */
const START_GRACE_MS = 60_000;
/** The longest a call with no limit of its own can run, which is also its `deadline` in the ledger. */
export const CALL_RUNS_MS = DEFAULT_CALL_TIMEOUT_MS + START_GRACE_MS;

/**
 * Write-ahead (ORCHID-239): before a call that can change Clay or spend credits reaches the CLI, the ledger gets a
 * `started` line, so a `gw` killed, crashed or timed out mid-call still leaves a record. The call's own line
 * carries the same callId; readers (src/core/ledger.ts) report a started line without one as interrupted.
 */
function writeAhead(o: ClayCallOptions, args: string[], classified: Classified, human?: HumanTestData, starts?: SpendStart, buildTest = false, recordIds?: number[], sent?: { runArgs: string[]; stdin?: string }): string {
  const callId = randomUUID();
  const ts = Date.now();
  const timeoutMs = o.timeoutMs ?? commandTimeoutMs(args);
  if (o.play) requireSpentFolder(o.factory, o.play);
  appendJsonl(ledgerPath(o.factory, o.client.id), {
    phase: "started",
    callId,
    ts: new Date(ts).toISOString(),
    play: o.play ? refString(o.play) : null,
    stage: o.stage,
    mode: o.mode,
    args: auditedArgs(o, args, classified),
    ...inputMacs(o, args, classified),
    ...(human ? { actor: human.actor, operation: human.operation } : {}),
    class: classified.cls,
    ...(starts ? { starts } : {}),
    ...(buildTest ? { buildTest } : {}),
    ...(recordIds ? { rowsChecked: true } : {}),
    ...(sent && o.play ? sentCall(o.factory.root, callId, sending(sent.runArgs, sent.stdin, classified), loadResources(o.factory, o.client).flatMap((r) => (r.pending ? [] : [r.id]))) : {}),
    pid: process.pid,
    host: hostName(),
    ...identityFields(),
    deadline: new Date(ts + timeoutMs + START_GRACE_MS).toISOString(),
  });
  if (o.play) keepSpent(o.factory, o.play);
  return callId;
}

function record(o: ClayCallOptions, args: string[], r: ClayCallResult, human?: HumanTestData, receiptJson?: unknown, callId?: string, started?: Partial<StartedRuns> & TypedRows): void {
  const testDataAdd = r.classified.path.join(" ") === "workflows test-data add";
  const actor = human ? { actor: human.actor, operation: human.operation } : {};
  const auditArgs = auditedArgs(o, args, r.classified);
  const target = o.personConfirmed ? actionTarget(r.classified.path, args)?.id : undefined;
  const created = o.personConfirmed && r.exitCode === 0 ? (r.json as { id?: unknown } | undefined)?.id : undefined;
  const response = r.json as { data?: unknown[] } | undefined;
  // The ledger's testRuns are row evidence: a run with no row (a workflow-level receipt) is counted by metering but
  // cannot be attributed to a row here.
  const rowRuns = (runs: { rowId: string | null; runId: string }[]) =>
    runs.filter((r): r is { rowId: string; runId: string } => r.rowId !== null);
  const approvalRuns = rowRuns(extractTestRuns(receiptJson));
  const receiptRuns = approvalRuns.length ? approvalRuns : rowRuns(extractTestRuns(r.json));
  const confirmation = o.consentedAudienceUpdate ? { confirmedBy: userInfo().username, targetId: o.consentedAudienceUpdate.id } : o.livePause ? { confirmedBy: userInfo().username } : o.personConfirmed ? {
    confirmedBy: userInfo().username,
    ...(target ? { targetId: target } : {}),
    ...(typeof created === "string" ? { createdId: created } : {}),
    // Under the factory's secret: events.jsonl is committed, and a short input can be guessed from a plain hash.
    argumentHash: keyedHash(o.factory.root, JSON.stringify(args)),
  } : {};
  const testRuns = (o.stage === "verify" || human?.operation === "run") && !r.classified.help && r.exitCode === 0
    ? receiptRuns
    : [];
  const functionTest = r.classified.path.join(" ") === "workflows test-data run" && !r.classified.help && o.stage === "verify" &&
    o.play && buildsFunction(loadPlay(o.factory, o.play).deliverable);
  const datasetRun = functionTest && r.exitCode === 0
    ? z.object({ trigger: z.object({ id: z.string() }), data: z.array(z.object({ row: z.object({ id: z.string() }), run: z.object({ id: z.string() }) })), failedRows: z.array(z.unknown()).max(0) }).safeParse(r.json)
    : undefined;
  const heldTest = functionTest && r.exitCode === 1 ? heldApproval(r.stderr) : undefined;
  // Only a line that keeps the call's arguments can say later what the request holds.
  const heldRequest = r.exitCode !== 0 && !o.personConfirmed && !r.classified.help ? heldApproval(r.stderr) : undefined;
  const heldInputs = heldRequest ? typedInputNames(args) : undefined;
  const signal = human ? signalRowEvidence(o, args, r, human) : {};
  const code = r.exitCode === 0 ? undefined : errorOf(r.stderr).code;
  const passing = clayPassing(r);
  const entry = {
    ts: nowIso(),
    ...(callId ? { callId } : {}),
    play: o.play ? refString(o.play) : null,
    stage: o.stage,
    mode: o.mode,
    args: auditArgs,
    ...inputMacs(o, args, r.classified),
    ...actor,
    ...confirmation,
    class: r.classified.cls,
    exitCode: r.exitCode,
    denied: r.denied === undefined ? null : hidePrivate(r.denied),
    ...(code ? { code } : {}),
    ...(passing ? { passing } : {}),
    ...(r.judged ? { judged: r.judged } : {}),
    ...started,
    ...(functionTest ? (datasetRun?.success ? { testRuns: datasetRun.data.data.map(({ row, run }) => ({ triggerId: datasetRun.data.trigger.id, rowId: row.id, runId: run.id })) } : {}) : testRuns.length ? { testRuns } : {}),
    ...(o.stage === "build" && testDataAdd && !r.classified.help && r.exitCode === 0 && Array.isArray(response?.data) && response.data.some((row) => row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string") ? { changedRows: true } : {}),
    ...(heldTest ? { heldTestId: heldTest } : {}),
    ...(callId && r.exitCode !== 0 && !definitelyNotAccepted(r) ? { unanswered: mayStillLand(r) } : {}),
    ...(o.stage === "publish" && r.exitCode === 0 && r.classified.path.join(" ") === "approvals approve" && refusedOnApproval((r.json as { result?: unknown } | undefined)?.result) ? { refused: true } : {}),
    ...(heldRequest ? { heldRequest, ...(heldInputs ? { heldInputs } : {}) } : {}),
    ...signal,
  };
  // A signal add that Clay accepted but whose rows can't be identified would otherwise fail silently at Verify.
  if (r.exitCode === 0 && signal.signalRows?.length === 0) {
    r.stderr += "Warning: Clay's answer lists none of the events you sent, so Verify won't count these rows. Report it with `gw version`.\n";
  }
  appendJsonl(ledgerPath(o.factory, o.client.id), entry);
  if (o.play) {
    if (callId) keepSpent(o.factory, o.play);
    appendEvent(o.factory, o.play, "clay.call", { args: auditArgs, ...actor, ...confirmation, ...(human ? { stage: "human" } : {}), class: r.classified.cls, exitCode: r.exitCode, denied: r.denied && withoutOtherClients(r.denied) }, o.stage === "human" ? undefined : o.stage);
  }
}

/**
 * Whether a play-relative path is one no Clay command may write: the engine's own records, what Bun, Claude Code or gw
 * itself load from the play folder, the person's answers, and the context snapshot the stage is validated against. The
 * same files stageDisallowedTools denies to a stage's Edit tool. Case and compatibility forms are folded, as a
 * macOS folder folds them (`STATE.JSON` and `bun\uFB01g.toml` name the same files).
 */
function protectedInPlay(rel: string): boolean {
  const path = rel.split(sep).join("/").normalize("NFKC").toLowerCase();
  const parts = path.split("/");
  const name = parts.at(-1)!;
  const under = (pattern: string) => {
    const p = pattern.toLowerCase();
    if (!p.endsWith("/**")) return path === p;
    const dir = p.slice(0, -3);
    return path === dir || path.startsWith(`${dir}/`);
  };
  const planted = [...BUN_PLANT_FILES, FACTORY_FILE].some((pattern) => {
    const p = pattern.toLowerCase();
    if (p.endsWith("/**")) return parts.includes(p.slice(0, -3));
    return p.endsWith(".*") ? name.startsWith(p.slice(0, -1)) : name === p;
  });
  return planted || [...ENGINE_OWNED_PLAY_FILES, ...AGENT_CONFIG_FILES, ".greenware/**", "questions.json", "breakdown.json", WORKBOOK_FILE].some(under) ||
    /^questions-round-.*\.json$/.test(path);
}

/** Where writing `value` from `root` would land, following symlinks; null when a link's target can't be resolved. */
function writeTarget(root: string, value: string): string | null {
  let at = root;
  for (const part of relative(root, resolve(root, value)).split(sep)) {
    at = join(at, part);
    let link = false;
    try {
      link = lstatSync(at).isSymbolicLink();
    } catch {
      continue; // not there yet: the write would create it
    }
    if (!link) continue;
    try {
      at = realpathSync(at);
    } catch {
      return null;
    }
  }
  return at;
}

/** The first `--output` value that would write outside `cwd` or over a protected play file. */
function protectedOutput(args: string[], cwd: string): string | null {
  const root = realOrSelf(cwd);
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const value = a === "--output" ? args[i + 1] : a.startsWith("--output=") ? a.slice(9) : undefined;
    if (value === undefined) continue;
    for (const v of [value, value.trim()]) {
      const target = writeTarget(root, v);
      if (target === null || !isInside(root, target) || protectedInPlay(relative(root, target))) return value;
    }
  }
  return null;
}

/** The approval request id of a call Clay held for approval. */
function heldApproval(stderr: string): string | undefined {
  const held = z.object({
    error: z.object({ code: z.literal("approval_required"), details: z.object({ actionApprovalRequestId: z.string().regex(/^aar_[A-Za-z0-9]+$/) }) }),
  }).safeParse(parseJson(stderr));
  return held.success ? held.data.error.details.actionApprovalRequestId : undefined;
}

/** What Clay answered to an approved request it then refused to run (a 4xx in the request's `result`), as a failed call says it; null when it ran, or doesn't say. */
export function refusedOnApproval(result: unknown): { exitCode: number; stderr: string } | null {
  const r = z.object({ status: z.number().min(400).max(499).refine((s) => s !== 408), body: z.unknown() }).safeParse(result);
  if (!r.success) return null;
  const error = z.object({ error: z.object({ code: z.string().optional(), message: z.string() }).loose() }).safeParse(r.data.body);
  // 400 and 422 are what the CLI answers as exit 2; any other refusal isn't about the request itself.
  const invalid = r.data.status === 400 || r.data.status === 422;
  const said = error.success ? error.data.error : { message: typeof r.data.body === "string" && r.data.body.trim() ? r.data.body.trim().slice(0, 400) : `Clay answered ${r.data.status} and gave no reason` };
  return { exitCode: invalid ? 2 : 3, stderr: JSON.stringify({ error: { ...said, code: said.code ?? (invalid ? "validation_error" : `http_${r.data.status}`) } }) };
}

const AddedRows = z.object({ data: z.array(z.object({ id: z.string(), inputs: z.unknown() })) });

const inputsDigest = (inputs: unknown) => sha256([canonical(inputs ?? null)]);

/** The returned rows that are the submitted events: a row whose `inputs` match none of them is never counted. */
function submittedRowIds(rows: z.infer<typeof AddedRows>["data"], digests: readonly string[]): string[] {
  const submitted = new Set(digests);
  return rows.filter((row) => submitted.has(inputsDigest(row.inputs))).map((row) => row.id);
}

/**
 * What a person's signal-event add leaves in the ledger (GitHub #196): the ids of the rows it added, which Verify
 * counts as real, or the approval request Clay held it on, so that approving it records the ids then. Only a
 * `stage: "human"` line carries either, and a stage agent cannot write one.
 */
function signalRowEvidence(o: ClayCallOptions, args: string[], r: ClayCallResult, human: HumanTestData): { signalRows?: string[]; personRows?: string[]; heldSignalAdd?: string; heldSignalInputs?: string[] } {
  if (r.classified.help || !o.play) return {};
  const command = r.classified.path.join(" ");
  if (human.signalInputs && command === "workflows test-data add") {
    const held = r.exitCode !== 0 ? heldApproval(r.stderr) : undefined;
    if (held) return { heldSignalAdd: held, heldSignalInputs: human.signalInputs };
    const added = r.exitCode === 0 ? AddedRows.safeParse(r.json) : undefined;
    return added?.success ? { signalRows: submittedRowIds(added.data.data, human.signalInputs) } : {};
  }
  if (human.operation === "add" && command === "workflows test-data add") {
    const added = r.exitCode === 0 ? AddedRows.safeParse(r.json) : undefined;
    return added?.success ? { personRows: added.data.data.map((x) => x.id) } : {};
  }
  const id = args[2];
  if (command !== "approvals approve" || r.exitCode !== 0 || !id) return {};
  const ref = refString(o.play);
  const held = readLedger(o.factory, o.client.id).calls.find((c) => c.play === ref && c.stage === "human" && c.heldSignalAdd === id);
  if (!held) return {};
  const added = z.object({ result: z.object({ body: AddedRows }) }).safeParse(r.json);
  return { signalRows: added.success ? submittedRowIds(added.data.result.body.data, held.heldSignalInputs ?? []) : [] };
}

/**
 * First argument value that is, or resolves to, a path outside `cwd` (inline JSON and plain words pass), or an
 * `--output` that would overwrite a protected play file.
 */
export function unsafePathArg(args: string[], cwd: string): string | null {
  const root = realOrSelf(cwd);
  for (const a of args) {
    const values = a.startsWith("--") && a.includes("=") ? [a.slice(a.indexOf("=") + 1)] : a.startsWith("-") ? [] : [a];
    for (const v of values) {
      const t = v.trim();
      if (!t || t.startsWith("{") || t.startsWith("[")) continue;
      if (t.startsWith("/") || t.startsWith("~") || /(^|[\\/])\.\.([\\/]|$)/.test(t)) return v;
      const p = resolve(cwd, t);
      if (existsSync(p) && !isInside(root, realOrSelf(p))) return v; // e.g. a symlink out of the play folder
    }
  }
  return protectedOutput(args, cwd);
}

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function isInside(root: string, p: string): boolean {
  const rel = relative(root, p);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * Whether a `workflows triggers update` would change a trigger's status: `--resume-paused-runs`, or any
 * `--input` naming `status`. Every occurrence is inspected (commander applies the last repeated option, so
 * looking only at the first would let a second `--input` smuggle one past). Inline JSON is read as-is; a file
 * resolves in the call folder (the play folder for a stage). Stdin (`-`) can't be read before Clay, so it fails
 * closed.
 */
function triggerUpdateChangesStatus(args: string[], cwd: string): boolean {
  if (args.some((a) => a === "--resume-paused-runs" || a.startsWith("--resume-paused-runs="))) return true;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const raw = a === "--input" ? args[i + 1] : a.startsWith("--input=") ? a.slice(8) : undefined;
    if (raw === undefined) continue;
    const t = raw.trim();
    if (!t) continue;
    if (t === "-") return true;
    let body: unknown;
    try {
      body = JSON.parse(/^[{[]/.test(t) ? t : readFileSync(isAbsolute(t) ? t : resolve(cwd, t), "utf8"));
    } catch {
      continue;
    }
    if (body && typeof body === "object" && !Array.isArray(body) && Object.hasOwn(body, "status")) return true;
  }
  return false;
}

/** Metering is bookkeeping: it may never hold a command up for long. Unmetered runs carry over to the next call. */
export const METER_DEADLINE_MS = 30_000;
const METER_CALL_TIMEOUT_MS = 15_000;
/** The most spent on reads nothing waits for: a finished run's second one, and what a person's run cost. */
const CONFIRM_DEADLINE_MS = 10_000;
/** How long to wait before each repeat of a failed metering read. */
const METER_RETRY_MS = [250, 750];
/** Answers that stay the same however often it is asked: what the client's Clay plan or simulated Clay doesn't have. */
const NEVER_ANSWERS = new Set(["plan_upgrade_required", "twin_unsupported"]);

/**
 * Clay's own standing answer to a failed read, as a short text: there is no such thing, not on this plan, not for this
 * login. Undefined when it only failed: no connection, no time, too many requests, an expired login.
 */
const clayNo = (r: Pick<ClayCallResult, "exitCode" | "stderr">): string | undefined => {
  const code = clayErrorCode(r.stderr) ?? "";
  return NEVER_ANSWERS.has(code) || code === "auth_forbidden" ? `not shown: ${code}` : r.exitCode === 6 ? "not shown: not_found" : undefined;
};

/** What a read of the draft found (ReadJson): the answer, Clay's own no as a text, undefined when it couldn't be read. */
export const answerOf = (r: Pick<ClayCallResult, "exitCode" | "stderr" | "json">): unknown => (r.exitCode === 0 ? (r.json && typeof r.json === "object" ? answered([], r.json) : undefined) : clayNo(r));

/**
 * A metering read. A busy or unreachable Clay is asked again before the agent sees an error. Undefined when it still
 * fails, null when Clay says there is no such thing.
 */
function meterRead(args: string[], o: ClayCallOptions, deadline: number, asked?: { no?: string }): unknown {
  for (let i = 0; ; i++) {
    const timeout = Math.min(METER_CALL_TIMEOUT_MS, deadline - Date.now());
    if (timeout <= 0) return undefined;
    const r = exec(args, o, timeout);
    const json = r.exitCode === 0 ? parseJson(r.stdout) : undefined;
    if (json && typeof json === "object" && (!asked || answered(args, json) !== undefined)) return json;
    if (asked) asked.no = r.exitCode === 0 ? undefined : clayNo(r);
    if (r.exitCode === 6) return null;
    const wait = METER_RETRY_MS[i];
    // An invalid or unauthorized request answers the same every time.
    if (wait === undefined || [2, 3].includes(r.exitCode) || NEVER_ANSWERS.has(clayErrorCode(r.stderr) ?? "")) return undefined;
    sleepSync(wait);
  }
}

/**
 * Reads what the play's runs in one workflow have cost (before spend commands), so an agent that never polls is still
 * charged, and so is a run nobody saw start. Whose each run is, readMeter works out. False when Clay couldn't be read.
 * Reads that nothing waits for go in `spare`. Only runs newer than the ones already seen are listed, by Clay's clock.
 */
function meterWorkflow(o: ClayCallOptions, wf: string, deadline: number, spare: MeteredRun[]): boolean {
  if (!o.play) return true;
  const ref = o.play;
  const read = () => readMeter(o.factory, ref, o.mode);
  const before = read();
  const counted = new Set(loadPlay(o.factory, ref).spend.countedRuns);
  const listed = new Set<string>();
  let at: Omit<RunsListed, "workflowId"> = before.listed.get(wf) ?? {};
  let resumed = at.cursor !== undefined;
  for (;;) {
    const asked = Date.now();
    const page = meterRead(["workflows", "runs", "list", wf, "--limit", "100",
      ...(at.through ? ["--created-after", new Date(at.through - RELIST_MS).toISOString()] : []), ...(at.cursor ? ["--cursor", at.cursor] : [])], o, deadline) as
      | { data?: Array<{ runId?: string; status?: string; createdAt?: string }>; cursor?: string } | null | undefined;
    if (page === null) break; // The workflow was deleted: what the play started in it is read run by run below.
    if (!Array.isArray(page?.data)) {
      if (!resumed || listed.size || Date.now() >= deadline) return false;
      // Clay no longer takes the saved place: start over.
      [resumed, at] = [false, { through: at.through }];
      continue;
    }
    const { runs } = read();
    const seen = page.data.flatMap(({ runId, status = "unknown", createdAt }) => {
      const known = runs.get(runId ?? "");
      // A run counted before the ledger kept costs is settled.
      if (!runId || (counted.has(runId) && !known)) return [];
      return [{ runId, workflowId: wf, status, createdAt: Date.parse(createdAt ?? "") || undefined }];
    });
    for (const { runId } of seen) listed.add(runId);
    const newest = Math.max(at.newest ?? at.through ?? 0, ...seen.map((r) => r.createdAt ?? 0)) || undefined;
    // What was there before the play's first call can't be the play's, so then only its newest runs matter: the ones a
    // later list could take for that call's.
    const oldest = Date.parse(page.data.at(-1)?.createdAt ?? "") || Infinity;
    const more = (before.called.has(wf) || oldest >= (newest ?? 0) - CREATED_SLACK_MS) && page.cursor && page.cursor !== at.cursor;
    at = more ? { ...at, cursor: page.cursor, newest } : { through: newest };
    recordRuns(o.factory, ref, o.mode, asked, seen, { workflowId: wf, ...at });
    if (more) continue;
    if (!resumed) break;
    // That was the rest of an earlier list. Newer runs come next.
    resumed = false;
  }
  let readable = true;
  for (const run of read().runs.values()) {
    if (run.workflowId !== wf || run.final || run.status === GONE) continue;
    const known = listed.has(run.runId);
    const settled = SETTLED_RUN.includes(run.status);
    if (!run.kind) {
      if (settled || !known) spare.push(known ? run : { ...run, status: GONE });
    } else if (settled && costOf(run.cost) > 0 && !run.stale) {
      if (since(run.settledAt!) >= SETTLE_MS) spare.unshift(run);
    } else if (!known || !unfinished(run) || ["waiting", "unknown"].includes(run.status)) {
      // The list doesn't say what a run has cost: one that waits is read too, so that spending more shows as a change.
      const isNew = unfinished(run) && since(run.seenAt) < UNLISTED_RUN_MS;
      if (!meterRunById(o, { ...run, status: known || isNew ? run.status : GONE }, deadline)) readable = false;
    }
  }
  return readable;
}

/**
 * Reads one run and records it. When Clay no longer has it, or shows something that isn't a run, `run` stands as given,
 * with the cost it was last seen at. False when Clay couldn't be read.
 */
function meterRunById(o: ClayCallOptions, run: Pick<MeteredRun, "runId" | "workflowId" | "status">, deadline: number): boolean {
  const asked = Date.now();
  const detail = meterRead(["workflows", "runs", "get", run.runId], o, deadline);
  if (detail === undefined || !o.play) return false;
  if (meterRun(o, detail, new Set([run.workflowId]), asked)) return true;
  const { runId, workflowId, status } = run;
  const known = readMeter(o.factory, o.play, o.mode).runs.get(runId);
  // With nothing left to read, a figure Clay gave for a finished run stands.
  const final = SETTLED_RUN.includes(status) && costOf(known?.cost ?? null) > 0 && known?.settledAt !== undefined && since(known.settledAt) >= SETTLE_MS;
  recordRuns(o.factory, o.play, o.mode, asked, [{ runId, workflowId, status, ...(final ? { final } : {}) }]);
  return true;
}

/**
 * Records in the ledger what Clay, asked at `asked`, says a run of this play cost, whenever its status or cost changes.
 * A figure asked for SETTLE_MS or more after the run finished is final. Returns what was read, or null when the answer
 * isn't one of the play's runs.
 */
function meterRun(o: ClayCallOptions, json: unknown, owned: ReadonlySet<string>, asked: number): RunReading & { status: string } | null {
  if (!o.play || !json || typeof json !== "object") return null;
  const ws = workspaceIdOf(json);
  if (ws && ws !== o.client.clayWorkspaceId) return null;
  const r = json as { runId?: string; workflow?: { id?: string }; status?: string; dataCreditsUsed?: unknown; actionCreditsUsed?: unknown };
  if (!r.runId || !r.workflow?.id || !owned.has(r.workflow.id)) return null;
  const known = readMeter(o.factory, o.play, o.mode).runs.get(r.runId);
  const cost = runCost(r);
  const status = r.status ?? "unknown";
  // Nothing depends on a person's run, so it is read once.
  const final = SETTLED_RUN.includes(status) && (known?.kind ? cost !== null && known.settledAt !== undefined && since(known.settledAt) - (Date.now() - asked) >= SETTLE_MS : known !== undefined);
  const run = { runId: r.runId, workflowId: r.workflow.id, status, ...(cost ? { cost } : {}), ...(final ? { final } : {}) };
  // v0.20.1 counted it, and kept what it cost only in the play's state.
  if (known || !loadPlay(o.factory, o.play).spend.countedRuns.includes(run.runId)) recordRuns(o.factory, o.play, o.mode, asked, [run]);
  return run;
}

/**
 * Once what Clay reports for the play reaches its limit, pauses the runs that are still going: only ones Clay named in
 * answer to a guarded call, and only for the stages that test and a person's test run, so reading a client's production
 * run never changes it. A pause Clay refuses isn't tried again: the run finishes, and nothing new can start either way.
 * Returns the ids it paused.
 */
function pauseOverLimit(o: ClayCallOptions, human?: HumanTestData): string[] {
  if (!o.play || !(human || o.stage === "build" || o.stage === "verify")) return [];
  const play = loadPlay(o.factory, o.play);
  const cap = creditLimit(o.factory, play);
  const meter = readMeter(o.factory, o.play, o.mode);
  const { total, assumed } = creditsSpent(meter, play.spend, o.factory.config.maxCreditsPerPlay);
  const spent = total - assumed;
  const owned = workflowScope(o.factory, o.client, o.play).ids;
  const going = [...meter.runs.values()].filter((r) => r.kind && !r.found && unfinished(r) && !r.pauseRefused && owned.has(r.workflowId));
  if (spent < cap || !going.length) return [];
  // A write: the login is confirmed first, as for every other one.
  const who = workspaceIdOf(parseJson(exec(["whoami"], o, METER_CALL_TIMEOUT_MS).stdout));
  if (!o.client.clayWorkspaceId || who !== o.client.clayWorkspaceId) return [];
  const paused: string[] = [];
  const deadline = Date.now() + METER_DEADLINE_MS;
  for (const { runId, workflowId } of going) {
    if (Date.now() >= deadline) break;
    const args = ["workflows", "runs", "pause", workflowId, runId];
    const classified = classify(args);
    const callId = writeAhead(o, args, classified);
    const asked = Date.now();
    const raw = exec(args, o, METER_CALL_TIMEOUT_MS);
    record(o, args, { ...raw, json: parseJson(raw.stdout), classified }, undefined, undefined, callId);
    const done = raw.exitCode === 0;
    if (done) paused.push(runId);
    recordRuns(o.factory, o.play, o.mode, asked, [{ runId, workflowId, ...(done ? { status: "paused" } : { pauseRefused: true as const }) }]);
  }
  appendEvent(o.factory, o.play, "note", {
    message: `metered spend reached ${round(spent)} of ${cap} credits with ${going.length} run${going.length === 1 ? "" : "s"} unfinished; paused ${paused.length ? paused.join(", ") : "none (Clay refused)"}`,
  }, o.stage === "human" ? undefined : o.stage);
  return paused;
}

const round = (n: number) => Math.round(n * 10) / 10;

/** How often a wait on a run stops to read what it has cost. */
const WATCH_SLICE_S = 15;

/**
 * `runs get <run> --wait N` on the play's own run, waited out in slices: after each one the run is metered, and the
 * play's unfinished runs are paused if its spend has reached the limit. The answer is Clay's last one.
 */
function watchRun(args: string[], o: ClayCallOptions, human?: HumanTestData): { exitCode: number; stdout: string; stderr: string } {
  // Clay takes the last `--wait` of several, so only that one is waited out, and none of the others is passed on.
  const path = ["workflows", "runs", "get"];
  const { flags, given, positionals } = argParts(args, path.length);
  const seconds = Number(flags.get("--wait"));
  const rest = [...path, ...positionals, ...given.flatMap(([flag, value]) => (flag === "--wait" ? [] : value ? [flag, value] : [flag]))];
  if (!Number.isFinite(seconds) || seconds <= WATCH_SLICE_S) return exec(args, o);
  const owned = workflowScope(o.factory, o.client, o.play).ids;
  const deadline = Date.now() + seconds * 1000;
  for (let left = seconds; ; left = Math.ceil((deadline - Date.now()) / 1000)) {
    const slice = Math.max(1, Math.min(WATCH_SLICE_S, left));
    const started = Date.now();
    const raw = exec([...rest, "--wait", String(slice)], o);
    if (raw.exitCode !== 0) return raw;
    const run = meterRun(o, parseJson(raw.stdout), owned, started);
    if (!run || STOPPED_RUN.includes(run.status)) return raw;
    if (pauseOverLimit(o, human).includes(run.runId)) return exec(rest, o);
    // Clay answers early when a node waits for a person, so waiting on would only spin.
    if (left <= WATCH_SLICE_S || Date.now() - started < (slice * 1000) / 2) return raw;
  }
}

/** The flags a function Verify's bounded `test-data run` may carry: the rows and trigger, and what only shapes the answer. */
const BOUNDED_TEST_FLAGS = new Set(["--rows", "--trigger", "--wait", "--nodes", "--verbose", "--node-id"]);

const BUILD_TESTS = new Set(["workflows nodes test", "workflows code test"]);
const PERSON_CONFIRMATION = new Set([
  "workflows nodes delete", "workflows triggers delete", "workflows triggers csv remove",
  "workflows groups delete", "workflows groups remove-nodes", "workflows views delete",
  "workflows snapshots restore", "workflows test-data delete", "workflows runs bulk stop",
]);

/** What a stage's `runs bulk pause` may carry: runs by id, never a filter. */
const BULK_PAUSE_FLAGS = new Set(["--run-id", "--dry-run", "--submission-id", "--intent"]);

/** Spend-class commands that only stop runs. */
/** Whether this call starts runs or otherwise spends (an approval performs what Clay held). Stopping a run doesn't. */
export function startsRuns(args: string[]): boolean {
  const c = classify(args);
  const command = c.path.join(" ");
  return !c.help && (c.cls === "spend" ? !STOPS_RUNS.has(command) : command === "approvals approve");
}

const STOPS_RUNS = new Set(["workflows runs pause", "workflows runs bulk pause", "workflows runs bulk stop"]);

/** Ends what a call holds. `unclear`: it may still reach Clay (`mayStillLand`). */
type Done = (unclear?: boolean) => void;
type Prepared = { denied: ClayCallResult } | {
  classified: Classified; expected: string | null; runArgs: string[]; workflowId?: string; buildTest: boolean;
  /** What the call is about to start, for the ledger's write-ahead line. Set when it starts runs. */
  starts?: SpendStart;
  /** A file too large for the command line, read once. */
  stdin?: string;
  /** Lets go of what the call holds while it is sent: its drafts, and copies of its files. */
  done: Done;
  /** An agent's own test rows were read: the Audiences records they name. */
  recordIds?: number[];
};

/** How long a passed workspace check is trusted for reads in this process (writes always re-check). */
export const WORKSPACE_CHECK_TTL_MS = 60_000;
const workspaceChecks = new Map<string, number>();

/**
 * Passed workspace checks are shared across processes too: every agent `gw clay` call is its own process,
 * so an in-memory cache alone never hits. The file lives in the factory's private .greenware folder (stage
 * agents can't read or write it) and only ever shortens reads; any non-read still checks the login.
 */
function checkCacheFile(f: Factory, key: string): string {
  return join(f.root, ".greenware", "cache", `whoami-${createHash("sha256").update(key).digest("hex").slice(0, 16)}`);
}

function lastWorkspaceCheck(f: Factory, key: string): number {
  const mem = workspaceChecks.get(key) ?? 0;
  if (mem) return mem;
  try {
    const at = Number(readFileSync(checkCacheFile(f, key), "utf8"));
    return Number.isFinite(at) ? at : 0;
  } catch {
    return 0;
  }
}

function rememberWorkspaceCheck(f: Factory, key: string): void {
  const now = Date.now();
  workspaceChecks.set(key, now);
  try {
    mkdirSync(join(f.root, ".greenware", "cache"), { recursive: true, mode: 0o700 });
    writeFileSync(checkCacheFile(f, key), String(now), { mode: 0o600 });
  } catch {}
}

function forgetWorkspaceCheck(f: Factory, key: string): void {
  workspaceChecks.delete(key);
  rmSync(checkCacheFile(f, key), { force: true });
}

/** Clay approval actions a Verify stage may approve: test runs of its own draft. Never publish or launch. */
export const TEST_RUN_ACTIONS = new Set([
  "workflows.test-data.run",
  "workflows.runs.test",
  "workflows.run",
  "workflows.nodes.test",
  "workflows.code.test",
  "workflows.actions.test",
]);
/** Those that run one step, not the whole draft. So does any of them that names a node to start from. */
const PART_ACTIONS = new Set(["workflows.nodes.test", "workflows.code.test", "workflows.actions.test"]);

/** How many runs a held test request will start, from what Clay says it holds (undefined when it doesn't say, or it is unbounded). */
function heldRunCount(input: Record<string, unknown> | undefined): number | undefined {
  if (!input || input.all === true) return undefined;
  for (const key of ["rowIds", "rows", "recordIds"]) {
    const v = input[key];
    if (Array.isArray(v)) return v.length;
    if (typeof v === "string" && v.trim()) return v.split(",").filter(Boolean).length;
  }
  if (Array.isArray(input.inputs)) return input.inputs.length;
  if (typeof input.limit === "number" && Number.isInteger(input.limit) && input.limit > 0) return input.limit;
  return undefined;
}

/**
 * The two forms of a held single-node test: the key that names its node, and every key the request may hold. A held
 * downstream test (Clay CLI 1.32 --from-here) isn't one node's run, so any other key makes it something else.
 */
export const SINGLE_NODE_TESTS: Readonly<Record<string, { node: string; keys: readonly string[] }>> = {
  "workflows.run": { node: "startingNodeId", keys: ["inputs", "startingNodeId", "preserveSuppliedInputs", "sourceRunId", "seedSourceContext"] },
  "workflows.nodes.test": { node: "nodeId", keys: ["nodeId", "inputs", "sourceRunId"] },
};

/**
 * Clay asks for approval before a test run spends credits. Only a person decides that hold
 * (`gw test-data <client>/<play> run --approve <aar_id>`), and it is priced against the play's credit ceiling
 * like any other spend. Build may approve its own pending single-node test (inside its small allowance).
 * Anything else stays gated. `--always-allow` (a standing rule) is never allowed.
 */
function resolveApproval(o: ClayCallOptions, args: string[], own: ReturnType<typeof workflowScope>, human?: HumanTestData): string | { workflowId: string; nodeId?: string; heldRuns?: number; heldRows?: string[]; heldTyped?: true; unrecorded?: true; testNode?: string; sourceRun?: string; part?: true; fromSource?: true; byPerson?: true; test?: HeldTest } {
  if ((!human && o.stage !== "verify" && o.stage !== "publish" && o.stage !== "build") || !o.play) {
    return "only Build (single-node tests), Verify (draft tests) and Publish (Gate B-approved publish) may approve Clay requests via gw clay";
  }
  if (args.includes("--always-allow")) return "standing rules (--always-allow) are for a person to save, never the factory";
  const id = args[2];
  if (!id || !/^aar_[A-Za-z0-9]+$/.test(id) || args.length !== 3) return "approve needs one approval request id (aar_…) and no other arguments";
  const draft = human ? own.draft : own.snapshot;
  if (o.stage !== "build" && !draft) return "this play has no engine-recorded draft to test";
  // Confirm the login before reading anything the decision depends on.
  const who = workspaceIdOf(parseJson(exec(["whoami"], o, 30_000).stdout));
  if (!o.client.clayWorkspaceId || who !== o.client.clayWorkspaceId) return `workspace check failed: expected ${o.client.clayWorkspaceId ?? "(unpinned)"}, got ${who ?? "unknown"}`;
  const response = exec(["approvals", "get", id], o, 30_000);
  const req = parseJson(response.stdout) as
    | { action?: string; decision?: string | null; input?: { workflowId?: string; input?: Record<string, unknown> }; workspace?: { id?: unknown } }
    | undefined;
  if (response.exitCode !== 0 || !req?.action || (workspaceIdOf(req) && workspaceIdOf(req) !== who)) return `approval request ${id} could not be read in this workspace`;
  if (req.decision) return `approval request ${id} is already ${req.decision}`;
  let nodeId: string | undefined;
  if (o.stage === "publish") {
    // The person's Gate B approval of this exact draft is the consent; the Publish stage checked the
    // snapshot is unchanged right before asking Clay to publish.
    if (req.action !== "workflows.publish") return `approval request ${id} is ${req.action}; the Publish stage only approves publishing its own draft`;
    if (!isGateApproved(o.factory, o.play, "B")) return "Gate B is not approved for the current artifacts";
    const input = req.input?.input ?? {};
    if (input.launchSequences === true) return `approval request ${id} would launch draft sequences; publish with --no-launch-sequences only`;
    // Clay's request need not say that it launches them, so the call it holds has to say that it doesn't.
    const published = heldCall(o.factory, o.play, o.mode, id);
    if (!published || published.path !== "workflows publish" || published.workflowId !== req.input?.workflowId || !published.noLaunch) {
      return `Greenware has no record that approval request ${id} is this play's own publish with --no-launch-sequences`;
    }
  } else if (human) {
    if (human.operation === "run" ? !TEST_RUN_ACTIONS.has(req.action) : req.action !== `workflows.test-data.${human.operation}`) {
      return `approval request ${id} is ${req.action}, not test-data ${human.operation}`;
    }
  } else if (o.stage === "build") {
    const input = req.input?.input;
    // Its own keys only: an action named like a built-in property (`constructor`) is no form.
    const form = Object.hasOwn(SINGLE_NODE_TESTS, req.action) ? SINGLE_NODE_TESTS[req.action] : undefined;
    const named = form && input?.[form.node];
    if (form && input && typeof named === "string" && Object.keys(input).every((k) => form.keys.includes(k))) nodeId = named;
    if (!nodeId || !/^[A-Za-z0-9_:-]+$/.test(nodeId)) return "Build may approve only a pending single-node test";
  } else if (!TEST_RUN_ACTIONS.has(req.action)) return `approval request ${id} is ${req.action}, not a test run; a person decides it in Clay`;
  const wf = req.input?.workflowId;
  if (!wf || (o.stage === "build" ? !own.ids.has(wf) : wf !== draft)) {
    return `approval request ${id} is for ${wf ?? "another resource"}, not this play's draft ${draft ?? ""}`.trimEnd();
  }
  if (!human && o.stage !== "publish" && !isUnpublished(o, wf)) return `workflow ${wf} is published or unreadable; test approvals are for unpublished drafts only`;
  const part = PART_ACTIONS.has(req.action) || (req.input?.input?.startingNodeId ?? undefined) !== undefined;
  const held = req.input?.input;
  const shownRows = [held?.rowIds, held?.rows].flatMap((v) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? [v as string[]] : typeof v === "string" && v.trim() ? [v.split(",").map((x) => x.trim())] : []))[0];
  const shownNode = nodeId ?? [held?.startingNodeId, held?.nodeId].find((v) => typeof v === "string") as string | undefined;
  // What Clay shows of a request may leave out its inputs, the run it reuses or --from-here. The call it holds is in
  // Greenware's own receipt, and only that one says what an approval would run. Without it, the most careful reading.
  // A field Clay shows as null is one it doesn't show: it neither contradicts the receipt nor adds to it.
  const receipt = heldCall(o.factory, o.play, o.mode, id);
  const mine = receipt && isHeldTest(receipt, { action: req.action, workflowId: wf, nodeId: shownNode, rows: shownRows, sourceRun: held?.sourceRunId ?? undefined }) ? receipt : undefined;
  if (o.stage === "build" && mine?.fromHere) return "Build may approve only a pending single-node test, and this one runs the steps after its step too";
  const testNode = shownNode ?? mine?.nodeId;
  const heldRows = mine ? mine.rows : shownRows;
  const sourceRun = mine?.sourceRun ?? (typeof held?.sourceRunId === "string" ? held.sourceRunId : undefined);
  const typed = !mine || mine.typed || (held?.inputs ?? undefined) !== undefined;
  return {
    workflowId: wf, nodeId, ...(testNode ? { testNode } : {}), ...(heldRows ? { heldRows } : {}),
    ...(typed ? { heldTyped: true as const } : {}), ...(mine ? {} : { unrecorded: true as const }), ...(sourceRun ? { sourceRun } : {}),
    heldRuns: human?.operation === "run" ? heldRunCount(held) ?? mine?.rows?.length : undefined,
    ...(part || testNode ? { part: true as const } : {}), ...(!mine || mine.fromHere ? { fromSource: true as const } : {}), ...(mine?.byPerson ? { byPerson: true as const } : {}),
    ...(o.stage === "publish" ? {} : { test: heldTestOf(req.action, held ?? {}, mine, testNode) }),
  };
}

/** A held test as test-guard.ts judges it: what Clay shows of it, and what only Greenware's own receipt of the call says. */
function heldTestOf(action: string, shown: Record<string, unknown>, mine: HeldReceipt | undefined, node: string | undefined): HeldTest {
  if (!mine) return { action, input: shown, unrecorded: true };
  const object = (v: unknown) => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined);
  // Typed inputs are judged by their names. Any that can't be read here may change what an AI step does.
  // The ledger keeps only their names, which is all that is judged.
  const own = mine.inputNames ? Object.fromEntries(mine.inputNames.map((name) => [name, true])) : mine.inputs === undefined ? undefined : object(parseJson(mine.inputs));
  // One Clay shows as null is one it doesn't show, here too.
  const told = shown.inputs ?? undefined;
  const inputs = mine.typed ? (own && (told === undefined || object(told)) ? { ...own, ...object(told) } : "not known") : told;
  return {
    action,
    input: {
      ...shown, ...(inputs === undefined ? {} : { inputs }), ...(mine.sourceRun ? { sourceRunId: mine.sourceRun } : {}),
      ...(node && (shown.nodeId ?? shown.startingNodeId ?? undefined) === undefined ? { nodeId: node } : {}),
    },
  };
}

function isUnpublished(o: ClayCallOptions, workflowId: string): boolean {
  const response = exec(["workflows", "get", workflowId], o, 30_000);
  const wf = parseJson(response.stdout) as { id?: string; publishedSnapshotId?: string | null } | undefined;
  const ws = workspaceIdOf(wf);
  return response.exitCode === 0 && (!ws || ws === o.client.clayWorkspaceId) && wf?.id === workflowId && wf.publishedSnapshotId === null;
}

/**
 * `part`: not whole runs of the draft. `onward`: one that runs every step after its own too, so it may cost what a whole
 * run costs and is held to the same limits. `seed`: it starts none, and may charge credits.
 */
interface SpendPlan { runs: number; part?: true; onward?: true; seed?: true }

type DraftTrigger = { id: string; triggerType: string };

/**
 * Why a call whose runs Clay never names is refused, and what to run instead: `trigger` is the one whose test rows'
 * runs Clay does name, null when the draft has none, undefined when that couldn't be read.
 */
function unnamedRuns(command: string, wf: string, trigger: DraftTrigger | null | undefined): string {
  const refused = `\`clay ${command}\` never names the runs it starts, so nobody can tell what they cost from other runs; refused.`;
  if (trigger === undefined) return `${refused} The draft's triggers couldn't be read, so the command to use instead isn't known: retry in a moment`;
  if (trigger === null) return `${refused} No trigger of this draft keeps test rows, and Clay has no command that runs a record through such a draft and names its run. Test its nodes: gw clay workflows nodes test ${wf} <nodeId> --inputs '<json>'. Mark what only a whole run can prove unverified, and go on`;
  const target = `${wf} --trigger ${trigger.id}`;
  const own = holdsRecordSamples(trigger.triggerType) ? `[{"recordId":<id>}]` : trigger.triggerType === SIGNAL_EVENT_TRIGGER ? null : `[{"inputs":{"<name>":"<value>"}}]`;
  return `${refused} Test the same records by name: gw clay workflows test-data seed ${target}${own ? ` (or, with rows of your own, gw clay workflows test-data add ${target} --rows '${own}')` : ""}, then gw clay workflows test-data run ${target} --rows <row ids>`;
}

/** What a spend call will start; a string says why the call can't be bounded. */
function spendPlan(command: string, args: string[], pathLen: number, nodeId: string | undefined, held: { runs?: number; part: boolean; onward: boolean } | undefined, wf: string, datasetTrigger: () => DraftTrigger | null | undefined): SpendPlan | string {
  const { flags } = argParts(args, pathLen);
  // Clay takes the word after a flag such as --intent as its text, `--dry-run` and `--limit` included. So a flag that
  // makes a call cheaper counts only where Clay reads it as a flag, and one that makes it bigger counts anywhere.
  const has = (flag: string) => flags.has(flag);
  const mentions = (flag: string) => args.some((a) => a === flag || a.startsWith(`${flag}=`));
  const unbounded = (what: string) => `\`clay ${command}\` ${what}, so the credits it spends can't be bounded; refused`;
  if (command === "approvals approve") {
    if (nodeId) return { runs: 1, part: true };
    if (held?.runs !== undefined) return { runs: held.runs, ...(held.part ? { part: true } : {}), ...(held.onward ? { onward: true } : {}) };
    return unbounded("holds a request that doesn't say how many runs it starts");
  }
  // Clay reads everything after `--` as plain words, so a `--limit` or `--dry-run` there bounds nothing.
  if (args.includes("--")) return unbounded("has `--` in it, so its flags can't be read for a price");
  if (mentions("--all")) return unbounded("runs every row (--all)");
  if (mentions("--record-ids")) return unbounded("takes up to 10000 records (--record-ids)");
  if (STOPS_RUNS.has(command)) return { runs: 0 };
  switch (command) {
    case "workflows test-data run": {
      const rows = (flags.get("--rows") ?? "").split(",").map((v) => v.trim()).filter(Boolean);
      const twice = [...new Set(rows.filter((id, i) => rows.indexOf(id) < i))];
      if (twice.length) return `--rows names ${twice.slice(0, 5).join(", ")} more than once, and Clay may start a run each time; refused`;
      return rows.length ? { runs: rows.length } : unbounded("names no test rows (--rows)");
    }
    case "workflows runs test": {
      // `--live` runs the published version, which no measurement of the draft covers. `--trigger` and `--replay` start
      // as many runs as the source has records.
      if (mentions("--trigger")) return unbounded("uses --trigger, whose run count --limit doesn't bound for every source; use test-data run --trigger <id> --rows a,b");
      if (mentions("--replay")) return unbounded("re-runs every record the source has found (--replay)");
      if (mentions("--live")) return unbounded("runs the published version (--live), which measurements of the draft say nothing about");
      if (mentions("--audience-segment")) return unnamedRuns(command, wf, datasetTrigger());
      return has("--inputs") || has("--input") ? { runs: 1 } : unbounded("has no --inputs");
    }
    case "workflows triggers csv run":
      return unnamedRuns(command, wf, { id: args[pathLen] ?? "<triggerId>", triggerType: "csv_upload" });
    case "workflows runs rerun":
      return "`clay workflows runs rerun` runs the published version again, not the play's draft; refused. To test a row again, run it on the draft: gw clay workflows test-data run <workflowId> --rows <row>";
    case "workflows runs resume":
      return { runs: 1, part: true };
    case "workflows nodes test":
      // Clay CLI 1.32: --from-here runs the node and its downstream path from a source run's saved upstream results.
      if (mentions("--from-here")) {
        if (!has("--source-run") || mentions("--inputs")) return unbounded("uses --from-here, which needs --source-run <run> and no --inputs");
        return nodeId ? { runs: 1, part: true, onward: true } : unbounded("names no node");
      }
      return nodeId ? { runs: 1, part: true } : unbounded("names no node");
    case "workflows test-data seed":
      return { runs: 0, seed: true };
    case "workflows code test":
      return { runs: 0 };
    case "workflows runs bulk resume":
      return flags.get("--dry-run") === "" ? { runs: 0 } : unbounded("resumes every matching run");
    default:
      return unbounded("has no price check");
  }
}

/** `<bin> --version`, asked once per process for each binary; re-read after the TTL so `gw doctor --fix` is seen. */
export const CLAY_VERSION_TTL_MS = 60_000;
const clayVersions = new Map<string, { value: string | null; at: number }>();
function installedClayVersion(bin: string): string | null {
  const hit = clayVersions.get(bin);
  if (hit && Date.now() - hit.at < CLAY_VERSION_TTL_MS) return hit.value;
  const value = readClayVersion(bin);
  clayVersions.set(bin, { value, at: Date.now() });
  return value;
}

/**
 * A live factory's stage preflight: the installed CLI reports a release other than the reviewed pin, so the stage
 * would stop at its first write after spending an attempt (GitHub #190). Null when the pin matches, the CLI is
 * absent (its own error is clearer), or it reports no version.
 */
export function clayPinProblem(bin = clayBin()): string | null {
  const found = installedClayVersion(bin);
  return found && found !== known.version
    ? `Clay CLI ${found} is installed; Greenware's reviewed commands are for ${known.version}. A person runs \`gw doctor --fix\`, then \`gw retry\`.`
    : null;
}

/**
 * One workspace = one client (ORCHID-243): a client.yaml copied or hand-edited onto a workspace another client pins
 * would run plays in that client's workspace, with its login. The one owner of the rule: `prepare` applies it to every
 * Clay call and `reconcilePending` to its readbacks, so no path into Clay works around it. Null when the client's
 * workspace is its own. The caller decides whether `--help` is exempt: it never reaches Clay, so `prepare` skips it.
 */
function workspaceSharedDenial(o: ClayCallOptions, classified: Classified): ClayCallResult | null {
  const expected = o.client.clayWorkspaceId;
  const sharers = expected ? otherClientsPinning(o.factory, expected, o.client.id) : [];
  if (!expected || !sharers.length) return null;
  return denial(o, classified, EXIT_WORKSPACE, "workspace_shared", sharedWorkspaceMessage(o.client.id, expected, sharers), {
    retryable: false,
    clients: sharers,
    hint: `stop and record it as a blocker; a person gives ${o.client.id} its own workspace (\`gw doctor\` names both clients)`,
  });
}

type Deny = (exitCode: number, code: string, msg: string, d: DenialDetails) => Prepared;

/** The draft's triggers, undefined where one can't be read, and its cost shape, null when any part of it can't. */
function readDraft(o: ClayCallOptions, wf: string, deadline: number): { triggers: ({ id?: string; triggerType?: string } | null | undefined)[]; shape: string | null } | undefined {
  const read = (...args: string[]) => meterRead(["workflows", ...args], o, deadline);
  const graph = read("graph", "get", wf, "--mode", "full") as { summary?: { triggers?: unknown } } | null | undefined;
  if (!Array.isArray(graph?.summary?.triggers)) return undefined;
  const triggers = graph.summary.triggers.map((x: { id?: unknown } | null) => (typeof x?.id === "string" ? read("triggers", "get", x.id) as object | null | undefined : undefined));
  return { triggers, shape: costShape(graph, wf, triggers, read("get", wf)) };
}

/** A trigger of the draft whose test rows' runs Clay names: null when it has none, undefined when that can't be read. */
function datasetTrigger(o: ClayCallOptions, wf: string): DraftTrigger | null | undefined {
  const triggers = readDraft(o, wf, Date.now() + METER_DEADLINE_MS)?.triggers;
  const holds = triggers?.find((x): x is DraftTrigger => !!x?.id && !!x.triggerType && holdsTestDataset(x.triggerType));
  return holds ?? (triggers?.every((x) => x?.triggerType) ? null : undefined);
}

/** Up to five of the runs, by id. */
const someOf = (runs: MeteredRun[], also = (_: MeteredRun) => "") => `${runs.slice(0, 5).map((r) => r.runId + also(r)).join(", ")}${runs.length > 5 ? ", …" : ""}`;

/** `, 50 of them assumed for 1 run whose cost Clay hasn't shown (wfr_1)`, or nothing when Clay reported it all. */
function assumedPart(s: PlaySpend): string {
  if (!s.assumed) return "";
  const n = s.runs.length + s.unnamed;
  return `, ${round(s.assumed)} of them assumed for ${n} run${n === 1 ? "" : "s"} whose cost Clay hasn't shown${s.runs.length ? ` (${someOf(s.runs)})` : ""}`;
}

/** `; 60 of them from 2 runs …`, when part of what counts is from runs Clay never named, or nothing. */
function foundPart(s: PlaySpend): string {
  const { credits, runs } = s.found;
  if (!credits) return "";
  const one = runs.length === 1;
  return `; ${round(credits)} of them from ${runs.length} run${one ? "" : "s"} that appeared after a test call whose answer didn't name its runs, so ${one ? "it counts" : "they count"} even if a person started ${one ? "it" : "some of them"} (${someOf(runs)})`;
}

/** The test rows of a draft that are the source's own: not typed by an agent, and not a person's. Null when Clay didn't show them. */
function sourceRowsOf(o: ClayCallOptions, wf: string, triggers: readonly ({ id?: string; triggerType?: string } | null | undefined)[], deadline: number): Set<string> | null {
  const sourceOf = rowSources(o.factory, o.play!, wf);
  const own = new Set<string>();
  for (const t of triggers) {
    if (!t?.id) return null;
    if (t.triggerType && !holdsTestDataset(t.triggerType)) continue;
    const list = meterRead(["workflows", "test-data", "list", wf, "--trigger", t.id], o, deadline) as { data?: { id: string }[] } | null | undefined;
    if (!Array.isArray(list?.data)) return null;
    for (const row of list.data) if (!["typed", "person"].includes(sourceOf(row))) own.add(row.id);
  }
  return own;
}

/**
 * The credit limit, applied to a bounded spend call: what it starts when it may run, else the refusal. Every figure is
 * one Clay metered, or an assumed cost where it shows none (src/core/meter.ts). The caller holds the play's spend lease.
 *
 * - Nothing starts once the spend reaches the limit, while a run a call started, or may have, is still going, or while
 *   Clay may still list runs an earlier call didn't name. A run that only waits holds for WAITING_HOLD_MS.
 * - Whole runs of the draft: one until a run of it has completed, then as many as fit at the costliest measured cost.
 */
function spendRefusal(o: ClayCallOptions, ref: PlayRef, owned: ReadonlySet<string>, call: {
  plan: SpendPlan; buildTest: boolean; workflowId?: string; rows: string[];
}): SpendStart | undefined | ((deny: Deny) => Prepared) {
  const { plan, buildTest, workflowId, rows } = call;
  const refuse = (exitCode: number, code: string, msg: string, d: DenialDetails) => (deny: Deny) => deny(exitCode, code, msg, d);
  const deadline = Date.now() + METER_DEADLINE_MS;
  const spare: MeteredRun[] = [];
  // Every workflow is read, also after one that can't be: what is recorded now needn't be read on the retry.
  const readable = [...owned].map((id) => meterWorkflow(o, id, deadline, spare)).every(Boolean);
  if (!readable) {
    return refuse(EXIT_BUDGET, "budget_unverifiable", "could not read all of this play's runs from Clay in time, so what it has already spent is unknown; the next try goes on from where this one stopped", {
      retryable: true,
      hint: "wait a moment and retry the call; do not work around it. If it keeps failing, record what is untested in your artifact",
    });
  }
  const confirmBy = Math.min(deadline, Date.now() + CONFIRM_DEADLINE_MS);
  for (const run of spare) if (!meterRunById(o, run, confirmBy)) break;
  const play = loadPlay(o.factory, ref);
  const meter = readMeter(o.factory, ref, o.mode);
  const cap = creditLimit(o.factory, play);
  const spend = creditsSpent(meter, play.spend, o.factory.config.maxCreditsPerPlay);
  const settles = settlesIn(spend.runs);
  if (spend.total >= cap) {
    const soon = settles > 0 && spend.total - spend.assumed < cap;
    return refuse(EXIT_BUDGET, "budget_exhausted", `play ${refString(ref)} has spent ${round(spend.total)} of its ${cap} credit budget${assumedPart(spend)}${foundPart(spend)}; ${soon ? `a run that just finished at 0 credits is read again in ${settles} seconds` : "ask a human to raise maxCreditsPerPlay"}`, {
      retryable: soon,
      ...(soon ? { retryAfterSeconds: settles } : {}),
      hint: soon
        ? `retry in ${settles} seconds: Clay's figure then replaces what is assumed`
        : `stop spending; record what is untested in your artifact. ${spend.found.credits ? `A person checks whose the unnamed runs are (gw clay workflows runs get ${spend.found.runs[0]!.runId}) and may raise maxCreditsPerPlay in the factory config by what theirs cost` : "A person may raise maxCreditsPerPlay in the factory config"}`,
    });
  }
  const tests = buildTestSpend(meter, play);
  if (buildTest && (tests.pending || tests.credits >= BUILD_TEST_ALLOWANCE)) {
    return refuse(EXIT_BUDGET, "build_test_allowance", tests.pending
      ? `Build test ${tests.pending} has not settled`
      : `Build used its ${BUILD_TEST_ALLOWANCE}-credit test allowance for this play`, {
      retryable: !!tests.pending,
      hint: "inspect the pending run with gw clay workflows runs get <runId>, or leave further testing to Verify",
    });
  }
  if (plan.seed && workflowId) return { workflowId, runs: 1, kind: "part", shape: null, seed: true };
  if (plan.runs === 0 || !workflowId) return undefined;
  // Build can't resume a run, so one of its own tests that is waiting never holds its next one up.
  const open = [...meter.runs.values()].filter((r) => holdsNext(r) && owned.has(r.workflowId) && !(buildTest && r.status === "waiting"));
  if (open.length) {
    const one = open.length === 1;
    // When only waiting is left, the hold has an end the caller can wait for.
    const waits = open.filter((r) => r.status === "waiting").map((r) => Math.ceil((WAITING_HOLD_MS - since(r.changedAt)) / 1000));
    const ends = waits.length === open.length ? Math.max(...waits) : undefined;
    const minutes = WAITING_HOLD_MS / 60_000;
    return refuse(EXIT_BUDGET, "budget_unverifiable", `${open.length} earlier test run${one ? " is" : "s are"} unfinished (${someOf(open, (r) => ` ${r.status}`)}), so what ${one ? "it costs" : "they cost"} isn't known yet; nothing new starts until then${waits.length ? `. A run that stays waiting with nothing changed holds the next call for ${minutes} minutes, then counts as an assumed cost${ends ? ` (${ends} seconds from now)` : ""}` : ""}`, {
      retryable: true,
      ...(ends ? { retryAfterSeconds: ends } : {}),
      unfinishedRuns: open.map((r) => r.runId),
      hint: `wait for it with gw clay workflows runs get ${open[0]!.runId} --wait 90, then retry the call (repeat until it finishes). ${ends ? `Or do other work and retry in ${ends} seconds` : "If it is still going after several waits, record what is untested in your artifact"}`,
    });
  }
  const waiting = meter.unlisted.filter((c) => c.holds);
  if (waiting.length) {
    const seconds = Math.ceil((Math.max(...waiting.map((c) => c.until)) - Date.now()) / 1000);
    const { ids, runs } = waiting[0]!;
    return refuse(EXIT_BUDGET, "budget_unverifiable", `an earlier test call ${ids.length ? `named ${ids.length} of its ${runs} runs` : "ended without naming its runs"}, and Clay can take a while to list ${ids.length ? "the rest" : "them"}; nothing new starts until then`, {
      retryable: true,
      retryAfterSeconds: seconds,
      hint: `retry in ${seconds} seconds; do not send the earlier call again until you have checked gw clay workflows runs list ${workflowId}`,
    });
  }
  const starts = { workflowId, runs: plan.runs };
  if (plan.part && !plan.onward && plan.runs === 1) return { ...starts, kind: "part", shape: null };
  // A draft that can't be read has no measurement, so the call is held to one run. It never stops one.
  const draft = readDraft(o, workflowId, deadline);
  const shape = draft?.shape ?? null;
  const sample = o.stage === "verify" ? sampleOf(o.factory, play) : null;
  const testRound = sample && roundOf(o.factory, play, sample.snap);
  if (sample && testRound && rows.length) {
    const required = new Set(play.gateFeedback?.rowIds ?? []);
    const tested = [...testRound.rows].filter((id) => !required.has(id));
    const added = rows.filter((id) => !required.has(id) && !testRound.rows.has(id));
    // Whose rows they are is read only when they could be too many: invented and golden rows aren't the source's.
    if (added.length && new Set([...tested, ...added]).size > sample.most) {
      const own = draft ? sourceRowsOf(o, workflowId, draft.triggers, deadline) : null;
      const count = (ids: string[]) => new Set(own ? ids.filter((id) => own.has(id)) : ids).size;
      const left = Math.max(0, sample.most - count(tested));
      if (count(added) > left) {
        return refuse(EXIT_BUDGET, "sample_full", `Verify tests a sample of the source, never all of it: this round may test ${sample.most} different real rows, it has tested ${count(tested)}, and this call adds ${count(added)}`, {
          retryable: left > 0,
          runsThatFit: left,
          hint: `${left > 0 ? `add at most ${left}, and pick the ones that reach a check, a way through or a rule's edge no row has shown yet` : "test no more rows"}. Mark what stays unproven unverified, saying which records would show it, and finish: a person can go on from Gate B`,
        });
      }
    }
  }
  const ofRound = testRound ? testRound.share - testRound.spent : Infinity;
  const inRound = ofRound < cap - spend.total;
  const room = Math.max(0, Math.min(cap - spend.total, ofRound));
  const { fit: sized, highest, completed } = runsThatFit(meter, shape, room);
  // With no known cost, one more run may start only while the round still has the credits it will count as.
  const next = nextRunCost(meter, shape, o.factory.config.maxCreditsPerPlay);
  const spentUp = highest === null && !!testRound && testRound.spent > 0 && ofRound < next;
  const fit = spentUp ? 0 : sized;
  if (spentUp) {
    return refuse(EXIT_BUDGET, "budget_would_exceed", `Clay hasn't shown what a run of this draft costs, so each counts as ${round(next)} credits, but only ${round(room)} of the ${round(testRound!.share)} credits this round of tests may use are left: 0 fit`, {
      retryable: settles > 0,
      runsThatFit: 0,
      ...(settles ? { retryAfterSeconds: settles } : {}),
      hint: settles
        ? `retry in ${settles} seconds: Clay's figure for the run that just finished then replaces what is assumed`
        : "stop and record what is untested in your artifact; a person can go on from Gate B, and nothing proven is lost",
    });
  }
  if (plan.runs > fit) {
    const left = inRound
      ? `${round(room)} of the ${round(testRound!.share)} credits this round of tests may use are left${testRound!.share < testRound!.left ? " (as many again are kept for one more round after a repair)" : ""}`
      : `${round(room)} of the play's ${cap} credits are left`;
    return refuse(EXIT_BUDGET, "budget_would_exceed", highest === null
      ? `this call starts ${plan.runs} runs, but ${settles ? "Clay may still correct the 0 credits of the run that just finished" : "no run of this draft has completed at a known cost yet"}, so what one costs isn't known: start exactly 1`
      : fit === completed * RUNS_PER_FINISHED
      ? `this call starts ${plan.runs} runs, but only ${completed} run${completed === 1 ? "" : "s"} of this draft ${completed === 1 ? "has" : "have"} finished, and a call may start ${RUNS_PER_FINISHED} for each: start ${fit}`
      : `this call starts ${plan.runs} run${plan.runs === 1 ? "" : "s"}, and the costliest finished run of this draft cost ${round(highest)} credits, but only ${left}: ${fit} fit${fit === 1 ? "s" : ""}`, {
      retryable: fit > 0,
      runsThatFit: fit,
      ...(highest === null && settles ? { retryAfterSeconds: settles } : {}),
      hint: highest === null && settles
        ? `retry in ${settles} seconds, or run 1 row now`
        : fit > 0
        ? `run ${fit} row${fit === 1 ? "" : "s"}${highest === null || fit === completed * RUNS_PER_FINISHED ? ", wait for it to finish, then run the rest: they are sized from what it cost" : ""}`
        : `stop and record what is untested in your artifact; ${o.stage === "verify" ? "a person can go on from Gate B, and nothing proven is lost" : "a person may raise maxCreditsPerPlay in the factory config"}`,
    });
  }
  return plan.part ? { ...starts, kind: "part", shape: null } : { ...starts, kind: "full", shape };
}

/** What a request Clay held would run, when the call approves one: what Clay shows of it, with Greenware's own receipt of the call. */
interface HeldCall { test?: HeldTest; rows?: string[]; typed: boolean; sourceRun?: string; nodeId?: string; fromHere: boolean; unrecorded: boolean; byPerson: boolean }

/**
 * The two rules on what a test may do to a draft, or null when neither refuses the call: nothing leaves Clay
 * (test-guard.ts), and nothing invented is saved to a real record (made-guard.ts). Both judge the same reading of the
 * draft, and it is read once more after them.
 */
function outsideRefusal(o: ClayCallOptions, ref: PlayRef, args: string[], path: string[], workflowId: string | undefined, held: HeldCall | undefined, asked: (words: string[]) => void) {
  const deadline = Date.now() + METER_DEADLINE_MS;
  // The draft is read last too, whatever time the workspace's own lists took.
  const live = (words: string[]) => {
    const said: { no?: string } = {};
    return meterRead(words, o, words[1] === "graph" ? Date.now() + METER_DEADLINE_MS : deadline, said) ?? said.no;
  };
  // The twin's ids start over when it is reset, so its versions are never kept.
  const answers = o.mode === "live" && o.client.clayWorkspaceId ? cachedSnapshots(o.factory, o.client.clayWorkspaceId, live) : live;
  const { given, positionals, flags } = argParts(args, path.length);
  const command = path.join(" ");
  let leaves: LeavingStep[] | undefined;
  let judged: JudgedStep[] | undefined;
  const invented = (read: ReadJson) => {
    const typed = flags.get("--inputs") ?? flags.get("--input");
    if (!workflowId || !(held || ["workflows test-data run", "workflows nodes test", "workflows runs test"].includes(command))) return null;
    const rows = held ? held.rows : flags.get("--rows")?.split(",").map((x) => x.trim()).filter(Boolean);
    const nodeId = held ? held.nodeId : command === "workflows nodes test" ? positionals[1] : undefined;
    const sourceRun = held ? held.sourceRun : flags.get("--source-run");
    const test: MadeTestCall = {
      command, workflowId, human: o.stage === "human", typed: held ? held.typed : typed !== undefined || command === "workflows runs test", ...(rows ? { rows } : {}), ...(nodeId ? { nodeId } : {}),
      fromHere: held ? held.fromHere : args.includes("--from-here"), ...(held?.unrecorded ? { unrecorded: true } : {}), ...(held?.byPerson ? { theirs: true } : {}), ...(sourceRun ? { sourceRun } : {}),
    };
    // A bare `runs test` carries no row and no input of anyone's.
    const refusal = held || command !== "workflows runs test" || typed !== undefined ? madeEventRefusal(o.factory, ref, test, read) : null;
    // Kept with the run: Build may take a step out again, and Gate B still has to say that it ran.
    if (!refusal) leaves = stepsThatLeave(o.factory, ref, test, read);
    return refusal;
  };
  const refusal = testRefusal({ command, workflowId, given, positionals, args, ...(held?.test ? { held: held.test } : {}) }, {
    facts: (read) => draftFacts(o.factory, ref, read),
    also: invented,
    read: (words) => {
      asked(words);
      return answers(words);
    },
    ownRun: (id) => {
      const run = readMeter(o.factory, ref, o.mode).runs.get(id);
      return !!run?.kind && !run.found;
    },
    inputs: (value) => {
      try {
        return JSON.parse(value);
      } catch {
        return undefined;
      }
    },
    judged: (steps) => void (judged = steps),
  });
  return { refusal, leaves, judged };
}

const DRAFT_BUSY_HINT = "run the same command again in a moment, until it goes through. Nothing is wrong with the command or your artifact, so don't change either";

/**
 * How long a call waits for a draft another one holds. The engine's own calls have nobody to run them again, and a
 * refusal would cost the stage, so they outlast the longest test call. A stage's agent (GW_STAGE) and a person are told
 * to retry before their shell gives up on them, but not before the hold of a call without a clear answer is over.
 */
const draftWait = (o: ClayCallOptions): number => o.draftWaitMs ?? (o.stage !== "human" && !process.env.GW_STAGE ? MAX_CALL_TIMEOUT_MS + 2 * METER_DEADLINE_MS : (SETTLE_S + 5) * 1000);

/** Whose command this is, for its place in the queue: the play, the stage and what it holds. */
const whose = (o: ClayCallOptions, use: string, what = "*"): string => `${o.play ? refString(o.play) : "-"} ${o.stage} ${use} ${what}`;

/** Whether a call that failed may still change something in Clay: no answer that says it was refused, held for approval, not paid for, or made on a draft that has changed (`conflict`). */
export const mayStillLand = (r: Pick<ClayCallResult, "exitCode" | "stderr">): boolean =>
  r.exitCode !== 0 && !definitelyNotAccepted(r) && !heldApproval(r.stderr) && ![...UNPAID, "conflict"].includes(clayErrorCode(r.stderr) ?? "");

/** An edit's error without a clear answer, with what to do about it. Clay's own "retry" would send the edit twice. */
function editMayHaveLanded(stderr: string): string {
  const hint = "the edit may have gone through, or may still in the next moments. Read the draft before you send it again (`gw clay workflows graph get <workflowId>`, or `workflows test-data list` for test rows), and send only what isn't there. A test of this draft waits up to 30 seconds for it, then checks the draft as it is";
  const { error } = (parseJson(stderr) ?? {}) as { error?: { code?: unknown; message?: unknown; details?: unknown } };
  if (typeof error?.code !== "string" || typeof error.message !== "string") return `${stderr.trimEnd()}\n${hint}\n`.trimStart();
  return errorEnvelope(error.code, error.message, { ...(error.details && typeof error.details === "object" ? error.details : {}), retryable: false, hint });
}

/** Command groups that change no draft, function, table or Claygent and start nothing: nothing a test's judgment of a draft rests on. */
const NOT_DRAFTS = new Set(["app-accounts", "audiences", "folders", "knowledge-hub", "schedules", "webhooks"]);

/**
 * Held by what can make something in the workspace live on Audiences. It is the word a test reads the lists of live
 * things with (draft-reach.ts `startsFromAudiences`), so a test that may save to Audiences holds it too.
 */
const LIVE = "signals";
/**
 * Whether a command can: publishing, a trigger's or a signal's settings, an ad sync, a table's source. Stopping something
 * can't. Approving a publish that Clay held does what the publish would have; it is the only held request of these that
 * goes through gw, and the only approval still `gated` here (resolveApproval refuses the rest, or makes them tests).
 */
const goesLive = ({ path, cls }: Classified): boolean =>
  (["signals", "ad-syncs", "tables"].includes(path[0]!) && !["pause", "delete"].includes(path.at(-1)!)) || ["workflows publish", "workflows triggers update"].includes(path.join(" ")) ||
  (path.join(" ") === "approvals approve" && cls === "gated");

const AGENT_FIELD = /agent|prompt|mcp|browser|model/i;
/** Fields every step has, and fields only a step that isn't an agent has. */
const ANY_STEP = new Set(["name", "description", "position", "incomingEdges", "outgoingEdges"]);
const NO_AGENT_STEP = new Set(["code", "conditionalMode", "rulesConditionalConfig", "mergeInputMappingConfig", "delay", "delayUnit", "subworkflowId"]);

/**
 * Whether an edit of a step may be one of an agent. That can rewrite the saved Claygent
 * (knowledge/synthesis/01-clay-workflows-mechanics.md), which steps of any other draft may use. What can't be read may be.
 */
function editsAgent(command: string, args: string[], pathLen: number, stdin?: string): boolean {
  if (/^workflows nodes (?:create|upgrade-to)-account-agent$/.test(command)) return true;
  if (!/^workflows nodes (?:create|insert|update)$/.test(command)) return false;
  const inputs = argParts(args, pathLen).given.filter(([flag]) => flag === "--input").map(([, v]) => parseJson(v.trim() === "-" ? stdin ?? "" : v));
  return !inputs.length || inputs.some((x) => {
    if (!x || typeof x !== "object" || Array.isArray(x)) return true;
    const step = x as Record<string, unknown>;
    const keys = Object.keys(step);
    if (step.nodeType === "agent" || keys.some((k) => AGENT_FIELD.test(k))) return true;
    const actions = Array.isArray(step.tools) && step.tools.length > 0 && step.tools.every((t) => ["clay_action", "clay_function"].includes((t as { toolType?: string } | null)?.toolType ?? ""));
    return !(typeof step.nodeType === "string" || actions || keys.some((k) => NO_AGENT_STEP.has(k)) || keys.every((k) => ANY_STEP.has(k)));
  });
}

/**
 * The ids of what this call changes (null: Greenware can't name them all), or undefined when it changes nothing a test
 * rests on. A command nobody listed counts as a change. `args` hold what the call's files held.
 */
function draftsChanged(args: string[], { classified: c, workflowId, stdin }: { classified: Classified; workflowId?: string; stdin?: string }): string[] | null | undefined {
  const command = c.path.join(" ");
  // A new, empty workflow is in no draft yet.
  if (c.help || !["build", "testdata", "gated"].includes(c.cls) || NOT_DRAFTS.has(c.path[0]!) || command === "workflows create") return undefined;
  // It publishes a function under an id of its own, which other drafts call.
  if (command === "workflows groups publish-as-function" || editsAgent(command, args, c.path.length, stdin)) return null;
  const live = goesLive(c) ? [LIVE] : [];
  if (["signals", "ad-syncs"].includes(c.path[0]!)) return live.length ? live : undefined;
  if (workflowId) return [workflowId, ...live];
  const id = argParts(args, c.path.length).positionals[0];
  return id && ((c.path[0] === "workflows" && id.startsWith("wf_")) || ["tables", "claygents"].includes(c.path[0]!)) ? [id, ...live] : null;
}

/** Every guard that runs before the CLI does. Shared by clayx and clayxReads so they can't drift. */
function prepare(args: string[], o: ClayCallOptions, human?: HumanTestData): Prepared {
  const steps: Done[] = [];
  const done: Done = (unclear) => steps.splice(0).forEach((step) => step(unclear));
  try {
    const p = prepareCall(args, o, human, steps);
    if ("denied" in p) done();
    return "denied" in p ? p : { ...p, done };
  } catch (e) {
    done();
    throw e;
  }
}

function prepareCall(args: string[], o: ClayCallOptions, human: HumanTestData | undefined, done: Done[]): { denied: ClayCallResult } | Omit<Extract<Prepared, { done: unknown }>, "done"> {
  let classified = classify(args);
  const allowed = classesForCall(o);
  const command = classified.path.join(" ");
  const approval = command === "approvals approve" && !classified.help;
  let workflowId: string | undefined;
  let nodeId: string | undefined;
  let heldRuns: number | undefined;
  let heldRows: string[] | undefined;
  let heldTyped = false;
  let heldUnrecorded = false;
  let sourceRun: string | undefined;
  let testNode: string | undefined;
  let heldPart = false;
  let heldTest: HeldTest | undefined;
  let heldFromSource = false;
  let heldByPerson = false;
  let starts: SpendStart | undefined;
  let stdin: string | undefined;
  const deny = (exitCode: number, code: string, msg: string, d: DenialDetails): Prepared => ({ denied: denial(o, classified, exitCode, code, msg, d) });

  // Before anything starts the CLI, help and the version check included. The twin refuses it too, as live would.
  const config = playConfigOf(o);
  if (config) return deny(EXIT_DENIED, PLAY_CONFIG_CODE, playConfigMessage(config), { retryable: false, permittedStages: [], hint: PLAY_CONFIG_HINT });

  // Not a Clay command (a typo, or a group without a real subcommand): refused for every stage and mode,
  // help included, so nothing runs. Unlike a permission denial, fixing the words is the right next step.
  if (classified.unknown) {
    if (classified.misplacedFlag !== undefined) {
      const flag = classified.misplacedFlag.slice(0, 40);
      return deny(EXIT_DENIED, "unknown_command", `\`clay ${command} ${flag}\` is not a Clay command: flags go after the full command, as in \`clay ${command} <subcommand> ${flag} …\``, {
        retryable: true,
        permittedStages: [],
        suggestions: [],
        subcommands: subcommandsOf(classified.path),
        hint: `put the subcommand right after \`clay ${command}\`, then its ids and flags; \`gw clay ${command} --help\` lists the subcommands`,
      });
    }
    const lead = args.findIndex((a) => a.startsWith("-"));
    // After a real group the wrong word is the next one. Otherwise the path already holds it, and what follows is an argument.
    const words = classified.path.length + (args[0] === "help" ? 1 : 0) + (isKnownCommand(classified.path) ? 1 : 0);
    const typed = `clay ${(lead === -1 ? args : args.slice(0, lead)).slice(0, words).join(" ")}`;
    const suggestions = suggestCommands(args);
    const subs = isKnownCommand(classified.path) ? subcommandsOf(classified.path) : [];
    const mean = suggestions.length ? ` Did you mean ${suggestions.map((c) => `\`clay ${c}\``).join(" or ")}?` : "";
    return deny(EXIT_DENIED, "unknown_command", `\`${typed}\` is not a Clay command.${mean}`, {
      retryable: true,
      permittedStages: [],
      suggestions: suggestions.map((c) => `clay ${c}`),
      ...(subs.length ? { subcommands: subs } : {}),
      hint: suggestions.length
        ? `fix the command and run it again (e.g. \`gw clay ${suggestions[0]} --help\`)`
        : `\`gw clay ${classified.path.length && isKnownCommand(classified.path) ? `${classified.path.join(" ")} ` : ""}--help\` lists the commands`,
    });
  }

  // The first rule once the command is known, ahead of every rule that can call Clay (resolveApproval reads it).
  // Every call is refused, reads included.
  if (!classified.help) {
    const shared = workspaceSharedDenial(o, classified);
    if (shared) return { denied: shared };
  }

  // What a read showed in a credential's place would replace the credential that works.
  const hidden = classified.help || classified.cls === "read" ? null : hiddenInWrite(args, callDir(o));
  if (hidden !== null) {
    // Hidden for its looks alone, so it may be an id the stage has every reason to send.
    const maybeId = hiddenInWrite(args, callDir(o), GENERATED_VALUE) !== null;
    return deny(EXIT_DENIED, "hidden_value_in_write", `${hidden} holds a placeholder Greenware put where Clay has ${maybeId ? "a generated value, which may be a key or an id (of a sheet, a base, a list)" : "a credential"}; writing it would replace the working value`, {
      retryable: true,
      permittedStages: [],
      hint: `leave that setting out: an update changes only the settings you send. ${maybeId ? `If it is an id and has to be sent, use the id itself: a person reads it in Clay and gives it in an answer, in clients/${o.client?.id ?? "<client>"}/CLAUDE.md, or in the comment of gw reopen; until then record it as a blocker. A key is never sent: a person edits it in Clay` : "If the setting itself must change, stop and record it as a blocker: a person edits it in Clay"}`,
    });
  }

  if (o.stage === "verify" && !o.engineFreshRows && command === "workflows test-data add" && args.some((a) => a === "--count" || a.startsWith("--count="))) {
    return deny(EXIT_DENIED, "synthetic_test_rows_denied", "Verify cannot add synthetic rows with --count; use --rows with real record ids", {
      retryable: false,
      hint: "use `workflows test-data add <workflowId> --rows <real-record-ids>`; Build may use --count",
    });
  }

  if (o.play && o.stage !== "human" && !classified.help && loadPlay(o.factory, o.play).status === "retired") {
    return deny(EXIT_DENIED, "play_retired", `${refString(o.play)} is retired; no stage may call Clay for it`, {
      retryable: false,
      hint: "retirement is terminal: stop, and start a new play for any further work",
    });
  }

  // Clay CLI 1.39's global `--approval <id>` re-runs a command Clay held in "resubmit" mode under a person's approval.
  // The engine's approval paths read a held action's result from `approvals approve`, so a stage agent never re-runs
  // one itself (ORCHID-685). A person can re-run a held read with `gw clay`; Greenware has no re-run path yet for a
  // held spend, build or gated command (ORCHID-686).
  if (o.stage !== "human" && !classified.help && args.some((a) => a === "--approval" || a.startsWith("--approval="))) {
    return deny(EXIT_DENIED, "approval_resubmit_requires_person", "a stage may not re-run a command Clay held for approval (--approval); a person decides held requests", {
      retryable: false,
      permittedStages: ["human"],
      hint: "stop. Record the command and its approval request id (aar_…) in your artifact as a blocker. A person decides it: a held test run with `gw test-data <client>/<play> run --approve <aar_id>`, never on Clay's own screen, which skips Greenware's last look at the draft; anything else in Clay. A held read they can re-run with `gw clay … --approval <id>`, but Greenware has no re-run path yet for a held draft edit or gated command, so the play stays blocked",
    });
  }
  if (approval && o.stage === "verify" && !human) {
    const id = args[2] ?? "<aar_id>";
    const command = `gw test-data ${o.play ? refString(o.play) : "<client>/<play>"} run --approve ${id}`;
    return deny(EXIT_DENIED, "approval_requires_person", `Clay is holding this run for approval; Verify may not approve credit spend, a person does`, {
      retryable: false,
      permittedStages: [],
      approvalRequestId: id,
      hint: `stop starting runs. Record the request id and the rows it holds in verification.md, mark the assertions that need those runs unverified, and tell the person to run \`${command}\`. After they approve it, \`gw retry\` re-runs Verify against the finished runs`,
    });
  }
  if (approval) {
    const resolved = resolveApproval(o, args, workflowScope(o.factory, o.client, o.play), human);
    if (typeof resolved === "string") {
      return deny(EXIT_DENIED, "approval_denied", resolved, {
        retryable: resolved.startsWith("approve needs"),
        permittedStages: ["build", "verify", "publish"],
        hint: "Verify approves only pending test runs of its own unpublished draft, and the engine approves publishing after Gate B; a person decides anything else in Clay. Record the request id in your artifact",
      });
    }
    workflowId = resolved.workflowId;
    nodeId = resolved.nodeId;
    heldRuns = resolved.heldRuns;
    heldRows = resolved.heldRows;
    heldTyped = resolved.heldTyped === true;
    heldUnrecorded = resolved.unrecorded === true;
    sourceRun = resolved.sourceRun;
    testNode = resolved.testNode;
    heldPart = resolved.part === true;
    heldTest = resolved.test;
    heldFromSource = resolved.fromSource === true;
    heldByPerson = resolved.byPerson === true;
    classified =
      o.stage === "publish"
        ? { cls: "gated", path: classified.path, reason: "approves publishing the Gate B-approved draft" }
        : human && human.operation !== "run"
          ? { cls: "build", path: classified.path, reason: "approves a person's change to test rows" }
        : { cls: "spend", path: classified.path, reason: "approves a test run of this play's own draft (spends credits)" };
  }
  const buildTest = !classified.help && o.stage === "build" && (BUILD_TESTS.has(command) || approval);

  // Stage agents may not point the CLI at files outside their play folder (--input/--inputs/--file read a
  // path and upload it to Clay). Mirrors the path rule in Clay's own approve-cli.sh hook. Paths resolve in the
  // play folder (callDir), never the shell's directory: `cd` elsewhere must not move the boundary.
  if (o.stage !== "human") {
    const bad = unsafePathArg(args, callDir(o));
    if (bad) {
      if (protectedOutput(args, callDir(o)) === bad) {
        return deny(EXIT_DENIED, "output_protected", `--output ${JSON.stringify(bad.slice(0, 80))} would write outside the play folder or over a file the engine or the stage's tools own`, {
          retryable: true,
          hint: "write to a new file inside the play folder, e.g. --output build/runs.csv. A file that names a sales rep can go there too: gw keeps it out of git by itself",
        });
      }
      return deny(EXIT_DENIED, "path_outside_play", `argument ${JSON.stringify(bad.slice(0, 80))} points outside the play folder; use a relative path inside it`, {
        retryable: true,
        hint: "write the file inside the play folder and pass its relative path (e.g. build/node.json), or pass inline JSON",
      });
    }
  }

  // From here on the call holds what its files held at this moment, so what is judged below is what Clay gets.
  if (!classified.help && classified.cls !== "read") {
    const fixed = readFilesOnce(args, classified.path, o, done);
    if (typeof fixed === "string") {
      return deny(EXIT_DENIED, "file_unreadable", `${fixed}; nothing was sent`, {
        retryable: true,
        hint: "check the path (a stage's paths start in its play folder) and that the file is valid JSON where JSON is asked for, or pass the JSON inline",
      });
    }
    ({ args, stdin } = { stdin: undefined, ...fixed });
  }

  // An agent's own rows never say that they are real (ORCHID-739). Clay gets the rows as
  // they were read here.
  let recordIds: number[] | undefined;
  if (o.stage !== "human" && !classified.help && command === "workflows test-data add") {
    const checked = checkedTestRows(args, stdin, o.mode);
    if (typeof checked === "string") {
      return deny(EXIT_DENIED, "test_rows_refused", `${checked}; nothing was added`, {
        retryable: true,
        hint: 'give --rows once, as inline JSON or a file in the play folder: [{"inputs":{…},"label":"…"}], with no origin, or [{"recordId":<id>}] for an Audiences record. Real rows of a trigger\'s own source come from `workflows test-data seed`; a person adds rows of their own with `gw test-data`',
      });
    }
    ({ args, stdin, recordIds } = checked);
  }

  // A trigger update that names `status` (inline or in a file under the call folder) is a person's decision,
  // not a draft edit: reclassify so no stage, and no terminal `gw clay`, can pause or resume automation.
  const triggerStatus = !classified.help && command === "workflows triggers update" && triggerUpdateChangesStatus(args, callDir(o));
  if (triggerStatus) classified = { ...classified, cls: "gated", reason: "changes a trigger's status: a person decides when a client's automation pauses or resumes" };

  // What a person recorded about an earlier create says whose a thing is, so it is carried out before anything is changed.
  if (!classified.help && classified.cls !== "read" && classified.cls !== "sizing") {
    let late: Late[];
    try {
      late = carryOut(o.factory, o.client);
    } catch (e) {
      if (!(e instanceof FactoryError)) throw e;
      return deny(EXIT_DENIED, "answer_not_carried_out", e.message, { retryable: true, hint: "nothing was sent; run the same command again in a moment. If it keeps failing, record it as a blocker" });
    }
    const theirs = o.livePause || !o.play ? undefined : late.find(({ resource: r }) => r.play === refString(o.play!) && r.kind !== "workflow" && args.some((a) => a.includes(r.id)) && !o.acknowledgedUnowned?.includes(r.id));
    if (theirs) return deny(EXIT_DENIED, "not_this_plays", lateLine(theirs), { retryable: false, hint: "don't use it. Stop and record this message as a blocker" });
  }

  if (o.consentedAudienceUpdate) {
    const why = audienceUpdateDenial(o, args, classified.help === true);
    if (why) return deny(EXIT_DENIED, "audience_update_denied", why, { retryable: false, hint: "A person approves it at Gate A: gw approve <client>/<play> --gate A --update-audience <id>." });
  }
  if (o.livePause) {
    const why = livePauseDenial(o, command, args, classified.help === true);
    if (why) return deny(EXIT_DENIED, "live_pause_denied", why, { retryable: false, hint: "A person runs gw pause or gw resume <client>/<play> at the terminal." });
  } else if (o.engineSignalCreate) {
    const why = engineSignalDenial(o, command, args, classified.help === true);
    if (why) return deny(EXIT_DENIED, "signal_create_denied", why, { retryable: false, hint: "Only the engine creates a signal Gate A approved, paused, before Build; a person resumes, updates or deletes it (gw action)." });
  } else if (o.personConfirmed) {
    const why = o.stage !== "human" || !o.play || o.play.client !== o.client.id || process.env.GW_STAGE || process.env.GW_PLAY || (classified.cls !== "gated" && !isPersonAction(classified.path))
      ? "a confirmed action needs a person, a play in this client, and a supported gated command"
      : null;
    if (why) return deny(EXIT_DENIED, "action_denied", why, { retryable: false, hint: "see gw help action" });
  } else if (o.engineGoLive) {
    const why = goLiveEditDenial(o, command, args, classified.help === true);
    if (why) return deny(EXIT_DENIED, "go_live_edit_denied", why, { retryable: false, hint: "Only Publish applies golive.md, after Gate B, to the approved draft." });
  } else if (classified.cls === "gated" && o.stage === "publish" && (args.includes("--") || !PUBLISH_STAGE_GATED.has(classified.path.join(" "))) &&
    !(o.engineSubmission && ["workflows groups publish-as-function", "routines create"].includes(classified.path.join(" ")))) {
    return deny(EXIT_DENIED, "stage_permission_denied", "Publish only publishes the approved workflow; it cannot run person actions", { retryable: false, hint: classHint("gated", classified.path) });
  } else if (!allowed.includes(classified.cls) && !buildTest && !human) {
    return deny(
      EXIT_DENIED,
      "stage_permission_denied",
      `stage ${o.stage} may run ${allowed.join("/") || "no"} Clay commands; \`clay ${classified.path.join(" ")}\` is ${classified.cls} (${classified.reason})`,
      {
        retryable: false,
        hint: triggerStatus
          ? "a person pauses a live play with gw pause <client>/<play> and starts it again with gw resume, or changes one trigger in the Clay UI; a stage never changes a client's automation"
          : o.stage === "human" && command === "workflows nodes delete" && o.play
          ? `use \`gw action ${refString(o.play)} --confirm -- clay workflows nodes delete <workflowId> <nodeId>\`, then \`gw retry --from audit\``
          : o.stage === "human" && classified.cls !== "never"
            ? `people at the terminal may run read, segment and schema commands; ${classHint(classified.cls, classified.path)}`
            : classHint(classified.cls, classified.path),
      },
    );
  }

  const writingPlay = classified.cls !== "read" && o.play ? loadPlay(o.factory, o.play) : undefined;
  if (classified.cls === "segment" && writingPlay?.deliverable === "segment" &&
    (!o.engineSegmentSave || o.stage !== "gate_a" || writingPlay.stage !== "gate_a" || writingPlay.status !== "gate" ||
      o.client.id !== writingPlay.client || classified.path.join(" ") !== "audiences create")) {
    return deny(EXIT_DENIED, "segment_gate_required", "Only the engine may save the counted segment during Gate A approval.", {
      retryable: false, hint: "Review spec.md, segment.json and segment-count.json, then approve or reject Gate A.",
    });
  }
  const functionPlay = writingPlay && buildsFunction(writingPlay.deliverable) ? o.play : undefined;
  if (command === "routines create" && writingPlay?.deliverable === "routine" && (!o.engineSubmission || o.stage !== "publish")) {
    return deny(EXIT_DENIED, "routine_register_denied", "Only the engine registers a routine play's tested function, after Gate B", { retryable: false, hint: "Finish Verify and approve Gate B." });
  }
  const searchPlay = writingPlay?.deliverable === "one_off_search" ? writingPlay : undefined;
  const engineSearch = command === "searches query-mode run" && !!o.engineSearchId;
  if (engineSearch || (searchPlay && classified.cls === "spend")) {
    const { flags, positionals } = argParts(args, classified.path.length);
    const limit = Number(flags.get("--limit"));
    if (!engineSearch || !searchPlay || o.stage !== "publish" || searchPlay.stage !== "publish" || searchPlay.status !== "running" || o.client.id !== searchPlay.client ||
      !isGateApproved(o.factory, searchPlay, "A") || positionals.length !== 1 || positionals[0] !== o.engineSearchId || flags.size !== 1 ||
      args.slice(classified.path.length).filter((a) => a.startsWith("-")).length !== 1 || !Number.isInteger(limit) || limit < 1 || limit > 500) {
      return deny(EXIT_DENIED, "search_run_denied", "Only the engine pages a one-off search, after Gate A, within the approved maximum", {
        retryable: false, hint: "Size the search with searches preview create or query-mode create; approve Gate A to run it.",
      });
    }
  }
  const targetWorkflow = o.personConfirmed && command === "workflows groups publish-as-function" ? actionTarget(classified.path, args)?.id : undefined;
  const ownerRef = targetWorkflow ? workflowOwner(o.factory, o.client.id, targetWorkflow) : null;
  const ownerState = ownerRef && existsSync(join(playDir(o.factory, parseRef(ownerRef)), "state.json")) ? loadPlay(o.factory, parseRef(ownerRef)) : undefined;
  const ownerBuildsFunction = !!ownerState && buildsFunction(ownerState.deliverable);
  if (args.includes("publish-as-function") && !(o.personConfirmed && !functionPlay && !ownerBuildsFunction) &&
    (!o.engineSubmission || !functionPlay || o.stage !== "publish" || classified.path.join(" ") !== "workflows groups publish-as-function")) {
    return deny(EXIT_DENIED, "function_publish_denied", "Only the engine publishes a verified function group after Gate B", { retryable: false, hint: "Finish Verify and approve Gate B." });
  }
  if (o.personConfirmed && o.play) {
    const why = personActionDenial(o.factory, o.play, classified.path, args, o.acknowledgedUnowned);
    if (why) return deny(EXIT_DENIED, "action_denied", why, { retryable: false, hint: "see gw help action" });
  }

  if (classified.cls === "sizing") {
    const preview = classified.path[1] === "preview";
    const { flags, positionals } = argParts(args, classified.path.length);
    const flagCount = args.slice(classified.path.length).filter((a) => a.startsWith("-")).length;
    const entity = /^\s*select\s+from\s+(people|companies)\b/i.exec(flags.get("--query") ?? "")?.[1]?.toLowerCase();
    if (!entity || positionals.length || flagCount !== (preview ? 2 : 1) || (preview && flags.get("--entity-type") !== entity)) {
      return deny(EXIT_DENIED, "search_sizing_denied", "sizing requires a people or companies select query with no extra flags", {
        retryable: true,
        hint: preview ? "use searches preview create --entity-type people|companies --query '<matching select query>'" : "use searches query-mode create --query '<select query>'",
      });
    }
  }

  if (!classified.help && o.stage !== "human" && classified.path[0] === "tables") {
    const inventory = ["tables list", "tables get", "tables columns list", "tables columns get", "tables query-usage"];
    if (classified.cls !== "read" || !inventory.includes(command)) {
      const id = args[classified.path.length];
      const singleTable = classified.cls === "read" && ["tables rows list", "tables rows get", "tables query-live"].includes(command);
      const play = o.play && loadPlay(o.factory, o.play);
      const consent = play && play.deliverable === "workflow" && play.client === o.client.id && play.stage === o.stage && play.status === "running"
        && (o.stage === "build" || o.stage === "verify") && singleTable && id && /^t_[A-Za-z0-9]+$/.test(id)
        ? currentApproval(o.factory, play, "A")?.tableConsent : undefined;
      if (!consent || consent.mode !== o.mode || consent.workspaceId !== o.client.clayWorkspaceId || !consent.uses.includes(`source:${id}`)) {
        return deny(EXIT_DENIED, "table_use_denied", "This stage has no matching Gate A consent for that table operation.", {
          retryable: false,
          hint: "Build and Verify may read an approved source:t_ID via tables rows list/get or query-live (table ID first). Destinations are manual imports; no table writes or multi-table queries.",
        });
      }
    }
  }

  // A run export can carry every run in the workspace, and the login places no limit on it. A stage may export
  // only its own play's workflow; without a workflow id Clay exports all runs, so that form is refused too.
  // People (including `gw export`) keep the unrestricted read; `runs list` and `runs get` stay plain reads.
  if (!classified.help && command === "workflows runs export start" && o.stage !== "human") {
    const target = args[classified.path.length];
    if (!target || !/^wf_[A-Za-z0-9_-]+$/.test(target) || !workflowScope(o.factory, o.client, o.play).ids.has(target)) {
      return deny(EXIT_DENIED, "workflow_scope_denied",
        "a run export must name a workflow this play owns; without a workflow id Clay exports every run in the workspace", {
        retryable: true,
        hint: "name the play's workflow id right after start (`workflows runs export start <workflowId> --node <nodeId>`); to read runs, use `workflows runs list <workflowId>` or `workflows runs get <runId>`; a person writes a play's results CSV with `gw export <client>/<play>`",
      });
    }
  }

  const needsScope = !classified.help && (classified.cls === "build" || classified.cls === "testdata" || classified.cls === "spend") && !engineSearch;
  const creates = command === "workflows create";
  const sandbox = command === "workflows code test";
  const triggerTarget = command === "workflows triggers update" || command === "workflows triggers delete" || command.startsWith("workflows triggers csv ");
  const target = args[classified.path.length];
  const scope = needsScope ? workflowScope(o.factory, o.client, o.play) : undefined;
  const scopeDenied = (msg: string) => deny(EXIT_DENIED, "workflow_scope_denied", msg, {
    retryable: true,
    hint: "put the play's workflow id (or its trigger id for trigger commands) immediately after the command, before flags; use gw show and the play's build artifacts",
  });
  if (needsScope && !approval) {
    if (o.play && o.play.client !== o.client.id) return scopeDenied("the play and Clay client do not match");
    if (!creates && !o.play) return scopeDenied("workflow edits and tests need a play");
    if (!creates && !sandbox && !triggerTarget) {
      if (classified.path[0] !== "workflows" || command === "workflows actions test" || !target || !scope?.ids.has(target) || !/^wf_[A-Za-z0-9_-]+$/.test(target)) {
        // Clay 1.32 takes both ids, and a run id says nothing about who owns its workflow.
        if ((command === "workflows runs pause" || command === "workflows runs resume") && target?.startsWith("wfr_")) {
          return scopeDenied(`\`clay ${command}\` takes <workflowId> <runId>: put the play's workflow id before the run id`);
        }
        return scopeDenied("this command must target a workflow owned by this play");
      }
      workflowId = target;
    }
    if (triggerTarget && (!target || !scope?.ids.size)) {
      return scopeDenied("this command must target a trigger of a workflow owned by this play");
    }
  }

  // clayx's classes, sizing guards and output parsing come from the reviewed command tree of the pinned CLI;
  // another version's writes were never reviewed, so only reads run against it.
  if (o.mode === "live" && classified.cls !== "read") {
    const bin = clayBin();
    const found = installedClayVersion(bin);
    if (found !== known.version) {
      return deny(EXIT_DENIED, "clay_version_mismatch", `\`${bin}\` is ${found ? `Clay CLI ${found}` : "not a Clay CLI that reports its version"}; Greenware's reviewed commands are for ${known.version}, so it only runs reads against it`, {
        retryable: false,
        installed: found,
        required: known.version,
        hint: process.env.GW_CLAY_BIN !== undefined
          ? `a person sets GW_CLAY_BIN to Clay ${known.version}, or unsets it and runs \`gw doctor --fix\`; record it as a blocker`
          : "a person runs `gw doctor --fix` to install the pinned Clay CLI; record it as a blocker",
      });
    }
  }

  // One client = one Clay login = one workspace. Non-read commands require a pinned workspace.
  const expected = o.client.clayWorkspaceId;
  if (!expected && classified.cls !== "read") {
    return deny(EXIT_WORKSPACE, "workspace_unpinned", `client ${o.client.id} has no clayWorkspaceId pinned; set it in client.yaml before any non-read Clay command`, {
      retryable: false,
      hint: `a person runs \`gw client login ${o.client.id}\` (or \`gw client pin ${o.client.id}\`); agents can't pin a workspace. Record it as a blocker`,
    });
  }
  if (expected && !(classified.path.length === 1 && classified.path[0] === "whoami")) {
    // Reads may reuse a recent pass in this process (every response's workspace is still checked below);
    // anything that changes Clay checks the login every time.
    const key = `${clayConfigHome(o.factory, o.client)}|${expected}|${o.mode}`;
    const fresh = classified.cls === "read" && lastWorkspaceCheck(o.factory, key) > Date.now() - WORKSPACE_CHECK_TTL_MS;
    if (!fresh) {
      const who = exec(["whoami"], o);
      const actual = workspaceIdOf(parseJson(who.stdout));
      const busy = clayPassing(who);
      if (who.exitCode === 5 || (busy && busy.kind !== "login")) {
        forgetWorkspaceCheck(o.factory, key);
        return deny(EXIT_WORKSPACE_UNAVAILABLE, "workspace_check_unavailable", `workspace check unavailable: Clay's whoami failed with exit ${who.exitCode}, so the login for client ${o.client.id} could not be checked`, {
          retryable: true,
          ...(busy ? { cause: busy.kind, ...(busy.retryAfterMs ? { retryAfter: Math.ceil(busy.retryAfterMs / 1000) } : {}) } : {}),
          hint: "Clay was busy or unreachable and nothing was sent; wait a moment and run the same command again. If it keeps failing, record it as a blocker rather than a wrong workspace",
        });
      }
      const authCode = clayErrorCode(who.stderr);
      if (loginRejected(who)) {
        forgetWorkspaceCheck(o.factory, key);
        return deny(EXIT_WORKSPACE, "clay_session_expired", `Clay session expired or was rejected: client ${o.client.id}'s login is no longer valid (whoami exit ${who.exitCode}${authCode ? `, ${authCode}` : ""}); run \`gw client login ${o.client.id}\``, {
          retryable: false,
          hint: `a person signs the client in once with \`gw client login ${o.client.id}\` in their own terminal; \`gw retry\` then resumes the same attempt`,
        });
      }
      if (who.exitCode !== 0 || actual !== expected) {
        forgetWorkspaceCheck(o.factory, key);
        return deny(EXIT_WORKSPACE, "workspace_mismatch", `workspace check failed: client ${o.client.id} expects ${expected}, Clay login resolves to ${actual ?? "unknown"}`, {
          retryable: false,
          hint: `stop and record it as a risk; a person checks the client's Clay login (\`gw client login ${o.client.id}\`)`,
        });
      }
      rememberWorkspaceCheck(o.factory, key);
    }
  }

  // A consented Gate A update passed its own checks above, and may change an audience the factory didn't create.
  if ((classified.cls === "segment" || classified.cls === "schema") && !o.consentedAudienceUpdate) {
    const why = segmentDenial(o, args, classified.path);
    if (why) {
      return deny(EXIT_DENIED, "segment_denied", why, {
        retryable: true,
        hint: `fix the arguments: names start with "${SEGMENT_PREFIX} ", a stage only updates audiences its own play created, and never the filter of a cut Gate A approved`,
      });
    }
  }

  if (!classified.help && o.stage === "human" && command === "audiences update" && !o.consentedAudienceUpdate && !o.audienceChecked && args.some((a) => /^--(?:clear-)?filter(?:=|$)/.test(a))) {
    return deny(EXIT_DENIED, "person_confirmation_required", "a new filter changes who live plays reach, so it is checked against their opt-out lists and a person says yes to it", { retryable: false, hint: "a person runs gw clay audiences update at their own terminal" });
  }

  if (needsScope && triggerTarget) {
    for (const id of scope?.ids ?? []) {
      const response = exec(["workflows", "triggers", "list", "--workflow-id", id], o, METER_CALL_TIMEOUT_MS);
      const list = parseJson(response.stdout) as { data?: Array<{ id: string; reactionSettings?: { workflowId?: string } }> } | undefined;
      const ws = workspaceIdOf(list);
      if (response.exitCode === 0 && (!ws || ws === expected) && Array.isArray(list?.data) &&
        list.data.some((t) => t.id === target && t.reactionSettings?.workflowId === id)) {
        workflowId = id;
        break;
      }
    }
    if (!workflowId) return scopeDenied("the trigger could not be verified as belonging to this play");
  }
  if (!classified.help && (PERSON_CONFIRMATION.has(command) || human?.operation === "delete") && !human?.confirmed && !o.personConfirmed) {
    return deny(EXIT_DENIED, "person_confirmation_required", "a person must confirm this destructive operation", {
      retryable: false,
      hint: command === "workflows nodes delete" && o.play
        ? `run \`gw action ${refString(o.play)} --confirm -- clay workflows nodes delete <workflowId> <nodeId>\`, then \`gw retry --from audit\``
        : command === "workflows test-data delete" || human ? "a person runs gw test-data <client>/<play> delete --rows <ids> --confirm" : "ask a person to review and perform this operation in Clay",
    });
  }
  if ((human || (buildTest && !approval) || (o.personConfirmed && command === "workflows nodes delete")) && workflowId && !isUnpublished(o, workflowId)) {
    return scopeDenied(`workflow ${workflowId} is published or its unpublished status could not be verified`);
  }
  if (command === "workflows nodes test") nodeId = args[classified.path.length + 1];

  // A person's pause or resume was checked against its signed record above (live-pause.ts), and builds nothing.
  if (functionPlay && !o.livePause) {
    const key = classified.path.join(" ");
    // A trigger command names the trigger: its workflow is the one the scope check above resolved.
    const wf = triggerTarget ? workflowId : args[classified.path.length];
    let permitted = false;
    if (o.client.id === functionPlay.client && isGateApproved(o.factory, functionPlay, "A")) {
      if (o.stage === "build" && key === "workflows create") permitted = true;
      else if (o.stage === "build" && key === "workflows code test") {
        // A sandbox with no workflow id. Build tests bypass the stage's class list, so check the play is in Build here.
        permitted = writingPlay?.stage === "build" && (writingPlay.status === "running" || writingPlay.status === "gate");
      } else if (o.stage === "publish") {
        const snap = snapshotOf(o.factory, functionPlay);
        const target = snap?.functionTarget;
        if (key === "workflows groups publish-as-function" && args.length === 5 && snap && target?.tested && target.mode === o.mode && target.workspaceId === expected &&
            target.play === refString(functionPlay) && args[3] === snap.workflowId && args[4] === target.groupId &&
            isGateApproved(o.factory, functionPlay, "B") && target.tested.artifactsHash === functionEvidenceHash(playDir(o.factory, functionPlay))) {
          const latest = exec(["workflows", "snapshots", "list", snap.workflowId], o);
          permitted = latest.exitCode === 0 && (parseJson(latest.stdout) as { data?: { id?: string }[] } | undefined)?.data?.[0]?.id === snap.snapshotId;
        }
        if (key === "routines create" && o.engineSubmission && snap && target?.tested && isGateApproved(o.factory, functionPlay, "B")) {
          const dir = playDir(o.factory, functionPlay);
          const read = (file: string) => {
            try {
              return JSON.parse(readFileSync(join(dir, file), "utf8")) as Record<string, unknown>;
            } catch {
              return {};
            }
          };
          const published = read("published.json");
          const routine = read("routine.json");
          const expectedArgs = ["routines", "create", "workflow", published.functionId, "--name", routine.name, ...(routine.description ? ["--description", routine.description] : [])];
          permitted = writingPlay?.deliverable === "routine" && typeof published.functionId === "string" && published.testedSnapshotId === snap.snapshotId &&
            published.sourceWorkflowId === snap.workflowId && JSON.stringify(args) === JSON.stringify(expectedArgs);
        }
      } else if (o.stage === "verify" && key === "workflows code test") {
        const snap = snapshotOf(o.factory, functionPlay);
        const snapWf = snap?.functionTarget?.play === refString(functionPlay) && snap.functionTarget.mode === o.mode &&
          snap.functionTarget.workspaceId === expected ? snap.workflowId : null;
        if (snap && snapWf) {
          const draft = exec(["workflows", "get", snapWf], o);
          const current = parseJson(draft.stdout) as { id?: string; publishedSnapshotId?: string | null } | undefined;
          if (draft.exitCode === 0 && current?.id === snapWf && current.publishedSnapshotId === null) {
            const latest = exec(["workflows", "snapshots", "list", snapWf], o);
            permitted = latest.exitCode === 0 && (parseJson(latest.stdout) as { data?: { id?: string }[] } | undefined)?.data?.[0]?.id === snap.snapshotId;
          }
        }
      } else if (wf && loadResources(o.factory, o.client).some((r) => r.kind === "workflow" && r.id === wf && r.play === refString(functionPlay) && r.stage === "build")) {
        const build = o.stage === "build" && [
          "workflows update", "workflows nodes create", "workflows nodes insert", "workflows nodes update",
          "workflows triggers create", "workflows triggers update", "workflows triggers csv upload",
          "workflows groups create", "workflows groups add-nodes", "workflows groups remove-nodes",
          "workflows graph format", "workflows set-outputs", "workflows upsert-outputs",
        ].includes(key);
        const { flags, positionals } = argParts(args, classified.path.length);
        const boundedRows = flags.get("--rows")?.split(",");
        const boundedTest = key === "workflows test-data run" && positionals.length === 1 && boundedRows && boundedRows.length <= 10 &&
          boundedRows.every((r) => /^wfts_[A-Za-z0-9]+$/.test(r)) && [...flags.keys()].every((k) => BOUNDED_TEST_FLAGS.has(k)) &&
          args.slice(4).filter((a) => a.startsWith("-")).length === flags.size;
        const snap = o.stage === "verify" ? snapshotOf(o.factory, functionPlay) : null;
        const verify = snap?.functionTarget?.play === refString(functionPlay) && snap.functionTarget.mode === o.mode &&
          snap.functionTarget.workspaceId === expected && snap.workflowId === wf &&
          (key === "workflows test-data seed" || key === "workflows test-data add" || key === "workflows nodes test" || boundedTest);
        if (build || verify) {
          const draft = exec(["workflows", "get", wf], o);
          const current = parseJson(draft.stdout) as { id?: string; publishedSnapshotId?: string | null } | undefined;
          permitted = draft.exitCode === 0 && current?.id === wf && current.publishedSnapshotId === null;
          if (permitted && verify && snap) {
            const latest = exec(["workflows", "snapshots", "list", wf], o);
            permitted = latest.exitCode === 0 && (parseJson(latest.stdout) as { data?: { id?: string }[] } | undefined)?.data?.[0]?.id === snap.snapshotId;
          }
        }
      }
    }
    if (!permitted) return deny(EXIT_DENIED, "function_target_denied", "Function plays may only build and test their own unpublished draft and publish its verified group", {
      retryable: false, hint: "Use this play's own draft and bounded test-data rows; never publish its parent workflow.",
    });
  }

  // A stage stops or resumes only runs its own play's calls started, never a client's: Clay must have named each one.
  if (o.play && o.stage !== "human" && !classified.help && ["workflows runs pause", "workflows runs bulk pause", "workflows runs resume"].includes(command)) {
    const bulk = command === "workflows runs bulk pause";
    const { given, positionals } = argParts(args, classified.path.length);
    const ids = bulk ? given.flatMap(([flag, id]) => (flag === "--run-id" ? [id] : [])) : [positionals[1] ?? ""];
    const { runs } = readMeter(o.factory, o.play, o.mode);
    const other = ids.find((id) => !runs.get(id)?.kind || runs.get(id)!.found);
    const filter = bulk && given.some(([flag]) => !BULK_PAUSE_FLAGS.has(flag));
    if (!ids.length || filter || other !== undefined) {
      return deny(EXIT_DENIED, "run_not_started_by_play", `${!ids.length || filter ? "a bulk pause by anything but --run-id would reach every matching run" : other ? `no test call of ${refString(o.play)} named run ${other.slice(0, 60)}` : "the run isn't named"}, and a stage may ${command.endsWith("resume") ? "resume" : "pause"} only runs this play's own test calls started`, {
        retryable: false,
        hint: `leave other runs alone. Name this play's own runs${bulk ? " (--run-id <runId>, repeated)" : ""}; a person pauses or resumes any other in Clay`,
      });
    }
  }

  // Hard credit ceiling per play, on what Clay has metered (ORCHID-740). No estimate is asked for or relied on.
  if (classified.cls === "spend" && o.play && !classified.help) {
    const live = loadPlay(o.factory, o.play);
    if (live.goLive === "applying") {
      return deny(EXIT_DENIED, "go_live_no_spend", `play ${refString(o.play)} is in its go-live pass: the draft is in production mode, so test runs, node tests and seeding are refused`, {
        retryable: false,
        hint: "read the draft back with graph get and nodes get, and carry earlier verdicts forward. To test again, a person rejects Gate B to Build",
      });
    }
    // A test run runs the draft for real, on the opt-out lists Build put in it: the same check as at Gate B and Publish.
    if ((o.stage === "verify" || human) && !STOPS_RUNS.has(command) && command !== "workflows code test") {
      const old = suppressionListDrift(o.factory, o.play, snapshotOf(o.factory, o.play)?.suppressionHashes);
      if (old.length) {
        const ref = refString(o.play);
        const back = human && live.stage === "gate_b" ? `gw reject ${ref} --gate B --to build --comment "rebuild with the updated ${old[0]} suppression list"` : `gw retry ${ref} --from build`;
        return deny(EXIT_DENIED, "suppression_list_changed", `the suppression list${old.length === 1 ? "" : "s"} ${old.map((x) => `"${x}"`).join(", ")} changed after Build, and the draft still holds the earlier one: a test run could contact somebody on the new list`, {
          retryable: false,
          hint: `${human ? "" : "stop starting runs and record this as a blocker. "}Build puts the updated list in the draft; a person sends it back: ${back}`,
        });
      }
    }
    if (buildTest && workflowId && (!nodeId || !/^[A-Za-z0-9_:-]+$/.test(nodeId))) return scopeDenied("put the node id immediately after the workflow id");
    const plan = engineSearch ? { runs: 0 } : spendPlan(command, args, classified.path.length, nodeId, human ? { runs: heldRuns, part: heldPart, onward: heldPart && heldFromSource } : undefined, workflowId ?? "<workflowId>", () => (workflowId ? datasetTrigger(o, workflowId) : undefined));
    if (typeof plan === "string") {
      return deny(EXIT_BUDGET, "budget_unbounded", plan, {
        retryable: true,
        hint: plan.includes("never names the runs it starts")
          ? "follow the message; this command is refused however it is written"
          : "bound the call so its cost can be limited: name each test row once (test-data run --rows a,b,c); --all, --record-ids, --replay, --live and runs test --trigger are refused",
      });
    }
    // Stopping runs is never refused for money.
    if (!STOPS_RUNS.has(command)) {
      const refusal = spendRefusal(o, o.play, scope?.ids ?? new Set(), { plan, buildTest, workflowId, rows: rowsNamed(args) });
      if (typeof refusal === "function") return refusal(deny);
      starts = refusal;
    }
    // Last, so it judges the draft as it is when the command is sent. No edit through gw lands while it judges, and
    // none lands in what it read until Clay has answered.
    let hold: DraftHold | undefined;
    if (!["nothing", "refused", undefined].includes(RUNS[command]?.runs)) {
      const got = holdDrafts(o.factory, o.client.id, "test", null, draftWait(o), whose(o, "test", workflowId));
      if ("busy" in got) return deny(EXIT_DENIED, "draft_busy", "another gw command is changing a draft of this client right now, or was cut off a moment ago while it did, and a test starts only from drafts that stand still; nothing was started", { retryable: true, hint: DRAFT_BUSY_HINT });
      hold = got;
      done.push(got.release);
    }
    const read = new Set(workflowId ? [workflowId] : []);
    const { refusal: outside, leaves, judged } = outsideRefusal(o, o.play, args, classified.path, workflowId, approval ? { test: heldTest, rows: heldRows, typed: heldTyped, sourceRun, nodeId: testNode ?? nodeId, fromHere: heldFromSource, unrecorded: heldUnrecorded, byPerson: heldByPerson } : undefined, (words) => words.forEach((w) => read.add(w)));
    if (outside) {
      const { code, message, ...details } = outside;
      return { denied: { ...denial(o, classified, EXIT_DENIED, code, message, details), ...(judged ? { judged } : {}) } };
    }
    const held = approval ? { ...(heldRows ? { rows: heldRows } : {}), ...(sourceRun ? { sourceRun } : {}), ...(heldTyped ? { typed: true as const } : {}) } : undefined;
    if (starts) starts = { ...starts, ...(leaves ? { leaves } : {}), ...(judged ? { judged } : {}), ...(held ? { held } : {}) };
    hold?.narrow([...read]);
  }

  // Help requests run only `<path> --help`: a "--help" placed as an option value must never smuggle the real command through.
  const runArgs = classified.help ? [...classified.path, "--help"] : clampWait(args);
  return { classified, expected, runArgs, workflowId, buildTest, ...(starts ? { starts } : {}), ...(recordIds ? { recordIds } : {}), ...(stdin === undefined ? {} : { stdin }) };
}

/**
 * Twin mode answers help itself, from the command list (src/clay/commands.json): nothing is dispatched,
 * so a help request can never create, change or spend anything.
 */
function twinHelp(o: ClayCallOptions, classified: Classified): { exitCode: number; stdout: string; stderr: string } {
  const path = classified.path;
  const subcommands = subcommandsOf(path);
  const leaf = path.length > 0 && subcommands.length === 0;
  const cls = leaf ? classify(path).cls : undefined;
  const stages = cls ? permittedStagesFor(path, cls) : [];
  if (BUILD_TESTS.has(path.join(" "))) stages.unshift("build");
  const help = {
    command: `clay ${path.join(" ")}`.trim(),
    simulated: true,
    note: "simulated Clay (twin): help comes from Greenware's list of Clay commands; flags and descriptions are not modelled",
    subcommands: subcommands.map((s) => `${path.length ? `${path.join(" ")} ` : ""}${s}`),
    ...(cls ? { class: cls, thisStageMayRun: classesForCall(o).includes(cls) || (o.stage === "build" && BUILD_TESTS.has(path.join(" ")) && (!o.play || loadPlay(o.factory, o.play).deliverable === "workflow")), permittedStages: stages } : {}),
  };
  return { exitCode: 0, stdout: `${JSON.stringify(help)}\n`, stderr: "" };
}

/** Commands whose success creates something Greenware owns, and what kind of thing. */
const CREATES: Record<string, ResourceKind> = {
  "audiences create": "audience",
  "audiences fields create": "field",
  "workflows create": "workflow",
  "signals create": "signal",
  "schedules create": "schedule",
  "workflows alerts create": "alert",
  "routines create": "routine",
  "workflows groups publish-as-function": "function",
};

function createdKind(path: string[]): ResourceKind | null {
  return CREATES[path.join(" ")] ?? null;
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** The id Clay confirmed for a create, from the shape each command answers with. */
function receiptOf(kind: ResourceKind, json: unknown): { id: string; name?: string; entityType?: string; dataType?: string } | null {
  if (!json || typeof json !== "object") return null;
  const j = json as { id?: unknown; name?: unknown; entityType?: unknown; dataType?: unknown; operation?: unknown; workflow?: { id?: unknown; name?: unknown } };
  const id = kind === "function" ? (j.operation === "published" ? str(j.workflow?.id) : undefined) : str(j.id);
  if (!id) return null;
  return { id, name: str(kind === "function" ? j.workflow?.name : j.name), entityType: str(j.entityType), dataType: str(j.dataType) };
}

/** The name the create asked for: `--name`, or `name` in inline `--input` JSON. Functions and unnamed signals have none to adopt by. */
function requestedName(kind: ResourceKind, args: string[], pathLen: number): string {
  if (kind === "function") return "";
  const flags = argParts(args, pathLen).flags;
  const named = flags.get("--name");
  if (named) return named;
  try {
    const input = JSON.parse(flags.get("--input") ?? "") as { name?: unknown };
    return str(input?.name) ?? "";
  } catch {
    return "";
  }
}

/** What a call creates, and the name it asks for: empty when the ledger leaves that out. */
export function whatItCreates(args: string[]): { kind: ResourceKind; name: string } | null {
  const { path, help } = classify(args);
  const kind = help ? null : createdKind(path);
  return kind && { kind, name: requestedName(kind, args, path.length) };
}

/** Record what Clay just created in the client's resource registry; an unreadable answer leaves a pending entry. */
function recordResource(o: ClayCallOptions, args: string[], classified: Classified, json: unknown, sent: { call?: string; since: string }): void {
  if (classified.path.join(" ") === "workflows groups create") {
    const group = z.object({ operation: z.literal("created"), nodeGroup: z.object({ id: z.string().min(1), name: z.string() }) }).safeParse(json);
    if (group.success) addResource(o.factory, o.client, {
      kind: "node-group", ...group.data.nodeGroup, workflowId: args[3], createdAt: nowIso(), stage: o.stage, play: o.play ? refString(o.play) : null,
    });
    return;
  }
  const kind = createdKind(classified.path);
  if (!kind) return;
  const flags = argParts(args, classified.path.length).flags;
  const receipt = receiptOf(kind, json);
  const base = {
    kind,
    name: receipt?.name ?? requestedName(kind, args, classified.path.length),
    entityType: receipt?.entityType ?? flags.get("--entity-type"),
    dataType: receipt?.dataType ?? flags.get("--data-type"),
    ...(kind === "alert" || kind === "function" ? { workflowId: args[classified.path.length] } : {}),
    createdAt: nowIso(),
    stage: o.stage,
    play: o.play ? refString(o.play) : null,
    workspaceId: o.client.clayWorkspaceId ?? undefined,
    mode: o.mode,
  };
  if (receipt) addResource(o.factory, o.client, { ...base, id: receipt.id });
  else if (kind !== "function") addPendingResource(o.factory, o.client, { ...base, ...sent });
}

/** A create that failed ambiguously (exit 1, 5 or 81) may still have finished in Clay: leave a pending entry to read back later. */
function recordAmbiguousCreate(o: ClayCallOptions, args: string[], sent: { call?: string; since: string }): void {
  const asked = askedFor(o, args, sent);
  if (asked) addPendingResource(o.factory, o.client, asked);
}

/** The registry's entry for what a create asked Clay to make, without the id nobody knows. Null when the call creates nothing gw looks for. */
export function askedFor(o: ClayCallOptions, args: string[], sent: { call?: string; since: string }): Omit<FactoryResource, "id" | "pending"> | null {
  const classified = classify(args);
  const kind = classified.help ? null : createdKind(classified.path);
  if (!kind || kind === "function") return null;
  const flags = argParts(args, classified.path.length).flags;
  return {
    kind,
    name: requestedName(kind, args, classified.path.length),
    entityType: flags.get("--entity-type"),
    dataType: flags.get("--data-type"),
    ...(kind === "alert" ? { workflowId: args[classified.path.length] } : {}),
    createdAt: nowIso(),
    stage: o.stage,
    play: o.play ? refString(o.play) : null,
    workspaceId: o.client.clayWorkspaceId ?? undefined,
    mode: o.mode,
    ...sent,
  };
}

/** Commands that end a registered resource's life; once Clay confirms one, retire skips that entry. */
function markRetiredByCommand(o: ClayCallOptions, args: string[], classified: Classified): void {
  const path = classified.path.join(" ");
  const target = args[classified.path.length];
  const hide = args.some((a, i) => (a === "--hidden" && args[i + 1] === "true") || a === "--hidden=true");
  const kind: ResourceKind | null = path === "audiences archive" ? "audience" : path === "audiences fields delete" || (path === "audiences fields update" && hide) ? "field"
    : path === "signals delete" ? "signal" : path === "schedules delete" ? "schedule" : null;
  if (kind && target) markResourceRetired(o.factory, o.client, kind, target);
}

export type Readback =
  | { state: "adopted"; resource: FactoryResource; found: Found }
  /** `older`: those of its name that were there before the create was sent. `theirs`: those a person said aren't this play's. `said`: a person recorded that the create made nothing. */
  | { state: "gone"; older?: Found[]; theirs?: string[]; said?: true }
  | { state: "ambiguous"; found: Found[]; ask: string }
  /** `ask`: what a person records or does to settle it. `found`: Clay was read, and this is what it holds of that name. */
  | { state: "unreadable"; reason: string; ask?: string; found?: Found[] }
  | { state: "refused"; result: ClayCallResult };

function readbackArgs(r: FactoryResource): string[] | null {
  switch (r.kind) {
    case "audience": return r.entityType ? ["audiences", "list", "--entity-type", r.entityType] : null;
    case "field": return r.entityType ? ["audiences", "fields", "list", "--entity-type", r.entityType, "--include-system"] : null;
    case "workflow": return ["workflows", "list"];
    case "signal": return ["signals", "list"];
    case "schedule": return ["schedules", "list"];
    case "routine": return ["routines", "list"];
    case "alert": return r.workflowId ? ["workflows", "alerts", "list", r.workflowId] : null;
    default: return null;
  }
}

/** A walk this long is not finishing: Clay's pages hold 50 rows or more. */
const MAX_LIST_PAGES = 1000;

/**
 * Every row of a cursor-paged Clay list. `read` runs one call with the cursor arguments and returns its JSON
 * (undefined when it failed). Null when the walk can't finish (a page that isn't a list, a repeated cursor):
 * part of a list is never returned as the whole.
 */
export function allPages<T>(read: (cursor: string[]) => unknown): T[] | null {
  const rows: T[] = [];
  const seen = new Set<string>();
  let cursor: string[] = [];
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const body = read(cursor);
    const data = Array.isArray(body) ? body : (body as { data?: unknown } | undefined)?.data;
    if (!Array.isArray(data)) return null;
    rows.push(...(data as T[]));
    const next = Array.isArray(body) ? undefined : (body as { cursor?: unknown }).cursor;
    if (typeof next !== "string" || !next) return rows;
    if (seen.has(next)) return null;
    seen.add(next);
    cursor = ["--cursor", next];
  }
  return null;
}

interface CreateOf { call?: string; since?: string; until?: string; outcome?: "happened" | "did-not-happen"; use?: string; stage?: string; answerable?: boolean }
/** The create a pending entry stands for: its id in the ledger, when it was sent and when it ended, and what a person recorded of it. An older gw's entry has neither, so the ledger is asked by name. */
function createOf(o: ClayCallOptions, pending: FactoryResource): CreateOf {
  const ledger = readLedger(o.factory, o.client.id);
  // One that was cut off has only its started line, and a person's answer to it counts as much.
  const cut = pending.call ? [...ledger.resolved, ...ledger.interrupted].find((c) => c.callId === pending.call) as (LedgerStart & { resolution?: LedgerResolution }) | undefined : undefined;
  if (cut) return { call: cut.callId, since: cut.ts, until: cut.deadline, outcome: cut.resolution?.outcome, use: cut.resolution?.use, stage: cut.stage, answerable: true };
  const calls = ledger.calls.filter((c) => c.callId && c.play === pending.play && c.mode === (pending.mode ?? o.mode) && (pending.call ? c.callId === pending.call : unansweredCall(c)));
  const c = calls.filter((x) => {
    const path = classify(x.args).path;
    return pending.call !== undefined || (createdKind(path) === pending.kind && requestedName(pending.kind, x.args, path.length) === pending.name);
  }).at(-1);
  return { call: pending.call ?? c?.callId, since: pending.since ?? c?.began, until: c?.ts ?? pending.createdAt, outcome: c?.resolution?.outcome, use: c?.resolution?.use, stage: c?.stage, answerable: !!c && unansweredCall(c) };
}
/** The entry of a create that Clay answered unclearly and nobody has settled yet, by its call. */
export const pendingCreate = (o: ClayCallOptions, callId: string): FactoryResource | undefined =>
  loadResources(o.factory, o.client).find((r) => r.pending && (r.call ? r.call === callId : createOf(o, r).call === callId));

/** How a person settles what a create made. Build's own workflows and audiences are shown to them as they answer (said-done.ts). `renamed`: nothing has the name now, so it may have another. */
function askAbout(o: ClayCallOptions, pending: FactoryResource, c: CreateOf, found: Found[] = [], renamed = false): string {
  const again = "Then run this again";
  const back = renamed ? `If somebody renamed what the create made, give it the name ${JSON.stringify(pending.name)} again in Clay, then run this again. ` : "";
  if (!c.call || !c.answerable) return `${back}${found.length > 1 ? "Give those that aren't this play's" : "If it isn't this play's, give it"} another name in Clay, then run this again`;
  if ((pending.kind === "workflow" || pending.kind === "audience") && AGENT_WRITES.has(c.stage ?? "")) return `${back}Look in Clay and record what became of the create: ${resolveCallCommand(o.client.id, c.call)}. ${again}`;
  const record = `gw client resolve-call ${o.client.id} ${c.call}`;
  const usable = found.filter((x) => (!x.why || confirmable(x.why)) && /^[\w:-]+$/.test(x.id)).slice(0, 5);
  const uses = usable.map((x) => `If ${found.length > 1 ? x.id : "that"} is what the create made: ${record} happened --use ${x.id}. `).join("");
  const none = found.length > 1 ? "If none of them is" : uses ? "If it isn't" : found.length ? "It isn't used, so record that the create made nothing" : "If the create made nothing";
  return `${back}${uses}${none}: ${record} did-not-happen. ${again}`;
}

/**
 * What a person named with `--use`, read in Clay before their answer is recorded. Refused unless it is of the kind and the
 * name the create asked for, belongs to nothing else, and can be what it made but for what only the person can tell.
 * `not`: Clay was read, so it is the answer that doesn't fit.
 */
export function checkUse(o: ClayCallOptions, pending: FactoryResource, use: string): { found: Found } | { refused: string; not?: true } {
  const list = readbackArgs(pending);
  const id = JSON.stringify(use.slice(0, 80));
  if (!list || !pending.name) return { refused: `The create gave no ${pending.name ? "place to look in" : "name"}, so Greenware can't check that ${id} is what it made, and doesn't use it.`, not: true };
  const clay = clayReads(o);
  const unread = (why: string) => ({ refused: `Greenware couldn't look ${id} up in Clay. ${clay.refused?.() ?? `${why}. Try again when Clay answers.`}` });
  const rows = clay.rows(list);
  if (!rows) return unread(`\`clay ${classify(list).path.join(" ")}\` didn't answer with a complete list`);
  const row = rows.find((r) => r?.id === use);
  if (!row) return { refused: `Clay lists no ${pending.kind} with the id ${id}, and the create was for a ${pending.kind} named ${JSON.stringify(pending.name)}.`, not: true };
  const { call, since, until } = createOf(o, pending);
  const j = canBeMadeBy({ kind: pending.kind, row, since, until, read: clay.json });
  if ("unread" in j) return unread(j.unread);
  const refused = (why: string, more = "") => ({ refused: `Clay shows the ${pending.kind} ${foundLine(j.found)}, and ${why}. Greenware doesn't use it.${more}`, not: true as const });
  if (row.name !== pending.name) {
    const name = JSON.stringify(pending.name);
    return refused(`the create asked for one named ${name}`, !j.found.why || confirmable(j.found.why) ? ` If it is what the create made, give it the name ${name} again in Clay, then run this again.` : "");
  }
  // Its own only as what this very call was taken to have made: two entries that name no call aren't of the same one.
  const holds = clay.owned.filter((r) => !r.pending && r.kind === pending.kind && r.id === use);
  if (holds.some((r) => r.play !== pending.play || !(r.id === pending.id || (call !== undefined && r.fromCall === call)))) return refused(whyNot({ ...j.found, why: "another play's" })!);
  if (notOurs(o.factory, o.client.id, { kind: pending.kind, name: pending.name, play: pending.play, call }).ids.has(use)) return refused(whyNot({ ...j.found, why: "said not ours" })!);
  return j.found.why && !confirmable(j.found.why) ? refused(whyNot(j.found)!) : { found: j.found };
}

/**
 * What Clay calls something of the registry now, for a person who is about to change it. `gone`: Clay no longer lists it.
 * `unread`: it can't be read, with the reason. `state`: whether it runs or shows, when Clay says. Lists are read once each (`lists`).
 */
export function nameNow(clay: ClayReads, r: FactoryResource, lists: Map<string, Record<string, unknown>[] | null>): { name: string; state?: string } | { gone: true } | { unread: string } {
  // Clay lists neither of these two by itself: a function is a workflow, and a group is in its workflow's draft.
  const alone = r.kind === "function" ? clay.json(["workflows", "get", r.id]) : r.kind === "node-group" && r.workflowId
    ? (clay.json(["workflows", "graph", "get", r.workflowId]) as { summary?: { nodeGroups?: { id?: string }[] } } | undefined)?.summary?.nodeGroups?.find((x) => x?.id === r.id) : undefined;
  if (alone && typeof (alone as { name?: unknown }).name === "string") return { name: (alone as { name: string }).name };
  const list = readbackArgs(r);
  if (!list) return { unread: "Clay didn't show it" };
  const key = JSON.stringify(list);
  if (!lists.has(key)) lists.set(key, clay.rows(list));
  const rows = lists.get(key);
  if (!rows) return { unread: clay.refused?.() ?? `\`clay ${classify(list).path.join(" ")}\` didn't answer with a complete list` };
  const row = rows.find((x) => x?.id === r.id);
  return !row ? { gone: true } : { name: typeof row.name === "string" ? row.name : "without a name", state: stateOf(row) };
}

/**
 * What a pending create made, by reading Clay back for the exact name: exactly one match that the registry
 * doesn't already own can be adopted, none means that nothing of that name is there, several or an unreadable list leave it for a person. One that was there before the
 * create was sent isn't what it made, a published workflow is never adopted, and one Clay doesn't date is a person's to confirm
 * (made-by.ts). It records nothing: looking never settles whose something is.
 */
export function lookAtPending(o: ClayCallOptions, pending: FactoryResource): Readback {
  const list = readbackArgs(pending);
  // Before any Clay read: another client's workspace is not ours to read, adopt from or drop entries against.
  // A refusal changes nothing, so the pending entry waits for a person to fix the pin.
  const shared = workspaceSharedDenial(o, classify(list ?? []));
  if (shared) return { state: "refused", result: shared };
  const create = createOf(o, pending);
  const { call, since, until, outcome } = create;
  const use = outcome === "happened" ? create.use : undefined;
  if (outcome === "did-not-happen") return { state: "gone", said: true };
  if (!pending.name || !list) return { state: "unreadable", reason: `${pending.kind} "${pending.name}" can't be looked up by name` };
  const owned = new Set(loadResources(o.factory, o.client).filter((r) => !r.pending).map((r) => `${r.kind}:${r.id}`));
  let exitCode = 0;
  const rows = allPages<{ id: string; name?: string; entityType?: string; dataType?: string }>((cursor) => {
    const r = exec([...list, ...cursor], o);
    exitCode = r.exitCode;
    return r.exitCode === 0 ? parseJson(r.stdout) : undefined;
  });
  if (!rows) return { state: "unreadable", reason: `\`clay ${list.slice(0, 2).join(" ")}\` didn't answer with a complete list (exit ${exitCode})` };
  // Both: a wrong id must never hand over something of the person's own.
  const named = rows.filter((row) => row?.name === pending.name && (!use || row.id === use) && typeof row.id === "string" && !owned.has(`${pending.kind}:${row.id}`));
  const refused = notOurs(o.factory, o.client.id, { kind: pending.kind, name: pending.name, play: pending.play, call });
  const found = named.filter((row) => !refused.ids.has(row.id));
  const theirs = named.filter((row) => refused.ids.has(row.id)).map((row) => row.id);
  const read = (args: string[]) => {
    const r = exec(args, o, 30_000);
    return r.exitCode === 0 ? parseJson(r.stdout) : undefined;
  };
  const could: Found[] = [];
  const older: Found[] = [];
  for (const row of found) {
    const j = canBeMadeBy({ kind: pending.kind, row, since, until, read });
    if ("unread" in j) return { state: "unreadable", reason: j.unread };
    if (!j.found.why && refused.may(j.found.createdAt)) j.found.why = "may be said not ours";
    (j.found.why === "older" ? older : could).push(j.found);
  }
  const [first, ...more] = likeliest(could);
  if (more.length) return { state: "ambiguous", found: could, ask: askAbout(o, pending, create, could) };
  if (!first && outcome === "happened") {
    // A person said that Clay made it, so it isn't made a second time because it can't be found.
    const other = use ? rows.find((row) => row?.id === use && row.name !== pending.name) : undefined;
    const shown = other ? `${use} is called ${JSON.stringify(String(other.name ?? "").slice(0, 80))} there, not ${JSON.stringify(pending.name)}` : older.length ? `it holds ${older.map(foundLine).join("; ")}, which was there before the create` : use ? `it holds no ${use} that is free` : "it holds none of that name";
    return { state: "unreadable", reason: shown, ask: askAbout(o, pending, create, [], !older.length) };
  }
  if (!first) return { state: "gone", ...(older.length ? { older } : {}), ...(theirs.length ? { theirs } : {}) };
  const only = first;
  // The person confirmed this very one, so only what they alone can tell stops counting.
  if (only.why && !(use && confirmable(only.why))) return { state: "unreadable", reason: `it holds ${foundLine(only)}, and ${whyNot(only)}`, ask: askAbout(o, pending, create, [only]), found: [only] };
  const hit = found.find((x) => x.id === only.id)!;
  const { pending: _pending, call: _call, ...rest } = pending;
  const resource: FactoryResource = { ...rest, ...(since ? { since } : {}), ...(call ? { fromCall: call } : {}), id: hit.id, name: pending.name, entityType: hit.entityType ?? pending.entityType, dataType: hit.dataType ?? pending.dataType };
  return { state: "adopted", resource, found: only };
}

/**
 * Records what a look showed: the one found becomes the play's, or the entry goes when there is nothing to take. What the
 * create made may still be there under another name, so a note of it stays with the play for `gw retire`.
 */
export function settlePending(o: ClayCallOptions, pending: FactoryResource, seen: Readback): void {
  if (seen.state === "gone" && !seen.said && o.play) {
    const { call, since } = createOf(o, pending);
    appendEvent(o.factory, o.play, "note", { dropped: { kind: pending.kind, name: pending.name, ...(call ? { call } : {}), sent: since ?? pending.createdAt } }, o.stage === "human" ? undefined : o.stage);
  }
  if (seen.state === "gone") dropPendingResource(o.factory, o.client, pending);
  if (seen.state !== "adopted") return;
  const { resource, found } = seen;
  addResource(o.factory, o.client, { ...resource, takenAt: nowIso() });
  if (o.play) appendEvent(o.factory, o.play, "note", { adopted: { kind: resource.kind, id: resource.id, name: resource.name, createdAt: found.createdAt, ...(found.published === undefined ? {} : { published: found.published }) } }, o.stage === "human" ? undefined : o.stage);
}

/** Looks and records, for a play that goes on with it. */
export function reconcilePending(o: ClayCallOptions, pending: FactoryResource): Readback {
  const seen = lookAtPending(o, pending);
  settlePending(o, pending, seen);
  return seen;
}

/** Spend calls whose runs src/core/meter.ts lists before the play may start another. */
const LISTED_BEFORE_NEXT = new Set(["workflows test-data run", "workflows runs test", "workflows nodes test"]);

/**
 * Whether gw itself reads what became of an earlier call with no clear answer before the same command may be sent
 * again: a named create Clay answered unclearly has a pending entry to adopt by, and a test run holds the next one until
 * Clay has listed it. A create cut off mid-call has no entry, and an engine signal create is never sent twice.
 */
export function readsBackFirst(args: string[], answered: boolean): boolean {
  const c = classify(args);
  if (LISTED_BEFORE_NEXT.has(c.path.join(" "))) return true;
  const kind = createdKind(c.path);
  return answered && !!kind && kind !== "function" && kind !== "signal" && requestedName(kind, args, c.path.length) !== "";
}

/** A create whose earlier attempt left a pending entry reads Clay back first, so a retry never duplicates. */
function adoptPendingCreate(o: ClayCallOptions, args: string[], classified: Classified): ClayCallResult | null {
  const kind = createdKind(classified.path);
  if (!kind || classified.help) return null;
  const name = requestedName(kind, args, classified.path.length);
  const pending = name ? pendingResource(o.factory, o.client, kind, name, o.play ? refString(o.play) : null) : undefined;
  if (!pending) return null;
  const read = reconcilePending(o, pending);
  if (read.state === "gone") return null;
  if (read.state === "refused") return read.result;
  if (read.state === "adopted") {
    const json = { id: read.resource.id, name: read.resource.name, ...(read.resource.entityType ? { entityType: read.resource.entityType } : {}), adopted: true };
    return { exitCode: 0, stdout: `${JSON.stringify(json)}\n`, stderr: "", json, classified };
  }
  const why = read.state === "ambiguous" ? `Clay holds several ${kind} resources named ${JSON.stringify(name)} (${read.found.map(foundLine).join("; ")})` : read.reason;
  const ask = read.ask;
  return denial(o, classified, EXIT_DENIED, "pending_create_unresolved", `An earlier create of ${kind} ${JSON.stringify(name)} timed out or answered unreadably, and Clay can't settle it: ${why}${ask ? `. ${ask}` : ""}`, {
    retryable: false,
    hint: `do not create it again${ask ? ", and don't use what Clay shows. Stop and record this message as a blocker: only a person settles it" : "; a person looks in Clay, or runs gw retire to clean up"}`,
  });
}

const SearchHandle = z.object({ searchId: z.string().regex(/^search_[\w-]+$/), sourceType: z.enum(["people", "companies"]) });
const CriteriaPreview = z.object({
  method: z.literal("criteria"),
  provider: z.literal("clay"),
  entityType: z.enum(["people", "companies"]),
  revision: z.int(),
  previewSkipped: z.never().optional(),
  preview: z.object({ totalCount: z.int().nonnegative(), revision: z.int(), isCurrent: z.literal(true).optional() }),
});

function sizingResult(args: string[], classified: Classified, raw: { exitCode: number; stdout: string; stderr: string }, json: unknown): ClayCallResult {
  const failed = (exitCode: number, code: string, message: string): ClayCallResult => ({ exitCode, classified, stdout: "", stderr: errorEnvelope(code, message) });
  if (raw.exitCode !== 0) {
    const err = parseJson(raw.stderr) as { error?: { code?: string } } | undefined;
    const code = err?.error?.code ?? "";
    const safe = ["auth_forbidden", "approval_required", "quota_exceeded", "rate_limited", "not_found", "validation_error", "twin_unsupported", "timeout"];
    return failed(raw.exitCode, safe.includes(code) ? code : "search_sizing_failed", "Clay could not size this search; leave the count unknown. Do not fetch records instead.");
  }
  let projected;
  if (classified.path[1] === "query-mode") {
    const handle = SearchHandle.safeParse(json);
    if (handle.success) projected = handle.data;
  } else {
    const result = CriteriaPreview.safeParse(json);
    if (result.success && result.data.preview.revision === result.data.revision && result.data.entityType === argParts(args, classified.path.length).flags.get("--entity-type")) {
      projected = { preview: { totalCount: result.data.preview.totalCount } };
    }
  }
  if (!projected) return failed(2, "search_sizing_failed", "Clay returned no current sizing metadata; leave the count unknown.");
  return { exitCode: 0, classified, json: projected, stdout: `${JSON.stringify(projected)}\n`, stderr: "" };
}

/** Clay refused a call for want of credits or of a plan that covers it, so nothing ran (exit 1, like errors that say less). */
const UNPAID = new Set(["quota_exceeded", "plan_upgrade_required"]);

/** What an agent's `test-data add` leaves in the ledger: that its rows were checked, and which of them it typed. */
interface TypedRows { rowsChecked?: true; agentRows?: string[]; clayRows?: string[] }

/** The rows Clay drew itself on this call: all a first `seed` answers with, and what `add --count` adds. A `seed` of a dataset that has rows answers with whatever is there. */
function drawnRows(args: string[], path: string[], json: unknown): string[] | undefined {
  const command = path.join(" ");
  const { flags } = argParts(args, path.length);
  const answer = json as { seeded?: unknown; data?: unknown } | undefined;
  if (!(command === "workflows test-data seed" ? answer?.seeded === true : command === "workflows test-data add" && flags.has("--count") && !flags.has("--rows")) || !Array.isArray(answer?.data)) return undefined;
  return answer.data.flatMap((r) => (typeof (r as { id?: unknown } | null)?.id === "string" ? [(r as { id: string }).id] : []));
}

/** What a spend call's answer says it started: the runs it names, null when it names none, and the rows that started nothing. */
interface StartedRuns { started: string[] | null; notStarted?: number; charged?: number; leaves?: LeavingStep[]; judged?: JudgedStep[]; held?: HeldData }

function runsStarted(raw: { exitCode: number; stderr: string }, r: ClayCallResult, { runs, seed }: SpendStart, receiptJson: unknown, resumed?: string): StartedRuns {
  if (raw.exitCode !== 0) return heldApproval(raw.stderr) || definitelyNotAccepted(r) || UNPAID.has(clayErrorCode(raw.stderr) ?? "") ? { started: [], notStarted: runs } : { started: null };
  // A seed whose charge isn't known counts as one assumed cost, like a run nobody named.
  if (seed) {
    const charged = seedCredits(r.json);
    return charged === null ? { started: null } : { started: [], notStarted: 1, ...(charged ? { charged } : {}) };
  }
  const parts = (json: unknown) => {
    const j = json as Record<string, unknown> | undefined;
    const receipt = (j?.result ?? j) as { runId?: unknown; workflowRun?: { id?: unknown }; body?: unknown; failedRows?: unknown; failedRowIds?: unknown } | undefined;
    // An approved request's answer keeps what the held command would have said in `result.body`.
    const body = receipt?.body as typeof receipt;
    const one = receipt?.runId ?? receipt?.workflowRun?.id ?? body?.runId ?? body?.workflowRun?.id;
    const failed = [receipt?.failedRows, receipt?.failedRowIds, body?.failedRows, body?.failedRowIds].find(Array.isArray) as unknown[] | undefined;
    return { ids: typeof one === "string" ? [one] : extractTestRuns(json).map((x) => x.runId), failed: failed?.length ?? 0 };
  };
  const answer = parts(r.json);
  const { ids, failed } = answer.ids.length || answer.failed ? answer : parts(receiptJson);
  if (!ids.length && resumed) return { started: [resumed] };
  return { started: ids.length || failed ? ids : null, ...(failed ? { notStarted: failed } : {}) };
}

/** Data and action credits `test-data seed` says it charged for running the trigger's source. Null when the answer doesn't say. */
function seedCredits(json: unknown): number | null {
  if (!json || typeof json !== "object" || Array.isArray(json)) return null;
  const { creditsCharged = 0, actionCreditsCharged = 0 } = json as { creditsCharged?: unknown; actionCreditsCharged?: unknown };
  const cost = runCost({ status: "completed", dataCreditsUsed: creditsCharged, actionCreditsUsed: actionCreditsCharged });
  return cost && costOf(cost);
}

/** Every check that runs on the CLI's answer, then the ledger. */
function complete(args: string[], o: ClayCallOptions, classified: Classified, expected: string | null, raw: { exitCode: number; stdout: string; stderr: string }, asked: number, human?: HumanTestData, receiptJson?: unknown, callId?: string, starts?: SpendStart, recordIds?: number[]): ClayCallResult {
  const json = parseJson(raw.stdout);
  let result: ClayCallResult = classified.cls === "sizing" ? sizingResult(args, classified, raw, json) : { ...raw, json, classified };
  // Belt and braces: every response that names its workspace must name ours.
  const respWs = workspaceIdOf(json);
  if (expected && respWs && respWs !== expected) {
    const msg = classified.cls === "sizing" ? `search response came from a different workspace, expected ${expected}` : `response came from workspace ${respWs}, expected ${expected}`;
    result = denial(o, classified, EXIT_WORKSPACE, "workspace_mismatch", msg, {
      retryable: false,
      hint: `stop and record it as a risk; a person checks the client's Clay login (\`gw client login ${o.client.id}\`)`,
    });
  }
  // Help is inert in every mode: it never meters a run or records a resource, whatever came back.
  if (!classified.help) {
    const sent = { ...(callId ? { call: callId } : {}), since: new Date(asked).toISOString() };
    if (result.exitCode === 0) {
      if (o.play) {
        const { flags, positionals } = argParts(args, classified.path.length);
        keepErrors(o.factory, o.play, classified.path.join(" "), json, positionals, flags.get("--node-id"));
      }
      if (o.play && classified.path.join(" ") === "workflows runs get") meterRun(o, json, workflowScope(o.factory, o.client, o.play).ids, asked);
      recordResource(o, args, classified, json, sent);
    } else if (!definitelyNotAccepted(result)) recordAmbiguousCreate(o, args, sent);
  }
  const fake = raw.exitCode === 0 && !classified.help ? falseSuccess(classified.path, json) : null;
  if (fake) result = { ...result, exitCode: 2, stderr: errorEnvelope("validation_error", fake) };
  else if (result.exitCode === 0 && !classified.help) markRetiredByCommand(o, args, classified);
  if (classified.path.join(" ") === "workflows test-data add" && result.exitCode !== 0 && result.stderr.includes(RECORD_SAMPLE_REFUSAL)) {
    const command = signalEventCommand(o.play ? refString(o.play) : "<client>/<play>");
    result = { ...result, stderr: `${result.stderr.trimEnd()}\nA recordId row goes only on an ${RECORD_SAMPLE_TRIGGERS.join(" or ")} trigger. For an ${SIGNAL_EVENT_TRIGGER} trigger, a person adds signal events: ${command}\n` };
  }
  const began = starts ? runsStarted(raw, result, starts, receiptJson, classified.path.join(" ") === "workflows runs resume" ? args[classified.path.length + 1] : undefined) : undefined;
  const added = result.exitCode === 0 ? (result.json as { data?: unknown } | undefined)?.data : undefined;
  const typed = recordIds && { rowsChecked: true as const, agentRows: typedByAgent(Array.isArray(added) ? added.filter((x) => x && typeof x === "object") : [], recordIds) };
  const drawn = result.exitCode === 0 && !classified.help ? drawnRows(args, classified.path, result.json) : undefined;
  record(o, args, result, human, receiptJson, callId, typed ?? (drawn || began ? { ...began, ...(began && starts?.leaves ? { leaves: starts.leaves } : {}), ...(began && starts?.judged ? { judged: starts.judged } : {}), ...(began && starts?.held ? { held: starts.held } : {}), ...(drawn ? { clayRows: drawn } : {}) } : undefined));
  return result;
}

/** The only path from Greenware to the Clay CLI. */
/**
 * Why the engine's go-live edit may not run, or null. Exactly one node or trigger update of the draft Gate B
 * approved, while that play runs Publish: no other command, flag, workflow, trigger or stage.
 */
function goLiveEditDenial(o: ClayCallOptions, command: string, args: string[], help: boolean): string | null {
  if (o.stage !== "publish" || !o.play || help) return "go-live edits run only in Publish";
  const play = loadPlay(o.factory, o.play);
  if (play.deliverable !== "workflow" || play.stage !== "publish" || !(play.status === "running" || (o.restoresTested && ["blocked", "manual", "stopped"].includes(play.status))) || play.client !== o.client.id) return "go-live edits run only while a workflow play runs Publish";
  if (!(o.restoresTested ? approvedAsBuilt(o.factory, o.play) : isGateApproved(o.factory, o.play, "B"))) return "Gate B is not approved for the current artifacts";
  const snap = snapshotOf(o.factory, o.play);
  if (!snap) return "snapshot.json is missing or was not written by the engine";
  const input = (i: number) => args[i] === "--input" && typeof args[i + 1] === "string";
  if (command === "workflows nodes update" && args.length === 7 && args[3] === snap.workflowId && /^[A-Za-z0-9_-]+$/.test(args[4] ?? "") && input(5)) return null;
  if (command === "workflows triggers update" && args.length === 6 && Object.hasOwn(snap.triggerSettings ?? {}, args[3] ?? "") && input(4)) {
    return triggerUpdateChangesStatus(args, callDir(o)) ? "a go-live edit never changes a trigger's status; a person pauses or resumes it in the Clay UI" : null;
  }
  return "a go-live edit is one `workflows nodes update <approved workflow> <node> --input <json>` or `workflows triggers update <its trigger> --input <json>`";
}

/**
 * Why the engine's create of an approved signal may not run, or null. Exactly one `signals create` per write-ahead
 * claim, with the arguments rebuilt from the Gate A-hashed prereqs.json and the signed setup.json, while that
 * workflow play waits to start Build on a current Gate A approval. Letting it through marks the claim sent.
 */
function engineSignalDenial(o: ClayCallOptions, command: string, args: string[], help: boolean): string | null {
  const req = o.engineSignalCreate!;
  if (o.personConfirmed || o.engineGoLive || o.engineSubmission || o.engineSegmentSave || o.engineSearchId) return "an engine signal create carries no other allowance";
  if (help || command !== "signals create") return "the engine runs only `signals create` for a signal Gate A approved; resume, update, pause and delete are a person's";
  if (args.some((a) => a === "--activate" || a.startsWith("--activate="))) return "an engine signal is always created paused: --activate is refused";
  if (o.stage !== "build" || !o.play) return "the engine creates an approved signal only as a play starts Build";
  const play = loadPlay(o.factory, o.play);
  if (play.deliverable !== "workflow" || play.stage !== "build" || play.client !== o.client.id || play.status === "retired") return "the engine creates an approved signal only for a workflow play at Build, in its own client";
  if (!isGateApproved(o.factory, o.play, "A")) return "Gate A's approval doesn't cover the current plan (prereqs.json, plan or spec changed, or it was never approved)";
  const approved = approvedSignalCreate(o.factory, o.play, req.key);
  if (typeof approved === "string") return approved;
  if (approved.args.length !== args.length || approved.args.some((a, i) => a !== args[i])) return `these aren't the arguments Gate A approved for ${req.key} (prereqs.json signals)`;
  const claim = readSignalClaim(o.factory, o.play, req.key);
  if (!claim || claim.nonce !== req.nonce || claim.sent || claim.triggerId || claim.argsHash !== signalArgsHash(args)) return `${req.key} has no fresh engine claim for this create; a signal is created once`;
  writeFileSync(signalClaimPath(o.factory, o.play, req.key), JSON.stringify({ ...claim, sent: true }));
  return null;
}

/** Why a consented audience update is refused: it is a person's Gate A decision, never a stage's. */
function audienceUpdateDenial(o: ClayCallOptions, args: string[], help: boolean): string | null {
  const consent = o.consentedAudienceUpdate!;
  if (process.env.GW_STAGE || process.env.GW_PLAY || process.env.GW_STAGE_PROOF) return "an audience update is a person's consent: it can't come from inside a play stage";
  if (help || o.personConfirmed || o.engineGoLive || o.engineSubmission || o.engineSegmentSave || o.engineSearchId || o.engineSignalCreate) return "an audience update carries no other allowance";
  if (o.stage !== "gate_a" || !o.play || o.play.client !== o.client.id) return "an audience is updated only while its own client's play is approved at Gate A";
  const play = loadPlay(o.factory, o.play);
  if (play.deliverable !== "workflow" || play.client !== o.client.id || play.stage !== "gate_a" || play.status !== "gate") return "an audience is updated only for a workflow play waiting at Gate A";
  const expected = ["audiences", "update", consent.id, "--filter", consent.filter];
  return args.length === expected.length && args.every((a, i) => a === expected[i]) ? null : "a consented update changes only the named audience's filter";
}

export function clayx(args: string[], o: ClayCallOptions): ClayCallResult {
  const r = withSpendLease(args, o);
  if (r.exitCode !== 0 && (isClayUnavailableExit(r.exitCode) || clayPassing(r))) unanswered++;
  return r;
}
let unanswered = 0;
/**
 * How many of this process's calls Clay gave no answer to. A check made of many reads says in its own words what it
 * couldn't read; a caller that sees this go up knows that those words say nothing about the draft or the numbers.
 */
export const unansweredCalls = (): number => unanswered;

/**
 * One spend call of a play at a time, from its check to its metering: two that both read the same room could otherwise
 * both start. A lease whose process died is taken over. Stopping a run never waits for it. (The lock keeps the name
 * Build tests gave it, which `liveRuns` and the installer read as this play being busy.)
 */
function withSpendLease(args: string[], o: ClayCallOptions, human?: HumanTestData): ClayCallResult {
  const c = classify(args);
  const command = c.path.join(" ");
  const spends = c.cls === "spend" ? !STOPS_RUNS.has(command) : command === "approvals approve" && o.stage !== "publish";
  if (!o.play || c.help || !spends) return dispatch(args, o, human);
  const lease = acquireLease(o.factory, { ...o.play, id: `${o.play.id}.build-test` }, newRunId());
  if ("busy" in lease) {
    const stuck = clearingHint(lease.busy);
    const hint = (wait: string) => (stuck ? `${holderName(lease.busy)} began to clear an earlier call's lock and hasn't finished. ${stuck}` : wait);
    const r = o.stage === "build"
      ? denial(o, c, EXIT_BUDGET, "build_test_allowance", "another Build test call is in flight for this play", { retryable: true, lockHeld: true, hint: hint("wait for its result before starting a second test") })
      : denial(o, c, EXIT_BUDGET, "budget_unverifiable", "another test call of this play is in flight, so what it will cost isn't known yet", { retryable: true, lockHeld: true, hint: hint("send one test call at a time: wait for its result, then retry") });
    record(o, args, r, human);
    return r;
  }
  try {
    return dispatch(args, o, human);
  } finally {
    lease.release();
  }
}

export type TestDataRequest =
  | { operation: TestDataOperation; rows: string; trigger?: string; confirmed: boolean; signalEvents?: boolean }
  | { operation: TestDataOperation; approvalId: string; confirmed: boolean };

export function clayxTestData(o: ClayCallOptions & { stage: "human"; play: PlayRef }, req: TestDataRequest, actor: string): ClayCallResult {
  const workflow = workflowScope(o.factory, o.client, o.play).draft;
  const signalEvents = "rows" in req && req.signalEvents === true;
  const signalInputs = signalEvents && "rows" in req ? (JSON.parse(req.rows) as { inputs: unknown }[]).map((row) => inputsDigest(row.inputs)) : undefined;
  const human = { operation: req.operation, actor, confirmed: req.confirmed, signalInputs };
  const trigger = signalEvents ? signalTrigger(o, workflow, req.operation, "rows" in req ? req.trigger : undefined) : "rows" in req ? req.trigger : undefined;
  const args = "approvalId" in req ? ["approvals", "approve", req.approvalId]
    : ["workflows", "test-data", req.operation, ...(workflow ? [workflow] : []), `--rows=${req.rows}`, ...(trigger ? [`--trigger=${trigger}`] : [])];
  return withSpendLease(args, o, human);
}

/**
 * The draft's `audience_signal` trigger that signal events go on: the only one, or the one named. Any other trigger is
 * refused, because Verify counts these rows as real.
 */
function signalTrigger(o: ClayCallOptions & { play: PlayRef }, workflowId: string | undefined, operation: TestDataOperation, requested?: string): string {
  const ref = refString(o.play);
  if (operation !== "add") throw new FactoryError("--signal-event goes with add only");
  if (!workflowId) throw new FactoryError(`${ref} has no draft workflow yet: Build creates it. Add the signal events after Build`);
  const read = (args: string[]) => {
    const r = clayx(args, o);
    if (r.exitCode !== 0) throw new FactoryError(`Cannot read the draft's triggers: gw clay ${args.join(" ")} (exit ${r.exitCode}): ${r.stderr.trim()}`);
    return r.json;
  };
  const graph = read(["workflows", "graph", "get", workflowId]) as { summary?: { triggers?: { id?: string; triggerType?: string }[] } } | undefined;
  const signals = (graph?.summary?.triggers ?? []).flatMap(({ id, triggerType }) => {
    if (!id) return [];
    const type = triggerType ?? (read(["workflows", "triggers", "get", id]) as { triggerType?: unknown } | undefined)?.triggerType;
    return type === SIGNAL_EVENT_TRIGGER ? [id] : [];
  });
  if (!signals.length) throw new FactoryError(`${ref}'s draft has no ${SIGNAL_EVENT_TRIGGER} trigger; --signal-event adds rows to one. Use --rows for its other triggers`);
  if (requested) {
    if (!signals.includes(requested)) throw new FactoryError(`--trigger ${requested} is not an ${SIGNAL_EVENT_TRIGGER} trigger of ${ref}'s draft (${signals.join(", ")})`);
    return requested;
  }
  if (signals.length > 1) throw new FactoryError(`--trigger is required: ${ref}'s draft has ${signals.length} ${SIGNAL_EVENT_TRIGGER} triggers (${signals.join(", ")})`);
  return signals[0]!;
}

function dispatch(args: string[], o: ClayCallOptions, human?: HumanTestData): ClayCallResult {
  let p = prepare(args, o, human);
  const changes = "denied" in p ? undefined : draftsChanged(p.runArgs, p);
  if (!("denied" in p) && changes !== undefined) {
    const hold = holdDrafts(o.factory, o.client.id, "edit", changes, draftWait(o), whose(o, "edit", changes?.join(",")));
    if ("busy" in hold) {
      p.done();
      p = { denied: denial(o, p.classified, EXIT_DENIED, "draft_busy", "a test is being checked or started on a draft this would change (or was cut off a moment ago), and it must run the draft that was checked; nothing was changed", { retryable: true, hint: DRAFT_BUSY_HINT }) };
    } else {
      // Something changed hands while this waited, so what was checked before it may no longer hold.
      if (hold.waited) {
        p.done();
        try {
          p = prepare(args, o, human);
        } catch (e) {
          hold.release();
          throw e;
        }
        // Its file was changed meanwhile, to an edit of something this doesn't hold.
        if (!("denied" in p) && JSON.stringify(draftsChanged(p.runArgs, p)) !== JSON.stringify(changes)) {
          p.done();
          p = { denied: denial(o, p.classified, EXIT_DENIED, "draft_busy", "the file this command names changed while it waited for a test; nothing was changed", { retryable: true, hint: DRAFT_BUSY_HINT }) };
        }
      }
      if ("denied" in p) hold.release();
      else {
        const { done } = p;
        p = { ...p, done: (unclear) => (done(unclear), hold.release(unclear)) };
      }
    }
  }
  if ("denied" in p) {
    record(o, args, p.denied, human);
    return p.denied;
  }
  try {
    return send(args, o, human, p);
  } finally {
    p.done();
  }
}

/** Sends a call that passed every guard, and records what came of it. */
function send(args: string[], o: ClayCallOptions, human: HumanTestData | undefined, p: Exclude<Prepared, { denied: unknown }>): ClayCallResult {
  const done = human ? null : saidDone(o, p);
  if (done) {
    // Rows an agent typed stay an agent's, however gw came to know their ids.
    const rows = p.classified.path.join(" ") === "workflows test-data add" && done.result.exitCode === 0 ? { rowsChecked: true as const, agentRows: done.ids } : undefined;
    record(o, args, done.result, human, undefined, undefined, rows);
    return done.result;
  }
  const adopted = adoptPendingCreate(o, args, p.classified);
  if (adopted) {
    record(o, args, adopted, human);
    return adopted;
  }
  const callId = inert(p.classified) ? undefined : writeAhead(o, args, p.classified, human, p.starts, p.buildTest, p.recordIds, p);
  const command = p.classified.path.join(" ");
  const watched = !!o.play && !p.classified.help && command === "workflows runs get";
  const asked = Date.now();
  let raw = o.mode === "twin" && p.classified.help ? twinHelp(o, p.classified)
    : watched && args.some((a) => a === "--wait" || a.startsWith("--wait=")) ? watchRun(p.runArgs, o, human) : exec(p.runArgs, o, undefined, p.stdin);
  // Once Clay has answered, a run it started is on the version of the draft it started with. Without a clear answer the
  // call may still land.
  const unclear = mayStillLand(raw);
  p.done(unclear);
  if (unclear && p.classified.path[0] === "workflows" && p.classified.path[1] !== "publish" && draftsChanged(p.runArgs, p) !== undefined) raw = { ...raw, stderr: editMayHaveLanded(raw.stderr) };
  let approvalReceipt: unknown;
  if (raw.exitCode === 0 && p.classified.path.join(" ") === "approvals approve" && (o.stage === "verify" || human?.operation === "run")) {
    const id = args[p.classified.path.length];
    if (id) {
      const readback = exec(["approvals", "get", id], o, 30_000);
      if (readback.exitCode === 0) approvalReceipt = parseJson(readback.stdout);
    }
  }
  const result = complete(args, o, p.classified, p.expected, raw, asked, human, approvalReceipt, callId, p.starts, p.recordIds);
  if (watched && result.exitCode === 0) pauseOverLimit(o, human);
  type Receipt = { runId?: string; workflowRun?: { id?: string }; data?: Array<{ run?: { id?: string } }>; runs?: Array<{ workflowRunId?: string }> };
  const json = result.json as (Receipt & { result?: Receipt }) | undefined;
  const receipt = json?.result ?? json;
  const runId = receipt?.runId ?? receipt?.workflowRun?.id;
  if (p.workflowId && p.classified.cls === "spend" && result.exitCode === 0) {
    const ids = runId ? [runId] : extractTestRuns(receipt).map((r) => r.runId);
    const deadline = Date.now() + METER_DEADLINE_MS;
    for (const id of ids) {
      const from = Date.now();
      const run = meterRead(["workflows", "runs", "get", id], o, deadline);
      if (run === undefined) break;
      meterRun(o, run, new Set([p.workflowId]), from);
    }
    pauseOverLimit(o, human);
  }
  return result;
}

/** Runs what it is given once fewer than `most` others are out, whoever asked for them. */
function atMost(most: number) {
  let out = 0;
  const waiting: Array<() => void> = [];
  return async <T>(run: () => Promise<T>): Promise<T> => {
    if (out >= most) await new Promise<void>((go) => waiting.push(go));
    else out++;
    try {
      return await run();
    } finally {
      // The place goes straight to the next in line, so nobody else can take it in between.
      const next = waiting.shift();
      if (next) next();
      else out--;
    }
  };
}
const largeInTurn = atMost(AT_ONCE);
const smallInTurn = atMost(SMALL_AT_ONCE);

const execAsync = (args: string[], o: ClayCallOptions): Promise<Raw> => (isLarge(args) ? largeInTurn : smallInTurn)(async () => {
  let raw = await execAsyncOnce(args, o);
  for (let i = 0; i < CUT_OFF_READS && readAgain(args, raw); i++) raw = await execAsyncOnce(args, o);
  return wholeAnswer(args, raw);
});

function execAsyncOnce(args: string[], o: ClayCallOptions): Promise<Raw> {
  const refusal = tooLong(args);
  if (refusal) return Promise.resolve(refusal);
  if (o.mode === "twin") return Promise.resolve(execOnce(args, o, o.timeoutMs ?? commandTimeoutMs(args)));
  const refused = startRefusal(o);
  if (refused) return Promise.resolve(refused);
  const bin = clayBin();
  const timeoutMs = o.timeoutMs ?? commandTimeoutMs(args);
  return new Promise((finish) => {
    const start = () => spawn(bin, args, { cwd: callDir(o), env: { ...process.env, CLAY_CONFIG_HOME: clayConfigHome(o.factory, o.client) } });
    const failed = (e: Error) => ({ exitCode: 5, stdout: "", stderr: errorEnvelope("spawn_failed", `${bin}: ${e.message}`) });
    let child: ReturnType<typeof start>;
    // Some failures to start are thrown, not emitted: arguments that are too long (E2BIG) are one.
    try { child = start(); } catch (e) { return finish(failed(e as Error)); }
    let settled = false;
    const done = (r: { exitCode: number; stdout: string; stderr: string }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      finish(r);
    };
    let stdout = "";
    let stderr = "";
    // Answer at the limit even if a grandchild still holds the pipes open (close would wait for it).
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      child.stdout.destroy();
      child.stderr.destroy();
      done(timeoutResult(args, timeoutMs));
    }, timeoutMs);
    child.stdout.on("data", (d) => (stdout += d));
    child.stderr.on("data", (d) => (stderr += d));
    child.on("error", (e) => done(failed(e)));
    child.on("close", (code) => done({ exitCode: code ?? 1, stdout, stderr }));
  });
}

/**
 * Many read-only calls at once (bulk reads such as `functions get` for every function). Each call passes
 * the same guards as clayx; anything that isn't a read is refused. Results come back in input order. Searches of companies
 * and people go out two at a time (`isLarge`), beside the small reads and not in their way. One that Clay breaks on is asked again once
 * the others are back, alone. When `GIVE_UP` of them stay broken after every wait, Clay is down and the rest aren't asked again.
 */
const GIVE_UP = 3;
export async function clayxReads(argsList: string[][], o: ClayCallOptions, concurrency = 4): Promise<ClayCallResult[]> {
  const results: ClayCallResult[] = new Array(argsList.length);
  const broken: Array<{ i: number; raw: Raw; again: () => Promise<Raw>; settle: (raw: Raw) => void }> = [];
  const worker = (queue: number[]) => async () => {
    for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
      const args = argsList[i]!;
      const p = prepare(args, o);
      if ("denied" in p) {
        record(o, args, p.denied);
        results[i] = p.denied;
      } else if (p.classified.cls !== "read") {
        p.done();
        const msg = `clayxReads runs read-only commands; \`clay ${p.classified.path.join(" ")}\` is ${p.classified.cls}`;
        results[i] = denial(o, p.classified, EXIT_DENIED, "not_a_read", msg, { retryable: false, hint: "run it on its own with clayx" });
        record(o, args, results[i]!);
      } else {
        const asked = Date.now();
        const raw = o.mode === "twin" && p.classified.help ? twinHelp(o, p.classified) : await execAsync(p.runArgs, o);
        const settle = (raw: Raw) => void (results[i] = complete(args, o, p.classified, p.expected, raw, asked));
        if (brokeInClay(raw)) {
          broken.push({ i, raw, again: () => execAsync(p.runArgs, o), settle });
          continue;
        }
        settle(raw);
      }
      readBack();
    }
  };
  readsAsked(argsList.length);
  const all = argsList.map((_, i) => i);
  const [large, small] = [all.filter((i) => isLarge(argsList[i]!)), all.filter((i) => !isLarge(argsList[i]!))];
  await Promise.all([...Array.from({ length: Math.min(concurrency, small.length) }, worker(small)), ...Array.from({ length: Math.min(concurrency, AT_ONCE, large.length) }, worker(large))]);
  let gone = 0;
  for (const { raw: first, again, settle } of broken.sort((a, b) => a.i - b.i)) {
    let raw = first;
    for (const ms of gone < GIVE_UP ? readRetry.waitsMs : []) {
      await Bun.sleep(ms);
      raw = await again();
      if (!brokeInClay(raw)) break;
    }
    if (brokeInClay(raw)) gone++;
    settle(raw);
    readBack();
  }
  return results;
}
