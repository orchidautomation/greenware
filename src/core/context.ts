import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { CLAY_SKILLS, CLAY_SKILLS_PATH } from "../clay/official.ts";
import { KNOWLEDGE_DIR } from "../runner/prompt.ts";
import { snapshotBlueprints } from "./blueprints.ts";
import { CLIENT_FACTS_FILE, clientFactsMarkdown } from "./client-sheet.ts";
import { clayConfigHome, clientDir, type Factory, loadClient } from "./factory.ts";
import { writeAudienceMapContext } from "./audience-map.ts";
import { dropRecipesFor, RECIPES_FILE, writeRecipesContext } from "./audience-recipes.ts";
import { MEANINGS_FILE, meaningsSnapshot } from "./field-meanings.ts";
import { writeJson } from "./fsutil.ts";
import { APPROVED_FILE, ICP_STANDARD, knownIndustries, notAgreed, notAgreedResearch, notKnown, statedElsewhere, writeProfileContext } from "./icp.ts";
import { rulesOut } from "./icp-read.ts";
import { answersMarkdown, readAnswers } from "./requirements.ts";
import { goldIndex } from "./gold.ts";
import { playDir } from "./play.ts";
import { AUDIENCES_FILE, wholeTargets } from "./audience-resolution.ts";
import { holdsMarker } from "./private-data.ts";
import { APPROVALS_FILE } from "./sheet-approvals.ts";
import { withoutCount } from "./standards.ts";
import { readWorkspaceFacts, workspaceRulesMarkdown } from "./workspace.ts";
import type { PlayState } from "./schemas.ts";

export interface StageContextDirs {
  root: string;
  client: string;
  knowledge: string;
  claySkills: string;
  blueprints: string;
}

/** Client files a stage may never read: holdouts (Verify only), Clay credentials, the spend ledger. */
const CLIENT_EXCLUDE = new Set(["gold", ".clay", "ledger.jsonl", APPROVALS_FILE, MEANINGS_FILE]);

/** Onboarding proposals (CLAUDE.proposed.md, standards.proposed.json, …) wait for a person's review, so no stage may read them as client context. */
const PROPOSED = /\.proposed\./;

/** The top-level entry of the client folder that holds its Clay login, when the login lives inside it. */
function loginEntry(f: Factory, clientId: string, src: string): string | null {
  let home: string;
  try {
    home = realOrSelf(clayConfigHome(f, loadClient(f, clientId)));
  } catch {
    return null;
  }
  const rel = relative(realOrSelf(src), home);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) return null;
  return rel.split(sep)[0] ?? null;
}

function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/**
 * What a person approved on the client's sheet, as it stood when this play started: a running play never changes under
 * its agents because somebody approved a new one (ORCHID-763). CLAUDE.md is what every stage reads first, so the
 * snapshot's copy points there; the client's own file is left alone.
 */
function writeClientFacts(f: Factory, play: PlayState, client: string): void {
  // Also without a sheet: the field map alone says which field holds a customer.
  const meanings = meaningsSnapshot(f, play.client, play.createdAt);
  if (meanings) writeJson(join(client, MEANINGS_FILE), meanings);
  const facts = clientFactsMarkdown(f, play.client, play.createdAt);
  if (!facts) return;
  writeFileSync(join(client, CLIENT_FACTS_FILE), facts);
  const context = join(client, "CLAUDE.md");
  const note = `> A person reviewed this client's facts. Read \`${CLIENT_FACTS_FILE}\` next to this file first: it wins wherever this file says something else.\n\n`;
  writeFileSync(context, note + (existsSync(context) ? readFileSync(context, "utf8") : ""));
}

