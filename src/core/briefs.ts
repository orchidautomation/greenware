/**
 * Role briefs for a published play (ORCHID-279): one short document per reader at the client, each opening
 * with an ASCII flow at that reader's level, written by Document at publish under deliverables/briefs/.
 *
 * Shared contract for the parallel lanes: the briefs lane implements briefInputs() and staleBriefs(); the inbox
 * lane turns staleBriefs() into "stale" items. Keep these signatures stable.
 *
 * Freshness: after Document passes, the engine stamps each brief with the inputs it was written from
 * (stampBriefs). A brief is stale when one of those inputs changes. `gw brief --refresh` regenerates a brief
 * deterministically from the play's current files (renderBrief), with no agent, and stamps it again.
 */
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { currentDecisions } from "./decisions.ts";
import { type Factory, FactoryError } from "./factory.ts";
import { sha256, writeAtomic } from "./fsutil.ts";
import { measuredLine } from "./credits.ts";
import { playDir, refString } from "./play.ts";
import { keptOutIn } from "./saved-view.ts";
import type { PlayState } from "./schemas.ts";
import { loadStandards } from "./standards.ts";

/** The readers a play gets a brief for, in the order they're listed. The ops runbook stays deliverables/README.md. */
export const BRIEF_ROLES = ["decision-maker", "crm-admin", "reps"] as const;
export type BriefRole = (typeof BRIEF_ROLES)[number];

/**
 * What a brief was written from. A brief is stale when any of these differ from the play's current inputs:
 * the published workflow version, the client's standards and decisions, or the plan.
 */
export interface BriefInputs {
  publishedSnapshotId: string | null;
  standardsVersion: string;
  decisionsVersion: string;
  planHash: string;
}

/** Who each brief is for, in words for the person choosing one. */
export const BRIEF_READERS: Record<BriefRole, string> = {
  "decision-maker": "the exec or buyer",
  "crm-admin": "the Salesforce or HubSpot admin",
  reps: "the BDRs, SDRs and AEs",
};

/** The headings each brief must have, in order. The Document prompt names these exact headings. */
export const BRIEF_HEADINGS: Record<BriefRole, string[]> = {
  "decision-maker": ["## The outcome", "## Who benefits", "## Cost", "## Risks and safeguards", "## What changes for the team", "## How we'll measure success"],
  "crm-admin": ["## Objects and fields", "## Created vs updated", "## Sync direction and frequency", "## Permissions needed", "## Pause or roll back", "## Data retention"],
  reps: ["## What lands in your queue", "## What you do with it", "## Example", "## Never do", "## Who to ask"],
};

/** About one page. The CRM admin brief has no cap: it is as long as the fields it lists. */
export const BRIEF_MAX_WORDS: Partial<Record<BriefRole, number>> = { "decision-maker": 500, reps: 450 };

export function briefPath(dir: string, role: BriefRole): string {
  return join(dir, "deliverables", "briefs", `${role}.md`);
}

export function isBriefRole(s: string): s is BriefRole {
  return (BRIEF_ROLES as readonly string[]).includes(s);
}

const STAMP = /^<!-- greenware:brief-inputs (\{.*\}) -->[ \t]*\r?\n?/m;
const short = (parts: string[]) => sha256(parts).slice(0, 12);
const read = (path: string) => (existsSync(path) ? readFileSync(path, "utf8") : null);

