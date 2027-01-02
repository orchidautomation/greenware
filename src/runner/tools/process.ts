import { spawn } from "node:child_process";
import { signalGroup } from "../../core/lease.ts";
import { clip } from "./text.ts";

export interface ProcessResult {
  /** The exit code, or null when a signal ended the process. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** Output went past the limit, and the rest was dropped. */
  cut: boolean;
  /** The signal aborted before the process finished. */
  cancelled: boolean;
}

/**
 * Runs a program from an argument list (never a shell) with exactly `env`, in its own process group so that a cancel
 * also stops whatever it started: SIGTERM, then SIGKILL after `graceMs`.
 */
export function runProcess(o: {
  command: readonly string[];
  cwd: string;
  env: Record<string, string>;
  signal: AbortSignal;
  graceMs: number;
  maxOutput: number;
  input?: string;
}): Promise<ProcessResult> {
  return new Promise((resolvePromise, reject) => {
    const [program, ...args] = o.command;
    if (!program) throw new Error("no program to run");
    const child = spawn(program, args, { cwd: o.cwd, env: o.env, shell: false, detached: true, stdio: ["pipe", "pipe", "pipe"] });
    const group = child.pid;
    const result: ProcessResult = { code: null, stdout: "", stderr: "", cut: false, cancelled: false };
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = () => {
      result.cancelled = true;
      if (!group) return;
      signalGroup(group, o.graceMs > 0 ? "SIGTERM" : "SIGKILL");
      if (o.graceMs > 0) killTimer = setTimeout(() => signalGroup(group, "SIGKILL"), o.graceMs);
    };
    // The process has its own group, so if gw exits first nothing else would stop it.
    const onExit = () => {
      if (group) signalGroup(group, o.graceMs > 0 ? "SIGTERM" : "SIGKILL");
    };
    const settle = () => {
      clearTimeout(killTimer);
      o.signal.removeEventListener("abort", stop);
      process.off("exit", onExit);
    };
    process.on("exit", onExit);
    if (o.signal.aborted) stop();
    else o.signal.addEventListener("abort", stop, { once: true });

    for (const stream of ["stdout", "stderr"] as const) {
      child[stream].setEncoding("utf8");
      child[stream].on("data", (chunk: string) => {
        const text = result[stream] + chunk;
        if (text.length > o.maxOutput) result.cut = true;
        result[stream] = clip(text, o.maxOutput);
      });
    }
    child.on("error", (e) => {
      settle();
      reject(e);
    });
    child.on("exit", () => {
      // Anything it left running would keep the output open, and this call waiting.
      if (group) signalGroup(group, "SIGKILL", true);
    });
    child.on("close", (code) => {
      settle();
      resolvePromise({ ...result, code });
    });
    child.stdin.on("error", () => {
      /* it exited before reading its input; the exit code says why */
    });
    child.stdin.end(o.input ?? "");
  });
}
