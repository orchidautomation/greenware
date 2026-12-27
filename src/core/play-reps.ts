import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clayxReads } from "../clay/clayx.ts";
import { checksBefore, type DraftFacts, draftFacts, leavesClay, type ReadJson, routesWhen, stepWrites } from "./draft-reach.ts";
import { loadClient, type Factory, FactoryError } from "./factory.ts";
import { writeArtifact } from "./artifacts.ts";
import { writeAtomic } from "./fsutil.ts";
import { canonical } from "./integrity.ts";
import { isLiveRun } from "./made-guard.ts";
import { type BuiltNode, builtNodes, holdsEveryRow, oneLineOf, openTodos, rawPrereqs, readersOf } from "./open-settings.ts";
import { type GraphEdge, nodeKind, pathTriggers, planGraph, resolvePathNode } from "./plan-graph.ts";
import { appendEvent, listPlays, type PlayRef, playDir, readEvents, refString } from "./play.ts";
import { isSetAside, linesOf, setAsideWithout } from "./reasons.ts";
import {
  checkReps, codeHash, currentRepsHash, dealsOf, handsTo, heldReps, loadReps, ownerKey, proposalsHash, proposedReps, readRep, readsAs, REP_FORM, repLine, repOf, type RepSaid, repWords, type RepsRecord, type RepsSaved, REPS_CODE, REPS_DIR,
  REPS_NODE, REPS_OUTPUTS, repsPart, ensureReps, saveReps, saysInFull, unknownOwners,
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
    // A play that hands nothing to a rep plans on; repsUnread stops one that does.
    const r = readable(f, play.client);
    return `\n\n## The client's sales reps\n\nGreenware keeps one list of this client's reps (owner ID, name, work email, whether they left and who takes over). When this play hands anything to a rep, put exactly one code node named \`${REPS_NODE}\` in \`## Graph\`, after the step that finds the record's owner and before every step that needs the rep. Greenware writes its code. It takes \`owner_id\` and gives ${Object.keys(REPS_OUTPUTS).map((x) => `\`${x}\``).join(", ")}, all text. \`rep_missing\` is empty when there is a rep, else the reason: a blank owner, one who isn't on the list, or one who left with nobody to take over. Put a conditional on it, and end those rows held with that reason. Send only to the step's outputs, never to the owner on the record: that person may have left. Let an inactive owner through to the step, which knows who takes over. The list is what a person said once, so when the workflow uses the CRM, look \`rep_id\` up there after the step and hold the row unless that rep is active.\n\nNever ask for reps' names, emails or ids in a to-do, a setting or a decision, and write none in the plan: Greenware asks at Gate A for owners it doesn't know, and saves the answer for the next play. Give at least one assertion a \`pathNode\` after \`${REPS_NODE}\`, so a handoff is proven on a row that reached it. A play that hands nothing to a rep leaves the node out.\n\nOn the list now:\n${typeof r === "string" ? "- the list can't be read, which a person has to settle" : expected(r)}\n`;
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

const REPS = "(?:reps?|AEs?|account executives?|sales ?people|deal owners?|account owners?)";
/** An address, never an email account to connect or an email that goes out. */
const DETAILS = "(?:e-?mails?(?! (?:accounts?|mailbox(?:es)?|inbox(?:es)?|domains?|signatures?|templates?|sequences?|sends?|sending|go(?:es)?)\\b)|slack (?:user )?ids?|contact details)";
/** A to-do that asks for what the rep list holds. */
const ASKS_FOR_REPS = new RegExp(`\\b${REPS}\\b['’]?s?[^.;]{0,60}\\b${DETAILS}\\b|\\b${DETAILS}\\b[^.;]{0,40}\\b(?:of|for) (?:the |each |every |all )?(?:sales )?${REPS}\\b`, "i");
/** Whether a text holds this address itself, not one that only ends or starts with it. */
const holdsAddress = (text: string, email: string): boolean => new RegExp(`(?<![\\w.+%-])${email.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-]|\\.\\w)`, "i").test(text);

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
  // One that can't be read is a person's to put right: repsUnread says so, and no other plan can.
  const list = readable(f, play.client);
  const emails = typeof list === "string" ? [] : list.reps.flatMap((r) => (r.email ? [{ ...r, email: r.email }] : []));
  for (const file of PLAN_FILES) {
    const text = existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : "";
    for (const r of emails) if (holdsAddress(text, r.email)) errors.push(`${file} holds the work email of the rep with owner ID ${r.ownerId}. Play files can be committed and shared: name reps by owner ID, and let "${REPS_NODE}" give the address`);
  }
  return errors;
}

/** Why a plan that hands work to reps can't go on: their list can't be read. Null for every other play, which doesn't need it. */
export function repsUnread(f: Factory, play: PlayState): string | null {
  const list = usesReps(f, play) ? readable(f, play.client) : null;
  return typeof list === "string" ? list : null;
}

/** The decision the engine adds at Gate A. Its id is Greenware's: one a plan wrote under it is replaced. */
export const REPS_DECISION = "client-reps";
const HOLD = "hold-their-accounts";
const USE_LIST = "use-the-list";
const MATCHES = "accept-the-matches";
/** Owners named in the question; the rest are counted and stay held until the list has them. */
const ASKED = 5;

