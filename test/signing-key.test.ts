import { afterEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { factorySecretCheck } from "../src/cli/doctor.ts";
import { fixDamagedKey } from "../src/core/damaged-key.ts";
import { type Factory, PACKAGE_ROOT } from "../src/core/factory.ts";
import { ensureSigningKey, hasFactorySecret, secretHint, signRecord, verifyRecord } from "../src/core/integrity.ts";
import { createPlay, listPlaysWithProblems, loadPlay } from "../src/core/play.ts";
import catalog from "../src/clay/commands.json" with { type: "json" };
import { fakeClayBin, type TempFactory, tempFactory } from "./helpers.ts";

/** The factory's signing key is made once, whole, and never again while the factory holds plays (ORCHID-759). */

setDefaultTimeout(60_000);

const MAIN = join(PACKAGE_ROOT, "src", "cli", "main.ts");
let t: TempFactory;
const scratch: string[] = [];
afterEach(() => {
  for (const d of scratch.splice(0)) rmSync(d, { recursive: true, force: true });
  t?.cleanup();
});

/** The factory as git or a backup gives it back: everything but the ignored .greenware folder. */
function clone(): Factory {
  const dir = mkdtempSync(join(tmpdir(), "gw-clone-"));
  scratch.push(dir);
  cpSync(t.f.root, dir, { recursive: true, filter: (p) => !p.includes("/.greenware") });
  return { ...t.f, root: dir };
}
const secret = (f: Factory) => join(f.root, ".greenware", "secret");
/** Every file and what it holds, to prove a refusal wrote nothing. */
const contents = (f: Factory) => Object.fromEntries((readdirSync(f.root, { recursive: true }) as string[]).filter((p) => statSync(join(f.root, p)).isFile()).sort().map((p) => [p, readFileSync(join(f.root, p), "utf8")]));

test("gw idea in a clone without the key starts nothing, writes nothing, and says how to bring the key over", () => {
  t = tempFactory();
  createPlay(t.f, "acme", "lookalikes off closed-won");
  const copy = clone();
  const before = contents(copy);
  const r = Bun.spawnSync([process.execPath, MAIN, "idea", "acme", "route demo requests to reps", "--no-run"], {
    cwd: copy.root,
    env: { ...process.env, GW_HOME: copy.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1" },
  });
  const out = `${r.stdout}${r.stderr}`;
  expect(r.exitCode).toBe(1);
  expect(out.replace(/\s+/g, " ")).toContain("No play was started: the factory's signing secret (.greenware/secret) is missing");
  expect(out).toContain("scp <computer>:<factory folder>/.greenware/secret .greenware/secret && chmod 600 .greenware/secret");
  expect(out.replace(/\s+/g, " ")).toContain("Don't paste it into a chat or an email, and don't commit it");
  expect(out).not.toContain(readFileSync(secret(t.f), "utf8"));
  expect(contents(copy)).toEqual(before);
});

test("a play gw can't read still counts: no new key is made over it", () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won");
  const copy = clone();
  writeFileSync(join(copy.root, "plays", "acme", play.id, "state.json"), "{ cut sho");
  expect(() => createPlay(copy, "acme", "route demo requests to reps")).toThrow(/is missing/);
  expect(() => signRecord(copy.root, { a: 1 })).toThrow(/is missing/);
  expect(existsSync(secret(copy))).toBe(false);
});

test("with the original key copied in, the clone's plays run and new ones start", () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won");
  const copy = clone();
  expect(() => loadPlay(copy, play)).toThrow(/scp /);
  mkdirSync(join(copy.root, ".greenware"));
  cpSync(secret(t.f), secret(copy));
  expect(loadPlay(copy, play).id).toBe(play.id);
  createPlay(copy, "acme", "route demo requests to reps");
  expect(listPlaysWithProblems(copy)).toMatchObject({ problems: [], unverified: [] });
});

test("a factory with no plays gets its key with the first one, private and with nothing left beside it", () => {
  t = tempFactory();
  rmSync(secret(t.f), { force: true });
  createPlay(t.f, "acme", "lookalikes off closed-won");
  expect(readFileSync(secret(t.f), "utf8")).toMatch(/^[0-9a-f]{64}$/);
  expect(statSync(secret(t.f)).mode & 0o777).toBe(0o600);
  expect(readdirSync(join(t.f.root, ".greenware")).filter((x) => x.startsWith("secret"))).toEqual(["secret"]);
});

