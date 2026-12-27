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

/**
 * What one `workflows actions test` cost, by the accounting in its own answer. Null when it doesn't say. The balance can't
 * say it: everything else in the workspace moves that too.
 */
export function ownCost(a: Answer): { data: number; action: number } | null {
  if (a.exitCode !== 0) return null;
  const { upfrontCreditUsage, additionalCreditUsage, actionExecutionsUsed: action, isRefunded } = obj(obj(a.json).metadata);
  if (isRefunded === true) return { data: 0, action: 0 };
  const number = (v: unknown) => (typeof v === "number" ? v : 0);
  const upfront = obj(upfrontCreditUsage).totalCost;
  const cost = { data: number(upfront) + number(obj(additionalCreditUsage).totalCost), action: number(action) };
  // Without the upfront figure, nothing else in it can say that a query was free.
  return typeof upfront === "number" || cost.data > 0 || cost.action > 0 ? cost : null;
}

/** How often the balance is read while nothing runs. */
export interface Idle {
  /** So many more times before the first command, and after the last. */
  reads: number;
  every: number;
}
export const IDLE: Idle = { reads: 3, every: 20_000 };
const READ = ["credits", "balance"];

/** The falls between one reading and the next. What came in at another moment doesn't hide them. */
function fallen(readings: readonly (Credits | null)[]): { data: number; action: number } | null {
  const sum = { data: 0, action: 0 };
  const known = readings.filter((r) => r !== null);
  known.slice(1).forEach((r, i) => {
    sum.data += Math.max(0, known[i]!.data - r.data);
    sum.action += Math.max(0, (known[i]!.action ?? 0) - (r.action ?? known[i]!.action ?? 0));
  });
  return sum.data || sum.action ? sum : null;
}

/** Reads it a few more times before anything is sent. The last answer is what the run is compared with. */
export async function idleBefore(clay: Clay, first: Answer, idle: Idle): Promise<Answer[]> {
  const answers = [first];
  if (idle.reads) clay.io.say(`\n  Whether this workspace spends on its own: the balance is read ${idle.reads} more times while nothing runs, ${Math.round((idle.reads * idle.every) / 1000)} seconds in all.`);
  for (let i = 0; i < idle.reads; i++) {
    await Bun.sleep(idle.every);
    answers.push(clay.run([], READ));
  }
  return answers;
}

const COMMAND = "bun scripts/release-checks.ts b --client <client>";

/** What the runs of one commit say together. `ids`: every other check of Part B, which must have run in `workspace`. */
export function verdictOf(all: readonly BalanceRun[], ids: readonly string[], workspace?: string): Outcome {
  const elsewhere = (of: readonly BalanceRun[]) => (of.every((r) => r.workspace !== workspace) ? ", for the other client it was in" : "");
  const sum = (of: readonly BalanceRun[], what: (r: BalanceRun) => number) => of.reduce((n, r) => n + Math.max(0, what(r)), 0);
  const fall = (of: readonly BalanceRun[]) => `${sum(of, (r) => r.spent?.data ?? 0)} data and ${sum(of, (r) => r.spent?.action ?? 0)} action credits`;
  /** What Clay's answers say of the queries' cost, when it isn't what fails B10. */
  const own = (of: readonly BalanceRun[]) => {
    const [queries, silent] = [sum(of, (r) => r.own?.queries ?? 0), sum(of, (r) => r.own?.silent ?? 0)];
    return !queries ? "" : silent ? ` Clay's answers to ${silent} of ${queries} Salesforce queries don't say what they cost.` : ` By Clay's own answers the ${queries} Salesforce queries cost nothing.`;
  };
  // Clay's own word on a command's cost is the only thing that makes it a failure, wherever it ran.
  const paid = all.filter((r) => r.own && (r.own.data > 0 || r.own.action > 0));
  if (paid.length) {
    return { verdict: "fail", why: `Clay charged ${sum(paid, (r) => r.own!.data)} data and ${sum(paid, (r) => r.own!.action)} action credits for Salesforce queries of Part B on this commit, by its own answers to them. Say no to those queries from now on, and hand the results over as they are.` };
  }
  // Where the balance also falls while nothing runs, no fall and no quiet run says anything about a check.
  const spends = (of?: string) => all.some((r) => r.idle && r.workspace === of);
  const runs = all.filter((r) => !spends(r.workspace));
  if (spends(workspace)) {
    const here = all.filter((r) => r.workspace === workspace);
    const idle = here.filter((r) => r.idle);
    const during = here.some((r) => r.spent && (r.spent.data > 0 || (r.spent.action ?? 0) > 0));
    const late = idle.every((r) => r.idle!.after) ? " It fell only after the last command, so it could also be what a check cost, booked late." : "";
    return { verdict: "couldn't tell", why: `This workspace spends on its own, so this can't be told here: the balance fell by ${sum(idle, (r) => r.idle!.data)} data and ${sum(idle, (r) => r.idle!.action)} action credits while nothing ran${during ? `, and by ${fall(here)} while the checks ran` : ""}.${late}${own(here)} Only a client whose workspace runs nothing by itself can settle it: ${COMMAND}` };
  }
  // A short look at an idle workspace proves nothing: a busy one spends in bursts, with quiet minutes in between.
  const fell = runs.filter((r) => r.spent && (r.spent.data > 0 || (r.spent.action ?? 0) > 0));
  if (fell.length) {
    return { verdict: "couldn't tell", why: `The balance fell by ${fall(fell)} during ${fell.length === 1 ? "a run" : `${fell.length} runs`} of Part B on this commit, and it doesn't say by what: a workspace with live workflows also spends on its own, in bursts with quiet minutes in between.${own(fell)} So whether a check cost anything can't be told, and this is no pass. Run all of Part B once more${elsewhere(fell)}: ${COMMAND}. If it falls again, leave it so and hand the results over as they are.` };
  }
  const unknown = runs.find((r) => !r.spent);
  if (unknown) return { verdict: "couldn't tell", why: `${unknown.open ?? "A run of Part B on this commit never reached its end"}, so whether it spent anything is unknown. Run all of Part B again${elsewhere([unknown])}: ${COMMAND}` };
  const missing = ids.filter((id) => !runs.some((r) => r.workspace === workspace && r.checks.includes(id)));
  if (missing.length) return { verdict: "couldn't tell", why: `Nothing was spent by what ran, but B10 can't speak for ${missing.join(", ")}: on this commit and for this client ${missing.length === 1 ? "it" : "they"} didn't send what ${missing.length === 1 ? "it asks" : "they ask"}, or Clay left a command without an answer. If you said no because a query isn't free, or a check always ends in an error, this is the right ending: leave it so. Otherwise run all of Part B again: ${COMMAND}` };
  if (runs.some((r) => r.spent!.action === null)) return { verdict: "couldn't tell", why: "Nothing was spent. This plan shows no separate action credits." };
  return { verdict: "pass", why: `Nothing was spent. Data and action credits are reported apart.${own(runs)}${all.length > runs.length ? " What ran in another client's workspace isn't counted: that one spends on its own." : ""}` };
}

