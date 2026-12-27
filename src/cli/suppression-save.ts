import type { ListRecheck } from "../core/engine.ts";
import { stageDef } from "../core/pipeline.ts";
import { rebuildListsCommand, updateListCommand } from "../core/live-lists.ts";
import type { ListNow } from "../core/opt-outs.ts";
import { visible } from "../core/reasons.ts";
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
 * After a list is saved: every live play that still holds the old one, with what Clay showed a moment ago, as contacting
 * people on the new list unless nothing can start it, then the command that updates each and the one that stops each now.
 * `ask`: a prompt to pause them follows, so the pause commands aren't printed.
 */
export function liveListLines(name: string, old: readonly ListNow[], width: number, ask: boolean): string[] {
  const holds = old.filter((x) => x.lists.includes(name));
  const unknown = old.filter((x) => x.unknown.includes(name));
  const unsure = old.filter((x) => !holds.includes(x) && !unknown.includes(x) && x.unsure.length);
  if (!holds.length && !unknown.length && !unsure.length) return [];
  const n = holds.length;
  const out: string[] = [""];
  if (n) out.push(...wrap(`${n} live play${n === 1 ? "" : "s"} still hold${n === 1 ? "s" : ""} the old "${name}" list. Saving it changed nothing in Clay.`, width));
  if (unknown.length) out.push(...wrap(`${unknown.map((x) => x.ref).join(", ")} use${unknown.length === 1 ? "s" : ""} "${name}" too, and no record says which version: treat ${unknown.length === 1 ? "it" : "them"} as holding an old one.`, width));
  for (const x of unsure) out.push(...wrap(`${x.ref} may hold "${name}" too: ${visible(x.unsure.join("; "))}. Treat it as holding an old one.`, width));
  for (const x of [...holds, ...unknown, ...unsure]) {
    const state = x.stopped ? green("stopped: Clay shows nothing that can start it now. Runs already under way may still send") : x.unpublished ? red(x.doubt!.startsWith("unpublished; ") ? visible(x.doubt!) : `unpublished; not confirmed that nothing can start it: ${visible(x.doubt!)}`) : x.sends ? red(x.live.kind === "function" ? "may be contacting people on the new list, through what calls it" : "contacting people on the new list") : yellow("sends nothing outside Clay");
    out.push(`  ${x.ref}  ${state}`);
    if (x.doubt && !x.stopped && !x.unpublished) out.push(...wrap(`Greenware can't say it is stopped: ${visible(x.doubt)}`, width - 4).map((l) => `    ${l}`));
    if (x.sends && !x.stopped && !ask) out.push(`    stop it now: gw pause ${x.ref}`);
    // Whole, so it can be copied: the terminal wraps it, never a line break inside its quotes.
    out.push(`    update it: ${unsure.includes(x) ? rebuildListsCommand(x.live.play.client, x.ref) : updateListCommand(x.live.play.client, x.ref, name)}`);
  }
  return out;
}

/** Plays that published something nobody can read back: they may hold the old list too, so a saved list says so. */
export function lostListLines(client: string, name: string, lost: readonly { ref: string; why: string }[], width: number): string[] {
  if (!lost.length) return [];
  return ["", ...lost.flatMap((x) => wrap(`Couldn't check whether ${x.ref} holds the old "${name}" list: ${visible(x.why)}. Treat it as contacting people on the new list.`, width).map(red)), nextCommand(`gw check ${client}`)];
}

/** The ones worth stopping at once: sending, unless Clay just showed that nothing can start it. */
export const sendingNow = (name: string, old: readonly ListNow[]): ListNow[] => old.filter((x) => x.sends && !x.stopped && (x.lists.includes(name) || x.unknown.includes(name) || x.unsure.length > 0));
