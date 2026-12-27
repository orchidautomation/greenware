import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clayx } from "../clay/clayx.ts";
import { sameFilter } from "./audience-filter.ts";
import { clientDir, type Factory, FactoryError, loadClient } from "./factory.ts";
import { writeSignedRecord } from "./artifacts.ts";
import { nowIso, readText, writeAtomic, writeJson } from "./fsutil.ts";
import { unverifiedRecordProblem, verifyRecord } from "./integrity.ts";
import { hideFilter, hideQuery, keep, rawOf } from "./kept-filter.ts";
import { holdsMarker } from "./private-data.ts";
import { loadPlay, type PlayRef, playDir, playDirs, refString } from "./play.ts";
import { asSaved } from "./saved-view.ts";
import { loadPrereqs } from "./setup.ts";
import { type AudienceRecipe, AudienceRecipesFile, type Prereqs, SAVED_AUDIENCE_ID, type WorkspaceAudience, type WorkspaceFacts } from "./schemas.ts";
import { audienceTable, type AudienceRow, section } from "./validate.ts";
import { collectLocalAudienceUsage, readWorkspaceFacts } from "./workspace.ts";

/**
 * Audience recipes (ORCHID-421): when a person approves Gate B, each source and suppression cut the play ran on
 * becomes a recipe in clients/<id>/audience-recipes.json (the saved audience, its AST and DSL, its count, the
 * standards and justification behind it), rendered to audiences.md beside answers.md so every later stage of this
 * client's plays reads it. Recipes never leave the client: they live in its folder, and only its own plays' context
 * snapshots copy them. A later plan cites one as `recipe <slug>`; Gate A then reviews the saved audience against the
 * recipe's filter, so the plan never re-types the AST.
 */

export const RECIPES_FILE = "audience-recipes.json";
export const AUDIENCES_MD = "audiences.md";
/** A recipe whose live count moved more than this share from the count Gate B recorded needs an explicit decision to reuse. */
export const RECIPE_COUNT_DRIFT = 0.2;

/** The roles a recipe records: the cuts a play runs on and keeps out. Staging, held and output audiences are the play's own. */
const RECIPE_ROLES = ["source", "suppression"] as const;
const RECIPE_KEY = /^audience\.(source|suppression)\.([a-z0-9][a-z0-9-]*)$/;
/** `recipe <slug>` in a plan row's justification (the same form ORCHID-419's validator reads). */
const CITE_RECIPE = /\brecipe\s+`?([a-z0-9][a-z0-9._-]*)/gi;
const CITE_STD = /\bstd:([a-z][a-z0-9_-]*(?:\.[a-z0-9_-]+)+)/g;
const AUDIENCE_ID = /\b(?:audseg|seg)_[A-Za-z0-9_]+/g;

export function recipesPath(f: Factory, clientId: string): string {
  return join(clientDir(f, clientId), RECIPES_FILE);
}

/** The recipe slugs a justification cites, in order (a trailing full stop is punctuation, not part of the slug). */
export function citedRecipes(justification: string): string[] {
  return [...justification.matchAll(CITE_RECIPE)].map((m) => m[1]!.replace(/[.]+$/, ""));
}

/** A recipe a citation names: by its full key (`audience.source.closed-won`) or by its slug (`closed-won`). */
export function findRecipe(recipes: readonly AudienceRecipe[], cite: string, role?: string): AudienceRecipe | undefined {
  const matches = recipes.filter((r) => r.key === cite || RECIPE_KEY.exec(r.key)?.[2] === cite);
  return matches.find((r) => r.key === cite) ?? matches.find((r) => !role || r.role === role) ?? matches[0];
}

/** The audience ids a plan row names in its Audience or Origin cell. */
export function rowAudienceIds(row: Pick<AudienceRow, "audience" | "origin">): string[] {
  return [...new Set(`${row.audience} ${row.origin}`.match(AUDIENCE_ID) ?? [])];
}

/** What a person does about a recipes file gw can't trust. */
export const recipesWayOut = (problem: string): string => (/\bsecret\b/.test(problem) ? "Then try again" : `Restore that file from git, or delete it and plan again the plays that reuse its audiences`);

interface ReadRecipes {
  recipes: AudienceRecipe[];
  /** Why the file isn't trusted (unreadable, unsigned, edited); null when it is, or when there is none. */
  problem: string | null;
  exists: boolean;
}

/** Parse a recipes file. With `root`, its signature must verify: only Gate A, Gate B and the archive guard pass one. */
export function readRecipesFile(path: string, root?: string): ReadRecipes {
  if (!existsSync(path)) return { recipes: [], problem: null, exists: false };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return { recipes: [], problem: `${RECIPES_FILE} isn't valid JSON (edited by hand?)`, exists: true };
  }
  const parsed = AudienceRecipesFile.safeParse(raw);
  if (!parsed.success) return { recipes: [], problem: `${RECIPES_FILE} isn't a recipes file this version of gw reads`, exists: true };
  if (root && !verifyRecord(root, raw as Record<string, unknown>)) return { recipes: parsed.data.recipes, problem: unverifiedRecordProblem(root, RECIPES_FILE), exists: true };
  return { recipes: parsed.data.recipes, problem: null, exists: true };
}

