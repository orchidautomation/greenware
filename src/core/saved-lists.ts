import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Factory } from "./factory.ts";
import { pipelineFor } from "./pipeline.ts";
import { nodeKind as writtenKind } from "./contract-plan.ts";
import { nodeKind, planGraph } from "./plan-graph.ts";
import { listPlays, playDir, refString } from "./play.ts";
import { changeCommand } from "./questions.ts";
import type { PlayState } from "./schemas.ts";
import { savedLists } from "./list-checks.ts";
import { declaredSends } from "./send-to.ts";
import { oneLine } from "./reasons.ts";
import { playSnapshot, readSnapshot } from "./snapshot.ts";
import { primitiveNodes } from "./standard-constraints.ts";
import { DAMAGED, listProblem, listProblems, nothingToLookUp, planListsMissing, savedKind, stepNamedFor, type SuppressionKind, suppressionLists } from "./suppression.ts";
import { section } from "./validate.ts";

/**
 * Which saved opt-out lists a workflow applies (ORCHID-803). Every workflow that contacts somebody, hands a record over
 * or writes outside Clay has a `[GREENWARE] suppress: <name>` step for each list the client saved, before all of those
 * steps. Plan refuses one without it. Only a person leaves a list out, by name, at Gate A (`--without-list`), and both
 * gates say so. What a person decides at a gate is about the saved lists as they are at that moment: one that is new,
 * changed or damaged since is asked about again before anything goes live. What the plan says a step does is taken from its "Who gets it" column, never guessed from its name; what
 * the built steps do with a list is held-lists.ts' to prove.
 */

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
/** The step whose rows `gw export` hands over (validate.ts RESULT_NODE). */
const isResult = (name: string) => /^\s*\[GREENWARE\] result\b/i.test(name);
export const listStep = (name: string) => `[GREENWARE] suppress: ${name}`;
const names = (xs: readonly string[]) => xs.join(", ");
const quotes = (xs: readonly string[]) => (xs.length > 3 ? [...xs.slice(0, 3).map((x) => `"${x}"`), `${xs.length - 3} more`] : xs.map((x) => `"${x}"`)).join(", ").replace(/, ([^,]*)$/, " and $1");

/**
 * The planned steps that contact somebody, hand a record over or write outside Clay, by the plan's own words. A step the
 * plan says nothing of counts, since it may. Null when the plan has no graph to read.
 */
function reaching(dir: string): string[] | null {
  const all = declaredSends(dir);
  // A loop that sends nothing itself and leads to a step that does isn't one: that step is.
  return all === "unknown" ? null : all.filter((x) => (x.declares === "nobody" || x.declares === "flow" || x.holds ? isResult(x.step) : true)).map((x) => x.step);
}

/** A saved list that the plan has no step for, and that nobody has decided about as it is saved now. */
export interface Undecided {
  list: string;
  /**
   * - `none`: the plan says nothing of it. Plan refuses that.
   * - `nothing`: the plan says that no row has anything it could be looked up by.
   * - `changed`: a person left another list of this name out.
   * The last two are for the person at Gate A.
   */
  why: "none" | "nothing" | "changed";
  /** The planner's own reason. */
  said?: string;
}

