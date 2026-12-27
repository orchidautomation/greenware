/** What Part C's runs may have cost, kept per workspace beside the list of made things, so starting again never forgets it. */
import { existsSync, readFileSync } from "node:fs";
import { writePrivate } from "./record.ts";

export interface Run {
  what: string;
  workflow: string;
  /** The most it can cost by Clay's own price. It counts at this until Clay's charge for it is final. */
  most: number;
  at: string;
  id?: string;
  /** The approval request Clay holds it for: nothing runs until that is approved. */
  held?: string;
  /** The value it was posted with, by which its run is told from the others. */
  posted?: string;
  /** When it was first seen ended. A charge can show up later than the end. */
  ended?: string;
  charged?: number;
  settled?: true;
}

interface Account {
  since: string;
  /** The part came to its end: only then may a person allow it new credits. */
  finished?: true;
  runs: Run[];
}

export class Credits {
  private readonly all: Record<string, Account>;
  constructor(private readonly path: string, private readonly workspace: string) {
    this.all = existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, Account>) : {};
    this.all[workspace] ??= { since: new Date().toISOString(), runs: [] };
  }
  private get mine(): Account {
    return this.all[this.workspace]!;
  }
  save(): void {
    writePrivate(this.path, this.all);
  }
  get runs(): readonly Run[] {
    return this.mine.runs;
  }
  get since(): string {
    return this.mine.since;
  }
  get finished(): boolean {
    return !!this.mine.finished;
  }
  set finished(v: boolean) {
    if (v) this.mine.finished = true;
    else delete this.mine.finished;
    this.save();
  }
  /** Forgets what earlier runs of the part used. Only after a yes of its own. */
  startOver(): void {
    this.all[this.workspace] = { since: new Date().toISOString(), runs: [] };
    this.save();
  }

  /** Written down before Clay is asked to run anything. */
  reserve(r: Omit<Run, "at">): Run {
    const run = { ...r, at: new Date().toISOString() };
    this.mine.runs.push(run);
    this.save();
    return run;
  }
  /** Certainly never ran. */
  close(run: Run): void {
    run.charged = 0;
    run.settled = true;
    this.save();
  }
  get open(): Run[] {
    return this.runs.filter((r) => !r.settled);
  }
  get charged(): number {
    return this.runs.reduce((n, r) => n + (r.charged ?? 0), 0);
  }
  /** What Clay charged, with every run whose charge isn't final at the most it can cost. */
  get counted(): number {
    return this.runs.reduce((n, r) => n + (r.settled ? (r.charged ?? 0) : Math.max(r.most, r.charged ?? 0)), 0);
  }
  /** The most one run was charged so far. */
  get dearest(): number {
    return Math.max(0, ...this.runs.map((r) => r.charged ?? 0));
  }
}
