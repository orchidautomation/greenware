/**
 * Declarative argument parsing for `gw`. Every command (and `client`/`herdr` subcommand) declares the flags
 * and positionals it takes in SPECS; anything else is a usage error (exit 2), never silently ignored.
 *
 * Rules: `--k=v` and `--k v` both work; a declared value flag always takes the next argument (even one that
 * starts with `--`); `--` ends options; a single-value flag given twice is an error; a value is never empty or
 * only spaces; integer flags must be positive integers; extra positionals are an error unless the command's last positional is free text,
 * which collects the rest. A token that starts with `--` but whose name has a space (`"--no competitors"`)
 * is text, not a flag. Inside free text, a single-dash token that isn't one of the command's short flags
 * (`-n`, `-3`, `-`) is text too.
 *
 * gw prints `next: gw …   # why`, and an interactive zsh passes the comment on as arguments. Words after a lone `#` are
 * dropped only when they are exactly a comment gw prints with that command and its flags (src/core/comments.ts), or when
 * the command only shows things. In free text a `#` is a word like any other; everywhere else the command is refused with
 * the words in it, so nothing a person typed is lost. A flag's value and anything after `--` are never looked at.
 *
 * Long dashes and curly quotes that a chat app or a document put in place of `--` and `"` are named, with the command
 * as it should be, wherever they would otherwise be saved as text or refused without saying why.
 *
 * To add a flag: add its name to the command's `boolean`, `value`, `int` or `repeatable` list. To add a
 * command: add a SPECS entry. Reading a flag the spec doesn't declare throws (a programming error), so the
 * spec cannot drift from what main.ts reads.
 */
import { FactoryError } from "../core/factory.ts";
import { printable } from "../core/printable.ts";
import { isOwnComment, onlyShows } from "../core/comments.ts";
import { holdsSecret, shownBack } from "../core/secrets.ts";
import { curlyBlank, ownBlank, rejectNumberedBlank, rejectPlaceholder } from "../core/reasons.ts";
import { GO_ON, type TypedFlag } from "../core/typed-flags.ts";
import { closest } from "./help.ts";
import { gwCommand } from "./shell.ts";

import { UsageError } from "../core/fsutil.ts";

export { UsageError };

export interface CommandSpec {
  /** Flags without a value (`--json`). */
  boolean?: readonly string[];
  /** Flags with one string value (`--comment "…"`). */
  value?: readonly string[];
  /** Flags with one positive-integer value (`--limit 10`). */
  int?: readonly string[];
  /** Value flags that may be given more than once (`--golden a --golden b`). */
  repeatable?: readonly string[];
  /** Single-dash short forms: `{ n: "n" }` makes `-n 5`, `-n5` and `-n=5` set `n`. */
  short?: Readonly<Record<string, string>>;
  /**
   * Positional names, for messages (`<client>/<play>`). Missing ones are checked by the command (its own
   * message names what to pass). With `rest`, the last name is free text that collects every remaining
   * positional; `Parsed.text()` joins them.
   */
  positionals: readonly string[];
  rest?: boolean;
}

const ADVANCE = GO_ON;

