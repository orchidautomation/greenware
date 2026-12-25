import { isatty } from "node:tty";

/**
 * Whether the terminal this window drew on has closed (ORCHID-742). Closing one usually ends the process with a
 * SIGHUP, but not one that ignores it (nohup, some terminals and multiplexers), and an idle window writes nothing,
 * so no failed write tells it either. Always false for a process that never had a terminal.
 */
const started = isatty(1);
export const terminalGone = (): boolean => started && !isatty(1);
