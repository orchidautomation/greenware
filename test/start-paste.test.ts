/**
 * ORCHID-757: a paste at a `gw start` question is one answer. Every test here is a real shell on a real terminal (a
 * pty) that runs gw, because what goes wrong is what the shell does with the lines gw left: it runs them.
 */
import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { addClient, clientDir, type Factory, initFactory } from "../src/core/factory.ts";
import { listPlays } from "../src/core/play.ts";
import { clientReadiness, CORE_STANDARDS } from "../src/core/readiness.ts";
import { acceptProposedStandards } from "../src/core/standards.ts";
import { wsFacts } from "./helpers.ts";

setDefaultTimeout(60_000);

const SRC = join(import.meta.dir, "..", "src");
const [PASTE, END] = ["\u001b[200~", "\u001b[201~"];
let dirs: string[] = [];
let shells: (() => void)[] = [];
afterEach(() => {
  for (const end of shells) end();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  [dirs, shells] = [[], []];
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "gw-paste-"));
  dirs.push(d);
  return d;
};

/** A twin factory, with a client ready for its first play or with none. */
function factory(client: boolean): Factory {
  const f = initFactory(tmp(), { runner: "scripted", clay: "twin" });
  if (!client) return f;
  addClient(f, { id: "acme", name: "Acme", domain: "acme.com", clayWorkspaceId: "ws_demo" });
  const dir = clientDir(f, "acme");
  writeFileSync(join(dir, "CLAUDE.md"), "# Acme: client context\n\nResearched.\n");
  writeFileSync(join(dir, "workspace.json"), JSON.stringify(wsFacts()));
  writeFileSync(join(dir, "functions.md"), "# Functions\n");
  writeFileSync(join(dir, "standards.proposed.json"), JSON.stringify({ standards: CORE_STANDARDS.map((key) => ({ key, rule: `rule for ${key}` })) }));
  acceptProposedStandards(f, "acme");
  expect(clientReadiness(f, "acme").ready).toBe(true);
  return f;
}

