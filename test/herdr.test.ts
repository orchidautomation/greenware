import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { advance } from "../src/core/engine.ts";
import { ensureShim, shimExportCommand, shimPath } from "../src/core/factory.ts";
import { signRecord } from "../src/core/integrity.ts";
import { acquireLease, hostName } from "../src/core/lease.ts";
import { createPlay, loadPlay, playDir, readEvents, refString, savePlay, setStatus } from "../src/core/play.ts";
import { Herdr, HerdrError, herdrBin } from "../src/herdr/cli.ts";
import { herdrCommand, SESSION_FILE } from "../src/herdr/commands.ts";
import { ensurePlayTab } from "../src/herdr/layout.ts";
import { MIN_HERDR_VERSION } from "../src/herdr/version.ts";
import { maestroArgs, maestroMessage, maestroName } from "../src/herdr/maestro.ts";
import { attentionFor, creditsToken, runWatch } from "../src/herdr/watch.ts";
import { herdrHint, HerdrRunner, interactiveClaudeArgs, PaneToolReporter, paneToolUses, typedLaunchLine } from "../src/runner/herdr.ts";
import { SCRIPTED_DIR } from "../src/runner/scripted.ts";
import { logEventLine } from "../src/cli/views.ts";
import { builtPlay, type TempFactory, tempFactory } from "./helpers.ts";
import { stageSettingsFiles, until } from "./run-helpers.ts";

// Every Herdr call is a real subprocess (the fake herdr); bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

let t: TempFactory;
afterEach(() => t?.cleanup());

const FAKE = join(import.meta.dir, "fake-herdr.ts");

function fake(script: Record<string, unknown> = {}) {
  const log = join(t.f.root, "herdr-calls.log");
  writeFileSync(log, "");
  process.env.FAKE_HERDR_LOG = log;
  process.env.FAKE_HERDR_SCRIPT = JSON.stringify(script);
  return {
    herdr: new Herdr({ bin: FAKE }),
    calls: () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]),
  };
}

describe("attentionFor (how a play shows up in Herdr)", () => {
  const base = () => {
    t = tempFactory();
    return createPlay(t.f, "acme", "lookalikes");
  };
  test("a gate is blocked with an approve message", () => {
    const p = { ...base(), stage: "gate_a" as const, status: "gate" as const };
    expect(attentionFor(p, 0)).toEqual({ state: "blocked", message: "Gate A: approve or reject" });
  });
  test("open questions are blocked with a count", () => {
    const p = { ...base(), stage: "clarify" as const, status: "waiting_human" as const };
    expect(attentionFor(p, 2).message).toStartWith("2 questions waiting");
  });
  test("a running stage whose agent needs the human is blocked, not working", () => {
    const p = { ...base(), status: "running" as const, attention: "trust the factory folder" };
    expect(attentionFor(p, 0)).toEqual({ state: "blocked", message: "trust the factory folder" });
  });
  test("running is working; done is idle", () => {
    expect(attentionFor({ ...base(), status: "running" }, 0).state).toBe("working");
    expect(attentionFor({ ...base(), status: "done" }, 0).state).toBe("idle");
  });
});