const NOTHING = /^[ \t]*(?:[-*][ \t]+)?\**Nothing to look up for the opt-out list [`"“]?([a-z0-9][a-z0-9-]*)[`"”]?\**[ \t]*:[ \t]*(\S.*)$/gim;
const saysNothing = (text: string): Map<string, string> => new Map([...section(text, "## Graph").matchAll(NOTHING)].map((m) => [m[1]!.toLowerCase(), oneLine(m[2]!).trim()]));
const planText = (dir: string) => (existsSync(join(dir, "plan.md")) ? readFileSync(join(dir, "plan.md"), "utf8") : "");
/** What the plan's steps give that reads like something the list holds: for the person to look at, never proof. */
function looksLike(text: string, kind: SuppressionKind): string[] {
  const about = kind === "email" ? /e_?mail/i : /domain|website|e_?mail/i;
  return [...new Set([...section(text, "## Primitives").matchAll(/`(\$\.[\w.[\]]+)`/g)].map((m) => m[1]!).filter((x) => about.test(x.split(".").at(-1)!)))];
}

export interface PlanLists {
  /** The steps that reach somebody, or null when the plan's graph can't be read. */
  reaches: string[] | null;
  /** Lists with a step in the plan. */
  planned: string[];
  /** Of those, the ones some step can get past: it can run without the list step before it, or with no rule between them. */
  loose: { list: string; steps: string[]; why: "without" | "no rule" }[];
  /** Saved, not in the plan, and a person decided that it doesn't apply to this play. */
  leftOut: string[];
  /** Saved, not in the plan, and nobody decided about it as it is now. */
  undecided: Undecided[];
  /** Saved, not in the plan, and the plan says that nothing leaves Clay. */
  idle: string[];
}

export function planLists(f: Factory, play: PlayState): PlanLists {
  const dir = playDir(f, play);
  const reaches = reaching(dir);
  const planned = planListsMissing(f, play).needed;
  const saved = savedLists(f, play.client);
  const out = Object.keys(saved).filter((x) => !planned.includes(x));
  const leftOut = out.filter((x) => decided(play, x, saved));
  const rest = out.filter((x) => !leftOut.includes(x));
  const needed = reaches === null || reaches.length > 0;
  const nothing = saysNothing(planText(dir));
  const undecided = rest.map((list): Undecided => play.withoutLists?.[list] ? { list, why: "changed" } : nothing.has(list) ? { list, why: "nothing", said: nothing.get(list)! } : { list, why: "none" });
  return { reaches, planned, loose: planned.flatMap((x) => pastList(dir, x, reaches ?? [])), leftOut, undecided: needed ? undecided : [], idle: needed ? [] : rest };
}

/** A person left this very list out of the play. */
const decided = (play: PlayState, x: string, saved: Readonly<Record<string, string>>): boolean => {
  const was = play.withoutLists?.[x]?.list;
  return was !== undefined && was !== DAMAGED && was === saved[x];
};

/** What the person at Gate A is asked about a list the plan has no step for. */
export function undecidedText(f: Factory, play: PlayState, { list, why, said }: Undecided): string {
  if (why === "changed") {
    const { by, at } = play.withoutLists![list]!;
    return `${by} decided on ${day(at)} that the opt-out list ${list} doesn't apply to this play, and the list has changed since: a yes says that it still doesn't, and people on it can be contacted`;
  }
  if (why === "none") return `this plan has no step for the saved opt-out list ${list}: a yes says that ${list} doesn't apply to this play, and people on it can be contacted`;
  const like = looksLike(planText(playDir(f, play)), savedKind(f, play.client, list));
  return `this plan checks nobody against the saved opt-out list ${list} (${savedKind(f, play.client, list)}s), because the planner says that no row can be looked up in it: "${said}"${like.length ? `. Its steps do name ${like.slice(0, 4).join(", ")}, so look at that first` : ""}. A yes says that ${list} doesn't apply to this play, and people on it can be contacted`;
}

/**
 * Whether a planned step is a rule that keeps out whoever the list step before it didn't clear, as far as a plan can show
 * it: a route of its own that leads to none of the steps in `reaches`, and `## Primitives` saying that it reads `clear`.
 */
function keepsOut(dir: string, rule: string, reaches: readonly string[], leads: (from: string) => ReadonlySet<string>, next: readonly string[]): boolean {
  if (!next.some((x) => { const seen = leads(x); return !reaches.some((y) => seen.has(norm(y))); })) return false;
  const nodes = primitiveNodes(planText(dir)).map((n) => n.text);
  const named = nodes.filter((x) => norm(x).includes(rule));
  return (named.length ? named : nodes.filter((x) => writtenKind(x) === "conditional")).some((x) => /`[^`\n]*\bclear\b[^`\n]*`/.test(x));
}

/** The steps that can run for somebody a planned list didn't clear, as far as the plan's table shows. */
function pastList(dir: string, list: string, reaches: readonly string[]): PlanLists["loose"] {
  const graph = planGraph(dir)?.graph;
  if (!graph) return [];
  const steps = new Set(graph.nodes.filter((n) => stepNamedFor(n.name) === list).map((n) => norm(n.name)));
  const edges = graph.edges.map((e) => ({ from: norm(e.from), to: norm(e.to) }));
  /** Every step a run gets to from `starts` without going through one of `closed`. */
  const reach = (starts: readonly string[], closed: ReadonlySet<string>): Set<string> => {
    const seen = new Set(starts.filter((x) => !closed.has(x)));
    for (const at of seen) for (const e of edges) if (e.from === at && !closed.has(e.to)) seen.add(e.to);
    return seen;
  };
  const starts = graph.nodes.filter((n) => nodeKind(n.type) === "trigger" || !edges.some((e) => e.to === norm(n.name))).map((n) => norm(n.name));
  const all = reach(starts, new Set());
  const without = reach(starts, steps);
  // One no path leads to is no proof of anything.
  const early = reaches.filter((x) => without.has(norm(x)) || !all.has(norm(x)));
  if (early.length) return [{ list, steps: early, why: "without" }];
  const leads = (from: string) => reach([from], new Set());
  const rules = new Set(graph.nodes.filter((n) => nodeKind(n.type) === "conditional").map((n) => norm(n.name)).filter((x) => keepsOut(dir, x, reaches, leads, edges.filter((e) => e.from === x).map((e) => e.to))));
  const next = reach(edges.filter((e) => steps.has(e.from)).map((e) => e.to), rules);
  const unruled = reaches.filter((x) => next.has(norm(x)));
  return unruled.length ? [{ list, steps: unruled, why: "no rule" }] : [];
}

const ACTS = "contacts somebody, hands a record over or writes outside Clay";

/** What a new plan must get right about the client's saved lists. Run when Plan finishes, never on a plan already approved. */
export function planListErrors(f: Factory, play: PlayState): string[] {
  const { reaches, undecided, loose } = planLists(f, play);
  if (!reaches) return []; // the plan's own checks say that its graph is missing
  return [
    ...undecided.filter((x) => x.why === "none").map(({ list: x }) => `plan.md "## Graph" has no step for the saved opt-out list "${x}", and ${quotes(reaches)} ${reaches.length === 1 ? "reaches" : "reach"} somebody or something outside Clay. Add a code node named "${listStep(x)}" and a rules conditional right after it, before every step that ${ACTS}. Only a person can decide that a list doesn't apply to this play, at Gate A: if you think it doesn't, plan the step and say why under "## Risks". If no row of this play has ${savedKind(f, play.client, x) === "email" ? "an email" : "a domain or a work email"} to look up, leave the step out, write this line below the table, and the person is asked: ${nothingToLookUp(x)}`),
    ...loose.map(({ list, steps, why }) => why === "without"
      ? `plan.md "## Graph": ${quotes(steps)} can run without "${listStep(list)}" before ${steps.length === 1 ? "it" : "them"}. Put the list step and its rule before every step that ${ACTS}, on every path`
      : `plan.md "## Graph": no rule acts on what "${listStep(list)}" finds before ${quotes(steps)}. Put a rules conditional right after the list step, that reads its \`$.clear\` (say so in its \`inputs:\` under "## Primitives"), with a route of its own for everybody it didn't clear, which leads to none of those steps`),
  ];
}

/** What Plan is told of the client's saved lists; empty when there are none. */
export function planListPrompt(f: Factory, play: PlayState): string {
  const saved = suppressionLists(f, play.client);
  if (!saved.length) return "";
  // Also one that changed since: the person is asked again at Gate A, never the planner.
  const out = saved.filter((x) => play.withoutLists?.[x]);
  const apply = saved.filter((x) => !out.includes(x));
  const list = (xs: readonly string[]) => xs.map((x) => `\`${x}\` (${savedKind(f, play.client, x)}s)`).join(", ");
  return `\n\n## Saved opt-out lists\n\n${[
    ...(apply.length ? [`People at this client saved ${list(apply)}. When any step of this play ${ACTS}, \`## Graph\` needs a code node \`[GREENWARE] suppress: <name>\` for each one, with its rule after it, before all of those steps on every path, with or without Audiences. Plan is refused without it. If a list doesn't seem to fit this play, plan its step all the same and say why under \`## Risks\`: only a person can leave a list out, at Gate A. When no row can carry what a list holds, so that its step would have nothing to look up, leave the step out and write below the table of \`## Graph\`: \`${nothingToLookUp("<name>")}\`. The person decides about it at Gate A.`] : []),
    ...(out.length ? [`A person decided at Gate A that ${list(out)} ${out.length === 1 ? "doesn't" : "don't"} apply to this play. Plan no step for ${out.length === 1 ? "it" : "them"}, unless a newer comment of theirs asks for ${out.length === 1 ? "it" : "one"}.`] : []),
  ].join("\n\n")}\n`;
}

export interface ListLine { text: string; tone?: "warn" | "bad" }

const day = (iso: string) => iso.slice(0, 10);
/** A list whose files can't be used: said at both gates, and nothing is approved until it is saved again. */
const damagedLines = (f: Factory, client: string): ListLine[] => listProblems(f, client).map((x) => ({ text: `${x.text}. Nothing is approved until then`, tone: "bad" }));
const changedLine = (play: PlayState, x: string): ListLine => {
  const { by, at } = play.withoutLists![x]!;
  return { text: `Opt-out list ${x}: not applied. ${by} decided that on ${day(at)}, and the list has changed since, so that decision doesn't cover it. People on it can be contacted`, tone: "warn" };
};
const decidedLine = (play: PlayState, x: string): ListLine => {
  const { by, at } = play.withoutLists![x]!;
  return { text: `Opt-out list ${x}: not applied, as ${by} decided on ${day(at)}. People on it can be contacted`, tone: "warn" };
};
const APPLY = (xs: readonly string[]) => `apply the saved opt-out list${xs.length === 1 ? "" : "s"} ${names(xs)}`;

