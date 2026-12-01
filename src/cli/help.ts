/**
 * Per-command help from the one usage text in main.ts, so there is a single place to document a command.
 * A usage entry is a line `  gw <command> …` plus the deeper-indented lines under it.
 */
import { closest } from "../core/fsutil.ts";
import { bold, dim, nextLine, termWidth, truncate } from "./format.ts";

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

/** The command a typo most likely meant (`stauts` → `status`), or null when nothing is close. */
export function suggestCommand(help: string, typed: string): string | null {
  return closest(typed, commandNames(help));
}

/** A command's name in the overview: its words up to the first placeholder or flag (`client login`, `--version|-V`). */
function commandName(words: string[]): string {
  const end = words.findIndex((w, i) => i > 0 && /^[[<"{-]/.test(w));
  return words.slice(0, end < 0 ? undefined : end).join(" ");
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
  const flush = () => {
    if (!entryWords) return;
    const name = `gw ${commandName(entryWords)}`;
    const rows = groups.at(-1)!.rows;
    if (!rows.some(([n]) => n === name)) rows.push([name, summary(entryText)]);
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
      if (line.startsWith("--") || !groups.length && !/^[A-Z]/.test(line)) break;
      if (/^(Exit codes|Environment)/.test(line)) break;
      // A group heading; anything after " (" is detail for the full help.
      if (!groups.length || groups.at(-1)!.rows.length) groups.push({ title: line.split(" (")[0]!, rows: [] });
    } else if (entryWords) entryText += `\n${line}`;
  }
  flush();
  const nameWidth = Math.min(24, Math.max(...groups.flatMap((g) => g.rows.map(([n]) => n.length))));
  const out = [bold(lines[0]!), ""];
  for (const g of groups) {
    out.push(bold(g.title));
    for (const [name, what] of g.rows) {
      const shown = name.padEnd(nameWidth);
      out.push(`  ${shown}  ${dim(truncate(what, width - shown.length - 4))}`.trimEnd());
    }
    out.push("");
  }
  out.push(nextLine("gw help <command>", "its flags and details; gw help all for everything"));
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
  let next: string | undefined;
  const see = line.match(/^(.*?)\s*See `(gw [^`]+)`\.$/);
  if (see) [line, next] = [see[1]!, see[2]!];
  if (!next) {
    const [cmd, sub] = argv.filter((a) => !a.startsWith("-"));
    if (!cmd || !commandNames(help).includes(cmd)) next = "gw --help";
    else next = sub && subcommandsOf(cmd).includes(sub) ? `gw help ${cmd} ${sub}` : `gw help ${cmd}`;
  }
  return [line, nextLine(next)];
}