describe("HerdrRunner (stages as live Claude Code panes)", () => {
  test("creates client workspace + play tab, splits a stage pane, starts claude there and prompts it", async () => {
    t = tempFactory();
    const decompose = join(SCRIPTED_DIR, "lookalikes", "decompose");
    process.env.FAKE_HERDR_CWD = "";
    const play = createPlay(t.f, "acme", "lookalikes off closed-won");
    process.env.FAKE_HERDR_CWD = playDir(t.f, play);
    const { herdr, calls } = fake({ busyStarts: 2, onPrompt: `cp "${decompose}"/* .` });
    const next = await advance(t.f, play, { runner: new HerdrRunner(herdr), maxSteps: 1 });
    expect(next.stage).toBe("clarify"); // the agent's files validated

    const c = calls();
    const find = (a: string, b: string) => c.filter((x) => x[0] === a && x[1] === b);
    expect(find("workspace", "create")[0]).toContain("gw:acme");
    expect(find("tab", "create")[0]).toContain(play.id);
    const run = c.find((x) => x[0] === "pane" && x[1] === "run" && x[3]?.includes("watch 'acme/"));
    expect(run?.[3]).toContain("--drive"); // the viewer pane drives the play
    const split = find("pane", "split")[0]!;
    expect(split).toContain("--env");
    expect(split.join(" ")).toContain("GW_STAGE=decompose");
    // Only the stage's own pane: gw refuses a decision where these are set, and a person types in the others (ORCHID-756).
    expect(c.filter((x) => x !== split && /GW_(STAGE|PLAY)/.test(x.join(" ")))).toEqual([]);
    expect(find("agent", "start")).toHaveLength(3); // two agent_pane_busy retries, then started
    const start = find("agent", "start").at(-1)!;
    expect(start).toContain("claude");
    expect(start).toContain("dontAsk");
    const prompt = find("agent", "prompt")[0]!;
    expect(prompt.join(" ")).toContain(".greenware/prompts/decompose-1.md");
    expect(readFileSync(join(playDir(t.f, play), ".greenware/prompts/decompose-1.md"), "utf8")).toContain("Your job: Decompose");
    // The stage pane closes once its agent finishes, so nobody chats with a finished stage.
    const stagePane = start[start.indexOf("--pane") + 1];
    expect(c.filter((x) => x[0] === "pane" && x[1] === "close").map((x) => x[2])).toEqual([stagePane]);
    expect(loadPlay(t.f, play).herdr.stagePaneId).toBeUndefined();
  });

  test("a shell that isn't at its prompt yet is retried; one that never gets there fails the stage with the reason, not a timeout", async () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes off closed-won");
    const decompose = join(SCRIPTED_DIR, "lookalikes", "decompose");
    process.env.FAKE_HERDR_CWD = playDir(t.f, play);
    const once = fake({ inputFailedStarts: 1, onPrompt: `cp "${decompose}"/* .` });
    const next = await advance(t.f, play, { runner: new HerdrRunner(once.herdr), maxSteps: 1 });
    expect(next.stage).toBe("clarify");
    expect(once.calls().filter((x) => x[0] === "agent" && x[1] === "start")).toHaveLength(2);

    const other = createPlay(t.f, "acme", "route inbound demo requests");
    for (const [n, why] of [{ inputFailedStarts: 99 }, { busyStarts: 99 }].entries()) {
      const never = fake(why);
      const r = await new HerdrRunner(new Herdr({ bin: FAKE, startRetryMs: 3_000 })).runStage({
        factory: t.f, play: loadPlay(t.f, other), stage: "decompose", dir: playDir(t.f, other), attempt: n + 1, previousErrors: [], prompt: "x", model: "sonnet", env: {},
      });
      expect(r.ok).toBe(false);
      expect(r.error).toContain("The terminal in Decompose's pane is still starting, so Claude Code couldn't be started there");
      expect(r.error).toContain("wait until it shows a prompt. To run the stage again: gw retry acme/route-inbound-demo-requests-01");
      expect(never.calls().filter((x) => x[0] === "agent" && x[1] === "start").length).toBeGreaterThan(1);
    }
  }, 30_000);

  // ORCHID-449: the stage's settings file (it may hold the user's API key) lives only while the stage runs.
  describe("the stage's settings file", () => {
    /** A shell line for the fake herdr's prompt hook: records that the file existed while the agent ran. */
    const seen = (file: string, root: string) => `test -s "${file}" && echo yes > "${root}/seen-settings.txt"`;

    test("exists while the agent runs and is gone when the stage succeeds", async () => {
      t = tempFactory();
      const play = createPlay(t.f, "acme", "lookalikes off closed-won");
      process.env.FAKE_HERDR_CWD = playDir(t.f, play);
      const file = join(t.f.root, ".greenware", "stages", `acme--${play.id}`, "decompose-1.settings.json");
      const decompose = join(SCRIPTED_DIR, "lookalikes", "decompose");
      const { herdr } = fake({ onPrompt: `${seen(file, t.f.root)}; cp "${decompose}"/* .` });
      const next = await advance(t.f, play, { runner: new HerdrRunner(herdr), maxSteps: 1 });
      expect(next.stage).toBe("clarify");
      expect(existsSync(join(t.f.root, "seen-settings.txt"))).toBe(true);
      expect(stageSettingsFiles(t.f.root)).toEqual([]);
    });

    test("is gone when the agent ends oddly and its pane stays open for inspection", async () => {
      t = tempFactory();
      const play = createPlay(t.f, "acme", "lookalikes off closed-won");
      process.env.FAKE_HERDR_CWD = playDir(t.f, play);
      const { herdr, calls } = fake({ promptStatus: ["unknown"] });
      const next = await advance(t.f, play, { runner: new HerdrRunner(herdr) });
      expect(next.status).not.toBe("running");
      expect(calls().filter((x) => x[0] === "pane" && x[1] === "close")).toHaveLength(0); // the pane stayed (failed())
      expect(stageSettingsFiles(t.f.root)).toEqual([]);
    });

    test("is gone when herdr itself fails the stage", async () => {
      t = tempFactory();
      const play = createPlay(t.f, "acme", "lookalikes off closed-won");
      process.env.FAKE_HERDR_CWD = playDir(t.f, play);
      const { herdr } = fake({ failStartPrefix: "gw-" });
      const next = await advance(t.f, play, { runner: new HerdrRunner(herdr) });
      expect(next.status).toBe("blocked");
      expect(next.statusMessage).toContain("herdr agent_start_failed");
      expect(stageSettingsFiles(t.f.root)).toEqual([]);
    });
  });

  test("a stage agent that never starts says what to do, not just that herdr timed out", () => {
    const hint = herdrHint(new HerdrError("timeout", "timed out waiting for agent startup"));
    expect(hint).toContain("Open the stage pane");
    expect(hint).toContain("gw retry");
    expect(herdrHint(new HerdrError("pane_not_found", "no such pane"))).toBe("");
  });

  test("AC11: when the stage agent finishes without valid files the stage is flawed and retried in a fresh pane", async () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes off closed-won");
    const { herdr, calls } = fake();
    const next = await advance(t.f, play, { runner: new HerdrRunner(herdr) });
    expect(next.status).toBe("manual");
    const c = calls();
    expect(c.filter((x) => x[0] === "agent" && x[1] === "prompt")).toHaveLength(2);
    expect(c.filter((x) => x[0] === "pane" && x[1] === "close").length).toBeGreaterThanOrEqual(1); // old stage pane closed
    expect(readFileSync(join(playDir(t.f, play), ".greenware/prompts/decompose-2.md"), "utf8")).toContain("previous attempt failed validation");
  });

  test("a blocked agent (trust prompt) flags attention, then waits for the human instead of failing", async () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes off closed-won");
    const decompose = join(SCRIPTED_DIR, "lookalikes", "decompose");
    process.env.FAKE_HERDR_CWD = playDir(t.f, play);
    const at = { startNotReady: true, promptStatus: ["blocked", "done"], onPrompt: `cp "${decompose}"/* .` };
    const { herdr, calls } = fake({ ...at, screens: { "*": "asking" } });
    const run = advance(t.f, play, { runner: new HerdrRunner(herdr, 50), maxSteps: 1 });
    await until(() => loadPlay(t.f, play).attention === "Claude Code needs you in the stage pane");
    expect(calls().some((x) => x[0] === "agent" && x[1] === "prompt")).toBe(false); // nothing typed at a prompt
    process.env.FAKE_HERDR_SCRIPT = JSON.stringify(at); // the person answers it
    const next = await run;
    expect(next.stage).toBe("clarify");
    expect(next.attention).toBeUndefined(); // cleared after the human unblocked it
    expect(calls().filter((x) => x[0] === "agent" && x[1] === "wait")).toHaveLength(1);
    const notes = readFileSync(join(playDir(t.f, play), "events.jsonl"), "utf8");
    expect(notes).toContain("Claude Code needs you in the stage pane");
  });
});

