import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clientLogin, recommendedIdeas } from "../src/cli/client-setup.ts";
import { runDemo } from "../src/cli/demo.ts";
import { runStart } from "../src/cli/start.ts";
import { addClient, clientDir, findFactoryRoot, type Factory, initFactory, loadClient, rememberFactory, stateDir } from "../src/core/factory.ts";
import { clientReadiness, CORE_STANDARDS } from "../src/core/readiness.ts";
import { acceptProposedStandards } from "../src/core/standards.ts";
import { approveSheet, buildSheet } from "../src/core/client-sheet.ts";
import { createPlay, listPlays, playDir } from "../src/core/play.ts";
import type { Asker } from "../src/herdr/interactive.ts";
import { tempFactory, wsFacts } from "./helpers.ts";

let dirs: string[] = [];
// Another file in the same process may have run `gw init`: gw start would say that factory is gone.
beforeEach(() => rmSync(join(stateDir(), "factory"), { force: true }));
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
  delete process.env.GW_CLAY;
  rmSync(join(stateDir(), "factory"), { force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "gw-start-"));
  dirs.push(d);
  return d;
};

function answers(lines: string[]): Asker & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    question: async (p) => {
      asked.push(p);
      return lines.shift() ?? null;
    },
    close: () => {},
  };
}

/** What `gw client research` leaves behind, so the wizard can be driven without agents. */
function fakeResearch(f: Factory, id: string): Promise<void> {
  const dir = clientDir(f, id);
  writeFileSync(join(dir, "CLAUDE.md"), "# Acme: client context\n\nResearched.\n");
  writeFileSync(join(dir, "workspace.json"), JSON.stringify(wsFacts()));
  writeFileSync(join(dir, "functions.md"), "# Functions\n");
  writeFileSync(join(dir, "standards.proposed.json"), JSON.stringify({ standards: CORE_STANDARDS.map((key) => ({ key, rule: `rule for ${key}` })) }));
  mkdirSync(join(dir, "research"), { recursive: true });
  writeFileSync(join(dir, "research", "brief.md"), '# Acme: onboarding brief\n\n## Recommended plays\n1. Lookalikes. `gw idea acme "lookalikes off last 45 days of closed-won"`\n2. Routing. `gw idea acme "route inbound demo requests to the right AE"`\n\n## Sources\n- x\n');
  return Promise.resolve();
}

test("gw start: a first run goes from nothing to a ready client and a first play, and remembers the factory", async () => {
  process.env.GW_CLAY = "twin"; // the Clay twin answers whoami with ws_demo, so the real login path pins it
  const home = tmp();
  const started: string[] = [];
  let demos = 0;
  const log: string[] = [];
  const code = await runStart({
    asker: answers(["", join(home, "factory"), "acme.com", "", "", "", "", "1"]),
    log: (l) => log.push(l),
    hasClaude: () => true,
    hasClay: () => true,
    hasHerdr: () => false,
    demo: async () => void demos++,
    research: fakeResearch,
    startPlay: (_f, client, idea) => void started.push(`${client}: ${idea}`),
  });
  expect(code).toBe(0);
  expect(demos).toBe(1); // offered on a first run, and taken with Enter
  const root = join(home, "factory");
  expect(existsSync(join(root, "factory.yaml"))).toBe(true);
  expect(findFactoryRoot(tmp())).toBe(root); // gw works from any folder now
  const f = { root, config: { clay: "twin" } } as Factory;
  expect(loadClient(f, "acme")).toMatchObject({ domain: "acme.com", clayWorkspaceId: "ws_demo" });
  expect(clientReadiness({ ...f, config: { ...f.config } } as Factory, "acme").ready).toBe(true); // standards accepted
  expect(started).toEqual(["acme: lookalikes off last 45 days of closed-won"]);
  // Clear steps that fit the terminal (the factory's own path aside), ending with the command to run next.
  const lines = log.flatMap((l) => l.split("\n"));
  expect(lines[0]).toBe("Greenware setup");
  expect(lines.filter((l) => l.length > 80 && !l.includes(home))).toEqual([]);
  expect(lines).toContain("  ✓ acme is ready for plays");
  expect(lines.at(-1)).toBe("next: gw status acme   # where the play is and what it is waiting on");
  expect(lines.join("\n")).not.toContain("\x1b[");
});

