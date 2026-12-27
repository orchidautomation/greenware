import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { boardOrder, stageCells } from "../cli/board.ts";
import type { Factory } from "../core/factory.ts";
import { inspectRun, unrun } from "../core/lease.ts";
import { readJson } from "../core/fsutil.ts";
import { damageFrom, type GateReplan, gateReplan, type PlayDamage } from "../core/gate-replan.ts";
import { inOnePass, isHeld } from "../core/hold.ts";
import { damagedPlays, playDamage } from "../core/inbox.ts";
import { stageDef } from "../core/pipeline.ts";
import { listPlays, playDir, readEvents, refString } from "../core/play.ts";
import { loadQuestions, openQuestions } from "../core/questions.ts";
import { costDrivers, creditEstimate, measuredCredits, spentCredits, spentLine, unknownCost } from "../core/credits.ts";
import { runCost } from "../core/run-cost.ts";
import { gateReviewLines } from "../core/review.ts";
import { readSnapshot } from "../core/snapshot.ts";
import { Contract, type PlayState, type Question } from "../core/schemas.ts";
import { graphFit } from "./graph.ts";
import { fitTables } from "./markdown.ts";
import { gateDetail, type NowOptions, nowLines, stoppedBanner } from "./now.ts";
import { localClock, localDay, localDayKey, zoneName } from "./time.ts";

/** The board's view model: plain data derived from play files. Components only render this. */

export interface BoardRow {
  ref: string;
  play: PlayState;
  cells: string[];
  /** Set when approving its gate would be refused until it is planned again. */
  replan: GateReplan | null;
  /** Its state says running, but the process that ran it is gone (its tab was closed, Herdr was stopped): it stopped. */
  dead: boolean;
  /** Minutes the play has been waiting on a human (questions, gate, manual, blocked, a run that died), else null. */
  waitingMin: number | null;
  /** What the play costs and has spent. */
  credits: { perRun: number | null; /** The average of its tests, and not an estimate. */ tested: boolean; atLeast: boolean; spent: number };
}

export interface BoardModel {
  rows: BoardRow[];
  /** `stopped` counts every play that stopped: failed (manual), blocked, and stopped by a person with `gw stop` (ORCHID-331). */
  counts: { running: number; questions: number; gates: number; stopped: number; done: number };
  oldestWaitMin: number | null;
  creditsSpent: number;
  /** What a run of each play costs, added up: the average of its tests, else the estimate. In words, null while no play has a figure. */
  creditsPerRun: string | null;
  /** Plays a file keeps gw from showing. They have no row: the board names them, and gw doctor says what to do. */
  damaged: PlayDamage[];
}

function waitingSince(f: Factory, play: PlayState, dead: boolean): string | null {
  if (dead) return play.updatedAt;
  if (!["waiting_human", "gate", "manual", "blocked"].includes(play.status) && !play.attention) return null;
  const ev = [...readEvents(f, play)].reverse().find((e) => e.type === "status.changed" && (e.data.to === play.status || e.data.to === "running"));
  return ev?.ts ?? play.updatedAt;
}

/** What `gw show` and the inbox call stopped partway or not started: nobody runs it (ORCHID-781). Asked at every refresh, so it starts no `ps`. */
export const runDied = (f: Factory, play: PlayState): boolean => (play.status === "running" && inspectRun(f, play, { ps: false }).state === "stale") || unrun(f, play);

/** One play's row. Throws when one of the files it's made from can't be read. */
function boardRow(f: Factory, play: PlayState, now = Date.now()): BoardRow {
  const dead = runDied(f, play);
  const since = waitingSince(f, play, dead);
  const estimate = creditEstimate(f, play);
  return {
    ref: refString(play),
    play,
    dead,
    cells: stageCells(play, dead),
    replan: gateReplan(f, play),
    waitingMin: since ? Math.max(0, Math.round((now - Date.parse(since)) / 60000)) : null,
    credits: { perRun: estimate?.total ?? null, tested: estimate?.source === "measured", atLeast: Boolean(estimate?.atLeast), spent: spentCredits(f, play).total },
  };
}

/** `at least ~14 cr/run, average of the tests`: what the sum is made of, and that it is only the least when a play has no figure, or only a floor. */
function perRunOf(credits: BoardRow["credits"][], total: number): string | null {
  const known = credits.filter((c) => c.perRun !== null);
  if (!known.length) return null;
  const tested = known.filter((c) => c.tested).length;
  const least = known.length < credits.length || known.some((c) => c.atLeast);
  return `${least ? "at least " : ""}~${total} cr/run, ${tested === known.length ? "average of the tests" : tested ? "tests and estimates" : "estimated"}`;
}

