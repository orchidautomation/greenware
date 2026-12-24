import { readFileSync } from "node:fs";
import { join } from "node:path";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { writeAtomic } from "../src/core/fsutil.ts";

/**
 * Rebuilds src/clay/action-catalog.json, the public Clay action list src/clay/action-reach.ts classifies, from a saved
 * `clay workflows actions list`:
 *
 *   clay workflows actions list > actions.json          (a person runs this, on a machine with a Clay login)
 *   bun scripts/record-clay-actions.ts actions.json
 *
 * It reads the file and never runs clay. It keeps each action's key, package id and Clay's own type label, and nothing
 * else: a workspace's functions, connected accounts, names and prices stay out of this public repository. Then read
 * what it prints: test/action-reach.test.ts fails until every added action has been reviewed.
 */
export interface RecordedAction {
  key: string;
  package: string;
  labels: string[];
}

export function recordActions(json: unknown): RecordedAction[] {
  const data = (json as { data?: unknown } | null)?.data;
  if (!Array.isArray(data) || !data.length) throw new Error('expected the output of `clay workflows actions list`: {"data": [ … ]}');
  const seen = new Map<string, RecordedAction>();
  data.forEach((raw, i) => {
    const a = (raw ?? {}) as Record<string, unknown>;
    // A workspace's own functions are listed beside Clay's actions; they are the client's, so they are never recorded.
    if (a.functionId !== undefined || (a.type !== undefined && a.type !== "action")) return;
    const key = a.actionKey;
    const pkg = a.packageId;
    if (typeof key !== "string" || !key || typeof pkg !== "string" || !pkg) throw new Error(`entry ${i + 1} is an action without an actionKey and packageId; nothing was written`);
    const labels = a.actionLabels ?? [];
    if (!Array.isArray(labels) || !labels.every((l) => typeof l === "string")) throw new Error(`${key}: actionLabels is not a list of text labels; nothing was written`);
    seen.set(`${pkg}/${key}`, { key, package: pkg, labels: [...labels].sort() });
  });
  const order = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  return [...seen.values()].sort((a, b) => order(a.key, b.key) || order(a.package, b.package));
}

/** The catalog file's text: one action a line, so a new recording reads as a diff. */
export function catalogText(actions: readonly RecordedAction[], recordedAt: string): string {
  const head = {
    source: "clay workflows actions list",
    recordedAt,
    note: "Public action keys, package ids and Clay's own type label only. Workspace functions and connected accounts are left out.",
  };
  const lines = actions.map((a) => `    {"key": ${JSON.stringify(a.key)}, "package": ${JSON.stringify(a.package)}, "labels": [${a.labels.map((l) => JSON.stringify(l)).join(", ")}]}`);
  return `${JSON.stringify(head, null, 2).replace(/\n}$/, "")},\n  "actions": [\n${lines.join(",\n")}\n  ]\n}\n`;
}

/** What a person has to look at: actions added, removed or labelled differently since the last recording. */
export function catalogChanges(before: readonly RecordedAction[], after: readonly RecordedAction[]): string[] {
  const line = (a: RecordedAction) => `${a.key} [${a.labels.join(", ") || "no label"}] ${a.package}`;
  const index = (list: readonly RecordedAction[]) => new Map(list.map((a) => [`${a.package}/${a.key}`, a]));
  const was = index(before);
  const now = index(after);
  return [
    ...[...now].flatMap(([id, a]) => (was.has(id) ? (was.get(id)!.labels.join() === a.labels.join() ? [] : [`relabelled  ${line(a)} (was ${was.get(id)!.labels.join(", ") || "no label"})`]) : [`added       ${line(a)}`])),
    ...[...was].flatMap(([id, a]) => (now.has(id) ? [] : [`removed     ${line(a)}`])),
  ];
}

if (import.meta.main) {
  const file = process.argv[2];
  if (!file || file.startsWith("-") || process.argv.length > 3) {
    console.error("usage: bun scripts/record-clay-actions.ts <saved `clay workflows actions list` output>.json");
    process.exit(2);
  }
  const target = join(PACKAGE_ROOT, "src", "clay", "action-catalog.json");
  const before = (JSON.parse(readFileSync(target, "utf8")) as { actions: RecordedAction[] }).actions;
  const after = recordActions(JSON.parse(readFileSync(file, "utf8")));
  writeAtomic(target, catalogText(after, new Date().toISOString().slice(0, 10)));
  const changes = catalogChanges(before, after);
  console.log([`${after.length} actions recorded in ${target}`, ...(changes.length ? changes : ["no action added, removed or relabelled"])].join("\n"));
}
