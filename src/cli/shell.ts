import { quoted, shellArg } from "../core/printable.ts";
import { type CommandSpec, PROSE } from "./args.ts";
import { findSecrets, hideSecrets, NOT_A_SECRET } from "../core/secrets.ts";

/**
 * `gw …` as it must be typed to run with exactly these arguments. A password or key is left out, never printed, and the
 * arguments are read together: in `password: …` typed without quotes, no word alone looks like one. What is left out is a
 * `<…>` blank, which gw takes for no answer, so the line can't run as it is.
 */
export function gwCommand(args: readonly string[]): string {
  return ["gw", ...hideSecrets(args).filter((a, i, all) => a !== null || all[i - 1] !== null).map((a) => (a === null ? '"<the same words>"' : shellArg(a)))].join(" ");
}

/** What gw itself knows of a refused command, so what can be printed of it. */
export interface KnownArgs {
  /** The play or client the command is for. */
  subject: string;
  /** Question ids, gates and stages: the only other arguments shown as typed. */
  others?: readonly string[];
}

/**
 * The command a person typed, less every word of theirs, with the flag that says they hold no secret. A text in it was
 * refused, so nothing is looked at again to decide what may be printed: only the command, its flags' names and what gw
 * knows (`known`) are, and each other argument is a `<the same …>` blank, which gw takes for no answer.
 */
export function sameWordsAgain(command: string, spec: CommandSpec, args: readonly string[], known: KnownArgs): string {
  const out: string[] = [];
  const free = spec.rest ? spec.positionals.length - 1 : Infinity;
  const blank = (name: string) => `"<the same ${name}>"`;
  const shown = (typed: string, name: string) => known.others?.find((k) => k.toLowerCase() === typed.toLowerCase()) ?? blank(name);
  let n = 0;
  const positional = (typed: string) => {
    const i = n++;
    if (i > free) return; // more of the same words
    out.push(i === 0 ? known.subject : i === free ? blank("words") : shown(typed, (spec.positionals[i] ?? "words").replace(/[<>]/g, "")));
  };
  let end = -1;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    const [, name = "", value] = (end < 0 && /^--([A-Za-z0-9][\w-]*)(=[^]*)?$/.exec(a)) || [];
    if (end < 0 && a === "--") end = out.push("--") - 1;
    else if (spec.boolean?.includes(name)) out.push(`--${name}`);
    else if ([spec.value, spec.int, spec.repeatable].some((x) => x?.includes(name))) {
      const typed = value === undefined ? args[++i] ?? "" : value.slice(1);
      out.push(`--${name}`, PROSE.has(name) ? blank("words") : shown(typed, name));
    } else positional(a);
  }
  out.splice(end < 0 ? out.length : end, 0, NOT_A_SECRET);
  return ["gw", command, ...out].join(" ");
}

/** `gw idea acme "<idea>"`, the idea quoted so the shell passes on every character of it. One that may hold a secret is not repeated. */
export function ideaCommandLine(client: string, idea: string): string {
  return findSecrets(idea).length ? `gw idea ${client} - ${NOT_A_SECRET}` : `gw idea ${client} ${quoted(idea)}`;
}
