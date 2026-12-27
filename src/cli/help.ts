/**
 * Per-command help from the one usage text in main.ts, so there is a single place to document a command.
 * A usage entry is a line `  gw <command> …` plus the deeper-indented lines under it.
 */
import { closest } from "../core/fsutil.ts";
import { ClientConfig } from "../core/schemas.ts";
import { bold, dim, nextLine, termWidth, truncate, wrap } from "./format.ts";
import { gwCommand } from "./shell.ts";

export { closest };

function entries(help: string): { words: string[]; text: string }[] {
  const out: { words: string[]; text: string }[] = [];
  for (const line of help.split("\n")) {
    const m = line.match(/^ {2}gw (\S.*)$/);
    if (m) {
      out.push({ words: m[1]!.split(/\s+/), text: line });
      continue;
    }
    const last = out.at(-1);
    if (last && /^ {6,}\S/.test(line)) last.text += `\n${line}`;
    else if (last && line.trim() === "") out.push({ words: [], text: "" }); // a blank line ends the entry
  }
  return out.filter((e) => e.words.length);
}

/** `gw help client login` → the usage entries for that command; the longest prefix of `words` that names one. */
export function commandHelp(help: string, words: string[]): string | null {
  for (let n = words.length; n > 0; n--) {
    const want = words.slice(0, n);
    const hits = entries(help).filter((e) => want.every((w, i) => e.words[i] === w || e.words[i]?.split("|").includes(w)));
    if (hits.length) return hits.map((e) => e.text).join("\n");
  }
  return null;
}

/** Every top-level command named in the usage text. */
export function commandNames(help: string): string[] {
  return [...new Set(entries(help).flatMap((e) => (e.words[0]!.startsWith("<") || e.words[0]!.startsWith("[") ? [] : e.words[0]!.split("|"))))];
}

/** Words people try that gw calls something else. None is a gw command, and none is close enough to one to be a typo. */
const OTHER_WORDS: Readonly<Record<string, string>> = {
  new: "idea", create: "idea", play: "idea",
  list: "status", ls: "status", plays: "status",
  delete: "retire", remove: "retire", rm: "retire", archive: "retire",
};

/** The command a typo (`stauts` → `status`) or another word for it (`new` → `idea`) most likely meant, or null when nothing is close. */
export function suggestCommand(help: string, typed: string): string | null {
  const other = Object.hasOwn(OTHER_WORDS, typed.toLowerCase()) ? OTHER_WORDS[typed.toLowerCase()]! : null;
  return other ?? closest(typed, commandNames(help));
}

/** What a person calls the thing: "gw new play acme …", "gw delete client acme". No gw command takes the word. */
const PLAY_WORD = /^(plays?|ideas?|workflows?)$/i;
const CLIENT_WORD = /^(clients?|customers?)$/i;

/** How a sentence goes on after "new workflow": never a client. */
const NOT_A_CLIENT = /^(for|to|that|which|where|who|when|with|in|on|at|of|from|a|an|the|our|my|we|i|and)$/i;

const NO_CLIENT_REMOVAL = "No gw command removes a client.";

/** `gw delete client acme`, `gw client rm acme`, or `gw delete acme` when acme is a client: no command does that, so say so. Null for anything else. */
export function removesClient(argv: readonly string[], isClient: (word: string) => boolean = () => false): string | null {
  const [cmd = "", first, second] = argv.map((a) => a.toLowerCase());
  const removes = (word: string | undefined) => word !== undefined && word !== "archive" && Object.hasOwn(OTHER_WORDS, word) && OTHER_WORDS[word] === "retire";
  const id = cmd === "client" && removes(first) ? second : !removes(cmd) || !first ? null : CLIENT_WORD.test(first) ? second : isClient(first) ? first : null;
  if (id === null) return null;
  return `${NO_CLIENT_REMOVAL} Taking one out of the factory is for a person to do, by hand: the docs page has the steps.`;
}

