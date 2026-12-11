import type { ListRecheck } from "../core/engine.ts";
import { stageDef } from "../core/pipeline.ts";
import { refString } from "../core/play.ts";
import { nextCommand, playStatusWord } from "./format.ts";

/** What `gw client suppression` saved, for the line that confirms it. */
export interface SavedList {
  name: string;
  kind: "domain" | "email";
  count: number;
  /** The saved file, as the person should see it. */
  csv: string;
}

/**
 * The output after a suppression list is saved: one line for the save, one per play that was waiting on lists (the
 * list names it still needs, or where the save moved it and the one command to read next), then the exact command
 * for each list some play still lacks, once however many plays need it. A play's Gate A detail stays in `gw show`.
 */
export function renderListSaved(client: string, saved: SavedList, rechecks: ListRecheck[]): string {
  const lines = [`✓ Saved ${client} "${saved.name}" (${saved.count} ${saved.kind}${saved.count === 1 ? "" : "s"}) → ${saved.csv}`];
  const width = Math.max(0, ...rechecks.map((r) => refString(r.play).length));
  for (const { play, missing } of rechecks) {
    const ref = refString(play);
    const state = missing.length
      ? `still needs: ${missing.join(", ")}`
      : play.stage === "gate_a" && play.status === "gate"
        ? `ready for Gate A · next: gw show ${ref}`
        : `${stageDef(play.stage).title} · ${playStatusWord(play.status)} · next: gw show ${ref}`;
    lines.push(`  ${ref.padEnd(width)}  ${state}`);
  }
  const wanted = [...new Set(rechecks.flatMap((r) => r.missing))].sort();
  for (const name of wanted) lines.push(nextCommand(`gw client suppression ${client} ${name} --csv <file>`));
  return lines.join("\n");
}
