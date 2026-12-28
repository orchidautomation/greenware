/**
 * ORCHID-781: a person keeps Herdr open for days, restarts it, closes tabs and switches clients, and every window still
 * shows the right play, client and state. Herdr is the stand-in (test/fake-herdr.ts), which answers as a real 0.9.5 did:
 * Claude's sign-in screen reads idle, a prompt refuses a message, a swap moves the focus, a restart leaves plain shells.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, setSystemTime, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { canFollow } from "../src/core/comments.ts";
import { listInbox } from "../src/core/inbox.ts";
import { acquireLease, claimDriver, driverOf, liveRuns, pausedDriver } from "../src/core/lease.ts";
import { nextStep } from "../src/core/next.ts";
import { paneTextDir, saveUnsent } from "../src/core/pane-text.ts";
import { appendEvent, createPlay, loadPlay, playDir, type PlayRef, readEvents, savePlay } from "../src/core/play.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { type ClaudeScreen, claudeLook, claudeScreen, findBox } from "../src/herdr/claude-ready.ts";
import { Herdr } from "../src/herdr/cli.ts";
import { openPlay, restoreBoards } from "../src/herdr/commands.ts";
import { clientBoardCommand, ensureClientWorkspace, ensurePlayTab, letGoOfStagePane, openClientBoard, restoreBoard, tidyLeftWindows, viewerCommand, viewerState } from "../src/herdr/layout.ts";
import { ensureMaestro, maestroArgs, maestroName } from "../src/herdr/maestro.ts";
import { readMaestroRecord, writeMaestroRecord } from "../src/herdr/maestro-settings.ts";
import { AGENT_LINE, backAtPrompt, bareShell, launchEnded, onlyPrompt, onlyShell, paneShell, paneUse, typedSince, untouchedAtPrompt } from "../src/herdr/pane-use.ts";
import { ChromeReporter } from "../src/herdr/reporter.ts";
import { activitySentence, commandLines, renderPlay, runWatch } from "../src/herdr/watch.ts";
import { HerdrRunner } from "../src/runner/herdr.ts";
import type { StageContext, StageRunResult } from "../src/runner/types.ts";
import { renderBoard } from "../src/cli/board.ts";
import { humanNext } from "../src/cli/views.ts";
import { loadBoard } from "../src/tui/model.ts";
import { nowLines } from "../src/tui/now.ts";
import { endShell, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

const FAKE = join(import.meta.dir, "fake-herdr.ts");
let t: TempFactory;
let ref: PlayRef;
let log: string;
const shells: { kill: () => void }[] = [];
beforeEach(() => {
  t = tempFactory();
  ref = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p-01" });
  log = join(t.f.root, "herdr-calls.log");
  writeFileSync(log, "");
  process.env.FAKE_HERDR_LOG = log;
  delete process.env.FAKE_HERDR_CWD; // another file's play folder, gone by now
  script({});
});
afterEach(() => {
  delete process.env.HERDR_SOCKET_PATH;
  for (const s of shells.splice(0)) s.kill();
  t?.cleanup();
});

const script = (s: Record<string, unknown>) => (process.env.FAKE_HERDR_SCRIPT = JSON.stringify(s));
const herdr = () => new Herdr({ bin: FAKE });
const calls = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as string[]);
const of = (a: string, b: string) => calls().filter((c) => c[0] === a && c[1] === b);
/** What was typed into Claude, first line only. */
const told = () => of("agent", "prompt").map((c) => c[3]!.split("\n")[0]!);
const set = (patch: Partial<PlayState>) => savePlay(t.f, { ...loadPlay(t.f, ref), ...patch });
const notes = () => readEvents(t.f, ref).filter((e) => e.type === "note").map((e) => e.data as Record<string, unknown>);
/** Wait for an event, however busy the machine is: only something that never comes runs out of time. */
async function until(what: () => boolean, ms = 50_000) {
  for (const end = Date.now() + ms; !what(); ) {
    if (Date.now() > end) throw new Error("waited too long");
    await Bun.sleep(20);
  }
}

/** A real interactive shell at its prompt in a terminal of its own, as Herdr leaves one in a pane after a restart. */
async function shell(): Promise<{ pid: number; type: (s: string) => void }> {
  let seen = "";
  const proc = Bun.spawn(["bash", "--norc", "--noprofile", "-i"], { env: { ...process.env, PS1: "$ " }, terminal: { cols: 80, rows: 24, data: (_, d) => void (seen += new TextDecoder().decode(d)) } });
  shells.push({ kill: () => endShell(proc) });
  await until(() => seen.includes("$ "));
  return { pid: proc.pid, type: (s) => proc.terminal!.write(s) };
}
/** The person typed in it, long after it started (only the terminal's read time says so). */
const typedIn = (pid: number) => utimesSync(readlinkSync(`/proc/${pid}/fd/0`), new Date(Date.now() + 60_000), new Date());
const linux = existsSync("/proc/self/stat");
/** What runs in front in a real shell's terminal, as Herdr says it. */
function inFront(shell: number) {
  const of = (pid: number | string) => {
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const [, , group, , , front] = stat.slice(stat.lastIndexOf(")") + 2).split(" ").map(Number);
      return { group, front, argv: readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").slice(0, -1) };
    } catch {
      return null; // it has just ended
    }
  };
  const front = of(shell)?.front;
  const foreground = readdirSync("/proc").filter((n) => /^\d+$/.test(n)).flatMap((n) => {
    const p = of(n);
    return p && p.group === front && p.argv.length ? [{ pid: Number(n), name: p.argv[0]!.split("/").pop()!, argv: p.argv }] : [];
  });
  return { shellPid: shell, foreground };
}
/** What a wide terminal's output leaves as text, as Herdr reads it. */
const asRead = (raw: string) => raw.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b\[[0-?]*[ -/]*[@-~]|\x1b[=>]/g, "").replace(/[^\n]\x08/g, "").replace(/\r+\n/g, "\n").replace(/[^\n]*\r/g, "");

/** Run the play's window for `ticks` looks; `at` runs before a look. */
const drive = (h: Herdr, paneId: string, ticks: number, at: Record<number, () => void> = {}, screens: string[] = []) => {
  let n = 0;
  return runWatch(t.f, ref, {
    drive: true,
    herdr: h,
    paneId,
    maxTicks: ticks,
    get intervalMs() {
      at[++n]?.();
      return 1;
    },
    render: (s) => void screens.push(s),
  });
};

describe("the maestro's news", () => {
  test("held at a permission prompt, and only the news that is still true goes out once it's answered", async () => {
    set({ stage: "gate_a", status: "gate" });
    const name = maestroName(ref);
    const h = herdr();
    writeMaestroRecord(t.f, ref, { pane: "w1:pM", introDue: false, told: null });
    const at = (screen: string) => script({ agents: { [name]: "w1:pM" }, screens: { [name]: screen } });
    at("asking");
    const screens: string[] = [];
    await drive(h, "w1:p1", 24, { 8: () => void set({ stage: "gate_b", status: "gate" }), 14: () => at("ready") }, screens);
    expect(told()).toHaveLength(1);
    expect(told()[0]).toContain("reached Gate B");
    expect(screens.some((s) => s.includes("The maestro has news waiting: answer the question in its pane"))).toBe(true);
    expect(screens.at(-1)).not.toContain("news waiting");
    // A viewer that starts again repeats nothing.
    await drive(h, "w1:p1", 6);
    expect(told()).toHaveLength(1);
    // Nor does it lose what came while it was away.
    set({ status: "stopped", statusMessage: "Stopped by a test" });
    await drive(h, "w1:p1", 6);
    expect(told()).toHaveLength(2);
    expect(told()[1]).toContain("is stopped");
  });

  test("nothing is typed into Claude's sign-in, theme or trust screen, nor over the person's own text; the window says why", async () => {
    set({ stage: "gate_a", status: "gate" });
    const play = ensurePlayTab(t.f, herdr(), ref);
    for (const [screen, says] of [["setup", "Claude Code needs you to sign in"], ["trust", "asks whether you trust"], ["draft", "send or clear what you typed"], ["shell", "send or clear what you typed"], ["unstyled", "can't tell whether you typed what stands in its box"]] as const) {
      script({ screens: { "*": screen } });
      const screens: string[] = [];
      await drive(herdr(), play.herdr.viewerPaneId!, 5, {}, screens);
      expect(told()).toEqual([]);
      expect(screens.join("\n").replace(/\s+/g, " ")).toContain(says);
    }
    script({ screens: { "*": "suggested" } });
    await drive(herdr(), play.herdr.viewerPaneId!, 5);
    expect(told()).toHaveLength(1); // the introduction, which covers the gate it opened at
    expect(told()[0]).toContain("Introduce yourself");
  });

  test("while Claude isn't signed in, the play's row in Herdr says the person is needed", async () => {
    t.f.config.herdr.maestro = true;
    set({ stage: "document", status: "done" }); // idle by itself
    const play = ensurePlayTab(t.f, herdr(), ref);
    script({ screens: { "*": "setup" } });
    await drive(herdr(), play.herdr.viewerPaneId!, 5);
    const reported = of("pane", "report-agent").map((c) => [c[c.indexOf("--state") + 1], c[c.indexOf("--message") + 1]]);
    expect(reported.at(-1)![0]).toBe("blocked");
    expect(reported.at(-1)![1]).toContain("sign in");
  });

  test("a message Herdr keeps failing on is given up and noted; later news still goes out", async () => {
    set({ stage: "gate_a", status: "gate" });
    writeMaestroRecord(t.f, ref, { pane: "w1:pM", introDue: false, told: null });
    const agents = { [maestroName(ref)]: "w1:pM" };
    script({ agents, failPrompt: "agent_prompt_stalled" });
    await drive(herdr(), "w1:p1", 16);
    expect(told()).toHaveLength(3);
    expect(notes().filter((n) => n.maestro === "not told")).toHaveLength(1);
    script({ agents });
    set({ stage: "gate_b", status: "gate" });
    await drive(herdr(), "w1:p1", 4);
    expect(told().at(-1)).toContain("reached Gate B");
  });

  test("a maestro Herdr doesn't know yet is told once it does; one that stays unknown is left alone", async () => {
    set({ stage: "gate_a", status: "gate" });
    ensurePlayTab(t.f, herdr(), ref);
    const state = `${log}.state.json`;
    const looks = () => of("agent", "explain").length;
    for (const late of [true, false]) {
      let agents = {};
      const from = [told().length, looks()];
      const edit = (to: (was: object) => object) => {
        const all = JSON.parse(readFileSync(state, "utf8")) as { agents: object };
        writeFileSync(state, JSON.stringify({ ...all, agents: to(all.agents) }));
      };
      // The window has just started it (or found it); then Herdr doesn't name it for a while.
      const hide = () => edit((was) => ((agents = was), {}));
      const appears = () => edit(() => agents);
      set({ stage: late ? "gate_a" : "gate_b", status: "gate" });
      script({ screens: { "*": "draft" } }); // the first look, before it is hidden, sends nothing
      await drive(herdr(), loadPlay(t.f, ref).herdr.viewerPaneId!, late ? 30 : 60, { 1: () => (hide(), script({ screens: { "*": "ready" } })), [late ? 6 : 45]: appears });
      expect(told().length - from[0]!).toBe(late ? 1 : 0);
      if (!late) expect(looks() - from[1]!).toBeLessThanOrEqual(5);
    }
  });

  test("a pane is read over the socket in the socket's own words, which aren't all the command line's", async () => {
    const sources: unknown[] = [];
    const sock = join(t.f.root, "h.sock");
    // What Herdr 0.9.5 takes (its API schema's ReadSource); anything else is refused.
    const known = ["visible", "recent", "recent_unwrapped", "detection"];
    const server = createServer((c) => c.on("data", (d) => {
      const { method, params } = JSON.parse(String(d)) as { method: string; params: { source?: string } };
      if (method === "pane.read") sources.push(params.source);
      const answer = method === "pane.get" ? { result: { pane: { pane_id: "w1:p1", scroll: { viewport_rows: 24 } } } } : known.includes(params.source ?? "") ? { result: { read: { text: "seen" } } } : { error: { code: "invalid_request", message: "unknown source" } };
      c.end(`${JSON.stringify({ id: "x", ...answer })}\n`);
    }));
    await new Promise<void>((r) => server.listen(sock, r));
    process.env.HERDR_SOCKET_PATH = sock;
    try {
      const h = herdr();
      expect([await h.paneTail("w1:p1", 50), await h.paneStyled("w1:p1"), await h.paneScreen("w1:p1")]).toEqual(["seen", "seen", "seen"]);
      expect(sources).toEqual(["recent_unwrapped", "recent", "detection"]);
    } finally {
      delete process.env.HERDR_SOCKET_PATH;
      server.close();
    }
  });

  test("while news waits, the maestro is looked at over the socket: no process starts and no file is read", async () => {
    set({ stage: "gate_a", status: "gate" });
    const name = maestroName(ref);
    script({ agents: { [name]: "w1:pM" } });
    writeMaestroRecord(t.f, ref, { pane: "w1:pM", introDue: false, told: null });
    const asked: string[] = [];
    const sock = join(t.f.root, "h.sock");
    const answers: Record<string, unknown> = {
      "agent.explain": { explain: { state: "blocked", evaluated_rules: [] } },
      "pane.read": { read: { text: "Do you want to proceed?" } },
      "pane.get": { pane: { pane_id: "w1:p1", tab_id: "w1:t1", focused: false } },
      "tab.get": { tab: { tab_id: "w1:t1", focused: false } },
    };
    const server = createServer((c) => c.on("data", (d) => {
      const { method } = JSON.parse(String(d)) as { method: string };
      asked.push(method);
      c.end(`${JSON.stringify({ id: "x", result: answers[method] ?? {} })}\n`);
    }));
    await new Promise<void>((r) => server.listen(sock, r));
    process.env.HERDR_SOCKET_PATH = sock;
    try {
      let early = 0;
      await drive(herdr(), "w1:p1", 40, { 10: () => void (early = calls().length) });
      expect(calls().length).toBe(early);
      expect(asked.filter((m) => m === "agent.explain").length).toBeGreaterThan(5);
      expect(told()).toEqual([]);
    } finally {
      server.close();
    }
  });
});

