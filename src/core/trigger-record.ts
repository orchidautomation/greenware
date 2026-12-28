/**
 * A trigger's settings as snapshot.json keeps them (ORCHID-765): what a person at Gate B reads, without the keys, private
 * addresses and contacts typed into them, and beside that a keyed hash of every setting as Clay has it.
 *
 * Drift is decided on those hashes, so a key, a webhook's address or a header that changed after Build is a change like
 * any other, and how gw hides or names a value never is one. A snapshot from before the hashes holds the raw settings,
 * and they are compared as they stand.
 */
import { isDeepStrictEqual } from "node:util";
import { FactoryError } from "./fsutil.ts";
import { canonical, keyedHash, secretHint } from "./integrity.ts";
import { hideFilter } from "./kept-filter.ts";
import { hideClay } from "./private-data.ts";

type Settings = Record<string, unknown>;

export interface TriggerRecord {
  /** What is committed and shown. */
  settings: Settings;
  /** Keyed hashes of the raw settings: each top-level one, and every hidden value by its path. Absent before ORCHID-765. */
  hashes?: Record<string, string>;
}

/** Settings a person may read, with nothing private in them. */
export const shownSettings = (raw: Settings, root: string, older = false): Settings => hideFilter(hideClay(raw), root, false, older);

/** Every path under `raw` whose value `shown` changed, as deep as both still have the same shape. */
function hiddenPaths(raw: unknown, shown: unknown, path: string[] = []): Array<[path: string, value: unknown]> {
  if (raw === shown || isDeepStrictEqual(raw, shown)) return [];
  const [a, b] = [raw, shown].map((x) => (x && typeof x === "object" ? (x as Settings) : null));
  if (!a || !b || Array.isArray(a) !== Array.isArray(b)) return [[path.join("."), raw]];
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length || !keys.every((k) => k in b)) return [[path.join("."), raw]];
  return keys.flatMap((k) => hiddenPaths(a[k], b[k], [...path, step(k)]));
}

/** A key as one step of a path, whatever dots are in it. */
const step = (key: string) => key.replace(/[\\.]/g, "\\$&");
const isKey = (path: string) => /^(?:[^\\.]|\\.)*$/.test(path);

const hashAt = (root: string, id: string, path: string, value: unknown): string => {
  const hash = keyedHash(root, `${id}\n${path}\n${canonical(value ?? null)}`);
  if (!hash) throw new FactoryError(`can't record or compare trigger settings: ${secretHint(root)}`);
  return hash;
};

/** `older`: as gw recorded it while it hid less of what a filter leaves out. */
export function recordTrigger(root: string, id: string, raw: Settings, older = false): Required<TriggerRecord> {
  const settings = shownSettings(raw, root, older);
  const at = (path: string, value: unknown) => [path, hashAt(root, id, path, value)] as const;
  return { settings, hashes: Object.fromEntries([...hiddenPaths(raw, settings).filter(([path]) => !isKey(path)).map(([path, value]) => at(path, value)), ...Object.entries(raw).map(([key, value]) => at(step(key), value))]) };
}

const SHOWN = 80;
/** Two values as one line, each cut to where they differ: a long setting's start reads the same before and after. */
function fromTo(before: unknown, after: unknown): string {
  const [a, b] = [before, after].map((v) => (v === undefined ? "(unset)" : canonical(v))) as [string, string];
  let same = 0;
  while (same < a.length && a[same] === b[same]) same++;
  // From the start of the word that differs, with a little before it to say where that is.
  const from = Math.max(a.length, b.length) <= SHOWN || same < SHOWN / 2 ? 0 : a.slice(0, same).search(/[^",:{[]*[",:{[]*[^",:{[]*$/);
  const cut = (text: string) => `${from ? "..." : ""}${text.length - from > SHOWN ? `${text.slice(from, from + SHOWN - 3)}...` : text.slice(from)}`;
  return `${cut(a)} → ${cut(b)}`;
}

/** Each top-level setting that isn't what was recorded, with what a person may read about the change. */
export function changedSettings(root: string, id: string, was: TriggerRecord, now: Settings): Array<{ key: string; text: string }> {
  const live = recordTrigger(root, id, now);
  const recorded = was.hashes;
  const keys = [...new Set([...Object.keys(was.settings), ...Object.keys(recorded ?? {}).filter(isKey).map((path) => path.replace(/\\([\\.])/g, "$1")), ...Object.keys(now)])];
  const before = shownSettings(was.settings, root);
  return keys
    .filter((key) => (recorded ? recorded[step(key)] !== live.hashes[step(key)] : !isDeepStrictEqual(was.settings[key], now[key])))
    .map((key) => {
      // What one gw hid and another shows is no change: each hidden place is compared as both would have kept it.
      const [old, is] = [{ ...recordTrigger(root, id, was.settings).hashes, ...recorded }, { ...recordTrigger(root, id, now, true).hashes, ...live.hashes }];
      const under = [...new Set([...Object.keys(recorded ?? old), ...Object.keys(live.hashes)])].filter((path) => path.startsWith(`${step(key)}.`) && old[path] !== is[path]).sort();
      const hidden = under.map((path) => `a hidden value in \`${path}\` changed`);
      const seen = !isDeepStrictEqual(before[key], live.settings[key]);
      // The markers can read alike while the values behind them don't.
      if (!seen) return { key, text: hidden.join(", ") || `a hidden value in \`${key}\` changed` };
      return { key, text: [`${key} ${fromTo(before[key], live.settings[key])}`, ...hidden].join(", ") };
    });
}
