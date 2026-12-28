/**
 * ORCHID-757: a password or key in anything a person tells a play is refused before a file is written. Before this, one
 * put in an answer or a gate comment ended up in events.jsonl, questions.json, questions.md, plan.md, approvals/ and
 * feedback/, which are committed and read by agents.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SPECS } from "../src/cli/args.ts";
import { proposedStandards } from "../src/cli/client-setup.ts";
import { sameWordsAgain } from "../src/cli/shell.ts";
import { decide } from "../src/core/decisions.ts";
import { acceptFindings, advance, stopPlay } from "../src/core/engine.ts";
import { addClient, type Factory, initFactory } from "../src/core/factory.ts";
import { approvalWords, holdRulings, correctReading, reopenGate, reviewGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef, playDir, readEvents, savePlay } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion } from "../src/core/questions.ts";
import { SecretError } from "../src/core/secrets.ts";
import { recordTodoDone } from "../src/core/setup.ts";
import { acknowledge } from "../src/core/inbox-acks.ts";
import { listInbox } from "../src/core/inbox.ts";
import { resolveInterruptedCall } from "../src/core/ledger.ts";
import { acceptProposedStandards, loadStandards, setStandard } from "../src/core/standards.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { decideConfirmed as decideGate, decideShown, factoryAtGateA } from "./helpers.ts";

setDefaultTimeout(90_000);

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});
function play(): { f: Factory; ref: PlayRef } {
  const root = mkdtempSync(join(tmpdir(), "gw-words-"));
  dirs.push(root);
  const f = initFactory(root, { runner: "scripted", clay: "twin" });
  addClient(f, { id: "acme", name: "Acme", domain: "acme.com", clayWorkspaceId: "ws_demo" });
  return { f, ref: createPlay(f, "acme", "lookalikes off closed won, routed to AEs", { id: "p-01" }) };
}
/** The files under `dir` that hold `text`. */
const holding = (dir: string, text: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile() && readFileSync(join(e.parentPath, e.name), "utf8").includes(text))
    .map((e) => join(e.parentPath, e.name).slice(dir.length + 1));

// Built from pieces, so no scanner reads this file as a leak. Neither was ever real.
const PASSWORD = ["Summer", "2026", "!"].join("");
const KEY = ["sk", "ant", "api03", "a1B2c3D4e5F6g7H8".repeat(3)].join("-");

