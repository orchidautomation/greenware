import type { ListRecheck } from "../core/engine.ts";
import { stageDef } from "../core/pipeline.ts";
import { type OldList, updateListCommand } from "../core/opt-outs.ts";
import { refString } from "../core/play.ts";
import type { PlayState } from "../core/schemas.ts";
import { green, nextCommand, playStatusWord, red, wrap, yellow } from "./format.ts";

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
      : "rebuild to pick up this update";
    lines.push(`  ${ref.padEnd(width)}  built with an earlier "${saved.name}" list · ${action}`);
  }
  const wanted = [...new Set(rechecks.flatMap((r) => r.missing))].sort();
  for (const name of wanted) lines.push(nextCommand(`gw client suppression ${client} ${name} --csv <file>`));
  return lines.join("\n");
}

/**
 * After a list is saved: every live play that still holds the old one, as contacting people on the new list until it is
 * updated, with the command that updates each and the one that stops each now. `ask`: a prompt to pause them follows, so
 * the pause commands aren't printed.
 */
export function liveListLines(name: string, old: readonly OldList[], width: number, ask: boolean): string[] {
  const holds = old.filter((x) => x.lists.includes(name));
  const unknown = old.filter((x) => x.unknown.includes(name));
  if (!holds.length && !unknown.length) return [];
  const n = holds.length;
  const out: string[] = [""];
  if (n) out.push(...wrap(`${n} live play${n === 1 ? "" : "s"} still hold${n === 1 ? "s" : ""} the old "${name}" list. Saving it changed nothing in Clay.`, width));
  for (const x of holds) {
    out.push(`  ${x.ref}  ${x.paused ? green("paused: it contacts nobody") : x.off ? yellow("off in Clay when gw check last looked") : x.sends ? red("contacting people on the new list") : yellow("sends nothing outside Clay")}`);
    if (x.sends && !x.paused && !x.off && !ask) out.push(`    stop it now: gw pause ${x.ref}`);
    // Whole, so it can be copied: the terminal wraps it, never a line break inside its quotes.
    out.push(`    update it: ${updateListCommand(x.live.play.client, x.ref, name)}`);
  }
  for (const x of unknown) out.push(...wrap(`${x.ref} uses "${name}" too, but it was built before Greenware recorded which version: treat it as holding the old one.`, width - 2).map((l) => `  ${l}`));
  return out;
}

/** The ones worth stopping at once: live, sending, and not stopped yet. */
export const sendingNow = (name: string, old: readonly OldList[]): OldList[] => old.filter((x) => x.sends && !x.paused && !x.off && (x.lists.includes(name) || x.unknown.includes(name)));
