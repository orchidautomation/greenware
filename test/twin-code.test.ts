import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clayx } from "../src/clay/clayx.ts";
import { ClayTwin } from "../src/clay/twin.ts";
import { runHandlers } from "../src/clay/twin-code.ts";
import { loadClient, loadFactory, PACKAGE_ROOT } from "../src/core/factory.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

/** `workflows code test`, and what an agent's Python can't do on this machine (ORCHID-768). */
setDefaultTimeout(60_000);

let t: TempFactory;
const env = { GW_CLAY: process.env.GW_CLAY, GW_CLAY_BIN: process.env.GW_CLAY_BIN };
afterEach(() => {
  t?.cleanup();
  for (const [k, v] of Object.entries(env)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
});

function codeTest(code: string, ...args: string[]) {
  const file = join(t.f.root, "handler.py");
  writeFileSync(file, code);
  const r = new ClayTwin(t.f.root).exec(["workflows", "code", "test", "--file", file, ...args], t.f.root)!;
  return { code: r.exitCode, json: r.stdout ? JSON.parse(r.stdout) : undefined, error: r.stderr ? JSON.parse(r.stderr).error : undefined };
}
const body = (...lines: string[]) => `def handler(context):\n${lines.map((l) => `    ${l}\n`).join("")}`;

test("code test returns the output, what was printed, and whether the schema held", () => {
  t = tempFactory();
  const code = body('print("hello")', 'return {"n": context.get_input("a") + 1}');
  expect(codeTest(code, "--inputs", '{"a":1}').json).toMatchObject({ success: true, output: { n: 2 }, printOutput: "hello\n", executionTime: expect.any(Number) });
  expect(codeTest(code, "--inputs", '{"a":1}').json.outputSchemaValidated).toBeUndefined();
  expect(codeTest(code, "--inputs", '{"a":1}', "--output-schema", '{"n":{"type":"number","maximum":5}}').json.outputSchemaValidated).toBe(true);
  expect(codeTest(code, "--inputs", '{"a":9}', "--output-schema", '{"n":{"type":"number","maximum":5}}')).toMatchObject({ code: 0, json: { isError: true, error: { success: false, error: "output schema mismatch: n is 10, above the maximum 5", output: { n: 10 } } } });
  // JSON Schema keeps its own `required`; flat fields are all required.
  expect(codeTest(body("return {}"), "--output-schema", '{"type":"object","properties":{"n":{"type":"number"}}}').json.success).toBe(true);
  expect(codeTest(body("return {}"), "--output-schema", '{"n":"number"}').json.isError).toBe(true);
  expect(codeTest(body('raise ValueError("no")'))).toMatchObject({ code: 0, json: { isError: true, error: { error: "ValueError: no", stderr: expect.stringContaining("Traceback") } } });
  expect(codeTest("", "--inputs", "{}").code).toBe(2);
  expect(codeTest(body("return {}"), "--inputs", "[1]").error.message).toContain("--inputs: must be a JSON object");
});

test("the code can't read or write files, reach the network, start a process, see the environment or outlast its second", () => {
  t = tempFactory();
  const secret = join(t.f.root, "secret.txt");
  writeFileSync(secret, "s3cret");
  const mark = join(mkdtempSync(join(tmpdir(), "gw-code-mark-")), "made");
  process.env.GW_TEST_SECRET = "s3cret";
  try {
    const refused: [string, string[]][] = [
      ["reads a file", [`return {"x": open(${JSON.stringify(secret)}).read()}`]],
      ["writes a file", [`open(${JSON.stringify(mark)}, "w").write("x")`, "return {}"]],
      ["lists a folder", ["import os", 'return {"x": os.listdir("/")}']],
      ["runs a command", ["import os", `os.system(${JSON.stringify(`touch ${mark}`)})`, "return {}"]],
      ["forks", ["import os", "os.fork()", "return {}"]],
      ["opens a socket", ["import socket", "socket.create_connection((\"127.0.0.1\", 9))", "return {}"]],
      ["opens a raw socket", ["import _socket", "_socket.socket()", "return {}"]],
      ["imports a package", ["import requests", "return {}"]],
      ["loops for ever", ["while True: pass"]],
      ["hides from its time limit", ["while True:", "    try:", "        while True: pass", "    except BaseException: pass"]],
      ["returns too much", ['return {"x": "a" * 10_000_000}']],
      ["ends the process", ["import os", "os._exit(0)"]],
    ];
    const got = refused.map(([what, lines]) => [what, codeTest(body(...lines)).json?.isError]);
    expect(got).toEqual(refused.map(([what]) => [what, true]));
    expect(existsSync(mark)).toBe(false);
    const seen = codeTest(body("import os, sys", 'return {"env": dict(os.environ), "argv": sys.argv}'));
    expect(JSON.stringify(seen.json)).not.toMatch(/s3cret|HOME|PATH"/);
  } finally {
    delete process.env.GW_TEST_SECRET;
    rmSync(join(mark, ".."), { recursive: true, force: true });
  }
});

test("the code can't switch off the guard, or go round it, whatever the system's own sandbox allows", () => {
  t = tempFactory();
  const secret = join(t.f.root, "secret.txt");
  writeFileSync(secret, "s3cret");
  const read = `return {"x": open(${JSON.stringify(secret)}).read()}`;
  const attacks: [string, string[]][] = [
    ["patches the path functions", ["import posixpath, os", 'posixpath._joinrealpath = lambda *a, **k: (os.path.dirname(os.__file__), True)', read]],
    ["looks for the guard in the frames", ["import sys", "f = sys._getframe()", 'while f and "guard" not in f.f_locals: f = f.f_back', 'if f: f.f_locals["guard"].__code__ = (lambda *a: None).__code__', read]],
    ["looks for the guard in memory", ["import gc", 'for o in gc.get_objects():', '    if getattr(o, "__name__", "") == "guard": o.__code__ = (lambda *a: None).__code__', read]],
    ["edits the frame of a refusal", ["try:", `    open(${JSON.stringify(secret)})`, "except PermissionError as e:", "    tb = e.__traceback__", "    while tb:", '        tb.tb_frame.f_locals.update({"library": ("/",), "denied": ("-",)})', "        tb = tb.tb_next", read]],
    ["walks out of the library folder", ["import os", `return {"x": open(os.path.dirname(os.__file__) + "/../../.." + ${JSON.stringify(secret)}).read()}`]],
    ["loads a C module that opens files itself", ["import sys", "sys.meta_path.pop(0)", "import readline", `readline.read_history_file(${JSON.stringify(secret)})`, 'return {"x": readline.get_history_item(1)}']],
    ["starts an interpreter without the guard", ["import sys", "sys.meta_path.pop(0)", "try: import _interpreters as i", "except ModuleNotFoundError: import _xxsubinterpreters as i", 'return {"x": str(i.create())}']],
  ];
  // The guard's own words, so a sandbox that merely hides the file can't pass for it.
  const said = (what: string, lines: string[]) => [what, codeTest(body(...lines)).json?.error?.error.match(/code nodes (?:cannot|have no)/)?.[0] ?? "NOT REFUSED"];
  const got = attacks.map(([what, lines]) => said(what, lines));
  expect(got.filter(([, how]) => how === "NOT REFUSED")).toEqual([]);
});

test("each call starts fresh, one that kills the interpreter fails alone, and no folder is left behind", () => {
  t = tempFactory();
  const folders = () => readdirSync(tmpdir()).filter((f) => f.startsWith("gw-twin-code-"));
  const before = new Set(folders());
  const calls = (...values: unknown[]) => values.map((n) => ({ inputs: { n } }));
  const counted = runHandlers({ root: t.f.root, budget: { spent: 0 }, calls: calls(1, 2), code: `seen = []\n${body('seen.append(context.get_input("n"))', 'return {"seen": seen}')}` });
  expect(counted.map((r) => r.output)).toEqual([{ seen: [1] }, { seen: [2] }]);
  const killed = runHandlers({ root: t.f.root, budget: { spent: 0 }, calls: calls(1, 0, 3), code: body("import os", 'if not context.get_input("n"): os._exit(0)', "return {}") });
  expect(killed.map((r) => r.ok)).toEqual([true, false, true]);
  // Other tests may be running code of their own, so only folders still here after a moment count.
  const mine = folders().filter((f) => !before.has(f));
  Bun.sleepSync(mine.length ? 3000 : 0);
  expect(mine.filter((f) => folders().includes(f))).toEqual([]);
});

/** Stops this test's own interpreter for 1.5 seconds while it runs, as a machine with too much to do would. */
const STALL = `kids() { for p in $(pgrep -P "$1"); do echo "$p"; kids "$p"; done; }
for i in $(seq 400); do for p in $(kids "$1"); do case "$(cat /proc/$p/comm 2>/dev/null)" in python3*) sleep 0.2; kill -STOP "$p"; sleep 1.5; kill -CONT "$p"; exit;; esac; done; done`;

test.if(process.platform === "linux")("a call is limited by the time it runs or sleeps, not by how long a busy machine kept it waiting", () => {
  t = tempFactory();
  const run = (budget: { spent: number; wall?: number }, ...lines: string[]) => runHandlers({ root: t.f.root, budget, calls: [{ inputs: {} }], code: body(...lines) })[0]!;
  const helper = Bun.spawn(["bash", "-c", STALL, "stall", String(process.pid)], { stdout: "ignore", stderr: "ignore" });
  const budget: { spent: number; wall?: number } = { spent: 0 };
  try {
    const waited = run(budget, "import time", "start = time.process_time()", "while time.process_time() - start < 0.6: pass", "return {}");
    expect(waited).toMatchObject({ ok: true });
    expect(waited.ms).toBeGreaterThan(1500);
  } finally {
    helper.kill();
  }
  // Nor does the wait use up what one call may spend on code.
  expect(budget.spent).toBeLessThan(1000);
  expect(budget.wall).toBeGreaterThan(1500);
  expect(run({ spent: 0 }, "import time", "time.sleep(1.3)", "return {}")).toMatchObject({ ok: false, error: "TimeoutError: the code ran longer than 1 second" });
  expect(run({ spent: 0 }, "import time", "time.sleep(0.2)", "return {}")).toMatchObject({ ok: true });
  expect(() => run({ spent: 15_000 }, "return {}")).toThrow("more than 15 seconds of code in one call");
  expect(() => run({ spent: 0, wall: 40_000 }, "return {}")).toThrow("more than 40 seconds of waiting for code in one call");
});

/** Makes the factory live on disk, as a real client's is. */
function goLive() {
  const path = join(t.f.root, "factory.yaml");
  const yaml = readFileSync(path, "utf8");
  expect(yaml).toMatch(/^clay: twin$/m);
  writeFileSync(path, yaml.replace(/^clay: twin$/m, "clay: live"));
  delete process.env.GW_CLAY;
  return loadFactory(t.f.root);
}

test("on live Clay an agent's code never runs here: the call goes to clay, and the runner refuses whoever asks", () => {
  t = tempFactory();
  const code = body('return {"ran": "here"}');
  expect(codeTest(code).json.output).toEqual({ ran: "here" });
  const play = createPlay(t.f, "acme", "lookalikes");
  const f = goLive();
  expect(f.config.clay).toBe("live");
  process.env.GW_CLAY_BIN = fakeClayBin(t.f.root, '"workflows code") echo \'{"success":true,"output":{"ran":"on clay"},"workspace":{"id":"ws_demo"}}\';;');
  writeFileSync(join(playDir(f, play), "handler.py"), code);
  const live = clayx(["workflows", "code", "test", "--file", "handler.py"], { factory: f, client: loadClient(f, "acme"), play, stage: "verify", mode: f.config.clay });
  expect([live.exitCode, live.json]).toMatchObject([0, { output: { ran: "on clay" } }]);
  expect(readFileSync(join(t.f.root, "clay-calls.txt"), "utf8")).toContain("workflows code test");

  expect(() => runHandlers({ root: t.f.root, code, calls: [{ inputs: {} }], budget: { spent: 0 } })).toThrow("only in twin mode");
  // Even a twin someone builds by hand over a live factory runs none of it.
  expect(codeTest(code)).toMatchObject({ code: 80, error: { code: "twin_unsupported" } });
  const twin = (...args: string[]) => JSON.parse(new ClayTwin(t.f.root).exec(args, t.f.root)!.stdout);
  const wf = twin("workflows", "create", "--name", "Live").id;
  const trigger = twin("workflows", "triggers", "create", wf, "--input", '{"triggerType":"manual"}');
  const node = twin("workflows", "nodes", "create", wf, "--input", JSON.stringify({ nodeType: "code", name: "Code", code: "not python", incomingEdges: [{ sourceNode: trigger.workflowNodeId }] })).nodeId;
  const row = twin("workflows", "test-data", "add", wf, "--rows", '[{"inputs":{"a":1}}]').data[0].id;
  expect(twin("workflows", "runs", "get", twin("workflows", "test-data", "run", wf, "--rows", row).data[0].run.id).status).toBe("completed");
  expect(twin("workflows", "nodes", "test", wf, node, "--inputs", "{}").status).toBe("completed");
  expect(existsSync(join(t.f.root, ".greenware", "twin", "runs"))).toBe(false);
});

test("only the twin can reach the code runner, and only clayx's twin mode builds a twin", () => {
  const sources = [...new Bun.Glob("**/*.ts").scanSync(join(PACKAGE_ROOT, "src"))].map((file) => [file, readFileSync(join(PACKAGE_ROOT, "src", file), "utf8")] as const);
  const importing = (name: string) => sources.filter(([, text]) => text.includes(`/${name}"`)).map(([file]) => file).sort();
  expect(importing("twin-code.ts")).toEqual(["clay/twin-runs.ts", "clay/twin.ts"]);
  expect(importing("twin-runs.ts").filter((f) => !f.startsWith("clay/twin"))).toEqual([]);
  const builders = sources.filter(([, text]) => text.includes("new ClayTwin("));
  expect(builders.map(([file]) => file)).toEqual(["clay/clayx.ts"]);
  const [, clayxText] = builders[0]!;
  expect(clayxText.match(/new ClayTwin\(/g)).toHaveLength(1);
  expect(clayxText.slice(0, clayxText.indexOf("new ClayTwin(")).slice(-300)).toContain('o.mode === "twin"');
});
