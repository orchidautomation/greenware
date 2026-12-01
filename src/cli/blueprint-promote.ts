/**
 * `gw blueprint promote <client>/<play> [--as <id>] [--accept] [--json]`: the CLI view of src/core/promote.ts.
 * Prints the draft and every replacement; saves only with --accept at a terminal, because a person reads the
 * draft before a scrubbed copy of one client's play goes into the factory's shared blueprints.
 */
import type { Factory } from "../core/factory.ts";
import { type PlayRef, refString } from "../core/play.ts";
import { draftBlueprint, saveDraft } from "../core/promote.ts";
import { type Parsed, UsageError } from "./args.ts";
import type { Io } from "./drive.ts";

export function blueprintPromote(f: Factory, p: Parsed, ref: PlayRef, io: Io): number {
  const accept = p.bool("accept");
  // Checked before drafting: an agent's shell has no terminal, and a person accepts the draft, never an agent.
  if (accept && !process.stdin.isTTY) {
    throw new UsageError(
      `--accept needs a terminal: a person reads the draft before it is saved, and an agent never accepts it. Nothing was written. Ask the user to run this in their own terminal:\n  gw blueprint promote ${refString(ref)}${p.str("as") ? ` --as ${p.str("as")}` : ""} --accept`,
    );
  }
  const d = draftBlueprint(f, ref, { as: p.str("as") });
  const saved = accept ? saveDraft(d) : null;
  if (io.json) {
    io.emit({ id: d.id, revises: d.revises, path: d.path, reportPath: d.reportPath, saved: saved !== null, markdown: d.markdown, replacements: d.replacements, unscrubbed: d.unscrubbed, leaks: d.leaks });
    return d.leaks.length ? 1 : 0;
  }
  io.print(d.markdown);
  io.print(`── Replaced (${d.replacements.length}; the originals are shown here only, never saved) ──`);
  for (const r of d.replacements) io.print(`  ${r.placeholder.padEnd(24)} ← ${r.kind} "${r.original}" ×${r.count} (${r.sources.join(", ")}); supplied by ${r.suppliedBy}`);
  if (!d.replacements.length) io.print("  nothing");
  for (const u of d.unscrubbed) io.print(`  check by hand: ${u.question}'s answer "${u.value}" is too short to replace safely`);
  if (d.leaks.length) {
    io.print(`✗ Still in the draft: ${d.leaks.join("; ")}. It can't be saved until the scrub covers these.`);
    return 1;
  }
  if (saved) {
    io.print(`✓ ${saved.draft}\n  ${saved.report}\n  Edit the {{fill in: …}} lines, then rename it to blueprint.md; Decompose can match it from then on.`);
    return 0;
  }
  io.print(`Not saved${d.revises ? ` (revises ${d.revises})` : ""}. To save it to ${d.path}, run this in your own terminal:\n  gw blueprint promote ${refString(ref)}${p.str("as") ? ` --as ${p.str("as")}` : ""} --accept`);
  return 0;
}
