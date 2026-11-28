/**
 * The readable end of a failed process's stderr, for a play's status line: stack frames, source excerpts and
 * runtime banners dropped, whole lines only, at most `max` characters.
 */
export function stderrTail(stderr: string, max = 400): string {
  const noise = [/^\s+at\s/, /^\s*\d+\s*\|/, /^\s*\^+\s*$/, /^Bun v\d/, /^node:internal/, /^\s*$/];
  const lines = stderr.split("\n").filter((l) => !noise.some((re) => re.test(l)));
  const out: string[] = [];
  let len = 0;
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!.trim();
    if (len + l.length > max && out.length) break;
    out.unshift(l.length > max ? `…${l.slice(-(max - 1))}` : l);
    len += l.length + 3;
  }
  return out.join(" · ");
}
