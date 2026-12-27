import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clientDir, type Factory } from "./factory.ts";
import { writeAtomic } from "./fsutil.ts";
import { edgesContent, nodeContent } from "./graph-diff.ts";
import { type PlayRef, playDir } from "./play.ts";
import { eachString, hideClay, hidePrivate, marker } from "./private-data.ts";
import { namesReps, routesToReps } from "./play-reps.ts";
import { ANYONE, NOBODY, repsOf, withoutRepCode } from "./rep-code.ts";

/** The committed record of what Build made. The engine writes it; the payloads beside it in build/ stay out of git. */
export const BUILT_GRAPH = "build/graph.json";

/** The code node a suppression list becomes (core/suppression.ts) holds the whole list. */
const LIST = /(SUPPRESSED = frozenset\()\[([^\]]*)\]/g;
const ENTRY = /[\p{L}\p{N}._%+'-]{1,64}@[\p{L}\p{N}.-]{1,255}|[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,62}\.){1,6}\p{L}{2,24}/gu;

/** Every domain and email on the client's suppression lists, as the lists keep them: lower case, no www. */
function suppressed(f: Factory, clientId: string): Set<string> {
  const dir = join(clientDir(f, clientId), "suppression");
  if (!existsSync(dir)) return new Set();
  return new Set(readdirSync(dir).filter((n) => n.endsWith(".csv")).flatMap((n) => readFileSync(join(dir, n), "utf8").split(/\r?\n/).slice(1).map((v) => v.trim().toLowerCase()).filter(Boolean)));
}

/**
 * The draft's nodes, settings and wiring, for whoever builds on it later. It leaves out the credentials people typed
 * into it, emails and phone numbers, every company or person on the client's suppression lists, and the code that is made
 * from the client's rep list. `namesReps` in it says whether the rest named one of the reps before any address was taken
 * out, for a play that hands work to them: that can't be told from the file.
 */
export function writeBuiltGraph(f: Factory, ref: PlayRef, at: { workflowId: string; snapshotId: string }, graph: Record<string, unknown>): void {
  const lists = suppressed(f, ref.client);
  const hands = routesToReps(playDir(f, ref));
  const all = repsOf(f, ref.client);
  const reps = all === ANYONE && !hands ? NOBODY : all;
  const clean = (text: string) =>
    hidePrivate(
      text
        .replace(LIST, (_, start: string, entries: string) => `${start}["${marker(`${entries.trim() ? entries.split(",").length : 0} suppression entries`)}"]`)
        .replace(ENTRY, (e) => (lists.has(e.toLowerCase().replace(/^www\./, "")) ? marker("suppression entry") : e)),
    );
  const { summary, nodes } = graph as { summary?: { triggers?: unknown; edges?: unknown }; nodes?: Record<string, unknown>[] };
  const said = { triggers: summary?.triggers ?? [], nodes: (nodes ?? []).map((n) => nodeContent(withoutRepCode([n], reps)[0]!)), edges: edgesContent(summary?.edges ?? []) };
  const named = hands ? namesReps(f, ref, said) : null;
  const built = { ...at, ...(named === null ? {} : { namesReps: named }), ...said };
  writeAtomic(join(playDir(f, ref), BUILT_GRAPH), `${JSON.stringify(eachString(hideClay(built), clean), null, 2)}\n`);
}
