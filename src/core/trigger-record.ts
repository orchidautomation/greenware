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
import { canonical, keyedHash, MISSING_SECRET_HINT } from "./integrity.ts";
import { hideFilter, hidePeopleIn } from "./kept-filter.ts";
import { hideClay } from "./private-data.ts";

type Settings = Record<string, unknown>;

export interface TriggerRecord {
  /** What is committed and shown. */
  settings: Settings;
  /** Keyed hashes of the raw settings: each top-level one, and every hidden value by its path. Absent before ORCHID-765. */
  hashes?: Record<string, string>;
}

/** Settings a person may read, with nothing private in them. */
export const shownSettings = (raw: Settings, root: string): Settings => hidePeopleIn(hideFilter(hideClay(raw), root));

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
  if (!hash) throw new FactoryError(`can't record or compare trigger settings: ${MISSING_SECRET_HINT}`);
  return hash;
};

export function recordTrigger(root: string, id: string, raw: Settings): Required<TriggerRecord> {
  const settings = shownSettings(raw, root);
  const at = (path: string, value: unknown) => [path, hashAt(root, id, path, value)] as const;
  return { settings, hashes: Object.fromEntries([...hiddenPaths(raw, settings).filter(([path]) => !isKey(path)).map(([path, value]) => at(path, value)), ...Object.entries(raw).map(([key, value]) => at(step(key), value))]) };
}

function short(value: unknown): string {
  const text = value === undefined ? "(unset)" : canonical(value);
  return text.length > 80 ? `${text.slice(0, 77)}...` : text;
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
      const old = recorded ?? recordTrigger(root, id, was.settings).hashes;
      const under = [...new Set([...Object.keys(old), ...Object.keys(live.hashes)])].filter((path) => path.startsWith(`${step(key)}.`) && old[path] !== live.hashes[path]).sort();
      const hidden = under.map((path) => `a hidden value in \`${path}\` changed`);
      const seen = !isDeepStrictEqual(before[key], live.settings[key]);
      // The markers can read alike while the values behind them don't.
      if (!seen) return { key, text: hidden.join(", ") || `a hidden value in \`${key}\` changed` };
      return { key, text: [`${key} ${short(before[key])} → ${short(live.settings[key])}`, ...hidden].join(", ") };
    });
}
