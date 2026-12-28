/**
 * Build's record of the draft (snapshot.json) is damaged or lost once Verify has passed (ORCHID-770). Nothing is approved
 * or published without it, and going back or retiring never needs it: every command gw prints there is taken, and what
 * goes back ends in a published play.
 */
import { afterAll, beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { type Factory, loadFactory } from "../src/core/factory.ts";
import { inFlightReplans } from "../src/core/gate-replan.ts";
import { loadApproval } from "../src/core/gates.ts";
import { listInbox } from "../src/core/inbox.ts";
import { signRecord } from "../src/core/integrity.ts";
import { nextStep } from "../src/core/next.ts";
import { createPlay, listPlays, loadPlay, type PlayRef, playDir, readEvents } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { nowLines } from "../src/tui/now.ts";
import { approveShown, decideShown, tempFactory } from "./helpers.ts";

setDefaultTimeout(120_000);
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const ref: PlayRef = { client: "acme", id: "p" };
const REASON = "The client has no closed-won history yet";
const MAYBE_LIVE = "Greenware couldn't check the draft for golive.md's go-live values: its snapshot.json";

const made: string[] = [];
/** A play that waits at Gate B, and the same play approved there. */
const base = {} as Record<"gate" | "publish", Factory>;
afterAll(() => {
  for (const root of made) rmSync(root, { recursive: true, force: true });
});
const copy = (f: Factory): Factory => {
  const to = mkdtempSync(join(tmpdir(), "gw-record-"));
  made.push(to);
  cpSync(f.root, to, { recursive: true });
  return loadFactory(to);
};
const go = (f: Factory) => advance(f, ref, { runner: new ScriptedRunner("lookalikes"), maxSteps: 20 });
const approveB = (f: Factory) => decideShown(f, ref, { gate: "B", decision: "approved", acceptUnverified: REASON, ackNoStandards: true });

beforeAll(async () => {
  const { f } = tempFactory();
  made.push(f.root);
  createPlay(f, "acme", "lookalikes off last 45 days of closed-won", { id: ref.id });
  if ((await go(f)).stage === "clarify") acceptAllDefaults(f, ref);
  await go(f);
  approveShown(f, ref, { waiveGold: REASON });
  expect(await go(f)).toMatchObject({ stage: "gate_b", status: "gate" });
  base.gate = f;
  base.publish = copy(f);
  approveB(base.publish);
});

const file = (f: Factory, name = "snapshot.json") => join(playDir(f, ref), name);
const text = (f: Factory) => readFileSync(file(f), "utf8");
const DAMAGE: Record<string, (f: Factory) => void> = {
  "cut short": (f) => writeFileSync(file(f), text(f).slice(0, 40)),
  "edited by hand": (f) => writeFileSync(file(f), text(f).replace(/"workflowId": *"[^"]*"/, '"workflowId": "wf_other"')),
  "signed with a field of another type": (f) => {
    const { mac: _, ...snap } = JSON.parse(text(f));
    writeFileSync(file(f), JSON.stringify(signRecord(f.root, { ...snap, takenAt: 5 })));
  },
  gone: (f) => rmSync(file(f)),
};

/** Runs a line in a shell, as a person pastes it. */
async function paste(f: Factory, line: string): Promise<{ code: number; said: string }> {
  const p = Bun.spawn(["bash", "-c", `gw() { bun ${JSON.stringify(MAIN)} "$@" $(case "$1" in reject|reopen) echo --no-run;; esac); }\n${line}`], { env: { ...process.env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", NO_COLOR: "1" }, stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { code, said: `${out}${err}`.replace(/\s+/g, " ") };
}
/** Every command in a text that moves the play, whole. */
const commandsIn = (said: string): string[] => [...said.replace(/\s+(?:\\\s+)?/g, " ").matchAll(/gw (?:approve|reject|reopen|retry) acme\/p\b(?: --(?:gate|to|from) \w+| --comment "[^"]*")*/g)].map((m) => m[0]);
const filled = (command: string) => command.replace(/<[^<>]*>/g, "build it again and record the draft"); // gw's own words, so the same way back is walked once
/** What gw show, gw recheck, the inbox, the board and the next step say now. */
async function screens(f: Factory): Promise<string[]> {
  const next = nextStep(f, loadPlay(f, ref));
  return [
    ...(await Promise.all(["show acme/p", "recheck", "inbox"].map(async (x) => (await paste(f, `gw ${x}`)).said))),
    nowLines(f, loadPlay(f, ref)).map((l) => l.text).join("\n"),
    [next.command, next.reason, ...(next.alternatives ?? []).map((x) => x.command)].join("\n"),
  ];
}
/** On to a published play, approved at each gate it comes to by somebody who saw it. */
async function finish(f: Factory): Promise<string> {
  for (let gates = 0; gates < 3; gates++) {
    const play = await go(f);
    if (play.status !== "gate") return `${play.stage} · ${play.status}${play.status === "done" ? "" : `: ${play.statusMessage}`}`;
    if (play.stage === "gate_a") approveShown(f, ref, { waiveGold: REASON });
    else approveB(f);
  }
  return "still at a gate";
}

describe.each(Object.keys(DAMAGE))("snapshot.json %s", (what) => {
  test("at Publish: it stops, and every command printed goes back and ends in a published play", async () => {
    const f = copy(base.publish);
    const before = text(f);
    DAMAGE[what]!(f);
    expect(await go(f)).toMatchObject({ stage: "publish", status: "blocked" });
    expect(existsSync(file(f, "published.json"))).toBe(false);

    const refused = await paste(copy(f), "gw retry acme/p --from build");
    expect(refused.code).not.toBe(0);
    const printed = [...(await screens(f)), loadPlay(f, ref).statusMessage!, refused.said].flatMap(commandsIn);
    const all = [...new Set([...printed, 'gw reopen acme/p --gate A --comment "<why>"'].map(filled))];
    expect(all).toContainEqual(expect.stringContaining("gw reopen acme/p --gate B"));
    await Promise.all(all.map(async (command) => {
      const x = copy(f);
      if (/^gw retry acme\/p$/.test(command)) {
        writeFileSync(file(x), before); // printed for after that
        expect([command, (await paste(x, command)).code, loadPlay(x, ref).status]).toEqual([command, 0, "done"]);
        return;
      }
      const { code, said } = await paste(x, command);
      expect([command, code, said]).toEqual([command, 0, expect.stringContaining(MAYBE_LIVE)]);
      // Whoever builds it again reads that too, and the play's history keeps it.
      const told = readdirSync(file(x, "feedback")).map((n) => readFileSync(join(file(x, "feedback"), n), "utf8")).join();
      expect([told, JSON.stringify(readEvents(x, ref).filter((e) => e.type === "gate.reopened"))]).toEqual([expect.stringContaining(MAYBE_LIVE), expect.stringContaining("mayBeLive")]);
      expect([command, await finish(x)]).toEqual([command, "document · done"]);
    }));
  });

  test("at Gate B: no screen offers a yes, and every command printed goes back and ends in a published play", async () => {
    const f = copy(base.gate);
    DAMAGE[what]!(f);
    let refused = "";
    try {
      approveB(f);
    } catch (e) {
      refused = (e as Error).message;
    }
    expect(refused).toMatch(/snapshot\.json (?:isn't as this factory signed it|is missing)/);
    expect(loadApproval(f, ref, "B")).toBeNull();
    const said = await screens(f);
    for (const x of said) expect(x).not.toMatch(/review and decide|gw approve acme\/p/);
    const all = [...new Set([...said, refused].flatMap(commandsIn).map(filled))];
    expect(all).toContainEqual(expect.stringMatching(/^gw reject acme\/p --gate B --to build --comment "[^"]+"$/));
    await Promise.all(all.map(async (command) => {
      const x = copy(f);
      expect([command, await paste(x, command)]).toEqual([command, { code: 0, said: expect.anything() }]);
      expect([command, await finish(x)]).toEqual([command, "document · done"]);
    }));
  });

  test("stopped before it was finished: gw retire works, and says what it can't tell", async () => {
    const f = copy(base.publish);
    DAMAGE[what]!(f);
    await go(f);
    expect((await paste(f, 'gw stop acme/p --comment "not needed any more"')).code).toBe(0);
    const preview = await paste(f, "gw retire acme/p");
    expect(preview).toEqual({ code: 0, said: expect.stringContaining("Greenware can't tell which workflow this play's last Build recorded: its snapshot.json") });
    expect((await paste(f, /gw retire acme\/p --confirm --shown \w+/.exec(preview.said)![0])).code).toBe(0);
    expect(loadPlay(f, ref).status).toBe("retired");
  });
});

test("at Gate B with spec.md changed too, every screen and the refusal send it back to Plan", async () => {
  const f = copy(base.gate);
  DAMAGE["cut short"]!(f);
  appendFileSync(file(f, "spec.md"), "\nOnly companies in Austria.\n");
  const said = [...(await screens(f)), (await paste(f, "gw approve acme/p --gate B")).said];
  for (const x of said) {
    const commands = commandsIn(x).filter((c) => !c.startsWith("gw approve"));
    expect([x, [...new Set(commands.map((c) => / --to (\w+)/.exec(c)?.[1]))]]).toEqual([x, ["plan"]]);
  }
  expect((await paste(f, filled(nextStep(f, loadPlay(f, ref)).command!))).code).toBe(0);
  expect(await finish(f)).toBe("document · done");
});

test("at Publish with spec.md changed too, it goes back to Gate A, the one approval that would stop it again", async () => {
  const f = copy(base.publish);
  DAMAGE["signed with a field of another type"]!(f);
  appendFileSync(file(f, "spec.md"), "\nOnly companies in Austria.\n");
  const { statusMessage } = await go(f);
  expect(commandsIn(statusMessage!)).toEqual([expect.stringContaining("gw reopen acme/p --gate A")]);
  expect((await paste(f, filled(commandsIn(statusMessage!)[0]!))).code).toBe(0);
  expect(await finish(f)).toBe("document · done");
});

test("at Gate B without contract.json, every screen shows the way back, never a yes", async () => {
  const f = copy(base.gate);
  rmSync(file(f, "contract.json"));
  const { command } = nextStep(f, loadPlay(f, ref));
  expect(command).toStartWith("gw reject acme/p --gate B --to spec"); // Plan only reads it
  expect(inFlightReplans(f, listPlays(f)).map((x) => x.command)).toEqual([command!]);
  expect(listInbox(f).map((x) => [x.title, x.next])).toEqual([["Gate B: replan needed", command!]]);
  for (const x of await screens(f)) expect(x).not.toMatch(/review and decide|gw approve acme\/p/);
  expect((await paste(f, filled(command!))).code).toBe(0);
  expect(await finish(f)).toBe("document · done");
});

test("at Publish without contract.json, reopening Gate A has Spec write it again", async () => {
  const f = copy(base.publish);
  rmSync(file(f, "contract.json"));
  const { stage, statusMessage } = await go(f);
  expect([stage, commandsIn(statusMessage!)[0]]).toEqual(["publish", expect.stringContaining("gw reopen acme/p --gate A")]);
  expect((await paste(f, filled(commandsIn(statusMessage!)[0]!))).code).toBe(0);
  expect(loadPlay(f, ref).stage).toBe("spec");
  expect(await finish(f)).toBe("document · done");
});
