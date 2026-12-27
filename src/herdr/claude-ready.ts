import { type AgentExplain, type Herdr, HerdrError } from "./cli.ts";
import { TRUST_PROMPT } from "../runner/claude-trust.ts";

/**
 * What a Claude Code pane shows, before gw types into it (ORCHID-781). Herdr calls an agent idle when none of its rules
 * fit the screen, so its status alone sent gw's messages into Claude's theme and sign-in screens: only the prompt box,
 * empty, takes a message.
 */
export type ClaudeScreen =
  /** Its prompt box is there and empty: it takes a message now (it queues one while it works). */
  | "ready"
  /** The person has typed something in the box and not sent it. */
  | "draft"
  /** Something stands in the box, and gw can't tell whether the person typed it or Claude suggests it. */
  | "unclear"
  /** It asks the person something: a permission, a choice. */
  | "asking"
  /** Its folder trust question. */
  | "trust"
  /** Its first-run screens: theme, sign-in. */
  | "setup"
  /** A screen gw doesn't know, or one that is still being drawn. */
  | "other"
  /** Herdr knows no such agent: it ended, or its pane was closed. */
  | "gone";

/** Claude Code's first-run screens. Only the words shown to a person depend on this, never whether gw types. */
const SETUP_SCREEN = /Select login method|Choose the text style|Choose an option below to select the text style|Paste code here|Press Enter to (?:continue|retry)|browser didn't open|Security notes:|Not logged in|Login (?:successful|expired)/i;

/** What stands in Claude's box and wasn't sent. `whole`: all of it is in `words`, which it isn't after a paste or in Herdr's cut-off preview. */
export interface ClaudeBox {
  words: string;
  whole: boolean;
}

export interface ClaudeLook {
  screen: ClaudeScreen;
  /** Only with "draft" and "unclear". */
  box: ClaudeBox | null;
  /** The person put a draft aside (Ctrl+S): the box is empty and their words are still in this Claude. */
  stashed?: boolean;
}

const promptBox = (x: AgentExplain) => x.rules.find((r) => r.region === "prompt_box_body" && r.state === "idle" && r.matched);
/** Herdr's preview of the box holds no more characters than this. */
const PREVIEW_CHARS = 240;

