/** ORCHID-750: one clear notice when a play waits for a person or stops. No test here sends a real one. */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, lutimesSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance, interruptCurrentRun, stageEnv } from "../src/core/engine.ts";
import { loadFactory, shimExportCommand } from "../src/core/factory.ts";
import { appendJsonl, writeJson } from "../src/core/fsutil.ts";
import { listInbox, playItems } from "../src/core/inbox.ts";
import { acknowledge } from "../src/core/inbox-acks.ts";
import { acquireLease, type Lease, leasePath, pidAlive } from "../src/core/lease.ts";
import { desktopCommand, destinations, type Machine, type Notice, SLACK_ENV, slackBody, thisMachine } from "../src/core/notice-channels.ts";
import { notifyWaiting, tellAboutWait } from "../src/core/notices.ts";
import { appendEvent, createPlay, loadPlay, type PlayRef, playDir, savePlay, setStatus } from "../src/core/play.ts";
import type { PlayState } from "../src/core/schemas.ts";
import { inboxItemLines } from "../src/cli/inbox-view.ts";
import { waitingHookOutput } from "../src/cli/notify-view.ts";
import { Herdr } from "../src/herdr/cli.ts";
import { ensureMaestro } from "../src/herdr/maestro.ts";
import { runWatch } from "../src/herdr/watch.ts";
import { runClaude } from "../src/runner/headless.ts";
import { HerdrRunner } from "../src/runner/herdr.ts";
import { builtPlay, factoryAtGateA, type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

const HOUR = 3_600_000;
const ADDRESS = "https://hooks.slack.example/services/T0/B0/s3cr3t-part";
let t: TempFactory;
const servers: { stop(force?: boolean): unknown }[] = [];
afterEach(() => {
  t?.cleanup();
  for (const s of servers.splice(0)) s.stop(true);
});

/** A factory whose notices are on: `scripted` ones are off until factory.yaml says so. */
function factory(): TempFactory {
  t = tempFactory();
  t.f.config.notices = { desktop: true, slack: true };
  return t;
}

/** A Mac with somebody at the screen, whose programs only write down what they were asked. */
function fakeMachine(over: Partial<Machine> = {}) {
  const shown: { title: string; body: string }[] = [];
  const posted: string[] = [];
  const machine: Machine = {
    env: {},
    platform: "darwin",
    run: async (argv) => {
      shown.push({ body: argv.at(-3)!, title: argv.at(-1)! });
      return 0;
    },
    post: async (_url, body) => {
      posted.push((JSON.parse(body) as { text: string }).text);
      return 200;
    },
    which: () => null,
    atScreen: () => true,
    ...over,
  };
  return { machine, shown, posted };
}

/** A play at a stage and status, as the engine leaves one. */
function put(id: string, stage: PlayState["stage"], status: PlayState["status"], message = "whatever a stage wrote"): PlayState {
  const p = createPlay(t.f, "acme", "lookalikes off closed-won", { id });
  return setStatus(t.f, savePlay(t.f, { ...p, stage }), status, message);
}

const again = (ref: PlayRef, status: PlayState["status"], message?: string) => setStatus(t.f, loadPlay(t.f, ref), status, message);

/** Moves the start of the play's wait into the past. */
function age(ref: PlayRef, ms: number): void {
  const path = join(playDir(t.f, ref), "events.jsonl");
  writeFileSync(path, readFileSync(path, "utf8").replace(/"ts":"([^"]+)"/g, (_, ts: string) => `"ts":"${new Date(Date.parse(ts) - ms).toISOString()}"`));
}

/** Every file under a folder with its bytes and time, to show that nothing changed. */
function contents(dir: string): Record<string, string> {
  const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((n) => statSync(join(dir, n)).isFile());
  return Object.fromEntries(files.sort().map((n) => [n, `${statSync(join(dir, n)).mtimeMs} ${readFileSync(join(dir, n), "utf8")}`]));
}

const failures = () => {
  const path = join(t.f.root, ".greenware", "notices", "failed.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map((l) => JSON.parse(l) as { play: string; channel: string; error: string }) : [];
};

/** A Slack that answers on this machine. */
function slack(answer: (n: number) => Response | Promise<Response> = () => new Response("ok")) {
  const texts: string[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      texts.push(((await req.json()) as { text: string }).text);
      return answer(texts.length);
    },
  });
  servers.push(server);
  return { texts, url: `http://127.0.0.1:${server.port}/services/T0/B0/s3cr3t-part` };
}

/** gw with notices to `url` only: these tests may run on a person's own desktop. */
async function gw(args: string[], url?: string, env: Record<string, string> = {}, under: string[] = []) {
  writeFileSync(join(t.f.root, "factory.yaml"), `schema: greenware.factory/v1\nrunner: scripted\nclay: twin\nnotices: { desktop: false, slack: true }\n`);
  const { GW_NO_NOTICES: _, ...rest } = process.env;
  const p = Bun.spawn([...under, process.execPath, join(import.meta.dir, "../src/cli/main.ts"), ...args], {
    stdin: "ignore", stdout: "pipe", stderr: "pipe",
    env: { ...rest, GW_HOME: t.f.root, GW_NO_UPDATE_CHECK: "1", ...(url ? { [SLACK_ENV]: url } : {}), ...env } as Record<string, string>,
  });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}

