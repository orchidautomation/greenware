import { RGBA, TextAttributes } from "@opentui/core";

/**
 * The board's colors (ORCHID-287). Nothing paints a background: the terminal's own shows through. Text uses the
 * terminal's default foreground and the tones use its ANSI palette, so the theme picks shades readable on its own
 * background, black or white. One meaning per color (ORCHID-278): amber needs you, red stopped, green done, blue
 * working, cyan ids, commands and accents, dim secondary.
 */
export const C = {
  fg: RGBA.defaultForeground(),
  dim: RGBA.fromIndex(8),
  accent: RGBA.fromIndex(6),
  good: RGBA.fromIndex(2),
  warn: RGBA.fromIndex(3),
  bad: RGBA.fromIndex(1),
  work: RGBA.fromIndex(4),
};

/**
 * A deliberate highlight (the app badge, the active tab): the terminal's own foreground and background swapped,
 * never a fixed fill. Use it with `C.fg` only: with an indexed color OpenTUI paints the foreground and background
 * the same, and the text disappears.
 */
export const BADGE = TextAttributes.INVERSE | TextAttributes.BOLD;
export const BOLD = TextAttributes.BOLD;
