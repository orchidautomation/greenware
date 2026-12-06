/**
 * Greenware's entries in a person's Herdr config.toml (ORCHID-278): a sidebar row under each play, a row
 * under each client workspace, a tab-bar counter, and (asked separately) toast delivery.
 *
 * Edits are text edits, so the rest of the file (comments, formatting, other plugins' rows) stays as it
 * was. Greenware's pieces are recognised by their `$gw_` tokens and the `gw-tab-bar` command, so running
 * it again changes nothing and `remove` takes back exactly what it added.
 *
 * Herdr 0.9.1 accepts `rows_by_agent` only for built-in agents, and a config error makes Herdr use its
 * defaults for the whole file. So the rows go into the shared `rows` (their tokens are empty on other
 * panes, which hides the row), and nothing is written until `herdr config check` passes on a scratch copy.
 */
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { TONE_COLOR } from "./chrome.ts";

const { needs, stopped, done, working } = TONE_COLOR;

/** The row under each play: "acme · la-01  Clarify  3 questions", the state colored by what it says. */
export const AGENT_ROW = `[{ token = "$gw_name", bold = true }, { token = "$gw_stage", dim = true }, { token = "$gw_state", fg = "${working}", rules = [{ contains = "Gate", fg = "${needs}" }, { contains = "question", fg = "${needs}" }, { contains = "needs you", fg = "${needs}" }, { contains = "suppression", fg = "${needs}" }, { equals = "stopped", fg = "${stopped}" }, { equals = "blocked", fg = "${stopped}" }, { equals = "done", fg = "${done}" }, { equals = "retired", dim = true }] }]`;

/** The row under each client workspace: "2 waiting · 5 plays". */
export const SPACE_ROW = `[{ token = "$gw_client", fg = "${working}", rules = [{ contains = "waiting", fg = "${needs}" }] }]`;

/** Herdr 0.9.1's built-in rows, written first when a config has none (so adding ours keeps Herdr's). */
const BUILTIN_AGENT_ROWS = [`["state_icon", "machine", "workspace", "tab"]`, `["agent"]`];
const BUILTIN_SPACE_ROWS = [`["state_icon", "workspace"]`, `["branch", "git_status"]`];

/** The tab-bar script's file name; an entry whose command names it is Greenware's. */
export const TAB_BAR_SCRIPT = "gw-tab-bar";

export const tabBarEntry = (command: string) => `{ type = "command", command = ${JSON.stringify(command)}, interval_seconds = 15, timeout_seconds = 5 }`;

const isOurRow = (el: string) => el.includes(`"$gw_`);
const isOurTab = (el: string) => el.includes(TAB_BAR_SCRIPT);

export class HerdrConfigError extends Error {}

// ---------------------------------------------------------------------------------------------------------
// A minimal TOML scanner: enough to find tables, keys and array elements by position without reformatting.

interface Header {
  kind: "header";
  name: string;
  start: number;
  /** Just past the header line's newline. */
  lineEnd: number;
}
interface KeyValue {
  kind: "kv";
  key: string;
  start: number;
  valueStart: number;
  valueEnd: number;
}
type Stmt = Header | KeyValue;

function skipString(t: string, i: number): number {
  const q = t[i]!;
  if (t.startsWith(q.repeat(3), i)) {
    let j = t.indexOf(q.repeat(3), i + 3);
    if (j < 0) throw new HerdrConfigError("an unclosed multi-line string");
    while (t[j + 3] === q) j++;
    return j + 3;
  }
  if (q === "'") {
    const j = t.indexOf("'", i + 1);
    if (j < 0) throw new HerdrConfigError("an unclosed string");
    return j + 1;
  }
  for (let j = i + 1; j < t.length; j++) {
    if (t[j] === "\\") j++;
    else if (t[j] === '"') return j + 1;
    else if (t[j] === "\n") break;
  }
  throw new HerdrConfigError("an unclosed string");
}

