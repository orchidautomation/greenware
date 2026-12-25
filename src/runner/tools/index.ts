import { z } from "zod";
import { zodIssues } from "../../core/fsutil.ts";
import { KILL_GRACE_MS } from "../../core/lease.ts";
import { type Located, Refusal, type StageAccess, StagePaths } from "./access.ts";
import { MATCH_TIMEOUT_MS, matchFiles } from "./match-files.ts";
import { runProcess } from "./process.ts";
import { clip, MAX_OUTPUT, readTextFile, writeTextFile } from "./text.ts";

export type { StageAccess } from "./access.ts";

export interface StageToolResult {
  ok: boolean;
  text: string;
}

export interface StageTool<I> {
  name: "read" | "write" | "edit" | "find" | "search" | "clay";
  description: string;
  input: z.ZodType<I>;
  /** Never rejects: a refusal, a bad input or a failure comes back as `ok: false` with the reason. */
  run(input: I, signal: AbortSignal): Promise<StageToolResult>;
}

export interface StageToolOptions {
  access: StageAccess;
  /**
   * The command that starts gw: Bun, BUN_RUN_FLAGS (src/core/factory.ts), then the CLI entry file. The flags matter:
   * gw starts in the play folder, and without them Bun would load a bunfig.toml or .env written there.
   */
  gw: readonly string[];
  /** The complete environment of the clay process. Nothing is added from gw's own, so its API keys stay out. */
  env: Readonly<Record<string, string>>;
  /** How long one find or search may take (ms). */
  matchTimeoutMs?: number;
}

const MAX_FOUND = 1_000;
const MAX_MATCHES = 500;

function defineTool<I>(name: StageTool<I>["name"], description: string, input: z.ZodType<I>, act: (input: I, signal: AbortSignal) => StageToolResult | string | Promise<StageToolResult | string>): StageTool<I> {
  return {
    name,
    description,
    input,
    async run(raw, signal) {
      try {
        if (signal.aborted) return { ok: false, text: "Cancelled." };
        const parsed = input.safeParse(raw);
        if (!parsed.success) return { ok: false, text: `Wrong input for ${name}: ${zodIssues(parsed.error)}` };
        const result = await act(parsed.data, signal);
        return typeof result === "string" ? { ok: true, text: result } : result;
      } catch (e) {
        if (e instanceof Refusal) return { ok: false, text: e.message };
        const { code, message } = e as NodeJS.ErrnoException;
        return { ok: false, text: `${name} failed: ${code ?? message}` };
      }
    },
  };
}

function existingFile(paths: StagePaths, asked: string): Located {
  const file = paths.locate(asked, "read");
  if (file.kind === "missing") throw new Refusal(`${JSON.stringify(asked)} does not exist.`);
  if (file.kind === "folder") throw new Refusal(`${JSON.stringify(asked)} is a folder. Use find to list its files.`);
  return file;
}

/** The asked-for lines, as they are in the file, and a note when that isn't the rest of it. */
function linesOf(text: string, name: string, offset: number, limit: number | undefined): string {
  if (offset === 1 && limit === undefined && text.length <= MAX_OUTPUT) return text;
  const lines = text.split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  if (offset > lines.length) throw new Refusal(`${name} has ${lines.length} line(s); there is no line ${offset}.`);
  const wanted = lines.slice(offset - 1, limit === undefined ? undefined : offset - 1 + limit);
  const shown: string[] = [];
  let size = 0;
  for (const line of wanted) {
    if (size + line.length > MAX_OUTPUT) break;
    size += line.length + 1;
    shown.push(line);
  }
  const longLine = shown.length === 0;
  if (longLine) shown.push(clip(wanted[0]!, MAX_OUTPUT));
  const last = offset + shown.length - 1;
  const notes = [
    ...(longLine ? [`Line ${offset} is cut: it is longer than ${MAX_OUTPUT} characters.`] : []),
    ...(last < lines.length ? [`Showing lines ${offset}-${last} of ${lines.length}. Read on with offset ${last + 1}.`] : []),
  ];
  return [shown.join("\n"), ...(notes.length ? [`\n[${notes.join(" ")}]`] : [])].join("\n");
}

/**
 * Greenware's own stage tools, for harnesses that don't bring their own file tools and permission rules. Each one
 * checks the path before it acts, and there is no shell. What a Clay command may do is `gw clay`'s decision, not
 * repeated here. Each tool takes its own input and checks it with its own schema, hence `any`.
 */
