import { gateReplan, replanSummary } from "../core/gate-replan.ts";
import { spentLine } from "../core/credits.ts";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { headline } from "../cli/format.ts";
import { commandForReader, reasonFor } from "../cli/next-words.ts";
import { humanNext, statusSummary } from "../cli/views.ts";
import { checkProblems, lastChecked, loadCheck, uncheckedPlays } from "../core/check.ts";
import type { Factory } from "../core/factory.ts";
import { loadClient } from "../core/factory.ts";
import { heldFor, heldPlay, isHeld, settleLines } from "../core/hold.ts";
import { type InboxItem, listInbox } from "../core/inbox.ts";
import { inspectRun, unrun } from "../core/lease.ts";
import { nextStep, pausedStep, publishFirst, publishNeeds } from "../core/next.ts";
import { gateACommand, type GateReview, type OpenedReview, tryReview } from "../core/gates.ts";
import { buildsFunction, stageDef } from "../core/pipeline.ts";
import { pendingWait } from "../core/wait-out.ts";
import { owedLines } from "../core/owed.ts";
import { listPlays, playDir, readEvents, refString } from "../core/play.ts";
import { acceptedDefaults, assumedAnswers, assumedBy, changeAssumed, expectFlag, loadQuestions, openQuestions, personAnswers } from "../core/questions.ts";
import { standingLine } from "../core/standing-answers.ts";
import { clientReadiness } from "../core/readiness.ts";
import { blockLines, gateBlock, marked } from "../core/gate-block.ts";
import { plainText, repsChangedLines, type ReviewLine } from "../core/review.ts";
import { Contract, type PlayState } from "../core/schemas.ts";
import { activitySentence } from "../herdr/watch.ts";
import type { DetailLine } from "./model.ts";
import { localStamp, zoneName } from "./time.ts";

/**
 * The board's Now panel (ORCHID-283): what the selected play's state needs, from the engine's own records,
 * ending with the action (a board key, then the command). Every rule comes from src/core; this only picks
 * what each state shows.
 */

/** The command that approves the gate as the lines above it show it, and no other: at Gate A with a yes to everything on its list. A gate that can't be read has none. */
const approveAs = (f: Factory, play: PlayState, now: GateReview | null): string => (now?.list ? gateACommand(f, play, now.list.asks, now.hash) : `gw show ${refString(play)}`);

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

