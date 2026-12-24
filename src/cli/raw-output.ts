import { writeSync } from "node:fs";

/**
 * Writes `text` to a file descriptor and returns once every byte has been handed over. `process.stdout.write` only
 * queues what a pipe can't take yet, and the CLI exits right after its command: a reader that started late (`| jq` on
 * a busy machine) got the first 64 KB of a Clay answer and exit code 0 (ORCHID-755). Bun runs that write's callback
 * before the bytes have left, so waiting for it doesn't help. A reader that has gone (`| head -1`) ends the write.
 */
export function writeWhole(fd: 1 | 2, text: string): void {
  const bytes = Buffer.from(text, "utf8");
  for (let at = 0; at < bytes.length; ) {
    try {
      at += writeSync(fd, bytes, at);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EPIPE") return;
      if (code !== "EAGAIN") throw e;
      Bun.sleepSync(5);
    }
  }
}

/** Prints a Clay call's own output as Clay wrote it. */
export function printRaw(r: { stdout: string; stderr: string }): void {
  if (r.stdout) writeWhole(1, r.stdout);
  if (r.stderr) writeWhole(2, r.stderr);
}
