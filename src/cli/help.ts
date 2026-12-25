/**
 * Per-command help from the one usage text in main.ts, so there is a single place to document a command.
 * A usage entry is a line `  gw <command> …` plus the deeper-indented lines under it.
 */
import { closest } from "../core/fsutil.ts";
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

/** What `gw new …`, `gw list …` or `gw delete …` should have been, as typed otherwise; null for any other word. */
export function otherWordCommand(argv: string[]): string | null {
  const [cmd = "", ...typed] = argv;
  if (!Object.hasOwn(OTHER_WORDS, cmd.toLowerCase())) return null;
  const to = OTHER_WORDS[cmd.toLowerCase()]!;
  // gw status only shows things; for the others the words after a # go along, and that command says what becomes of them.
  const rest = to === "status" && typed.includes("#") ? typed.slice(0, typed.indexOf("#")) : typed;
  if (rest[0] === "client" || rest[0] === "clients") {
    if (to === "status") return "gw client list";
    if (to === "idea") return `${gwCommand(["client", "add", ...rest.slice(1)])}${rest.length > 1 ? "" : " <id>"}`;
  }
  if (rest.length) return gwCommand([to, ...rest]);
  return to === "idea" ? 'gw idea <client> "<raw idea>"' : to === "retire" ? "gw retire <client>/<play>" : "gw status";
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
export function usageErrorLines(help: string, message: string, argv: string[], subcommandsOf: (cmd: string) => string[]): string[] {
  const usage = message.indexOf(" Usage:\n");
  if (usage < 0 && message.includes("\n")) return [message];
  let line = usage < 0 ? message : message.slice(0, usage);
  let next = otherWordCommand(argv) ?? undefined;
  const see = line.match(/^(.*?)\s*See `(gw [^`]+)`\.$/);
  if (see) [line, next] = [see[1]!, next ?? see[2]!];
  if (!next) {
    const [cmd, sub] = argv.filter((a) => !a.startsWith("-"));
    if (!cmd || !commandNames(help).includes(cmd)) next = "gw --help";
    else next = sub && subcommandsOf(cmd).includes(sub) ? `gw help ${cmd} ${sub}` : `gw help ${cmd}`;
  }
  return [line, nextLine(next)];
}
