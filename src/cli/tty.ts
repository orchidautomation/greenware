/**
 * Questions at the terminal, where people paste. A paste is one answer however many lines it has, and no line of it
 * may go on to answer the next question or, once gw has ended, run as a command in the person's shell (ORCHID-757).
 *
 * The terminal is read directly and polled. An event-loop reader (readline) can wait forever on macOS when stdin is
 * /dev/tty, which is how `curl … | sh` hands the keyboard to `gw start`: kqueue can't watch /dev/tty.
 */
import { spawnSync } from "node:child_process";
import { closeSync, constants, openSync, readSync } from "node:fs";
import { hear } from "../core/addresses.ts";
import type { Asker } from "../herdr/interactive.ts";

/**
 * `lines`: several lines are one answer, for a question whose answer people paste. `esc`: the Esc key ends the question
 * with no answer, as Ctrl-D does. `text`: words already on the line, to edit. `redraw`: draws what belongs above the
 * prompt again after the window changed size, and returns the prompt. `fresh`: what was typed before the question was asked
 * answers nothing (at a terminal that always holds).
 */
export interface AskOptions {
  lines?: boolean;
  esc?: boolean;
  text?: string;
  redraw?: () => string;
  fresh?: boolean;
}

export interface TtyAsker extends Asker {
  question(prompt: string, opts?: AskOptions): Promise<string | null>;
}