/** The board's totals over its rows. */
function boardModel(rows: BoardRow[], questions: number, damaged: PlayDamage[]): BoardModel {
  const by = (...statuses: string[]) => rows.filter((r) => !r.dead && statuses.includes(r.play.status)).length;
  const waits = rows.map((r) => r.waitingMin).filter((x): x is number => x !== null);
  const sum = (of: (c: BoardRow["credits"]) => number) => Math.round(rows.reduce((n, r) => n + of(r.credits), 0) * 10) / 10;
  return {
    rows,
    damaged,
    counts: { running: by("running", "ready"), questions, gates: by("gate"), stopped: by("manual", "blocked", "stopped") + rows.filter((r) => r.dead).length, done: by("done") },
    oldestWaitMin: waits.length ? Math.max(...waits) : null,
    creditsSpent: sum((c) => c.spent),
    creditsPerRun: perRunOf(rows.map((r) => r.credits), sum((c) => c.perRun ?? 0)),
  };
}

/**
 * The board's plays, every client's or (the client board, `gw board --client <id>`) one client's, ordered as
 * `gw status` orders them: what needs a person first.
 */
export function loadBoard(f: Factory, now = Date.now(), client?: string): BoardModel {
  const damaged = damagedPlays(f, client);
  const bad = new Set(damaged.map((d) => d.ref));
  let questions = 0;
  const rows = boardOrder(listPlays(f, client).filter((p) => !bad.has(refString(p))), f, { ps: false }).flatMap((play) => {
    try {
      const row = boardRow(f, play, now);
      if (play.status === "waiting_human") questions += openQuestions(loadQuestions(f, play)).length;
      return [row];
    } catch (e) {
      damaged.push(damageFrom(f, play, e)); // a file went bad since damagedPlays looked
      return [];
    }
  });
  return boardModel(rows, questions, damaged);
}

/**
 * The row the board's cursor starts on (ORCHID-303): the first play with questions or at a gate, else one that
 * stopped on a failure (manual, blocked, a run that died), else a running one, else the most recently active (its last update).
 * 0 on an empty board.
 */
export function initialSelection(rows: BoardRow[]): number {
  const status = (r: BoardRow) => (r.dead ? "manual" : r.play.status);
  for (const statuses of [["waiting_human", "gate"], ["manual", "blocked"], ["running", "ready"]]) {
    const i = rows.findIndex((r) => statuses.includes(status(r)));
    if (i >= 0) return i;
  }
  return rows.reduce((best, r, i) => (Date.parse(r.play.updatedAt) > Date.parse(rows[best]!.play.updatedAt) ? i : best), 0);
}

/** The refs of the board's running plays (the header's "running" count: running or about to run its next stage). */
export function runningRefs(rows: BoardRow[]): string[] {
  return rows.filter((r) => !r.dead && (r.play.status === "running" || r.play.status === "ready")).map((r) => r.ref);
}

export const DETAIL_TABS = ["Now", "Spec", "Plan", "Graph", "Contract", "Review", "Log", "Cost"] as const;
export type DetailTab = (typeof DETAIL_TABS)[number];

/**
 * The tabs that fit `width` columns (each drawn as " Name "), keeping the active one and its neighbours; "…"
 * marks tabs left out on either side. All of them when they fit.
 */
export function tabWindow<T extends string>(tabs: readonly T[], active: T, width: number): Array<T | "…"> {
  const w = (t: string) => t.length + 2;
  if (tabs.reduce((n, t) => n + w(t), 0) <= width) return [...tabs];
  const at = Math.max(0, tabs.indexOf(active));
  let lo = at;
  let hi = at;
  const used = () => tabs.slice(lo, hi + 1).reduce((n, t) => n + w(t), 0) + (lo > 0 ? 1 : 0) + (hi < tabs.length - 1 ? 1 : 0);
  for (let grew = true; grew; ) {
    grew = false;
    if (hi < tabs.length - 1) {
      hi++;
      if (used() > width) hi--;
      else grew = true;
    }
    if (lo > 0) {
      lo--;
      if (used() > width) lo++;
      else grew = true;
    }
  }
  return [...(lo > 0 ? ["…" as const] : []), ...tabs.slice(lo, hi + 1), ...(hi < tabs.length - 1 ? ["…" as const] : [])];
}

function read(dir: string, file: string): string | null {
  const p = join(dir, file);
  return existsSync(p) ? readFileSync(p, "utf8") : null;
}

/** A Mermaid file as box-drawing text fitted to `width` columns, or as an outline when no drawing fits (graph.ts). */
export function graphAscii(source: string, width = Number.POSITIVE_INFINITY): string {
  const g = graphFit(source, width);
  return g.mode === "drawn" ? g.lines.join("\n") : g.lines.map((l) => (l.node ? l.text : `    ${l.text}`)).join("\n");
}

