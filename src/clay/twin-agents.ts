import { schemaOf } from "./twin-simulate.ts";
import { z } from "zod";

/**
 * Claygents, and agent nodes linked to one with account context (`nodes create-account-agent` and
 * `nodes upgrade-to-account-agent`, mechanics reference 2.3). Nodes keep the fields the help and the mechanics
 * reference name: `agentType: "account"`, `agentClaygentId`, and an `accountId` input pinned to the trigger.
 */

export const Claygent = z.object({ id: z.string(), name: z.string(), agentType: z.string().nullable(), currentVersionId: z.string().nullable(), prompt: z.string().optional(), outputSchema: z.unknown().optional(), tools: z.array(z.record(z.string(), z.unknown())).optional() });
export type Claygent = z.infer<typeof Claygent>;
export type Claygents = Record<string, Claygent>;

type AgentNode = Record<string, unknown> & { id: string; name: string; nodeType: string };
interface Draft {
  nodes: AgentNode[];
  triggers: { nodeId: string; triggerType: string; settings: Record<string, unknown> }[];
}

/** ASSUMED: the platform template's wording. Its help says only "generic research prompt, no tasks". */
const TEMPLATE_PROMPT = "Research this account and answer each task. (Simulated Clay's stand-in for the platform template: replace it.)";
/** Output names Clay keeps for itself on an account agent (mechanics reference, 2.3). */
const RESERVED = ["confidence", "reasoning", "evidence", "evidenceIds", "hydratedEvidence", "response"];

export const isAccountAgent = (n: Record<string, unknown>) => n.nodeType === "agent" && n.agentType === "account";

/** The Claygent an id names. The id is an agent's own text, so only a stored one answers. */
const heldAgent = (agents: Claygents, id: unknown) => (typeof id === "string" && Object.hasOwn(agents, id) ? agents[id] : undefined);
const parents = (n: AgentNode) => (Array.isArray(n.incomingEdges) ? (n.incomingEdges as { sourceNode: string }[]) : []).map((e) => e.sourceNode);

/** The one audience trigger on companies above a node, or undefined when there is none or more than one trigger. */
function accountTrigger(w: Draft, n: AgentNode): string | undefined {
  const above = new Set(parents(n));
  for (const id of above) for (const m of w.nodes) if (m.id === id) for (const p of parents(m)) above.add(p);
  const triggers = w.triggers.filter((t) => above.has(t.nodeId));
  const [only] = triggers;
  return triggers.length === 1 && only!.triggerType.startsWith("audience_") && only!.settings.entityType !== "CONTACT" ? only!.nodeId : undefined;
}

function link(w: Draft, n: AgentNode, agent: Claygent): void {
  const trigger = accountTrigger(w, n);
  const { properties, required } = schemaOf(n.inputSchema);
  Object.assign(n, {
    agentType: "account", agentClaygentId: agent.id, agentPrompt: agent.prompt,
    inputSchema: { type: "object", properties: { ...properties, accountId: { type: "number", ...(trigger ? { sourceNodeId: trigger, sourcePath: "$.fields.id" } : {}) } }, required: [...new Set([...required, "accountId"])] },
  });
}

/** Creates an account agent for an unlinked agent node. A string is why it is refused. */
export function createAccountAgent(w: Draft, n: AgentNode, agents: Claygents, name: string): Claygent | string {
  if (n.nodeType !== "agent") return `Node ${n.id} is a ${n.nodeType} node, not an agent node`;
  if (n.agentClaygentId || n.agentName) return `Node ${n.id} already has a linked agent; use upgrade-to-account-agent for a regular one`;
  if (n.listMode === true) return `Node ${n.id} has Repeat (listMode) on, which an account agent does not support`;
  const id = `c_account_${n.id}`;
  const agent: Claygent = { id, name, agentType: "account", currentVersionId: `${id}_v1`, prompt: TEMPLATE_PROMPT };
  agents[id] = agent;
  link(w, n, agent);
  return agent;
}

