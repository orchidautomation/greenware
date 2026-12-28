/**
 * The deciding commands' human output (src/cli/OUTPUT-STYLE.md): on the twin at COLUMNS=80 with no TTY,
 * each says what it recorded on the first line, fits 80 columns, and ends with `next:`. Refusals keep one
 * `gw:` line on stderr and put `next:` on stdout. The Herdr popups fit a narrow pane.
 */
import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { createPlay, loadPlay } from "../src/core/play.ts";
import { visibleLength } from "../src/cli/format.ts";
import { gatesPopup, ideaPopup, inboxPopup } from "../src/herdr/interactive.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import { tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
let root = "";

function gw(...args: string[]) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("HERDR_")) env[k] = v;
  const r = Bun.spawnSync(["bun", MAIN, ...args], {
    env: { ...env, GW_HOME: root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_TWIN_WORKSPACE: "seeded", GW_NO_UPDATE_CHECK: "1", COLUMNS: "80", NO_COLOR: "1" },
  });
  const out = r.stdout.toString().trimEnd();
  return { code: r.exitCode, out, lines: out ? out.split("\n") : [], err: r.stderr.toString().trim() };
}

/** OUTPUT-STYLE.md's checks: the first line, no line over 80 columns, and a `next:` block with the command. */
function styled(r: ReturnType<typeof gw>, first: string | RegExp, command: string) {
  if (typeof first === "string") expect(r.lines[0]).toBe(first);
  else expect(r.lines[0]).toMatch(first);
  for (const l of r.lines) expect(visibleLength(l)).toBeLessThanOrEqual(80);
  expect(r.lines.some((l) => l.startsWith("next:"))).toBe(true);
  expect(r.out).toContain(command);
}

/** A refusal: exit 1, one `gw:` line on stderr, the docs line, and the next command on stdout. */
function refusal(r: ReturnType<typeof gw>, err: string, command: string) {
  expect(r.code).toBe(1);
  expect(r.err.split("\n")[0]).toBe(err);
  expect(r.err).toContain("docs: https://docs.greenware.sh/reference/troubleshooting");
  expect(r.lines[0]).toStartWith("next:");
  expect(r.out).toContain(command);
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "gw-decide-"));
  expect(gw("init", "--runner=scripted", "--clay=twin").code).toBe(0);
  const yaml = join(root, "factory.yaml");
  writeFileSync(yaml, readFileSync(yaml, "utf8").replace(/maxCreditsPerPlay: \d+/, "maxCreditsPerPlay: 5000"));
  expect(gw("client", "add", "acme", "--workspace-id", "ws_demo").code).toBe(0);
  writeFileSync(join(root, "clients", "acme", "gold", "closed_won.csv"), "domain,close_date\nnorthwind.example,2026-11-01\nglobex.example,2026-11-02\ninitech.example,2026-11-03\n");
  expect(gw("idea", "acme", "lookalikes off last 45 days of closed-won", "--id", "la-01").code).toBe(0);
});
afterAll(() => root && rmSync(root, { recursive: true, force: true }));

test("a play from Clarify to done through the deciding commands, each one styled", () => {
  const one = gw("answer", "acme/la-01", "Q1", "-");
  expect(one.code).toBe(0);
  styled(one, "✓ Answered Q1 for acme/la-01 (its default)", "gw questions acme/la-01");
  expect(one.lines).toContain("Still open: Q2.");
  expect(one.lines.some((l) => l.startsWith("acme/la-01 is waiting on you in Clarify: "))).toBe(true);

  refusal(gw("answer", "acme/la-01", "Q9", "x"), "gw: No question Q9", "gw questions acme/la-01");
  refusal(gw("approve", "acme/la-01", "--gate", "A"), "gw: acme/la-01 is not waiting at Gate A: it's waiting on answers in Clarify.", "gw questions acme/la-01");

  const all = gw("answer", "acme/la-01", "--defaults");
  styled(all, "✓ Took the defaults for Q2 on acme/la-01", "→ gw show acme/la-01");
  // None of these answers shows the gate's list, so none hands over a yes to it: gw show prints the list and the command.
  expect(all.out).not.toContain("gw approve");
  for (const args of [["questions", "acme/la-01"], ["run", "acme/la-01"], ["inbox"]]) {
    const { out } = gw(...args);
    expect([args[0], out.includes("gw show acme/la-01"), out.includes("gw approve")]).toEqual([args[0], true, false]);
  }
  expect(all.lines).toContain("All questions answered.");
  expect(all.lines).toContain("acme/la-01 is at Gate A: review spec, contract and plan, then approve or reject");
  expect(all.out).toContain("or gw reject acme/la-01 --gate A");

  styled(gw("reject", "acme/la-01", "--gate", "A", "--comment", "drop the EU rows from the seed list"), "✓ Rejected Gate A for acme/la-01: back to Plan with your comment", "→ gw show acme/la-01");
  refusal(gw("approve", "acme/la-01", "--gate", "B"), "gw: acme/la-01 is not waiting at Gate B: it's at Gate A.", "gw show acme/la-01");

  gw("show", "acme/la-01");
  const a = gw("approve", "acme/la-01", "--gate", "A");
  styled(a, "✓ Approved Gate A for acme/la-01", "→ gw show acme/la-01");
  expect(a.lines.some((l) => l.startsWith("acme/la-01 is at Gate B: "))).toBe(true);
  expect(a.out).toContain("or gw reject acme/la-01 --gate B");

  refusal(gw("retry", "acme/la-01"), "gw: acme/la-01 is gate; only blocked, manual or stopped plays can be retried.", "gw show acme/la-01");
  refusal(gw("reopen", "acme/la-01", "--gate", "A", "--comment", "use the APAC list"), 'gw: acme/la-01 is at Gate B; reopen is for blocked, manual or stopped plays. To change it: gw reject acme/la-01 --gate B --to plan --comment "use the APAC list"', "gw show acme/la-01");

  gw("show", "acme/la-01");
  const b = gw("approve", "acme/la-01", "--gate", "B", "--ack-no-standards");
  expect(b.code).toBe(0);
  expect(b.lines[0]).toBe("✓ Approved Gate B for acme/la-01");
  // Without a hash the answer says which review that covered, after what was recorded.
  expect(b.lines.slice(1).join(" ")).toStartWith("This approval covers the Gate B review shown at ");
  expect(b.lines.some((l) => l.startsWith("acme/la-01 is done"))).toBe(true);
  expect(b.lines.at(-1)).toStartWith("next: gw ");
  for (const l of b.lines) expect(visibleLength(l)).toBeLessThanOrEqual(80);
});

