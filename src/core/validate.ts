import { existsSync, readFileSync } from "node:fs";
import { validateRequirements } from "./requirements.ts";
import { checkStandards } from "./standards.ts";
import { join } from "node:path";
import type { z } from "zod";
import { AuditRecord, Breakdown, BuildRecord, Contract, type FactoryConfig, Prereqs, QuestionsFile, SnapshotRecord, type StageId, Verification } from "./schemas.ts";

/** Headings each markdown artifact must contain. Prompts tell agents these exact headings. */
export const REQUIRED_HEADINGS: Record<string, string[]> = {
  "breakdown.md": ["## Job", "## Trigger", "## Inputs", "## Decisions", "## Outputs", "## Destinations", "## Unknowns", "## Blueprint match"],
  "research.md": ["## Client context", "## Existing data", "## Workspace catalog", "## Prior builds", "## Corpus notes", "## Risks"],
  "spec.md": ["## Goal", "## Scope", "## Acceptance criteria", "## Out of scope", "## Assumptions"],
  "plan.md": ["## Blueprint", "## Audiences", "## Function reuse", "## Primitives", "## Graph", "## Gates", "## Cost estimate", "## Risks", "## Build steps"],
  "build.md": ["## Built", "## Deviations from plan", "## Open issues"],
  "verification.md": ["## Summary", "## Assertions", "## Real records tested", "## Cost observed", "## Fix list"],
  "audit.md": ["## Credits", "## Simplify", "## Prompts", "## Style", "## Verdict"],
  "deliverables/README.md": ["## What it does", "## How it works", "## Cost", "## Runbook", "## How to change it"],
};

