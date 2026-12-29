/**
 * ORCHID-757: gw never goes ahead on part of what a person typed, and never takes one company's Clay workspace for
 * another's. Each of these went through on this branch once, where the gw before it refused.
 */
import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { commandOf, parseCommand, PROSE, SPECS, UsageError, withoutOwnComment } from "../src/cli/args.ts";
import { ignoreLinesCheck } from "../src/cli/ignore-lines.ts";
import { gwCommand } from "../src/cli/shell.ts";
import { humanNext } from "../src/cli/views.ts";
import { canFollow, onlyShows, ownComments } from "../src/core/comments.ts";
import { advance, moveHeld, resetForRetry, stopPlay } from "../src/core/engine.ts";
import { addClient, clientDir, type Factory, initFactory, loadClient } from "../src/core/factory.ts";
import { retirePlay } from "../src/core/actions.ts";
import { reopenGate } from "../src/core/gates.ts";
import { heldPlay, heldPlays, isHeld, releaseHold, settleLines, unfinishedMove, waysOn } from "../src/core/hold.ts";
import { playItems } from "../src/core/inbox.ts";
import { nextStep } from "../src/core/next.ts";
import { pinWorkspace, workspaceDoubt, workspaceMismatch } from "../src/core/onboard.ts";
import { createPlay, listPlays, loadPlay, type PlayRef, playDir, readEvents, refString, savePlay } from "../src/core/play.ts";
import { answerQuestion, loadQuestions, rejectPlaceholderAnswers } from "../src/core/questions.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { clientReadiness } from "../src/core/readiness.ts";
import { ClientConfig } from "../src/core/schemas.ts";
import { hideSecrets } from "../src/core/secrets.ts";
import { isPlaceholder, numberedBlank } from "../src/core/reasons.ts";
import { renderPlay } from "../src/herdr/watch.ts";
import { nowLines } from "../src/tui/now.ts";
import { WORKSPACES, WORKSPACES_MAIN_TOOK } from "./workspace-names.ts";
import { decideConfirmed as decideGate } from "./helpers.ts";

setDefaultTimeout(90_000); // some tests here run gw itself, and CI machines are busy

let dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), "gw-kept-"));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
function factory(...clients: string[]): Factory {
  const f = initFactory(join(tmp(), "factory"), { runner: "scripted", clay: "twin" });
  for (const [i, id] of clients.entries()) addClient(f, { id, name: id[0]!.toUpperCase() + id.slice(1), domain: `${id}.com`, clayWorkspaceId: `ws_demo_${i}` });
  return f;
}
const envOf = (f: Factory, more: Record<string, string> = {}) => ({ ...process.env, GW_HOME: f.root, GREENWARE_STATE_DIR: join(f.root, "..", "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", ...more }) as Record<string, string>;
function gw(f: Factory, args: string[], env: Record<string, string> = {}) {
  const r = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), ...args], { stdin: "ignore", env: envOf(f, env) });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}
const message = (run: () => unknown): string => {
  try {
    run();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};
const everything = (dir: string): Record<string, string> =>
  Object.fromEntries(readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => [join(e.parentPath, e.name), readFileSync(join(e.parentPath, e.name), "utf8")]));
const atGateA = (f: Factory): PlayRef => {
  const ref = createPlay(f, "acme", "x", { id: "p-01" });
  savePlay(f, { ...loadPlay(f, ref), stage: "gate_a", status: "gate", statusMessage: "Gate A: review" });
  return ref;
};

const parse = (line: string[]) => parseCommand(line[0]!, line.slice(1), () => new UsageError("no such subcommand"));
/** A line as zsh hands it over: quotes gone, the `#` and every word after it an argument. */
const pasted = (line: string) => [...line.replace(/^gw /, "").matchAll(/'([^']*)'|"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2] ?? m[3]!);
/** Values for the arguments a command must have. */
const blanks = (name: string) => SPECS[name]!.positionals.filter((p) => p.startsWith("<")).map(() => "x/y");

// Built from pieces, so no scanner reads this file as a leak. Neither was ever real.
const PASSWORD = ["Summer", "2026", "!"].join("");
const KEY = ["sk", "ant", "api03", "a1B2c3D4e5F6g7H8".repeat(3)].join("-");

