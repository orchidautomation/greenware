import { mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { writeSignedRecord } from "./artifacts.ts";
import type { Factory } from "./factory.ts";
import { goLiveEdits } from "./golive.ts";
import { nodeContent } from "./graph-diff.ts";
import { canonical, fingerprintOf, verifyRecord } from "./integrity.ts";
import { builtNodes, SETTINGS_NODE } from "./open-settings.ts";
import { type PlayRef, playDir, refString } from "./play.ts";

/**
 * Whether the workflow holds a value a person gave (ORCHID-770), read from its steps: the value is found there, or it
 * isn't. When it was recorded proves nothing. Build can have finished before it, or have changed nothing after it.
 *
 * What a read found is kept in a signed file beside the play, for the tested draft it read and the exact value, so the
 * views that never ask Clay can say it. A file that is gone or edited only means that Clay is read again.
 */

/** A value to look for. `line`: how the settings step's generated code holds it, for a to-do with a `setting`. */
export interface GivenValue {
  key: string;
  value: string;
  line?: string;
}

/** What a step is called or says about itself runs nothing, and neither does a line of code that is only a comment. */
const TOLD = new Set(["description", "notes", "note", "comment"]);

function strings(v: unknown, out: string[] = []): string[] {
  if (typeof v === "string") out.push(v.replace(/^[ \t]*(?:#(?=[ \t!])|\/\/).*$/gm, ""));
  else if (typeof v === "number") out.push(String(v));
  else if (Array.isArray(v)) v.forEach((x) => strings(x, out));
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (!TOLD.has(k) || typeof x !== "string") strings(x, out);
  return out;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** One plain word or a short number shows nothing: a step can have it for another reason. */
const COMMON = /^(?:\p{L}+|.{1,2}|\d{1,3})$/u;
/** An id, an address, a channel: found inside a longer text too. Any other counts only as a whole value. */
const DISTINCT = /^(?=.*\d)(?=.*\p{L}).{5,}$|^\d{6,}$|[@/#_]|\S\.\S/u;

function holds(texts: readonly string[], value: string): boolean {
  if (COMMON.test(value)) return false;
  // As code writes it: a quote or a backslash in it is escaped there.
  const written = [...new Set([value, JSON.stringify(value).slice(1, -1), value.replace(/['\\]/g, "\\$&")])];
  if (texts.some((t) => written.includes(t.trim()) || written.some((w) => [`"${w}"`, `'${w}'`].some((q) => t.includes(q))))) return true;
  if (!DISTINCT.test(value)) return false;
  return written.some((w) => {
    const whole = new RegExp(`(?<![\\p{L}\\p{N}_@.#/-])${escape(w)}(?![\\p{L}\\p{N}_@/-]|\\.\\p{L})`, "u");
    return texts.some((t) => whole.test(t));
  });
}

/** Whether a graph (`workflows graph get --mode full`) holds each value, with what golive.md's edits and the triggers add. */
function look(graph: unknown, more: readonly unknown[], given: readonly GivenValue[]): Map<string, boolean> {
  const nodes = builtNodes(graph);
  const settings = nodes.filter((n) => n.name === SETTINGS_NODE).map((n) => String(n.raw.code ?? "").replace(/\r\n/g, "\n"));
  const texts = strings([...nodes.map((n) => ({ ...nodeContent(n.raw), name: undefined })), ...more]);
  return new Map(given.map((g) => {
    if (g.line !== undefined) return [g.key, settings.some((code) => code.split("\n").includes(g.line!))];
    // A list is there when each of its parts is.
    const parts = g.value.split(/[,;]/).map((x) => x.trim()).filter(Boolean);
    return [g.key, holds(texts, g.value) || (parts.length > 1 && parts.every((x) => holds(texts, x)))];
  }));
}

const file = (f: Factory, ref: PlayRef) => join(playDir(f, ref), ".greenware", "draft-values.json");
const printOf = (f: Factory, g: GivenValue) => fingerprintOf(f.root, canonical([g.key, g.value]));

/** `seen`: by the fingerprint of the to-do and its value, never the value itself. */
export const DraftValues = z.object({ play: z.string(), snapshotId: z.string(), seen: z.record(z.string(), z.boolean()), mac: z.string().optional() });

function keptFor(f: Factory, ref: PlayRef, snapshotId: string): Record<string, boolean> {
  try {
    const raw = JSON.parse(readFileSync(file(f, ref), "utf8")) as Record<string, unknown>;
    const kept = DraftValues.parse(raw);
    return verifyRecord(f.root, raw) && kept.play === refString(ref) && kept.snapshotId === snapshotId ? kept.seen : {};
  } catch {
    return {}; // never read, or not as gw wrote it: Clay is read again
  }
}

/** Whether the last read of the draft `snapshotId` found this value. Undefined when it wasn't looked for there. */
export function seenInDraft(f: Factory, ref: PlayRef, snapshotId: string, g: GivenValue): boolean | undefined {
  return keptFor(f, ref, snapshotId)[printOf(f, g)];
}

/** Look for the values in a graph just read, and keep what was found. A value found in a draft stays found there: a later read may see less of it. */
export function noteDraftValues(f: Factory, ref: PlayRef, snapshotId: string, graph: unknown, given: readonly GivenValue[], more: readonly unknown[] = []): void {
  if (!given.length) return;
  const edits = goLiveEdits(f, ref);
  const found = look(graph, [...more, ...(typeof edits === "string" ? [] : edits.map((e) => e.to))], given);
  const before = keptFor(f, ref, snapshotId);
  const seen = { ...before, ...Object.fromEntries(given.map((g) => [printOf(f, g), before[printOf(f, g)] === true || found.get(g.key) === true])) };
  mkdirSync(dirname(file(f, ref)), { recursive: true });
  writeSignedRecord(f, file(f, ref), "draft-values.json", { play: refString(ref), snapshotId, seen });
}
