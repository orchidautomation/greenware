import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clientDir, type Factory } from "./factory.ts";
import { graphNodes } from "./function-contracts.ts";
import { type PlayRef, playDir, refString } from "./play.ts";
import { namedLists, suppressionListHash } from "./suppression.ts";

/**
 * The opt-out lists a function's own steps hold (ORCHID-762). A function or routine play has no plan.md to name them:
 * its approved spec.md and contract.json do, and so does any step made from a saved list. Both are read, and each step
 * is compared with the saved list, so what Build records, and what Publish checks for a play built before Build did,
 * is what the draft really holds.
 */

/** The lists a function or routine play's approved files say it applies. */
export function specLists(f: Factory, ref: PlayRef): string[] {
  const text = ["spec.md", "contract.json"].map((file) => join(playDir(f, ref), file)).filter((p) => existsSync(p)).map((p) => readFileSync(p, "utf8")).join("\n");
  return namedLists(text);
}

export interface HeldLists {
  /** Each list held, and the hash of the saved list it is the same as. */
  hashes: Record<string, string>;
  /** Lists that should be held and aren't, or that are held in another version, each with why. */
  errors: string[];
}

/** `members`: the steps that become the function. A step outside them stays behind in the draft, so it holds nothing for it. */
export function heldLists(f: Factory, ref: PlayRef, graph: unknown, members?: readonly string[]): HeldLists {
  const steps = graphNodes(graph).filter((n) => !members || members.includes(String(n.id)));
  const held = new Map<string, typeof steps>();
  for (const n of steps) {
    // Its name says which list it is; so does the first line of the generated code, when somebody renamed the step.
    const first = typeof n.code === "string" ? n.code.trimStart().split("\n")[0]! : "";
    for (const name of new Set([...namedLists(String(n.name ?? ""), true), ...(first.startsWith("#") ? namedLists(first, true) : [])])) held.set(name, [...(held.get(name) ?? []), n]);
  }
  const out: HeldLists = { hashes: {}, errors: [] };
  for (const name of [...new Set([...held.keys(), ...specLists(f, ref)])].sort()) {
    const saved = join("clients", ref.client, "suppression", `${name}.py`);
    const file = join(clientDir(f, ref.client), "suppression", `${name}.py`);
    if (!existsSync(file)) {
      out.errors.push(`${refString(ref)} uses the opt-out list "${name}", and ${ref.client} has no saved list by that name (${saved}); a person saves it: gw client suppression ${ref.client} ${name} --csv <file>`);
      continue;
    }
    const code = readFileSync(file, "utf8").trim();
    const nodes = held.get(name) ?? [];
    if (!nodes.length) out.errors.push(`spec.md or contract.json names the opt-out list "${name}", and no step of the function holds it: it needs a code step named "[GREENWARE] suppress: ${name}" that holds ${saved} unchanged`);
    else if (nodes.some((n) => typeof n.code !== "string" || n.code.trim() !== code)) out.errors.push(`the step for the opt-out list "${name}" doesn't hold ${saved} as it is saved now; copy the generated code unchanged`);
    else out.hashes[name] = suppressionListHash(f, ref.client, name) ?? "missing";
  }
  return out;
}