describe("what a notice says", () => {
  test("the play, what it needs and one command, for every way a play can wait or stop", async () => {
    factory();
    const m = fakeMachine();
    const said = async (ref: PlayRef) => {
      await tellAboutWait(t.f, ref, { machine: m.machine });
      const n = m.shown.pop();
      return n && `${n.title} | ${n.body}`;
    };
    expect(await said(put("gate-a", "gate_a", "gate"))).toBe("acme/gate-a needs you | Gate A: review the plan, then approve or reject. Run: gw show acme/gate-a");
    expect(await said(put("gate-b", "gate_b", "gate"))).toBe("acme/gate-b needs you | Gate B: review what was built and tested, then publish or reject. Run: gw show acme/gate-b");
    const asked = put("asked", "clarify", "waiting_human");
    const question = { id: "Q1", question: "Who?", why: "w", priority: "P0", source: "human", default: "d", status: "open" };
    writeJson(join(playDir(t.f, asked), "questions.json"), { round: 1, questions: [question] });
    expect(await said(asked)).toBe("acme/asked needs you | 1 question is waiting for your answer. Run: gw questions acme/asked");
    again(asked, "ready");
    writeJson(join(playDir(t.f, asked), "questions.json"), { round: 1, questions: [question, { ...question, id: "Q2" }] });
    expect(await said(again(asked, "waiting_human"))).toBe("acme/asked needs you | 2 questions are waiting for your answers. Run: gw questions acme/asked");
    expect(await said(put("lists", "plan", "waiting_human"))).toBe("acme/lists needs you | The plan needs a suppression list that only you can save. Run: gw show acme/lists");
    const held = createPlay(t.f, "acme", "lookalikes of Globex", { id: "held", namesClients: [{ id: "globex", name: "Globex" }] });
    expect(await said(held)).toBe("acme/held needs you | Its idea may be for another client: say which one it is for. Run: gw show acme/held");
    expect(await said(put("blocked", "build", "blocked"))).toBe("acme/blocked stopped | Build stopped and can't go on by itself. Run: gw show acme/blocked");
    expect(await said(builtPlay(t.f, put("ruling", "audit", "manual")))).toBe("acme/ruling stopped | Audit stopped: it needs your ruling. Run: gw show acme/ruling");
    expect(await said(put("died", "build", "running"))).toBe("acme/died stopped | Build stopped partway: the gw process that ran it is gone. Run: gw retry acme/died");
    const broken = put("broken", "clarify", "waiting_human");
    writeFileSync(join(playDir(t.f, broken), "questions.json"), "{");
    expect(await said(broken)).toBe("acme/broken stopped | One of its files can't be read. Run: gw doctor");
  });

  test("nothing for a play that moves, waits its turn, is done or was stopped by a person", async () => {
    factory();
    const m = fakeMachine();
    for (const status of ["ready", "done", "stopped", "retired"] as const) await tellAboutWait(t.f, put(`is-${status}`, "build", status), { machine: m.machine });
    await notifyWaiting(t.f, { machine: m.machine });
    expect(m.shown).toEqual([]);
  });

  test("never a contact's details or what a person typed", async () => {
    factory();
    const typed = "mail jane.doe@corp.example or +1 415 555 0100";
    const m = fakeMachine({ env: { [SLACK_ENV]: ADDRESS } });
    for (const [stage, status] of [["gate_a", "gate"], ["plan", "waiting_human"], ["build", "blocked"], ["verify", "manual"], ["build", "running"], ["clarify", "waiting_human"]] as const) {
      const p = createPlay(t.f, "acme", typed, { id: `p-${stage}-${status}`.replaceAll("_", "-") });
      writeJson(join(playDir(t.f, p), "questions.json"), { round: 1, questions: [{ id: "Q1", question: typed, why: typed, priority: "P0", source: "human", default: typed, status: "open" }] });
      setStatus(t.f, savePlay(t.f, { ...p, stage }), status, typed);
    }
    const damaged = put("damaged", "gate_a", "gate");
    writeFileSync(join(playDir(t.f, damaged), "state.json"), typed);
    await notifyWaiting(t.f, { machine: m.machine });
    expect([m.shown.length, m.posted.length]).toEqual([7, 7]);
    for (const text of [...m.shown.map((x) => x.title + x.body), ...m.posted]) for (const word of ["jane", "corp", "415", "mail"]) expect(text).not.toContain(word);
    expect(m.shown.find((x) => x.title.startsWith("acme/damaged"))).toEqual({ title: "acme/damaged stopped", body: "One of its files can't be read. Run: gw doctor" });
  });
});