/** The one question about owners nobody has identified, or null when there is none to ask. */
export function repsDecision(clientId: string, r: RepsRecord): Record<string, unknown> | null {
  const open = unknownOwners(r);
  const nobody = !r.reps.some((rep) => "to" in handsTo(r.reps, rep));
  if (!open.length && !nobody) return null;
  const matched = proposedReps(r).length;
  const asked = open.slice(0, ASKED);
  const deals = (o: { won: number; open: number }) => [o.won ? `${o.won} won` : "", o.open ? `${o.open} open` : ""].filter(Boolean).join(", ");
  const more = open.length - asked.length;
  const form = 'Write a name, a work email and "active", or "left" and who takes over';
  const question = asked.length
    ? `Who ${asked.length === 1 ? "is this deal owner" : "are these deal owners"}? ${form}${asked.length > 1 ? ', in this order with " | " between them' : ""}. ${asked.map((o) => `${o.ownerId} (${deals(o)})`).join(", ")}${more ? `, and ${more} more, who stay held until the rep list has them` : ""}`
    : `Who are ${clientId}'s reps? Greenware found no deal owner to ask about. Write each as an owner ID = a name, a work email, active, with " | " between them`;
  return {
    id: REPS_DECISION, question, recommended: matched ? MATCHES : HOLD,
    options: [
      ...(matched ? [{ id: MATCHES, action: "approve", what: `Use the names and emails Clay has for ${matched === open.length ? "them" : `${matched} of them, and hold what the others own for review`}` }] : []),
      { id: HOLD, action: "approve", what: "Hold what they own for review, with the reason on each row" },
      { id: USE_LIST, action: "approve", what: "Use the client's rep list as it stands at approval" },
    ],
    owners: asked.map((o) => o.ownerId),
    ...(matched ? { matches: proposalsHash(r) } : {}),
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
    const was = loadReps(f, play.client).found;
    const problems = await repsPart.collect(f, loadClient(f, play.client));
    // A read that worked is on record under its own time; one that didn't leaves the last one there.
    const unread = loadReps(f, play.client).found?.at === was?.at;
    if (unread || ownersUnread(f, play)) appendEvent(f, play, "note", { repOwners: { unread: unread ? problems.join("; ") : null } }, play.stage);
    ensureReps(f, play.client);
    if (problems.length) appendEvent(f, play, "note", { message: problems.join("; ") }, play.stage);
    decision = repsDecision(play.client, loadReps(f, play.client));
  }
  // First, because without an answer nothing may be handed off.
  const decisions = decision ? [decision, ...others] : others;
  if (canonical(decisions) !== canonical(raw.decisions ?? [])) writeArtifact(dir, "prereqs.json", { ...raw, decisions });
}

/** Why Plan couldn't read who owns the client's deals, or null when it could. */
const ownersUnread = (f: Factory, ref: PlayRef): string | null =>
  readEvents(f, ref).flatMap((e) => { const r = (e.data as { repOwners?: { unread?: unknown } }).repOwners; return r ? [typeof r.unread === "string" ? r.unread : null] : []; }).at(-1) ?? null;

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
      : `Nothing was approved: the answer doesn't say who is who. ${owners.length ? `Give ${owners.length} answers in the order asked, with " | " between them, or start` : "Start"} each with its owner ID: "${owners[0] ?? "<owner ID>"} = Riley Novak, riley@acme.example, active | …".`);
  }
  const stray = owners.length ? said.filter((x) => x.id !== null && !owners.some((o) => ownerKey(o) === ownerKey(x.id!))) : [];
  if (stray.length) throw new FactoryError(`Nothing was approved: the question isn't about owner ${stray.map((x) => x.id).join(", ")}. It asks about ${owners.join(", ")}. Anyone else goes on the list with gw client reps.`);
  return said.map((x, i) => readRep(x.id ?? owners[i]!, x.text));
}

/** The answer that saves these reps as they are read, for a question about these owners. */
const inFull = (owners: readonly string[], said: readonly RepSaid[]): string => said.map((x) => (owners.length === 1 ? "" : `${x.ownerId} = `) + repWords(x)).join(" | ");

/** Whether each answer says all of what it saves, and for whom. */
const saidInFull = (owners: readonly string[], said: readonly RepSaid[], answer: string): boolean => {
  const parts = answer.split("|").map((x) => x.trim()).filter(Boolean);
  return said.every((x, i) => (owners.length === 1 && saysInFull(x, parts[i]!)) || saysInFull(x, /^[A-Za-z0-9_-]+\s*[=:]\s*(.+)$/.exec(parts[i]!)?.[1] ?? ""));
};

/** A person's own words about the reps as gw reads them: what is shown before anything is saved, and the answer that says it in full. Null when they didn't answer that question so. */
export function repsReadBack(f: Factory, ref: PlayRef, read: { answers: ReadonlyMap<string, string>; picked: ReadonlyMap<string, unknown> }): { name: string; answer: string; reads: string; inFull: string } | null {
  const asked = askedAbout(playDir(f, ref));
  const answer = asked && !read.picked.has(asked.name) ? read.answers.get(asked.name) : undefined;
  if (!asked || answer === undefined) return null;
  const said = readRepAnswer(asked.owners, answer);
  return { name: asked.name, answer, reads: readsAs(said), inFull: inFull(asked.owners, said) };
}

export interface RepsRuling {
  /** The approval's words with the person's details taken out: what goes on record. */
  comment: string;
  /** Saves them on the client's list. Call it once nothing else can refuse the approval. */
  save: () => string[];
}

/** Whether a text names this person. */
const namesPerson = (text: string, name: string) => new RegExp(`(?<![\\p{L}\\p{M}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{M}])`, "iu").test(text);

/**
 * What the person answered about the client's reps, read from an approval whose words were already read (`answers` and
 * `picked`, by the decision's number). `shown` holds the words the popup or the board showed them as gw reads them, and
 * `isAnswer` says whether a text answers the question with this number. Null when the play has nothing to do with reps.
 * Throws, with nothing saved, when the answer can't be used, or was never shown as it reads.
 */