/** One run of Part B: its balance at the start, and what that says at the end. */
export class Balance {
  private readonly run: BalanceRun;
  private readonly sends: number;
  private listed = false;
  private closed = false;
  /** Read after the last command: the first of them ends the run, the others were read while nothing ran. */
  private readonly after: Answer[] = [];
  private readonly ranLast: Ran[] = [];

  /** `before`: every reading made before the first command. */
  constructor(private readonly rec: Recorder, private readonly clay: Clay, private readonly check: Check, private readonly ids: readonly string[], private readonly before: readonly Answer[]) {
    this.run = { commit: rec.commit, at: new Date().toISOString(), ...(rec.workspace ? { workspace: rec.workspace } : {}), checks: [], spent: null };
    this.sends = clay.sends;
    clay.answered = (args, a) => this.heard(args, a);
  }

  /** Before the first command is sent, this run is on the list as one without an end: a run that is killed never leaves a pass. */
  open(): void {
    if (this.listed) return;
    this.listed = true;
    this.rec.ahead(this.check, this.says(this.save(false)));
  }

  /** Clay's own word on what a query cost. A charge is written down at once, so a run that is killed keeps it. */
  private heard(args: readonly string[], a: Answer): void {
    if (args.slice(0, 3).join(" ") !== "workflows actions test") return;
    const cost = ownCost(a);
    const own = (this.run.own ??= { queries: 0, silent: 0, data: 0, action: 0 });
    own.queries++;
    if (!cost) own.silent++;
    else {
      own.data += Math.max(0, cost.data);
      own.action += Math.max(0, cost.action);
      if (cost.data > 0 || cost.action > 0) this.rec.ahead(this.check, this.says(this.save(false)));
    }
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

  /** After the last command, with nothing running: reads the balance, then a few times more until it falls. */
  async settle(idle: Idle): Promise<void> {
    const { clay } = this;
    if (this.closed || clay.sends === this.sends || !idle.reads) return;
    if (clay.whoami().id !== clay.workspace) return;
    const read = () => void this.after.push(clay.run(this.ranLast, READ));
    clay.io.say("\n  The balance after the last command, and again while nothing runs:");
    read();
    for (let i = 0; !this.idle() && i < idle.reads; i++) {
      await Bun.sleep(idle.every);
      if (this.closed) return;
      read();
    }
  }

  private idle(): BalanceRun["idle"] {
    const [before, after] = [fallen(this.before.map(credits)), fallen(this.after.map(credits))];
    if (!before) return after ? { ...after, after: true } : undefined;
    return { data: before.data + (after?.data ?? 0), action: before.action + (after?.action ?? 0) };
  }

  /** Compares the balance with the one before, and reads it if `settle` didn't. Also after a stop or Ctrl-C, and once only. */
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
    const ran = this.ranLast;
    const idle = this.idle();
    if (idle) this.run.idle = idle;
    try {
      if (clay.whoami().id !== clay.workspace) this.run.open = "The login opened another workspace at the end of a run of Part B";
      else this.compare(credits(this.before.at(-1)), credits(this.after[0] ?? clay.run(ran, READ)));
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