test("what a Claude pane shows, from Herdr's rules and its screen", async () => {
  script({ agents: { a: "w1:p5" } });
  const seen: Record<string, ClaudeScreen> = {};
  for (const s of ["ready", "working", "suggested", "draft", "shell", "dashes", "unstyled", "unstyledDraft", "stashed", "tall", "asking", "trust", "setup", "other"]) {
    script({ agents: { a: "w1:p5" }, screens: { a: s } });
    seen[s] = await claudeScreen(herdr(), "a", "w1:p5");
  }
  expect(seen).toEqual({ ready: "ready", working: "ready", suggested: "ready", draft: "draft", shell: "draft", dashes: "draft", unstyled: "unclear", unstyledDraft: "draft", stashed: "ready", tall: "other", asking: "asking", trust: "trust", setup: "setup", other: "other" });
  expect(await claudeScreen(herdr(), "nobody", "w1:p5")).toBe("gone");
  // Dim text that isn't behind Claude's cursor, and colors whose numbers look like styles, are a person's.
  const line = `\x1b[38;2;1;1;1m${"─".repeat(20)}\x1b[0m`;
  const box = async (rows: string) => {
    script({ agents: { a: "w1:p5" }, screens: { a: "draft" }, paneTexts: { "w1:p5": `${line}\n${rows}\n${line}` } });
    return claudeScreen(herdr(), "a", "w1:p5");
  };
  expect(await box("❯ \x1b[38;2;2;2;2mhello\x1b[0m\x1b[7m \x1b[0m")).toBe("draft");
  expect(await box("❯ \x1b[7mh\x1b[0m")).toBe("draft"); // one letter, the cursor on it
  expect(await box("❯ \x1b[7mT\x1b[0m\x1b[2mry this and\x1b[0m\n  \x1b[2mthat too\x1b[0m")).toBe("ready"); // a suggestion that wrapped
  expect(await box("❯ \x1b[2mdim\x1b[0m\n  then mine")).toBe("draft");
  expect(await box("❯ \x1b[7mo\x1b[0mnly US accounts")).toBe("draft"); // in color it would be dim
});

describe("a shell gw made, and whether anybody uses it", () => {
  test("the prompt it started at, and the prompt it is back at", () => {
    expect(["$ \n\n", "Last login: today\nme@box ~ %\n", "~/x\n❯ \n"].map(onlyPrompt)).toEqual([true, true, true]);
    expect(["", "$ ls", "$ ls\na b\n$ \n", "Password:"].map(onlyPrompt)).toEqual([false, false, false, false]);
    // Typed while the start-up files ran: a line that ends as a prompt does, also at a prompt whose sign gw doesn't know, and one that goes on.
    expect(["$ echo half $\n", "me@box ~ % echo half %\n", "echo half #\n~ :: echo half #\n", "echo half \\\n$ echo half \\\n>\n", "$ echo 'half\nquote>\n", "echo half \\\n>\n"].map(onlyPrompt)).toEqual([false, false, false, false, false, false]);
    const c = "'/f/gw' board --client 'acme'";
    expect(backAtPrompt(`$ ${c}\nbye\n$ \n`, c)).toBe(true);
    // For closing, gw knows its prompt again also with another time or count in it, and Claude's own ❯ isn't the shell's.
    const agent = "claude --model sonnet --tools Read --settings /f/s.json";
    const left = (before: string, last: string, between = "") => backAtPrompt(`${before} ${agent}\n${between}Resume this session with:\nclaude --resume 1f\n${last} \n`, AGENT_LINE);
    expect([left("❯", "❯"), left("❯", "❯", "❯ Read the prompt file\n⏺ done\n"), left("9:59:07 ~/x >", "10:02:13 ~/x >"), left("[3] me@box:~/acme$", "me@")]).toEqual([true, true, true, false]);
    expect([left("❯", "❯ ls\nplan.md\n❯"), left("❯", "❯\n❯"), left("❯", "❯ rm -rf notes"), left("❯", "❯ claude\nclaude --resume 2e\n❯"), left("9:59 $", "10:01 $ ls\nx\n10:02 $"), left("box>", "box> echo half \\\n>")]).toEqual([false, false, false, false, false, false]);
    expect([`$ ${c}\n`, `$ ${c}\nbye\n$ ls\nx\n$ \n`, `$ ${c}\nbye\n$ rm -rf`, "$ \n"].map((s) => backAtPrompt(s, c))).toEqual([false, false, false, false]);
    expect([["-zsh"], ["bash", "-l"], ["bash", "deploy.sh"], ["sh", "-c", "read x"], ["vim"]].map((argv) => bareShell({ name: "", argv }))).toEqual([true, true, false, false, false]);
  });

  test.if(linux)("a real one: unused until somebody types in it or leaves something running", async () => {
    const s = await shell();
    const h = herdr();
    const pane = "w1:p7";
    const at = (text: string) => script({ restored: { [pane]: { tab: "w1:t2" } }, foreground: { [pane]: [["bash", "-i"]] }, shellPids: { [pane]: s.pid }, paneTexts: { [pane]: text } });
    at("$ ");
    expect(typedSince(s.pid)).toBe(false);
    expect(paneUse(h, pane)).toBe("unused");
    at("$ half a comm");
    expect(paneUse(h, pane)).toBe("in_use");
    at("$ ");
    typedIn(s.pid);
    expect(typedSince(s.pid)).toBe(true);
    expect(paneUse(h, pane)).toBe("in_use");
    // Somebody typed soon after it started and cleared the screen: Linux's terminal times don't show that yet.
    const cleared = await shell();
    await Bun.sleep(3500);
    cleared.type("clear\n");
    await until(() => typedSince(cleared.pid) !== false);
    script({ restored: { [pane]: { tab: "w1:t2" } }, foreground: { [pane]: [["bash", "-i"]] }, shellPids: { [pane]: cleared.pid }, paneTexts: { [pane]: "$ " } });
    expect(paneUse(h, pane)).toBe("in_use");
    const busy = await shell();
    busy.type("sleep 30 &\n");
    script({ restored: { [pane]: { tab: "w1:t2" } }, foreground: { [pane]: [["bash", "-i"]] }, shellPids: { [pane]: busy.pid }, paneTexts: { [pane]: "$ " } });
    await until(() => paneUse(h, pane) === "in_use");
    script({ gonePanes: [pane] });
    expect(paneUse(h, pane)).toBe("gone");
  });

  test("a Herdr that can't say what runs there counts as in use", () => {
    script({ restored: { "w1:p7": { tab: "w1:t2" } }, foreground: { "w1:p7": [] }, paneTexts: { "w1:p7": "$ " } });
    expect(onlyShell(herdr().paneProcesses("w1:p7"))).toBe(false);
    expect(paneUse(herdr(), "w1:p7")).toBe("in_use");
    script({ restored: { "w1:p7": { tab: "w1:t2" } }, paneTexts: { "w1:p7": "$ " } });
    expect(paneUse(herdr(), "w1:p7")).toBe("in_use");
  });
});

