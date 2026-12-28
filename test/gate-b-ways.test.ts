/**
 * The command a gate prints works as printed (ORCHID-793): each one is read off the screen `gw show` prints, pasted into a
 * shell unchanged, and does what is said beside it, for every mix of open checks, to-dos and standards.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { writeSignedRecord } from "../src/core/artifacts.ts";
import { unknownCost } from "../src/core/credits.ts";
import { advance } from "../src/core/engine.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { exportCommands } from "../src/core/gate-b-ways.ts";
import { gateHash, loadApproval } from "../src/core/gates.ts";
import { boundTo, nextStep, showFirst, waysOf } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, playDir, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { fitsNow, isReady, readyReason } from "../src/core/ready-reason.ts";
import { loadSetup, recordPersonTodoDone } from "../src/core/setup.ts";
import { setStandard } from "../src/core/standards.ts";
import { reportHash } from "../src/core/verify-evidence.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { auditedPlay, decideRead as decideGate, decideShown, tempFactory } from "./helpers.ts";

setDefaultTimeout(120_000);
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const REF: PlayRef = { client: "acme", id: "p-01" };
const ORG = { key: "salesforce.org", what: "Confirm the connected Salesforce org is Acme's production one", neededBy: "launch", brings: "nothing" };
const MOVES = { key: "gold.moves", what: "Load the past champion moves list", neededBy: "launch", brings: "nothing" };
const CHANNEL = { key: "slack.channel", what: "Name the Slack channel", neededBy: "launch", setting: { name: "slack_channel", where: "Slack", kind: "text" } };

const made: string[] = [];
const bases = new Map<string, Factory>();
afterAll(() => made.forEach((root) => rmSync(root, { recursive: true, force: true })));

async function atGateB(external: object[], standards: boolean): Promise<Factory> {
  const { f } = tempFactory({ gold: true });
  made.push(f.root);
  if (standards) setStandard(f, "acme", { key: "reach.company.exclude", rule: "Never contact existing customers", implementation: "Suppression audience" });
  const scripted = new ScriptedRunner("lookalikes");
  const runner: Runner = {
    name: "scripted",
    runStage: async (ctx) => {
      const r = await scripted.runStage(ctx);
      const p = join(ctx.dir, "prereqs.json");
      if (ctx.stage === "plan") writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), external }));
      return r;
    },
  };
  createPlay(f, "acme", "lookalikes", { id: REF.id });
  await advance(f, REF, { runner });
  acceptAllDefaults(f, REF);
  await advance(f, REF, { runner });
  if (loadPlay(f, REF).stage !== "gate_a") throw new Error(`stopped at ${loadPlay(f, REF).stage}: ${loadPlay(f, REF).statusMessage}`);
  decideGate(f, REF, { gate: "A", decision: "approved" });
  const play = await advance(f, REF, { runner, maxSteps: 30 });
  if (play.stage !== "gate_b" || play.status !== "gate") throw new Error(`stopped at ${play.stage}: ${play.statusMessage}`);
  return f;
}
beforeAll(async () => {
  for (const standards of [true, false]) {
    bases.set(String(standards), await atGateB([ORG, MOVES], standards));
  }
});

const CHECKS = { confirmed: {}, unverified: { A2: "unverified", A3: "unverified" }, failed: { A1: "failed" }, both: { A1: "failed", A2: "unverified" } } as const;
type Checks = keyof typeof CHECKS;
type Todos = "none" | "one" | "two" | "value";

/** Verify's verdicts as they would be with these checks open, on a report the engine stands behind. */
function verdicts(f: Factory, open: Record<string, string>): void {
  const p = join(playDir(f, REF), "verification.json");
  const report = JSON.parse(readFileSync(p, "utf8"));
  report.verdicts = report.verdicts.map((v: { id: string }) => (open[v.id] ? { ...v, status: open[v.id], evidence: "no rows to test it on" } : { ...v, assumptions: undefined }));
  writeFileSync(p, JSON.stringify(report));
  savePlay(f, { ...loadPlay(f, REF), verifiedReportHash: reportHash(f, REF) });
}
function copyOf(f: Factory): Factory {
  const root = mkdtempSync(join(tmpdir(), "gw-test-"));
  made.push(root);
  cpSync(f.root, root, { recursive: true });
  return loadFactory(root);
}
function play(checks: Checks, todos: Todos, standards: boolean): Factory {
  const f = copyOf(bases.get(String(standards))!);
  verdicts(f, CHECKS[checks]);
  if (todos === "value") {
    // A value owed beside the to-do: written in at the gate, because the sample plan has no step to hold one.
    const p = join(playDir(f, REF), "prereqs.json");
    writeFileSync(p, JSON.stringify({ ...JSON.parse(readFileSync(p, "utf8")), external: [ORG, CHANNEL] }));
    const { mac: _mac, ...setup } = JSON.parse(readFileSync(join(playDir(f, REF), "setup.json"), "utf8"));
    const like = setup.external.find((x: { key: string }) => x.key === ORG.key);
    writeSignedRecord(f, join(playDir(f, REF), "setup.json"), "setup.json", { ...setup, external: [like, { ...like, ...CHANNEL }] });
    // Gate A covered it, as it does when the plan had it from the start.
    writeSignedRecord(f, join(playDir(f, REF), "approvals", "A.json"), "approval", { ...loadApproval(f, REF, "A")!, artifactHash: gateHash(f, REF, "A") });
  }
  if (todos === "none" || todos === "one") recordPersonTodoDone(f, REF, MOVES.key, { by: "dana" });
  if (todos === "none") recordPersonTodoDone(f, REF, ORG.key, { by: "dana" });
  return f;
}

