import { beforeAll, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { advance } from "../src/core/engine.ts";
import { loadPlay, playDir, savePlay } from "../src/core/play.ts";
import { ScriptedRunner } from "../src/runner/scripted.ts";
import type { Runner } from "../src/runner/types.ts";
import { factoryAt, type TempFactory } from "./helpers.ts";

// ORCHID-802: whatever happened to a file Gate B rests on, the one line gw prints, pasted as it is, brings the play back
// to a gate that can be approved. Everything here goes through the CLI, as a person's shell would.

setDefaultTimeout(180_000);

const REF = { client: "acme", id: "p-01" };
const NAME = "acme/p-01";
const MAIN = join(import.meta.dir, "..", "src", "cli", "main.ts");
const FILES = ["audit.json", "audit.md", "build.json"];
const APPROVE = `gw approve ${NAME} --gate B --accept-unverified "The sample client has no holdout data" --ack-no-standards`;

beforeAll(async () => (await factoryAt("gate_b")).cleanup());

/** What can happen to a file: each leaves it other than Audit left it. */
const HARM: Record<string, { does: (path: string) => void; says: (file: string) => string }> = {
  deleted: { does: (path) => rmSync(path), says: (file) => `${file} is missing` },
  changed: { does: (path) => writeFileSync(path, path.endsWith(".md") ? `${readFileSync(path, "utf8")}\nOne more line.\n` : JSON.stringify({ ...JSON.parse(readFileSync(path, "utf8")), ...(path.endsWith("build.json") ? { notes: "another note" } : { findings: [] }) })), says: (file) => `${file} changed after Audit` },
  "a pipe": { does: (path) => { rmSync(path); expect(spawnSync("mkfifo", [path]).status).toBe(0); }, says: (file) => `${file} can't be read` },
};

/** Types a line into a shell, as a person pastes it. A gw that waits on a pipe is killed, and counts as a failure. */
async function paste(t: TempFactory, line: string) {
  const p = Bun.spawn(["sh", "-c", `gw() { bun "${MAIN}" "$@"; }\n${line}`], { env: { ...process.env, GW_HOME: t.f.root, GW_NO_UPDATE_CHECK: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 100_000 });
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  return { code: await p.exited, out: (out + err).replace(/\s+/g, " ") };
}
const nextOf = async (t: TempFactory) => JSON.parse((await pasteRaw(t, `gw show ${NAME} --json`)).trim()).next as { action: string; command: string; reason: string };
async function pasteRaw(t: TempFactory, line: string) {
  const p = Bun.spawn(["sh", "-c", `gw() { bun "${MAIN}" "$@"; }\n${line}`], { env: { ...process.env, GW_HOME: t.f.root, GW_NO_UPDATE_CHECK: "1" }, stdin: "ignore", stdout: "pipe", stderr: "ignore", timeout: 60_000 });
  return new Response(p.stdout).text();
}

/** The play is at Gate B again, and a person can approve it: that is what the line is for. */
async function approves(t: TempFactory) {
  expect(loadPlay(t.f, REF)).toMatchObject({ stage: "gate_b", status: "gate" });
  expect((await paste(t, `gw show ${NAME}`)).out).not.toContain("can't be approved");
  const { action, command } = await nextOf(t);
  expect(action).toBe("approve_gate");
  const r = await paste(t, `${command} --no-run`);
  expect(r).toMatchObject({ code: 0 });
  expect(loadPlay(t.f, REF)).toMatchObject({ stage: "publish" });
}

const each = (work: (t: TempFactory, file: string) => Promise<void>) =>
  Promise.all(FILES.map(async (file) => {
    const t = await factoryAt("gate_b");
    try {
      await work(t, file);
    } finally {
      t.cleanup();
    }
  }));

describe.each(Object.keys(HARM))("a file Gate B rests on is %s", (how) => {
  const { does, says } = HARM[how]!;

  test("at Gate B: the refusal, gw show and the next step give one line, and it leads to an approval", async () => {
    await each(async (t, file) => {
      await paste(t, `gw show ${NAME}`);
      does(join(playDir(t.f, REF), file));
      const refused = await paste(t, APPROVE);
      expect(refused).toMatchObject({ code: 1 });
      expect(refused.out).toContain(says(file));
      const line = /again: (gw reject .*? --comment "[^"]*")/.exec(refused.out)![1]!;
      expect(line).toContain(file === "build.json" && how !== "changed" ? "--to build" : "--to verify");
      expect((await nextOf(t)).command).toBe(line);
      const shown = (await paste(t, `gw show ${NAME}`)).out;
      expect(shown).toContain(says(file));
      expect(shown).toContain(line);
      expect(await paste(t, line)).toMatchObject({ code: 0 });
      await approves(t);
    });
  });

  test("at Audit, stopped for a ruling: gw show and the refused ruling name only the one line that works", async () => {
    await Promise.all(FILES.map(async (file) => {
      const t = await factoryAt("audit");
      try {
        const scripted = new ScriptedRunner("lookalikes");
        const runner: Runner = { name: "scripted+", runStage: async (ctx) => {
          const r = await scripted.runStage(ctx);
          writeFileSync(join(ctx.dir, "audit.json"), JSON.stringify({ verdict: "changes_requested", findings: [{ area: "style", severity: "needs_human", finding: "pick the sender name" }] }));
          return r;
        } };
        expect(await advance(t.f, REF, { runner })).toMatchObject({ stage: "audit", status: "manual" });
        expect((await paste(t, `gw show ${NAME}`)).out).toContain("gw accept");
        does(join(playDir(t.f, REF), file));
        const line = `gw retry ${NAME}${file === "build.json" && how !== "changed" ? " --from build" : ""}`;
        const refused = await paste(t, `gw accept ${NAME} --comment "Send it as Sam"`);
        expect(refused).toMatchObject({ code: 1 });
        const shown = (await paste(t, `gw show ${NAME}`)).out;
        for (const said of [refused.out, shown]) {
          expect(said).toContain(says(file));
          expect(said).toContain(line);
          expect(said).not.toContain("gw accept");
        }
        expect(await nextOf(t)).toMatchObject({ action: "retry", command: line });
        expect(await paste(t, line)).toMatchObject({ code: 0 });
        await approves(t);
      } finally {
        t.cleanup();
      }
    }));
  });
});

test("no command waits on a pipe that stands where a file of Gate B's review was", async () => {
  const t = await factoryAt("gate_b");
  try {
    for (const file of [...FILES, "verification.json", "verification.md", "snapshot.json"]) HARM["a pipe"]!.does(join(playDir(t.f, REF), file));
    const said = await Promise.all([`show ${NAME}`, `show ${NAME} --json`, "status", "recheck", "doctor", `export ${NAME}`].map(async (c) => ({ c, ...(await paste(t, `gw ${c}`)) })));
    // paste() kills a gw that is still waiting: no code of its own then.
    expect(said.filter((x) => ![0, 1].includes(x.code)).map((x) => x.c)).toEqual([]);
    expect(said.find((x) => x.c === "recheck")!.out).toContain("needs Build, Verify and Audit again");
    expect(said.find((x) => x.c === `export ${NAME}`)!).toMatchObject({ code: 1 });
  } finally {
    t.cleanup();
  }
});