describe("after a Herdr restart", () => {
  /** The play's tab as a restart leaves it: every pane a shell, the maestro's still titled. */
  const restored = (pid: number, old: string, more: Record<string, unknown> = {}) => {
    const play = loadPlay(t.f, ref);
    return { restored: { [play.herdr.viewerPaneId!]: { tab: play.herdr.tabId! }, [old]: { tab: play.herdr.tabId!, label: "maestro · Gate A review" } }, foreground: { [old]: [["bash", "-i"]] }, shellPids: { [old]: pid }, paneTexts: { [old]: "$ " }, ...more };
  };
  const inTab = () => {
    const p = loadPlay(t.f, ref);
    return herdr().paneList(p.herdr.workspaceId!).filter((x) => x.tab_id === p.herdr.tabId).map((x) => x.pane_id);
  };

  test.if(linux)("the old maestro's shell is closed, so the tab keeps two panes however often Herdr restarts", async () => {
    const s = await shell();
    let play = ensurePlayTab(t.f, herdr(), ref);
    writeMaestroRecord(t.f, ref, { pane: "w1:p90", introDue: false, told: null });
    script(restored(s.pid, "w1:p90"));
    const m = await ensureMaestro(t.f, herdr(), play, play.herdr.viewerPaneId!);
    expect(of("pane", "close").map((c) => c[2])).toEqual(["w1:p90"]);
    expect(inTab().sort()).toEqual([play.herdr.viewerPaneId!, m.paneId].sort());
    expect(readMaestroRecord(t.f, ref)).toEqual({ pane: m.paneId, introDue: true, told: null });
    play = loadPlay(t.f, ref);
  });

  // Each shell is unused but for the one thing named, which alone keeps it open.
  test.if(linux).each(["typed in", "no record", "no title"])("an old pane stays when gw can't be sure it's its own and unused: %s", async (why) => {
    const s = await shell();
    if (why === "typed in") typedIn(s.pid);
    const play = ensurePlayTab(t.f, herdr(), ref);
    if (why !== "no record") writeMaestroRecord(t.f, ref, { pane: "w1:p90", introDue: false, told: null });
    const after = restored(s.pid, "w1:p90");
    if (why === "no title") after.restored["w1:p90"] = { tab: play.herdr.tabId!, label: "my notes" };
    script(after);
    await ensureMaestro(t.f, herdr(), play, play.herdr.viewerPaneId!, { oldPaneWaitMs: 1 });
    expect(of("pane", "close")).toEqual([]);
    if (why === "no title") return expect(notes().filter((n) => n.maestro)).toEqual([]); // the person's own pane: nothing to say
    expect(notes().find((n) => n.maestro === "left an old pane")!.panes).toEqual(["w1:p90"]);
    expect(renderPlay(t.f, loadPlay(t.f, ref), { color: false, width: 200 })).toContain("Left an old maestro pane open");
  });

  /** gw typed the board's command well before now. */
  const typedLongAgo = () => {
    const file = join(t.f.root, ".greenware", "herdr.json");
    writeFileSync(file, readFileSync(file, "utf8").replace(/("boardTypedAt": )(\d+)/, (_, k, at) => `${k}${Number(at) - 60_000}`));
  };

  test.if(linux)("several gw at once type a client's board once", async () => {
    const fresh = await shell();
    ensureClientWorkspace(t.f, herdr(), "acme");
    const board = of("pane", "run")[0]![2]!;
    typedLongAgo();
    script({ foreground: { [board]: [["bash", "-i"]] }, shellPids: { [board]: fresh.pid }, paneTexts: { [board]: "$ " } });
    const code = `import { loadFactory } from ${JSON.stringify(join(import.meta.dir, "../src/core/factory.ts"))};
import { Herdr } from ${JSON.stringify(join(import.meta.dir, "../src/herdr/cli.ts"))};
import { restoreBoard } from ${JSON.stringify(join(import.meta.dir, "../src/herdr/layout.ts"))};
const f = loadFactory(${JSON.stringify(t.f.root)});
while (Date.now() < Number(process.argv[1])) {}
restoreBoard(f, new Herdr({ bin: ${JSON.stringify(FAKE)} }), "acme");`;
    const at = String(Date.now() + 1500); // all look at the same moment
    const all = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, "-e", code, at], { env: { ...process.env }, stderr: "pipe" }));
    for (const p of all) expect([await p.exited, await new Response(p.stderr).text()]).toEqual([0, ""]);
    expect(of("pane", "run")).toHaveLength(2); // the workspace's own, and one restart
    // While one is at it, no play is said to run.
    typedLongAgo();
    const h = herdr();
    const type = h.paneRun.bind(h);
    let runs: unknown;
    h.paneRun = (...a) => ((runs = [readdirSync(join(t.f.root, ".greenware", "locks")), liveRuns(t.f)]), type(...a));
    restoreBoard(t.f, h, "acme");
    expect(runs).toEqual([["--boards.lock"], []]);
  });

  test.if(linux)("a client's board runs again in its own shell, once, and never over what somebody typed", async () => {
    const fresh = await shell();
    const h = herdr();
    const ws = ensureClientWorkspace(t.f, h, "acme");
    const board = of("pane", "run")[0]![2]!;
    const at = (pid: number, text = "$ ") => script({ foreground: { [board]: [["bash", "-i"]] }, shellPids: { [board]: pid }, paneTexts: { [board]: text } });
    const runs = () => of("pane", "run").length;
    // Typed a moment ago, and its shell hasn't started it yet: a second line would reach the board as keys.
    at(fresh.pid);
    await restoreBoards(t.f, h, 0);
    openClientBoard(t.f, h, "acme", ws);
    expect([runs(), of("tab", "create").length]).toEqual([1, 0]);
    typedLongAgo();
    at(fresh.pid, "$ half a comm");
    await restoreBoards(t.f, h, 0);
    expect(runs()).toBe(1);
    at(fresh.pid);
    await restoreBoards(t.f, h, 0);
    expect(of("pane", "run").at(-1)!.slice(2)).toEqual([board, clientBoardCommand(t.f, "acme")]);
    script({ foreground: { [board]: [["bun", "main.ts", "board", "--client", "acme"]] } });
    await restoreBoards(t.f, h, 0);
    expect(runs()).toBe(2);
    // The key goes to the board that runs, and past a shell in use to a new tab with the board in it.
    openClientBoard(t.f, h, "acme", ws);
    expect([runs(), of("tab", "create").length, of("tab", "focus").length]).toEqual([2, 0, 2]);
    typedLongAgo();
    typedIn(fresh.pid);
    at(fresh.pid);
    openClientBoard(t.f, h, "acme", ws);
    expect(of("tab", "create")).toHaveLength(1);
    expect(of("pane", "run").at(-1)![2]).not.toBe(board);
    expect(of("tab", "focus").at(-1)![2]).not.toBe(of("tab", "focus")[0]![2]);
  });

  test("with a client's workspace there, a play opens at once while another gw is at the boards", () => {
    const h = herdr();
    const ws = ensureClientWorkspace(t.f, h, "acme");
    const held = acquireLease(t.f, { client: "", id: "boards" }, "run-1");
    if (!("info" in held)) throw new Error("expected the lock");
    typedLongAgo();
    script({ foreground: { "*": [["bash"]] } });
    const from = Date.now();
    const play = ensurePlayTab(t.f, h, ref);
    expect(Date.now() - from).toBeLessThan(5000);
    expect(play.herdr.workspaceId).toBe(ws);
    expect(of("pane", "run").map((c) => c[2])).toEqual([expect.any(String), play.herdr.viewerPaneId!]); // no second board
    held.release();
    // A window that runs isn't held up by its own lock either.
    const own = acquireLease(t.f, { client: "", id: "tab.acme.p-01" }, "run-1");
    if (!("info" in own)) throw new Error("expected the lock");
    script({});
    const again = Date.now();
    expect(ensurePlayTab(t.f, h, ref).herdr).toEqual(play.herdr);
    expect(Date.now() - again).toBeLessThan(5000);
    own.release();
  });

  /** A play's window whose viewer ended, leaving `pid`'s shell with `text` on its screen, some time after gw typed there. */
  const viewerEnded = (pid: number, text: string, ago = 60_000) => {
    const play = loadPlay(t.f, ref);
    set({ herdr: { ...play.herdr, viewerTypedAt: Date.now() - ago } });
    script({ foreground: { [play.herdr.viewerPaneId!]: [["bash", "-i"]] }, shellPids: { [play.herdr.viewerPaneId!]: pid }, paneTexts: { [play.herdr.viewerPaneId!]: text } });
    expect(viewerState(herdr(), loadPlay(t.f, ref))).toBe("dead");
    return play.herdr;
  };
  const typedInto = (pane: string) => of("pane", "run").filter((c) => c[2] === pane).length;

  test.if(linux)("a play's window whose viewer ended runs it again in place, in a shell nobody uses", async () => {
    const s = await shell();
    const first = ensurePlayTab(t.f, herdr(), ref).herdr;
    const pane = first.viewerPaneId!;
    // A restart's new shell, and one that is back at the prompt the viewer was started at (drawn again on the same line, too).
    const c = viewerCommand(t.f, ref);
    viewerEnded(s.pid, "$ ");
    expect(ensurePlayTab(t.f, herdr(), ref, 1).herdr).toMatchObject({ tabId: first.tabId!, viewerPaneId: pane });
    expect(typedInto(pane)).toBe(2);
    typedIn(s.pid);
    for (const [i, before] of ["me@box:~$ ", "me@bome@box:~$ "].entries()) {
      viewerEnded(s.pid, `${before}${c}\nacme/p-01\n✓ done · 3% of it cost $5\nKilled\nme@box:~$ `);
      expect(ensurePlayTab(t.f, herdr(), ref, 1).herdr.viewerPaneId).toBe(pane);
      expect(typedInto(pane)).toBe(3 + i);
    }
    // Typed a moment ago: its shell may not have started it yet.
    viewerEnded(s.pid, `me@box:~$ ${c}\nme@box:~$ `, 2000);
    expect(ensurePlayTab(t.f, herdr(), ref, 1).herdr.viewerPaneId).toBe(pane);
    expect(typedInto(pane)).toBe(4);
  });

  test.if(linux).each(["me@box:~$ rm -rf my-old-notes", "me@box:~$ echo >", "me@box:~$ ls\nnotes.md\nme@box:~$ ", "me@box:~$ "])("a command never lands behind what somebody typed in the shell a viewer left: %j", async (text) => {
    const s = await shell();
    const h = herdr();
    const first = ensurePlayTab(t.f, h, ref).herdr;
    typedIn(s.pid);
    viewerEnded(s.pid, text.includes("ls") || text === "me@box:~$ " ? text : `me@box:~$ ${viewerCommand(t.f, ref)}\nacme/p-01\n${text}`);
    const next = ensurePlayTab(t.f, h, ref, 1).herdr;
    expect(typedInto(first.viewerPaneId!)).toBe(1); // only the first start's
    expect(next.viewerPaneId).not.toBe(first.viewerPaneId);
    expect(typedInto(next.viewerPaneId!)).toBe(1);
    expect(h.paneExists(first.viewerPaneId!)).toBe(true);
    expect(of("pane", "rename").at(-1)!.slice(2)).toEqual([first.viewerPaneId!, "yours · p-01's old window"]);
    expect(notes().find((n) => n.herdr === "left a tab open")!.panes).toEqual([first.viewerPaneId]);
  });

  test.if(linux)("several gw at once start a play's viewer once, and no run is listed meanwhile", async () => {
    const s = await shell();
    const h = herdr();
    const pane = ensurePlayTab(t.f, h, ref).herdr.viewerPaneId!;
    viewerEnded(s.pid, "$ ");
    const code = `import { loadFactory } from ${JSON.stringify(join(import.meta.dir, "../src/core/factory.ts"))};
import { Herdr } from ${JSON.stringify(join(import.meta.dir, "../src/herdr/cli.ts"))};
import { ensurePlayTab } from ${JSON.stringify(join(import.meta.dir, "../src/herdr/layout.ts"))};
const f = loadFactory(${JSON.stringify(t.f.root)});
while (Date.now() < Number(process.argv[1])) {}
ensurePlayTab(f, new Herdr({ bin: ${JSON.stringify(FAKE)} }), { client: "acme", id: "p-01" });`;
    const at = String(Date.now() + 1500);
    const all = Array.from({ length: 4 }, () => Bun.spawn([process.execPath, "-e", code, at], { env: { ...process.env }, stderr: "pipe" }));
    for (const p of all) expect([await p.exited, await new Response(p.stderr).text()]).toEqual([0, ""]);
    expect([typedInto(pane), of("tab", "create").length]).toEqual([2, 1]);
    viewerEnded(s.pid, "$ ");
    const type = h.paneRun.bind(h);
    let runs: unknown;
    h.paneRun = (...a) => ((runs = [readdirSync(join(t.f.root, ".greenware", "locks")), liveRuns(t.f)]), type(...a));
    ensurePlayTab(t.f, h, ref, 1);
    expect(runs).toEqual([["--tab.acme.p-01.lock"], []]);
    // Nor for a client whose name holds the "--" that a play's own lock has.
    const odd = acquireLease(t.f, { client: "", id: "tab.a--b.p-01" }, "run-1");
    if (!("info" in odd)) throw new Error("expected the lock");
    expect(liveRuns(t.f)).toEqual([]);
    odd.release();
  });

  /**
   * A shell of a person's own, with their prompt and what they typed after gw's command ended there: its screen as Herdr
   * reads it, joined where it wrapped. gw's command is a harmless stand-in on the shell and the real one in the text.
   */
  async function theirs(argv: string[], env: Record<string, string>, prompt: string, command: string, typed: string[]) {
    let raw = "";
    const proc = Bun.spawn(argv, { env: { PATH: process.env.PATH!, HOME: t.f.root, TERM: "xterm-256color", ...env }, terminal: { cols: 400, rows: 50, data: (_, d) => void (raw += new TextDecoder().decode(d)) } });
    shells.push({ kill: () => endShell(proc) });
    const text = () => asRead(raw).replaceAll("true gw-stand-in", command);
    const ends = async (what: string) => until(() => text().trimEnd().endsWith(what));
    await ends(prompt.trim());
    proc.terminal!.write("true gw-stand-in\r");
    await until(() => text().split(command).length > 1 && text().trimEnd().endsWith(prompt.trim()));
    for (const line of typed) {
      const was = raw.length;
      proc.terminal!.write(line);
      await until(() => raw.length > was);
      await Bun.sleep(150);
    }
    typedIn(proc.pid);
    return { pid: proc.pid, text: text(), type: (x: string) => void proc.terminal!.write(x) };
  }

  const zsh = Bun.which("zsh");
  const SHELLS: [string, string[], (ps1: string) => Record<string, string>][] = [
    ["bash", ["bash", "--norc", "--noprofile", "-i"], (PS1) => ({ PS1 })],
    ...(zsh ? [["zsh", [zsh, "-f", "-i"], (PS1: string) => ({ PS1, PROMPT_SP: "" })] as [string, string[], (ps1: string) => Record<string, string>]] : []),
  ];
  // What somebody left there, in a real shell: a \\, an open quote, a loop, a here-document, half a line, a finished command.
  const LEFT: [string, string[]][] = [
    ["a trailing backslash", ["echo half typed >> $HOME/notes.txt \\\r"]],
    ["an open quote", ["echo 'half typed\r"]],
    ["half a loop", ["for i in 1 2; do\r", "echo $i >> $HOME/notes.txt\r"]],
    ["a here-document", ["cat >> $HOME/notes.txt <<EOF\r", "half typed\r"]],
    ["half a line", ["rm -rf my-old-notes"]],
    ["half a line that ends like a prompt", ["echo half $"]],
    ["a finished command", ["cd .\r"]],
  ];
  const PROMPTS = ["box$ ", "box> ", "> ", "me@box ~ % ", "# ", "❯ "];
  const ps1 = (name: string, prompt: string) => (name === "zsh" ? prompt.replace("%", "%%") : prompt);
  for (const [name, argv, env] of SHELLS)
    test.if(linux).each(PROMPTS)(`a real ${name}, prompt %j: gw types only where nothing was typed, at a prompt that can't be the rest of a command`, async (prompt) => {
      const pane = "w1:p7";
      const c = "'/f/gw' board --client 'acme'";
      const all = [["nothing", []] as [string, string[]], ...LEFT];
      const left = await Promise.all(all.map(([, typed]) => theirs(argv, env(ps1(name, prompt)), prompt, c, typed)));
      const says = left.map((s, i) => {
        script({ restored: { [pane]: { tab: "w1:t2" } }, foreground: { [pane]: [argv.slice(0, 1)] }, shellPids: { [pane]: s.pid }, paneTexts: { [pane]: s.text } });
        return [all[i]![0], paneUse(herdr(), pane, { command: c, toType: true })];
      });
      expect(says).toEqual(all.map(([what]) => [what, what === "nothing" && /[$%#] $/.test(prompt) ? "unused" : "in_use"]));
    });

  test.if(linux)("neither the board's key nor a viewer's restart presses Enter on what stands half typed at `box> ` in a real bash", async () => {
    const [, argv, env] = SHELLS[0]!;
    const h = herdr();
    const ws = ensureClientWorkspace(t.f, h, "acme");
    const board = of("pane", "run")[0]![2]!;
    const tab = ensurePlayTab(t.f, h, ref).herdr;
    let shellOf: { [pane: string]: { type: (s: string) => void } } = {};
    const run = h.paneRun.bind(h);
    h.paneRun = (pane, command) => (shellOf[pane]?.type("true typed by gw\r"), run(pane, command));
    // The first is the control: nothing typed, at a prompt that can't be mistaken, so gw types there.
    for (const [what, typed, prompt] of [["nothing", [], "box$ "] as const, ...LEFT.slice(0, 3).map(([w, x]) => [w, x, "box> "] as const)]) {
      for (const [pane, command, open] of [
        [board, clientBoardCommand(t.f, "acme"), () => openClientBoard(t.f, h, "acme", ws)],
        [tab.viewerPaneId!, viewerCommand(t.f, ref), () => ensurePlayTab(t.f, h, ref, 1)],
      ] as const) {
        const s = await theirs(argv, env(prompt), prompt, command, [...typed]);
        shellOf = { [pane]: s };
        writeFileSync(join(t.f.root, ".greenware", "herdr.json"), JSON.stringify({ clients: { acme: { workspaceId: ws, boardPaneId: board, boardTypedAt: 1 } } }));
        set({ herdr: { ...tab, viewerTypedAt: 1 } });
        script({ foreground: { [pane]: [["bash", "-i"]] }, shellPids: { [pane]: s.pid }, paneTexts: { [pane]: s.text } });
        const was = of("pane", "run").length;
        open();
        const panes = of("pane", "run").slice(was).map((x) => x[2]);
        expect([what, panes.length, panes.includes(pane)]).toEqual([what, 1, what === "nothing"]);
        expect(existsSync(join(t.f.root, "notes.txt"))).toBe(false);
      }
    }
  });

  test("a prompt drawn again on the same line counts only behind a cut-off copy of itself", () => {
    const c = "'/f/gw' board --client 'acme'";
    const P = "me@box:~/acme$";
    const at = (before: string, last = P) => untouchedAtPrompt(`${before}${c}\nbye\n${last} \n`, c);
    expect([`${P} `, `me@box:~/a${P} `, `me@${P} `].map((x) => at(x))).toEqual([true, true, true]);
    expect([`${P} rm -rf ${P} `, `rm -rf ${P} `, `${P}${P} `, "", "> ", `ls; ${P} `].map((x) => at(x))).toEqual([false, false, false, false, false, false]);
    expect(at(`${P} `, `${P} rm -rf $`)).toBe(false);
    // A prompt that ends in > could be the rest of a half-typed command, however like the full prompt it looks.
    expect(untouchedAtPrompt(`box> ${c}\nbye\nbox> `, c)).toBe(false);
    expect(at(`${P} `, "$")).toBe(false); // the end of the prompt isn't the prompt
    expect(untouchedAtPrompt(`${P} ${c}\nbye\nme@box:~/a${P} ls\nx\n${P} `, c)).toBe(false);
  });

  test("a new shell whose prompt ends in > is closed when nobody used it, and never typed into", async () => {
    const s = await shell();
    script({ restored: { "w1:p7": { tab: "w1:t2" } }, foreground: { "w1:p7": [["bash", "-i"]] }, shellPids: { "w1:p7": s.pid }, paneTexts: { "w1:p7": "box> " } });
    const typed = () => false;
    expect([paneUse(herdr(), "w1:p7", { typed }), paneUse(herdr(), "w1:p7", { typed, toType: true })]).toEqual(["unused", "in_use"]);
    if (!linux) return;
    // Each of the three places gw types into a shell that was there already; `$ ` is the control.
    const h = herdr();
    const ws = ensureClientWorkspace(t.f, h, "acme");
    const board = of("pane", "run")[0]![2]!;
    const tab = ensurePlayTab(t.f, h, ref).herdr;
    for (const [prompt, there] of [["$ ", true], ["box> ", false]] as const)
      for (const [pane, open] of [
        [board, () => restoreBoard(t.f, h, "acme")],
        [board, () => openClientBoard(t.f, h, "acme", ws)],
        [tab.viewerPaneId!, () => ensurePlayTab(t.f, h, ref, 1)],
      ] as const) {
        writeFileSync(join(t.f.root, ".greenware", "herdr.json"), JSON.stringify({ clients: { acme: { workspaceId: ws, boardPaneId: board, boardTypedAt: 1 } } }));
        set({ herdr: { ...tab, viewerTypedAt: 1 } });
        script({ foreground: { [pane]: [["bash", "-i"]] }, shellPids: { [pane]: s.pid }, paneTexts: { [pane]: prompt } });
        const was = of("pane", "run").length;
        open();
        expect([prompt, of("pane", "run").slice(was).some((x) => x[2] === pane)]).toEqual([prompt, there]);
      }
  });

  // The person stops the play while gw is still asking Herdr about its window: after each of its calls in turn. Herdr's
  // answers are kept from a first run, so that every one of them can be tried.
  test.if(linux).each([["$ ", true], ["$ rm -rf my-old-notes", false]] as const)("a decision made while a play's window is reopened stands, whenever it lands (%j)", async (text, inPlace) => {
    const s = await shell();
    if (!inPlace) typedIn(s.pid);
    ensurePlayTab(t.f, herdr(), ref);
    viewerEnded(s.pid, text);
    const first = loadPlay(t.f, ref).herdr;
    const kept: [name: string, answer: unknown][] = [];
    const calls: string[] = [];
    const reopen = (after: (call: number) => void, live: boolean) => {
      set({ status: "ready", statusMessage: "go", stage: "plan", herdr: first });
      calls.length = 0;
      const real = herdr() as unknown as Record<string, unknown>;
      const h = new Proxy(real, {
        get: (_, name: string) => {
          if (typeof real[name] !== "function") return real[name];
          return (...a: unknown[]) => {
            const n = calls.push(name);
            if (live) kept.push([name, (real[name] as (...a: unknown[]) => unknown)(...a)]);
            expect(kept[n - 1]?.[0]).toBe(name);
            after(n);
            return kept[n - 1]![1];
          };
        },
      }) as unknown as Herdr;
      return ensurePlayTab(t.f, h, ref, 1);
    };
    reopen(() => {}, true);
    expect(calls.at(-1)).toBe("paneRun");
    expect(calls.length).toBeGreaterThan(5);
    for (let n = 1; n <= kept.length; n++) {
      const next = reopen((call) => void (call === n && set({ status: "stopped", statusMessage: "Stopped by the person", stage: "research" })), false);
      const now = loadPlay(t.f, ref);
      expect([n, now.status, now.stage, now.statusMessage]).toEqual([n, "stopped", "research", "Stopped by the person"]);
      expect([n, next.herdr.viewerPaneId === first.viewerPaneId]).toEqual([n, inPlace]);
      expect(now.herdr).toEqual(next.herdr);
    }
  });

  /** What `openPlay` prints, with the stand-in as its Herdr. */
  const opened = (until?: number) => {
    const saved = { bin: process.env.HERDR_BIN_PATH, log: console.log };
    process.env.HERDR_BIN_PATH = FAKE;
    const lines: string[] = [];
    console.log = (...x: unknown[]) => void lines.push(x.join(" "));
    try {
      openPlay(t.f, loadPlay(t.f, ref), until);
    } finally {
      console.log = saved.log;
      if (saved.bin === undefined) delete process.env.HERDR_BIN_PATH;
      else process.env.HERDR_BIN_PATH = saved.bin;
    }
    return lines.join("\n");
  };
  /** Another process that drives the play from `after` ms on, as `gw watch --drive` in a window does. */
  const drivesFrom = (after: number) => {
    const code = `import { claimDriver } from ${JSON.stringify(join(import.meta.dir, "../src/core/lease.ts"))};
await Bun.sleep(${after});
claimDriver({ root: ${JSON.stringify(t.f.root)} }, { client: "acme", id: "p-01" });
await Bun.sleep(120_000);`;
    const p = Bun.spawn([process.execPath, "-e", code]);
    shells.push({ kill: () => p.kill(9) });
    return p;
  };

  test("a play is said to run only once the process in its window has reported in", async () => {
    const waits = opened(Date.now());
    expect(waits).toContain("acme/p-01 hasn't started yet: its window in Herdr is still starting (workspace gw:acme, tab p-01");
    expect(waits).toContain("If it still hasn't in a minute: gw herdr open acme/p-01");
    expect(waits).not.toContain("is running");
    const driver = drivesFrom(1000);
    expect(opened(Date.now() + 50_000)).toContain("acme/p-01 is running in Herdr: workspace gw:acme, tab p-01");
    // One that was killed says so no more.
    driver.kill(9);
    await driver.exited;
    expect(driverOf(t.f, ref)).toBeNull();
    expect(opened(Date.now())).toContain("hasn't started yet");
  });

  test("a paused window runs nothing, and gw says so; another takes the play over, and the first drives no more once it goes on", async () => {
    set({ stage: "research", status: "ready" });
    const first = ensurePlayTab(t.f, herdr(), ref).herdr;
    const driver = drivesFrom(0);
    await until(() => driverOf(t.f, ref) !== null);
    // Its viewer's name in the pane's foreground doesn't make it run.
    script({ foreground: { [first.viewerPaneId!]: [["bun", "watch", "acme/p-01", "--drive"]] } });
    expect(ensurePlayTab(t.f, herdr(), ref, 1).herdr.viewerPaneId).toBe(first.viewerPaneId!);
    process.kill(driver.pid, "SIGSTOP");
    await until(() => driverOf(t.f, ref) === null);
    expect(pausedDriver(t.f, ref)).not.toBeNull();
    t.f.config.runner = "herdr";
    expect(nextStep(t.f, loadPlay(t.f, ref))).toMatchObject({ command: "gw herdr open acme/p-01", reason: expect.stringContaining("its window in Herdr is paused, so nothing runs it: fg in that window goes on") });
    expect(humanNext(loadPlay(t.f, ref), nextStep(t.f, loadPlay(t.f, ref)))).toEqual({ command: "gw herdr open acme/p-01", hint: "goes on in a new tab: its window is paused" });
    expect(canFollow("gw herdr open acme/p-01", "goes on in a new tab: its window is paused")).toBe(true);
    t.f.config.runner = "headless";
    const second = ensurePlayTab(t.f, herdr(), ref, 1).herdr.viewerPaneId!;
    expect(second).not.toBe(first.viewerPaneId!);
    // While the new tab's shell reads its start-up files, and until its window has taken the play over, that tab is used.
    for (const there of [["nvm", "use"], ["bash", "-i"], ["bun", "watch", "acme/p-01", "--drive"]]) {
      script({ foreground: { [second]: [there] } });
      expect([there[0], ensurePlayTab(t.f, herdr(), ref, 1).herdr.viewerPaneId]).toEqual([there[0], second]);
    }
    expect(of("tab", "create")).toHaveLength(2);
    const mine = claimDriver(t.f, ref)!;
    expect(mine.held()).toBe(true);
    process.kill(driver.pid, "SIGCONT");
    await Bun.sleep(100);
    expect([driverOf(t.f, ref)?.pid, pausedDriver(t.f, ref), claimDriver(t.f, ref)]).toEqual([process.pid, null, null]);
    mine.release();
  });

  test("a window whose play another one took over while it was paused starts no stage", async () => {
    set({ stage: "gate_a", status: "gate" });
    const h = herdr();
    const pane = ensurePlayTab(t.f, h, ref).herdr.viewerPaneId!;
    t.f.config.herdr.maestro = false;
    let started = 0;
    const file = join(t.f.root, ".greenware", "drivers", "acme--p-01.json");
    const w = runWatch(t.f, ref, { drive: true, herdr: h, paneId: pane, intervalMs: 20, maxTicks: 60, render: () => {}, advance: (async () => (started++, loadPlay(t.f, ref))) as never });
    await until(() => driverOf(t.f, ref)?.pid === process.pid);
    const other = Bun.spawn(["sleep", "60"]);
    shells.push({ kill: () => other.kill(9) });
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), runId: "another", pid: other.pid, pidStart: undefined }));
    set({ stage: "research", status: "ready" });
    await w;
    expect(started).toBe(0);
    expect(driverOf(t.f, ref)?.pid).toBe(other.pid);
  });

  /** A play's window in a real shell. `advance` is what its driver runs once the play is ready, with `file(name)` to say how far it is. */
  const realWindow = async ([, shell, env]: (typeof SHELLS)[number], advance: string) => {
    set({ stage: "gate_a", status: "gate" });
    const src = (x: string) => JSON.stringify(join(import.meta.dir, "../src", x));
    writeFileSync(join(t.f.root, "window.ts"), `import { loadFactory } from ${src("core/factory.ts")};
import { runWatch } from ${src("herdr/watch.ts")};
import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
const file = (name: string) => writeFileSync(name, "");
await runWatch(loadFactory(${JSON.stringify(t.f.root)}), { client: "acme", id: "p-01" }, { drive: true, herdr: null, intervalMs: 50, render: () => {}, advance: async () => { ${advance}; await Bun.sleep(60_000); } });`);
    let seen = "";
    const p = Bun.spawn(shell, { cwd: t.f.root, env: { ...process.env, TERM: "xterm-256color", ZDOTDIR: t.f.root, ...env("$ ") }, terminal: { cols: 200, rows: 24, data: (_, d) => void (seen += new TextDecoder().decode(d)) } });
    shells.push({ kill: () => endShell(p) });
    await until(() => seen.includes("$ "));
    const type = (keys: string) => void p.terminal!.write(keys);
    type(`${process.execPath} window.ts\r`);
    await until(() => driverOf(t.f, ref) !== null);
    const { pid } = driverOf(t.f, ref)!;
    shells.push({ kill: () => existsSync(`/proc/${pid}`) && process.kill(pid, 9) });
    return { pid, shell: p.pid, type, seen: () => seen, there: (name: string) => existsSync(join(t.f.root, name)) };
  };
  // The window alone, and while a herdr it asked something hasn't answered yet, waited for or not.
  test.if(linux).each([["idle", ""], ["waits", `file("asking"); await Bun.spawn(["sleep", "1"]).exited`], ["asks", `file("asking"); spawnSync("sleep", ["1"])`]] as const)("Ctrl-Z doesn't pause a play's window, nor what it started (%s)", async (how, work) => {
    const w = await realWindow(SHELLS[0]!, `${work}; file("ran")`);
    if (how === "idle") w.type("\x1a");
    set({ stage: "research", status: "ready" });
    if (how !== "idle") {
      await until(() => w.there("asking"));
      w.type("\x1a");
    }
    await until(() => w.there("ran"), 15_000);
    expect(driverOf(t.f, ref)?.pid).toBe(w.pid);
    expect(w.seen()).not.toContain("Stopped");
  });

  // zsh keeps the terminal as a killed program left it. Ctrl-C while a stage runs: its handlers end gw, not Bun's own.
  for (const shell of SHELLS)
    test.if(linux).each(["Ctrl-C", "kill -9"])(`Ctrl-Z works as before in ${shell[0]} once a play's window ended by %s, and nothing of it stays`, async (how) => {
      const w = await realWindow(shell, `const end = () => { process.off("SIGINT", end); process.kill(process.pid, "SIGINT"); }; process.on("SIGINT", end); file("ran")`);
      const group = () => readdirSync("/proc").filter((x) => /^\d+$/.test(x)).filter((x) => {
        try {
          return readFileSync(`/proc/${x}/stat`, "utf8").split(") ")[1]!.split(" ")[2] === String(w.pid);
        } catch {
          return false; // ended meanwhile
        }
      });
      const susp = () => Bun.spawnSync(["stty", "-a", "-F", readlinkSync(`/proc/${w.shell}/fd/0`)]).stdout.toString().match(/ susp = (\S+);/)?.[1];
      set({ stage: "research", status: "ready" });
      await until(() => w.there("ran"));
      expect(susp()).toBe("^Z"); // never changed, so there is nothing to give back
      if (how === "Ctrl-C") w.type("\x03");
      else process.kill(w.pid, "SIGKILL");
      await until(() => group().length === 0);
      const before = w.seen().length;
      w.type("touch on; sleep 30\r");
      await until(() => w.there("on"));
      await Bun.sleep(200);
      w.type("\x1a");
      await until(() => /stopped|suspended/i.test(w.seen().slice(before)));
    });

  test("a ready play nobody has started is started by a second gw retry or gw run, and every command says that nothing runs it", async () => {
    set({ stage: "research", status: "ready", statusMessage: "Retrying Research" });
    const gw = async (...args: string[]) => {
      const p = Bun.spawn([process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...args], {
        env: { ...process.env, GW_HOME: t.f.root, GW_RUNNER: "herdr", GW_CLAY: "twin", HERDR_BIN_PATH: FAKE, GW_HERDR_REPORT_MS: "0", GW_NO_UPDATE_CHECK: "1", NO_COLOR: "1", COLUMNS: "200" },
        stdout: "pipe",
        stderr: "pipe",
      });
      return { out: await new Response(p.stdout).text(), err: await new Response(p.stderr).text(), code: await p.exited };
    };
    for (const command of ["retry", "retry", "run"]) {
      const r = await gw(command, "acme/p-01");
      expect([command, r.code, r.err]).toEqual([command, 0, ""]);
      expect(r.out).toContain("acme/p-01 hasn't started yet: its window in Herdr is still starting");
      expect(r.out).toContain("nothing is running it");
      expect(r.out).toContain("gw herdr open acme/p-01");
      expect(r.out).not.toContain("is running in Herdr");
    }
    expect(of("tab", "create")).toHaveLength(1);
    // What stopping, --from and the like refuse on a ready play, they still do.
    expect((await gw("retry", "acme/p-01", "--fresh-budget")).code).not.toBe(0);
  });

  test("a ready play that nobody runs for a minute is in the inbox and the status, with the command that starts it; not where ready is a queue", () => {
    set({ stage: "research", status: "ready", statusMessage: "Retrying Research" });
    const says = () => ({ inbox: listInbox(t.f).map((x) => [x.title, x.next]), board: renderBoard([loadPlay(t.f, ref)], { width: 160, factory: t.f }), dead: loadBoard(t.f).rows[0]!.dead });
    t.f.config.runner = "herdr";
    try {
      expect(nextStep(t.f, loadPlay(t.f, ref))).toMatchObject({ command: "gw herdr open acme/p-01", reason: expect.stringContaining("nothing is running it") });
      expect(says()).toMatchObject({ inbox: [], dead: false });
      setSystemTime(Date.now() + 61_000);
      const now = says();
      expect(now.inbox).toEqual([["Research hasn't started, and nothing is running it", "gw herdr open acme/p-01"]]);
      expect(now.board).toContain("not started · nothing is running Research");
      expect(now.dead).toBe(true);
      const driver = claimDriver(t.f, ref)!;
      expect(says()).toMatchObject({ inbox: [], dead: false });
      expect(nextStep(t.f, loadPlay(t.f, ref)).reason).not.toContain("nothing is running it");
      driver.release();
      t.f.config.runner = "headless";
      expect(says()).toMatchObject({ inbox: [], dead: false });
    } finally {
      setSystemTime();
    }
  });

  /**
   * A play's window in a real shell whose start-up file runs `sleep` for `secs`, brought back by a restart: gw's command was
   * typed long before. What gw types there reaches it, with a stand-in that reports in for the play's viewer.
   */
  function slowWindow(secs: number) {
    writeFileSync(join(t.f.root, ".bashrc"), `sleep ${secs}\nPS1='$ '\n`);
    const panes = new Map<string, { pid: number; raw: () => string; type: (s: string) => void }>();
    const open = (pane: string) => {
      let raw = "";
      const proc = Bun.spawn(["bash", "--noprofile", "-i"], { env: { PATH: process.env.PATH!, HOME: t.f.root, TERM: "xterm-256color" }, terminal: { cols: 400, rows: 50, data: (_, d) => void (raw += new TextDecoder().decode(d)) } });
      shells.push({ kill: () => endShell(proc) });
      panes.set(pane, { pid: proc.pid, raw: () => raw, type: (x) => void proc.terminal!.write(x) });
    };
    const h = herdr();
    const real = { run: h.paneRun.bind(h), processes: h.paneProcesses.bind(h), text: h.paneTextNow.bind(h) };
    const stub = join(t.f.root, "viewer.ts");
    writeFileSync(stub, `import { claimDriver } from ${JSON.stringify(join(import.meta.dir, "../src/core/lease.ts"))};
import { appendFileSync } from "node:fs";
const mine = claimDriver({ root: ${JSON.stringify(t.f.root)} }, { client: "acme", id: "p-01" });
appendFileSync(${JSON.stringify(join(t.f.root, "viewers.log"))}, mine ? "drives\\n" : "shows\\n");
await Bun.sleep(120_000);`);
    h.paneRun = (pane, command) => {
      real.run(pane, command);
      if (!panes.has(pane)) open(pane);
      panes.get(pane)!.type(command.includes(" watch ") ? `${process.execPath} ${stub} watch acme/p-01 --drive\r` : `${command}\r`);
    };
    h.paneProcesses = (pane) => (panes.has(pane) ? inFront(panes.get(pane)!.pid) : real.processes(pane));
    h.paneTextNow = (pane, lines) => (panes.has(pane) ? asRead(panes.get(pane)!.raw()) : real.text(pane, lines));
    return { h, open, panes, viewers: () => (existsSync(join(t.f.root, "viewers.log")) ? readFileSync(join(t.f.root, "viewers.log"), "utf8").trim().split("\n") : []) };
  }

  // ensurePlayTab holds the event loop while it looks, so a terminal's output is read only between two calls.
  const lookedAt = async (h: Herdr, ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) paneShell(h, loadPlay(t.f, ref).herdr.viewerPaneId!);
  };

  test.if(linux)("a play retried while its window's shell still runs a program of its start-up files is started there once it's at its prompt", async () => {
    // At its prompt while gw looks: started in place, though that shell ran for longer than a new one does.
    const w = slowWindow(4);
    const first = ensurePlayTab(t.f, herdr(), ref).herdr;
    set({ herdr: { ...first, viewerTypedAt: Date.now() - 3_600_000 } });
    w.open(first.viewerPaneId!);
    await until(() => inFront(w.panes.get(first.viewerPaneId!)!.pid).foreground.some((x) => x.name === "sleep"));
    expect(viewerState(w.h, loadPlay(t.f, ref))).toBe("busy");
    await lookedAt(w.h, 5500);
    expect(ensurePlayTab(t.f, w.h, ref, 1).herdr).toMatchObject({ viewerPaneId: first.viewerPaneId! });
    await until(() => driverOf(t.f, ref) !== null);
    expect(w.viewers()).toEqual(["drives"]);
  });

  test.if(linux)("… but not where somebody had time to type and clear the screen since gw last saw that program", async () => {
    const w = slowWindow(4);
    const first = ensurePlayTab(t.f, herdr(), ref).herdr;
    set({ herdr: { ...first, viewerTypedAt: 1 } });
    w.open(first.viewerPaneId!);
    const it = w.panes.get(first.viewerPaneId!)!;
    await until(() => inFront(it.pid).foreground.some((x) => x.name === "sleep"));
    expect(viewerState(w.h, loadPlay(t.f, ref))).toBe("busy");
    await until(() => asRead(it.raw()) === "$ ");
    await Bun.sleep(3500);
    expect([typedSince(it.pid), paneUse(w.h, first.viewerPaneId!)]).toEqual([null, "in_use"]);
  });

  test.if(linux)("… and one still at it after gw's looks gets a new tab; if the old one wakes up after all, one process drives", async () => {
    const w = slowWindow(6);
    const first = ensurePlayTab(t.f, herdr(), ref).herdr;
    w.open(first.viewerPaneId!);
    // Typed into the shell while it loads, more than a minute ago as far as gw knows: it runs that once it gets there.
    w.h.paneRun(first.viewerPaneId!, viewerCommand(t.f, ref));
    set({ herdr: { ...first, viewerTypedAt: Date.now() - 61_000 } });
    await until(() => inFront(w.panes.get(first.viewerPaneId!)!.pid).foreground.some((x) => x.name === "sleep"));
    const next = ensurePlayTab(t.f, w.h, ref, 1).herdr;
    expect(next.viewerPaneId).not.toBe(first.viewerPaneId);
    expect(of("tab", "rename").at(-1)!.slice(2)).toEqual([first.tabId!, "p-01's old window"]);
    await until(() => w.viewers().length === 2);
    expect(w.viewers().sort()).toEqual(["drives", "shows"]);
  });

  test("a window that wakes up late stops instead of driving the play a second time, also when it drove first", async () => {
    set({ stage: "research", status: "ready" });
    const h = herdr();
    const old = ensurePlayTab(t.f, h, ref).herdr;
    const tab = h.tabCreate({ workspaceId: old.workspaceId!, label: "p-01", cwd: t.f.root });
    let running = 0;
    let most = 0;
    const by: string[] = [];
    let go = false;
    const window = (paneId: string) =>
      runWatch(t.f, ref, {
        drive: true, herdr: h, paneId, intervalMs: 20, maxTicks: 400, render: () => {},
        advance: (async () => {
          by.push(paneId);
          most = Math.max(most, ++running);
          await until(() => go);
          running--;
          if (by.length > 1) set({ status: "gate", stage: "gate_a" });
          return loadPlay(t.f, ref);
        }) as never,
      });
    t.f.config.herdr.maestro = false;
    const log = console.log;
    const said: string[] = [];
    console.log = (x: string) => void said.push(x);
    try {
      const a = window(old.viewerPaneId!);
      await until(() => by.length === 1);
      set({ herdr: { ...old, tabId: tab.tabId, viewerPaneId: tab.rootPaneId } });
      h.tabRename(old.tabId!, "p-01's old window");
      const b = window(tab.rootPaneId);
      await Bun.sleep(300);
      expect(by).toEqual([old.viewerPaneId!]);
      go = true;
      await a; // it finishes what it was running, and stops
      expect(h.paneList(old.workspaceId!).find((p) => p.pane_id === old.viewerPaneId)?.label).toBe("yours · p-01's old window");
      await until(() => by.length === 2);
      expect(said).toEqual(["acme/p-01 runs in its other tab now, so this window stopped. You can close it."]);
      // One that comes up only now never drives at all.
      await window(old.viewerPaneId!);
      expect(said).toHaveLength(2);
      await b;
      expect(by).toEqual([old.viewerPaneId!, tab.rootPaneId]);
      expect(most).toBe(1);
      expect(driverOf(t.f, ref)).toBeNull();
    } finally {
      console.log = log;
    }
  });

  test.if(linux)("a play's old window goes: at once with an unused shell, later once its shell is idle; never with something typed in it, or a pane of the person's", async () => {
    const s = await shell();
    const used = await shell();
    typedIn(used.pid);
    const h = herdr();
    const say = (pane: string, pid: number, text: string) => ({ foreground: { [pane]: [["bash", "-i"]], "*": [["bash", "-i"]] }, shellPids: { [pane]: pid }, paneTexts: { [pane]: text } });
    const reopened = (text: string, pid: number) => {
      const was = ensurePlayTab(t.f, h, ref).herdr;
      set({ herdr: { ...was, viewerTypedAt: 1 } });
      script(say(was.viewerPaneId!, pid, text));
      const now = ensurePlayTab(t.f, h, ref, 1).herdr;
      expect(now.tabId).not.toBe(was.tabId);
      script({});
      return was;
    };
    // `box> ` is no prompt gw types at, but a shell nobody used can go.
    const one = reopened("box> ", s.pid);
    expect(h.tabLabel(one.tabId!)).toBeNull();
    const two = reopened("$ ls", used.pid);
    expect(h.tabLabel(two.tabId!)).toBe("p-01's old window");
    const tidy = (pid: number, text: string) => {
      script(say(two.viewerPaneId!, pid, text));
      tidyLeftWindows(t.f, h, "acme");
      return h.tabLabel(two.tabId!);
    };
    expect(tidy(used.pid, "$ ")).toBe("p-01's old window");
    expect(tidy(s.pid, "$ rm -rf my-old-notes")).toBe("p-01's old window");
    const own = h.paneSplit(two.viewerPaneId!, { direction: "right", cwd: t.f.root });
    expect(tidy(s.pid, "$ ")).toBe("p-01's old window");
    h.paneClose(own);
    // A restart's new shell there, by the driver itself some time after it starts. The play's own tab stays.
    script(say(two.viewerPaneId!, s.pid, "$ "));
    const now = loadPlay(t.f, ref).herdr;
    // A maestro's shell gw couldn't tell about goes at the next restart, once a newer maestro took over from it.
    const maestros = [1, 2, 3].map(() => h.paneSplit(now.viewerPaneId!, { direction: "right", cwd: t.f.root }));
    for (const pane of maestros) h.paneRename(pane, "maestro · Gate A review");
    writeMaestroRecord(t.f, ref, { pane: maestros[1]!, introDue: false, told: null });
    script({ foreground: { "*": [["bash", "-i"]] }, shellPids: { "*": s.pid, [two.viewerPaneId!]: used.pid }, paneTexts: { "*": "$ " } });
    tidyLeftWindows(t.f, h, "acme", maestros.slice(0, 2));
    expect(maestros.map((p) => h.paneExists(p))).toEqual([false, true, true]);
    expect(h.tabLabel(two.tabId!)).toBe("p-01's old window");
    script(say(two.viewerPaneId!, s.pid, "$ "));
    set({ stage: "gate_a", status: "gate" });
    await runWatch(t.f, ref, { drive: true, herdr: h, paneId: now.viewerPaneId!, intervalMs: 1, maxTicks: 3, tidyAfterMs: 0, render: () => {} });
    expect(h.tabLabel(two.tabId!)).toBeNull();
    expect(h.tabLabel(now.tabId!)).toBe("p-01");
  });

  test.if(linux)("a pane left open for unsent words says so only while the Claude that holds them runs", async () => {
    const h = herdr();
    const play = ensurePlayTab(t.f, h, ref).herdr;
    const pane = h.paneSplit(play.viewerPaneId!, { direction: "down", cwd: t.f.root });
    const title = () => h.paneList(play.workspaceId!).find((p) => p.pane_id === pane)?.label;
    const claude = Bun.spawn(["sleep", "300"]);
    shells.push({ kill: () => claude.kill(9) });
    await Bun.sleep(2500);
    const tidy = (argv: string[], pid: number) => {
      h.paneRename(pane, "yours, unsent paste · Plan (attempt 1)");
      const real = h.paneProcesses.bind(h);
      h.paneProcesses = (id) => (id === pane ? { shellPid: 1, foreground: [{ pid, name: argv[0]!, argv }] } : real(id));
      tidyLeftWindows(t.f, h, "acme");
      h.paneProcesses = real;
      return title();
    };
    // No word of when gw left it: nothing is claimed.
    expect(tidy(["claude"], claude.pid)).toBe("yours · Plan (attempt 1)");
    appendEvent(t.f, ref, "note", { stagePane: "left open", pane, why: "unsent paste" });
    expect(tidy(["claude"], claude.pid)).toBe("yours, unsent paste · Plan (attempt 1)");
    // After a restart: its shell, or a Claude the person started there since.
    expect(tidy(["bash"], claude.pid)).toBe("yours · Plan (attempt 1)");
    await Bun.sleep(100);
    const later = Bun.spawn(["sleep", "300"]);
    shells.push({ kill: () => later.kill(9) });
    await Bun.sleep(50);
    expect(tidy(["claude"], later.pid)).toBe("yours · Plan (attempt 1)");
  });

  test("a maestro the person is in, or that Herdr won't move, stays in the play's old tab, and the play says so", async () => {
    for (const why of ["focus", "zoomed"] as const) {
      const h = herdr();
      set({ stage: "gate_a", status: "gate" });
      const was = ensurePlayTab(t.f, h, ref).herdr;
      const maestro = h.paneSplit(was.viewerPaneId!, { direction: "right", cwd: t.f.root });
      const state = () => JSON.parse(readFileSync(`${log}.state.json`, "utf8"));
      writeFileSync(`${log}.state.json`, JSON.stringify({ ...state(), agents: { [maestroName(ref)]: maestro } }));
      h.paneClose(was.viewerPaneId!);
      script(why === "focus" ? { focus: maestro } : { zoomed: [was.tabId] });
      const now = ensurePlayTab(t.f, h, ref, 1).herdr;
      await drive(h, now.viewerPaneId!, 4);
      expect([why, h.paneTab(maestro), h.tabLabel(was.tabId!)]).toEqual([why, was.tabId!, "p-01's old window"]);
      expect(state().focus).toBeUndefined();
      expect(renderPlay(t.f, loadPlay(t.f, ref), { color: false, width: 200 })).toContain("The maestro is still in this play's old tab, with your conversation");
      script({});
      h.paneClose(now.viewerPaneId!);
      h.paneClose(maestro);
    }
  });

  test("only closeShell and letGoOfStagePane close a pane, so nothing else can lose what stands in one", () => {
    const src = join(import.meta.dir, "../src");
    const closing = readdirSync(src, { recursive: true, encoding: "utf8" }).filter((n) => /\.tsx?$/.test(n)).flatMap((n) => {
      const text = readFileSync(join(src, n), "utf8");
      return [...text.matchAll(/\.paneClose\(|"(?:pane|tab|workspace)", "close"/g)].map((m) => `${n}: ${/(?:function |^  )(\w+)\([^\n]*\{$(?![\s\S]*(?:^(?:export )?(?:async )?function |^  \w+\([^\n]*\{$))/m.exec(text.slice(0, m.index))?.[1]}`);
    });
    expect(closing.sort()).toEqual(["herdr/cli.ts: paneClose", "herdr/layout.ts: closeShell", "herdr/layout.ts: letGoOfStagePane"]);
  });

  test("a tab the person added a pane to stays, with that pane, when its play is opened again", () => {
    const h = herdr();
    const play = ensurePlayTab(t.f, h, ref);
    const own = h.paneSplit(play.herdr.viewerPaneId!, { direction: "right", cwd: t.f.root });
    h.paneClose(play.herdr.viewerPaneId!);
    const next = ensurePlayTab(t.f, h, ref);
    expect(next.herdr.tabId).not.toBe(play.herdr.tabId);
    expect(h.paneExists(own)).toBe(true);
    expect(notes().find((n) => n.herdr === "left a tab open")!.panes).toEqual([own]);
  });
});