/**
 * A line of the detail panel. Tones carry one meaning each (ORCHID-278): warn = amber, needs you; bad = red,
 * stopped or failed; good = green, done or passed; work = blue, working; id = cyan, ids and commands; dim =
 * secondary. The words stand alone without color.
 */
export interface DetailLine {
  text: string;
  tone?: "heading" | "dim" | "good" | "bad" | "warn" | "work" | "id";
  /** A markdown document the board renders as one block (headings, lists, tables), in place of `text`. */
  md?: string;
  /** Drawn text (a graph, the log) that must not wrap: it already fits, or is meant to be read line by line. */
  nowrap?: boolean;
  /** Columns the line (and its wrapped continuation) is indented by. */
  indent?: number;
  /** A mark before the line; wrapped lines hang under the text, not the mark. */
  bullet?: string;
}

/** A markdown document as one detail block, its tables fitted to `width` (markdown.ts). */
function markdownBlock(md: string, width: number): DetailLine {
  return { text: "", md: fitTables(md.trim(), width) };
}

/**
 * The detail panel's lines for one tab. `width` is the panel's inner width in columns: documents fit their tables
 * to it and the graph fits its drawing to it. `now` tells the Now tab where it sits (beside the inbox or on its own)
 * and which plays are running. A stopped play's tabs all start by saying who stopped it and what is running.
 */
export function detailLines(f: Factory, play: PlayState, tab: DetailTab, width = 80, now: NowOptions = {}): DetailLine[] {
  const lines = tabLines(f, play, tab, width, now);
  const banner = tab === "Now" ? [] : stoppedBanner(f, play, now.running);
  return banner.length ? [...banner, { text: "" }, ...lines] : lines;
}

