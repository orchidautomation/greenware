import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { loadClient, type Factory, FactoryError } from "./factory.ts";
import { writeArtifact } from "./artifacts.ts";
import { sha256, writeAtomic } from "./fsutil.ts";
import { canonical } from "./integrity.ts";
import { type BuiltNode, builtNodes, holdsEveryRow, oneLineOf, openTodos, rawPrereqs, readersOf } from "./open-settings.ts";
import { type GraphEdge, nodeKind, pathTriggers, planGraph, resolvePathNode } from "./plan-graph.ts";
import { appendEvent, listPlays, type PlayRef, playDir, readEvents, refString } from "./play.ts";
import { linesOf } from "./reasons.ts";
import {
  checkReps, codeHash, currentRepsHash, dealsOf, handsTo, heldReps, loadReps, ownerKey, proposedReps, readRep, REP_FORM, repLine, repOf, type RepSaid, type RepsRecord, type RepsSaved, REPS_CODE, REPS_DIR,
  REPS_NODE, REPS_OUTPUTS, repsPart, ensureReps, saveReps, unknownOwners,
} from "./reps.ts";
import type { PlayState } from "./schemas.ts";
import { loadPrereqs, personTodos } from "./setup.ts";
import { snapshotOf } from "./snapshot.ts";

/**
 * A client's rep list inside one play (ORCHID-772): Plan puts one step in the graph (REPS_NODE), Gate A asks about the
 * owners nobody has identified, Build copies the generated step, Verify runs real rows through it, and a list that
 * changes later is said on every play built with the earlier one.
 */

/** Whether the plan routes to the client's reps: its graph has the step. */
export const routesToReps = (dir: string): boolean => !!planGraph(dir)?.graph.nodes.some((n) => n.name === REPS_NODE);
const usesReps = (f: Factory, play: PlayState): boolean => play.deliverable === "workflow" && routesToReps(playDir(f, play));
const listed = (n: number, one: string) => `${n} ${one}${n === 1 ? "" : "s"}`;

// ---------------------------------------------------------------------------------------------------------------------
// What the stages are told

/** What each listed owner's rows should do, by owner ID alone: a prompt and the play's files are kept, so no name or address goes in. */
function expected(r: RepsRecord): string {
  return r.reps.map((rep) => {
    const h = handsTo(r.reps, rep);
    const deals = dealsOf(r.found?.owners.find((o) => ownerKey(o.ownerId) === ownerKey(rep.ownerId)));
    return `- \`${rep.ownerId}\` (${deals}): ${"held" in h ? "left, and nobody takes over, so their rows are held" : h.to === rep ? "gets their own rows" : `left, so their rows go to \`${h.to.ownerId}\``}`;
  }).join("\n") || "- nobody is confirmed yet";
}

export function repsPrompt(f: Factory, play: PlayState): string {
  if (play.deliverable !== "workflow") return "";
  if (play.stage === "plan") {
    const r = loadReps(f, play.client);
    return `\n\n## The client's sales reps\n\nGreenware keeps one list of this client's reps (owner ID, name, work email, whether they left and who takes over). When this play hands anything to a rep, put exactly one code node named \`${REPS_NODE}\` in \`## Graph\`, after the step that finds the record's owner and before every step that needs the rep. Greenware writes its code. It takes \`owner_id\` and gives ${Object.keys(REPS_OUTPUTS).map((x) => `\`${x}\``).join(", ")}, all text. \`rep_missing\` is empty when there is a rep, else the reason: a blank owner, one who isn't on the list, or one who left with nobody to take over. Put a conditional on it, and end those rows held with that reason. Send only to the step's outputs, never to the owner on the record: that person may have left. Let an inactive owner through to the step, which knows who takes over. The list is what a person said once, so when the workflow uses the CRM, look \`rep_id\` up there after the step and hold the row unless that rep is active.\n\nNever ask for reps' names, emails or ids in a to-do, a setting or a decision, and write none in the plan: Greenware asks at Gate A for owners it doesn't know, and saves the answer for the next play. Give at least one assertion a \`pathNode\` after \`${REPS_NODE}\`, so a handoff is proven on a row that reached it. A play that hands nothing to a rep leaves the node out.\n\nOn the list now:\n${expected(r)}\n`;
  }
  if (!routesToReps(playDir(f, play))) return "";
  if (play.stage === "build") {
    return `\n\n## The client's sales reps\n\nCreate one code step named exactly \`${REPS_NODE}\` with the code in \`.greenware/context/client/${REPS_DIR}/${REPS_CODE}\` (in the play folder) unchanged and this outputSchema: \`${JSON.stringify(REPS_OUTPUTS)}\`. Pin its input \`owner_id\` to the record's owner ID. Every step that uses \`rep_id\`, \`rep_name\` or \`rep_email\` sits behind a conditional that reads \`rep_missing\`; a row with a reason there ends held with it. When the workflow uses the CRM, look \`rep_id\` up after the step (Salesforce \`User.IsActive\`; HubSpot \`hubspot-find-owner\`, \`archived\`) and hold the row, naming the owner ID, unless the rep is active: Build is refused without it. The engine compares the step with the draft. Write no rep's name or address into another step or into this play's files.\n`;
  }
  if (play.stage === "verify") {
    return `\n\n## Handoffs to reps\n\nThe draft's \`${REPS_NODE}\` step holds the reps the client confirmed. By the record's owner ID:\n${expected(loadReps(f, play.client))}\n- any other owner, and a record with none: held, with the reason\n\nRun real rows whose owner is listed, so a handoff step really runs, and one row for each other case the test data has. A handoff assertion passes only on rows that reached the handoff step: when every row was held, it is \`unverified\`, and say that nothing was handed off. In this play's files name reps by owner ID, never by name or email.\n`;
  }
  return "";
}

