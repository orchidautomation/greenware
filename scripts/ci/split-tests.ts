#!/usr/bin/env bun
/**
 * Splits the selected test files into CI's parts so that each takes about as long: the slowest file first, always onto
 * the part with the least so far. Every file is in exactly one part. Bun's own --shard deals files out by name, and one
 * part then took over 45 minutes while others took 16.
 *
 * Usage: bun scripts/ci/split-tests.ts <part>/<parts> all|<file>…   → that part's files, one per line
 */
const MINUTES: Record<string, number> = {
  "test/publish-lists.test.ts": 10.5,
  "test/idle-views.test.tsx": 6,
  "test/release-checks.test.ts": 6,
  "test/ways-on-word.test.ts": 5,
  "test/answers-land.test.ts": 4.5,
  "test/publish-doubt.test.ts": 4.5,
  "test/golive.test.ts": 4,
  "test/audience-opt-outs-rule.test.ts": 4,
  "test/herdr-windows.test.ts": 3.5,
  "test/audience-opt-outs-rule-2.test.ts": 3.5,
  "test/own-reason.test.tsx": 3.5,
  "test/write-switch.test.ts": 3,
  "test/audience-opt-outs-window-2.test.ts": 2.5,
  "test/publish-exact.test.ts": 2.5,
  "test/audience-opt-outs-window.test.ts": 2.5,
  "test/cli.test.ts": 2.5,
  "test/from-v0.20.1.test.ts": 2,
  "test/gate-b-ways.test.ts": 2,
  "test/pasted-gates.test.ts": 2,
  "test/who-gets-it.test.ts": 2,
  "test/gate-answers.test.tsx": 2,
  "test/test-more.test.ts": 2,
  "test/typed-words.test.ts": 2,
  "test/audience-opt-outs-lost.test.ts": 2,
  "test/install.test.ts": 2,
  "test/audience-lost-contacted.test.ts": 2,
  "test/play-reps.test.ts": 2,
  "test/audience-opt-outs.test.ts": 2,
  "test/ways-on-answer.test.ts": 2,
  "test/blocked-decisions.test.ts": 2,
  "test/cli-run.test.ts": 1.5,
  "test/audience-lost-customers.test.ts": 1.5,
  "test/todo-values.test.ts": 1.5,
  "test/damaged-snapshot.test.ts": 1.5,
  "test/loop-budget.test.ts": 1.5,
  "test/raw-asks.test.ts": 1.5,
  "test/native-function.test.ts": 1.5,
  "test/approval-steps.test.tsx": 1.5,
  "test/spend-guard.test.ts": 1.5,
  "test/icp-examples.test.ts": 1.5,
  "test/gate-b-review.test.ts": 1.5,
  "test/made-guard.test.ts": 1.5,
  "test/audience-lost-open-deals.test.ts": 1.5,
  "test/ways-on-value.test.ts": 1.5,
  "test/popup-keys.test.ts": 1.5,
  "test/reps-question.test.ts": 1.5,
  "test/company-owners.test.ts": 1.5,
  "test/audited-way-back.test.ts": 1,
  "test/herdr-words.test.ts": 1,
  "test/recorded-calls.test.ts": 1,
  "test/natural-answers.test.ts": 1,
  "test/audience-map.test.ts": 1,
  "test/typed-addresses.test.ts": 1,
};
/** A file that isn't listed. Being wrong about one only makes the parts less even. */
const OTHER = 0.2;

const minutes = (file: string) => MINUTES[file.replace(/^\.\//, "")] ?? OTHER;

export function splitTests(files: readonly string[], parts: number): string[][] {
  const out = Array.from({ length: parts }, () => ({ files: [] as string[], minutes: 0 }));
  const slowestFirst = [...new Set(files)].sort((a, b) => minutes(b) - minutes(a) || (a < b ? -1 : 1));
  for (const file of slowestFirst) {
    const least = out.reduce((a, b) => (b.minutes < a.minutes ? b : a));
    least.files.push(file);
    least.minutes += minutes(file);
  }
  return out.map((x) => x.files.sort());
}

/** Every test file, as `./test/x.test.ts` (bun test treats a bare path as a substring filter). */
export const allTests = (root = process.cwd()): string[] => [...new Bun.Glob("test/**/*.test.{ts,tsx}").scanSync({ cwd: root })].map((x) => `./${x}`);

if (import.meta.main) {
  const [which = "", ...given] = process.argv.slice(2);
  const [part, parts] = which.split("/").map(Number);
  const mine = part && parts ? splitTests(given[0] === "all" ? allTests() : given, parts)[part - 1] : undefined;
  // Never an empty answer: bun test without a file runs everything.
  if (!mine?.length) {
    console.error(`split-tests: no test files for part "${which}" of ${given.length} given`);
    process.exit(1);
  }
  console.log(mine.join("\n"));
}
