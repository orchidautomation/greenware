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
import { moveHeld, resetForRetry, stopPlay } from "../src/core/engine.ts";
import { addClient, clientDir, type Factory, initFactory, loadClient } from "../src/core/factory.ts";
import { decideGate, reopenGate } from "../src/core/gates.ts";
import { heldPlay, heldPlays, isHeld, releaseHold, settleLines, unfinishedMove, waysOn } from "../src/core/hold.ts";
import { playItems } from "../src/core/inbox.ts";
import { nextStep } from "../src/core/next.ts";
import { pinWorkspace, workspaceDoubt, workspaceMismatch } from "../src/core/onboard.ts";
import { createPlay, listPlays, loadPlay, type PlayRef, playDir, readEvents, refString, savePlay } from "../src/core/play.ts";
import { answerQuestion } from "../src/core/questions.ts";
import { clientReadiness } from "../src/core/readiness.ts";
import { ClientConfig } from "../src/core/schemas.ts";
import { hideSecrets } from "../src/core/secrets.ts";
import { renderPlay } from "../src/herdr/watch.ts";
import { nowLines } from "../src/tui/now.ts";
import { WORKSPACES, WORKSPACES_MAIN_TOOK } from "./workspace-names.ts";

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
      // Nowhere to keep them: no command, because an agent would run it without them.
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
      ["bench list", "blueprint show", "blueprints", "board", "client audience list", "client callers", "client decisions", "client list", "client status", "doctor", "herdr doctor", "inbox", "logs", "models", "questions", "show", "skills status", "status", "version", "wait"],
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
  const WRITES = 9;

  test("the whole move is nine writes, and the last one is what finishes it", () => {
    const f = start();
    expect(killedAfter(Infinity, () => moveHeld(f, held, "globex"))).toBe(WRITES);
    expect(plays(f)).toEqual(moved);
    expect(readEvents(f, held).at(-1)).toMatchObject({ type: "status.changed", data: { to: "stopped" } });
    expect(unfinishedMove(f, loadPlay(f, held))).toBeNull();
  });

  const then: Record<string, (f: Factory) => unknown> = {
    "the same move": (f) => moveHeld(f, held, "globex"),
    "a move to another client": (f) => moveHeld(f, held, "initech"),
    "the same move with another --id": (f) => moveHeld(f, held, "globex", { id: "g-9" }),
    "gw run": (f) => releaseHold(f, held),
    "gw retry": (f) => resetForRetry(f, held),
    "gw retry --from": (f) => resetForRetry(f, held, "decompose"),
  };
  for (const [name, run] of Object.entries(then))
    test(`then ${name}: exactly one play can run`, () => {
      for (let n = 1; n < WRITES; n++) {
        const f = start();
        expect(killedAfter(n, () => moveHeld(f, held, "globex"))).toBe(n);
        const begun = unfinishedMove(f, loadPlay(f, held))!;
        // Everything that shows the play has only the command that finishes the move.
        const now = loadPlay(f, held);
        const shown = [nextStep(f, now), settleLines(heldPlay(f, now)), waysOn(heldPlay(f, now)), nowLines(f, now), heldPlays(f), playItems(f, now), renderPlay(f, now, { color: false, width: 100, height: 40 })];
        for (const x of shown.slice(0, 4)) expect([n, JSON.stringify(x)]).toEqual([n, expect.stringContaining(FINISH)]);
        expect([n, JSON.stringify(shown)]).toEqual([n, expect.not.stringMatching(/gw (run|retry) /)]);
        const said = message(() => run(f));
        if (name === "the same move") expect([n, said]).toEqual([n, ""]);
        else {
          expect([n, said]).toEqual([n, `The move of acme/held-01 to ${refString(begun.to)} was cut short; only finishing it goes on.\nnext: ${FINISH}`]);
          expect(listPlays(f).filter((p) => p.status === "ready").length).toBeLessThanOrEqual(1);
          moveHeld(f, held, "globex"); // what it printed
        }
        expect([n, plays(f)]).toEqual([n, moved]);
        const copy = listPlays(f, "globex")[0]!;
        expect(refString(copy)).toBe(refString(begun.to));
        expect(readEvents(f, copy).filter((e) => e.type === "play.created").map((e) => e.data.movedFrom)).toEqual(["acme/held-01"]);
        // Finished: a retry holds the old play again, as it was.
        expect(unfinishedMove(f, loadPlay(f, held))).toBeNull();
        expect(isHeld(resetForRetry(f, held))).toBe(true);
      }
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

  test("killed before the new play was there, and its name taken by another since: the words went nowhere, so the play waits as before", () => {
    const f = start();
    killedAfter(1, () => moveHeld(f, held, "globex", { id: "g-1" }));
    createPlay(f, "globex", "something else", { id: "g-1" });
    expect(unfinishedMove(f, loadPlay(f, held))).toBeNull();
    expect(moveHeld(f, held, "globex", { id: "g-2" }).id).toBe("g-2");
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
    // These three don't look for secrets yet, so they print no corrected command; what they do take is not this test's.
    if (/^(herdr|skills|bench|init)/.test(name) || ["client standard", "client resolve-call", "inbox"].includes(name)) continue;
    const at = spec.positionals.map((p) => (/play/.test(p) ? "acme/p-01" : /^<(id|client)>$/.test(p) ? "acme" : p === "<Qn>" ? "Q1" : p === "<happened|did-not-happen>" ? "happened" : /^[A-Z]|key|name/.test(p) ? "outreach.sequencer" : "x"));
    const own = [...name.split(" "), ...(spec.rest ? at.slice(0, -1) : at)];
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
