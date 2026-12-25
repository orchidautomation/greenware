import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { allPages, clayx, definitelyNotAccepted, notFound, type ClayCallResult } from "../clay/clayx.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { nowIso, sha256, writeJson } from "./fsutil.ts";
import { appendEvent, loadPlay, type PlayRef, playDir, refString } from "./play.ts";
import { type SetupRecord, SAVED_AUDIENCE_ID, SIGNAL_AUDIENCE_REF, type SignalPrereq } from "./schemas.ts";
import { canonical, hasFactorySecret } from "./integrity.ts";
import { quoteArg } from "./reasons.ts";
import { loadPrereqs, loadSetup, recordTodoDone, SETUP_REPAIR, setupProblem } from "./setup.ts";

/**
 * The one Clay write the engine makes for a person after Gate A: each signal in the approved prereqs.json `signals`,
 * created paused, exactly once per play and to-do, then read back and recorded. Resuming it (which spends), updating,
 * pausing or deleting it stay a person's (`gw action`); nothing here issues them, and clayx refuses them on this path.
 */

/** Who recorded an engine-created signal's to-do done in setup.json. */
export const ENGINE_SIGNAL_BY = "gw (engine, after Gate A)";

/** How a play stopped before Build because an approved signal couldn't be created paused starts its status message. */
export const SIGNAL_STOP = "Signal not created paused: ";

/**
 * The write-ahead record of one engine create, per Clay mode, workspace, play and to-do key. Written (exclusively)
 * before the create is sent, and never removed unless Clay certainly refused it, so a create that may have reached
 * Clay is never sent again; a second approval of the same play reuses it instead of creating another signal.
 */
const Claim = z.object({
  play: z.string(),
  key: z.string(),
  mode: z.enum(["live", "twin"]),
  workspace: z.string(),
  argsHash: z.string(),
  nonce: z.string(),
  /** clayx sets it as it lets the create through: one claim, one create. */
  sent: z.boolean().default(false),
  triggerId: z.string().optional(),
  signalId: z.string().optional(),
  /** The prereqs.json entry it was created from, to show beside a changed one. Absent on an older claim. */
  signal: z.record(z.string(), z.unknown()).optional(),
  at: z.string(),
});
export type SignalClaim = z.infer<typeof Claim>;

export function signalClaimPath(f: Factory, ref: PlayRef, key: string): string {
  const client = loadClient(f, ref.client);
  return join(f.root, ".greenware", "signal-creates", `${sha256([f.config.clay, client.clayWorkspaceId ?? "", refString(ref), key])}.json`);
}

export function readSignalClaim(f: Factory, ref: PlayRef, key: string): SignalClaim | null {
  const p = signalClaimPath(f, ref, key);
  if (!existsSync(p)) return null;
  const parsed = Claim.safeParse(JSON.parse(readFileSync(p, "utf8")));
  if (!parsed.success) throw new FactoryError(`${p} isn't an engine signal record (edited by hand?); no signal is created while it's there. Check gw clay signals list, then remove it only if no signal was made.`);
  return parsed.data;
}

/**
 * `clay signals create` for one approved signal, with each `audience:<name>` resolved to the id Gate A recorded in the
 * signed setup.json and each existing id checked against the plan's reused audiences. A string says why it can't be
 * built. Never --activate: a new signal starts paused.
 */
export function signalCreateArgs(s: SignalPrereq, setup: Pick<SetupRecord, "audiences" | "existingAudiences">): string[] | string {
  const ids: string[] = [];
  for (const raw of (s.input.segmentIds as unknown[]) ?? []) {
    const ref = typeof raw === "string" ? SIGNAL_AUDIENCE_REF.exec(raw) : null;
    const name = ref?.[1];
    if (name !== undefined) {
      const entity = s.input.entityType === "ACCOUNT" ? "companies" : "people";
      const id = setup.audiences[name] ?? setup.audiences[`${entity}:${name}`];
      if (!id) return `setup.json has no audience "${name}" for ${s.key} to watch`;
      ids.push(id);
    } else if (typeof raw === "string" && SAVED_AUDIENCE_ID.test(raw) && setup.existingAudiences.includes(raw)) {
      ids.push(raw);
    } else {
      return `${s.key} watches ${JSON.stringify(raw)}, which isn't an audience this play created or its approved plan reuses`;
    }
  }
  const input = { ...s.input, segmentIds: ids };
  return [
    "signals", "create", "--type", s.type, "--name", s.name, "--input", JSON.stringify(input),
    ...(s.schedule ? ["--schedule", s.schedule] : []),
    ...(s.filter ? ["--filter", JSON.stringify(s.filter)] : []),
  ];
}