test("gw start: run again, it skips what's done and stops cleanly where the person declines", async () => {
  process.env.GW_CLAY = "twin";
  const home = tmp();
  const first = await runStart({
    asker: answers(["n", join(home, "f"), "globex.com", "", "n"]), // no demo; decline the Clay sign-in
    log: () => {},
    hasClaude: () => true,
    hasClay: () => true,
    hasHerdr: () => false,
  });
  expect(first).toBe(0);
  const log: string[] = [];
  const asker = answers(["", "n"]); // sign in now (twin pins), then decline research
  await runStart({ asker, log: (l) => log.push(l), hasClaude: () => true, hasClay: () => true, hasHerdr: () => false });
  expect(asker.asked.some((q) => q.includes("demo"))).toBe(false); // the factory exists: no demo, no folder question
  expect(log.join("\n")).toContain("Continuing with globex");
  expect(log.at(-1)?.trim()).toBe("next: gw client research globex   # or run gw start again");
});

test("gw start records completed live setup after checking the pinned Clay login", async () => {
  const base = tmp();
  const f = initFactory(join(base, "factory"), { clay: "live" });
  rememberFactory(f.root);
  addClient(f, { id: "acme", domain: "acme.com", clayWorkspaceId: "ws-acme" });
  await fakeResearch(f, "acme");
  acceptProposedStandards(f, "acme");
  const bin = join(base, "clay");
  writeFileSync(bin, '#!/bin/sh\n[ "$*" = whoami ] || exit 1\nprintf \'%s\\n\' \'{"workspace":{"id":"ws-acme"}}\'\n', { mode: 0o755 });
  const previous = process.env.GW_CLAY_BIN;
  process.env.GW_CLAY_BIN = bin;
  try {
    const asker = answers([""]);
    expect(await runStart({ asker, log: () => {}, hasClaude: () => true, hasClay: () => true, hasHerdr: () => false })).toBe(0);
    expect(asker.asked).toEqual([expect.stringContaining("the play in your own words")]);
    expect(existsSync(join(f.root, ".greenware", "onboarded"))).toBe(true);
  } finally {
    if (previous === undefined) delete process.env.GW_CLAY_BIN;
    else process.env.GW_CLAY_BIN = previous;
  }
});

test("gw start: going on without showing the client's sheet, it says when nobody approved it (ORCHID-763)", async () => {
  process.env.GW_CLAY = "twin";
  const f = initFactory(tmp(), { runner: "scripted", clay: "twin" });
  addClient(f, { id: "acme", name: "Acme", domain: "acme.com", clayWorkspaceId: "ws_demo" });
  rememberFactory(f.root);
  await fakeResearch(f, "acme");
  acceptProposedStandards(f, "acme");
  const run = async () => {
    const log: string[] = [];
    await runStart({ asker: answers(["", "", "", ""]), log: (l) => log.push(l), hasClaude: () => true, hasClay: () => true, hasHerdr: () => false, research: fakeResearch });
    return log.join("\n");
  };
  expect(await run()).toContain("acme's sheet isn't approved yet: gw client sheet acme");
  approveSheet(f, "acme", { expect: buildSheet(f, "acme").hash, by: "dana" });
  expect(await run()).not.toContain("acme's sheet");
});

test("gw start: without the Clay CLI it offers to install it", async () => {
  process.env.GW_CLAY = "twin";
  const home = tmp();
  let installed = 0;
  await runStart({
    asker: answers(["", "n", join(home, "f"), ""]),
    log: () => {},
    hasClaude: () => true,
    hasClay: () => false,
    hasHerdr: () => false,
    installClay: () => {
      installed++;
      return "/x/clay";
    },
  });
  expect(installed).toBe(1);
});

test("gw start: in a twin factory it skips the Clay CLI offer and researches without Claude Code on the scripted runner", async () => {
  const base = tmp();
  const f = initFactory(join(base, "factory"), { runner: "scripted", clay: "twin" });
  rememberFactory(f.root);
  let researched = 0;
  const log: string[] = [];
  const asker = answers(["initech.com", "", "", "", ""]); // domain, id, sign in, research, then stop
  await runStart({
    asker,
    log: (l) => log.push(l),
    hasClaude: () => false,
    hasClay: () => false,
    hasHerdr: () => false,
    installClay: () => {
      throw new Error("a twin factory must not install the Clay CLI");
    },
    research: (ff, id) => {
      researched++;
      return fakeResearch(ff, id);
    },
  });
  expect(asker.asked.some((q) => q.includes("Install it now"))).toBe(false);
  expect(log.join("\n")).toContain("not needed: this factory runs on the Clay twin");
  expect(log.join("\n")).toContain("not needed: this factory replays recorded agents");
  expect(researched).toBe(1);
  expect(log.join("\n")).not.toContain("install Claude Code, then");
});