/** What a gate says of the client's saved lists, beside what optOutListLines (review.ts) says of the ones the steps hold. */
export function savedListLines(f: Factory, play: PlayState, gate: "A" | "B"): ListLine[] {
  return [...damagedLines(f, play.client), ...ownLines(f, play, gate)];
}

/** The saved lists a plan passes over because it says that nothing leaves Clay. Nothing was checked then, so it is marked. */
export function idleListLines(f: Factory, play: PlayState): ListLine[] {
  const idle = play.deliverable === "workflow" ? planLists(f, play).idle : [];
  return idle.length ? [{ text: `Saved opt-out lists not applied: ${names(idle)}. The plan says nothing leaves Clay`, tone: "warn" }] : [];
}

function ownLines(f: Factory, play: PlayState, gate: "A" | "B"): ListLine[] {
  const saved = suppressionLists(f, play.client);
  if (play.deliverable === "segment" || play.deliverable === "one_off_search") {
    return saved.length ? [{ text: `Saved opt-out lists aren't applied to a ${play.deliverable === "segment" ? "segment" : "search"}: whoever is on ${names(saved)} can be in it`, tone: "warn" }] : [];
  }
  if (play.deliverable !== "workflow") return []; // a function's spec says which lists it holds: optOutListLines
  if (gate === "A") {
    const x = planLists(f, play);
    const held = x.planned.filter((y) => !x.loose.some((z) => z.list === y));
    const again = x.planned.filter((y) => play.withoutLists?.[y]);
    // A list nobody decided about is asked about by name (gate-asks.ts).
    return [
      ...(held.length ? [{ text: `Opt-out lists this plan checks before every step that ${ACTS}: ${names(held)}. Gate B says what the built steps do` }] : []),
      ...x.loose.map(({ list, steps, why }): ListLine => ({ text: `Opt-out list ${list} is in the plan, and ${why === "without" ? `${quotes(steps)} can run without it` : `no rule acts on it before ${quotes(steps)}`}. People on it can be contacted`, tone: "warn" })),
      ...again.map((y): ListLine => ({ text: `This plan applies ${y}, and ${play.withoutLists![y]!.by} had decided on ${day(play.withoutLists![y]!.at)} that it doesn't apply. Approving takes that decision back`, tone: "warn" })),
      ...x.leftOut.map((y) => decidedLine(play, y)),
    ];
  }
  const { snap } = readSnapshot(f, play);
  const built = snap ? builtLists(f, play, snap) : null;
  if (!built) return [];
  const { leftOut, without, sends, unsure } = built;
  return [
    ...leftOut.map((y) => decidedLine(play, y)),
    ...without.filter((y) => play.withoutLists?.[y] && !listProblem(f, play.client, y)).map((y) => changedLine(play, y)),
    ...(!without.length ? [] : !sends ? [{ text: `Saved opt-out lists not applied: ${names(without)}. Greenware found no step that sends or writes outside Clay` }]
      : [{ text: `${unsure ? `Greenware can't tell whether this workflow applies the saved opt-out list${without.length === 1 ? "" : "s"} ${names(without)}` : `This workflow doesn't apply the saved opt-out list${without.length === 1 ? "" : "s"} ${names(without)}: people on ${without.length === 1 ? "it" : "them"} can be contacted`}. To have ${without.length === 1 ? "it" : "them"} applied: gw reject ${refString(play)} --gate B --to plan --comment "${APPLY(without)}"`, tone: "warn" as const }]),
  ];
}