/**
 * The exact create the engine may send for one to-do key of a play, or why it may not: the key is an approved
 * signal of the current (Gate A-hashed) prereqs.json, its to-do isn't recorded done in the signed setup.json, and
 * its audiences resolve. clayx checks the approval, the play's stage and the claim; this rebuilds the arguments.
 */
export function approvedSignalCreate(f: Factory, ref: PlayRef, key: string): { signal: SignalPrereq; args: string[] } | string {
  let prereqs;
  try {
    prereqs = loadPrereqs(playDir(f, ref));
  } catch (e) {
    return `prereqs.json can't be read: ${(e as Error).message}`;
  }
  const signal = prereqs?.signals.find((s) => s.key === key);
  if (!signal) return `the approved prereqs.json has no signal ${key}`;
  const setup = loadSetup(f, ref);
  if (!setup) return setupProblem(f, ref) ?? "setup.json is missing: Gate A writes it when it's approved";
  const todo = setup.external.find((x) => x.key === key);
  if (!todo) return `setup.json lists no to-do ${key}`;
  if (todo.status === "done") return `${key} is already recorded done (${todo.value ?? "no value"}); the engine creates a signal once`;
  const args = signalCreateArgs(signal, setup);
  return typeof args === "string" ? args : { signal, args };
}

export const argsHash = (args: string[]) => sha256(args);

/** The signal this play already has in Clay for one of its plan's signals, and whether the plan still describes it. */
export type SignalNow =
  /** There is none, as far as gw knows: approving creates it. */
  | { state: "none" }
  /** A create was sent and never confirmed, so it isn't sent again (createOne). */
  | { state: "unconfirmed" }
  /** `changed`: the plan describes another one now. `unknown`: nothing on file says what the recorded id was made with. */
  | { state: "same" | "changed" | "unknown"; id: string | null; trigger?: string; was?: Record<string, unknown> };

/**
 * Read from the engine's claim and from setup.json, never from Clay. A signal is the plan's own only when the whole
 * config is: type, name, input, schedule and filter, and the audiences it watches as `audiences` resolves them.
 */
export function signalNow(f: Factory, ref: PlayRef, s: SignalPrereq, audiences?: Pick<SetupRecord, "audiences" | "existingAudiences">): SignalNow {
  const setup = loadSetup(f, ref);
  const watching = (config: SignalPrereq, by: Pick<SetupRecord, "audiences" | "existingAudiences"> | null) => (by ? signalCreateArgs(config, by) : "no setup.json");
  const now = watching(s, audiences ?? setup);
  const recorded = setup?.external.find((x) => x.key === s.key && x.status === "done");
  const asks = recorded?.asks;
  const here = asks ? asks.mode === f.config.clay && asks.workspace === (loadClient(f, ref.client).clayWorkspaceId ?? "") : !!recorded && (setup?.mode === undefined || (setup.mode === f.config.clay && (setup.workspaceId ?? "") === (loadClient(f, ref.client).clayWorkspaceId ?? "")));
  let claim: SignalClaim | null;
  try {
    claim = readSignalClaim(f, ref, s.key);
  } catch {
    return { state: "unconfirmed" }; // a claim nobody can read: createOne stops on it and says so
  }
  const made = claim?.triggerId ? claim : null;
  if (recorded && here && asks?.signal && canonical(asks.signal) === canonical(s) && (!audiences || canonical(watching(s, setup)) === canonical(now))) {
    return { state: "same", id: recorded.value, ...(made?.signalId === recorded.value ? { trigger: made?.triggerId } : {}) };
  }
  if (made && Array.isArray(now) && argsHash(now) === made.argsHash) return { state: "same", id: made.signalId ?? null, trigger: made.triggerId };
  const own = recorded && here && recorded.value !== null && recorded.value !== made?.signalId;
  const was = own ? asks?.signal : (made?.signal ?? asks?.signal);
  if (own || (recorded && here && !made)) return { state: asks?.signal ? "changed" : "unknown", id: recorded.value, ...(was ? { was } : {}) };
  if (made) return { state: "changed", id: made.signalId ?? null, trigger: made.triggerId, ...(was ? { was } : {}) };
  return { state: claim ? "unconfirmed" : "none" };
}

/** Forget a create whose signal Clay says is gone: its claim would keep the one approved now from being created. */
export const forgetSignalClaim = (f: Factory, ref: PlayRef, key: string): void => rmSync(signalClaimPath(f, ref, key), { force: true });