/** Keyed by command, or `command sub` for `client` and `herdr`. `--help`/`-h` are handled before parsing. */
export const SPECS: Readonly<Record<string, CommandSpec>> = {
  doctor: { boolean: ["fix"], positionals: [] },
  start: { boolean: ["check"], positionals: [] },
  demo: { positionals: [] },
  update: { boolean: ["check", "json"], positionals: ["vX.Y.Z"] },
  upgrade: { boolean: ["check", "json"], positionals: ["vX.Y.Z"] },
  version: { boolean: ["check", "json", "hook"], positionals: [] },
  init: { value: ["runner", "clay"], boolean: ["remember"], positionals: ["folder"] },

  "client add": { value: ["name", "domain", "workspace-id", "clay-config-home"], positionals: ["<id>"] },
  "client research": { value: ["domain", "model"], boolean: ["skip-functions", "accept-proposal", "discard-proposal", "branch"], positionals: ["<id>"] },
  "client login": { value: ["workspace"], boolean: ["yes"], positionals: ["<id>"] },
  "client pin": { positionals: ["<id>"] },
  "client functions": { value: ["model"], boolean: ["force", "accept-proposal", "discard-proposal", "branch"], positionals: ["<id>"] },
  "client callers": { boolean: ["json"], positionals: ["<id>", "<function-id>"] },
  "client status": { boolean: ["json"], positionals: ["<id>"] },
  "client refresh": { boolean: ["branch"], positionals: ["<id>"] },
  "client sheet": { boolean: ["all", "json"], positionals: ["<id>"] },
  "client approve": { value: ["expect"], repeatable: ["correct"], boolean: ["not-a-secret", "branch", "json"], positionals: ["<id>"] },
  "client audience list": { boolean: ["json"], positionals: ["<id>"] },
  "client audience map": { value: ["expect", "values"], repeatable: ["set"], boolean: ["accept", "refresh", "details", "json"], positionals: ["<id>"] },
  "client audience forget": { positionals: ["<id>", "<key>"] },
  "client standard": { value: ["rule", "impl"], repeatable: ["golden", "requires-input", "requires-input-regex", "precedes", "write-switch", "uses"], boolean: ["not-a-secret", "clear-constraints", "branch"], positionals: ["<id>", "<key>"] },
  "client standards": { boolean: ["not-a-secret", "accept", "branch"], positionals: ["<id>"] },
  "client icp": { value: ["expect"], boolean: ["refresh", "accept", "details", "json"], repeatable: ["set"], positionals: ["<id>"] },
  "client decide": { value: ["note", "entity"], boolean: ["not-a-secret", "branch", "writable"], positionals: ["<id>", "<key>", "<value>"], rest: true },
  "client decisions": { positionals: ["<id>"] },
  "client read-only": { value: ["note", "play"], boolean: ["not-a-secret", "revoke", "json"], positionals: ["<id>", "<function-agent-or-address>"] },
  "client reps": { value: ["expect", "owner-from"], repeatable: ["rep"], boolean: ["refresh", "accept", "json"], positionals: ["<id>"] },
  "client resolve-call": { value: ["note", "use"], boolean: ["not-a-secret", "json"], positionals: ["<id>", "<call-id>", "<happened|did-not-happen>"] },
  "client precedent": { repeatable: ["forget"], boolean: ["json", "branch"], positionals: ["<id>"] },
  "client gold": { value: ["audience", "csv"], int: ["limit"], boolean: ["keep-contact"], positionals: ["<id>", "<name>"] },
  "client suppression": { value: ["csv", "column"], boolean: ["yes"], positionals: ["<id>", "<name>"] },
  "client list": { boolean: ["json"], positionals: [] },

  idea: { value: ["id", "from", "workbook"], repeatable: ["table"], boolean: ["not-a-secret", ...ADVANCE], positionals: ["<client>", "<raw idea>"], rest: true },
  run: { boolean: ["json", "detach"], positionals: ["<client>/<play>"] },
  status: { boolean: ["json", "watch", "full"], positionals: ["<client>"] },
  recheck: { boolean: ["json"], positionals: [] },
  show: { boolean: ["details", "json", "requests"], positionals: ["<client>/<play>"] },
  questions: { value: ["asking"], boolean: ["json"], positionals: ["<client>/<play>"] },
  answer: { value: ["expect"], boolean: ["not-a-secret", "defaults", "standing", ...ADVANCE], positionals: ["<client>/<play>", "<Qn>", "<answer>"], rest: true },
  approve: { value: ["gate", "comment", "waive-field-budget", "waive-field-map", "waive-gold", "accept-unverified", "accept-failed", "confirm", "expect"], int: ["max-fanout"], repeatable: ["allow-table", "ack-live", "ack-todo", "update-audience", "without-list"], boolean: ["not-a-secret", ...ADVANCE, "reuse-waive-gold", "ack-no-standards", "as-is"], positionals: ["<client>/<play>"] },
  reject: { value: ["gate", "comment", "to", "rows", "expect"], repeatable: ["without-list"], boolean: ["not-a-secret", "approve", "as-is", ...ADVANCE], positionals: ["<client>/<play>"] },
  reopen: { value: ["gate", "comment", "expect", "looked"], boolean: ["not-a-secret", "approve", "as-is", ...ADVANCE], positionals: ["<client>/<play>"] },
  accept: { value: ["comment", "fix"], boolean: ["not-a-secret", ...ADVANCE], positionals: ["<client>/<play>"] },
  "test-more": { int: ["credits"], boolean: [...ADVANCE], positionals: ["<client>/<play>"] },
  retry: { value: ["from", "looked"], boolean: ["json", "detach", "clear-rows", "fresh-budget"], positionals: ["<client>/<play>"] },
  "todo done": { value: ["value"], boolean: ["no-value", "not-a-secret", "json"], positionals: ["<client>/<play>", "<key>"] },
  "todo recreate": { boolean: ["json", "detach"], positionals: ["<client>/<play>", "<key>"] },
  stop: { value: ["comment"], boolean: ["not-a-secret", "force", "json"], positionals: ["<client>/<play>"] },
  action: { boolean: ["confirm"], repeatable: ["acknowledge-unowned"], positionals: ["<client>/<play>"] },
  pause: { value: ["workflow"], repeatable: ["also"], boolean: ["json"], positionals: ["<client>/<play>"] },
  // Without a play: every play whose run died. With one: what `gw pause` stopped.
  resume: { boolean: ["yes", "json", "detach"], positionals: ["<client>/<play>"] },
  retire: { value: ["shown"], boolean: ["confirm"], positionals: ["<client>/<play>"] },
  logs: { int: ["n"], short: { n: "n" }, boolean: ["json", "errors"], positionals: ["<client>/<play>"] },
  export: { value: ["status", "table"], boolean: ["test-runs"], positionals: ["<client>/<play>"] },
  brief: { value: ["for"], boolean: ["refresh", "flow", "json"], positionals: ["<client>/<play>"] },
  "test-data": { value: ["rows", "signal-event", "trigger", "approve"], boolean: ["confirm"], positionals: ["<client>/<play>", "<add|delete|run>"] },
  board: { value: ["client"], boolean: ["plain"], positionals: [] },
  watch: { boolean: ["drive"], positionals: ["<client>/<play>"] },
  models: { boolean: ["json"], positionals: [] },
  "bench run": { int: ["trials"], boolean: ["json", "yes", "keep"], positionals: ["<suite>"] },
  "bench list": { boolean: ["json"], positionals: [] },
  inbox: { value: ["client", "reason", "for"], boolean: ["not-a-secret", "json", "line", "all", "notify", "hook"], positionals: ["<ack|snooze>", "<key>"] },
  check: { boolean: ["all", "json", "quiet"], positionals: ["<client>"] },
  validate: { boolean: ["json"], positionals: ["<client>/<play>"] },
  blueprints: { boolean: ["json"], positionals: [] },
  "blueprint show": { boolean: ["json"], positionals: ["<id>"] },
  "blueprint promote": { value: ["as"], boolean: ["accept", "json"], positionals: ["<client>/<play>"] },
  // Block until the play stops moving.
  wait: { int: ["timeout"], boolean: ["json"], positionals: ["<client>/<play>"] },

  "skills link": { positionals: [] },
  "skills unlink": { positionals: [] },
  "skills status": { boolean: ["json"], positionals: [] },

  "herdr setup": { boolean: ["chrome", "toasts", "undo-chrome"], positionals: [] },
  "herdr view": { positionals: [] },
  "herdr open": { positionals: ["<client>/<play>"] },
  "herdr focus": { positionals: ["<client>/<play>"] },
  "herdr open-pane": { positionals: ["<idea|inbox|gates|board|client>"] },
  "herdr inbox": { positionals: ["<client>|<client>/<play>"] },
  "herdr gates": { positionals: ["<client>|<client>/<play>"] },
  "herdr idea": { positionals: ["<client>|<client>/<play>"] },
  "herdr client": { positionals: [] },
  "herdr doctor": { positionals: [] },
};