/** What a yes at Gate B says of each saved list the workflow doesn't apply and nobody decided about as it is now. */
export function undecidedAtB(f: Factory, play: PlayState): string[] {
  if (play.deliverable !== "workflow") return [];
  const { snap } = readSnapshot(f, play);
  const built = snap ? builtLists(f, play, snap) : null;
  return !built?.sends ? [] : built.without.filter((x) => !listProblem(f, play.client, x)).map((x) => {
    const was = play.withoutLists?.[x];
    return `Approving also says that the saved opt-out list ${x} doesn't apply to this play, ${was ? `which has changed since ${was.by} decided that` : "which nobody has decided yet"}: ${built.unsure ? "Greenware can't tell whether the workflow applies it" : "people on it can be contacted"}`;
  });
}

/** The saved lists the steps of a draft don't hold, by what Build recorded of it. */
function builtLists(f: Factory, play: PlayState, snap: NonNullable<ReturnType<typeof readSnapshot>["snap"]>) {
  const held = Object.keys(snap.suppressionHashes ?? {});
  const saved = savedLists(f, play.client);
  const out = Object.keys(saved).filter((x) => !held.includes(x));
  const leftOut = out.filter((x) => decided(play, x, saved));
  return {
    leftOut,
    without: out.filter((x) => !leftOut.includes(x)),
    // One an earlier gw built says nothing of what it sends.
    sends: !snap.sends || snap.sends.some((x) => !x.idle) || Object.values(snap.draftNodes ?? {}).some((n) => isResult(n.name)),
    unsure: snap.suppressionFrom !== "steps" || !!snap.uncheckedLists?.length,
  };
}