describe("words after a lone #", () => {
  test("a decision, a cap, an answer and an idea: refused whole, or kept whole", () => {
    const refused: [string, string, string | null][] = [
      ["gw approve acme/p-01 --gate A --no-run # but only after Dana signs off", "but only after Dana signs off", "gw approve acme/p-01 --gate A --no-run --comment \"but only after Dana signs off\""],
      ['gw reject acme/p-01 --gate A --comment "US only, drop Canada" # and cap it at 50', "and cap it at 50", "gw reject acme/p-01 --gate A --comment \"US only, drop Canada # and cap it at 50\""],
      ["gw reject acme/p-01 --gate=A --comment=US # 1 account each # not 2", "1 account each # not 2", "gw reject acme/p-01 --gate=A \"--comment=US # 1 account each # not 2\""],
      ["gw accept acme/p-01 # 1 account is fine", "1 account is fine", "gw accept acme/p-01 --comment \"# 1 account is fine\""],
      ["gw client resolve-call acme c1 happened # Jo saw it", "Jo saw it", "gw client resolve-call acme c1 happened --note \"Jo saw it\""],
      // Words a person can type that an earlier gw printed as a comment, for the other gate or this one: they are a limit all the same.
      ["gw approve acme/p-01 --gate A # approve Gate B after your review", "approve Gate B after your review", "gw approve acme/p-01 --gate A --comment \"approve Gate B after your review\""],
      ["gw accept acme/p-01 # have Build fix the findings", "have Build fix the findings", "gw accept acme/p-01 --comment \"have Build fix the findings\""],
      ["gw approve acme/p-01 --gate B --ack-todo slack.channel # but only the first week", "but only the first week", "gw approve acme/p-01 --gate B --ack-todo slack.channel --comment \"but only the first week\""],
      // Nowhere to keep them: no command, because an agent would run it without them.
      ["gw todo recreate acme/p-01 signal.news # but not before Monday", "but not before Monday", null],
      ["gw todo recreate acme/p-01 signal.news --detach # when it is done, with its value", "when it is done, with its value", null], // gw todo done's comment
      ["gw todo done acme/p-01 slack.channel --value C1 # only once Dana agrees", "only once Dana agrees", null],
      ["gw retry acme/p-01 # resumes a stopped play but wait", "resumes a stopped play but wait", null],
      ["gw retry acme/p-01 # starts it in the background", "starts it in the background", null], // another command's comment
      ["gw run acme/p-01 # starts it in the background", "starts it in the background", null], // the same command's, with other flags
      ["gw client research acme --accept-proposal # proposes them again", "proposes them again", null],
      ["gw idea acme - # only the EU", "only the EU", null],
      ["gw idea acme - --not-a-secret # and the same idea again", "and the same idea again", null],
      ["gw answer acme/p-01 # Q1 x", "Q1 x", null],
      ["gw questions acme/p-01 --asking Q1 # ask Jo", "ask Jo", null],
      ["gw doctor --fix # not the logins", "not the logins", null],
    ];
    for (const [line, lost, next] of refused) {
      const said = message(() => parse(pasted(line)));
      expect([line, said]).toEqual([line, expect.stringContaining(`so nothing was done: "${lost}".`)]);
      expect([line, said.split("\nnext: ")[1] ?? null]).toEqual([line, next]);
      if (!next) expect([line, said]).toEqual([line, expect.not.stringContaining("next:")]);
      if (!next) continue;
      expect([next, message(() => parse(pasted(next)))]).toEqual([next, ""]); // taken as it is, with the words in it
    }
    const kept: [string, string][] = [
      ["gw answer acme/c-01 Q1 target tier # 1 accounts only", "target tier # 1 accounts only"],
      ["gw idea acme call the # 1 account in each city", "call the # 1 account in each city"],
      ['gw idea acme "the whole idea" # only the EU --no-run', "the whole idea # only the EU"],
      ["gw idea acme # 1 accounts", "# 1 accounts"],
      ["gw idea acme a # b # c #", "a # b # c #"],
      ["gw idea acme tag #sales and C# devs", "tag #sales and C# devs"],
      ['gw answer acme/p-01 Q1 "tier # 1"', "tier # 1"],
      ["gw answer acme/p-01 Q1 -- - # x", "- # x"],
      ["gw client decide acme a.b tier # 1", "tier # 1"],
      // gw's own words are kept too, whichever gw printed them, and however little of the value was quoted.
      ["gw client decide acme fields.owner use the # field map", "use the # field map"],
      ["gw client decide acme fields.owner use # field map", "use # field map"],
      ['gw answer acme/p-01 Q1 "US only" # then answer the rest', "US only # then answer the rest"],
      ['gw idea acme "lookalikes" # starts a play from an idea', "lookalikes # starts a play from an idea"],
    ];
    for (const [line, text] of kept) expect([line, parse(pasted(line)).text()]).toEqual([line, text]);
    // Glued to a word, or inside a value, it was never a comment.
    expect(parse(pasted('gw approve acme/p-01 --comment "# 1 first" --gate A')).str("comment")).toBe("# 1 first");
    expect(parse(pasted("gw approve acme/p-01 --comment # --gate A")).str("gate")).toBe("A");
    expect(message(() => parse(pasted("gw approve acme/p-01 --gate A #only after Dana")))).toContain('unexpected argument "#only" "after" "Dana"');
  });

  test("on every command: a comment gw doesn't print with it is refused, unless the command only shows things", () => {
    for (const [name, spec] of Object.entries(SPECS)) {
      const own = name.split(" ");
      const said = ["#", "but", "not", "yet"];
      if (onlyShows(own)) expect([name, parse([...own, ...blanks(name), ...said]).positional]).toEqual([name, blanks(name)]);
      else if (spec.rest) expect([name, parse([...own, ...blanks(name).slice(1), "x", ...said]).text()]).toEqual([name, "x # but not yet"]);
      else expect([name, message(() => parse([...own, ...blanks(name), ...said]))]).toEqual([name, expect.stringContaining('so nothing was done: "but not yet".')]);
    }
    // The commands that may drop a comment. None of them writes, decides or starts anything.
    expect(Object.keys(SPECS).filter((x) => onlyShows(x.split(" "))).sort()).toEqual(
      ["bench list", "blueprint show", "blueprints", "board", "client audience list", "client callers", "client decisions", "client list", "client sheet", "client status", "doctor", "herdr doctor", "inbox", "logs", "models", "questions", "show", "skills status", "status", "validate", "version", "wait"],
    );
    for (const line of ["doctor --fix", "questions acme/p-01 --asking Q1", "questions acme/p-01 --asking=Q1", "inbox ack x", "inbox snooze x"]) expect([line, onlyShows(line.split(" "))]).toEqual([line, false]);
  });

  test("every comment gw prints pastes back in zsh, on its own command", () => {
    const all = ownComments();
    expect(all.length).toBeGreaterThan(60);
    for (const [key, comment] of all) {
      expect(comment).toMatch(/^[A-Za-z][A-Za-z0-9 ,.:/-]*$/); // nothing a shell reads as its own
      const [name, ...flags] = key.split(/ (?=--)/) as [string, ...string[]];
      // Nothing on a command whose words are kept or that decides a gate.
      expect([key, SPECS[name]!.rest ?? false, ["approve", "reject", "reopen", "accept", "stop"].includes(name)]).toEqual([key, false, false]);
      const args = [...blanks(name), ...flags.flatMap((x) => (SPECS[name]!.boolean?.includes(x.slice(2)) ? [x] : [x, "x"]))];
      const line = (said: string) => [...args, "#", ...said.split(" ")];
      expect([name, comment, withoutOwnComment(name, SPECS[name]!, line(comment))]).toEqual([name, comment, args]);
      // One word more, and it is somebody's.
      expect([name, message(() => parse([...name.split(" "), ...line(`${comment} too`)]))]).toEqual([name, expect.stringContaining(`${comment} too`)]);
      // One flag more or less, and it isn't the command gw prints it with.
      if (!onlyShows(name.split(" "))) expect([name, message(() => parse([...name.split(" "), ...args, "--json", "#", ...comment.split(" ")]))]).not.toEqual([name, ""]);
    }
    expect(canFollow("gw approve acme/p-01 --gate A", "made up on the spot")).toBe(false);
  });

  test("what a step's line says at the terminal is on the list, for every step there is", () => {
    const f = factory("acme");
    const play = loadPlay(f, createPlay(f, "acme", "x", { id: "p-01" }));
    const steps: Record<string, string> = {
      run: "gw run acme/p-01 --detach",
      wait: "gw wait acme/p-01",
      open_tab: "gw herdr open acme/p-01",
      attend: "gw herdr open acme/p-01",
      answer: "gw questions acme/p-01",
      supply_list: "gw client suppression acme x --csv <file>",
      record_todo: "gw todo done acme/p-01 slack --value <x>",
      retry: "gw retry acme/p-01",
      resume: "gw retry acme/p-01",
      pause: "gw pause acme/p-01",
      check: "gw check acme",
      reword: 'gw idea acme "<new ask>"',
      logs: "gw logs acme/p-01",
      login: "gw client login acme",
      approve_gate: "gw approve acme/p-01 --gate A",
      reject_gate: "gw reject acme/p-01 --gate A",
      rule: "gw approve acme/p-01 --gate A",
      accept_or_reopen: "gw accept acme/p-01",
      fix_findings: "gw accept acme/p-01",
      reopen: "gw reopen acme/p-01 --gate A",
    };
    const source = readFileSync(join(import.meta.dir, "../src/cli/views.ts"), "utf8");
    const table = source.slice(source.indexOf("const hint: Record<string, string> = {"), source.indexOf("return { command: forPerson(n.command), hint"));
    const decides = ["approve_gate", "reject_gate", "rule", "accept_or_reopen", "fix_findings", "reopen", "reword"];
    expect([...table.matchAll(/^ {4}(\w+): /gm)].map((m) => m[1]!).sort()).toEqual(Object.keys(steps).filter((x) => !decides.includes(x)).sort());
    for (const at of [{}, { stage: "gate_a", status: "gate" }, { status: "blocked", statusMessage: "clay_session_expired" }, { status: "manual" }] as Partial<typeof play>[])
      for (const [action, command] of Object.entries(steps)) {
        const next = humanNext({ ...play, ...at }, { action, command, needsHuman: true, reason: "" } as Parameters<typeof humanNext>[1])!;
        // A command that decides or keeps words says nothing after it: a # there is always the person's.
        if (/^gw (approve|reject|reopen|accept|idea) /.test(next.command)) expect([action, next.hint]).toEqual([action, undefined]);
        else expect([action, next.hint, canFollow(next.command, next.hint!)]).toEqual([action, next.hint, true]);
      }
    const paused = humanNext({ ...play, stage: "publish", status: "done" }, { action: "resume", command: "gw resume acme/p-01", needsHuman: true, reason: "" })!;
    expect([paused.hint, canFollow(paused.command, paused.hint!)]).toEqual(["still paused: starts it again", true]);
  });

  test("gw itself: nothing changes, a secret after the # isn't shown, and gw's own line runs", () => {
    const f = factory("acme");
    atGateA(f);
    const before = everything(f.root);
    const said = gw(f, pasted("gw approve acme/p-01 --gate A --no-run # but only after Dana signs off"));
    expect([said.code, said.err]).toEqual([2, expect.stringContaining("--comment \"but only after Dana signs off\"")]);
    const secret = gw(f, ["reject", "acme/p-01", "--gate", "A", "--comment", "the password:", "#", PASSWORD, "--json"]);
    expect([secret.code, secret.out, secret.err]).toEqual([2, expect.not.stringContaining(PASSWORD), expect.not.stringContaining(PASSWORD)]);
    expect(secret.err).toContain('--comment "<the same words>"');
    expect(everything(f.root)).toEqual(before);
    expect(gw(f, pasted("gw status acme   # its plays")).code).toBe(0);
    // Its own comment on a command that changes something: the play stops, with only the person's words on record.
    expect(gw(f, pasted("gw stop acme/p-01 --comment 'not now'")).code).toBe(0);
    expect(gw(f, pasted("gw retry acme/p-01   # resumes a stopped play")).err).not.toContain("would be lost");
  });
});

