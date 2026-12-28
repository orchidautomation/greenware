/**
 * A record of the review cut short, each in turn, at both gates: the review is still drawn, no screen fails, and the way
 * back it prints is taken. What only a person can put back (a play that is damaged) names the file and `gw doctor`.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { soundStep } from "../src/cli/views.ts";
import { advance } from "../src/core/engine.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { playDamage } from "../src/core/inbox.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { nowLines } from "../src/tui/now.ts";
import { approveShown, tempFactory } from "./helpers.ts";

setDefaultTimeout(120_000);
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const ref: PlayRef = { client: "acme", id: "p" };
const made: string[] = [];
const base = {} as Record<"A" | "B", Factory>;
afterAll(() => {
  for (const root of made) rmSync(root, { recursive: true, force: true });
});
const copy = (f: Factory): Factory => {
  const to = mkdtempSync(join(tmpdir(), "gw-review-"));
  made.push(to);
  cpSync(f.root, to, { recursive: true });
  return loadFactory(to);
};
const go = (f: Factory) => advance(f, ref, { runner: new ScriptedRunner("lookalikes"), maxSteps: 20 });

beforeAll(async () => {
  const { f } = tempFactory();
  made.push(f.root);
  createPlay(f, "acme", "lookalikes off last 45 days of closed-won", { id: ref.id });
  if ((await go(f)).stage === "clarify") acceptAllDefaults(f, ref);
  expect(await go(f)).toMatchObject({ stage: "gate_a", status: "gate" });
  base.A = copy(f);
  approveShown(f, ref, { waiveGold: "The client has no closed-won history yet" });
  expect(await go(f)).toMatchObject({ stage: "gate_b", status: "gate" });
  base.B = f;
});

/** Runs a line in a shell, as a person pastes it. */
async function paste(f: Factory, line: string): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(["bash", "-c", `gw() { bun ${JSON.stringify(MAIN)} "$@"; }\n${line}`], { env: { ...process.env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, out, err };
}

/**
 * `drawn`: the review is there, with the way back. `named`: too much rests on the file to show anything else, so the file
 * and the command that has it written again are all it says. `person`: only somebody who has the file can put it back.
 */
const RECORDS: Record<"A" | "B", [name: string, how: "drawn" | "named" | "person"][]> = {
  A: [["spec.md", "drawn"], ["contract.json", "drawn"], ["plan.md", "drawn"], ["golive.md", "drawn"], ["requirements.json", "drawn"], ["prereqs.json", "named"], ["audience-counts.json", "drawn"], ["questions.json", "person"]],
  B: [["snapshot.json", "drawn"], ["verification.json", "drawn"], ["verification.md", "drawn"], ["audit.json", "drawn"], ["audit.md", "drawn"], ["build.json", "drawn"], ["contract.json", "drawn"], ["spec.md", "drawn"], ["plan.md", "drawn"], ["golive.md", "drawn"], ["requirements.json", "drawn"], ["prereqs.json", "named"], ["approvals/A.json", "drawn"], ["setup.json", "person"], ["questions.json", "person"]],
};

for (const gate of ["A", "B"] as const) {
  describe(`Gate ${gate}`, () => {
    test.concurrent.each(RECORDS[gate])("%s cut short: the review is drawn, and its way back is taken", async (name, how) => {
      const f = copy(base[gate]);
      const file = join(playDir(f, ref), name);
      writeFileSync(file, readFileSync(file, "utf8").slice(0, 40));

      const [details, json] = await Promise.all([paste(f, "gw show acme/p --details"), paste(f, "gw show acme/p --json")]);
      const play = loadPlay(f, ref);
      const step = soundStep(f, play);
      if (how === "person") {
        expect(playDamage(f, play)?.file).toBe(`plays/acme/p/${name}`);
        expect([step.action, step.command]).toEqual(["repair", "gw doctor"]);
        for (const x of [details, json]) expect(`${x.out}${x.err}`.replace(/\s+/g, " ")).toMatch(new RegExp(`plays/acme/p/${name}.*gw doctor`));
        return;
      }
      if (how === "named") {
        const said = [details, json].filter((x) => x.code).map((x) => `${x.out}${x.err}`.replace(/\s+/g, " ").replaceAll('\\"', '"'));
        const ways = said.map((x) => (expect(x).toContain(`plays/acme/p/${name}`), /gw reject acme\/p --gate [AB] --to plan --comment "[^"]*"/.exec(x)?.[0]));
        expect([...new Set(ways)]).toEqual([expect.any(String)]);
        expect(await paste(f, `${ways[0]} --no-run`)).toMatchObject({ code: 0 });
        return;
      }
      expect(details).toMatchObject({ code: 0, out: expect.stringContaining(`Gate ${gate}`) });
      expect(json.code).toBe(0);
      expect(JSON.parse(json.out)).toMatchObject({ ref: "acme/p", next: { command: expect.stringContaining(step.command!) } });
      expect(nowLines(f, play).length).toBeGreaterThan(3);
      // Approving is still offered only where nothing the gate rests on is hurt: then the way back is the other choice.
      const back = step.action === "approve_gate" ? step.alternatives!.find((x) => x.action === "reject_gate")!.command! : step.command!;
      expect([name, back]).toEqual([name, expect.stringMatching(new RegExp(`^gw reject acme/p --gate ${gate} `))]);
      expect([back, await paste(f, `${back.replace(/<[^<>]*>/g, "write it again")} --no-run`)]).toEqual([back, expect.objectContaining({ code: 0 })]);
    });
  });
}