function ago(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60000));
  return m < 60 ? `${m}m` : m < 48 * 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 1440)}d`;
}

/** `next: <command>` as the panel's last line, from the engine's next step for a person. */
function nextLines(f: Factory, play: PlayState): DetailLine[] {
  const n = humanNext(play, nextStep(f, play));
  return n ? [{ text: `next: ${n.command}`, tone: "id" }] : [];
}

const KIND_TONE: Record<InboxItem["kind"], DetailLine["tone"]> = { "opt-out": "bad", broken: "bad", off: "bad", drift: "warn", spend: "warn", overlap: "warn", quiet: "warn", stopped: "bad", waiting: "warn", stale: "warn" };

/** An inbox item as two or three panel lines: what, why, the command. */
export function inboxItemLines(x: InboxItem, withRef = false): DetailLine[] {
  return [
    { text: `${x.kind}: ${withRef && x.play ? `${x.play} · ` : ""}${x.title}`, tone: KIND_TONE[x.kind] },
    ...(x.detail ? [{ text: `  ${reasonFor(x.detail)}`, tone: "dim" as const }] : []),
    ...(x.next ? [{ text: `  next: ${commandForReader(x.next)}`, tone: "id" as const }] : []),
  ];
}

function contractChecklist(f: Factory, play: PlayState): DetailLine[] {
  const p = join(playDir(f, play), "contract.json");
  if (!existsSync(p)) return [];
  try {
    const c = Contract.parse(JSON.parse(readFileSync(p, "utf8")));
    const mark = { pending: "·", claimed: "·", passed: "✓", step_tested: "◇", failed: "✗", unverified: "?" } as const;
    const tone = { pending: "dim", claimed: "dim", passed: "good", step_tested: "warn", failed: "bad", unverified: "warn" } as const;
    const done = c.assertions.filter((a) => a.status !== "pending" && a.status !== "claimed").length;
    return [
      { text: `Checks ${done} of ${c.assertions.length} decided`, tone: "heading" },
      ...c.assertions.map((a): DetailLine => ({ text: `${mark[a.status]} ${a.id} ${a.statement}`, tone: tone[a.status] })),
    ];
  } catch {
    return [{ text: "The contract is being written…", tone: "dim" }];
  }
}

/** When the last `gw check` ran, on the board's clock: `14:20 EST`, or `Sun Nov 29 14:20 EST` on an earlier day. */
function checkedAt(ts: string, now: number): string {
  return `${localStamp(ts, now)} ${zoneName(ts)}`;
}

/** The last few things the play did, in the Log tab's clock: local time, the zone named, a date on an earlier day. */
function recentActivity(f: Factory, play: PlayState, now: number, n = 3): DetailLine[] {
  const lines = readEvents(f, play).flatMap((e) => {
    const said = activitySentence(e);
    return said ? [{ text: `${localStamp(e.ts, now)} ${said}`, tone: "dim" as const }] : [];
  });
  return lines.length ? [{ text: `Recent activity (${zoneName(now)})`, tone: "heading" }, ...lines.slice(-n)] : [];
}

function working(f: Factory, play: PlayState, now: number): DetailLine[] {
  const title = stageDef(play.stage, play.deliverable).title;
  const started = [...readEvents(f, play)].reverse().find((e) => e.type === "stage.started" && e.stage === play.stage);
  const attempt = started ? Number((started.data as { attempt?: number }).attempt ?? 1) : null;
  const needs = play.status === "ready" ? reasonFor(publishNeeds(f, play) ?? "") : null;
  const lines: DetailLine[] = [
    needs ? { text: `${title} waits for you: ${needs}`, tone: "warn" } : { text: `${play.status === "running" ? `◐ ${title} is running.` : (pendingWait(play) && play.statusMessage) || `${title} is next.`}${play.attention || (pendingWait(play) && play.statusMessage) ? "" : " Nothing needed from you."}`, tone: "work" },
  ];
  if (play.status === "running" && started) lines.push({ text: `${title} · ${ago(now - Date.parse(started.ts))} so far${attempt && attempt > 1 ? ` · attempt ${attempt}` : ""}`, tone: "dim" });
  if (play.attention) lines.push({ text: `! ${play.attention}`, tone: "warn" });
  if (["build", "verify", "audit"].includes(play.stage)) {
    lines.push({ text: "" }, ...contractChecklist(f, play));
    lines.push({ text: `Credits spent in tests: ${spentLine(f, play).replace(" credits", "")}`, tone: "dim" });
  }
  const activity = recentActivity(f, play, now);
  if (activity.length) lines.push({ text: "" }, ...activity);
  if (play.attention || needs) lines.push({ text: "" }, ...nextLines(f, play));
  return lines;
}

/**
 * Clarify waiting. On its own, Now lists each open question with its default. Beside the inbox (ORCHID-302),
 * where those questions already fill the left pane, it counts them in one line and shows what the inbox
 * doesn't: the assumed answers, how to change one, and the commands.
 */
function questions(f: Factory, play: PlayState, besideInbox: boolean): DetailLine[] {
  const ref = refString(play);
  if (isHeld(play)) {
    const held = heldPlay(f, play);
    return [
      { text: `? ${heldFor(held, play)}`, tone: "warn" },
      { text: "" },
      ...settleLines(held).map((text): DetailLine => ({ text, tone: "id" })),
    ];
  }
  if (play.stage === "plan") {
    return [
      { text: `? ${headline(play.statusMessage ?? "Plan is waiting for a suppression list.", 160)}`, tone: "warn" },
      { text: "" },
      ...nextLines(f, play),
    ];
  }
  const q = loadQuestions(f, play);
  const open = openQuestions(q);
  const answered = personAnswers(q).length;
  const assumedList = assumedAnswers(q);
  const assumed = assumedList.length;
  const took = acceptedDefaults(f, play);
  const facts = [answered ? `${answered} answered` : null, assumed ? plural(assumed, "assumed answer") : null].filter(Boolean).join(" · ");
  const commands: DetailLine[] = [
    // Two lines, not one with a trailing comment: a long play ref wrapped the comment mid-sentence.
    // A question about a standing answer stays open whatever --defaults takes.
    ...(open.every((x) => standingLine(f, play, x)) ? [] : [{ text: `next: gw answer ${ref} --defaults${expectFlag(f, play)}`, tone: "id" as const }]),
    { text: `or one at a time: gw questions ${ref}`, tone: "id" },
  ];
  if (besideInbox) {
    const change = changeAssumed(f, play);
    return [
      { text: `? ${open.length} question${open.length === 1 ? "" : "s"} waiting, answer at left.`, tone: "warn" },
      ...(facts ? [{ text: facts, tone: "dim" as const }] : []),
      { text: "" },
      ...(assumed
        ? [
            { text: took.size ? "Assumed answers" : "Assumed answers (you typed none of these)", tone: "heading" as const },
            ...assumedList.flatMap((x, i): DetailLine[] => [
              ...(i ? [{ text: "" }] : []),
              { text: x.question, bullet: x.id },
              { text: `assumed: ${x.answer ?? "none"} (${assumedBy(x, took)})`, tone: "dim", indent: 3 },
            ]),
            ...(change ? [{ text: "" }, { text: `change one: ${change}`, tone: "dim" as const }] : []),
          ]
        : [{ text: "No assumed answers yet.", tone: "dim" as const }]),
      { text: "" },
      ...commands,
    ];
  }
  return [
    { text: `? ${plural(open.length, "question")} only you can answer.`, tone: "warn" },
    ...(facts ? [{ text: facts, tone: "dim" as const }] : []),
    { text: "" },
    // A blank line before each question, like the inbox, so one question doesn't run into the next.
    ...open.flatMap((x, i): DetailLine[] => [
      ...(i ? [{ text: "" }] : []),
      // Wrapped lines hang under the text, not back at the panel's edge.
      { text: x.question, bullet: x.id },
      { text: `if you skip: ${x.default ?? "none"}`, tone: "dim", indent: 3 },
      ...((said) => (said ? [{ text: `your standing answer: ${said}`, tone: "warn" as const, indent: 3 }] : []))(standingLine(f, play, x)),
    ]),
    { text: "" },
    { text: "Press 2 for the inbox: ⏎ answers, d accepts the default.", tone: "dim" },
    ...commands,
  ];
}

/** A line of a gate block in a pane, which wraps it under its own first column. */
export const gateDetail = (l: ReviewLine): DetailLine => {
  const m = marked(l);
  const text = m.text.trimStart();
  return { text, tone: m.tone, indent: m.text.length - text.length };
};

function gate(f: Factory, play: PlayState, opened?: NowOptions["opened"]): DetailLine[] {
  const g = stageDef(play.stage).gate!;
  // Approving is refused until it's replanned (ORCHID-565): say so instead of asking for a review.
  const replan = gateReplan(f, play);
  if (replan) {
    return [
      { text: `✗ Gate ${g}: ${replanSummary(replan)}. Approving is refused${replan.undo ? " until it is put back, or planned again." : ": it fails today's checks."}`, tone: "bad" },
      { text: "" },
      ...replan.checks.slice(0, 5).map((c): DetailLine => ({ text: c, bullet: "-" })),
      ...(replan.checks.length > 5 ? [{ text: `and ${replan.checks.length - 5} more: gw show ${refString(play)}`, tone: "dim" as const }] : []),
      { text: "" },
      { text: `${replan.undo ? "Or reject" : "Reject"} with the command below: it goes back to ${stageDef(replan.to).title} to write it again under this gw.`, tone: "dim" },
      ...nextLines(f, play),
    ];
  }
  // This pane reads nothing from Clay, so at Gate B it opens no review and has no hash to give: gw show has.
  const now = g === "A" ? tryReview(f, play, g) : null;
  if (now) opened?.(now);
  return [
    { text: `⛨ Gate ${g}: review ${g === "A" ? "the plan and its cost" : "what was built and verified"}, then approve or reject.`, tone: "warn" },
    { text: "" },
    // The panel and the line above name the play and the gate.
    ...blockLines(gateBlock(f, play, g, now), "decide").slice(1).map(gateDetail),
    { text: "" },
    { text: `Press a to approve (you type approve to confirm), x to reject with a comment.`, tone: "dim" },
    { text: g === "B" ? `next: gw show ${refString(play)} (prints the approve command with its hash)` : `next: ${approveAs(f, play, now)}`, tone: "id" },
  ];
}

/** What an earlier publish asks of the person before the play goes on, and when to press r. */
function beforeRetry(f: Factory, play: PlayState, press: string): { first: DetailLine[]; press: DetailLine } {
  const first = publishFirst(f, play);
  return { first: first ? [{ text: `First: ${reasonFor(first.why)}.`, tone: "warn" }] : [], press: { text: first?.undecided ? "Press r only after you denied it." : first ? "Press r once that is settled." : press, tone: "dim" } };
}

function stopped(f: Factory, play: PlayState): DetailLine[] {
  const title = stageDef(play.stage, play.deliverable).title;
  const why = statusSummary(play) || play.status;
  const { first, press } = beforeRetry(f, play, "Press r to retry once the cause is fixed.");
  return [
    { text: `✗ ${title} ${play.status === "blocked" ? "is blocked" : "stopped"}: ${why}.`, tone: "bad" },
    ...(play.attention ? [{ text: `! ${play.attention}`, tone: "warn" as const }] : []),
    ...first,
    { text: `full reason: gw show ${refString(play)}`, tone: "dim" },
    { text: "" },
    press,
    ...nextLines(f, play),
  ];
}

function published(f: Factory, play: PlayState, now: number): DetailLine[] {
  const ref = refString(play);
  const dir = playDir(f, play);
  const lines: DetailLine[] = [{ text: "✓ Done.", tone: "good" }];
  const paused = pausedStep(f, play);
  if (paused) lines.push({ text: `! ${plainText(paused.reason)}`, tone: "warn" }, ...nextLines(f, play));
  const pubPath = join(dir, "published.json");
  if (existsSync(pubPath)) {
    try {
      const p = JSON.parse(readFileSync(pubPath, "utf8")) as { workflowId?: string; publishedSnapshotId?: string | null; publishedAt?: string; name?: string };
      lines.push({ text: `Published ${p.name ? `${p.name} ` : ""}${p.workflowId ?? ""}${p.publishedSnapshotId ? ` @ ${p.publishedSnapshotId}` : ""}`.trim(), tone: "id" });
      if (p.publishedAt) lines.push({ text: `on ${p.publishedAt.slice(0, 16).replace("T", " ")}`, tone: "dim" });
    } catch {
      lines.push({ text: "published.json is unreadable: gw show has the publish record.", tone: "bad" });
    }
  }
  if (existsSync(join(dir, "deliverables", "README.md"))) lines.push({ text: `docs: ${join(dir, "deliverables", "README.md")}`, tone: "dim" });
  for (const l of repsChangedLines(f, play)) lines.push({ text: "" }, { text: plainText(l.text), tone: l.tone });
  const owed = owedLines(f, play);
  if (owed.length) lines.push({ text: "" }, ...owed.map((l): DetailLine => ({ text: plainText(l.text), tone: l.tone })));
  // After publishing, what the last `gw check` (cached, no Clay call) and the briefs found for this play.
  const items = listInbox(f, { client: play.client }).filter((x) => x.play === ref);
  lines.push({ text: "" });
  if (items.length) {
    lines.push({ text: `Needs you: ${plural(items.length, "item")}`, tone: "heading" }, ...items.flatMap((x) => inboxItemLines(x)));
  } else if ((play.deliverable === "workflow" || buildsFunction(play.deliverable)) && existsSync(pubPath)) {
    const problem = checkProblems(f, play.client).find((x) => x.play === ref);
    const checked = loadCheck(f, play.client)?.plays.some((x) => x.play === ref);
    if (problem) lines.push({ text: `The last check couldn't read it: ${headline(problem.error, 100)}`, tone: "bad" }, { text: `next: gw check ${play.client}`, tone: "id" });
    else if (checked) lines.push({ text: `Last check: nothing wrong (${checkedAt(lastChecked(f, play.client) ?? "", now)})`, tone: "good" });
    else lines.push({ text: "Not checked since it was published.", tone: "dim" }, { text: `next: gw check ${play.client}`, tone: "id" });
  } else if (!owed.length) lines.push({ text: "Nothing needs you.", tone: "dim" });
  return lines;
}