/** What changed about the client's saved lists since `then`, by name. */
export const listChanges = (then: Readonly<Record<string, string>>, now: Readonly<Record<string, string>>): string[] =>
  [...new Set([...Object.keys(then), ...Object.keys(now)])].filter((x) => then[x] !== now[x]).sort()
    .map((x) => `${x} ${now[x] === undefined ? "is gone" : now[x] === DAMAGED ? "can't be used now" : then[x] === undefined ? "is new" : "was saved again"}`);

/** Lists the draft doesn't hold that aren't as Gate B's approval has them, so nobody said yes to publishing without them. Null when there are none. One it does hold is the draft's own check. */
export function listsSinceGateB(f: Factory, play: PlayState, approved: Readonly<Record<string, string>> | undefined): string | null {
  const now = savedLists(f, play.client);
  const held = readSnapshot(f, play).snap?.suppressionHashes ?? {};
  const news = listChanges(approved ?? {}, now).filter((x) => { const name = x.split(" ")[0]!; return now[name] !== undefined && held[name] === undefined; });
  if (!news.length) return null;
  const { deliverable } = play;
  return `this ${deliverable === "workflow" ? "workflow" : "function"} doesn't apply every saved opt-out list, and ${approved ? `since you approved, ${news.join(", ")}` : `your approval doesn't say which ones you were shown (${news.map((x) => x.split(" ")[0]).join(", ")})`}.`;
}

/** Why a draft whose plan says that nothing leaves Clay can't go on without the client's lists: a step of it calls a function nobody can read. */
export function unseenListErrors(f: Factory, play: PlayState, unseen: readonly string[], held: readonly string[]): string[] {
  if (play.deliverable !== "workflow" || !unseen.length) return [];
  const lists = planLists(f, play).idle.filter((x) => !held.includes(x));
  return lists.length ? [`${quotes(unseen)} ${unseen.length === 1 ? "calls a function" : "call functions"} Greenware can't read, so ${unseen.length === 1 ? "it" : "they"} may reach somebody, and no step applies the saved opt-out list${lists.length === 1 ? "" : "s"} ${names(lists)}. Put ${lists.map((x) => `"${listStep(x)}"`).join(" and ")} with a rule before ${unseen.length === 1 ? "it" : "them"}, and record that in planDeltas. Or a person has the plan changed: gw reopen ${refString(play)} --gate A --comment "${APPLY(lists)}"`] : [];
}

