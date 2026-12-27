/**
 * ORCHID-757: whatever a person types or pastes straight after a client call starts the right play for the right client
 * with exactly their words, or gets one useful sentence.
 */
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseCommand, UsageError } from "../src/cli/args.ts";
import type { Io } from "../src/cli/drive.ts";
import { otherWordCommand } from "../src/cli/help.ts";
import { clientArg, ideaCommand } from "../src/cli/idea-input.ts";
import { forReader } from "../src/cli/next-words.ts";
import { proposedStandardsLines } from "../src/cli/proposed-standards.ts";
import { gwCommand } from "../src/cli/shell.ts";
import { gateMissing, refuseSplitRef } from "../src/cli/slips.ts";
import { runStart } from "../src/cli/start.ts";
import { saidYes, yesOr } from "../src/cli/yes.ts";
import { addClient, clientDir, type Factory, findClient, initFactory, listClients, loadClient, loadFactory, parseDomain, rememberFactory, stateDir } from "../src/core/factory.ts";
import { workspaceMismatch } from "../src/core/onboard.ts";
import { createPlay, listPlays, loadPlay, parseRef, playDir, playDirs, refString, resolveRef, savePlay, setStatus } from "../src/core/play.ts";
import { advance, moveHeld, resetForRetry } from "../src/core/engine.ts";
import { heldPlays, isHeld, releaseHold } from "../src/core/hold.ts";
import { playDamage } from "../src/core/inbox.ts";
import { ClientConfig } from "../src/core/schemas.ts";
import { refuseSecrets, SecretError, secretKinds } from "../src/core/secrets.ts";
import { chromeState } from "../src/herdr/chrome.ts";
import { type Asker, inboxPopup } from "../src/herdr/interactive.ts";
import { maestroMessage } from "../src/herdr/maestro.ts";
import { attentionFor, renderPlay, runWatch } from "../src/herdr/watch.ts";
import { loadBoard } from "../src/tui/model.ts";
import { nowLines } from "../src/tui/now.ts";

setDefaultTimeout(90_000); // some tests here run gw itself, and CI machines are busy

const SRC = join(import.meta.dir, "..", "src");
const MAIN = join(SRC, "cli", "main.ts");

let dirs: string[] = [];
const tmp = (name = "gw-raw-"): string => {
  const d = mkdtempSync(join(tmpdir(), name));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
  rmSync(join(stateDir(), "factory"), { force: true });
});

function factory(...clients: string[]): Factory {
  const f = initFactory(tmp(), { runner: "scripted", clay: "twin" });
  for (const [i, id] of clients.entries()) addClient(f, { id, name: id[0]!.toUpperCase() + id.slice(1), domain: `${id}.com`, clayWorkspaceId: i ? `ws_demo_${i}` : "ws_demo" });
  return f;
}

/** `gw idea …` in this process, without running the play unless `run`: what a person sees, or the error's text. */
async function idea(f: Factory, args: string[], opts: { json?: boolean; asker?: Asker; run?: boolean } = {}): Promise<{ code: number; out: string; json: Record<string, unknown> | null }> {
  const out: string[] = [];
  let json: Record<string, unknown> | null = null;
  const io: Io = { json: opts.json ?? false, print: (l) => void out.push(l), emit: (o) => void (json = o as Record<string, unknown>) };
  try {
    const p = parseCommand("idea", [...args, ...(opts.run ? [] : ["--no-run"])], () => new UsageError("no subcommands"));
    const code = await ideaCommand(f, p, io, { noRun: !opts.run, id: p.str("id"), ...(opts.asker ? { asker: () => opts.asker! } : {}) });
    return { code, out: out.join("\n"), json };
  } catch (e) {
    return { code: e instanceof UsageError ? 2 : 1, out: (e as Error).message, json };
  }
}

/** The command a message ends with. */
const nextOf = (message: string) => message.split("\n").find((l) => l.startsWith("next: "))?.slice("next: ".length);
const message = (run: () => unknown): string => {
  try {
    run();
  } catch (e) {
    return (e as Error).message;
  }
  return "";
};
const savedIdea = (f: Factory, id: string, client = "acme") => readFileSync(join(playDir(f, { client, id }), "idea.md"), "utf8");
const everyFile = (dir: string): string[] => readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => join(e.parentPath, e.name));

/** The real command line on this checkout, with nothing of the machine's own in reach. */
function gw(root: string, args: string[], opts: { stdin?: string; env?: Record<string, string | undefined> } = {}) {
  const env: Record<string, string | undefined> = { ...process.env, GW_HOME: root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", ...opts.env };
  const r = Bun.spawnSync(["bun", MAIN, ...args], { env: Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined)) as Record<string, string>, stdin: opts.stdin === undefined ? "ignore" : Buffer.from(opts.stdin) });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

/** `ideaCommand` alone in a process of its own, with this on stdin. */
function ideaOnStdin(f: Factory, args: string[], stdin: string | Uint8Array) {
  const driver = join(tmp(), "idea.ts");
  writeFileSync(
    driver,
    `import { parseCommand } from "${SRC}/cli/args.ts";
import { ideaCommand } from "${SRC}/cli/idea-input.ts";
import { loadFactory } from "${SRC}/core/factory.ts";
const p = parseCommand("idea", process.argv.slice(3), () => new Error("sub"));
const io = { json: false, print: (l) => console.log(l), emit: () => {} };
try { process.exit(await ideaCommand(loadFactory(process.argv[2]), p, io, { noRun: true, id: p.str("id") })); }
catch (e) { console.error(e.message); process.exit(1); }
`,
  );
  const r = Bun.spawnSync(["bun", driver, f.root, ...args], { env: { ...process.env, GW_RUNNER: "scripted", GW_CLAY: "twin" }, stdin: Buffer.from(stdin) });
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() };
}

function answers(lines: (string | null)[]): Asker & { asked: string[] } {
  const asked: string[] = [];
  return { asked, question: async (q) => (asked.push(q), lines.shift() ?? null), close: () => {} };
}

// Built from pieces, so no scanner reads this file as a leak. None of them was ever a real key.
const fill = (n: number, from = "a1B2c3D4e5F6g7H8") => from.repeat(Math.ceil(n / from.length)).slice(0, n);
const FAKE: Record<string, string> = {
  "an Anthropic API key": ["sk", "ant", "api03", fill(40)].join("-"),
  "an OpenAI API key": ["sk", "proj", fill(40)].join("-"),
  "an AWS access key": ["AK", "IA", fill(16, "Q7RS2TUV")].join(""),
  "a GitHub token": ["gh", "p_", fill(36)].join(""),
  "a Slack token": ["xo", "xb-", "1234567890-", fill(24)].join(""),
  "a Google API key": ["AI", "za", fill(35)].join(""),
  "a Stripe key": ["sk", "live", fill(24)].join("_"),
  "a private key": ["-----BEGIN", "RSA", "PRIVATE", "KEY-----"].join(" "),
  "a sign-in token (JWT)": ["ey" + "J" + fill(20), fill(40), fill(30)].join("."),
  "a URL with a password in it": ["postgres:/", `/admin:${fill(12)}@db.example.com/crm`].join(""),
  "a bearer token": ["Bear", "er ", fill(32)].join(""),
  "a HubSpot access token": ["pat", "na1", "12345678", "1234", "1234", "1234", "123456789012"].join("-"),
};

describe("1. the client goes first", () => {
  test("gw idea amce: the nearest client, with the whole corrected command, and no offer to create amce", async () => {
    const f = factory("acme", "globex");
    const r = await idea(f, ["amce", "lookalikes off last 45 days of closed-won"]);
    expect(r).toMatchObject({ code: 1, out: 'Unknown client "amce". Did you mean acme?\nnext: gw idea acme "lookalikes off last 45 days of closed-won"' });
    expect(listClients(f)).toEqual(["acme", "globex"]);
    expect(listPlays(f)).toEqual([]);
  });

  test("gw idea lookalikes off closed won: with one client, the corrected command; it is never run for the person", async () => {
    const f = factory("acme");
    const r = await idea(f, ["lookalikes", "off", "closed", "won"]);
    expect(r.out).toBe('Name the client before the idea; "lookalikes" isn\'t one. Your client is acme.\nnext: gw idea acme "lookalikes off closed won"\n  or, for a new client: gw client add <id> --domain <company.com>');
    expect(listPlays(f)).toEqual([]);
  });

  test("with several clients they are listed, and creating one comes last", async () => {
    const f = factory("acme", "globex");
    const r = await idea(f, ["lookalikes", "off", "closed", "won"]);
    expect(r.out).toContain("Your clients: acme, globex.");
    expect(nextOf(r.out)).toBe('gw idea <client> "lookalikes off closed won"');
    expect(r.out.split("\n").at(-1)).toContain("gw client add");
    // A word, then a quoted idea: the word was meant as a client.
    const named = await idea(f, ["initech", "lookalikes off closed won"]);
    expect(named.out).toStartWith('Unknown client "initech". Your clients: acme, globex.\n');
    expect(named.out.split("\n").at(-1)).toBe("  or, for a new client: gw client add initech --domain <company.com>");
  });

  test("ACME is acme, and so is its name", async () => {
    const f = factory("acme");
    for (const [i, typed] of ["ACME", "Acme"].entries()) {
      expect((await idea(f, [typed, `route inbound ${i}`, "--id", `p-0${i}`])).out).toContain(`Created acme/p-0${i}`);
    }
    expect(createPlay(f, "ACME", "third").client).toBe("acme");
    expect(existsSync(join(f.root, "plays", "ACME"))).toBe(false);
    expect(clientArg(f, "ACME", ["status", "ACME"])).toBe("acme");
    expect(message(() => clientArg(f, "amce", ["client", "status", "amce", "--json"]))).toBe('Unknown client "amce". Did you mean acme?\nnext: gw client status acme --json');
  });

  test("everything in one pair of quotes, and a name with terminal codes in it", async () => {
    const f = factory("acme");
    expect(nextOf((await idea(f, ["acme lookalikes off closed won"])).out)).toBe('gw idea acme "lookalikes off closed won"');
    const r = await idea(f, ["\u001b[31mamce\u0007", "x y"]);
    expect(r.out).not.toMatch(/[\u0000-\u0009\u000b-\u001f]/);
  });

  test("gw idea amce, gw status amce and gw status ACME at the command line", () => {
    const f = factory("acme");
    const r = gw(f.root, ["idea", "amce", "lookalikes off closed won"]);
    expect(r.code).toBe(1);
    expect(r.err).toStartWith('gw: Unknown client "amce". Did you mean acme?\nnext: gw idea acme "lookalikes off closed won"\ndocs: ');
    expect(gw(f.root, ["status", "amce"]).err).toContain("next: gw status acme\n");
    expect(gw(f.root, ["status", "ACME"])).toMatchObject({ code: 0, out: expect.stringContaining("No plays for acme yet.") });
    expect(gw(f.root, ["status", ""]).code).toBe(1);
  });
});

