// How a scenario changes one row of the lookalikes plan's Graph table: by the node and the column's name, so a column the
// sample gains later needs no change here. A node or a column that is gone stops the scenario instead of editing nothing.
const cellsOf = (line: string) => line.slice(1, line.lastIndexOf("|")).split("|").map((x) => x.trim());

/** The plan with that node's row changed, or without it when `change` is null. */
export function graphRow(plan: string, node: string, change: Record<string, string> | null): string {
  const lines = plan.split("\n");
  const head = lines.findIndex((l) => l.startsWith("| Node |"));
  const at = lines.findIndex((l, i) => i > head && l.startsWith("|") && cellsOf(l)[0] === node);
  if (head < 0 || at < 0) throw new Error(`the lookalikes plan.md's Graph table no longer has the node ${node}`);
  if (!change) return lines.toSpliced(at, 1).join("\n");
  const [columns, cells] = [cellsOf(lines[head]!), cellsOf(lines[at]!)];
  for (const [column, value] of Object.entries(change)) {
    const i = columns.indexOf(column);
    if (i < 0) throw new Error(`the lookalikes plan.md's Graph table no longer has the column ${column}`);
    cells[i] = value;
  }
  return lines.toSpliced(at, 1, `| ${cells.join(" | ")} |`).join("\n");
}