/**
 * Signals this play has in Clay under a to-do the plan doesn't list any more: a replan that renames or drops one leaves
 * it there, and creates another beside it. Shown at Gate A, so that is never a surprise.
 */
export function leftoverSignals(f: Factory, ref: PlayRef, signals: readonly SignalPrereq[]): { key: string; id: string | null; trigger: string }[] {
  const dir = join(f.root, ".greenware", "signal-creates");
  if (!existsSync(dir)) return [];
  const workspace = loadClient(f, ref.client).clayWorkspaceId ?? "";
  return readdirSync(dir).filter((n) => n.endsWith(".json")).flatMap((n) => {
    let c: SignalClaim | undefined;
    try {
      c = Claim.safeParse(JSON.parse(readFileSync(join(dir, n), "utf8"))).data;
    } catch {
      return []; // its own signal's create reports it
    }
    if (!c?.triggerId || c.play !== refString(ref) || c.mode !== f.config.clay || c.workspace !== workspace || signals.some((s) => s.key === c.key)) return [];
    return [{ key: c.key, id: c.signalId ?? null, trigger: c.triggerId }];
  });
}

/** The create a config stands for, as Gate A prints it: whole, because approving authorizes exactly this. */
export function signalCommand(s: Record<string, unknown>): string {
  return `clay signals create --type ${s.type} --name '${s.name}' --input '${JSON.stringify(s.input)}'${s.schedule ? ` --schedule ${s.schedule}` : ""}${s.filter ? ` --filter '${JSON.stringify(s.filter)}'` : ""}`;
}

/** The two ways to settle a signal the plan describes differently now, each one command: keep the one in Clay, or delete it so approving creates the new one. */
export function settleSignal(ref: PlayRef, key: string, now: Extract<SignalNow, { id: string | null }>): { keep: string; replace: string } {
  return {
    keep: `gw todo done ${refString(ref)} ${key} --value ${now.id ? quoteArg(now.id) : '"<its sig_ id>"'}`,
    replace: `gw action ${refString(ref)} --confirm -- signals delete ${now.trigger ?? '"<its td_ id, from gw clay signals list>"'}`,
  };
}

/** Why Gate A can't be approved past a signal the plan describes differently now, or null: there is none, it is the same, or Clay says the old one is gone. */
export function unsettledSignal(f: Factory, ref: PlayRef, s: SignalPrereq, audiences: Pick<SetupRecord, "audiences" | "existingAudiences">, call: (args: string[]) => unknown, read: (args: string[]) => ClayCallResult): string | null {
  const now = signalNow(f, ref, s, audiences);
  if (now.state !== "changed" && now.state !== "unknown") return null;
  if (now.trigger) {
    const got = read(["signals", "get", now.trigger]);
    if (notFound(got)) return null;
    if (got.exitCode !== 0) return `it can't tell whether the old ${s.key} (${now.trigger}) is still in Clay: ${errorText(got)}. Approve again once Clay answers.`;
  } else if (now.id) {
    const rows = allPages<{ id?: string; signal?: { id?: string } }>((cursor) => call(["signals", "list", ...cursor]));
    if (!rows) return `it can't list every signal in Clay, so it can't tell whether the old ${s.key} (${now.id}) is still there. Approve again once Clay answers.`;
    const row = rows.find((r) => r.signal?.id === now.id || r.id === now.id);
    if (!row) return null;
    now.trigger = row.id;
  }
  const { keep, replace } = settleSignal(ref, s.key, now);
  const what = now.state === "unknown" ? "nothing on file says which config it was made with" : "the plan has changed its config or the audience it watches since";
  return `you already have a signal in Clay for ${s.key} (${[now.id, now.trigger].filter(Boolean).join(", trigger ") || "no id recorded"}), and ${what}. gw show ${refString(ref)} has both. Keep that one for this plan: ${keep}. Or delete it, and approving creates the new one paused: ${replace}. Then approve again.`;
}

/**
 * Create every approved signal a play at Build still needs, paused, and record each one's sig_ id as its to-do done.
 * Runs in the engine before a Build attempt, holding the play's lease. Null when there is nothing left to create;
 * otherwise the status message the play stops on (Build doesn't run): what happened and what the person does.
 */
