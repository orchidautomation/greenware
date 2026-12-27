import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { currentDecisions, HOLDOUTS_KEY, holdoutsDecision } from "./decisions.ts";
import { CLIENT_CLAUDE_MD, clientDir, type Factory, listClients, loadClient } from "./factory.ts";
import { COMMON_CONCEPTS, fieldMapStatus, quotedName, suggestedField } from "./fields.ts";
import { writeAtomic } from "./fsutil.ts";
import { buildSheet } from "./client-sheet.ts";
import { workspaceDoubt } from "./onboard.ts";
import { workspaceFileProblem } from "./workspace.ts";
import { listPlays } from "./play.ts";
import { notKnown, onlyProfileWaits } from "./icp.ts";
import { loadStandards } from "./standards.ts";
import { unsavedStandardsLists } from "./suppression.ts";

/**
 * Onboarding readiness (`gw client status <id>`): the definition of a fully onboarded client, as a
 * checklist with the next command for anything missing. A client is ready for plays when every required
 * item passes; the rest make plays faster and stop fewer times.
 */

export interface ReadinessItem {
  key: string;
  title: string;
  /** A short name for tables (`gw client status`); `title` is the full one. */
  label: string;
  required: boolean;
  state: "done" | "pending" | "missing";
  detail: string;
  next?: string;
  /** Other commands that resolve this item (discard a proposal, re-run research), when there is more than one way out. */
  alternatives?: string[];
  /** Whether `next` is the user's to take (a login, a rule, a decision) rather than a command an agent can run. */
  needsHuman?: boolean;
}

/** Commands an agent can run on its own; everything else in the checklist needs the user. */
const AGENT_RUNNABLE = /^gw client (research|refresh|functions)\b/;

/** The standards every client should have; plays stop mid-build when these are left to chance. */
export const CORE_STANDARDS = ["customer.definition", "reach.company.exclude", "reach.person.exclude", "persona.default", "icp.company.default"];

/**
 * A play on a live client that was never onboarded runs to publish without anyone knowing who it must not
 * contact: the standards (`reach.*.exclude`) and the client's context come from onboarding. Names what is
 * missing; null for a ready client and for twin mode, which has no workspace to onboard.
 */
export function readinessWarning(f: Factory, clientId: string): string | null {
  if (f.config.clay !== "live") return null;
  const { ready, items } = clientReadiness(f, clientId);
  if (ready) return null;
  const todo = items.filter((i) => i.required && i.state !== "done");
  const next = todo.find((i) => i.next)?.next;
  return `Warning: client ${clientId} is not onboarded (${todo.map((i) => `${i.title}: ${i.detail}`).join("; ")}). Its plays never learn who must not be contacted or what the client already decided${next ? `. Start with: ${next}` : ""} (gw client status ${clientId} lists everything).`;
}

export function factoryOnboarded(f: Factory): boolean {
  const clients = listClients(f);
  if (!clients.length) return false;
  if (f.config.clay === "twin") return true;
  const marker = join(f.root, ".greenware", "onboarded");
  if (existsSync(marker)) return true;
  // One pinned client or one play proves setup happened. A lapsed login or a client still mid-onboarding is
  // `gw doctor`'s business, and must not walk an existing factory back into setup.
  if (!clients.some((id) => loadClient(f, id).clayWorkspaceId) && !listPlays(f).length) return false;
  writeAtomic(marker, "onboarded\n");
  return true;
}

/** "Audiences unavailable on this Clay plan" when the last refresh recorded it; unreadable files say nothing. */
function workspaceNote(path: string): string | null {
  try {
    return (JSON.parse(readFileSync(path, "utf8")) as { audiencesAvailable?: unknown }).audiencesAvailable === false ? "Audiences unavailable on this Clay plan" : null;
  } catch {
    return null;
  }
}

/** The command that imports a client's holdouts: from a saved audience, or from a CRM export when the Clay plan has no Audiences. */
export function holdoutsCommand(f: Factory, clientId: string): string {
  const ws = join(clientDir(f, clientId), "workspace.json");
  return existsSync(ws) && workspaceNote(ws) ? `gw client gold ${clientId} <name> --csv <crm-export.csv>` : `gw client gold ${clientId} <name> --audience <audience-id>`;
}

