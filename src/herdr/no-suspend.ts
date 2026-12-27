import { spawn } from "node:child_process";

/**
 * Sends SIGCONT to its own process group each time the terminal pauses it, until its input ends. `wait` and not `read`:
 * only that runs a trap right away in every sh (macOS has bash 3.2). Ctrl-C and a closed terminal are gw's to act on.
 */
const GO_ON = `trap '' INT QUIT TERM HUP; trap 'kill -CONT 0' TSTP; exec 3<&0; cat <&3 >/dev/null & while kill -0 $! 2>/dev/null; do wait $!; done`;

/**
 * Keep Ctrl-Z from pausing a window that drives a play (ORCHID-781): nothing would run the play, with nobody to say so. The
 * terminal pauses every process in the window. With a handler gw itself goes on, but one it started doesn't, and gw would
 * wait forever for a `herdr` it had just asked something. So a small helper in the same window lets them all go on, also
 * while gw waits. It ends with gw, however gw ends (its input closes), and the terminal's settings are never touched: a
 * shell gets back what it had, also after `kill -9`. Returns what ends it.
 */
export function noSuspend(): () => void {
  const goOn = () => void process.kill(0, "SIGCONT");
  process.on("SIGTSTP", goOn);
  const helper = spawn("sh", ["-c", GO_ON], { cwd: "/", stdio: ["pipe", "ignore", "ignore"] });
  helper.on("error", () => {}); // no sh: gw's own handler is there
  helper.unref();
  return () => {
    process.off("SIGTSTP", goOn);
    helper.stdin?.destroy();
  };
}
