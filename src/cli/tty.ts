import { closeSync, openSync, readSync } from "node:fs";
import type { Asker } from "../herdr/interactive.ts";

/**
 * Ask questions on the terminal with blocking reads. An event-loop reader (readline) can wait forever on
 * macOS when stdin is /dev/tty, which is how `curl … | sh` hands the keyboard to `gw start`: kqueue can't
 * watch /dev/tty. Reading the terminal directly, one blocking read at a time, works everywhere.
 */
export function ttyAsker(): Asker {
  let fd = 0;
  try {
    fd = openSync("/dev/tty", "r");
  } catch {
    /* no controlling terminal: fall back to stdin */
  }
  const one = Buffer.alloc(1);
  return {
    question: async (prompt: string) => {
      process.stdout.write(prompt);
      const bytes: number[] = [];
      for (;;) {
        let n: number;
        try {
          n = readSync(fd, one, 0, 1, null);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code === "EAGAIN") {
            Bun.sleepSync(20);
            continue;
          }
          return bytes.length ? Buffer.from(bytes).toString("utf8") : null;
        }
        if (n === 0) return bytes.length ? Buffer.from(bytes).toString("utf8") : null;
        if (one[0] === 0x0a) return Buffer.from(bytes).toString("utf8").replace(/\r$/, "");
        bytes.push(one[0]!);
      }
    },
    close: () => {
      if (fd !== 0) closeSync(fd);
    },
  };
}