describe("where it goes", () => {
  const hostile: Notice = { title: `a" & (do shell script "touch /tmp/x") & "`, need: "$(touch x) `id` <!channel> & 'q'", command: "gw show a; rm -rf /" };

  test("the desktop gets each text as an argument of its own, never inside the script", () => {
    const mac = desktopCommand(hostile, fakeMachine().machine)!;
    expect(mac.slice(0, 7)).toEqual(["/usr/bin/osascript", "-e", "on run argv", "-e", "display notification (item 1 of argv) with title (item 2 of argv) subtitle (item 3 of argv)", "-e", "end run"]);
    expect(mac.slice(7)).toEqual([`${hostile.need} Run: ${hostile.command}`, "Greenware", hostile.title]);
    const linux = fakeMachine({ platform: "linux", env: { DISPLAY: ":0", DBUS_SESSION_BUS_ADDRESS: "unix:path=/x" }, which: () => "/usr/bin/notify-send" }).machine;
    expect(desktopCommand(hostile, linux)).toEqual(["/usr/bin/notify-send", "--app-name=Greenware", "--", hostile.title, `${hostile.need} Run: ${hostile.command}`]);
  });

  test("a program really receives them so, and its exit code is the answer", async () => {
    factory();
    const bin = join(t.f.root, "notify-send");
    writeFileSync(bin, `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a" >> "${t.f.root}/said.txt"; done\nprintf '%s\\n' "slack=$${SLACK_ENV}" >> "${t.f.root}/said.txt"\nexit 3\n`);
    chmodSync(bin, 0o755);
    const machine = { ...thisMachine(), platform: "linux" as const, env: { PATH: process.env.PATH, DISPLAY: ":0", DBUS_SESSION_BUS_ADDRESS: "unix:path=/x", [SLACK_ENV]: ADDRESS }, which: () => bin };
    const desktop = destinations(t.f.config, machine).find((d) => d.channel === "desktop")!;
    expect(await desktop.send(hostile, new AbortController().signal)).toBe("notify-send exited 3");
    expect(readFileSync(join(t.f.root, "said.txt"), "utf8")).toBe(`--app-name=Greenware\n--\n${hostile.title}\n${hostile.need} Run: ${hostile.command}\nslack=\n`);
  });

  test("no desktop is no notice and no error", async () => {
    factory();
    put("waits", "gate_a", "gate");
    const bus = { DISPLAY: ":0", DBUS_SESSION_BUS_ADDRESS: "x" };
    for (const over of [{ atScreen: () => false }, { platform: "linux" }, { platform: "linux", env: bus }, { platform: "linux", env: { DISPLAY: ":0" }, which: () => "/usr/bin/notify-send" }, { platform: "win32" }] as Partial<Machine>[]) {
      expect(await notifyWaiting(t.f, { machine: fakeMachine(over).machine })).toEqual({ channels: [], sent: [], failed: [] });
    }
    expect(existsSync(join(t.f.root, ".greenware", "notices"))).toBe(false);
  });

  test("Slack is off until its address is set, and can't be made to mention a channel", async () => {
    factory();
    put("waits", "gate_a", "gate");
    const m = fakeMachine();
    await notifyWaiting(t.f, { machine: m.machine });
    expect(m.posted).toEqual([]);
    await notifyWaiting(t.f, { machine: { ...m.machine, env: { [SLACK_ENV]: ADDRESS } } });
    expect(m.posted).toEqual(["Greenware: acme/waits needs you. Gate A: review the plan, then approve or reject.\nRun: `gw show acme/waits`"]);
    expect(m.shown).toHaveLength(1); // the desktop was told the first time
    expect(slackBody(hostile)).toContain("&lt;!channel&gt; &amp;");
  });

  test("a scripted factory, GW_NO_NOTICES and a stage agent send nothing; factory.yaml decides for each channel", () => {
    factory();
    const channels = (env: Record<string, string>, config = {}) => destinations({ ...t.f.config, notices: undefined, runner: "headless", ...config }, fakeMachine({ env: { [SLACK_ENV]: ADDRESS, ...env } }).machine).map((d) => d.channel);
    expect(channels({})).toEqual(["desktop", "slack"]);
    expect(channels({}, { notices: { desktop: false } })).toEqual(["slack"]);
    expect(channels({}, { notices: { slack: false } })).toEqual(["desktop"]);
    expect(channels({}, { runner: "scripted" })).toEqual([]);
    for (const k of ["GW_NO_NOTICES", "GW_STAGE", "GW_PLAY"]) expect(channels({ [k]: "1" })).toEqual([]);
  });

  test("the Slack address is in no file, message or error, and no agent gets it", async () => {
    factory();
    const ref = put("waits", "gate_a", "gate");
    const secret = "s3cr3t-part";
    const leaky = fakeMachine({ atScreen: () => false, env: { [SLACK_ENV]: ADDRESS }, post: async (url) => { throw new Error(`connect failed: ${url}`); } });
    const r = await notifyWaiting(t.f, { machine: leaky.machine });
    expect(r.failed).toEqual([{ play: "acme/waits", channel: "slack", error: "Slack could not be reached" }]);
    put("other", "gate_a", "gate");
    const typo = fakeMachine({ atScreen: () => false, env: { [SLACK_ENV]: `ftp://x/${secret}` } });
    expect((await notifyWaiting(t.f, { machine: typo.machine })).failed[0]!.error).toBe("GW_SLACK_WEBHOOK_URL isn't an https address");
    const gone = slack(() => new Response(`no such hook ${secret}`, { status: 404 }));
    put("third", "gate_a", "gate");
    const cli = await gw(["inbox", "--notify"], gone.url);
    expect([cli.code, cli.err.split("\n")[0]]).toEqual([1, "gw: The notice about acme/third did not reach Slack: Slack answered 404. The play is as it was"]);
    expect(cli.err).toContain("#the-notice-about--did-not-reach-slack-or-the-desktop");
    expect(JSON.stringify([contents(t.f.root), cli])).not.toContain(secret);

    expect(stageEnv(t.f, loadPlay(t.f, ref))[SLACK_ENV]).toBe("");
    const bin = join(t.f.root, "claude");
    writeFileSync(bin, `#!/bin/sh\ncat > /dev/null\nprintf '%s' "[$${SLACK_ENV}]" > "${t.f.root}/agent-env.txt"\n`);
    chmodSync(bin, 0o755);
    process.env[SLACK_ENV] = ADDRESS;
    try {
      await runClaude({ bin, args: [], cwd: t.f.root, env: {}, prompt: "", timeoutMs: 10_000 } as unknown as Parameters<typeof runClaude>[0]);
    } finally {
      delete process.env[SLACK_ENV];
    }
    expect(readFileSync(join(t.f.root, "agent-env.txt"), "utf8")).toBe("[]");
  });
});