test("gw processes that start at once all sign with the same key", async () => {
  const root = mkdtempSync(join(tmpdir(), "gw-race-"));
  scratch.push(root);
  const script = join(root, "sign.ts");
  // Each says it is ready, then all sign in the same instant.
  writeFileSync(script, `import { existsSync, writeFileSync } from "node:fs";
import { signRecord } from ${JSON.stringify(join(PACKAGE_ROOT, "src", "core", "integrity.ts"))};
writeFileSync(process.argv[2] + "/ready-" + process.argv[3], "");
while (!existsSync(process.argv[2] + "/go")) {}
console.log(signRecord(process.argv[2]!, { a: 1 }).mac);
`);
  for (let round = 0; round < 3; round++) {
    const factory = join(root, `f${round}`);
    mkdirSync(factory);
    const all = [0, 1, 2, 3].map((n) => Bun.spawn([process.execPath, script, factory, String(n)], { stdout: "pipe", stderr: "inherit" }));
    while (readdirSync(factory).length < all.length) await Bun.sleep(5);
    writeFileSync(join(factory, "go"), "");
    const macs = await Promise.all(all.map((p) => new Response(p.stdout).text()));
    expect(new Set(macs).size).toBe(1);
    expect(verifyRecord(factory, { a: 1, mac: macs[0]!.trim() })).toBe(true);
  }
});

test("a key another gw makes at any moment is the one used, never called damaged", () => {
  t = tempFactory();
  const read = fs.readFileSync;
  const theirs = "ab".repeat(32);
  let orders = 0;
  for (let nth = 0, made = true; made; nth++) {
    const f = clone();
    mkdirSync(join(f.root, ".greenware"), { recursive: true });
    made = false;
    let looks = 0;
    // The other gw's key lands just after this one's nth look found none.
    const looking = spyOn(fs, "readFileSync").mockImplementation(((path: string, ...rest: []) => {
      try {
        return read(path, ...rest);
      } catch (e) {
        if (path === secret(f) && looks++ === nth) {
          writeFileSync(path, theirs, { mode: 0o600 });
          made = true;
        }
        throw e;
      }
    }) as typeof fs.readFileSync);
    try {
      const key = ensureSigningKey(f.root).toString("hex");
      if (made) expect(key, `after look ${nth}`).toBe(theirs);
    } finally {
      looking.mockRestore();
    }
    if (made) orders++;
  }
  expect(orders).toBeGreaterThan(2);
});

test("an empty or cut-short key is refused, not signed with, and never written over", () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won");
  for (const text of ["", readFileSync(secret(t.f), "utf8").slice(0, 20), "not hex at all"]) {
    const copy = clone();
    mkdirSync(join(copy.root, ".greenware"));
    writeFileSync(secret(copy), text);
    expect(hasFactorySecret(copy.root)).toBe(false);
    expect(() => loadPlay(copy, play)).toThrow(/is damaged.*Copy the original/s);
    expect(() => createPlay(copy, "acme", "route demo requests to reps")).toThrow(/^No play was started: .*is damaged/);
    expect(readFileSync(secret(copy), "utf8")).toBe(text);
    // Nothing was ever signed here, so there is nothing to bring over.
    rmSync(join(copy.root, "plays"), { recursive: true });
    expect(() => createPlay(copy, "acme", "route demo requests to reps")).toThrow(/has no plays\. gw doctor --fix, which a person runs/);
    expect(readFileSync(secret(copy), "utf8")).toBe(text);
  }
});

