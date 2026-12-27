/**
 * Gate B under a Gate A approval that doesn't count any more: a file it covers was changed, or the signed approval was
 * edited or lost (ORCHID-770). Publish would only stop on it, so Gate B refuses the yes before it is given, and every
 * command gw prints there is taken, and ends in a published play.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { inFlightReplans } from "../src/core/gate-replan.ts";
import { gateApprovalProblem, loadApproval } from "../src/core/gates.ts";
import { listInbox, playDamage } from "../src/core/inbox.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, listPlays, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { nowLines } from "../src/tui/now.ts";
import { soundStep } from "../src/cli/views.ts";
import { approveShown, decideShown, tempFactory } from "./helpers.ts";

setDefaultTimeout(120_000);
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const ref: PlayRef = { client: "acme", id: "p" };
const REASON = "The client has no closed-won history yet";
const KINDS = { workflow: ["lookalikes", "lookalikes off last 45 days of closed-won"], function: ["function", "Create a reusable domain-normalization function"] } as const;
type Kind = keyof typeof KINDS;

const made: string[] = [];
const base = {} as Record<Kind, Factory>;
afterAll(() => {
  for (const root of made) rmSync(root, { recursive: true, force: true });
});
const copy = (f: Factory): Factory => {
  const to = mkdtempSync(join(tmpdir(), "gw-ended-"));
  made.push(to);
  cpSync(f.root, to, { recursive: true });
  return loadFactory(to);
};
const go = (f: Factory, kind: Kind) => advance(f, ref, { runner: new ScriptedRunner(KINDS[kind][0]), maxSteps: 20 });
const approveB = (f: Factory, kind: Kind) => decideShown(f, ref, { gate: "B", decision: "approved", acceptUnverified: REASON, ...(kind === "workflow" ? { ackNoStandards: true } : {}) });

beforeAll(async () => {
  for (const kind of Object.keys(KINDS) as Kind[]) {
    const { f } = tempFactory();
    made.push(f.root);
    createPlay(f, "acme", KINDS[kind][1], { id: ref.id });
    if ((await go(f, kind)).stage === "clarify") acceptAllDefaults(f, ref);
    await go(f, kind);
    approveShown(f, ref, { waiveGold: REASON });
    expect(await go(f, kind)).toMatchObject({ stage: "gate_b", status: "gate" });
    base[kind] = f;
  }
});

const file = (f: Factory, name: string) => join(playDir(f, ref), name);
const change = (name: string, by: (text: string) => string) => (f: Factory) => writeFileSync(file(f, name), by(readFileSync(file(f, name), "utf8")));
/** `undo`: gw signed the file, so putting it back is the first way on. */
const CHANGES: { what: string; name: string; only?: Kind; undo?: true; hurt: (f: Factory) => void }[] = [
  { what: "a line added to spec.md", name: "spec.md", hurt: (f) => appendFileSync(file(f, "spec.md"), "\nOnly companies in Austria.\n") },
  { what: "an assertion changed in contract.json", name: "contract.json", hurt: change("contract.json", (t) => t.replace(/"statement": *"/, '"statement": "Changed: ')) },
  { what: "a line added to plan.md", name: "plan.md", only: "workflow", hurt: (f) => appendFileSync(file(f, "plan.md"), "\nWrite the result to another list.\n") },
  { what: "approvals/A.json edited", name: "approvals/A.json", undo: true, hurt: change("approvals/A.json", (t) => t.replace(/"by": *"[^"]*"/, '"by": "someone-else"')) },
  { what: "approvals/A.json cut short", name: "approvals/A.json", undo: true, hurt: change("approvals/A.json", (t) => t.slice(0, 40)) },
  { what: "approvals/A.json gone", name: "approvals/A.json", undo: true, hurt: (f) => rmSync(file(f, "approvals/A.json")) },
  { what: "setup.json gone", name: "setup.json", only: "workflow", undo: true, hurt: (f) => rmSync(file(f, "setup.json")) },
];

/** Runs a line in a shell, as a person pastes it. */
async function paste(f: Factory, line: string): Promise<{ code: number; err: string }> {
  const p = Bun.spawn(["bash", "-c", `gw() { bun ${JSON.stringify(MAIN)} "$@" $([ "$1" = stop ] || echo --no-run); }\n${line}`], { env: { ...process.env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", NO_COLOR: "1" }, stdout: "ignore", stderr: "pipe" });
  const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
  return { code, err };
}
/** Every command in a text that moves a play, whole. */
const commandsIn = (text: string): string[] => [...text.matchAll(/gw (?:reject|reopen|retry|stop) acme\/p\b(?: --(?:gate|to) \w+| --comment "[^"]*")*(?: && gw reopen acme\/p(?: --gate \w+| --comment "[^"]*")*)?/g)].map((m) => m[0]);
const filled = (command: string) => command.replace(/<[^<>]*>/g, "Check the companies against the plan again");

for (const kind of Object.keys(KINDS) as Kind[]) {
  describe(`a ${kind} at Gate B`, () => {
    for (const c of CHANGES.filter((x) => (x.only ?? kind) === kind)) {
      test(`${c.what}: the yes is refused before it is given, and every command printed works`, async () => {
        const f = copy(base[kind]);
        const before = readFileSync(file(f, c.name), "utf8");
        expect(nextStep(f, loadPlay(f, ref)).action).toBe("approve_gate");
        c.hurt(f);

        const refused = ((): string => {
          try {
            approveB(f, kind);
          } catch (e) {
            return (e as Error).message;
          }
          throw new Error("Gate B took the yes");
        })();
        expect(refused).toStartWith("Gate B: ");
        expect([loadApproval(f, ref, "B"), loadPlay(f, ref).stage]).toEqual([null, "gate_b"]);

        // The next step, gw recheck, the inbox and the board say so before anybody is asked for a yes.
        const next = nextStep(f, loadPlay(f, ref));
        const found = inFlightReplans(f, listPlays(f));
        expect(found.map((x) => x.command)).toEqual([next.command!]);
        expect(next).toMatchObject({ needsHuman: true, replan: true });
        const board = nowLines(f, loadPlay(f, ref)).map((l) => l.text).join("\n");
        for (const said of [refused, next.reason, found[0]!.checks.join(), board]) expect([said, /restore the file from git/i.test(said)]).toEqual([said, Boolean(c.undo)]);
        expect(listInbox(f).map((x) => x.title)).toEqual([expect.stringContaining(c.undo ? "a signed file was changed" : "replan needed")]);
        expect(board).toContain("Approving is refused");

        const all = [...new Set([next.command!, ...[refused, next.reason, gateApprovalProblem(f, ref, "A"), board].flatMap(commandsIn)].map(filled))];
        await Promise.all(all.map(async (command) => {
          const x = copy(f);
          expect([command, await paste(x, command)]).toEqual([command, { code: 0, err: expect.anything() }]);
          // Planned again, and approved at both gates by somebody who saw them.
          await go(x, kind);
          expect([command, loadPlay(x, ref)]).toEqual([command, expect.objectContaining({ stage: "gate_a", status: "gate" })]);
          approveShown(x, ref, { waiveGold: REASON });
          await go(x, kind);
          approveB(x, kind);
          expect([command, (await go(x, kind)).status]).toEqual([command, "done"]);
        }));

        // Put back as it was, Gate B takes the yes.
        writeFileSync(file(f, c.name), before);
        approveB(f, kind);
        expect((await go(f, kind)).status).toBe("done");
        expect(existsSync(file(f, "published.json"))).toBe(true);
      });
    }
  });
}

for (const [what, by] of [["edited", (t: string) => t.replace(/"appliedAt": *"20/, '"appliedAt": "19')], ["cut short", (t: string) => t.slice(0, 40)]] as const) {
  // Only that file says which signals a person made, so planning again ends at a Gate A that refuses it too: no command is offered for it.
  test(`setup.json ${what} at Gate B: the yes is refused, every view says to put the file back, and then it is taken`, async () => {
    const f = copy(base.workflow);
    const before = readFileSync(file(f, "setup.json"), "utf8");
    change("setup.json", by)(f);
    expect(readFileSync(file(f, "setup.json"), "utf8")).not.toBe(before);
    expect(() => approveB(f, "workflow")).toThrow(/^Gate B: nothing was approved, because acme\/p is damaged .*Nothing is approved or created until that is settled.*next: gw doctor$/s);
    expect(loadApproval(f, ref, "B")).toBeNull();
    expect(soundStep(f, loadPlay(f, ref))).toMatchObject({ action: "repair", command: "gw doctor", needsHuman: true });
    expect(inFlightReplans(f, listPlays(f))).toMatchObject([{ ref: "acme/p", damaged: true, command: "gw doctor", checks: [expect.stringContaining("Nothing is approved or created until that is settled")] }]);
    expect(playDamage(f, loadPlay(f, ref))?.file).toBe("plays/acme/p/setup.json");
    const doctor = Bun.spawnSync(["bun", MAIN, "doctor"], { env: { ...process.env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", NO_COLOR: "1", COLUMNS: "400" } });
    expect(doctor.stdout.toString().replace(/\s+/g, " ")).toContain("restore plays/acme/p/setup.json from git");

    writeFileSync(file(f, "setup.json"), before);
    expect(nextStep(f, loadPlay(f, ref)).action).toBe("approve_gate");
    approveB(f, "workflow");
    expect((await go(f, "workflow")).status).toBe("done");
  });
}