/**
 * How a command treats an email address in what is typed for it (ORCHID-793). `asks`: it reads its own words for one, and
 * asks in them. `private`: they go to a file git never takes, the client's rep list or the rows of a test. A command that
 * isn't here is asked about by main.ts before it starts, so a new one can't save an address unasked.
 */
export const OWN_ADDRESSES: Readonly<Record<string, "asks" | "private">> = {
  idea: "asks", answer: "asks", approve: "asks", reject: "asks", reopen: "asks", accept: "asks", stop: "asks", "todo done": "asks", inbox: "asks",
  "client approve": "asks", "client standard": "asks", "client standards": "asks", "client decide": "asks",
  "client reps": "private", "test-data": "private",
};

/** Commands whose first argument picks a subcommand spec (`client add`, `herdr open`). */
export const SUBCOMMANDS: readonly string[] = ["client", "herdr", "blueprint", "todo", "bench", "skills"];

/** The command a line names and how many of its words that takes (`client login`, 2), or null. `argv` starts at the command. */
export function commandOf(argv: readonly string[]): { command: string; spec: CommandSpec; words: number } | null {
  for (let words = 3; words > 0; words--) {
    const command = argv.slice(0, words).join(" ");
    if (argv.length >= words && Object.hasOwn(SPECS, command)) return { command, spec: SPECS[command]!, words };
  }
  return null;
}