describe("whose Clay workspace it is", () => {
  const client = (id: string, name: string, domain: string | null) => ClientConfig.parse({ schema: "greenware.client/v1", id, name, ...(domain ? { domain } : {}) });

  test("on 924 pairs of names: nothing main asked a person about goes through, but for a workspace with the client's whole name", () => {
    const [looser, stricter]: [string[], string[]] = [[], []];
    for (const [id, name, domain, took] of WORKSPACES_MAIN_TOOK)
      for (const w of WORKSPACES) {
        const takes = workspaceMismatch(client(id, name, domain), w) === null;
        if (takes && !took.includes(w)) looser.push(`${name} in ${w}`);
        if (!takes && took.includes(w)) stricter.push(`${name} in ${w}`);
      }
    expect(WORKSPACES_MAIN_TOOK.length * WORKSPACES.length).toBe(924);
    expect(looser).toEqual(["P&G in P&G", "P&G in PG", "P&G in P&G Workspace", "H&M in H&M Inc", "AB in AB", "3M in 3M", "3M in 3M Clay Team", "X in X", "BP Inc in BP", "Ærø in Ærø"]);
    expect(stricter).toEqual(["IBM in IBM Consulting", "SAP in Sapient", "Sun Day Red in Sunday Times", "One in Oneida", "Big Co in Big Fish"]);
  });

  test("an id or a domain is a short name only when the client's own name is short", () => {
    for (const w of ["US", "US Workspace", "us", "GO"]) {
      expect([w, workspaceMismatch(client("us", "Initech", "go.com"), w)]).toEqual([w, expect.stringContaining("shares no name with Initech")]);
      expect([w, workspaceMismatch(client("us", "U.S.", "go.com"), w)]).toEqual([w, null]);
    }
    expect(workspaceMismatch(client("us", "Initech", "go.com"), "Initech EU")).toBeNull();
  });

  test("every place that asks: the pin, the login, the checklist, a play's start and gw doctor", () => {
    const f = factory("acme");
    addClient(f, { id: "pg", name: "P&G", domain: "pg.com" });
    const yaml = join(clientDir(f, "pg"), "client.yaml");
    const other = { GW_TWIN_WORKSPACE_NAME: "G Street Agency" };
    const before = readFileSync(yaml, "utf8");
    for (const args of [["client", "pin", "pg"], ["client", "login", "pg"]]) {
      const r = gw(f, args, other);
      expect([args, r.code, r.err]).toEqual([args, 1, expect.stringContaining("Not pinned: ")]);
      expect(r.err).toContain('P&G is too short a name to know its workspace by unless the names are the same, and this one is "G Street Agency"');
    }
    expect(readFileSync(yaml, "utf8")).toBe(before);
    // Pinned by an earlier gw, and confirmed by nobody.
    writeFileSync(yaml, before.replace("clayWorkspaceId: null", 'clayWorkspaceId: ws_9\nclayWorkspaceName: "G Street Agency"'));
    expect(workspaceDoubt(loadClient(f, "pg"))).not.toBeNull();
    expect(message(() => createPlay(f, "pg", "x"))).toContain("nobody has confirmed it");
    expect(listPlays(f)).toEqual([]);
    expect(clientReadiness(f, "pg").items.find((i) => i.key === "login")).toMatchObject({ state: "pending", next: "gw client login pg" });
    expect(gw(f, ["doctor"], other).out).toContain("G Street Agency");
    // Its own workspace, by its whole name, needs nobody.
    writeFileSync(yaml, before);
    const saved = process.env.GW_TWIN_WORKSPACE_NAME;
    process.env.GW_TWIN_WORKSPACE_NAME = "P&G";
    try {
      expect(pinWorkspace(f, "pg").workspace.name).toBe("P&G");
    } finally {
      if (saved === undefined) delete process.env.GW_TWIN_WORKSPACE_NAME;
      else process.env.GW_TWIN_WORKSPACE_NAME = saved;
    }
  });
});

