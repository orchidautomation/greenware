import { type ClayCallOptions, type ClayCallResult, clayx, clayxReads } from "../clay/clayx.ts";
import { clayPassing } from "./passing.ts";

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
/** So many reads without an answer, one after another, and Clay is down: the others aren't asked again. */
const DOWN_AFTER = 3;
/** The longest wait before asking again, whatever Clay asks for. */
const WAIT_MOST = 5_000;
/** A read that may well be answered the next time: a server error, a limit, the network. Never a refusal, a login or a plan. */
const mayPass = (r: ClayCallResult): boolean => r.exitCode === 1 || ["server", "rate_limit", "network"].includes(clayPassing(r)?.kind ?? "");
const isCount = (args: readonly string[]) => args.includes("search-count");

/**
 * One look at a client's Clay (ORCHID-746): says how far it is, asks nothing twice, and has at most two counts under way.
 * A read that failed is asked once more, with nothing else under way: live Clay gave a server error to one in a hundred of
 * four at a time. What fails twice is unread for the whole look, and is never a number.
 */
export class Reads {
  private readonly kept = new Map<string, ClayCallResult>();
  private readonly failed = new Map<string, ClayCallResult>();
  private inARow = 0;
  private step: ReadProgress | null = null;
  /** What each saved audience with a large filter asks now, by its id: only then does its id say the same. */
  readonly saved = new Map<string, string>();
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
  /** The second and last answer to a read. */
  private last(args: readonly string[], r: ClayCallResult): ClayCallResult {
    this.inARow = mayPass(r) ? this.inARow + 1 : 0;
    if (mayPass(r)) this.failed.set(args.join("\0"), r);
    return this.keep(args, r);
  }

  /** One read, waited for. */
  one(args: string[], o: ClayCallOptions): ClayCallResult {
    const had = this.kept.get(args.join("\0")) ?? this.failed.get(args.join("\0"));
    if (had) return had;
    // Nothing else runs while it waits, so how far it is, is said before.
    if (this.step) this.tell?.({ ...this.step });
    let r = this.keep(args, clayx(args, o));
    if (mayPass(r) && this.inARow < DOWN_AFTER) r = this.last(args, clayx(args, o));
    this.did();
    return r;
  }

  /** Many reads, in the order they were given. */
  async all(calls: string[][], o: ClayCallOptions, what: string): Promise<ClayCallResult[]> {
    const wanted = calls.filter((c) => !this.kept.has(c.join("\0")) && !this.failed.has(c.join("\0")));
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
    const again = wanted.filter((c) => mayPass(out.get(c.join("\0"))!));
    if (again.length && this.inARow < DOWN_AFTER) this.begin(`Asking again for what Clay didn't answer`, again.length);
    for (const args of again) {
      if (this.inARow >= DOWN_AFTER) break;
      const wait = clayPassing(out.get(args.join("\0"))!)?.retryAfterMs;
      if (wait) await Bun.sleep(Math.min(wait, WAIT_MOST));
      out.set(args.join("\0"), this.last(args, (await clayxReads([args], o))[0]!));
      this.did();
    }
    return calls.map((c) => this.kept.get(c.join("\0")) ?? out.get(c.join("\0")) ?? this.failed.get(c.join("\0"))!);
  }
}
