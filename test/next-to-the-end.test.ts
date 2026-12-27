/**
 * Every scripted kind of play, from its idea to its end, by the commands gw prints and nothing else (ORCHID-744). A
 * sample play that stops on the way, or whose printed command leads back to where it was, is what a person meets who
 * tries gw out on simulated Clay. The commands run in this process, through the functions the CLI calls.
 */
import { afterAll, afterEach, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs, SPECS } from "../src/cli/args.ts";
import { forReader } from "../src/cli/next-words.ts";
import { advance, resetForRetry } from "../src/core/engine.ts";
import { PACKAGE_ROOT } from "../src/core/factory.ts";
import { decideGate, gateACommand, reopenGate, tryReview } from "../src/core/gates.ts";
import { boundTo, type Next, nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import type { PlayState, StageId } from "../src/core/schemas.ts";
import { recordPersonTodoDone } from "../src/core/setup.ts";
import { readSuppressionCsv, saveSuppressionList } from "../src/core/suppression.ts";
import { refreshWorkspace } from "../src/core/workspace.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

const SET = ["GW_SCENARIO", "GW_TWIN_WORKSPACE"] as const;
const before = SET.map((name) => process.env[name]);
let t: TempFactory;
// What docs/cookbook/index.md has a person set for a practice factory.
beforeAll(() => void (process.env.GW_TWIN_WORKSPACE = "seeded"));
afterEach(() => t?.cleanup());
afterAll(() => SET.forEach((name, i) => (before[i] === undefined ? delete process.env[name] : (process.env[name] = before[i]))));

/** More than any sample needs; a play still going after this many commands isn't getting anywhere. */
const MOST = 14;
/** What a person puts in the blanks of a printed command. A to-do's value has the form its own text asks for. */
const VALUES: Record<string, string> = { "routing.fallback_owner": "005xx0000012345AAA", "salesforce.unmatched_account": "001xx0000012345AAA" };
const REASON = "This is a practice run on simulated Clay, checked by hand";

/** A command line as a shell splits it: its commands, each as words. */
function wordsOf(line: string): string[][] {
  return line.split(" && ").map((one) => [...one.matchAll(/(?:'[^']*'|"(?:\\.|[^"\\])*"|[^\s'"])+/g)].map(([w]) => w.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"/g, (_, single?: string, double?: string) => single ?? double!.replace(/\\(.)/g, "$1"))));
}
const filled = (word: string, key = ""): string => (/^<.*>$/s.test(word) ? (VALUES[key] ?? REASON) : word);

/** Runs one printed command, as `gw` does, up to the play's next stop. */
async function run(ref: PlayRef, runner: ScriptedRunner, words: string[]): Promise<void> {
  const [gw, first, ...rest] = words;
  const command = first === "todo" ? `todo ${rest.shift()}` : first!;
  expect([gw, SPECS[command] !== undefined]).toEqual(["gw", true]);
  const p = parseArgs(command, SPECS[command]!, rest);
  expect(p.positional[0]).toBe(`${ref.client}/${ref.id}`);
  const text = (flag: string) => (p.str(flag) === undefined ? undefined : filled(p.str(flag)!));
  const gate = () => p.str("gate") as "A" | "B";
  switch (command) {
    case "questions": // which prints how to take every default
      acceptAllDefaults(t.f, ref);
      break;
    case "approve":
      decideGate(t.f, ref, {
        gate: gate(), decision: "approved", comment: text("comment"), expectedArtifactHash: p.str("expect"), asIs: p.bool("as-is"),
        waiveGold: p.bool("reuse-waive-gold") ? "" : text("waive-gold"), waiveFieldBudget: text("waive-field-budget"), waiveFieldMap: text("waive-field-map"),
        acceptUnverified: text("accept-unverified"), acceptFailed: text("accept-failed"), ackNoStandards: p.bool("ack-no-standards"),
        ackLive: p.list("ack-live"), allowTables: p.list("allow-table"), ackTodos: p.list("ack-todo"), updateAudiences: p.list("update-audience"),
      });
      break;
    case "reject":
      decideGate(t.f, ref, { gate: gate(), decision: "rejected", comment: text("comment"), to: p.str("to") });
      break;
    case "reopen":
      reopenGate(t.f, ref, { gate: gate(), comment: text("comment")! });
      break;
    case "retry":
      resetForRetry(t.f, ref, p.str("from") as StageId | undefined);
      break;
    case "todo done":
      recordPersonTodoDone(t.f, ref, p.positional[1]!, { by: "dana", value: p.str("value") === undefined ? null : filled(p.str("value")!, p.positional[1]) });
      return; // it changes no stage
    case "run":
      break;
    default:
      throw new Error(`the play is to go on with "${words.join(" ")}", which starts nothing`);
  }
  await advance(t.f, ref, { runner, maxSteps: 20 });
}

/** The step `gw show` ends with, its approval bound to what is on screen. */
function shown(ref: PlayRef): { play: PlayState; step: Next } {
  const play = loadPlay(t.f, ref);
  const review = play.stage === "gate_a" ? tryReview(t.f, ref, "A") : play.stage === "gate_b" ? tryReview(t.f, ref, "B") : null;
  const step = boundTo(forReader(nextStep(t.f, play)), review?.hash);
  review?.printed(); // on record as read, as when gw has printed it
  return { play, step: play.stage === "gate_a" && review?.list && /^gw approve /.test(step.command ?? "") ? { ...step, command: gateACommand(play, review.list.asks, review.hash) } : step };
}

/**
 * Waiting for #406 (ORCHID-793): the gate command printed for these samples is refused, and the refusal names what to run
 * instead. Until it is in, these follow that; every other refused command fails its test. Then this list can go.
 */
const WAITS_FOR_406: ReadonlySet<string> = new Set(["inbound", "engine-signal", "open-rulings-hold"]);

/** The command a step prints. Where the choice between several is the person's (`command` is null), the first of them. */
function commandOf(step: Next, waits: boolean): string {
  const command = step.command ?? step.alternatives?.find((a) => a.command)?.command ?? "";
  if (!waits || step.action !== "approve_gate") return command;
  const todos = [...step.reason.matchAll(/gw todo done \S+ [\w-]+(?:\.[\w-]+)*(?: --value "<[^"]*>")?/g)].map(([c]) => c);
  return [...new Set([...todos, command])].join(" && ");
}

const stopOf = (play: PlayState) => `${play.stage} ${play.status}: ${play.statusMessage ?? ""}`;

/** Follows the printed commands to the end of the play, and returns every stop with the command that led on from it. */
async function follow(scenario: string, most = MOST): Promise<{ ref: PlayRef; play: PlayState; path: string[] }> {
  process.env.GW_SCENARIO = scenario;
  t = tempFactory();
  if (scenario === "no-audiences") {
    // docs/guides/no-audiences.mdx: such a workspace has its customers in a file.
    await refreshWorkspace(t.f, "acme");
    writeFileSync(join(t.f.root, "customers.csv"), "domain\nacme.com\n");
    saveSuppressionList(t.f, "acme", readSuppressionCsv("customers", join(t.f.root, "customers.csv")));
  }
  const runner = new ScriptedRunner(scenario);
  const ref = createPlay(t.f, "acme", "an idea", { id: "p" });
  await advance(t.f, ref, { runner, maxSteps: 20 });
  const path: string[] = [];
  const waits = WAITS_FOR_406.has(scenario);
  let refusal: string | null = null;
  for (;;) {
    const { play, step } = shown(ref);
    if (play.status === "done" || path.length >= most) return { ref, play, path };
    const line = refusal ?? commandOf(step, waits);
    const at = `${stopOf(play)}\n  ${line.replace(/ --expect \S+/, "")}`;
    if (!line || path.includes(at)) throw new Error(`${line ? "back where it was, with the same command" : "no command"}, after:\n${[...path, at].join("\n")}`);
    path.push(at);
    try {
      for (const words of wordsOf(line)) await run(ref, runner, words);
      refusal = null;
    } catch (e) {
      const instead = /gw (?:approve|reject|reopen) \S+ --gate [AB](?: --(?:to \w+|as-is|comment "[^"]*"|expect [0-9a-f]{64}))+/.exec((e as Error).message)?.[0];
      if (!instead || !waits) throw new Error(`${(e as Error).message}\n\nafter:\n${path.join("\n")}`);
      refusal = instead;
    }
  }
}

const dir = join(PACKAGE_ROOT, "fixtures", "scripted");
const samples = readdirSync(dir).filter((name) => existsSync(join(dir, name, "base")) || existsSync(join(dir, name, "decompose")));
/** The samples made to stop, on a to-do nobody did and on a report that never passes (test/same-stop.test.ts). */
const STOP: ReadonlySet<string> = new Set(["blocked-build", "failed-research"]);

describe("the printed commands take a play from its idea to its end", () => {
  for (const scenario of samples.filter((name) => !STOP.has(name))) {
    test(scenario, async () => {
      const { play, path } = await follow(scenario);
      expect(`${stopOf(play)} after:\n${path.join("\n")}`).toMatch(/^\w+ done/);
    });
  }

  // test/inbound-sample.test.ts takes this one on to Document.
  test("inbound, in a workspace with nothing in it, to Gate B", async () => {
    process.env.GW_TWIN_WORKSPACE = "empty";
    try {
      const { play, path } = await follow("inbound", 2);
      expect(`${stopOf(play)} after:\n${path.join("\n")}`).toMatch(/^gate_b gate/);
    } finally {
      process.env.GW_TWIN_WORKSPACE = "seeded";
    }
  });
});