// ---------------------------------------------------------------------------------------------------------------------
// Plan

/** A to-do that asks for what the rep list holds. */
const ASKS_FOR_REPS = /\b(?:reps?|AEs?|account executives?|sales ?people|deal owners?|account owners?)\b['’]?s?[^.;]{0,60}\b(?:e-?mails?|slack (?:user )?ids?|contact details)\b|\b(?:e-?mails?|slack (?:user )?ids?|contact details)\b[^.;]{0,40}\b(?:of|for) (?:the |each |every |all )?(?:sales )?(?:reps?|AEs?|account executives?|sales ?people|deal owners?|account owners?)\b/i;
/** Files of the play a person may commit, which Plan writes. */
const PLAN_FILES = ["plan.md", "prereqs.json", "contract.json", "golive.md"];

const after = (edges: readonly GraphEdge[], from: string): Set<string> => {
  const seen = new Set<string>();
  const queue = [from];
  while (queue.length) {
    const at = queue.pop()!;
    for (const e of edges) if (e.from === at && !seen.has(e.to)) (seen.add(e.to), queue.push(e.to));
  }
  return seen;
};

/** What a new plan must get right about reps. Run when Plan finishes, never on a plan already approved. */
export function repsPlanErrors(f: Factory, play: PlayRef): string[] {
  const dir = playDir(f, play);
  const graph = planGraph(dir)?.graph;
  const errors: string[] = [];
  const close = graph?.nodes.filter((n) => oneLineOf(n.name).toLowerCase() === REPS_NODE.toLowerCase()) ?? [];
  if (close.length > 1 || close.some((n) => n.name !== REPS_NODE || nodeKind(n.type) !== "code")) errors.push(`plan.md "## Graph": the step that finds the rep is exactly one code node named "${REPS_NODE}"`);
  else if (close.length) {
    const next = after(graph!.edges, REPS_NODE);
    let assertions: { pathNode?: string }[] = [];
    try {
      assertions = (JSON.parse(readFileSync(join(dir, "contract.json"), "utf8")) as { assertions?: { pathNode?: string }[] }).assertions ?? [];
    } catch { /* its own validation says so */ }
    const scope = { nodes: graph!.nodes, ...pathTriggers(dir, loadPrereqs(dir)?.triggers ?? []) };
    const proves = (pathNode: string) => { const t = resolvePathNode(pathNode, scope); return t.kind === "nodes" && t.names.some((n) => next.has(n)); };
    if (!next.size) errors.push(`plan.md "## Graph": nothing follows "${REPS_NODE}", so nobody gets anything. Send its rows on`);
    else if (!assertions.some((a) => a.pathNode && proves(a.pathNode))) errors.push(`contract.json: no assertion has a pathNode after "${REPS_NODE}", so nothing would show that a rep gets the handoff. Give the one about the handoff the step that does it (${[...next].slice(0, 5).join(", ")})`);
  }
  for (const x of openTodos(rawPrereqs(dir))) {
    if (ASKS_FOR_REPS.test(oneLineOf(x.what))) errors.push(`prereqs.json: to-do ${x.key} asks the person for reps' details ("${oneLineOf(x.what).slice(0, 100)}"). Greenware keeps the client's rep list and asks for who is missing at Gate A. Take the to-do out, and ${close.length ? `read the rep from "${REPS_NODE}"` : `put a code node "${REPS_NODE}" in "## Graph" before the steps that need the rep`}`);
  }
  const emails = loadReps(f, play.client).reps.flatMap((r) => (r.email ? [{ ...r, email: r.email }] : []));
  for (const file of PLAN_FILES) {
    const text = existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8").toLowerCase() : "";
    for (const r of emails) if (text.includes(r.email)) errors.push(`${file} holds the work email of the rep with owner ID ${r.ownerId}. Play files can be committed and shared: name reps by owner ID, and let "${REPS_NODE}" give the address`);
  }
  return errors;
}

/** The decision the engine adds at Gate A. Its id is Greenware's: one a plan wrote under it is replaced. */
export const REPS_DECISION = "client-reps";
const HOLD = "hold-their-accounts";
const USE_LIST = "use-the-list";
const MATCHES = "accept-the-matches";
/** Owners named in the question; the rest are counted and stay held until the list has them. */
const ASKED = 5;

const matchesHash = (r: RepsRecord) => sha256([canonical(proposedReps(r).map((p) => [p.ownerId, p.name, p.email]))]);

/** The one question about owners nobody has identified, or null when there is none to ask. */
export function repsDecision(clientId: string, r: RepsRecord): Record<string, unknown> | null {
  const open = unknownOwners(r);
  const nobody = !r.reps.some((rep) => "to" in handsTo(r.reps, rep));
  if (!open.length && !nobody) return null;
  const matched = proposedReps(r).length;
  const asked = open.slice(0, ASKED);
  const deals = (o: { won: number; open: number }) => [o.won ? `${o.won} won` : "", o.open ? `${o.open} open` : ""].filter(Boolean).join(", ");
  const more = open.length - asked.length;
  const form = 'Write a name and work email, or "left" and who takes over';
  const question = asked.length
    ? `Who ${asked.length === 1 ? "is this deal owner" : "are these deal owners"}? ${form}${asked.length > 1 ? ', in this order with " | " between them' : ""}. ${asked.map((o) => `${o.ownerId} (${deals(o)})`).join(", ")}${more ? `, and ${more} more, who stay held until the rep list has them` : ""}`
    : `Who are ${clientId}'s reps? Greenware found no deal owner to ask about. Write each as an owner ID = a name, a work email, with " | " between them`;
  return {
    id: REPS_DECISION, question, recommended: matched ? MATCHES : HOLD,
    options: [
      ...(matched ? [{ id: MATCHES, action: "approve", what: `Use the names and emails Clay has for ${matched === open.length ? "them" : `${matched} of them, and hold what the others own for review`}` }] : []),
      { id: HOLD, action: "approve", what: "Hold what they own for review, with the reason on each row" },
      { id: USE_LIST, action: "approve", what: "Use the client's rep list as it stands at approval" },
    ],
    owners: asked.map((o) => o.ownerId),
    ...(matched ? { matches: matchesHash(r) } : {}),
  };
}

/**
 * Once Plan has passed: read who owns the client's deals (free), and put the owners nobody has identified to the person,
 * as one decision in prereqs.json. A play that hands nothing to a rep, or meets only listed owners, gets none.
 */
export async function askForReps(f: Factory, play: PlayState): Promise<void> {
  const dir = playDir(f, play);
  const raw = rawPrereqs(dir);
  if (!raw) return;
  const others = (Array.isArray(raw.decisions) ? raw.decisions : []).filter((d) => (d as { id?: unknown } | null)?.id !== REPS_DECISION);
  let decision: Record<string, unknown> | null = null;
  if (usesReps(f, play)) {
    const problems = await repsPart.collect(f, loadClient(f, play.client));
    ensureReps(f, play.client);
    if (problems.length) appendEvent(f, play, "note", { message: problems.join("; ") }, play.stage);
    decision = repsDecision(play.client, loadReps(f, play.client));
  }
  // First, because without an answer nothing may be handed off.
  const decisions = decision ? [decision, ...others] : others;
  if (canonical(decisions) !== canonical(raw.decisions ?? [])) writeArtifact(dir, "prereqs.json", { ...raw, decisions });
}

// ---------------------------------------------------------------------------------------------------------------------
// Gate A

interface Asked { name: string; owners: string[]; matches?: string }

/** The rep question as the person is asked it: its number at the gate, and the owners it names, in order. */
function askedAbout(dir: string): Asked | null {
  const all = rawPrereqs(dir)?.decisions;
  const at = Array.isArray(all) ? all.findIndex((d) => (d as { id?: unknown } | null)?.id === REPS_DECISION) : -1;
  if (at < 0) return null;
  const d = (all as { owners?: unknown; matches?: unknown }[])[at]!;
  return { name: String(at + 1), owners: Array.isArray(d.owners) ? d.owners.map(String) : [], ...(typeof d.matches === "string" ? { matches: d.matches } : {}) };
}

/** A person's answer as reps: one per owner, in the order asked or each starting with its owner ID. */
export function readRepAnswer(owners: readonly string[], answer: string): RepSaid[] {
  const parts = answer.split("|").map((x) => x.trim()).filter(Boolean);
  const said = parts.map((part) => {
    const id = /^([A-Za-z0-9_-]{1,64})\s*[=:]\s*(.+)$/.exec(part);
    return id ? { id: id[1]!, text: id[2]! } : { id: null, text: part };
  });
  const byOrder = said.every((x) => x.id === null);
  if (byOrder ? parts.length !== owners.length : said.some((x) => x.id === null)) {
    throw new FactoryError(owners.length === 1
      ? `Nothing was approved: that names ${parts.length} people, and the question is about one owner. Write ${REP_FORM}.`
      : `Nothing was approved: the answer doesn't say who is who. ${owners.length ? `Give ${owners.length} answers in the order asked, with " | " between them, or start` : "Start"} each with its owner ID: "${owners[0] ?? "<owner ID>"} = Riley Novak, riley@acme.example | …".`);
  }
  return said.map((x, i) => readRep(x.id ?? owners[i]!, x.text));
}

export interface RepsRuling {
  /** The approval's words with the person's details taken out: what goes on record. */
  comment: string;
  /** Saves them on the client's list. Call it once nothing else can refuse the approval. */
  save: () => string[];
}

/**
 * What the person answered about the client's reps, read from an approval whose words were already read (`answers` and
 * `picked`, by the decision's number). Null when they left the owners held or use the list as it is. Throws, with
 * nothing saved, when the answer can't be used.
 */
export function repsRuling(f: Factory, ref: PlayRef, read: { answers: ReadonlyMap<string, string>; picked: ReadonlyMap<string, { id: string | null }>; rest: readonly string[] }, comment: string | undefined, by: string): RepsRuling | null {
  const asked = askedAbout(playDir(f, ref));
  const answer = asked ? read.answers.get(asked.name) : undefined;
  if (!asked || answer === undefined || !comment) return null;
  const pick = read.picked.get(asked.name);
  const keep = (said: RepSaid[], words: string): RepsRuling => {
    checkReps(f, ref.client, said);
    return { comment: words, save: () => told(ref.client, saveReps(f, ref.client, said, by), said) };
  };
  if (pick) {
    if (pick.id !== MATCHES) return null;
    const r = loadReps(f, ref.client);
    if (matchesHash(r) !== asked.matches) throw new FactoryError(`Nothing was approved: what Clay says about ${ref.client}'s deal owners changed since the plan asked. See it with gw client reps ${ref.client}, confirm it there, then approve with "${asked.name}: ${USE_LIST}".`);
    return keep(proposedReps(r), comment);
  }
  const said = readRepAnswer(asked.owners, answer);
  // Names and addresses go to the client's list alone: the approval, its events and what Build reads say only that the list is used.
  const elsewhere = [...read.answers].filter(([name]) => name !== asked.name).map(([, a]) => a);
  const lines = linesOf(comment);
  const words = lines.map((l) => l.replaceAll(answer, USE_LIST));
  const left = words.map((l) => elsewhere.reduce((x, a) => x.replaceAll(a, ""), l)).join("\n");
  if (elsewhere.includes(answer) || !words.some((l, i) => l !== lines[i]) || /\S@\S/.test(left) || said.some((x) => x.name && left.toLowerCase().includes(x.name.toLowerCase()))) {
    throw new FactoryError(`Nothing was approved: names and emails of reps go on ${ref.client}'s private rep list, and nowhere else in an approval. Answer question ${asked.name} once, on its own ("${asked.name}: …"), with nothing about reps in the rest.`);
  }
  return keep(said, words.join("\n"));
}

const told = (clientId: string, saved: RepsSaved, said: readonly RepSaid[]): string[] => {
  const { reps } = saved.record;
  return [
    `Saved to ${clientId}'s rep list, for this play and the next ones:`,
    ...said.map((x) => `  ${x.ownerId}: ${repLine(reps, repOf(reps, x.ownerId)!)}`),
  ];
};

/** One line under the rule every surface shows first at Gate A. */
export const NOTHING_HANDED_OFF = "Without this, nothing will be handed off";

/** The list, or why it can't be read: a view says so instead of failing. */
const readable = (f: Factory, clientId: string): RepsRecord | string => {
  try {
    return loadReps(f, clientId);
  } catch (e) {
    if (e instanceof FactoryError) return e.message;
    throw e;
  }
};

/** What leaves every row with nobody, first the client's reps, then each open to-do the plan says holds or drops every row. */
export function nothingHandedOff(f: Factory, play: PlayState): { key: string; text: string }[] {
  if (play.deliverable !== "workflow") return [];
  const dir = playDir(f, play);
  const out: { key: string; text: string }[] = [];
  const r = routesToReps(dir) ? readable(f, play.client) : null;
  if (typeof r === "string") out.push({ key: "client reps", text: `${NOTHING_HANDED_OFF}: ${r}` });
  else if (r) {
    const gets = (id: string) => { const rep = repOf(r.reps, id); return !!rep && "to" in handsTo(r.reps, rep); };
    const owners = r.found?.owners.length ? r.found.owners.map((o) => o.ownerId) : r.reps.map((x) => x.ownerId);
    if (!owners.some(gets)) {
      const asked = askedAbout(dir);
      out.push({ key: "client reps", text: `${NOTHING_HANDED_OFF}: no deal owner of ${play.client} has a confirmed rep. ${asked ? `Answer question ${asked.name}, or fill` : "Fill"} in the list: gw client reps ${play.client}` });
    }
  }
  const open = new Set(personTodos(f, play).filter((x) => !x.done && !x.engine).map((x) => x.key));
  for (const x of openTodos(rawPrereqs(dir))) {
    if (!open.has(x.key) || !holdsEveryRow(x)) continue;
    out.push({ key: x.key, text: `${NOTHING_HANDED_OFF}: ${oneLineOf(x.what).replace(/[.\s]+$/, "")} (${x.key})` });
  }
  return out;
}

/** What Gate A says about the client's reps under that: who Clay thinks the unknown owners are, and whose accounts nobody gets. Shown, never written to the play. */
export function repsGateLines(f: Factory, play: PlayState): string[] {
  if (!usesReps(f, play)) return [];
  const r = readable(f, play.client);
  if (typeof r === "string") return []; // nothingHandedOff says it
  const matched = unknownOwners(r).filter((o) => o.name && o.email);
  return [
    ...matched.map((o) => `Clay says owner ${o.ownerId} is ${o.name}, ${o.email} (${dealsOf(o)}); nobody has confirmed it`),
    ...heldReps(r.reps).map((x) => `Held: ${x.why}. Say who takes over: gw client reps ${play.client}`),
  ];
}

const OPEN = "<!-- greenware:nothing-handed-off -->";
const CLOSE = "<!-- /greenware:nothing-handed-off -->";
const SECTION = new RegExp(`${OPEN}[\\s\\S]*?${CLOSE}\\n*`);

/** Say it at the top of plan.md too, in the engine's words, so whoever reads the plan can't miss it. */
export function leadPlan(f: Factory, play: PlayState): void {
  const path = join(playDir(f, play), "plan.md");
  const was = readFileSync(path, "utf8");
  const bare = was.replace(SECTION, "");
  const lead = nothingHandedOff(f, play);
  const block = lead.length ? `${OPEN}\n${lead.map((x) => `> **${x.text.replace(/</g, "\\<")}**`).join("\n>\n")}\n${CLOSE}\n\n` : "";
  const at = /^## /m.exec(bare)?.index ?? 0;
  const now = `${bare.slice(0, at)}${block}${bare.slice(at)}`;
  if (now !== was) writeAtomic(path, now);
}

// ---------------------------------------------------------------------------------------------------------------------
// Build, and a list that changes afterwards

/** Why a play that routes to reps can't start Build on this machine, or null. The list stays out of git, so a clone may not have it. */
export function repsMissing(f: Factory, play: PlayState): string | null {
  if (!usesReps(f, play) || currentRepsHash(loadReps(f, play.client))) return null;
  return `This factory has no rep list for ${play.client}, and the plan hands work to its reps. Read and confirm it with gw client reps ${play.client} (or copy clients/${play.client}/${REPS_DIR}/ from the machine that has it), then gw retry ${refString(play)}`;
}

/**
 * Why the draft (`workflows graph get --mode full`) doesn't route by the client's list: one step with the generated code,
 * read by the steps that hand off, none of them reached by a row that has no rep, and no rep's address typed elsewhere.
 * A list that changed while Build ran doesn't fail it: the code it was given at `startedAt` still counts.
 */
export function repsGraphErrors(f: Factory, play: PlayRef, graph: unknown, startedAt: string): { errors: string[]; hash?: string; trustsList?: boolean } {
  if (!routesToReps(playDir(f, play))) return { errors: [] };
  const r = loadReps(f, play.client);
  const nodes = builtNodes(graph);
  const steps = nodes.filter((n) => n.name === REPS_NODE);
  const where = `.greenware/context/client/${REPS_DIR}/${REPS_CODE}`;
  if (steps.length !== 1 || nodeKind(steps[0]!.type) !== "code") return { errors: [`the workflow needs exactly one code step named "${REPS_NODE}", with the code in ${where} unchanged; it has ${steps.length === 1 ? `one of type ${steps[0]!.type}` : steps.length || "none"}`] };
  const step = steps[0]!;
  const errors: string[] = [];
  const hash = codeHash(typeof step.raw.code === "string" ? step.raw.code : "");
  const at = r.versions.map((v) => v.hash).lastIndexOf(hash);
  if (at < 0) errors.push(`"${REPS_NODE}" doesn't hold ${REPS_CODE} as Greenware wrote it. Copy ${where} into the step unchanged: only a person changes who gets what`);
  else if (r.versions[at + 1] && Date.parse(r.versions[at + 1]!.at) < Date.parse(startedAt)) errors.push(`"${REPS_NODE}" holds an earlier version of the client's rep list. Copy ${where} into the step again`);

  const { has, open } = readersOf(graph, step.id);
  const readers = nodes.filter((n) => n.id !== step.id && USES_REP.some((x) => has(n.id, x)));
  if (!readers.length) errors.push(`no step reads the rep from "${REPS_NODE}": pin $.rep_email, $.rep_id or $.rep_name in the step that hands off, never the owner on the record, who may have left`);
  for (const n of readers) if (open(n, "rep")) errors.push(`"${n.name}" uses the rep with nothing to hold a row that has none: put a conditional on $.rep_missing before "${n.name}", and end the row as held with that text as the reason`);
  const { usesCrm, unchecked } = activeCheck(graph, step.id);
  if (usesCrm) for (const name of unchecked) errors.push(`"${name}" hands off without asking the CRM whether the rep still works there. The list is what a person said once, and this draft can look: after "${REPS_NODE}", look rep_id up (Salesforce: SELECT Id, IsActive FROM User WHERE Id = '{{rep_id}}'; HubSpot: hubspot-find-owner, archived), and hold the row, saying which owner isn't active, unless it is`);
  for (const n of nodes) {
    if (n.id === step.id) continue;
    const text = JSON.stringify(n.raw).toLowerCase();
    for (const rep of r.reps) if (rep.email && text.includes(rep.email)) errors.push(`"${n.name}" types the address of the rep with owner ID ${rep.ownerId}. Read it from "${REPS_NODE}" ($.rep_email), so a rep who leaves stops getting handoffs`);
  }
  return { errors, ...(at < 0 ? {} : { hash }), ...(unchecked.length ? { trustsList: true } : {}) };
}

const USES_REP = ["rep_id", "rep_name", "rep_email"];

const actionsOf = (n: BuiltNode): string[] => (Array.isArray(n.raw.tools) ? n.raw.tools : []).flatMap((x) => { const key = (x as { actionKey?: unknown } | null)?.actionKey; return typeof key === "string" ? [key] : []; });
/** Actions that need the client's CRM connection: a draft with one can also ask the CRM who still works there. */
const IN_CRM = /^(?:salesforce|hubspot)-|^(?:create|update|upsert)-object$/;
/** The recorded actions that can read a CRM user (knowledge 07). */
const USER_LOOKUPS = new Set(["salesforce-lookup-via-soql", "salesforce-lookup-record-v2", "salesforce-lookup-by-id", "hubspot-find-owner"]);
const looksUpUser = (n: BuiltNode) => actionsOf(n).some((a) => USER_LOOKUPS.has(a));
const SENDS = new Set(["tool", "agent", "subworkflow"]);

/** The code steps and routes that read a lookup of the rep, and what it says about being active (Salesforce) or archived (HubSpot). */
function activeJudges(graph: unknown, stepId: string): Set<string> {
  const nodes = builtNodes(graph);
  const { has } = readersOf(graph, stepId);
  return new Set(nodes.filter((n) => n.id !== stepId && looksUpUser(n) && USES_REP.some((x) => has(n.id, x))).flatMap((l) => {
    const from = readersOf(graph, l.id);
    return nodes.filter((n) => ["code", "conditional"].includes(nodeKind(n.type) ?? "") && from.any(n.id) && /is_?active|archived/i.test(JSON.stringify(n.raw))).map((n) => n.id);
  }));
}

/**
 * Whether the CRM is asked, when the workflow runs, if the rep still works there: the list is what a person said once, and
 * no free read of Clay shows that someone has left since. `unchecked` are the steps that hand off without it.
 */
function activeCheck(graph: unknown, stepId: string): { usesCrm: boolean; unchecked: string[] } {
  const nodes = builtNodes(graph);
  const { has, reaches } = readersOf(graph, stepId);
  const usesRep = (n: BuiltNode) => USES_REP.some((x) => has(n.id, x));
  const judges = activeJudges(graph, stepId);
  const sends = nodes.filter((n) => n.id !== stepId && SENDS.has(nodeKind(n.type) ?? "") && !looksUpUser(n) && usesRep(n));
  return { usesCrm: nodes.some((n) => actionsOf(n).some((a) => IN_CRM.test(a))), unchecked: sends.filter((n) => reaches(n.id, judges)).map((n) => n.name) };
}

/** The steps of a draft that use the rep a row was given, but for looking them up: a row held for want of one never reaches them. */
export function handoffSteps(graph: unknown): string[] {
  const nodes = builtNodes(graph);
  const step = nodes.find((n) => n.name === REPS_NODE);
  if (!step) return [];
  const { has } = readersOf(graph, step.id);
  const judges = activeJudges(graph, step.id);
  return nodes.filter((n) => n.id !== step.id && !looksUpUser(n) && !judges.has(n.id) && USES_REP.some((x) => has(n.id, x))).map((n) => n.id);
}

/** Record how many real rows reached a handoff in Verify's runs, counted by the engine: every assertion can pass while every row was held. */
export function noteHandoffs(f: Factory, play: PlayRef, snapshotId: string, tested: number, reached: number): void {
  appendEvent(f, play, "note", { repRows: { snapshotId, tested, reached } }, "verify");
}

/** What Gate B says when testing handed nothing to anybody, or null. */
export function nothingReachedARep(f: Factory, ref: PlayRef): string | null {
  const snap = snapshotOf(f, ref);
  if (!snap?.repsHash) return null;
  const rows = readEvents(f, ref).flatMap((e) => { const r = (e.data as { repRows?: { snapshotId?: unknown; tested?: unknown; reached?: unknown } }).repRows; return r?.snapshotId === snap.snapshotId ? [r] : []; }).at(-1);
  if (!rows || rows.reached !== 0) return null;
  return `Nothing was handed off in testing: ${rows.tested ? `none of the ${listed(Number(rows.tested), "real row")} reached a step that uses the rep` : "no real row ran"}, so no check shows that a rep gets anything. Each held row says why in its run in Clay. To test rows whose owner is on the rep list: gw reject ${refString(ref)} --gate B --to verify --comment "run rows whose owner is on the rep list"`;
}

/** What Gate B says of a draft that hands off on the list alone, or null. */
export function trustsListLine(f: Factory, play: PlayState): string | null {
  return play.deliverable === "workflow" && snapshotOf(f, play)?.repsUnchecked ? `This draft uses no CRM, so it trusts ${play.client}'s rep list for who still works there. When a rep leaves, record it: gw client reps ${play.client} --rep '<owner ID> = left, <who> takes over'` : null;
}

/** How the list has changed since a play was built, or null when it hasn't or the play doesn't use it. */
export function repsDrift(f: Factory, ref: PlayRef, hash = snapshotOf(f, ref)?.repsHash): { gone: string[] } | null {
  if (!hash) return null;
  const r = loadReps(f, ref.client);
  if (currentRepsHash(r) === hash) return null;
  const built = r.versions.filter((v) => v.hash === hash).at(-1);
  return { gone: (built?.receives ?? []).filter((id) => repOf(r.reps, id)?.status !== "active") };
}

/** Why a draft can't be published on the list it holds: it still hands work to someone who has left since. */
export function leftSinceBuild(f: Factory, ref: PlayRef, hash: string | undefined): string | null {
  if (!hash) return null;
  const list = readable(f, ref.client);
  if (typeof list === "string") return list;
  const gone = repsDrift(f, ref, hash)?.gone ?? [];
  return gone.length ? `the draft still hands work to ${gone.length === 1 ? "a rep" : `${gone.length} reps`} who left after it was built (owner ${gone.join(", ")}); reject to Build so it uses the current rep list: ${rebuild(ref)}` : null;
}
const rebuild = (ref: PlayRef) => `gw reject ${refString(ref)} --gate B --to build --comment "use the current rep list"`;

/** What a person is told about a play built on an earlier list, wherever the play is shown. Null when there is nothing to say. */
export function repsChangedLine(f: Factory, play: PlayState): string | null {
  if (play.deliverable !== "workflow" || !snapshotOf(f, play)?.repsHash) return null;
  const list = readable(f, play.client);
  if (typeof list === "string") return list;
  const drift = repsDrift(f, play);
  if (!drift) return null;
  const gone = drift.gone.length ? ` It still hands work to ${listed(drift.gone.length, "rep")} who left (owner ${drift.gone.join(", ")}).` : "";
  const live = play.status === "done";
  const change = live ? `gw idea ${play.client} "change ${refString(play)}: use the current rep list"` : rebuild(play);
  return `${play.client}'s rep list changed after this ${live ? "workflow was published. It keeps running" : "play was built. It keeps working"} on the earlier list.${gone} To use the new one: ${live || (play.stage === "gate_b" && play.status === "gate") ? change : `at Gate B, ${change}`}`;
}

/** Tell every play that holds, or is being built with, an earlier list. The event says that it changed, never who. */
export function announceReps(f: Factory, clientId: string): string[] {
  const current = currentRepsHash(loadReps(f, clientId));
  return listPlays(f, clientId).filter((play) => {
    if (play.status === "retired" || !usesReps(f, play)) return false;
    const built = snapshotOf(f, play)?.repsHash;
    if (built === current || (!built && play.stage !== "build")) return false;
    appendEvent(f, play, "note", { message: "The client's rep list changed after this play was built with it. The play keeps working on the earlier list" });
    return true;
  }).map(refString);
}