type Said = { notASecret?: boolean; goOn?: string };
const routes: Record<string, (f: Factory, ref: PlayRef, said: string, vouched?: Said) => unknown> = {
  "gw answer": (f, ref, said, vouched) => answerQuestion(f, ref, "Q1", said, { vouched }),
  "gw answer --standing": (f, ref, said, vouched) => answerQuestion(f, ref, "Q1", said, { standing: true, vouched }),
  "gw answer reading": (f, ref, said, vouched) => correctReading(f, ref, said, vouched),
  "gw approve --comment": (f, ref, comment, vouched) => decideGate(f, ref, { gate: "A", decision: "approved", comment, vouched }),
  "gw reject --comment": (f, ref, comment, vouched) => decideGate(f, ref, { gate: "A", decision: "rejected", comment, vouched }),
  "gw approve --waive-gold": (f, ref, waiveGold, vouched) => decideGate(f, ref, { gate: "A", decision: "approved", waiveGold, vouched }),
  "gw approve --waive-field-budget": (f, ref, waiveFieldBudget, vouched) => decideGate(f, ref, { gate: "A", decision: "approved", waiveFieldBudget, vouched }),
  "gw approve --waive-field-map": (f, ref, waiveFieldMap, vouched) => decideGate(f, ref, { gate: "A", decision: "approved", waiveFieldMap, vouched }),
  "gw approve --accept-unverified": (f, ref, acceptUnverified, vouched) => decideShown(f, ref, { gate: "B", decision: "approved", acceptUnverified, vouched }),
  "gw approve --accept-failed": (f, ref, acceptFailed, vouched) => decideShown(f, ref, { gate: "B", decision: "approved", acceptFailed, vouched }),
  "gw reopen": (f, ref, comment, vouched) => reopenGate(f, ref, { gate: "A", comment, vouched }),
  "gw accept": (f, ref, comment, vouched) => acceptFindings(f, ref, { comment, vouched }),
  "gw stop": (f, ref, comment, vouched) => stopPlay(f, ref, { comment, vouched }),
  "gw todo done --value": (f, ref, value, vouched) => recordTodoDone(f, ref, "slack", { value, by: "jo", vouched }),
  "gw client decide": (f, _, value, vouched) => decide(f, "acme", { key: "outreach.sequencer", value, vouched }),
  "gw client decide --note": (f, _, note, vouched) => decide(f, "acme", { key: "outreach.sequencer", value: "Outreach", note, vouched }),
  "gw client standard --rule": (f, _, rule, vouched) => setStandard(f, "acme", { key: "customer.definition", rule, vouched }),
  "gw client standard --impl": (f, _, implementation, vouched) => setStandard(f, "acme", { key: "customer.definition", rule: "Active accounts", implementation, vouched }),
  "gw client resolve-call --note": (f, _, note, vouched) => resolveInterruptedCall(f, "acme", "c-1", "happened", { by: "jo", note, vouched }),
  "gw inbox ack --reason": (f, ref, reason, vouched) => {
    if (loadPlay(f, ref).status === "ready") savePlay(f, { ...loadPlay(f, ref), status: "blocked", statusMessage: "Clay unavailable" });
    acknowledge(f, listInbox(f)[0]!, reason, { vouched });
  },
};
for (const [name, tell] of Object.entries(routes)) {
  test(`${name}: refused, and in no file`, () => {
    const { f, ref } = play();
    for (const secret of [PASSWORD, KEY]) {
      let error: unknown;
      try {
        tell(f, ref, `Use the CRM login, password: ${secret}`);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(SecretError);
      expect((error as Error).message).not.toContain(secret);
      expect(holding(f.root, secret)).toEqual([]);
    }
  });
}

/** What `run` throws, or null. */
const thrown = (run: () => unknown): unknown => {
  try {
    run();
    return null;
  } catch (e) {
    return e;
  }
};
for (const [name, tell] of Object.entries(routes)) {
  test(`${name} --not-a-secret: a likely finding passes the check, a known key never does`, () => {
    const { f, ref } = play();
    const goOn = "gw the same command --not-a-secret";
    // Without the flag, the refusal says how to go on, only where that could work.
    expect((thrown(() => tell(f, ref, "The subject line is password: goodbye", { goOn })) as Error).message).toEndWith(`go on with --not-a-secret.\nnext: ${goOn}`);
    expect((thrown(() => tell(f, ref, `Use ${KEY}`, { goOn })) as Error).message).not.toContain("--not-a-secret");
    // With it: whatever else this play isn't ready for, it is no longer refused as a secret.
    expect(thrown(() => tell(f, ref, "The subject line is password: goodbye", { notASecret: true }))).not.toBeInstanceOf(SecretError);
    for (const certain of [KEY, `password: goodbye and ${KEY}`, ["https:/", `/ops:${PASSWORD}@crm.example.com`].join(""), ["-----BEGIN", "PRIVATE", "KEY-----"].join(" ")]) {
      expect(thrown(() => tell(f, ref, `Use ${certain}`, { notASecret: true }))).toBeInstanceOf(SecretError);
    }
    expect(holding(f.root, KEY)).toEqual([]);
  });
}

test("a ruling a person let through isn't refused again when the engine applies it", () => {
  const { f, ref } = play();
  const standing = { gate: "A", decision: "approved", comment: "Approved by ruling: the old deck says password: goodbye" } as const;
  expect(thrown(() => decideGate(f, ref, standing))).toBeInstanceOf(SecretError);
  expect(thrown(() => decideGate(f, ref, { ...standing, byRuling: true }))).not.toBeInstanceOf(SecretError);
});

test("a secret in a proposed standard, sure or likely: none is adopted, none is printed, and the proposals stay to be fixed", () => {
  const { f } = play();
  const proposed = join(f.root, "clients", "acme", "standards.proposed.json");
  const propose = (rule: string, implementation = "x") => writeFileSync(proposed, JSON.stringify({ standards: [{ key: "customer.definition", rule: "Active on Acme", implementation: "Account.Active__c" }, { key: "outreach.policy", rule, implementation }] }));
  const env = { ...process.env, GW_HOME: f.root, GREENWARE_STATE_DIR: join(f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" };
  const standards = (...more: string[]) => {
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), "client", "standards", "acme", ...more], { stdin: "ignore", env });
    return { code: r.exitCode, said: `${r.stdout}${r.stderr}` };
  };
  const likely = ["hunter", "22abc"].join("");
  for (const [secret, fields] of [[KEY, [`Send with ${KEY}`]], [likely, [`Log in with password: ${likely}`]], [likely, ["Log in first", `password: ${likely}`]]] as [string, [string, string?]][]) {
    propose(...fields);
    const error = thrown(() => acceptProposedStandards(f, "acme", "jo")) as Error;
    expect(error).toBeInstanceOf(SecretError);
    expect(error.message).toStartWith("The proposed outreach.policy (clients/acme/standards.proposed.json) looks like it holds");
    // It wasn't typed: it is in a file, and stays there until a person takes it out.
    expect(error.message).toContain("so nothing was accepted. It is still in that file, where research wrote it");
    expect(error.message).toContain("A person has to edit it out of the file, and replace it in the tool it is for if it is a real one");
    expect(error.message).not.toContain("nothing was saved");
    const [list, accept] = [standards(), standards("--accept")];
    expect([list.code, accept.code, accept.said.includes("next: gw client standards acme --accept --not-a-secret")]).toEqual([0, 1, secret !== KEY]);
    for (const text of [error.message, list.said, accept.said, proposedStandards(f, "acme").join("\n")]) expect(text).not.toContain(secret);
    expect([loadStandards(f, "acme"), existsSync(proposed)]).toEqual([[], true]);
    // The flag never passes a known key.
    if (secret === KEY) expect([standards("--accept", "--not-a-secret").code, loadStandards(f, "acme")]).toEqual([1, []]);
  }
  // Read, and no secret: the same way on as for a typed one.
  propose("The subject line is password: goodbye");
  expect(standards("--not-a-secret").code).toBe(2);
  expect(standards("--accept", "--not-a-secret")).toMatchObject({ code: 0, said: expect.stringContaining("Adopted 2 standards") });
  expect(loadStandards(f, "acme").map((s) => s.rule)).toContain("The subject line is password: goodbye");
});

