/**
 * What gw prints at a gate works when it is pasted (ORCHID-793). Every scripted play is taken from its idea to its end by
 * the command `gw show` prints at each gate, in a shell and unchanged. At each gate the person also types something gw
 * refuses, and every command that refusal prints is pasted too, each on its own copy of the factory.
 * first-day-commands.test.ts checks that gw can parse what it prints; this is whether gw then does it.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { answerOf, clayx } from "../src/clay/clayx.ts";
import { advance } from "../src/core/engine.ts";
import { loadClient } from "../src/core/factory.ts";
import { loadApproval } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { declareReadOnly } from "../src/core/read-only-functions.ts";
import { recordPersonTodoDone } from "../src/core/setup.ts";
import { readSuppressionCsv, saveSuppressionList } from "../src/core/suppression.ts";
import { refreshWorkspace } from "../src/core/workspace.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(300_000);
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const OWN = ["GW_SCENARIO", "GW_TWIN_WORKSPACE"] as const;
const was = OWN.map((k) => [k, process.env[k]] as const);
const made: string[] = [];
let t: TempFactory | undefined;
afterEach(() => {
  t?.cleanup();
  for (const root of made.splice(0)) rmSync(root, { recursive: true, force: true });
  for (const [k, v] of was) if (v === undefined) delete process.env[k]; else process.env[k] = v;
});

/** Runs a line in a shell, as a person pastes it. */
async function paste(line: string, root = t!.f.root): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(["bash", "-c", `gw() { bun ${JSON.stringify(MAIN)} "$@"; }\n${line}`], { env: { ...process.env, GW_HOME: root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}
/** The same on a copy of the factory, which then holds what the line did. */
function pasteOnCopy(line: string): ReturnType<typeof paste> {
  const root = mkdtempSync(join(tmpdir(), "gw-paste-"));
  made.push(root);
  cpSync(t!.f.root, root, { recursive: true });
  return paste(line, root);
}

/** `gates`: where the play waits for the person, in order. */
const PLAYS: { scenario: string; gates: string[]; idea?: string; gold?: boolean; beside?: boolean; env?: Partial<Record<(typeof OWN)[number], string>>; first?: () => unknown; atA?: (ref: PlayRef) => void; afterA?: (ref: PlayRef) => void }[] = [
  { scenario: "lookalikes", gates: ["A", "B"] },
  { scenario: "lookalikes", gold: true, gates: ["A", "B"] },
  {
    // Its twin is live already, so Gate B prints two ways on: unpublish that one in Clay first, or keep it, by its id.
    scenario: "lookalikes", beside: true, gates: ["A", "B"],
    first: async () => {
      const ref = createPlay(t!.f, "acme", "lookalikes off last 45 days of closed-won", { id: "first" });
      const runner = new ScriptedRunner("lookalikes");
      await advance(t!.f, ref, { runner });
      acceptAllDefaults(t!.f, ref);
      for (const gate of ["A", "B"] as const) {
        await advance(t!.f, ref, { runner, maxSteps: 20 });
        await paste(`${approvals((await paste("gw show acme/first")).out)[0]} --no-run`);
        expect(loadApproval(t!.f, ref, gate)?.decision).toBe("approved");
      }
      expect(await advance(t!.f, ref, { runner, maxSteps: 20 })).toMatchObject({ status: "done" });
    },
  },
  { scenario: "open-rulings", gates: ["A", "B"] },
  { scenario: "open-rulings-hold", gates: ["A", "B"] },
  { scenario: "function", idea: "Create a reusable domain-normalization function", gates: ["A", "B"] },
  { scenario: "routine", idea: "A routine that normalizes a domain", gates: ["A", "B"] },
  { scenario: "segment", idea: "Save a segment of existing companies", gates: ["A"] },
  { scenario: "search", idea: "Find financial services companies", gates: ["A"] },
  {
    scenario: "no-audiences", gates: ["A", "B"], env: { GW_SCENARIO: "no-audiences" },
    first: async () => {
      await refreshWorkspace(t!.f, "acme");
      const csv = join(t!.f.root, "customers.csv");
      writeFileSync(csv, "domain\nacme.com\nnorthbeam.io\n");
      saveSuppressionList(t!.f, "acme", readSuppressionCsv("customers", csv));
    },
  },
  {
    // At Gate B its go-live to-dos are still open, so gw prints two ways on.
    scenario: "inbound", idea: "Route demo requests to the right rep", gates: ["A", "B"], env: { GW_TWIN_WORKSPACE: "empty" },
    atA: () => declareReadOnly(t!.f, "acme", "t_suppress", { play: "x", read: (args) => answerOf(clayx(args, { factory: t!.f, client: loadClient(t!.f, "acme"), stage: "human", mode: "twin" })) }),
    afterA: (ref) => {
      for (const [key, value] of Object.entries({ "routing.fallback_owner": "005xx0000012345AAA", "salesforce.unmatched_account": "001xx0000012345AAA" })) recordPersonTodoDone(t!.f, ref, key, { by: "dana", value });
    },
  },
];

/** What gw printed, line by line: a long command stands on several lines, each but the last ending in a backslash. */
const whole = (text: string): string[] => text.replace(/ ?\\\n\s*/g, " ").split("\n");
/** Each way to approve that `gw show` ends in. Whole lines: one can hold the to-dos it records before it approves. */
const approvals = (shown: string): string[] => whole(shown.slice(shown.search(/^next:/m))).flatMap((l) => /^(?:next: |\s+(?:→ )?)(gw .*)/.exec(l)?.[1] ?? []).filter((c) => c.includes("gw approve"));
/** Every approval and rejection in the sentences of a refusal, as a person copies it: the play, then its flags. */
const commandsIn = (text: string): string[] =>
  [...text.matchAll(/\bgw (?:approve|reject) [\w-]+\/[\w-]+(?: --(?:no-run|as-is|ack-no-standards|json)\b| --[a-z-]+ (?:"[^"]*"|'[^']*'|(?!-)[\w:/-]+(?:\.[\w-]+)*))+/g)].map((m) => m[0]);
/** A blank is for the person's own words. */
const filled = (command: string): string => command.replace(/<[^<>]*>/g, "Cap the list at 10 companies");

for (const { scenario, gates, idea, gold, beside, env, first, atA, afterA } of PLAYS) {
  test(`${scenario}${gold ? " with past results" : beside ? " beside a live one" : ""}: every command printed at Gate ${gates.join(" and Gate ")} works as pasted`, async () => {
    t = tempFactory({ gold });
    Object.assign(process.env, env);
    await first?.();
    const runner = new ScriptedRunner(scenario);
    const ref = createPlay(t.f, "acme", idea ?? "lookalikes off last 45 days of closed-won", { id: "x" });
    const go = async () => (await advance(t!.f, ref, { runner, maxSteps: 20 }), loadPlay(t!.f, ref));
    let play = await go();
    if (play.stage === "clarify") {
      acceptAllDefaults(t.f, ref);
      play = await go();
    }
    const visited: string[] = [];
    while (play.status === "gate" && visited.length < 4) {
      const gate = play.stage === "gate_a" ? "A" : "B";
      visited.push(gate);
      if (gate === "A") atA?.(ref);

      // On a copy: opening the gate is part of what the person does next, and a refusal must work without it too.
      const refusal = pasteOnCopy(`gw approve acme/x --gate ${gate} --comment 'hold off until the client signs' --no-run --json`);
      const shown = await paste("gw show acme/x");
      const printed = approvals(shown.out);
      // Every gate command on the screen names the play, and at Gate B no id gw knows is left for the person to find.
      const json = await paste("gw show acme/x --json");
      const mentioned = [shown.out, json.out].flatMap((text) => text.replace(/\s+/g, " ").match(/\bgw (?:approve|reject|reopen) (?:--?)?[^\s"`)]+/g) ?? []);
      expect(mentioned.filter((c) => !/ acme\/(?:x|first)$/.test(c))).toEqual([]);
      if (gate === "B") expect([shown.out, json.out].join("\n")).not.toMatch(/--ack-live \\?"</);
      expect([shown.out, printed.length > 0]).toEqual([shown.out, true]);

      // A live twin has to be unpublished in Clay before the first way, so there the person keeps it.
      const ready = beside && gate === "B" ? printed.slice(-1) : printed;
      if (beside && gate === "B") expect([printed.length, ready[0]]).toEqual([2, expect.stringMatching(/ --ack-live wf_\w+/)]);

      // Words gw won't take as a yes, which say nothing about past results.
      const refused = await refusal;
      expect(refused.code).toBe(1);
      const message = (JSON.parse(refused.out) as { error: { message: string } }).error.message;
      const offered = commandsIn(message);
      expect([message, offered.some((c) => c.startsWith("gw approve"))]).toEqual([message, true]);
      for (const c of offered) expect(c).toContain(`--gate ${gate}`);

      const lines = [...new Set([...ready.slice(1), ...offered.map(filled)])];
      const results = await Promise.all(lines.map(async (line) => ({ line, ...(await pasteOnCopy(line.includes("--no-run") ? line : `${line} --no-run`)) })));
      for (const r of results) expect([r.line, r.code, r.code ? r.err : ""]).toEqual([r.line, 0, ""]);

      const print = ready[0]!;
      expect(print).not.toContain("<");
      const pasted = await paste(`${print} --no-run`);
      expect([print, pasted.code, pasted.code ? pasted.err : ""]).toEqual([print, 0, ""]);
      expect(loadApproval(t.f, ref, gate)).toMatchObject({ decision: "approved" });
      if (gate === "A") afterA?.(ref);
      play = await go();
    }
    expect([visited, play.status, play.statusMessage]).toEqual([gates, "done", play.statusMessage]);
  });
}