/** The subcommands SPECS declares for `cmd` (`client` → add, research, …). */
export function subcommands(cmd: string): string[] {
  return Object.keys(SPECS)
    .filter((k) => k.startsWith(`${cmd} `))
    .map((k) => k.slice(cmd.length + 1));
}

export interface Parsed {
  /** The command the spec was found under (`approve`, `client add`). */
  command: string;
  /** Positionals in order. With `rest`, the free-text tail is still split as typed; use text(). */
  positional: string[];
  bool(name: string): boolean;
  str(name: string): string | undefined;
  int(name: string): number | undefined;
  list(name: string): string[];
  /** Every flag as typed, in order, with its value: what a command gw prints in place of this one keeps. */
  typed: readonly TypedFlag[];
  /** The free-text positional and everything after it, joined with spaces ("" when absent). */
  text(): string;
  /** Refuses a `<…>` or `…` that gw printed for a person to fill in. main.ts calls it for every command, so no command can miss one. */
  refuseBlanks(): void;
}

const FLAG_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

function kindOf(spec: CommandSpec, name: string): "boolean" | "value" | "int" | "repeatable" | null {
  if (spec.boolean?.includes(name)) return "boolean";
  if (spec.value?.includes(name)) return "value";
  if (spec.int?.includes(name)) return "int";
  if (spec.repeatable?.includes(name)) return "repeatable";
  return null;
}

function allFlags(spec: CommandSpec): string[] {
  return [...(spec.boolean ?? []), ...(spec.value ?? []), ...(spec.int ?? []), ...(spec.repeatable ?? [])];
}

function positiveInt(flag: string, v: string, command: string, shown = shownBack(v)): number {
  if (!/^[0-9]+$/.test(v) || Number(v) < 1 || !Number.isSafeInteger(Number(v))) {
    throw new UsageError(`${flag} must be a positive whole number, got "${shown}" (gw ${command})`);
  }
  return Number(v);
}

const LONG_DASH = /^[\u2010-\u2015\u2212]+-?([A-Za-z][A-Za-z0-9_-]*)(=.*)?$/s;
const OPENS_CURLY = /^[“”„‟«]/;
const CLOSES_CURLY = /[“”‟»]$/;
/** Flags whose value is the person's own sentence: curly quotes there are theirs to use. */
export const PROSE: ReadonlySet<string> = new Set(["comment", "correct", "reason", "note", "rule", "impl", "name", "golden", "value", "fix", "waive-gold", "waive-field-map", "waive-field-budget", "accept-unverified", "accept-failed", "requires-input", "requires-input-regex", "precedes", "write-switch"]);

/** A command as typed, with the dashes and quotes a shell reads: `—gate “A”` becomes `--gate A`. Only ever printed. */
function straightened(command: string, spec: CommandSpec, argv: readonly string[]): string {
  const out: string[] = [];
  let open: string[] | null = null; // the words since a curly quote the shell split at spaces
  for (const a of argv) {
    if (open) open.push(a);
    else if (OPENS_CURLY.test(a)) open = [a];
    else {
      const flag = LONG_DASH.exec(a);
      out.push(flag && kindOf(spec, flag[1]!) ? `--${flag[1]}${flag[2] ?? ""}`.replace(/=[“”„‟«](.*)[“”‟»]$/s, "=$1") : a.replace(/^(--[a-z-]+=)[“”„‟«](.*)[“”‟»]$/s, "$1$2"));
    }
    if (open && CLOSES_CURLY.test(open.at(-1)!) && !(open.length === 1 && open[0]!.length === 1)) {
      out.push(open.join(" ").slice(1, -1));
      open = null;
    }
  }
  if (open) out.push(open.join(" ").slice(1));
  return `next: ${gwCommand([...command.split(" "), ...out])}`;
}