describe("a Herdr stage's tool uses", () => {
  test("reads the tool bullets from the pane, not result lines or prose", () => {
    const text = [
      "⏺ Read(src/decompose.md)",
      "  ⎿  Read 12 lines (ctrl+o to expand)",
      "Prose that mentions Read(fake.md) without a bullet.",
      "⏺ Update(src/plan.md)",
      "⏺ Bash(gw clay workflows list)",
      '⏺ Search(pattern: "closed-won", path: "plays/acme")',
      "⏺ Read(src/decompose.md)",
    ].join("\n");
    expect(paneToolUses(text).map((u) => [u.name, u.input])).toEqual([
      ["Read", { file_path: "src/decompose.md" }],
      ["Edit", { file_path: "src/plan.md" }],
      ["Bash", { command: "gw clay workflows list" }],
      ["Grep", { pattern: "closed-won", path: "plays/acme" }],
      ["Read", { file_path: "src/decompose.md" }],
    ]);
  });

  test("re-reading a transcript adds nothing, while a second identical call is recorded", () => {
    const got: string[] = [];
    const reporter = new PaneToolReporter((u) => got.push(`${u.name} ${String(u.input.file_path ?? "")}`));
    const one = "⏺ Read(a.md)\n⏺ Read(b.md)";
    reporter.scan(one);
    reporter.scan(one);
    expect(got).toEqual(["Read a.md", "Read b.md"]);
    reporter.scan("⏺ Read(a.md)\n⏺ Read(b.md)\n⏺ Read(a.md)");
    expect(got).toEqual(["Read a.md", "Read b.md", "Read a.md"]);
  });

  test("a simulated Herdr stage records the files it read in events.jsonl, the way gw logs shows them", async () => {
    t = tempFactory();
    const decompose = join(SCRIPTED_DIR, "lookalikes", "decompose");
    const play = createPlay(t.f, "acme", "lookalikes off closed-won");
    process.env.FAKE_HERDR_CWD = playDir(t.f, play);
    const pane = ["⏺ Read(.greenware/context/client/standards.md)", "  ⎿  Read 5 lines", "⏺ Write(breakdown.json)"].join("\n");
    const { herdr } = fake({ onPrompt: `cp "${decompose}"/* .`, paneText: pane });
    await advance(t.f, play, { runner: new HerdrRunner(herdr), maxSteps: 1 });

    const tools = readEvents(t.f, play).filter((e) => e.type === "agent.tool" && e.data.name !== "herdr.agent.start");
    expect(tools.map((e) => e.data.name)).toEqual(["Read", "Write"]);
    const read = tools[0]!;
    expect(read.data.input).toEqual({ file_path: ".greenware/context/client/standards.md" });
    expect(logEventLine(read)).toContain("Read .greenware/context/client/standards.md");
  });
});

describe("AC10: the viewer reports the play to Herdr and notifies on new attention", () => {
  test("a play reaching Gate A is reported blocked with a Gate A message, with one toast", async () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes");
    savePlay(t.f, { ...loadPlay(t.f, play), stage: "plan", status: "running" });
    const { herdr, calls } = fake();
    let renders = 0;
    // The play moves to Gate A after the viewer's first look.
    const render = () => void (renders++ === 0 && savePlay(t!.f, { ...loadPlay(t!.f, play), stage: "gate_a", status: "gate" }));
    await runWatch(t.f, play, { drive: false, herdr, paneId: "w1:p1", maxTicks: 4, intervalMs: 5, render });
    const c = calls();
    const reports = c.filter((x) => x[0] === "pane" && x[1] === "report-agent");
    const report = reports.at(-1)!;
    expect(report).toEqual(expect.arrayContaining(["w1:p1", "--state", "blocked", "--agent", "greenware"]));
    expect(report[report.indexOf("--message") + 1]).toStartWith("Gate A");
    expect(reports).toHaveLength(2); // running, then the gate: an unchanged state is not re-reported
    const toasts = c.filter((x) => x[0] === "notification");
    expect(toasts).toHaveLength(1);
    expect(toasts[0]).toContain(`Gate A · ${refString(play)}`);
    expect(c.filter((x) => x[0] === "pane" && x[1] === "report-metadata").at(-1)!.join(" ")).toContain("stage=Gate A");
  });

  test("a viewer that starts on a play already at a gate reports it without a toast (a restart isn't news)", async () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes");
    savePlay(t.f, { ...loadPlay(t.f, play), stage: "gate_a", status: "gate" });
    const { herdr, calls } = fake();
    await runWatch(t.f, play, { drive: false, herdr, paneId: "w1:p1", maxTicks: 2, intervalMs: 5, render: () => {} });
    const c = calls();
    expect(c.filter((x) => x[0] === "pane" && x[1] === "report-agent")).toHaveLength(1);
    expect(c.some((x) => x[0] === "notification")).toBe(false);
    // The sidebar row and pane title say the state in words.
    const meta = c.find((x) => x[0] === "pane" && x[1] === "report-metadata")!;
    expect(meta).toEqual(expect.arrayContaining(["--display-agent", "acme · " + play.id, "--state-label", "blocked=Gate A", "--token", "gw_state=Gate A"]));
    expect(c.find((x) => x[0] === "pane" && x[1] === "rename")).toEqual(["pane", "rename", "w1:p1", `${refString(play)} · Gate A · needs you`]);
  });

  test("the credits token is rounded to one decimal, and '?' before an estimate exists", async () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes");
    const p = loadPlay(t.f, play);
    savePlay(t.f, { ...p, stage: "gate_a", status: "gate" });
    // The token is the engine's per-run total from the signed snapshot (data plus action), not the data-only field.
    writeFileSync(join(playDir(t.f, play), "snapshot.json"), JSON.stringify(signRecord(t.f.root, { workflowId: "wf_demo", snapshotId: "wfs_1", takenAt: "2000-01-01", estimatedCredits: { data: 13.899999999999999, action: 0, hasFanOut: false } })));
    const { herdr, calls } = fake();
    await runWatch(t.f, play, { drive: false, herdr, paneId: "w1:p1", maxTicks: 2, intervalMs: 5, render: () => {} });
    const meta = calls().find((x) => x[0] === "pane" && x[1] === "report-metadata")!;
    expect(meta).toContain("credits=13.9");
    expect(creditsToken(null)).toBe("?");
    expect(creditsToken(138.44999)).toBe("138.4");
  });

  test("a driving viewer advances a ready play (scripted runner) and holds the driver lock", async () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes off closed-won");
    await runWatch(t.f, play, { drive: true, herdr: null, maxTicks: 3, intervalMs: 5, render: () => {} });
    expect(loadPlay(t.f, play).status).toBe("waiting_human"); // ran Decompose + Clarify
  });
});