export function createStageTools(o: StageToolOptions): StageTool<any>[] {
  const paths = new StagePaths(o.access);
  const gw = [...o.gw];
  const env = { ...o.env };
  const matchTimeoutMs = o.matchTimeoutMs ?? MATCH_TIMEOUT_MS;
  const path = z.string().min(1).describe("Relative to the play folder, or absolute. No \"..\".");
  const below = path.optional().describe("Folder to look in; the play folder by default.");

  return [
    defineTool(
      "read",
      `Read a text file. Returns at most ${MAX_OUTPUT} characters and says when it cut the text; use offset and limit to read a long file in parts.`,
      z.object({ path, offset: z.number().int().min(1).optional().describe("First line to return, from 1."), limit: z.number().int().min(1).optional().describe("How many lines to return.") }),
      (i) => {
        const file = existingFile(paths, i.path);
        return linesOf(readTextFile(file.path, file.name), file.name, i.offset ?? 1, i.limit);
      },
    ),
    defineTool("write", "Create a file in the play folder, or replace all of its text. Missing folders are created.", z.object({ path, content: z.string() }), (i) => {
      const file = paths.locate(i.path, "write");
      if (file.kind === "folder") throw new Refusal(`${JSON.stringify(i.path)} is a folder.`);
      writeTextFile(file.path, file.name, i.content);
      return `${file.kind === "missing" ? "Created" : "Replaced"} ${file.name} (${Buffer.byteLength(i.content)} bytes).`;
    }),
    defineTool(
      "edit",
      "Replace one piece of text in a file in the play folder. oldText must match exactly, spaces and line breaks included, and appear once.",
      z.object({ path, oldText: z.string().min(1), newText: z.string() }),
      (i) => {
        const target = paths.locate(i.path, "write");
        // Editing tells the agent what a file contains, so it needs both permissions.
        const file = existingFile(paths, i.path);
        const text = readTextFile(file.path, file.name);
        const at = text.indexOf(i.oldText);
        if (at < 0) throw new Refusal(`oldText is not in ${file.name}. Read the file and copy the text exactly.`);
        if (text.indexOf(i.oldText, at + 1) >= 0) throw new Refusal(`oldText appears more than once in ${file.name}. Include more of the text around it.`);
        writeTextFile(target.path, target.name, text.slice(0, at) + i.newText + text.slice(at + i.oldText.length));
        return `Edited ${file.name}.`;
      },
    ),
    defineTool(
      "find",
      `List files whose path matches a glob, such as "**/*.json". Returns at most ${MAX_FOUND} paths.`,
      z.object({ pattern: z.string().min(1).max(1_000).describe("Glob, matched against the path below the folder. Use **/ to include subfolders."), path: below }),
      (i, signal) => matchFiles(paths, i.path ?? ".", { glob: i.pattern, maxResults: MAX_FOUND }, signal, matchTimeoutMs),
    ),
    defineTool(
      "search",
      `Search the text of files, line by line, with a JavaScript regular expression. Returns "file:line: text", at most ${MAX_MATCHES} matches.`,
      z.object({
        pattern: z.string().min(1).max(1_000).describe("Regular expression."),
        path: path.optional().describe("File or folder to search; the play folder by default."),
        glob: z.string().min(1).max(1_000).optional().describe("Only files whose path below the folder matches, such as \"**/*.md\"."),
        ignoreCase: z.boolean().optional(),
      }),
      (i, signal) => matchFiles(paths, i.path ?? ".", { glob: i.glob, text: { pattern: i.pattern, ignoreCase: i.ignoreCase ?? false }, maxResults: MAX_MATCHES }, signal, matchTimeoutMs),
    ),
    defineTool(
      "clay",
      'Run one Clay command through gw clay, which decides what this stage may do. args is the list of arguments after "gw clay", such as ["workflows", "list"]. There is no shell: no pipes, quoting or redirects.',
      z.object({ args: z.array(z.string()) }),
      async (i, signal) => {
        const run = await runProcess({ command: [...gw, "clay", ...i.args], cwd: paths.rootPath, env, signal, graceMs: KILL_GRACE_MS, maxOutput: MAX_OUTPUT });
        const text = [
          run.cancelled ? "Cancelled: gw clay was stopped before it finished." : run.code === null ? "gw clay was stopped by a signal." : `Exit code ${run.code}`,
          ...(run.stdout ? [run.stdout.trimEnd()] : []),
          ...(run.stderr ? [`stderr:\n${run.stderr.trimEnd()}`] : []),
          ...(run.cut ? [`[Output cut at ${MAX_OUTPUT} characters. Ask Clay for less, for example with a limit.]`] : []),
        ].join("\n");
        return { ok: !run.cancelled && run.code === 0, text };
      },
    ),
  ];
}