test("stop and retry say what they did and how to undo it", () => {
  expect(gw("idea", "acme", "route inbound demo requests to the right AE", "--id", "rt-01").code).toBe(0);
  const stop = gw("stop", "acme/rt-01", "--comment", "waiting on the AE territory list");
  expect(stop.code).toBe(0);
  styled(stop, "✓ Stopped acme/rt-01 at Clarify. Nothing runs it until you retry.", "gw retry acme/rt-01");
  expect(stop.lines[1]).toBe("  comment: waiting on the AE territory list");
  expect(stop.lines[2]).toBe("acme/rt-01 is stopped at Clarify: waiting on the AE territory list");

  const retry = gw("retry", "acme/rt-01");
  expect(retry.code).toBe(0);
  styled(retry, "✓ Resumed acme/rt-01", "gw questions acme/rt-01");

  // --json is the script contract: no ✓ line, no next: text, just the one object.
  const json = gw("stop", "acme/rt-01", "--comment", "the territory list is still missing", "--json");
  expect(json.lines).toHaveLength(1);
  expect(JSON.parse(json.out)).toMatchObject({ command: "stop", ref: "acme/rt-01", ok: true, to: { status: "stopped" } });
});

/** Run a popup with scripted keys at a narrow pane width; returns what it printed. */
async function popup(width: number, run: (asker: { question: () => Promise<string | null>; close(): void }) => Promise<unknown>, keys: string[]): Promise<string[]> {
  const lines: string[] = [];
  const log = console.log;
  const cols = process.env.COLUMNS;
  process.env.COLUMNS = String(width);
  console.log = (...a: unknown[]) => void lines.push(...a.join(" ").split("\n"));
  try {
    await run({ question: async () => keys.shift() ?? null, close() {} });
  } finally {
    console.log = log;
    if (cols === undefined) delete process.env.COLUMNS;
    else process.env.COLUMNS = cols;
  }
  return lines;
}

test("the inbox and gates popups fit a 50-column pane and confirm each decision", async () => {
  const t = tempFactory({ gold: true });
  try {
    const ref = createPlay(t.f, "acme", "lookalikes off the last 45 days of closed-won, routed to AEs by territory", { id: "lookalikes" });
    const scripted = new ScriptedRunner("lookalikes");
    await advance(t.f, ref, { runner: scripted });
    const inbox = await popup(50, (asker) => inboxPopup(t.f, { asker }), ["", "", ""]);
    for (const l of inbox) expect(visibleLength(l)).toBeLessThanOrEqual(50);
    expect(inbox).toContain("✓ Answered Q1 (its default)");
    expect(inbox.slice(-2).join(" ").replace(/\s+/g, " ")).toMatch(/^✓ Answered \d questions\. The plays carry on by themselves\.$/);

    await advance(t.f, ref, { runner: scripted });
    expect(loadPlay(t.f, ref).status).toBe("gate");
    const gates = await popup(50, (asker) => gatesPopup(t.f, { asker }), ["approve"]);
    for (const l of gates) expect(visibleLength(l)).toBeLessThanOrEqual(50);
    expect(gates.some((l) => l.startsWith("Gate A · acme/lookalikes"))).toBe(true);
    expect(gates.at(-1)).toMatch(/^✓ Approved Gate A for acme\/lookalikes$/);
  } finally {
    t.cleanup();
  }
});

test("the idea popup with no clients says so and how to add one", async () => {
  const root = mkdtempSync(join(tmpdir(), "gw-idea-"));
  try {
    const { initFactory } = await import("../src/core/factory.ts");
    const f = initFactory(root, { runner: "scripted", clay: "twin" });
    const lines = await popup(50, (asker) => ideaPopup(f, () => {}, { asker }), []);
    expect(lines).toEqual(["No clients yet, so there is nowhere to start a play.", "next: gw client add <id> --domain <company.com>"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
