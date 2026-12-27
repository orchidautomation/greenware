import { type ClayCallOptions, type ClayCallResult, clayx, clayxReads } from "../clay/clayx.ts";
import { readBack, readingPart, readsAsked } from "./reading-progress.ts";

/**
 * One look at a client's Clay (ORCHID-746): asks nothing twice, whatever the answer. How many go out at once, what is asked
 * again and what is refused are `clayxReads`' own; a read that failed after that is unread for the whole look, never a number.
 */
export class Reads {
  private readonly answers = new Map<string, ClayCallResult>();
  /** What each saved audience with a large filter asks now, by its id: only then does its id say the same. */
  readonly saved = new Map<string, string>();

  /** One read, waited for. */
  one(args: string[], o: ClayCallOptions): ClayCallResult {
    const key = args.join("\0");
    const had = this.answers.get(key);
    if (had) return had;
    readsAsked(1);
    const r = clayx(args, o);
    readBack();
    this.answers.set(key, r);
    return r;
  }

  /** Many reads, in the order they were given. `title`: what they are, in a person's words, while they are read. */
  async all(calls: string[][], o: ClayCallOptions, title?: string): Promise<ClayCallResult[]> {
    const wanted = [...new Map(calls.map((c) => [c.join("\0"), c])).entries()].filter(([key]) => !this.answers.has(key));
    if (wanted.length) {
      const done = title ? readingPart(title) : undefined;
      try {
        const got = await clayxReads(wanted.map(([, c]) => c), o);
        wanted.forEach(([key], i) => this.answers.set(key, got[i]!));
      } finally {
        done?.();
      }
    }
    return calls.map((c) => this.answers.get(c.join("\0"))!);
  }

  /** What was read whole, and what an earlier look that was stopped had read. */
  kept(keys: readonly string[][]): Array<[string[], ClayCallResult]> {
    return keys.flatMap((c) => (this.answers.get(c.join("\0"))?.exitCode === 0 ? [[c, this.answers.get(c.join("\0"))!] as [string[], ClayCallResult]] : []));
  }
  know(args: readonly string[], r: ClayCallResult): void {
    this.answers.set(args.join("\0"), r);
  }
}
