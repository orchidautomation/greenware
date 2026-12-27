import { listenToReads } from "../core/reading-progress.ts";

interface Out { write(text: string): unknown; isTTY?: boolean; columns?: number }

/** On a terminal the line is written over; anywhere else a new one comes this often. */
const EVERY_MS = 10_000;
const REDRAW_MS = 500;

/**
 * Says on stderr what `run` is reading from Clay and how far it is, from the first read on. Nothing is said when it reads
 * nothing. `whose`: "acme's Clay". stdout is untouched, so `--json` stays clean.
 */
export async function showReading<T>(whose: string, run: () => Promise<T>, out: Out = process.stderr): Promise<T> {
  const open: string[] = [];
  const started = Date.now();
  let [asked, back, said, line] = [0, 0, 0, ""];
  const took = () => `${Math.round((Date.now() - started) / 1000)} s`;
  const now = () => `Reading ${whose}: ${open.join(" and ") || "almost done"}${asked ? ` (${back} of ${asked} reads back, ${took()})` : ""}`;
  const draw = () => {
    if (out.isTTY) {
      const room = (out.columns ?? 80) - 1;
      let next = now();
      while (Bun.stringWidth(next) > room) next = `${next.slice(0, -2)}…`;
      out.write(`\r\x1b[2K${next}`);
      line = next;
    } else if (!said || Date.now() - said >= EVERY_MS) {
      said = Date.now();
      out.write(`${now()}\n`);
    }
  };
  let timer: ReturnType<typeof setInterval> | undefined;
  try {
    return await listenToReads({
      part: (title) => {
        open.push(title);
        // It goes on ticking while Clay takes its time over one large count.
        timer ??= setInterval(draw, out.isTTY ? REDRAW_MS : EVERY_MS);
        draw();
        return () => void open.splice(open.indexOf(title), 1);
      },
      // One read after another leaves the timer no turn, so each says itself how far it is.
      asked: (reads) => {
        asked += reads;
        if (timer) draw();
      },
      back: () => void back++,
    }, run);
  } finally {
    clearInterval(timer);
    if (line) out.write("\r\x1b[2K");
    if (timer && back) out.write(`Read ${whose} in ${took()} (${back} ${back === 1 ? "read" : "reads"}).\n`);
  }
}