/** This client's recipes, signature checked, with the cuts as Clay has them where this machine keeps them. */
export function loadRecipes(f: Factory, clientId: string): ReadRecipes {
  const read = readRecipesFile(recipesPath(f, clientId), f.root);
  return { ...read, recipes: read.recipes.map((r) => rawRecipe(f.root, r)) };
}

/** The filter and count query as recorded. Still hidden, with its `cutHash`, when they aren't on this machine. */
function rawRecipe(root: string, r: AudienceRecipe): AudienceRecipe {
  const cut = r.cutHash === undefined ? undefined : rawOf<Pick<AudienceRecipe, "filter" | "dsl">>(root, { shown: r, hash: r.cutHash });
  if (!cut) return r;
  const { cutHash: _, ...recipe } = r;
  return { ...recipe, ...cut };
}

/**
 * The recipes for a stage or a gate to use. One whose cut isn't on this machine takes the saved audience's filter from
 * Clay when that is the filter recorded, which the keyed hashes in it say; when it isn't, the recipe is out of date.
 */
export function recipesHere(f: Factory, clientId: string): ReadRecipes {
  const read = loadRecipes(f, clientId);
  if (!read.recipes.some((r) => r.cutHash)) return read;
  const facts = readWorkspaceFacts(join(clientDir(f, clientId), "workspace.json"));
  return { ...read, recipes: read.recipes.map((r) => {
    const live = r.cutHash ? liveAudience(r, facts) : null;
    if (!live?.filter) return r;
    if (!sameFilter(hideFilter(live.filter, f.root), r.filter)) return r.status === "superseded" ? r : { ...r, status: "superseded" as const, supersededWhy: `the saved filter of ${r.audienceId} changed since ${r.play} recorded it` };
    const { cutHash: _, ...recipe } = r;
    return { ...recipe, filter: live.filter as AudienceRecipe["filter"], dsl: r.dsl && holdsMarker(r.dsl) ? null : r.dsl };
  }) };
}

/** Why a plan can't be written from this client's recipes here: one counts people whose names this machine can't read. */
export function lostRecipes(f: Factory, clientId: string): { why: string; keys: string[]; live: boolean } | null {
  const lost = recipesHere(f, clientId).recipes.filter((r) => r.cutHash && r.status === "active").map((r) => r.key);
  const live = readWorkspaceFacts(join(clientDir(f, clientId), "workspace.json"))?.audiencesAvailable !== false;
  return lost.length ? { keys: lost, live, why: `${RECIPES_FILE} counts who ${lost.join(" and ")} ${lost.length === 1 ? "leaves" : "leave"} out, and this machine doesn't have the names, so a plan written here could reach someone who opted out` } : null;
}

const shownCut = (root: string, r: AudienceRecipe) => ({ filter: hideFilter(r.filter, root), dsl: r.dsl && hideQuery(r.dsl, root) });

