import { afterAll, afterEach, beforeAll, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { appendFileSync, cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { testRender } from "@opentui/solid";
import { createComponent } from "solid-js";
import { OWN_ADDRESSES, SPECS } from "../src/cli/args.ts";
import { approve as approvePage, reviewSheet } from "../src/cli/client-sheet.ts";
import { addressesIn, forget, hear, settle } from "../src/core/addresses.ts";
import { buildSheet } from "../src/core/client-sheet.ts";
import { decide } from "../src/core/decisions.ts";
import { advance } from "../src/core/engine.ts";
import { clientDir, type Factory, FACTORY_GITIGNORE, loadFactory, PACKAGE_ROOT } from "../src/core/factory.ts";
import { appendJsonl, writeAtomic, writeJson } from "../src/core/fsutil.ts";
import { addressRule, goesToGit, refuseAddresses } from "../src/core/kept-addresses.ts";
import { appendEvent, createPlay, loadPlay, playDir } from "../src/core/play.ts";
import { acceptAllDefaults } from "../src/core/questions.ts";
import { readRep, saveReps } from "../src/core/reps.ts";
import { setStandard } from "../src/core/standards.ts";
import { CODES } from "../src/core/typed-flags.ts";
import { ideaPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { App } from "../src/tui/App.tsx";
import { handoffPlay } from "./handoff-play.ts";
import { tempFactory } from "./helpers.ts";

/**
 * Every place that saves words a person typed asks about an email address in them (ORCHID-793): the files are written
 * through two functions that refuse one nobody was asked about, and every command is read before it starts.
 */
setDefaultTimeout(110_000);
const REF = { client: "acme", id: "p-01" };
const RILEY = "riley@acme.example";
/** The ways an address is written that a plain reading misses. */
const WRITTEN = [RILEY, "riley＠acme.example", "riley @ acme.example"];
const HELD = /riley ?[@＠]/i;

let made: string;
let f: Factory;
beforeAll(async () => {
  const fixture = handoffPlay();
  const t = tempFactory({ gold: true });
  const run = () => advance(t.f, REF, { runner: new ScriptedRunner("lookalikes", { overlay: fixture }) });
  createPlay(t.f, "acme", "hand lookalikes of our last wins to the AEs", { id: REF.id });
  await run();
  acceptAllDefaults(t.f, REF);
  // At Gate A, with the question of who the client's reps are open.
  expect(await run()).toMatchObject({ stage: "gate_a", status: "gate" });
  saveReps(t.f, "acme", [readRep("005SIM000000101AAA", `Riley Novak, ${RILEY}, active`)], "dana");
  made = t.f.root;
  rmSync(fixture, { recursive: true, force: true });
});
afterAll(() => rmSync(made, { recursive: true, force: true }));
beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), "gw-test-"));
  cpSync(made, root, { recursive: true });
  f = loadFactory(root);
});
afterEach(() => (forget(), rmSync(f.root, { recursive: true, force: true })));

/** Every file of the client and its plays that git takes, by path. */
function inGit(): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string) => {
    for (const x of readdirSync(join(f.root, at), { withFileTypes: true })) {
      const path = `${at}/${x.name}`;
      if (x.isDirectory()) walk(path);
      else if (goesToGit(path)) out[path] = readFileSync(join(f.root, path), "utf8");
    }
  };
  for (const at of ["clients", "plays"]) walk(at);
  return out;
}
const holding = () => Object.entries(inGit()).filter(([, text]) => HELD.test(text)).map(([path]) => path);
/** Every command in what was printed, to the end of its line. */
const commands = (said: string) => [...said.matchAll(/\bgw (?:[a-z-]+)[^\n]*/g)].map((m) => m[0]).filter((x) => !x.startsWith("gw client reps")).join("\n");
const env = (more: Record<string, string> = {}) => ({ ...process.env, GW_HOME: f.root, GREENWARE_STATE_DIR: join(f.root, ".state"), GW_CLAY: "twin", GW_RUNNER: "scripted", COLUMNS: "2000", NO_COLOR: "1", TERM: "xterm", ...more }) as Record<string, string>;
const CLI = join(PACKAGE_ROOT, "src", "cli", "main.ts");
/** The command with nobody at a terminal. */
function gw(args: readonly string[], more?: Record<string, string>): { code: number | null; out: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: f.root, encoding: "utf8", env: env(more), input: "" });
  return { code: r.status, out: `${r.stdout}${r.stderr}` };
}
/** The command at a real terminal, where the one question about the address gets this reply. What follows it is what gw printed after. */
async function answered(reply: string, args: readonly string[], more?: Record<string, string>): Promise<{ code: number | null; asked: number; after: string }> {
  let screen = "";
  const child = Bun.spawn([process.execPath, CLI, ...args], { cwd: f.root, env: env(more), terminal: { cols: 2000, rows: 50, data: (_: unknown, d: Uint8Array) => void (screen += Buffer.from(d).toString("utf8")) } } as Parameters<typeof Bun.spawn>[1]);
  const { terminal } = child as unknown as { terminal: { write(s: string): void; close(): void } };
  let asked = 0;
  while (child.exitCode === null) {
    const now = screen.split("[y/N] ›").length - 1;
    if (now > asked) {
      asked = now;
      await Bun.sleep(150); // what is typed ahead of a question answers nothing
      terminal.write(`${reply}\r`);
    }
    await Bun.sleep(20);
  }
  await Bun.sleep(50);
  terminal.close();
  return { code: child.exitCode, asked, after: screen.slice(screen.lastIndexOf("[y/N] ›")).replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, "") };
}

