#!/usr/bin/env bun
/**
 * The real-plan corpus (fixtures/real-plans; src/core/real-plans.ts has the rules). Run by a person, never by a
 * factory: adding an entry reads a play folder and writes only under fixtures/real-plans/.
 *
 *   bun scripts/real-plans.ts add <play folder> --as <entry> --summary "<what the plan is>" [--issue "ORCHID 123"]
 *       [--term <literal>]… [--keep-answer <question id>]… [--dry-run]
 *   bun scripts/real-plans.ts check [<entry>…]          every entry's verdict against expected.json
 *   bun scripts/real-plans.ts accept <entry> [--reason "<why>"]   record what the code reports now
 *
 * `add` prints what it replaced (with the original values, at this terminal only) and refuses to write anything while
 * an id, email or scrubbed literal is left, or while the scrub changes what validation reports.
 */
import { resolve } from "node:path";
import { accept, compare, CORPUS_DIR, draftEntry, evaluateEntry, expectedProblems, listEntries, loadExpected, saveEntry, verdictOf } from "../src/core/real-plans.ts";

function flags(args: string[], multi: string[]) {
  const out: Record<string, string | string[] | true> = {};
  const rest: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--")) {
      rest.push(a);
      continue;
    }
    const key = a.slice(2);
    if (key === "dry-run") {
      out[key] = true;
      continue;
    }
    const value = args[++i];
    if (value === undefined) throw new Error(`${a} needs a value`);
    if (multi.includes(key)) out[key] = [...((out[key] as string[] | undefined) ?? []), value];
    else out[key] = value;
  }
  return { out, rest };
}

const USAGE = `usage:
  bun scripts/real-plans.ts add <play folder> --as <entry> --summary "<text>" [--issue "ORCHID 123"] [--term <literal>]… [--keep-answer <id>]… [--dry-run]
  bun scripts/real-plans.ts check [<entry>…]
  bun scripts/real-plans.ts accept <entry> [--reason "<why>"]`;

function main(argv: string[]): number {
  const [command, ...args] = argv;
  if (command === "add") {
    const { out, rest } = flags(args, ["term", "keep-answer"]);
    const folder = rest[0];
    const entry = out.as;
    const summary = out.summary;
    if (!folder || typeof entry !== "string" || typeof summary !== "string") {
      console.error(USAGE);
      return 2;
    }
    const d = draftEntry(resolve(folder), {
      entry,
      summary,
      issue: typeof out.issue === "string" ? out.issue : undefined,
      extra: (out.term as string[] | undefined) ?? [],
      keepAnswers: (out["keep-answer"] as string[] | undefined) ?? [],
    });
    console.log(`Replaced (original values shown here only; scrub-report.md keeps kinds and counts):`);
    for (const r of d.replacements) console.log(`  ${r.kind.padEnd(7)} ${JSON.stringify(r.original)} -> ${r.placeholder}  ×${r.count}  (${r.sources.join(", ")})`);
    if (d.unscrubbed.length) console.log(`Too short to replace, check by hand: ${d.unscrubbed.map((u) => `${u.question}=${JSON.stringify(u.value)}`).join(", ")}`);
    console.log(`Verdict: Plan ${verdictOf(d.expected).plan} (${d.expected.plan.length} errors), Gate A ${verdictOf(d.expected).gateA} (${d.expected.gateA.length} errors)`);
    for (const e of d.expected.plan) console.log(`  plan: ${e}`);
    for (const e of d.expected.gateA) console.log(`  gate A: ${e}`);
    if (d.refusals.length) {
      console.error(`\nNot written. Fix these, then run it again:`);
      for (const r of d.refusals) console.error(`- ${r}`);
      return 1;
    }
    if (out["dry-run"]) {
      console.log(`\nDry run: nothing written.`);
      return 0;
    }
    console.log(`\nWrote ${saveEntry(d)}. Read every file in it before you commit: the scrub is rules, not judgment.`);
    return 0;
  }
  if (command === "check") {
    const entries = args.length ? args : listEntries();
    let bad = 0;
    for (const entry of entries) {
      const e = loadExpected(entry);
      const problems = expectedProblems(e);
      const o = compare(entry, e, evaluateEntry(entry));
      const v = verdictOf(o.actual);
      const mark = o.status === "same" && !problems.length ? "ok     " : o.status === "known_failure" && !problems.length ? "known  " : "CHANGED";
      console.log(`${mark} ${entry.padEnd(36)} Plan ${v.plan}  Gate A ${v.gateA}`);
      if (o.status === "known_failure") console.log(`        ${o.note}`);
      if (o.status === "changed") (console.log(o.report), (bad += 1));
      for (const p of problems) (console.log(`  ${p}`), (bad += 1));
    }
    console.log(`${entries.length} entries in ${CORPUS_DIR}; ${bad ? `${bad} changed` : "no verdict changed"}`);
    return bad ? 1 : 0;
  }
  if (command === "accept") {
    const { out, rest } = flags(args, []);
    if (!rest[0]) {
      console.error(USAGE);
      return 2;
    }
    const e = accept(rest[0], typeof out.reason === "string" ? out.reason : undefined);
    console.log(`${rest[0]}: expected.json now says Plan ${verdictOf(e).plan}, Gate A ${verdictOf(e).gateA}${e.verdictChanges.length ? ` (${e.verdictChanges.length} recorded verdict change(s))` : ""}`);
    return 0;
  }
  console.error(USAGE);
  return 2;
}

try {
  process.exit(main(process.argv.slice(2)));
} catch (e) {
  console.error((e as Error).message);
  process.exit(1);
}