const toEol = (t: string, i: number) => {
  const j = t.indexOf("\n", i);
  return j < 0 ? t.length : j;
};

/** The end of the value starting at i (a string, an array or inline table with anything nested, or a bare value). */
function skipValue(t: string, i: number): number {
  const c = t[i];
  if (c === '"' || c === "'") return skipString(t, i);
  if (c === "[" || c === "{") {
    let depth = 0;
    for (let j = i; j < t.length; j++) {
      const d = t[j];
      if (d === '"' || d === "'") j = skipString(t, j) - 1;
      else if (d === "#") j = toEol(t, j) - 1;
      else if (d === "[" || d === "{") depth++;
      else if (d === "]" || d === "}") {
        depth--;
        if (depth === 0) return j + 1;
      }
    }
    throw new HerdrConfigError("an unclosed array");
  }
  let j = i;
  while (j < t.length && t[j] !== "\n" && t[j] !== "#") j++;
  while (j > i && /\s/.test(t[j - 1]!)) j--;
  return j;
}

function scan(t: string): Stmt[] {
  const out: Stmt[] = [];
  let i = 0;
  while (i < t.length) {
    const c = t[i]!;
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "#") {
      i = toEol(t, i);
      continue;
    }
    if (c === "[") {
      const end = toEol(t, i);
      const line = t.slice(i, end).replace(/#.*$/, "").trim();
      const name = line.replace(/^\[\[?|\]\]?$/g, "").split(".").map((s) => s.trim()).join(".");
      out.push({ kind: "header", name, start: i, lineEnd: Math.min(end + 1, t.length) });
      i = end;
      continue;
    }
    let j = i;
    while (j < t.length && t[j] !== "=" && t[j] !== "\n") j = t[j] === '"' || t[j] === "'" ? skipString(t, j) : j + 1;
    if (t[j] !== "=") throw new HerdrConfigError(`a line gw can't read: ${t.slice(i, toEol(t, i)).slice(0, 60)}`);
    const key = t.slice(i, j).trim().replace(/^"(.*)"$/, "$1");
    let v = j + 1;
    while (t[v] === " " || t[v] === "\t") v++;
    const valueEnd = skipValue(t, v);
    out.push({ kind: "kv", key, start: i, valueStart: v, valueEnd });
    i = valueEnd;
  }
  return out;
}

/** The table's header and the key/values in its body (dotted keys are left alone, and checked by parse). */
function table(stmts: Stmt[], name: string): { header: Header; body: KeyValue[] } | null {
  const at = stmts.findIndex((s) => s.kind === "header" && s.name === name);
  if (at < 0) return null;
  const body: KeyValue[] = [];
  for (let k = at + 1; k < stmts.length && stmts[k]!.kind === "kv"; k++) body.push(stmts[k] as KeyValue);
  return { header: stmts[at] as Header, body };
}

/** The spans of an array value's elements. */
function elements(t: string, start: number, end: number): Array<{ start: number; end: number }> {
  const out: Array<{ start: number; end: number }> = [];
  let i = start + 1;
  while (i < end - 1) {
    const c = t[i]!;
    if (/\s/.test(c) || c === ",") i++;
    else if (c === "#") i = toEol(t, i);
    else {
      const e = skipValue(t, i);
      out.push({ start: i, end: e });
      i = e;
    }
  }
  return out;
}

const splice = (t: string, start: number, end: number, insert = "") => t.slice(0, start) + insert + t.slice(end);

function appendTable(t: string, name: string, body: string): string {
  return `${t.replace(/\n*$/, "")}${t.trim() ? "\n\n" : ""}[${name}]\n${body}\n`;
}

/**
 * Make `[tableName] key` an array that holds `ours` once (null: none), dropping any element `isOurs`
 * matches. A missing array starts from `builtin`, so Herdr's own rows stay.
 */
