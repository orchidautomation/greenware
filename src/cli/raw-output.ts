import { fstatSync, statSync, writeSync } from "node:fs";

/** The streams a write failed on: a reader that has gone, a full disk, a closed terminal. */
const lost = new Set<1 | 2>();

/** Hands every byte over, and says whether it could. A reader that has gone (`| head -1`) ends the write. */
function hand(fd: 1 | 2, text: string): boolean {
  const bytes = Buffer.from(text, "utf8");
  for (let at = 0; at < bytes.length; ) {
    try {
      at += writeSync(fd, bytes, at);
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== "EAGAIN") {
        lost.add(fd);
        if (code === "EPIPE") return false;
        throw e;
      }
      Bun.sleepSync(5);
    }
  }
  return true;
}

/**
 * Writes `text` to a file descriptor and returns once every byte has been handed over. `process.stdout.write` only
 * queues what a pipe can't take yet, and the CLI exits right after its command: a reader that started late (`| jq` on
 * a busy machine) got the first 64 KB of a Clay answer and exit code 0 (ORCHID-755). Bun runs that write's callback
 * before the bytes have left, so waiting for it doesn't help. A reader that has gone (`| head -1`) ends the write.
 */
export function writeWhole(fd: 1 | 2, text: string): void {
  hand(fd, text);
}

/** console.log and console.error for one line, which never say that a write failed. This remembers it for `wasRead`. */
export function printLine(fd: 1 | 2, line: string): void {
  try {
    hand(fd, `${line}\n`);
  } catch {
    // As console.log has it: a command isn't stopped by what it can't print.
  }
}

/** Whether what was printed on this stream can have reached a person: every write went through, and it isn't thrown away (`>/dev/null`, or closed, which Bun opens as that). */
export function wasRead(fd: 1 | 2): boolean {
  if (lost.has(fd)) return false;
  try {
    const [out, nowhere] = [fstatSync(fd), statSync("/dev/null")];
    return !(out.isCharacterDevice() && out.rdev === nowhere.rdev);
  } catch {
    return false;
  }
}

/** Prints a Clay call's own output as Clay wrote it. */
export function printRaw(r: { stdout: string; stderr: string }): void {
  if (r.stdout) writeWhole(1, r.stdout);
  if (r.stderr) writeWhole(2, r.stderr);
}
