/** The clay stage tool: `gw clay` from an argument list, on the twin, and with stand-in programs for what the twin can't show. */
import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BUN_RUN_FLAGS } from "../src/core/factory.ts";
import { pidAlive } from "../src/core/lease.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { createStageTools, type StageToolResult } from "../src/runner/tools/index.ts";
import { tempFactory } from "./helpers.ts";

setDefaultTimeout(30_000);

const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
let dir: string;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "gw-tools-clay-")));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function clay(o: { gw: string[]; env?: Record<string, string>; root?: string }, args: string[], signal = new AbortController().signal): Promise<StageToolResult> {
  const root = o.root ?? dir;
  const tools = createStageTools({ access: { root, readable: [root], denyRead: () => false, denyWrite: () => false }, gw: o.gw, env: o.env ?? {} });
  return tools.find((t) => t.name === "clay")!.run({ args }, signal);
}

/** A program that stands in for gw. */
function standIn(body: string): string[] {
  const file = join(dir, "stand-in.ts");
  writeFileSync(file, body);
  return [process.execPath, ...BUN_RUN_FLAGS, file];
}

async function until(done: () => boolean): Promise<void> {
  for (const end = Date.now() + 10_000; !done() && Date.now() < end; ) await Bun.sleep(20);
  expect(done()).toBe(true);
}

test("clay runs gw clay on the twin and returns its JSON; a refused stage call returns exit code 77", async () => {
  const t = tempFactory();
  try {
    const root = playDir(t.f, createPlay(t.f, "acme", "lookalikes", { id: "tools-01" }));
    // What a stage could write to change what Bun runs there.
    writeFileSync(join(root, "bunfig.toml"), 'preload = ["./planted.ts"]\n');
    writeFileSync(join(root, "planted.ts"), 'console.log("PLANTED");\n');
    const gw = [process.execPath, ...BUN_RUN_FLAGS, MAIN];
    const env = { GW_HOME: t.f.root, GW_CLAY: "twin", GW_CLIENT: "acme", GREENWARE_STATE_DIR: dir, HOME: dir, PATH: process.env.PATH ?? "" };
    const [person, stage] = await Promise.all([clay({ gw, env, root }, ["whoami"]), clay({ gw, env: { ...env, GW_PLAY: "acme/tools-01", GW_STAGE: "build", GW_STAGE_PROOF: "forged" }, root }, ["workflows", "list"])]);
    expect(person.ok).toBe(true);
    const [first, ...json] = person.text.split("\n");
    expect(first).toBe("Exit code 0");
    expect(JSON.parse(json.join("\n")).workspace.id).toBe("ws_demo");
    expect(stage.ok).toBe(false);
    expect(stage.text).toStartWith("Exit code 77\nstderr:\n");
    expect(stage.text).toContain("untrusted_stage");
  } finally {
    t.cleanup();
  }
});

test("arguments reach the process as plain text, after clay, in the play folder", async () => {
  const gw = standIn("console.log(JSON.stringify({ args: process.argv.slice(2), cwd: process.cwd() }));");
  const args = ["workflows", "list; rm -rf .", "$(touch pwned)", "a b", "'\"`", "> out", ""];
  const r = await clay({ gw }, args);
  expect(JSON.parse(r.text.split("\n")[1]!)).toEqual({ args: ["clay", ...args], cwd: dir });
  expect(existsSync(join(dir, "pwned"))).toBe(false);
  expect(existsSync(join(dir, "out"))).toBe(false);
});

test("the exit code, stdout and stderr are passed back", async () => {
  const gw = standIn('console.log("out"); console.error("why"); process.exit(77);');
  expect(await clay({ gw }, [])).toEqual({ ok: false, text: "Exit code 77\nout\nstderr:\nwhy" });
});

test("very long output is cut and says so, and the exit code survives", async () => {
  const r = await clay({ gw: standIn('process.stdout.write("x".repeat(300_000));') }, []);
  expect(r.text).toStartWith("Exit code 0\nxxx");
  expect(r.text).toEndWith("[Output cut at 100000 characters. Ask Clay for less, for example with a limit.]");
  expect(r.text.length).toBeLessThan(100_200);
});

test("the process gets exactly the caller's environment: a key in gw's own is absent", async () => {
  const saved = process.env.OPENAI_API_KEY;
  process.env.OPENAI_API_KEY = "sk-fake-parent-key";
  try {
    const env = { GW_CLIENT: "acme", PATH: "/usr/bin:/bin" };
    const r = await clay({ gw: standIn("console.log(JSON.stringify(process.env));"), env }, []);
    expect(r.ok).toBe(true);
    expect(JSON.parse(r.text.split("\n")[1]!)).toEqual(env);
    expect(r.text).not.toContain("sk-fake-parent-key");
  } finally {
    if (saved === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = saved;
  }
});

test("cancelling the stage stops the process and what it started", async () => {
  const gw = standIn(`
    const child = Bun.spawn(["sleep", "60"], { stdout: "inherit" });
    await Bun.write("pids.tmp", JSON.stringify([process.pid, child.pid]));
    require("node:fs").renameSync("pids.tmp", "pids.json");
    await Bun.sleep(60_000);`);
  const stage = new AbortController();
  const call = clay({ gw }, [], stage.signal);
  await until(() => existsSync(join(dir, "pids.json")));
  const pids = JSON.parse(readFileSync(join(dir, "pids.json"), "utf8")) as number[];
  expect(pids.map(pidAlive)).toEqual([true, true]);
  stage.abort();
  expect(await call).toEqual({ ok: false, text: "Cancelled: gw clay was stopped before it finished." });
  await until(() => !pids.some(pidAlive));
});

test("a process that ignores the polite stop is killed", async () => {
  const gw = standIn('process.on("SIGTERM", () => {}); await Bun.write("ready", ""); await Bun.sleep(60_000);');
  const stage = new AbortController();
  const call = clay({ gw }, [], stage.signal);
  await until(() => existsSync(join(dir, "ready")));
  stage.abort();
  expect((await call).text).toStartWith("Cancelled");
});

test("a program that can't be started is an answer, not an exception", async () => {
  expect(await clay({ gw: [join(dir, "missing")] }, [])).toEqual({ ok: false, text: "clay failed: ENOENT" });
});