describe("AC12: the Herdr plugin manifest", () => {
  const manifest = parseToml(readFileSync(join(import.meta.dir, "..", "herdr-plugin", "herdr-plugin.toml"), "utf8")) as Record<string, any>;
  test("has the required identity fields", () => {
    expect(manifest.id).toBe("greenware");
    expect(manifest.min_herdr_version).toMatch(/^\d+\.\d+\.\d+$/);
  });
  test("asks Herdr for the same minimum version gw doctor and gw herdr setup check (one minimum, GitHub #55)", () => {
    // Herdr enforces this one on `herdr plugin link`; a lower value here let 0.9.0–0.9.3 link while doctor warned.
    expect(manifest.min_herdr_version).toBe(MIN_HERDR_VERSION);
    expect(MIN_HERDR_VERSION).toBe("0.9.4");
    expect(manifest.platforms).toEqual(expect.arrayContaining(["linux", "macos"]));
  });
  test("every action and pane goes through bin/gw-plugin to a real gw command", () => {
    const entries = [...manifest.actions, ...manifest.panes, ...manifest.startup];
    for (const e of entries) {
      expect(e.command.slice(0, 2)).toEqual(["sh", "bin/gw-plugin"]);
      expect(["herdr", "run", "status"]).toContain(e.command[2]);
    }
    const paneIds = manifest.panes.map((p: { id: string }) => p.id);
    for (const a of manifest.actions.filter((x: { command: string[] }) => x.command[3] === "open-pane")) {
      expect(paneIds).toContain(a.command[4]);
    }
  });
});

test("agent names fit Herdr's rule (lowercase start, [a-z0-9_-], at most 32 chars)", async () => {
  const { agentName } = await import("../src/herdr/cli.ts");
  for (const n of [agentName(["gw", "a-very-long-play-identifier-x", "dec1", "abcd"]), agentName(["9", "Weird Name!"]), agentName([])]) {
    expect(n).toMatch(/^[a-z][a-z0-9_-]{0,31}$/);
  }
});

test("a driver that finds a play stuck in running (interrupted) resumes it", async () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won");
  savePlay(t.f, { ...loadPlay(t.f, play), status: "running", attention: "stale" });
  await runWatch(t.f, play, { drive: true, herdr: null, maxTicks: 3, intervalMs: 5, render: () => {} });
  const p = loadPlay(t.f, play);
  expect(p.status).toBe("waiting_human"); // resumed and ran on
  expect(p.attention).toBeUndefined();
});

test("the viewer keeps reporting while a Herdr stage is running (no blocking calls)", async () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won");
  process.env.FAKE_HERDR_CWD = playDir(t.f, play);
  const release = join(t.f.root, "release-start");
  const { herdr } = fake({ startNotReady: true, startUntilFile: release });
  let ticksDuringStage = 0;
  const runner = new HerdrRunner(herdr);
  const run = advance(t.f, play, { runner, maxSteps: 1 });
  // The agent start is blocked in the fake herdr; a blocking call in gw would block these ticks with it.
  while (ticksDuringStage <= 5) {
    await Bun.sleep(20);
    ticksDuringStage++;
  }
  expect(existsSync(`${release}.gaveup`)).toBe(false);
  writeFileSync(release, "");
  await run;
});

