/**
 * Per-command help from the one usage text in main.ts, so there is a single place to document a command.
 * A usage entry is a line `  gw <command> …` plus the deeper-indented lines under it.
 */
import { closest } from "../core/fsutil.ts";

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
