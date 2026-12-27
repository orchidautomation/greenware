import { type ClayCallOptions, type ClayCallResult, clayx, clayxReads } from "../clay/clayx.ts";

/** How far a long read of a client's Clay is. `of` is missing while nobody can know how many there will be. */
export interface ReadProgress {
  what: string;
  done: number;
  of?: number;
}
export type Tell = (now: ReadProgress) => void;

/** Live Clay answered five counts over every person at once with an error on all five, and it takes two. */
const COUNTS_AT_ONCE = 2;
const AT_ONCE = 4;
const isCount = (args: readonly string[]) => args.includes("search-count");

/**
 * One look at a client's Clay (ORCHID-746): says how far it is, asks nothing twice, and has at most two counts under way.
 * Only an answer is kept. A read that failed is asked again by whoever needs it next, and is never a number.
 */
export class Reads {
  private readonly kept = new Map<string, ClayCallResult>();
  private step: ReadProgress | null = null;
  constructor(private readonly tell?: Tell) {}

  /** What the reads from here on are for. */
  begin(what: string, of?: number): void {
    this.step = { what, done: 0, ...(of === undefined ? {} : { of }) };
    this.tell?.({ ...this.step });
  }
  private did(): void {
    if (!this.step) return;
    this.step.done++;
    this.tell?.({ ...this.step });
  }
  private keep(args: readonly string[], r: ClayCallResult): ClayCallResult {
    if (r.exitCode === 0) this.kept.set(args.join("\0"), r);
    return r;
  }

  /** One read, waited for. */
  one(args: string[], o: ClayCallOptions): ClayCallResult {
    const had = this.kept.get(args.join("\0"));
    if (had) return had;
    const r = this.keep(args, clayx(args, o));
    this.did();
    return r;
  }

  /** Many reads, in the order they were given. */
  async all(calls: string[][], o: ClayCallOptions, what: string): Promise<ClayCallResult[]> {
    const wanted = calls.filter((c) => !this.kept.has(c.join("\0")));
    const out = new Map<string, ClayCallResult>();
    if (wanted.length) this.begin(what, wanted.length);
    const [counts, others] = [wanted.filter(isCount), wanted.filter((c) => !isCount(c))];
    const worker = async (mayCount: boolean) => {
      for (let args = (mayCount ? counts.shift() : undefined) ?? others.shift(); args; args = (mayCount ? counts.shift() : undefined) ?? others.shift()) {
        out.set(args.join("\0"), this.keep(args, (await clayxReads([args], o))[0]!));
        this.did();
      }
    };
    await Promise.all(Array.from({ length: AT_ONCE }, (_, i) => worker(i < COUNTS_AT_ONCE)));
    return calls.map((c) => this.kept.get(c.join("\0")) ?? out.get(c.join("\0"))!);
  }
}