describe("the maestro (a pane you talk to about the play)", () => {
  test("may read the play and record answers, must ask for every gate command, and cannot edit files or touch Clay", () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes");
    const args = maestroArgs(t.f, play);
    const val = (flag: string) => args[args.indexOf(flag) + 1]!;
    expect(val("--permission-mode")).toBe("default"); // never inherits a bypass default
    // Another plugin's hooks never reach the maestro (ORCHID-277): their injected commands needed approval.
    expect(JSON.parse(readFileSync(val("--settings"), "utf8")).disableAllHooks).toBe(true);
    const perms = (JSON.parse(readFileSync(val("--settings"), "utf8")) as { permissions: { allow: string[]; deny: string[]; ask: string[] } }).permissions;
    const allowed = perms.allow;
    expect(allowed).toEqual(expect.arrayContaining(["Bash(gw answer *)", "Bash(gw show *)", "Bash(gw clay-read *)", "Read"]));
    for (const c of ["approve", "reject", "reopen", "accept", "retry", "stop"]) expect(allowed.join(" ")).not.toContain(`gw ${c}`);
    expect(allowed).not.toContain("Bash(gw clay *)");
    const ask = perms.ask;
    for (const c of ["approve", "reject", "reopen", "accept", "retry", "stop"]) expect(ask).toContain(`Bash(gw ${c} *)`);
    const denied = perms.deny;
    expect(denied).toEqual(expect.arrayContaining(["Edit", "Write", "Bash(gw clay *)", "Bash(clay *)", `Read(/${t.f.root}/.greenware/**)`, `Read(/${t.f.root}/clients/*/.clay/**)`, `Read(/${t.f.root}/clients/*/gold/**)`]));
    expect(args).toContain("--strict-mcp-config");
    expect(args).toContain("--disable-slash-commands"); // ORCHID-603
    expect(readFileSync(val("--append-system-prompt-file"), "utf8")).toContain(`maestro for the Greenware play acme/${play.id}`);
    const brief = readFileSync(val("--append-system-prompt-file"), "utf8");
    expect(brief).toContain(`gw approve acme/${play.id} --gate A --comment`); // rulings go in the user's words
    expect(brief).toContain(`gw answer acme/${play.id} reading`);
    expect(brief).toContain(`gw retry acme/${play.id}`);
    expect(brief).toContain("Clay calls are the person's: reads go through `gw clay-read`; ask them to run writes with `!gw …`.");
    // Herdr refuses multi-line agent arguments, and stage agents can't edit the factory's .greenware folder.
    for (const a of args) expect(a).not.toContain("\n");
    // Herdr types the line into a shell that may cut it at 1024 bytes while it starts (macOS zsh).
    expect(Buffer.byteLength(typedLaunchLine("claude", args))).toBeLessThan(900);
    expect(val("--settings")).toStartWith(join(t.f.root, ".greenware") + "/");
    expect(val("--append-system-prompt-file")).toStartWith(join(t.f.root, ".greenware") + "/");
    expect(maestroName(play)).toMatch(/^gwm-[a-z0-9_-]{0,28}$/);
    expect(maestroName(play)).toBe(maestroName({ client: "acme", id: play.id })); // stable, so a restarted driver finds it
  });

  test("the engine tells it about questions, gates, failures and the finish, and nothing while a stage runs", () => {
    t = tempFactory();
    const p = builtPlay(t.f, createPlay(t.f, "acme", "lookalikes"));
    const ref = `acme/${p.id}`;
    const q = maestroMessage(t.f, { ...p, stage: "clarify", status: "waiting_human" }, 2)!;
    expect(q.text).toContain(`gw questions ${ref}`);
    expect(q.text).toContain(`gw answer ${ref} Qn`);
    expect(q.text).toContain("2 questions");
    // Answering one question is not news (the maestro is the one asking); a new Clarify round is.
    expect(maestroMessage(t.f, { ...p, stage: "clarify", status: "waiting_human", statusMessage: "1 question waiting for you" }, 1)!.key).toBe(q.key);
    const again = { ...p, attempts: [{ stage: "clarify" as const, attempt: 2, startedAt: "2026-11-28T00:00:00Z", errors: [], runner: "herdr" }] };
    expect(maestroMessage(t.f, { ...again, stage: "clarify", status: "waiting_human" }, 2)!.key).not.toBe(q.key);
    expect(maestroMessage(t.f, { ...p, stage: "gate_a", status: "gate" }, 0)!.text).toContain("The decision is the user's");
    expect(maestroMessage(t.f, { ...p, stage: "plan", status: "manual", statusMessage: "Plan failed validation" }, 0)!.text).toContain("Plan failed validation");
    writeFileSync(join(playDir(t.f, p), "audit.json"), JSON.stringify({ verdict: "changes_requested", findings: [{ area: "prompts", severity: "needs_human", finding: "fit caps at 20", fix: "raise it" }] }));
    const ruling = maestroMessage(t.f, { ...p, stage: "audit", status: "manual", statusMessage: "Needs a human: F1: [prompts] fit caps at 20" }, 0)!.text;
    expect(ruling).toContain("Needs a human: F1: [prompts] fit caps at 20");
    expect(ruling).toContain(`gw accept ${p.client}/${p.id} --fix all --comment "<their ruling>"`);
    const auditStop = maestroMessage(t.f, {
      ...p,
      stage: "gate_b",
      status: "manual",
      statusMessage: "Needs a human: F1",
      attempts: [{ stage: "audit", attempt: 1, startedAt: "2026-11-28T00:00:00Z", endedAt: "2026-11-28T00:01:00Z", outcome: "manual", errors: [], runner: "herdr" }],
    }, 0)!.text;
    expect(auditStop).toContain("Audit stopped (manual)");
    expect(auditStop).not.toContain("Gate B stopped");
    expect(maestroMessage(t.f, { ...p, status: "done" }, 0)!.text).toContain("is done");
    expect(maestroMessage(t.f, { ...p, status: "stopped", statusMessage: "Stopped by sam: wait for legal" }, 0)!.text).toContain("gw retry");
    expect(maestroMessage(t.f, { ...p, status: "running" }, 0)).toBeNull();
    expect(maestroMessage(t.f, { ...p, status: "ready" }, 0)).toBeNull();
  });

  test("a stop that spent no attempt is announced for the stage it stopped in", () => {
    t = tempFactory();
    const p = createPlay(t.f, "acme", "lookalikes");
    const spec = { stage: "spec" as const, attempt: 1, startedAt: "2026-11-28T00:00:00Z", endedAt: "2026-11-28T00:01:00Z", outcome: "success" as const, errors: [], runner: "herdr" as const };
    // Ready at Plan after Spec passed, then a stop before Plan runs (a stale engine): attempts still name Spec.
    savePlay(t.f, { ...p, stage: "plan", status: "ready", attempts: [spec] });
    setStatus(t.f, loadPlay(t.f, p), "blocked", "This process runs gw 0.16.0, but 0.16.1 is installed");
    const text = maestroMessage(t.f, loadPlay(t.f, p), 0)!.text;
    expect(text).toContain("Plan stopped (blocked)");
    expect(text).not.toContain("Spec + Contract stopped");
  });

  test("a driving viewer starts the maestro on the left before any stage, then tells it once when questions arrive", async () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes off closed-won");
    const { herdr, calls } = fake();
    // The questions come after the introduction, as they do when a stage takes minutes (one that waits covers them itself).
    const later: typeof advance = async (...a) => {
      await until(() => calls().some((x) => x[0] === "agent" && x[1] === "prompt"));
      return advance(...a);
    };
    await runWatch(t.f, play, { drive: true, herdr, paneId: "w1:p1", maxTicks: 60, intervalMs: 20, render: () => {}, advance: later });
    expect(loadPlay(t.f, play).status).toBe("waiting_human"); // scripted Decompose + Clarify ran
    const c = calls();
    const name = maestroName(play);
    const starts = c.filter((x) => x[0] === "agent" && x[1] === "start");
    expect(starts).toHaveLength(1);
    expect(starts[0]![2]).toBe(name);
    const split = c.find((x) => x[0] === "pane" && x[1] === "split")!;
    expect(split).toEqual(expect.arrayContaining(["w1:p1", "--direction", "right", "--ratio", "0.45"]));
    const maestroPaneId = starts[0]![starts[0]!.indexOf("--pane") + 1]!;
    // Its `gw` is the factory's, whatever the login shell put on PATH.
    const path = c.findIndex((x) => x[0] === "pane" && x[1] === "run" && x[2] === maestroPaneId && x[3] === shimExportCommand(t.f));
    expect(path).toBeGreaterThan(-1);
    expect(path).toBeLessThan(c.indexOf(starts[0]!));
    // The viewer moves to the maestro's right, never by a swap, which takes the person's focus (ORCHID-781).
    expect(c.find((x) => x[0] === "pane" && x[1] === "move" && x.includes("--target-pane"))).toEqual(["pane", "move", "w1:p1", "--tab", "w1:t1", "--split", "right", "--target-pane", maestroPaneId, "--ratio", "0.45", "--no-focus"]);
    expect(c.some((x) => x[0] === "pane" && x[1] === "swap")).toBe(false);
    const sent = c.filter((x) => x[0] === "agent" && x[1] === "prompt" && x[2] === name).map((x) => x[3]!);
    expect(sent[0]).toContain("Introduce yourself");
    const questionMessages = sent.filter((x) => x.includes(`gw questions acme/${play.id}`));
    expect(questionMessages).toHaveLength(1); // told once, not every tick
    expect(questionMessages[0]).toMatch(/\[greenware\] \d{4}-\d{2}-\d{2}T/);
  });

  test("a manual stop is not sent after the play advances before the next tick", async () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes");
    savePlay(t.f, {
      ...loadPlay(t.f, play),
      stage: "audit",
      status: "manual",
      statusMessage: "Needs a human: F1",
      attempts: [{ stage: "audit", attempt: 1, startedAt: "2026-11-28T00:00:00Z", endedAt: "2026-11-28T00:01:00Z", outcome: "manual", errors: [], runner: "herdr" }],
    });
    const { herdr, calls } = fake({ agents: { [maestroName(play)]: "w1:pM" } });
    let rendered = false;
    await runWatch(t.f, play, {
      drive: false,
      herdr,
      paneId: "w1:p1",
      maxTicks: 3,
      intervalMs: 5,
      render: () => {
        if (rendered) return;
        rendered = true;
        savePlay(t!.f, { ...loadPlay(t!.f, play), stage: "gate_b", status: "gate", statusMessage: "Ready to publish" });
      },
    });
    const messages = calls().filter((x) => x[0] === "agent" && x[1] === "prompt" && x[2] === maestroName(play)).map((x) => x[3]!);
    expect(messages.some((x) => x.includes("stopped (manual)"))).toBe(false);
  });

  test("the maestro starts before the first stage: the opening tick only renders", async () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes off closed-won");
    const { herdr, calls } = fake();
    await runWatch(t.f, play, { drive: true, herdr, paneId: "w1:p1", maxTicks: 1, intervalMs: 5, render: () => {} });
    const p = loadPlay(t.f, play);
    expect([p.stage, p.status]).toEqual(["decompose", "ready"]); // nothing ran yet
    expect(calls().filter((x) => x[0] === "agent" && x[1] === "start")).toHaveLength(1); // but the maestro is up
  });

  test("a restarted driver reuses the live maestro and doesn't repeat what it already told it", async () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes");
    savePlay(t.f, { ...loadPlay(t.f, play), stage: "gate_a", status: "gate" });
    const { herdr, calls } = fake({ agents: { [maestroName(play)]: "w1:pM" } });
    await runWatch(t.f, play, { drive: true, herdr, paneId: "w1:p1", maxTicks: 3, intervalMs: 5, render: () => {} });
    const c = calls();
    expect(c.some((x) => x[0] === "agent" && x[1] === "start")).toBe(false);
    expect(c.some((x) => x[0] === "pane" && x[1] === "split")).toBe(false);
    expect(c.some((x) => x[0] === "agent" && x[1] === "prompt")).toBe(false);
  });

  test("a driver whose maestro fails to start still drives the play", async () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes off closed-won");
    const { herdr } = fake({ failStartPrefix: "gwm-" });
    await runWatch(t.f, play, { drive: true, herdr, paneId: "w1:p1", maxTicks: 6, intervalMs: 5, render: () => {} });
    expect(loadPlay(t.f, play).status).toBe("waiting_human");
    expect(readFileSync(join(playDir(t.f, play), "events.jsonl"), "utf8")).toContain("failed to start"); // visible in the viewer's activity
  });

  test("with herdr.maestro off, no maestro starts", async () => {
    t = tempFactory();
    t.f.config.herdr.maestro = false;
    const play = createPlay(t.f, "acme", "lookalikes off closed-won");
    const { herdr, calls } = fake();
    await runWatch(t.f, play, { drive: true, herdr, paneId: "w1:p1", maxTicks: 3, intervalMs: 5, render: () => {} });
    expect(calls().some((x) => x[0] === "agent" && x[1] === "start")).toBe(false);
  });

  test("with a maestro, a stage pane opens under the viewer (right column) and closes when its agent finishes", async () => {
    t = tempFactory();
    const play = createPlay(t.f, "acme", "lookalikes off closed-won");
    const decompose = join(SCRIPTED_DIR, "lookalikes", "decompose");
    process.env.FAKE_HERDR_CWD = playDir(t.f, play);
    const { herdr, calls } = fake({ agents: { [maestroName(play)]: "w1:pM" }, onPrompt: `cp "${decompose}"/* .` });
    const next = await advance(t.f, play, { runner: new HerdrRunner(herdr), maxSteps: 1 });
    expect(next.stage).toBe("clarify");
    const c = calls();
    const split = c.filter((x) => x[0] === "pane" && x[1] === "split").at(-1)!;
    expect(split).toEqual(expect.arrayContaining([loadPlay(t.f, play).herdr.viewerPaneId!, "--direction", "down", "--ratio", "0.35"]));
    const stagePane = loadPlay(t.f, play).herdr.stagePaneId;
    expect(stagePane).toBeUndefined(); // cleared once closed
    const closes = c.filter((x) => x[0] === "pane" && x[1] === "close");
    expect(closes).toHaveLength(1);
    expect(closes[0]).not.toContain("w1:pM"); // the maestro stays
  });
});

