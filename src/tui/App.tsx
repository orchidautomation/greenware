import { type BoxRenderable, type RGBA, type ScrollBoxRenderable, SyntaxStyle, type TextRenderable } from "@opentui/core";
import { useKeyboard, useRenderer, useTerminalDimensions } from "@opentui/solid";
import { createEffect, createMemo, createSignal, For, on, onCleanup, Show } from "solid-js";
import { VERSION } from "../version.ts";
import type { Factory } from "../core/factory.ts";
import { listClients } from "../core/factory.ts";
import { forget, hear } from "../core/addresses.ts";
import { AddressError, KEEP_ADDRESS, refuseIdeaAddresses } from "../core/kept-addresses.ts";
import { approvalWords, approveWith, decideGate, type HeldWords, holdRulings, holdWords, type OpenedReview, openReview, WordsRefused } from "../core/gates.ts";
import { type Consents, withConsents } from "../core/gate-asks.ts";
import { wrapColumns } from "../cli/format.ts";
import { pageOf } from "../cli/read-to-end.ts";
import { type GateBlock, gateBlock } from "../core/gate-block.ts";
import { type GateLine, gateLines, gateRows, problemRows } from "../cli/gate-view.ts";
import { approvalSteps, givenWith, stepLines, takeStep } from "../core/approval-steps.ts";
import { gateReplan, replanByReject, replanLines, replanTo } from "../core/gate-replan.ts";
import { StepNeeded } from "../core/fsutil.ts";
import { type ApprovalStep, ListChanged } from "../core/setup.ts";
import { STRIP_LEGEND, stageWords } from "../cli/board.ts";
import { wrapReflow } from "../cli/format.ts";
import { reasonFor } from "../cli/next-words.ts";
import { statusCell } from "../cli/views.ts";
import { publishFirst } from "../core/next.ts";
import { createPlay, loadPlay } from "../core/play.ts";
import { askWhich, type NamedClient, namesOthers, otherClientsNamed, pickedClient, pickOne } from "../core/named-clients.ts";
import { inOnePass } from "../core/hold.ts";
import { findSecrets, holdsSecret } from "../core/secrets.ts";
import { answerQuestion, keptWords, loadQuestions, markShown, questionPrint, questionsPrint, takesDefault } from "../core/questions.ts";
import type { Question } from "../core/schemas.ts";
import { oneLine } from "../core/reasons.ts";
import { goesOnByItself, pendingWait } from "../core/wait-out.ts";
import { playUrl } from "../herdr/chrome.ts";
import { Changes, type See, seeBoard, seePlay } from "../core/changes.ts";
import { runAsRead, unrun } from "../core/lease.ts";
import { keepItems, keepModel } from "./keep.ts";
import { clientLines, detailLines, readStopped, reviewOnDisk } from "./panel.ts";
import { inlineSpans } from "./markdown.ts";
import { type BoardModel, type BoardRow, DETAIL_TABS, tabWindow, type DetailLine, type DetailTab, gateOf, type InboxItem, inboxItems, initialSelection, loadBoard, PRIORITY_WORDS, runningRefs } from "./model.ts";
import { BADGE, BOLD, C } from "./theme.ts";

export interface BoardActions {
  /** Make sure something is advancing the play (Herdr driver or a background `gw run`). `byItself`: nobody asked, the play goes on after a wait or a dead run. */
  kick(ref: { client: string; id: string }, byItself?: boolean): void;
  retry(ref: { client: string; id: string }): void;
  quit(): void;
}

const STATUS_COLOR: Record<string, RGBA> = {
  ready: C.dim,
  running: C.work,
  waiting_human: C.warn,
  gate: C.warn,
  manual: C.bad,
  blocked: C.bad,
  done: C.good,
};

function cellColor(cell: string) {
  if (cell === "✓") return C.good;
  if (cell === "◐") return C.work;
  if (cell === "?") return C.warn;
  if (cell === "⛨") return C.warn;
  if (cell === "✗" || cell === "⊘") return C.bad;
  return C.dim;
}

function toneColor(t: DetailLine["tone"]) {
  return t === "heading" ? C.fg : t === "id" ? C.accent : t === "work" ? C.work : t === "dim" ? C.dim : t === "good" ? C.good : t === "bad" ? C.bad : t === "warn" ? C.warn : C.fg;
}

/** A span's color goes in its style: `<span>` ignores a bare `fg`, and its JSX typing leaves `fg` out of the style. */
const tint = (fg: RGBA) => ({ fg }) as object;

/** Minutes in the largest unit that reads at a glance: 45m, 9h, 2d. */
export function ago(min: number): string {
  if (min < 60) return `${min}m`;
  if (min < 48 * 60) return `${Math.round(min / 60)}h`;
  return `${Math.round(min / 1440)}d`;
}

function fit(s: string, w: number): string {
  return s.length > w ? `${s.slice(0, w - 1)}…` : s.padEnd(w);
}

/**
 * A list's cursor, kept on the row the person chose and not on a row number: the list is read again every second, and
 * another process can take a row out from under it. When the chosen row is gone nothing is chosen, so no key acts on
 * whatever slid into its place, until the person moves.
 */
function createCursor(keys: () => string[]) {
  const [key, setKey] = createSignal<string | null>(null);
  let last = 0;
  const index = () => {
    const i = key() === null ? -1 : keys().indexOf(key()!);
    if (i >= 0) last = i;
    return i;
  };
  const pick = (i: number) => {
    const k = keys()[i];
    if (k !== undefined) setKey(k);
  };
  return {
    key,
    index,
    pick,
    move(by: 1 | -1) {
      const i = index();
      // From a row that is gone, down goes to the row now in its place and up to the one before.
      const to = i >= 0 ? i + by : by > 0 ? last : last - 1;
      pick(Math.max(0, Math.min(to, keys().length - 1)));
    },
    /** After the person's own decision took their row off the list, the row after it. */
    advance(before: string[], was: string) {
      if (index() >= 0) return;
      const i = before.indexOf(was);
      const next = [...before.slice(i + 1), ...before.slice(0, i).reverse()].find((k) => keys().includes(k));
      if (next !== undefined) setKey(next);
    },
  };
}

const GONE = "That row is gone: it was decided or answered somewhere else. Press j or k to pick another.";

/** Fewer rows than this and the panels say nothing. */
const LEAST_PANEL = 8;

type View = "board" | "inbox" | "gates" | "client";
/** What the person has taken on so far for one approval, each typed on its own. */
interface Taken {
  /** Lines whose address they said belongs there. */
  address?: readonly string[];
  keys: string[];
  gives: ReturnType<ApprovalStep["gives"]>;
}
type Mode = { kind: "normal" } | { /** An address gw doesn't save on its own judgment: one yes keeps it. */ kind: "address"; ref: string; yes: () => void; no: () => void } | { kind: "answer"; ref: string; qid: string; /** The question as it read when the box opened. */ print: string } | { kind: "reject"; ref: string; gate: "A" | "B"; /** The questions as they read when the box opened (questionsPrint). */ print: string | null; /** Where a replan goes. */ to?: string; /** What was typed for earlier questions, when its answers were left to write again. */ first?: string; /** What the box showed they ask now. */ shown?: readonly Question[] } | { kind: "approve"; ref: string; gate: "A" | "B"; /** The gate block, and its details once they are asked for. */ summary: GateLine[]; details: GateLine[]; more: boolean; /** What it is about, for the row beside the prompt. */ block: GateBlock; hash: string; /** As on a rejection: typing reject here sends the words back. */ print: string | null; /** The review this step is about, kept as shown once approve is typed at its end. */ review: OpenedReview; /** The consents on the list this step showed: typing approve gives exactly these. */ consents: Consents; /** What was typed after "approve", kept until the person chooses what to do with it. */ held?: HeldWords; taken?: Taken } | { /** One thing the approval needs them to take on, asked after "approve" was typed on the review `of` holds. */ kind: "step"; ref: string; of: Extract<Mode, { kind: "approve" }>; stands: boolean; steps: ApprovalStep[] } | { kind: "idea"; client: string } | { /** An idea that names other clients: which one it is for. */ kind: "whose"; client: string; idea: string; others: NamedClient[] };