/** The recipe as the committed file keeps it: opt-outs and contacts counted, the cut itself in `.greenware/`. */
function keptRecipe(root: string, r: AudienceRecipe): AudienceRecipe {
  if (r.cutHash) return r;
  const cut = keep(root, { filter: r.filter, dsl: r.dsl }, () => shownCut(root, r));
  return cut.hash ? { ...r, ...cut.shown, cutHash: cut.hash } : r;
}

/** The recipes file as a stage's context has it, which git ignores. Not signed: no stage checks a signature, so a failed one is noted in it. */
export function writeRecipesContext(f: Factory, clientId: string, path: string): void {
  const read = recipesHere(f, clientId);
  if (read.problem && readRecipesFile(path).problem === null) writeJson(path, { ...(JSON.parse(readFileSync(path, "utf8")) as object), problem: read.problem });
  if (read.exists && !read.problem && readRecipesFile(path).recipes.some((r) => r.cutHash)) writeJson(path, { recipes: read.recipes });
}

/** What the live workspace says about a recipe: whether its saved audience changed or is gone, and how far its count moved. */
export interface RecipeLive {
  /** Why the recipe no longer describes the saved audience; null while it still does, or when the inventory can't say. */
  stale: string | null;
  liveCount: number | null;
  /** True when the live count moved more than RECIPE_COUNT_DRIFT from the recorded one. */
  countMoved: boolean;
}

function liveAudience(recipe: AudienceRecipe, facts: WorkspaceFacts | null): WorkspaceAudience | null | undefined {
  if (!facts?.audiencesAvailable) return undefined; // unknown: no inventory, or no Audiences on this plan
  return (facts.audiences[recipe.entityType] ?? []).find((a) => a.id === recipe.audienceId) ?? null;
}

export function recipeLive(recipe: AudienceRecipe, facts: WorkspaceFacts | null): RecipeLive {
  const live = liveAudience(recipe, facts);
  if (live === undefined) return { stale: null, liveCount: null, countMoved: false };
  if (live === null) return { stale: `audience ${recipe.audienceId} is no longer in the workspace (archived or deleted)`, liveCount: null, countMoved: false };
  // A cut whose opt-outs aren't on this machine can't be compared here; Gate A refuses it.
  const stale = live.filter && !recipe.cutHash && !sameFilter(live.filter, recipe.filter) ? `the saved filter of ${recipe.audienceId} changed since ${recipe.play} recorded it` : null;
  const liveCount = typeof live.count === "number" ? live.count : null;
  return { stale, liveCount, countMoved: countMoved(recipe.countAt, liveCount) };
}

export function countMoved(recorded: number | null, live: number | null): boolean {
  if (recorded === null || live === null) return false;
  if (recorded === 0) return live !== 0;
  return Math.abs(live - recorded) / recorded > RECIPE_COUNT_DRIFT;
}

/** `count 40 → 55`: the words a justification writes to reuse a recipe whose count moved. */
export function countMovedPhrase(recorded: number, live: number): string {
  return `count ${recorded} → ${live}`;
}

function percent(recorded: number, live: number): string {
  if (!recorded) return "from none";
  const p = Math.round(((live - recorded) / recorded) * 100);
  return `${p > 0 ? "+" : ""}${p}%`;
}

/** Sign and write the recipes, then re-render audiences.md. */
export function saveRecipes(f: Factory, clientId: string, recipes: AudienceRecipe[]): void {
  const sorted = [...recipes].sort((a, b) => a.key.localeCompare(b.key));
  writeSignedRecord(f, recipesPath(f, clientId), "audience-recipes.json", { recipes: sorted.map((r) => keptRecipe(f.root, r)) });
  renderAudiencesMd(f, clientId);
}

/** Rewrite clients/<id>/audiences.md from the recipes and the latest workspace inventory. */
export function renderAudiencesMd(f: Factory, clientId: string): void {
  writeAtomic(join(clientDir(f, clientId), AUDIENCES_MD), audiencesMarkdown(f, clientId, loadRecipes(f, clientId)));
}

/** audiences.md for recipes that aren't what the disk holds (the ones a play's commit holds). */
export function audiencesPage(f: Factory, clientId: string, recipes: unknown): string {
  const read = AudienceRecipesFile.parse({ recipes });
  return audiencesMarkdown(f, clientId, { recipes: read.recipes.map((r) => rawRecipe(f.root, r)), problem: null });
}