/** What `gw new …`, `gw list …` or `gw delete …` should have been, as typed otherwise; null for any other word. Never a command that gw would refuse as it stands: what isn't known is a `<…>` to fill in. `clients`: the factory's, where there is one. */
export function otherWordCommand(argv: readonly string[], clients: readonly string[] = []): string | null {
  const [cmd = "", ...typed] = argv;
  if (!Object.hasOwn(OTHER_WORDS, cmd.toLowerCase())) return null;
  let to = OTHER_WORDS[cmd.toLowerCase()]!;
  // gw status only shows things; for the others the words after a # go along, and that command says what becomes of them.
  let rest = to === "status" && typed.includes("#") ? typed.slice(0, typed.indexOf("#")) : typed;
  // `gw play list`: play was the thing, and the word after it says what to do.
  const verb = rest[0]?.toLowerCase();
  if (PLAY_WORD.test(cmd) && verb && Object.hasOwn(OTHER_WORDS, verb) && !PLAY_WORD.test(verb)) [to, rest] = [OTHER_WORDS[verb]!, rest.slice(1)];
  if (rest[0] && CLIENT_WORD.test(rest[0])) {
    const [, name, ...others] = rest;
    if (to === "idea") return `gw client add ${name && !others.length && ClientConfig.shape.id.safeParse(name.toLowerCase()).success ? name.toLowerCase() : "<id>"}`;
    return "gw client list";
  }
  const all = rest;
  if (rest[0] && PLAY_WORD.test(rest[0])) rest = rest.slice(1);
  if (to === "idea") {
    // The client goes first. One that is named further on ("new workflow for acme that …") is put there, and every word stays.
    const isClient = (word: string) => (clients.length ? clients.includes(word.toLowerCase()) : !NOT_A_CLIENT.test(word) && ClientConfig.shape.id.safeParse(word.toLowerCase()).success);
    if (rest[0] && isClient(rest[0])) return gwCommand([to, ...rest]);
    const words = all.flatMap((a) => a.split(/\s+/)).map((w) => w.toLowerCase().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, ""));
    const named = clients.filter((c) => words.includes(c));
    return named.length === 1 ? gwCommand([to, named[0]!, ...all]) : 'gw idea <client> "<raw idea>"';
  }
  // A flag of another tool (rm -rf, ls -la) means nothing here.
  const hash = rest.indexOf("#") < 0 ? rest.length : rest.indexOf("#");
  const [ref, ...more] = rest.slice(0, hash).filter((a) => !a.startsWith("-"));
  const one = ref?.includes("/") && !more.length ? ref : undefined;
  if (to === "retire") return one ? gwCommand([to, one, ...rest.filter((a) => a === "--confirm"), ...rest.slice(hash)]) : "gw retire <client>/<play>";
  if (one) return gwCommand(["show", one]);
  return gwCommand([to, ...(ref && !more.length ? [ref] : [])]);
}