const STYLES = /\x1b\[[\d;:]*m/g;
/** Any style but the cursor's (inverse) and the reset after it. */
const COLOR = /\x1b\[(?!(?:0|7|27|;)*m)[\d;:]+m/;
/** The box's borders start in the first column; its text never does, so a line of dashes in it isn't one. */
const BORDER = /^[─━]{5,}/;
/** What stands before the text: `❯`, or `!` for a command Claude is to run in a shell. */
const SIGN = /^[❯!](?=\s|$)/;
/** Claude shows these in place of what was pasted. */
const PASTED = /\[(?:Pasted text|Image|\.{3}Truncated text) #\d+[^\]]*\]/;
export const holdsPaste = (words: string): boolean => PASTED.test(words);
/** Claude says so near the box, whatever the width: under it in 2.1.358. */
const STASHED = /\bdraft stashed\b/i;

interface FoundBox {
  rows: string[];
  /** Claude draws in color, so a suggestion would be dim. */
  color: boolean;
  stashed: boolean;
}

/**
 * Claude's prompt box, drawn last on a screen read with its styles: the rows between two borders, the first of which starts
 * with its sign. Null when it isn't there whole (a draft longer than the pane has its top cut off).
 */
export function findBox(screen: string): FoundBox | null {
  const rows = screen.split("\n").map((l) => l.trimEnd());
  const plain = rows.map((l) => l.replace(STYLES, ""));
  const from = plain.map((l, i) => SIGN.test(l) && BORDER.test(plain[i - 1] ?? "")).lastIndexOf(true);
  const end = plain.findIndex((l, i) => i > from && BORDER.test(l));
  if (from < 0 || end < 0) return null;
  const beside = [...plain.slice(Math.max(0, from - 4), from - 1), ...plain.slice(end + 1)];
  return { rows: rows.slice(from, end), color: rows.slice(from - 1, end + 1).some((l) => COLOR.test(l)), stashed: beside.some((l) => STASHED.test(l)) };
}

/**
 * Whose text stands in the box. Claude draws its own suggestion dim, behind a cursor (one inverse cell) on its first letter.
 * Without color (NO_COLOR, TERM=dumb) it isn't dim, so only that cursor is left, and a person can put theirs there too.
 */
function textIs({ rows, color }: FoundBox): "typed" | "suggested" | "unclear" {
  const text = rows.join("\n");
  if (text.replace(STYLES, "").startsWith("!")) return "typed"; // Claude suggests nothing there
  let dim = false;
  let inverse = false;
  const cells: ("dim" | "cursor" | "plain")[] = [];
  for (const [token] of text.replace(/❯/, "").matchAll(/\x1b\[[\d;:]*m|[^\x1b]/gu)) {
    if (token.startsWith("\x1b[")) {
      const codes = token.slice(2, -1).split(";").map(Number);
      // 38;2;… and 48;2;… are colors, whose numbers aren't styles.
      for (let i = 0; i < codes.length; i++) {
        const c = codes[i]!;
        if (c === 38 || c === 48) i += codes[i + 1] === 2 ? 4 : 2;
        else if (c === 0) dim = inverse = false;
        else if (c === 2) dim = true;
        else if (c === 22) dim = false;
        else if (c === 7) inverse = true;
        else if (c === 27) inverse = false;
      }
    } else if (inverse || token.trim()) cells.push(dim ? "dim" : inverse ? "cursor" : "plain");
  }
  if (!color) return cells.length > 1 && (cells[0] === "cursor" || !cells.includes("cursor")) ? "unclear" : "typed";
  return cells.includes("dim") && !cells.includes("plain") && cells.filter((c) => c === "cursor").length <= 1 ? "suggested" : "typed";
}

/** The box's words, without its sign (`!` stays: it says what the words are) and its margin. */
function wordsIn(rows: string[]): ClaudeBox {
  const words = rows.map((l) => l.replace(STYLES, "").replace(/^❯/, "").replaceAll("\u00a0", " ").replace(/^ {1,2}/, "").trimEnd()).join("\n").trim();
  return { words: words === "!" ? "" : words, whole: !holdsPaste(words) };
}

/**
 * What the agent `name` in `pane` shows now, and what stands in its box. Asked over Herdr's socket, so it can be asked every
 * few seconds. Herdr's own rule says that the box takes a message; it doesn't know a box with `!` or a line of dashes in it.
 * `stash`: look also for a draft put aside, which an empty box doesn't show.
 */
export async function claudeLook(h: Herdr, name: string, pane: string, o: { stash?: boolean } = {}): Promise<ClaudeLook> {
  const only = (screen: ClaudeScreen): ClaudeLook => ({ screen, box: null });
  let x: AgentExplain;
  try {
    x = await h.agentExplain(name);
  } catch (e) {
    if (!(e instanceof HerdrError)) throw e;
    return only(e.code === "agent_not_found" || e.code === "pane_not_found" ? "gone" : "other");
  }
  if (x.state !== "blocked") {
    const known = promptBox(x);
    const preview = known && wordsIn(known.preview.split("\n"));
    if (preview && !preview.words && !o.stash) return only("ready");
    const found = findBox(await h.paneStyled(pane));
    if (found) {
      const box = wordsIn(found.rows);
      const whose = box.words ? textIs(found) : null;
      const { stashed } = found;
      if (whose === "unclear") return { screen: "unclear", box, stashed };
      if (whose === "typed") return { screen: "draft", box, stashed };
      if (known) return { screen: "ready", box: null, stashed };
    } else if (preview) {
      return preview.words ? { screen: "unclear", box: { ...preview, whole: preview.whole && known.preview.length < PREVIEW_CHARS } } : only("ready");
    }
  }
  const text = await h.paneScreen(pane);
  if (TRUST_PROMPT.test(text)) return only("trust");
  if (x.state === "blocked") return only("asking");
  return only(SETUP_SCREEN.test(text) ? "setup" : "other");
}

export const claudeScreen = async (h: Herdr, name: string, pane: string): Promise<ClaudeScreen> => (await claudeLook(h, name, pane)).screen;