describe("a held play's move, killed after each of its writes", () => {
  const held: PlayRef = { client: "acme", id: "held-01" };
  const FINISH = "gw idea globex --from acme/held-01";
  const start = () => {
    const f = factory("acme", "globex", "initech");
    createPlay(f, "acme", "lookalikes of Globex", { id: held.id, namesClients: [{ id: "globex", name: "Globex" }] });
    return f;
  };
  /** Runs `run` until it has written `left` files or lines in a play, then lets nothing more through. Returns how many it wrote. */
  const killedAfter = (left: number, run: () => unknown): number => {
    let wrote = 0;
    const write = (real: (...a: unknown[]) => void, path: number) => (...a: unknown[]) => {
      const inPlay = /\/plays\//.test(String(a[path])) && !/\/\.greenware\//.test(String(a[path]));
      if (inPlay && wrote >= left) throw new Error("killed");
      real(...a);
      if (inPlay) wrote++;
    };
    const [append, rename] = [write(fs.appendFileSync as never, 0), write(fs.renameSync as never, 1)]; // every write under plays/ is one or the other
    const spies = [spyOn(fs, "appendFileSync").mockImplementation(append as never), spyOn(fs, "renameSync").mockImplementation(rename as never)];
    try {
      run();
    } catch (e) {
      if ((e as Error).message !== "killed") throw e;
    } finally {
      for (const s of spies) s.mockRestore();
    }
    return wrote;
  };
  const plays = (f: Factory) => listPlays(f).map((p) => [p.client, p.status, p.idea]).sort();
  const moved = [["acme", "stopped", "lookalikes of Globex"], ["globex", "ready", "lookalikes of Globex"]];
  const canRun = (f: Factory) => listPlays(f).filter((p) => p.status === "ready").map(refString);
  const WRITES = 10;
  /** The new play is on disk after its second write, and may run after the ninth; the last is only the event that says so. */
  const [MADE, LET_GO] = [2, 9];

  test("rejecting a held play names the commands that start it, never a retry (ORCHID-775)", () => {
    const f = start();
    const reject = () => decideGate(f, held, { gate: "A", decision: "rejected", comment: "Only EMEA" });
    expect(reject).toThrow("It waits for you to say which client it is for, and hasn't started: gw show acme/held-01 has the commands");
    expect(reject).not.toThrow(/gw (retry|run|stop) /);
    expect(isHeld(loadPlay(f, held))).toBe(true);
  });

  test("the new play may run only once the old one is stopped: the last thing the move saves", () => {
    for (let n = 0; n <= WRITES; n++) {
      const f = start();
      expect(killedAfter(n, () => moveHeld(f, held, "globex"))).toBe(n);
      expect([n, listPlays(f).length, canRun(f).length, isHeld(loadPlay(f, held))]).toEqual([n, n < MADE ? 1 : 2, n < LET_GO ? 0 : 1, n < 7]);
    }
    const f = start();
    expect(killedAfter(Infinity, () => moveHeld(f, held, "globex"))).toBe(WRITES);
    expect(plays(f)).toEqual(moved);
    expect(unfinishedMove(f, loadPlay(f, held))).toBeNull();
  });

  test("while it is unfinished, everything that shows either play has only the command that finishes it", () => {
    for (let n = MADE; n < LET_GO; n++) {
      const f = start();
      killedAfter(n, () => moveHeld(f, held, "globex"));
      for (const ref of [held, listPlays(f, "globex")[0]!]) {
        const now = loadPlay(f, ref);
        const shown = [nextStep(f, now), settleLines(heldPlay(f, now)), waysOn(heldPlay(f, now)), nowLines(f, now), heldPlays(f), playItems(f, now), renderPlay(f, now, { color: false, width: 100, height: 40 })];
        for (const x of shown.slice(0, 4)) expect([n, JSON.stringify(x)]).toEqual([n, expect.stringContaining(FINISH)]);
        expect([n, JSON.stringify(shown)]).toEqual([n, expect.not.stringMatching(/gw (run|retry) /)]);
      }
    }
  });

  const DROP = 'gw stop acme/held-01 --comment "<why>"';
  const cutOff = `The move of acme/held-01 to globex/lookalikes-of-globex-01 was cut short, and neither play can start until it is finished.\nnext: ${FINISH}\n  or, to drop the idea: ${DROP}`;
  /** What each command says while the move is unfinished: "" goes through. */
  const then: Record<string, [run: (f: Factory) => unknown, says: string | RegExp]> = {
    "the same move": [(f) => moveHeld(f, held, "globex"), ""],
    "a move to another client": [(f) => moveHeld(f, held, "initech"), cutOff],
    "the same move with another --id": [(f) => moveHeld(f, held, "globex", { id: "g-9" }), cutOff],
    "gw run": [(f) => releaseHold(f, held), cutOff],
    "gw run of the new play": [(f) => releaseHold(f, listPlays(f, "globex")[0]!), cutOff],
    "a move of the new play": [(f) => moveHeld(f, listPlays(f, "globex")[0]!, "initech"), cutOff],
    "a move of the new play to where it is": [(f) => moveHeld(f, listPlays(f, "globex")[0]!, "globex"), cutOff],
    "gw retry": [(f) => resetForRetry(f, held), cutOff],
    "gw retry --from": [(f) => resetForRetry(f, held, "decompose"), cutOff],
    "gw stop": [(f) => stopPlay(f, held, { comment: "never mind this" }), ""],
    "gw stop of the new play": [(f) => stopPlay(f, listPlays(f, "globex")[0]!, { comment: "never mind this" }), ""],
    "gw retire": [(f) => retirePlay(f, held, true), /^$|Stop this play with gw stop/],
    "its client removed": [(f) => fs.rmSync(join(f.root, "plays", "acme"), { recursive: true }), ""],
    "stop, retry, a move to another client": [(f) => (stopPlay(f, held, { comment: "never mind this" }), resetForRetry(f, held), moveHeld(f, held, "initech")), ""],
  };
  for (const [name, [run, says]] of Object.entries(then))
    test(`then ${name}: never two plays that can run, and none that was dropped`, () => {
      for (let n = 1; n <= WRITES; n++) {
        const f = start();
        killedAfter(n, () => moveHeld(f, held, "globex"));
        const said = message(() => run(f));
        const unfinished = n >= MADE && n < LET_GO;
        if (unfinished) expect([n, said]).toEqual([n, typeof says === "string" ? says : expect.stringMatching(says)]);
        // Then a person names each play there is, and gw run starts the rest. After a finished move, naming the old one again is a new choice.
        if (n < LET_GO) for (const p of listPlays(f)) message(() => releaseHold(f, p));
        const running = canRun(f);
        expect([n, running.length <= 1]).toEqual([n, true]);
        if (!unfinished) continue;
        if (/^gw (stop|retire)$|removed/.test(name)) expect([n, running]).toEqual([n, []]);
        if (name === "gw stop") expect([n, listPlays(f).map((p) => p.status)]).toEqual([n, ["stopped", "stopped"]]);
        if (name.startsWith("stop, retry")) expect([n, running]).toEqual([n, ["initech/lookalikes-of-globex-01"]]);
        if (says === cutOff) {
          expect([n, running]).toEqual([n, []]);
          moveHeld(f, held, "globex"); // what it printed
        }
        if (says === cutOff || name === "the same move") {
          expect([n, plays(f)]).toEqual([n, moved]);
          expect(readEvents(f, listPlays(f, "globex")[0]!).filter((e) => e.type === "play.created").map((e) => e.data.movedFrom)).toEqual(["acme/held-01"]);
          expect(isHeld(resetForRetry(f, held))).toBe(true); // finished: a retry holds the old play again, as it was
        }
      }
    });

  test("a new play left behind can only be dropped, and says so", () => {
    for (const leave of [(f: Factory) => retirePlay(f, held, true), (f: Factory) => fs.rmSync(join(f.root, "plays", "acme"), { recursive: true })]) {
      const f = start();
      killedAfter(8, () => moveHeld(f, held, "globex"));
      leave(f);
      const copy = listPlays(f, "globex")[0]!;
      const drop = `gw stop ${refString(copy)} --comment "Its move was dropped"`;
      expect(nextStep(f, copy)).toMatchObject({ command: drop, reason: "its move from acme/held-01 was cut short, and acme/held-01 no longer waits for it: drop it" });
      for (const shown of [nowLines(f, copy), playItems(f, copy), heldPlays(f)]) expect(JSON.stringify(shown)).toContain(JSON.stringify(drop).slice(1, -1));
      for (const start of [() => releaseHold(f, copy), () => moveHeld(f, copy, "initech"), () => resetForRetry(f, copy)])
        expect(message(start)).toBe(`The move of acme/held-01 to ${refString(copy)} was cut short, and acme/held-01 no longer waits for it, so ${refString(copy)} can't start.\nnext: ${drop}`);
      expect(gw(f, pasted(drop)).code).toBe(0);
      expect(loadPlay(f, copy).status).toBe("stopped");
    }
  });

  test("the client it goes to is damaged: what is wrong, and a command that still works", () => {
    const f = start();
    killedAfter(4, () => moveHeld(f, held, "globex"));
    const home = join(f.root, "clients", "globex");
    const yaml = readFileSync(join(home, "client.yaml"), "utf8");
    // Only its client.yaml is gone: finishing says so, and works once it is back.
    fs.rmSync(join(home, "client.yaml"));
    expect(message(() => releaseHold(f, held))).toBe(cutOff);
    expect(gw(f, FINISH.split(" ").slice(1)).err).toContain("clients/globex/client.yaml is missing, though the rest of the client is there. Restore it from git");
    writeFileSync(join(home, "client.yaml"), yaml);
    // The client's whole folder is gone and its play is still there: the idea can be dropped.
    fs.rmSync(home, { recursive: true });
    expect(message(() => releaseHold(f, held))).toBe(cutOff);
    const dropped = gw(f, ["stop", "acme/held-01", "--comment", "never mind this"]);
    expect([dropped.code, listPlays(f).map((p) => p.status)]).toEqual([0, ["stopped", "stopped"]]);
  });

  test("dropped and brought back after the old play went elsewhere: it still can't start", () => {
    const f = start();
    killedAfter(4, () => moveHeld(f, held, "globex"));
    const copy = listPlays(f, "globex")[0]!;
    stopPlay(f, held, { comment: "never mind this" });
    resetForRetry(f, held);
    moveHeld(f, held, "initech");
    expect(isHeld(resetForRetry(f, copy))).toBe(true);
    expect(message(() => releaseHold(f, copy))).toContain("no longer waits for it, so globex/");
    expect(message(() => moveHeld(f, held, "globex"))).toContain("Moved to initech/");
    expect(canRun(f)).toEqual(["initech/lookalikes-of-globex-01"]);
  });

  test("dropped while the move is being made: it says what the new play is, not that it was created", () => {
    const f = start();
    const real = fs.appendFileSync;
    const spy = spyOn(fs, "appendFileSync").mockImplementation(((path: string, text: string) => {
      real(path, text);
      if (path.includes("/acme/") && text.includes('"status.changed"')) {
        const copy = listPlays(f, "globex")[0]!;
        savePlay(f, { ...copy, status: "stopped", statusMessage: "Stopped by sam: no" });
      }
    }) as never);
    try {
      expect(message(() => moveHeld(f, held, "globex", { id: "g-1" }))).toBe("globex/g-1 is stopped already, so nothing was started.\nnext: gw show globex/g-1");
    } finally {
      spy.mockRestore();
    }
    expect(canRun(f)).toEqual([]);
  });

  test("a finished move is never picked up again: a new one makes a new play, with the --id it is given", () => {
    const f = start();
    const first = moveHeld(f, held, "globex", { id: "g-1" });
    stopPlay(f, first, { comment: "not this quarter" });
    savePlay(f, { ...loadPlay(f, first), status: "retired" });
    expect(message(() => moveHeld(f, held, "globex"))).toMatch(/^--from takes a play that waits .* and acme\/held-01 isn't one \(Stopped by .*: Moved to globex\/g-1\), so nothing was started\.\nnext: gw show acme\/held-01$/);
    for (const [to, id] of [["globex", "g-2"], ["initech", "i-1"], ["globex", "g-3"]] as const) {
      resetForRetry(f, held);
      expect(refString(moveHeld(f, held, to, { id }))).toBe(`${to}/${id}`);
      expect(loadPlay(f, held).status).toBe("stopped");
    }
    expect(listPlays(f).map((p) => `${refString(p)} ${p.status}`).sort()).toEqual(["acme/held-01 stopped", "globex/g-1 retired", "globex/g-2 ready", "globex/g-3 ready", "initech/i-1 ready"]);
  });

  test("gw itself: show, run, retry and --from without a client all give the finishing command, and nothing starts", () => {
    const f = start();
    killedAfter(6, () => moveHeld(f, held, "globex"));
    const show = gw(f, ["show", "acme/held-01"]);
    expect([show.code, show.out]).toEqual([0, expect.stringContaining(`finish it: ${FINISH}`)]);
    expect(show.out).not.toMatch(/hasn't started|gw run|gw retry/);
    expect(gw(f, ["show", "acme/held-01", "--json"]).out).not.toMatch(/gw run |gw retry /);
    const before = everything(f.root);
    for (const args of [["run", "acme/held-01"], ["retry", "acme/held-01"], ["idea", "--from", "acme/held-01"]]) {
      const r = gw(f, args);
      expect([args, r.code, r.err]).toEqual([args, 1, expect.stringContaining(`next: ${FINISH}`)]);
    }
    expect(everything(f.root)).toEqual(before);
    expect(gw(f, [...FINISH.split(" ").slice(1), "--no-run"]).code).toBe(0);
    expect(plays(f)).toEqual(moved);
    // gw stop drops both, and names both.
    for (const json of [false, true]) {
      const g = start();
      killedAfter(6, () => moveHeld(g, held, "globex"));
      const r = gw(g, ["stop", "acme/held-01", "--comment", "never mind this", ...(json ? ["--json"] : [])]);
      expect(r.code).toBe(0);
      if (json) expect(JSON.parse(r.out)).toMatchObject({ ref: "acme/held-01", alsoStopped: "globex/lookalikes-of-globex-01" });
      else expect(r.out).toMatch(/Stopped acme\/held-01[^]*Stopped globex\/lookalikes-of-globex-01/);
      expect(gw(g, ["run"]).code).toBe(0);
      expect(listPlays(g).map((p) => [p.status, p.attempts.length])).toEqual([["stopped", 0], ["stopped", 0]]);
    }
  });
});

test("a corrected command pasted as it is: the words left out can't be sent, and a question keeps its id", () => {
  expect(gwCommand(["answer", "acme/p-01", "Q12", "password:", PASSWORD])).toBe('gw answer acme/p-01 Q12 "<the same words>"');
  expect(hideSecrets(["approve", "acme/p-01", "--gate", "B", "--comment", `password: ${PASSWORD}`])).toEqual(["approve", "acme/p-01", "--gate", "B", "--comment", null]);
  const f = factory("acme");
  const ref = atGateA(f);
  const before = everything(f.root);
  for (const comment of ["<the same words>", "…", " ... "]) {
    expect(message(() => createPlay(f, "acme", comment))).toBe(`${comment.trim()} is a blank to fill in, not an idea, so nothing was started.\nnext: gw idea acme "<raw idea>"`);
    const told = "must be real text, so nothing was recorded";
    expect(message(() => decideGate(f, ref, { gate: "A", decision: "approved", comment }))).toContain(told);
    expect(message(() => decideGate(f, ref, { gate: "A", decision: "rejected", comment }))).toContain(told);
    expect(message(() => decideGate(f, ref, { gate: "A", decision: "approved", waiveGold: comment }))).toContain(told);
    expect(message(() => reopenGate(f, ref, { gate: "A", comment }))).not.toBe("");
    expect(message(() => answerQuestion(f, ref, "Q1", comment))).not.toBe("");
  }
  expect(everything(f.root)).toEqual(before);
});

test("a blank in any quotes is a blank, and somebody's own <50 people> is not (ORCHID-757)", () => {
  for (const blank of ["<why>", "“<why>”", "„<your answer>“", "«<the same words>»", "‘<why>’", '"<why>"', "“…”", " <…> ", "“ <the same words> ”"]) expect([blank, isPlaceholder(blank)]).toEqual([blank, true]);
  for (const words of ["<50 people>", "“<50 people>”", "<$5k a year>", "<10% of revenue>", "<why> not", "a <b> c"]) expect([words, isPlaceholder(words)]).toEqual([words, false]);
  const f = factory("acme");
  const refused = (...args: string[]) => gw(f, args);
  // As a chat app pastes it, the shell splits it at its spaces.
  for (const args of [["idea", "acme", "“<the", "same", "words>”"], ["idea", "acme", "lookalikes", "“<the", "same", "words>”"], ["idea", "acme", "lookalikes “<the same words>”"]]) {
    const r = refused(...args, "--no-run");
    expect([args, r.code, r.err]).toEqual([args, 1, expect.stringContaining("so nothing was")]);
  }
  expect(listPlays(f)).toEqual([]);
  expect(refused("idea", "acme", "<50 people>", "--no-run").code).toBe(0);
  expect(refused("idea", "acme", "companies with", "<50 people>", "--no-run").code).toBe(0);
  expect(listPlays(f).map((p) => p.idea).sort()).toEqual(["<50 people>", "companies with <50 people>"]);
});

test("a merge tag in curly quotes is the person's own; a blank gw printed, or one the shell split, isn't (ORCHID-757)", async () => {
  const ref = { client: "acme", id: "p-01" };
  const f = factory("acme");
  createPlay(f, "acme", "lookalikes off closed-won", { id: "p-01" });
  await advance(f, ref, { runner: new ScriptedRunner("lookalikes") });
  const greet = "Greet leads with “<First name>” in the email";
  for (const words of [greet, "Subject: “<First name>”, quick one", "“<First name>”, saw “<Company>” is hiring", "Hi «<Vorname>» and „<Name>“"]) {
    expect([words, gw(f, ["idea", "acme", words, "--no-run"]).code]).toEqual([words, 0]);
    expect(listPlays(f).map((p) => p.idea)).toContain(words);
  }
  const Q = loadQuestions(f, ref)!.questions.find((q) => q.status === "open")!.id;
  expect(gw(f, ["answer", "acme/p-01", Q, greet, "--no-run"]).code).toBe(0);
  expect(loadQuestions(f, ref)!.questions.find((q) => q.id === Q)!.answer).toBe(greet);
  expect(gw(f, ["client", "decide", "acme", "outreach.greeting", greet]).code).toBe(0);
  expect(gw(f, ["client", "standard", "acme", "outreach.greeting", "--rule", "Opening: “<First name>”, never a title"]).code).toBe(0);
  expect(gw(f, ["stop", "acme/p-01", "--comment", "Their greeting: “<First name>”"]).code).toBe(0);
  const before = everything(f.root);
  const blanks = [["idea", "acme", "lookalikes “<the same words>”"], ["idea", "acme", "greet", "“<First", "name>”", "today"], ["idea", "acme", "“<raw idea>”"], ["client", "decide", "acme", "outreach.tool", "“<tool>”"],
    ["client", "decide", "acme", "outreach.tool", "Outreach", "--note", "it is “<the same words>”"], ["stop", "acme/p-01", "--comment", "Q1: “<your answer>”"], ["stop", "acme/p-01", "--comment", "Q1: <your answer>"]];
  for (const args of blanks) {
    const r = gw(f, args);
    expect([args, r.code, r.err]).toEqual([args, 1, expect.stringContaining("so nothing was")]);
  }
  expect(everything(f.root)).toEqual(before);
});

test("what people write about emails with merge tags in them is never taken for a blank (ORCHID-757)", () => {
  const rejecting = (text: string) => parseCommand("reject", ["acme/p-01", "--gate", "A", "--comment", text], (sub) => new UsageError(String(sub)));
  const words = [
    "In email 1: “<First name>, saw your post” is too casual, make it formal",
    "Only the US. Email 2: <First name>, then the offer",
    "Email 2: <First name>",
    "Step 3 opens with: “<First name>”",
    "1: <First name>, congrats on the round\n2: <First name>, one more thing",
    "Subject lines:\n1: <First name>\n2: <Company>",
    "Subject 1: “<Company>”; subject 2: “<Company> + Acme”",
    "E1: <First name>; E2: no name at all",
    "Email 1 = <First name>, no title",
    "Email 3: “<First Name>” should be “<Last name>”",
    "The P.S. in email 4: <Sender name>. Drop it",
    "Use <Company> once. In email 2: <Company>, <Industry> reads like a robot",
    "Touch 2: “Hi <First name>”",
    "D1: “<First name>, quick question” is the opener I want",
    "Q1: they said “<First name>” works",
    "Opening for DACH: “Hallo <Vorname>”; for France: “Bonjour <Prénom>”",
    "Email 1: {{first_name}}, not {First Name}",
    "Email 1: [First name], email 2: <First name>",
    "Variant B2: <First name>, saw <Company> is hiring",
    "LinkedIn note 1: <First name>. Under 200 characters",
    "Greeting: <First name>",
    "2: “<First name>” sounds like a mail merge, cut it",
    "Row 12: <no company name>",
    "Voicemail 1: <First name>, this is Dana",
    "Reply 1: “<First name>, thanks”, and stop the sequence",
  ];
  for (const text of words) {
    expect([text, numberedBlank(text)]).toEqual([text, undefined]);
    expect(() => rejectPlaceholderAnswers(text)).not.toThrow();
    expect(() => rejecting(text).refuseBlanks()).not.toThrow();
  }
  for (const text of ["D1: “<your ruling>”", "Only the US, D2: <your ruling>", "Only the US\n**Q3**: “<call>”", "1: yes; 2: “<your answer>”", "Qn: <their answer>", "Q1: <their answer>", "Only the US\nD2: <the cap>"]) {
    expect([text, numberedBlank(text)]).toEqual([text, expect.stringContaining("<")]);
    expect(() => rejecting(text).refuseBlanks()).toThrow("must be real text");
  }
  // An email schedule: what the message says to do is taken. gw's own blank is only ever filled in.
  const schedule = "The schedule is off:\nD1: <First name>";
  expect(() => rejecting(schedule).refuseBlanks()).toThrow(/Replace <First name> with .*, or add words after it\./);
  expect(() => rejectPlaceholderAnswers(schedule)).toThrow("or add words after it");
  expect(() => rejecting(`${schedule}, then the offer`).refuseBlanks()).not.toThrow();
  expect(message(() => rejecting("D1: “<your ruling>”").refuseBlanks())).not.toContain("add words after it");
});

test("every blank gw's help shows is one it knows when it comes back", () => {
  const help = readFileSync(join(import.meta.dir, "../src/cli/main.ts"), "utf8").split("const HELP = ")[1]!.split("`;")[0]!;
  const shown = [...new Set([...help.matchAll(/<[^<>\n]+>/g)].map((m) => m[0]))];
  expect(shown.length).toBeGreaterThan(20);
  expect(shown.filter((x) => !isPlaceholder(x))).toEqual([]);
});

test("a Clay login behind a link that ends inside the factory: refused, and gw doctor finds one set by hand", () => {
  const f = factory("acme");
  const out = (name: string) => join(f.root, "..", name);
  mkdirSync(join(f.root, "plays", "logins"), { recursive: true });
  mkdirSync(out("elsewhere"));
  symlinkSync(join(f.root, "plays", "logins"), out("login"));
  symlinkSync("login", out("link-to-link"));
  symlinkSync(join(f.root, "plays", "not-yet"), out("dangling"));
  symlinkSync(out("elsewhere"), out("away"));
  symlinkSync(out("loop"), out("loop"));
  const leads: [string, string][] = [[out("login"), "plays/logins/"], [join(out("login"), "acme"), "plays/logins/acme/"], [out("link-to-link"), "plays/logins/"], [out("dangling"), "plays/not-yet/"]];
  for (const [home, where] of leads) {
    const said = message(() => addClient(f, { id: "globex", domain: "globex.com", clayConfigHome: home }));
    expect([home, said]).toEqual([home, expect.stringContaining(`Clay login in ${where} in the factory, where git would commit it`)]);
    expect(existsSync(join(f.root, "clients", "globex"))).toBe(false);
  }
  // A link to somewhere else is fine, and one that leads to itself is only a name.
  addClient(f, { id: "globex", domain: "globex.com", clayConfigHome: out("away") });
  addClient(f, { id: "hooli", domain: "hooli.com", clayConfigHome: out("loop") });
  Bun.spawnSync(["git", "init", "-q"], { cwd: f.root });
  expect(ignoreLinesCheck(f)).toBeNull();
  const yaml = join(clientDir(f, "acme"), "client.yaml");
  writeFileSync(yaml, readFileSync(yaml, "utf8").replace(/clayConfigHome: .*/, `clayConfigHome: ${out("login")}`));
  expect(ignoreLinesCheck(f)).toMatchObject({ ok: false, detail: expect.stringContaining("plays/logins/") });
});

/** Runs gw's own main.ts for each command, one after another in one process: a process for each would take minutes. What each printed. */
function each(f: Factory, all: string[][]): [out: string[], err: string[]] {
  const driver = join(f.root, "..", "each.ts");
  const main = JSON.stringify(join(import.meta.dir, "../src/cli/main.ts"));
  writeFileSync(driver, `
    const { log, error } = console;
    for (const [i, args] of JSON.parse(process.env.EACH).entries()) {
      Object.assign(console, { log, error });
      process.argv = ["bun", "gw", ...args];
      await new Promise((done) => {
        process.exit = done;
        void import(${main} + "?" + i);
      });
      for (const out of [process.stdout, process.stderr]) out.write("@@");
    }
  `);
  const r = Bun.spawnSync(["bun", driver], { stdin: "ignore", env: envOf(f, { EACH: JSON.stringify(all) }) });
  const [out, err] = [r.stdout, r.stderr].map((x) => x.toString().split("@@"));
  expect([out!.length, err!.length]).toEqual([all.length + 1, all.length + 1]);
  return [out!, err!];
}

test("every corrected command gw can print, pasted unchanged: nothing is created, approved or recorded", () => {
  const f = factory("acme", "globex");
  atGateA(f);
  createPlay(f, "acme", "route demos", { id: "p-02" });
  createPlay(f, "acme", "lookalikes of Globex", { id: "p-03", namesClients: [{ id: "globex", name: "Globex" }] });
  const before = everything(f.root);
  const typed: string[][] = [];
  for (const [name, spec] of Object.entries(SPECS)) {
    const words = [...(spec.value ?? []), ...(spec.repeatable ?? [])];
    // Every command that takes a person's words, with a secret in each place for them, whole and in two arguments, and words after a #.
    if (!spec.rest && !words.some((x) => PROSE.has(x))) continue;
    if (/^(herdr|skills|bench|init)/.test(name)) continue;
    const at = spec.positionals.map((p) => (/play/.test(p) ? "acme/p-01" : /^<(id|client)>$/.test(p) ? "acme" : p === "<Qn>" ? "Q1" : p === "<happened|did-not-happen>" ? "happened" : /^[A-Z]|key|name/.test(p) ? "outreach.sequencer" : "x"));
    const own = name === "inbox" ? ["inbox", "ack", "waiting:acme/p-03"] : [...name.split(" "), ...(spec.rest ? at.slice(0, -1) : at)];
    const gate = spec.value?.includes("gate") ? ["--gate", "A"] : [];
    const given = [[`password: ${PASSWORD}`], ["password:", PASSWORD], ["password: #", PASSWORD], [`the key is ${KEY}`]];
    if (spec.rest) for (const w of given) typed.push([...own, ...w], [...own, "lookalikes", ...w], [...own.slice(0, -1), `${own.at(-1)}x`, ...w]);
    for (const flag of words.filter((x) => PROSE.has(x))) {
      const rest = spec.rest ? ["x"] : [];
      typed.push([...own, ...rest, ...gate, `--${flag}`, `password: ${PASSWORD}`], [...own, ...rest, ...gate, `--${flag}`, "the password:", "#", PASSWORD], [...own, ...rest, ...gate, `--${flag}=password: ${PASSWORD}`]);
      if (spec.boolean?.includes("not-a-secret")) typed.push([...own, ...rest, ...gate, `--${flag}`, `the key is ${KEY}`, "--not-a-secret"]);
    }
    if (gate.length) typed.push([...own, ...gate, "#", "password:", PASSWORD]);
  }
  typed.push(["idea", "acmee", "password:", PASSWORD], ["idea", `acme: password: ${PASSWORD}`], ["idea", "acme", "x", "--id", KEY.toLowerCase()], ["idea", "for", "acme", "password", PASSWORD]);
  // A command gw doesn't have, corrected to the one it does.
  typed.push(["new", "acme", `password: ${PASSWORD}`], ["idae", "acme", "lookalikes", `password: ${PASSWORD}`], ["aprove", "acme/p-01", "--gate", "A", "--comment", `password: ${PASSWORD}`], ["client", "decied", "acme", "outreach.sequencer", `password: ${PASSWORD}`]);
  const changed = () => {
    const now = everything(f.root);
    return [...new Set([...Object.keys(before), ...Object.keys(now)])].filter((x) => before[x] !== now[x]);
  };
  const [, refused] = each(f, typed);
  expect(changed()).toEqual([]);
  const printed = new Set(refused.flatMap((said) => [...said.matchAll(/(?:^|: |→ )(gw [a-z].*)$/gm)].map((m) => m[1]!)));
  const corrected = [...printed].filter((line) => !/^gw (show|status|help|client (add|status|list)|init) /.test(line));
  expect(corrected).toContain('gw idea acme "<the same words>"');
  expect(corrected.length).toBeGreaterThan(25);
  // And the next steps with a blank that gw prints for words nothing else looks at.
  corrected.push('gw client decide acme outreach.sequencer "<tool>"', 'gw client decide acme outreach.sequencer Outreach --note "<the same words>"', 'gw client standard acme customer.definition --rule "…"');
  const [ran] = each(f, corrected.map(pasted));
  expect(ran).toHaveLength(corrected.length + 1);
  expect(changed()).toEqual([]);
}, 300_000);

test("a secret in an id, a gate, a stage, a play or any other argument of any command: never shown back", () => {
  const f = factory("acme");
  atGateA(f);
  const commands: string[][] = [
    ["idea", "acme", "the password is", "--id", PASSWORD],
    ["idea", "acme", "--id", "password:", PASSWORD],
    ["idea", "acme", "more lookalikes", "--no-run", "--id", KEY.toLowerCase()], // a valid id, and a folder's name
    ["approve", "acme/p-01", "--comment", "the password is", "--gate", PASSWORD],
    ["reject", "acme/p-01", "--gate", PASSWORD, "--comment", "the password is"],
    ["client", "add", `password: ${PASSWORD}`],
    ["client", "callers", "acme", `password: ${PASSWORD}`],
    ["client", "callers", "acme", `password:${PASSWORD}`],
    ["idea", "acme", "password: #", PASSWORD, "--gate", "A"],
    ["client", "add", KEY.toLowerCase()],
  ];
  const opensOrInstalls = new Set(["demo", "start", "update", "upgrade", "board", "watch", "init"]);
  for (const [name, spec] of Object.entries(SPECS)) {
    if (opensOrInstalls.has(name) || /^(herdr|skills|bench) /.test(name)) continue;
    const real = spec.positionals.map((p) => (/play/.test(p) ? "acme/p-01" : /^<(id|client)>$/.test(p) ? "acme" : p === "<Qn>" ? "Q1" : "x"));
    for (const i of real.keys()) commands.push([...name.split(" "), ...real.slice(0, i), KEY, ...real.slice(i + 1)]);
    for (const flag of [...(spec.value ?? []), ...(spec.int ?? []), ...(spec.repeatable ?? [])]) commands.push([...name.split(" "), ...real, `--${flag}`, KEY]);
  }
  const all = commands.map((c) => [...c, ...(commandOf(c)!.spec.boolean?.includes("json") ? ["--json"] : [])]); // stderr has the same line
  const [out, err] = each(f, all);
  const secrets = [KEY, KEY.toLowerCase(), PASSWORD, PASSWORD.toLowerCase().slice(0, -1)];
  expect(all.flatMap((args, i) => (secrets.some((s) => `${out![i]}${err![i]}`.includes(s)) ? [[args.join(" "), out![i], err![i]]] : []))).toEqual([]);
  // clients/acme/ledger.jsonl, which git ignores, records each call to Clay as it was made (`--audience <id>`).
  for (const [path, text] of Object.entries(everything(f.root)).filter(([x]) => !x.endsWith("ledger.jsonl"))) expect([path, secrets.some((s) => path.includes(s) || text.includes(s))]).toEqual([path, false]);
}, 300_000);