function tabLines(f: Factory, play: PlayState, tab: DetailTab, width: number, now: NowOptions): DetailLine[] {
  const dir = playDir(f, play);
  switch (tab) {
    case "Now":
      return nowLines(f, play, Date.now(), now);
    case "Spec": {
      const md = read(dir, "spec.md") ?? read(dir, "breakdown.md");
      return md ? [markdownBlock(md, width)] : [{ text: "No spec yet. It appears after the Spec stage.", tone: "dim" }];
    }
    case "Plan": {
      const md = read(dir, "plan.md");
      return md ? [markdownBlock(md, width)] : [{ text: "No plan yet. It appears after the Plan stage.", tone: "dim" }];
    }
    case "Graph": {
      const built = read(dir, "workflow.built.mmd");
      const planned = read(dir, "workflow.mmd");
      if (!built && !planned) return [{ text: "No graph yet. Plan draws one; Build replaces it with the real draft.", tone: "dim" }];
      const panel = (title: string, src: string): DetailLine[] => {
        const g = graphFit(src, width);
        const heading: DetailLine = { text: title, tone: "heading" };
        if (g.mode === "drawn") return [heading, ...g.lines.map((text) => ({ text, nowrap: true }))];
        return [
          heading,
          { text: "Shown as an outline: the drawing doesn't fit this pane. Each step, then where it goes.", tone: "dim" },
          { text: "" },
          ...g.lines.flatMap((l, i): DetailLine[] => {
            const [mark, ...rest] = l.text.split(" ");
            if (l.node) return [...(i > 0 ? [{ text: "" }] : []), { text: rest.join(" "), bullet: mark }];
            if (l.text === "(end)") return [{ text: "(end)", tone: "dim", indent: 2 }];
            const arrow = l.text.indexOf("→ ");
            return [{ text: arrow > 0 ? `${l.text.slice(0, arrow)}→ ${l.text.slice(arrow + 2)}` : l.text.replace(/^→ /, ""), tone: "dim", indent: 2, bullet: arrow > 0 ? "↳" : "→" }];
          }),
        ];
      };
      // Both graphs stay visible: the one Gate A approved and what Build actually made (ORCHID-425).
      if (built && planned) return [...panel("Built draft (from clay workflows diagram)", built), { text: "" }, ...panel("Planned graph (approved at Gate A)", planned)];
      return panel(built ? "Built draft (from clay workflows diagram)" : "Planned graph", (built ?? planned)!);
    }
    case "Contract": {
      if (play.deliverable === "segment") {
        return ["segment.json", "segment-count.json"].flatMap((file) => [
          { text: file, tone: "heading" as const },
          ...(read(dir, file) ?? "Not yet recorded.").trim().split("\n").map((text) => ({ text })),
        ]);
      }
      const raw = read(dir, "contract.json");
      if (!raw) return [{ text: "No contract yet. Spec writes it; it is frozen at Gate A.", tone: "dim" }];
      try {
        const c = Contract.parse(JSON.parse(raw));
        const mark = { pending: "·", claimed: "·", passed: "✓", step_tested: "◇", failed: "✗", unverified: "?" } as const;
        const tone = { pending: "dim", claimed: "dim", passed: "good", step_tested: "warn", failed: "bad", unverified: "warn" } as const;
        return c.assertions.flatMap((a) => [
          { text: `${mark[a.status]} ${a.id} [${a.kind}] ${a.statement}`, tone: tone[a.status] },
          ...(a.verdictEvidence ? [{ text: `    ${a.verdictEvidence}`, tone: "dim" as const }] : []),
        ]);
      } catch {
        return [{ text: "contract.json is being written…", tone: "dim" }];
      }
    }
    case "Review": {
      const g = play.status === "gate" ? stageDef(play.stage).gate : null;
      if (!g) return [{ text: "Nothing to review: this play is not waiting at a gate.", tone: "dim" }];
      return [{ text: `Gate ${g}: what you are approving (the engine's records, not the agents' prose)`, tone: "heading" }, ...gateReviewLines(f, play, g).map(gateDetail)];
    }
    case "Log": {
      // Local time, the same clock as Now, with a heading naming the day and zone whenever the day changes,
      // so events days apart never read as time running backward (ORCHID-304).
      const at = Date.now();
      let day: string | null = null;
      return readEvents(f, play)
        .slice(-60)
        .flatMap((e): DetailLine[] => {
          const d = e.data as Record<string, unknown>;
          const detail =
            e.type === "agent.tool"
              ? `${String(d.name)} ${JSON.stringify(d.input ?? {}).slice(0, 90)}`
              : e.type === "clay.call"
                ? `clay ${((d.args as string[]) ?? []).join(" ").slice(0, 80)} → ${String(d.exitCode)}`
                : e.type === "status.changed"
                  ? `${String(d.from)} → ${String(d.to)}${d.message ? `  ${String(d.message)}` : ""}`
                  : JSON.stringify(d).slice(0, 100);
          const tone = e.type === "clay.call" && d.exitCode !== 0 ? "bad" : e.type === "status.changed" ? undefined : "dim";
          const line: DetailLine = { text: `${localClock(e.ts, true)} ${(e.stage ?? "").padEnd(9)} ${e.type.padEnd(14)} ${detail}`, tone, nowrap: true };
          const key = localDayKey(e.ts);
          if (!key || key === day) return [line];
          const heading: DetailLine = { text: `${localDay(e.ts, at)} · ${zoneName(e.ts)}`, tone: "heading" };
          const first = day === null;
          day = key;
          return [...(first ? [] : [{ text: "" }]), heading, line];
        });
    }
    case "Cost": {
      const lines: DetailLine[] = [
        { text: "Credits", tone: "heading" },
        { text: `Per run:           ${runCost(creditEstimate(f, play)) ?? unknownCost(f, play)}` },
        { text: `Spent in tests:    ${spentLine(f, play)}  (${spentCredits(f, play).metered} metered runs)` },
        { text: `Build loops:       ${play.buildLoops} of ${f.config.maxBuildLoops}` },
      ];
      const { snap, problem } = readSnapshot(f, play);
      if (snap || problem) lines.push({ text: "" }, { text: "Draft under review", tone: "heading" }, { text: snap ? `${snap.workflowId} @ ${snap.snapshotId}` : `not known: ${problem}` });
      const drivers = costDrivers(read(dir, "plan.md") ?? "", !!measuredCredits(f, play));
      if (drivers) lines.push({ text: "" }, { text: "What the plan says drives cost", tone: "heading" }, markdownBlock(drivers, width));
      return lines;
    }
  }
}

export interface InboxItem {
  ref: string;
  play: PlayState;
  question: Question;
}

/** A question's priority in words (prompts/stages/clarify.md): what an unanswered one holds up. */
export const PRIORITY_WORDS: Record<Question["priority"], string> = {
  P0: "blocks the plan",
  P1: "blocks the build",
  P2: "has a safe default",
};

export function inboxItems(f: Factory, client?: string): InboxItem[] {
  // The board asks every second, so each play is read once, not once for every held one. A held play has no questions yet.
  return inOnePass(f, () =>
    listPlays(f, client)
      .filter((p) => p.status === "waiting_human" && !isHeld(p) && !playDamage(f, p))
      .flatMap((p) => openQuestions(loadQuestions(f, p)).map((question) => ({ ref: refString(p), play: p, question }))),
  );
}

export function gateItems(f: Factory): BoardRow[] {
  return loadBoard(f).rows.filter((r) => r.play.status === "gate");
}

export function gateOf(play: PlayState): "A" | "B" | null {
  return stageDef(play.stage).gate ?? null;
}

export function readContractStatuses(f: Factory, play: PlayState): string[] {
  try {
    return readJson(join(playDir(f, play), "contract.json"), Contract).assertions.map((a) => a.status);
  } catch {
    return [];
  }
}
