import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Factory, PACKAGE_ROOT } from "../src/core/factory.ts";
import { hasFactorySecret, signRecord, verifyRecord } from "../src/core/integrity.ts";
import { createPlay, listPlaysWithProblems, loadPlay } from "../src/core/play.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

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
    expect(() => createPlay(copy, "acme", "route demo requests to reps")).toThrow(/has no plays.*delete that file/);
  }
});
