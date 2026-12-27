import { readFileSync } from "node:fs";
import { join } from "node:path";
import { parseMermaid } from "./briefs.ts";
import type { Factory } from "./factory.ts";
import { stageDef } from "./pipeline.ts";
import { playDir } from "./play.ts";
import type { PlayState } from "./schemas.ts";

/** How many names of one kind a message lists. */
const SHOWN = 6;

function textOf(path: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return "";
  }
}

/** The `name` of each entry in one of prereqs.json's lists. A file that can't be read names nothing. */
function planned(dir: string, list: "triggers" | "audiences"): string[] {
  try {
    const entries = (JSON.parse(textOf(join(dir, "prereqs.json"))) as Record<string, unknown>)[list];
    return Array.isArray(entries) ? entries.flatMap((x: { name?: unknown } | null) => (typeof x?.name === "string" ? [x.name] : [])) : [];
  } catch {
    return [];
  }
}

const named = (one: string, many: string, names: string[]): string[] =>
  names.length ? [`${names.length === 1 ? one : many} (${names.slice(0, SHOWN).join(", ")}${names.length > SHOWN ? ` and ${names.length - SHOWN} more` : ""})`] : [];

/**
 * What a run of the play's stage could have made or changed in Clay, for a person who has to look there when the ledger
 * can't say which calls it made. Build's is named from the plan it was building.
 */
export function couldMake(f: Factory, play: PlayState): string | null {
  const { title } = stageDef(play.stage, play.deliverable);
  if (play.stage === "publish") return `${title} could have put its last settings on the workflow and published it`;
  if (play.stage === "verify") return `${title} could have added test rows to the draft and started test runs, which cost credits`;
  if (play.stage !== "build") return null;
  const dir = playDir(f, play);
  const steps = [...parseMermaid(textOf(join(dir, "workflow.mmd"))).nodes.values()];
  const parts = ["a draft workflow", ...named("its trigger", "its triggers", planned(dir, "triggers")), ...named("its step", "its steps", steps), ...named("the audience", "the audiences", planned(dir, "audiences")), "test rows and test runs"];
  return `${title} could have made ${parts.slice(0, -1).join(", ")}, and ${parts.at(-1)}`;
}