describe("gw doctor --fix, over a damaged key", () => {
  /** A factory whose key is cut short, with nothing signed in it. The key is cached by path, so it is another folder. */
  const damaged = (): Factory => {
    t = tempFactory();
    const f = clone();
    mkdirSync(join(f.root, ".greenware"), { recursive: true });
    writeFileSync(secret(f), "0123abcd");
    return f;
  };
  const doctor = (f: Factory, ...args: string[]): string => {
    const home = join(f.root, "..", `${basename(f.root)}-home`);
    if (!existsSync(home)) scratch.push(home);
    mkdirSync(home, { recursive: true });
    writeFileSync(join(home, ".claude.json"), "{}\n");
    const env = { ...process.env, GW_HOME: f.root, GW_RUNNER: "scripted", GW_CLAY: "twin", GW_NO_UPDATE_CHECK: "1", CLAUDE_CONFIG_DIR: home, GW_CLAY_BIN: fakeClayBin(home, `"--version ") echo '${catalog.version}';;`) };
    const r = Bun.spawnSync([process.execPath, MAIN, "doctor", ...args], { cwd: f.root, env });
    return `${r.stdout}${r.stderr}`.replace(/\s+/g, " ");
  };

  test("where nothing was signed, it makes a new key and keeps the damaged file", () => {
    const f = damaged();
    expect(doctor(f)).toContain("signing secret (.greenware/secret) is damaged");
    expect(doctor(f, "--fix")).toContain("✓ Made this factory a new signing key");
    const beside = readdirSync(join(f.root, ".greenware")).filter((x) => x.startsWith("secret"));
    expect(beside).toHaveLength(2);
    expect(readFileSync(join(f.root, ".greenware", beside.find((x) => x !== "secret")!), "utf8")).toBe("0123abcd");
    createPlay(f, "acme", "lookalikes off closed-won");
    expect(fixDamagedKey(f.root)).toBeNull();
  });

  const signed = JSON.stringify({ recipes: [], mac: "a".repeat(64) });
  const put = (f: Factory, path: string, text: string) => {
    mkdirSync(join(f.root, path, ".."), { recursive: true });
    writeFileSync(join(f.root, path), text);
  };
  const git = (f: Factory, ...args: string[]) => {
    const r = Bun.spawnSync(["git", "-C", f.root, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "core.hooksPath=/dev/null", ...args]);
    if (r.exitCode !== 0) throw new Error(String(r.stderr));
  };
  const keep: [string, (f: Factory) => void, RegExp][] = [
    ["a play", (f) => put(f, "plays/acme/p1/state.json", signed), /plays\/acme\/p1\/state\.json/],
    ["a play that lost its state.json", (f) => put(f, "plays/acme/p1/spec.md", "# Spec"), /plays\/acme\/p1\/spec\.md/],
    ["a play put aside under another name", (f) => put(f, "old/acme/p1/state.json", "{ cut sho"), /old\/acme\/p1\/state\.json/],
    ["a hidden archived play", (f) => put(f, "plays/.archive/p1/state.json", signed), /plays\/\.archive\/p1/],
    ["a client's signed record", (f) => put(f, "clients/acme/audience-recipes.json", signed), /audience-recipes\.json/],
    ["a packed archive", (f) => put(f, "plays-2026.tar.gz", "x"), /plays-2026\.tar\.gz \(it may hold plays\)/],
    ["a link to somewhere else", (f) => symlinkSync(tmpdir(), join(f.root, "plays-elsewhere")), /plays-elsewhere/],
    ["a folder it can't read", (f) => (mkdirSync(join(f.root, "locked")), chmodSync(join(f.root, "locked"), 0)), /EACCES|permission denied/],
    ["a git repository it can't read", (f) => put(f, ".git", "not a repository"), /git couldn't say/],
    [
      "a play only in git's history",
      (f) => {
        git(f, "init", "-q");
        put(f, "plays/acme/p1/state.json", signed);
        git(f, "add", "-f", "plays");
        git(f, "commit", "-qm", "play");
        rmSync(join(f.root, "plays", "acme"), { recursive: true });
      },
      /a play in git's history/,
    ],
  ];
  for (const [what, make, says] of keep) {
    test(`with ${what}, the key is left alone`, () => {
      const f = damaged();
      make(f);
      try {
        expect(fixDamagedKey(f.root)).toMatch(new RegExp(`^✗ The damaged signing key was left as it is: .*(?:${says.source})`));
        expect(readdirSync(join(f.root, ".greenware")).filter((x) => x.startsWith("secret"))).toEqual(["secret"]);
        expect(readFileSync(secret(f), "utf8")).toBe("0123abcd");
      } finally {
        if (existsSync(join(f.root, "locked"))) chmodSync(join(f.root, "locked"), 0o755);
      }
    });
  }

  test("a stage's agent can't ask for it, and an absent key isn't its business", () => {
    const f = damaged();
    const saved = process.env.GW_STAGE;
    process.env.GW_STAGE = "build";
    try {
      expect(fixDamagedKey(f.root)).toContain("requires a person at the terminal");
    } finally {
      if (saved === undefined) delete process.env.GW_STAGE;
      else process.env.GW_STAGE = saved;
    }
    expect(readFileSync(secret(f), "utf8")).toBe("0123abcd");
    rmSync(secret(f));
    expect(fixDamagedKey(f.root)).toBeNull();
  });
});

test("a key gw may not read is called that, not damaged or missing, and nothing is made in its place", () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won");
  const copy = clone();
  mkdirSync(join(copy.root, ".greenware"));
  cpSync(secret(t.f), secret(copy));
  for (const [path, mode, back] of [[join(copy.root, ".greenware"), 0, 0o700], [secret(copy), 0, 0o600]] as const) {
    chmodSync(path, mode);
    try {
      expect(secretHint(copy.root)).toContain("signing secret (.greenware/secret) can't be read (EACCES)");
      expect(secretHint(copy.root)).not.toMatch(/is damaged|is missing/);
      expect(() => loadPlay(copy, play)).toThrow(/can't be read \(EACCES\)(?!.*scp )/s);
      expect(() => createPlay(copy, "acme", "route demo requests to reps")).toThrow(/^No play was started: .*can't be read \(EACCES\)/);
      expect(factorySecretCheck(copy)).toMatchObject({ ok: false, detail: expect.stringContaining("can't be read (EACCES)"), fix: expect.stringContaining("chmod") });
    } finally {
      chmodSync(path, back);
    }
  }
  expect(readFileSync(secret(copy), "utf8")).toBe(readFileSync(secret(t.f), "utf8"));
  expect(loadPlay(copy, play).id).toBe(play.id);
});

test("a folder where the key goes is said to be one, not an internal error", () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won");
  const copy = clone();
  mkdirSync(secret(copy), { recursive: true });
  expect(() => loadPlay(copy, play)).toThrow(/is damaged: a folder has its name, and gw wrote a file/);
  expect(() => createPlay(copy, "acme", "route demo requests to reps")).toThrow(/^No play was started: .*a folder has its name/);
  expect(factorySecretCheck(copy)?.detail).toContain("a folder has its name");
});

test("the command that brings the key over is for a person: a stage's agent never sees it", () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won");
  const copy = clone();
  expect(() => loadPlay(copy, play)).toThrow(/A person runs this in their own terminal.*\n.*scp /);
  for (const name of ["GW_STAGE", "GW_PLAY", "GW_STAGE_PROOF"]) {
    const saved = process.env[name];
    process.env[name] = "x";
    try {
      expect(() => loadPlay(copy, play)).toThrow(/is missing(?!.*scp )/s);
    } finally {
      if (saved === undefined) delete process.env[name];
      else process.env[name] = saved;
    }
  }
});