/** A workflow past Plan, or live, that doesn't apply lists the client has saved, and that no person decided about. */
export interface WithoutLists {
  play: PlayState;
  ref: string;
  lists: string[];
  /** No record says what its steps hold. */
  unsure: boolean;
  live: boolean;
  /** How a person has them applied: a sentence that ends in the command. */
  change: string;
}

/** Every one of the client's workflows that reaches somebody without `only`, or without any saved list. */
export function playsWithoutLists(f: Factory, client: string, only?: string): WithoutLists[] {
  if (!suppressionLists(f, client).length) return [];
  return listPlays(f, client).flatMap((play): WithoutLists[] => {
    const order = pipelineFor(play.deliverable).map((s) => s.id);
    if (play.deliverable !== "workflow" || play.status === "retired" || order.indexOf(play.stage) < order.indexOf("gate_a")) return [];
    // Until Build has finished on this plan, only the plan says anything.
    const planOnly = order.indexOf(play.stage) <= order.indexOf("build");
    const snap = planOnly ? null : playSnapshot(f, play).snap;
    const built = snap && builtLists(f, play, snap);
    const plan = built ? null : planLists(f, play);
    const all = built ? (built.sends ? built.without : []) : [...plan!.undecided.map((x) => x.list), ...plan!.loose.map((x) => x.list)];
    const lists = all.filter((x) => only === undefined || x === only);
    return lists.length ? [{ play, ref: refString(play), lists, unsure: built ? built.unsure : !planOnly, live: play.status === "done", change: changeCommand(f, play, APPLY(lists)) }] : [];
  });
}

/** The command alone, for a place that shows nothing else. */
export const commandOf = (x: WithoutLists): string => x.change.slice(x.change.indexOf("gw "));

/** What `gw client status` says of the client's saved lists. `named`: lists the standards name that nobody saved. */
export function listStatus(f: Factory, client: string, named: readonly string[], audiences: boolean): { state: "done" | "missing" | "pending"; detail: string; next?: string } {
  const saved = suppressionLists(f, client);
  const broken = listProblems(f, client);
  if (broken.length) return { state: "missing", detail: broken.map((x) => `${x.name} can't be used: ${x.why}`).join(" · "), next: broken[0]!.fix };
  const plays = playsWithoutLists(f, client);
  const save = named.length ? `gw client suppression ${client} ${named[0]} --csv <file>` : undefined;
  const detail = [
    ...(named.length ? [audiences ? `named in the standards and not saved: ${names(named)} (a saved audience may hold ${named.length === 1 ? "it" : "them"})` : `not saved: ${names(named)}`] : []),
    ...plays.map((x) => `${x.unsure ? "can't tell whether it is applied by" : `not applied by${x.live ? " finished play" : ""}`} ${x.ref}: ${names(x.lists)}`),
    ...(saved.length ? [`saved: ${names(saved)}; a new workflow that reaches people needs a step for each, unless you decide at Gate A that one doesn't apply`] : named.length ? [] : ["none saved"]),
  ].join(" · ");
  if (named.length && !audiences) return { state: "missing", detail, next: save };
  return plays.length ? { state: "pending", detail, next: commandOf(plays[0]!) } : { state: "done", detail };
}

/** A play this step of `gw client suppression` names, as its output says it. */
export function withoutListLines(name: string, plays: readonly WithoutLists[]): string[] {
  if (!plays.length) return [];
  const one = plays.length === 1;
  const unsure = plays.some((x) => x.unsure);
  return [
    "",
    `${one ? `One play ${unsure ? "may not" : "doesn't"}` : `${plays.length} plays ${unsure ? "don't, or may not," : "don't"}`} apply "${name}". Saving it changed nothing in ${one ? "it" : "them"}:`,
    ...plays.flatMap((x) => [`  ${x.ref}  ${x.unsure ? "no record says whether its steps hold it" : x.live ? "live or finished: people on the list can be contacted" : "planned without it"}`, `    ${x.change}`]),
  ];
}