// ------------------------------------------------------------------------------------------------ Where files are written

test("a typed address nobody was asked about is written to no file that git takes, whatever writes it", () => {
  const client = clientDir(f, "acme");
  const files: [string, (path: string, words: string) => void][] = [
    [join(client, "new.json"), (path, words) => writeJson(path, { note: `He said:\n${words}` })],
    [join(client, "new.md"), (path, words) => writeAtomic(path, words)],
    [join(client, "decisions.jsonl"), (path, words) => appendJsonl(path, { value: words })],
    [join(playDir(f, REF), "notes.md"), (path, words) => writeAtomic(path, words)],
    [join(playDir(f, REF), "state.json"), (path, words) => writeAtomic(path, readFileSync(path, "utf8").replace("{", `{"x":${JSON.stringify(words)},`))],
  ];
  for (const address of WRITTEN) {
    const words = `Ask ${address} first`;
    for (const [path, write] of files) {
      const before = inGit();
      hear(words);
      expect(() => write(path, words)).toThrow("has an email address");
      expect([path, inGit()]).toEqual([path, before]);
    }
    hear(words);
    expect(() => appendEvent(f, REF, "gate.reopened", { gate: "A", comment: words })).toThrow("has an email address");
    // Where git doesn't look, and in what holds none of it, nothing is asked.
    writeJson(join(client, "reps", "x.json"), { words });
    appendJsonl(join(client, "ledger.jsonl"), { words });
    writeAtomic(join(f.root, ".greenware", "x.md"), words);
    writeAtomic(join(client, "other.md"), "Ask them first");
    expect(holding()).toEqual([]);
    // Judged, or said to belong there: then it is kept.
    settle([words]);
    writeAtomic(join(client, "new.md"), words);
    expect(holding()).toEqual(["clients/acme/new.md"]);
    // What already holds it can be written again with something else changed, and never with one more of them.
    hear(words);
    writeAtomic(join(client, "new.md"), `${words}. Then build`);
    expect(() => writeAtomic(join(client, "new.md"), `${words}. ${words}`)).toThrow("has an email address");
    rmSync(join(client, "new.md"));
  }
  // An address that nobody has to be asked about goes through, and is judged once.
  settle(WRITTEN);
  saveReps(f, "acme", [readRep("005SIM000000001AAA", "Ana Novak, ana@acme.example, active")], "dana");
  hear("Send it to ops@acme.example");
  rmSync(playDir(f, REF), { recursive: true });
  writeAtomic(join(client, "ops.md"), "Send it to ops@acme.example");
});