test("no new key is made while anything signed is left, though no play is", () => {
  t = tempFactory();
  const play = createPlay(t.f, "acme", "lookalikes off closed-won");
  for (const left of [join("plays", "acme", play.id, "approvals", "gate-a.json"), join("clients", "acme", "audience-recipes.json"), join("old", "acme", "approval.json")]) {
    const copy = clone();
    rmSync(join(copy.root, "plays", "acme", play.id, "state.json"));
    mkdirSync(join(copy.root, left, ".."), { recursive: true });
    writeFileSync(join(copy.root, left), JSON.stringify(signRecord(t.f.root, { gate: "A", by: "someone" }), null, 2));
    expect(() => createPlay(copy, "acme", "route demo requests to reps")).toThrow(`${left} was signed with it`);
    expect(() => createPlay(copy, "acme", "route demo requests to reps")).toThrow(/^No play was started: .*is missing.*\n.*scp /);
    expect(existsSync(secret(copy))).toBe(false);
    expect(factorySecretCheck(copy)).toMatchObject({ ok: false, detail: expect.stringContaining(left), fix: expect.stringContaining("copy the original") });
    rmSync(join(copy.root, left));
    expect(factorySecretCheck(copy)).toBeNull();
    // A link, an archive or an idea nobody signed is no reason to refuse a factory its first key.
    symlinkSync("client.yaml", join(copy.root, "clients", "acme", "link.yaml"));
    writeFileSync(join(copy.root, "clients", "acme", "brief.zip"), "PK");
    createPlay(copy, "acme", "route demo requests to reps");
    expect(existsSync(secret(copy))).toBe(true);
  }
});

test("another tool's state.json is no reason to refuse a factory its first play; a play put aside is", () => {
  t = tempFactory();
  const put = (path: string, text: string) => {
    mkdirSync(join(t.f.root, path, ".."), { recursive: true });
    writeFileSync(join(t.f.root, path), text);
  };
  put("other-tool/state.json", '{"v":1}');
  put("infra/state.json", "not JSON at all");
  expect(factorySecretCheck(t.f)).toBeNull();
  // Whole, and cut short before its signature.
  const play = JSON.stringify({ schema: "greenware.play/v1", id: "p1", mac: "a".repeat(64) });
  for (const text of [play, play.slice(0, 40)]) {
    put("old/acme/p1/state.json", text);
    expect(() => createPlay(t.f, "acme", "lookalikes off closed-won")).toThrow("old/acme/p1/state.json was signed with it");
    expect(existsSync(secret(t.f))).toBe(false);
  }
  rmSync(join(t.f.root, "old"), { recursive: true });
  createPlay(t.f, "acme", "lookalikes off closed-won");
  expect(existsSync(secret(t.f))).toBe(true);
});

test("a folder gw can't look into stops a new key, and the message names it", () => {
  t = tempFactory();
  const closed = join(t.f.root, "clients", "acme", "closed");
  mkdirSync(closed, { mode: 0 });
  try {
    expect(() => createPlay(t.f, "acme", "lookalikes off closed-won")).toThrow(/^No play was started: .*couldn't check whether anything here was signed with it \(.*closed/);
    expect(factorySecretCheck(t.f)).toMatchObject({ ok: false, detail: expect.stringContaining("closed") });
    expect(existsSync(secret(t.f))).toBe(false);
  } finally {
    chmodSync(closed, 0o700);
  }
});
