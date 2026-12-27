/**
 * What a person said of a Clay call that never answered, held to when a stage runs again (ORCHID-761). A stage that
 * starts over sends the same calls again, so a call recorded as "happened" is never sent a second time by itself: its
 * result is looked up in Clay and used, or the call is answered as already done.
 *
 * The ledger keeps no content of a call. Its started line carries hashes under the factory's secret instead, salted with
 * the call's id, so they say whether one other call is the same and nothing else.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import type { Factory } from "../core/factory.ts";
import { canonical, keyedHash } from "../core/integrity.ts";
import { isPublishCall, type LedgerCall, ledgerPath, type LedgerResolution, type LedgerStart, readLedger, type SentCall } from "../core/ledger.ts";
import { type PlayRef, refString } from "../core/play.ts";
import type { PlayState } from "../core/schemas.ts";
import { notOurs } from "./answers.ts";
import { classify } from "./classes.ts";
import { canBeMadeBy, confirmable, type Found, likeliest } from "./made-by.ts";
import type { FactoryResource, ResourceKind } from "./resources.ts";

/** One word of a call after its command: a flag with its value, or an argument. */
export type CallPart = { flag: string; value?: string } | { word: string };
export type SaidCall = (LedgerCall | LedgerStart) & { callId: string; resolution: LedgerResolution };

/** Flags that say how a call is made or why, not what it changes. */
const NOT_THE_CHANGE = new Set(["--intent", "--wait", "--idempotency-key", "--request-id", "--client-request-id"]);
/** The same, inside the body a call sends. Only at its top: deeper down a key of that name is the person's data. */
const NOT_IN_BODY = new Set(["intent", "idempotencyKey", "requestId", "clientRequestId"]);

const parsed = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};
const isObject = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);

