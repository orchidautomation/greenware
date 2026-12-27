import type { BenchResults, BenchStageRow } from "../core/schemas.ts";
import { bold, dim, green, red, table, termWidth, truncate } from "./format.ts";

/** `0.1s`, `2m05s`: a wall time for a table cell. */
export function duration(ms: number): string {
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m${String(s % 60).padStart(2, "0")}s`;
}

const dash = "–";
const num = (n: number | null) => (n === null ? dash : String(Math.round(n * 100) / 100));

function stopped(row: BenchStageRow): string {
  const parts = (["manual", "blocked", "error"] as const).filter((k) => row.ended[k]).map((k) => `${k} ${row.ended[k]}`);
  return parts.join(", ");
}

const HEAD = ["CONFIG", "STAGE", "MODEL", "1ST PASS", "ATTEMPTS", "LOOPS", "P/F/U", "CREDITS", "COST", "TIME", "STOPPED"];

/** The cells of one configuration × stage row, in the order of HEAD. */
function cells(configuration: string, row: BenchStageRow): string[] {
  const { verdicts, credits, buildLoops } = row;
  return [
    configuration,
    row.stage,
    `${row.model}·${row.effort}`,
    `${row.firstAttemptPass}/${row.reached}`,
    num(row.meanAttempts),
    buildLoops ? String(buildLoops.total) : dash,
    verdicts ? `${verdicts.passed}/${verdicts.failed}/${verdicts.unverified}${verdicts.stepTested ? ` +${verdicts.stepTested} step-tested` : ""}` : dash,
    credits ? num(credits.meanPerRun) : dash,
    row.costUsd === null ? dash : `$${row.costUsd.toFixed(2)}`,
    duration(row.wallMs),
    stopped(row),
  ];
}

const count = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The human report of `gw bench run`: the side-by-side table, the trials that didn't finish, and where the results went. */
export function renderBench(results: BenchResults, file: string): string {
  const lines = [
    bold(`gw bench ${results.suite}`) +
      dim(` · ${count(results.plays.length, "play")} × ${count(results.configurations.length, "configuration")} × ${count(results.trialsPerPlay, "trial")} · runner ${results.runner} · ${results.start} → ${results.end}`),
    "",
    table(HEAD, results.configurations.flatMap((c) => c.stages.map((row) => cells(c.name, row))), { flex: HEAD.length - 1 }),
    "",
  ];
  for (const c of results.configurations) {
    const setup = c.setupFailed ? `, ${c.setupFailed} setup failed` : "";
    lines.push(`${c.name}: ${c.completed} completed, ${c.failed} failed${setup} (${count(c.trials, "trial")})`);
  }
  const width = termWidth();
  for (const c of results.configurations) {
    for (const t of c.results.filter((r) => r.result !== "completed")) {
      const why = t.result === "setup_failed" ? "setup failed" : `${t.finalStatus} at ${t.finalStage}`;
      lines.push(red(truncate(`  ✗ ${c.name} · ${t.play} #${t.trial}: ${why}${t.message ? `: ${t.message}` : ""}`, width - 2)));
    }
  }
  if (results.configurations.length && results.configurations.every((c) => c.completed === c.trials)) lines.push(green("✓ every trial completed"));
  lines.push(`Results: ${file}`);
  return lines.join("\n");
}

/** `gw bench list`: one line per suite; an invalid suite says so, with its problem under the table. */
export function renderSuites(rows: Array<{ name: string; plays?: number; configurations?: number; range?: string; problem?: string; lastResult?: string }>): string {
  const body = table(
    ["SUITE", "PLAYS", "CONFIGURATIONS", "RANGE", "LAST RESULT"],
    rows.map((r) => [r.name, r.problem ? red("invalid") : String(r.plays), r.problem ? dash : String(r.configurations), r.problem ? dash : (r.range ?? ""), r.lastResult ?? dash]),
    { flex: 4 },
  );
  const width = termWidth();
  return [body, ...rows.filter((r) => r.problem).map((r) => red(truncate(`  ${r.name}: ${r.problem}`, width - 2)))].join("\n");
}