/** The terminal says where a paste starts and ends once it is asked to. */
const PASTES = { on: "\u001b[?2004h", off: "\u001b[?2004l", from: "\u001b[200~", to: "\u001b[201~" };
/** A key that isn't a letter (an arrow, Home), or as much of one as has come in. */
const KEY = /^\u001b(?:\[[0-?]*[ -/]*[@-~]|O.|[^[O])/s;
/** The same where Esc closes the question: only what a key does send, because Esc and then `OK` or Enter can arrive as one. */
const KEY_NOT_ESC = /^\u001b(?:\[[0-?]*[ -/]*[@-~]|O[A-DFHMP-S])/;
/** What may still become one of those. */
const KEY_BEGINS = /^\u001b(?:\[[0-?]*[ -/]*|O)?$/;
/** Alt with a key that edits a line, as many terminals send it: a word back, a word on, delete a word. Esc and then that key looks the same. */
const ALT_EDIT = /^\u001b[bfd\u007f\b]/i;

const POLL_MS = 10;
/** Without paste marks: lines this close behind an Enter are the same paste. */
const SAME_PASTE_MS = 60;
/** … and once there has been a second line, wait longer, because a slow connection sends a paste in pieces. */
const NEXT_PIECE_MS = 300;
/** Silence after which nothing more of a paste is on its way. Never longer than DRAIN_MAX_MS in all. */
const DRAIN_MS = 80;
const DRAIN_MAX_MS = 2_000;
/** How long nothing counts after an Enter that wasn't sent. */
const HELD_MS = 500;

/** What a person answers at a terminal: an address in it is judged before any file holds it (addresses.ts). */
async function heard(answer: string | null): Promise<string | null> {
  if (answer && /[@＠﹫]/.test(answer)) {
    await import("../core/kept-addresses.ts");
    hear(answer);
  }
  return answer;
}

export function ttyAsker(): TtyAsker {
  let fd: number;
  try {
    fd = openSync("/dev/tty", constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOCTTY);
  } catch {
    return stdinAsker(); // no terminal: answers come from a pipe or a file
  }
  return new Terminal(fd);
}

class Terminal implements TtyAsker {
  /** The terminal's own settings while gw has changed them, for `stty` to put back. */
  private was: string | null = null;
  private asking = false;
  private open = true;
  private readonly chunk = Buffer.alloc(65_536);
  private readonly signals = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((name, i) => [name, () => this.stop(name, [130, 143, 129][i]!)] as const);
  private readonly onExit = () => this.close();
  private readonly onResume = () => void (this.asking && this.was && this.stty(...RAW)); // Ctrl-Z, then fg

  constructor(private readonly fd: number) {
    process.on("exit", this.onExit);
    process.on("SIGCONT", this.onResume);
    for (const [name, stop] of this.signals) process.on(name, stop);
  }

  async question(prompt: string, opts: AskOptions = {}): Promise<string | null> {
    const raw = this.raw();
    this.drain(0); // what came in while nobody was asked answers nothing
    const marks = raw && !/^(?:dumb)?$/.test(process.env.TERM ?? "");
    this.asking = true;
    if (marks) process.stdout.write(PASTES.on);
    process.stdout.write(prompt);
    try {
      const line = new Line(raw, prompt);
      if (opts.text) line.add(opts.text);
      const answer = await this.answer(line, opts);
      const left = this.drain(DRAIN_MS);
      if (answer !== null && (left.includes("\n") || left.includes("\r"))) process.stdout.write("  (only the first line was read)\n");
      return heard(answer);
    } finally {
      if (marks) process.stdout.write(PASTES.off);
      this.restore();
      this.asking = false;
    }
  }

  /** Drops what is still waiting, so it can't reach the shell, and gives the terminal back as it was. */
  close(): void {
    if (!this.open) return;
    this.open = false;
    if (this.asking) process.stdout.write(`${PASTES.off}\n`);
    this.drain(DRAIN_MS);
    this.restore();
    process.off("exit", this.onExit);
    process.off("SIGCONT", this.onResume);
    for (const [name, stop] of this.signals) process.off(name, stop);
    closeSync(this.fd);
  }

  /** Ctrl-C and the like end gw as they always did, by way of `exit`, unless a run in this process has its own way to stop. */
  private stop(name: NodeJS.Signals, code: number): void {
    if (process.listenerCount(name) === 1) process.exit(code);
  }

  private async answer(line: Line, { lines, esc, redraw }: AskOptions): Promise<string | null> {
    let resized = false;
    const onResize = () => void (resized = true);
    if (redraw) process.stdout.on("resize", onResize);
    try {
      return await this.typed(line, lines === true, esc === true, () => {
        if (resized && redraw) line.again(redraw());
        resized = false;
      });
    } finally {
      process.stdout.off("resize", onResize);
    }
  }

  private async typed(line: Line, lines: boolean, esc: boolean, idle: () => void): Promise<string | null> {
    const text = new TextDecoder();
    let pending = "";
    let pasting = false;
    let enter = ""; // an Enter that a line right behind it would turn into a line end of a paste
    let joined = false;
    let quiet = 0;
    let doubt = false; // an Esc or an Alt key, nobody can say which, came behind what is on the line
    for (;;) {
      const bytes = this.read();
      if (bytes === "end") return line.dropped(); // the window is closed: nobody pressed Enter on what is there
      if (!bytes) {
        if (enter && quiet >= (joined ? NEXT_PIECE_MS : SAME_PASTE_MS)) {
          if (esc && pending) return line.dropped(); // Enter, and Esc right behind it
          if (!doubt) return line.done();
          line.held();
          this.drain(HELD_MS); // the second of two quick Enters
          [enter, joined, doubt] = ["", false, false];
        }
        idle();
        await Bun.sleep(POLL_MS);
        quiet += POLL_MS;
        if (quiet > SAME_PASTE_MS && pending && !pasting) {
          if (esc) return line.dropped(); // the Esc key: what came behind it, if anything, is no key
          pending = "";
        }
        continue;
      }
      quiet = 0;
      pending += text.decode(bytes, { stream: true });
      while (pending) {
        if (pasting) {
          const end = pending.indexOf(PASTES.to);
          // The end mark may be half here: keep back what could be the start of it.
          const upTo = end >= 0 ? end : pending.length - tail(pending, PASTES.to) - (pending.endsWith("\r") ? 1 : 0);
          if (!line.text) doubt = false;
          line.add(pending.slice(0, upTo).replace(/\r\n?/g, "\n"));
          pending = pending.slice(end >= 0 ? end + PASTES.to.length : upTo);
          if (end < 0) break;
          pasting = false;
          continue;
        }
        if (pending.startsWith(PASTES.from)) {
          pasting = true;
          pending = pending.slice(PASTES.from.length);
          continue;
        }
        if (pending[0] === "\u001b") {
          if (esc && ALT_EDIT.test(pending)) {
            if (/[\u007f\b]/.test(pending[1]!)) line.erase(line.word());
            doubt = true;
            pending = pending.slice(2);
            continue;
          }
          const key = (esc ? KEY_NOT_ESC : KEY).exec(pending)?.[0];
          if (!key && esc && !KEY_BEGINS.test(pending)) return line.dropped(); // Esc, then a key: nothing typed before it counts
          if (!key) break; // the rest of it is on its way
          pending = pending.slice(key.length);
          continue;
        }
        const char = /^(?:\r\n|[^])/u.exec(pending)![0];
        pending = pending.slice(char.length);
        if (enter === "\r" && char === "\n") {
          enter = "\r\n"; // the two halves of one line end, read apart
          continue;
        }
        if (enter) {
          // More came in behind the Enter faster than anyone types: it was a line of a paste.
          line.add("\n");
          enter = "";
          joined = true;
        }
        if (/^[\r\n]/.test(char)) {
          if (!lines && !doubt) return line.done();
          enter = char;
        } else if (char === "\u0004") {
          if (!line.text) return null;
        } else if (char === "\u007f" || char === "\b") line.erase(1);
        else if (char === "\u0015") line.erase(Infinity);
        else if (char === "\u0017") line.erase(line.word());
        else {
          if (!line.text) doubt = false;
          line.add(char);
        }
      }
    }
  }

  /** What is waiting: bytes, null when there is nothing now, "end" when the terminal is gone. */
  private read(): Buffer | null | "end" {
    try {
      const n = readSync(this.fd, this.chunk, 0, this.chunk.length, null);
      return n ? this.chunk.subarray(0, n) : "end";
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === "EAGAIN" ? null : "end";
    }
  }

  /** Reads and drops what is waiting, until nothing has come for `quietMs`. Returns it. */
  private drain(quietMs: number): string {
    // Line by line, a terminal keeps an unfinished line to itself and would hand it to the shell.
    const changed = this.was === null && this.raw();
    let dropped = "";
    const until = Date.now() + DRAIN_MAX_MS;
    for (let quiet = 0; Date.now() < until; ) {
      const bytes = this.read();
      if (bytes === "end") break;
      if (bytes) {
        dropped += bytes.toString("latin1");
        quiet = 0;
      } else {
        if (quiet >= quietMs) break;
        Bun.sleepSync(POLL_MS);
        quiet += POLL_MS;
      }
    }
    if (changed) this.restore();
    return dropped;
  }

  /** Every key as it is typed. False when the terminal can't be set so; then it is read line by line. */
  private raw(): boolean {
    this.was ??= this.stty("-g");
    if (this.was !== null && this.stty(...RAW) !== null) return true;
    this.was = null;
    return false;
  }

  private restore(): void {
    if (this.was !== null) this.stty(this.was);
    this.was = null;
  }

  private stty(...args: string[]): string | null {
    const r = spawnSync("stty", args, { stdio: [this.fd, "pipe", "ignore"], encoding: "utf8", timeout: 5_000 });
    return r.status === 0 ? r.stdout.trim() : null;
  }
}

/** Keys one by one and not shown by the terminal; Ctrl-C and Ctrl-Z still work, and a pasted CR stays a CR. */
const RAW = ["-icanon", "-echo", "-iexten", "-icrnl", "min", "1", "time", "0"];

/** How many characters at the end of `text` could be the start of `mark`. */
function tail(text: string, mark: string): number {
  for (let n = Math.min(mark.length - 1, text.length); n > 0; n--) if (mark.startsWith(text.slice(-n))) return n;
  return 0;
}

const graphemes = new Intl.Segmenter();

/** The answer so far, and what of it shows on the screen. `shows`: false when the terminal shows it itself. */
class Line {
  text = "";
  constructor(
    private readonly shows: boolean,
    private prompt: string,
  ) {}

  /** The line being typed: all of the answer, unless it has several. */
  get last(): string {
    return this.text.slice(this.text.lastIndexOf("\n") + 1);
  }

  /** How many characters the last word and the space behind it take. */
  word(): number {
    return /\S*\s*$/.exec(this.last)![0].length;
  }

  add(text: string): void {
    this.text += text;
    this.show(text);
  }

  /** Shown without the codes a terminal would act on; the answer keeps them. */
  private show(text: string): void {
    if (this.shows) process.stdout.write(text.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200e\u200f\u2028-\u202e\u2066-\u2069]/g, ""));
  }

  /** Takes back up to `count` characters of the line being typed, or the line end in front of an empty one. */
  erase(count: number): void {
    if (!this.last && this.text) {
      this.text = this.text.slice(0, -1);
      const before = this.text.includes("\n") ? this.last : this.prompt.slice(this.prompt.lastIndexOf("\n") + 1) + this.last;
      if (this.shows) process.stdout.write(`\u001b[A\u001b[${(Bun.stringWidth(before) % (process.stdout.columns || 80)) + 1}G`);
      return;
    }
    const all = [...graphemes.segment(this.last)].map((s) => s.segment);
    const gone = all.slice(Math.max(0, all.length - count)).join("");
    this.text = this.text.slice(0, this.text.length - gone.length);
    if (this.shows) process.stdout.write("\b \b".repeat(Bun.stringWidth(gone)));
  }

  /** The prompt and what is typed, on a screen that was drawn again. */
  again(prompt: string): void {
    this.prompt = prompt;
    process.stdout.write(prompt);
    this.show(this.text);
  }

  /**
   * An Enter behind what may have been Esc sends nothing. A few words are typed again, so an `approve` from before an Esc
   * never counts; more than that stays on the line, for an Enter of its own.
   */
  held(): void {
    const few = this.text.trim().split(/\s+/).length <= 3;
    if (few) this.text = "";
    process.stdout.write(`\n  (Not sent: an Esc or Alt key came before that Enter. ${few ? "Type it again" : "Enter sends it"}, or press Esc to close.)\n`);
    this.again(this.prompt);
  }

  /** No answer, whatever was typed. */
  dropped(): null {
    if (this.shows) process.stdout.write("\n");
    return null;
  }

  done(): string {
    if (this.shows) process.stdout.write("\n");
    return this.text;
  }
}

/** Answers from stdin when there is no terminal, one line each. */
function stdinAsker(): TtyAsker {
  const one = Buffer.alloc(1);
  return {
    question: async (prompt) => {
      process.stdout.write(prompt);
      const bytes: number[] = [];
      for (;;) {
        let n: number;
        try {
          n = readSync(0, one, 0, 1, null);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EAGAIN") n = 0;
          else {
            Bun.sleepSync(20);
            continue;
          }
        }
        // A pipe may end without a line end. A terminal that ends was closed on a half-typed line.
        if (n === 0) return heard(bytes.length && !process.stdin.isTTY ? Buffer.from(bytes).toString("utf8") : null);
        if (one[0] === 0x0a) return heard(Buffer.from(bytes).toString("utf8").replace(/\r$/, ""));
        bytes.push(one[0]!);
      }
    },
    close: () => {},
  };
}
