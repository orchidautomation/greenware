/**
 * ORCHID-757: a password or key in anything a person tells a play is refused before a file is written. Before this, one
 * put in an answer or a gate comment ended up in events.jsonl, questions.json, questions.md, plan.md, approvals/ and
 * feedback/, which are committed and read by agents.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sameWordsAgain } from "../src/cli/shell.ts";
import { decide } from "../src/core/decisions.ts";
import { acceptFindings, advance, stopPlay } from "../src/core/engine.ts";
import { addClient, type Factory, initFactory } from "../src/core/factory.ts";
import { approvalWords, correctReading, decideGate, reopenGate } from "../src/core/gates.ts";
import { createPlay, loadPlay, type PlayRef, playDir } from "../src/core/play.ts";
import { acceptAllDefaults, answerQuestion } from "../src/core/questions.ts";
import { SecretError } from "../src/core/secrets.ts";
import { recordTodoDone } from "../src/core/setup.ts";
import { gatesPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { factoryAtGateA } from "./helpers.ts";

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
  "gw approve --accept-unverified": (f, ref, acceptUnverified, vouched) => decideGate(f, ref, { gate: "B", decision: "approved", acceptUnverified, vouched }),
  "gw approve --accept-failed": (f, ref, acceptFailed, vouched) => decideGate(f, ref, { gate: "B", decision: "approved", acceptFailed, vouched }),
  "gw reopen": (f, ref, comment, vouched) => reopenGate(f, ref, { gate: "A", comment, vouched }),
  "gw accept": (f, ref, comment, vouched) => acceptFindings(f, ref, { comment, vouched }),
  "gw stop": (f, ref, comment, vouched) => stopPlay(f, ref, { comment, vouched }),
  "gw todo done --value": (f, ref, value, vouched) => recordTodoDone(f, ref, "slack", { value, by: "jo", vouched }),
  "gw client decide": (f, _, value, vouched) => decide(f, "acme", { key: "outreach.sequencer", value, vouched }),
  "gw client decide --note": (f, _, note, vouched) => decide(f, "acme", { key: "outreach.sequencer", value: "Outreach", note, vouched }),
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

test("a refused command comes back whole, with the words left out and the flag before a --", () => {
  const said = ["login", `password: ${PASSWORD}`];
  expect(sameWordsAgain(["approve", "acme/p-01", "--gate", "A", "--comment", said[1]!, "--detach"])).toBe('gw approve acme/p-01 --gate A --comment "<the same words>" --detach --not-a-secret');
  expect(sameWordsAgain(["answer", "acme/p-01", "Q2", "--", `- ${said[1]}`])).toBe('gw answer acme/p-01 Q2 --not-a-secret -- "<the same words>"');
  // Typed without quotes, the words arrive one by one, and the value is the one left out.
  expect(sameWordsAgain(["answer", "acme/p-01", "Q1", "password:", PASSWORD])).toBe('gw answer acme/p-01 Q1 password: "<the same words>" --not-a-secret');
});

test("words typed at the board's or the popup's approve prompt are refused before they are shown as a ruling", () => {
  const { f, ref } = play();
  const read = approvalWords(f, loadPlay(f, ref), "A", `approve, password: ${PASSWORD}`);
  expect(read).toEqual({ refusal: expect.stringContaining("looks like it holds a password") });
  expect(JSON.stringify(read)).not.toContain(PASSWORD);
});

test("a login split over two replies at the approve prompt is refused when the second one completes it", () => {
  const { f, ref } = play();
  expect(JSON.stringify(approvalWords(f, loadPlay(f, ref), "A", PASSWORD, "D1: use the ops login, password:"))).toContain("looks like it holds a password");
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
  expect(twice).toContain('"…" isn\'t approve, reject or skip');
  const choosing = await popup("yes but only US", secret, "c");
  expect(choosing).toContain('"…" isn\'t one of the choices');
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
  expect(gw("approve", "acme/p-01", "--gate", "A", "--waive-gold", odd, "--no-run", "--not-a-secret").said).toContain("Approved Gate A");
  told("stop", "acme/p-01", "--comment", `password: ${PASSWORD}`);
  expect([...holding(f.root, PASSWORD), ...holding(f.root, KEY)]).toEqual([]);
});