test("which files git takes is read from the .gitignore of every factory, as git reads it", () => {
  const root = mkdtempSync(join(tmpdir(), "gw-test-"));
  try {
    spawnSync("git", ["init", "-q", root]);
    writeFileSync(join(root, ".gitignore"), FACTORY_GITIGNORE);
    const c = ["client.yaml", "CLAUDE.md", "standards.json", "decisions.jsonl", "decisions.md", "sheet-approvals.jsonl", "read-only-functions.json", "audience-map.json", "ledger.jsonl", "reps/reps.json", "reps/.gitignore", ".clay/x", ".clay-old/x", "clay-login/x", "gold/a.csv", "suppression/a.json", "x.csv", "icp.json"];
    const p = ["state.json", "events.jsonl", "idea.md", "plan.md", "approvals/A.json", "build/graph.json", "build/req.json", "evidence/a.json", "test-rows/a.json", "deliverables/a.csv", "deliverables/a.md", "deliverables/results.json", "results.json", "stages/x.jsonl", "rows.json", "people.json", ".greenware/a.json", "a.tmp"];
    const all = [...c.map((x) => `clients/acme/${x}`), ...p.map((x) => `plays/acme/p-01/${x}`), ".greenware/key", "onboarding/acme/x.md", "factory.yaml"];
    const ignored = new Set(spawnSync("git", ["-C", root, "check-ignore", "--no-index", "--stdin"], { input: all.join("\n"), encoding: "utf8" }).stdout.trim().split("\n"));
    expect(all.filter((x) => !goesToGit(x))).toEqual(all.filter((x) => ignored.has(x)));
    expect([ignored.size > 10, ignored.size < all.length - 10]).toEqual([true, true]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("nothing in core or the command line writes a file around those two functions, but what is listed here", () => {
  /** What each writes: a file outside the factory or one git ignores, a copy of a file already there, or a stage's own copy. */
  const AROUND = [
    "cli/claycli.ts", "cli/client-setup.ts", "cli/doctor.ts", "cli/ignore-lines.ts", "cli/private-files.ts",
    "core/bench.ts", "core/blueprints.ts", "core/checks.ts", "core/client-copy.ts", "core/context.ts", "core/engine-signals.ts", "core/engine.ts", "core/factory.ts", "core/fsutil.ts",
    "core/functions.ts", "core/gold.ts", "core/onboard.ts", "core/questions.ts", "core/real-plans.ts", "core/results.ts",
  ];
  const found = ["cli", "core", "tui", "herdr"].flatMap((at) => readdirSync(join(PACKAGE_ROOT, "src", at)).filter((x) => /\.tsx?$/.test(x)).map((x) => `${at}/${x}`))
    .filter((x) => !x.startsWith("herdr/") && /\b(?:writeFileSync|appendFileSync|cpSync|copyFileSync|createWriteStream|Bun\.write)\(/.test(readFileSync(join(PACKAGE_ROOT, "src", x), "utf8")));
  expect(found.sort()).toEqual(AROUND.sort());
});

// ------------------------------------------------------------------------------------------------------------- Commands

/** The words a command takes: its flags with a value, and what stands after the client or play. */
const slots = (command: string): { name: string; args: (words: string) => string[] }[] => {
  const spec = SPECS[command]!;
  const head = [...command.split(" "), command === "inbox" ? "ack" : spec.positionals[0] === "<client>/<play>" ? "acme/p-01" : "acme"];
  const fill = (n: number) => spec.positionals.slice(1, n).map((_, i) => `x${i}`);
  return [
    ...[...(spec.value ?? []), ...(spec.repeatable ?? [])].filter((x) => !CODES.has(x)).map((x) => ({ name: `--${x}`, args: (words: string) => [...head, ...fill(spec.positionals.length), `--${x}`, words] })),
    ...spec.positionals.slice(1).map((x, i) => ({ name: x, args: (words: string) => [...head, ...fill(i + 1), words, ...(spec.rest ? [] : spec.positionals.slice(i + 2).map((_, j) => `y${j}`))] })),
  ];
};
const FOR_A_CLIENT = Object.keys(SPECS).filter((x) => ["<id>", "<client>", "<client>/<play>"].includes(SPECS[x]!.positionals[0]!) && slots(x).length);
const CHECKED = FOR_A_CLIENT.filter((x) => !OWN_ADDRESSES[x]);

test("a command either asks about an address itself, keeps it where git never looks, or is read before it starts", () => {
  // Those that ask are each held to it, flag by flag, in reps-question.test.ts or below. A new command is in the third group by itself.
  expect(FOR_A_CLIENT.filter((x) => OWN_ADDRESSES[x] === "asks").sort()).toEqual(["accept", "answer", "approve", "client approve", "client decide", "client standard", "idea", "reject", "reopen", "stop", "todo done"]);
  expect(Object.keys(OWN_ADDRESSES).filter((x) => OWN_ADDRESSES[x] === "private").sort()).toEqual(["client reps", "test-data"]);
  expect(CHECKED).toEqual(expect.arrayContaining(["client add", "client research", "client login", "client audience map", "client icp", "client read-only", "client resolve-call", "client gold", "client suppression", "retry", "action", "pause", "retire", "brief", "blueprint promote"]));
});

for (const command of CHECKED) {
  test(`gw ${command}: an address in anything typed for it stops it before it starts, and no command it prints has it`, () => {
    const before = inGit();
    slots(command).forEach(({ name, args }, i) => {
      const { code, out } = gw(args(`Ask ${WRITTEN[i % WRITTEN.length]} first`));
      expect([name, code, out.includes("has an email address") || out]).toEqual([name, 1, true]);
      expect([name, HELD.test(commands(out))]).toEqual([name, false]);
      expect([name, inGit()]).toEqual([name, before]);
    });
  });
}

/** A call to Clay that never got an answer, from a gw that is gone. */
const lostCall = () => {
  const ts = new Date(Date.now() - 60_000).toISOString();
  appendFileSync(join(clientDir(f, "acme"), "ledger.jsonl"), `${JSON.stringify({ phase: "started", callId: "lost1", ts, play: "acme/other", stage: "build", mode: "twin", args: ["workflows", "create"], class: "write", pid: 2 ** 30, host: hostname(), deadline: ts })}\n`);
};
const mapCode = () => /--expect (\w+)/.exec(gw(["client", "audience", "map", "acme"]).out)![1]!;
/** The commands that keep the words, with where each keeps them: `null` for a file that git never takes. */
const KEEPS: Record<string, { args: (words: string) => string[]; at: string | null; kept?: () => string }> = {
  "client read-only --note": { args: (words) => ["client", "read-only", "acme", "t_abc", "--play", "p-01", "--note", words], at: "clients/acme/read-only-functions.json" },
  "client resolve-call --note": { args: (words) => (lostCall(), ["client", "resolve-call", "acme", "lost1", "did-not-happen", "--note", words]), at: null, kept: () => readFileSync(join(clientDir(f, "acme"), "ledger.jsonl"), "utf8") },
  "client audience map --set": { args: (words) => ["client", "audience", "map", "acme", "--accept", "--expect", mapCode(), "--set", `never_contact=none: ${words}`], at: null, kept: () => readFileSync(join(f.root, ".greenware", "audience-maps-shown", "acme.json"), "utf8") },
  idea: { args: (words) => ["idea", "acme", "--no-run", "--id", "new", words], at: "plays/acme/new/idea.md" },
  "client decide": { args: (words) => ["client", "decide", "acme", "outreach.owner", words], at: "clients/acme/decisions.jsonl" },
};
for (const [name, { args, at, kept }] of Object.entries(KEEPS)) {
  test(`gw ${name}: a no keeps nothing, a yes keeps the words, and no command printed after it has the address`, async () => {
    for (const written of name === "idea" ? [RILEY] : WRITTEN.slice(0, 2)) {
      const words = args(`Ask ${written} first`);
      const before = inGit();
      expect(gw(words).out).toContain("has an email address");
      expect(await answered("n", words)).toMatchObject({ code: 1, asked: 1, after: expect.stringContaining("Nothing was saved") });
      expect(inGit()).toEqual(before);
      const { code, asked, after } = await answered("y", words);
      expect([code, asked, HELD.test(commands(after)) && after]).toEqual([0, 1, false]);
      if (at) expect(holding()).toContain(at);
      else expect([holding(), kept!()]).toEqual([[], expect.stringContaining(written)]);
      rmSync(f.root, { recursive: true });
      cpSync(made, f.root, { recursive: true });
    }
  });
}

test("a value that starts with a semicolon and the sign is kept after one yes", () => {
  for (const words of [";@acme.example", "x;;@acme.example", "Ask;@riley", "a@;b@acme.example"]) {
    expect(addressesIn(words).length).toBeGreaterThan(0);
    const play = loadPlay(f, REF);
    const rule = addressRule(f, play)!;
    const o = { nothing: "Nothing was saved", again: "gw" };
    expect(() => refuseAddresses(f, play, rule, [words], o)).toThrow("has an email address");
    refuseAddresses(f, play, rule, [words], { ...o, vouched: { address: rule.found(words).map((x) => x.line) } });
  }
});

// ------------------------------------------------------------------------------------------------------ The client's page

const refusedPage = async (correction: string): Promise<string> => approvePage(f, "acme", { expect: buildSheet(f, "acme").hash, corrections: [correction], width: 2000 }).then(() => "", (e: Error) => e.message);

test("a correction on the client's page saves no address, and says which command asks about it", async () => {
  for (const address of WRITTEN) {
    for (const [line, command] of [
      ["decision.outreach.owner", 'gw client decide acme outreach.owner "<the same words>"'],
      ["rules.decision.outreach.owner", 'gw client decide acme outreach.owner "<the same words>"'],
      ["rules.handoff.owner", 'gw client standard acme handoff.owner --rule "<the same words>"'],
      ["handoff.owner", 'gw client standard acme handoff.owner --rule "<the same words>"'],
      ["rules.icp.company.default", 'gw client standard acme icp.company.default --rule "<the same words>"'],
      ["fields.closed_won", "write the line without the address"],
    ] as const) {
      const said = await refusedPage(`${line}=Riley Novak, ${address}, asks first`);
      expect([line, said.includes("has an email address"), said.includes(command), HELD.test(commands(said).replace(/^.*"<the same words>"/, ""))]).toEqual([line, true, true, false]);
    }
  }
  expect(holding()).toEqual([]);
  // Guided setup's review step takes the same lines.
  const said: string[] = [];
  const lines = ["decision.outreach.owner=Ask riley＠acme.example", "n"];
  await reviewSheet(f, "acme", async () => lines.shift() ?? null, (l) => said.push(l));
  expect(said.join(" ")).toContain("Not taken:");
  expect(holding()).toEqual([]);
});

// ------------------------------------------------------------------------------------------------- The popup and the board

const IDEA = `Tell ${RILEY} about new wins`;
const plays = () => readdirSync(join(f.root, "plays", "acme")).filter((x) => x !== REF.id);

test("an idea typed in the popup asks once about an address: a no starts nothing, a yes keeps it", async () => {
  const typed = async (...keys: string[]) => {
    const log = console.log;
    console.log = () => {};
    try {
      return await ideaPopup(f, () => {}, { asker: { question: async () => keys.shift() ?? null, close() {} } });
    } finally {
      console.log = log;
    }
  };
  expect([await typed(IDEA, "n", ""), plays()]).toEqual([1, []]);
  expect([await typed(IDEA, "y", ""), plays().length, holding().length > 0]).toEqual([0, 1, true]);
});

test("an idea typed on the board asks once about an address: a no puts it back in its box, a yes keeps it", async () => {
  const s = await testRender(() => createComponent(App, { factory: f, refreshMs: 60_000, links: false, actions: { kick: () => {}, retry: () => {}, quit: () => {} } } as never), { width: 230, height: 60 });
  const draw = async () => { for (let i = 0; i < 3; i++) await s.renderOnce(); return s.captureCharFrame().replace(/[│┃]/g, " ").replace(/\s+/g, " "); };
  const send = async (words: string) => { if (words) await s.mockInput.typeText(words); s.mockInput.pressEnter(); return draw(); };
  try {
    await draw();
    s.mockInput.pressKey("n");
    await draw();
    expect(await send(IDEA)).toContain("Keep the address?");
    const no = await send("no");
    expect([no.includes("Nothing was saved"), no.includes(IDEA), plays()]).toEqual([true, true, []]);
    expect(await send("")).toContain("Keep the address?");
    await send("yes");
    expect([plays().length, holding().length > 0]).toEqual([1, true]);
  } finally {
    s.renderer.destroy();
  }
});

test("what core saves for the board and the popup is judged there too, when it is the client's own", () => {
  // The two that write a client's settings without a play.
  hear(`Ask ${RILEY}`);
  expect(() => decide(f, "acme", { key: "outreach.owner", value: `Ask ${RILEY}`, by: "dana" } as never)).toThrow("email address");
  expect(() => setStandard(f, "acme", { key: "handoff.owner", rule: `Ask ${RILEY}` })).toThrow("email address");
  expect(holding()).toEqual([]);
});
