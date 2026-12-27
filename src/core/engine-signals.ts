import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { z } from "zod";
import { allPages, clayx, definitelyNotAccepted, notFound, type ClayCallResult } from "../clay/clayx.ts";
import { type Factory, FactoryError, loadClient } from "./factory.ts";
import { nowIso, sha256, writeJson } from "./fsutil.ts";
import { inspectRun, withPlayLease } from "./lease.ts";
import { appendEvent, assertNotRetired, loadPlay, type PlayRef, playDir, refString } from "./play.ts";
import { type KeptSignal, type SetupRecord, SAVED_AUDIENCE_ID, SIGNAL_AUDIENCE_REF, type SignalPrereq } from "./schemas.ts";
import { canonical, hasFactorySecret } from "./integrity.ts";
import { quoteArg } from "./reasons.ts";
import { shownBack } from "./secrets.ts";
import { loadPrereqs, loadSetup, recordTodoDone, reopenSignalTodo, SETUP_REPAIR, setupProblem } from "./setup.ts";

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
  /** The prereqs.json entry it was created from, to show beside a changed one, and the audience ids it watches. Absent on an older claim. */
  signal: z.record(z.string(), z.unknown()).optional(),
  watches: z.array(z.string()).optional(),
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
export function signalCreateArgs(s: SignalPrereq, setup: Audiences): string[] | string {
  const ids = watchedIds(s, setup);
  if (typeof ids === "string") return ids;
  const input = { ...s.input, segmentIds: ids };
  return [
    "signals", "create", "--type", s.type, "--name", s.name, "--input", JSON.stringify(input),
    ...(s.schedule ? ["--schedule", s.schedule] : []),
    ...(s.filter ? ["--filter", JSON.stringify(s.filter)] : []),
  ];
}

type Audiences = Pick<SetupRecord, "audiences" | "existingAudiences">;