describe("2. the saved idea is the typed idea, and the person sees it", () => {
  test("the confirmation reads the idea back, so what the shell did to $50M shows", async () => {
    const f = factory("acme");
    const r = await idea(f, ["acme", "companies over 0M ARR", "--id", "p-01"]); // what "companies over $50M ARR" is by the time gw starts
    expect(r.out).toContain("✓ Created acme/p-01\n  idea: companies over 0M ARR\n");
    expect(r.out).toContain("The shell may have dropped part of a dollar amount.");
    expect((await idea(f, ["acme", "companies over $50M ARR", "--id", "p-02"])).out).not.toContain("The shell");
    expect((await idea(f, ["acme", "accounts with 0 to 10M ARR and 100,000 users", "--id", "p-03"])).out).not.toContain("The shell");
  });

  test("a long idea is shortened, with the file that has all of it", async () => {
    const f = factory("acme");
    const long = `lookalikes ${"of our best customers ".repeat(40)}end`;
    const r = await idea(f, ["acme", long, "--id", "p-01"]);
    expect(r.out).toContain("…");
    expect(r.out).toContain(`all of it: ${join(playDir(f, { client: "acme", id: "p-01" }), "idea.md")}`);
    expect(savedIdea(f, "p-01")).toBe(`# Idea\n\n${long}\n`);
  });

  test("gw idea acme - and piped input save every byte", () => {
    const f = factory("acme");
    const pasted = '  companies over $50M ARR, "not a fit" ones out\n\n  - `AE` owned & \\backslash\\ $(date) 日本語 🎯\n\ttabbed  \n'; // spaces and a blank line at the ends are kept too
    expect(ideaOnStdin(f, ["acme", "-", "--id", "p-01"], `${pasted}\n`)).toMatchObject({ code: 0, out: expect.stringContaining("companies over $50M ARR") });
    expect(savedIdea(f, "p-01")).toBe(`# Idea\n\n${pasted}\n`);
  });

  test("only a - reads stdin: an empty idea in a loop never takes the next clients' lines", () => {
    const f = factory("acme", "globex");
    const rest = "globex renewals due in 60 days\nacme inbound demos\n";
    const empty = ideaOnStdin(f, ["acme", ""], rest);
    expect(empty.code).not.toBe(0);
    expect(empty.err).toStartWith("What should the play do for acme?");
    const none = ideaOnStdin(f, ["acme", "--id", "p-02"], rest); // `$i` with no quotes
    expect(none.code).not.toBe(0);
    expect(none.err.trimEnd()).toEndWith("\nnext: gw idea acme -");
    expect(listPlays(f)).toEqual([]);
  });

  test("while read -r c i, over a file with an empty line for one client", () => {
    const f = factory("acme", "globex");
    writeFileSync(join(f.root, "ideas.txt"), "acme\nglobex renewals due in 60 days\nacme route inbound demos\n");
    const loop = `while read -r c i; do bun ${MAIN} idea "$c" "$i" --no-run --json || true; done < ideas.txt`;
    Bun.spawnSync(["bash", "-c", loop], { cwd: f.root, env: { ...process.env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" } });
    expect(listPlays(f).map((p) => [p.client, p.idea]).sort()).toEqual([["acme", "route inbound demos"], ["globex", "renewals due in 60 days"]]);
  });

  test("empty and binary input start nothing", () => {
    const f = factory("acme");
    expect(ideaOnStdin(f, ["acme", "-"], "\n").code).toBe(1);
    expect(ideaOnStdin(f, ["acme", "-"], new Uint8Array([0xff, 0xfe, 0x00, 0x80])).err).toContain("isn't plain text");
    expect(listPlays(f)).toEqual([]);
  });

  test("the skill's quoted heredoc, and the JSON fields added", () => {
    const f = factory("acme");
    const text = "companies over $50M ARR, it's \"urgent\"";
    const script = `bun ${MAIN} idea acme - --id p-01 --no-run --json <<'GREENWARE_IDEA'\n${text}\nGREENWARE_IDEA`;
    const r = Bun.spawnSync(["bash", "-c", script], { env: { ...process.env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" } });
    expect(r.exitCode).toBe(0);
    expect(JSON.parse(r.stdout.toString())).toMatchObject({ command: "idea", ref: "acme/p-01", ok: true, created: true, idea: text });
    expect(savedIdea(f, "p-01")).toBe(`# Idea\n\n${text}\n`);
  });
});

describe("3. a pasted password or key is refused before anything is written", () => {
  for (const [kind, value] of Object.entries(FAKE)) {
    test(`${kind}: named, never printed, nothing saved`, async () => {
      const f = factory("acme");
      const before = everyFile(f.root);
      const r = await idea(f, ["acme", `sync closed-won to the CRM, login is ${value} thanks`]);
      expect(r.code).toBe(1);
      expect(r.out.replace(" on line 1,", ",")).toStartWith(`This idea looks like it holds ${kind}, so nothing was saved.`);
      expect(r.out).toContain("connect the tool in Clay instead");
      expect(r.out).not.toContain(value.slice(-12));
      expect(everyFile(f.root)).toEqual(before);
      // Every way in reaches the same check.
      expect(() => createPlay(f, "acme", value)).toThrow(SecretError);
    });
  }

  test('"password is" and "password:" with a value', () => {
    for (const text of ["login bob@acme.com password: hunter2!", "the CRM password is Tr0ub4dor&3 ok", "Password for HubSpot = swordfish99", "pwd: `letmein1`", "passcode: 493021", 'password: "swordfish"', "password: 1234"]) {
      expect([text, secretKinds(text)]).toEqual([text, ["a password"]]);
    }
    expect(secretKinds(`HUBSPOT_API_KEY=${fill(24)}`)).toEqual(["an API key or token"]);
  });

  test("a sentence about passwords, tokens and keys is an idea, and so are record ids", () => {
    for (const text of [
      "password reset emails to users who never came back",
      "companies with token-based pricing and API access",
      "the password is required on signup, find who drops there",
      "password is 12-character minimum, so score security-minded buyers",
      "their password is weak, so pitch the audit",
      "login: SSO, password: none",
      "password is optional",
      "Password: managers and SSO vendors as competitors",
      "target 1Password and LastPass customers",
      "bearer of bad news sequence for churned accounts",
      "use the key accounts in audseg_0tb3vRfYq8LmWn2Xk9 and table t_0svyBq7WcN3xR5kLmP",
      "wf_0tckAPv7HnBx2QeRmZs, wfr_0tckAPv7HnBx2QeRmZs and r_0abCdEf12GhIjKlMnOp",
      "Salesforce 0065g00000XyZaBAAV and 0015g00000AbCdEfGHI",
      "HubSpot deal 18234567890, portal 48213377",
      "run 3f2b8c1e-4d5a-4f7b-9c0d-1e2f3a4b5c6d on commit 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b",
      "https://app.clay.com/workspaces/12345/workbooks/wb_0tabc?viewId=gv_0tdef123456",
      "https://user@example.com/path and https://example.com:8080/a@b",
      "risk-adjusted-pipeline-by-segment-and-region-2026",
      "API key: <your key>, password: ****",
      "the secret is a tight ICP; the token gesture is a gift card",
      "bearer token auth is on their roadmap",
    ]) {
      expect([text, secretKinds(text)]).toEqual([text, []]);
    }
  });

  test("answers and gate comments can call the same check", () => {
    expect(message(() => refuseSecrets(`use ${FAKE["a Slack token"]}`, "This answer"))).toStartWith("This answer looks like it holds a Slack token, so nothing was saved.");
    expect(() => refuseSecrets(undefined, "--comment")).not.toThrow();
  });

  test("a corrected command never repeats one", () => {
    expect(gwCommand(["idea", "acme", `use ${FAKE["a GitHub token"]}`])).toBe('gw idea acme "<the same words>"');
    // Typed without quotes, no word alone looks like a password. Which ones belong to it is a guess, so none is shown.
    const words = ["idea", "acme", "sync", "deals,", "password:", ["hunt", "er2"].join(""), "thanks"];
    expect(gwCommand(words)).toBe('gw idea acme "<the same words>"');
    // What comes after it on the command line doesn't make it read like a sentence.
    expect(gwCommand(["approve", "acme/p-01", "--waive-gold", "the login is password: goodbye", "--no-run"])).toBe('gw approve acme/p-01 --waive-gold "<the same words>" --no-run');
    expect(message(() => parseCommand("status", ["acme", "password:", words[5]!], () => new UsageError("sub")))).not.toContain(words[5]!);
  });

  test("a long transcript is checked quickly", () => {
    const t0 = performance.now();
    for (const piece of ["password is ", "https://a:", "eyJ", "api key: ", "bearer ", "a-", "sk-"]) secretKinds(piece.repeat(100_000 / piece.length));
    expect(performance.now() - t0).toBeLessThan(10_000); // linear in the length; a pattern that backtracks takes minutes
  });

  test("with a mistyped client the key still isn't printed", () => {
    const f = factory("acme");
    const key = FAKE["an OpenAI API key"]!;
    for (const args of [["idea", "amce", `use ${key}`], ["idea", "acme", `use ${key}`, "--json"]]) {
      const r = gw(f.root, args);
      expect(r.code).toBe(1);
      expect(r.out + r.err).toContain("looks like it holds an OpenAI API key");
      expect(r.out + r.err).not.toContain(key.slice(-12));
    }
    expect(JSON.parse(gw(f.root, ["idea", "acme", key, "--json"]).out).error.code).toBe("contains_secret");
  });
});

describe("4. one line warns about an idea that is probably a slip", () => {
  test("?: nothing to build from, in any script", async () => {
    const f = factory("acme");
    for (const text of ["?", "...", "🎯", "—"]) expect(await idea(f, ["acme", text])).toMatchObject({ code: 1 });
    expect((await idea(f, ["acme", "?"])).out).toBe('An idea needs words; this one has no letters or numbers, so nothing was started.\nnext: gw idea acme "<raw idea>"');
    expect(listPlays(f)).toEqual([]);
    for (const text of ["日本のリード", "лиды", "عملاء", "45"]) expect((await idea(f, ["acme", text])).code).toBe(0);
  });

  test("the client's own name", async () => {
    const f = factory("acme");
    const r = await idea(f, ["acme", "Acme", "--id", "p-01"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("! That is only the client's name, so the play has nothing to build. Undo: gw stop acme/p-01 --force --comment ");
  });

  test("an exact repeat names the play it repeats; a stopped one doesn't count", async () => {
    const f = factory("acme");
    await idea(f, ["acme", "route inbound demos", "--id", "p-01"]);
    const r = await idea(f, ["acme", "Route  inbound demos", "--id", "p-02"]);
    expect(r.out).toContain('! acme/p-01 already has this exact idea. Undo: gw stop acme/p-02 --force --comment "repeat of acme/p-01"');
    expect((await idea(f, ["acme", "route inbound demos to AEs", "--id", "p-03"])).out).not.toContain("already has");
    for (const id of ["p-01", "p-02"]) savePlay(f, { ...loadPlay(f, { client: "acme", id }), status: "stopped" });
    expect((await idea(f, ["acme", "route inbound demos", "--id", "p-04"])).out).not.toContain("already has");
  });

  test("another client's name, with nobody to ask: saved, not started, and both ways on", async () => {
    const f = factory("acme", "globex");
    const text = "lookalikes of Globex customers, over $50M";
    const r = await idea(f, ["acme", text, "--id", "p-01"], { json: true, run: true });
    expect(r.code).toBe(0);
    expect(r.json).toMatchObject({ ref: "acme/p-01", ok: true, created: true, idea: text, ran: [], to: { stage: "decompose", status: "waiting_human" }, held: { clients: ["globex"], run: "gw run acme/p-01" }, next: { action: "rule", command: "gw run acme/p-01", needsHuman: true } });
    const { move } = r.json!.held as { move: string };
    expect(move).toBe("gw idea globex --from acme/p-01");
    expect((r.json!.warnings as string[]).join("\n")).toContain(`so it is saved and not started. If it is for acme: gw run acme/p-01. If it is for globex: ${move}`);
    // The move, pasted whole: the same words for the other client, to the byte.
    const bin = tmp();
    writeFileSync(join(bin, "gw"), `#!/bin/sh\nexec bun ${MAIN} "$@"\n`, { mode: 0o755 });
    const moved = Bun.spawnSync(["bash", "-c", `${move} --no-run`], { env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" } });
    expect(moved.exitCode).toBe(0);
    expect(listPlays(f).map((p) => [p.client, p.status, p.idea])).toEqual([["acme", "stopped", text], ["globex", "ready", text]]);
    // Not a whole word, and the client's own longer name.
    expect((await idea(f, ["acme", "globexity scores", "--id", "p-02"])).out).not.toContain("another client");
    addClient(f, { id: "acme-eu", name: "Acme EU", clayWorkspaceId: "ws_eu" });
    expect((await idea(f, ["acme-eu", "Acme EU renewals", "--id", "p-01"])).out).not.toContain("another client");
  });

  test("initech and initech-eu: the longest name wins, however its words are joined", async () => {
    const f = factory("initech");
    addClient(f, { id: "initech-eu", name: "Initech Europe", clayWorkspaceId: "ws_eu" });
    for (const name of ["Initech EU", "initech-eu", "INITECH_EU", "Initech – EU", "Initech Europe"]) {
      expect([name, nextOf((await idea(f, [`${name}: renewals due in 60 days`])).out)]).toEqual([name, 'gw idea initech-eu "renewals due in 60 days"']);
      expect((await idea(f, ["initech", `${name} renewals due in 60 days`], { json: true })).json).toMatchObject({ held: { clients: ["initech-eu"] } });
      expect((await idea(f, ["initech-eu", `${name} renewals due in 60 days`], { json: true })).json!.held).toBeUndefined();
    }
    expect(nextOf((await idea(f, ["Initech: renewals"])).out)).toBe('gw idea initech "renewals"');
    expect(nextOf((await idea(f, ["initech_eu", "renewals due"])).out)).toBe('gw idea initech-eu "renewals due"');
    // A client that isn't here is not the shorter one that is.
    expect((await idea(f, ["Initech US: renewals due"])).out).not.toContain('gw idea initech "US');
  });

  test("clients that fit equally well are all listed, and none is suggested", async () => {
    const f = factory();
    for (const id of ["hooli-us", "hooli-uk"]) addClient(f, { id, name: "Hooli", clayWorkspaceId: `ws_${id}` });
    for (const args of [["Hooli", "renewals due"], ["Hooli: renewals due"], ["hooli-ux", "renewals due"]]) {
      const r = await idea(f, args);
      expect([args, r.out]).toEqual([args, expect.stringContaining("hooli-uk") as unknown as string]);
      expect(r.out).toContain("hooli-us");
      expect(nextOf(r.out)).toBe('gw idea <client> "renewals due"');
    }
    expect(message(() => clientArg(f, "Hooli", ["status", "Hooli"]))).toBe('Unknown client "Hooli". Did you mean hooli-uk or hooli-us?');
    addClient(f, { id: "acme", name: "Acme", clayWorkspaceId: "ws_acme" });
    expect((await idea(f, ["acme", "Hooli renewals"], { json: true })).json).toMatchObject({ held: { clients: ["hooli-uk", "hooli-us"], move: expect.stringContaining("gw idea --from acme/") } });
  });

  test("every undo command is one gw accepts", async () => {
    const f = factory("acme", "globex");
    const undo: string[] = [];
    for (const text of ["acme", "globex renewals", "globex renewals", "over 0M ARR"]) undo.push(...[...(await idea(f, ["acme", text])).out.matchAll(/gw (stop \S+ --force --comment "[^"]+"|idea globex --from [\w/-]+)/g)].map((m) => m[1]!));
    expect(undo.length).toBeGreaterThanOrEqual(5);
    for (const line of [undo[0]!, undo[1]!, undo.at(-1)!]) {
      const argv = [...line.matchAll(/"([^"]*)"|(\S+)/g)].map((m) => m[1] ?? m[2]!);
      expect(gw(f.root, [...argv, ...(argv[0] === "idea" ? ["--no-run"] : [])])).toMatchObject({ code: 0 });
    }
  });

  test("at a terminal another client's name asks which client first", async () => {
    const f = factory("acme", "globex");
    const was = [process.stdin.isTTY, process.stdout.isTTY] as const;
    const log = console.log;
    console.log = () => {};
    process.stdin.isTTY = process.stdout.isTTY = true;
    try {
      const pick = answers(["what?", "globex"]);
      expect((await idea(f, ["acme", "Globex renewals", "--id", "p-01"], { asker: pick })).out).toContain("Created globex/p-01");
      expect(pick.asked).toHaveLength(2);
      expect((await idea(f, ["acme", "Globex renewals", "--id", "p-01"], { asker: answers([""]) })).out).toContain("Created acme/p-01");
      const stopped = await idea(f, ["acme", "Globex churn", "--id", "p-02"], { asker: answers([null]) });
      expect(stopped).toMatchObject({ code: 1, out: "Nothing was started." });
      expect(listPlays(f).map(refString).sort()).toEqual(["acme/p-01", "globex/p-01"]);
    } finally {
      console.log = log;
      [process.stdin.isTTY, process.stdout.isTTY] = was;
    }
  });
});

describe("5. proposed standards", () => {
  const propose = (f: Factory, standards: { key: string; rule: string }[]) => writeFileSync(join(clientDir(f, "acme"), "standards.proposed.json"), JSON.stringify({ standards }));

  test("the waiting proposals are listed, with the command that accepts them", () => {
    const f = factory("acme");
    expect(proposedStandardsLines(f, "acme", 0)).toBeNull();
    propose(f, [{ key: "customer.definition", rule: "Closed won\u001b[31m in the CRM" }, { key: "reach.company.exclude", rule: "Never a customer" }]);
    const text = proposedStandardsLines(f, "acme", 0)!.join("\n");
    expect(text).toContain("acme has no standards in force yet. 2 proposed standards wait for your yes:");
    expect(text).toContain("customer.definition");
    expect(text).toContain("Never a customer");
    expect(text).toContain("next: gw client standards acme --accept");
    expect(text).not.toContain("\u001b[31m");
  });

  test("gw client standards acme", () => {
    const f = factory("acme");
    propose(f, [{ key: "customer.definition", rule: "Closed won in the CRM" }]);
    const r = gw(f.root, ["client", "standards", "acme"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("customer.definition");
    expect(r.out).toContain("next: gw client standards acme --accept");
    expect(gw(f.root, ["client", "standards", "acme", "--accept"]).code).toBe(0);
    expect(gw(f.root, ["client", "standards", "acme"]).out).not.toContain("wait");
  });
});

describe("6. gw start", () => {
  /** The wizard up to its first client, on a factory that exists. */
  async function wizard(lines: (string | null)[], f = factory()) {
    const log: string[] = [];
    const asker = answers(lines);
    rememberFactory(f.root);
    const code = await runStart({ asker, log: (l) => log.push(l), hasClaude: () => true, hasClay: () => true, hasHerdr: () => false, demo: async () => {}, research: async () => {}, startPlay: () => {} });
    return { f, code, out: log.join("\n"), asked: asker.asked };
  }

  test('"Beta Corp" is offered as beta-corp, and Enter takes it', async () => {
    const r = await wizard(["betacorp.com", "Beta Corp", "", null]);
    expect(listClients(r.f)).toEqual(["beta-corp"]);
    expect(r.asked.join("\n")).toContain("[beta-corp]");
    expect(r.out).not.toContain("a-z0-9");
    expect(listClients((await wizard(["betacorp.com", "Beta Corp", "ok", null])).f)).toEqual(["beta-corp"]);
  });

  test("E: Acme, münchen.de and acmecom are lowercased or asked again, never the end of setup", async () => {
    expect(listClients((await wizard(["acme.com", "Acme", null])).f)).toEqual(["acme"]);
    const umlaut = await wizard(["münchen.de", "", null]);
    expect(listClients(umlaut.f)).toEqual(["munchen"]);
    expect(loadClient(umlaut.f, "munchen").domain).toBe("xn--mnchen-3ya.de");
    const again = await wizard(["acmecom", "acme.com", "", null]);
    expect(again.out).toContain(`"acmecom" isn't a web domain; one looks like acme.com.`);
    expect(listClients(again.f)).toEqual(["acme"]);
    // An address or a port is not a domain, also with a letter in it that a URL would convert.
    for (const typed of ["jürgen@acme.com", "münchen.de@acme.com", "münchen.de:8080", "mün chen.de", "acme.com"]) expect([typed, parseDomain(typed)]).toEqual([typed, typed === "acme.com" ? "acme.com" : null]);
  });

  test("an id an earlier client left behind is asked for again", async () => {
    const f = factory();
    mkdirSync(join(f.root, "plays", "acme"), { recursive: true });
    expect(listClients((await wizard(["acme.com", "acme", "acme.com", "acme-2", null], f)).f)).toEqual(["acme-2"]);
  });

  test("Ctrl-D is no: nothing is accepted and nothing is created", async () => {
    expect(yesOr(null, true)).toBe(false); // Accept them? [Y/n], then Ctrl-D
    expect(yesOr("", true)).toBe(true);
    expect(yesOr("", false)).toBe(false);
    const f = factory("acme");
    saveReady(f);
    writeFileSync(join(clientDir(f, "acme"), "standards.proposed.json"), JSON.stringify({ standards: [{ key: "customer.definition", rule: "Closed won" }] }));
    const r = await wizard([null, null, null, null], f);
    expect(existsSync(join(clientDir(f, "acme"), "standards.proposed.json"))).toBe(true);
    expect(existsSync(join(clientDir(f, "acme"), "standards.json"))).toBe(false);
    expect(r.asked.length).toBeGreaterThan(0);
    expect(listClients((await wizard([null])).f)).toEqual([]);
  });

  /** Signed in and researched, so the wizard's next question is about the proposed standards. */
  function saveReady(f: Factory): void {
    const dir = clientDir(f, "acme");
    appendFileSync(join(dir, "client.yaml"), "clayWorkspaceName: Acme\n");
    writeFileSync(join(dir, "CLAUDE.md"), "# Acme\n\nResearched.\n");
    writeFileSync(join(dir, "workspace.json"), "{}");
  }

  test('"ok" saves a suppression list; a blank line and "no" don\'t', () => {
    for (const a of ["ok", "OK", "y", "Yes", "yep.", "sure"]) expect([a, saidYes(a)]).toEqual([a, true]);
    for (const a of ["", "n", "no", "nope", "not yet", "okra", null]) expect([a, saidYes(a)]).toEqual([a, false]);
  });
});

describe("7. slips on the command line", () => {
  const parse = (cmd: string, ...argv: string[]) => parseCommand(cmd, argv, () => new UsageError("sub"));

  test("—standing is not saved inside an answer", () => {
    const m = message(() => parse("answer", "acme/la-01", "Q1", "US only", "—standing"));
    expect(m).toBe('—standing starts with a long dash, which gw reads as text; a flag starts with two hyphens (--standing).\nnext: gw answer acme/la-01 Q1 "US only" --standing');
    // A dash that isn't a flag is the person's own.
    expect(parse("answer", "acme/la-01", "Q1", "US", "—", "not", "—Canada").text()).toBe("US — not —Canada");
  });

  test("--gate “A” and —gate A name the dash or quotes and give the command", () => {
    for (const argv of [["--gate", "“A”"], ["—gate", "A"], ["–gate", "“A”"], ["--gate=“A”"]]) {
      const m = message(() => parse("approve", "acme/la-01", ...argv));
      expect(m).toMatch(/curly quotes|long dash/);
      expect(nextOf(m)?.replace("--gate=A", "--gate A")).toBe("gw approve acme/la-01 --gate A");
    }
    // In a sentence curly quotes are the person's own words.
    expect(parse("approve", "acme/la-01", "--gate", "A", "--comment", "“Best fit” means 0.8").str("comment")).toBe("“Best fit” means 0.8");
    expect(nextOf(message(() => parse("approve", "acme/la-01", "--gate", "A", "--comment", "“looks", "good”")))).toBe('gw approve acme/la-01 --gate A --comment "looks good"');
  });

  test("gw approve without --gate prints the command for the gate it is at", () => {
    const f = factory("acme");
    const ref = createPlay(f, "acme", "x", { id: "la-01" });
    const at = (stage: "gate_a" | "gate_b") => setStatus(f, { ...loadPlay(f, ref), stage }, "gate", "Gate: review");
    at("gate_a");
    expect(gateMissing(f, loadPlay(f, ref), "approve", ["acme/la-01"]).message).toBe("Missing --gate: acme/la-01 is at Gate A.\nnext: gw approve acme/la-01 --gate A");
    at("gate_b");
    expect(nextOf(gateMissing(f, loadPlay(f, ref), "reject", ["acme/la-01"]).message)).toBe('gw reject acme/la-01 --gate B --comment "<what to change>"');
    const early = createPlay(f, "acme", "y", { id: "la-02" });
    expect(gateMissing(f, early, "approve", ["acme/la-02"]).message).toStartWith("Missing --gate, but acme/la-02 isn't at a gate, so there is nothing to approve");
  });

  test("gw answer acme la-2 Q1 x suggests acme/la-2", () => {
    const f = factory("acme");
    createPlay(f, "acme", "x", { id: "la-2" });
    const was = process.env.GW_HOME;
    process.env.GW_HOME = f.root;
    try {
      expect(message(() => refuseSplitRef("answer", ["acme", "la-2", "Q1", "x"]))).toBe("A play is written <client>/<play>, with a slash.\nnext: gw answer acme/la-2 Q1 x");
      expect(message(() => refuseSplitRef("answer", ["acme/la-2", "Q1", "x"]))).toBe("");
      expect(message(() => refuseSplitRef("idea", ["acme", "la-2"]))).toBe("");
      expect(message(() => refuseSplitRef("answer", ["acme", "nope", "Q1", "x"]))).toBe("");
    } finally {
      if (was === undefined) delete process.env.GW_HOME;
      else process.env.GW_HOME = was;
    }
  });

  test('--domain "not a domain" says what a domain looks like, not a pattern', () => {
    const f = factory();
    const m = message(() => addClient(f, { id: "beta", domain: "not a domain" }));
    expect(m).toBe(`"not a domain" isn't a web domain; one looks like acme.com.\nnext: gw client add beta --domain <company.com>`);
    expect(existsSync(clientDir(f, "beta"))).toBe(false);
  });

  test("a play that isn't one is echoed on one line, without codes or a pasted secret", () => {
    const f = factory("acme");
    for (const run of [parseRef, (t: string) => resolveRef(f, t)]) {
      expect(message(() => run("a b\u001b[31m\r\n/x\u0007"))).toMatch(/^Expected <client>\/<play-id>, got "[ -~]+"$/);
      expect(message(() => run(`password: ${["hunt", "er2"].join("")}`))).toBe('Expected <client>/<play-id>, got "…"');
    }
  });

  test("gw new, list and delete point to idea, status and retire", () => {
    expect(otherWordCommand(["new"])).toStartWith("gw idea");
    expect(otherWordCommand(["list"])).toStartWith("gw status");
    expect(otherWordCommand(["delete"])).toStartWith("gw retire");
    const f = factory("acme");
    for (const [word, to] of [["new", "gw idea"], ["list", "gw status"], ["delete", "gw retire"]] as const) {
      const r = gw(f.root, [word]);
      expect(r.code).toBe(2);
      expect(r.err).toContain(`next: ${to}`);
    }
  });

  const SLIPS: Record<string, string> = {
    "gw delete play acme/p-01": "gw retire acme/p-01",
    "gw rm -rf acme/p-01": "gw retire acme/p-01",
    "gw delete acme/p-01 --confirm": "gw retire acme/p-01 --confirm",
    "gw delete p-01": "gw retire <client>/<play>",
    "gw delete acme p-01": "gw retire <client>/<play>",
    "gw list plays": "gw status",
    "gw play list": "gw status",
    "gw ls -la": "gw status",
    "gw list acme": "gw status acme",
    "gw list play acme/p-01": "gw show acme/p-01",
    "gw list clients": "gw client list",
    "gw archive clients": "gw client list",
    "gw new client": "gw client add <id>",
    "gw new client globex": "gw client add globex",
    "gw new client Globex Corp": "gw client add <id>",
    "gw new play acme lookalikes": "gw idea acme lookalikes",
    "gw create workflow acme lookalikes": "gw idea acme lookalikes",
  };
  /** Where the client isn't the first word, in a factory with the clients acme and globex. */
  const SENTENCES: Record<string, string> = {
    "gw new workflow for acme that scores": "gw idea acme workflow for acme that scores",
    "gw create a play for Acme": "gw idea acme a play for Acme",
    "gw new workflow Acme lookalikes": "gw idea Acme lookalikes",
    "gw new workflow for (globex)": 'gw idea globex workflow for "(globex)"',
    "gw new workflow that scores": 'gw idea <client> "<raw idea>"',
    "gw new workflow score leads": 'gw idea <client> "<raw idea>"',
    "gw new workflow for acme and globex": 'gw idea <client> "<raw idea>"',
  };
  test("gw new with the client further on: the client goes first and every word stays, or it is a blank", () => {
    for (const [typed, to] of Object.entries(SENTENCES)) expect([typed, otherWordCommand(typed.split(" ").slice(1), ["acme", "globex"])]).toEqual([typed, to]);
    expect(otherWordCommand(["new", "workflow for acme that scores"], ["acme"])).toBe('gw idea acme "workflow for acme that scores"');
    // With no factory to ask, a word that only goes on with the sentence is no client.
    expect(otherWordCommand(["new", "workflow", "for", "acme"])).toBe('gw idea <client> "<raw idea>"');
    const f = factory("acme");
    expect(gw(f.root, ["new", "workflow", "for", "acme", "that", "scores"]).err).toContain("next: gw idea acme workflow for acme that scores\n");
    expect(gw(f.root, ["idea", "acme", "workflow", "for", "acme", "that", "scores", "--no-run"]).code).toBe(0);
    expect(gw(f.root, ["new", "workflow", "that", "scores"]).err).toContain('next: gw idea <client> "<raw idea>"\n');
  });

  test("what a word gw doesn't have is corrected to is always a command gw takes as it stands", () => {
    for (const [typed, to] of Object.entries(SLIPS)) {
      const next = otherWordCommand(typed.split(" ").slice(1))!;
      expect([typed, next]).toEqual([typed, to]);
      const [cmd, ...args] = next.split(" ").slice(1);
      expect([typed, message(() => parseCommand(cmd!, args, () => new UsageError("no such subcommand")))]).toEqual([typed, ""]);
    }
  });

  test("removing a client: no command does it, so none is suggested", () => {
    const f = factory("acme");
    for (const typed of ["delete client acme", "rm client acme", "remove customer acme", "delete acme", "client delete acme", "client remove acme", "client rm acme"]) {
      const r = gw(f.root, typed.split(" "));
      expect([typed, r.code, r.err]).toEqual([typed, 2, expect.stringMatching(/^gw: No gw command removes a client\. Taking one out of the factory is for a person to do, by hand: the docs page has the steps\.\nnext: gw client list\ndocs: \S+#no-gw-command-removes-a-client\n/)]);
    }
    expect(gw(f.root, ["delete", "client", "nobody"]).err).toContain("No gw command removes a client.");
    expect(gw(f.root, ["new", "client", "globex"]).err).toContain("Did you mean `gw client add`?");
    expect(listClients(f)).toEqual(["acme"]);
  });

  test("D: gw's own pasted `# why` is not an argument, and a quoted # is", () => {
    expect(parse("retry", "acme/la-01", "#", "resumes", "a", "stopped", "play").positional).toEqual(["acme/la-01"]);
    expect(parse("answer", "acme/la-01", "Q1", "# of employees").text()).toBe("# of employees");
    expect(parse("answer", "acme/la-01", "Q1", "tier", "#1").text()).toBe("tier #1");
    expect(parse("answer", "acme/la-01", "Q1", "--", "#", "of", "employees").text()).toBe("# of employees");
    expect(parse("reject", "acme/la-01", "--gate", "A", "--comment", "#").str("comment")).toBe("#");
  });

  test("the same slips through gw itself", () => {
    const f = factory("acme");
    const ref = createPlay(f, "acme", "x", { id: "la-2" });
    setStatus(f, { ...loadPlay(f, ref), stage: "gate_a" }, "gate", "Gate A: review");
    const err = (...args: string[]) => gw(f.root, args).err;
    expect(err("answer", "acme", "la-2", "Q1", "x")).toContain("next: gw answer acme/la-2 Q1 x\n");
    expect(err("approve", "acme/la-2")).toContain("next: gw approve acme/la-2 --gate A\n");
    expect(err("approve", "acme/la-2", "—gate", "A")).toContain("next: gw approve acme/la-2 --gate A\n");
    expect(err("client", "add", "beta", "--domain", "not a domain")).toContain("next: gw client add beta --domain <company.com>\n");
    expect(err("client", "add", "Beta Corp")).toContain("next: gw client add beta-corp --domain <company.com>\n");
    expect(gw(f.root, ["status", "acme", "#", "the", "board"]).code).toBe(0);
  });
});

describe("8. two-letter client ids", () => {
  const client = (id: string, name: string, domain?: string) => ClientConfig.parse({ schema: "greenware.client/v1", id, name, domain });

  test("gw client login takes an id gw client add takes", () => {
    expect(workspaceMismatch(client("ab", "Ab", "ab.com"), "AB")).toBeNull();
    expect(workspaceMismatch(client("ab", "Ab", "ab.com"), "AB Growth")).toContain("too short a name");
    expect(workspaceMismatch(client("3m", "3M"), "3M")).toBeNull();
    // Still a guard: letters inside another name, and a short word next to a real name, prove nothing.
    expect(workspaceMismatch(client("ab", "Ab", "ab.com"), "Fabrikam")).not.toBeNull();
    expect(workspaceMismatch(client("go-nimbly", "Go Nimbly"), "Go Fish")).not.toBeNull();
    const f = factory("ab");
    const r = gw(f.root, ["client", "login", "ab"], { env: { GW_TWIN_WORKSPACE_NAME: "AB" } });
    expect(r.err).not.toContain("may not be");
    expect(r.code).toBe(0);
  });
});

describe("9. next: speaks to the person reading it", () => {
  const AGENT = /\bthe user\b|\btheir (?:words|own terminal|call|rulings?|OK)\b|<their |\bask them\b|\bshow them\b|\btell them\b/;

  test("no reason or command in next.ts keeps its agent wording", () => {
    const source = readFileSync(join(SRC, "core", "next.ts"), "utf8");
    const lines = source.split("\n").filter((l) => /\b(reason|command|\w+Note)\b.*[`"']/.test(l) || /^\s*[?:] [`"']/.test(l)).filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l));
    const strings = lines.flatMap((l) => l.match(/`(?:[^`\\]|\\.)*`|"(?:[^"\\]|\\.)*"/g) ?? []).map((s) => s.slice(1, -1).replace(/\\(["'`])/g, "$1").replace(/\$\{[^{}]*(?:\{[^{}]*\}[^{}]*)*\}/g, "acme/la-01"));
    const agentWorded = strings.filter((s) => AGENT.test(s));
    expect(agentWorded.length).toBeGreaterThan(10);
    const left = agentWorded.map((s) => forReader({ action: "x", command: s, needsHuman: true, reason: s } as never)).filter((n) => AGENT.test(n.reason) && AGENT.test(n.command!));
    expect(left.map((n) => n.reason)).toEqual([]);
  });

  test("Gate B with to-dos still open, and an earlier ruling that covers a finding: every part is for the reader", () => {
    const todo = 'slack.channel (Name the Slack channel; until then, no row is posted): gw todo done acme/la-01 slack.channel --value "<value>"';
    const said = forReader({
      action: "approve_gate",
      command: "gw approve acme/la-01 --gate B",
      needsHuman: true,
      reason: `tell the user this before anything else, word for word: "Nothing was confirmed on real records: 0 of 4 checks." Then tell the user what still needs them, because nothing publishes without it: ${todo}. Gate B is the user's decision (approving publishes snapshot wfs_1): show them the engine's verdicts (gw show: audit.json), every unverified assertion included; tell them A5 didn't stop the play because an earlier ruling of theirs covers it (gw show has each with that ruling), and ask whether it still holds`,
      alternatives: [{ action: "approve_gate", command: "gw approve acme/la-01 --gate B --ack-todo slack.channel", needsHuman: true, reason: "publish now, without slack.channel; until it is done: no row is posted" }],
    } as never);
    expect(said.reason).toBe(
      `Nothing was confirmed on real records: 0 of 4 checks. Then: what still needs you, because nothing publishes without it: ${todo}. Gate B is your decision (approving publishes snapshot wfs_1): review the engine's verdicts (gw show: audit.json), every unverified assertion included; A5 didn't stop the play because an earlier ruling of yours covers it (gw show has each with that ruling): check that it still holds`,
    );
    expect(said.alternatives![0]!.reason).toBe("publish now, without slack.channel; until it is done: no row is posted");
  });

  test("the person's version of the questions step; the engine's own words are untouched", () => {
    const n = { action: "answer", command: "gw questions acme/la-01", needsHuman: true, reason: 'the user answers these; record their words with gw answer acme/la-01 Qn "…" (- accepts a default they chose)' } as never;
    expect(forReader(n).reason).toBe('answer each one with gw answer acme/la-01 Qn "…" (- takes its default)');
    expect((n as { reason: string }).reason).toStartWith("the user answers these");
  });

  test("an expired Clay login, with the approval it holds up", () => {
    const approve = { action: "approve_gate", command: "gw approve acme/la-01 --gate A", needsHuman: true, reason: "Gate A is the user's decision: show them spec.md" };
    const n = { action: "login", command: "gw client login acme", needsHuman: true, reason: "acme's Clay login expired, and approving needs it: the user signs in again in their own terminal first", alternatives: [approve] } as never;
    expect(forReader(n)).toMatchObject({ command: "gw client login acme", reason: "acme's Clay login expired, and approving needs it: sign in again first", alternatives: [{ command: approve.command, reason: "Gate A is your decision: review spec.md" }] });
  });

  test("text speaks to the person; --json keeps the agent's words", () => {
    const f = factory("acme");
    const out = gw(f.root, ["idea", "acme", "lookalikes off last 45 days of closed-won", "--id", "la-01"]);
    expect(out.code).toBe(0);
    expect(out.out).toContain("next: answer each one with gw answer acme/la-01 Qn");
    expect(out.out).not.toMatch(AGENT);
    expect(gw(f.root, ["show", "acme/la-01"]).out).not.toMatch(AGENT);
    expect(JSON.parse(gw(f.root, ["show", "acme/la-01", "--json"]).out).next.reason).toStartWith("the user answers these");
  });
});

describe("the factory folder", () => {
  test("A: gw init keeps the .gitignore that is there and adds only what it lacks", () => {
    const root = tmp();
    writeFileSync(join(root, ".gitignore"), "node_modules/\n.greenware/\nmy-notes.md");
    initFactory(root, { runner: "scripted", clay: "twin" });
    const text = readFileSync(join(root, ".gitignore"), "utf8");
    expect(text).toStartWith("node_modules/\n.greenware/\nmy-notes.md\n");
    expect(text.match(/^\.greenware\/$/gm)).toHaveLength(1);
    expect(text).toContain("clients/*/.clay/");
    const again = tmp(); // one that lacks nothing is left as it is
    writeFileSync(join(again, ".gitignore"), text);
    initFactory(again, { runner: "scripted", clay: "twin" });
    expect(readFileSync(join(again, ".gitignore"), "utf8")).toBe(text);
    // Written first: a folder that can't take a .gitignore never becomes a factory that git would commit logins from.
    const blocked = tmp();
    mkdirSync(join(blocked, ".gitignore"));
    expect(() => initFactory(blocked, { runner: "scripted", clay: "twin" })).toThrow();
    expect(existsSync(join(blocked, "factory.yaml"))).toBe(false);
  });

  test("new ignores: found records, half-written files and Clay logins under other names; nothing the git guide commits", () => {
    const { root } = factory("acme");
    expect(Bun.spawnSync(["git", "init", "-q"], { cwd: root }).exitCode).toBe(0);
    const ignored = (path: string) => Bun.spawnSync(["git", "check-ignore", "-q", path], { cwd: root }).exitCode === 0;
    for (const path of [
      "plays/acme/la-01/deliverables/accounts.csv",
      "plays/acme/la-01/deliverables/results.json",
      "plays/acme/la-01/results.json",
      "plays/acme/la-01/state.json.123.tmp",
      "clients/acme/.clay/session.json",
      "clients/acme/.clay-old/session.json",
      "clients/acme/clay-login/session.json",
      "clients/acme/gold/closed_won.jsonl",
      "clients/acme/ledger.jsonl",
      "plays/acme/la-01/build/node.json",
      "plays/acme/la-01/build/more/graph.json",
      "plays/acme/la-01/test-rows/start.csv",
    ]) expect([path, ignored(path)]).toEqual([path, true]);
    const play = "idea.md breakdown.md breakdown.json questions.json questions.md research.md requirements.json requirements.md spec.md contract.json plan.md workflow.mmd workflow.built.mmd prereqs.json build/graph.json verification.json verification.md audit.json audit.md published.json deliverables/README.md deliverables/runbook.md events.jsonl state.json approvals/A.json".split(" ");
    const client = "client.yaml CLAUDE.md functions.md functions.json standards.json standards.md decisions.md decisions.jsonl answers.md answers.json workspace.json resources.json research/brief.md".split(" ");
    for (const path of ["factory.yaml", ".gitignore", "blueprints/own/blueprint.md", ...client.map((x) => `clients/acme/${x}`), ...play.map((x) => `plays/acme/la-01/${x}`)]) expect([path, ignored(path)]).toEqual([path, false]);
  });

  test("B: a moved factory says where it was and the command that points gw at its new place", () => {
    const parent = tmp();
    const old = join(parent, "factory");
    mkdirSync(old);
    initFactory(old, { runner: "scripted", clay: "twin" });
    rememberFactory(old);
    renameSync(old, join(parent, "client-work"));
    const was = [process.env.GW_HOME, process.cwd()] as const;
    delete process.env.GW_HOME;
    process.chdir(tmp());
    try {
      const m = message(() => loadFactory());
      expect(m).toStartWith(`Your factory was at ${old}, but it isn't there now`);
      expect(nextOf(m)).toBe(`gw init ${join(parent, "client-work")} --remember`);
    } finally {
      process.chdir(was[1]);
      if (was[0] !== undefined) process.env.GW_HOME = was[0];
    }
  });

  test("C: with HOME unset gw refuses in a sentence and makes no folder named ~", () => {
    const cwd = tmp();
    const env = Object.fromEntries(Object.entries({ ...process.env, HOME: undefined, GREENWARE_STATE_DIR: undefined, GW_HOME: undefined, GW_NO_UPDATE_CHECK: "1" }).filter(([, v]) => v !== undefined)) as Record<string, string>;
    const r = Bun.spawnSync(["bun", MAIN, "init", "f", "--runner", "scripted", "--clay", "twin"], { cwd, env });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toStartWith("gw: HOME isn't set");
    expect(everyFile(cwd).filter((p) => p.includes("~"))).toEqual([]);
    expect(existsSync(join(cwd, "~"))).toBe(false);
  });
});

describe("a new client starts clean", () => {
  test("an id with an earlier client's files or plays is refused, and nothing is deleted", () => {
    const f = factory("acme");
    createPlay(f, "acme", "x", { id: "la-01" });
    rmSync(join(clientDir(f, "acme"), "client.yaml"));
    const before = everyFile(f.root);
    const m = message(() => addClient(f, { id: "acme", domain: "acme.com" }));
    expect(m).toContain("clients/acme and plays/acme are left from an earlier client");
    expect(m).toContain("1 play");
    expect(nextOf(m)).toBe("gw client add acme-2 --domain acme.com");
    expect(everyFile(f.root)).toEqual(before);
    rmSync(clientDir(f, "acme"), { recursive: true });
    expect(message(() => addClient(f, { id: "acme" }))).toContain("plays/acme is left");
    rmSync(join(f.root, "plays", "acme"), { recursive: true });
    mkdirSync(join(clientDir(f, "acme"), "gold"), { recursive: true }); // empty folders hold nothing of anyone's
    expect(addClient(f, { id: "acme" }).id).toBe("acme");
  });

  test("new ids can't share a lock file: no --, no dash at the end; existing ones still load", () => {
    const f = factory("a");
    for (const id of ["a--b", "a-"]) {
      expect(message(() => addClient(f, { id }))).toContain("two dashes in a row or end in a dash");
      expect(message(() => createPlay(f, "a", "x", { id }))).toContain("two dashes in a row or end in a dash");
    }
    mkdirSync(clientDir(f, "a--b"));
    writeFileSync(join(clientDir(f, "a--b"), "client.yaml"), "schema: greenware.client/v1\nid: a--b\nname: Old\nclayWorkspaceId: ws_old\n");
    expect(loadClient(f, "a--b").name).toBe("Old");
    const play = createPlay(f, "a--b", "old client, new play", { id: "c" });
    renameSync(playDir(f, play), join(f.root, "plays", "a--b", "c--d"));
    expect(playDirs(f, "a--b").map((r) => r.id)).toEqual(["c--d"]);
    expect(findClient(f, "a--b")).toBe("a--b");
  });

  test("generated play ids never hold -- or end in a dash", () => {
    const f = factory("acme");
    for (const text of ["a -- b", "routes -", "—lookalikes—", "x".repeat(200), "one & two / three - ", "日本", "a-b--c---d", `${"ab ".repeat(30)}- -`]) {
      expect(createPlay(f, "acme", text).id).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
    }
  });
});

describe("a held idea never starts by accident", () => {
  const held = { client: "acme", id: "held-01" };
  const text = "lookalikes of Globex customers";
  const MOVE = /gw idea globex --from acme\/held-01/;
  async function withHeld(...more: string[]): Promise<Factory> {
    const f = factory("acme", "globex");
    expect((await idea(f, ["acme", text, "--id", held.id])).code).toBe(0);
    for (const id of more) await idea(f, ["acme", `route inbound demos for ${id}`, "--id", id]);
    return f;
  }
  const inStage = (vars: Record<string, string>, run: () => void) => {
    Object.assign(process.env, vars);
    try {
      run();
    } finally {
      for (const k of Object.keys(vars)) delete process.env[k];
    }
  };

  test("it isn't ready, the engine won't advance it, and only naming it starts it", async () => {
    const f = await withHeld("p-01");
    expect(listPlays(f).map((p) => [p.id, p.status])).toEqual([["held-01", "waiting_human"], ["p-01", "ready"]]);
    expect(heldPlays(f)).toMatchObject([{ ref: "acme/held-01", clients: ["globex"], run: "gw run acme/held-01", move: expect.stringMatching(MOVE) }]);
    // Every driver (gw run, the Herdr viewer, the bench) starts a stage through advance().
    expect(await advance(f, held)).toMatchObject({ stage: "decompose", status: "waiting_human", attempts: [] });
    expect(releaseHold(f, held).status).toBe("ready");
    expect(heldPlays(f)).toEqual([]);
    expect(releaseHold(f, held).status).toBe("ready");
  });

  test("an agent inside a stage can't start it, by any of the names a stage has", async () => {
    const f = await withHeld();
    for (const vars of [{ GW_STAGE: "decompose" }, { GW_PLAY: "acme/p-02" }, { GW_STAGE_PROOF: "x" }] as Record<string, string>[]) {
      inStage(vars, () => expect(message(() => releaseHold(f, held))).toContain("waits for a person to say which client it is for"));
      expect(isHeld(loadPlay(f, held))).toBe(true);
    }
    // Nor by writing the file: the hold is in the state the engine signs.
    const path = join(playDir(f, held), "state.json");
    writeFileSync(path, readFileSync(path, "utf8").replace('"waiting_human"', '"ready"'));
    expect(message(() => releaseHold(f, held))).toContain("signature mismatch");
    expect(message(() => loadPlay(f, held))).toContain("signature mismatch");
  });

  test("it survives a crash right after the play is saved, a git commit and a fresh clone", async () => {
    const f = await withHeld();
    // state.json is the only record needed: the event may never have been written.
    rmSync(join(playDir(f, held), "events.jsonl"));
    expect(heldPlays(f)).toMatchObject([{ clients: [], run: "gw run acme/held-01", move: expect.stringContaining("gw idea --from acme/") }]);
    const copy = join(tmp(), "f");
    const git = (dir: string, ...a: string[]) => expect(Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...a], { cwd: dir }).exitCode).toBe(0);
    git(f.root, "init", "-q");
    git(f.root, "add", "-A");
    git(f.root, "commit", "-qm", "factory");
    git(f.root, "clone", "-q", f.root, copy);
    mkdirSync(join(copy, ".greenware"), { recursive: true });
    writeFileSync(join(copy, ".greenware", "secret"), readFileSync(join(f.root, ".greenware", "secret")));
    expect(heldPlays({ ...f, root: copy })).toMatchObject([{ ref: "acme/held-01" }]);
  });

  test("the play's event log is not trusted: only clients this factory has are named", async () => {
    const f = await withHeld();
    const path = join(playDir(f, held), "events.jsonl");
    writeFileSync(path, readFileSync(path, "utf8").replace('"namesClients":["globex"]', '"namesClients":["globex","\\u001b[31m; rm -rf x","acme",7]'));
    expect(heldPlays(f)[0]!.clients).toEqual(["globex"]);
    writeFileSync(path, readFileSync(path, "utf8").replace('"namesClients":["globex"', '"namesClients":{"a":["globex"}'));
    expect(heldPlays(f)[0]!.clients).toEqual([]);
  });

  test("moving it is one command: the words to the byte, the held play stopped, and a cleared idea isn't asked about again", async () => {
    const f = factory("acme", "globex");
    const words = "Globex subject line - password: goodbye\n\n  50% off, `AE` owned — 日本語\t$50M";
    await idea(f, ["acme", words, "--not-a-secret", "--id", held.id]);
    // idea.md is a copy anyone can change; the words the engine signed are the ones that move.
    writeFileSync(join(playDir(f, held), "idea.md"), "# Idea\n\nsomething else\n");
    const r = gw(f.root, ["idea", "globex", "--from", "acme/held-01", "--id", "p-01", "--no-run", "--json"]);
    expect([r.code, JSON.parse(r.out)]).toMatchObject([0, { ref: "globex/p-01", created: true, idea: words, movedFrom: "acme/held-01" }]);
    expect(loadPlay(f, { client: "globex", id: "p-01" })).toMatchObject({ idea: words, status: "ready", stage: "decompose" });
    expect(readFileSync(join(playDir(f, { client: "globex", id: "p-01" }), "idea.md"), "utf8")).toBe(`# Idea\n\n${words}\n`);
    expect(loadPlay(f, held)).toMatchObject({ status: "stopped", statusMessage: expect.stringContaining("Moved to globex/p-01") });
    // Pasted twice, it doesn't start a second one, and says where the words went. A retry of the old play holds it again.
    expect(gw(f.root, ["idea", "globex", "--from", "acme/held-01"])).toMatchObject({ code: 1, err: expect.stringMatching(/acme\/held-01 isn't one \(Stopped by .*: Moved to globex\/p-01\), so nothing was started\.\nnext: gw show acme\/held-01/) });
    expect(listPlays(f)).toHaveLength(2);
    expect(isHeld(resetForRetry(f, held))).toBe(true);
  });

  test("an idea that names several clients: one command without a blank, which asks for a choice", async () => {
    const f = factory("acme", "globex", "initech");
    const r = await idea(f, ["acme", "lookalikes of Globex and Initech", "--id", held.id], { json: true });
    const { move } = r.json!.held as { move: string };
    expect(move).toBe("gw idea --from acme/held-01");
    // With nobody to ask, it names one whole command for each, and the play still waits.
    const asked = gw(f.root, move.split(" ").slice(1));
    expect([asked.code, asked.err]).toEqual([2, expect.stringContaining("next: gw idea globex --from acme/held-01\n  or: gw idea initech --from acme/held-01")]);
    expect(isHeld(loadPlay(f, held))).toBe(true);
    expect(gw(f.root, ["idea", "initech", "--from", "acme/held-01", "--no-run"]).code).toBe(0);
    expect(listPlays(f).map((p) => [p.client, p.status])).toEqual([["acme", "stopped"], ["initech", "ready"]]);
  });

  test("a move that can't be made changes nothing: the play still waits", async () => {
    const f = await withHeld("p-01");
    addClient(f, { id: "initech", name: "Initech" }); // no Clay workspace, so no play can start there
    const before = () => [readFileSync(join(playDir(f, held), "state.json"), "utf8"), listPlays(f).length];
    const was = before();
    for (const [args, code, says] of [
      [["initech", "--from", "acme/held-01"], 1, "Client initech has no Clay workspace pinned"],
      [["acme", "--from", "acme/held-01"], 1, "next: gw run acme/held-01"],
      [["globx", "--from", "acme/held-01"], 1, "next: gw idea globex --from acme/held-01"],
      [["globex", "other words", "--from", "acme/held-01"], 2, "next: gw idea globex --from acme/held-01"],
      [["--from", "acme/held-01"], 2, "Name the client the idea is for: globex.\nnext: gw idea globex --from acme/held-01"],
      [["--from", "acme/p-01"], 1, "acme/p-01 isn't one, so nothing was started"],
      [["globex", "--from", "acme/p-01"], 1, "acme/p-01 isn't one, so nothing was started"],
      [["globex", "--from", "acme/nope"], 1, "acme/nope"],
    ] as const) {
      const r = gw(f.root, ["idea", ...args]);
      expect([args, r.code, r.err]).toEqual([args, code, expect.stringContaining(says)]);
    }
    for (const vars of [{ GW_STAGE: "decompose" }, { GW_PLAY: "acme/p-01" }, { GW_STAGE_PROOF: "x" }] as Record<string, string>[]) {
      inStage(vars, () => expect(message(() => moveHeld(f, held, "globex"))).toContain("is a person's to decide"));
    }
    expect(before()).toEqual(was);
  });

  test("gw run with no play named starts the rest and names it, in text and --json; gw run <play> starts it", async () => {
    const f = await withHeld("p-01", "p-02");
    const r = gw(f.root, ["run"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("acme/p-01  Clarify");
    expect(r.out).toContain("acme/p-02  Clarify");
    const lines = r.out.split("\n").filter((l) => l.includes("held-01"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toStartWith("acme/held-01 was not started: its idea names globex too. If it is for acme: gw run acme/held-01. If it is for globex: ");
    expect(lines[0]).toMatch(MOVE);
    const j = JSON.parse(gw(f.root, ["run", "--json"]).out);
    expect(j).toMatchObject({ command: "run", results: [], held: [{ ref: "acme/held-01", clients: ["globex"], run: "gw run acme/held-01", move: expect.stringMatching(MOVE) }] });
    expect(loadPlay(f, held)).toMatchObject({ stage: "decompose", status: "waiting_human", attempts: [] });

    expect(gw(f.root, ["run", "acme/held-01"], { env: { GW_STAGE: "decompose" } })).toMatchObject({ code: 1, err: expect.stringContaining("waits for a person") });
    expect(isHeld(loadPlay(f, held))).toBe(true);
    expect(gw(f.root, ["run", "acme/held-01"]).out).toContain("acme/held-01  Clarify");
    expect(JSON.parse(gw(f.root, ["run", "--json"]).out)).toEqual({ command: "run", results: [], held: [] });
  });

  test("gw retry never starts it, held or stopped, with or without --from", async () => {
    const f = await withHeld();
    expect(gw(f.root, ["retry", "acme/held-01"]).code).toBe(1);
    for (const from of [[], ["--from", "decompose"]]) {
      expect(gw(f.root, ["stop", "acme/held-01", "--comment", "ask them on Monday"]).code).toBe(0);
      expect(gw(f.root, ["retry", "acme/held-01", ...from]).code).toBe(0);
      expect(loadPlay(f, held)).toMatchObject({ status: "waiting_human", attempts: [] });
    }
  });

  test("show, status, inbox, board and questions all say it waits, and none offers the bare gw run", async () => {
    const f = await withHeld();
    const show = gw(f.root, ["show", "acme/held-01"]).out;
    expect(show).toContain("acme/held-01 is waiting on you: The idea names Globex too");
    // Each whole on its own line, however long: a wrapped command doesn't paste.
    expect(show.split("\n").filter((l) => l.startsWith("  for "))).toEqual(["  for acme: gw run acme/held-01", expect.stringMatching(new RegExp(`^  for globex: ${MOVE.source}$`))]);
    for (const args of [["status"], ["inbox"], ["questions", "acme/held-01"]]) {
      const out = gw(f.root, args).out;
      expect([args, out]).toEqual([args, expect.stringContaining("next: gw show acme/held-01")]);
      expect([args, out]).toEqual([args, expect.not.stringContaining("gw run")]);
    }
    expect(gw(f.root, ["status"]).out).toContain("waiting on you");
    expect(JSON.parse(gw(f.root, ["status", "--json"]).out)[0].next).toMatchObject({ action: "rule", needsHuman: true, command: "gw run acme/held-01", alternatives: [{ command: expect.stringMatching(MOVE) }] });
    expect(JSON.parse(gw(f.root, ["inbox", "--json"]).out)).toMatchObject([{ kind: "waiting", play: "acme/held-01", title: "The idea names Globex too: which client is it for?", detail: expect.stringMatching(MOVE) }]);
    const board = gw(f.root, ["board", "--client", "acme", "--plain"]).out;
    expect(board).toContain("The idea names Globex too");
    // The full-screen board's Now panel, and the counts in its header.
    const now = nowLines(f, loadPlay(f, held)).map((l) => l.text).join("\n");
    expect(now).toContain("for acme: gw run acme/held-01");
    expect(now).toMatch(MOVE);
    expect(now).not.toContain("question");
    expect(loadBoard(f).counts).toMatchObject({ running: 0, questions: 0 });
  });

  test("gw doctor and gw init see nothing wrong with it", async () => {
    const f = await withHeld();
    const before = readFileSync(join(playDir(f, held), "state.json"), "utf8");
    for (const args of [["doctor"], ["init", f.root], ["recheck"]]) {
      const r = gw(f.root, args);
      expect([args, r.out + r.err]).toEqual([args, expect.not.stringMatching(/held-01|damaged/)]);
    }
    expect(playDamage(f, loadPlay(f, held))).toBeNull();
    expect(readFileSync(join(playDir(f, held), "state.json"), "utf8")).toBe(before);
  });

  test("Herdr: gw run opens the other tabs and exits 3 when a play that was due is damaged; one that waited fails nothing", async () => {
    const f = await withHeld("p-01", "p-02");
    const log = join(f.root, "herdr.log");
    const env = { GW_RUNNER: "herdr", HERDR_BIN_PATH: join(import.meta.dir, "fake-herdr.ts"), FAKE_HERDR_LOG: log, FAKE_HERDR_SCRIPT: "{}" };
    const events = join(playDir(f, { client: "acme", id: "p-02" }), "events.jsonl");
    rmSync(events);
    mkdirSync(events);
    for (const [status, code] of [["ready", 3], ["running", 3], ["gate", 0]] as const) {
      savePlay(f, { ...loadPlay(f, { client: "acme", id: "p-02" }), status });
      writeFileSync(log, "");
      const r = gw(f.root, ["run", "--json"], { env });
      const said = JSON.parse(r.out.trim().split("\n").at(-1)!) as { results: { ref: string; ok: boolean }[]; damaged: { ref: string }[] };
      expect([status, r.code, said.results.filter((x) => !x.ok).map((x) => x.ref), said.damaged.map((d) => d.ref)]).toEqual([status, code, code ? ["acme/p-02"] : [], ["acme/p-02"]]);
      const watched = readFileSync(log, "utf8").split("\n").filter((l) => l.includes("--drive"));
      expect([status, watched.some((l) => l.includes("acme/p-02"))]).toEqual([status, false]);
      if (status === "ready") expect(watched.some((l) => l.includes("acme/p-01"))).toBe(true);
    }
  });

  test("Herdr: gw run opens no tab for it, a tab's driver leaves it, and every label asks which client", async () => {
    const f = await withHeld("p-01");
    const log = join(f.root, "herdr.log");
    writeFileSync(log, "");
    const env = { GW_RUNNER: "herdr", HERDR_BIN_PATH: join(import.meta.dir, "fake-herdr.ts"), FAKE_HERDR_LOG: log, FAKE_HERDR_SCRIPT: "{}" };
    const watched = () => readFileSync(log, "utf8").split("\n").filter((l) => l.includes("--drive"));
    const all = gw(f.root, ["run"], { env });
    expect(all.out).toContain("acme/held-01 was not started");
    expect(watched()).toHaveLength(1);
    expect(watched()[0]).toContain("acme/p-01");
    expect(isHeld(loadPlay(f, held))).toBe(true);

    // Its tab may be open all the same (Herdr reopens every active play's): the driver in it waits.
    const started: string[] = [];
    await runWatch(f, held, { drive: true, intervalMs: 5, render: () => {}, maxTicks: 4, advance: async (_f, ref) => (started.push(ref.id), loadPlay(f, held)) });
    expect(started).toEqual([]);
    const play = loadPlay(f, held);
    expect(attentionFor(play, 0)).toEqual({ state: "blocked", message: "The idea names Globex too: which client is it for?" });
    expect(chromeState(play, { open: 0, total: 0, asking: null } as never).state).toBe("which client?");
    expect(maestroMessage(f, play, 0)!.text).toContain("Ask the user, and run only the command they choose.");
    const pane = renderPlay(f, play, { color: false, width: 100, height: 40 });
    expect(pane).toContain("What it needs is in gw show.");
    expect(pane).toContain("next: gw show acme/held-01");
    expect(pane).not.toContain("question");
    const said: string[] = [];
    const print = console.log;
    console.log = (...a: unknown[]) => void said.push(a.join(" "));
    try {
      await inboxPopup(f, { asker: answers([""]) });
    } finally {
      console.log = print;
    }
    expect(said.join("\n")).toContain("The idea names Globex too");
    expect(said.join("\n")).not.toContain("Questions:");

    expect(gw(f.root, ["run", "acme/held-01"], { env }).code).toBe(0);
    expect(loadPlay(f, held).status).toBe("ready");
    expect(watched().some((l) => l.includes("acme/held-01"))).toBe(true);
  });
});