function checkHeadings(dir: string, file: string, errors: string[]): void {
  const path = join(dir, file);
  if (!existsSync(path)) {
    errors.push(`${file} is missing`);
    return;
  }
  const text = readFileSync(path, "utf8");
  for (const h of REQUIRED_HEADINGS[file] ?? []) {
    const re = new RegExp(`^${h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m");
    if (!re.test(text)) errors.push(`${file} is missing the heading "${h}"`);
  }
}

function checkJson<S extends z.ZodType>(dir: string, file: string, schema: S, errors: string[]): z.infer<S> | null {
  const path = join(dir, file);
  if (!existsSync(path)) {
    errors.push(`${file} is missing`);
    return null;
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (e) {
    errors.push(`${file} is not valid JSON: ${(e as Error).message}`);
    return null;
  }
  const r = schema.safeParse(raw);
  if (!r.success) {
    for (const issue of r.error.issues) errors.push(`${file}: ${issue.path.join(".") || "(root)"}: ${issue.message}`);
    return null;
  }
  return r.data;
}

/**
 * Plans name the client functions they reuse in `## Function reuse`. When the play's context holds the
 * client's function catalog, every function id there must exist in it: no invented ids.
 */
function checkFunctionReuse(dir: string, errors: string[]): void {
  const plan = join(dir, "plan.md");
  const catalogFile = join(dir, ".greenware", "context", "client", "functions.json");
  if (!existsSync(plan) || !existsSync(catalogFile)) return;
  let known: Set<string>;
  try {
    const cat = JSON.parse(readFileSync(catalogFile, "utf8")) as { functions?: Array<{ id: string }> };
    known = new Set((cat.functions ?? []).map((x) => x.id));
  } catch {
    return;
  }
  const body = section(readFileSync(plan, "utf8"), "## Function reuse");
  for (const id of new Set([...body.matchAll(/\b(?:function:)?(t_[A-Za-z0-9]{6,})\b/g)].map((m) => m[1]!))) {
    if (!known.has(id)) errors.push(`plan.md: "## Function reuse" names ${id}, which is not in the client's function catalog (functions.json)`);
  }
}

export const AUDIENCE_ROLES = ["source", "suppression", "staging", "held", "output"] as const;
/** How an audience comes to exist (prompts/stages/plan.md): reuse it, filter CRM data into it, or Clay Search. */
export const AUDIENCE_ORIGINS = ["existing", "new", "net-new"] as const;

/** The origin kind an Origin cell leads with, ignoring markdown emphasis; null when it names none. */
export function audienceOrigin(cell: string): (typeof AUDIENCE_ORIGINS)[number] | null {
  const m = /^[\s`*_]*(net[\s-]?new|existing|new)\b/i.exec(cell);
  if (!m) return null;
  const word = m[1]!.toLowerCase();
  return word === "existing" ? "existing" : word === "new" ? "new" : "net-new";
}

/**
 * Plans declare the audiences they run on in `## Audiences`: role, audience, origin, expected count.
 * Existing audiences (audseg_ ids) must exist in the client's workspace snapshot; a net-new origin (Clay
 * Search) must say why the CRM doesn't already hold the cut.
 */
function checkAudiencePlan(dir: string, errors: string[]): void {
  const plan = join(dir, "plan.md");
  if (!existsSync(plan)) return;
  const body = section(readFileSync(plan, "utf8"), "## Audiences");
  if (!body) return; // the heading check reports a missing section
  const rows = body.split("\n").filter((l) => /^\|/.test(l.trim()) && !/^\|\s*-/.test(l.trim()) && !/^\|\s*role\s*\|/i.test(l.trim()));
  if (!rows.length) {
    errors.push('plan.md "## Audiences" needs a table: Role | Audience | Origin | Expected count');
    return;
  }
  let known: Set<string> | null = null;
  const ws = join(dir, ".greenware", "context", "client", "workspace.json");
  if (existsSync(ws)) {
    try {
      const w = JSON.parse(readFileSync(ws, "utf8")) as { audiences?: Record<string, Array<{ id: string }>>; audiencesAvailable?: boolean };
      // A plan without Audiences leaves the list empty because it couldn't be read: there is nothing to check ids against.
      if (w.audiencesAvailable !== false) {
        known = new Set(Object.values(w.audiences ?? {}).flatMap((a) => a.map((x) => x.id)));
        const res = join(dir, ".greenware", "context", "client", "resources.json");
        if (existsSync(res)) for (const r of (JSON.parse(readFileSync(res, "utf8")) as { resources?: Array<{ id: string }> }).resources ?? []) known.add(r.id);
      }
    } catch {
      known = null;
    }
  }
  if (!rows.some((r) => /\|\s*source\s*\|/i.test(r))) errors.push('plan.md "## Audiences" has no source audience (what the workflow runs on)');
  for (const row of rows) {
    // Markdown escapes a literal pipe inside a cell as "\\|".
    const cells = row.split(/(?<!\\)\|/).slice(1, -1).map((c) => c.trim().replace(/\\\|/g, "|"));
    const [role, audience = "", origin = ""] = cells;
    if (!AUDIENCE_ROLES.includes((role ?? "").toLowerCase() as (typeof AUDIENCE_ROLES)[number])) {
      errors.push(`plan.md "## Audiences": role "${role}" must be one of ${AUDIENCE_ROLES.join(", ")}`);
    }
    for (const id of audience.match(/audseg_[A-Za-z0-9]+/g) ?? []) {
      if (known && !known.has(id)) errors.push(`plan.md "## Audiences" names ${id}, which isn't in the workspace (workspace.json) or the factory's resources`);
    }
    // The Origin cell leads with its kind; the rest is free prose ("saved in Research", "no Clay Search needed").
    const kind = audienceOrigin(origin);
    if (!kind) {
      errors.push(`plan.md "## Audiences": the origin of "${audience}" must start with ${AUDIENCE_ORIGINS.join(", ")} (got "${origin.slice(0, 40)}")`);
    } else if (kind === "net-new" && !/because|why|not in|no crm|isn't in|doesn't/i.test(cells.slice(2).join(" "))) {
      errors.push(`plan.md "## Audiences": the net-new row "${audience}" needs a reason the CRM doesn't already hold it (Audiences → Search escalation)`);
    }
  }
}

/** Validate a stage's artifacts. Returns human-readable errors; empty means valid. Deterministic by design. */
export function validateStage(stage: StageId, dir: string, config: FactoryConfig): string[] {
  const errors: string[] = [];
  switch (stage) {
    case "decompose":
      checkHeadings(dir, "breakdown.md", errors);
      checkJson(dir, "breakdown.json", Breakdown, errors);
      break;
    case "clarify": {
      const q = checkJson(dir, "questions.json", QuestionsFile, errors);
      if (q) {
        const ids = q.questions.map((x) => x.id);
        if (new Set(ids).size !== ids.length) errors.push("questions.json: question ids must be unique");
        const human = q.questions.filter((x) => x.source === "human" && x.status === "open");
        if (human.length > config.maxQuestionsPerRound) {
          errors.push(`questions.json: ${human.length} open human questions; the limit per round is ${config.maxQuestionsPerRound}. Keep only what blocks the plan; assume the rest with defaults.`);
        }
        for (const x of q.questions) {
          if (x.source === "auto" && x.status === "open") errors.push(`questions.json: ${x.id} is source=auto but still open; answer it or mark it human`);
          if (x.status !== "open" && !x.answer) errors.push(`questions.json: ${x.id} is ${x.status} but has no answer`);
        }
      }
      break;
    }
    case "research":
      checkHeadings(dir, "research.md", errors);
      errors.push(...validateRequirements(dir));
      break;
    case "spec": {
      checkHeadings(dir, "spec.md", errors);
      const c = checkJson(dir, "contract.json", Contract, errors);
      if (c) {
        const ids = c.assertions.map((a) => a.id);
        if (new Set(ids).size !== ids.length) errors.push("contract.json: assertion ids must be unique");
        if (c.assertions.some((a) => a.status !== "pending")) errors.push("contract.json: every assertion must start as pending; only Verify may change status");
        if (!c.assertions.some((a) => a.kind === "holdout")) errors.push("contract.json: at least one holdout assertion is required");
      }
      break;
    }
    case "plan": {
      checkHeadings(dir, "plan.md", errors);
      checkFunctionReuse(dir, errors);
      checkAudiencePlan(dir, errors);
      checkJson(dir, "prereqs.json", Prereqs, errors);
      if (existsSync(join(dir, "plan.md"))) errors.push(...checkStandards(dir, readFileSync(join(dir, "plan.md"), "utf8"), section));
      const mmd = join(dir, "workflow.mmd");
      if (!existsSync(mmd)) errors.push("workflow.mmd is missing");
      else if (!/^\s*(flowchart|graph)\s+(LR|TD|TB|RL|BT)\b/m.test(readFileSync(mmd, "utf8"))) {
        errors.push("workflow.mmd must start with a Mermaid `flowchart LR` (or TD) declaration");
      }
      break;
    }
    case "build":
      checkHeadings(dir, "build.md", errors);
      checkJson(dir, "build.json", BuildRecord, errors);
      break;
    case "verify": {
      checkHeadings(dir, "verification.md", errors);
      const v = checkJson(dir, "verification.json", Verification, errors);
      const c = checkJson(dir, "contract.json", Contract, errors);
      const snap = checkJson(dir, "snapshot.json", SnapshotRecord, errors);
      if (v && c) {
        const ids = new Set(c.assertions.map((a) => a.id));
        for (const a of c.assertions) if (!v.verdicts.some((x) => x.id === a.id)) errors.push(`verification.json: no verdict for contract assertion ${a.id}`);
        for (const x of v.verdicts) if (!ids.has(x.id)) errors.push(`verification.json: ${x.id} is not in the contract`);
        for (const x of v.verdicts) if (x.status === "failed" && !x.fix) errors.push(`verification.json: failed ${x.id} needs a fix for the builder`);
      }
      if (v && snap && v.snapshotId !== snap.snapshotId) {
        errors.push(`verification.json: verified snapshot ${v.snapshotId}, but the draft under review is ${snap.snapshotId}`);
      }
      break;
    }
    case "audit":
      checkHeadings(dir, "audit.md", errors);
      checkJson(dir, "audit.json", AuditRecord, errors);
      break;
    case "document": {
      checkHeadings(dir, "deliverables/README.md", errors);
      if (!existsSync(join(dir, "deliverables", "workflow.mmd"))) errors.push("deliverables/workflow.mmd is missing");
      break;
    }
    default:
      errors.push(`no validator for stage ${stage}`);
  }
  return errors;
}

/** Onboarding outputs (gw client research): the client context file and the research brief. */
export const ONBOARD_HEADINGS: Record<string, string[]> = {
  "CLAUDE.md": ["## Company", "## ICP", "## Personas", "## Systems", "## Suppression", "## Existing work in this workspace", "## Budget", "## Sources"],
  "brief.md": ["## Summary", "## Positioning", "## ICP critique", "## Signals", "## Competitors and alternatives", "## Recommended plays", "## Kickoff questions", "## Sources"],
};

/** Body text under one "## " heading (empty when the heading is absent). */
function section(text: string, heading: string): string {
  const lines = text.split("\n");
  const i = lines.findIndex((l) => l.trim() === heading);
  if (i < 0) return "";
  const end = lines.findIndex((l, j) => j > i && /^## /.test(l));
  return lines.slice(i + 1, end < 0 ? undefined : end).join("\n").trim();
}

export function validateOnboarding(dir: string): string[] {
  const errors: string[] = [];
  for (const file of Object.keys(ONBOARD_HEADINGS)) {
    const before = errors.length;
    const path = join(dir, file);
    if (!existsSync(path)) {
      errors.push(`${file} is missing`);
      continue;
    }
    const text = readFileSync(path, "utf8");
    for (const h of ONBOARD_HEADINGS[file]!) {
      const re = new RegExp(`^${h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m");
      if (!re.test(text)) errors.push(`${file} is missing the heading "${h}"`);
    }
    if (errors.length > before) continue;
    for (const h of ONBOARD_HEADINGS[file]!) {
      if (!section(text, h)) errors.push(`${file}: "${h}" is empty (write "unknown" and why, never leave it blank)`);
    }
    if (!/https?:\/\/|clay /.test(section(text, "## Sources"))) errors.push(`${file}: "## Sources" must cite at least one URL or Clay command`);
    // Template lines like "- CRM:" with nothing after them are unfilled.
    const lines = text.split("\n");
    const blank = lines.filter((l, i) => /^\s*- [^:]{1,60}:\s*$/.test(l) && !/^\s+([-*]|\d+\.)\s/.test(lines[i + 1] ?? ""));
    if (blank.length) errors.push(`${file} has unfilled template lines: ${blank.map((l) => l.trim()).join(", ")}`);
  }
  return errors;
}