/**
 * The board. With `client` it is that client's board (`gw board --client <id>`, the first tab of a Herdr
 * `gw:<client>` workspace): only its plays and questions, opening on the client panel. `links` makes play refs
 * OSC 8 links (`gw://play/<ref>`, Ctrl-click focuses the play's Herdr tab); off under NO_COLOR.
 */
export function App(props: { factory: Factory; actions: BoardActions; refreshMs?: number; carryOnAgainMs?: number; client?: string; links?: boolean }) {
  const f = props.factory;
  const links = props.links ?? !process.env.NO_COLOR;
  const [model, setModel] = createSignal<BoardModel>(loadBoard(f, Date.now(), props.client));
  const [tick, setTick] = createSignal(0);
  const [view, setView] = createSignal<View>(props.client ? "client" : "board");
  const [tab, setTab] = createSignal<DetailTab>("Now");
  const [mode, setMode] = createSignal<Mode>({ kind: "normal" });
  const [draft, setDraft] = createSignal("");
  const [flash, setFlash] = createSignal("");
  /** What a person must read in full (a refusal and its command, which answers changed): it stays until the next key. */
  const [notice, setNotice] = createSignal("");
  /** The notice that says to read to the end first: gone with the first key that reads on. */
  let refusal = "";
  /** The first row on screen of what approving does, and whether its last row has been on screen: approve isn't taken before that. */
  const [top, setTop] = createSignal(0);
  const [readAll, setReadAll] = createSignal(false);
  const dims = useTerminalDimensions();
  const renderer = useRenderer();
  /** How the document tabs draw markdown: accents and weights only, so any terminal theme stays readable. */
  const mdStyle = SyntaxStyle.fromStyles(
    {
      default: { fg: C.fg },
      "markup.heading": { fg: C.accent, bold: true },
      "markup.heading.1": { fg: C.accent, bold: true },
      "markup.heading.2": { fg: C.accent, bold: true },
      "markup.heading.3": { fg: C.fg, bold: true },
      "markup.strong": { bold: true },
      "markup.italic": { italic: true },
      "markup.raw": { fg: C.accent },
      "markup.raw.block": { fg: C.accent },
      "markup.link": { fg: C.accent, underline: true },
      "markup.link.label": { fg: C.accent, underline: true },
      "markup.link.url": { fg: C.dim },
      "markup.list": { fg: C.accent },
      "markup.quote": { fg: C.dim, italic: true },
      conceal: { fg: C.dim },
    },
    renderer.nativeScene,
  );
  onCleanup(() => mdStyle.destroy());
  /**
   * The list panel: the plays (a ref line and a stage line each) take about two fifths; the inbox's questions take
   * the whole width on a narrow screen and over half on a wide one, since they are what you are reading there.
   */
  const leftWidth = () => {
    const w = dims().width;
    if (view() === "inbox") return w < 120 ? w : Math.floor(w * 0.55);
    return Math.max(34, Math.min(56, Math.floor(w * 0.42)));
  };
  const showDetail = () => leftWidth() < dims().width;
  /** The detail panel's inner width: two border columns and the scroll bar's. */
  const detailWidth = () => Math.max(20, dims().width - leftWidth() - 3);
  /** The detail tabs that fit the panel, around the active one. */
  const tabsShown = () => tabWindow(DETAIL_TABS, tab(), dims().width - leftWidth() - 2);

  /** When the board last started each play state again by itself: a start that came to nothing is tried again after a while. */
  const carriedOn = new Map<string, number>();
  /**
   * Plays that go on without being told to: a wait that is over, a login that works again, a run whose process died
   * (wait-out.ts). None of them moves a file, so this looks every second. It draws nothing: the play's own change does.
   */
  const carryOn = () => {
    for (const { ref, play } of model().rows) {
      if (play.status !== "running" && !play.wait) continue;
      const key = `${ref} ${play.updatedAt}`;
      if (Date.now() - (carriedOn.get(key) ?? 0) < (props.carryOnAgainMs ?? 60_000)) continue;
      let goes = false;
      try {
        goes = goesOnByItself(f, play);
      } catch {
        // A file went bad just now: the next look finds the play damaged and says so.
      }
      if (!goes) continue;
      carriedOn.set(key, Date.now());
      try {
        props.actions.kick(play, true);
      } catch (e) {
        say(`✗ ${(e as Error).message}`);
      }
    }
  };
  const refresh = () => {
    setModel((was) => keepModel(was, loadBoard(f, Date.now(), props.client)));
    setTick((n) => n + 1);
    startCursors();
  };
  /** Looks at the files' times every second, and reads and draws only when one moved. */
  const inPanel = () => (view() === "client" ? null : shown());
  // A run whose process died moves no file, nor does a play nobody starts, and every view says so.
  const runs = () => rows().map((r) => (r.play.status === "running" ? runAsRead(f, r.play, { ps: false }).state : unrun(f, r.play))).join();
  // All of a damaged play too, so that it comes back once its file reads again.
  const seeAll = (see: See) => {
    seeBoard(see, f, props.client, inPanel());
    for (const d of model().damaged) seePlay(see, f, d);
  };
  const changes = new Changes(seeAll, () => `${runs()} ${inPanel() ? shownRef() : ""} ${model().damaged.map((d) => d.ref).join()}`);
  const look = () => {
    carryOn();
    if (changes.due()) refresh();
  };
  const timer = setInterval(look, props.refreshMs ?? 1000);
  onCleanup(() => clearInterval(timer));

  const rows = () => model().rows;
  const inbox = createMemo((was: InboxItem[] | undefined) => {
    tick();
    try {
      return keepItems(was, inboxItems(f, props.client));
    } catch {
      return was ?? []; // a file went bad just now: the next look finds the play damaged. A throw here would freeze the panel.
    }
  });
  const stopped = createMemo((was: ReturnType<typeof readStopped> | undefined) => (tick(), keepItems(was, readStopped(f, rows()))));
  const gates = () => rows().filter((r) => r.play.status === "gate");
  const questionKey = (x: { ref: string; question: { id: string } }) => `${x.ref} ${x.question.id}`;
  const plays = createCursor(() => (view() === "gates" ? gates() : rows()).map((r) => r.ref));
  const questions = createCursor(() => inbox().map(questionKey));
  /** Put a cursor that was never placed on its first row: the play that matters now (ORCHID-303), the first question. */
  function startCursors() {
    if (plays.key() === null && rows().length) plays.pick(view() === "gates" ? 0 : initialSelection(rows()));
    if (questions.key() === null && inbox().length) questions.pick(0);
  }
  startCursors();
  const current = () => rows().find((r) => r.ref === plays.key());
  /** The play the detail panel shows: the selected question's in the inbox, else the selected play. */
  const shown = () => {
    if (view() === "inbox") return inbox()[questions.index()]?.play ?? null;
    const r = view() === "gates" ? gates()[plays.index()] : current();
    return r?.play ?? null;
  };
  /** The damaged play the cursor is on, or was before the play left the list. */
  const damagedHere = () => {
    const ref = view() === "inbox" ? questions.key()?.split(" ")[0] : plays.key();
    return model().damaged.find((d) => d.ref === ref) ?? (rows().length ? undefined : model().damaged[0]);
  };
  /** Why a key has no row to act on, or "". */
  const gone = (left: number) => (damagedHere() ? `✗ ${damagedHere()!.ref} is damaged. next: gw doctor` : left ? GONE : "");
  /** The review the Now tab holds. */
  let nowReview: OpenedReview | null = null;
  const shownLines = (): DetailLine[] => {
    nowReview = null;
    if (view() === "client" && props.client) return clientLines(f, props.client);
    const play = shown();
    const damage = play ? undefined : damagedHere();
    if (damage) return [{ text: `${damage.ref} can't be read: ${damage.problem}`, tone: "bad" }, { text: "next: gw doctor", tone: "id" }];
    return play ? detailLines(f, play, tab(), detailWidth(), { besideInbox: view() === "inbox", running: runningRefs(rows()), opened: (r) => (nowReview = r) }) : [{ text: !rows().length ? "No plays yet. Press n to drop in a raw idea." : (view() === "inbox" ? inbox() : view() === "gates" ? gates() : rows()).length ? GONE : "Nothing here needs you.", tone: "dim" as const }];
  };
  const detail = createMemo((): DetailLine[] => {
    tick();
    try {
      return inOnePass(f, shownLines);
    } catch (e) {
      // A file went bad under the board: say which, and keep the rest of the board up.
      return [{ text: `Can't be read: ${(e as Error).message.split("\n")[0]}`, tone: "bad" }, { text: "next: gw doctor", tone: "id" }];
    }
  });
  const detailKept = createMemo((was: DetailLine[] | undefined) => keepItems(was, detail()));
  /** Where the Now panel's next command starts, and what stands after it; the end when there is none. */
  const nextAt = () => {
    const at = tab() === "Now" || view() === "client" ? detail().map((l) => l.text.startsWith("next: ")).lastIndexOf(true) : -1;
    return at < 0 ? detail().length : detail()[at - 1]?.text.startsWith("Press ") ? at - 1 : at;
  };
  const detailLine = (line: DetailLine) => (line.md !== undefined ? <markdown content={line.md} syntaxStyle={mdStyle} conceal tableOptions={{ borderStyle: "rounded", widthMode: "full", wrapMode: "word", columnFitter: "balanced" }} /> : <Line line={line} wrap={view() === "client" || tab() !== "Log"} />);
  /** Keep the selection in view as j/k move it. */
  let playList: ScrollBoxRenderable | undefined;
  let questionList: ScrollBoxRenderable | undefined;
  createEffect(() => playList?.scrollChildIntoView(`play-${plays.index()}`, { align: "nearest" }));
  createEffect(() => questionList?.scrollChildIntoView(`question-${questions.index()}`, { align: "nearest" }));

  const say = (msg: string) => {
    setFlash(msg);
    setTimeout(() => setFlash(""), 4000);
  };
  /** The version of the review `a` is opening, until its prompt has been checked. */
  let opening = "";
  /** `a`: read everything again, with the play's review in the panel. False, with the reason, when that can't be read. */
  const readAgain = (): boolean => {
    refresh();
    if (shown()?.status !== "gate") return true;
    if (view() === "client") setView("board");
    setTab("Review");
    const { version, problem } = reviewOnDisk(f, shown()!);
    opening = version;
    if (problem) setNotice(`Not opened. ${problem}`);
    return !problem;
  };
  // `opening` was taken before the prompt's summary and its hash, which binds the approval. Everything is drawn again
  // after them, and the files must still be that version: so all three are the same one, whenever a file is rewritten.
  createEffect(
    on(mode, (m) => {
      const was = opening;
      opening = "";
      if (m.kind !== "approve" || !was) return;
      refresh();
      const [client, id] = m.ref.split("/") as [string, string];
      const { version, problem } = reviewOnDisk(f, { client, id });
      if (m.hash && version === was) return;
      setMode({ kind: "normal" });
      setNotice(`Not opened. ${problem || `${m.ref} changed just now: press a again.`}`);
    }),
  );
  /** Asks once whether an address belongs in what they typed. `yes` goes on with it; without one, nothing is saved, and `no` puts what they typed back in its box. */
  const askAddress = (ref: string, e: AddressError, yes: (lines: readonly string[]) => void, no: () => void) => {
    setMode({ kind: "address", ref, yes: () => yes(e.lines), no: () => (no(), setNotice(`Nothing was saved. ${e.onList}`)) });
    setNotice(`${e.why} ${KEEP_ADDRESS.split(" [")[0]} Type yes to keep it as you typed it.`);
  };
  /** Run a person's decision. `ok` says what happened; the lines `fn` reports, and a refusal, stay on screen to be read. Returns whether it went through. */
  const act = (fn: (report: (line: string) => void) => void, ok: string): boolean => {
    const lines: string[] = [];
    let done = false;
    try {
      fn((line) => lines.push(line));
      forget();
      say(ok);
      setNotice(lines.join("\n"));
      done = true;
    } catch (e) {
      const message = (e as Error).message;
      say(`✗ ${message}`);
      setNotice(message);
    }
    refresh();
    return done;
  };

  /** Answer a question the person is looking at, unless someone else answered it since the list was read: never replace their answer. */
  const answer = (ref: string, qid: string, print: string, text: string | null, ok: string, address: readonly string[] = []) => {
    const [client, id] = ref.split("/") as [string, string];
    const before = inbox().map(questionKey);
    let recorded = false;
    let error: unknown;
    act((report) => {
      const now = loadQuestions(f, { client, id })?.questions.find((x) => x.id === qid);
      if (now && now.status !== "open") throw new Error(`${qid} was answered meanwhile (${now.answer ?? now.status}); left as it is.`);
      try {
        answerQuestion(f, { client, id }, qid, text, { expect: print, report, vouched: { address } });
      } catch (e) {
        throw (error = e);
      }
      recorded = true;
      props.actions.kick({ client, id });
    }, ok);
    if (recorded) questions.advance(before, `${ref} ${qid}`);
    if (error instanceof AddressError) askAddress(ref, error, (lines) => answer(ref, qid, print, text, ok, lines), () => (setMode({ kind: "answer", ref, qid, print }), setDraft(text ?? "")));
  };

  /**
   * What was typed for a rejection that was refused, by play and gate, with the questions it was typed for: the next `x`
   * there opens with it. `first` is what was typed before answers in it were left to write again.
   */
  const unsent = new Map<string, { words: string; print: string | null; first?: string }>();
  const reject = (ref: string, gate: "A" | "B", comment: string, print: string | null, to?: string, first?: string, address: readonly string[] = []) => {
    const [client, id] = ref.split("/") as [string, string];
    let error: unknown;
    const done = act((report) => {
      try {
        decideGate(f, { client, id }, { gate, decision: "rejected", comment, to, vouched: { address }, readFrom: { print }, report });
      } catch (e) {
        throw (error = e);
      }
      props.actions.kick({ client, id });
    }, `Rejected at Gate ${gate}`);
    if (done) return void unsent.delete(`${ref} ${gate}`);
    unsent.set(`${ref} ${gate}`, { words: comment, print, first });
    const kept = `Your words are kept: press x on ${ref} to change them and send them again.`;
    if (error instanceof AddressError) return askAddress(ref, error, (lines) => reject(ref, gate, comment, print, to, first, lines), () => (setMode({ kind: "reject", ref, gate, print, to, first }), setDraft(comment)));
    setNotice(`${notice()}\n${kept}`);
  };

  /** Keep words that aren't a yes on screen, with the choice. Words typed before them stay too, so none is dropped without a word. */
  const keepWords = (m: Extract<Mode, { kind: "approve" }>, e: WordsRefused, before = m.held) => {
    const held = holdWords(e, before);
    const { settled, means, replaced, canStand, open } = held;
    const words = held.waiting.join("; ");
    setMode({ ...m, held });
    setNotice([
      e.why,
      settled.length ? `Your rulings so far: "${settled.join("; ")}"` : "",
      means.length ? `That is: ${means.join("; ")}` : "",
      replaced.length ? `Replaced, and only on record: "${oneLine(replaced.join("; "))}"` : "",
      words && !e.why.includes(oneLine(words)) ? `Your words: "${oneLine(words)}"` : "",
      `${canStand && held.needed ? "Type as is to approve with exactly these words, or another answer to replace them; " : canStand ? "Type as is to approve what this gate shows, your words on record; approve to set them aside and approve; " : open.length ? `Type your ruling on ${open.join(", ")} (${open[0]}: …), or rest as recommended; ` : "Type "}reject to send it back${words || settled.length ? " with them" : ""}; cancel to leave it.`,
    ].filter(Boolean).join("\n"));
  };

  /** Ask one thing the approval needs, in plain words. Only its word, typed whole, or a reason gives it. */
  const askStep = (m: Extract<Mode, { kind: "step" }>, problem = "") => {
    // Another step, a reason shown back included, is read from its top.
    if (!problem) setStepAt(TOP);
    setMode(m);
    setNotice(problem);
  };
  /** Where in a step's text the person is, how many of its rows were drawn, from the top on, and whether the window cut the last page. */
  const TOP = { top: 0, drawn: 0, cut: false };
  const [stepAt, setStepAt] = createSignal(TOP);
  const stepText = createMemo((): string[] => {
    const m = mode();
    if (m.kind !== "step") return [];
    const step = m.steps[0]!;
    return [...stepLines(step), /nothing typed/.test(step.ask) ? `${step.ask}, and so does esc.` : `${step.ask}. Nothing typed, or esc, leaves the gate open.`].flatMap((l) => wrapReflow(l, dims().width, 2));
  });
  /** The rows a step's text may take: the rest is the board's header, its tabs, a sliver of the play, and the prompt. */
  const noticeRows = () => (notice() ? wrapReflow(notice(), dims().width).length : 0);
  const stepRoom = () => Math.max(3, dims().height - 10 - noticeRows());
  const stepPage = () => stepText().slice(stepAt().top, stepAt().top + stepRoom());
  const stepBelow = () => Math.max(0, stepText().length - stepAt().top - stepRoom());
  // Text wrapped to another width is another text: from its top again.
  createEffect(on(() => `${dims().width}x${dims().height}`, () => setStepAt(TOP), { defer: true }));
  // What the window has no room for is tried again once there may be room.
  createEffect(on(notice, () => setStepAt((s) => (s.cut ? { ...s, cut: false } : s)), { defer: true }));
  /** No room for the plays above a step's text, which they would show through. */
  const stepAlone = () => mode().kind === "step" && dims().height < stepRoom() + noticeRows() + 6;
  /** Its end has been on screen, after all before it: until then nothing typed is taken. */
  const stepRead = () => stepText().length > 0 && stepAt().drawn >= stepText().length;
  /** The step's rows were just drawn: they count as read when all of them are inside the window, and so do the ones before. */
  const stepDrawn = (box: BoxRenderable) => {
    const rows = box.getChildren() as TextRenderable[];
    const { top, drawn, cut } = stepAt();
    const page = stepPage();
    if (mode().kind !== "step" || rows.length !== page.length || rows.some((r, i) => r.plainText !== (page[i] || " "))) return;
    const whole = box.screenY >= 0 && rows.every((r, i) => r.screenY === box.screenY + i && r.height === 1 && r.screenY < dims().height - 1 && r.scrollWidth <= Math.min(r.width, dims().width));
    const to = whole && top <= drawn ? Math.max(drawn, top + page.length) : drawn;
    if (to !== drawn || cut === whole) queueMicrotask(() => setStepAt((s) => (s.top === top && s.drawn === drawn ? { top, drawn: to, cut: !whole } : s)));
  };
  /** Turn its pages. The next one comes only once this one was drawn: keys pressed ahead skip nothing. */
  const turnStep = (pages: number) => {
    if (pages > 0 && stepAt().drawn < stepAt().top + stepPage().length) return;
    setStepAt((s) => ({ ...s, top: Math.max(0, Math.min(s.top + pages * stepRoom(), Math.max(0, stepText().length - stepRoom()))) }));
  };

  /** Approve the review the confirm step opened on, as the popup does, with all the person typed for it. */
  const approve = (m: Extract<Mode, { kind: "approve" }>, stands: boolean) => {
    const [client, id] = m.ref.split("/") as [string, string];
    const { comment, asIs = [] } = approveWith(m.held, stands ? "as is" : "approve");
    const taken = m.taken ?? { keys: [], gives: {} };
    let error: unknown;
    act((report) => {
      try {
        decideGate(f, { client, id }, { ...m.consents, ...taken.gives, gate: m.gate, decision: "approved", comment, vouched: { address: taken.address }, asIs: asIs.length ? asIs : undefined, expectedArtifactHash: m.hash, report });
      } catch (e) {
        error = e;
        // The whole new list doesn't fit a notice: the confirm step shows it, from its start.
        throw e instanceof ListChanged ? new Error(`${e.why} ${/nothing was approved/i.test(e.why) ? "" : "Nothing was approved. "}Press a again to read what Gate ${m.gate} needs now.${comment ? ` Your words weren't saved: "${oneLine(comment)}"` : ""}`) : e;
      }
      props.actions.kick({ client, id });
    }, `Approved Gate ${m.gate} for ${m.ref}`);
    if (error instanceof StepNeeded && error.step) return askStep({ kind: "step", ref: m.ref, of: m, stands, steps: [error.step] });
    if (error instanceof AddressError) return askAddress(m.ref, error, (lines) => approve({ ...m, taken: { ...taken, address: [...(taken.address ?? []), ...lines] } }, stands), () => setMode(m));
    if (error instanceof WordsRefused) keepWords(m, error);
  };

  const submit = (value: string) => {
    const m = mode();
    const text = value.trim();
    hear(text);
    const readStep = m.kind === "step" && stepRead();
    setMode({ kind: "normal" });
    setDraft("");
    // An Enter with nothing typed answers nothing: it may be the one that sent the words.
    if (m.kind === "address" && !text) return void setMode(m);
    if (m.kind === "address") return /^y(?:es)?$/i.test(text) ? (setNotice(""), m.yes()) : m.no();
    if (m.kind === "answer") {
      answer(m.ref, m.qid, m.print, text ? text : null, text && !takesDefault(text) ? `Answered ${m.qid}` : `Accepted the default for ${m.qid}`);
    }
    if (m.kind === "approve") {
      const [client, id] = m.ref.split("/") as [string, string];
      const typed = text.toLowerCase();
      const { held } = m;
      if (["d", "details"].includes(typed)) {
        setMode({ ...m, more: !m.more });
        // Never past a part of the review nobody has read yet.
        return readAll() ? void setTop(m.more ? 0 : gateRows(m.summary, dims().width - 2).length) : undefined;
      }
      if (held && ["r", "reject"].includes(typed)) return held.said ? reject(m.ref, m.gate, held.said, m.print) : void setMode({ kind: "reject", ref: m.ref, gate: m.gate, print: m.print });
      if (held && ["c", "cancel"].includes(typed)) return say(`Nothing was decided: ${m.ref} stays at Gate ${m.gate}.`);
      // Words that rule on something without deciding it can't be set aside, here or in the popup. What is still open, the engine refuses.
      if (held && !held.open.length && (!held.canStand || held.needed) && typed === "approve") {
        setMode(m);
        return say(held.canStand ? "Not approved: approve alone doesn't answer that. Type as is to approve with exactly those words, another answer, or reject or cancel." : "Not approved: your words leave a decision open. Type your ruling, or reject or cancel.");
      }
      const stands = held?.canStand && (held.needed || held.aside.length > 0) && /^(approve )?as[ -]is$/.test(typed);
      if (!stands && typed !== "approve") {
        // With the words before it: "use the password:" and then the password alone.
        if (held && holdsSecret([held.said, text])) {
          setMode(m);
          return setNotice("That looks like it holds a password or key, so nothing was saved. Take it out and type the rest again.");
        }
        const words = approvalWords(f, loadPlay(f, { client, id }), m.gate, text, held, m.taken?.address);
        if (words && "address" in words) {
          const taken = m.taken ?? { keys: [], gives: {} };
          return askAddress(m.ref, words.address, (lines) => (setMode({ ...m, taken: { ...taken, address: [...(taken.address ?? []), ...lines] } }), submit(value)), () => (setMode(m), setDraft(value)));
        }
        // The confirm step stays open on the same review, with the words on screen: nothing is approved until the person chooses.
        if (words && "refused" in words) return keepWords(m, words.refused, words.before);
        setNotice(!words ? "" : "refusal" in words ? words.refusal : words.say);
        // Rulings typed in several goes add up. Words before them that aren't rulings stay on record as set aside.
        if (words && "comment" in words) return void setMode({ ...m, held: holdRulings(words, words.before) });
        if (held) setMode(m);
        return say(`Not approved: type the word approve to confirm Gate ${m.gate} for ${m.ref}.`);
      }
      if (!readAll()) {
        setMode(m);
        // The word that will count then: approve alone doesn't settle words that need as is. What they typed stays with it, and on screen.
        const kept = held ? oneLine([...held.settled, ...held.waiting].join("; ")) : "";
        return setNotice(refusal = fitsAlone() ? `Not approved yet: what approving does goes on below what you see. Press ↓ or PgDn to its end, then type ${stands ? "as is" : held?.open.length ? `your ruling on ${held.open.join(", ")}` : "approve"}.${kept ? ` Your words are kept: "${kept.length > 160 ? `${kept.slice(0, 160)}…` : kept}"` : ""}` : `Not approved: this terminal is too small to show what approving does. Make it larger, or read it with gw show ${m.ref}, which ends with the command that approves it.`);
      }
      m.review.printed();
      let steps: ApprovalStep[] = [];
      try {
        steps = approvalSteps(f, loadPlay(f, { client, id }), m.gate).filter((x) => !m.taken?.keys.includes(x.key));
      } catch (e) {
        say(`✗ ${(e as Error).message}`);
        return setNotice((e as Error).message);
      }
      return steps.length ? askStep({ kind: "step", ref: m.ref, of: m, stands: !!stands, steps }) : approve(m, !!stands);
    }
    if (m.kind === "step") {
      const step = m.steps[0]!;
      if (!readStep) {
        setMode(m);
        if (!text) return void turnStep(1);
        return setNotice(stepAt().cut ? "Not taken yet: this window is too small to show it. Make it larger." : stepBelow() ? "Not taken yet: there is more below. Press enter to read on, then type it." : "Not taken yet: you typed it before this was on screen. Read it, then type it again.");
      }
      const was = m.of.taken ?? { keys: [], gives: {} };
      if (!text) return setNotice(`Nothing was approved: ${m.ref} stays at Gate ${m.of.gate}.`);
      const took = takeStep(step, text);
      if ("problem" in took) return askStep(m, took.problem);
      // Their own words: shown back, and the next thing typed is the yes to them or nothing.
      if ("confirm" in took) return askStep({ ...m, steps: [took.confirm, ...m.steps.slice(1)] });
      const of = { ...m.of, taken: { keys: [...was.keys, step.key], gives: givenWith(was.gives, took.gives) } };
      return m.steps.length > 1 ? askStep({ kind: "step", ref: m.ref, of, stands: m.stands, steps: m.steps.slice(1) }) : approve(of, m.stands);
    }
    if (m.kind === "reject") {
      if (!text) return say("A rejection needs a comment telling the planner what to change.");
      if (m.shown) {
        const [client, id] = m.ref.split("/") as [string, string];
        markShown(f, { client, id }, m.shown);
      }
      reject(m.ref, m.gate, text, m.print, m.to, m.first);
    }
    const start = (client: string, idea: string, address: readonly string[] = []): unknown => {
      try {
        refuseIdeaAddresses(f, client, idea, { address });
      } catch (e) {
        if (e instanceof AddressError) return askAddress(client, e, (lines) => start(client, idea, [...address, ...lines]), () => (setMode({ kind: "idea", client }), setDraft(idea)));
        // Anything else that is wrong with it is said below, before anything is written.
      }
      return act(() => props.actions.kick(createPlay(f, client, idea)), `New play for ${client}`);
    };
    if (m.kind === "idea" && text) {
      const others = otherClientsNamed(f, m.client, text);
      // A secret is refused before anything of the idea is asked about.
      if (!others.length || findSecrets(text).length) return void start(m.client, text);
      setNotice(namesOthers(others));
      setMode({ kind: "whose", client: m.client, idea: text, others });
    }
    if (m.kind === "whose") {
      const client = pickedClient(text, m.client, m.others);
      if (client) return void start(client, m.idea);
      setNotice(`${namesOthers(m.others)} ${pickOne(m.client, m.others)}`);
      setMode(m);
    }
  };

  const typesHere = () => ["approve", "step", "address"].includes(mode().kind);
  /** What `r` says first of a play whose retry publishes although an earlier publish isn't settled, or "". */
  const beforeRetry = (row: BoardRow): string => {
    const first = publishFirst(f, row.play);
    return first ? `${row.ref} isn't retried yet. First: ${reasonFor(first.why)}. ${first.undecided ? "Press r again only after you denied it." : "Press r again once that is settled."}` : "";
  };
  /** The notice the terminal has got: one nobody could see yet was not read. Any key ends it. */
  let drawing = "";
  let drawn = "";
  useKeyboard((key) => {
    const read = drawn;
    drawn = "";
    if (mode().kind === "normal") setNotice("");
    // The approve confirm reads keys itself: an input element would also receive the "a" that opened it.
    if (typesHere()) {
      // The key that ends this prompt isn't one for the box that opens next: the words put back there would be sent again.
      if (["escape", "return", "enter"].includes(key.name)) key.preventDefault();
      if (key.name === "escape") {
        const was = mode();
        if (was.kind === "step") setNotice(`Nothing was approved: ${(mode() as Extract<Mode, { kind: "step" }>).ref} stays at its gate.`);
        setMode({ kind: "normal" });
        setDraft("");
        if (was.kind === "address") was.no();
      } else if (key.name === "return" || key.name === "enter") submit(draft());
      else if (mode().kind === "step" && ["pagedown", "down", "pageup", "up"].includes(key.name)) turnStep(key.name.endsWith("down") ? 1 : -1);
      else if (key.name === "down" || key.name === "up") scrollSummary(key.name === "down" ? 1 : -1);
      else if (key.name === "pagedown" || key.name === "pageup") scrollSummary((key.name === "pagedown" ? 1 : -1) * Math.max(1, rowsShown() - 1));
      else if (key.name === "backspace") setDraft((d) => d.slice(0, -1));
      else if (!key.ctrl && !key.meta && /^[^\p{Cc}]+$/u.test(key.sequence)) setDraft((d) => d + key.sequence);
      return;
    }
    if (mode().kind !== "normal") {
      if (key.name === "escape") {
        const was = mode();
        if (was.kind === "whose") setNotice("Nothing was started.");
        setMode({ kind: "normal" });
        setDraft("");
      }
      return;
    }
    const k = key.name;
    // The key that opens a prompt isn't part of what is typed in it: without this "n" starts the idea.
    const ask = (m: Mode) => {
      key.preventDefault();
      setMode(m);
    };
    if (k === "q" || (key.ctrl && k === "c")) return props.actions.quit();
    if (k === "1") return setView("board");
    if (k === "2") return setView("inbox");
    if (k === "3") return (setView("gates"), plays.pick(0));
    if (k === "4" && props.client) return setView("client");
    // On the client panel, enter opens the selected play's Now panel.
    if (view() === "client" && (k === "return" || k === "enter")) return (setView("board"), setTab("Now"));
    const cursor = view() === "inbox" ? questions : plays;
    if (k === "j" || k === "down") return cursor.move(1);
    if (k === "k" || k === "up") return cursor.move(-1);
    if (k === "l" || k === "right" || k === "tab") return setTab((t) => DETAIL_TABS[(DETAIL_TABS.indexOf(t) + 1) % DETAIL_TABS.length]!);
    if (k === "h" || k === "left") return setTab((t) => DETAIL_TABS[(DETAIL_TABS.indexOf(t) + DETAIL_TABS.length - 1) % DETAIL_TABS.length]!);
    if (k === "n") {
      const client = props.client ?? plays.key()?.split("/")[0] ?? listClients(f)[0];
      if (!client) return say("No clients yet: gw client add <id>");
      return ask({ kind: "idea", client });
    }
    if (view() === "inbox") {
      const acts = k === "return" || k === "enter" || k === "d";
      const item = inbox()[questions.index()];
      if (!item) return acts ? say(gone(inbox().length)) : undefined;
      if (k === "d") return answer(item.ref, item.question.id, questionPrint(item.question), null, `Accepted the default for ${item.question.id}`);
      if (acts) {
        markShown(f, item.play, [item.question]);
        return ask({ kind: "answer", ref: item.ref, qid: item.question.id, print: questionPrint(item.question) });
      }
      return;
    }
    // What a person is about to approve is read now, not when a file was last seen to move.
    if (k === "a" && !readAgain()) return;
    const row = view() === "gates" ? gates()[plays.index()] : current();
    if (!row) return ["a", "x", "r"].includes(k) ? say(gone((view() === "gates" ? gates() : rows()).length)) : undefined;
    const gate = gateOf(row.play);
    const replan = (k === "a" || k === "x") && gate && row.play.status === "gate" ? gateReplan(f, row.play) : null;
    // Said before the prompt opens: typing approve would only be refused.
    if (replan && (k === "a" || !replanByReject(row.play, replan))) return setNotice(replanLines(row.play, replan, "Press x").join("\n"));
    if (k === "a" && gate && row.play.status === "gate") {
      // One key never approves: show what the approval commits to and ask for the word.
      setTab("Review");
      // At Gate B this reads the steps from Clay and keeps the list the hash covers, which the Review tab then shows.
      let now: OpenedReview;
      try {
        now = openReview(f, row.play, gate);
      } catch (e) {
        return say(`Gate ${gate} can't be approved here: ${(e as Error).message}`);
      }
      const block = gateBlock(f, row.play, gate, now);
      const summary: GateLine[] = [...gateLines(block), { text: "For every check, setting and id: type d and press Enter", tone: "dim" }];
      setTop(0);
      setReadAll(false);
      return setMode({ kind: "approve", ref: row.ref, gate, summary, details: gateLines(block, "details"), more: false, block, hash: now.hash, review: now, print: questionsPrint(loadQuestions(f, row.play)), consents: now.list ? withConsents(now.list.asks) : {} });
    }
    if (k === "x" && gate && row.play.status === "gate") {
      const print = questionsPrint(loadQuestions(f, row.play));
      const kept = unsent.get(`${row.ref} ${gate}`);
      // This box sends the questions as they are now, so an answer typed for other ones can't go with them.
      const again = kept && keptWords(f, row.play, kept.words, kept.print);
      const first = kept?.first ?? (again ? kept!.words : undefined);
      setDraft((again ?? kept)?.words ?? "");
      const now = first && keptWords(f, row.play, first, null);
      if (now) setNotice(`You typed this for the questions as they were: ${oneLine(first)}\n${now.asks}`);
      return ask({ kind: "reject", ref: row.ref, gate, print, first, shown: now ? now.asked : undefined, to: replan ? replanTo(row.play, replan) : undefined });
    }
    const first = k === "r" ? beforeRetry(row) : "";
    if (k === "r" && (first || row.dead || row.play.status === "blocked" || row.play.status === "manual")) {
      const fits = height(first) + LEAST_PANEL <= dims().height - 3 - height(damagedLine());
      // Only a second press, with all of it still on screen, retries.
      if (first && (read !== first || !fits)) {
        if (view() === "client") setView("board");
        setTab("Now");
        return setNotice(fits ? first : "Not retried: this window is too small to show what comes first. Make it larger, then press r.");
      }
      return act(() => props.actions.retry(row.play), `Retrying ${row.ref}`);
    }
  });

  const header = () => {
    const m = model();
    const wait = m.oldestWaitMin !== null ? ` (oldest ${ago(m.oldestWaitMin)})` : "";
    const name = props.client ? ` greenware · ${props.client} · gw ${VERSION} · ${f.config.clay} ` : ` greenware · gw ${VERSION} · ${f.config.clay} `;
    const parts: Array<[number, string]> = [
      [m.counts.running, `◐ ${m.counts.running} running`],
      [m.counts.questions, `? ${m.counts.questions} question${m.counts.questions === 1 ? "" : "s"}${m.counts.questions ? wait : ""}`],
      [m.counts.gates, `⛨ ${m.counts.gates} at a gate`],
      [m.counts.stopped, `✗ ${m.counts.stopped} stopped`],
      [m.counts.done, `✓ ${m.counts.done} done`],
    ];
    const all = parts.map((p) => p[1]).join("  ");
    // A narrow pane drops the zero counts: what is there is what you read.
    const stats = name.length + 1 + all.length <= dims().width ? all : parts.filter((p) => p[0]).map((p) => p[1]).join("  ") || "nothing running";
    const credits = `${m.damaged.length ? "without the damaged plays: " : ""}${m.creditsPerRun ? `${m.creditsPerRun} · ` : ""}${m.creditsSpent} cr spent in tests `;
    // A narrow pane keeps the counts and drops the credits (the Cost tab has them).
    return { text: name, stats, credits: name.length + stats.length + credits.length + 2 <= dims().width ? credits : "" };
  };

  /** The first of the footers (longest first) that fits the screen; the shortest one otherwise. */
  const fitting = (options: string[]) => options.find((o) => o.length <= dims().width) ?? options.at(-1)!;
  const footer = () => {
    const m = mode();
    if (m.kind !== "normal") return "";
    const four = props.client ? " · 4 client" : "";
    if (view() === "inbox") {
      const full = ` ⏎ answer · d accept default · j/k move · 1 board · 3 gates${four} · n new idea · q quit`;
      return fitting([full, ` ⏎ answer · d default · j/k · 1 2 3${props.client ? " 4" : ""} views · n idea · q quit`, ` ⏎ answer · d default · j/k · q quit`]);
    }
    if (view() === "client") return " j/k plays · ⏎ open the play · 1 board · 2 inbox · 3 gates · n new idea · q quit";
    const full = ` j/k plays · h/l tabs · a approve gate (asks to confirm) · x reject · r retry · n new idea · 1 board · 2 inbox · 3 gates${four} · q quit`;
    return fitting([full, ` j/k · h/l tabs · a approve · x reject · r retry · n idea · 1 2 3${props.client ? " 4" : ""} views · q quit`, ` j/k h/l · a/x gate · r retry · n idea · 1-${props.client ? 4 : 3} · q quit`]);
  };

  const prompt = () => {
    const m = mode();
    if (m.kind === "answer") {
      const q = inbox().find((i) => i.ref === m.ref && i.question.id === m.qid)?.question;
      return `${m.ref} ${m.qid} · enter = default (${(q?.default ?? "").slice(0, 60)}) ›`;
    }
    if (m.kind === "reject") return `Reject Gate ${m.gate} for ${m.ref}: what should change? ›`;
    if (m.kind === "approve") return m.held && (m.held.needed || m.held.aside.length || m.held.open.length) ? `${m.held.canStand ? `${m.held.needed || m.held.aside.length ? "as is · " : ""}${m.held.needed ? "" : "approve · "}` : m.held.open.length ? `your ruling on ${m.held.open.join(", ")} · ` : ""}reject · cancel ›` : `Approve Gate ${m.gate} for ${m.ref}? Type approve to confirm ›`;
    if (m.kind === "step" && stepAt().cut && !stepRead()) return "This window is too small to show it: make it larger ›";
    if (m.kind === "step" && !stepRead() && stepBelow()) return `enter for the rest (${stepBelow()} more line${stepBelow() === 1 ? "" : "s"}) ›`;
    if (m.kind === "step") return m.steps[0]!.word ? `Type ${m.steps[0]!.word} ›` : "Your reason ›";
    if (m.kind === "address") return "Keep the address? yes · esc ›";
    if (m.kind === "idea") return `New raw idea for ${m.client} ›`;
    if (m.kind === "whose") return `${askWhich(m.client, m.others)} enter = ${m.client} ›`;
    return "";
  };

  // The confirm step draws what approving does row by row, so it always knows which rows are on screen.
  const summaryRows = createMemo(() => {
    const m = mode();
    return m.kind === "approve" ? gateRows([...m.summary, ...(m.more ? m.details : [])], dims().width - 2).map((x) => ({ ...x, text: ` ${x.text}` })) : [];
  });
  const damagedLine = () => (model().damaged.length ? ` ✗ ${model().damaged.length === 1 ? "1 damaged play" : `${model().damaged.length} damaged plays`}, not listed: ${model().damaged.slice(0, 3).map((d) => d.ref).join(", ")}${model().damaged.length > 3 ? ", …" : ""}. next: gw doctor` : "");
  const height = (text: string) => (text ? text.split("\n").reduce((n, line) => n + wrapColumns(line, dims().width).length, 0) : 0);
  /** What is wrong, beside the prompt: by the end of the review it is off the screen. */
  const problems = () => { const m = mode(); return m.kind === "approve" ? problemRows(m.block, dims().width - 2) : []; };
  /** Rows left for it beside the header, the tabs, a notice, the line that says where you are in it, and the prompt. The panels above it give way first. */
  const room = () => dims().height - 3 - height(damagedLine()) - height(notice()) - problems().length - height(`${prompt()} ${draft()}▏`);
  /** How many of its rows are on screen: none when so few fit that nobody could read it. */
  const page = () => pageOf(summaryRows(), summaryRows().length <= room() ? room() : room() - 1, top());
  const rowsShown = () => page().rows.length;
  /** Whether it can be read once the notice above it is gone: long words take that place, and only until the next key that scrolls. */
  const fitsAlone = () => rowsShown() > 0 || pageOf(summaryRows(), room() + height(notice()) - 1, top()).rows.length > 0;
  const scrollSummary = (by: number) => {
    if (!rowsShown() && fitsAlone()) return void setNotice("");
    // It says to read on, and that is what this key does: its rows are the review's again.
    if (notice() && notice() === refusal) setNotice("");
    setTop((at) => Math.max(0, Math.min(summaryRows().length - rowsShown(), at + by)));
  };
  /** The panels stay only where all of it fits under them. */
  const panels = () => mode().kind !== "approve" || room() - summaryRows().length >= LEAST_PANEL;
  // A new width wraps it anew, so a place in it means nothing any more: what isn't read to its end starts over.
  createEffect(on(() => [dims().width, dims().height], () => setTop((at) => (readAll() ? Math.max(0, Math.min(summaryRows().length - rowsShown(), at)) : 0)), { defer: true }));
  createEffect(() => {
    if (mode().kind === "approve" && page().end) setReadAll(true);
  });
  // The Now tab prints Gate A's approval. Its review is kept as shown once its last row was in a frame the terminal got,
  // and its first row before that, never when it is read: a board killed before then has shown nobody anything.
  let detailBox: ScrollBoxRenderable | undefined;
  let begun = "";
  let painted: OpenedReview | null = null;
  const onPaint = () => {
    painted = null;
    drawing = notice();
    if (!nowReview || !detailBox || !showDetail() || !panels()) return;
    const { scrollTop, scrollHeight, viewport } = detailBox;
    if (viewport.height < 1) return;
    if (scrollTop <= 0) begun = nowReview.hash;
    if (begun === nowReview.hash && scrollTop + viewport.height >= scrollHeight) painted = nowReview;
  };
  const onFrame = () => {
    painted?.printed();
    drawn = drawing;
    painted = null;
  };
  renderer.addPostProcessFn(onPaint);
  renderer.on("frame", onFrame);
  onCleanup(() => {
    renderer.removePostProcessFn(onPaint);
    renderer.off("frame", onFrame);
  });

  const tabBar = (active: View) =>
    (props.client ? (["board", "inbox", "gates", "client"] as const) : (["board", "inbox", "gates"] as const)).map((v, i) => ({
      label: ` ${i + 1} ${v === "board" ? "Board" : v === "inbox" ? `Inbox (${inbox().length + stopped().length})` : v === "gates" ? `Gates (${gates().length})` : "Client"} `,
      on: v === active,
    }));

  /** A plain detail line, its inline `**bold**` and `code` drawn without their markers. */
  const Line = (lp: { line: DetailLine; wrap: boolean }) => (
    <box paddingLeft={lp.line.indent ?? 0} flexDirection="row">
      <Show when={lp.line.bullet}>
        <text fg={lp.line.tone === "dim" ? C.dim : C.accent} wrapMode="none">{`${lp.line.bullet} `}</text>
      </Show>
      <text fg={toneColor(lp.line.tone)} attributes={lp.line.tone === "heading" ? BOLD : 0} wrapMode={lp.wrap && !lp.line.nowrap ? "word" : "none"}>
        <For each={inlineSpans(lp.line.text || " ")}>
          {(sp) => (sp.bold ? <b>{sp.text}</b> : sp.code ? <span style={tint(C.accent)}>{sp.text}</span> : sp.text)}
        </For>
      </text>
    </box>
  );

  const shownRef = () => {
    const p = shown();
    return p ? `${p.client}/${p.id}` : "";
  };

  return (
    <box flexDirection="column" width={dims().width} height={dims().height}>
      <box flexDirection="row" height={1}>
        <text fg={C.fg} attributes={BADGE}>
          {header().text}
        </text>
        <text fg={C.fg} wrapMode="none"> {header().stats}</text>
        <box flexGrow={1} />
        <text fg={C.dim} wrapMode="none">{header().credits}</text>
      </box>
      <Show when={damagedLine()}>
        <text fg={C.bad} wrapMode="word" flexShrink={0}>{damagedLine()}</text>
      </Show>
      <box flexDirection="row" height={1}>
        <For each={tabBar(view())}>{(t) => <text fg={t.on ? C.fg : C.dim} attributes={t.on ? BADGE : 0}>{t.label}</text>}</For>
        <box flexGrow={1} />
        <Show when={flash()}>
          <text fg={flash().startsWith("✗") ? C.bad : C.good}>{flash()} </text>
        </Show>
      </box>

      <box flexDirection="row" flexGrow={1} visible={panels() && !stepAlone()}>
        <box flexDirection="column" width={leftWidth()} border borderStyle="rounded" borderColor={C.dim} title={view() === "inbox" ? " Questions " : view() === "gates" ? " Waiting at a gate " : props.client ? ` ${props.client}'s plays ` : " Plays "}>
          <Show when={view() === "inbox"}>
            <Show when={inbox().length + stopped().length} fallback={<text fg={C.dim}> Inbox zero. Nothing is waiting on you.</text>}>
              <scrollbox flexGrow={1} ref={(r: ScrollBoxRenderable) => (questionList = r)}>
                <For each={stopped()}>
                  {(item) => (
                    <box flexDirection="column" paddingBottom={1}>
                      <text fg={C.accent} attributes={BOLD} wrapMode="word">{` ${item.play ?? item.client}`}</text>
                      <box paddingLeft={3} flexDirection="column">
                        <text fg={C.bad} wrapMode="word">{`✗ ${item.title}`}</text>
                        <Show when={item.next}>
                          <text fg={C.dim} wrapMode="word">{`next: ${item.next}`}</text>
                        </Show>
                      </box>
                    </box>
                  )}
                </For>
                <For each={inbox()}>
                  {(item, i) => {
                    const on = () => i() === questions.index();
                    const first = () => i() === 0 || inbox()[i() - 1]!.ref !== item.ref;
                    const count = () => inbox().filter((x) => x.ref === item.ref).length;
                    return (
                      <box id={`question-${i()}`} flexDirection="column">
                        <Show when={first()}>
                          <Show when={i() > 0}>
                            <text fg={C.fg}> </text>
                          </Show>
                          <text fg={C.accent} attributes={BOLD} wrapMode="word">
                            {` ${item.ref}`}
                            <span style={tint(C.dim)}>{` · ${count()} question${count() === 1 ? "" : "s"}`}</span>
                          </text>
                        </Show>
                        <text fg={C.fg}> </text>
                        <text fg={on() ? C.accent : C.warn} attributes={on() ? BOLD : 0} wrapMode="none">
                          {on() ? " ▸ " : "   "}
                          {item.question.id}
                          <span style={tint(C.dim)}>{` · ${PRIORITY_WORDS[item.question.priority]}`}</span>
                        </text>
                        <box paddingLeft={3}>
                          <text fg={C.fg} attributes={on() ? BOLD : 0} wrapMode="word">
                            {item.question.question}
                          </text>
                        </box>
                        <box paddingLeft={3}>
                          <text fg={C.dim} wrapMode="word">
                            {"if you skip: "}
                            <span style={tint(C.fg)}>{item.question.default}</span>
                          </text>
                        </box>
                      </box>
                    );
                  }}
                </For>
              </scrollbox>
            </Show>
          </Show>
          <Show when={view() !== "inbox"}>
            <box paddingLeft={1} flexDirection="row" flexWrap="wrap" flexShrink={0}>
              <For each={STRIP_LEGEND}>
                {(item) => (
                  <text fg={C.dim} wrapMode="none" marginRight={1}>
                    {item}
                  </text>
                )}
              </For>
            </box>
            <scrollbox flexGrow={1} ref={(r: ScrollBoxRenderable) => (playList = r)}>
              <For each={view() === "gates" ? gates() : rows()}>
                {(r, i) => {
                  const on = () => i() === plays.index();
                  const ref = () => fit(r.ref, leftWidth() - 5);
                  return (
                    <box id={`play-${i()}`} flexDirection="column" paddingTop={1}>
                      <text fg={on() ? C.accent : C.fg} attributes={on() ? BOLD : 0} wrapMode="none">
                        {on() ? "▸ " : "  "}
                        <Show when={links} fallback={ref()}>
                          <a href={playUrl(r.ref)}>{ref()}</a>
                        </Show>
                      </text>
                      <text fg={C.fg} wrapMode="none">
                        {"  "}
                        <For each={r.cells}>{(cell) => <span style={tint(cellColor(cell))}>{cell === " " ? "·" : cell}</span>}</For>
                        <span style={tint(C.fg)}>{` ${stageWords(r.play, r.cells, leftWidth() - 5 - r.cells.length)}`}</span>
                      </text>
                      <text fg={r.dead ? C.bad : (STATUS_COLOR[r.play.status] ?? C.dim)} wrapMode="none">
                        {fit(`  ${r.waitingMin !== null ? `${ago(r.waitingMin)} · ` : ""}${r.dead ? statusCell(r.play, null, { state: "stale" }) : (r.play.attention ?? statusCell(r.play, r.replan))}`, leftWidth() - 2)}
                      </text>
                    </box>
                  );
                }}
              </For>
              <Show when={!rows().length}>
                <text fg={C.dim}>{model().damaged.length ? "" : " No plays yet. Press n and type a raw idea."}</text>
              </Show>
            </scrollbox>
          </Show>
        </box>

        <Show when={showDetail()}>
          <box flexDirection="column" flexGrow={1} border borderStyle="rounded" borderColor={C.dim} title={` ${fit(view() === "client" && props.client ? props.client : shownRef() || "Detail", dims().width - leftWidth() - 6).trimEnd()} `}>
            <box flexDirection="row" height={1} visible={view() !== "client"}>
              <For each={tabsShown()}>{(t) => <text fg={t === tab() ? C.fg : C.dim} attributes={t === tab() ? BADGE : 0} wrapMode="none">{t === "…" ? "…" : ` ${t} `}</text>}</For>
            </box>
            <scrollbox flexGrow={nextAt() < detail().length ? 0 : 1} ref={(r: ScrollBoxRenderable) => (detailBox = r)} stickyScroll={tab() === "Log" && view() !== "client"} stickyStart="bottom">
              <For each={detailKept().slice(0, nextAt())}>{detailLine}</For>
            </scrollbox>
            {/* Below the lines that scroll, so however long they are, what to do next stays in view. */}
            <box flexDirection="column" flexShrink={0}>
              <For each={detailKept().slice(nextAt())}>{detailLine}</For>
            </box>
          </box>
        </Show>
      </box>

      <Show when={notice()}>
        <text fg={C.warn} wrapMode="word" flexShrink={0}>{notice()}</text>
      </Show>
      <Show when={mode().kind === "step"}>
        <box
          flexDirection="column"
          flexShrink={0}
          renderAfter={function (this: BoxRenderable) {
            stepDrawn(this);
          }}
        >
          <For each={stepAt().cut ? [] : stepPage()}>{(l) => <text fg={C.warn} wrapMode="none" flexShrink={0}>{l || " "}</text>}</For>
        </box>
      </Show>
      <Show when={mode().kind === "approve"}>
        <box flexDirection="column" flexShrink={0}>
          <For each={page().rows}>{(row) => <text fg={toneColor(row.tone)} attributes={row.tone === "heading" ? BOLD : 0} wrapMode="none" height={1}>{row.text || " "}</text>}</For>
          <Show when={rowsShown() < summaryRows().length}>
            <text fg={C.dim} wrapMode="none" height={1}>{fit(rowsShown() ? ` ${page().from + 1}-${page().from + rowsShown()} of ${summaryRows().length} · ${readAll() ? "↓ ↑ PgDn PgUp" : "PgDn · read to the end to approve"}` : fitsAlone() ? " press ↓ to read what approving does" : ` too small to show it: gw show ${(mode() as Extract<Mode, { kind: "approve" }>).ref}`, dims().width)}</text>
          </Show>
        </box>
        <Show when={!panels()}>
          <box flexGrow={1} />
        </Show>
        <For each={problems()}>{(p) => <text fg={C.warn} wrapMode="none" height={1}>{` ${p}`}</text>}</For>
      </Show>
      <Show when={mode().kind !== "normal"} fallback={<text fg={C.dim} wrapMode="none" truncate flexShrink={0 /* a long inbox must not squeeze the footer off the screen */}>{footer()}</text>}>
        <box flexDirection="row" height={1}>
          <text fg={C.warn}>{prompt()} </text>
          <Show when={typesHere()} fallback={<input flexGrow={1} focused value={draft()} onInput={setDraft} onSubmit={submit} placeholder="type and press enter · esc cancels" />}>
            <text fg={C.fg}>{draft()}▏</text>
          </Show>
        </box>
      </Show>
    </box>
  );
}