/** The Clay ids of the audiences a signal watches, or why one can't be told. */
function watchedIds(s: SignalPrereq, setup: Audiences): string[] | string {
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
  return ids;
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
  | { state: "same" | "changed" | "unknown"; id: string | null; trigger?: string; was?: Record<string, unknown> }
  /** Another one than the plan describes, which the person kept for it. `was` is what it was made with, when that is on file. */
  | { state: "kept"; id: string | null; trigger?: string; was?: Record<string, unknown>; watches?: string[] };

/**
 * Read from the engine's claim and from setup.json, never from Clay. A signal is the plan's own only when the whole
 * config is: type, name, input, schedule and filter, and the audiences it watches as `audiences` resolves them.
 */
export function signalNow(f: Factory, ref: PlayRef, s: SignalPrereq, audiences?: Audiences): SignalNow {
  const setup = loadSetup(f, ref);
  const watching = (config: SignalPrereq, by: Audiences | null) => (by ? signalCreateArgs(config, by) : "no setup.json");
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
  const kept = recorded && here ? recorded.kept : undefined;
  if (kept && recorded && asks?.signal && canonical(asks.signal) === canonical(s)) {
    // Their word is on this very plan. It is older than the plan's audience only when that has another id since the approval it was given for.
    const ids = audiences ? watchedIds(s, audiences) : null;
    if (!ids || !kept.plan || canonical(kept.plan) === canonical(ids)) {
      return { state: "kept", id: recorded.value, ...(made?.signalId === recorded.value ? { trigger: made?.triggerId } : {}), ...(kept.config ? { was: kept.config } : {}), ...(kept.watches ? { watches: kept.watches } : {}) };
    }
  }
  if (!kept && recorded && here && asks?.signal && canonical(asks.signal) === canonical(s) && (!audiences || canonical(watching(s, setup)) === canonical(now))) {
    return { state: "same", id: recorded.value, ...(made?.signalId === recorded.value ? { trigger: made?.triggerId } : {}) };
  }
  if (made && Array.isArray(now) && argsHash(now) === made.argsHash) return { state: "same", id: made.signalId ?? null, trigger: made.triggerId };
  const own = recorded && here && recorded.value !== null && recorded.value !== made?.signalId;
  const config = kept ? kept.config : asks?.signal;
  const was = own ? config : (made?.signal ?? config);
  if (own || (recorded && here && !made)) return { state: config ? "changed" : "unknown", id: recorded.value, ...(was ? { was } : {}) };
  if (made) return { state: "changed", id: made.signalId ?? null, trigger: made.triggerId, ...(was ? { was } : {}) };
  return { state: claim ? "unconfirmed" : "none" };
}

/** Forget a create whose signal Clay says is gone: its claim would keep the one approved now from being created. */
export const forgetSignalClaim = (f: Factory, ref: PlayRef, key: string): void => rmSync(signalClaimPath(f, ref, key), { force: true });

/**
 * What a person's `gw todo done` says of the signal they name, when it isn't simply the one the plan describes: the
 * config and audiences it really has, as far as anything on file says. Undefined after Gate A for the signal the plan
 * asks for. Before it, naming one is always the person's own choice for the plan in front of them.
 */
export function keptSignal(f: Factory, ref: PlayRef, s: SignalPrereq, value: string, atGateA: boolean): KeptSignal | undefined {
  const setup = loadSetup(f, ref);
  let claim: SignalClaim | null = null;
  try {
    claim = readSignalClaim(f, ref, s.key);
  } catch {
    /* createOne says so */
  }
  const about = (config: Record<string, unknown> | undefined, watches?: string[]): KeptSignal => {
    const ids = watches ?? (config && setup ? watchedIds(config as SignalPrereq, setup) : undefined);
    return { ...(config ? { config } : {}), ...(Array.isArray(ids) ? { watches: ids } : {}) };
  };
  if (claim && (claim.signalId === value || !claim.signalId)) {
    const args = setup ? signalCreateArgs(s, setup) : "no setup.json";
    if (!atGateA && Array.isArray(args) && argsHash(args) === claim.argsHash) return undefined;
    return about(claim.signal, claim.watches);
  }
  const before = setup?.external.find((x) => x.key === s.key && x.status === "done" && x.value === value);
  // At Gate A their word is on the plan in front of them, so the audience an earlier approval was given for no longer counts.
  if (before) return atGateA ? about(before.kept ? before.kept.config : before.asks?.signal, before.kept?.watches) : before.kept;
  return atGateA ? {} : undefined;
}

/** A kept signal as Gate A's approval records it: with the audiences the plan would watch, or nothing when it is the plan's own after all. */
export function keptForPlan(kept: KeptSignal | undefined, s: SignalPrereq, audiences: Audiences): KeptSignal | undefined {
  if (!kept) return undefined;
  const ids = watchedIds(s, audiences);
  if (!Array.isArray(ids)) return kept;
  return kept.config && kept.watches && canonical(kept.config) === canonical(s) && canonical(kept.watches) === canonical(ids) ? undefined : { ...kept, plan: ids };
}

/** A signal of this play that its plan doesn't listen to. */
export interface LeftoverSignal {
  key: string;
  id: string | null;
  trigger?: string;
  /** The plan still has the to-do, and listens to another signal for it. */
  beside: boolean;
}

/**
 * Signals this play has in Clay that its plan doesn't listen to, as far as anything on file says: one whose to-do the
 * plan renamed or dropped, and one another took the place of. The engine's are in its claims, a person's in setup.json.
 * Shown at Gate A, so none is ever a surprise.
 */
export function leftoverSignals(f: Factory, ref: PlayRef, signals: readonly SignalPrereq[]): LeftoverSignal[] {
  const setup = loadSetup(f, ref);
  const listened = signals.flatMap((s) => {
    const now = signalNow(f, ref, s);
    return "id" in now ? [now.id, now.trigger] : [];
  }).filter(Boolean);
  const workspace = loadClient(f, ref.client).clayWorkspaceId ?? "";
  const dir = join(f.root, ".greenware", "signal-creates");
  const claims = (existsSync(dir) ? readdirSync(dir) : []).filter((n) => n.endsWith(".json")).flatMap((n) => {
    let c: SignalClaim | undefined;
    try {
      c = Claim.safeParse(JSON.parse(readFileSync(join(dir, n), "utf8"))).data;
    } catch {
      return []; // its own signal's create reports it
    }
    return c?.triggerId && c.play === refString(ref) && c.mode === f.config.clay && c.workspace === workspace ? [{ key: c.key, id: c.signalId ?? null, trigger: c.triggerId }] : [];
  });
  const here = !setup || ((setup.mode ?? f.config.clay) === f.config.clay && (setup.workspaceId ?? workspace) === workspace);
  const recorded = here ? (setup?.external ?? []).flatMap((x) => (x.status === "done" && x.value && (x.asks?.signal || /^sig_/.test(x.value)) ? [{ key: x.key, id: x.value }] : [])) : [];
  const all: { key: string; id: string | null; trigger?: string }[] = [...claims, ...recorded, ...(here ? setup?.oldSignals ?? [] : [])];
  return all
    .filter((x, i) => !listened.includes(x.trigger ?? "") && !listened.includes(x.id) && all.findIndex((y) => (x.id ? y.id === x.id : y.trigger === x.trigger)) === i)
    .map((x) => ({ ...x, beside: signals.some((s) => s.key === x.key) }));
}

type Call = (args: string[]) => unknown;
type Read = (args: string[]) => ClayCallResult;

/** Whether Clay still has a signal: "gone" only when Clay says so, null when it can't tell. `trigger` is filled in when the list has it. */
function inClay(x: { id: string | null; trigger?: string }, call: Call, read: Read): { state: "there" | "gone"; trigger?: string } | { state: null; why: string } {
  if (x.trigger) {
    const got = read(["signals", "get", x.trigger]);
    if (notFound(got)) return { state: "gone" };
    return got.exitCode === 0 ? { state: "there", trigger: x.trigger } : { state: null, why: errorText(got) };
  }
  let why = "it can't list every signal";
  let rows: { id?: string; signal?: { id?: string } }[] | null = null;
  try {
    rows = allPages<{ id?: string; signal?: { id?: string } }>((cursor) => call(["signals", "list", ...cursor]));
  } catch (e) {
    why = (e as Error).message;
  }
  if (!rows) return { state: null, why };
  const row = rows.find((r) => r.signal?.id === x.id || r.id === x.id);
  return row ? { state: "there", ...(row.id ? { trigger: row.id } : {}) } : { state: "gone" };
}

/** The leftovers Clay doesn't say are gone: what setup.json goes on remembering after an approval. */
export const stillLeft = (left: readonly LeftoverSignal[], call: Call, read: Read): LeftoverSignal[] => left.filter((x) => inClay(x, call, read).state !== "gone");

/** The person's one command for a signal Clay doesn't have: the engine then creates the approved one again, paused. */
export const recreateCommand = (ref: PlayRef, key: string): string => `gw todo recreate ${refString(ref)} ${key}`;

const goneLine = (ref: PlayRef, key: string, x: { id: string | null; trigger?: string }): string =>
  `the signal for ${key} (${[x.id, x.trigger].filter(Boolean).join(", trigger ")}) isn't in Clay any more, and the workflow listens to it. To have the approved one created again, paused: ${recreateCommand(ref, key)}`;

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

/** Why Gate A can't be approved past the signal this play has in Clay, or null: there is none, it is the plan's own or kept for it, or Clay says the old one is gone. */
export function unsettledSignal(f: Factory, ref: PlayRef, s: SignalPrereq, audiences: Audiences, call: Call, read: Read): string | null {
  const now = signalNow(f, ref, s, audiences);
  if (now.state === "none" || now.state === "unconfirmed") return null;
  if (!now.id && !now.trigger) {
    if (now.state !== "unknown" && now.state !== "changed") return null;
    // An older record: done, with no id. Nothing says there is a signal at all.
    return `${s.key} is recorded done without a signal id, so gw can't tell whether you have one in Clay. If you don't, ${recreateCommand(ref, s.key)} clears that record, and approving creates it paused. If you do, name it for this plan: ${settleSignal(ref, s.key, now).keep}. Then approve again.`;
  }
  const found = inClay(now, call, read);
  if (now.state === "same" || now.state === "kept") return found.state === "gone" ? `${goneLine(ref, s.key, now)}. Then approve again.` : null;
  if (found.state === "gone") return null;
  if (found.state === null) return `it can't tell whether the old ${s.key} (${now.trigger ?? now.id}) is still in Clay: ${found.why}. Approve again once Clay answers.`;
  const settle = { ...now, trigger: found.trigger ?? now.trigger };
  const { keep, replace } = settleSignal(ref, s.key, settle);
  const what = now.state === "unknown" ? "nothing on file says which config it was made with" : "the plan has changed its config or the audience it watches since";
  return `you already have a signal in Clay for ${s.key} (${[settle.id, settle.trigger].filter(Boolean).join(", trigger ")}), and ${what}. gw show ${refString(ref)} has both. Keep that one for this plan: ${keep}. Or delete it, and approving creates the new one paused: ${replace}. Then approve again.`;
}

/** What a signal the person kept really is: its ids, what it was made with and what it watches. */
export function keptLine(f: Factory, ref: PlayRef, key: string, now: Extract<SignalNow, { state: "kept" }>): string {
  const names = (now.watches ?? []).map((id) => Object.entries(loadSetup(f, ref)?.audiences ?? {}).find(([, x]) => x === id)?.[0].replace(/^(?:people|companies):/, "") ?? id);
  return `${key}: ${[now.id, now.trigger].filter(Boolean).join(", trigger ")}, ${now.was ? `made with ${signalCommand(now.was)}` : `made with a config nothing on file says (read it: gw clay signals ${now.trigger ? `get ${now.trigger}` : "list"})`}${now.watches ? `, watching ${now.watches.map((id, i) => (names[i] === id ? id : `${id} (${names[i]})`)).join(", ")}` : ""}`;
}

/** The plan's signals a person kept another one for, each as keptLine says it. */
export function keptSignals(f: Factory, ref: PlayRef): string[] {
  let signals: SignalPrereq[];
  try {
    signals = loadPrereqs(playDir(f, ref))?.signals ?? [];
  } catch {
    return [];
  }
  return signals.flatMap((s) => {
    const now = signalNow(f, ref, s);
    return now.state === "kept" ? [keptLine(f, ref, s.key, now)] : [];
  });
}

/** Tells a stage which signal the workflow really listens to, where prereqs.json describes another. */
export function keptSignalsPrompt(f: Factory, ref: PlayRef): string {
  const kept = keptSignals(f, ref);
  return kept.length ? `\n\n## Signals the person kept\n\nFor ${kept.length === 1 ? "this one" : "these"}, \`prereqs.json\` \`signals\` describes a signal that was never made. The person kept the one already in Clay, and the workflow listens to that:\n\n${kept.map((x) => `- ${x}`).join("\n")}\n\nBuild on, check and describe the one named here: its id, schedule, filter and audience, never the plan's. That it differs from the plan is the person's choice, not a finding.\n` : "";
}

/**
 * `gw todo recreate`: the person says a signal that is gone from Clay is to be created again. Reads Clay first and
 * refuses unless Clay says it is gone, then forgets the record and the claim that keep the engine from creating it.
 * It writes nothing in Clay itself: the approval in force, or the next one, authorizes the create.
 */
export function recreateSignal(f: Factory, ref: PlayRef, key: string, by: string): { key: string; gone: string | null } {
  if (process.env.GW_STAGE || process.env.GW_PLAY || process.env.GW_STAGE_PROOF) {
    throw new FactoryError("gw todo recreate has a signal created again in Clay: it requires a person at the terminal, outside a play stage.");
  }
  const where = refString(ref);
  const play = loadPlay(f, ref);
  assertNotRetired(play, "create a signal again");
  const run = inspectRun(f, play);
  if (run.state === "live") throw new FactoryError(`${where} has a live run (${run.reason}); try again once it stops: gw wait ${where}.`);
  const signals = loadPrereqs(playDir(f, ref))?.signals ?? [];
  const s = signals.find((x) => x.key === key);
  if (!s) throw new FactoryError(`${where} has no signal ${shownBack(key)} in its plan.${signals.length ? ` Its signals: ${signals.map((x) => x.key).join(", ")}.` : ""}`);
  if (play.stage !== "gate_a" && play.stage !== "build") {
    throw new FactoryError(`${where} is at ${play.stage}, and what was built listens to the old signal. ${play.stage === "gate_b" ? `Send it back first: gw reject ${where} --gate B --to build --comment "the signal ${key} was deleted in Clay". Build stops on it, and then run this again` : play.stage === "verify" || play.stage === "audit" ? `Send it back first: ${["blocked", "manual", "stopped"].includes(play.status) ? "" : `gw stop ${where} --comment "the signal ${key} was deleted in Clay" && `}gw retry ${where} --from build. Build stops on it, and then run this again` : "Only a play at Gate A or Build can have it created again"}. Nothing was changed.`);
  }
  return withPlayLease(f, ref, () => {
    const now = signalNow(f, ref, s);
    if (now.state === "none") throw new FactoryError(`${where} has no signal on file for ${key}, so there is nothing to create again: the engine creates it before Build. Nothing was changed.`);
    if (now.state === "unconfirmed") throw new FactoryError(`An earlier create of ${key} may have reached Clay and was never confirmed, so it is never sent again. Look in gw clay signals list; if it's there: gw todo done ${where} ${key} --value "<its sig_ id>". Nothing was changed.`);
    const read: Read = (args) => clayx(args, { factory: f, client: loadClient(f, ref.client), stage: "human", play: ref, mode: f.config.clay });
    const call: Call = (args) => {
      const r = read(args);
      if (r.exitCode !== 0) throw new FactoryError(errorText(r));
      return r.json;
    };
    const label = [now.id, now.trigger].filter(Boolean).join(", trigger ");
    if (label) {
      const found = inClay(now, call, read);
      if (found.state === null) throw new FactoryError(`Clay couldn't say whether ${key} (${label}) is gone: ${found.why}. Run it again once Clay answers. Nothing was changed.`);
      if (found.state === "there") throw new FactoryError(`${key} (${label}) is still in Clay, so it isn't created again. To replace it, delete it first: ${settleSignal(ref, key, { ...now, trigger: found.trigger ?? now.trigger }).replace}. Nothing was changed.`);
    } else {
      // No id to ask about: one with the plan's name would be it.
      const rows = allPages<{ id?: string; name?: string; signal?: { id?: string } }>((cursor) => call(["signals", "list", ...cursor]));
      if (!rows) throw new FactoryError(`Clay couldn't list every signal, so gw can't tell whether you have one for ${key}. Run it again once Clay answers. Nothing was changed.`);
      const named = rows.find((r) => r.name === s.name);
      if (named) throw new FactoryError(`Clay has a signal named "${s.name}" (${[named.signal?.id, named.id].filter(Boolean).join(", trigger ")}), which looks like the one for ${key}. To use it: gw todo done ${where} ${key} --value ${named.signal?.id ? quoteArg(named.signal.id) : '"<its sig_ id>"'}. Nothing was changed.`);
    }
    reopenSignalTodo(f, ref, key);
    forgetSignalClaim(f, ref, key);
    appendEvent(f, ref, "note", { signalRecreate: { key, gone: label || null, by } });
    return { key, gone: label || null };
  });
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
    return problem ? `${problem}, so ${s.key} can't be recorded. ${hasFactorySecret(f.root) ? SETUP_REPAIR(where, problem) : "Copy the original .greenware/secret in (see above), then gw retry."}` : `setup.json is missing, so Gate A didn't finish. Approve Gate A again.`;
  }
  const done = setup.external.find((x) => x.key === s.key && x.status === "done");
  if (done) {
    // Recorded, but maybe deleted in Clay since: a workflow built on it would never run. Only Clay saying so stops the play.
    const now = signalNow(f, ref, s);
    if (!("id" in now) || (!now.id && !now.trigger)) return null;
    const read: Read = (args) => clayx(args, { factory: f, client: loadClient(f, ref.client), stage: "build", play: ref, mode: f.config.clay });
    const found = inClay(now, (args) => { const r = read(args); return r.exitCode === 0 ? r.json : undefined; }, read);
    return found.state === "gone" ? goneLine(ref, s.key, now) : null;
  }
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
  const ids = watchedIds(s, setup);
  const client = loadClient(f, ref.client);
  const fresh: SignalClaim = { play: where, key: s.key, mode: f.config.clay, workspace: client.clayWorkspaceId ?? "", argsHash: hash, nonce, sent: false, signal: s, ...(Array.isArray(ids) ? { watches: ids } : {}), at: nowIso() };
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
  if (notFound(r)) return goneLine(ref, s.key, { id: signalId, trigger: triggerId });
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
    const s = loadPrereqs(playDir(f, ref))?.signals.find((x) => x.key === key);
    const now = s && signalNow(f, ref, s);
    if (now?.state === "kept") return `${keptLine(f, ref, key, now)}. You kept it for this plan, which describes another. Resuming it spends and is yours: gw action ${where} --confirm -- signals resume ${now.trigger ?? "<its td_ id>"}`;
    const who = todo.doneBy === ENGINE_SIGNAL_BY ? "created paused by the engine after Gate A" : `recorded by ${todo.doneBy ?? "a person"}`;
    return `${key}: ${who}: ${todo.value ?? "no id"}${td ? ` (trigger ${td})` : ""}. Read its price in Clay; resuming it spends and is yours: gw action ${where} --confirm -- signals resume ${td ?? "<its td_ id>"}`;
  });
}