function audiencesMarkdown(f: Factory, clientId: string, { recipes: raw, problem }: Pick<ReadRecipes, "recipes" | "problem">): string {
  const recipes = raw.map((r) => ({ ...r, ...shownCut(f.root, r) }));
  const recorded = new Map(raw.map((r) => [r.key, r]));
  const facts = readWorkspaceFacts(join(clientDir(f, clientId), "workspace.json"));
  const line = (r: AudienceRecipe) => {
    const live = recipeLive(recorded.get(r.key)!, facts);
    const count = r.countAt === null ? "count unknown" : `${r.countAt.toLocaleString("en-US")} records on ${r.countOn ?? "?"}`;
    const parts = [
      `- \`${r.key}\` (cite \`recipe ${RECIPE_KEY.exec(r.key)?.[2] ?? r.key}\`): ${r.name} (${r.audienceId}, ${r.entityType}), ${count}`,
      `  - filter: \`${JSON.stringify(r.filter)}\``,
      ...(r.dsl ? [`  - DSL: \`${r.dsl}\``] : []),
      ...(r.standards.length ? [`  - standards: ${r.standards.map((s) => `std:${s}`).join(", ")}`] : []),
      ...(r.functions.length ? [`  - functions: ${r.functions.join(", ")}`] : []),
      `  - why: ${r.why || "(none given)"} (${r.play}, ${r.at.slice(0, 10)})`,
    ];
    if (r.status === "active" && live.countMoved && r.countAt !== null && live.liveCount !== null) {
      parts.push(`  - **count moved: ${countMovedPhrase(r.countAt, live.liveCount)} (${percent(r.countAt, live.liveCount)})**. Reusing it is a decision, not a default: a plan that cites it writes \`${countMovedPhrase(r.countAt, live.liveCount)}\` in the row's Justification, or picks another cut`);
    }
    if (r.status === "superseded") parts.push(`  - superseded${r.supersededAt ? ` ${r.supersededAt.slice(0, 10)}` : ""}: ${r.supersededWhy ?? "the saved audience changed"}. Don't reuse it; a play that needs this cut resolves it again`);
    return parts.join("\n");
  };
  const active = recipes.filter((r) => r.status === "active");
  const superseded = recipes.filter((r) => r.status === "superseded");
  const body = [
    "## Recipes",
    "",
    active.length ? active.map(line).join("\n") : "- none yet",
    ...(superseded.length ? ["", "## Superseded (don't reuse)", "", superseded.map(line).join("\n")] : []),
  ].join("\n");
  return `# Audience recipes\n\nThe source and suppression cuts earlier plays of this client ran on, recorded when a person approved their Gate B. To reuse one, name its saved audience as an existing row and cite it in the row's Justification (\`recipe <slug>\`), with the recipe's key as the row's Key: Gate A reviews the saved audience against the recipe's filter and DSL, so don't re-type them in prereqs.json. Generated from ${RECIPES_FILE}; don't edit.\n\n${body}\n${problem ? `\n> ${problem}: Gate A won't reuse these recipes until Gate B records them again.\n` : ""}`;
}

/**
 * Mark every active recipe whose saved audience changed or is gone `superseded`, against the inventory `gw client
 * refresh` just wrote, so no later play reuses a stale cut. Re-renders audiences.md (counts moved too). Returns the
 * keys it superseded. A recipes file that fails its signature is left alone.
 */
export function reconcileRecipes(f: Factory, clientId: string, facts: WorkspaceFacts | null): string[] {
  const read = loadRecipes(f, clientId);
  if (!read.exists) return [];
  if (read.problem) {
    renderAudiencesMd(f, clientId);
    return [];
  }
  const at = nowIso();
  const superseded: string[] = [];
  const next = read.recipes.map((r) => {
    if (r.status !== "active") return r;
    const { stale } = recipeLive(r, facts);
    if (!stale) return r;
    superseded.push(r.key);
    return { ...r, status: "superseded" as const, supersededWhy: stale, supersededAt: at };
  });
  if (superseded.length) saveRecipes(f, clientId, next);
  else renderAudiencesMd(f, clientId);
  return superseded;
}