/** A value in one form, whatever the order of its keys and its spaces. */
function oneForm(value: string): string {
  const json = /^\s*[[{]/.test(value) ? parsed(value) : undefined;
  if (json === undefined) return value;
  return canonical(isObject(json) ? Object.fromEntries(Object.entries(json).filter(([k]) => !NOT_IN_BODY.has(k))) : json);
}

/** What a call changes, in one form: the command, its arguments, and its flags in order. `isFile`: the flag's value is the path of a file Clay reads. */
function changeOf(path: string[], parts: CallPart[], stdin: string | undefined, isFile: (flag: string) => boolean): string {
  const flags = parts.flatMap((x) => {
    if (!("flag" in x) || NOT_THE_CHANGE.has(x.flag)) return [];
    if (x.value !== undefined && isFile(x.flag) && existsSync(x.value)) return [[x.flag, basename(x.value), createHash("sha256").update(readFileSync(x.value)).digest("hex")]];
    // Sent on standard input only because it is too long for the command line.
    return [[x.flag, oneForm(x.value === "-" && stdin !== undefined ? stdin : (x.value ?? ""))]];
  });
  return canonical([path, parts.flatMap((x) => ("word" in x ? [x.word] : [])), flags.sort((a, b) => (a[0]! < b[0]! ? -1 : a[0]! > b[0]! ? 1 : 0))]);
}

/** Which secret made a hash, so one of another computer is never taken for a different call. */
const keyName = (root: string): string | null => keyedHash(root, "greenware: which secret")?.slice(0, 16) ?? null;

interface Sending { path: string[]; parts: CallPart[]; stdin?: string; isFile: (flag: string) => boolean }

const flagOf = (parts: CallPart[], flag: string): string | undefined => parts.flatMap((x) => ("flag" in x && x.flag === flag ? [x.value ?? ""] : [])).at(-1);
const wordsOf = (parts: CallPart[]): string[] => parts.flatMap((x) => ("word" in x ? [x.word] : []));

/** What to look for in Clay to see whether a call was carried out: the name of a step, a workflow or an audience, a trigger's type, or each test row's data. */
function leftBehind(c: Sending): string[] {
  const command = c.path.join(" ");
  const value = (flag: string) => (flagOf(c.parts, flag) === "-" ? c.stdin : flagOf(c.parts, flag));
  if (command === "workflows nodes create" || command === "workflows nodes insert" || Object.hasOwn(REGISTERED, command)) {
    const input = parsed(value("--input") ?? "");
    const name = flagOf(c.parts, "--name") ?? (isObject(input) ? input.name : undefined);
    return typeof name === "string" && name ? [name] : [];
  }
  if (command === "workflows triggers create") {
    const input = parsed(value("--input") ?? "");
    const type = flagOf(c.parts, "--trigger-type") ?? (isObject(input) ? input.triggerType : undefined);
    return typeof type === "string" && type ? [type] : [];
  }
  if (command === "workflows test-data add") {
    const rows = parsed(value("--rows") ?? "");
    return Array.isArray(rows) ? rows.flatMap((r) => (isObject(r) ? [rowForm(r)] : [])) : [];
  }
  return [];
}
const rowForm = (r: Record<string, unknown>): string =>
  r.recordId !== undefined ? canonical(["record", String(r.recordId)]) : canonical(["inputs", r.inputs ?? {}]);

/** What a call names anywhere, in its words, its input, or a file it sends: workflows, audiences, and anything of the registry (`known`). */
function idsNamed(c: Sending, known: string[]): string[] {
  const texts = [c.stdin ?? "", ...c.parts.flatMap((x) => {
    const value = "word" in x ? x.word : (x.value ?? "");
    return "flag" in x && c.isFile(x.flag) && existsSync(value) ? [readFileSync(value, "utf8")] : [value];
  })];
  const whole = (t: string, id: string) => t.split(id).some((after, i, all) => i > 0 && !/^[\w-]/.test(after) && !/[A-Za-z0-9]$/.test(all[i - 1]!));
  return [...new Set([...texts.flatMap((t) => t.match(/(?<![A-Za-z0-9])(?:wf|audseg|aud)_[A-Za-z0-9_-]+/g) ?? []), ...known.filter((id) => id && texts.some((t) => whole(t, id)))])];
}
const usesHash = (root: string, callId: string, id: string): string | null => keyedHash(root, `${callId}\nnames ${id}`);
/** Whether a call named this id. Null when that can't be told: it held something the ledger leaves out, and no hashes of this factory's secret. */
export function namesId(root: string, c: LedgerCall | LedgerStart, id: string): boolean | null {
  if (c.args.some((a) => a.includes(id))) return true;
  if (!c.callId || !c.sent?.ids || c.sent.key !== keyName(root)) return c.args.some((a) => a === "-" || a.startsWith("--file") || a.startsWith("--bulk") || a.startsWith("@") || HIDDEN.test(a)) ? null : false;
  return c.sent.ids.includes(usesHash(root, c.callId, id)!);
}

/** For a call's started line: hashes to know the same call again by, and to find in Clay what it leaves. Nothing without the factory's secret. */
export function sentCall(root: string, callId: string, c: Sending, known: string[] = []): { sent?: SentCall } {
  const key = keyName(root);
  if (!key) return {};
  const hash = (what: string) => keyedHash(root, `${callId}\n${what}`)!;
  const left = leftBehind(c).map(hash);
  return { sent: { key, call: hash(changeOf(c.path, c.parts, c.stdin, c.isFile)), ids: idsNamed(c, known).map((id) => usesHash(root, callId, id)!), ...(left.length ? { left } : {}) } };
}

const HIDDEN = /\[hidden-by-greenware[:\]]|\[test rows\]/;
/** Whether the ledger's own words hold the whole call. */
const inFull = (c: SaidCall, isFile: (flag: string) => boolean): boolean => !c.args.some((a) => HIDDEN.test(a) || isFile(a.split("=")[0]!) || a === "-");

/** What `sent` or the ledger's words say of `now` beside the recorded call. Null: they can't be compared. */
function sameCall(root: string, c: SaidCall, now: Sending, split: (args: string[], n: number) => CallPart[]): boolean | null {
  const change = changeOf(now.path, now.parts, now.stdin, now.isFile);
  if (c.sent && c.sent.key === keyName(root)) return c.sent.call === keyedHash(root, `${c.callId}\n${change}`);
  return inFull(c, now.isFile) ? changeOf(now.path, split(c.args, now.path.length), undefined, now.isFile) === change : null;
}

/** Edits that set something to a value: another one afterwards makes the first worth sending again. Creates and added rows never are. */
const EDITS: readonly (readonly string[])[] = [
  ["workflows update"], ["workflows nodes update"], ["workflows triggers update"], ["audiences update"], ["workflows set-outputs", "workflows upsert-outputs"],
  ["workflows groups add-nodes", "workflows groups remove-nodes"], ["workflows triggers csv upload", "workflows triggers csv remove"],
];
/** These act on the draft as a whole, so any later change to a draft counts. */
const WHOLE_DRAFT = new Set(["workflows graph format", "workflows snapshots restore"]);

/** Whether a later edit of the same target is known to have worked: only then may the recorded one be sent again. */
function editedSince(f: Factory, play: string, mode: string, c: SaidCall, target: string[]): boolean {
  const command = classify(c.args).path.join(" ");
  const group = EDITS.find((g) => g.includes(command));
  const whole = WHOLE_DRAFT.has(command);
  if (!group && !whole) return false;
  // By where the lines stand in the ledger, never by their time.
  const order = new Map<string, number>();
  for (const line of existsSync(ledgerPath(f, play.split("/")[0]!)) ? readFileSync(ledgerPath(f, play.split("/")[0]!), "utf8").split("\n") : []) {
    const e = parsed(line);
    if (isObject(e) && typeof e.callId === "string" && !order.has(e.callId)) order.set(e.callId, order.size);
  }
  const at = order.get(c.callId);
  if (at === undefined) return false;
  const ledger = readLedger(f, play.split("/")[0]!);
  const worked = [...ledger.calls.filter((x) => x.exitCode === 0 || x.resolution?.outcome === "happened"), ...ledger.resolved.filter((x) => x.resolution.outcome === "happened")];
  return worked.some((x) => {
    if (x.play !== play || x.mode !== mode || (order.get(x.callId ?? "") ?? -1) <= at) return false;
    const k = classify(x.args);
    if (whole) return k.cls === "build";
    return group!.includes(k.path.join(" ")) && canonical(targetOf(x.args)) === canonical(target);
  });
}

/** What a call acts on: the ids right after its command. */
function targetOf(args: string[]): string[] {
  const words = args.slice(classify(args).path.length);
  const end = words.findIndex((w) => w.startsWith("-"));
  return end < 0 ? words : words.slice(0, end);
}

const AGENT_STAGES = ["build", "verify"];
/** Build's and Verify's changes to Clay that a person recorded, oldest first. Publish reads Clay before it sends anything, and a test run's runs are listed before the next one. */
export function saidCalls(f: Factory, ref: PlayRef): SaidCall[] {
  const { calls, resolved } = readLedger(f, ref.client);
  return [...resolved, ...calls.filter((c) => c.resolution && c.callId)].filter((c): c is SaidCall => {
    if (c.play !== refString(ref) || c.mode !== f.config.clay || !AGENT_STAGES.includes(c.stage) || isPublishCall(c)) return false;
    const k = classify(c.args);
    return !k.help && !["read", "sizing"].includes(k.cls) && k.cls !== "spend";
  }).sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
}
const happened = (c: SaidCall): boolean => c.resolution.outcome === "happened";
/** What gw settled for this answer. A later answer to the same call is looked up again. */
export const settledAs = (play: PlayState, c: SaidCall) => (play.said?.[c.callId]?.at === c.resolution.ts ? play.said[c.callId] : undefined);
const REGISTERED: Record<string, ResourceKind> = { "workflows create": "workflow", "audiences create": "audience" };
const kindOf = (c: { args: string[] }): ResourceKind | undefined => REGISTERED[classify(c.args).path.join(" ")];
const nameIn = (c: { args: string[] }): string | undefined => {
  const i = c.args.findIndex((a) => a === "--name" || a.startsWith("--name="));
  const name = i < 0 ? undefined : c.args[i] === "--name" ? c.args[i + 1] : c.args[i]!.slice("--name=".length);
  return name && !HIDDEN.test(name) ? name : undefined;
};

/** The recorded calls a stage could send again that nothing can tell from a new one: an older gw sent them, or one with another secret. */
export function uncompared(f: Factory, play: PlayState): SaidCall[] {
  if (!AGENT_STAGES.includes(play.stage)) return [];
  return saidCalls(f, play).filter((c) => happened(c) && c.stage === play.stage && !settledAs(play, c) && !kindOf(c) && c.sent?.key !== keyName(f.root) && !inFull(c, (flag) => ["--file", "--bulk"].includes(flag)) &&
    !editedSince(f, refString(play), c.mode, c, targetOf(c.args)));
}

/** How gw reads Clay for these questions: every page of a list, or null when it can't be read in full. */
export interface ClayReads {
  json: (args: string[]) => unknown;
  rows: (args: string[]) => Record<string, unknown>[] | null;
  /** The client's registry. */
  owned: FactoryResource[];
  /** Why the last read was refused by Greenware itself, not by Clay: the workspace isn't this client's alone. */
  refused?: () => string | undefined;
}

const unread = (clay: ClayReads, why: string): Extract<Shown, { state: "unread" }> => {
  const refused = clay.refused?.();
  return { state: "unread", why, ...(refused ? { refused } : {}) };
};
/** What a message says of a look that came to nothing. */
export const unreadWords = (s: Extract<Shown, { state: "unread" }>): string => (s.refused ? `Greenware didn't look it up. ${s.refused}` : `Greenware couldn't look it up: ${s.why}`);

/** What Clay shows of a recorded call now. */
export type Shown =
  /** `own`: Clay's answer to the call itself named it. */
  | { state: "seen"; ids: string[]; found?: Found; own?: true }
  /** `older`: of that name, but there before the call, or a person said that it isn't the play's. */
  | { state: "none"; older?: Found[] }
  /** Several, or one that Greenware may not take for it by itself. */
  | { state: "several"; ids: string[]; found?: Found[] }
  /** `refused`: Greenware didn't ask, or didn't take the answer. It says why and what a person does; waiting for Clay changes nothing. */
  | { state: "unread"; why: string; refused?: string }
  /** Nothing in Clay says whether it was this call: an edit, a deletion. `gone`: the workflow it was for is no longer there, so nothing of it is either. */
  | { state: "no-trace"; gone?: true };

/** When a recorded call was sent. A line of its answer has only the time of that. */
export const sentAt = (c: LedgerCall | LedgerStart): string | undefined => ("phase" in c && c.phase === "started" ? c.ts : (c as LedgerCall).began);

const wordsIn = (note: string | undefined): string[] => note?.match(/[A-Za-z][A-Za-z0-9]*_[A-Za-z0-9_-]+/g) ?? [];
/** The ids a note names of the kind these rows have. */
const notedIds = (note: string | undefined, prefixes: string[]): string[] => [...new Set(wordsIn(note).filter((w) => prefixes.includes(w.split("_")[0]!)))];

/** When it ended, or the latest it can still have been running. */
const endedBy = (c: SaidCall): string | undefined => ("phase" in c && c.phase === "started" ? c.deadline : c.ts);

const listOf = (c: SaidCall): string[] => (kindOf(c) === "workflow" ? ["workflows", "list"] : ["audiences", "list", "--entity-type", c.args[c.args.indexOf("--entity-type") + 1] ?? ""]);
const notAll = (list: string[]): string => `\`clay ${list.slice(0, 2).join(" ")}\` didn't answer with a complete list`;

/** A read of something in `wf` that failed: the workflow may be gone, which only a complete list says. Anything else is no answer. */
const unreadOf = (wf: string, clay: ClayReads, why: string): Shown => {
  const rows = clay.rows(["workflows", "list"]);
  return rows && rows.every((r) => typeof r.id === "string") && !rows.some((r) => r.id === wf) ? { state: "no-trace", gone: true } : unread(clay, why);
};

/** Reads Clay for what a recorded call left there. */
export function lookFor(f: Factory, c: SaidCall, clay: ClayReads): Shown {
  const path = classify(c.args).path;
  const command = path.join(" ");
  const kind = kindOf(c);
  const pick = (ids: string[]): Shown => (ids.length === 1 ? { state: "seen", ids } : ids.length ? { state: "several", ids } : { state: "none" });
  if (kind) {
    const list = listOf(c);
    const rows = clay.rows(list);
    if (!rows) return unread(clay, notAll(list));
    const name = nameIn(c);
    // The ledger leaves out a name given inside an input, and keeps a hash of it. Null: neither is there.
    const hashed = c.sent?.key === keyName(f.root) ? c.sent!.left?.[0] : undefined;
    const named = (r: Record<string, unknown>): boolean | null =>
      name !== undefined ? r.name === name : hashed ? keyedHash(f.root, `${c.callId}\n${String(r.name)}`) === hashed : null;
    const own = clay.owned.filter((r) => r.kind === kind && !r.pending && r.play === c.play && !r.fromCall && r.name === name && Date.parse(r.createdAt) >= Date.parse(c.ts));
    // One that this very call made and gw registered, just before it was cut off.
    if (own.length === 1 && rows.some((r) => r.id === own[0]!.id)) return { state: "seen", ids: [own[0]!.id], own: true };
    const others = new Set(clay.owned.filter((r) => r.kind === kind && !r.pending && r.fromCall !== c.callId).map((r) => r.id));
    const refused = notOurs(f, c.play!.split("/")[0]!, { kind, name, play: c.play, call: c.callId }).ids;
    const { use, note } = c.resolution;
    const noted = use ? [use] : notedIds(note, kind === "workflow" ? ["wf"] : ["aud", "audseg"]);
    const found: Found[] = [];
    for (const r of rows) {
      const isNoted = noted.includes(r.id as string);
      // An id goes into the commands gw prints, so anything but a plain one is left out.
      if (typeof r.id !== "string" || !/^[\w-]+$/.test(r.id) || !(isNoted || (!use && named(r) && !others.has(r.id)))) continue;
      const j = canBeMadeBy({ kind, row: r, since: sentAt(c), until: endedBy(c), read: clay.json });
      if ("unread" in j) return unread(clay, j.unread);
      if (others.has(r.id)) j.found.why = "another play's";
      else if (refused.has(r.id)) j.found.why = "said not ours";
      else if (isNoted && (use ? named(r) === false : !named(r)) && (!j.found.why || confirmable(j.found.why))) j.found.why = "another name";
      // The person confirmed this very id, so only what they alone can tell stops counting.
      else if (use && confirmable(j.found.why)) j.found.why = undefined;
      found.push(j.found);
    }
    const could = found.filter((x) => x.why !== "older" && (x.why !== "said not ours" || noted.includes(x.id)));
    if (!could.length) return { state: "none", ...(found.length ? { older: found } : {}) };
    const picked = noted.length ? found.filter((x) => noted.includes(x.id)) : likeliest(could);
    if (picked.length === 1 && !picked[0]!.why) return { state: "seen", ids: [picked[0]!.id], found: picked[0]! };
    return { state: "several", ids: could.map((x) => x.id), found: could };
  }
  const wf = targetOf(c.args)[0];
  const left = c.sent?.key === keyName(f.root) ? c.sent!.left : undefined;
  const inDraft = { "workflows nodes create": "nodes", "workflows nodes insert": "nodes", "workflows triggers create": "triggers", "workflows groups create": "nodeGroups" }[command];
  if (!wf || (command === "workflows groups create" ? !nameIn(c) : !left)) return { state: "no-trace" };
  const is = (what: string, hash: string) => keyedHash(f.root, `${c.callId}\n${what}`) === hash;
  if (command === "workflows test-data add") {
    const trigger = c.args.flatMap((a, i) => (a === "--trigger" ? ["--trigger", c.args[i + 1]!] : a.startsWith("--trigger=") ? [a] : []));
    const rows = clay.rows(["workflows", "test-data", "list", wf, ...trigger]);
    if (!rows) return unreadOf(wf, clay, "`clay workflows test-data list` didn't answer with every row");
    const found = left!.map((hash) => rows.filter((r) => is(rowForm(isObject(r.record) && r.record.id !== undefined ? { recordId: r.record.id } : r), hash)).map((r) => String(r.id)));
    return found.every((ids) => ids.length) ? { state: "seen", ids: [...new Set(found.flat())] } : c.resolution.clayShows ? { state: "no-trace" } : { state: "none" };
  }
  if (!inDraft) return { state: "no-trace" };
  const summary = clay.json(["workflows", "graph", "get", wf]);
  const things = isObject(summary) && isObject(summary.summary) ? summary.summary[inDraft] : undefined;
  if (!Array.isArray(things)) return unreadOf(wf, clay, "`clay workflows graph get` didn't answer with the draft");
  const listed = things.filter((x): x is Record<string, unknown> & { id: string } => isObject(x) && typeof x.id === "string");
  const noted = listed.filter((x) => wordsIn(c.resolution.note).includes(x.id)).map((x) => x.id);
  if (noted.length === 1) return { state: "seen", ids: noted };
  const matches = listed.filter((x) => (inDraft === "nodeGroups" ? x.name === nameIn(c) : [inDraft === "triggers" ? x.triggerType : x.name].some((v) => typeof v === "string" && is(v, left![0]!))));
  const shown = pick(matches.map((x) => x.id));
  // The person looked twice and says that it happened, so nothing more is asked.
  return shown.state !== "seen" && c.resolution.clayShows ? { state: "no-trace" } : shown;
}

/** Whether what a recorded call was found to have made is still there, by its id: a step may have been renamed since. */
export function stillThere(f: Factory, c: SaidCall, ids: string[], clay: ClayReads): Shown {
  const command = classify(c.args).path.join(" ");
  const wf = targetOf(c.args)[0]!;
  let here: unknown[] | null | undefined;
  if (isRegistered(c)) {
    const list = listOf(c);
    here = clay.rows(list)?.map((r) => r.id);
    if (!here) return unread(clay, notAll(list));
  } else if (command === "workflows test-data add") {
    const s = lookFor(f, c, clay);
    if (s.state !== "none" && s.state !== "several") return s;
    here = [];
  } else {
    const summary = clay.json(["workflows", "graph", "get", wf]);
    const parts = isObject(summary) && isObject(summary.summary) ? summary.summary : undefined;
    if (!parts) return unreadOf(wf, clay, "`clay workflows graph get` didn't answer with the draft");
    here = [parts.nodes, parts.triggers, parts.nodeGroups].flatMap((xs) => (Array.isArray(xs) ? xs.map((x) => (isObject(x) ? x.id : undefined)) : []));
  }
  return ids.every((id) => here!.includes(id)) ? { state: "seen", ids } : { state: "none" };
}

/** The registry entry for what a recorded create made: the one it has, or a new one. */
export const madeBy = (c: SaidCall, id: string, owned: FactoryResource[]): FactoryResource => {
  const has = owned.find((r) => r.kind === kindOf(c) && r.id === id && !r.pending);
  if (has) return has;
  const type = c.args.indexOf("--entity-type");
  return { kind: kindOf(c)!, id, name: nameIn(c) ?? id, ...(type >= 0 ? { entityType: c.args[type + 1] } : {}), createdAt: c.ts, stage: c.stage, play: c.play, mode: c.mode as "live" | "twin", fromCall: c.callId };
};
export const isRegistered = (c: { args: string[] }): boolean => kindOf(c) !== undefined;

export type Before =
  /** Sent, and carried out as a person recorded. `changed`: this call asks for something else of the same name. */
  | { state: "done"; call: SaidCall; changed?: true }
  | { state: "unsure"; call: SaidCall };

/** What a person recorded of the call that is about to be sent. Null: nothing, so it may go. */
export function recordedBefore(f: Factory, play: PlayState, now: Sending, split: (args: string[], n: number) => CallPart[]): Before | null {
  const command = now.path.join(" ");
  const target = canonical(wordsOf(now.parts));
  const input = parsed(flagOf(now.parts, "--input") ?? "");
  const name = flagOf(now.parts, "--name") ?? (isObject(input) && typeof input.name === "string" ? input.name : undefined);
  let unsure: Before | null = null;
  for (const c of saidCalls(f, play).filter(happened).reverse()) {
    if (classify(c.args).path.join(" ") !== command) continue;
    if (kindOf(c)) {
      if (nameIn(c) === undefined || name === undefined) {
        // The ledger doesn't show its name, so only the whole call can tell.
        const same = sameCall(f.root, c, now, split);
        if (same) return { state: "done", call: c };
        if (same === null) unsure ??= { state: "unsure", call: c };
        continue;
      }
      if (nameIn(c) !== name) continue;
      return { state: "done", call: c, ...(sameCall(f.root, c, now, split) === false ? { changed: true } : {}) };
    }
    if (canonical(targetOf(c.args)) !== target || settledAs(play, c)?.how === "cleared") continue;
    const same = sameCall(f.root, c, now, split);
    if (same === false || editedSince(f, refString(play), c.mode, c, targetOf(c.args))) continue;
    if (same) return { state: "done", call: c };
    unsure ??= { state: "unsure", call: c };
  }
  return unsure;
}

/** The first id a recorded call acts on. */
export const callTarget = (c: SaidCall): string | undefined => targetOf(c.args)[0];
/** `clay workflows nodes create wf_1`: a recorded call as a message names it. */
export const callName = (c: { args: string[] }): string => `clay ${[...classify(c.args).path, ...targetOf(c.args)].join(" ")}`;
export const recordedBy = (c: SaidCall): string => `${c.resolution.by} recorded on ${c.resolution.ts.slice(0, 10)} that it happened${c.resolution.note ? ` ("${c.resolution.note}")` : ""}`;

/** What Clay's own answer to a create would have named its result, so an agent reads this answer the same way. */
export function answerShape(c: SaidCall, ids: string[], clay: () => ClayReads): Record<string, unknown> {
  if (ids.length !== 1) return ids.length ? { ids } : {};
  const command = classify(c.args).path.join(" ");
  if (command === "workflows nodes create" || command === "workflows nodes insert") return { nodeId: ids[0] };
  if (command !== "workflows triggers create") return { id: ids[0] };
  const graph = clay().json(["workflows", "graph", "get", targetOf(c.args)[0]!]) as { summary?: { triggers?: { id?: string; nodeId?: string }[] } } | undefined;
  return { resourceType: "trigger", resourceId: ids[0], workflowNodeId: graph?.summary?.triggers?.find((x) => x.id === ids[0])?.nodeId };
}
