/**
 * The matching half of `find` and `search`, run as its own process (see match-files.ts). An agent writes the patterns,
 * and a bad one can run for years. Only killing a process stops it: terminating a Bun Worker leaves its thread
 * running the expression. Reads one MatchRequest as JSON on stdin and prints one MatchReply.
 */
import { MAX_OUTPUT, clip, readTextFile } from "./text.ts";
import { Refusal } from "./access.ts";

export interface MatchRequest {
  /** Files the policy allowed: the real path, the path below the starting folder (what the glob sees), and the name to print. */
  files: Array<{ path: string; below: string; name: string }>;
  glob?: string;
  /** Without one, the names themselves are the result. */
  text?: { pattern: string; ignoreCase: boolean };
  maxResults: number;
}

export type MatchReply = { ok: true; lines: string[]; cut: boolean; unread: number } | { ok: false; error: string };

const MAX_LINE = 500;

export function match(request: MatchRequest): MatchReply {
  const glob = request.glob === undefined ? undefined : new Bun.Glob(request.glob);
  let expression: RegExp | undefined;
  try {
    if (request.text) expression = new RegExp(request.text.pattern, request.text.ignoreCase ? "i" : "");
  } catch (e) {
    return { ok: false, error: `The pattern is not a valid regular expression: ${(e as Error).message}` };
  }
  const lines: string[] = [];
  let size = 0;
  let unread = 0;
  /** False once there is no room for the line. */
  const add = (line: string): boolean => {
    if (lines.length >= request.maxResults || size + line.length > MAX_OUTPUT) return false;
    size += line.length + 1;
    lines.push(line);
    return true;
  };
  for (const file of request.files) {
    if (glob && !glob.match(file.below)) continue;
    if (!expression) {
      if (!add(file.name)) return { ok: true, lines, cut: true, unread };
      continue;
    }
    let text: string;
    try {
      text = readTextFile(file.path, file.name);
    } catch (e) {
      // Binary, too large, or gone since it was listed: counted, so the reply can say so.
      if (e instanceof Refusal || typeof (e as NodeJS.ErrnoException).code === "string") {
        unread++;
        continue;
      }
      throw e;
    }
    for (const [i, line] of text.split("\n").entries()) {
      if (!expression.test(line)) continue;
      const shown = line.length > MAX_LINE ? `${clip(line, MAX_LINE)}… [line cut]` : line;
      if (!add(`${file.name}:${i + 1}: ${shown}`)) return { ok: true, lines, cut: true, unread };
    }
  }
  return { ok: true, lines, cut: false, unread };
}

if (import.meta.main) {
  process.stdout.write(JSON.stringify(match((await Bun.stdin.json()) as MatchRequest)));
}
