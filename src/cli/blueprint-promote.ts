/**
 * `gw blueprint promote <client>/<play> [--as <id>] [--accept] [--json]`: the CLI view of src/core/promote.ts.
 * Prints the draft and every replacement; saves only with --accept at a terminal, because a person reads the
 * draft before a scrubbed copy of one client's play goes into the factory's shared blueprints.
 */
import { dirname, join } from "node:path";
import type { Factory } from "../core/factory.ts";
import { type PlayRef, refString } from "../core/play.ts";
import { describeChoices, describeLeak, draftBlueprint, saveDraft } from "../core/promote.ts";
import { type Parsed, UsageError } from "./args.ts";
import type { Io } from "./drive.ts";
import { bold, dim, green, nextLine, red, table, yellow } from "./format.ts";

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
    io.emit({ id: d.id, revises: d.revises, path: d.path, reportPath: d.reportPath, saved: saved !== null, markdown: d.markdown, replacements: d.replacements, unscrubbed: d.unscrubbed, leaks: d.leaks, names: d.names, choices: d.choices, kept: d.kept });
    return d.leaks.length ? 1 : 0;
  }
  io.print(d.markdown);
  const again = `gw blueprint promote ${refString(ref)}${p.str("as") ? ` --as ${p.str("as")}` : ""} --accept`;
  io.print(bold(`Replaced ${d.replacements.length} value${d.replacements.length === 1 ? "" : "s"}`) + dim(" (the originals show here only, never saved)"));
  if (d.replacements.length) {
    // Who supplies each placeholder is in scrub-report.md and --json; the row is what was replaced and where.
    const rows = d.replacements.map((r) => [r.placeholder, `← ${r.kind} "${r.original}" ×${r.count} (${r.sources.join(", ")})`]);
    io.print(table(["placeholder", "replaces"], rows));
  } else io.print(dim("  nothing"));
  if (d.kept.length) {
    io.print(bold(`Kept ${d.kept.length} section${d.kept.length === 1 ? "" : "s"} from the current blueprint.md`) + dim(" (the play's plan doesn't produce them; copied unchanged, at the end of the draft)"));
    for (const h of d.kept) io.print(`  ${h}`);
  }
  for (const u of d.unscrubbed) io.print(yellow(`! check by hand: ${u.question}'s answer "${u.value}" is too short to replace safely`));
  if (d.choices.length) {
    io.print(yellow("! check by hand: still in the draft from each answer; keep what suits every client, replace the rest"));
    for (const c of d.choices) io.print(`  ${c.question}: ${describeChoices(c)}`);
  }
  if (d.names.length) {
    io.print(yellow("! check by hand: capitalised names left in the draft; replace any that is a customer, a person or a company"));
    for (const n of d.names) io.print(`  ${n.name} (line${n.lines.length === 1 ? "" : "s"} ${n.lines.join(", ")})`);
  }
  if (d.leaks.length) {
    io.print(red(`✗ Still in the draft: ${d.leaks.map((l) => describeLeak(d.markdown, l)).join("; ")}`));
    io.print("  It can't be saved until the scrub covers these.");
    return 1;
  }
  if (saved) {
    io.print(`${green("✓")} Saved the draft: ${saved.draft}`);
    io.print(dim(`  what was replaced: ${saved.report}`));
    io.print(dim("  Fill in its {{fill in: …}} lines; once it's blueprint.md, Decompose can match it."));
    io.print(nextLine(`mv ${saved.draft} ${join(dirname(saved.draft), "blueprint.md")}`, "after editing it"));
    return 0;
  }
  io.print(`Not saved${d.revises ? ` (revises ${d.revises})` : ""}: a person reads the draft above, then saves it.`);
  io.print(dim(`  --accept saves it to ${d.path}`));
  io.print(nextLine(again, "in your own terminal"));
  return 0;
}