describe("one wait, one notice", () => {
  test("not again for the same gate, whoever asks; again when the play comes back to it with a new plan", async () => {
    factory();
    const m = fakeMachine();
    const ref = put("p", "gate_a", "gate");
    await tellAboutWait(t.f, ref, { machine: m.machine });
    await notifyWaiting(t.f, { machine: m.machine });
    again(ref, "gate", "another message about the same gate");
    savePlay(t.f, { ...loadPlay(t.f, ref), herdr: { ...loadPlay(t.f, ref).herdr, tabId: "9" } });
    await tellAboutWait(loadFactoryLike(), ref, { machine: m.machine }); // as a gw started again would
    expect(m.shown).toHaveLength(1);
    await Bun.sleep(2);
    again(ref, "ready");
    again(ref, "running", "Plan");
    await Bun.sleep(2);
    again(ref, "gate");
    await tellAboutWait(t.f, ref, { machine: m.machine });
    await notifyWaiting(t.f, { machine: m.machine });
    expect(m.shown).toHaveLength(2);
  });

  const loadFactoryLike = () => ({ ...loadFactory(t.f.root), config: t.f.config });

  test("several gw processes at once send one for each play, and a later one sends none", async () => {
    factory();
    const refs = Array.from({ length: 5 }, (_, i) => put(`p-${i}`, "gate_a", "gate"));
    const s = slack();
    const runs = await Promise.all([1, 2, 3].map(() => gw(["inbox", "--notify", "--json"], s.url)));
    expect(runs.map((r) => r.code)).toEqual([0, 0, 0]);
    expect(s.texts.map((x) => /acme\/p-\d/.exec(x)![0]).sort()).toEqual(refs.map((r) => `acme/${r.id}`));
    const later = await gw(["inbox", "--notify"], s.url);
    expect([later.out, s.texts.length]).toEqual(["No new notices.\n", 5]);
  });

  test("reminders after 4 and 24 hours, one each; a wait found after 3 days gets one, not three", async () => {
    factory();
    const m = fakeMachine();
    put("p", "gate_a", "gate");
    const start = Date.now();
    const at = async (h: number) => {
      await notifyWaiting(t.f, { machine: m.machine, now: () => new Date(start + h * HOUR + 1000) });
      return m.shown.splice(0).map((x) => x.body);
    };
    const need = (waited = "") => [`Gate A: review the plan, then approve or reject.${waited} Run: gw show acme/p`];
    expect(await at(0)).toEqual(need());
    expect(await at(3.9)).toEqual([]);
    expect(await at(4)).toEqual(need(" Waiting for 4 hours."));
    expect(await at(5)).toEqual([]);
    expect(await at(24)).toEqual(need(" Waiting for 24 hours."));
    expect(await at(100)).toEqual([]);
    const late = put("late", "gate_a", "gate");
    age(late, 72 * HOUR);
    expect(await at(0)).toEqual(["Gate A: review the plan, then approve or reject. Waiting for 3 days. Run: gw show acme/late"]);
    expect(await at(30)).toEqual([]);
  });

  test("a play a person hid stays quiet until it waits again", async () => {
    factory();
    const m = fakeMachine();
    const ref = put("p", "gate_a", "gate");
    await Bun.sleep(2);
    acknowledge(t.f, listInbox(t.f)[0]!, "looking at it on Monday");
    await notifyWaiting(t.f, { machine: m.machine });
    expect(m.shown).toEqual([]);
    await Bun.sleep(2);
    again(ref, "ready");
    again(ref, "gate");
    await notifyWaiting(t.f, { machine: m.machine });
    expect(m.shown).toHaveLength(1);
  });

  test("claims of waits long over are cleared, never the current one", async () => {
    factory();
    const m = fakeMachine();
    const ref = put("p", "gate_a", "gate");
    const dir = join(t.f.root, ".greenware", "notices", "acme", "p");
    await notifyWaiting(t.f, { machine: m.machine });
    const [mine] = readdirSync(dir);
    const [gone, recent] = [`${"0".repeat(16)}.first.desktop`, `${"1".repeat(16)}.24h.slack`];
    for (const n of [gone, recent]) writeFileSync(join(dir, n), "");
    const old = new Date(Date.now() - 48 * HOUR);
    for (const n of [mine!, gone]) utimesSync(join(dir, n), old, old);
    await tellAboutWait(t.f, ref, { machine: m.machine });
    expect(readdirSync(dir).sort()).toEqual([mine!, recent].sort());
    expect(m.shown).toHaveLength(1);
  });

  test("clearing them deletes nothing through a link, and nothing that isn't certainly a claim", async () => {
    factory();
    const m = fakeMachine();
    const old = new Date(Date.now() - 48 * HOUR);
    const claim = `${"0".repeat(16)}.first.desktop`;
    const aged = (path: string, text = "") => (writeFileSync(path, text), utimesSync(path, old, old));
    const notices = join(t.f.root, ".greenware", "notices", "acme");
    // The play's folder is a link to a folder of the person's.
    const theirs = join(t.f.root, "theirs");
    mkdirSync(theirs);
    aged(join(theirs, claim));
    mkdirSync(notices, { recursive: true });
    symlinkSync(theirs, join(notices, "linked"));
    put("linked", "gate_a", "gate");
    // In a folder of its own: other files, a claim's name with words in it, a folder and a link by such a name.
    const dir = join(notices, "own");
    mkdirSync(dir);
    put("own", "gate_a", "gate");
    const words = `${"2".repeat(16)}.first.desktop`;
    aged(join(dir, words), "words");
    for (const n of ["notes.txt", "0000.first.desktop"]) aged(join(dir, n));
    const [folder, link] = [`${"3".repeat(16)}.4h.slack`, `${"4".repeat(16)}.4h.slack`];
    mkdirSync(join(dir, folder));
    utimesSync(join(dir, folder), old, old);
    symlinkSync(join(theirs, claim), join(dir, link));
    lutimesSync(join(dir, link), old, old);
    const pipe = `${"5".repeat(16)}.4h.slack`; // empty, and not a file
    Bun.spawnSync(["mkfifo", join(dir, pipe)]);
    utimesSync(join(dir, pipe), old, old);
    aged(join(dir, claim));
    expect((await notifyWaiting(t.f, { machine: m.machine })).sent).toHaveLength(2);
    expect(readdirSync(theirs)).toContain(claim);
    expect(readdirSync(dir)).toEqual(expect.arrayContaining([words, "notes.txt", "0000.first.desktop", folder, link, pipe]));
    expect(readdirSync(dir)).not.toContain(claim);
  });

  test("a full disk doesn't use the notice up", async () => {
    factory();
    put("p", "gate_a", "gate");
    const s = slack();
    // No file can grow, as on a full disk, though an empty one can still be made.
    const full = await gw(["inbox", "--notify"], s.url, {}, ["bash", "-c", 'trap "" XFSZ; ulimit -f 0; exec "$@"', "full"]);
    const after = await gw(["inbox", "--notify"], s.url);
    expect([full.code, after.code, s.texts.length]).toEqual([0, 0, 1]);
  });

  test("only the user can read the records", async () => {
    factory();
    put("p", "gate_a", "gate");
    await notifyWaiting(t.f, { machine: fakeMachine({ run: async () => 1 }).machine });
    const root = join(t.f.root, ".greenware", "notices");
    const all = ["", ...readdirSync(root, { recursive: true, encoding: "utf8" })].map((n) => lstatSync(join(root, n)));
    expect(all.filter((s) => s.isFile()).map((s) => s.mode & 0o777)).toEqual([0o600, 0o600]);
    expect(all.filter((s) => s.isDirectory()).map((s) => s.mode & 0o777)).toEqual([0o700, 0o700, 0o700]);
  });
});