test("starting a play leaves the person where they are, with the maestro left of the board", async () => {
  const h = herdr();
  script({ focus: "w9:p1" });
  const play = ensurePlayTab(t.f, h, ref);
  const m = await ensureMaestro(t.f, h, play, play.herdr.viewerPaneId!);
  const state = JSON.parse(readFileSync(`${log}.state.json`, "utf8")) as { focus?: string; rows: Record<string, string[]> };
  expect(state.focus).toBeUndefined();
  expect(state.rows[play.herdr.tabId!]).toEqual([m.paneId, play.herdr.viewerPaneId!]);
});

test("the terminal's title keeps the play while the person types to its maestro", async () => {
  const h = herdr();
  const play = ensurePlayTab(t.f, h, ref);
  const viewer = play.herdr.viewerPaneId!;
  const m = h.paneSplit(viewer, { direction: "right", cwd: t.f.root });
  const titles: (string | null)[] = [];
  let focus = viewer;
  const sock = join(t.f.root, "h.sock");
  const server = createServer((c) => c.on("data", (d) => {
    const { method, params } = JSON.parse(String(d)) as { method: string; params: { title?: string } };
    if (method.startsWith("client.window_title")) titles.push(params.title ?? null);
    const inTab = focus === viewer || focus === m;
    const result = method === "pane.get" ? { pane: { pane_id: viewer, tab_id: play.herdr.tabId, focused: focus === viewer } } : method === "tab.get" ? { tab: { tab_id: play.herdr.tabId, focused: inTab } } : {};
    c.end(`${JSON.stringify({ id: "x", result })}\n`);
  }));
  await new Promise<void>((r) => server.listen(sock, r));
  const chrome = new ChromeReporter(t.f, h, viewer, { socketPath: () => sock });
  try {
    chrome.tick(play, { state: "idle" }, "?", 0);
    await until(() => titles.length === 1);
    for (const at of [m, m]) {
      focus = at;
      chrome.idle(3);
      await Bun.sleep(80);
    }
    expect(titles).toEqual([expect.stringContaining("acme/p-01")]);
    focus = "w9:p1";
    chrome.idle(3);
    await until(() => titles.length === 2);
    expect(titles[1]).toBeNull();
  } finally {
    server.close();
  }
});

