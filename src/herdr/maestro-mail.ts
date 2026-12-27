import type { Factory } from "../core/factory.ts";
import { appendEvent, loadPlay, type PlayRef, refString } from "../core/play.ts";
import { loadQuestions, openQuestions } from "../core/questions.ts";
import { type ClaudeScreen, claudeScreen } from "./claude-ready.ts";
import { type Herdr, HerdrError } from "./cli.ts";
import { type MaestroHandle, type MaestroMessage, maestroIntro, maestroMessage } from "./maestro.ts";
import { type MaestroRecord, readMaestroRecord, writeMaestroRecord } from "./maestro-settings.ts";

/** While news waits, the maestro's screen is asked for this often (in viewer ticks, about a second each). */
const ASK_EVERY = 3;
/** Looks at a screen gw doesn't know before it says so: Claude Code takes a moment to draw. */
const UNKNOWN_AFTER = 4;
/** Looks at which Herdr knows no such maestro before gw takes it for ended: Herdr may need a moment to know a new one. */
const GONE_AFTER = 4;
/** Sends that failed for a reason other than "it can't take a message now" before gw gives that message up. */
const SEND_TRIES = 3;
/** Herdr's refusals: nothing was typed, so the message is sent later. */
const NOTHING_TYPED = new Set(["agent_blocked", "agent_not_ready", "agent_not_found", "pane_not_found", "spawn_failed"]);

/** Why the maestro doesn't have the news yet, for the play's view. */
const HELD: Partial<Record<ClaudeScreen, string>> = {
  setup: "Claude Code needs you to sign in (or finish its setup) in the maestro's pane on the left. Greenware types nothing there until it's ready.",
  trust: "Claude Code asks whether you trust this play's folder, in the maestro's pane on the left. Greenware types nothing there until you answer.",
  asking: "The maestro has news waiting: answer the question in its pane on the left first.",
  draft: "The maestro has news waiting: send or clear what you typed in its pane on the left first.",
  unclear: "The maestro has news waiting, but Greenware can't tell whether you typed what stands in its box on the left. Send the maestro any message, and the news follows.",
  other: "The maestro has news waiting, but Greenware can't tell whether its pane on the left takes a message. Look at that pane.",
};

/**
 * What the engine tells a play's maestro, delivered when its Claude can take it (ORCHID-781). News waits while the maestro
 * is at a permission prompt, not signed in, or has the person's unsent text in its box, and what goes out then is the play
 * as it is at that moment, never the news as it was. What the maestro has been told is on disk (MaestroRecord), so a
 * viewer that restarts neither repeats it nor loses it.
 */
export class MaestroMail {
  /** Why the news is held, or null. */
  held: string | null = null;
  /** Only the person can go on, and nothing else in Herdr says so: Claude's first-run and trust screens. */
  needsPerson = false;
  private record: MaestroRecord;
  /** News is waiting. */
  private due = false;
  private asked = Number.NEGATIVE_INFINITY;
  private unknown = 0;
  private gone = 0;
  private failed = 0;
  /** What was given up: the maestro ended, or its pane was closed. */
  private gaveUp: string | null = null;

  constructor(
    private readonly f: Factory,
    private readonly h: Herdr,
    private readonly ref: PlayRef,
    private readonly maestro: MaestroHandle,
  ) {
    const known = readMaestroRecord(f, ref);
    // A maestro from before this record was kept knows the play as it is.
    this.record = known?.pane === maestro.paneId ? known : { pane: maestro.paneId, introDue: false, told: this.current()?.key ?? null };
    if (this.record !== known) writeMaestroRecord(f, ref, this.record);
  }

  /** The play was read: is there news? */
  read(message: MaestroMessage | null): void {
    const key = this.key(message);
    this.due = key !== null && key !== this.gaveUp;
    if (!this.due) this.hold(null);
  }

  /** Deliver what is due if the maestro can take it now. True when what the view says about it changed. */
  async deliver(tick: number): Promise<boolean> {
    if (!this.due || tick - this.asked < ASK_EVERY) return false;
    this.asked = tick;
    const before = this.held;
    const screen = await claudeScreen(this.h, this.maestro.name, this.maestro.paneId);
    // Read again just before the send: the play may have moved on since the news came.
    const message = this.current();
    const key = this.key(message);
    this.unknown = screen === "other" ? this.unknown + 1 : 0;
    this.gone = screen === "gone" ? this.gone + 1 : 0;
    if (key === null) this.settle();
    else if (screen === "gone") {
      if (this.gone < GONE_AFTER) return false;
      this.gaveUp = key;
      this.settle();
    } else if (screen === "ready") {
      // … and so may the person have started typing.
      const now = await claudeScreen(this.h, this.maestro.name, this.maestro.paneId);
      if (now === "ready") this.send(key, message);
      else if (now !== "gone") this.hold(now);
    } else this.hold(screen);
    return this.held !== before;
  }

  private current(): MaestroMessage | null {
    const play = loadPlay(this.f, this.ref);
    return maestroMessage(this.f, play, openQuestions(loadQuestions(this.f, play)).length);
  }

  /** What identifies the message to send now, or null when the maestro is up to date. */
  private key(message: MaestroMessage | null): string | null {
    if (this.record.introDue) return "intro";
    return message && message.key !== this.record.told ? message.key : null;
  }

  private send(key: string, message: MaestroMessage | null): void {
    // The introduction has it read the play as it is, which covers any news.
    const text = this.record.introDue ? maestroIntro(refString(this.ref)) : `${message!.text}\n[greenware] ${new Date().toISOString()}`;
    try {
      this.h.agentSend(this.maestro.name, text);
    } catch (e) {
      // Herdr looked at the pane after gw did, and it had changed.
      if (e instanceof HerdrError && NOTHING_TYPED.has(e.code)) return;
      if (++this.failed >= SEND_TRIES) {
        appendEvent(this.f, this.ref, "note", { maestro: "not told", error: (e as Error).message.slice(0, 300) });
        // Later news still goes out, the introduction or not.
        this.sent(message);
      }
      return;
    }
    this.sent(message);
  }

  private sent(message: MaestroMessage | null): void {
    this.record = { ...this.record, introDue: false, told: message?.key ?? this.record.told };
    writeMaestroRecord(this.f, this.ref, this.record);
    this.settle();
  }

  private settle(): void {
    this.due = false;
    this.asked = Number.NEGATIVE_INFINITY; // the next news is tried at once
    this.failed = 0;
    this.hold(null);
  }

  private hold(screen: ClaudeScreen | null): void {
    // A screen gw doesn't know is most often one being drawn: what was said before it stands for a moment.
    if (screen === "other" && this.unknown < UNKNOWN_AFTER) return;
    this.held = (screen && HELD[screen]) ?? null;
    this.needsPerson = screen === "setup" || screen === "trust";
  }
}
