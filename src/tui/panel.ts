import { clientLines as readClient } from "./now.ts";
import { type DetailLine, detailLines as readDetail } from "./model.ts";

/**
 * The detail panel's lines, or which file couldn't be read. The panel must not throw: the board's framework then stops
 * drawing it without a word, and a person would go on reading a plan that has since changed (ORCHID-742).
 */
const orWhy = <A extends unknown[]>(read: (...args: A) => DetailLine[]) => (...args: A): DetailLine[] => {
  try {
    return read(...args);
  } catch (e) {
    return [{ text: `Can't be read: ${(e as Error).message.split("\n")[0]}`, tone: "bad" }, { text: "next: gw doctor", tone: "id" }];
  }
};

export const detailLines = orWhy(readDetail);
export const clientLines = orWhy(readClient);

/** The Review tab as it is on disk. Throws when a file can't be read. */
export const reviewNow = (f: Parameters<typeof readDetail>[0], play: Parameters<typeof readDetail>[1], width: number): DetailLine[] => readDetail(f, play, "Review", width);