describe("a stage's pane", () => {
  const attention: (string | null)[] = [];
  const run = (more: Partial<StageContext> = {}, slowStartMs = 60_000, lookWaitMs: number | null = 5): Promise<StageRunResult> => {
    attention.length = 0;
    return new HerdrRunner(herdr(), 20, 20, 50, lookWaitMs ?? undefined, slowStartMs).runStage({
      factory: t.f,
      play: loadPlay(t.f, ref),
      stage: "research",
      dir: playDir(t.f, ref),
      attempt: 1,
      previousErrors: [],
      prompt: "x",
      model: "sonnet",
      env: {},
      setAttention: (a) => void attention.push(a),
      updateHerdr: (patch) => void set({ herdr: { ...loadPlay(t.f, ref).herdr, ...patch } }),
      ...more,
    });
  };
  let runs = 0;
  /** A stage's agent that works until the test says it has finished. */
  const worksUntil = () => {
    const done = join(t.f.root, `done-${++runs}`);
    return { onPrompt: `until [ -e '${done}' ] || ! [ -d '${t.f.root}' ]; do sleep 0.05; done`, finish: () => writeFileSync(done, "") };
  };
  const closePane = () => herdr().paneClose(loadPlay(t.f, ref).herdr.stagePaneId!);

  test("closed before its agent is up: the stage stops within seconds and says so", async () => {
    script({ startUntilFile: join(t.f.root, "never") });
    const r = run();
    await until(() => of("agent", "start").length === 1);
    const from = Date.now();
    closePane();
    expect(await r).toEqual({ ok: false, error: "Research's pane was closed before the stage finished, so the stage stopped. To run the stage again: gw retry acme/p-01" });
    expect(Date.now() - from).toBeLessThan(5000);
    expect(loadPlay(t.f, ref).herdr.stagePaneId).toBeUndefined();
  });

  /** gw's own line in the pane's shell, as Herdr types it. */
  const LAUNCH = "$ claude --model sonnet --tools Read --settings /f/s.json";
  const TITLE = "Research (attempt 1)";
  const titles = (pane: string) => of("pane", "rename").filter((c) => c[2] === pane).map((c) => c[3]);
  const closed = (pane: string) => of("pane", "close").some((c) => c[2] === pane);
  const paneText = () => readFileSync(join(paneTextDir(t.f, ref), "research-1.txt"), "utf8");

  // Herdr says that an agent isn't running, or calls one that was killed while it worked done.
  test.if(linux).each([[{ failWaitedPrompt: "agent_not_running" }, "$", "$"], [{ diesWorking: true }, "$", "$"], [{ diesWorking: true }, "9:59:58 ❯", "10:00:03 ❯"]] as const)("an agent that ended (%j, prompt %s): said in words, its pane closed, and what it showed kept in a file the message names", async (how, prompt, later) => {
    const { pid } = await shell();
    typedIn(pid); // Herdr typed the agent's line there, so the shell isn't a new one
    // It ends once gw has read its pane while it worked.
    const wasRead = `until sed '1,/"agent","prompt"/d' '${log}' | grep -q recent-unwrapped; do sleep 0.05; done`;
    script({ ...how, onPrompt: wasRead, foreground: { "*": [["bash"]] }, shellPids: { "*": pid }, paneTexts: { "*": [`${prompt}${LAUNCH.slice(1)}\n⏺ Read(spec.md)\nHalf the accounts have no domain`, `${prompt}${LAUNCH.slice(1)}\nResume this session with:\nclaude --resume 1f\n${later} `] } });
    expect(await run()).toEqual({ ok: false, error: "Claude Code ended in Research's pane before the stage finished. What it showed last is in .greenware/panes/acme--p-01/research-1.txt. To run the stage again: gw retry acme/p-01" });
    const pane = of("agent", "start")[0]![of("agent", "start")[0]!.indexOf("--pane") + 1]!;
    expect(closed(pane)).toBe(true);
    expect(loadPlay(t.f, ref).herdr.stagePaneId).toBeUndefined();
    expect(paneText()).toContain("Half the accounts have no domain");
    expect(paneText()).toContain("claude --resume 1f");
  }, 180_000);

  test("a Claude that stops at once (no connection, say) is said in words, and its pane stays to be looked at", async () => {
    script({ failWaitedPrompt: "agent_prompt_stalled" });
    expect(await run()).toEqual({ ok: false, error: "Herdr saw no sign of Claude Code working on Research's instructions in the first seconds after it got them, so the stage stopped. Look at its pane, which is still open: it may say why (no connection, say, or a usage limit). To run the stage again: gw retry acme/p-01" });
    const pane = loadPlay(t.f, ref).herdr.stagePaneId!;
    expect(closed(pane)).toBe(false);
    expect(titles(pane)).toEqual([`working · ${TITLE}`, `stopped · ${TITLE}`]);
  });

  test.if(linux)("a shell somebody typed in is never closed: it's theirs from then on, and the play says so once", async () => {
    const { pid } = await shell();
    const dead = { failWaitedPrompt: "agent_not_running", foreground: { "*": [["bash"]] }, shellPids: { "*": pid } };
    // They looked around in the shell the dead agent left.
    script({ ...dead, paneTexts: { "*": ["", `${LAUNCH}\nbye\n$ ls\nplan.md\n$ `] } });
    await run();
    const [first] = of("agent", "start").map((c) => c[c.indexOf("--pane") + 1]!);
    expect(closed(first!)).toBe(false);
    expect(titles(first!)).toEqual([`working · ${TITLE}`, `stopped · ${TITLE}`, `yours, shell in use · ${TITLE}`]);
    expect(notes()).toEqual([{ stagePane: "left open", pane: first, why: "shell in use" }]);
    expect(loadPlay(t.f, ref).herdr.stagePaneId).toBeUndefined();
  });

  test("Herdr naming no process at all in a stage's pane isn't an agent that ended: the stage finished", async () => {
    const { onPrompt, finish } = worksUntil();
    script({ onPrompt });
    const r = run();
    await until(() => told().length === 1);
    script({ foreground: { [loadPlay(t.f, ref).herdr.stagePaneId!]: [] } });
    finish();
    expect((await r).ok).toBe(true);
  });

  test("a stage that is interrupted keeps what the person was typing to its agent, or leaves its pane open", async () => {
    // Esc stopped it; it only closed a list there, or a queued message was sent after it; and it was at work on nothing.
    for (const [shows, open, status, afterEsc, says] of [["draft", false, "working"], ["tall", true, "working", "done", "stopped working"], ["tall", true, "working", "working", "still working"], ["tall", true, "idle"],
      // Herdr fails, says it doesn't know, or says that agent is gone.
      ["tall", true, "working", "error:internal_error", "may still work"], ["tall", true, "unknown", undefined, "may still work"], ["tall", true, "working", "error:agent_not_found", "stopped working"]] as const) {
      const { onPrompt, finish } = worksUntil();
      script({ onPrompt, screens: { "*": "ready" } });
      const sent = told().length;
      const ctl = new AbortController();
      const r = run({ signal: ctl.signal });
      await until(() => told().length > sent);
      const { stagePaneId: pane, stageAgent: agent } = loadPlay(t.f, ref).herdr;
      script({ screens: { "*": shows }, statuses: { [agent!]: status }, ...(afterEsc ? { afterEsc: { [pane!]: afterEsc } } : {}) });
      ctl.abort(new Error("another process took over"));
      expect(await r).toMatchObject({ ok: false, interrupted: true });
      finish();
      expect([shows, closed(pane!)]).toEqual([shows, !open]);
      // The stage is over for the Claude that stays: Esc stops its work, and never twice, which would clear the draft.
      expect(of("pane", "send-keys").filter((c) => c[2] === pane)).toEqual(status === "working" && open ? [["pane", "send-keys", pane!, "esc"]] : []);
      const notes = readEvents(t.f, ref).filter((e) => e.type === "note" && (e.data as { pane?: string }).pane === pane);
      expect(notes.map((e) => (e.data as { stagePane?: string }).stagePane)).toEqual([...(open ? ["left open"] : []), ...(says ? [says] : [])]);
      if (says) {
        const said = activitySentence(notes.at(-1)!)!;
        expect(said).toContain(`If its box ${says === "stopped working" ? "" : "then "}shows the stage's instructions, don't press Enter`);
        if (says !== "stopped working") expect(said).toMatch(/press Esc there, once every few seconds, until it stops/i);
        if (says === "may still work") expect(said).toStartWith("Herdr didn't say whether the Claude in the pane left open still works. Look at that pane");
      }
      if (!open) expect(readFileSync(join(paneTextDir(t.f, ref), `${agent}.unsent.txt`), "utf8")).toBe("hold on, first\n");
      expect(loadPlay(t.f, ref).herdr.stagePaneId).toBeUndefined();
    }
  });

  test("after an Esc, an interrupted stage's Claude gets the same 4 seconds as any other before gw says whether it stopped", async () => {
    const { onPrompt, finish } = worksUntil();
    script({ onPrompt, screens: { "*": "ready" } });
    const ctl = new AbortController();
    const r = run({ signal: ctl.signal }, undefined, null);
    await until(() => told().length > 0);
    const { stagePaneId: pane, stageAgent: agent } = loadPlay(t.f, ref).herdr;
    script({ screens: { "*": "tall" }, statuses: { [agent!]: "working" }, afterEsc: { [pane!]: "done" } });
    ctl.abort(new Error("another process took over"));
    expect(await r).toMatchObject({ interrupted: true });
    finish();
    const at = (says: string) => Date.parse(readEvents(t.f, ref).find((e) => (e.data as { stagePane?: string }).stagePane === says)!.ts);
    expect(at("stopped working") - at("left open")).toBeGreaterThanOrEqual(3_900);
  }, 30_000);

  test("a finished stage's agent ends though somebody was typing to it: their words are kept, for them alone, and shown", async () => {
    // As the stage finishes, and as a retry takes the place of one from before.
    for (const before of [undefined, "w1:p77"]) {
      set({ herdr: { ...loadPlay(t.f, ref).herdr, ...(before ? { stagePaneId: before, stageAgent: "gw-old" } : {}) } });
      const { onPrompt, finish } = worksUntil();
      if (before) finish();
      script({ onPrompt, screens: before ? { "gw-old": "draft" } : { "*": "ready" } });
      if (before) writeFileSync(`${log}.state.json`, JSON.stringify({ ...JSON.parse(readFileSync(`${log}.state.json`, "utf8")), agents: { "gw-old": before } }));
      const sent = told().length;
      const r = run();
      if (!before) {
        await until(() => told().length > sent);
        script({ screens: { "*": "draft" } });
        finish();
      }
      expect((await r).ok).toBe(true);
      const last = of("agent", "start").at(-1)!;
      expect(closed(before ?? last[last.indexOf("--pane") + 1]!)).toBe(true);
    }
    const dir = paneTextDir(t.f, ref);
    const kept = readdirSync(dir).filter((n) => n.endsWith(".unsent.txt"));
    expect(kept).toHaveLength(2);
    for (const n of kept) {
      expect(readFileSync(join(dir, n), "utf8")).toBe("hold on, first\n");
      expect(statSync(join(dir, n)).mode & 0o777).toBe(0o600);
    }
    expect(notes().filter((n) => n.stagePane)).toEqual([{ stagePane: "closed with unsent words" }, { stagePane: "closed with unsent words" }]);
    const shown = renderPlay(t.f, loadPlay(t.f, ref), { color: false, width: 200 });
    expect(shown).toContain(`You hadn't sent this to a stage's agent when its pane closed: "hold on, first"`);
    expect(shown).toContain("Closed a finished stage's pane. You had typed something there and not sent it: it's kept for two weeks");
  });

  test("words that look like a password aren't shown, only where they are", () => {
    saveUnsent(t.f, ref, "gw-x", `use ${["sk", "ant", "api03", "x7Kq9Lm2Vb4Nz8Rt6Yw1Pc3Df5Gh0Js"].join("-")} for it`);
    const shown = renderPlay(t.f, loadPlay(t.f, ref), { color: false, width: 200 }).replace(/\s+/g, " ");
    expect(shown).not.toContain("x7Kq9");
    expect(shown).toContain("It looks like it holds a password or key, so it isn't shown here. It's kept in .greenware/panes/acme--p-01/gw-x.unsent.txt");
  });

  test("one unbroken word of letters and digits or symbols could be a key: only its file is shown", () => {
    const shown = (words: string) => {
      saveUnsent(t.f, ref, "gw-x", words);
      return renderPlay(t.f, loadPlay(t.f, ref), { color: false, width: 400 });
    };
    for (const key of ["my-S3cret-pw!", "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08", "9f86d081884c7d659a2feaa0c55ad015\n  a3bf4f1b2b0b822cd15d6c15b0f00a08"]) {
      expect(shown(key)).not.toContain(key.slice(0, 9));
      expect(shown(key)).toContain("gw-x.unsent.txt");
    }
    for (const words of ["only count US accounts, top 50", "stop", "日本だけ"]) expect(shown(words)).toContain(`"${words}"`);
  });

  test("a new stage starts while Claude's box shows its own suggestion, scrolled up or not, and also when gw can't tell", async () => {
    for (const [screen, scrolled] of [["suggested", false], ["suggested", true], ["unstyled", false]] as const) {
      script({ screens: { "*": screen }, ...(scrolled ? { scrolled: { "w1:p9": "❯ something older\n" } } : {}) });
      const sent = told().length;
      expect(await run({ signal: AbortSignal.timeout(20_000) })).toMatchObject({ ok: true });
      expect(told()).toHaveLength(sent + 1);
      expect(attention.filter(Boolean)).toEqual([]); // nobody is told to clear words they never typed
    }
  });

  test("a finished stage's pane keeps nothing of a suggestion, and says what it can't tell or couldn't read", async () => {
    const h = herdr();
    let n = 0;
    const end = async (screen: string, more: object = {}) => {
      const pane = `w1:p7${++n}`;
      const name = `gw-a${n}`;
      script({ agents: { [name]: pane }, screens: { "*": screen }, ...more });
      writeFileSync(`${log}.state.json`, JSON.stringify({ n: 0, starts: 0, prompts: 0, agents: { [name]: pane } }));
      const was = notes().length;
      expect(await letGoOfStagePane(t.f, h, ref, pane, name, 5)).toBe("unused");
      expect(closed(pane)).toBe(true);
      const file = join(paneTextDir(t.f, ref), `${name}.unsent.txt`);
      return { kept: existsSync(file) ? readFileSync(file, "utf8") : null, notes: notes().slice(was), shown: renderPlay(t.f, loadPlay(t.f, ref), { color: false, width: 400 }) };
    };
    expect(await end("suggested")).toMatchObject({ kept: null, notes: [] });
    expect(await end("ready")).toMatchObject({ kept: null, notes: [] });
    // A line of dashes in it, whatever it is drawn with, isn't the box's end; and a command for the shell is words too.
    expect(await end("dashes")).toMatchObject({ kept: "keep this\n───────────\n-------\nand this\n", notes: [{ stagePane: "closed with unsent words" }] });
    expect(await end("shell")).toMatchObject({ kept: "! ls my notes\n", notes: [{ stagePane: "closed with unsent words" }] });
    expect(await end("unstyledDraft")).toMatchObject({ kept: "only US accounts\n", notes: [{ stagePane: "closed with unsent words" }] });
    // Whose it is can't be told: never kept as their words, nor called that.
    const unclear = await end("unstyled");
    expect(unclear).toMatchObject({ kept: null, notes: [{ stagePane: "closed, box unclear" }] });
    expect(unclear.shown).toContain("Greenware can't tell whether it was yours or Claude's suggestion. What the pane showed last is in .greenware/panes");
    expect(unclear.shown).not.toMatch(/You (?:hadn't sent|had typed)[^\n]*fix lint errors/);
  });

  test("a finished stage's pane whose Claude holds words gw can't read stays open, as theirs, and the play says why", async () => {
    const h = herdr();
    let n = 0;
    for (const [screen, why, says] of [
      ["tall", "maybe unsent text", "Greenware can't read all of what stands in Claude's box there, and it may be yours. Copy it, then close the pane"],
      ["pasted", "unsent paste", "Greenware can't read all of what stands in Claude's box there"],
      ["asking", "open question", "Greenware can't read all of what stands in Claude's box there"],
      ["stashed", "stashed draft", "a draft of yours is stashed there. Press Ctrl+S in it to get it back, copy it, then close the pane"],
    ] as const) {
      const pane = `w1:p8${++n}`;
      script({ agents: { "gw-b": pane }, screens: { "*": screen }, restored: { [pane]: { tab: "w1:t1", label: `working · ${TITLE}` } } });
      writeFileSync(`${log}.state.json`, JSON.stringify({ n: 0, starts: 0, prompts: 0, agents: { "gw-b": pane } }));
      expect([screen, await letGoOfStagePane(t.f, h, ref, pane, "gw-b", 5)]).toEqual([screen, "in_use"]);
      expect(closed(pane)).toBe(false);
      expect(titles(pane)).toEqual([`yours, ${why} · ${TITLE}`]);
      expect(notes().at(-1)).toEqual({ stagePane: "left open", pane, why });
      expect(renderPlay(t.f, loadPlay(t.f, ref), { color: false, width: 400 })).toContain(says);
    }
    expect(existsSync(paneTextDir(t.f, ref))).toBe(false);
    // Through a stage: it is done, and the play no longer counts that pane as its own.
    const { onPrompt, finish } = worksUntil();
    script({ screens: { "*": "ready" }, onPrompt });
    const sent = told().length;
    const r = run();
    await until(() => told().length > sent);
    const pane = loadPlay(t.f, ref).herdr.stagePaneId!;
    script({ screens: { "*": "tall" } });
    finish();
    expect((await r).ok).toBe(true);
    expect(closed(pane)).toBe(false);
    expect(loadPlay(t.f, ref).herdr.stagePaneId).toBeUndefined();
  });

  test("panes left to the person make room for the next stage in tabs of their own, but never the one they are in", async () => {
    const tab = ensurePlayTab(t.f, herdr(), ref).herdr;
    const at = (label: string, tabId = tab.tabId!) => ({ tab: tabId, label });
    const left = {
      [`${tab.workspaceId}:p81`]: at("yours, unsent paste · Plan (attempt 1)"),
      [`${tab.workspaceId}:p82`]: at("yours, shell in use · Spec (attempt 2)"),
      [`${tab.workspaceId}:p83`]: at("yours, stashed draft · Research (attempt 1)"), // they are in it
      [`${tab.workspaceId}:p84`]: at("yours truly"), // not one of gw's titles
      [`${tab.workspaceId}:p85`]: at("yours, unsent paste · Plan (attempt 1)", `${tab.workspaceId}:t99`), // not in the play's tab
    };
    script({ restored: left, focus: `${tab.workspaceId}:p83` });
    const was = of("pane", "move").length;
    expect((await run()).ok).toBe(true);
    const moves = of("pane", "move").slice(was);
    expect(moves).toEqual([81, 82].map((n) => ["pane", "move", `${tab.workspaceId}:p${n}`, "--new-tab", "--label", "yours · p-01", "--no-focus"]));
    const order = calls().map((c) => c.slice(0, 2).join(" "));
    expect(order.lastIndexOf("pane move")).toBeLessThan(order.lastIndexOf("pane split"));
    expect(notes().filter((n) => n.stagePane === "moved").map((n) => n.pane)).toEqual([81, 82].map((n) => `${tab.workspaceId}:p${n}`));
    expect(renderPlay(t.f, loadPlay(t.f, ref), { color: false, width: 400 })).toContain("Moved a pane that's yours to its own tab, to make room for the next stage");
  });

  test("Claude Code's own suggestions are off for the agents gw starts, and only through their own settings file", async () => {
    let settings = "";
    const real = Herdr.prototype.agentStart;
    Herdr.prototype.agentStart = function (this: Herdr, ...a: Parameters<typeof real>) {
      settings = readFileSync(a[3][a[3].indexOf("--settings") + 1]!, "utf8"); // gone once the stage ends
      return real.apply(this, a);
    };
    try {
      expect((await run()).ok).toBe(true);
    } finally {
      Herdr.prototype.agentStart = real;
    }
    const maestro = maestroArgs(t.f, loadPlay(t.f, ref));
    for (const text of [settings, readFileSync(maestro[maestro.indexOf("--settings") + 1]!, "utf8")]) expect(JSON.parse(text).env.CLAUDE_CODE_ENABLE_PROMPT_SUGGESTION).toBe("false");
    expect(of("pane", "split").concat(of("pane", "run")).flat().join(" ")).not.toContain("PROMPT_SUGGESTION"); // not the shell's
  });

  test("a Claude that ends while Herdr still waits for it to start: noticed within seconds, in the stage's usual way", async () => {
    // gw saw it run, and it was killed, its screen half drawn; or it ended before gw's first look, and only its line tells.
    for (const [i, after] of ["half drawn", `${LAUNCH}\nerror: bad settings\n$ `].entries()) {
      const never = join(t.f.root, `never-${i}`);
      const watch = startWatched({ startUntilFile: never, foreground: i === 0 ? { "*": [["claude"]] } : { "*": [["bash"]] }, paneTexts: { "*": "$ " } });
      await watch.looks(4);
      expect(watch.over()).toBe(false);
      script({ startUntilFile: never, foreground: { "*": [["bash"]] }, paneTexts: { "*": after } });
      const got = await watch.result;
      expect(got.ok).toBe(false);
      expect(got.error).toMatch(/^Claude Code ended in Research's pane before the stage finished\..* To run the stage again: gw retry acme\/p-01$/);
      expect(existsSync(`${never}.gaveup`)).toBe(false); // not Herdr's own limit
      writeFileSync(never, "");
    }
  });

  test("a shell in front is no Claude that ended while its line may not have run: the stage waits, and goes on once it starts", async () => {
    const line = LAUNCH.slice(2);
    for (const [i, [front, shown]] of (
      [
        [["bash"], `${LAUNCH}\n`], // a start-up file, or a `claude` function that loads first
        [["bash"], `❯ ${line}\n❯ `], // a prompt drawn before the shell has read what was typed
        [["zsh"], `${line}\n❯ `],
        [["bash"], `${LAUNCH}\n ▐▛███▛█   Claude Code\n────────\n❯ Killed\n$ ────────\n  ? for shortcuts`], // killed unseen, half drawn: can't tell
      ] as [string[], string][]
    ).entries()) {
      const up = join(t.f.root, `up-${i}`);
      // First what a start-up file runs itself, which isn't the Claude gw started.
      const watch = startWatched({ startUntilFile: up, foreground: { "*": [["/usr/bin/claude", "--version"]] }, paneTexts: { "*": shown } });
      await watch.looks(3);
      script({ startUntilFile: up, foreground: { "*": [front] }, paneTexts: { "*": shown } });
      await watch.looks(8);
      expect([shown, watch.over()]).toEqual([shown, false]);
      writeFileSync(up, "");
      script({});
      expect((await watch.result).ok).toBe(true);
    }
  });

  /** A stage whose start gw watches; `looks(n)`: until it has looked n more times, or the stage is over. */
  const startWatched = (how: Record<string, unknown>) => {
    let seen = 0;
    let over = false;
    const real = Herdr.prototype.paneProcessesNow;
    Herdr.prototype.paneProcessesNow = async function (this: Herdr, id: string) {
      const p = await real.call(this, id);
      seen++;
      return p;
    };
    script(how);
    const result = run().finally(() => {
      over = true;
      Herdr.prototype.paneProcessesNow = real;
    });
    const looks = (n: number) => {
      const to = seen + n;
      return until(() => over || seen >= to);
    };
    return { result, looks, over: () => over };
  };

  /**
   * The real thing: a shell with start-up files of its own, and the launch line typed there at once, as Herdr does. `go`
   * lets go of what the files wait for; the `claude` on its PATH draws nothing and stays, or (`ends`) says why it stops.
   */
  const REAL_SHELLS: [string, string, (home: string) => Record<string, string>][] = [
    ["bash", ".bashrc", () => ({})],
    ...(Bun.which("zsh") ? [["zsh", ".zshrc", (home: string) => ({ ZDOTDIR: home, PROMPT_SP: "" })] as [string, string, (home: string) => Record<string, string>]] : []),
  ];
  const LOADS: [string, string, "starts" | "ends"][] = [
    ["a slow start-up file", "wait_for go", "starts"],
    ["a slow start-up file with subshells", "( wait_for go )", "starts"],
    ["a start-up file that asks claude its version, then loads on", "claude --version; wait_for go", "starts"],
    ["a claude function that loads first", 'claude() { unset -f claude; wait_for go; claude "$@"; }', "starts"],
    ["a prompt drawn before the start-up file is done", "printf '$ '; wait_for go", "starts"],
    ["a prompt drawn again while it loads", "printf '$ '; wait_for typed; printf '\\n$ '; wait_for go", "starts"],
    ["a claude that stops at once", ":", "ends"],
    ["no claude at all", "rm $HOME/bin/claude", "ends"],
  ];
  for (const [name, rc, env] of REAL_SHELLS)
    test.if(linux).each(LOADS)(`a real ${name}, %s`, async (_, lines, how) => {
      const home = join(t.f.root, "home");
      mkdirSync(join(home, "bin"), { recursive: true });
      Bun.spawnSync(["mkfifo", join(home, "fifo")]);
      writeFileSync(join(home, rc), `PS1='$ '\nexec 9<>$HOME/fifo\nwait_for() { until [ -e $HOME/$1 ]; do read -t 0.05 -u 9; done; }\n${lines}\n`);
      writeFileSync(join(home, "bin", "claude"), `#!/bin/sh\n[ "$1" = --version ] && exec sleep 0.2\n${how === "ends" ? "echo 'error: bad settings'; exit 1" : ": > $HOME/up; exec sleep 60"}\n`);
      chmodSync(join(home, "bin", "claude"), 0o755);
      let raw = "";
      const sh = Bun.spawn([Bun.which(name)!, "-i"], { cwd: home, env: { PATH: `${home}/bin:/usr/bin:/bin`, HOME: home, TERM: "xterm-256color", ...env(home) }, terminal: { cols: 900, rows: 50, data: (_t, d) => void (raw += new TextDecoder().decode(d)) } });
      shells.push({ kill: () => endShell(sh) });
      const real = { start: Herdr.prototype.agentStart, processes: Herdr.prototype.paneProcessesNow, tail: Herdr.prototype.paneTail };
      let looks = 0;
      Herdr.prototype.agentStart = async function (this: Herdr, ...a: Parameters<typeof real.start>) {
        sh.terminal!.write(`claude ${a[3].join(" ")}\r`);
        await until(() => raw.includes("--settings"));
        writeFileSync(join(home, "typed"), "");
        await until(() => existsSync(join(home, "up")) || Boolean(a[5]?.aborted));
        return real.start.apply(this, a);
      };
      Herdr.prototype.paneProcessesNow = async () => (looks++, inFront(sh.pid));
      Herdr.prototype.paneTail = async () => asRead(raw);
      try {
        let over = false;
        const r = run().finally(() => (over = true));
        if (how === "starts") {
          await until(() => existsSync(join(home, "typed")));
          const was = looks;
          await until(() => over || looks > was + 25); // some of them see that `claude --version`
          expect(over).toBe(false);
          writeFileSync(join(home, "go"), "");
          expect((await r).ok).toBe(true);
        } else expect((await r).error).toStartWith("Claude Code ended in Research's pane before the stage finished.");
      } finally {
        Object.assign(Herdr.prototype, { agentStart: real.start, paneProcessesNow: real.processes, paneTail: real.tail });
      }
    });

  test("only its line, something printed and then the prompt show that a Claude gw never saw has ended", () => {
    const line = LAUNCH.slice(2);
    const ended = [`${LAUNCH}\nbash: claude: command not found\n$ `, `❯ ${line}\nzsh: killed     claude\n❯ `, `${LAUNCH}\nResume this session with:\nclaude --resume 1f\n$ `];
    const maybe = [LAUNCH, `${LAUNCH}\n$ `, `❯ ${line}\n\n❯ `, `${line}\n❯ `, `$ export A=1\n${line}\nloading\n$ `, `${LAUNCH}\nloading node 45%`, `${LAUNCH}\nerror\n$ ls\nx\n$ `, ""];
    expect(ended.map(launchEnded)).toEqual(ended.map(() => true));
    expect(maybe.map(launchEnded)).toEqual(maybe.map(() => false));
  });

  test("a Claude that takes long to start: the play says what it waits for, until it has started", async () => {
    const up = join(t.f.root, "up");
    script({ startUntilFile: up, foreground: { "*": [["claude", "--model", "sonnet"]] } });
    const r = run({}, 100);
    await until(() => attention.length > 0);
    expect(attention).toEqual(["The stage waits for Claude Code to start in its pane. Look there if this takes long: it may ask you something. To stop waiting, close the pane, then run gw retry acme/p-01"]);
    writeFileSync(up, "");
    expect((await r).ok).toBe(true);
    expect(attention.slice(1)).toEqual(expect.arrayContaining([null]));
    expect(attention.slice(1).filter(Boolean)).toEqual([]);
  });

  test("words typed between the look and the send stop the send, for a stage and for the maestro's news", async () => {
    // Herdr's answers in turn: empty, then their words, then empty once they sent or cleared them.
    const real = Herdr.prototype.agentExplain;
    const inTurn = (screens: string[]) => {
      let n = 0;
      Herdr.prototype.agentExplain = async function (this: Herdr, name: string) {
        script({ screens: { "*": screens[Math.min(n++, screens.length - 1)] } });
        return real.call(this, name);
      };
      return () => n;
    };
    try {
      const looks = inTurn(["ready", "draft", "draft", "ready"]);
      let sentAt = 0;
      const prompt = Herdr.prototype.agentPrompt;
      Herdr.prototype.agentPrompt = function (this: Herdr, ...a: Parameters<typeof prompt>) {
        sentAt = looks();
        return prompt.apply(this, a);
      };
      try {
        expect((await run()).ok).toBe(true);
      } finally {
        Herdr.prototype.agentPrompt = prompt;
      }
      expect(sentAt).toBe(5); // two that agree, one right after the other
      expect(attention).toContain("The stage waits to start: send or clear what you typed in its pane");
      set({ stage: "gate_a", status: "gate" });
      t.f.config.herdr.maestro = true;
      Herdr.prototype.agentExplain = real;
      script({ screens: { "*": "ready" } });
      const play = ensurePlayTab(t.f, herdr(), ref);
      const sent = told().length;
      inTurn(["ready", "draft"]);
      const screens: string[] = [];
      await drive(herdr(), play.herdr.viewerPaneId!, 5, {}, screens);
      expect(told()).toHaveLength(sent);
      expect(screens.join("\n").replace(/\s+/g, " ")).toContain("send or clear what you typed in its pane");
    } finally {
      Herdr.prototype.agentExplain = real;
    }
  });

  test("only what stands in Claude's box is ever kept: the box at the pane's bottom, or else Herdr's preview of it, asked for once", async () => {
    const h = herdr();
    const rows = "Checked: northwind.example is closed_won\nholdout row 7";
    const line = `\x1b[2m${"─".repeat(40)}\x1b[0m`;
    const look = async (text: string, screen: string, more: object = {}) => {
      script({ agents: { a1: "w1:p7" }, screens: { "*": screen }, paneTexts: { "w1:p7": text }, ...more });
      const was = of("agent", "explain").length;
      const x = await claudeLook(h, "a1", "w1:p7");
      expect(of("agent", "explain").length).toBe(was + 1);
      return x.box?.words ?? null;
    };
    expect(await look(`${rows}\n${line}\n❯ \n${line}\n  ? for shortcuts`, "ready")).toBeNull();
    expect(await look(`${rows}\n${line}\n❯ first\n    second\n${line}\n  ? for shortcuts`, "draft")).toBe("first\n  second");
    expect(await look(rows, "draft")).toBe("hold on, first");
    expect(await look(rows, "other")).toBeNull();
    // Scrolled up, the view shows something else than the box; a line that only starts like the box isn't it.
    const older = `❯ Read the prompt file\n${rows}\n`;
    expect(await look(`${older}${line}\n❯ my own words\n${line}`, "draft", { scrolled: { "w1:p7": older } })).toBe("my own words");
    expect(await look(older, "draft")).toBe("hold on, first");
    expect(await look(older, "other")).toBeNull();
    expect(await look(`${older}${line}\n  Allow this edit?\n${line}`, "other")).toBeNull();
    // A box from before that has scrolled off the screen isn't there any more.
    expect(await look(`${line}\n❯ sent long ago\n${line}\n${"row\n".repeat(40)}`, "other")).toBeNull();
    // They sent it, or cleared it, between the two looks.
    expect(await look(`${rows}\n${line}\n❯ \n${line}`, "draft")).toBeNull();
    // Herdr's preview ends at 240 characters.
    h.agentExplain = async () => ({ state: "idle", rules: [{ region: "prompt_box_body", state: "idle", matched: true, preview: `❯ ${"word ".repeat(47)}wo...` }] });
    script({ agents: { a1: "w1:p7" }, paneTexts: { "w1:p7": rows } });
    expect((await claudeLook(h, "a1", "w1:p7")).box?.whole).toBe(false);
    expect(findBox(`${line}\n  ❯ 1. Yes\n${line}`)).toBeNull();
  });

  // Herdr can give a closed pane's number to a new one.
  test.if(linux)("a pane under the recorded number that has neither gw's agent nor gw's title isn't touched", async () => {
    const { pid } = await shell();
    set({ stage: "research", status: "blocked", herdr: { stagePaneId: "w1:p7", stageAgent: "gw-x" } });
    t.f.config.herdr.maestro = false;
    for (const label of ["my notes", undefined]) {
      script({ agents: {}, restored: { "w1:p7": { tab: "w1:t1", label } }, foreground: { "*": [["bash"]] }, shellPids: { "*": pid }, paneTexts: { "*": "$ " } });
      await drive(herdr(), "w1:p1", 2);
      expect(closed("w1:p7")).toBe(false);
      expect(titles("w1:p7")).toEqual([]);
    }
    expect((await run()).ok).toBe(true); // nor when a retry opens a pane of its own
    expect(closed("w1:p7")).toBe(false);
  });

  test.if(linux)("a dead agent's pane goes when the play's window looks, while the play still waits; a live one's stays", async () => {
    const { pid } = await shell();
    set({ stage: "research", status: "blocked", herdr: { stagePaneId: "w1:p7", stageAgent: "gw-x" } });
    t.f.config.herdr.maestro = false;
    const alive = { agents: { "gw-x": "w1:p7" }, restored: { "w1:p7": { tab: "w1:t1", label: `stopped · ${TITLE}` } }, foreground: { "*": [["bash"]] }, shellPids: { "*": pid } };
    script(alive);
    await drive(herdr(), "w1:p1", 2);
    expect(closed("w1:p7")).toBe(false);
    // Herdr restarted: the pane came back as a plain shell.
    writeFileSync(`${log}.state.json`, JSON.stringify({ n: 0, starts: 0, prompts: 0, agents: {} }));
    script({ ...alive, agents: {} });
    await drive(herdr(), "w1:p1", 2);
    expect(closed("w1:p7")).toBe(true);
    expect(loadPlay(t.f, ref)).toMatchObject({ status: "blocked", herdr: {} });
    expect(loadPlay(t.f, ref).herdr.stagePaneId).toBeUndefined();
  });

  test("a Claude that never shows its prompt is sent nothing, and the stage says so once its time is up", async () => {
    t.f.config.herdr.stageTimeoutMs = 300;
    script({ screens: { "*": "other" } });
    expect(await run()).toEqual({ ok: false, error: "Claude Code never became ready in Research's pane, so nothing was sent to it. Look at the pane first. To run the stage again: gw retry acme/p-01" });
    expect(told()).toEqual([]);
    expect(closed(loadPlay(t.f, ref).herdr.stagePaneId!)).toBe(false);
  });

  test("a Claude that isn't signed in gets nothing typed; the play asks for the sign-in, then the stage starts by itself", async () => {
    script({ screens: { "*": "setup" } });
    const r = run();
    await until(() => attention.length > 0);
    expect(attention[0]).toContain("sign in");
    expect(told()).toEqual([]);
    script({ screens: { "*": "ready" } });
    expect((await r).ok).toBe(true);
    expect(told()).toHaveLength(1);
    expect(attention.at(-1)).toBeNull();
  });
});

describe("the play's view", () => {
  const view = (width: number) => renderPlay(t.f, loadPlay(t.f, ref), { color: false, width, height: 60 });

  test("a run nobody holds reads stopped, not running", () => {
    set({ stage: "research", status: "running" });
    expect(view(100)).toContain("Research stopped partway");
    expect(view(100)).toContain("next: gw retry acme/p-01");
    expect(view(100)).not.toContain("Research is running");
    if (!("info" in acquireLease(t.f, ref, "run-1"))) throw new Error("expected the lease");
    expect(view(100)).toContain("Research is running.");
  });

  test("a play that waits for the person doesn't also say that nothing is needed", () => {
    set({ stage: "research", status: "running" });
    if (!("info" in acquireLease(t.f, ref, "run-1"))) throw new Error("expected the lease");
    expect(view(100)).toContain("Nothing needed from you.");
    const attention = "The stage waits for Claude Code to start in its pane. Look there if this takes long: it may ask you something. To stop waiting, close the pane, then run gw retry acme/p-01";
    set({ attention });
    for (const screen of [view(60), nowLines(t.f, loadPlay(t.f, ref)).map((l) => l.text).join(" ")]) {
      expect(screen).not.toContain("Nothing needed");
      expect(screen.replace(/\s+/g, " ")).toContain(attention); // whole, with what to do
    }
  });

  test("a finished play points at its deliverables", () => {
    set({ stage: "document", status: "done" });
    expect(view(100)).not.toContain("deliverables");
    mkdirSync(join(playDir(t.f, ref), "deliverables"), { recursive: true });
    writeFileSync(join(playDir(t.f, ref), "deliverables", "README.md"), "# x\n");
    expect(view(100)).toContain("plays/acme/p-01/deliverables/README.md");
  });

  test("a long command breaks between words and still pastes as one", () => {
    const command = `gw approve acme/p-01 --gate A --comment "keep the cap at 25" --waive-gold 'none yet'`;
    const lines = commandLines(command, 34);
    expect(lines.length).toBeGreaterThan(2);
    for (const l of lines) expect(l.length).toBeLessThanOrEqual(34);
    const args = (c: string) => Bun.spawnSync(["sh", "-c", `gw() { printf '%s\\n' "$@"; }\n${c}`]).stdout.toString();
    expect(args(lines.join("\n"))).toBe(args(command));
    expect(commandLines("gw show acme/p-01", 80)).toEqual(["gw show acme/p-01"]);
    // And the play's view breaks its own so.
    set({ stage: "research", status: "running" });
    expect(view(20)).toContain("    gw retry \\\n      acme/p-01");
  });
});
