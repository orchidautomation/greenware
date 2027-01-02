import { readdir } from "node:fs/promises";
import { basename, dirname, join, relative } from "node:path";
import { BUN_RUN_FLAGS } from "../../core/factory.ts";
import { type Located, Refusal, type StagePaths } from "./access.ts";
import type { MatchReply, MatchRequest } from "./match.ts";
import { runProcess } from "./process.ts";

export const MATCH_TIMEOUT_MS = 10_000;
const MAX_FILES = 20_000;

/** Every file below `start` the stage may read. Links are never followed or listed; a denied folder is not opened. */
async function listFiles(paths: StagePaths, start: Located, signal: AbortSignal): Promise<{ files: MatchRequest["files"]; all: boolean }> {
  const files: MatchRequest["files"] = [];
  const entry = (path: string, below: string) => ({ path, below, name: paths.name(path) });
  if (start.kind === "file") return { files: [entry(start.path, basename(start.path))], all: true };
  const folders = [start.path];
  for (let folder = folders.pop(); folder !== undefined; folder = folders.pop()) {
    signal.throwIfAborted();
    const found = (await readdir(folder, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1));
    const below: string[] = [];
    for (const item of found) {
      const path = join(folder, item.name);
      if (item.isSymbolicLink() || (!item.isFile() && !item.isDirectory()) || !paths.mayRead(path)) continue;
      if (item.isDirectory()) below.push(path);
      else if (files.length < MAX_FILES) files.push(entry(path, relative(start.path, path)));
      else return { files, all: false };
    }
    folders.push(...below.reverse());
  }
  return { files, all: true };
}

/** Runs `find` or `search` below `asked` and words the result. The whole call, listing included, has `timeoutMs`. */
export async function matchFiles(
  paths: StagePaths,
  asked: string,
  query: Pick<MatchRequest, "glob" | "text" | "maxResults">,
  signal: AbortSignal,
  timeoutMs: number,
): Promise<string> {
  const start = paths.locate(asked, "read");
  if (start.kind === "missing") throw new Refusal(`${JSON.stringify(asked)} does not exist.`);
  const timeout = AbortSignal.timeout(timeoutMs);
  const either = AbortSignal.any([signal, timeout]);
  const stopped = () => (signal.aborted ? new Refusal("Cancelled.") : new Refusal(`Stopped after ${timeoutMs / 1000} seconds. Use a simpler pattern, or a narrower path.`));
  let listed: Awaited<ReturnType<typeof listFiles>>;
  try {
    listed = await listFiles(paths, start, either);
  } catch (e) {
    throw either.aborted ? stopped() : e;
  }
  const request: MatchRequest = { ...query, files: listed.files };
  const script = join(import.meta.dir, "match.ts");
  // It needs nothing from the environment, and it starts outside the play folder, whose files could configure Bun.
  const run = await runProcess({ command: [process.execPath, ...BUN_RUN_FLAGS, script], cwd: dirname(script), env: {}, signal: either, graceMs: 0, maxOutput: Number.POSITIVE_INFINITY, input: JSON.stringify(request) });
  if (run.cancelled) throw stopped();
  if (run.code !== 0) throw new Error(`the matching process failed (exit ${run.code}): ${run.stderr.trim().split("\n").pop() ?? ""}`);
  const reply = JSON.parse(run.stdout) as MatchReply;
  if (!reply.ok) throw new Refusal(reply.error);
  const notes = [
    ...(reply.cut ? [`[Cut at ${reply.lines.length} results. Narrow the pattern or the path to see the rest.]`] : []),
    ...(listed.all ? [] : [`[Only the first ${MAX_FILES} files were looked at. Narrow the path.]`]),
    ...(reply.unread ? [`[${reply.unread} file(s) not searched: binary, too large or unreadable.]`] : []),
  ];
  return [...(reply.lines.length ? reply.lines : ["Nothing matches."]), ...notes].join("\n");
}