/** An interactive bash in an empty folder. `says` waits for text on the screen; `left` ends the shell and lists the folder. */
async function shell(f: Factory) {
  const cwd = tmp();
  const home = tmp();
  mkdirSync(join(home, "state"));
  let screen = "";
  const child = Bun.spawn(["bash", "--norc", "--noprofile", "-i"], {
    cwd,
    env: { PATH: `${join(process.execPath, "..")}:/usr/bin:/bin`, HOME: home, TERM: "xterm-256color", PS1: "ready$ ", HISTFILE: "", GW_HOME: f.root, GREENWARE_STATE_DIR: join(home, "state"), GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" },
    terminal: { cols: 120, rows: 40, data: (_: unknown, d: Uint8Array) => void (screen += Buffer.from(d).toString("utf8")) },
  } as Parameters<typeof Bun.spawn>[1]);
  const { terminal } = child as unknown as { terminal: { write(s: string): void; close(): void } };
  shells.push(() => (child.kill("SIGKILL"), terminal.close())); // an interactive bash ignores a plain kill
  const says = async (text: string, from = 0): Promise<number> => {
    for (let i = 0; i < 1_000; i++) {
      const at = screen.indexOf(text, from);
      if (at >= 0) return at + text.length;
      await Bun.sleep(20);
    }
    throw new Error(`the screen never said ${JSON.stringify(text)}:\n${screen}`);
  };
  await says("ready$ ");
  return {
    says,
    type: (s: string) => terminal.write(s),
    screen: () => screen,
    /** After gw has ended: the shell still works, echoes what is typed, and ran nothing it was not asked to. */
    async ranNothing(): Promise<void> {
      terminal.write("echo a''live; stty -a | tr ' ;' '\\n\\n' | grep -x -e echo -e icanon | tr '\\n' ' '; echo\r");
      await says("icanon", await says("alive"));
      expect(existsSync(join(cwd, "RAN"))).toBe(false);
      expect(screen).not.toContain("command not found");
    },
  };
}

const START = `bun ${join(SRC, "cli", "main.ts")} start`;
const LAST = "in your own words (blank to stop here) › ";
/** To the last question, past the one about where plays are saved: "not now". */
async function toLast(sh: Awaited<ReturnType<typeof shell>>): Promise<number> {
  await sh.says("(blank: not now) › ");
  sh.type("\r");
  return sh.says(LAST);
}
const LINES = ["Lookalikes of closed won, over $50M", "touch RAN", "", "  - route to `AE` owned 日本語"];

for (const [name, before, after] of [["a terminal that marks a paste", PASTE, END], ["one that doesn't", "", ""]] as const) {
  test(`${name}: every line is the idea, and none is run`, async () => {
    const f = factory(true);
    const sh = await shell(f);
    sh.type(`${START}\r`);
    await toLast(sh);
    sh.type(`${before}${LINES.join("\r")}${after}\r`);
    await sh.says("ready$ ", await sh.says("Everyday commands"));
    await sh.ranNothing();
    expect(listPlays(f).map((p) => p.idea)).toEqual([LINES.join("\n")]);
  });
}

test("lines pasted at an earlier question never answer the next one", async () => {
  const f = factory(false);
  const sh = await shell(f);
  sh.type(`${START}\r`);
  await sh.says("blank to stop here) › ");
  sh.type("acme.com\rtouch RAN\ry\r");
  const asked = await sh.says("A short id for it [acme] › ");
  await Bun.sleep(300);
  expect(sh.screen().slice(asked).trim()).toBe("");
  sh.type("\u0004"); // Ctrl-D
  await sh.says("ready$ ", asked);
  await sh.ranNothing();
});

test("Ctrl-C with a paste still coming in: gw ends and the shell runs none of it", async () => {
  const sh = await shell(factory(true));
  sh.type(`${START}\r`);
  const asked = await toLast(sh);
  sh.type("half an idea\u0003touch RAN\rtouch RAN\r");
  await sh.says("ready$ ", asked);
  await sh.ranNothing();
});

test("an error, or an exit in the middle, leaves nothing for the shell either", async () => {
  const sh = await shell(factory(true));
  const driver = join(tmp(), "ask.ts");
  writeFileSync(driver, `import { ttyAsker } from "${SRC}/cli/tty.ts";\nconst a = ttyAsker();\nconsole.log("got " + JSON.stringify(await a.question("one › ")));\nif (process.argv[2] === "throw") throw new Error("boom");\nprocess.exit(3);\n`);
  for (const how of ["throw", "exit"]) {
    sh.type(`bun ${driver} ${how}\r`);
    const asked = await sh.says("one › ", sh.screen().length);
    sh.type("first\rtouch RAN\r");
    await sh.says("ready$ ", await sh.says('got "first"', asked));
  }
  await sh.ranNothing();
});

test("Ctrl-C on the client's sheet: gw ends with the command that has the corrections typed so far (ORCHID-763)", async () => {
  const f = factory(true);
  const sh = await shell(f);
  const driver = join(tmp(), "sheet.ts");
  const asker = { terminal: `import { ttyAsker } from "${SRC}/cli/tty.ts";\nconst a = ttyAsker();\nconst ask = (q: string) => a.question(q);`, readline: `import { rl } from "${SRC}/herdr/interactive.ts";\nconst a = rl();\nconst ask = (q: string) => a.question(q);` };
  for (const [name, code] of Object.entries(asker)) {
    writeFileSync(driver, `${code}\nimport { reviewSheet } from "${SRC}/cli/client-sheet.ts";\nimport { loadFactory } from "${SRC}/core/factory.ts";\nawait reviewSheet(loadFactory(${JSON.stringify(f.root)}), "acme", ask, console.log);\nconsole.log("went on");\na.close();\n`);
    sh.type(`clear; bun ${driver}\r`);
    await sh.says("Press Enter to approve, or", sh.screen().length);
    sh.type("persona.default=CFO\r");
    const asked = await sh.says("Press Enter to approve with 1 correction", sh.screen().length - 1);
    sh.type("\u0003");
    const end = await sh.says("ready$ ", asked);
    expect([name, sh.screen().slice(asked, end).replace(/\s+/g, " ").replaceAll(" \\ ", " ")]).toEqual([name, expect.stringContaining('--correct "persona.default=CFO"')]);
  }
  await sh.ranNothing();
});

test("typing: backspace, Ctrl-U, arrows and letters of any script", async () => {
  const sh = await shell(factory(true));
  const driver = join(tmp(), "ask.ts");
  writeFileSync(driver, `import { ttyAsker } from "${SRC}/cli/tty.ts";\nconst a = ttyAsker();\nfor (const lines of [false, true, true]) console.log("got " + JSON.stringify(await a.question("next › ", { lines })));\na.close();\n`);
  sh.type(`bun ${driver}\r`);
  let at = await sh.says("next › ");
  sh.type("nope\u0015caf\u00e9s\u007f \u001b[Dé日本\u007f\r");
  at = await sh.says('got "café é日"', at);
  at = await sh.says("next › ", at);
  sh.type(`one ${PASTE}two\r\nthree${END} four\r`);
  at = await sh.says('got "one two\\nthree four"', at);
  at = await sh.says("next › ", at);
  sh.type("\u0004");
  await sh.says("ready$ ", await sh.says("got null", at));
  await sh.ranNothing();
});

test("without stty the terminal is read line by line, and a paste is still one answer", async () => {
  const sh = await shell(factory(true));
  const driver = join(tmp(), "ask.ts");
  writeFileSync(driver, `import { ttyAsker } from "${SRC}/cli/tty.ts";\nconst a = ttyAsker();\nfor (const lines of [true, false]) console.log("got " + JSON.stringify(await a.question("next › ", { lines })));\na.close();\n`);
  sh.type(`PATH=/nowhere ${process.execPath} ${driver}\r`);
  let at = await sh.says("next › ");
  sh.type("one\rtouch RAN\r");
  at = await sh.says('got "one\\ntouch RAN"', at);
  at = await sh.says("next › ", at);
  sh.type("two\rtouch RAN\r");
  await sh.says("ready$ ", await sh.says('got "two"', at));
  await sh.ranNothing();
});