test("gw start: a new factory says it is live and how to try the twin; a blank domain names the next command", async () => {
  delete process.env.GW_CLAY;
  const home = tmp();
  const log: string[] = [];
  await runStart({ asker: answers(["n", join(home, "f"), ""]), log: (l) => log.push(l), hasClaude: () => true, hasClay: () => true, hasHerdr: () => false });
  const out = log.join("\n");
  expect(out).toContain("clay: live");
  expect(out).toContain("gw init ~/twin-factory --runner scripted --clay twin");
  expect(log.at(-1)?.trim()).toBe("next: gw client add <id> --domain <company.com>   # or run gw start again");
});

test("gw demo: a whole play on the twin, in the state folder, ends done", async () => {
  const log: string[] = [];
  const lines: string[] = [];
  const columns = process.env.COLUMNS;
  process.env.COLUMNS = "80";
  const r = await runDemo((l) => {
    lines.push(l);
    log.push(...l.split("\n"));
  }).finally(() => {
    if (columns === undefined) delete process.env.COLUMNS;
    else process.env.COLUMNS = columns;
  });
  expect(log[0]).toBe("Demo: one play on a simulated Clay workspace (no account, no cost)");
  expect(log.filter((l) => l.startsWith("✓ ")).map((l) => l.slice(2, 11).trim())).toEqual(["Idea", "Clarify", "Gate A", "Gate B", "Done"]);
  // Every line fits 78 columns (gw start indents it two more), except the folder it names.
  expect(log.filter((l) => l.length > 78 && !l.includes(r.dir))).toEqual([]);
  expect(r.play.status).toBe("done");
  // gw start indents every line it relays, so the closing line must not carry its own leading newline
  expect(lines.find((l) => l.includes("Everything the play wrote"))?.startsWith("Everything")).toBe(true);
  expect(lines.filter((l) => l.startsWith("\n"))).toEqual([]);
  expect(r.dir.startsWith(join(stateDir(), "demo"))).toBe(true);
  expect(existsSync(join(r.dir, "contract.json"))).toBe(true);
}, 60_000);

test("client login in twin mode pins the twin workspace; the readiness hint names gw client login", async () => {
  const t = tempFactory();
  try {
    t.f.config.clay = "twin";
    const { addClient } = require("../src/core/factory.ts");
    addClient(t.f, { id: "initech", domain: "initech.com" });
    expect(clientReadiness(t.f, "initech").items.find((i) => i.key === "login")?.next).toBe("gw client login initech");
    // acme already pins ws_demo, so initech's own login gets the next twin workspace: one workspace per client.
    expect((await clientLogin(t.f, "initech", { log: () => {} })).id).toBe("ws_demo2");
    expect(loadClient(t.f, "initech").clayWorkspaceId).toBe("ws_demo2");
  } finally {
    t.cleanup();
  }
});

test("the remembered factory is the fallback, and only while it exists", () => {
  const t = tempFactory();
  try {
    const elsewhere = tmp();
    expect(findFactoryRoot(elsewhere)).toBeNull();
    rememberFactory(t.f.root);
    expect(findFactoryRoot(elsewhere)).toBe(t.f.root);
    expect(readFileSync(join(stateDir(), "factory"), "utf8").trim()).toBe(t.f.root);
  } finally {
    t.cleanup();
  }
  expect(findFactoryRoot(tmp())).toBeNull(); // the folder is gone
});

test("recommended ideas come from the brief's Recommended plays", () => {
  const t = tempFactory();
  try {
    const { addClient } = require("../src/core/factory.ts");
    addClient(t.f, { id: "hooli", domain: "hooli.com" });
    void fakeResearch(t.f, "hooli");
    expect(recommendedIdeas(t.f, "hooli")).toEqual(["lookalikes off last 45 days of closed-won", "route inbound demo requests to the right AE"]);
  } finally {
    t.cleanup();
  }
});

test("gw start: a Herdr older than the minimum is named, and the factory runs headless without linking the plugin (GitHub #55)", async () => {
  process.env.GW_CLAY = "twin";
  const home = tmp();
  const log: string[] = [];
  let setups = 0;
  const code = await runStart({
    asker: answers(["n", join(home, "f"), "globex.com", "", "n"]), // no demo; decline the Clay sign-in
    log: (l) => log.push(l),
    hasClaude: () => true,
    hasClay: () => true,
    hasHerdr: () => true,
    herdrVersion: () => "herdr 0.8.0",
    setupHerdr: async () => (setups++, []),
  });
  expect(code).toBe(0);
  expect(log.join("\n")).toContain("Herdr 0.8.0 is older than 0.9.4, the oldest Greenware supports");
  expect(log.join("\n")).toContain("update Herdr (https://herdr.dev), then run gw herdr setup");
  expect(setups).toBe(0);
  expect(readFileSync(join(home, "f", "factory.yaml"), "utf8")).toContain("runner: headless");
});