export interface NowOptions {
  /** Now sits beside the board's inbox, which already lists the play's open questions. */
  besideInbox?: boolean;
  /** The refs of the board's running plays, named when the selected play is stopped. */
  running?: string[];
  /** Gets the review these lines are, for the screen that draws them to say when all of it was on it. */
  opened?: (review: OpenedReview) => void;
}

/**
 * What a stopped play says at the top of the detail pane (ORCHID-303): who stopped it and why, from the note
 * `gw stop` records (its status message when there is none), and the running play, so a stopped play under the
 * cursor doesn't make a busy board look idle. Nothing for any other status.
 */
export function stoppedBanner(f: Factory, play: PlayState, running: string[] = []): DetailLine[] {
  if (play.status !== "stopped") return [];
  const note = [...readEvents(f, play)].reverse().find((e) => e.type === "note" && (e.data as { stopped?: unknown }).stopped);
  const stop = note ? ((note.data as { stopped: { by?: string; comment?: string } }).stopped) : null;
  const who = stop?.by && stop.comment ? `Stopped by ${stop.by}: ${stop.comment}` : (play.statusMessage ?? "Stopped by a person").split("\n")[0]!.trim();
  const others = running.filter((r) => r !== refString(play));
  return [
    { text: `■ ${who.replace(/\.$/, "")}. Nothing runs until it's resumed.`, tone: "bad" },
    ...(others.length ? [{ text: `◐ Running now: ${others.join(", ")} (listed above)`, tone: "work" as const }] : []),
  ];
}