function readJsonLoose(path: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The play's current inputs, for stamping a new brief and for comparing old ones. Null for plays that get no briefs (anything but a workflow). */
export function briefInputs(f: Factory, play: PlayState): BriefInputs | null {
  if (play.deliverable !== "workflow") return null;
  const dir = playDir(f, play);
  const published = readJsonLoose(join(dir, "published.json"));
  const standards = loadStandards(f, play.client).map((s) => `${s.key}@${s.version}`).sort();
  const decisions = currentDecisions(f, play.client).map((d) => `${d.key}=${d.value}`);
  return {
    publishedSnapshotId: typeof published?.publishedSnapshotId === "string" ? published.publishedSnapshotId : null,
    standardsVersion: standards.length ? short(standards) : "none",
    decisionsVersion: decisions.length ? short(decisions) : "none",
    planHash: short([read(join(dir, "plan.md")) ?? ""]),
  };
}

const Stamp = z.object({ publishedSnapshotId: z.string().nullable(), standardsVersion: z.string(), decisionsVersion: z.string(), planHash: z.string() });

/** The inputs a brief's text says it was written from, or null when it carries no (readable) stamp. */
export function readStamp(text: string): BriefInputs | null {
  const m = STAMP.exec(text);
  if (!m) return null;
  try {
    const r = Stamp.safeParse(JSON.parse(m[1]!));
    return r.success ? r.data : null;
  } catch {
    return null;
  }
}

/** The text with its stamp replaced: right after the title line when there is one, else first. */
export function withStamp(text: string, inputs: BriefInputs): string {
  const line = `<!-- greenware:brief-inputs ${JSON.stringify(inputs)} -->\n`;
  const body = text.replace(STAMP, "");
  const m = /^# .*\r?\n/.exec(body);
  return m ? body.slice(0, m[0].length) + line + body.slice(m[0].length) : line + body;
}

/** Stamp every brief the play has with its current inputs (the engine calls this once Document passes). Returns the roles stamped. */
export function stampBriefs(f: Factory, play: PlayState): BriefRole[] {
  const inputs = briefInputs(f, play);
  if (!inputs) return [];
  const dir = playDir(f, play);
  return BRIEF_ROLES.filter((role) => {
    const text = read(briefPath(dir, role));
    if (text === null) return false;
    writeAtomic(briefPath(dir, role), withStamp(text, inputs));
    return true;
  });
}

/** The roles whose brief is out of date (an input changed since it was written), with what changed. A brief with no stamp counts every input as changed; a play without briefs has nothing stale. */
export function staleBriefs(f: Factory, play: PlayState): Array<{ role: BriefRole; changed: Array<keyof BriefInputs> }> {
  const now = briefInputs(f, play);
  if (!now) return [];
  const dir = playDir(f, play);
  const keys = Object.keys(now) as Array<keyof BriefInputs>;
  const out: Array<{ role: BriefRole; changed: Array<keyof BriefInputs> }> = [];
  for (const role of BRIEF_ROLES) {
    const text = read(briefPath(dir, role));
    if (text === null) continue;
    const was = readStamp(text);
    const changed = was ? keys.filter((k) => was[k] !== now[k]) : keys;
    if (changed.length) out.push({ role, changed });
  }
  return out;
}

/** Plain words for a changed input, for "stale" lines. */
export const INPUT_WORDS: Record<keyof BriefInputs, string> = {
  publishedSnapshotId: "the published version",
  standardsVersion: "the client's standards",
  decisionsVersion: "the client's decisions",
  planHash: "the plan",
};

// ---------------------------------------------------------------------------------------------------------
// Validation (the Document stage's brief checks; deterministic, called from validate.ts)

/** Body text under one "## " heading (empty when the heading is absent). */
function section(text: string, heading: string): string {
  const lines = text.split("\n");
  const i = lines.findIndex((l) => l.trim() === heading);
  if (i < 0) return "";
  const end = lines.findIndex((l, j) => j > i && /^## /.test(l));
  return lines.slice(i + 1, end < 0 ? undefined : end).join("\n").trim();
}

/** The first fenced block before the first "## " heading: the brief's flow picture. */
export function flowBlock(text: string): string | null {
  const head = text.split(/^## /m)[0] ?? "";
  const m = /^```[^\n]*\n([\s\S]*?)^```/m.exec(head);
  return m ? m[1]! : null;
}

/** The words a reader reads as prose: the stamp, the headings and the flow picture every brief must carry don't count. */
function proseWords(text: string): number {
  const body = text.replace(STAMP, "");
  const head = body.split(/^## /m)[0] ?? "";
  const prose = body.slice(head.length);
  return `${head.replace(/^```[^\n]*\n[\s\S]*?^```[^\n]*$/m, "")}${prose}`.replace(/^#{1,6}\s.*$/gm, "").split(/\s+/).filter(Boolean).length;
}

/** A flow fits an 80-column terminal. */
export const FLOW_WIDTH = 80;
const ARROW = /[▶▼◀▲→↓←↑]|-->|──>|->/;

/** Field names the plan writes (prereqs.json), as the admin must see them. */
function plannedFields(dir: string): Array<{ entityType: string; name: string; dataType: string; purpose: string }> {
  const p = readJsonLoose(join(dir, "prereqs.json"));
  const fields = Array.isArray(p?.fields) ? (p.fields as Array<Record<string, unknown>>) : [];
  return fields.flatMap((x) =>
    typeof x.name === "string" ? [{ entityType: String(x.entityType ?? "companies"), name: x.name, dataType: String(x.dataType ?? "text"), purpose: String(x.purpose ?? "") }] : [],
  );
}

/** Errors in deliverables/briefs/: each brief exists, has its headings with text, opens with a flow, fits its length, and the admin brief names every field the plan writes. */
export function validateBriefs(dir: string): string[] {
  const errors: string[] = [];
  for (const role of BRIEF_ROLES) {
    const file = `deliverables/briefs/${role}.md`;
    const text = read(briefPath(dir, role));
    if (text === null) {
      errors.push(`${file} is missing (the brief for ${BRIEF_READERS[role]})`);
      continue;
    }
    for (const h of BRIEF_HEADINGS[role]) {
      const re = new RegExp(`^${h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "m");
      if (!re.test(text)) errors.push(`${file} is missing the heading "${h}"`);
      else if (!section(text, h)) errors.push(`${file}: "${h}" is empty (write "none" and why, never leave it blank)`);
    }
    const flow = flowBlock(text);
    if (flow === null) errors.push(`${file} must open with its flow: a fenced ASCII block before the first "## " heading`);
    else if (!ARROW.test(flow) || flow.trim().split("\n").length < 3) errors.push(`${file}: the flow block must draw the flow (at least three lines, with arrows such as │ ▼ ──▶)`);
    else {
      const wide = flow.split("\n").findIndex((l) => [...l].length > FLOW_WIDTH);
      if (wide >= 0) errors.push(`${file}: flow line ${wide + 1} is ${[...flow.split("\n")[wide]!].length} characters; keep the flow within ${FLOW_WIDTH} columns so it fits a terminal`);
    }
    const cap = BRIEF_MAX_WORDS[role];
    const words = proseWords(text);
    if (cap && words > cap) errors.push(`${file} is ${words} words, headings and flow picture not counted; keep it to about one page (${cap} words at most)`);
    if (role === "crm-admin") {
      for (const f of plannedFields(dir)) if (!text.includes(f.name)) errors.push(`${file} must name every field the plan writes, exactly: "${f.name}" (${f.entityType}, ${f.dataType}) is missing`);
    }
  }
  return errors;
}

// ---------------------------------------------------------------------------------------------------------
// The flow picture, from the Mermaid graph

interface Graph {
  nodes: Map<string, string>;
  edges: Array<{ from: string; to: string; label: string }>;
}

const SHAPES: Array<[string, string]> = [["([", "])"], ["[[", "]]"], ["((", "))"], ["{{", "}}"], ["[(", ")]"], ["[", "]"], ["(", ")"], ["{", "}"], [">", "]"]];

function parseNode(raw: string, g: Graph): string | null {
  const m = /^([A-Za-z0-9_]+)\s*(.*)$/.exec(raw.trim());
  if (!m) return null;
  const [, id, rest] = m as unknown as [string, string, string];
  if (rest) {
    const shape = SHAPES.find(([o, c]) => rest.startsWith(o) && rest.endsWith(c));
    const label = shape ? rest.slice(shape[0].length, rest.length - shape[1].length) : rest;
    g.nodes.set(id, label.trim().replace(/^"(.*)"$/, "$1").replace(/<br\s*\/?>/g, " "));
  } else if (!g.nodes.has(id)) g.nodes.set(id, id);
  return id;
}

/** A Mermaid flowchart's nodes and edges (the subset Greenware's graphs use). */
export function parseMermaid(text: string): Graph {
  const g: Graph = { nodes: new Map(), edges: [] };
  for (const line of text.split("\n")) {
    const l = line.replace(/%%.*$/, "").trim();
    if (!l || /^(flowchart|graph|subgraph|end|classDef|class|style|linkStyle|click)\b/.test(l)) continue;
    const parts = l.split(/\s*(--\s+[^-][^>]*?\s+-->|-->\|[^|]*\||-\.->|==>|-->)\s*/);
    let prev: string | null = parseNode(parts[0]!, g);
    for (let i = 1; i + 1 < parts.length; i += 2) {
      const arrow = parts[i]!;
      const label = /\|([^|]*)\|/.exec(arrow)?.[1] ?? /^--\s+(.*?)\s+-->$/.exec(arrow)?.[1] ?? "";
      const next = parseNode(parts[i + 1]!, g);
      if (prev && next) g.edges.push({ from: prev, to: next, label: label.trim() });
      prev = next;
    }
  }
  return g;
}

/** Bookkeeping nodes a reader never needs: run outputs, ledger switches, glue code. */
const NOISE = /^(run output|live ledger\??|code:\s*(union|dedupe|review card)|union|dedupe)/i;
const OFF_PATH = /^(default|no|reject|rejected|fail|else|otherwise|skip)/i;

/** The main path: the longest walk from a start node, preferring edges that aren't the default/reject route. */
function trunk(g: Graph): string[] {
  const incoming = new Set(g.edges.map((e) => e.to));
  const starts = [...g.nodes.keys()].filter((n) => !incoming.has(n));
  const memo = new Map<string, string[]>();
  const walk = (n: string, seen: Set<string>): string[] => {
    if (memo.has(n)) return memo.get(n)!;
    let best: string[] = [];
    let bestScore = -1;
    for (const e of g.edges.filter((x) => x.from === n && !seen.has(x.to))) {
      const path = walk(e.to, new Set([...seen, e.to]));
      const score = path.length * 2 + (OFF_PATH.test(e.label) ? 0 : 1);
      if (score > bestScore) [best, bestScore] = [path, score];
    }
    const out = [n, ...best];
    memo.set(n, out);
    return out;
  };
  return starts.map((s) => walk(s, new Set([s]))).sort((a, b) => b.length - a.length)[0] ?? [];
}

function plainLabel(label: string): string {
  const saved = /^Write to Audiences:\s*(\S+)/i.exec(label);
  if (saved) return `Saved to a list in Clay (${saved[1]})`;
  return label
    .replace(/^(Tool|Code|Conditional)\s*(\([^)]*\))?:\s*/i, "")
    .replace(/\s+x\d+$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

/** What a decision maker should see when only a few boxes fit: the core action, then the safeguards. */
function weight(raw: string, i: number): number {
  if (/^code\b/i.test(raw)) return -1;
  if (i === 0) return 3;
  if (/suppress|exclu|fit|score|qualif|icp/i.test(raw)) return 2;
  if (/approv|review|pending|held/i.test(raw)) return 1;
  return 0;
}

/** Keep at most `n` boxes: the first, the last, and the middle ones that matter most (see weight), in order. */
function sample<T extends { raw: string }>(xs: T[], n: number): T[] {
  if (xs.length <= n) return xs;
  const middle = xs.slice(1, -1).map((x, i) => ({ x, i, score: weight(x.raw, i) }));
  const kept = new Set([...middle].sort((a, b) => b.score - a.score || a.i - b.i).slice(0, n - 2).map((m) => m.i));
  return [xs[0]!, ...middle.filter((m) => kept.has(m.i)).map((m) => m.x), xs.at(-1)!];
}

/** A vertical box-and-arrow picture, each box one line, with optional side notes (`╰─ otherwise: …`). */
function drawFlow(steps: Array<{ text: string; side?: string[] }>): string {
  const out: string[] = [];
  const fit = (l: string) => ([...l].length > FLOW_WIDTH ? `${[...l].slice(0, FLOW_WIDTH - 1).join("")}…` : l);
  steps.forEach((s, i) => {
    out.push(fit(` ${s.text}`));
    for (const note of s.side ?? []) out.push(fit(`   ╰─ ${note}`));
    if (i < steps.length - 1) out.push("     │", "     ▼");
  });
  return out.join("\n");
}

interface PlayFacts {
  dir: string;
  graph: Graph;
  trigger: string | null;
  destinations: string[];
  fields: ReturnType<typeof plannedFields>;
  audiences: Array<{ name: string; role: string; entityType: string; filter: string | null }>;
  tables: string[];
}

function facts(f: Factory, play: PlayState): PlayFacts {
  const dir = playDir(f, play);
  // The built graph once there is one; the plan's graph before that.
  const mmd = [join(dir, "workflow.built.mmd"), join(dir, "deliverables", "workflow.mmd"), join(dir, "workflow.mmd")].map(read).find((t) => t !== null) ?? "";
  const breakdown = readJsonLoose(join(dir, "breakdown.json"));
  const prereqs = readJsonLoose(join(dir, "prereqs.json"));
  const audiences = (Array.isArray(prereqs?.audiences) ? (prereqs.audiences as Array<Record<string, unknown>>) : []).map((a) => ({
    name: String(a.name ?? ""),
    role: String(a.role ?? ""),
    entityType: String(a.entityType ?? "companies"),
    filter: typeof a.filter === "string" ? a.filter : null,
  }));
  const tables = (Array.isArray(prereqs?.existingTables) ? prereqs.existingTables : []).filter((x): x is string => typeof x === "string");
  return {
    dir,
    graph: parseMermaid(mmd),
    trigger: typeof breakdown?.trigger === "string" ? breakdown.trigger : null,
    destinations: Array.isArray(breakdown?.destinations) ? (breakdown.destinations as unknown[]).map(String) : [],
    fields: plannedFields(dir),
    audiences,
    tables,
  };
}

const REVIEW = /review|approv|pending|held|queue|task|rep\b|\bAE\b|owner|assign/i;

/** The flow at one reader's level: 4-5 boxes for the decision maker, objects and fields for the admin, just their part for reps. */
export function renderFlow(f: Factory, play: PlayState, role: BriefRole): string {
  const x = facts(f, play);
  const path = trunk(x.graph).filter((id) => !NOISE.test(x.graph.nodes.get(id) ?? ""));
  const label = (id: string) => plainLabel(x.graph.nodes.get(id) ?? id);
  const steps = path.map((id, i) => ({ id, raw: x.graph.nodes.get(id) ?? id, text: i === 0 && x.trigger ? x.trigger : label(id) }));
  if (role === "decision-maker") {
    const onPath = new Set(path);
    const kept = sample(steps, 5);
    return drawFlow(
      kept.map((s) => {
        const side = x.graph.edges
          .filter((e) => e.from === s.id && OFF_PATH.test(e.label) && !onPath.has(e.to) && !NOISE.test(x.graph.nodes.get(e.to) ?? ""))
          .map((e) => `otherwise: ${label(e.to)}`);
        return { text: s.text, side: [...new Set(side)] };
      }),
    );
  }
  if (role === "reps") {
    const at = steps.findIndex((s, i) => i > 0 && REVIEW.test(s.text));
    const mine = at > 0 ? steps.slice(at - 1) : steps.slice(-2);
    // Where a person comes in: right after the step that holds records for review.
    const held = mine.findIndex((s) => /review|approv|pending|held/i.test(s.text));
    const boxes = mine.map((s) => ({ text: s.text }));
    if (held >= 0) boxes.splice(held + 1, 0, { text: "You review it: approve or deny" });
    return drawFlow(boxes);
  }
  // The admin: what is read, which objects and fields are written, and which lists records land in.
  const byObject = new Map<string, string[]>();
  for (const fd of x.fields) byObject.set(fd.entityType, [...(byObject.get(fd.entityType) ?? []), `${fd.name} (${fd.dataType})`]);
  const sources = x.audiences.filter((a) => a.role === "source" || a.role === "suppression");
  const outputs = x.audiences.filter((a) => a.role !== "source" && a.role !== "suppression");
  const blocks: Array<{ text: string; side?: string[] }> = [
    { text: `Trigger: ${x.trigger ?? (steps[0]?.text || "see the runbook")}` },
    { text: "Reads", side: sources.length ? sources.map((a) => `${a.entityType}: list "${a.name}" (${a.role})`) : [`the records the trigger hands in`] },
  ];
  if (byObject.size) blocks.push({ text: "Writes fields", side: [...byObject].flatMap(([obj, fs]) => fs.map((fd) => `${obj}.${fd}`)) });
  else blocks.push({ text: "Writes fields", side: ["none: this play creates no record fields"] });
  const lands = [
    ...outputs.flatMap((a) => [`${a.entityType}: list "${a.name}"`, ...(a.filter ? [`   where ${a.filter.replace(/^field:/, "")}`] : [])]),
    ...x.tables.filter((t) => t.startsWith("destination:")).map((t) => `CSV for table ${t.slice("destination:".length)} (a person imports it)`),
  ];
  blocks.push({ text: "Lands in", side: lands.length ? lands : x.destinations.length ? x.destinations : ["the run's output (see the runbook)"] });
  return drawFlow(blocks);
}

// ---------------------------------------------------------------------------------------------------------
// Deterministic briefs (gw brief --refresh, and any play before it is published)

function mdSection(text: string | null, heading: string): string {
  return text ? section(text, heading) : "";
}

function firstLines(text: string, n: number): string {
  const lines = text.split("\n").filter((l) => l.trim());
  return lines.slice(0, n).join("\n") + (lines.length > n ? "\n- …" : "");
}

/** One brief written from the play's current files, with no agent. Stamped when the play has inputs. */
export function renderBrief(f: Factory, play: PlayState, role: BriefRole): string {
  const x = facts(f, play);
  const spec = read(join(x.dir, "spec.md"));
  const plan = read(join(x.dir, "plan.md"));
  const readme = read(join(x.dir, "deliverables", "README.md"));
  const published = readJsonLoose(join(x.dir, "published.json"));
  const workflowId = typeof published?.workflowId === "string" ? published.workflowId : null;
  const breakdown = readJsonLoose(join(x.dir, "breakdown.json"));
  const job = typeof breakdown?.job === "string" ? breakdown.job : play.idea;
  const title = (readme?.match(/^# (.+)$/m)?.[1] ?? play.idea.charAt(0).toUpperCase() + play.idea.slice(1)).trim();
  const goal = mdSection(spec, "## Goal") || job;
  const dests = x.destinations.length ? x.destinations.map((d) => `- ${d}`).join("\n") : "- See the runbook (deliverables/README.md).";
  const cost = firstLines(mdSection(plan, "## Cost estimate"), 6);
  const budget = currentDecisions(f, play.client).find((d) => d.key === "budget.credits")?.value;
  const owner = typeof published?.approvedBy === "string" ? published.approvedBy : null;
  const reviewed = REVIEW.test(`${mdSection(plan, "## Gates")} ${x.destinations.join(" ")}`);
  const held = x.audiences.find((a) => a.role !== "source" && a.role !== "suppression");
  const heldValue = held?.filter ? /=(.+)$/.exec(held.filter)?.[1] : null;
  const fence = (role: BriefRole) => "```text\n" + renderFlow(f, play, role) + "\n```";

  let body: string;
  if (role === "decision-maker") {
    body = [
      `# ${title}: for the decision maker`,
      "",
      fence(role),
      "",
      "## The outcome",
      goal,
      "",
      "## Who benefits",
      `${job}.`,
      "",
      "## Cost",
      `Credits per run: ${measuredLine(f, play)}.${cost ? `\n\nWhat drives it, from the plan:\n${cost}` : ""}${budget ? `\n\nThe client's credit budget: ${budget}.` : ""}\nTest spend before go-live is capped at ${f.config.maxCreditsPerPlay} credits for the whole play.`,
      "",
      "## Risks and safeguards",
      firstLines([mdSection(plan, "## Gates"), mdSection(plan, "## Risks")].filter(Boolean).join("\n") || "- None recorded in the plan.", 6),
      "",
      "## What changes for the team",
      dests,
      "",
      "## How we'll measure success",
      firstLines(mdSection(spec, "## Acceptance criteria") || "See the contract (contract.json).", 5),
    ].join("\n");
  } else if (role === "crm-admin") {
    const rows = x.fields.map((fd) => `| ${fd.entityType} | \`${fd.name}\` | ${fd.dataType} | ${fd.purpose.replace(/\|/g, "/")} |`);
    const lists = x.audiences.map((a) => `- List \`${a.name}\` (${a.entityType}, ${a.role})${a.filter ? `: ${a.filter.replace(/^field:/, "records where ")}` : ""}`);
    const crm = (mdSection(plan, "## Primitives").split("\n").filter((l) => /salesforce|hubspot|\bcrm\b|sync|writeback|write-back/i.test(l)) ?? []).map((l) => l.trim());
    body = [
      `# ${title}: for the CRM admin`,
      "",
      fence(role),
      "",
      "## Objects and fields",
      rows.length ? ["| Object | Field | Type | Why |", "|---|---|---|---|", ...rows].join("\n") : "None: this play writes no record fields.",
      ...(lists.length ? ["", ...lists] : []),
      "",
      "## Created vs updated",
      `${x.fields.length || x.audiences.length ? "Greenware created the fields and lists above for this play at Gate A, unless they already existed. Each run updates their values on the records it processes; it creates no records." : "Nothing is created; the play only reads."}${x.fields.some((fd) => /^\[GREENWARE\] Play( |$)/.test(fd.name)) ? " The shared `[GREENWARE] Play…` fields are written by every Greenware play for this client: the latest write wins." : ""}`,
      "",
      "## Sync direction and frequency",
      `Trigger: ${x.trigger ?? "see the runbook"}.\n${crm.length ? `CRM steps in the plan:\n${crm.map((l) => `- ${l.replace(/^\d+\.\s*/, "")}`).join("\n")}` : "The plan has no step that writes to the CRM: data stays in Clay."}`,
      "",
      "## Permissions needed",
      `Greenware's Clay login for this workspace creates and writes the \`[GREENWARE]\` fields and lists above.${x.tables.length ? `\nExisting tables it uses: ${x.tables.join(", ")}.` : ""}`,
      "",
      "## Pause or roll back",
      workflowId
        ? `Pause or unpublish workflow \`${workflowId}\` in Clay. Earlier versions: \`gw clay --client ${play.client} workflows snapshots list ${workflowId}\`, then restore in Clay.`
        : "Not published yet: nothing runs until it is.",
      "",
      "## Data retention",
      "Field values stay on the records until the next run overwrites them or someone clears them. Run history stays in Clay.",
    ].join("\n");
  } else {
    body = [
      `# ${title}: for reps`,
      "",
      fence(role),
      "",
      "## What lands in your queue",
      `${dests}\n\nWhen: ${x.trigger ?? "see the runbook"}.`,
      "",
      "## What you do with it",
      reviewed ? "Review each one and approve or deny it. Nothing goes out before you approve." : "Work it like any other lead in your queue.",
      "",
      "## Example",
      held ? `A record in the list \`${held.name}\`${heldValue ? ` with status \`${heldValue}\`` : ""}, with why it was picked.` : "A record with why it was picked.",
      "",
      "## Never do",
      "- Contact anyone from this list before it is approved.\n- Edit the `[GREENWARE]` fields by hand.",
      "",
      "## Who to ask",
      owner ? `${owner}, who approved it at Gate B, or whoever runs Greenware for ${play.client}.` : `Whoever runs Greenware for ${play.client}.`,
    ].join("\n");
  }
  const inputs = briefInputs(f, play);
  return `${inputs ? withStamp(body, inputs) : body}\n`;
}

/** What a brief is made from. */
const BRIEF_SOURCES = ["workflow.built.mmd", "deliverables/workflow.mmd", "workflow.mmd", "breakdown.json", "prereqs.json", "spec.md", "plan.md", "deliverables/README.md", "published.json", "idea.md"];

/** A brief goes to git and repeats its sources: with one of them kept out, a brief that isn't would bring its text there. */
function refuseToRepeat(f: Factory, play: PlayState, roles: readonly BriefRole[]): void {
  const out = keptOutIn(f, play, BRIEF_SOURCES).filter((x) => existsSync(join(playDir(f, play), x)));
  if (!out.length || keptOutIn(f, play, roles.map((x) => `deliverables/briefs/${x}.md`)).length === roles.length) return;
  throw new FactoryError(`The briefs repeat what ${out.join(", ")} of ${refString(play)} ${out.length === 1 ? "says" : "say"}. .gitignore keeps ${out.length === 1 ? "that file" : "those files"} out of git, and the briefs would go there, so none was written. To have them on this computer only, add the line deliverables/briefs/ to plays/${refString(play)}/.gitignore and run the command again.`);
}

/** Regenerate briefs deterministically from the play's current files and stamp them. Only for published plays. */
export function refreshBriefs(f: Factory, play: PlayState, roles: readonly BriefRole[] = BRIEF_ROLES): string[] {
  refuseToRepeat(f, play, roles);
  const dir = playDir(f, play);
  mkdirSync(join(dir, "deliverables", "briefs"), { recursive: true });
  return roles.map((role) => {
    writeAtomic(briefPath(dir, role), renderBrief(f, play, role));
    return briefPath(dir, role);
  });
}

/** True when the play has a published workflow (Publish wrote published.json). */
export function isPublished(f: Factory, play: PlayState): boolean {
  return play.deliverable === "workflow" && existsSync(join(playDir(f, play), "published.json"));
}
