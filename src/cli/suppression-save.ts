import type { ListRecheck } from "../core/engine.ts";
import { stageDef } from "../core/pipeline.ts";
import { refString } from "../core/play.ts";
import type { PlayState } from "../core/schemas.ts";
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
 * list names it still needs, or where the save moved it and the one command to read next), then any built plays
 * whose draft still holds an earlier copy of this list (ORCHID-248), then the exact command for each list some play
 * still lacks, once however many plays need it. A play's Gate A detail stays in `gw show`.
 */
export function renderListSaved(client: string, saved: SavedList, rechecks: ListRecheck[], stalePlays: PlayState[] = []): string {
  const lines = [`✓ Saved ${client} "${saved.name}" (${saved.count} ${saved.kind}${saved.count === 1 ? "" : "s"}) → ${saved.csv}`];
  const width = Math.max(0, ...rechecks.map((r) => refString(r.play).length), ...stalePlays.map((p) => refString(p).length));
  for (const { play, missing } of rechecks) {
    const ref = refString(play);
    const state = missing.length
      ? `still needs: ${missing.join(", ")}`
      : play.stage === "gate_a" && play.status === "gate"
        ? `ready for Gate A · next: gw show ${ref}`
        : `${stageDef(play.stage).title} · ${playStatusWord(play.status)} · next: gw show ${ref}`;
    lines.push(`  ${ref.padEnd(width)}  ${state}`);
  }
  for (const play of stalePlays) {
    const ref = refString(play);
    const action = play.stage === "gate_b" && play.status === "gate"
      ? `rebuild: gw reject ${ref} --gate B --to build --comment "rebuild with updated ${saved.name} suppression list"`
      : play.status === "done"
        ? "published workflow keeps the earlier list until a new play replaces it"
        : `built with an earlier "${saved.name}" list; rebuild to pick up this update`;
    lines.push(`  ${ref.padEnd(width)}  built with an earlier "${saved.name}" list · ${action}`);
  }
  const wanted = [...new Set(rechecks.flatMap((r) => r.missing))].sort();
  for (const name of wanted) lines.push(nextCommand(`gw client suppression ${client} ${name} --csv <file>`));
  return lines.join("\n");
}
