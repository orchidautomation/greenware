import { spawnSync } from "node:child_process";
import { isatty } from "node:tty";

/** Run a stty line on this process's terminal. Not stopped itself, also where a window runs in the background of its shell. */
function stty(line: string): string | null {
  const r = spawnSync("sh", ["-c", `trap '' TTOU TSTP; ${line}`], { cwd: "/", stdio: ["inherit", "pipe", "ignore"], encoding: "utf8", timeout: 5000 });
  return r.status === 0 ? r.stdout.trim() : null;
}

/**
 * Keep Ctrl-Z from pausing a window that drives a play (ORCHID-781): nothing would run the play, with nobody to say so. The
 * key is off in its terminal while the window runs. A handler alone isn't enough: the terminal pauses every process in the
 * window, and gw would wait forever for a `herdr` it had just asked something. The handler is for a pause that comes
 * another way. Returns what gives the key back; a shell whose program was killed does that itself.
 */
export function noSuspend(): () => void {
  const goOn = () => void process.kill(0, "SIGCONT");
  process.on("SIGTSTP", goOn);
  // Ctrl-Y too, where the terminal has it (macOS).
  const was = isatty(0) ? stty("stty -g && stty susp undef && { stty dsusp undef 2>/dev/null || :; }") : null;
  return () => {
    process.off("SIGTSTP", goOn);
    if (was && /^[\w:=,-]+$/.test(was)) stty(`stty '${was}'`);
  };
}