/** A play that says it runs, with nobody running it: its tab was closed, Herdr was stopped, or gw was killed. */
function interrupted(f: Factory, play: PlayState, reason: string): DetailLine[] {
  const { first, press } = beforeRetry(f, play, "It no longer runs. Press r to run this stage again.");
  return [
    { text: `✗ ${stageDef(play.stage, play.deliverable).title} stopped partway: ${reason}.`, tone: "bad" },
    ...first,
    { text: "" },
    press,
    ...nextLines(f, play),
  ];
}

/** The Now panel for one play. */
export function nowLines(f: Factory, play: PlayState, now = Date.now(), opts: NowOptions = {}): DetailLine[] {
  switch (play.status) {
    case "running": {
      const run = inspectRun(f, play);
      return run.state === "stale" ? interrupted(f, play, run.reason) : working(f, play, now);
    }
    case "ready":
      if (unrun(f, play, now)) {
        const { first, press } = beforeRetry(f, play, "Press r to start it.");
        return [{ text: `✗ ${stageDef(play.stage, play.deliverable).title} hasn't started, and nothing is running it.`, tone: "bad" }, ...first, { text: "" }, press, ...nextLines(f, play)];
      }
      return working(f, play, now);
    case "waiting_human":
      return questions(f, play, Boolean(opts.besideInbox));
    case "gate":
      return gate(f, play, opts.opened);
    case "manual":
    case "blocked":
      return stopped(f, play);
    case "done":
      return published(f, play, now);
    case "stopped":
      return [...stoppedBanner(f, play, opts.running), { text: "" }, ...nextLines(f, play)];
    case "retired":
      return [{ text: "✕ Retired: off the active board, its files kept.", tone: "dim" }];
  }
}

