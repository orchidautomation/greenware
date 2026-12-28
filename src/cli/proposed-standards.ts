import { existsSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { clientDir, type Factory } from "../core/factory.ts";
import { onlyProfileWaits } from "../core/icp.ts";
import { printable } from "../core/printable.ts";
import { ProposedStandards, shownRule } from "../core/standards.ts";
import { dim, nextCommand, table, yellow } from "./format.ts";

/**
 * What `gw client standards <client>` says while research's proposal waits for a person: each proposed rule, where the
 * whole file is, and the command that accepts it. Null when nothing waits. `inForce` is how many standards are set.
 */
export function proposedStandardsLines(f: Factory, client: string, inForce: number): string[] | null {
  const path = join(clientDir(f, client), "standards.proposed.json");
  if (!existsSync(path)) return null;
  const file = relative(process.cwd(), path).startsWith("..") ? path : relative(process.cwd(), path);
  let proposed: ReturnType<typeof ProposedStandards.parse>["standards"];
  try {
    proposed = ProposedStandards.parse(JSON.parse(readFileSync(path, "utf8"))).standards;
  } catch {
    return [yellow(`${client} has proposed standards waiting, but their file can't be read.`), dim(file), nextCommand(`gw client research ${client}`, "proposes them again")];
  }
  const n = proposed.length;
  if (!n) return null;
  const count = `${n} proposed ${n === 1 ? "standard" : "standards"}`;
  return [
    inForce ? `${count} for ${client} ${n === 1 ? "waits" : "wait"} for your yes:` : `${client} has no standards in force yet. ${count} ${n === 1 ? "waits" : "wait"} for your yes:`,
    "",
    ...table(["PROPOSED", "RULE"], proposed.map((s) => [printable(s.key), shownRule(printable(s.rule))])).split("\n"),
    "",
    dim(`Full rules: ${file}`),
    onlyProfileWaits(f, client) ? nextCommand(`gw client icp ${client}`, "who the client sells to is a question for you: answer it there") : nextCommand(`gw client standards ${client} --accept`, "every play follows them from then on"),
  ];
}