/** Runs a line in a shell, as a person pastes it. */
async function paste(f: Factory, line: string) {
  const p = Bun.spawn(["bash", "-c", `gw() { bun ${JSON.stringify(MAIN)} "$@"; }\n${line}`], { stdout: "pipe", stderr: "pipe", env: { ...process.env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", COLUMNS: "100", NO_COLOR: "1" } });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out, err };
}
/** The commands under the last `next:` of the screen, in order. */
const printed = (out: string): string[] => {
  const tail = out.slice(out.lastIndexOf("\nnext: ") + 1).trimEnd().split("\n");
  return tail[0]!.startsWith("next: gw ") ? [tail[0]!.slice("next: ".length).replace(/ {2,}# .*$/, "")] : tail.filter((l) => l.startsWith("    gw ")).map((l) => l.trim());
};

const cases = (Object.keys(CHECKS) as Checks[]).flatMap((checks) => (["none", "one", "two", "value"] as const).flatMap((todos) => [true, false].map((standards) => ({ checks, todos, standards }))));

for (const checks of Object.keys(CHECKS) as Checks[]) {
  test(`checks ${checks}: every command gw show prints does what it says, as printed`, async () => {
    const left = cases.filter((c) => c.checks === checks);
    const each = async ({ todos, standards }: (typeof cases)[number]) => {
      const at = `${checks}, to-dos ${todos}, standards ${standards}`;
      const f = play(checks, todos, standards);
      const shown = await paste(f, "gw show acme/p-01");
      const commands = printed(shown.out);
      expect([at, commands.length]).toEqual([at, todos === "one" || todos === "two" ? 2 : 1]);
      const json = JSON.parse((await paste(f, "gw show acme/p-01 --json")).out).next;
      expect([at, json.command === null ? json.alternatives.filter((a: { action: string }) => a.action === "approve_gate").map((a: { command: string }) => a.command) : [json.command]]).toEqual([at, commands]);
      if (todos === "value") {
        // The one blank there is: a value only the person has. Then the draft has to be built with it.
        expect(commands[0]).toBe('gw todo done acme/p-01 slack.channel --value "<value>"');
        const saved = await paste(f, commands[0]!.replace("<value>", "C0123"));
        expect([at, saved.code, saved.err]).toEqual([at, 0, expect.not.stringContaining("gw: ")]);
        const [then] = printed((await paste(f, "gw show acme/p-01")).out);
        expect(then).toBe('gw reject acme/p-01 --gate B --to build --comment "use the values I supplied"');
        expect([at, (await paste(f, `${then} --no-run`)).code, loadPlay(f, REF).stage]).toEqual([at, 0, "build"]);
        return;
      }
      for (const command of commands) {
        const own = copyOf(f);
        const r = await paste(own, command);
        expect([at, command, r.code, r.err.split("\n").filter((l) => l.startsWith("gw: "))]).toEqual([at, command, 0, []]);
        const approval = loadApproval(own, REF, "B")!;
        expect([at, loadPlay(own, REF).status, existsSync(join(playDir(own, REF), "published.json"))]).toEqual([at, "done", true]);
        const without = commands.length === 2 && command === commands[1];
        const open = todos === "two" ? [ORG.key, MOVES.key] : todos === "one" ? [ORG.key] : [];
        expect([at, approval.acknowledgedTodos ?? []]).toEqual([at, without ? open : []]);
        expect([at, loadSetup(own, REF)!.external.filter((x) => open.includes(x.key) && x.status === "done").length]).toEqual([at, without ? 0 : open.length]);
        expect([at, approval.acknowledgedNoStandards ?? false]).toEqual([at, !standards]);
        // The reason names exactly the checks that are open.
        const named = (status: string) => Object.entries(CHECKS[checks]).filter(([, s]) => s === status).map(([id]) => id);
        expect([at, approval.acceptUnverified]).toEqual([at, named("unverified").length ? readyReason("--accept-unverified", named("unverified")) : undefined]);
        expect([at, approval.acceptFailed]).toEqual([at, named("failed").length ? readyReason("--accept-failed", named("failed")) : undefined]);
      }
    };
    // Four at a time: each one starts gw several times.
    await Promise.all(Array.from({ length: 4 }, async () => {
      for (let next = left.shift(); next; next = left.shift()) await each(next);
    }));
  });
}

const B = { gate: "B", decision: "approved", ackNoStandards: true } as const;
const refusal = (run: () => unknown): string => {
  try {
    run();
  } catch (e) {
    return (e as Error).message;
  }
  throw new Error("it was not refused");
};

test("the reason gw writes counts only for the checks open now; once they change it is refused with the command that fits, which works", async () => {
  const f = play("unverified", "none", false);
  // Named another list: one short, one too many, or one since confirmed.
  for (const ids of [["A2"], ["A2", "A3", "A4"], ["A1"]]) {
    const said = refusal(() => decideShown(f, REF, { ...B, acceptUnverified: readyReason("--accept-unverified", ids) }));
    expect(said).toStartWith(`Gate B: nothing was approved, because the checks that --accept-unverified "${readyReason("--accept-unverified", ids)}" names aren't the ones open now. Now A2, A3 are not confirmed on real records: `);
    expect(said).toContain(`--accept-unverified "${readyReason("--accept-unverified", ["A2", "A3"])}"`);
    // Letting words stand doesn't make a list that isn't true pass.
    expect(refusal(() => decideShown(f, REF, { ...B, asIs: true, acceptUnverified: readyReason("--accept-unverified", ids) }))).toStartWith("Gate B: nothing was approved, because the checks");
  }
  expect(loadApproval(f, REF, "B")).toBeNull();
  // A check that failed since is named beside it, and in the command.
  const failed = play("both", "none", false);
  const both = refusal(() => decideShown(failed, REF, { ...B, acceptUnverified: readyReason("--accept-unverified", ["A2", "A3"]) }));
  expect(both).toContain("The command also accepts A1, which failed.");
  const command = /If that is what you accept: (gw approve .*)$/.exec(both)![1]!;
  expect(await paste(failed, `${command} --no-run`)).toMatchObject({ code: 0 });
  expect(loadApproval(failed, REF, "B")).toMatchObject({ acceptUnverified: readyReason("--accept-unverified", ["A2"]), acceptFailed: readyReason("--accept-failed", ["A1"]) });
  // Nothing open any more: no reason is needed.
  const none = play("confirmed", "none", false);
  expect(refusal(() => decideShown(none, REF, { ...B, acceptUnverified: readyReason("--accept-unverified", ["A2"]) }))).toContain("Now no check needs that reason.");
});

test("gw's reason with anything added is shown back, and somebody's own words are theirs", () => {
  const f = play("unverified", "none", false);
  const ready = readyReason("--accept-unverified", ["A2", "A3"]);
  for (const own of [`${ready} once Sam is back`, `${ready}. Not before Monday`, `${readyReason("--accept-unverified", ["A2"])} and the rest`, "once Sam is back"]) {
    expect([own, isReady("--accept-unverified", own)]).toEqual([own, false]);
    expect([own, refusal(() => decideShown(f, REF, { ...B, acceptUnverified: own, confirmed: undefined }))]).toEqual([own, expect.stringContaining("Nothing was approved yet. This is your reason")]);
  }
  decideShown(f, REF, { ...B, acceptUnverified: "I read every draft myself before anything goes out" });
  expect(loadApproval(f, REF, "B")!.acceptUnverified).toBe("I read every draft myself before anything goes out");
  expect(fitsNow("--accept-unverified", readyReason("--accept-unverified", ["A3", "A2"]), ["A2", "A3"])).toBe(true);
});

test("with to-dos open nothing is the one next command: a view without the review points at gw show, and a bound one binds both ways", () => {
  const f = play("unverified", "two", false);
  const next = nextStep(f, loadPlay(f, REF));
  expect([next.command, waysOf(next).length]).toEqual([null, 2]);
  expect(next.reason).toEndWith("There are two ways on, and which one is the user's choice: gw recommends neither");
  expect(waysOf(next).map((w) => w.reason)).toEqual([
    "do salesforce.org and gold.moves first; once they are done, this records them done and publishes",
    "publish now, without salesforce.org and gold.moves; until they are done: salesforce.org: the plan doesn't say what depends on it; gold.moves: whatever depends on those records has nothing to work on",
  ]);
  const elsewhere = showFirst(next);
  expect([elsewhere.command, elsewhere.alternatives!.map((a) => a.action)]).toEqual(["gw show acme/p-01", ["reject_gate"]]);
  for (const w of waysOf(boundTo(next, "ab".repeat(32)))) expect(w.command).toEndWith(` --expect ${"ab".repeat(32)}`);
});

test("a play that keeps its results in its own result step says how to fetch them, at Gate B and once it is done", async () => {
  const f = play("confirmed", "none", true);
  const build = join(playDir(f, REF), "build.json");
  expect(exportCommands(f, loadPlay(f, REF))).toEqual([]);
  expect((await paste(f, "gw show acme/p-01")).out).not.toContain("gw export");
  const body = JSON.parse(readFileSync(build, "utf8"));
  const nodes = (names: string[]) => writeFileSync(build, JSON.stringify({ ...body, nodes: [...body.nodes, ...names.map((name, i) => ({ ...body.nodes[0], id: `n_result${i}`, name }))] }));
  nodes(["[GREENWARE] result t_abc123"]);
  expect(exportCommands(f, loadPlay(f, REF))).toEqual(["gw export acme/p-01 --table t_abc123"]);
  nodes(["[GREENWARE] result"]);
  savePlay(f, auditedPlay(f, loadPlay(f, REF)));
  const atGate = await paste(f, "gw show acme/p-01");
  expect(atGate.out.replace(/\s+/g, " ")).toContain("Once it is live and has run, this fetches its results as a CSV: gw export acme/p-01");
  const published = await paste(f, printed(atGate.out)[0]!);
  expect([published.code, published.out]).toEqual([0, expect.stringContaining("To get its results as a CSV, for the runs finished so far: gw export acme/p-01\n")]);
  expect((await paste(f, "gw show acme/p-01")).out).toContain("To get its results as a CSV, for the runs finished so far: gw export acme/p-01\n");
});

test("a cost nobody knows is said in words, with why", () => {
  const { f } = tempFactory();
  made.push(f.root);
  createPlay(f, "acme", "lookalikes", { id: REF.id });
  expect(unknownCost(f, REF)).toBe("cost per run not known: no whole test run has finished, there is no draft yet for Clay to estimate, and there is no plan yet");
  writeFileSync(join(playDir(f, REF), "plan.md"), "# Plan\n\n## Cost estimate\n\n- one enrichment per account\n");
  expect(unknownCost(f, REF)).toEndWith("and the plan gives no figure");
});

test("a comment that isn't a yes: the command its refusal prints is for Gate B, holds all the approval needs, and works as pasted", async () => {
  const words = "hold off until the client signs";
  for (const [checks, todos, standards, seen] of [["unverified", "none", false, false], ["both", "two", false, true], ["confirmed", "one", true, true]] as const) {
    const at = `${checks}, to-dos ${todos}, shown ${seen}`;
    const f = play(checks, todos, standards);
    // As a client without past results has it: only Gate A can take a reason for that.
    rmSync(join(f.root, "clients", "acme", "gold"), { recursive: true, force: true });
    if (seen) await paste(f, "gw show acme/p-01");
    const r = await paste(f, `gw approve acme/p-01 --gate B --comment '${words}' --ack-no-standards`);
    expect([at, r.code, loadApproval(f, REF, "B")]).toEqual([at, 1, null]);
    expect(r.err).toContain(`Nothing was approved: "${words}" isn't a plain yes`);
    expect([at, r.err + r.out]).toEqual([at, expect.not.stringMatching(/--gate A|waive-gold|past results/)]);
    // What it gives a yes to is named, and the review nobody was shown is printed.
    if (checks !== "confirmed") expect(r.err).toContain("A2, not confirmed on real records".replace("A2", checks === "both" ? "A2" : "A2, A3"));
    if (todos !== "none") expect(r.err).toContain("publishing without salesforce.org");
    expect([at, r.err.includes("The review now:")]).toEqual([at, !seen]);
    const command = /changing nothing: (gw approve .* --as-is)\. To send it back/.exec(r.err)![1]!;
    expect(command).toMatch(/^gw approve acme\/p-01 --gate B .* --expect [0-9a-f]{64} --as-is$/);
    const yes = await paste(f, `${command} --no-run`);
    expect([at, yes.code, yes.err]).toEqual([at, 0, expect.not.stringContaining("gw: ")]);
    expect(loadApproval(f, REF, "B")).toMatchObject({ decision: "approved", comment: words });
  }
});