test("the Claude Code marketplace lists the plugin at its real version", () => {
  const root = join(import.meta.dir, "..");
  const market = JSON.parse(readFileSync(join(root, ".claude-plugin", "marketplace.json"), "utf8")) as { plugins: Array<{ name: string; version: string }> };
  const plugin = JSON.parse(readFileSync(join(root, "claude-plugin", ".claude-plugin", "plugin.json"), "utf8")) as { version: string };
  expect(market.plugins.find((p) => p.name === "greenware")!.version).toBe(plugin.version);
});

test("a Herdr updated while its server runs: HERDR_BIN_PATH '<path> (deleted)' resolves to the new binary at that path", async () => {
  const { herdrBin } = await import("../src/herdr/cli.ts");
  const { mkdtempSync, writeFileSync: write } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const dir = mkdtempSync(join(tmpdir(), "gw-herdr-bin-"));
  const bin = join(dir, "herdr");
  write(bin, "");
  expect(herdrBin({ HERDR_BIN_PATH: `${bin} (deleted)` })).toBe(bin);
  expect(herdrBin({ HERDR_BIN_PATH: bin })).toBe(bin);
  expect(herdrBin({ HERDR_BIN_PATH: join(dir, "gone (deleted)") })).toBe("herdr");
  expect(herdrBin({})).toBe("herdr");
});

