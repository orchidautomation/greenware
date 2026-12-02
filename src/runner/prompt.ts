import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { CLAY_SKILLS } from "../clay/official.ts";
import { PACKAGE_BLUEPRINTS_DIR, resolveBlueprints } from "../core/blueprints.ts";
import { clientDir, PACKAGE_ROOT } from "../core/factory.ts";
import type { Factory } from "../core/factory.ts";
import { stageDef } from "../core/pipeline.ts";
import { unsavedStandardsLists } from "../core/suppression.ts";
import { playDir } from "../core/play.ts";
import type { PlayState, StageId } from "../core/schemas.ts";
import { REQUIRED_HEADINGS } from "../core/validate.ts";

export const PROMPTS_DIR = join(PACKAGE_ROOT, "prompts", "stages");
export const KNOWLEDGE_DIR = join(PACKAGE_ROOT, "knowledge", "synthesis");

function headingsBlock(): string {
  return Object.entries(REQUIRED_HEADINGS)
    .map(([file, hs]) => `- ${file}: ${hs.join(" · ")}`)
    .join("\n");
}

/** Replace {{var}} placeholders. Unknown placeholders are an error so prompts can't silently drift. */
export function renderTemplate(text: string, vars: Record<string, string>): string {
  return text.replace(/\{\{(\w+)\}\}/g, (_, k: string) => {
    const v = vars[k];
    if (v === undefined) throw new Error(`Prompt placeholder {{${k}}} has no value`);
    return v;
  });
}

export interface PromptDirs {
  client: string;
  knowledge: string;
  claySkills: string;
  blueprints: string;
}

export function renderStagePrompt(
  f: Factory,
  play: PlayState,
  stage: StageId,
  previousErrors: string[],
  dirs: PromptDirs = { client: clientDir(f, play.client), knowledge: KNOWLEDGE_DIR, claySkills: CLAY_SKILLS, blueprints: PACKAGE_BLUEPRINTS_DIR },
): string {
  const def = stageDef(stage, play.deliverable);
  if (!def.prompt) throw new Error(`Stage ${stage} has no prompt`);
  const common = readFileSync(join(PROMPTS_DIR, "_common.md"), "utf8");
  const body = readFileSync(join(PROMPTS_DIR, def.prompt), "utf8");
  const blueprint = play.blueprint ? join(dirs.blueprints, play.blueprint, "blueprint.md") : "";
  const vars: Record<string, string> = {
    idea: play.idea,
    play: `${play.client}/${play.id}`,
    client: play.client,
    stage: def.title,
    playDir: playDir(f, play),
    clientDir: dirs.client,
    knowledgeDir: dirs.knowledge,
    claySkillsDir: dirs.claySkills,
    blueprintsDir: dirs.blueprints,
    blueprintFile: blueprint && existsSync(blueprint) ? blueprint : "(no blueprint matched yet)",
    blueprints: resolveBlueprints(f.root).map((b) => b.id).join(", ") || "(none)",
    maxQuestions: String(f.config.maxQuestionsPerRound),
    clarifyRound: String(play.clarifyRounds + 1),
    maxClarifyRounds: String(f.config.maxClarifyRounds),
    minRealRows: String(f.config.minRealRowsPerAssertion),
    maxNewFields: String(f.config.maxNewFieldsPerPlay),
    headings: headingsBlock(),
    clayClasses: def.clay.join(", ") || "none",
  };
  let prompt = `${renderTemplate(common, vars)}\n\n${renderTemplate(body, vars)}`;
  if (play.goLive === "applying" && stage === "build") {
    prompt += `\n\n## This is the go-live pass\n\nAudit passed. Apply exactly the edits in \`golive.md\` (repeated in the newest \`feedback/golive-*.md\`) to the existing draft, read back every node you change with \`nodes get\`, update build.md's Built section, and stop. Change nothing else. Run no node tests: the draft is in production mode and \`gw clay\` refuses them (\`go_live_no_spend\`).\n`;
  }
  if (play.goLive === "applying" && stage === "verify") {
    prompt += `\n\n## This is the go-live read-back\n\nBuild just applied the plan's go-live edits (\`golive.md\`). Read back that each one is in the draft and that nothing else changed (compare with the previous snapshot). **Run no test runs and no node tests:** the draft is now in production mode, and \`gw clay\` refuses them, and test-data seeding too (\`go_live_no_spend\`). Carry earlier verdicts forward unless a go-live edit affects them.\n`;
  }
  if (stage === "clarify") {
    const unsaved = unsavedStandardsLists(f, play.client, dirs.client);
    if (unsaved.length) {
      prompt += `\n\n## Suppression lists the standards name that aren't saved yet\n\nThis client's standards require ${unsaved.map((n) => `\`suppression/${n}\``).join(", ")}, and its Clay plan has no Audiences, so Plan can only apply lists saved with \`gw client suppression ${play.client} <name> --csv <file>\`. None of these is saved. Ask one P0 human question that names them and asks the person to save each now (the command is above) or say which to leave out, so Plan doesn't stop on them later. Don't assume them.\n`;
    }
  }
  if (previousErrors.length) {
    prompt += `\n\n## Your previous attempt failed validation\n\nFix every item, then stop:\n${previousErrors.map((e) => `- ${e}`).join("\n")}\n`;
  }
  return prompt;
}