export function repsRuling(f: Factory, ref: PlayState, read: { answers: ReadonlyMap<string, string>; picked: ReadonlyMap<string, { id: string | null }> }, comment: string | undefined, by: string, shown: readonly string[], isAnswer: (text: string, name: string) => boolean): RepsRuling | null {
  const asked = askedAbout(playDir(f, ref));
  if (!comment || (!asked && !usesReps(f, ref))) return null;
  const list = readable(f, ref.client);
  const known = typeof list === "string" ? [] : [...list.reps, ...proposedReps(list)];
  const answer = asked ? read.answers.get(asked.name) : undefined;
  const pick = asked ? read.picked.get(asked.name) : undefined;
  const own = asked && answer !== undefined && !pick ? readRepAnswer(asked.owners, answer) : [];
  const personal = (text: string) => (asked && /\S@\S/.test(text)) || [...own, ...known].some((x) => (x.name && namesPerson(text, x.name)) || (x.email && holdsAddress(text, x.email)));

  // Names and addresses go to the client's list alone: the approval, its events and what Build reads say only that the list is used.
  // What was set aside decides nothing, so an answer about reps in it is left out.
  const lines = linesOf(comment).map((line) => (isSetAside(line) ? setAsideWithout(line, (w) => (!!asked && isAnswer(w, asked.name)) || personal(w), (w) => /^\W*(?:question |q)?[\w-]+\W*[:=.)]\s/i.test(w), "an answer about the client's reps, left out here") : line));
  const words = own.length ? lines.map((l) => (isSetAside(l) ? l : l.replaceAll(answer!, USE_LIST))) : lines;
  const elsewhere = [...read.answers].filter(([name]) => name !== asked?.name).map(([, a]) => a);
  if ((own.length && (elsewhere.includes(answer!) || !words.some((l, i) => l !== lines[i]))) || personal(words.join("\n"))) {
    throw new FactoryError(`Nothing was approved: names and emails of reps go on ${ref.client}'s private rep list, and nowhere else in an approval. ${asked ? `Answer question ${asked.name} once, on its own ("${asked.name}: …"), with nothing about reps in the rest.` : `Say it by owner ID, or put it on the list: gw client reps ${ref.client}`}`);
  }
  const keep = (said: RepSaid[]): RepsRuling => {
    if (said.length) checkReps(f, ref.client, said);
    return { comment: words.join("\n"), save: () => (said.length ? told(ref.client, saveReps(f, ref.client, said, by), said) : []) };
  };
  if (pick?.id === MATCHES) {
    const r = loadReps(f, ref.client);
    if (proposalsHash(r) !== asked!.matches) throw new FactoryError(`Nothing was approved: what Clay says about ${ref.client}'s deal owners changed since the plan asked. See it with gw client reps ${ref.client}, confirm it there, then approve with "${asked!.name}: ${USE_LIST}".`);
    return keep(proposedReps(r));
  }
  if (own.length && !shown.some((w) => w.includes(answer!)) && !saidInFull(asked!.owners, own, answer!)) {
    throw new FactoryError(`${readsAs(own)}. Nothing was approved yet. If that is right, answer with it in full: "${asked!.name}: ${inFull(asked!.owners, own)}"`);
  }
  return keep(own);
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
  const unread = ownersUnread(f, play);
  return [
    ...(unread === null ? [] : [`Greenware couldn't read who owns ${play.client}'s deals while planning (${unread || "Clay gave no answer"}), so an owner who isn't on the rep list wasn't asked about, and what they own would be held. Read them again: gw client reps ${play.client} --refresh`]),
    ...matched.map((o) => `Clay says owner ${o.ownerId} is ${o.name}, ${o.email} (${dealsOf(o)}); nobody has confirmed it. A yes saves them as active`),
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
  if (!usesReps(f, play)) return null;
  const list = readable(f, play.client);
  if (typeof list === "string" || currentRepsHash(list)) return typeof list === "string" ? list : null;
  return `This factory has no rep list for ${play.client}, and the plan hands work to its reps. Read and confirm it with gw client reps ${play.client} (or copy clients/${play.client}/${REPS_DIR}/ from the machine that has it), then gw retry ${refString(play)}`;
}

/**
 * Why the draft (`workflows graph get --mode full`) doesn't route by the client's list: one step with the generated code,
 * read by the steps that hand off, none of them reached by a row that has no rep, and no rep's address typed elsewhere.
 * A list that changed while Build ran doesn't fail it: the code it was given at `startedAt` still counts.
 */
export function repsGraphErrors(f: Factory, play: PlayRef, graph: unknown, startedAt: string, read: ReadJson = () => undefined): { errors: string[]; hash?: string; trustsList?: boolean } {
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
  const { unchecked } = repFlow(graph, step.id, draftFacts(f, play, read));
  const usesCrm = nodes.some((n) => actionsOf(n).some((a) => IN_CRM.test(a)));
  for (const { node, gives } of unchecked) {
    if (gives === "owner") errors.push(`"${node.name}" sends to the owner on the record, who may have left. Send to the rep "${REPS_NODE}" gives ($.rep_id or $.rep_email), which names who takes over`);
    else if (usesCrm) errors.push(`"${node.name}" hands off without asking the CRM whether the rep still works there. The list is what a person said once, and this draft can look: after "${REPS_NODE}", look rep_id up (Salesforce: SELECT Id, IsActive FROM User WHERE Id = '{{rep_id}}'; HubSpot: hubspot-find-owner, archived). Put a conditional between that lookup and "${node.name}" that reads its answer, with "${node.name}" only on the active route and the other route ending held, saying which owner isn't active. A code step alone holds nothing back`);
  }
  for (const n of nodes) {
    if (n.id === step.id) continue;
    const text = JSON.stringify(n.raw);
    for (const rep of r.reps) if (rep.email && holdsAddress(text, rep.email)) errors.push(`"${n.name}" types the address of the rep with owner ID ${rep.ownerId}. Read it from "${REPS_NODE}" ($.rep_email), so a rep who leaves stops getting handoffs`);
  }
  return { errors, ...(at < 0 ? {} : { hash }), ...(!usesCrm && unchecked.some((x) => x.gives !== "owner") ? { trustsList: true } : {}) };
}

const USES_REP = ["rep_id", "rep_name", "rep_email"];