test("aborting a Herdr stage closes its pane and records the attempt as interrupted", async () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won");
  process.env.FAKE_HERDR_CWD = playDir(t.f, play);
  const release = join(t.f.root, "release-start");
  // The line Herdr typed to start the agent has run and its Claude is gone, so nobody can have typed to it.
  const shell = Bun.spawn(["sleep", "60"]);
  const { herdr, calls } = fake({ agents: { [maestroName(play)]: "w1:pM" }, startUntilFile: release, foreground: { "*": [["bash"]] }, shellPids: { "*": shell.pid }, paneText: "$ claude --model sonnet --settings s.json\n$ " });
  const ctl = new AbortController();
  const run = advance(t.f, play, { runner: new HerdrRunner(herdr), signal: ctl.signal });
  await until(() => !!loadPlay(t.f, play).herdr.stagePaneId);
  const pane = loadPlay(t.f, play).herdr.stagePaneId!;
  expect(pane).toBeTruthy();
  expect(stageSettingsFiles(t.f.root)).toHaveLength(1); // written for the agent that is starting
  ctl.abort(new Error("SIGTERM to gw"));
  try {
    const p = await run; // settles while the agent start is still blocked in the fake herdr: it didn't wait it out
    expect(existsSync(`${release}.gaveup`)).toBe(false);
    expect(p.status).toBe("ready");
    expect(p.attempts[0]!.outcome).toBe("interrupted");
    expect(p.herdr.stagePaneId).toBeUndefined();
    expect(calls()).toContainEqual(["pane", "close", pane]);
    expect(stageSettingsFiles(t.f.root)).toEqual([]);
  } finally {
    writeFileSync(release, "");
    shell.kill(9);
  }
});

test("a driving viewer leaves a play another live process is running alone", async () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won");
  const lease = acquireLease(t.f, play, "r-live");
  if ("busy" in lease) throw new Error("busy");
  const ts = new Date().toISOString();
  savePlay(t.f, {
    ...loadPlay(t.f, play),
    status: "running",
    attempts: [{ stage: "decompose", attempt: 1, startedAt: ts, errors: [], runner: "headless", runId: "r-live", owner: { pid: process.pid, host: hostName() } }],
  });
  try {
    await runWatch(t.f, play, { drive: true, herdr: null, maxTicks: 3, intervalMs: 5, render: () => {} });
    const p = loadPlay(t.f, play);
    expect(p.status).toBe("running"); // not reset to ready and re-run under the live run
    expect(p.attempts).toHaveLength(1);
  } finally {
    lease.release();
  }
});