/**
 * Onboarding's offer, once a client has neither holdouts nor a decision that it has none: what they are, the exact
 * command to import them, and the one-time decision for a client that has none. Empty when there is nothing to offer.
 */
export function holdoutsOffer(f: Factory, clientId: string): string[] {
  const item = clientReadiness(f, clientId).items.find((i) => i.key === "gold");
  if (!item || item.state === "done") return [];
  return [
    "Holdouts (optional): known-good records Verify backtests plays against.",
    `Set them up once: ${holdoutsCommand(f, clientId)}`,
    `Or, if ${clientId} has none, say so once instead of waiving at every gate:`,
    `  gw client decide ${clientId} ${HOLDOUTS_KEY} "none: <reason>"`,
  ];
}

/** The client's own fields by concept: optional, but without it each play infers them from workspace.json. */
function fieldMapItem(f: Factory, clientId: string, proposed: boolean): ReadinessItem {
  const item = { key: "fields", label: "Field map", title: "Field map (the client's own field for each concept)", required: false };
  const s = fieldMapStatus(f, clientId);
  if (s.problem) return { ...item, state: "pending", detail: `clients/${clientId}/fields.yaml can't be read: ${s.problem}` };
  if (proposed) {
    return { ...item, state: "pending", detail: "onboarding proposed field mappings (fields.proposed.yaml); review them", next: `gw client research ${clientId} --accept-proposal`, alternatives: [`gw client research ${clientId} --discard-proposal`] };
  }
  const ws = join(clientDir(f, clientId), "workspace.json");
  const noAudiences = existsSync(ws) && Boolean(workspaceNote(ws));
  if (noAudiences && !s.mapped.length && !s.none.length) return { ...item, state: "done", detail: "not needed: no Audiences fields on this Clay plan" };
  const total = COMMON_CONCEPTS.length;
  const common = new Set(COMMON_CONCEPTS.map((c) => c.key));
  const mapped = s.mapped.filter(([c]) => common.has(c)).length;
  const absent = s.none.filter((c) => common.has(c)).length;
  const others = s.mapped.length - mapped;
  const detail = [
    `${mapped} of ${total} common concepts mapped${absent ? `, ${absent} with no field` : ""}${others ? `, ${others} more of your own` : ""}`,
    ...(s.unmapped.length ? [`unmapped: ${s.unmapped.join(", ")}`] : []),
    ...s.stale.map((x) => `fields.${x.concept}: ${x.why}`),
  ].join(" · ");
  const concept = s.stale[0]?.concept ?? s.unmapped[0];
  if (!concept) return { ...item, state: "done", detail };
  const suggestion = suggestedField(f, clientId, concept) ?? "<field name or none>";
  return { ...item, state: s.stale.length ? "pending" : "missing", detail, next: `gw client decide ${clientId} fields.${concept} ${suggestion.startsWith("<") ? `"${suggestion}"` : quotedName(suggestion)}` };
}

function ageDays(path: string): number {
  return Math.floor((Date.now() - statSync(path).mtimeMs) / 86_400_000);
}