function editArray(t: string, tableName: string, key: string, isOurs: (el: string) => boolean, ours: string | null, builtin: string[]): string {
  for (;;) {
    const tab = table(scan(t), tableName);
    const kv = tab?.body.find((s) => s.key === key);
    if (!kv) {
      if (ours === null) return t;
      const line = `${key} = [${[...builtin, ours].join(", ")}]`;
      return tab ? splice(t, tab.header.lineEnd, tab.header.lineEnd, `${line}\n`) : appendTable(t, tableName, line);
    }
    if (t[kv.valueStart] !== "[") throw new HerdrConfigError(`${tableName}.${key} isn't an array`);
    const els = elements(t, kv.valueStart, kv.valueEnd);
    const i = els.findIndex((e) => isOurs(t.slice(e.start, e.end)));
    if (i >= 0) {
      // Drop the element with the separator before it (or after it, for the first one), then look again.
      t = i > 0 ? splice(t, els[i - 1]!.end, els[i]!.end) : els.length > 1 ? splice(t, els[0]!.start, els[1]!.start) : splice(t, els[0]!.start, els[0]!.end);
      continue;
    }
    if (ours === null) return t;
    const last = els.at(-1);
    return last ? splice(t, last.end, last.end, `, ${ours}`) : splice(t, kv.valueStart + 1, kv.valueStart + 1, ours);
  }
}

function setKey(t: string, tableName: string, key: string, value: string): string {
  const tab = table(scan(t), tableName);
  const kv = tab?.body.find((s) => s.key === key);
  if (kv) return splice(t, kv.valueStart, kv.valueEnd, value);
  return tab ? splice(t, tab.header.lineEnd, tab.header.lineEnd, `${key} = ${value}\n`) : appendTable(t, tableName, `${key} = ${value}`);
}

// ---------------------------------------------------------------------------------------------------------

export interface ChromeStatus {
  agentRow: boolean;
  spaceRow: boolean;
  tabBar: boolean;
  /** Herdr's toast delivery ("off" when unset, Herdr's default). */
  toasts: string;
}

/** The elements of `[tableName] key` when it is an array written as one (null when it isn't there). */
function arrayItems(text: string, tableName: string, key: string): string[] | null {
  const kv = table(scan(text), tableName)?.body.find((s) => s.key === key);
  if (!kv || text[kv.valueStart] !== "[") return null;
  return elements(text, kv.valueStart, kv.valueEnd).map((e) => text.slice(e.start, e.end));
}