/** The flags that keep a person's own words, for the ones left after a `#`. */
const KEEPS_WORDS = ["comment", "note", "reason"] as const;

/** The arguments without a pasted comment of gw's own. Throws when a lone `#` is followed by words that would be lost. */
export function withoutOwnComment(command: string, spec: CommandSpec, argv: readonly string[]): readonly string[] {
  const words = [...command.split(" "), ...argv];
  const text: string[] = []; // the free text so far
  let n = 0;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") break;
    if (a === "#") {
      const after = argv.slice(i + 1).join(" ");
      // A lone - means "read it from the input" or "take the default", so more words would change what it is.
      const isText = spec.rest && n >= spec.positionals.length - 1 && !(text.length === 1 && text[0] === "-");
      if (!isText && (!after || onlyShows(words) || isOwnComment([...command.split(" "), ...argv.slice(0, i)], after))) return argv.slice(0, i);
      if (!isText) throw lostWords(command, spec, argv, i);
    }
    const flag = /^--([A-Za-z0-9][\w-]*)(=)?/.exec(a);
    const name = flag ? flag[1]! : /^-[A-Za-z]$/.test(a) ? spec.short?.[a[1]!] : undefined;
    const kind = name && kindOf(spec, name);
    if (kind) {
      if (kind !== "boolean" && !flag?.[2]) i++;
      continue;
    }
    if (++n >= spec.positionals.length && spec.rest) text.push(a);
  }
  return argv;
}

function lostWords(command: string, spec: CommandSpec, argv: readonly string[], at: number): UsageError {
  const before = argv.slice(0, at);
  const after = argv.slice(at + 1).join(" ");
  const flag = KEEPS_WORDS.find((x) => spec.value?.includes(x));
  // Read without the #, which can stand between "password:" and the password.
  const secret = holdsSecret([...before, after]);
  const hash = secret ? "" : "# ";
  const lost = `Everything after the # would be lost, so nothing was done${secret ? "" : `: "${printable(after)}"`}.`;
  // No command without the words: an agent may run what it is given, and drop the limit in them.
  if (!flag) return new UsageError(`${lost} ${spec.rest ? "With a - there is no place for it; put it in the text itself." : `gw ${command} has no place for it.`}`);
  const kept = [...before];
  // Behind words they already gave, the # stays: it is how they wrote it. So does one that is a number's: "# 1 account".
  const i = before.findIndex((a) => a === `--${flag}` || a.startsWith(`--${flag}=`));
  if (i < 0) kept.push(`--${flag}`, /^\d/.test(after) ? `${hash}${after}` : after);
  else kept[before[i] === `--${flag}` ? i + 1 : i] += ` ${hash}${after}`;
  return new UsageError(`${lost} --${flag} keeps it.\nnext: ${gwCommand([...command.split(" "), ...kept])}`);
}

/**
 * Parse `argv` (everything after the command word, and after the subcommand for `client`/`herdr`) against
 * `spec`. `command` is used in messages (`gw approve`).
 */
