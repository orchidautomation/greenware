import { mock } from "bun:test";
import { writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { ClayTwin } from "../src/clay/twin.ts";
import type { Factory } from "../src/core/factory.ts";
import * as fsutil from "../src/core/fsutil.ts";
import { leasePath } from "../src/core/lease.ts";
import type { PlayRef } from "../src/core/play.ts";

/**
 * A `kill -9` at a chosen write, in this process, so a sweep over every write stays fast. Once the counted write is
 * reached, it and every later write of Greenware's own, and every later call to simulated Clay, throws: nothing a dead
 * process could not have done reaches the disk. Then the play is left as a dead process leaves it, its lease included.
 * Simulated Clay's own store isn't counted: it stands for Clay, which outlives gw. Log-only lines aren't either.
 */
export class Killed extends Error {}
/** A pid no process has. */
const GONE = 2 ** 22 + 1;

const real = { writeAtomic: fsutil.writeAtomic, appendJsonl: fsutil.appendJsonl };
let at: number | null = null;
let after: string | null = null;
let seen = 0;
let inClay = 0;
let trail: string[] = [];

/** Lines of a log that nothing reads back to decide anything: a kill at one leaves the play as a kill at the next write does. */
const LOG_ONLY = /\/events\.jsonl (?:clay\.call|agent\.)|\/ledger\.jsonl read /;

/** Counts one write, and throws in place of it once the process is dead. */
function alive(what: string): void {
  if (at === null || inClay) return;
  if (!LOG_ONLY.test(what)) seen++;
  if (seen >= at) throw new Killed(`killed at write ${at}`);
  trail.push(what);
  if (after !== null && what.startsWith(after)) at = seen + 1;
}

/** `<folder>/<file>`, and what the write says where that tells two writes of one file apart. */
function label(path: string, value: unknown): string {
  const name = path.split("/").slice(-2).join("/");
  const v = (typeof value !== "string" ? value : name.endsWith("/state.json") ? JSON.parse(value) : {}) as Record<string, any>;
  if (name.endsWith("/state.json") && v.attempts) return `${name} ${v.stage}·${v.status} ${v.attempts.at(-1)?.outcome ?? ""}`;
  if (name.endsWith("/events.jsonl")) return `${name} ${v.type}`;
  if (name.endsWith("/ledger.jsonl")) return `${name} ${v.phase ?? v.class ?? ""} ${(v.args ?? []).slice(0, 3).join(" ")}`;
  return name;
}
mock.module("../src/core/fsutil.ts", () => ({
  ...fsutil,
  writeAtomic: (path: string, content: string, mode?: number) => {
    alive(label(path, content));
    real.writeAtomic(path, content, mode);
  },
  appendJsonl: (path: string, value: unknown) => {
    alive(label(path, value));
    // A call that never gets its answer was made by the process that is about to die.
    real.appendJsonl(path, at !== null && (value as { phase?: string }).phase === "started" ? { ...(value as object), pid: GONE } : value);
  },
}));

/** Every command simulated Clay was sent by this process, kills or not. */
export const sentToClay: string[] = [];

const exec = ClayTwin.prototype.exec;
ClayTwin.prototype.exec = function (this: ClayTwin, ...args: Parameters<typeof exec>) {
  if (at !== null && seen >= at) throw new Killed("killed before this call");
  inClay++;
  sentToClay.push(args[0].join(" "));
  try {
    return exec.apply(this, args);
  } finally {
    inClay--;
  }
};

/** Runs `step` as a process killed at its `n`th write (Infinity: never), or at the first one after the write named, and says whether it got that far and what it had written. */
export async function killedAt(f: Factory, ref: PlayRef, n: number | string, step: () => unknown): Promise<{ killed: boolean; wrote: string[] }> {
  at = typeof n === "number" ? n : Infinity;
  after = typeof n === "number" ? null : n;
  seen = 0;
  trail = [];
  try {
    await step();
  } catch (e) {
    if (seen < at) throw e;
  }
  const killed = seen >= at;
  at = null;
  // The lease a dead process leaves: a pid that is gone. (`finally` blocks released the real one, which a kill doesn't.)
  if (killed) writeFileSync(leasePath(f, ref), JSON.stringify({ pid: GONE, host: hostname(), runId: "run-killed", startedAt: new Date().toISOString(), heartbeatAt: new Date().toISOString() }));
  return { killed, wrote: trail };
}