describe("a notifier that fails or hangs", () => {
  test.each([
    ["hangs", { run: () => new Promise<number>(() => {}) }, "no answer in 0.05 seconds"],
    ["fails", { run: async () => 1 }, "osascript exited 1"],
    ["is missing", { run: () => { throw new Error("ENOENT"); } }, "osascript could not be started"],
  ] as [string, Partial<Machine>, string][])("%s: the play is untouched, it is logged once and the other channel still gets its notice", async (_, over, error) => {
    factory();
    const ref = put("p", "gate_a", "gate");
    const before = contents(join(t.f.root, "plays"));
    const m = fakeMachine({ ...over, env: { [SLACK_ENV]: ADDRESS } });
    const t0 = Date.now();
    await tellAboutWait(t.f, ref, { machine: m.machine, timeoutMs: 50 });
    await tellAboutWait(t.f, ref, { machine: m.machine, timeoutMs: 50 });
    await notifyWaiting(t.f, { machine: m.machine, timeoutMs: 50 });
    expect(Date.now() - t0).toBeLessThan(5_000);
    expect(failures()).toMatchObject([{ play: "acme/p", channel: "desktop", error }]);
    expect(m.posted).toHaveLength(1);
    expect(contents(join(t.f.root, "plays"))).toEqual(before);
  }, 15_000);

  test("a program that hangs is killed, and what it started with it", async () => {
    factory();
    const [pid, child] = [join(t.f.root, "pid"), join(t.f.root, "child")];
    const bin = join(t.f.root, "notify-send");
    writeFileSync(bin, `#!/bin/sh\necho $$ > "${pid}"\ntrap '' TERM\nsleep 30 &\necho $! > "${child}"\nwait\n`);
    chmodSync(bin, 0o755);
    const machine = { ...thisMachine(), platform: "linux" as const, env: { PATH: process.env.PATH, DISPLAY: ":0", DBUS_SESSION_BUS_ADDRESS: "x" }, which: () => bin };
    await tellAboutWait(t.f, put("p", "gate_a", "gate"), { machine, timeoutMs: 1500 });
    await Bun.sleep(200);
    expect(failures()).toHaveLength(1);
    const alive = (file: string) => pidAlive(Number(readFileSync(file, "utf8")));
    expect([alive(pid), alive(child)]).toEqual([false, false]);
  });

  test("the plays after it are left for the next pass, which tells about them once it works", async () => {
    factory();
    for (const id of ["a", "b", "c"]) put(id, "gate_a", "gate");
    const down = fakeMachine({ run: async () => 1 });
    expect((await notifyWaiting(t.f, { machine: down.machine })).failed).toHaveLength(1);
    const up = fakeMachine();
    expect((await notifyWaiting(t.f, { machine: up.machine })).sent.map((x) => x.play)).toEqual(["acme/b", "acme/c"]);
    expect(failures()).toHaveLength(1);
  });

  test("a play whose file breaks during a pass is told about in the next one, and the plays after it still in this one", async () => {
    factory();
    const questions = (id: string) => join(playDir(t.f, { client: "acme", id }), "questions.json");
    for (const id of ["a", "b", "c"]) {
      put(id, "clarify", "waiting_human");
      writeJson(questions(id), { round: 1, questions: [{ id: "Q1", question: "Who?", why: "w", priority: "P0", source: "human", default: "d", status: "open" }] });
    }
    const m = fakeMachine({ run: async () => (writeFileSync(questions("b"), "{ half a fi"), 0) });
    expect((await notifyWaiting(t.f, { machine: m.machine })).sent.map((x) => x.play)).toEqual(["acme/a", "acme/c"]);
    const later = fakeMachine();
    expect((await notifyWaiting(t.f, { machine: later.machine })).sent.map((x) => x.play)).toEqual(["acme/b"]);
    expect(failures()).toEqual([]);
  });

  test("what changed during a pass is not told as it was: approved, being approved, running again", async () => {
    factory();
    const ids = ["a", "approved", "approving", "died", "z"];
    const ref = (id: string) => ({ client: "acme", id });
    for (const id of ids) put(id, id === "died" ? "build" : "gate_a", id === "died" ? "running" : "gate");
    const held: Lease[] = [];
    let first = true;
    const m = fakeMachine({
      run: async (argv) => {
        m.shown.push({ body: argv.at(-3)!, title: argv.at(-1)! });
        if (!first) return 0;
        first = false;
        again(ref("approved"), "ready", "Gate A approved");
        for (const id of ["approving", "died"]) held.push(acquireLease(t.f, ref(id), `run-${id}`) as Lease);
        return 0;
      },
    });
    again(ref("a"), "blocked"); // a stop is told about before the gates
    age(ref("a"), HOUR);
    const pass = async () => (await notifyWaiting(t.f, { machine: m.machine })).sent.map((x) => x.play);
    expect(await pass()).toEqual(["acme/a", "acme/z"]);
    for (const l of held) l.release();
    expect(await pass()).toEqual(["acme/died", "acme/approving"]);
  });

  test("a damaged play put right during a pass is told about as it is in the next one", async () => {
    factory();
    const questions = (id: string) => join(playDir(t.f, { client: "acme", id }), "questions.json");
    for (const id of ["a", "b"]) {
      put(id, "gate_a", "gate");
      writeFileSync(questions(id), "{ half a fi");
    }
    const m = fakeMachine({ run: async (argv) => (rmSync(questions("b"), { force: true }), m.shown.push({ body: argv.at(-3)!, title: argv.at(-1)! }), 0) });
    await notifyWaiting(t.f, { machine: m.machine });
    expect(m.shown.splice(0)).toEqual([{ title: "acme/a stopped", body: "One of its files can't be read. Run: gw doctor" }]);
    await notifyWaiting(t.f, { machine: m.machine });
    expect(m.shown.map((x) => x.title)).toEqual(["acme/b needs you"]);
  });

  test("a play whose record can't be written is named, each one, and the plays after it are still told about", async () => {
    factory();
    for (const id of ["a", "b", "c", "d"]) put(id, "gate_a", "gate");
    mkdirSync(join(t.f.root, ".greenware", "notices", "acme"), { recursive: true });
    for (const id of ["a", "c"]) writeFileSync(join(t.f.root, ".greenware", "notices", "acme", id), "a file in the way");
    const r = await notifyWaiting(t.f, { machine: fakeMachine().machine });
    expect(r.sent.map((x) => x.play)).toEqual(["acme/b", "acme/d"]);
    const error = "nothing was sent: .greenware/notices could not be written";
    expect(r.failed).toEqual(["acme/a", "acme/c"].map((play) => ({ play, channel: "desktop", error })));
    expect(failures().map((x) => x.play)).toEqual(["acme/a", "acme/c"]);
  });

  test("a folder that takes no record: nothing is sent, nothing throws", async () => {
    factory();
    const ref = put("p", "gate_a", "gate");
    writeFileSync(join(t.f.root, ".greenware", "notices"), "a file in the way");
    const m = fakeMachine();
    await tellAboutWait(t.f, ref, { machine: m.machine });
    expect((await notifyWaiting(t.f, { machine: m.machine })).failed).toHaveLength(1);
    expect(m.shown).toEqual([]);
  });
});

