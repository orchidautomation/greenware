/**
 * A function whose build record, Verify report or snapshot was changed or lost: Gate B refuses the yes that Publish would
 * only stop on, no screen offers it, and the command it prints ends in a published function.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { loadApproval } from "../src/core/gates.ts";
import { listInbox } from "../src/core/inbox.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { approveShown, decideShown, tempFactory } from "./helpers.ts";

setDefaultTimeout(120_000);
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const ref: PlayRef = { client: "acme", id: "p" };
const REASON = "The client has no closed-won history yet";
const made: string[] = [];
const base = {} as Record<"gate" | "publish", Factory>;
afterAll(() => {
  for (const root of made) rmSync(root, { recursive: true, force: true });
});
const copy = (f: Factory): Factory => {
  const to = mkdtempSync(join(tmpdir(), "gw-function-"));
  made.push(to);
  cpSync(f.root, to, { recursive: true });
  return loadFactory(to);
};
const go = (f: Factory) => advance(f, ref, { runner: new ScriptedRunner("function"), maxSteps: 20 });
const approveB = (f: Factory) => decideShown(f, ref, { gate: "B", decision: "approved", acceptUnverified: REASON });
const file = (f: Factory, name: string) => join(playDir(f, ref), name);

beforeAll(async () => {
  const { f } = tempFactory();
  made.push(f.root);
  createPlay(f, "acme", "Create a reusable domain-normalization function", { id: ref.id });
  if ((await go(f)).stage === "clarify") acceptAllDefaults(f, ref);
  await go(f);
  approveShown(f, ref, { waiveGold: REASON });
  expect(await go(f)).toMatchObject({ stage: "gate_b", status: "gate" });
  base.gate = f;
  base.publish = copy(f);
  approveB(base.publish);
});

/** Runs a line in a shell, as a person pastes it. */
async function paste(f: Factory, line: string): Promise<{ code: number; said: string }> {
  const p = Bun.spawn(["bash", "-c", `gw() { bun ${JSON.stringify(MAIN)} "$@"; }\n${line}`], { env: { ...process.env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, said: `${out}${err}`.replace(/\s+(?:\\\s+)?/g, " ") };
}
const back = (said: string) => /gw (?:reject|reopen) acme\/p --gate B --comment "[^"]*"/.exec(said)?.[0].replace(/<[^<>]*>/g, "record it again");

const HURT: [what: string, hurt: (f: Factory) => void, says: string][] = [
  ...["build.json", "verification.json", "verification.md"].flatMap((name): [string, (f: Factory) => void, string][] => [
    [`${name} edited`, (f) => appendFileSync(file(f, name), "\n"), "changed after Verify tested the function"],
    [`${name} gone`, (f) => rmSync(file(f, name)), `${name} is missing`],
  ]),
  ["snapshot.json gone", (f) => rmSync(file(f, "snapshot.json")), "snapshot.json is missing"],
];

/** Built, tested, approved and published again. */
const TO_THE_END = new Set(["build.json edited", "snapshot.json gone"]);

describe("a function with", () => {
  test.each(HURT)("%s: Gate B refuses it, and the way back ends in a published function", async (what, hurt, says) => {
    const f = copy(base.gate);
    expect(nextStep(f, loadPlay(f, ref)).action).toBe("approve_gate");
    hurt(f);
    const [show, yes] = await Promise.all([paste(f, "gw show acme/p"), paste(copy(f), `gw approve acme/p --gate B --accept-unverified "${REASON}"`)]);
    expect(yes.said).toContain(says);
    expect([yes.code === 0, show.code]).toEqual([false, 0]);
    expect(loadApproval(f, ref, "B")).toBeNull();
    expect(show.said).toContain(says);
    expect(show.said).not.toMatch(/review and decide|gw approve acme\/p/);
    const command = nextStep(f, loadPlay(f, ref)).command!;
    expect([back(show.said), back(yes.said)]).toEqual([command, command]);
    expect(listInbox(f).map((x) => x.next)).toEqual([command]);

    expect((await paste(f, `${command} --no-run`)).code).toBe(0);
    expect(loadPlay(f, ref)).toMatchObject({ stage: "build", status: "ready" });
    if (!TO_THE_END.has(what)) return; // the same command, from the same stage
    expect(await go(f)).toMatchObject({ stage: "gate_b", status: "gate" });
    approveB(f);
    expect((await go(f)).status).toBe("done");
  });

  test.each(HURT)("%s after the approval: Publish stops, and the way back is taken", async (_what, hurt) => {
    const f = copy(base.publish);
    hurt(f);
    const { status, statusMessage } = await go(f);
    expect([status, existsSync(file(f, "published.json"))]).toEqual(["blocked", false]);
    expect((await paste(f, `${back(statusMessage!)} --no-run`)).code).toBe(0);
    expect(loadPlay(f, ref)).toMatchObject({ stage: "build", status: "ready" });
  });
});