const actionsOf = (n: BuiltNode): string[] => (Array.isArray(n.raw.tools) ? n.raw.tools : []).flatMap((x) => { const key = (x as { actionKey?: unknown } | null)?.actionKey; return typeof key === "string" ? [key] : []; });
/** Actions that need the client's CRM connection: a draft with one can also ask the CRM who still works there. */
const IN_CRM = /^(?:salesforce|hubspot)-|^(?:create|update|upsert)-object$/;
/** The recorded actions that can read a CRM user (knowledge 07). */
const USER_LOOKUPS = new Set(["salesforce-lookup-via-soql", "salesforce-lookup-record-v2", "salesforce-lookup-by-id", "hubspot-find-owner"]);
const looksUpUser = (n: BuiltNode) => actionsOf(n).length > 0 && actionsOf(n).every((a) => USER_LOOKUPS.has(a));
/** A step that names an output of the reps step with no pin to say where it is from. */
const NAMES_REP = /(?<!\w)rep_(?:id|name|email)(?!\w)/;

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => !!v && typeof v === "object" && !Array.isArray(v);
/** Every pin in a step: the input it fills, and the step and path it reads. */
const pinsOf = (v: unknown, input = ""): { from: string; path: string; input: string }[] => {
  if (Array.isArray(v)) return v.flatMap((x) => pinsOf(x, input));
  if (!isRecord(v)) return [];
  const path = v.sourcePath ?? v.path;
  // An edge names a sourceNode too, with no path: it wires the step, and brings nothing.
  const from = typeof v.sourceNodeId === "string" ? v.sourceNodeId : typeof v.sourceNode === "string" && path !== undefined ? v.sourceNode : null;
  return [...(from ? [{ from, path: String(path ?? "$"), input }] : []), ...Object.entries(v).flatMap(([k, x]) => pinsOf(x, k))];
};

/** What a conditional's rule comes to when `leaf` settles a comparison by its input, operator and value: true, false, or null when something else decides. */
function comesTo(condition: unknown, leaf: (input: string, operator: string, value: unknown) => boolean | null): boolean | null {
  if (!isRecord(condition)) return null;
  if (Array.isArray(condition.items)) {
    const items = condition.items.map((i) => comesTo(i, leaf));
    const [all, one] = condition.combinationMode === "And" ? [true, false] : condition.combinationMode === "Or" ? [false, true] : [null, null];
    return !items.length || all === null ? null : items.includes(one) ? one : items.every((x) => x === all) ? all : null;
  }
  return Array.isArray(condition.dataPath) && condition.dataPath.length === 1 ? leaf(String(condition.dataPath[0]), String(condition.operator), condition.value) : null;
}

/** Whether a rule on a rep's state is true for one who left. `active` inputs are true for someone who works there, `gone` ones hold true, or a reason, for someone who doesn't. */
function whenGone(says: "active" | "gone" | undefined, operator: string, value: unknown): boolean | null {
  if (!says) return null;
  const gone = says === "gone";
  if (operator === "True" || operator === "False") return (operator === "True") === gone;
  if (operator !== "Equal" && operator !== "NotEqual") return null;
  const v = String(value ?? "").trim().toLowerCase();
  // An empty reason is what someone active has; what an empty "active" means, nobody can tell.
  const same = v === "" ? (gone ? false : null) : ["true", "yes", "active"].includes(v) ? gone && v !== "active" : ["false", "no", "inactive"].includes(v) ? !gone || v === "inactive" : null;
  return same === null ? null : operator === "Equal" ? same : !same;
}

/** An output that says how a check went, not who gets the work. */
const SAYS_HOW = /(?:active|archived|missing|held|hold|reason|why|error|success|status|route|outcome|check|message|note|summary|text|told|took_over_from)$/i;
/** An output of a step that may be a person, when the step was given one. */
const A_PERSON = /^\$?$|(?:owner|rep|assignee|recipient|user|person|contact|email|to|who|id)$/i;
/** An action's input that is read, not one that says who gets it. */
const TEXT_INPUT = /(?:^|[|._ -])(?:text|body|message|summary|subject|description|content|blocks?|title|notes?|comments?)$/i;

/** Who a step hands something to: the rep, the owner on the record, or somebody Greenware can't tell. */
type Gives = "rep" | "owner" | "unsure";
interface RepWriter {
  node: BuiltNode;
  gives: Gives;
  /** Whether what it does may leave Clay. */
  outside: boolean;
  /** A note that names the rep in its text, on a route that someone active never takes: it hands nothing to anybody. */
  note: boolean;
}

interface RepFlow {
  /** The lookups of the rep in the CRM. */
  lookups: BuiltNode[];
  /** Every step that may write or send and is given a rep or the record's owner, however many steps carry it there. What Greenware can't tell counts. */
  writers: RepWriter[];
  /** Those a row can reach from the reps step on, the held routes too. */
  later: ReadonlySet<string>;
  /** Those that may get someone who left: no conditional that reads the CRM's answer keeps them to its active route. */
  unchecked: RepWriter[];
}