export function parseArgs(command: string, spec: CommandSpec, typed: readonly string[]): Parsed {
  const argv = withoutOwnComment(command, spec, typed);
  const positional: string[] = [];
  const values = new Map<string, string[]>();
  const bools = new Set<string>();
  const flags: TypedFlag[] = [];
  const maxPos = spec.rest ? Infinity : spec.positionals.length;
  const inRest = () => spec.rest === true && positional.length >= spec.positionals.length - 1;

  /** An argument to name in an error. Not when a secret was typed: which words belong to it is a guess. */
  const show = (typed: string) => (holdsSecret(argv) ? '"…"' : printable(typed));

  const curly = (shown: string) =>
    new UsageError(`${show(shown)} has curly quotes, which the shell reads as letters; type straight ones (").\n${straightened(command, spec, argv)}`);

  const set = (name: string, display: string, value: string | undefined) => {
    const kind = kindOf(spec, name)!;
    if (value !== undefined && !PROSE.has(name) && (OPENS_CURLY.test(value) || CLOSES_CURLY.test(value))) throw curly(`${display} ${value}`);
    if (kind === "boolean") {
      if (value !== undefined) throw new UsageError(`${display} takes no value (gw ${command})`);
      if (!bools.has(name)) flags.push([name]);
      bools.add(name);
      return;
    }
    if (value === undefined) throw new UsageError(`${display} needs a value (gw ${command})`);
    if (kind === "int") positiveInt(display, value, command, show(shownBack(value)));
    // An empty value is no value: `--workspace-id ""` used to pin the client to workspace "", `--model ""` reached the agent.
    else if (!value.trim()) throw new UsageError(`${display} needs a value, got an empty one (gw ${command})`);
    const had = values.get(name) ?? [];
    if (had.length && kind !== "repeatable") throw new UsageError(`${display} given twice (gw ${command}); pass it once`);
    values.set(name, [...had, value]);
    flags.push([name, value]);
  };

  const unknown = (display: string, typed: string) => {
    const names = allFlags(spec);
    const near = closest(typed, names);
    const hint = near ? ` (did you mean --${near}?)` : names.length ? ` (it takes ${names.map((n) => `--${n}`).join(", ")})` : " (it takes no flags)";
    return new UsageError(`unknown flag ${show(display)} for gw ${command}${hint}`);
  };

  const addPositional = (a: string) => {
    // “acme/la-01”: an id in curly quotes. Free text keeps the quotes it came with.
    if (!inRest() && OPENS_CURLY.test(a) && CLOSES_CURLY.test(a) && a.length > 2) throw curly(a);
    positional.push(a);
  };

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--") {
      for (const rest of argv.slice(i + 1)) addPositional(rest);
      break;
    }
    if (a.startsWith("--")) {
      const body = a.slice(2);
      const eq = body.indexOf("=");
      const name = eq >= 0 ? body.slice(0, eq) : body;
      if (!FLAG_NAME.test(name)) {
        addPositional(a); // "--no competitors": text, not a flag
        continue;
      }
      if (!kindOf(spec, name)) throw unknown(`--${name}`, name);
      if (eq >= 0) set(name, `--${name}`, body.slice(eq + 1));
      else if (kindOf(spec, name) === "boolean") set(name, `--${name}`, undefined);
      else {
        if (i + 1 >= argv.length) throw new UsageError(`--${name} needs a value (gw ${command})`);
        set(name, `--${name}`, argv[++i]!);
      }
      continue;
    }
    if (a.startsWith("-") && a.length > 1) {
      const letter = a[1]!;
      const long = spec.short?.[letter];
      if (long) {
        const tail = a.slice(2).replace(/^=/, "");
        if (kindOf(spec, long) === "boolean") {
          if (tail) throw new UsageError(`-${letter} takes no value (gw ${command})`);
          set(long, `-${letter}`, undefined);
        } else if (tail) set(long, `-${letter}`, tail);
        else {
          if (i + 1 >= argv.length) throw new UsageError(`-${letter} needs a value (gw ${command})`);
          set(long, `-${letter}`, argv[++i]!);
        }
        continue;
      }
      // Inside free text a dash word is part of the text ("top -n 5 only"); elsewhere it is a mistyped flag.
      if (inRest()) {
        addPositional(a);
        continue;
      }
      throw unknown(a, a.replace(/^-+/, ""));
    }
    const dashed = LONG_DASH.exec(a);
    if (dashed && kindOf(spec, dashed[1]!)) {
      throw new UsageError(`${printable(a.split("=")[0]!)} starts with a long dash, which gw reads as text; a flag starts with two hyphens (--${dashed[1]}).\n${straightened(command, spec, argv)}`);
    }
    addPositional(a);
  }
  // --comment “looks good”: the shell split the sentence at its spaces, so its end is left over here.
  if (positional.length > maxPos && argv.some((a) => OPENS_CURLY.test(a.replace(/^--[a-z-]+=/, "")))) throw curly(positional.slice(maxPos).join(" "));
  if (positional.length > maxPos) throw extraPositionals(command, spec, holdsSecret(argv) ? [null] : positional.slice(maxPos));

  const check = (name: string, kinds: string[]) => {
    const k = kindOf(spec, name);
    if (!k || !kinds.includes(k)) throw new Error(`gw ${command} reads --${name}, which its flag spec doesn't declare as ${kinds.join("/")} (src/cli/args.ts)`);
  };
  return {
    command,
    positional,
    typed: flags,
    refuseBlanks: () => {
      for (const [name, given] of values) {
        const by = !PROSE.has(name) ? "the real one" : /^(comment|reason|note|waive|accept)/.test(name) ? undefined : "your own words";
        // Whole, or as one part of it: --comment "Q1: <your answer>". In a person's words any other part is a merge tag: "Email 2: <First name>".
        for (const v of given) for (const x of [v, ...v.split(/[:;=]/).filter((part) => /^\s*</.test(part) && (!PROSE.has(name) || ownBlank(part))), curlyBlank([v])]) rejectPlaceholder(x, `--${name}`, by);
        if (PROSE.has(name)) for (const v of given) rejectNumberedBlank(v, `--${name}`, by);
      }
      const free = spec.rest ? spec.positionals.length - 1 : Infinity;
      for (const [i, a] of positional.slice(0, free).entries()) rejectPlaceholder(a, spec.positionals[i]!, "the real one");
      // In free text a blank can be one word of several: `lookalikes "<the same words>"`.
      const text = positional.slice(free);
      // `change <client>/<play>: <what to change>` is printed whole, and only its end is the person's.
      const change = /^change \S+:\s*(<[^<>]*>)$/.exec(text.join(" "))?.[1];
      for (const t of [text.join(" "), ...text.filter((a) => a.includes("<")), curlyBlank(text), change]) rejectPlaceholder(t, "The text", "your own words");
    },
    bool: (name) => (check(name, ["boolean"]), bools.has(name)),
    str: (name) => (check(name, ["value"]), values.get(name)?.[0]),
    int: (name) => {
      check(name, ["int"]);
      const v = values.get(name)?.[0];
      return v === undefined ? undefined : Number(v);
    },
    list: (name) => (check(name, ["repeatable"]), values.get(name) ?? []),
    text: () => {
      if (!spec.rest) throw new Error(`gw ${command} has no free-text positional (src/cli/args.ts)`);
      return positional.slice(spec.positionals.length - 1).join(" ").trim();
    },
  };
}