/** Copies a node's regular agent into a new one with account context and links the copy; the original is untouched. */
export function upgradeToAccountAgent(w: Draft, n: AgentNode, agents: Claygents): Claygent | string {
  if (n.nodeType !== "agent") return `Node ${n.id} is a ${n.nodeType} node, not an agent node`;
  if (isAccountAgent(n)) return `Node ${n.id} already runs a Claygent with account context`;
  const from = heldAgent(agents, n.agentClaygentId);
  if (!from) return `Node ${n.id} has no linked agent to upgrade; use create-account-agent`;
  if (n.listMode === true) return `Node ${n.id} has Repeat (listMode) on, which an account agent does not support`;
  const id = `c_account_${n.id}`;
  // ASSUMED: the copy's name. Its help says only that the original keeps its own.
  const agent: Claygent = { ...from, id, name: `${from.name} (account context)`, agentType: "account", currentVersionId: `${id}_v1` };
  agents[id] = agent;
  link(w, n, agent);
  if (n.outputSchema === undefined && from.outputSchema !== undefined) n.outputSchema = from.outputSchema;
  return agent;
}

/** Why Clay refuses this change to an account agent's node, or null. ASSUMED: the wording. */
export function accountAgentProblem(change: Record<string, unknown>): string | null {
  const reserved = Object.keys(schemaOf(change.outputSchema).properties).filter((k) => RESERVED.includes(k));
  if (reserved.length) return `outputSchema: ${reserved.join(", ")} ${reserved.length > 1 ? "are reserved output names" : "is a reserved output name"} on a Claygent with account context`;
  if (change.listMode === true) return "listMode: Repeat is not supported on a Claygent with account context";
  for (const key of ["agentModel", "agentInternetSearchEnabled"]) if (change[key] !== undefined) return `${key} cannot be changed from a workflow on a Claygent with account context`;
  return null;
}

/** Keeps the workspace's Claygents in step with an agent node just created or updated: a new name makes one, an edit saves to the linked one. */
export function syncClaygent(n: AgentNode, change: Record<string, unknown>, agents: Claygents): void {
  if (n.nodeType !== "agent") return;
  if (typeof change.agentName === "string" && change.agentName && !isAccountAgent(n)) {
    const id = `c_${n.id}`;
    agents[id] ??= { id, name: change.agentName, agentType: null, currentVersionId: `${id}_v1` };
    agents[id].name = change.agentName;
    n.agentClaygentId = id;
  }
  const linked = heldAgent(agents, n.agentClaygentId);
  if (!linked) return;
  if (typeof change.agentPrompt === "string") linked.prompt = change.agentPrompt;
  if (change.outputSchema !== undefined) linked.outputSchema = change.outputSchema;
  if (linked.agentType === "account") n.agentType = "account";
  else if (change.agentClaygentId !== undefined) delete n.agentType;
}

/** An account agent whose accountId leads nowhere: Clay's validation flags it. ASSUMED: the code. */
export function accountIdIssue(n: AgentNode): { code: string; message: string; nodeId: string } | null {
  if (!isAccountAgent(n)) return null;
  const field = schemaOf(n.inputSchema).properties.accountId;
  if (field && typeof field.sourceNodeId === "string") return null;
  return { code: "account_agent_missing_account_id", message: `Account agent "${n.name}" has no accountId: pin inputSchema.properties.accountId to the numeric Audiences account id (sourceNodeId and sourcePath, usually $.fields.id)`, nodeId: n.id };
}

/**
 * The sources a trigger can run (`workflows sources list`): the two Find leads searches the twin's triggers model.
 * ASSUMED: the keys. A null pricing means no price is known here, not that the source is free (its help).
 */
export const SOURCES = (["people", "companies"] as const).map((entity) => ({
  key: `cpj_criteria_${entity}`, kind: "cpj_criteria", name: `Find ${entity}`, description: `A Find leads search for ${entity} by criteria (simulated: it returns a fixed set of records).`,
  actionPackageId: null, actionKey: null, packageDisplayName: null, actionDescription: null, category: null, entityType: entity,
  recordDescription: entity === "people" ? "One person" : "One company", available: true, unavailableReason: null, unavailableMessage: null, auth: null, pricing: null,
  testSeeding: "preview", declaresOutputFields: true,
  identifiers: entity === "people" ? [{ outputPath: "linkedin_url", semanticType: "linkedin_url" }] : [{ outputPath: "domain", semanticType: "domain" }],
  coverage: null, bestFor: null, notFor: null, alternatives: null,
}));