/**
 * The client panel of `gw board --client` (ORCHID-284): the client's inbox items, its published workflows'
 * last check, and its onboarding gaps, each with the command to run.
 */
export function clientLines(f: Factory, client: string): DetailLine[] {
  const c = loadClient(f, client);
  const plays = listPlays(f, client).filter((p) => p.status !== "retired");
  const items = listInbox(f, { client });
  const lines: DetailLine[] = [
    { text: `${c.name === client ? client : `${c.name} (${client})`}${c.domain ? ` · ${c.domain}` : ""}`, tone: "heading" },
    { text: `${plural(plays.length, "play")} · ${items.length === 1 ? "1 item needs" : `${items.length} items need`} you · Clay workspace ${c.clayWorkspaceId ?? "not pinned"}`, tone: "dim" },
    { text: "" },
    { text: "Needs you", tone: "heading" },
  ];
  if (items.length) lines.push(...items.flatMap((x) => inboxItemLines(x, true)));
  else lines.push({ text: "Nothing waits on you.", tone: "good" });

  const live = plays.filter((p) => p.status === "done" && p.deliverable === "workflow").length;
  lines.push({ text: "" }, { text: "Published workflows", tone: "heading" });
  if (!live) lines.push({ text: "None published yet.", tone: "dim" });
  else {
    const when = lastChecked(f, client);
    const unchecked = uncheckedPlays(f, client);
    const problems = checkProblems(f, client);
    lines.push({ text: `${plural(live, "workflow")} · last checked ${when ? checkedAt(when, Date.now()) : "never"}`, tone: when ? "dim" : "warn" });
    for (const p of problems) lines.push({ text: `couldn't read ${p.play}: ${headline(p.error, 80)}`, tone: "bad" });
    if (unchecked.length || !when) lines.push({ text: `next: gw check ${client}`, tone: "id" });
  }

  const { ready, items: gaps } = clientReadiness(f, client);
  const open = gaps.filter((g) => g.state !== "done");
  lines.push({ text: "" }, { text: "Onboarding", tone: "heading" });
  if (!open.length) lines.push({ text: "✓ Onboarded: every checklist item is done.", tone: "good" });
  else {
    if (ready) lines.push({ text: "Ready for plays; optional items left:", tone: "dim" });
    for (const g of open) lines.push({ text: `${g.required ? "!" : "·"} ${g.label}: ${g.detail}`, tone: g.required ? "warn" : "dim" });
    // One command often fills several gaps (gw client research): each distinct one once, required gaps' first.
    const commands = [...new Set([...open.filter((g) => g.required), ...open].flatMap((g) => (g.next ? [g.next] : [])))];
    for (const n of commands.slice(0, 3)) lines.push({ text: `next: ${n}`, tone: "id" });
    if (commands.length > 3) lines.push({ text: `the rest: gw client status ${client}`, tone: "dim" });
  }
  return lines;
}
