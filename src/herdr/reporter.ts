/**
 * Mirrors one play into Herdr's chrome from its viewer pane (ORCHID-278): the agent state, the sidebar
 * row's labels and tokens, the board and maestro pane titles, toasts on transitions, the client
 * workspace's token and, while the play's tab has focus, the window title. Every report is best effort:
 * a Herdr hiccup never stops the driver.
 */
import type { Factory } from "../core/factory.ts";
import { stageDef } from "../core/pipeline.ts";
import { listPlays } from "../core/play.ts";
import { askingNow, loadQuestions, openQuestions } from "../core/questions.ts";
import type { PlayState } from "../core/schemas.ts";
import { clientToken, playChrome, type ToastSnapshot, toastFor, toastSnapshot } from "./chrome.ts";
import type { AgentStatus, Herdr } from "./cli.ts";
import { AGENT_LABEL, SOURCE } from "./layout.ts";
import { setWindowTitle } from "./socket.ts";

export interface ReportedState {
  state: AgentStatus;
  message?: string;
}

/** How often (in viewer ticks, about a second each) the slower facts are refreshed. */
const FOCUS_EVERY = 3;
const CLIENT_EVERY = 15;

const quietly = (fn: () => void) => {
  try {
    fn();
  } catch {
    /* Herdr hiccups must never stop the driver */
  }
};

export class ChromeReporter {
  private agent: ReportedState | null = null;
  private meta = "";
  private boardTitle = "";
  private maestroTitle = "";
  private toast: ToastSnapshot | null = null;
  private client = "";
  private focused = false;
  private windowTitle = "";
  /** The maestro's pane, once the viewer knows it (its title follows the play too). */
  maestroPaneId: string | null = null;

  constructor(
    private readonly f: Factory,
    private readonly h: Herdr,
    private readonly paneId: string,
    private readonly o: { resume?: string[]; socketPath?: () => string } = {},
  ) {}

  tick(play: PlayState, att: ReportedState, credits: string, n: number): void {
    const questions = loadQuestions(this.f, play);
    const open = openQuestions(questions).length;
    const chrome = playChrome(play, { open, total: questions?.questions.length ?? 0, asking: open ? askingNow(this.f, play, questions) : null });
    const h = this.h;

    if (att.state !== this.agent?.state || att.message !== this.agent?.message) {
      quietly(() => h.reportAgent(this.paneId, { source: SOURCE, agent: AGENT_LABEL, state: att.state, message: att.message, resume: this.o.resume }));
      this.agent = att;
    }

    const tokens = { stage: stageDef(play.stage, play.deliverable).title, status: play.status, credits, ...chrome.tokens };
    const meta = JSON.stringify([chrome.boardTitle, chrome.displayName, chrome.stateLabels, tokens]);
    const changed = meta !== this.meta;
    if (changed) {
      quietly(() => h.reportPaneMetadata(this.paneId, { source: SOURCE, title: chrome.boardTitle, displayAgent: chrome.displayName, stateLabels: chrome.stateLabels, tokens }));
      this.meta = meta;
    }
    if (chrome.boardTitle !== this.boardTitle) {
      quietly(() => h.paneRename(this.paneId, chrome.boardTitle));
      this.boardTitle = chrome.boardTitle;
    }
    if (this.maestroPaneId && chrome.maestroTitle !== this.maestroTitle) {
      const pane = this.maestroPaneId;
      quietly(() => h.paneRename(pane, chrome.maestroTitle));
      this.maestroTitle = chrome.maestroTitle;
    }

    const snap = toastSnapshot(play, open);
    const toast = toastFor(this.toast, snap, chrome.ref, play.statusMessage);
    if (toast) quietly(() => void h.notify(toast.title, toast.body, toast.sound));
    this.toast = snap;

    const ws = play.herdr.workspaceId;
    if (ws && (changed || n % CLIENT_EVERY === 0)) {
      quietly(() => {
        const token = clientToken(listPlays(this.f, play.client));
        if (token !== this.client) {
          h.reportWorkspaceMetadata(ws, { source: SOURCE, tokens: { gw_client: token } });
          this.client = token;
        }
      });
    }

    if (this.o.socketPath && (changed || n % FOCUS_EVERY === 0)) {
      quietly(() => {
        const focused = h.paneFocused(this.paneId);
        // The focused play owns the window title; it says it again now and then, as another play's
        // viewer may have cleared it on its way out.
        const say = focused && (!this.focused || chrome.windowTitle !== this.windowTitle || n % CLIENT_EVERY === 0);
        const clear = !focused && this.focused;
        if (say || clear) {
          const title = say ? chrome.windowTitle : null;
          setWindowTitle(this.o.socketPath!(), title).catch(() => {});
          this.windowTitle = title ?? "";
        }
        this.focused = focused;
      });
    }
  }
}