/** Remove one recipe by key and re-render audiences.md. */
export function forgetRecipe(f: Factory, clientId: string, key: string): AudienceRecipe {
  const read = loadRecipes(f, clientId);
  if (read.problem) throw new FactoryError(`${read.problem}, so gw won't rewrite it. Restore it from git, or delete ${recipesPath(f, clientId)} to start the client's recipes over.`);
  const gone = read.recipes.find((r) => r.key === key);
  if (!gone) {
    const keys = read.recipes.map((r) => r.key);
    throw new FactoryError(`${clientId} has no audience recipe ${key}${keys.length ? `; its recipes: ${keys.join(", ")}` : "; it has none"}`);
  }
  saveRecipes(f, clientId, read.recipes.filter((r) => r.key !== key));
  return gone;
}

/** The `## Function reuse` table's function names (first cell, without the id in parentheses). */
function reusedFunctions(planText: string): string[] {
  const names: string[] = [];
  for (const raw of section(planText, "## Function reuse").split("\n")) {
    const l = raw.trim();
    if (!l.startsWith("|") || /^\|\s*-/.test(l)) continue;
    const cells = l.split("|").slice(1, -1).map((c) => c.trim());
    const name = (cells[0] ?? "").replace(/\s*\(.*\)\s*$/, "").replace(/`/g, "").trim();
    const use = (cells[1] ?? "").toLowerCase();
    if (!name || /^function$/i.test(name) || /^(none|n\/a|—|-)$/i.test(name) || /\b(unused|not used|none)\b/.test(use)) continue;
    names.push(name);
  }
  return [...new Set(names)];
}

/**
 * At Gate B approval (after the approval is recorded): every source and suppression row of the play's plan with a
 * key and a saved audience becomes a recipe. The filter, name and count are read from Clay (free reads), the DSL comes
 * from prereqs.json (or the recipe the plan reused), and the justification and its `std:` keys from plan.md. A recipe
 * with the same key is replaced: the newest approved play wins. Returns what it recorded and what it couldn't.
 */
export function recordRecipes(f: Factory, ref: PlayRef, setup: { audiences: Record<string, string> } | null): { recorded: string[]; skipped: string[] } {
  const play = loadPlay(f, ref);
  // The recipes go to git, so they take nothing from a file that is kept out of it.
  const { planText, prereqs, out } = asSaved(f, ref, (saved) => ({
    planText: readText(join(playDir(saved.f, ref), "plan.md")), prereqs: loadPrereqs(playDir(saved.f, ref)),
    out: ["plan.md", "prereqs.json"].filter(saved.without),
  }));
  if (out.length) return { recorded: [], skipped: [`.gitignore keeps ${out.join(" and ")} of this play out of git, and the client's audience recipes go to git`] };
  if (!planText) return { recorded: [], skipped: [] };
  const rows = audienceTable(section(planText, "## Audiences")).rows.filter((r) => (RECIPE_ROLES as readonly string[]).includes(r.role.toLowerCase()) && RECIPE_KEY.test(r.key));
  if (!rows.length) return { recorded: [], skipped: [] };
  const read = loadRecipes(f, play.client);
  if (read.problem) return { recorded: [], skipped: [`${read.problem}. ${recipesWayOut(read.problem)}`] };
  const client = loadClient(f, play.client);
  const o = { factory: f, client, stage: "human" as const, play: ref, mode: f.config.clay };
  const functions = reusedFunctions(planText);
  const recipes = [...read.recipes];
  const recorded: string[] = [];
  const skipped: string[] = [];
  for (const row of rows) {
    const role = row.role.toLowerCase() as (typeof RECIPE_ROLES)[number];
    const name = row.audience.replace(/^`|`$/g, "");
    const ids = rowAudienceIds(row);
    const prereq = prereqs?.audiences.find((a) => (a.id && ids.includes(a.id)) || a.name === name || a.key === row.key);
    const id = ids[0] ?? prereq?.id ?? (prereq ? setup?.audiences[prereq.name] ?? setup?.audiences[`${prereq.entityType}:${prereq.name}`] : undefined);
    if (!id || !SAVED_AUDIENCE_ID.test(id)) {
      skipped.push(`${row.key}: no saved audience id`);
      continue;
    }
    const got = clayx(["audiences", "get", id], o);
    const live = got.json as { name?: unknown; entityType?: unknown; filter?: unknown } | undefined;
    if (got.exitCode !== 0 || !live?.filter || typeof live.filter !== "object" || (live.entityType !== "people" && live.entityType !== "companies")) {
      skipped.push(`${row.key}: couldn't read audience ${id} (exit ${got.exitCode})`);
      continue;
    }
    const entityType = live.entityType;
    const counted = clayx(["audiences", "records", "search-count", "--entity-type", entityType, "--audience-id", id], o);
    const n = (counted.json as { count?: unknown } | undefined)?.count;
    const reused = citedRecipes(row.justification).map((c) => findRecipe(recipes, c, role)).find((r) => r?.audienceId === id);
    const dsl = (prereq && typeof prereq.query === "string" ? prereq.query : undefined) ?? reused?.dsl ?? null;
    const at = nowIso();
    const recipe: AudienceRecipe = {
      key: row.key,
      name: typeof live.name === "string" && live.name ? live.name : name,
      audienceId: id,
      entityType,
      filter: live.filter as Record<string, unknown>,
      dsl,
      countAt: counted.exitCode === 0 && typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null,
      countOn: counted.exitCode === 0 && typeof n === "number" ? at.slice(0, 10) : null,
      role,
      standards: [...new Set([...row.justification.matchAll(CITE_STD)].map((m) => m[1]!))],
      functions,
      why: row.justification,
      play: refString(play),
      at,
      status: "active",
    };
    const i = recipes.findIndex((r) => r.key === row.key);
    if (i >= 0) recipes[i] = recipe;
    else recipes.push(recipe);
    recorded.push(row.key);
  }
  if (recorded.length) saveRecipes(f, play.client, recipes);
  return { recorded, skipped };
}

/**
 * Plan-stage checks on `recipe <slug>` citations (ORCHID-421), from the play's context snapshot: the client's
 * recipes file and workspace inventory as the stage saw them. A client with no recipes file keeps ORCHID-419's
 * reading (a recipe is the client's own rule, not yet recorded). With one, each citation must name one of its
 * recipes, for the row's role and audience and under the row's key, still active, and a recipe whose count moved
 * past RECIPE_COUNT_DRIFT is reused only when the justification writes both counts.
 */
export function recipeCitationErrors(dir: string, role: string, row: AudienceRow, label: string): string[] {
  const slugs = citedRecipes(row.justification);
  if (!slugs.length) return [];
  const context = join(dir, ".greenware", "context", "client");
  const read = readRecipesFile(join(context, RECIPES_FILE));
  if (!read.exists) return [];
  const where = 'plan.md "## Audiences"';
  if (read.problem) return [`${where}: ${label} cites a recipe, but the client's ${read.problem}. ${recipesWayOut(read.problem)}`];
  // Written by writeRecipesContext: the file isn't as gw signed it, so what it lacks says nothing about the client.
  const { problem: unsigned } = JSON.parse(readFileSync(join(context, RECIPES_FILE), "utf8")) as { problem?: string };
  const facts = readWorkspaceFacts(join(context, "workspace.json"));
  const errors: string[] = [];
  const known = read.recipes.filter((r) => r.status === "active").map((r) => `recipe ${RECIPE_KEY.exec(r.key)?.[2]} (${r.key})`);
  const ids = rowAudienceIds(row);
  const justification = row.justification.replace(/(\d),(?=\d{3}\b)/g, "$1");
  for (const slug of slugs) {
    const r = findRecipe(read.recipes, slug, role);
    if (!r && unsigned) {
      errors.push(`${where}: ${label} cites recipe ${slug}, which can't be looked up: the client's ${unsigned}. ${recipesWayOut(unsigned)}`);
      continue;
    }
    if (!r) {
      errors.push(`${where}: ${label} cites recipe ${slug}, which isn't one of this client's audience recipes (audiences.md${known.length ? `: ${known.join(", ")}` : ", which lists none active"}); cite one it lists, a std: key or candidate, or say why no candidate fits`);
      continue;
    }
    if (r.role !== role) {
      errors.push(`${where}: ${label} cites recipe ${slug}, a ${r.role} recipe (${r.key}); a ${role} row reuses a ${role} recipe`);
      continue;
    }
    const stale = r.status === "superseded" ? r.supersededWhy ?? "the saved audience changed" : recipeLive(r, facts).stale;
    if (stale) {
      errors.push(`${where}: ${label} cites recipe ${slug} (${r.key}), which is superseded: ${stale}. Don't reuse a stale cut: resolve the audience again (a candidate from audiences.json, or no candidate fits: <reason>)`);
      continue;
    }
    if (!ids.includes(r.audienceId)) {
      errors.push(`${where}: ${label} cites recipe ${slug}, whose saved audience is ${r.audienceId} (${r.name}); name it in the row as an existing audience, e.g. | ${role} | ${r.name} (${r.audienceId}) | ${r.key} | existing | ${r.countAt ?? "?"} | recipe ${slug} |`);
      continue;
    }
    if (row.key && row.key !== r.key) errors.push(`${where}: ${label} reuses recipe ${slug} under Key "${row.key}"; the recipe's cut keeps its key, ${r.key}`);
    const { liveCount } = recipeLive(r, facts);
    if (r.countAt !== null && liveCount !== null && countMoved(r.countAt, liveCount)) {
      const phrase = new RegExp(`\\bcount\\s+${r.countAt}\\s*(?:→|->)\\s*${liveCount}\\b`);
      if (!phrase.test(justification)) {
        errors.push(`${where}: ${label} reuses recipe ${slug}, whose count moved from ${r.countAt} (${r.countOn ?? "when recorded"}) to ${liveCount} now (${percent(r.countAt, liveCount)}). Reusing it is a decision: write "${countMovedPhrase(r.countAt, liveCount)}" in the Justification if this cut is still right, or pick another`);
      }
    }
  }
  return errors;
}

/**
 * The reviewed audiences Gate A adds for the recipes a plan reuses: each cited, active recipe whose saved audience the
 * row names becomes a prereqs.json-shaped entry (its id, Clay name, entity type, DSL and AST), unless prereqs.json
 * already reviews that id. Gate A then runs its DSL/AST proof and existing-filter equality check on it, as for any
 * reviewed audience: a saved filter that drifted from the recipe is shown and needs --update-audience. Throws when a
 * cited recipe is missing, superseded or untrusted.
 */
export function recipeReviewEntries(f: Factory, ref: PlayRef, prereqs: Prereqs, report?: (line: string) => void): Prereqs["audiences"] {
  const dir = playDir(f, ref);
  const planPath = join(dir, "plan.md");
  if (!existsSync(planPath)) return [];
  const rows = audienceTable(section(readFileSync(planPath, "utf8"), "## Audiences")).rows.filter((r) => citedRecipes(r.justification).length);
  if (!rows.length) return [];
  const read = recipesHere(f, ref.client);
  if (!read.exists) return [];
  if (read.problem) throw new FactoryError(`Gate A can't reuse the recipes the plan cites: ${read.problem}. Restore it from git (or delete it and replan without recipes). No prerequisites were created.`);
  const facts = readWorkspaceFacts(join(clientDir(f, ref.client), "workspace.json"));
  const reviewed = new Set(prereqs.audiences.map((a) => a.id).filter(Boolean));
  const entries: Prereqs["audiences"] = [];
  for (const row of rows) {
    const role = row.role.toLowerCase();
    const ids = rowAudienceIds(row);
    for (const slug of citedRecipes(row.justification)) {
      const r = findRecipe(read.recipes, slug, role);
      if (!r || r.role !== role) throw new FactoryError(`Gate A: the ${role} row "${row.audience.slice(0, 60)}" cites recipe ${slug}, which isn't one of ${ref.client}'s ${role} recipes now. Reject Gate A to replan. No prerequisites were created.`);
      if (r.status === "superseded") throw new FactoryError(`Gate A: recipe ${slug} (${r.key}) was superseded since Plan: ${r.supersededWhy ?? "the saved audience changed"}. Reject Gate A to replan the cut. No prerequisites were created.`);
      if (r.cutHash && ids.includes(r.audienceId)) throw new FactoryError(`Gate A can't review recipe ${slug} (${r.key}): its filter lists opt-outs, which ${RECIPES_FILE} leaves out, and the filter itself (.greenware/filters/${r.cutHash}.json) isn't on this machine. Run gw client refresh ${ref.client} to read it from Clay, copy .greenware/filters/ from the machine that recorded it, or reject Gate A to replan the cut. No prerequisites were created.`);
      if (!ids.includes(r.audienceId) || reviewed.has(r.audienceId) || entries.some((e) => e.id === r.audienceId)) continue;
      const { liveCount, countMoved: moved } = recipeLive(r, facts);
      report?.(`recipe ${r.key}: reviewing ${r.audienceId} (${r.name}) against the recipe's filter${r.dsl ? " and DSL" : ""}, recorded by ${r.play}${moved && r.countAt !== null && liveCount !== null ? `; ${countMovedPhrase(r.countAt, liveCount)} since then (${percent(r.countAt, liveCount)})` : ""}`);
      entries.push({
        id: r.audienceId,
        entityType: r.entityType,
        name: r.name,
        description: `recipe ${r.key}: ${r.why}`.slice(0, 500),
        role: r.role,
        key: r.key,
        ...(r.dsl ? { query: r.dsl } : {}),
        filter: r.filter,
      } as Prereqs["audiences"][number]);
    }
  }
  return entries;
}

/**
 * Why an audience the archive would remove must be kept: it is an active recipe's saved audience and another
 * unretired play of the client still runs on it or cites the recipe, or a signal watches it (a paused one too: a
 * person may resume it). Null when nothing does. `except` is the play doing the archiving.
 */
export function recipeAudienceKeep(f: Factory, clientId: string, audienceId: string, except?: PlayRef): string | null {
  const { recipes } = readRecipesFile(recipesPath(f, clientId));
  const recipe = recipes.find((r) => r.status === "active" && r.audienceId === audienceId);
  if (!recipe) return null;
  const me = except ? refString(except) : null;
  const usage = collectLocalAudienceUsage(f, clientId);
  const plays = new Set([...(usage.usedBy.get(audienceId) ?? [])].filter((label) => !me || (label !== me && !label.startsWith(`${me} `))));
  const slug = RECIPE_KEY.exec(recipe.key)?.[2];
  for (const other of playDirs(f, clientId)) {
    const name = refString(other);
    if (name === me || [...plays].some((p) => p === name || p.startsWith(`${name} `))) continue;
    try {
      if (loadPlay(f, other).status === "retired") continue;
    } catch {
      // An unreadable play is still checked: keeping an audience is the safe side.
    }
    const plan = join(playDir(f, other), "plan.md");
    if (!existsSync(plan)) continue;
    const cites = audienceTable(section(readFileSync(plan, "utf8"), "## Audiences")).rows.some((r) => citedRecipes(r.justification).some((c) => c === recipe.key || c === slug));
    if (cites) plays.add(`${name} (cites recipe ${slug})`);
  }
  const pins = new Set([...(usage.pinnedBy.get(audienceId)?.values() ?? [])]);
  const facts = readWorkspaceFacts(join(clientDir(f, clientId), "workspace.json"));
  for (const p of (facts?.audiences[recipe.entityType] ?? []).find((a) => a.id === audienceId)?.pinnedBy ?? []) pins.add(p);
  if (!plays.size && !pins.size) return null;
  const users = [...[...plays].sort().map((p) => `play ${p}`), ...[...pins].sort().map((s) => `signal ${s}`)];
  return `it is recipe ${recipe.key}'s saved audience, still used by ${users.join(", ")}; retire or replan ${users.length === 1 ? "it" : "them"} first (pause or delete a signal with gw action), or forget the recipe (gw client audience forget ${clientId} ${recipe.key}) if no play should reuse it`;
}
