/** Slips the command line can name exactly, because the factory shows what was meant (ORCHID-757). */
import { type Factory, findClient, findFactoryRoot, loadFactory } from "../core/factory.ts";
import { nextStep } from "../core/next.ts";
import { playDirs, refString } from "../core/play.ts";
import type { PlayState } from "../core/schemas.ts";
import { NOT_A_SECRET } from "../core/secrets.ts";
import { canVouch } from "../core/typed-flags.ts";
import { SPECS, UsageError } from "./args.ts";
import { statusPhrase } from "./decide.ts";
import { forReader } from "./next-words.ts";
import { gwCommand } from "./shell.ts";

/**
 * `gw answer acme la-2 Q1 x`: the play's two halves typed as two words. Refused with the command as it should be, when
 * that play exists. Call it before the arguments are parsed: most commands would only report an extra argument.
 */
export function refuseSplitRef(cmd: string, argv: readonly string[]): void {
  const words = SPECS[cmd] ? 0 : 1; // `todo done`, `herdr open`: the subcommand comes first
  const spec = SPECS[[cmd, ...argv.slice(0, words)].join(" ")];
  const [client, play] = argv.slice(words);
  if (spec?.positionals?.[0] !== "<client>/<play>" || !client || !play || /[/]|^-/.test(client) || /[/]|^-/.test(play)) return;
  let ref: string | undefined;
  try {
    const root = findFactoryRoot();
    const f = root ? loadFactory(root) : null;
    const id = f && findClient(f, client);
    const hit = f && id ? playDirs(f, id).find((r) => r.id === play.toLowerCase()) : undefined;
    ref = hit && refString(hit);
  } catch {
    return; // the command itself reports a factory it can't read
  }
  if (ref) throw new UsageError(`A play is written <client>/<play>, with a slash.\nnext: ${gwCommand([cmd, ...argv.slice(0, words), ref, ...argv.slice(words + 2)])}`);
}

/** `gw approve acme/la-01` with no --gate: names the gate the play is at and the same command with it. */
export function gateMissing(f: Factory, play: PlayState, cmd: string, argv: readonly string[]): UsageError {
  const ref = refString(play);
  const gate = play.status === "gate" ? (play.stage === "gate_a" ? "A" : play.stage === "gate_b" ? "B" : null) : null;
  if (gate) {
    const comment = cmd === "reject" && !argv.some((a) => /^--comment(=|$)/.test(a)) ? ' --comment "<what to change>"' : "";
    return new UsageError(`Missing --gate: ${ref} is at Gate ${gate}.\nnext: ${gwCommand([cmd, ...argv.filter((a) => a !== NOT_A_SECRET || canVouch(comment)), "--gate", gate])}${comment}`);
  }
  let step: string | null = null;
  try {
    const next = forReader(nextStep(f, play));
    step = next.when ? null : next.command;
  } catch {
    /* an unreadable artifact: gw show says which */
  }
  return new UsageError(`Missing --gate, but ${ref} isn't at a gate, so there is nothing to ${cmd}: it is ${statusPhrase(play)}.\nnext: ${step ?? `gw show ${ref}`}`);
}