describe("who sends it", () => {
  test("gw run, once, after it let go of the play; a scripted factory by default sends none", async () => {
    factory();
    const ref = createPlay(t.f, "acme", "lookalikes off the last 45 days of closed-won", { id: "p" });
    const lock = join(t.f.root, ".greenware", "locks", "acme--p.lock");
    const held: boolean[] = [];
    const s = slack(() => {
      held.push(existsSync(lock));
      return new Response("ok");
    });
    const r = await gw(["run", "acme/p"], s.url);
    expect([r.code, loadPlay(t.f, ref).status]).toEqual([0, "waiting_human"]);
    expect(s.texts).toEqual([expect.stringMatching(/^Greenware: acme\/p needs you\. \d+ questions? .*\nRun: `gw questions acme\/p`$/)]);
    expect(held).toEqual([false]);
  });

  test("the driver in a Herdr tab, once, and never the viewer that only watches", async () => {
    factory();
    const s = slack();
    const ref = createPlay(t.f, "acme", "x idea", { id: "p" });
    const saved = process.env.GW_NO_NOTICES;
    delete process.env.GW_NO_NOTICES;
    process.env[SLACK_ENV] = s.url;
    t.f.config.notices = { desktop: false, slack: true };
    try {
      const toGate = async () => setStatus(t.f, savePlay(t.f, { ...loadPlay(t.f, ref), stage: "gate_a" }), "gate", "m");
      const watch = (drive: boolean) => runWatch(t.f, ref, { drive, advance: toGate as never, intervalMs: 50, maxTicks: 6, render: () => {} });
      await watch(true);
      await watch(false);
      await watch(true);
    } finally {
      process.env.GW_NO_NOTICES = saved;
      delete process.env[SLACK_ENV];
    }
    expect(s.texts).toHaveLength(1);
  });

  test("gw idea, for an idea it holds because nobody was there to say whose it is", async () => {
    factory();
    const { addClient } = await import("../src/core/factory.ts");
    addClient(t.f, { id: "globex", name: "Globex", clayWorkspaceId: "ws_demo_1" });
    const s = slack();
    await gw(["idea", "acme", "lookalikes of Globex customers", "--id", "p"], s.url);
    expect(s.texts).toEqual(["Greenware: acme/p needs you. Its idea may be for another client: say which one it is for.\nRun: `gw show acme/p`"]);
    // From a pane without the address, the maestro's: the next pass that has it still sends it.
    await gw(["idea", "acme", "winback for Globex customers", "--id", "q"]);
    expect(s.texts).toHaveLength(1);
    await gw(["inbox", "--notify"], s.url);
    expect(s.texts.slice(1)).toEqual([expect.stringContaining("acme/q needs you")]);
  });

  test("gw inbox --notify finds a run whose process died, and says what it sent", async () => {
    factory();
    put("p", "build", "running");
    const s = slack();
    const r = await gw(["inbox", "--notify"], s.url);
    expect([r.code, r.out]).toEqual([0, "Sent 1 notice:\n  acme/p · Slack\n"]);
    const none = await gw(["inbox", "--notify"]);
    expect([none.code, none.out]).toEqual([0, "No notice can be sent from here: gw found no desktop to show one on, and GW_SLACK_WEBHOOK_URL isn't set (or factory.yaml or GW_NO_NOTICES turns them off).\n"]);
    expect((await gw(["inbox", "--notify", "--line"])).code).toBe(2);
  });
});

describe("a play whose run was cut short", () => {
  const found = () => listInbox(t.f).map((x) => [x.play, x.kind, x.title, x.next]);
  /** The lease a run leaves when its process is killed. */
  const deadLease = (ref: PlayRef, runId: string) => {
    const lease = acquireLease(t.f, ref, runId) as Lease;
    const info = { ...lease.info, pid: Bun.spawnSync(["true"]).pid };
    lease.release();
    writeFileSync(leasePath(t.f, ref), JSON.stringify(info));
  };
  const said = async () => {
    const m = fakeMachine();
    await notifyWaiting(t.f, { machine: m.machine });
    return m.shown.map((x) => `${x.title} | ${x.body}`);
  };

  test("is in the inbox and told about: stopped mid-stage, between two stages, or killed there", async () => {
    factory();
    const mid = put("mid", "build", "running", "Build");
    expect(acquireLease(t.f, mid, "run-1")).toHaveProperty("info");
    interruptCurrentRun(t.f, mid, "gw received SIGTERM");
    const between = put("between", "verify", "ready");
    acquireLease(t.f, between, "run-2");
    interruptCurrentRun(t.f, between, "gw received SIGHUP");
    const killed = put("killed", "audit", "ready");
    deadLease(killed, "run-3");
    expect(found()).toEqual([
      ["acme/mid", "stopped", "Build was interrupted, and nothing is running it", "gw run acme/mid --detach"],
      ["acme/between", "stopped", "Verify was interrupted, and nothing is running it", "gw run acme/between --detach"],
      ["acme/killed", "stopped", "Audit was interrupted, and nothing is running it", "gw run acme/killed --detach"],
    ]);
    expect(await said()).toEqual([
      "acme/mid stopped | Build was interrupted, and nothing is running it. Run: gw run acme/mid",
      "acme/between stopped | Verify was interrupted, and nothing is running it. Run: gw run acme/between",
      "acme/killed stopped | Audit was interrupted, and nothing is running it. Run: gw run acme/killed",
    ]);
    expect(await said()).toEqual([]);
    deadLease(killed, "run-4"); // another run, killed at the same place
    expect(await said()).toEqual(["acme/killed stopped | Audit was interrupted, and nothing is running it. Run: gw run acme/killed"]);
    // With Herdr, the play's tab is what runs it.
    t.f.config.runner = "herdr";
    expect(found()[0]![3]).toBe("gw herdr open acme/mid");
    deadLease(killed, "run-5");
    expect(await said()).toEqual(["acme/killed stopped | Audit was interrupted, and nothing is running it. Run: gw herdr open acme/killed"]);
  });

  test("each interruption is told about once, also one that comes before the next stage starts", async () => {
    factory();
    const ref = put("p", "build", "running", "Build");
    const interrupt = async (runId: string) => {
      await Bun.sleep(2);
      acquireLease(t.f, ref, runId);
      interruptCurrentRun(t.f, ref, "gw received SIGTERM");
    };
    const notice = ["acme/p stopped | Build was interrupted, and nothing is running it. Run: gw run acme/p"];
    await interrupt("run-1");
    expect([await said(), await said()]).toEqual([notice, []]);
    await interrupt("run-2"); // the play was ready all along
    savePlay(t.f, { ...loadPlay(t.f, ref), herdr: { ...loadPlay(t.f, ref).herdr, tabId: "9" } }); // a later write is no new interruption
    expect([await said(), await said()]).toEqual([notice, []]);
  });

  test("a play waiting its turn, or running, is in neither", async () => {
    factory();
    createPlay(t.f, "acme", "lookalikes", { id: "new" });
    put("approved", "build", "ready", "Gate A approved");
    const live = put("live", "build", "ready", "Interrupted: gw received SIGTERM; gw run resumes");
    const lease = acquireLease(t.f, live, "run-1") as Lease;
    expect([found(), await said()]).toEqual([[], []]);
    lease.release();
    expect(found()).toHaveLength(1);
  });
});