export function createApprovedSignals(f: Factory, ref: PlayRef): string | null {
  const play = loadPlay(f, ref);
  if (play.deliverable !== "workflow" || play.stage !== "build") return null;
  const where = refString(ref);
  let signals: SignalPrereq[];
  try {
    signals = loadPrereqs(playDir(f, ref))?.signals ?? [];
  } catch (e) {
    return `${SIGNAL_STOP}prereqs.json can't be read (${(e as Error).message}). Reject Gate A to replan it.`;
  }
  for (const s of signals) {
    const stop = createOne(f, ref, s, where);
    if (stop) {
      appendEvent(f, ref, "note", { engineSignal: { key: s.key, stopped: stop } }, "build");
      return `${SIGNAL_STOP}${stop}`;
    }
  }
  return null;
}

function createOne(f: Factory, ref: PlayRef, s: SignalPrereq, where: string): string | null {
  const setup = loadSetup(f, ref);
  if (!setup) {
    const problem = setupProblem(f, ref);
    return problem ? `${problem}, so ${s.key} can't be recorded. ${hasFactorySecret(f.root) ? SETUP_REPAIR(where) : "Copy the original .greenware/secret in (see above), then gw retry."}` : `setup.json is missing, so Gate A didn't finish. Approve Gate A again.`;
  }
  if (setup.external.find((x) => x.key === s.key)?.status === "done") return null;
  const built = signalCreateArgs(s, setup);
  if (typeof built === "string") return `${built}. Reject Gate A to replan it.`;
  const hash = argsHash(built);
  const record = (by: string) => `record it with gw todo done ${where} ${s.key} --value "<its sig_ id>"${by}, then gw retry ${where}`;
  const claim = readSignalClaim(f, ref, s.key);
  if (claim) {
    if (claim.triggerId && claim.signalId && claim.argsHash === hash) return confirmPaused(f, ref, s, claim.triggerId, claim.signalId, where);
    if (claim.triggerId) {
      return `an earlier approval of ${where} already created ${s.key} as ${claim.triggerId} (${claim.signalId ?? "no sig_ id read"}) with a different config, and the engine creates one signal per play and to-do. Decide in Clay: keep it and ${record("")}, or delete it (gw action ${where} --confirm -- signals delete ${claim.triggerId}), create the approved one yourself (gw action ${where} --confirm -- signals create …, paused) and ${record("")}`;
    }
    return `an earlier create of ${s.key} ("${s.name}") may have reached Clay and was never confirmed, so it isn't sent again. Check gw clay signals list: if it's there and Paused, ${record("")}; if it's Active, pause it first (gw action ${where} --confirm -- signals pause <its td_ id>)`;
  }

  const p = signalClaimPath(f, ref, s.key);
  const nonce = randomUUID();
  const client = loadClient(f, ref.client);
  const fresh: SignalClaim = { play: where, key: s.key, mode: f.config.clay, workspace: client.clayWorkspaceId ?? "", argsHash: hash, nonce, sent: false, signal: s, at: nowIso() };
  mkdirSync(join(f.root, ".greenware", "signal-creates"), { recursive: true });
  try {
    writeFileSync(p, JSON.stringify(fresh), { flag: "wx" });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    return `another run is creating ${s.key}; nothing was sent. gw retry ${where} once it stops`;
  }
  const r = clayx(built, { factory: f, client, stage: "build", play: ref, mode: f.config.clay, engineSignalCreate: { key: s.key, nonce } });
  const reply = (r.json ?? {}) as { id?: unknown; runStatus?: unknown; signal?: { id?: unknown } };
  const triggerId = typeof reply.id === "string" ? reply.id : undefined;
  const signalId = typeof reply.signal?.id === "string" ? reply.signal.id : undefined;
  if (r.exitCode !== 0) {
    // A create Clay answered with an id but not "Paused" (clayx fails it): the signal exists and may be live. Checked
    // before the refusal test, since clayx reports it with a refusal's exit code.
    if (triggerId && !r.denied) {
      writeJson(p, { ...readSignalClaim(f, ref, s.key)!, triggerId, signalId });
      return `Clay created ${s.key} as ${triggerId} but didn't confirm it is paused (runStatus ${String(reply.runStatus)}). Pause it now: gw action ${where} --confirm -- signals pause ${triggerId}. Then ${record("")}. Build won't run until it is recorded`;
    }
    if (r.denied || definitelyNotAccepted(r)) {
      rmSync(p, { force: true });
      return `the create was refused (${errorText(r)}), so nothing was created. Fix it and gw retry ${where}, or reject Gate A to replan`;
    }
    const held = heldApproval(r);
    if (held) return `Clay is holding the create of ${s.key} for approval (${held}): approve it in Clay (that is the one Clay prompt Gate A warned of), then ${record("")}`;
    return `the create of ${s.key} failed without a clear answer (${errorText(r)}) and may have reached Clay, so it isn't sent again. Check gw clay signals list: if "${s.name}" is there and Paused, ${record("")}`;
  }
  if (!triggerId || !signalId) {
    return `Clay's answer to the create of ${s.key} named no td_/sig_ ids, so it isn't sent again. Check gw clay signals list: if "${s.name}" is there and Paused, ${record("")}`;
  }
  writeJson(p, { ...readSignalClaim(f, ref, s.key)!, triggerId, signalId });
  return confirmPaused(f, ref, s, triggerId, signalId, where);
}