export function clientReadiness(f: Factory, clientId: string): { ready: boolean; items: ReadinessItem[] } {
  const c = loadClient(f, clientId);
  const dir = clientDir(f, clientId);
  const has = (p: string) => existsSync(join(dir, p));
  const items: ReadinessItem[] = [];
  const add = (i: ReadinessItem) => items.push(i);

  add({ key: "domain", label: "Domain", title: "Client added with its domain", required: true, state: c.domain ? "done" : "missing", detail: c.domain ?? "no domain", next: c.domain ? undefined : `gw client research ${clientId} --domain <company.com>` });
  // A pinned workspace whose name doesn't look like the client's waits for a person to confirm it at login.
  const doubt = workspaceDoubt(c);
  const pinnedAs = c.clayWorkspaceId ? `workspace ${c.clayWorkspaceId}${c.clayWorkspaceName ? ` (${c.clayWorkspaceName})` : ""}` : "not pinned";
  add({
    key: "login",
    label: "Clay workspace",
    title: "Clay login, workspace pinned",
    required: true,
    state: !c.clayWorkspaceId ? "missing" : doubt ? "pending" : "done",
    detail: doubt ? `${pinnedAs}: ${doubt}; confirm it's ${c.name}'s` : pinnedAs,
    next: !c.clayWorkspaceId || doubt ? `gw client login ${clientId}` : undefined,
  });
  const claude = has("CLAUDE.md") ? readFileSync(join(dir, "CLAUDE.md"), "utf8") : "";
  const template = !claude.trim() || claude === CLIENT_CLAUDE_MD(c.name);
  const proposedContext = has("CLAUDE.proposed.md");
  add({
    key: "context",
    label: "Client context",
    title: "Client context (CLAUDE.md)",
    required: true,
    state: template ? "missing" : proposedContext ? "pending" : "done",
    detail: template ? "still the blank template" : proposedContext ? "a newer research proposal is waiting (CLAUDE.proposed.md)" : "written",
    next: template ? `gw client research ${clientId}` : proposedContext ? `gw client research ${clientId} --accept-proposal` : undefined,
    alternatives: proposedContext ? [`gw client research ${clientId} --discard-proposal`, `gw client research ${clientId}`] : undefined,
  });
  // Before the first research run, one command fills context, brief, workspace facts, functions and proposed standards.
  const first = template ? `gw client research ${clientId}` : undefined;
  add({ key: "brief", label: "Research brief", title: "Research brief (recommended plays, kickoff questions)", required: false, state: has("research/brief.md") ? "done" : "missing", detail: has("research/brief.md") ? `${ageDays(join(dir, "research/brief.md"))} days old` : "none", next: has("research/brief.md") ? undefined : `gw client research ${clientId}` });
  const wsProblem = has("workspace.json") ? workspaceFileProblem(join(dir, "workspace.json")) : null;
  const note = has("workspace.json") ? workspaceNote(join(dir, "workspace.json")) : null;
  add({
    key: "workspace",
    label: "Workspace facts",
    title: "Workspace facts (audiences, record counts, field ids)",
    required: true,
    state: has("workspace.json") ? (wsProblem || ageDays(join(dir, "workspace.json")) > 14 ? "pending" : "done") : "missing",
    detail: has("workspace.json") ? (wsProblem ? `can't be used: ${wsProblem}` : `${ageDays(join(dir, "workspace.json"))} days old${note ? `; ${note}` : ""}`) : "none",
    next: wsProblem ? `gw client refresh ${clientId}` : !has("workspace.json") || ageDays(join(dir, "workspace.json")) > 14 ? (first ?? `gw client refresh ${clientId}`) : undefined,
  });
  add(fieldMapItem(f, clientId, has("fields.proposed.yaml")));
  const proposedFunctions = has("functions.proposed.md");
  add({
    key: "functions",
    label: "Function shortlist",
    title: "Function shortlist (which house functions to reuse)",
    required: true,
    state: has("functions.md") ? (proposedFunctions ? "pending" : "done") : "missing",
    detail: has("functions.md") ? (proposedFunctions ? "a refreshed proposal is waiting (functions.proposed.md)" : `${ageDays(join(dir, "functions.md"))} days old`) : "none",
    next: !has("functions.md") ? (first ?? `gw client functions ${clientId}`) : proposedFunctions ? `gw client functions ${clientId} --accept-proposal` : undefined,
    alternatives: proposedFunctions ? [`gw client functions ${clientId} --discard-proposal`, `gw client functions ${clientId}`] : undefined,
  });
  const standards = loadStandards(f, clientId);
  // Only the customer profile still waits: accepting the proposals leaves it there, because it is a question (icp.ts).
  const waits = has("standards.proposed.json") && onlyProfileWaits(f, clientId);
  // "Not known yet" is an answer: research's guess goes on waiting, and nothing else does.
  const answered = waits && notKnown(f, clientId) !== null;
  const profileWaits = waits && !answered;
  const missingCore = CORE_STANDARDS.filter((k) => !standards.some((s) => s.key === k));
  add({
    key: "standards",
    label: "Standards",
    title: "Client standards (always-on rules: customers, who to exclude, personas, ICP)",
    required: true,
    state: has("standards.proposed.json") && !answered ? "pending" : missingCore.length ? "missing" : "done",
    detail: profileWaits
      ? "who the client sells to is a question for you"
      : has("standards.proposed.json") && !answered
        ? "onboarding proposed standards; review and accept them"
        : missingCore.length
          ? `${standards.length} set; missing core: ${missingCore.join(", ")}`
          : `${standards.length} set${answered ? "; who the client sells to is not known yet" : ""}`,
    next: profileWaits ? `gw client icp ${clientId}` : has("standards.proposed.json") && !answered ? `gw client sheet ${clientId}` : missingCore.length ? (first ?? `gw client standard ${clientId} ${missingCore[0]} --rule "…"`) : undefined,
  });
  const sheet = buildSheet(f, clientId);
  add({
    key: "sheet",
    label: "Client sheet",
    title: "Client sheet (one page of what is known, approved by a person)",
    required: false,
    state: sheet.approved ? (sheet.approved.current ? "done" : "pending") : "missing",
    detail: sheet.approved ? `approved by ${sheet.approved.by}, ${sheet.approved.at.slice(0, 10)}${sheet.approved.current ? "" : "; it reads differently now"}` : "never approved",
    next: sheet.approved?.current ? undefined : template ? first : `gw client sheet ${clientId}`,
  });
  const goldenFor = ["customer.definition", "reach.company.exclude"].filter((k) => !standards.find((s) => s.key === k)?.golden.length);
  add({
    key: "golden",
    label: "Golden records",
    title: "Golden test records (real companies every play must handle right)",
    required: false,
    state: goldenFor.length ? "missing" : "done",
    detail: goldenFor.length ? `none for ${goldenFor.join(", ")}` : "set",
    next: goldenFor.length ? `gw client standard ${clientId} ${goldenFor[0]} --rule "…" --golden "companies:<record id>=excluded as customer"` : undefined,
  });
  const decisions = currentDecisions(f, clientId);
  add({
    key: "decisions",
    label: "Decisions",
    title: "Decisions (sequencer, read-backs, budget, alert channel)",
    required: false,
    state: decisions.some((d) => d.key === "outreach.sequencer") ? "done" : "missing",
    detail: decisions.length ? decisions.map((d) => d.key).join(", ") : "none",
    next: decisions.some((d) => d.key === "outreach.sequencer") ? undefined : `gw client decide ${clientId} outreach.sequencer "<tool>"`,
  });
  // Lists the standards name that a plan without Audiences can only apply once saved: found now, not when Plan stops on them.
  const unsaved = unsavedStandardsLists(f, clientId);
  add({
    key: "suppression",
    label: "Suppression lists",
    title: "Suppression lists the standards name (needed without Audiences)",
    required: false,
    state: unsaved.length ? "missing" : "done",
    detail: unsaved.length ? `not saved: ${unsaved.join(", ")}` : "none needed, or all saved",
    next: unsaved.length ? `gw client suppression ${clientId} ${unsaved[0]} --csv <file>` : undefined,
  });
  const gold = has("gold") ? readdirSync(join(dir, "gold")).filter((x) => x.endsWith(".jsonl")) : [];
  const noHoldouts = gold.length ? null : holdoutsDecision(f, clientId);
  add({
    key: "gold",
    label: "Holdouts",
    title: "Holdouts for backtests (Verify only)",
    required: false,
    state: gold.length || noHoldouts ? "done" : "missing",
    detail: gold.length ? gold.join(", ") : noHoldouts ? `none, by client decision (${noHoldouts.by}, ${noHoldouts.at.slice(0, 10)}): ${noHoldouts.reason}` : `none (or record that ${clientId} has none: ${HOLDOUTS_KEY})`,
    next: gold.length || noHoldouts ? undefined : holdoutsCommand(f, clientId),
  });

  // Accepting or discarding a proposal is the person's review; research, refresh and functions are agent-runnable.
  for (const i of items) if (i.next) i.needsHuman = /--(accept|discard)-proposal\b/.test(i.next) || !AGENT_RUNNABLE.test(i.next);
  return { ready: items.filter((i) => i.required).every((i) => i.state === "done"), items };
}
