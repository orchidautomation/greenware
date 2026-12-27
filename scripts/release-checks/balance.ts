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

/** How often, and for how long, the balance is read while nothing runs. */
export interface Idle {
  /** So many more times before the first command, and after the last. */
  reads: number;
  every: number;
  /** After a run in which it fell it is read on for as long as that run took, but no longer than this. */
  most: number;
}
export const IDLE: Idle = { reads: 3, every: 20_000, most: 600_000 };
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
  // Where the balance also falls while nothing runs, no fall and no quiet run says anything about a check.
  const spends = (of?: string) => all.some((r) => r.idle && r.workspace === of);
  const runs = all.filter((r) => !spends(r.workspace));
  const fell = runs.filter((r) => r.spent && (r.spent.data > 0 || (r.spent.action ?? 0) > 0));
  if (fell.length) {
    return { verdict: "fail", why: `The balance fell by ${sum(fell, (r) => r.spent!.data)} data and ${sum(fell, (r) => r.spent!.action ?? 0)} action credits during ${fell.length === 1 ? "a run" : `${fell.length} runs`} of Part B on this commit. A check may cost credits, or someone else used this workspace at the same time. To tell, run all of Part B once more at a quiet moment${elsewhere(fell)}: ${COMMAND}. If it falls again, stop there and hand the results over as they are.` };
  }
  if (spends(workspace)) {
    const here = all.filter((r) => r.workspace === workspace);
    const idle = here.filter((r) => r.idle);
    const [data, action] = [sum(here, (r) => r.spent?.data ?? 0), sum(here, (r) => r.spent?.action ?? 0)];
    const late = idle.every((r) => r.idle!.after) ? " It fell only after the last command, so it could also be what a check cost, booked late." : "";
    return { verdict: "couldn't tell", why: `This workspace spends on its own, so this can't be told here: the balance fell by ${sum(idle, (r) => r.idle!.data)} data and ${sum(idle, (r) => r.idle!.action)} action credits while nothing ran${data || action ? `, and by ${data} data and ${action} action credits while the checks ran` : ""}.${late} Only a client whose workspace runs nothing by itself can settle it: ${COMMAND}` };
  }
  const unknown = runs.find((r) => !r.spent);
  if (unknown) return { verdict: "couldn't tell", why: `${unknown.open ?? "A run of Part B on this commit never reached its end"}, so whether it spent anything is unknown. Run all of Part B again${elsewhere([unknown])}: ${COMMAND}` };
  const missing = ids.filter((id) => !runs.some((r) => r.workspace === workspace && r.checks.includes(id)));
  if (missing.length) return { verdict: "couldn't tell", why: `Nothing was spent by what ran, but B10 can't speak for ${missing.join(", ")}: on this commit and for this client ${missing.length === 1 ? "it" : "they"} didn't send what ${missing.length === 1 ? "it asks" : "they ask"}, or Clay left a command without an answer. If you said no because a query isn't free, or a check always ends in an error, this is the right ending: leave it so. Otherwise run all of Part B again: ${COMMAND}` };
  if (runs.some((r) => r.spent!.action === null)) return { verdict: "couldn't tell", why: "Nothing was spent. This plan shows no separate action credits." };
  return { verdict: "pass", why: `Nothing was spent. Data and action credits are reported apart.${all.length > runs.length ? " What ran in another client's workspace isn't counted: that one spends on its own." : ""}` };
}

/** One run of Part B: its balance at the start, and what that says at the end. */
export class Balance {
  private readonly run: BalanceRun;
  private readonly sends: number;
  private listed = false;
  private closed = false;
  private readonly began = Date.now();
  /** Read after the last command: the first of them ends the run, the others were read while nothing ran. */
  private readonly after: Answer[] = [];
  private readonly ranLast: Ran[] = [];

  /** `before`: every reading made before the first command. */
  constructor(private readonly rec: Recorder, private readonly clay: Clay, private readonly check: Check, private readonly ids: readonly string[], private readonly before: readonly Answer[]) {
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

  /**
   * After the last command, with nothing running: reads the balance, then a few times more. When it fell during the run
   * and hasn't while nothing ran, it goes on for as long as the run took, because less would prove nothing.
   */
  async settle(idle: Idle): Promise<void> {
    const { clay } = this;
    if (this.closed || clay.sends === this.sends || !idle.reads) return;
    const took = Date.now() - this.began;
    if (clay.whoami().id !== clay.workspace) return;
    const read = () => void this.after.push(clay.run(this.ranLast, READ));
    clay.io.say("\n  The balance after the last command, and again while nothing runs:");
    read();
    const from = Date.now();
    const fell = !!fallen([credits(this.before.at(-1)), credits(this.after[0])]);
    const long = fell ? Math.min(took, idle.most) : 0;
    if (long > idle.reads * idle.every && !this.idle()) clay.io.say(`  It fell during the run. It is read for up to ${Math.ceil(long / 60_000)} more minutes, to see whether this workspace spends on its own. Ctrl-C ends the wait.`);
    for (let i = 0; !this.idle() && (i < idle.reads || Date.now() - from < long); i++) {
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