/** Where the rep, and the owner on the record, go in a draft. */
function repFlow(graph: unknown, stepId: string, facts: DraftFacts): RepFlow {
  const nodes = builtNodes(graph);
  const pins = new Map(nodes.map((n) => [n.id, pinsOf(n.raw)]));
  const text = new Map(nodes.map((n) => [n.id, JSON.stringify(n.raw)]));
  const kind = (n: BuiltNode) => nodeKind(n.type) ?? "";
  const pinned = (n: BuiltNode) => pins.get(n.id)!;
  /** Names a step fills in with no pin: {{x}} comes from the steps before it. */
  const loose = (n: BuiltNode) => [...text.get(n.id)!.matchAll(/\{\{\s*([A-Za-z_]\w*)/g)].map((m) => m[1]!).filter((x) => !pinned(n).some((p) => p.input === x));

  // ---- the ways through the draft
  const routes = (is: Parameters<typeof routesWhen>[1]) => routesWhen(graph, is)
    // With a connection that can't be read, any step may follow any other.
    ?? nodes.flatMap((x) => nodes.map((y) => ({ from: x.id, to: y.id, taken: null as boolean | null, isDefault: false, named: false })));
  const missing = new Map(nodes.map((n) => {
    // With no pin of its own, an input of that name is filled in from the step.
    const own = pinned(n).filter((p) => p.from === stepId && /(?:^|\.)rep_missing$/.test(p.path)).map((p) => p.input);
    return [n.id, new Set(pinned(n).some((p) => p.input === "rep_missing") ? own : [...own, "rep_missing"])];
  }));
  const gateId = (gate: Raw) => String(gate.id ?? gate.nodeId);
  const all = routes(() => null);
  const withRep = routes((gate, condition) => comesTo(condition, (input, operator, value) =>
    !missing.get(gateId(gate))?.has(input) || typeof value !== "string" || !["Equal", "NotEqual"].includes(operator) ? null : (value === "") === (operator === "Equal"))).filter((e) => e.taken !== false);
  const from = (ways: readonly { from: string; to: string }[], first: readonly string[], past: ReadonlySet<string> = new Set()): Set<string> => {
    const met = new Set(first);
    for (const id of met) if (!past.has(id)) for (const e of ways) if (e.from === id) met.add(e.to);
    return met;
  };
  // The draft may name its trigger only in the connections, so a start is a step with no listed step before it. With none, every step may be one.
  const ids = new Set(nodes.map((n) => n.id));
  const starts = [...ids].filter((id) => !all.some((e) => e.to === id && e.from !== id && ids.has(e.from)));
  const roots = starts.length ? starts : [...ids];

  // ---- who carries the rep, and who the record's owner
  const readsRep = (n: BuiltNode) => n.id !== stepId && (pinned(n).some((p) => p.from === stepId && !/(?:^|\.)(?:rep_missing|took_over_from)$/.test(p.path)) || NAMES_REP.test(text.get(n.id)!));
  const past = from(withRep, [stepId]);
  const readers = nodes.filter((n) => past.has(n.id) && readsRep(n));
  const after = from(withRep, readers.map((n) => n.id));
  /** Nothing shows what it is given. */
  const opaque = (n: BuiltNode) => !pinned(n).length && (kind(n) === "code" ? typeof n.raw.code !== "string" || /\bcontext\.get/.test(n.raw.code) : !/nputMappingConfig"/.test(text.get(n.id)!));
  const spread = (seeds: readonly string[], takes: (n: BuiltNode, has: ReadonlySet<string>) => boolean): Set<string> => {
    const has = new Set(seeds);
    for (let grew = true; grew;) {
      const more = nodes.filter((n) => n.id !== stepId && !has.has(n.id) && takes(n, has));
      more.forEach((n) => has.add(n.id));
      grew = more.length > 0;
    }
    return has;
  };
  const reps = spread(readers.map((n) => n.id), (n, has) => pinned(n).some((p) => has.has(p.from) && !SAYS_HOW.test(p.path)));
  const unsure = (n: BuiltNode) => after.has(n.id) && (opaque(n) || loose(n).length > 0);
  // A step between that can't be told may pass the rep on.
  const maybe = spread(nodes.filter((n) => unsure(n)).map((n) => n.id), (n, has) => after.has(n.id) && pinned(n).some((p) => has.has(p.from) && !SAYS_HOW.test(p.path)));
  const step = nodes.find((n) => n.id === stepId)!;
  const source = pinned(step).filter((p) => p.input === "owner_id");
  const isOwner = (p: { from: string; path: string }) => p.from !== stepId && !SAYS_HOW.test(p.path) && (/owner/i.test(p.path) || source.some((o) => o.from === p.from && o.path === p.path));
  const owners = spread([], (n, has) => pinned(n).some((p) => isOwner(p) || (has.has(p.from) && A_PERSON.test(p.path) && !SAYS_HOW.test(p.path))));
  const ownerInputs = (n: BuiltNode) => [...pinned(n).filter((p) => isOwner(p) || (owners.has(p.from) && A_PERSON.test(p.path) && !SAYS_HOW.test(p.path))).map((p) => p.input), ...loose(n).filter((x) => /owner/i.test(x))];
  const repInputs = (n: BuiltNode) => [...pinned(n).filter((p) => (p.from === stepId || reps.has(p.from)) && !SAYS_HOW.test(p.path)).map((p) => p.input), ...loose(n)];
  const mapped = (v: unknown): [string, string][] => (Array.isArray(v) ? v.flatMap(mapped) : !isRecord(v) ? [] : Object.entries(v).flatMap(([k, x]) => (k === "inputMappingConfig" && isRecord(x) ? Object.entries(x).map(([key, y]): [string, string] => [key, JSON.stringify(y)]) : mapped(x))));
  /** Whether these fill more of an action than a text a person reads: "owner 005… left", posted to the team, hands them nothing. */
  const beyondText = (n: BuiltNode, names: readonly string[]): boolean => {
    const inputs = mapped(n.raw);
    return names.some((x) => {
      const used = inputs.filter(([, v]) => new RegExp(`\\{\\{\\s*${x}\\b`).test(v) || v.includes(`"${x}"`));
      return !used.length || used.some(([key]) => !TEXT_INPUT.test(key));
    });
  };

  // ---- the steps that write
  const writes = nodes.flatMap((n): Omit<RepWriter, "note">[] => {
    if (n.id === stepId || kind(n) === "trigger" || looksUpUser(n)) return [];
    const does = stepWrites(graph, n.id, false, facts);
    if (does && !does.length) return [];
    const gives: Gives | null = after.has(n.id) && reps.has(n.id) ? "rep" : beyondText(n, ownerInputs(n)) ? "owner" : maybe.has(n.id) || opaque(n) ? "unsure" : null;
    return gives ? [{ node: n, gives, outside: !does || does.some(leavesClay) }] : [];
  });

  // ---- the conditionals that read the CRM's answer
  const holdsBack = (lookups: readonly BuiltNode[]) => {
    const users = new Set(lookups.map((n) => n.id));
    const asks = (n: BuiltNode) => pinned(n).some((p) => users.has(p.from)) && /is_?active|archived/i.test(text.get(n.id)!);
    const judges = spread(nodes.filter((n) => ["code", "merge"].includes(kind(n)) && asks(n)).map((n) => n.id), (n, has) => ["code", "merge"].includes(kind(n)) && pinned(n).some((p) => has.has(p.from)));
    const gates = nodes.filter((n) => kind(n) === "conditional" && (asks(n) || pinned(n).some((p) => judges.has(p.from))));
    const says = (gate: Raw, input: string) => {
      const paths = (pins.get(gateId(gate)) ?? []).filter((p) => p.input === input && (users.has(p.from) || judges.has(p.from))).map((p) => p.path);
      return paths.length !== 1 ? undefined : /inactive|archived|missing|held|hold|reason|why|left|gone/i.test(paths[0]!) ? "gone" as const : /active|works/i.test(paths[0]!) ? "active" as const : undefined;
    };
    const ways = routes((gate, condition) => comesTo(condition, (input, operator, value) => whenGone(says(gate, input), operator, value)));
    /** Whether someone the CRM says has left can't get from this conditional to the step. Where its rule can't be told, one route at least must not lead there. */
    const keeps = (gate: BuiltNode, id: string): boolean => {
      const out = ways.filter((e) => e.from === gate.id);
      const leads = out.filter((e) => from(all, [e.to]).has(id));
      if (leads.some((e) => !e.named)) return false;
      return out.some((e) => e.taken !== null) ? leads.every((e) => e.taken === false) : leads.length < out.length || !out.some((e) => e.isDefault);
    };
    /** Whether a step is only on the other routes of this conditional than the one for someone active. */
    const offActive = (gate: BuiltNode, id: string): boolean => {
      const out = ways.filter((e) => e.from === gate.id);
      const leads = (e: { to: string }) => from(all, [e.to]).has(id);
      return out.some((e) => e.taken === false && !leads(e)) && out.every((e) => !leads(e) || (e.named && e.taken !== false)) && !from(withRep, [stepId], new Set([gate.id])).has(id);
    };
    return { gates, keeps, offActive };
  };
  const users = nodes.filter(looksUpUser);
  const lookups = users.filter(readsRep);
  const [forRep, forOwner] = [holdsBack(lookups), holdsBack(users)];
  const writers = writes.map((w): RepWriter => {
    const names = repInputs(w.node);
    return { ...w, note: w.gives === "rep" && names.length > 0 && !beyondText(w.node, names) && forRep.gates.some((g) => forRep.offActive(g, w.node.id)) };
  });
  const unchecked = writers.filter(({ node, gives, outside, note }) => {
    if (note) return false;
    const { gates, keeps } = gives === "owner" ? forOwner : forRep;
    // What stays inside Clay may record who was not active; what leaves it goes to somebody.
    const holds = new Set(gates.filter((g) => !outside || keeps(g, node.id)).map((g) => g.id));
    if (gives === "owner") return outside && from(all, roots, holds).has(node.id);
    return after.has(node.id) && from(withRep, [stepId], holds).has(node.id);
  });
  return { lookups, writers, later: from(all, [stepId]), unchecked };
}

/** Why a real row reached no handoff. Kinds, never the step's own text: that can name a rep, and the event log is committed. */
const STOPPED = {
  no_owner: "the record has no owner",
  not_listed: "the owner isn't on the rep list",
  left: "the owner left, and nobody active takes over",
  inactive: "the CRM says the rep isn't active",
  not_found: "the CRM lookup didn't show whether the rep is active",
  later: "a later step stopped it after a rep was found",
  earlier: "it stopped before the rep was looked up",
  unknown: "Clay didn't show what the rep step or the CRM lookup gave",
} as const;
type Stopped = keyof typeof STOPPED;

/** Every value under these names, however deep: Clay declares no shape for what a CRM lookup returns. */
function valuesOf(value: unknown, name: RegExp): unknown[] {
  if (Array.isArray(value)) return value.flatMap((x) => valuesOf(x, name));
  if (!value || typeof value !== "object") return [];
  return Object.entries(value).flatMap(([k, v]) => [...(name.test(k) ? [v] : []), ...valuesOf(v, name)]);
}

/** Why nobody gets one row, from what the reps step and the lookups of the rep returned in its run, or null when it has an active rep. `asks` says whether the draft looks the rep up. An answer of undefined is one Clay didn't give. */
function whyStopped(missing: unknown, lookups: readonly unknown[], asks: boolean): Stopped | null {
  if (typeof missing !== "string") return "unknown";
  if (missing) return /has no owner$/.test(missing) ? "no_owner" : /isn't on the client's rep list$/.test(missing) ? "not_listed" : /^held: .* left/.test(missing) ? "left" : "unknown";
  if (!asks) return null;
  if (!lookups.length) return "later";
  const active = lookups.flatMap((x) => [...valuesOf(x, /^is_?active$/i), ...valuesOf(x, /^archived$/i).map((v) => (typeof v === "boolean" ? !v : v))]);
  return active.includes(false) ? "inactive" : lookups.includes(undefined) ? "unknown" : active.includes(true) ? null : "not_found";
}

/** Rows that should have been held, by the reason, as the line about them starts. */
const SHOULD_HOLD: Partial<Record<Stopped, string>> = {
  no_owner: "with no owner", not_listed: "whose owner isn't on the rep list", left: "whose owner left", inactive: "the CRM says are inactive", not_found: "whose rep the CRM didn't confirm as active",
};

/**
 * Record how many real rows were handed off in Verify's runs, and why the others weren't, read from Clay by the engine:
 * every assertion can pass while every row was held. A row counts as handed off only when the reps step gave it a rep, the
 * CRM lookup says they are active, and it completed a step that hands the rep something, or stopped at the live-run gate
 * in front of one, which is as far as a test goes. It counts as held only when it got to no step that sends to a rep or
 * an owner: one that did, with a reason to hold it, is on record under `sent`. `runs` has a run for each real row;
 * `byNode` the rows that completed each step.
 */
export async function noteHandoffs(f: Factory, play: PlayState, snapshotId: string, graph: unknown, runs: ReadonlyMap<string, string>, byNode: ReadonlyMap<string, ReadonlySet<string>>, read: ReadJson): Promise<void> {
  const step = builtNodes(graph).find((n) => n.name === REPS_NODE);
  const flow = step ? repFlow(graph, step.id, draftFacts(f, play, read)) : null;
  const ran = (id: string, row: string) => !!byNode.get(id)?.has(row);
  const routes = routesWhen(graph, () => null) ?? [];
  const decides = new Set(builtNodes(graph).filter((n) => nodeKind(n.type) === "conditional").map((n) => n.id));
  /** Whether nothing between the gate and the step decides anything more about the row: in a live run it would get there. */
  const straight = (gate: string, id: string): boolean => {
    const met = new Set([gate]);
    for (const x of met) if (x === gate || !decides.has(x) || live.has(x)) for (const e of routes) if (e.from === x) met.add(e.to);
    return met.has(id);
  };
  const live = new Set((flow?.writers ?? []).flatMap((w) => checksBefore(graph, w.node.id).filter(isLiveRun).map((c) => c.gateId)));
  // Another rule's route out of the same gate is a decision about the row, not the test's end.
  const ways = (flow?.writers ?? []).filter((w) => !w.note && flow!.later.has(w.node.id)).map((w) => ({
    ...w, gates: [...new Set(checksBefore(graph, w.node.id).filter(isLiveRun).map((c) => c.gateId))].filter((id) => flow!.later.has(id) && leadsTo(routes, id, w.node.id)).map((id) => ({ id, straight: straight(id, w.node.id), others: routes.filter((e) => e.from === id && !e.isDefault && !leadsTo(routes, e.to, w.node.id)).map((e) => e.to) })),
  }));
  const gotTo = (w: (typeof ways)[number], row: string, sure = false) => ran(w.node.id, row) || w.gates.some((g) => (g.straight || !sure) && ran(g.id, row) && !g.others.some((id) => ran(id, row)));
  const held = new Map<Stopped, number>();
  const count = (why: Stopped) => void held.set(why, (held.get(why) ?? 0) + 1);
  const sent = new Map<string, { why: Stopped; step: string; rows: number }>();
  const asked = [...runs].flatMap(([row, run]) => {
    if (step && ran(step.id, row)) return [{ row, run, ids: [step.id, ...flow!.lookups.filter((n) => ran(n.id, row)).map((n) => n.id)] }];
    count("earlier");
    return [];
  });
  const answers = await clayxReads(asked.flatMap(({ run, ids }) => ids.map((id) => ["workflows", "runs", "get", run, "--node-id", id, "--verbose"])), {
    factory: f, client: loadClient(f, play.client), play, mode: f.config.clay, stage: "verify",
  });
  let at = 0;
  let reached = 0;
  for (const { row, ids } of asked) {
    const [first, ...lookups] = ids.map((id) => {
      const r = answers[at++]!;
      return r.exitCode === 0 ? ((r.json as { nodes?: { nodeId?: string; outputs?: unknown }[] } | undefined)?.nodes ?? []).find((n) => n.nodeId === id)?.outputs : undefined;
    });
    const why = whyStopped(valuesOf(first, /^rep_missing$/)[0], lookups, flow!.lookups.length > 0);
    const outside = ways.filter((w) => w.outside && gotTo(w, row, true));
    // Someone took this row over, so a send to the owner on the record goes to the one who left.
    const tookOver = valuesOf(first, /^took_over_from$/).some((x) => typeof x === "string" && x);
    const wrong = why === null ? outside.filter((w) => w.gives === "owner" && tookOver) : why === "unknown" ? [] : outside;
    if (wrong.length) {
      const reason = why === null ? "left" : why === "later" ? "not_found" : why;
      for (const w of wrong) {
        const key = `${reason}\n${w.node.id}`;
        sent.set(key, { why: reason, step: w.node.name, rows: (sent.get(key)?.rows ?? 0) + 1 });
      }
    } else if (why) count(why);
    else if (ways.some((w) => w.gives !== "owner" && gotTo(w, row))) reached++;
    else count("later");
  }
  appendEvent(f, play, "note", { repRows: { snapshotId, tested: runs.size, reached, held: Object.fromEntries(held), sent: [...sent.values()] } }, "verify");
}

const leadsTo = (routes: readonly { from: string; to: string }[], from: string, to: string): boolean => {
  const met = new Set([from]);
  for (const id of met) for (const e of routes) if (e.from === id) met.add(e.to);
  return met.has(to);
};

interface RepRows { tested: number; reached: number; why: string; held: number; unknown: number; sent: { why: Stopped; step: string; rows: number }[] }
/** The engine's last count for this draft, or null. */
function repRows(f: Factory, ref: PlayRef): RepRows | null {
  const snap = snapshotOf(f, ref);
  if (!snap?.repsHash) return null;
  const rows = readEvents(f, ref).flatMap((e) => { const r = (e.data as { repRows?: { snapshotId?: unknown; tested?: unknown; reached?: unknown; held?: unknown; sent?: unknown } }).repRows; return r?.snapshotId === snap.snapshotId ? [r] : []; }).at(-1);
  if (!rows) return null;
  const counts = (Object.keys(STOPPED) as Stopped[]).flatMap((k): [Stopped, number][] => { const n = Number((rows.held as Record<string, unknown> | undefined)?.[k]); return n > 0 ? [[k, n]] : []; });
  return {
    tested: Number(rows.tested), reached: Number(rows.reached), why: counts.map(([k, n]) => `${n}: ${STOPPED[k]}`).join("; "),
    held: counts.reduce((sum, [k, n]) => sum + (k === "earlier" ? 0 : n), 0), unknown: counts.find(([k]) => k === "unknown")?.[1] ?? 0,
    sent: Array.isArray(rows.sent) ? (rows.sent as RepRows["sent"]) : [],
  };
}

/** Rows with nobody active to get them that still got to a send in testing, one line each. Verify sends the play back to Build for them, and Gate B leads with them. */
export const sentAnyway = (f: Factory, ref: PlayRef): string[] =>
  (repRows(f, ref)?.sent ?? []).map((x) => `${listed(x.rows, "row")} ${(SHOULD_HOLD[x.why] ?? "that should be held").replace(" are ", x.rows === 1 ? " is " : " are ")} still ${x.rows === 1 ? "reaches" : "reach"} "${x.step}"`);
/** The same as Build is told it. */
export const sentAnywayFixes = (f: Factory, ref: PlayRef): string[] =>
  sentAnyway(f, ref).map((x) => `${x}. Hold them first: put a conditional on $.rep_missing, and one that reads the CRM's answer about rep_id, before that step, and let only the active route lead to it. Send to the rep "${REPS_NODE}" gives, never to the owner on the record`);

/** What Gate B says when only some real rows were handed off and others were held, or null. A row that never got as far as the rep, such as a company that doesn't fit, wasn't held. */
export function someHeld(f: Factory, ref: PlayRef): string | null {
  const rows = repRows(f, ref);
  if (!rows || !rows.reached || !rows.held) return null;
  return `Handed off in testing: ${rows.reached} of ${listed(rows.tested, "real row")}. The others: ${rows.why}. The rep list is in gw client reps ${ref.client}`;
}

/** What Gate B says when testing handed nothing to anybody, or when Clay didn't show whether it did; `short` is for one line. Null when a row was handed off, or got to a send it shouldn't have (sentAnyway). */
export function nothingReachedARep(f: Factory, ref: PlayRef): { short: string; text: string } | null {
  const rows = repRows(f, ref);
  if (!rows || rows.reached !== 0 || rows.sent.length) return null;
  const again = (comment: string) => `gw reject ${refString(ref)} --gate B --to verify --comment "${comment}"`;
  if (rows.unknown) return { short: "not known whether anything was handed off in testing", text: `Greenware can't tell whether anything was handed off in testing: of ${listed(rows.tested, "real row")}, ${rows.why}. To test and read them again: ${again("run the rows again: Clay didn't show what the rep step gave")}` };
  return { short: "nothing was handed off in testing", text: `Nothing was handed off in testing: ${rows.tested ? `none of the ${listed(rows.tested, "real row")} reached a step that hands a rep something${rows.why ? ` (${rows.why})` : ""}` : "no real row ran"}, so no check shows that a rep gets anything. To test rows whose owner is on the rep list: ${again("run rows whose owner is on the rep list")}` };
}

/** What Gate B says of a draft that hands off on the list alone, or null. */
export function trustsListLine(f: Factory, play: PlayState): string | null {
  return play.deliverable === "workflow" && snapshotOf(f, play)?.repsUnchecked ? `This draft uses no CRM, so it trusts ${play.client}'s rep list for who still works there. When a rep leaves, record it: gw client reps ${play.client} --rep '<owner ID> = left, <who> takes over'` : null;
}

interface RepsDrift {
  /** Who gets work in the draft and has left since. */
  gone: string[];
  /** Who gets it at an address that was corrected since. */
  moved: string[];
  /** Owners whose work goes to somebody else now, or to nobody. */
  rerouted: { owner: string; to: string }[];
  /** The list it was built with isn't on record. */
  unknown: boolean;
}
/** How the list has changed since a play was built, or null when it hasn't or the play doesn't use it. */
export function repsDrift(f: Factory, ref: PlayRef, hash = snapshotOf(f, ref)?.repsHash): RepsDrift | null {
  if (!hash) return null;
  const r = loadReps(f, ref.client);
  if (currentRepsHash(r) === hash) return null;
  const built = r.versions.filter((v) => v.hash === hash).at(-1);
  const drift: RepsDrift = { gone: [], moved: [], rerouted: [], unknown: !built };
  const add = (to: string[], id: string) => { if (!to.includes(id)) to.push(id); };
  for (const x of built?.receives ?? []) {
    const got = repOf(r.reps, x.to);
    const rep = repOf(r.reps, x.ownerId);
    const now = rep ? handsTo(r.reps, rep) : null;
    if (got?.status !== "active") add(drift.gone, x.to);
    else if (got.email !== x.email) add(drift.moved, x.to);
    else if (!now || !("to" in now) || ownerKey(now.to.ownerId) !== ownerKey(x.to)) drift.rerouted.push({ owner: x.ownerId, to: x.to });
  }
  return drift;
}

/** Who an older list still sends work to that it shouldn't, in one phrase, or null. */
function stillSends(clientId: string, drift: RepsDrift | null): string | null {
  if (!drift) return null;
  if (drift.unknown) return `was built with a rep list that ${clientId} has no record of (the list was deleted, or the draft is from another machine), so Greenware can't tell whether it still hands work to someone who left`;
  const said = [
    ...(drift.gone.length ? [`still hands work to ${drift.gone.length === 1 ? "a rep" : `${drift.gone.length} reps`} who left after it was built (owner ${drift.gone.join(", ")})`] : []),
    ...(drift.moved.length ? [`still sends work to the earlier address of ${drift.moved.length === 1 ? "a rep" : `${drift.moved.length} reps`} corrected after it was built (owner ${drift.moved.join(", ")})`] : []),
    ...(drift.rerouted.length ? [`still gives ${drift.rerouted.map((x) => `owner ${x.owner}'s work to owner ${x.to}`).join(", and ")}, which was corrected after it was built`] : []),
  ];
  return said.join(", and ") || null;
}

/** Why a draft can't be published on the list it holds: someone in it has left or was corrected since, or nothing shows who is in it. */
export function leftSinceBuild(f: Factory, ref: PlayRef, hash: string | undefined): string | null {
  if (!hash) return null;
  const list = readable(f, ref.client);
  if (typeof list === "string") return list;
  const why = stillSends(ref.client, repsDrift(f, ref, hash));
  return why ? `the draft ${why}; reject to Build so it uses the current rep list: ${rebuild(ref)}` : null;
}
const rebuild = (ref: PlayRef) => `gw reject ${refString(ref)} --gate B --to build --comment "use the current rep list"`;

/** What a person is told about a play built on an earlier list, wherever the play is shown. Null when there is nothing to say. */
export function repsChangedLine(f: Factory, play: PlayState): string | null {
  if (play.deliverable !== "workflow" || !snapshotOf(f, play)?.repsHash) return null;
  const list = readable(f, play.client);
  if (typeof list === "string") return list;
  const drift = repsDrift(f, play);
  if (!drift) return null;
  const why = stillSends(play.client, drift);
  const gone = why ? ` It ${why}.` : "";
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