test("gw client standard: a secret in any of the flags that can be given more than once is refused, and saved nowhere", () => {
  const { f } = play();
  const env = { ...process.env, GW_HOME: f.root, GREENWARE_STATE_DIR: join(f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" };
  const set = (...more: string[]) => Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), "client", "standard", "acme", "customer.definition", "--rule", "Active accounts", ...more], { stdin: "ignore", env });
  // Each is written the way its flag takes it, so nothing but this check stops it.
  for (const flags of [["--golden", `companies:123=password: ${PASSWORD}`], ["--golden", "companies:1=excluded", "--golden", `companies:2=${KEY}`], ["--requires-input", `t_abc123:Login=password: ${PASSWORD}`], ["--precedes", `${KEY} before findymail`]]) {
    const r = set(...flags);
    const said = `${r.stdout}${r.stderr}`;
    expect([r.exitCode, said]).toEqual([1, expect.stringContaining(`${flags.at(-2)} looks like it holds`)]);
    expect([PASSWORD, KEY].filter((x) => said.includes(x) || holding(f.root, x).length)).toEqual([]);
  }
  expect(loadStandards(f, "acme")).toEqual([]);
  expect(set("--golden", "companies:123=excluded as customer").exitCode).toBe(0);
});

test("a refused command comes back with only what gw knows: its name, the play, flag names, question ids and gates", () => {
  const again = ([cmd, ...args]: string[], others = ["Q1", "Q2", "A", "B"]) => sameWordsAgain(cmd!, SPECS[cmd!]!, args, { subject: "acme/p-01", others });
  const said = ["login", `password: ${PASSWORD}`];
  expect(again(["approve", "acme/p-01", "--gate", "A", "--comment", said[1]!, "--detach"])).toBe('gw approve acme/p-01 --gate A --comment "<the same words>" --detach --not-a-secret');
  expect(again(["answer", "acme/p-01", "Q2", "--", `- ${said[1]}`])).toBe('gw answer acme/p-01 Q2 --not-a-secret -- "<the same words>"');
  // Typed without quotes, the words arrive one by one, and the value is the one left out.
  expect(again(["answer", "acme/p-01", "Q1", "password:", PASSWORD])).toBe('gw answer acme/p-01 Q1 "<the same words>" --not-a-secret');
  // Nothing is looked at again: a word that holds no secret by itself is left out too, and so is each value of a flag.
  expect(again(["answer", "acme/p-01", "Q1", "blue", "--json", "sky"])).toBe('gw answer acme/p-01 Q1 "<the same words>" --json --not-a-secret');
  expect(again(["reject", "p-01", "--comment=blue", "--gate=b", "--rows", "r1", "--to", "sky"])).toBe('gw reject acme/p-01 --comment "<the same words>" --gate B --rows "<the same rows>" --to "<the same to>" --not-a-secret');
});

