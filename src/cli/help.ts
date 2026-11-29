/**
 * Per-command help from the one usage text in main.ts, so there is a single place to document a command.
 * A usage entry is a line `  gw <command> …` plus the deeper-indented lines under it.
 */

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

function distance(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array<number>(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
      // Two swapped letters (`jsno` → `json`) count as one edit.
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i]![j] = Math.min(d[i]![j]!, d[i - 2]![j - 2]! + 1);
    }
  }
  return d[a.length]![b.length]!;
}

/** The command a typo most likely meant (`stauts` → `status`), or null when nothing is close. */
export function suggestCommand(help: string, typed: string): string | null {
  return closest(typed, commandNames(help));
}

/** The candidate closest to a typo (`commnet` → `comment`), or null when nothing is close. */
export function closest(typed: string, candidates: readonly string[]): string | null {
  let best: { name: string; d: number } | null = null;
  for (const name of candidates) {
    const d = distance(typed, name);
    if (d <= Math.max(1, Math.floor(name.length / 3)) && (!best || d < best.d)) best = { name, d };
  }
  return best?.name ?? null;
}
