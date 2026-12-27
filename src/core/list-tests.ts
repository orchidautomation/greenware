import type { SnapshotRecord } from "./schemas.ts";
import { noValue, unreadable } from "./suppression.ts";

/**
 * What Verify's own runs say of a draft's opt-out lists (ORCHID-762): how many test rows each list cleared, found, or
 * couldn't check, by the answers its steps gave. Somebody it couldn't check is stopped too, so a play whose rows have no
 * email does nothing at all: a person has to see that apart from the people who opted out.
 */

type Tests = NonNullable<SnapshotRecord["listTests"]>;
type Answer = "cleared" | "listed" | "unread" | { unchecked: string };
export interface RunNode {
  nodeId?: string;
  status?: string;
  outputs?: unknown;
}

/** The only reasons a list step gives: what a run says is never shown as it is. */
const known = (reason: unknown): string => (["email", "domain"] as const).flatMap((kind) => [noValue(kind), unreadable(kind)]).find((x) => x === reason) ?? "another reason";
function answerOf(outputs: unknown): Answer {
  const o = (outputs ?? {}) as { clear?: unknown; suppressed?: unknown; reason?: unknown };
  if (o.clear === true) return "cleared";
  if (o.suppressed === true) return "listed";
  return o.clear === false ? { unchecked: known(o.reason) } : "unread";
}
/** Of two steps for one list, the one that stops the row says what became of it. */
const RANK = (a: Answer) => (a === "cleared" ? 0 : a === "unread" ? 1 : a === "listed" ? 3 : 2);

export class ListTests {
  private readonly ran = new Set<string>();
  private readonly rows = new Map<string, Map<string, Answer>>();
  constructor(private readonly snap: SnapshotRecord) {}

  /** The flag a run is read with: only the lists' answers need what its steps gave. */
  get detail(): "--verbose" | "--nodes" {
    return Object.keys(this.snap.listSteps ?? {}).length ? "--verbose" : "--nodes";
  }

  /** One finished run of the draft, made for a test row. */
  add(rowId: string, nodes: readonly RunNode[]): void {
    const done = nodes.filter((n) => n.status === "completed");
    for (const n of done) this.ran.add(n.nodeId ?? "");
    for (const [list, steps] of Object.entries(this.snap.listSteps ?? {})) {
      const said = done.filter((n) => steps.includes(n.nodeId ?? "")).map((n) => answerOf(n.outputs)).sort((a, b) => RANK(b) - RANK(a))[0];
      if (said) this.rows.set(list, (this.rows.get(list) ?? new Map<string, Answer>()).set(rowId, said));
    }
  }

  /** Steps only people a list didn't clear get to, which no run got to. */
  get untested(): string[] {
    return [...new Set(Object.values(this.snap.appliedLists ?? {}).flatMap((x) => x.aside ?? []))].filter((id) => !this.ran.has(id));
  }

  /** What snapshot.json keeps, or nothing for a draft without a list. */
  record(): { listTests?: Tests } {
    const lists = Object.fromEntries([...this.rows].map(([list, rows]) => {
      const all = [...rows.values()];
      const unchecked: Record<string, number> = {};
      for (const a of all) if (typeof a === "object") unchecked[a.unchecked] = (unchecked[a.unchecked] ?? 0) + 1;
      const count = (x: Answer) => all.filter((a) => a === x).length;
      return [list, { cleared: count("cleared"), listed: count("listed"), unread: count("unread"), unchecked }];
    }));
    const { untested } = this;
    return Object.keys(this.snap.listSteps ?? {}).length ? { listTests: { lists, ...(untested.length ? { untested } : {}) } } : {};
  }
}

const rows = (n: number) => `${n} test row${n === 1 ? "" : "s"}`;
/** One list's counts as Gate B says them, or null when no run got to its step. */
export function listTestText(name: string, x: Tests["lists"][string] | undefined): string | null {
  if (!x) return null;
  const why = Object.entries(x.unchecked).sort().map(([reason, n]) => `${reason}: ${n}`).join(", ");
  const unchecked = Object.values(x.unchecked).reduce((a, b) => a + b, 0);
  const total = x.cleared + x.listed + x.unread + unchecked;
  return `Opt-out list ${name} in ${rows(total)}: ${[`${x.cleared} cleared`, `${x.listed} on the list`, `${unchecked} it couldn't check${why ? ` (${why})` : ""}`, ...(x.unread ? [`${x.unread} whose answer Clay didn't show`] : [])].join(", ")}`;
}
