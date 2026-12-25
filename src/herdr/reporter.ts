/**
 * Mirrors one play into Herdr's chrome from its viewer pane (ORCHID-278): the agent state, the sidebar
 * row's labels and tokens, the board and maestro pane titles, toasts on transitions, the client
 * workspace's token and, while any pane of the play's tab has the focus, the window title. Every report is best effort:
 * a Herdr hiccup never stops the driver.
 */
import type { Factory } from "../core/factory.ts";
import { stageDef } from "../core/pipeline.ts";
import { Changes, seePlays } from "../core/changes.ts";
import { damagedPlays } from "../core/inbox.ts";
import { listPlays } from "../core/play.ts";
import { askingNow, loadQuestions, openQuestions } from "../core/questions.ts";
import type { PlayState } from "../core/schemas.ts";
import { clientToken, playChrome, type ToastSnapshot, toastFor, toastSnapshot } from "./chrome.ts";
import type { AgentStatus, Herdr } from "./cli.ts";
import { AGENT_LABEL, SOURCE } from "./layout.ts";
import { paneFocus, setWindowTitle, tabFocused } from "./socket.ts";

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
  /** The viewer's tab, as last read. */
  private tab: string | null = null;
  private windowTitle = "";
  /** The title for the terminal window and the client's workspace, as of the last read. */
  private title = "";
  private workspace: { id: string; client: string } | null = null;
  private siblings: Changes | null = null;
  private asking = false;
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
    const chrome = playChrome(play, { open, asking: open ? askingNow(this.f, play, questions) : null });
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

    this.title = chrome.windowTitle;
    this.workspace = play.herdr.workspaceId ? { id: play.herdr.workspaceId, client: play.client } : null;
    this.siblings ??= new Changes((see) => seePlays(see, this.f, play.client, ["state.json"]));
    this.idle(n, changed);
  }

  /** What can change while the play's own files don't: the client's other plays, and which tab has the focus. */
  idle(n: number, changed = false): void {
    const ws = this.workspace;
    if (ws && (changed || n % CLIENT_EVERY === 0)) {
      quietly(() => {
        if (!this.siblings!.due() && !changed) return;
        const token = clientToken(listPlays(this.f, ws.client), damagedPlays(this.f, ws.client).map((d) => d.ref));
        if (token !== this.client) {
          this.h.reportWorkspaceMetadata(ws.id, { source: SOURCE, tokens: { gw_client: token } });
          this.client = token;
        }
      });
    }
    if (this.o.socketPath && (changed || n % FOCUS_EVERY === 0)) void this.followFocus(n % CLIENT_EVERY === 0);
  }

  /** Whether the person is in the play's tab, in whichever pane: talking to the maestro is being in the play (ORCHID-781). */
  private async tabHasFocus(socket: string, again: boolean): Promise<boolean> {
    if (!this.tab || again) {
      const pane = await paneFocus(socket, this.paneId);
      this.tab = pane.tabId;
      if (pane.focused || !pane.tabId) return pane.focused;
    }
    return tabFocused(socket, this.tab!);
  }

  private async followFocus(repeat: boolean): Promise<void> {
    if (this.asking) return;
    this.asking = true;
    try {
      const socket = this.o.socketPath!();
      // A Herdr whose socket doesn't answer this is asked through its CLI.
      const focused = await this.tabHasFocus(socket, repeat).catch(() => {
        this.tab = null;
        return this.h.paneTabFocused(this.paneId);
      });
      // The focused play owns the window title; it says it again now and then, as another play's
      // viewer may have cleared it on its way out.
      const say = focused && (!this.focused || this.title !== this.windowTitle || repeat);
      const clear = !focused && this.focused;
      if (say || clear) {
        const title = say ? this.title : null;
        setWindowTitle(socket, title).catch(() => {});
        this.windowTitle = title ?? "";
      }
      this.focused = focused;
    } catch {
      /* Herdr hiccups must never stop the driver */
    } finally {
      this.asking = false;
    }
  }
}
