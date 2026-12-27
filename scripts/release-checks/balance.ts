/** B10: whether Part B spent anything. It speaks for every run of Part B on this commit, so no later run hides a fall. */
import { type Answer, type Clay, obj } from "./clay.ts";
import type { BalanceRun, Check, Outcome, Ran, Recorder } from "./record.ts";

interface Credits {
  data: number;
  action: number | null;
}
const credits = (a: Answer | undefined): Credits | null => {
  if (a?.exitCode !== 0) return null;
  const { balance, actionExecutionBalance: action } = obj(a.json);
  return typeof balance === "number" ? { data: balance, action: typeof action === "number" ? action : null } : null;
};

const COMMAND = "bun scripts/release-checks.ts b --client <client>";

/** What the runs of one commit say together. `ids`: every other check of Part B, which must have run in `workspace`. */
export function verdictOf(runs: readonly BalanceRun[], ids: readonly string[], workspace?: string): Outcome {
  const elsewhere = (of: readonly BalanceRun[]) => (of.every((r) => r.workspace !== workspace) ? ", for the other client it was in" : "");
  const fell = runs.filter((r) => r.spent && (r.spent.data > 0 || (r.spent.action ?? 0) > 0));
  if (fell.length) {
    const sum = (of: (r: BalanceRun) => number) => fell.reduce((n, r) => n + Math.max(0, of(r)), 0);
    return { verdict: "fail", why: `The balance fell by ${sum((r) => r.spent!.data)} data and ${sum((r) => r.spent!.action ?? 0)} action credits during ${fell.length === 1 ? "a run" : `${fell.length} runs`} of Part B on this commit. A check may cost credits, or someone else used this workspace at the same time. To tell, run all of Part B once more at a quiet moment${elsewhere(fell)}: ${COMMAND}. If it falls again, stop there and hand the results over as they are.` };
  }
  const unknown = runs.find((r) => !r.spent);
  if (unknown) return { verdict: "couldn't tell", why: `${unknown.open ?? "A run of Part B on this commit never reached its end"}, so whether it spent anything is unknown. Run all of Part B again${elsewhere([unknown])}: ${COMMAND}` };
  const missing = ids.filter((id) => !runs.some((r) => r.workspace === workspace && r.checks.includes(id)));
  if (missing.length) return { verdict: "couldn't tell", why: `Nothing was spent by what ran, but B10 can't speak for ${missing.join(", ")}: on this commit and for this client ${missing.length === 1 ? "it" : "they"} didn't send what ${missing.length === 1 ? "it asks" : "they ask"}, or Clay left a command without an answer. If you said no because a query isn't free, or a check always ends in an error, this is the right ending: leave it so. Otherwise run all of Part B again: ${COMMAND}` };
  if (runs.some((r) => r.spent!.action === null)) return { verdict: "couldn't tell", why: "Nothing was spent. This plan shows no separate action credits." };
  return { verdict: "pass", why: "Nothing was spent. Data and action credits are reported apart." };
}

/** One run of Part B: its balance at the start, and what that says at the end. */
export class Balance {
  private readonly run: BalanceRun;
  private readonly sends: number;
  private listed = false;
  private closed = false;

  constructor(private readonly rec: Recorder, private readonly clay: Clay, private readonly check: Check, private readonly ids: readonly string[], private readonly before: Answer) {
    this.run = { commit: rec.commit, at: new Date().toISOString(), ...(rec.workspace ? { workspace: rec.workspace } : {}), checks: [], spent: null };
    this.sends = clay.sends;
  }

  /** Before the first command is sent, this run is on the list as one without an end: a run that is killed never leaves a pass. */
  open(): void {
    if (this.listed) return;
    this.listed = true;
    this.rec.ahead(this.check, this.says(this.save(false)));
  }

  /** A check that sent what it asks, with an answer to everything. */
  ran(id: string): void {
    this.run.checks.push(id);
  }

  private says(runs: readonly BalanceRun[]): Outcome {
    return verdictOf(runs, this.ids, this.rec.workspace);
  }

  /**
   * `whole`: a run of every check in one go says it all anew, for its own workspace. Any other only adds to what is known.
   * Runs whose commit git didn't know may be of any commit, so they don't add up.
   */
  private save(whole: boolean): BalanceRun[] {
    const { commit, at, workspace } = this.run;
    return this.rec.balance((runs) => [...runs.filter((r) => r.commit !== commit || (commit && (r.workspace !== workspace || (!whole && r.at !== at)))), this.run]);
  }

  /** Reads the balance again. Also after a stop or Ctrl-C, and once only. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    const { rec, clay, check } = this;
    clay.io.say(`\n── ${check.id}  ${check.title}`);
    if (clay.sends === this.sends) {
      // A fall stays one, also when this run is for another client.
      const known = this.says(rec.commit ? rec.balance((runs) => runs) : []);
      rec.skip(check, { ...(known.verdict === "fail" ? known : { verdict: "couldn't tell", why: "Not run: B10 compares the balance before and after the other checks, and none of them sent anything." }), ran: [], seconds: 0 });
      return;
    }
    const ran: Ran[] = [];
    try {
      if (clay.whoami().id !== clay.workspace) this.run.open = "The login opened another workspace at the end of a run of Part B";
      else this.compare(credits(this.before), credits(clay.run(ran, ["credits", "balance"])));
    } catch (e) {
      clay.io.say(`  ${e instanceof Error ? e.message : String(e)}`);
      this.run.open = "Clay didn't give the balance at the end of a run of Part B";
    }
    const runs = this.save(!!this.run.spent && this.ids.every((id) => this.run.checks.includes(id)));
    rec.keep(check, { ...this.says(runs), ran, seconds: 0 });
  }

  private compare(was: Credits | null, is: Credits | null): void {
    if (!was || !is || (was.action === null) !== (is.action === null)) {
      this.run.open = "Clay didn't give the balance both before and after a run of Part B";
      return;
    }
    const spent = { data: was.data - is.data, action: was.action === null ? null : was.action - is.action! };
    const moved = [spent.data, spent.action ?? 0];
    // Credits that came in hide what went out.
    if (moved.some((n) => n < 0) && !moved.some((n) => n > 0)) this.run.open = "The balance rose during a run of Part B";
    else this.run.spent = spent;
  }
}