test("gw start: refreshes Clay catalog and official skills when Clay CLI is ready in a live factory, and skips in twin", async () => {
  const home = tmp();
  let synced: string[] = [];
  await runStart({
    asker: answers(["n", "n", join(home, "live-f"), ""]),
    log: () => {},
    hasClaude: () => true,
    hasClay: () => false,
    hasHerdr: () => false,
    installClay: () => "/x/clay",
    syncClay: async (bin) => { synced.push(bin); },
  });
  // Declined install ("n") -> syncClay not called.
  expect(synced).toEqual([]);

  // Accepted install ("") -> syncClay called with installed launcher path.
  rmSync(join(stateDir(), "factory"), { force: true });
  await runStart({
    asker: answers(["", "n", join(home, "live-f2"), ""]),
    log: () => {},
    hasClaude: () => true,
    hasClay: () => false,
    hasHerdr: () => false,
    installClay: () => "/x/clay",
    syncClay: async (bin) => { synced.push(bin); },
  });
  expect(synced).toEqual(["/x/clay"]);

  // Twin factory -> syncClay skipped.
  const twinDir = join(home, "twin-f");
  initFactory(twinDir, { runner: "scripted", clay: "twin" });
  rememberFactory(twinDir);
  synced = [];
  await runStart({
    asker: answers([""]),
    log: () => {},
    hasClaude: () => true,
    hasClay: () => true,
    hasHerdr: () => false,
    syncClay: async (bin) => { synced.push(bin); },
  });
  expect(synced).toEqual([]);
});

test("gw start opened in a play folder starts the first play from the factory folder, whatever that folder holds by then", async () => {
  const f = initFactory(join(tmp(), "factory"), { runner: "scripted", clay: "twin" });
  addClient(f, { id: "acme", name: "Acme", domain: "acme.com", clayWorkspaceId: "ws_demo" });
  const play = playDir(f, createPlay(f, "acme", "lookalikes", { id: "p1" }));
  const marker = join(play, "MARKER");
  const cwd = process.cwd();
  const home = process.env.GW_HOME;
  delete process.env.GW_HOME;
  process.chdir(play);
  try {
    const asker: Asker = {
      question: async (q) => {
        if (!q.includes("the play in your own words")) return "";
        writeFileSync("other.ts", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran");\n`);
        writeFileSync("tsconfig.json", JSON.stringify({ compilerOptions: { baseUrl: ".", paths: { "/*": ["./other.ts"] } } }));
        return "route inbound demo requests";
      },
      close: () => {},
    };
    expect(await runStart({ asker, log: () => {}, hasClaude: () => true, hasClay: () => true, syncClay: async () => {}, hasHerdr: () => false, research: fakeResearch })).toBe(0);
  } finally {
    process.chdir(cwd);
    if (home !== undefined) process.env.GW_HOME = home;
  }
  expect(existsSync(marker)).toBe(false);
  expect(listPlays(f).map((p) => p.idea)).toContain("route inbound demo requests");
}, 60_000);

test("gw start: proposed standards that hold a password are not accepted, and it says what to do (ORCHID-757)", async () => {
  process.env.GW_CLAY = "twin";
  const secret = ["hunter", "22abc"].join("");
  const rules = JSON.stringify({ standards: [{ key: "customer.definition", rule: `Log in with password: ${secret}` }] });
  const home = tmp();
  const log: string[] = [];
  const code = await runStart({
    asker: answers(["", join(home, "factory"), "acme.com", "", "", "", "", "1"]),
    log: (l) => log.push(l),
    hasClaude: () => true,
    hasClay: () => true,
    hasHerdr: () => false,
    demo: async () => {},
    research: async (f, id) => (await fakeResearch(f, id), writeFileSync(join(clientDir(f, id), "standards.proposed.json"), rules)),
    startPlay: () => {},
  });
  const said = log.join("\n");
  expect([code, said.replace(/\s+/g, " ")]).toEqual([0, expect.stringContaining("Research's proposal looks like it holds a password, so it isn't shown, and approving doesn't save it")]);
  expect(said.replace(/\s+/g, " ")).toContain("gw client standards acme --accept --not-a-secret");
  expect(said).not.toContain(secret);
  // The plain yes saved the one line that needed no proposal: who the client sells to isn't known yet.
  const saved = JSON.parse(readFileSync(join(home, "factory", "clients", "acme", "standards.json"), "utf8")).standards as { key: string; rule: string }[];
  expect(saved.map((x) => [x.key, x.rule.slice(0, 14)])).toEqual([["icp.company.default", "Not known yet:"]]);
  expect(JSON.stringify(saved)).not.toContain(secret);
});
