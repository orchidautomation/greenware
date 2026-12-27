import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Factory } from "./factory.ts";
import { nowIso } from "./fsutil.ts";
import { gateBCoverage, gateBStandards, needsReason } from "./gates.ts";
import { recordedLiveSiblings } from "./live-workflows.ts";
import { type OwedTodo, owedTodos } from "./owed.ts";
import { playDir, refString } from "./play.ts";
import { readyFlag } from "./ready-reason.ts";
import { BuildRecord, type PlayState } from "./schemas.ts";
import { type PersonTodo, suppliedLate } from "./setup.ts";
import { snapshotOf } from "./snapshot.ts";
import { RESULT_NODE } from "./validate.ts";

/**
 * The commands Gate B prints, each of which does what is said beside it (ORCHID-793). Every view takes them from here:
 * the next step, `gw show`, `--json`, and what a refusal leads back to.
 */

const and = (names: readonly string[]): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

/** The reasons an approval needs, each naming exactly the checks it accepts. */
export function reasonFlags(coverage: ReturnType<typeof gateBCoverage> | null): string {
  if (!coverage) return "";
  const open = needsReason(coverage);
  return `${readyFlag("--accept-unverified", open["--accept-unverified"])}${readyFlag("--accept-failed", open["--accept-failed"])}`;
}

/** One way on from Gate B: its whole command, and what running it leads to. */
export interface Way {
  command: string;
  leads: string;
}

export interface GateBWays {
  /** Approves the gate, where nothing is left to choose. */
  approve: string;
  /** Values the workflow needs. Nothing publishes without them. */
  values: OwedTodo[];
  /** Supplied after the draft was built, so it has to be built again to hold them. */
  late: PersonTodo[];
  /** What is the person's to choose before this publishes: to do the open to-dos first or go without them, to keep another workflow live or unpublish it. gw recommends neither. */
  ways: Way[];
}

/** The way on that has Build put supplied values in the draft. */
export const rebuildWithValues = (play: PlayState): string => `gw reject ${refString(play)} --gate B --to build --comment "use the values I supplied"`;

export function gateBWays(f: Factory, play: PlayState): GateBWays {
  const ref = refString(play);
  const coverage = existsSync(join(playDir(f, play), "verification.json")) ? gateBCoverage(f, play) : null;
  const workflow = play.deliverable === "workflow";
  const live = workflow ? recordedLiveSiblings(f, play) : [];
  const approve = `gw approve ${ref} --gate B${reasonFlags(coverage)}${workflow && gateBStandards(f, play).requiresAck ? " --ack-no-standards" : ""}`;
  const keep = live.map((s) => ` --ack-live ${s.id}`).join("");
  const beside = live.map((s) => `${s.id} "${s.name}"`).join(", ");
  if (!workflow) return { approve, values: [], late: [], ways: [] };
  const holding = owedTodos(f, play).filter((x) => x.holds);
  const values = holding.filter((x) => x.needsValue);
  const late = suppliedLate(f, play, snapshotOf(f, play)?.takenAt ?? nowIso());
  if (values.length || late.length) return { approve, values, late, ways: [] };
  if (!holding.length) {
    return {
      approve, values, late,
      ways: live.length
        ? [
            { command: approve, leads: `unpublish ${beside} in Clay first (Greenware can't); then this publishes the new workflow alone` },
            { command: `${approve}${keep}`, leads: `publish now, with ${beside} still published next to the new workflow` },
          ]
        : [],
    };
  }
  // A workflow named here needn't be live any more, so one command serves whether they keep it or not.
  const stays = live.length ? `. ${beside} stays published next to it, unless it is unpublished in Clay first` : "";
  const names = and(holding.map((x) => x.key));
  const [them, they] = holding.length === 1 ? ["it", "it is"] : ["them", "they are"];
  return {
    approve, values, late,
    ways: [
      { command: `${holding.map((x) => x.command).join(" && ")} && ${approve}${keep}`, leads: `do ${names} first; once ${they} done, this records ${them} done and publishes${stays}` },
      { command: `${approve}${keep}${holding.map((x) => ` --ack-todo ${x.key}`).join("")}`, leads: `publish now, without ${names}; until ${they} done: ${holding.map((x) => (holding.length === 1 ? x.without : `${x.key}: ${x.without}`)).join("; ")}${stays}` },
    ],
  };
}

/** The commands that fetch a play's results, one for each result step its workflow was built with. None for a play that writes its results elsewhere. */
export function exportCommands(f: Factory, play: PlayState): string[] {
  let names: string[];
  try {
    names = BuildRecord.parse(JSON.parse(readFileSync(join(playDir(f, play), "build.json"), "utf8"))).nodes.map((n) => n.name).filter((n) => n.startsWith(RESULT_NODE));
  } catch {
    return [];
  }
  const tables = names.flatMap((n) => new RegExp(`^${RESULT_NODE.replace(/[[\]]/g, "\\$&")} (t_\\w+)$`).exec(n)?.[1] ?? []);
  return [...(names.length > tables.length ? [`gw export ${refString(play)}`] : []), ...tables.map((t) => `gw export ${refString(play)} --table ${t}`)];
}

/** How to get what the workflow writes, for the gate, `gw show` and the message a published play ends with. */
export const resultsLine = (command: string, live: boolean): string =>
  `${live ? "To get its results as a CSV, for the runs finished so far" : "Once it is live and has run, this fetches its results as a CSV"}: ${command}`;
