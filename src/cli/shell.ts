import { quoted, shellArg } from "../core/printable.ts";
import { secretKinds } from "../core/secrets.ts";

/** `gw …` as it must be typed to run with exactly these arguments. A password or key in one is left out, never printed. */
export function gwCommand(args: readonly string[]): string {
  return ["gw", ...args.map((a) => (secretKinds(a).length ? '"…"' : shellArg(a)))].join(" ");
}

/** `gw idea acme "<idea>"`, the idea quoted so the shell passes on every character of it. */
export function ideaCommandLine(client: string, idea: string): string {
  return `gw idea ${client} ${quoted(idea)}`;
}
