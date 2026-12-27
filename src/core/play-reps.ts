import { existsSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { clayxReads } from "../clay/clayx.ts";
import { ENGINE_OWNED_PLAY_FILES } from "../runner/stage-policy.ts";
import { codeReads, draftRoutes, fixedInputOf, routeTests, rulesInOrder } from "./draft-reach.ts";
import { loadClient, type Factory, FactoryError } from "./factory.ts";
import { writeArtifact } from "./artifacts.ts";
import { sha256, writeAtomic } from "./fsutil.ts";
import { bareId, gateDecisions, REPS_DECISION } from "./gate-decisions.ts";
import { canonical } from "./integrity.ts";
import { BUILT_GRAPH } from "./built-graph.ts";
import { type Before, gitSays, keepOutOfGit, keptOutOfGit, neverInGit, putOn, SCREEN_WAIT, takeOff, writtenSince } from "./kept-out.ts";
import { type BuiltNode, builtNodes, holdsEveryRow, oneLineOf, openTodos, rawPrereqs, SETTINGS_NODE } from "./open-settings.ts";
import { type GraphEdge, nodeKind, pathTriggers, planGraph, resolvePathNode } from "./plan-graph.ts";
import { appendEvent, listPlays, type PlayRef, playDir, readEvents, refString } from "./play.ts";
import { goLiveEdits } from "./golive.ts";
import { neededFiles } from "./needed-files.ts";
import { withGoLive } from "./made-guard.ts";
import { marker } from "./private-data.ts";
import { ANYONE, NOBODY, repsOf, withoutRepCode } from "./rep-code.ts";
import { isSetAside, linesOf, oneLine, quoteArg, setAsideWithout } from "./reasons.ts";
import {
  type AffectedPlay, candidatesLine, changedReps, checkReps, codeHash, currentRepsHash, dealsOf, doubtOf, handsTo, heldReps, loadReps, namelessLine, ownerKey, partlySaid, proposalLine, proposalsHash, proposedReps, readRep, readsAs, REP_FORM, repLine, repName, repOf, type RepSaid, repWords, type RepsRecord, type RepsSaved, REPS_DIR,
  FIND_NODE, isWho, repsPart, ensureReps, saveReps, saysInFull, trustsList, unknownOwners, untilChosen, WHO_CODE, WHO_CODE_NO_CRM, WHO_NODE, WHO_OUTPUTS,
} from "./reps.ts";
import { type PlayState, STAGES } from "./schemas.ts";
import { asksForSomeone, handsOver, planSendErrors, repSteps, shutForSomeone } from "./send-to.ts";
import { followReps } from "./reps-question.ts";
import { loadPrereqs, personTodos } from "./setup.ts";
import { readSnapshot, shownSnapshot, snapshotMismatch, snapshotOf } from "./snapshot.ts";

/**
 * A client's rep list inside one play (ORCHID-772): Plan puts the step that decides who gets a row in the graph
 * (WHO_NODE), Gate A asks about the owners nobody has identified, Build copies the generated step and addresses every
 * send to its `send_to` (send-to.ts), Verify runs real rows through it, and a list that changes later is said on every
 * play built with the earlier one.
 */

/** Whether the plan routes to the client's reps: its graph has the step. */
export const routesToReps = (dir: string): boolean => !!planGraph(dir)?.graph.nodes.some((n) => isWho(n.name));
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

const outputs = () => Object.keys(WHO_OUTPUTS).map((x) => `\`${x}\``).join(", ");

export function repsPrompt(f: Factory, play: PlayState): string {
  if (play.deliverable !== "workflow") return "";
  if (play.stage === "plan") {
    // A play that hands nothing to a rep plans on; repsUnread stops one that does.
    const r = readable(f, play.client);
    return `\n\n## The client's sales reps\n\nGreenware keeps one list of this client's reps (owner ID, name, work email, whether they left and who takes over). When this play hands anything to a rep, one step of Greenware's decides who gets a row, and every step marked \`rep\` under "Who gets it" sends to what it says. A plan with such a step needs these in \`## Graph\`, after the step that finds the record's owner (07b, "The steps every handoff goes through"):\n\n1. \`${FIND_NODE}\` (code): says whom to ask the CRM about, the owner or who takes over.\n2. A lookup of that person in the CRM (Salesforce: \`SELECT Id, IsActive FROM User WHERE Id = …\`; HubSpot: \`hubspot-find-owner\`).\n3. \`${WHO_NODE}\` (code): takes the owner and the CRM's answer, and gives ${outputs()}. \`send_to\` is empty unless that person may get the row, and \`reason\` says why.\n4. A conditional on \`send_to\` not empty. Its default route ends the row held with \`reason\`. The steps that send to the rep come after it, with the live-run gate right in front of them: put every other check before that gate, because Gate B counts a row for a rep only when it got that far.\n\nA play that uses no CRM leaves out 1 and 2. A \`rep\` step takes its recipient or owner straight from step 3: \`send_to\` for a CRM owner, \`send_to_email\` for Slack or email. So does a function it calls. A step for somebody else is not \`rep\`: an email to the prospect is \`the prospect\`, a webhook or a CRM field is \`a system: <name>\`, a digest is \`fixed: <channel>\`. A message's text may name the rep. Outreach tasks need Outreach's own user number, which the list doesn't hold: hand over in Slack or the CRM instead. Never hold a row because its owner left: step 3 knows who takes over. With several kinds of record, bring their owners together before step 1, or give each its own step 3, named \`${WHO_NODE}: <what for>\`.\n\nNever ask for reps' names, emails or ids in a to-do, a setting or a decision, and write none in the plan: Greenware asks at Gate A for owners it doesn't know, and saves the answer for the next play. Give at least one assertion a \`pathNode\` after \`${WHO_NODE}\`. A play that hands nothing to a rep leaves all of this out.\n\nOn the list now:\n${typeof r === "string" ? "- the list can't be read, which a person has to settle" : expected(r)}\n`;
  }
  if (!routesToReps(playDir(f, play))) return "";
  if (play.stage === "build") {
    const dir = `.greenware/context/client/${REPS_DIR}`;
    return `\n\n## The client's sales reps\n\nBuild the steps of 07b, "The steps every handoff goes through"; the settings are printed there. \`${WHO_NODE}\` and \`${FIND_NODE}\` both hold the code in \`${dir}/${WHO_CODE}\` (in the play folder) unchanged, with this outputSchema: \`${JSON.stringify(WHO_OUTPUTS)}\`. Pin \`owner_id\` of both to the record's owner ID, and \`crm\` of \`${WHO_NODE}\` to the whole output (\`$\`) of the step that looks up \`look_up\`. A workflow with no CRM step holds \`${dir}/${WHO_CODE_NO_CRM}\` instead, with no \`crm\` and no lookup.\n\nIn every step the plan marks \`rep\` under "Who gets it", the field that says who gets it is \`{{send_to}}\` or \`{{send_to_email}}\`, pinned straight to \`${WHO_NODE}\`: no code, merge or lookup in between. A step marked otherwise keeps its own recipient: never give the rep a message meant for the prospect. The only way into a \`rep\` step, Slack messages included, is a conditional on that step with the rule \`send_to\` NotEqual \`""\`; the live-run gate may follow it. Greenware compares the code and refuses any other source for a \`rep\` step, with the step and the field.\n\nWrite these steps' files in \`build/\` like any other. gw keeps a file that holds a rep's name or address out of git by itself, so in \`build.md\`, \`build.json\` and every other step name reps by owner ID: those files are worth keeping. Write no rep's address into another step.\n`;
  }
  if (play.stage === "verify") {
    return `\n\n## Handoffs to reps\n\nThe draft's \`${WHO_NODE}\` step holds the reps the client confirmed. By the record's owner ID:\n${expected(loadReps(f, play.client))}\n- any other owner, a record with none, and anyone the CRM doesn't call active: held, with the reason\n\nRun real rows whose owner is listed, and one row for each other case the test data has. A handoff assertion passes only on rows whose \`send_to\` isn't empty: when every row was held, it is \`unverified\`, and say that nothing was handed off. In this play's files name reps by owner ID, never by name or email: gw keeps a file that names one out of git, and the report is worth keeping there.\n`;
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

/** Whether a text names this person. */
const namePattern = (name: string) => `(?<![\\p{L}\\p{M}])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\p{M}])`;
const namesPerson = (text: string, name: string) => new RegExp(namePattern(name), "iu").test(text);

/** How near a name stands to its owner ID to be about them. A name alone may be anybody's, or a word of the client's. */
const NEAR = 200;

/** Whether a text holds this rep's name close to their own owner ID, in either of its lengths. */
function namesOwner(text: string, rep: { name: string | null; ownerId: string }): boolean {
  if (!rep.name || !namesPerson(text, rep.name)) return false;
  const at = (word: string) => { const out: number[] = []; for (let i = text.indexOf(word); i >= 0; i = text.indexOf(word, i + 1)) out.push(i); return out; };
  const ids = at(ownerKey(rep.ownerId));
  return ids.length > 0 && [...text.matchAll(new RegExp(namePattern(rep.name), "giu"))].some((m) => ids.some((i) => Math.abs(i - m.index) <= NEAR));
}

/** What a person or the engine wrote, or a stage only repeats: their own words, in their own repository. */
const NOT_THE_AGENTS = [...ENGINE_OWNED_PLAY_FILES, "idea.md", "questions.json", "questions.md", "test-rows/**", "settings.py", "ops.md"];
const isTheirs = (file: string) => NOT_THE_AGENTS.some((x) => (x.endsWith("/**") ? file.startsWith(x.slice(0, -2)) : file === x));

/** The words in a file that name somebody on the client's list. */
function wordsIn(dir: string, file: string, list: RepsRecord): string[] {
  const path = join(dir, file);
  return statSync(path).size > 50_000_000 ? [] : wordsOf(dir, readFileSync(path, "utf8"), list);
}

/** The words in a text that name somebody on the client's list: a work email the idea doesn't give, or a name beside their owner ID, on another line too. */
function wordsOf(dir: string, text: string, list: RepsRecord): string[] {
  const said = inOneLine(text);
  const idea = existsSync(join(dir, "idea.md")) ? readFileSync(join(dir, "idea.md"), "utf8") : "";
  return list.reps.flatMap((r) => (r.email && holdsAddress(said, r.email) && !holdsAddress(idea, r.email) ? [r.email] : namesOwner(said, r) ? [`"${r.name}" beside owner ${r.ownerId}`] : []));
}
/** Line breaks, also as JSON writes them, are spaces here. */
const inOneLine = (text: string) => text.replace(/\\[nrt]/g, " ").replace(/\s+/g, " ");

/**
 * Keep each file that an agent just wrote and that names a rep out of git (kept-out.ts). It guards privacy in the
 * person's own repository, and no words show for sure whom a name means, so it never fails a stage, stops a play or
 * touches the file: the gates and `gw show` say which files, and why (keptRepsLine). A file that a gate or a later stage
 * needs stays in git, or the play would be stuck on the next computer. `from`: as in writtenSince.
 */
export function keepRepsOut(f: Factory, play: PlayState, before: Before, from?: number): void {
  try {
    const dir = playDir(f, play);
    takeOffNeeded(f, play);
    const needed = neededFiles(play.deliverable);
    // gw wrote the record of what was built, and may have put it on the list while this stage ran.
    const graph = keptOutOfGit(dir).filter((x) => x === BUILT_GRAPH);
    // Whatever the stage, only a person takes a line away.
    keepOutOfGit(dir, before, [...needed], graph);
    if (STAGES.indexOf(play.stage) < STAGES.indexOf("build") || !usesReps(f, play)) return;
    const list = readable(f, play.client);
    if (typeof list === "string") return;
    const written = writtenSince(dir, before, from).filter((x) => !isTheirs(x) && !needed.has(x));
    const naming = written.filter((x) => wordsIn(dir, x, list).length);
    const { anyway } = gitSays(dir, naming);
    const out = naming.filter((x) => !anyway.has(x));
    keepOutOfGit(dir, before, [...written, ...needed], [...out, ...graph]);
    // The log is committed: it says which files, never whom they name.
    if (out.length) appendEvent(f, play, "note", { message: `Greenware keeps ${out.join(", ")} out of git: ${out.length === 1 ? "it names" : "they name"} the client's reps` }, play.stage);
  } catch (e) {
    appendEvent(f, play, "note", { message: `Greenware couldn't look for reps' names in what this stage wrote: ${(e as Error).message}` }, play.stage);
  }
}

/** Whether a text of the draft names one of the client's reps; null when their list can't be read. */
export function namesReps(f: Factory, ref: PlayRef, graph: unknown): boolean | null {
  const list = readable(f, ref.client);
  return typeof list === "string" ? null : wordsOf(playDir(f, ref), textsIn(graph), list).length > 0;
}
const textsIn = (value: unknown): string =>
  typeof value === "string" ? value : value && typeof value === "object" ? Object.entries(value).map(([k, v]) => `${Array.isArray(value) ? "" : k} ${textsIn(v)}`).join(" ") : String(value ?? "");

/** What the record of what was built says of the client's reps: whether it names one, or why that can't be told, because their list or a part of the file (`broken`) can't be read. Null when it doesn't, or this play hands nothing to them. */
function graphNames(f: Factory, play: PlayState): { why: string | null; broken?: true; hash: string } | null {
  const path = join(playDir(f, play), BUILT_GRAPH);
  if (!existsSync(path) || !usesReps(f, play)) return null;
  const text = readFileSync(path, "utf8");
  const names = { why: null, hash: sha256([text]) };
  let built: { namesReps?: unknown; nodes?: unknown };
  try {
    built = (JSON.parse(text) as typeof built | null) ?? {};
  } catch {
    built = {};
  }
  if (built.namesReps === true) return names;
  // An earlier gw left the code in that is made from the list.
  const reps = repsOf(f, play.client);
  const all: unknown[] = Array.isArray(built.nodes) ? built.nodes : [null];
  const nodes = all.filter((n): n is Record<string, unknown> => !!n && typeof n === "object" && !Array.isArray(n));
  if (nodes.some((n) => !isDeepStrictEqual(withoutRepCode([n], reps === ANYONE ? NOBODY : reps)[0], n))) return names;
  const list = readable(f, play.client);
  if (typeof list !== "string") {
    if (wordsOf(playDir(f, play), text, list).length) return names;
    // `namesReps: false` was so for the list as it was then. A name beside an address that is gone may be a rep's.
    if (list.reps.some((r) => ["email", "suppression entry"].some((x) => namesOwner(inOneLine(text), { name: r.name, ownerId: marker(x).slice(0, -1) })))) return names;
  }
  if (nodes.length < all.length) return { ...names, why: "a step in it can't be read", broken: true };
  return typeof list === "string" ? { ...names, why: list } : null;
}

/** Whether gw kept this very record out before. The person may have taken its line away since. */
const keptBefore = (f: Factory, ref: PlayRef, hash: string): boolean => readEvents(f, ref).some((e) => (e.data as { keptOut?: unknown }).keptOut === hash);

/**
 * The same for the record of what was built, which gw writes itself. A factory's .gitignore lets that one in by name, and
 * a line in the play's own folder still keeps it out. `written`: just now, so what was done about it before counts no
 * more. It returns why git may still take the file, for a person to read, or null.
 */
export function keepGraphOut(f: Factory, play: PlayState, { written = false, wait }: { written?: boolean; wait?: number } = {}): string | null {
  const dir = playDir(f, play);
  const ignore = relative(f.root, join(dir, ".gitignore"));
  const until = "Leave it out of what you commit. Greenware tries again whenever the play goes on or is shown";
  let names: ReturnType<typeof graphNames> = null;
  try {
    names = graphNames(f, play);
    if (written && !names) takeOff(dir, [BUILT_GRAPH]);
    if (!names) return null;
    const unsure = names.why && `Greenware can't tell whether ${BUILT_GRAPH} names the client's reps: ${names.why.split(". ")[0]}`;
    const kept = names.broken ? `${unsure}. So it keeps that file out of git. To commit it anyway, delete its line in ${ignore}` : null;
    if (!written && keptOutOfGit(dir, wait).includes(BUILT_GRAPH)) return kept;
    if (!written && (!names.why || names.broken) && keptBefore(f, play, names.hash)) return null;
    const { anyway, byHand } = gitSays(dir, [BUILT_GRAPH], wait);
    if (anyway.has(BUILT_GRAPH) || byHand.has(BUILT_GRAPH)) return null;
    if (names.why && !names.broken) return `${unsure}. ${until}`;
    putOn(dir, [BUILT_GRAPH]);
    appendEvent(f, play, "note", { message: `Greenware keeps ${BUILT_GRAPH} out of git: ${names.broken ? "it can't tell whether that names" : "it names"} the client's reps`, keptOut: names.hash }, play.stage);
    return kept;
  } catch {
    // It stops no play.
    return names && `${BUILT_GRAPH} ${names.broken ? "may name" : "names"} the client's reps, and Greenware couldn't keep it out of git, because it can't write ${ignore}. ${until}`;
  }
}

/**
 * Take the files that a gate or a later stage needs off the list, which an earlier version of gw put there, and look at
 * the record of what was built, which one may have written. It runs wherever a play goes on or its gate is shown, so that
 * the person's next commit is right.
 */
export function takeOffNeeded(f: Factory, play: PlayState): void {
  try {
    takeOff(playDir(f, play), [...neededFiles(play.deliverable)]);
  } catch { /* a .gitignore that can't be written stops no play */ }
  keepGraphOut(f, play);
}

/**
 * Which files stay out of git because they name a rep, with the words gw means, and which name one and go in all the
 * same, or would if the person's own line let them; or null. Screens draw it every second, so git gets little time.
 */
export function keptRepsLine(f: Factory, play: PlayState): string | null {
  const dir = playDir(f, play);
  const graph = keepGraphOut(f, play, { wait: SCREEN_WAIT });
  const needed = [...neededFiles(play.deliverable)];
  const list = readable(f, play.client);
  const words = (x: string) => (typeof list === "string" ? [] : wordsIn(dir, x, list));
  const meant = (x: string) => { const w = words(x); return `${oneLine(x)}${w.length ? ` (${w.slice(0, 3).join(", ")}${w.length > 3 ? ` and ${w.length - 3} more` : ""})` : ""}`; };
  const and = (x: readonly string[]) => [x.slice(0, -1).join(", "), x.at(-1)].filter(Boolean).join(" and ");
  const onList = keptOutOfGit(dir, SCREEN_WAIT).filter((x) => !needed.includes(x)).sort();
  const naming = usesReps(f, play) ? needed.filter((x) => !isTheirs(x) && !neverInGit(x) && existsSync(join(dir, x)) && words(x).length) : [];
  const git = gitSays(dir, [...onList, ...naming], SCREEN_WAIT);
  const files = onList.filter((x) => !git.anyway.has(x) && !(graph && x === BUILT_GRAPH));
  const ignore = relative(f.root, join(dir, ".gitignore"));
  const saved = naming.filter((x) => !git.anyway.has(x) && !git.byHand.has(x));
  const out = naming.filter((x) => git.byHand.has(x));
  const own = [...new Set(out.map((x) => oneLine(git.byHand.get(x)!)))];
  const one = saved.length === 1;
  const it = (x: readonly string[]) => (x.length === 1 ? "it" : "them");
  const goesIn = [
    ...(graph ? [graph] : []),
    ...(saved.length ? [`${and(saved.map(meant))} ${one ? "names" : "name"} the client's reps and ${one ? "is" : "are"} ${git.known ? "saved to git" : "left for git to take"} all the same, because this play can't go on from another computer without ${it(saved)}`] : []),
    ...(out.length ? [`Your own ${own.length === 1 ? "line" : "lines"} ${and(own)} in ${ignore} ${own.length === 1 ? "keeps" : "keep"} ${and(out.map(meant))} out of git, and this play can't go on from another computer without ${it(out)}`] : []),
  ].join(". ");
  if (!files.length) return goesIn || null;
  const each = files.slice(0, 10).map(meant);
  const had = files.filter((x) => git.had.has(x));
  return `Greenware keeps ${listed(files.length, "file")} of this play out of git, because ${files.length === 1 ? "it names" : "they name"} the client's reps: ${each.join("; ")}${files.length > 10 ? `; and ${files.length - 10} more` : ""}. ${goesIn ? `${goesIn}. ` : ""}Nothing else changes. To commit one anyway, delete its line in ${ignore}` +
    (had.length ? `. Git has ${had.map(oneLine).join(", ")} already, so ${had.length === 1 ? "it is" : "they are"} still in the repository, on GitHub too if it was pushed. Taking ${it(had)} out deletes ${had.length === 1 ? "the copy" : "the copies"} on disk at the next pull, on this computer too once the commit is merged. Copy ${had.length === 1 ? "the file" : "the files"} first, then run: git -C ${quoteArg(dir)} rm --cached -- ${had.map((x) => quoteArg(x)).join(" ")}` : "");
}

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
  const errors = planSendErrors(dir);
  const close = graph?.nodes.filter((n) => oneLineOf(n.name).toLowerCase().startsWith(WHO_NODE.toLowerCase())) ?? [];
  if (close.some((n) => !isWho(n.name) || nodeKind(n.type) !== "code")) errors.push(`plan.md "## Graph": the step that decides who gets a row is a code node named "${WHO_NODE}", or "${WHO_NODE}: <what for>" when there are several`);
  else if (close.length) {
    const next = new Set(close.flatMap((n) => [...after(graph!.edges, n.name)]));
    let assertions: { pathNode?: string }[] = [];
    try {
      assertions = (JSON.parse(readFileSync(join(dir, "contract.json"), "utf8")) as { assertions?: { pathNode?: string }[] }).assertions ?? [];
    } catch { /* its own validation says so */ }
    const scope = { nodes: graph!.nodes, ...pathTriggers(dir, loadPrereqs(dir)?.triggers ?? []) };
    const proves = (pathNode: string) => { const t = resolvePathNode(pathNode, scope); return t.kind === "nodes" && t.names.some((n) => next.has(n)); };
    if (!repSteps(dir).some((name) => next.has(name))) errors.push(`plan.md "## Graph": no step after "${WHO_NODE}" is marked \`rep\` under "Who gets it", so no rep gets anything. Mark the ones that hand work to a rep`);
    else if (!assertions.some((a) => a.pathNode && proves(a.pathNode))) errors.push(`contract.json: no assertion has a pathNode after "${WHO_NODE}", so nothing would show that a rep gets the handoff. Give the one about the handoff the step that does it (${[...next].slice(0, 5).join(", ")})`);
  }
  const early = repSteps(dir).filter((name) => !close.some((n) => after(graph!.edges, n.name).has(name)));
  if (early.length) errors.push(`plan.md "## Graph": ${early.map((x) => `"${x}"`).join(", ")} ${early.length === 1 ? "goes" : "go"} to a rep with no "${WHO_NODE}" step before ${early.length === 1 ? "it" : "them"}. Put in the steps of 07b, "The steps every handoff goes through"`);
  for (const x of openTodos(rawPrereqs(dir))) {
    if (ASKS_FOR_REPS.test(oneLineOf(x.what))) errors.push(`prereqs.json: to-do ${x.key} asks the person for reps' details ("${oneLineOf(x.what).slice(0, 100)}"). Greenware keeps the client's rep list and asks for who is missing at Gate A. Take the to-do out, and ${close.length ? `send to what "${WHO_NODE}" says` : `put a code node "${WHO_NODE}" in "## Graph" before the steps that need the rep`}`);
  }
  // One that can't be read is a person's to put right: repsUnread says so, and no other plan can.
  const list = readable(f, play.client);
  const emails = typeof list === "string" ? [] : list.reps.flatMap((r) => (r.email ? [{ ...r, email: r.email }] : []));
  for (const file of PLAN_FILES) {
    const text = existsSync(join(dir, file)) ? readFileSync(join(dir, file), "utf8") : "";
    for (const r of emails) if (holdsAddress(text, r.email)) errors.push(`${file} holds the work email of the rep with owner ID ${r.ownerId}. Play files can be committed and shared: name reps by owner ID, and let "${WHO_NODE}" give the address`);
  }
  return errors;
}

/** Why a plan that hands work to reps can't go on: their list can't be read. Null for every other play, which doesn't need it. */
export function repsUnread(f: Factory, play: PlayState): string | null {
  const list = usesReps(f, play) ? readable(f, play.client) : null;
  return typeof list === "string" ? list : null;
}

export { REPS_DECISION };
/** Approves a play that hands nothing to anyone. Never recommended. */
export const HOLD_ALL = "hold-their-accounts";
const USE_LIST = "use-the-list";
const MATCHES = "accept-the-matches";
const FILL_IN = "fill-in-the-list";

/** Whether the list hands work to anybody: one of the owners of the client's deals or, where none is known, anyone on it. */
function handsOut(r: RepsRecord): boolean {
  const gets = (id: string) => { const rep = repOf(r.reps, id); return !!rep && "to" in handsTo(r.reps, rep); };
  return (r.found?.owners.length ? r.found.owners : r.reps).some((o) => gets(o.ownerId));
}

/**
 * The one question about the client's reps, worked out from the list as it is, or null when every owner is on it and
 * somebody gets work. `before`: the owners it named last, for a list that no longer says who owns the deals. It names
 * every owner it is about. While the list hands work to nobody, and Clay names nobody either, it recommends nothing:
 * only a person approves a play that hands nothing to anyone, by saying so.
 */
export function repsDecision(clientId: string, r: RepsRecord, before: readonly string[] = []): Record<string, unknown> | null {
  interface Asked { ownerId: string; won: number; open: number; left?: true }
  const usable = handsOut(r);
  const owners: Asked[] = r.found ? unknownOwners(r) : before.filter((id) => !repOf(r.reps, id)).map((ownerId) => ({ ownerId, won: 0, open: 0 }));
  // With nobody to hand work to, those who left and whom nobody replaced are what is missing.
  const left = usable ? [] : heldReps(r.reps).flatMap(({ rep }): Asked[] => {
    const o = r.found?.owners.find((x) => ownerKey(x.ownerId) === ownerKey(rep.ownerId));
    return o || !r.found?.owners.length ? [{ ownerId: rep.ownerId, won: o?.won ?? 0, open: o?.open ?? 0, left: true }] : [];
  });
  const asked = [...owners, ...left];
  if (!asked.length && usable) return null;
  const matched = proposedReps(r).length;
  const about = (o: Asked) => { const has = [o.won ? `${o.won} won` : "", o.open ? `${o.open} open` : "", o.left && owners.length ? "left, and nobody takes over" : ""].filter(Boolean); return `${o.ownerId}${has.length ? ` (${has.join(", ")})` : ""}`; };
  const one = asked.length === 1;
  const inOrder = one ? "" : ', in this order with " | " between them';
  const question = owners.length
    ? `Who ${one ? "is this deal owner" : "are these deal owners"}? Write a name, a work email and "active", or "left" and who takes over${inOrder}. ${asked.map(about).join(", ")}`
    : left.length
    ? `Who takes over from ${one ? "this deal owner" : "these deal owners"}, who left? Write "left, " and who takes over${inOrder}. ${asked.map(about).join(", ")}`
    : `Who are ${clientId}'s reps? ${r.found ? "Greenware found no deal owner to ask about" : "Their list is empty here, and doesn't say who owns the deals"}. Write each as an owner ID = a name, a work email, active, with " | " between them`;
  const held = `what ${one ? "this owner has" : `these ${asked.length} owners have`} is held for review, with the reason on each row`;
  const gets = r.found ? r.found.owners.length - asked.length : r.reps.length;
  return {
    id: REPS_DECISION, question,
    ...(matched || usable ? { recommended: matched ? MATCHES : USE_LIST } : {}),
    options: [
      ...(matched ? [{ id: MATCHES, action: "approve", what: `Use the names and emails Clay has for ${matched === asked.length ? "them" : `${matched} of them, and hold what the others own for review`}` }] : []),
      usable
        ? { id: USE_LIST, action: "approve", what: `Use the client's rep list as it is: ${listed(gets, "deal owner")} on it, and ${held}` }
        : { id: HOLD_ALL, action: "approve", what: "Hand nothing to anyone: every account is held for review, with the reason on each row" },
      ...(usable ? [] : [{ id: FILL_IN, action: "wait", what: "Fill in the client's rep list, and the play uses it" }]),
    ],
    owners: asked.map((o) => o.ownerId),
    ...(matched ? { matches: proposalsHash(r) } : {}),
  };
}

/** A plan's decisions with this one about the reps, or without any: in the place it had, else last, so every other question keeps its number. */
export function withRepsDecision(decisions: unknown, decision: Record<string, unknown> | null): unknown[] {
  const all: unknown[] = Array.isArray(decisions) ? decisions : [];
  const ours = (d: unknown) => (d as { id?: unknown } | null)?.id === REPS_DECISION;
  const at = all.findIndex(ours);
  const others = all.filter((d) => !ours(d));
  if (!decision) return others;
  const to = at < 0 ? others.length : all.slice(0, at).filter((d) => !ours(d)).length;
  return [...others.slice(0, to), decision, ...others.slice(to)];
}

/** The question as it stands in the play, and as the client's list has it now; `now` is undefined when the list can't be read. */
export function repsQuestion(f: Factory, play: PlayState): { was: Record<string, unknown> | null; now?: Record<string, unknown> | null } | null {
  if (!usesReps(f, play)) return null;
  const all = rawPrereqs(playDir(f, play))?.decisions;
  const was = (Array.isArray(all) ? all : []).find((d) => (d as { id?: unknown } | null)?.id === REPS_DECISION) as Record<string, unknown> | undefined ?? null;
  const list = readable(f, play.client);
  return typeof list === "string" ? { was } : { was, now: repsDecision(play.client, list, Array.isArray(was?.owners) ? was.owners.map(String) : []) };
}

/** What an approval of this play's Gate A rests on in the client's list: who gets whose work, and the question about the rest. Null for a play that hands nothing to a rep. */
export function repsBasis(f: Factory, play: PlayState): string | null {
  const q = repsQuestion(f, play);
  if (!q) return null;
  const list = readable(f, play.client);
  return sha256([canonical([typeof list === "string" ? list : currentRepsHash(list), q.was])]);
}

/** A bound file without what the engine wrote in it about the reps, to tell whether anything else in it changed. */
export function withoutReps(file: string, text: string): string {
  if (file === "plan.md") return text.replace(SECTION, "");
  if (file !== "prereqs.json") return text;
  try {
    const raw = JSON.parse(text) as { decisions?: unknown };
    const others = withRepsDecision(raw.decisions, null);
    return Array.isArray(raw.decisions) && others.length < raw.decisions.length ? canonical({ ...raw, decisions: others.length ? others : undefined }) : canonical(raw.decisions && !others.length ? { ...raw, decisions: undefined } : raw);
  } catch {
    return text;
  }
}

/**
 * Once Plan has passed: read who owns the client's deals (free), and put the owners nobody has identified to the person,
 * as one decision in prereqs.json. A play that hands nothing to a rep, or meets only listed owners, gets none. While
 * the play waits at Gate A the question follows the list (reps-question.ts).
 */
export async function askForReps(f: Factory, play: PlayState): Promise<void> {
  const dir = playDir(f, play);
  const raw = rawPrereqs(dir);
  if (!raw) return;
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
  const decisions = withRepsDecision(withRepsDecision(raw.decisions, null), decision);
  if (canonical(decisions) !== canonical(raw.decisions ?? [])) writeArtifact(dir, "prereqs.json", { ...raw, decisions });
  const basis = repsBasis(f, play);
  if (basis) appendEvent(f, play, "note", { repsAtPlan: basis }, play.stage);
}

/** Whether the client's list, or the question about it, is another way than Plan left it. An approval by somebody no review was shown to may rest on what they read then. */
export function repsMovedSincePlan(f: Factory, play: PlayState): boolean {
  const then = readEvents(f, play).flatMap((e) => { const h = (e.data as { repsAtPlan?: unknown }).repsAtPlan; return typeof h === "string" ? [h] : []; }).at(-1);
  return then !== undefined && then !== repsBasis(f, play);
}

/** Why Plan couldn't read who owns the client's deals, or null when it could. */
const ownersUnread = (f: Factory, ref: PlayRef): string | null =>
  readEvents(f, ref).flatMap((e) => { const r = (e.data as { repOwners?: { unread?: unknown } }).repOwners; return r ? [typeof r.unread === "string" ? r.unread : null] : []; }).at(-1) ?? null;

// ---------------------------------------------------------------------------------------------------------------------
// Gate A

interface Asked { name: string; owners: string[]; matches?: string }

/** The rep question as the person is asked it: its number at the gate, and the owners it names, in order. */
export function askedAbout(dir: string): Asked | null {
  const all = rawPrereqs(dir)?.decisions;
  const d = (Array.isArray(all) ? all : []).find((x) => (x as { id?: unknown } | null)?.id === REPS_DECISION) as { owners?: unknown; matches?: unknown } | undefined;
  const name = d && gateDecisions(dir, "workflow").find((x) => x.id === REPS_DECISION)?.name;
  if (!d || !name) return null;
  return { name, owners: Array.isArray(d.owners) ? d.owners.map(String) : [], ...(typeof d.matches === "string" ? { matches: d.matches } : {}) };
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

/** An answer Greenware offers when the list is another way than now: it is said to be that, and never read as somebody's name. */
function notOffered({ client: clientId, id }: PlayRef, asked: Asked, answer: string): void {
  const said = bareId(answer);
  if (said === bareId(USE_LIST)) throw new FactoryError(`Nothing was approved: ${clientId}'s rep list hands work to nobody yet. Fill it in with gw client reps ${clientId}, or answer question ${asked.name} with who they are. To approve a play that hands nothing to anyone: "${asked.name}: ${HOLD_ALL}".`);
  if ([HOLD_ALL, MATCHES, FILL_IN].some((x) => bareId(x) === said)) throw new FactoryError(`Nothing was approved: question ${asked.name} doesn't offer "${oneLine(answer)}" now, because ${clientId}'s rep list changed. gw show ${clientId}/${id} shows what it offers.`);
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
  notOffered(ref, asked, answer);
  const said = readRepAnswer(asked.owners, answer);
  return { name: asked.name, answer, reads: readsAs(said), inFull: inFull(asked.owners, said) };
}

export interface RepsRuling {
  /** The approval's words with the person's details taken out: what goes on record. */
  comment: string;
  /** Whether it names who the owners are, instead of leaving them as they are. */
  named: boolean;
  /** Whether it takes the names Clay gave, which have to be on the person's screen first. */
  matched: boolean;
  /** Saves them on the client's list. Call it once nothing else can refuse the approval. */
  save: () => string[];
}

/** Words of an approval that decide nothing, without an answer about the client's reps among them. */
export const repsSetAside = (line: string, isAnswer: (words: string) => boolean): string => setAsideWithout(line, isAnswer, (w) => /^\W*(?:question |q)?[\w-]+\W*[:=.)]\s/i.test(w), "an answer about the client's reps, left out here");

/**
 * What the person answered about the client's reps, read from an approval whose words were already read (`answers` and
 * `picked`, by the decision's number). `shown` holds the words the popup or the board showed them as gw reads them, and
 * `isAnswer` says whether a text answers the question with this number. Null when the play has nothing to do with reps.
 * Throws, with nothing saved, when the answer can't be used, or was never shown as it reads.
 */
export function repsRuling(f: Factory, ref: PlayState, read: { answers: ReadonlyMap<string, string>; picked: ReadonlyMap<string, { id: string | null }> }, comment: string | undefined, by: string, shown: readonly string[], isAnswer: (text: string, name: string) => boolean): RepsRuling | null {
  const asked = askedAbout(playDir(f, ref));
  if (!comment || (!asked && !usesReps(f, ref))) return null;
  const answer = asked ? read.answers.get(asked.name) : undefined;
  const pick = asked ? read.picked.get(asked.name) : undefined;
  if (asked && answer !== undefined && !pick) notOffered(ref, asked, answer);
  const own = asked && answer !== undefined && !pick ? readRepAnswer(asked.owners, answer) : [];

  // That answer goes to the client's list alone: the approval, its events and what Build reads say only that the list is used.
  // What was set aside decides nothing, so an answer about reps in it is left out.
  const lines = linesOf(comment).map((line) => (isSetAside(line) && asked ? repsSetAside(line, (w) => isAnswer(w, asked.name)) : line));
  const words = own.length ? lines.map((l) => (isSetAside(l) ? l : l.replaceAll(answer!, USE_LIST))) : lines;
  const elsewhere = [...read.answers].filter(([name]) => name !== asked?.name).map(([, a]) => a);
  if (own.length && (elsewhere.includes(answer!) || !words.some((l, i) => l !== lines[i]))) {
    throw new FactoryError(`Nothing was approved: names and emails of reps go on ${ref.client}'s private rep list, and nowhere else in an approval. Answer question ${asked!.name} once, on its own ("${asked!.name}: …"), with nothing about reps in the rest.`);
  }
  const keep = (said: RepSaid[], matched = false): RepsRuling => {
    if (said.length) checkReps(f, ref.client, said);
    return { comment: words.join("\n"), named: said.length > 0, matched, save: () => (said.length ? told(ref.client, saveReps(f, ref.client, said, by, refString(ref)), said) : []) };
  };
  if (pick?.id === MATCHES) {
    const r = loadReps(f, ref.client);
    if (proposalsHash(r) !== asked!.matches) throw new FactoryError(`Nothing was approved: what Clay says about ${ref.client}'s deal owners changed since the plan asked. See it with gw client reps ${ref.client}, confirm it there, then approve with "${asked!.name}: ${USE_LIST}".`);
    return keep(proposedReps(r), true);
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
    ...saved.after,
  ];
};

/** Keep on record which list was in force when Gate A was approved, so Gate B can say what changed since. The hash alone: the event names nobody. */
export function noteApprovedList(f: Factory, play: PlayState): void {
  if (!usesReps(f, play)) return;
  const list = readable(f, play.client);
  const hash = typeof list === "string" ? null : currentRepsHash(list);
  if (hash) appendEvent(f, play, "note", { repsApproved: hash }, play.stage);
}
const approvedList = (f: Factory, ref: PlayRef): string | null => readEvents(f, ref).flatMap((e) => { const h = (e.data as { repsApproved?: unknown }).repsApproved; return typeof h === "string" ? [h] : []; }).at(-1) ?? null;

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

/** The owners and work emails on the client's list, with the ones Clay named; none when it can't be read. */
export function listedReps(f: Factory, clientId: string): { owners: string[]; emails: string[] } {
  const r = readable(f, clientId);
  if (typeof r === "string") return { owners: [], emails: [] };
  return { owners: [...r.reps, ...(r.found?.owners ?? [])].map((x) => x.ownerId), emails: [...r.reps, ...proposedReps(r)].flatMap((x) => (x.email ? [x.email] : [])) };
}

/** The key of the line that says no rep is confirmed: an approval that names them answers it. */
export const NO_REPS = "client reps";

/** Whether a fixed value in a draft is somebody on the client's list. */
export function onRepList(f: Factory, clientId: string): (value: string) => boolean {
  const r = readable(f, clientId);
  return (value) => typeof r !== "string" && r.reps.some((rep) => ownerKey(rep.ownerId) === ownerKey(value) || rep.email === value.trim().toLowerCase());
}

/** What leaves every row with nobody, first the client's reps, then each open to-do the plan says holds or drops every row. */
export function nothingHandedOff(f: Factory, play: PlayState): { key: string; text: string }[] {
  if (play.deliverable !== "workflow") return [];
  const dir = playDir(f, play);
  const out: { key: string; text: string }[] = [];
  const r = routesToReps(dir) ? readable(f, play.client) : null;
  if (typeof r === "string") out.push({ key: NO_REPS, text: `${NOTHING_HANDED_OFF}: ${r}` });
  else if (r && !handsOut(r)) {
    const asked = askedAbout(dir);
    out.push({ key: NO_REPS, text: `${NOTHING_HANDED_OFF}: no deal owner of ${play.client} has a confirmed rep. ${asked ? `Answer question ${asked.name}, or fill` : "Fill"} in the list: gw client reps ${play.client}${asked ? `. To approve a play that hands nothing to anyone, answer "${asked.name}: ${HOLD_ALL}"` : ""}` });
  }
  let todos: ReturnType<typeof personTodos>;
  try {
    todos = personTodos(f, play);
  } catch (e) {
    if (!(e instanceof FactoryError)) throw e;
    return out; // the review says itself that prereqs.json can't be read, and nothing is approved with it
  }
  const open = new Set(todos.filter((x) => !x.done && !x.engine).map((x) => x.key));
  for (const x of openTodos(rawPrereqs(dir))) {
    const holds = open.has(x.key) ? holdsEveryRow(x)?.replace(/[.\s]+$/, "") : undefined;
    if (!holds) continue;
    const what = oneLineOf(x.what).replace(/[.\s]+$/, "");
    out.push({ key: x.key, text: `${NOTHING_HANDED_OFF}: ${what} (${x.key})${what.includes(holds) ? "" : `. Until then: ${holds}`}` });
  }
  return out;
}

/** One owner whose work goes to somebody on a yes to Gate A, in full: name, work email and who takes over. */
export interface RepShown {
  ownerId: string;
  /** Who it is, and who gets the work. What the next screen compares with. */
  who: string;
  /** `saves`: "as recommended" puts them on the client's list, as Clay names them. `left`: somebody else gets their work. `listed`: a person confirmed them, and they get their own. `gone`: the last screen named somebody, and now nobody is. */
  kind: "saves" | "left" | "listed" | "gone";
  /** The last screen didn't say this. */
  changed: boolean;
  /** The line for the person, with what the last screen said where that was something else. */
  text: string;
}

/**
 * Who a yes to Gate A saves as the client's reps, and who gets whose work on it: the one source of these lines for the
 * review and for every refusal that prints a command (GateAList.reps). `before` is what the last screen said by owner ID;
 * without one nobody knows what they saw, so nothing counts as changed.
 */
export function repsShown(f: Factory, play: PlayState, before?: Readonly<Record<string, string>>): RepShown[] {
  const r = usesReps(f, play) ? readable(f, play.client) : null;
  if (!r || typeof r === "string") return []; // nothingHandedOff says it
  const entry = (kind: RepShown["kind"], ownerId: string, who: string, text: (was: string) => string): RepShown => {
    const was = before?.[ownerKey(ownerId)];
    const changed = !!before && was !== who;
    return { kind, ownerId, who, changed, text: text(!changed ? "" : was ? ` (was ${was})` : " (new since you last saw this)") };
  };
  const now = [
    ...unknownOwners(r).flatMap((o) => (o.name && o.email ? [entry("saves", o.ownerId, `${o.name}, ${o.email}, active`, (was) => `Clay says owner ${proposalLine(o)}${was} (${dealsOf(o)}); nobody has confirmed it. A yes saves them as active`)] : [])),
    ...r.reps.map((rep) => {
      const h = handsTo(r.reps, rep);
      if (!("to" in h) || h.to === rep) return entry("listed", rep.ownerId, repLine(r.reps, rep), (was) => `The rep list says owner ${rep.ownerId} is ${repLine(r.reps, rep)}${was}`);
      const to = `${repName(h.to)}, ${h.to.email}`;
      return entry("left", rep.ownerId, `${repName(rep)}, left. ${to}, takes over`, (was) => `${repName(rep)} left, so every account they own goes to ${to}${was} (${dealsOf(r.found?.owners.find((o) => ownerKey(o.ownerId) === ownerKey(rep.ownerId)))} there), before any split or other rule of the plan. To change it: gw client reps ${play.client}`);
    }),
  ];
  const named = new Set(now.map((x) => ownerKey(x.ownerId)));
  const gone = Object.entries(before ?? {}).filter(([id]) => !named.has(id)).map(([ownerId, was]): RepShown => ({ kind: "gone", ownerId, who: "", changed: true, text: `Nobody is named for owner ${ownerId} now (was ${was}), so what they own is held` }));
  return [...now, ...gone];
}
/** The same as the next screen compares it. */
export const repsAsShown = (reps: readonly RepShown[]): Record<string, string> => Object.fromEntries(reps.flatMap((x) => (x.kind === "gone" ? [] : [[ownerKey(x.ownerId), x.who]])));

/** What Gate A says about the client's reps under that: who Clay thinks the unknown owners are, and whose accounts nobody gets. Shown, never written to the play. */
export function repsGateLines(f: Factory, play: PlayState, shown = repsShown(f, play)): string[] {
  if (!usesReps(f, play)) return [];
  const r = readable(f, play.client);
  if (typeof r === "string") return []; // nothingHandedOff says it
  const unknown = unknownOwners(r);
  const doubts = unknown.flatMap((o) => { const all = doubtOf(o); return all.length ? [{ o, all }] : []; });
  const unread = ownersUnread(f, play);
  return [
    ...(unread === null ? [] : [`Greenware couldn't read who owns ${play.client}'s deals while planning (${unread || "Clay gave no answer"}), so an owner who isn't on the rep list wasn't asked about, and what they own would be held. Read them again: gw client reps ${play.client} --refresh`]),
    ...shown.filter((x) => x.kind === "saves").map((x) => x.text),
    ...[namelessLine(r)].filter((x) => x !== null),
    ...unknown.flatMap((o) => { const c = partlySaid(o); return c ? [`Clay says owner ${o.ownerId} is ${c.says}, and gives no ${c.name ? "work email" : "name"}; nobody has confirmed it`] : []; }),
    ...doubts.map(({ o, all }) => `Clay ${all.length > 1 ? `names ${all.length} people for owner ${o.ownerId}` : `has who owns ${o.ownerId} as not active`}: ${candidatesLine(all)}. What they own is held until you say who it is`),
    ...changedReps(r).map(({ rep, now }) => `The rep list says ${rep.ownerId} is ${repLine(r.reps, rep)}, and Clay now says ${candidatesLine(now)}. ${untilChosen(r.reps, rep)}: gw client reps ${play.client}`),
    ...shown.filter((x) => x.kind === "left" || (x.changed && x.kind !== "saves")).map((x) => x.text),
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

const upper = (s: string) => s[0]!.toUpperCase() + s.slice(1);
/** Why a play that routes to reps can't start Build on this machine, or null. The list stays out of git, so a clone may not have it. */
export function repsMissing(f: Factory, play: PlayState): string | null {
  if (!usesReps(f, play)) return null;
  const list = readable(f, play.client);
  if (typeof list === "string") return list;
  if (!currentRepsHash(list)) return `${upper(noList(play))}. Then: gw retry ${refString(play)}`;
  // A list that was only read again names nobody yet: building on it would hold every row, though the person approved a list with people on it.
  const approved = approvedList(f, play);
  if (!approved || list.versions.some((v) => v.hash === approved) || list.reps.some((rep) => "to" in handsTo(list.reps, rep))) return null;
  return `Nobody on ${play.client}'s rep list on this computer is confirmed, and the list you approved at Gate A isn't here, so every row would be held. Confirm who the deal owners are with gw client reps ${play.client}, or copy clients/${play.client}/${REPS_DIR}/ from the computer that has it. Then: gw retry ${refString(play)}`;
}

const actionsOf = (n: BuiltNode): string[] => (Array.isArray(n.raw.tools) ? n.raw.tools : []).flatMap((x) => { const key = (x as { actionKey?: unknown } | null)?.actionKey; return typeof key === "string" ? [key] : []; });
/** Actions that need the client's CRM connection: a draft with one can also ask the CRM who still works there. */
const IN_CRM = /^(?:salesforce|hubspot)-|^(?:create|update|upsert)-object$/;
/** The recorded actions that can read a CRM user (knowledge 07). */
const USER_LOOKUPS = new Set(["salesforce-lookup-via-soql", "salesforce-lookup-record-v2", "salesforce-lookup-by-id", "hubspot-find-owner"]);

/**
 * Why the draft (`workflows graph get --mode full`) could send to somebody who may not get it: the generated step holds
 * other code, or the CRM's answer doesn't reach it straight from a lookup. Where the sends go is draftSends' to check.
 * A list that changed while Build ran doesn't fail it: the code it was given at `startedAt` still counts.
 */
export function repsGraphErrors(f: Factory, play: PlayRef, graph: unknown, startedAt: string): { errors: string[]; hash?: string; trustsList?: boolean } {
  const dir = playDir(f, play);
  if (!routesToReps(dir)) return { errors: [] };
  const r = loadReps(f, play.client);
  const nodes = builtNodes(graph);
  const who = nodes.filter((n) => isWho(n.name));
  const usesCrm = nodes.some((n) => actionsOf(n).some((a) => IN_CRM.test(a)));
  const where = `.greenware/context/client/${REPS_DIR}/${usesCrm ? WHO_CODE : WHO_CODE_NO_CRM}`;
  if (!who.length) return { errors: [`the workflow has no code step named "${WHO_NODE}", with the code in ${where} unchanged`] };
  const errors: string[] = [];
  const hashes = new Set<string>();
  for (const n of [...who, ...nodes.filter((x) => x.name === FIND_NODE)]) {
    const code = nodeKind(n.type) === "code" && typeof n.raw.code === "string" ? n.raw.code : "";
    const hash = codeHash(code);
    const at = r.versions.map((v) => v.hash).lastIndexOf(hash);
    if (at < 0 || (usesCrm && trustsList(code))) errors.push(`"${n.name}" doesn't hold the code Greenware wrote. Copy ${where} into the step unchanged: only a person changes who gets what`);
    else if (r.versions[at + 1] && Date.parse(r.versions[at + 1]!.at) < Date.parse(startedAt)) errors.push(`"${n.name}" holds an earlier version of the client's rep list. Copy ${where} into the step again`);
    else hashes.add(hash);
    if (!isWho(n.name) || trustsList(code)) continue;
    const pin = ((n.raw.inputSchema as { properties?: { crm?: { sourceNodeId?: unknown; sourcePath?: unknown } } } | undefined)?.properties)?.crm;
    const lookup = nodes.find((x) => x.id === pin?.sourceNodeId);
    if (!lookup || pin?.sourcePath !== "$" || actionsOf(lookup).length !== 1 || !USER_LOOKUPS.has(actionsOf(lookup)[0]!)) errors.push(`"${n.name}" doesn't get the CRM's own answer: pin its input crm to the whole output ($) of the step that looks look_up of "${FIND_NODE}" up (Salesforce: SELECT Id, IsActive FROM User WHERE Id = '{{look_up}}'; HubSpot: hubspot-find-owner), with nothing in between`);
  }
  if (hashes.size > 1) errors.push(`the steps named "${WHO_NODE}" and "${FIND_NODE}" hold different versions of the client's rep list. Copy ${where} into each`);
  for (const n of nodes) {
    // The settings step holds what a person answered to a to-do, as Greenware wrote it.
    if (isWho(n.name) || n.name === FIND_NODE || n.name === SETTINGS_NODE) continue;
    const text = JSON.stringify(n.raw);
    for (const rep of r.reps) if (rep.email && holdsAddress(text, rep.email)) errors.push(`"${n.name}" types the address of the rep with owner ID ${rep.ownerId}. Pin $.send_to_email of "${WHO_NODE}" instead, so a rep who leaves stops getting handoffs`);
  }
  return { errors, ...(hashes.size === 1 ? { hash: [...hashes][0]! } : {}), ...(usesCrm ? {} : { trustsList: true }) };
}

/** Why a real row was held, by how its `reason` reads. */
const REASONS: readonly [string, RegExp, string][] = [
  ["no_owner", /has no owner$/, "the record has no owner"],
  ["not_listed", /isn't on the client's rep list$/, "the owner isn't on the rep list"],
  ["left", /^held: .* left(?: and nobody|, and so did)/, "the owner left, and nobody active takes over"],
  ["inactive", /^held: the CRM says .* isn't active$/, "the CRM says the rep isn't active"],
  ["unclear", /^(?:held: the CRM didn't say|not decided yet)/, "the CRM didn't say whether the rep is active"],
];
const EARLIER = ["earlier", "it stopped before that was decided"] as const;
const UNKNOWN = ["unknown", "Clay didn't show what the step decided"] as const;
const WHYS = new Map<string, string>([...REASONS.map(([key, , text]) => [key, text] as const), EARLIER, UNKNOWN]);

/** Whether a row got as far as a step that hands it over, and if not, the step that stopped it, or the one that only a live run shows it passing. */
type Way = { got: true } | { live: string } | { stopped: string };

/**
 * How far a row got from WHO_NODE to a step that hands it over. A test ends at the live-run gate, wherever that is, so
 * a row that got to it is as good as handed over, unless something from there on looks at the row too. `live` is the
 * draft with golive.md's edits, or null when those can't be read.
 */
function wayTo(graph: unknown, live: unknown, from: string, hand: string, done: (id: string) => boolean): Way {
  if (done(hand)) return { got: true };
  const routes = draftRoutes(graph) ?? [];
  const nodes = builtNodes(graph);
  const name = (id: string | undefined) => nodes.find((n) => n.id === id)?.name ?? "a step Greenware can't tell";
  const tests = (id: string) => nodeKind(nodes.find((n) => n.id === id)?.type ?? "") === "conditional";
  const reach = (start: string, next: (at: string) => string[]) => { const met = new Set([start]); for (const at of met) next(at).forEach((x) => met.add(x)); return met; };
  const later = reach(from, (at) => routes.filter((e) => e.from === at).map((e) => e.to));
  const before = reach(hand, (at) => routes.filter((e) => e.to === at).map((e) => e.from));
  const next = (at: string) => routes.filter((e) => e.from === at && later.has(e.to) && before.has(e.to)).map((e) => e.to);
  const last = [...later].filter((id) => before.has(id) && done(id) && !next(id).some(done)).at(-1) ?? from;
  if (!tests(last)) return { stopped: name(next(last)[0]) };
  /** What a route asks of the row, besides that somebody gets it. Nobody can tell what code asks, except the check knowledge 07 prints. */
  const asks = (at: string, to: string) => routeTests(graph, at, to).map((e) => {
    const known = asksForSomeone(graph, at, e, from);
    const reads = e.read ? null : codeReads(graph, at);
    return { ...e, row: e.row.filter((x) => !known.includes(x) && (!reads || reads.includes(x))), open: !e.read && !known.length };
  });
  /**
   * Another rule of the same gate that may take the row elsewhere once live. Nobody has seen which rule live Clay
   * follows when two are true, so the order only settles that a row which took an earlier one is stopped there.
   */
  const rivals = (at: string, to: string, rule: string | undefined) => {
    const rules = rulesInOrder(graph, at);
    const mine = rule === undefined ? rules.length : rules.findIndex((x) => x.id === rule);
    const once = live ? rulesInOrder(live, at) : [];
    return rules.flatMap((x, i) => {
      const same = x.to.length > 0 && x.to.every((y) => y === to);
      return x.id === rule || same || once.some((y) => y.id === x.id && y.shut) || shutForSomeone(graph, at, x.id, from) ? [] : [{ earlier: i < mine, to: x.to }];
    });
  };
  // Code that reads a value golive.md changes is a live-run gate too. One it leaves alone decides the same in a test.
  const switched = codeReads(graph, last).filter((x) => { const [was, will] = [graph, live].map((g) => fixedInputOf(g, last, x)); return was !== undefined && (!live || was !== will); });
  const held = next(last).flatMap((to) => asks(last, to).filter((e) => e.shut || (!e.read && switched.length > 0)).map((e) => ({ to, rivals: rivals(last, to, e.rule), asked: e.row.length > 0 })));
  if (!held.length) return { stopped: name(last) };
  const took = held.flatMap((e) => e.rivals).find((x) => x.earlier && x.to.some((y) => done(y) && !before.has(y)));
  if (took) return { stopped: name(took.to.find(done)) };
  const sure = held.filter((e) => !e.asked && !e.rivals.length);
  if (!sure.length) return { live: name(last) };
  // Whatever comes after the gate has never run: a condition there that looks at the row may still stop it.
  const rest = sure.flatMap((e) => [...reach(e.to, next)]);
  const unknown = rest.find((id) => id !== hand && tests(id) && next(id).some((to) => asks(id, to).some((e) => e.row.length > 0 || e.open || rivals(id, to, e.rule).length > 0)));
  return unknown ? { live: name(unknown) } : { got: true };
}

/**
 * Record who the real rows in Verify's runs go to, and why the others don't. WHO_NODE decides who may get a row, and it
 * counts for them only when it got to a step that hands it over (wayTo), and that step surely sends to them. Owner IDs
 * only. `runs` has a run for each real row; `byNode` the rows that completed each step.
 */
export async function noteHandoffs(f: Factory, play: PlayState, snapshotId: string, graph: unknown, runs: ReadonlyMap<string, string>, byNode: ReadonlyMap<string, ReadonlySet<string>>): Promise<void> {
  const who = builtNodes(graph).filter((n) => isWho(n.name));
  const asked = [...runs].map(([row, run]) => ({ row, run, ids: who.filter((n) => byNode.get(n.id)?.has(row)).map((n) => n.id) }));
  const answers = await clayxReads(asked.flatMap(({ run, ids }) => ids.map((id) => ["workflows", "runs", "get", run, "--node-id", id, "--verbose"])), {
    factory: f, client: loadClient(f, play.client), play, mode: f.config.clay, stage: "verify",
  });
  const to: Record<string, number> = {};
  const held: Record<string, number> = {};
  const stopped: Record<string, number> = {};
  const unsure: Record<string, number> = {};
  const hands = handsOver(graph);
  const edits = goLiveEdits(f, play);
  const live = typeof edits === "string" ? null : withGoLive(graph, edits);
  const sends = new Map((snapshotOf(f, play)?.sends ?? []).map((x) => [x.id, x]));
  const add = (all: Record<string, number>, key: string) => { all[key] = (all[key] ?? 0) + 1; };
  let at = 0;
  for (const { row, ids } of asked) {
    const done = (id: string) => !!byNode.get(id)?.has(row);
    const said = ids.map((id) => {
      const answer = answers[at++]!;
      const out = answer.exitCode === 0 ? ((answer.json as { nodes?: { nodeId?: string; outputs?: unknown }[] } | undefined)?.nodes ?? []).find((n) => n.nodeId === id)?.outputs : undefined;
      const x = out as { send_to?: unknown; reason?: unknown } | undefined;
      return typeof x?.send_to === "string" && typeof x.reason === "string" ? { to: x.send_to, reason: x.reason, id } : null;
    });
    const may = said.flatMap((x) => (x?.to ? [x] : []));
    const ways = may.flatMap((x) => hands.filter((h) => h.from.includes(x.id)).map((h) => ({ to: x.to, hand: h, way: wayTo(graph, live, x.id, h.id, done) })));
    const there = ways.filter((x) => "got" in x.way);
    const got = new Set(there.filter((x) => sends.get(x.hand.id) && !sends.get(x.hand.id)!.blind).map((x) => x.to));
    const onlyLive = ways.flatMap((x) => ("live" in x.way ? [x.way.live] : []))[0];
    if (got.size) got.forEach((id) => add(to, id));
    else if (there.length) add(unsure, (sends.get(there[0]!.hand.id)?.blind === "who" ? NO_VIEW : NO_FIELD).says(there[0]!.hand.name));
    else if (onlyLive) add(unsure, ONLY_LIVE.says(onlyLive));
    else if (may.length) add(stopped, ways.flatMap((x) => ("stopped" in x.way ? [x.way.stopped] : []))[0] ?? "a step Greenware can't tell");
    else if (!said.length) add(held, EARLIER[0]);
    else add(held, said.includes(null) ? UNKNOWN[0] : REASONS.find(([, re]) => re.test(said[0]!.reason))?.[0] ?? UNKNOWN[0]);
  }
  appendEvent(f, play, "note", { repRows: { snapshotId, tested: runs.size, to, held, stopped, unsure } }, "verify");
}

/** Why Greenware can't tell who gets a tested row, and what the plan has to change for Gate B to say it. */
interface Unsure { says: (step: string) => string; is: RegExp; ask: (step: string) => string }
const ONLY_LIVE: Unsure = { says: (x) => `only a live run shows whether they pass "${x}"`, is: /^only a live run shows whether they pass "(.*)"$/, ask: (x) => `ask what "${x}" asks of the row in a step before the live-run check, and let that check ask only for the live run` };
const NO_FIELD: Unsure = { says: (x) => `Greenware can't tell whether "${x}" sends to the rep`, is: /^Greenware can't tell whether "(.*)" sends to the rep$/, ask: (x) => `name the field of "${x}" that holds who gets it, under Who gets it` };
const NO_VIEW: Unsure = { says: (x) => `Greenware can't see who "${x}" sends to`, is: /^Greenware can't see who "(.*)" sends to$/, ask: (x) => `hand the work to the rep in a step of its own that sends it, not inside "${x}"` };
/** The words for Plan that settle every one of these. */
const settling = (whys: readonly string[]): string => whys.flatMap((why) => [ONLY_LIVE, NO_FIELD, NO_VIEW].flatMap((x) => { const step = x.is.exec(why)?.[1]; return step === undefined ? [] : [x.ask(step)]; })).join("; ");

/** What Gate B says of who the tested rows go to: `short` for one line, and a tone when somebody has to look. Null when the play hands nothing to a rep. */
export function whoGotRows(f: Factory, ref: PlayRef): { text: string; short: string | null; tone?: "bad" | "warn" } | null {
  const snap = shownSnapshot(f, ref);
  if (!snap?.repsHash) return null;
  const rows = readEvents(f, ref).flatMap((e) => { const r = (e.data as { repRows?: { snapshotId?: unknown; tested: number; to: Record<string, number>; held: Record<string, number>; stopped: Record<string, number>; unsure: Record<string, number> } }).repRows; return r?.snapshotId === snap.snapshotId ? [r] : []; }).at(-1);
  if (!rows) return null;
  const list = readable(f, ref.client);
  // A name is shown to the person, and never written to the play.
  const name = (id: string) => { const rep = typeof list === "string" ? undefined : repOf(list.reps, id); return rep?.name ? `${rep.name} (owner ${id})` : `owner ${id}`; };
  const held = [...WHYS].flatMap(([key, text]) => (rows.held[key] ? [`${rows.held[key]}: ${text}`] : [])).concat(Object.entries(rows.stopped).map(([step, n]) => `${n}: stopped by a later step, "${step}"`), Object.entries(rows.unsure).map(([why, n]) => `${n}: ${why}`)).join("; ");
  const again = (comment: string) => `gw reject ${refString(ref)} --gate B --to verify --comment "${comment}"`;
  // Another test of the same draft would end at the same place, so only the plan can settle it.
  const ask = settling(Object.keys(rows.unsure));
  const settle = ask ? `. To settle it, change the plan: gw reject ${refString(ref)} --gate B --to plan --comment ${quoteArg(oneLine(ask))}` : "";
  const people = Object.entries(rows.to);
  if (people.length) return { short: null, ...(Object.keys(rows.unsure).length ? { tone: "warn" as const } : {}), text: `Who gets the ${listed(rows.tested, "real row")} tested: ${people.map(([id, n]) => `${n} to ${name(id)}`).join(", ")}${held ? `. The others: ${held}. The rep list is in gw client reps ${ref.client}${settle}` : ""}` };
  if (rows.held[UNKNOWN[0]]) return { tone: "bad", short: "not known who gets the tested rows", text: `Greenware can't tell who gets the ${listed(rows.tested, "real row")} tested (${held}). To test and read them again: ${again("run the rows again: Clay didn't show who gets them")}` };
  if (Object.keys(rows.unsure).length) return { tone: "warn", short: "not known who gets the tested rows", text: `Greenware can't tell who gets the ${listed(rows.tested, "real row")} tested (${held})${settle}` };
  return { tone: "bad", short: "nothing would be handed off", text: `Nobody gets any of the ${listed(rows.tested, "real row")} tested${held ? ` (${held})` : ""}, so no check shows that a rep gets anything. ${Object.keys(rows.stopped).length ? `To test rows that get as far as the rep: ${again("run rows that pass every step before the rep gets them")}` : `To test rows whose owner is on the rep list: ${again("run rows whose owner is on the rep list")}`}` };
}

/** What Gate B says of a draft that hands off on the list alone, or null. */
export function trustsListLine(f: Factory, play: PlayState): string | null {
  return play.deliverable === "workflow" && shownSnapshot(f, play)?.repsUnchecked ? `This draft uses no CRM, so it trusts ${play.client}'s rep list for who still works there. When a rep leaves, record it: gw client reps ${play.client} --rep '<owner ID> = left, <who> takes over'` : null;
}

/** Who an earlier list still sends work to that it shouldn't, in one phrase, or null. */
function stillSends(clientId: string, r: RepsRecord, hash: string): string | null {
  if (currentRepsHash(r) === hash) return null;
  const built = r.versions.filter((v) => v.hash === hash).at(-1);
  if (!built) return `was built with a rep list that ${clientId} has no record of (the list was deleted, or the draft is from another machine), so Greenware can't tell whether it still hands work to someone who left`;
  const gone = new Set<string>();
  const wrong = built.receives.flatMap((x) => {
    if (repOf(r.reps, x.to)?.status !== "active") return gone.add(x.to), [];
    const rep = repOf(r.reps, x.ownerId);
    const now = rep ? handsTo(r.reps, rep) : null;
    if (!now || !("to" in now) || ownerKey(now.to.ownerId) !== ownerKey(x.to)) return [`owner ${x.ownerId}'s work to owner ${x.to}`];
    return now.to.name === x.name && now.to.email === x.email ? [] : [`owner ${x.ownerId}'s work under an earlier name or address`];
  });
  return [
    ...(gone.size ? [`still hands work to ${gone.size === 1 ? "a rep" : `${gone.size} reps`} who left after it was built (owner ${[...gone].join(", ")})`] : []),
    ...(wrong.length ? [`still sends ${wrong.join(", and ")}, which was corrected after it was built`] : []),
  ].join(", and ") || null;
}

/** Why a draft can't be published on the list it holds: someone in it has left or was corrected since, or nothing shows who is in it. */
export function leftSinceBuild(f: Factory, ref: PlayRef, hash: string | undefined, at: "publish" | "human" = "human"): string | null {
  if (!hash) return null;
  const list = readable(f, ref.client);
  if (typeof list === "string") return list;
  if (!currentRepsHash(list)) return noList(ref);
  const why = stillSends(ref.client, list, hash);
  return why ? `the draft ${why}; send it back to Build so it uses the current rep list: ${at === "publish" ? `gw reopen ${refString(ref)} --gate B --comment "use the current rep list"` : rebuild(ref)}` : null;
}
/** Why nothing goes on without the list, and how to get it: git ignores it, so a clone doesn't have it. */
const noList = (ref: PlayRef): string => `this computer has no rep list for ${ref.client} (git ignores clients/${ref.client}/${REPS_DIR}/), so Greenware can't tell who gets what this play hands over. Copy that folder from the computer that has it, or read the deal owners again with gw client reps ${ref.client} --refresh and confirm them`;
const rebuild = (ref: PlayRef) => `gw reject ${refString(ref)} --gate B --to build --comment "use the current rep list"`;

/** What each owner's work does on one version of the list that it didn't on another: who gets it instead of whom. Null when either isn't on record. */
export function listChanges(r: RepsRecord, from: string, to: string): string[] | null {
  const at = (hash: string) => r.versions.filter((v) => v.hash === hash).at(-1)?.receives;
  const [was, is] = [at(from), at(to)];
  if (!was || !is) return null;
  const of = (list: typeof was, id: string) => list.find((x) => ownerKey(x.ownerId) === ownerKey(id));
  return [...new Map([...was, ...is].map((x) => [ownerKey(x.ownerId), x.ownerId])).values()].flatMap((id) => {
    const [a, b] = [of(was, id), of(is, id)];
    if (a && b && ownerKey(a.to) === ownerKey(b.to) && a.name === b.name && a.email === b.email) return [];
    const who = (x: typeof a) => (x ? `${x.name}${a?.name === b?.name ? ` (${x.email})` : ""}` : "");
    return [`what owner ${id} has ${b ? `goes to ${who(b)}` : "is held"} instead of ${a ? (b ? who(a) : `going to ${who(a)}`) : "being held"}`];
  });
}

/** Whether its workflow runs in Clay: published, though Publish or the documents after it may not have finished. */
const isLive = (f: Factory, play: PlayState): boolean => play.status === "done" || ((play.stage === "publish" || play.stage === "document") && existsSync(join(playDir(f, play), "published.json")));
const updateCommand = (play: PlayRef) => `gw idea ${play.client} "change ${refString(play)}: use the current rep list"`;
/** What that command does, said wherever it is printed: no command of Greenware's changes or stops a published workflow. */
const secondWorkflow = (ref: string) => `${ref} keeps sending until you unpublish it in Clay. To use the new list, this starts a new play, which builds a second workflow, uses credits and needs both approvals`;
/** Approved, and Publish or what follows hasn't recorded that it is live. */
const maybeLive = (f: Factory, play: PlayState): boolean => STAGES.indexOf(play.stage) > STAGES.indexOf("gate_b") && !isLive(f, play);
const FIND_OUT = "To finish Publish, which looks in Clay first and never publishes twice";

/** What a person is told about a play when the rep list isn't the one they approved, or the one it was built with. Null when there is nothing to say. */
export function repsChangedLine(f: Factory, play: PlayState): string | null {
  const hash = play.deliverable === "workflow" ? shownSnapshot(f, play)?.repsHash : undefined;
  if (!hash) return null;
  const list = readable(f, play.client);
  if (typeof list === "string") return list;
  const now = currentRepsHash(list);
  if (!now) return upper(noList(play));
  const live = isLive(f, play);
  const approved = live ? null : approvedList(f, play);
  const since = approved && now && approved !== now ? listChanges(list, approved, now) : [];
  const lead = !since ? "The rep list was replaced since you approved the plan, and the one you approved isn't on record, so Greenware can't say who changed." : since.length ? `The rep list changed since you approved the plan: ${since.join("; ")}.` : "";
  if (now === hash) return lead ? `${lead} This play was built with the new list` : null;
  const why = stillSends(play.client, list, hash);
  const gone = why ? ` It ${why}.` : "";
  const ref = refString(play);
  const change = live ? `${secondWorkflow(ref)}: ${updateCommand(play)}`
    : maybeLive(f, play) ? `It isn't known whether it's published. ${play.status === "running" ? "Publish is running" : `${FIND_OUT}: gw retry ${ref}`}`
    : `To use the new one: ${play.stage === "gate_b" && play.status === "gate" ? "" : "at Gate B, "}${rebuild(play)}`;
  const own = `${play.client}'s rep list changed after this ${live ? "workflow was published. It keeps running on" : "play was built. It still holds"} the earlier list.${gone} ${change}`;
  return lead ? `${lead} ${own}` : own;
}

/**
 * What the list as it is now means for each play that hands work to reps, and a note of it in each play's log. The note
 * says that the list changed, never who. A play not built yet takes the new list; one that is built keeps the earlier
 * one until it is built again. `from` is the play the change was said at.
 */
export function announceReps(f: Factory, clientId: string, from?: string): AffectedPlay[] {
  const list = loadReps(f, clientId);
  const current = currentRepsHash(list);
  return listPlays(f, clientId).flatMap((play): AffectedPlay[] => {
    const ref = refString(play);
    if (ref === from || play.status === "retired" || !usesReps(f, play)) return [];
    const live = isLive(f, play);
    const note = (message: string) => appendEvent(f, play, "note", { message: `The client's rep list changed${message}` });
    // What an earlier Build left behind says nothing once the play is back at Build or before it.
    if (!live && STAGES.indexOf(play.stage) <= STAGES.indexOf("build")) {
      if (play.stage === "build" && play.status === "running") {
        note(" while this play was being built. Gate B says which list it holds");
        return [{ play: ref, state: "building", sendsToEarlier: false, says: `${ref} is being built now, and may already hold the earlier list. Gate B says which one it has`, command: null }];
      }
      note(". This play will be built with the new one");
      if (play.stage === "gate_a" && play.status === "gate") {
        const asks = followReps(f, play);
        const left = askedAbout(playDir(f, play));
        const now = !left ? "It asks nothing more about the reps" : asks ? `Question ${left.name} now asks about ${left.owners.length ? listed(left.owners.length, "deal owner") : "the reps"}` : `Question ${left.name} is still open`;
        return [{ play: ref, state: "waiting", sendsToEarlier: false, says: `${ref} waits at Gate A and will be built with the new one. ${now}. To see it and approve`, command: `gw show ${ref}` }];
      }
      return [{ play: ref, state: "waiting", sendsToEarlier: false, says: `${ref} ${play.status === "stopped" ? "is stopped. If it goes on, it will" : "will"} be built with the new one`, command: null }];
    }
    const { snap, problem } = readSnapshot(f, play);
    if (problem) {
      note(`. Nobody can tell which one this play holds: ${problem}`);
      return [{ play: ref, state: "unknown", sendsToEarlier: true, says: `Nobody can tell which rep list ${ref} holds, so it may still send to the earlier rep: ${snapshotMismatch(f, play, problem)}`, command: null }];
    }
    const built = snap?.repsHash;
    if (!built || built === current) return [];
    const maybe = maybeLive(f, play);
    note(` after this ${live ? "workflow was published. It keeps running on the earlier list" : maybe ? "play was approved at Gate B. It isn't known yet whether it's published. It holds the earlier list" : "play was built. It holds the earlier list until it is built again"}`);
    const sendsToEarlier = stillSends(clientId, list, built) !== null;
    const now = listChanges(list, built, current!);
    const what = now?.length ? ` On the new list, ${now.join("; ")}` : "";
    const atGate = play.stage === "gate_b" && play.status === "gate";
    const holds = sendsToEarlier ? "still sends to the earlier rep" : "holds the earlier list";
    if (live) return [{ play: ref, state: "published", sendsToEarlier, says: `${ref} is published, and ${holds}.${what ? `${what}.` : ""} ${secondWorkflow(ref)}`, command: updateCommand(play) }];
    const stopped = play.status === "stopped" ? "It is stopped. " : "";
    if (maybe) return [{ play: ref, state: "unknown", sendsToEarlier, says: `It isn't known whether ${ref} is published: ${play.status === "running" ? "Publish is running" : "Publish didn't finish"}. ${stopped}It ${holds}.${what}${play.status === "running" ? "" : `${what ? ". " : " "}${FIND_OUT}`}`, command: play.status === "running" ? null : `gw retry ${ref}` }];
    return [{ play: ref, state: "built", sendsToEarlier, says: `${ref} is built and not published. ${stopped}It ${holds} until it's built again${atGate ? "" : ", which Gate B offers"}.${what}`, command: atGate ? rebuild(play) : null }];
  });
}