test("tests never reach the live Herdr: no Herdr env leaks in, and the default binary is never running", () => {
  // Run inside a Herdr pane, HERDR_BIN_PATH and HERDR_SOCKET_PATH name the live session; test/preload.ts clears them.
  expect(process.env.HERDR_SOCKET_PATH).toBeUndefined();
  expect(process.env.HERDR_PANE_ID).toBeUndefined();
  expect(process.env.HERDR_SESSION).toBeUndefined();
  expect(herdrBin()).not.toBe("herdr");
  expect(new Herdr().available()).toBe(false);
});

describe("the startup hook (gw herdr view) when Herdr starts", () => {
  const saved = { bin: process.env.HERDR_BIN_PATH, sock: process.env.HERDR_SOCKET_PATH };
  afterEach(() => {
    for (const [k, v] of [["HERDR_BIN_PATH", saved.bin], ["HERDR_SOCKET_PATH", saved.sock]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  const view = async (runner: "herdr" | "scripted") => {
    t = tempFactory();
    createPlay(t.f, "acme", "lookalikes off closed-won");
    const { calls } = fake();
    process.env.HERDR_BIN_PATH = FAKE;
    // A stand-in API socket: never the live session's.
    const sock = join(t.f.root, "herdr.sock");
    const server = createServer((c) => c.on("data", () => c.end(`${JSON.stringify({ id: "fake", result: {} })}\n`)));
    await new Promise<void>((r) => server.listen(sock, r));
    process.env.HERDR_SOCKET_PATH = sock;
    const out = console.log;
    console.log = () => {};
    try {
      await herdrCommand({ ...t.f, config: { ...t.f.config, runner } }, "view", []);
    } finally {
      console.log = out;
      server.close();
    }
    return calls().filter((x) => x[0] === "tab" && x[1] === "create");
  };

  test("a factory on another runner gets no play tabs: opening Herdr must not start driving its plays", async () => {
    expect(await view("scripted")).toEqual([]);
  });

  test("a runner=herdr factory gets its active plays' tabs back", async () => {
    expect((await view("herdr")).length).toBe(1);
  });

  test("another Herdr session's startup leaves the factory alone: only the session gw herdr setup set up opens its plays (ORCHID-237)", async () => {
    const savedHome = { HOME: process.env.HOME, XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME };
    const home = mkdtempSync(join(tmpdir(), "gw-session-"));
    process.env.HOME = home;
    process.env.XDG_CONFIG_HOME = join(home, ".config");
    try {
      const cfg = join(home, ".config", "herdr", "plugins", "config", "greenware");
      mkdirSync(cfg, { recursive: true });
      // gw herdr setup ran in the default session; this startup runs in a named test session.
      writeFileSync(join(cfg, SESSION_FILE), "/elsewhere/default/herdr.sock");
      expect(await view("herdr")).toEqual([]);
      // With no session recorded (a setup from before this check), the startup hook still opens them, as before.
      writeFileSync(join(cfg, SESSION_FILE), "");
      expect((await view("herdr")).length).toBe(1);
    } finally {
      for (const [k, v] of Object.entries(savedHome)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

test("a recorded client workspace id that now names someone else's workspace (another session, a restart) is not reused", async () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won");
  // Recorded from another Herdr session; in this one, w3 is the user's own workspace.
  writeFileSync(join(t.f.root, ".greenware", "herdr.json"), JSON.stringify({ clients: { acme: { workspaceId: "w3" } } }));
  const { herdr, calls } = fake({ workspaces: { w3: "my notes" } });
  const p = ensurePlayTab(t.f, herdr, play);
  expect(p.herdr.workspaceId).not.toBe("w3");
  const c = calls();
  expect(c.find((x) => x[0] === "workspace" && x[1] === "create")).toContain("gw:acme");
  expect(c.filter((x) => x[0] === "tab" && x[1] === "create").every((x) => !x.includes("w3"))).toBe(true);
  // …while our own recorded workspace is reused.
  expect(ensurePlayTab(t.f, herdr, play).herdr.workspaceId).toBe(p.herdr.workspaceId);
  expect(calls().filter((x) => x[0] === "workspace" && x[1] === "create").length).toBe(1);
});

test("Herdr stage launch keeps <factory>/.greenware/bin ahead of ~/.local/bin after login rc files run", async () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won");
  const bin = ensureShim(t.f);
  const localBin = join(process.env.HOME ?? "/tmp", ".local", "bin");
  const computed = shimPath(t.f, `${localBin}:/usr/bin:${bin}:/bin`);
  const parts = computed.split(":");
  expect(parts[0]).toBe(bin);
  expect(parts.indexOf(bin)).toBeLessThan(parts.indexOf(localBin));
  expect(parts.filter((p) => p === bin)).toHaveLength(1);
  expect(shimExportCommand(t.f)).toBe(`export GW_SLACK_WEBHOOK_URL=; export PATH='${bin}':"$PATH"`);

  const decompose = join(SCRIPTED_DIR, "lookalikes", "decompose");
  process.env.FAKE_HERDR_CWD = playDir(t.f, play);
  const { herdr, calls } = fake({ onPrompt: `cp "${decompose}"/* .` });
  await advance(t.f, play, { runner: new HerdrRunner(herdr), maxSteps: 1 });
  const c = calls();
  const pathExportIdx = c.findIndex((x) => x[0] === "pane" && x[1] === "run" && x[3] === shimExportCommand(t.f));
  const agentStartIdx = c.findIndex((x) => x[0] === "agent" && x[1] === "start");
  expect(pathExportIdx).toBeGreaterThan(-1);
  expect(pathExportIdx).toBeLessThan(agentStartIdx);
});