describe("no agent gets the Slack address", () => {
  const shells = (["bash", "zsh", "fish"] as const).flatMap((name) => Bun.which(name) ?? []);

  /** A Herdr pane: an interactive login shell on a terminal, whose startup file exports the address and puts another gw first. */
  test.each(shells)("in a Herdr pane, before the agent's line can run: %s", async (shell) => {
    factory();
    const home = join(t.f.root, "home");
    mkdirSync(join(home, ".config", "fish"), { recursive: true });
    mkdirSync(join(home, "other"));
    writeFileSync(join(home, "other", "gw"), "#!/bin/sh\n", { mode: 0o755 });
    // Slow, so both lines are typed long before the shell reads the first.
    const rc = `sleep 0.5\nexport ${SLACK_ENV}=${ADDRESS}\nexport PATH="${join(home, "other")}:$PATH"\n`;
    for (const n of [".bash_profile", ".bashrc", ".zshrc", ".config/fish/config.fish"]) writeFileSync(join(home, n), rc);
    const [agent, seen] = [join(home, "agent"), join(home, "seen")];
    writeFileSync(agent, `#!/bin/sh\nprintf '[%s] %s' "$${SLACK_ENV}" "$(command -v gw)" > "${seen}.part"\nmv "${seen}.part" "${seen}"\n`, { mode: 0o755 });
    const child = Bun.spawn([shell, "-il"], {
      cwd: home,
      env: { HOME: home, ZDOTDIR: home, XDG_CONFIG_HOME: join(home, ".config"), PATH: "/usr/bin:/bin", TERM: "xterm-256color", [SLACK_ENV]: ADDRESS },
      terminal: { cols: 200, rows: 40, data: () => {} },
    } as Parameters<typeof Bun.spawn>[1]);
    const { terminal } = child as unknown as { terminal: { write(s: string): void; close(): void } };
    try {
      terminal.write(`${shimExportCommand(t.f)}\r`);
      terminal.write(`${agent}\r`);
      for (let i = 0; i < 500 && !existsSync(seen); i++) await Bun.sleep(20);
      expect(readFileSync(seen, "utf8")).toBe(`[] ${join(t.f.root, ".greenware", "bin", "gw")}`);
    } finally {
      child.kill("SIGKILL");
      terminal.close();
    }
  });

  test("the maestro's pane and a stage's: empty when it opens, emptied again before the agent starts, and in the agent's settings", async () => {
    factory();
    t.f.config.herdr.maestro = true;
    const play = createPlay(t.f, "acme", "lookalikes off closed-won", { id: "p" });
    const log = join(t.f.root, "herdr.log");
    writeFileSync(log, "");
    const settings: Record<string, unknown>[] = [];
    const saved = Object.fromEntries(["FAKE_HERDR_LOG", "FAKE_HERDR_SCRIPT", "FAKE_HERDR_CWD"].map((k) => [k, process.env[k]]));
    Object.assign(process.env, { FAKE_HERDR_LOG: log, FAKE_HERDR_SCRIPT: "{}", FAKE_HERDR_CWD: playDir(t.f, play), [SLACK_ENV]: ADDRESS });
    try {
      const herdr = new Herdr({ bin: join(import.meta.dir, "fake-herdr.ts") });
      const start = herdr.agentStart.bind(herdr);
      herdr.agentStart = (name, kind, pane, args, ms) => {
        settings.push(JSON.parse(readFileSync(args[args.indexOf("--settings") + 1]!, "utf8")));
        return start(name, kind, pane, args, ms);
      };
      await ensureMaestro(t.f, herdr, play, "w1:p1");
      await advance(t.f, play, { runner: new HerdrRunner(herdr), maxSteps: 1 });
    } finally {
      delete process.env[SLACK_ENV];
      for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    const calls = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
    const starts = calls.filter((c) => c[0] === "agent" && c[1] === "start");
    expect(starts).toHaveLength(2);
    expect(settings.map((s) => (s.env as Record<string, string>)[SLACK_ENV])).toEqual(["", ""]);
    const splits = calls.filter((c) => c[0] === "pane" && c[1] === "split");
    expect(splits.map((c) => c.includes(`${SLACK_ENV}=`))).toEqual([true, true]);
    for (const s of starts) {
      const pane = s[s.indexOf("--pane") + 1]!;
      const line = calls.findIndex((c) => c[0] === "pane" && c[1] === "run" && c[2] === pane && c[3] === shimExportCommand(t.f));
      expect(line).toBeGreaterThan(-1);
      expect(line).toBeLessThan(calls.indexOf(s));
    }
    expect(JSON.stringify(calls)).not.toContain(ADDRESS);
  });

  test("the cron examples keep it off a job's line and under gw's own name, and the digest uses that one", async () => {
    factory();
    const repo = join(import.meta.dir, "..");
    for (const file of ["examples/automation/crontab.txt", "docs/cookbook/09-headless-cron-and-ci.md"]) {
      const lines = readFileSync(join(repo, file), "utf8").split("\n").filter((l) => l.includes("SLACK_WEBHOOK_URL=") || l.includes("hooks.slack.com"));
      expect(lines).toEqual([`${SLACK_ENV}=https://hooks.slack.com/services/XXX/YYY/ZZZ`]);
    }
    const bin = join(t.f.root, "home", ".local", "bin");
    mkdirSync(bin, { recursive: true });
    const argv = join(t.f.root, "curl-argv");
    writeFileSync(join(bin, "gw"), "#!/bin/sh\necho '[]'\n", { mode: 0o755 });
    writeFileSync(join(bin, "curl"), `#!/bin/sh\necho "$*" >> "${argv}"\nexec ${Bun.which("curl")} "$@"\n`, { mode: 0o755 });
    const [ours, other] = [slack(), slack()];
    const digest = (env: Record<string, string>) => Bun.spawn(["bash", join(repo, "examples/automation/inbox-digest.sh")], { env: { HOME: join(t.f.root, "home"), PATH: process.env.PATH!, ...env }, stdout: "ignore", stderr: "ignore" }).exited;
    expect(await digest({})).toBe(0);
    expect(await digest({ [SLACK_ENV]: ours.url })).toBe(0);
    expect(ours.texts).toEqual(["Greenware: nothing is waiting on you."]);
    expect(await digest({ [SLACK_ENV]: ours.url, SLACK_WEBHOOK_URL: other.url })).toBe(0);
    expect([ours.texts.length, other.texts.length]).toEqual([1, 1]);
    expect(readFileSync(argv, "utf8")).not.toContain("s3cr3t"); // ps shows a program's arguments
  });
});

describe("the inbox", () => {
  test("--hook hides nothing by looking as if it had: it goes alone", async () => {
    factory();
    put("p", "gate_a", "gate");
    for (const args of [["ack", "waiting:acme/p", "--reason", "looking at it on Monday"], ["snooze", "waiting:acme/p", "--reason", "later this week"], ["--all"]]) {
      const r = await gw(["inbox", ...args, "--hook"]);
      expect([r.code, r.out]).toEqual([2, ""]);
      expect(r.err).toContain("it goes alone");
    }
    expect((await gw(["inbox", "ack", "waiting:acme/p", "--reason", "looking at it on Monday", "--notify"])).code).toBe(2);
    expect(listInbox(t.f)).toHaveLength(1);
    expect((await gw(["inbox", "--hook"])).out).toContain("1 play is waiting for you");
  });

  test("says how long each play has waited, oldest first in its kind, and keeps the shape scripts read", () => {
    factory();
    const refs = { young: put("young", "gate_a", "gate"), old: put("old", "gate_a", "gate"), stop: put("stop", "build", "blocked") };
    age(refs.old, 73 * HOUR);
    age(refs.young, 5 * HOUR);
    savePlay(t.f, loadPlay(t.f, refs.old)); // any later write, which used to restart the clock
    const items = listInbox(t.f);
    expect(items.map((x) => x.play)).toEqual(["acme/stop", "acme/old", "acme/young"]);
    expect(Object.keys(items[1]!).sort()).toEqual(["client", "key", "kind", "next", "play", "since", "title"]);
    const lines = inboxItemLines(items, 100).filter((l) => !l.includes("next:"));
    expect(lines[0]).toEndWith("Build stopped: whatever a stage wrote · just now");
    expect(lines[1]).toEndWith("Gate A: review and decide · 3 days");
    expect(lines[2]).toEndWith("Gate A: review and decide · 5 hours");
  });

  test("a play that failed the same way twice waits since the second time", async () => {
    factory();
    const ref = put("p", "build", "blocked");
    age(ref, 100 * HOUR);
    again(ref, "ready");
    again(ref, "blocked");
    expect(Date.now() - Date.parse(playItems(t.f, loadPlay(t.f, ref))[0]!.since!)).toBeLessThan(HOUR);
    appendEvent(t.f, ref, "note", {});
    expect(Date.now() - Date.parse(playItems(t.f, loadPlay(t.f, ref))[0]!.since!)).toBeLessThan(HOUR);
  });

  test("a real play at Gate A: the gate, a plan that can't be approved any more, and a Clay login that expired", async () => {
    t = await factoryAtGateA();
    const ref = { client: "acme", id: "p-01" };
    const said = async () => {
      const m = fakeMachine();
      await Bun.sleep(2);
      again(ref, "ready");
      again(ref, "gate");
      await tellAboutWait({ ...t.f, config: { ...t.f.config, notices: { desktop: true } } }, ref, { machine: m.machine });
      return m.shown.map((x) => x.body);
    };
    expect(await said()).toEqual(["Gate A: review the plan, then approve or reject. Run: gw show acme/p-01"]);
    t.f.config.clay = "live";
    const refused = { ts: new Date().toISOString(), client: "acme", mode: "live", stage: "human", args: ["me"], class: "read", exitCode: 78, denied: "Clay session expired", credits: null };
    appendJsonl(join(t.f.root, "clients", "acme", "ledger.jsonl"), refused);
    expect(await said()).toEqual(["Gate A: sign in to Clay again, then review and decide. Run: gw client login acme"]);
    t.f.config.clay = "twin";
    const prereqs = join(playDir(t.f, ref), "prereqs.json");
    const { triggers: _, ...rest } = JSON.parse(readFileSync(prereqs, "utf8")) as Record<string, unknown>;
    writeJson(prereqs, rest);
    expect(await said()).toEqual(["Gate A: it can't be approved as it is, and needs a replan. Run: gw show acme/p-01"]);
  });
});

describe("the line at session start", () => {
  const HOOK = join(import.meta.dir, "../claude-plugin/hooks/update-notice.sh");
  const session = (env: Record<string, string>, arg = "waiting") => {
    const { GW_HOME: _, ...rest } = process.env;
    const r = Bun.spawnSync(["sh", HOOK, arg], { stdin: "ignore", cwd: t.f.root, env: { ...rest, CLAUDE_PLUGIN_ROOT: join(HOOK, "../.."), ...env } as Record<string, string> });
    return { out: r.stdout.toString(), err: r.stderr.toString(), code: r.exitCode };
  };

  test("one line when plays wait, also with the update check off", () => {
    factory();
    age(put("a", "gate_a", "gate"), 73 * HOUR);
    put("b", "build", "blocked");
    const r = session({ CLAUDE_PROJECT_DIR: t.f.root, GW_NO_UPDATE_CHECK: "1" });
    expect(r).toMatchObject({ code: 0, err: "" });
    const said = JSON.parse(r.out) as { systemMessage: string; hookSpecificOutput: { hookEventName: string; additionalContext: string } };
    expect(said.systemMessage).toBe("Greenware: 2 plays are waiting for you, the longest for 3 days. To see them: gw inbox");
    expect(said.hookSpecificOutput.hookEventName).toBe("SessionStart");
    expect(said.hookSpecificOutput.additionalContext).toStartWith(said.systemMessage);
  });

  test("silent and exit 0 when nothing waits, in a stage agent, with no factory, or with one that can't be read", () => {
    factory();
    const quiet = { out: "", err: "", code: 0 };
    const here = { CLAUDE_PROJECT_DIR: t.f.root };
    put("done", "document", "done");
    expect(session(here)).toEqual(quiet);
    put("a", "gate_a", "gate");
    expect(session({ ...here, GW_STAGE: "build" })).toEqual(quiet);
    expect(session({ CLAUDE_PROJECT_DIR: join(import.meta.dir, "fixtures-not-there") })).toEqual(quiet);
    writeFileSync(join(t.f.root, "factory.yaml"), "runner: [");
    expect(session(here)).toEqual(quiet);
    expect(waitingHookOutput({ CLAUDE_PROJECT_DIR: t.f.root })).toBe("");
  });

  test("the plugin runs it at startup, beside the update check, with a short limit", async () => {
    factory();
    const { hooks } = (await Bun.file(join(HOOK, "../hooks.json")).json()) as { hooks: { SessionStart: { matcher: string; hooks: { command: string; timeout: number }[] }[] } };
    expect(hooks.SessionStart[0]!.hooks.map((h) => [h.command.split("/").at(-1), h.timeout])).toEqual([['update-notice.sh"', 10], ['update-notice.sh" waiting', 5]]);
  });
});