test("words typed at the board's or the popup's approve prompt are refused before they are shown as a ruling", () => {
  const { f, ref } = play();
  const read = approvalWords(f, loadPlay(f, ref), "A", `approve, password: ${PASSWORD}`);
  expect(read).toEqual({ refusal: expect.stringContaining("looks like it holds a password") });
  expect(JSON.stringify(read)).not.toContain(PASSWORD);
});

test("a login split over two replies at the approve prompt is refused when the second one completes it", () => {
  const { f, ref } = play();
  expect(JSON.stringify(approvalWords(f, loadPlay(f, ref), "A", PASSWORD, holdRulings({ comment: "D1: use the ops login, password:", means: [], open: [] })))).toContain("looks like it holds a password");
});

test("the gates popup never prints a secret back, at any of its prompts", async () => {
  const { f, ref } = play();
  const runner = new ScriptedRunner("lookalikes");
  await advance(f, ref, { runner });
  acceptAllDefaults(f, ref);
  await advance(f, ref, { runner });
  expect(loadPlay(f, ref).status).toBe("gate");
  const secret = `password: ${PASSWORD}`;
  const popup = async (...keys: string[]) => {
    const lines: string[] = [];
    const log = console.log;
    console.log = (...a: unknown[]) => void lines.push(a.join(" "));
    try {
      await gatesPopup(f, { asker: { question: async (p) => (lines.push(p), keys.shift() ?? null), close() {} } });
    } finally {
      console.log = log;
    }
    return lines.join("\n").replace(/\x1b\[\d+m/g, "").replace(/\s+/g, " ");
  };
  // Twice at the first prompt, then in place of a choice about words that aren't a yes, then as the reason to reject.
  const twice = await popup(secret, secret);
  expect(twice).toContain("That isn't approve, reject or skip");
  const choosing = await popup("yes but only US", secret, "c");
  expect(choosing).toContain("That looks like it holds a password or key, so nothing was saved");
  const rejecting = await popup(`reject: ${secret}`, "n");
  expect(rejecting).toContain("so nothing was saved");
  for (const out of [twice, choosing, rejecting]) expect(out).not.toContain(PASSWORD);
  expect(holding(f.root, PASSWORD)).toEqual([]);
  expect(loadPlay(f, ref).status).toBe("gate");
});

test("a secret in a ruling is refused before the ruling is placed, also one --as-is would pass on; ordinary rulings go to Build", async () => {
  const t = await factoryAtGateA();
  dirs.push(t.f.root);
  const ref = { client: "acme", id: "p-01" };
  writeFileSync(join(playDir(t.f, ref), "needs-ruling.md"), "1. Keep the 25 cap? Recommended: yes.\n2. Mail EU contacts? Recommended: no.\n");
  reviewGate(t.f, ref, "A");
  const files = () => readdirSync(playDir(t.f, ref), { recursive: true }).sort().join("\n");
  const before = [files(), readFileSync(join(playDir(t.f, ref), "events.jsonl"), "utf8")];
  const approve = (comment: string, more: { asIs?: boolean; vouched?: Said } = {}) => decideGate(t.f, ref, { gate: "A", decision: "approved", comment, ...more });
  // On a number the file has, on one it doesn't, on two lines, and with a key where the person let the words stand.
  for (const [comment, more] of [
    [`1: yes; 2: use the ops login, password: ${PASSWORD}`, {}],
    [`1: yes; 2: no; 7: use the ops login, password: ${PASSWORD}`, { asIs: true }],
    [`1: yes; 2: no\n7: password:\n${PASSWORD}`, { asIs: true }],
    [`1: yes; 2: no; 7: send it with ${KEY}`, { asIs: true, vouched: { notASecret: true } }],
  ] as const) {
    const e = thrown(() => approve(comment, more));
    expect(e).toBeInstanceOf(SecretError);
    for (const secret of [PASSWORD, KEY]) expect((e as Error).message).not.toContain(secret);
    expect([files(), readFileSync(join(playDir(t.f, ref), "events.jsonl"), "utf8")]).toEqual(before);
  }
  approve("1: yes; 2: no, and leave password reset emails out; 7: weekly", { asIs: true });
  expect(loadPlay(t.f, ref).stage).toBe("build");
  expect(holding(playDir(t.f, ref), "leave password reset emails out")).not.toEqual([]);
  expect(holding(playDir(t.f, ref), "7: weekly")).not.toEqual([]);
});

test("a secret in any position and form of any command that takes words is in no output, --json's error included", () => {
  const { f } = play();
  // In the forms a person or an agent may type them.
  const values = {
    whole: [`password: ${PASSWORD}`],
    lines: [`Password\tOwner\n${PASSWORD}\tJane`],
    block: [`use this login\npassword:\n${PASSWORD}`],
    key: [`use ${KEY}`],
  };
  const words: Record<string, (said: string[]) => string[]> = {
    idea: (s) => ["idea", "acme", ...s],
    "idea, no client": (s) => ["idea", ...s],
    answer: (s) => ["answer", "acme/p-01", "Q1", ...s],
    "answer, no id": (s) => ["answer", "acme/p-01", ...s],
    "answer reading": (s) => ["answer", "acme/p-01", "reading", ...s],
    decide: (s) => ["client", "decide", "acme", "outreach.sequencer", ...s],
    "decide, no key": (s) => ["client", "decide", "acme", ...s],
  };
  const flags: [string[], [string, ...string[]]][] = [
    [["approve", "acme/p-01", "--gate", "A"], ["comment", "waive-gold", "waive-field-budget", "waive-field-map"]],
    [["approve", "acme/p-01"], ["comment"]],
    [["approve", "acme/p-01", "--gate", "B"], ["accept-unverified", "accept-failed"]],
    [["reject", "acme/p-01", "--gate", "A"], ["comment"]],
    [["reopen", "acme/p-01", "--gate", "A"], ["comment"]],
    [["accept", "acme/p-01"], ["comment"]],
    [["stop", "acme/p-01"], ["comment"]],
    [["todo", "done", "acme/p-01", "slack"], ["value"]],
    [["client", "decide", "acme", "outreach.sequencer", "Outreach"], ["note"]],
    [["client", "read-only", "acme", "t_suppress", "--play", "p-01"], ["note"]],
    [["client", "standard", "acme", "customer.definition"], ["rule", "impl"]],
    [["client", "standard", "acme", "customer.definition", "--rule", "Active accounts"], ["golden", "requires-input", "precedes", "write-switch"]],
    [["client", "resolve-call", "acme", "c-1", "happened"], ["note"]],
    [["inbox", "ack", "stopped:acme/p-02"], ["reason"]],
    [["inbox", "snooze", "stopped:acme/p-02"], ["reason"]],
  ];
  // Something the inbox can hide.
  savePlay(f, { ...createPlay(f, "acme", "route demos", { id: "p-02" }), status: "blocked", statusMessage: "Clay unavailable" });
  const commands: string[][] = [];
  const split = ["password:", "--json", PASSWORD];
  for (const make of Object.values(words)) for (const said of [...Object.values(values), split, ["password:", PASSWORD], ["--", "password:", PASSWORD]]) commands.push(make(said));
  for (const [start, [name, ...others]] of flags) {
    for (const [said] of Object.values(values)) commands.push([...start, `--${name}`, said!], [...start, `--${name}=${said}`]);
    commands.push([...start, `--${name}`, ...split], [...start, `--${name}=password:`, PASSWORD], [...start, `--${name}`, `“password:`, `${PASSWORD}”`], [...start, `--${name}`, "password:", `--${PASSWORD.toLowerCase().replace("!", "")}`]);
    for (const other of others) commands.push([...start, `--${other}`, values.lines[0]!], [...start, `--${other}=password:`, PASSWORD]);
  }
  // Half in one of a command's words and half in another.
  commands.push(["approve", "acme/p-01", "--gate", "A", "--comment", "password:", "--waive-gold", PASSWORD], ["accept", "acme/p-01", "--comment", "no", "--fix", `password: ${PASSWORD}`]);
  const before = readFileSync(join(playDir(f, { client: "acme", id: "p-01" }), "state.json"), "utf8");
  const env = { ...process.env, GW_HOME: f.root, GREENWARE_STATE_DIR: join(f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" };
  const all = commands.flatMap((c) => (c.includes("--json") || c.includes("--") || c[0] === "client" ? [c] : [...(c.includes(values.whole[0]!) ? [c] : []), [...c, "--json"]])); // with --json the same line is on stderr too
  // gw's own main.ts, started again for each command in one process: hundreds of processes would take minutes.
  const driver = join(f.root, "each.ts");
  const main = JSON.stringify(join(import.meta.dir, "../src/cli/main.ts"));
  writeFileSync(driver, `
    const { log, error } = console;
    for (const [i, args] of (JSON.parse(process.env.EACH)).entries()) {
      Object.assign(console, { log, error });
      process.argv = ["bun", "gw", ...args];
      const code = await new Promise((done) => {
        process.exit = done;
        void import(${main} + "?" + i);
      });
      for (const out of [process.stdout, process.stderr]) out.write("@@" + code + "@@");
    }
  `);
  const r = Bun.spawnSync(["bun", driver], { stdin: "ignore", env: { ...env, EACH: JSON.stringify(all) } });
  // What each command said, and its exit code, by turns.
  const [out, err] = [r.stdout, r.stderr].map((x) => x.toString().split("@@"));
  expect([out!.length, err!.length]).toEqual([all.length * 2 + 1, all.length * 2 + 1]);
  const leaks = all.flatMap((args, i) => {
    const said = `${out![i * 2]}\n${err![i * 2]}`;
    const code = out![i * 2 + 1]!;
    return !said.includes("gw: ") || code === "0" || [PASSWORD, PASSWORD.slice(0, -1).toLowerCase(), KEY].some((s) => said.includes(s)) ? [[...args, code, said]] : [];
  });
  expect(leaks).toEqual([]);
  expect(readFileSync(join(playDir(f, { client: "acme", id: "p-01" }), "state.json"), "utf8")).toBe(before);
  expect([...holding(f.root, PASSWORD), ...holding(f.root, KEY)]).toEqual([]);
}, 300_000);

test("--not-a-secret is on the play's record: which words, and never the words", () => {
  const { f, ref } = play();
  const odd = "the old deck says password: goodbye";
  const env = { ...process.env, GW_HOME: f.root, GREENWARE_STATE_DIR: join(f.root, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" };
  const gw = (...args: string[]) => Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), ...args], { stdin: "ignore", env }).exitCode;
  const notes = (r: PlayRef) => readEvents(f, r).filter((e) => e.type === "note" && e.data.notASecret).map((e) => e.data.notASecret);
  expect(gw("idea", "acme", odd, "--id", "p-02", "--no-run", "--not-a-secret")).toBe(0);
  expect(readEvents(f, { client: "acme", id: "p-02" })[0]).toMatchObject({ type: "play.created", data: { notASecret: true } });
  expect(readEvents(f, ref)[0]!.data.notASecret).toBeUndefined();
  expect(gw("stop", "acme/p-02", "--comment", "nothing odd here", "--not-a-secret")).toBe(0);
  expect(notes({ client: "acme", id: "p-02" })).toEqual([]); // the flag let nothing through
  expect(gw("stop", "acme/p-01", "--comment", odd, "--not-a-secret")).toBe(0);
  expect(notes(ref)).toEqual([{ in: ["--comment"], by: expect.any(String) }]);
});

test("the real commands, on a play that waits for answers and at a gate: nothing printed, nothing saved", () => {
  const { f } = play();
  const gw = (...args: string[]) => {
    const r = Bun.spawnSync(["bun", join(import.meta.dir, "../src/cli/main.ts"), ...args], { stdin: "ignore", env: { ...process.env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" } });
    return { code: r.exitCode, said: r.stdout.toString() + r.stderr.toString() };
  };
  const told = (...args: string[]) => {
    const r = gw(...args);
    expect([args[0], r.code, r.said.includes("so nothing was saved"), r.said.includes(PASSWORD)]).toEqual([args[0], 1, true, false]);
  };
  gw("run", "acme/p-01");
  expect(loadPlay(f, { client: "acme", id: "p-01" }).stage).toBe("clarify");
  told("answer", "acme/p-01", "Q1", `the login is ops, password: ${PASSWORD}`);
  told("answer", "acme/p-01", "reading", `it is a report, password: ${PASSWORD}`);
  const extra = gw("answer", "acme/p-01", "--defaults", "Q1", `password: ${PASSWORD}`);
  expect([extra.code, extra.said.includes(PASSWORD)]).toEqual([2, false]);
  gw("answer", "acme/p-01", "--defaults");
  expect(loadPlay(f, { client: "acme", id: "p-01" }).status).toBe("gate");
  told("reject", "acme/p-01", "--gate", "A", "--comment", `Q1: use ops, password: ${PASSWORD}`);
  told("approve", "acme/p-01", "--gate", "A", "--comment", `password: ${PASSWORD}`, "--json");
  told("approve", "acme/p-01", "--gate", "A", "--waive-gold", `no data yet, password: ${PASSWORD}`);
  // The refusal's own command, with the words put back, goes on; the unfilled one saves nothing.
  const odd = "no closed won deals yet, and the old deck says password: goodbye";
  const refusal = gw("approve", "acme/p-01", "--gate", "A", "--waive-gold", odd, "--no-run");
  expect(refusal.said).toContain('next: gw approve acme/p-01 --gate A --waive-gold "<the same words>" --no-run --not-a-secret');
  expect(gw("approve", "acme/p-01", "--gate", "A", "--waive-gold", "<the same words>", "--no-run", "--not-a-secret").code).toBe(1);
  expect(loadPlay(f, { client: "acme", id: "p-01" }).status).toBe("gate");
  told("approve", "acme/p-01", "--gate", "A", "--waive-gold", `${odd} ${KEY}`, "--not-a-secret");
  const again = ["approve", "acme/p-01", "--gate", "A", "--waive-gold", odd, "--no-run", "--not-a-secret"];
  const yes = /--expect [0-9a-f]{64} --confirm \w+/.exec(gw(...again).said)![0].split(" ");
  expect(gw(...again, ...yes).said).toContain("Approved Gate A");
  told("stop", "acme/p-01", "--comment", `password: ${PASSWORD}`);
  expect([...holding(f.root, PASSWORD), ...holding(f.root, KEY)]).toEqual([]);
});
