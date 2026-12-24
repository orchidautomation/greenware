import { quoted, shellArg } from "../core/printable.ts";
import { findSecrets, hideSecrets, NOT_A_SECRET } from "../core/secrets.ts";

/**
 * `gw …` as it must be typed to run with exactly these arguments. A password or key is left out, never printed, and the
 * arguments are read together: in `password: …` typed without quotes, no word alone looks like one.
 */
export function gwCommand(args: readonly string[]): string {
  return ["gw", ...hideSecrets(args).map((a) => (a === null ? '"…"' : shellArg(a)))].join(" ");
}

/** `gw idea acme "<idea>"`, the idea quoted so the shell passes on every character of it. One that may hold a secret is not repeated. */
export function ideaCommandLine(client: string, idea: string): string {
  return findSecrets(idea).length ? `gw idea ${client} - ${NOT_A_SECRET}` : `gw idea ${client} ${quoted(idea)}`;
}