/** A heading over the client's profile: "ICP", "ICP (confirm)", "Ideal customer profile". Not one over what is out: "ICP exclusions". */
const PROFILE_HEADING = /^(?:(?:the|our|stated|current|working)\s+)?(?:icps?|ideal customers?(?: profiles?)?)\b/i;
/** Sections of the research brief written from the profile: a critique of it, and plays that target by it. */
const FROM_PROFILE = /^(?:icp critique|recommended plays)\b/i;
/** What stands in place of a section that states the profile, over what is kept of it. */
const OPEN = `Not known yet: the \`${ICP_STANDARD}\` standard says what that means for a play.`;
/** A text whose sections under such headings hold only what `keep` leaves of them. */
function withSections(text: string, gone: (heading: string) => boolean, keep: (section: string, heading: string) => string | null): string {
  const out: string[] = [];
  let over: { rank: number; title: string; lines: string[] } | null = null;
  const end = () => {
    if (over) out.push("", OPEN, "", ...((x) => (x === null ? [] : [x, ""]))(keep(over.lines.join("\n"), over.title)));
    over = null;
  };
  for (const line of text.split("\n")) {
    const [, marks, title] = /^\s{0,3}(#{1,6})\s+(.*?)\s*$/.exec(line) ?? [];
    if (marks && (!over || marks.length <= (over as { rank: number }).rank)) {
      end();
      out.push(line);
      if (gone(title!.replace(/[*_`]/g, ""))) over = { rank: marks.length, title: title!, lines: [] };
    } else (over ? (over as { lines: string[] }).lines : out).push(line);
  }
  end();
  return out.join("\n");
}

/**
 * While a person's "not known yet" is the customer profile, a play's copy holds no other one (ORCHID-745): not the one
 * approved before, not what an earlier play answered or saved an audience by, not the standard it was, and not
 * research's advice by it. The client's own words stay, all that gw doesn't read as a target, marked as not agreed: what
 * they rule out must reach the play. The client's own files are left alone.
 */
function withoutOldProfile(f: Factory, clientId: string, client: string): void {
  if (!notKnown(f, clientId)) return;
  const rewrite = (file: string, to: (text: string) => string) => existsSync(join(client, file)) && writeFileSync(join(client, file), to(readFileSync(join(client, file), "utf8")));
  rmSync(join(client, APPROVED_FILE), { force: true });
  dropRecipesFor(f, clientId, client, ICP_STANDARD);
  writeAudienceMapContext(f, clientId, client, ICP_STANDARD);
  for (const file of ["answers.jsonl", "standards-history.jsonl"]) rewrite(file, (text) => text.split("\n").filter((l) => !l.includes(`"${ICP_STANDARD}"`)).join("\n"));
  rewrite("answers.md", () => (({ answers, skipped }) => answersMarkdown(answers.filter((a) => a.key !== ICP_STANDARD), skipped))(readAnswers(f, clientId)));
  const industries = knownIndustries(f, clientId);
  rewrite("CLAUDE.md", (text) => withSections(text, (h) => PROFILE_HEADING.test(h) && !rulesOut(h), (section, title) => notAgreed(section, industries, "the client's file", title)));
  rewrite(join("research", "brief.md"), (text) => withSections(text, (h) => FROM_PROFILE.test(h) || (PROFILE_HEADING.test(h) && !rulesOut(h)), notAgreedResearch));
  const elsewhere = statedElsewhere(f, clientId);
  const context = join(client, "CLAUDE.md");
  if (elsewhere) writeFileSync(context, `${existsSync(context) ? `${readFileSync(context, "utf8").trimEnd()}\n\n` : ""}## What was said of the customer profile\n\n${OPEN}\n\n${elsewhere}\n`);
}

/**
 * Snapshot everything a stage may read into the play folder (.greenware/context/).
 * Plays become hermetic and auditable (the context each stage saw is on disk), interactive agents
 * need no extra directories (one folder-trust prompt, ever), and holdout data stays out of reach.
 */
export function prepareStageContext(f: Factory, play: PlayState, opts: { includeGold?: boolean; officialSkills?: string } = {}): StageContextDirs {
  const root = join(playDir(f, play), ".greenware", "context");
  const knowledge = join(root, "knowledge");
  const dirs = { root, client: join(root, "client"), knowledge, claySkills: join(knowledge, CLAY_SKILLS_PATH), blueprints: join(root, "blueprints") };
  rmSync(root, { recursive: true, force: true });
  mkdirSync(dirs.client, { recursive: true });
  const src = clientDir(f, play.client);
  // The client's Clay login may live under a custom folder (`--clay-config-home`); never copy it.
  const login = loginEntry(f, play.client, src);
  for (const name of readdirSync(src)) {
    // Holdouts are copied for the Verify stage only: the builder never sees them.
    if (CLIENT_EXCLUDE.has(name) && !(name === "gold" && opts.includeGold)) continue;
    if (login && name === login) continue;
    cpSync(join(src, name), join(dirs.client, name), { recursive: true, filter: (path) => !PROPOSED.test(basename(path)) });
  }
  writeJson(join(dirs.client, "gold-index.json"), { note: "The client's gold sets: names, entity types and record counts only. Holdout assertions name one as gold/<name>.jsonl; the rows are read by Verify alone.", sets: goldIndex(src) });
  // A stage compares filters, so it reads them as Clay has them. This folder is never committed.
  const facts = readWorkspaceFacts(join(src, "workspace.json"));
  if (facts && holdsMarker(readFileSync(join(src, "workspace.json"), "utf8"))) writeJson(join(dirs.client, "workspace.json"), facts);
  writeRecipesContext(f, play.client, join(dirs.client, RECIPES_FILE));
  writeAudienceMapContext(f, play.client, dirs.client);
  for (const file of ["standards.json", "standards.md", "standards-history.jsonl"].map((x) => join(dirs.client, x)).filter((x) => existsSync(x))) writeFileSync(file, withoutCount(readFileSync(file, "utf8")));
  writeProfileContext(dirs.client);
  const { whole } = play.stage === "research" ? { whole: null } : wholeTargets(playDir(f, play));
  if (whole) {
    mkdirSync(join(root, "research"), { recursive: true });
    writeJson(join(root, "research", AUDIENCES_FILE), whole);
  }
  withoutOldProfile(f, play.client, dirs.client);
  writeFileSync(join(dirs.client, "workspace-rules.md"), workspaceRulesMarkdown(facts, play.client));
  writeClientFacts(f, play, dirs.client);
  cpSync(KNOWLEDGE_DIR, dirs.knowledge, { recursive: true });
  const skills = opts.officialSkills ?? CLAY_SKILLS;
  if (existsSync(skills)) cpSync(skills, dirs.claySkills, {
    recursive: true,
    filter: (path) => {
      const entry = lstatSync(path);
      return entry.isDirectory() || (entry.isFile() && path.endsWith(".md"));
    },
  });
  // The package's blueprints plus the factory's own (factory wins on an id); blueprints/index.json records which.
  snapshotBlueprints(f.root, dirs.blueprints);
  return dirs;
}
