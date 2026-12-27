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

/** The box's own text, `❯` and spaces aside. */
const inBox = (text: string) => text.replace(/^\s*❯/, "").trim();

const promptBox = (x: AgentExplain) => x.rules.find((r) => r.region === "prompt_box_body" && r.state === "idle" && r.matched);

/**
 * Whether the box's text is Claude Code's own suggestion, which it draws dim behind the cursor (one inverse cell), and not
 * what a person typed. `ansi` is the pane with its styles.
 */
export function onlySuggested(ansi: string): boolean {
  const line = ansi.split("\n").filter((l) => /^(?:\x1b\[[\d;]*m|\s)*❯/.test(l)).at(-1);
  if (!line) return false;
  let dim = false;
  let inverse = false;
  let cursor = 0;
  let seen = false;
  for (const [token] of line.slice(line.indexOf("❯") + 1).matchAll(/\x1b\[[\d;]*m|[^\x1b]/gu)) {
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
    } else if (token.trim()) {
      seen = true;
      if (inverse && !dim) cursor++;
      else if (!dim) return false;
    }
  }
  return seen && cursor <= 1;
}

const BORDER = /^\s*[─━╌-]{5,}/;

/**
 * What the person has typed in Claude's box and not sent: "" when the box is empty, null when gw can't find it. Only ever
 * the box: the rest of the screen may show rows nobody else may read. It is looked for at the bottom of the pane, wherever
 * the person has scrolled to, as the last `❯` between two borders; else Herdr's own preview of it, which may be cut.
 */
export async function boxWords(h: Herdr, name: string, pane: string): Promise<string | null> {
  const lines = (await h.paneScreen(pane)).split("\n");
  const from = lines.map((l, i) => /^\s*❯/.test(l) && BORDER.test(lines[i - 1] ?? "")).lastIndexOf(true);
  const rest = lines.slice(from + 1);
  const end = rest.findIndex((l) => BORDER.test(l));
  if (from >= 0 && end >= 0) return [inBox(lines[from]!), ...rest.slice(0, end).map((l) => l.trim())].join("\n").trim();
  try {
    const box = promptBox(await h.agentExplain(name));
    return box ? inBox(box.preview) : null;
  } catch (e) {
    if (e instanceof HerdrError) return null;
    throw e;
  }
}

/** What the agent `name` in `pane` shows now. Asked over Herdr's socket, so it can be asked every few seconds. */
export async function claudeScreen(h: Herdr, name: string, pane: string): Promise<ClaudeScreen> {
  let x: AgentExplain;
  try {
    x = await h.agentExplain(name);
  } catch (e) {
    if (!(e instanceof HerdrError)) throw e;
    return e.code === "agent_not_found" || e.code === "pane_not_found" ? "gone" : "other";
  }
  if (x.state !== "blocked") {
    const box = promptBox(x);
    if (box) return !inBox(box.preview) || onlySuggested(await h.paneScreen(pane, true)) ? "ready" : "draft";
  }
  const text = await h.paneScreen(pane);
  if (TRUST_PROMPT.test(text)) return "trust";
  if (x.state === "blocked") return "asking";
  return SETUP_SCREEN.test(text) ? "setup" : "other";
}
