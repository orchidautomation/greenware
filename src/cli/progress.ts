import type { ReadProgress, Tell } from "../core/client-reads.ts";
import { dim } from "./format.ts";

/** How often a reading that isn't on a terminal says how far it is. */
const EVERY_MS = 10_000;

interface Out {
  write(text: string): unknown;
  isTTY?: boolean;
  columns?: number;
}

export const progressSays = ({ what, done, of }: ReadProgress): string => `${what}…${of !== undefined ? ` ${done.toLocaleString("en-US")} of ${of.toLocaleString("en-US")}` : done ? ` ${done.toLocaleString("en-US")} answers so far` : ""}`;

/**
 * Says on stderr, from its first call on, what a long reading is doing and how far it is. A terminal has one line that
 * changes; anywhere else a line for each step, and one every ten seconds within it. `done` takes the terminal's line away.
 */
export function progress(out: Out = process.stderr, now: () => number = Date.now): { tell: Tell; done: () => void } {
  let step = "";
  let said = 0;
  let shown = false;
  return {
    tell(p) {
      const text = progressSays(p);
      if (out.isTTY) {
        out.write(`\r\x1b[K${dim(text.slice(0, Math.max(20, (out.columns ?? 80) - 1)))}`);
        shown = true;
      } else if (p.what !== step || now() - said >= EVERY_MS) {
        out.write(`${text}\n`);
        said = now();
      }
      step = p.what;
    },
    done() {
      if (shown) out.write("\r\x1b[K");
      shown = false;
    },
  };
}
