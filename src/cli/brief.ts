/**
 * `gw brief <client>/<play> --for <role> [--flow] [--refresh] [--json]` (ORCHID-279): print one reader's brief,
 * or rewrite it from the play's current files. The rules live in src/core/briefs.ts; this only presents them.
 */
import { existsSync, readFileSync } from "node:fs";
import {
  BRIEF_READERS,
  BRIEF_ROLES,
  type BriefRole,
  briefPath,
  flowBlock,
  INPUT_WORDS,
  isBriefRole,
  isPublished,
  refreshBriefs,
  renderBrief,
  renderFlow,
  staleBriefs,
} from "../core/briefs.ts";
import { type Factory, FactoryError } from "../core/factory.ts";
import { stageDef } from "../core/pipeline.ts";
import { loadPlay, type PlayRef, playDir, refString } from "../core/play.ts";
import { UsageError } from "./args.ts";
import type { Io } from "./drive.ts";
import { bold, dim, green, nextLine, termWidth, wrap, yellow } from "./format.ts";

const ROLE_LIST = BRIEF_ROLES.join("|");

function roleArg(v: string | undefined): BriefRole | undefined {
  if (v === undefined) return undefined;
  if (!isBriefRole(v)) throw new UsageError(`--for must be one of ${BRIEF_ROLES.join(", ")}; got "${v}"`);
  return v;
}

/** Markdown for a terminal: prose wrapped to fit, code blocks and tables as written, the stamp left out. */
function fitted(text: string, width: number): string[] {
  const out: string[] = [];
  let fence = false;
  for (const line of text.replace(/^<!-- greenware:brief-inputs .* -->\r?\n/m, "").trimEnd().split("\n")) {
    if (line.startsWith("```")) fence = !fence;
    if (fence || line.startsWith("```") || line.startsWith("|") || line.length <= width) out.push(line);
    else {
      const bullet = /^(\s*(?:[-*]|\d+\.)\s+)/.exec(line)?.[1] ?? "";
      const [first, ...rest] = wrap(line.slice(bullet.length), width, " ".repeat(bullet.length));
      out.push(bullet + first!.slice(bullet.length), ...rest);
    }
  }
  return out;
}

export function cmdBrief(f: Factory, io: Io, ref: PlayRef, opts: { role?: string; refresh: boolean; flow: boolean }): number {
  const play = loadPlay(f, ref);
  const name = refString(play);
  const role = roleArg(opts.role);
  if (play.deliverable !== "workflow") {
    throw new FactoryError(`${name} is a ${play.deliverable.replace(/_/g, " ")} play; briefs are written for workflows. Its handoff is ops.md: gw show ${name}`);
  }
  const published = isPublished(f, play);

  if (opts.refresh) {
    if (!published) throw new FactoryError(`${name} isn't published yet, so it has no briefs to rewrite. To see one drawn from its plan: gw brief ${name} --for ${role ?? "decision-maker"}`);
    const roles = role ? [role] : BRIEF_ROLES;
    const paths = refreshBriefs(f, play, roles);
    if (io.json) {
      io.emit({ play: name, refreshed: roles, paths });
      return 0;
    }
    io.print(`${green("✓")} Rewrote ${role ? `the ${role} brief` : "the three briefs"} for ${name} from its current files`);
    for (const p of paths) io.print(dim(`  ${p.slice(playDir(f, play).length + 1)}`));
    io.print(nextLine(`gw brief ${name} --for ${role ?? "decision-maker"}`));
    return 0;
  }

  if (!role) throw new UsageError(`Missing --for: gw brief ${name} --for ${ROLE_LIST}. See \`gw help brief\`.`);
  const path = briefPath(playDir(f, play), role);
  const written = existsSync(path);
  const text = written ? readFileSync(path, "utf8") : renderBrief(f, play, role);
  const changed = written ? (staleBriefs(f, play).find((s) => s.role === role)?.changed ?? []) : [];
  const flow = flowBlock(text)?.replace(/\n$/, "") ?? renderFlow(f, play, role);

  if (io.json) {
    io.emit({ play: name, role, published, path: written ? path : null, stale: changed.length > 0, changed, flow, text });
    return 0;
  }
  const width = termWidth();
  const reader = BRIEF_READERS[role];
  let state: string;
  if (!published) state = yellow(`Not published yet (${stageDef(play.stage, play.deliverable).title}): drawn from the plan.`);
  else if (!written) state = yellow("No brief was written at publish: drawn from the current files.");
  else if (changed.length) state = yellow(`Out of date: ${changed.map((k) => INPUT_WORDS[k]).join(", ")} changed since it was written.`);
  else state = `${green("✓")} Current: written from the published version, plan, standards and decisions.`;
  io.print(bold(`${name}: the ${role} brief, for ${reader}`));
  for (const l of wrap(state, width)) io.print(l);
  io.print("");
  if (opts.flow) for (const l of flow.split("\n")) io.print(l);
  else for (const l of fitted(text, width)) io.print(l);
  if (published && (!written || changed.length)) {
    io.print("");
    io.print(nextLine(`gw brief ${name} --for ${role} --refresh`));
  } else if (!opts.flow && written) {
    io.print("");
    io.print(dim(`From ${path.slice(f.root.length + 1)}`));
  }
  return 0;
}