/** Read the signal back; record its sig_ id only when Clay says it is Paused and is the approved signal. */
function confirmPaused(f: Factory, ref: PlayRef, s: SignalPrereq, triggerId: string, signalId: string, where: string): string | null {
  const client = loadClient(f, ref.client);
  const r = clayx(["signals", "get", triggerId], { factory: f, client, stage: "build", play: ref, mode: f.config.clay });
  const got = (r.json ?? {}) as { id?: unknown; name?: unknown; runStatus?: unknown; signal?: { id?: unknown; type?: unknown } };
  if (r.exitCode !== 0) return `${s.key} was created as ${triggerId}, but reading it back failed (${errorText(r)}). Check it in Clay (gw clay signals get ${triggerId}); gw retry ${where} reads it again`;
  if (got.runStatus !== "Paused") {
    return `${s.key} (${triggerId}) reads back as ${String(got.runStatus)}, not Paused. Pause it now: gw action ${where} --confirm -- signals pause ${triggerId}; gw retry ${where} reads it again`;
  }
  if (got.id !== triggerId || got.name !== s.name || got.signal?.type !== s.type || got.signal?.id !== signalId) {
    return `${triggerId} doesn't read back as the approved ${s.key} ("${s.name}", ${s.type}, ${signalId}). Check it in Clay before anything else; nothing was recorded`;
  }
  recordTodoDone(f, ref, s.key, { value: signalId, by: ENGINE_SIGNAL_BY });
  appendEvent(f, ref, "note", { engineSignal: { key: s.key, triggerId, signalId, runStatus: "Paused" } }, "build");
  return null;
}

function errorText(r: ClayCallResult): string {
  const line = r.stderr.trim().split("\n").at(-1) ?? "";
  try {
    return (JSON.parse(line) as { error: { message: string } }).error.message;
  } catch {
    return line || `exit ${r.exitCode}`;
  }
}

function heldApproval(r: ClayCallResult): string | null {
  try {
    const e = (JSON.parse(r.stderr.trim().split("\n").at(-1) ?? "") as { error?: { code?: unknown; details?: { actionApprovalRequestId?: unknown } } }).error;
    const id = e?.code === "approval_required" ? e.details?.actionApprovalRequestId : undefined;
    return typeof id === "string" && /^aar_[A-Za-z0-9]+$/.test(id) ? id : null;
  } catch {
    return null;
  }
}

/** The signals the engine creates for this play after Gate A, keyed by their to-do key (empty when prereqs.json can't be read). */
export function engineSignalKeys(f: Factory, ref: PlayRef): Set<string> {
  try {
    return new Set(loadPrereqs(playDir(f, ref))?.signals.map((s) => s.key) ?? []);
  } catch {
    return new Set();
  }
}

/**
 * What `gw show` says about a play's approved signals once Gate A has set it up: each one's sig_ id and trigger id
 * once created (and the resume command, which is the person's), or that it isn't created yet. Empty before Gate A.
 */
export function engineSignalLines(f: Factory, ref: PlayRef): string[] {
  const setup = loadSetup(f, ref);
  if (!setup) return [];
  const where = refString(ref);
  return [...engineSignalKeys(f, ref)].map((key) => {
    const todo = setup.external.find((x) => x.key === key);
    let claim: SignalClaim | null = null;
    try {
      claim = readSignalClaim(f, ref, key);
    } catch {
      /* an unreadable claim is reported where the create stops */
    }
    if (todo?.status !== "done") return `${key}: not created yet (the engine creates it paused before Build)`;
    const td = claim?.triggerId;
    const who = todo.doneBy === ENGINE_SIGNAL_BY ? "created paused by the engine after Gate A" : `recorded by ${todo.doneBy ?? "a person"}`;
    return `${key}: ${who}: ${todo.value ?? "no id"}${td ? ` (trigger ${td})` : ""}. Read its price in Clay; resuming it spends and is yours: gw action ${where} --confirm -- signals resume ${td ?? "<its td_ id>"}`;
  });
}