/** What Greenware already has in this config. Herdr's own parser judges the rest (herdrConfigCheck). */
export function chromeStatus(text: string): ChromeStatus {
  const has = (items: string[] | null, needle: string) => (items ?? []).some((el) => el.includes(needle));
  const delivery = table(scan(text), "ui.toast")?.body.find((s) => s.key === "delivery");
  return {
    agentRow: has(arrayItems(text, "ui.sidebar.agents", "rows"), `"$gw_state"`),
    spaceRow: has(arrayItems(text, "ui.sidebar.spaces", "rows"), `"$gw_client"`),
    tabBar: has(arrayItems(text, "ui", "tab_bar_right"), TAB_BAR_SCRIPT),
    toasts: delivery ? text.slice(delivery.valueStart, delivery.valueEnd).replace(/^["']|["']$/g, "") : "off",
  };
}

export interface ChromeEdit {
  text: string;
  /** What changed, in plain words with an example each (empty: nothing to do). */
  changes: string[];
  /** The same, as short names for a one-line summary ("sidebar rows", "toasts"). */
  names: string[];
}

/**
 * Greenware's rows and tab-bar entry in `text` (with `toasts`, also toast delivery "herdr"), or with
 * `remove` the same text without them. Throws HerdrConfigError when the config can't be edited safely.
 */
export function chromeEdit(text: string, o: { tabBarCommand: string; rows?: boolean; toasts?: boolean; remove?: boolean }): ChromeEdit {
  const before = chromeStatus(text);
  let t = text;
  const changes: string[] = [];
  const names: string[] = [];
  if (o.remove) {
    t = editArray(t, "ui.sidebar.agents", "rows", isOurRow, null, []);
    t = editArray(t, "ui.sidebar.spaces", "rows", isOurRow, null, []);
    t = editArray(t, "ui", "tab_bar_right", isOurTab, null, []);
    if (before.agentRow) changes.push("the sidebar row under each play");
    if (before.spaceRow) changes.push("the row under each client workspace");
    if (before.tabBar) changes.push("the tab-bar counter");
    if (before.agentRow || before.spaceRow) names.push("sidebar rows");
    if (before.tabBar) names.push("tab-bar counter");
  } else {
    if (o.rows !== false) {
      t = editArray(t, "ui.sidebar.agents", "rows", isOurRow, AGENT_ROW, BUILTIN_AGENT_ROWS);
      t = editArray(t, "ui.sidebar.spaces", "rows", isOurRow, SPACE_ROW, BUILTIN_SPACE_ROWS);
      t = editArray(t, "ui", "tab_bar_right", isOurTab, tabBarEntry(o.tabBarCommand), []);
      if (!before.agentRow) changes.push("a sidebar row under each play: acme · la-01  Clarify  3 questions (amber needs you, red stopped, green done, blue working)");
      if (!before.spaceRow) changes.push("a row under each client workspace: 2 waiting · 5 plays");
      if (!before.tabBar) changes.push("a tab-bar counter, refreshed every 15 s: gw: 1 stopped · 2 waiting (nothing when nothing needs you)");
      if (!before.agentRow || !before.spaceRow) names.push("sidebar rows");
      if (!before.tabBar) names.push("tab-bar counter");
    }
    if (o.toasts && before.toasts !== "herdr") {
      t = setKey(t, "ui.toast", "delivery", `"herdr"`);
      changes.push(`toasts on ([ui.toast] delivery = "herdr", was "${before.toasts}")`);
      names.push("toasts");
    }
  }
  // The edit must parse and say what was meant; otherwise the person adds it by hand.
  const after = chromeStatus(t);
  const want = o.remove ? { agentRow: false, spaceRow: false, tabBar: false } : o.rows !== false ? { agentRow: true, spaceRow: true, tabBar: true } : null;
  if (want && (after.agentRow !== want.agentRow || after.spaceRow !== want.spaceRow || after.tabBar !== want.tabBar)) {
    throw new HerdrConfigError("your config sets the sidebar rows or tab bar in a form gw can't edit");
  }
  if (o.toasts && !o.remove && after.toasts !== "herdr") throw new HerdrConfigError("your config sets [ui.toast] in a form gw can't edit");
  const rows = arrayItems(t, "ui.sidebar.agents", "rows")?.length ?? 0;
  if (rows > 16) throw new HerdrConfigError(`the sidebar would have ${rows} rows per agent; Herdr allows 16. Remove one first`);
  return t === text ? { text: t, changes: [], names: [] } : { text: t, changes, names };
}

/** The TOML a person can paste by hand when gw can't edit their config. */
export function chromeSnippet(tabBarCommand: string): string {
  return [
    "# Add Greenware's row to the end of each rows array (keep the rows already there):",
    "[ui.sidebar.agents]",
    `rows = [${[...BUILTIN_AGENT_ROWS, AGENT_ROW].join(", ")}]`,
    "",
    "[ui.sidebar.spaces]",
    `rows = [${[...BUILTIN_SPACE_ROWS, SPACE_ROW].join(", ")}]`,
    "",
    "[ui]",
    `tab_bar_right = [${tabBarEntry(tabBarCommand)}]`,
    "",
    "[ui.toast]",
    `delivery = "herdr"`,
  ].join("\n");
}

/** The config file Herdr reads: HERDR_CONFIG_PATH, else <XDG_CONFIG_HOME or ~/.config>/herdr/config.toml. */
export function herdrConfigPath(env: Record<string, string | undefined> = process.env): string {
  if (env.HERDR_CONFIG_PATH) return env.HERDR_CONFIG_PATH;
  return join(env.XDG_CONFIG_HOME ?? join(env.HOME ?? "~", ".config"), "herdr", "config.toml");
}

export type ConfigCheck = (text: string) => { ok: boolean; message: string };

/** `herdr config check` on a scratch copy of `text` (HERDR_CONFIG_PATH points at the copy). */
export function herdrConfigCheck(bin: string): ConfigCheck {
  return (text) => {
    const dir = mkdtempSync(join(tmpdir(), "gw-herdr-config-"));
    try {
      const path = join(dir, "config.toml");
      writeFileSync(path, text);
      const env: Record<string, string | undefined> = { ...process.env, HERDR_CONFIG_PATH: path };
      delete env.HERDR_ENV; // a check from inside a Herdr pane is not a nested Herdr
      const r = spawnSync(bin, ["config", "check"], { encoding: "utf8", env, timeout: 15_000 });
      if (r.error) return { ok: false, message: `${bin}: ${r.error.message}` };
      const out = `${r.stdout ?? ""}${r.stderr ?? ""}`.trim();
      return { ok: r.status === 0 && /config:\s*ok/.test(out), message: out.slice(0, 600) };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };
}

const stamp = (d: Date) => d.toISOString().replace(/[-:]/g, "").replace(/\..*$/, "").replace("T", "-");

/**
 * Write `next` over the config at `path` once Herdr's own check accepts it, after copying the current file
 * to `config.toml.bak-greenware-<time>`. Returns the backup's path (null when there was no file).
 */
export function writeHerdrConfig(path: string, next: string, check: ConfigCheck, now = new Date()): { backup: string | null } {
  const current = existsSync(path) ? readFileSync(path, "utf8") : "";
  const verdict = check(next);
  if (!verdict.ok) {
    const before = current ? check(current) : { ok: true, message: "" };
    throw new HerdrConfigError(
      before.ok ? `Herdr rejects the edited config, so nothing was written: ${verdict.message}` : `Herdr already reports issues in ${path}, so gw won't edit it: ${before.message}`,
    );
  }
  let backup: string | null = null;
  if (existsSync(path)) {
    backup = `${path}.bak-greenware-${stamp(now)}`;
    copyFileSync(path, backup);
  } else mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.gw-tmp`;
  writeFileSync(tmp, next);
  renameSync(tmp, path);
  return { backup };
}

/**
 * The tab-bar counter's script, in Herdr's per-plugin config folder next to `factory-root`: it opens the
 * factory recorded there and prints `gw inbox --line`. It never fails loudly (Herdr shows its output).
 */
export function writeTabBarScript(pluginDir: string, o: { bun: string; main: string }): string {
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  const path = join(pluginDir, TAB_BAR_SCRIPT);
  mkdirSync(pluginDir, { recursive: true });
  writeFileSync(
    path,
    [
      "#!/bin/sh",
      "# Greenware's tab-bar counter (written by gw herdr setup): what needs you, or nothing.",
      'root=$(cat "$(dirname "$0")/factory-root" 2>/dev/null) || exit 0',
      '[ -d "$root" ] && cd "$root" 2>/dev/null || exit 0',
      // Greenware's own empty Bun config and no .env files, like every Bun that runs Greenware (ORCHID-332).
      `GW_HOME="$root" NO_COLOR=1 exec ${q(o.bun)} ${q(`--config=${join(dirname(dirname(o.main)), "runtime.bunfig.toml")}`)} --no-env-file ${q(o.main)} inbox --line 2>/dev/null`,
      "",
    ].join("\n"),
  );
  chmodSync(path, 0o755);
  return path;
}