function extraPositionals(command: string, spec: CommandSpec, extras: (string | null)[]): UsageError {
  const takes = spec.positionals.length ? `it takes ${spec.positionals.join(" ")}` : "it takes no arguments";
  const comment = spec.value?.includes("comment") ? `; put free text in --comment "…"` : "";
  return new UsageError(`unexpected argument ${extras.map((e) => (e === null ? '"…"' : JSON.stringify(printable(e)))).join(" ")} for gw ${command} (${takes}${comment})`);
}

/**
 * Find the spec for `cmd` and parse its arguments. For `client`/`herdr` the first argument is the
 * subcommand; an unknown one throws a UsageError built by `unknownSub`.
 */
export function parseCommand(cmd: string, argv: readonly string[], unknownSub: (sub: string | undefined) => UsageError): Parsed {
  if (SUBCOMMANDS.includes(cmd)) {
    const [sub, sub2, ...rest2] = argv;
    if (sub !== undefined && sub2 !== undefined) {
      const nested = SPECS[`${cmd} ${sub} ${sub2}`];
      if (nested) return parseArgs(`${cmd} ${sub} ${sub2}`, nested, rest2);
    }
    const prefix = sub === undefined ? "" : `${cmd} ${sub} `;
    const nestedSubs = sub === undefined ? [] : Object.keys(SPECS).filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length));
    if (nestedSubs.length > 0) {
      const msg = sub2
        ? `unknown subcommand "${shownBack(sub2)}" for gw ${cmd} ${sub} (try: ${nestedSubs.join(", ")})`
        : `missing subcommand for gw ${cmd} ${sub} (try: ${nestedSubs.join(", ")})`;
      throw new UsageError(msg);
    }
    const spec = sub === undefined ? undefined : SPECS[`${cmd} ${sub}`];
    if (!spec) throw unknownSub(sub);
    return parseArgs(`${cmd} ${sub}`, spec, argv.slice(1));
  }
  const spec = SPECS[cmd];
  if (!spec) throw new Error(`gw ${cmd} has no flag spec (src/cli/args.ts)`);
  return parseArgs(cmd, spec, argv);
}
