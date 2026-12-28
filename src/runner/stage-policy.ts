import { dirname } from "node:path";
import { CLAY_SKILLS } from "../clay/official.ts";
import { privateClayLauncher } from "../clay/bin.ts";
import { anyCase, BUN_PATH_CONFIGS } from "../core/factory.ts";
import { KEPT_FILE } from "../core/kept.ts";
import { ERRORS_FILE } from "../core/private-errors.ts";
import { WORKBOOK_FILE } from "../core/workbook.ts";
import type { StageContext } from "./types.ts";

/**
 * What a stage's agent may not read or write, whichever agent harness runs it. Each runner turns these paths into its
 * own harness's rules (headless.ts does for `headless` and `herdr`); a path rule belongs here, never in a runner.
 */

/**
 * Files in a play folder only the engine writes: its signed records (state, approvals, setup, snapshot and the signed
 * size and count evidence, and the test events it made) and its logs and the person's words. claude-plugin/hooks/signed-files.ts guards the same list
 * for a person's own sessions; a test keeps them in step.
 */
export const ENGINE_OWNED_PLAY_FILES = [
  "state.json", "approvals/**", "snapshot.json", "setup.json", "events.jsonl", "published.json", "function-contracts.json", "feedback/**", ".clay-recheck.json",
  "search-size.json", "segment-count.json", "segment-saved.json", "build/graph.json", "made-events.json",
] as const;

/** Files that change what Bun runs when they sit in its working directory (or a folder above an import). */
export const BUN_PLANT_FILES = ["bunfig.toml", ".env", ".env.*", "package.json", "node_modules/**", ...BUN_PATH_CONFIGS] as const;

/**
 * The same, as globs an agent may not write at the top of its folder or below. Bun finds the last two in any letter
 * case, and no flag turns them off (ORCHID-720), so every spelling is denied by name instead of resting on how a harness
 * compares case. A stage and a client agent (core/onboard.ts) get the same list.
 */
export const BUN_PLANT_GLOBS: readonly string[] = [...BUN_PLANT_FILES, ...BUN_PATH_CONFIGS.map(anyCase)].flatMap((p) => [p, `**/${p}`]);

/** The file that makes a folder a factory: gw, run in an agent's folder or below, would use the nearest one it finds going up. */
export const FACTORY_FILE = "factory.yaml";
export const FACTORY_FILE_GLOBS: readonly string[] = [FACTORY_FILE, `**/${FACTORY_FILE}`];

/**
 * Config and memory files an agent harness reads from the session's folder: an agent that wrote them would steer later
 * stages. `gw clay` refuses to write them too (clayx.ts). A new harness adds the ones it reads here.
 */
export const AGENT_CONFIG_FILES = [".claude/**", "CLAUDE.md", "CLAUDE.local.md"] as const;

/** One denial: an absolute path or glob, and what the stage may not do there. `write` covers every tool that changes files. */
export interface PathRule {
  deny: "read" | "write";
  path: string;
}

export interface StagePolicy {
  /** Every denial, in a fixed order, for a harness that takes one list. */
  rules: readonly PathRule[];
  /** The absolute paths or globs in `rules` a stage may not read. */
  denyRead: readonly string[];
  /** The absolute paths or globs in `rules` a stage may not write. */
  denyWrite: readonly string[];
}

/**
 * The path rules for one stage. A stage may never read or write the factory's client folders (holdouts, Clay logins,
 * ledgers), its private .greenware folder (the signing secret, the gw shim) or factory.yaml, nor overwrite the
 * engine-owned records in its own play folder.
 *
 * These rules are not the whole boundary. Each harness also has to enforce, itself:
 * - file tools stay inside the play folder (`ctx.dir`);
 * - the shell runs `gw clay` and nothing else: no raw `clay`, no `curl`, and none of the `gw` commands that act for a
 *   person (`accept`, `action`, `retire`, `todo`). No web tools (headless.ts STAGE_ALLOWED_TOOLS, STAGE_DISALLOWED_TOOLS);
 * - no settings, hooks, skills or MCP servers load from the user or the play folder;
 * - its own start-up checks pass before a stage runs (harness.ts).
 */
export function stagePolicy(ctx: StageContext): StagePolicy {
  const root = ctx.factory.root;
  const inPlay = (p: string) => `${ctx.dir}/${p}`;
  const read = (path: string): PathRule => ({ deny: "read", path });
  const write = (path: string): PathRule => ({ deny: "write", path });
  const rules: PathRule[] = [
    ...[`${root}/clients/**`, `${root}/.greenware/**`, `${root}/factory.yaml`].flatMap((p) => [read(p), write(p)]),
    // feedback/ holds the person's words (gate comments, rulings, acceptances) that later stages obey; only the engine writes it.
    // .clay-recheck.json lets the next attempt skip its agent; the engine signs it too, so a planted one is ignored.
    ...ENGINE_OWNED_PLAY_FILES.map((p) => write(inPlay(p))),
    // Publish writes it: the published version, who approved it and what it costs.
    write(inPlay("ops.md")),
    ...AGENT_CONFIG_FILES.map((p) => write(inPlay(p))),
    // Bun reads bunfig.toml (preload scripts) and .env from its working directory, and gw clay runs from here: the gw
    // shim pins its own config and skips .env files (ORCHID-332), and stages may not plant them, or a package.json
    // or node_modules a later tool could resolve, anywhere in the folder.
    ...BUN_PLANT_GLOBS.map((p) => write(inPlay(p))),
    ...FACTORY_FILE_GLOBS.map((p) => write(inPlay(p))),
    // The person's answers: Clarify writes the questions, every later stage only reads them.
    write(inPlay("questions-round-*.json")),
    // The workbook a play rebuilds, as the engine read it. It isn't signed itself: the signed state.json holds its hash.
    write(inPlay(WORKBOOK_FILE)),
    ...(ctx.stage === "clarify" ? [] : [write(inPlay("questions.json"))]),
    // How the idea was read, which the person confirmed: Decompose writes it, every later stage only reads it.
    ...(ctx.stage === "decompose" ? [] : [write(inPlay("breakdown.json"))]),
    // Holdouts: only Verify reads them, and only its own play's copy is ever in its folder. No other stage may read any
    // play's copy (a Verify of another play of the same client may be running next to this one). This play's is named by
    // its own folder too: when plays/<client> is a link, the first rule doesn't reach where it leads (ORCHID-722).
    ...(ctx.stage === "verify" ? [] : [read(`${root}/plays/**/.greenware/context/client/gold/**`), read(inPlay(".greenware/context/client/gold/**"))]),
    // The context snapshot is what this stage is validated against (standards, workspace facts, decisions);
    // only the engine writes it. Other plays' snapshots are outside the working directory and already blocked.
    write(inPlay(".greenware/context/**")),
    // What the steps of a test run and Clay said, as gw clay kept it: gw show and Build's prompt repeat it.
    write(inPlay(ERRORS_FILE)),
    // What the person agreed to, as gw saved it (kept.ts): the files the stages read are compared with it.
    write(inPlay(KEPT_FILE)),
    write(`${CLAY_SKILLS}/**`),
    // Greenware's own Clay CLI (ORCHID 591): its launcher runs every Clay call, so no stage may rewrite it.
    write(`${dirname(dirname(privateClayLauncher()))}/**`),
  ];
  const paths = (deny: PathRule["deny"]) => rules.filter((r) => r.deny === deny).map((r) => r.path);
  return { rules, denyRead: paths("read"), denyWrite: paths("write") };
}