/** A command's name in the overview: its words up to the first placeholder or flag (`client login`, `--version|-V`). */
function commandName(words: string[]): string {
  const end = words.findIndex((w, i) => i > 0 && /^[[<"{-]/.test(w));
  return words.slice(0, end < 0 ? undefined : end).join(" ");
}

/**
 * A command as the overview shows it: its name and the arguments a person must type (`client precedent <id>`,
 * `answer <client>/<play> <Qn> "<answer>"`, `status [<client>]`), up to the first flag. Flags stay in gw help <command>.
 */
function commandUsage(words: string[]): string {
  const end = words.findIndex((w, i) => i > 0 && /^(\[-|--|\||\{)/.test(w));
  const kept = words.slice(0, end < 0 ? undefined : end);
  // An optional part cut at a flag (`[<name> --csv …]`) would leave a "[" open: drop it.
  const open = (ws: string[]) => ws.join(" ").split("[").length - ws.join(" ").split("]").length;
  while (kept.length > 1 && open(kept) > 0) kept.pop();
  return kept.join(" ");
}

/** The overview's one-line summary: an entry's first description line, which is written to stand alone. */
function summary(text: string): string {
  return (text.split("\n").find((l) => /^ {6}\S/.test(l))?.trim() ?? "").replace(/[.:;,]$/, "");
}

/**
 * `gw --help`: every command, grouped as the usage text groups them, one line each with its summary, fitted to
 * the terminal. The detail stays in `gw help <command>` (and `gw help all`), so this stays one screen of names.
 */
export function helpOverview(help: string, width = termWidth()): string {
  const lines = help.split("\n");
  const groups: { title: string; rows: [string, string][] }[] = [];
  let entryWords: string[] | null = null;
  let entryText = "";
  const seen = new Set<string>();
  const flush = () => {
    if (!entryWords) return;
    const name = `gw ${commandName(entryWords)}`;
    const rows = groups.at(-1)!.rows;
    // One row per command (the first usage line wins), shown with its arguments.
    if (!seen.has(name)) {
      seen.add(name);
      rows.push([`gw ${commandUsage(entryWords)}`, summary(entryText)]);
    } else {
      // Usage lines that share one description have it under the last of them.
      const row = rows.find(([, what], i) => !what && i === rows.length - 1);
      if (row) row[1] = summary(entryText);
    }
    entryWords = null;
  };
  for (const line of lines.slice(1)) {
    const m = line.match(/^ {2}gw (\S.*)$/);
    if (m) {
      flush();
      entryWords = m[1]!.split(/\s+/);
      entryText = "";
    } else if (/^\S/.test(line)) {
      flush();
      if (/^(--|Exit codes|Environment)/.test(line)) break; // the reference's closing notes
      // A group heading; anything after " (" is detail for the full help.
      if (!groups.length || groups.at(-1)!.rows.length) groups.push({ title: line.split(" (")[0]!, rows: [] });
    } else if (entryWords) entryText += `\n${line}`;
  }
  flush();
  // Names with their arguments in one column, descriptions beside them, wrapped (never cut) to the terminal.
  // A name wider than the column, or a terminal too narrow for both, puts the description on the next line.
  const nameWidth = Math.min(34, Math.max(...groups.flatMap((g) => g.rows.map(([n]) => n.length))));
  const room = width - nameWidth - 4;
  const out = [bold(lines[0]!), ""];
  for (const g of groups) {
    out.push(bold(g.title));
    for (const [name, what] of g.rows) {
      if (room < 28 || name.length > nameWidth) {
        out.push(`  ${name}`);
        for (const l of wrap(what, width - 6)) out.push(`      ${dim(l)}`);
        continue;
      }
      const [first, ...rest] = wrap(what, room);
      out.push(`  ${name.padEnd(nameWidth)}  ${dim(first ?? "")}`.trimEnd());
      for (const l of rest) out.push(`  ${" ".repeat(nameWidth)}  ${dim(l)}`);
    }
    out.push("");
  }
  out.push(nextLine("gw help <command>", "its flags and details, or gw help all for everything"));
  return out.join("\n");
}

/**
 * A usage error for a person (OUTPUT-STYLE.md rule 9): the message's first line, then `next:` with where the
 * command's correct usage is. A trailing "See `gw …`." becomes the next line, and a pasted usage block is left
 * to `gw help`. A message that already ends in its own command lines is printed as it is. The message itself
 * (what `--json` reports) is unchanged.
 */
export function usageErrorLines(help: string, message: string, argv: string[], subcommandsOf: (cmd: string) => string[], clients: () => readonly string[] = () => []): string[] {
  const usage = message.indexOf(" Usage:\n");
  if (usage < 0 && message.includes("\n")) return [message];
  let line = usage < 0 ? message : message.slice(0, usage);
  let next = line.startsWith(NO_CLIENT_REMOVAL) ? "gw client list" : (otherWordCommand(argv, clients()) ?? undefined);
  const see = line.match(/^(.*?)\s*See `(gw [^`]+)`\.$/);
  if (see) [line, next] = [see[1]!, next ?? see[2]!];
  if (!next) {
    const [cmd, sub] = argv.filter((a) => !a.startsWith("-"));
    if (!cmd || !commandNames(help).includes(cmd)) next = "gw --help";
    else next = sub && subcommandsOf(cmd).includes(sub) ? `gw help ${cmd} ${sub}` : `gw help ${cmd}`;
  }
  return [line, nextLine(next)];
}
