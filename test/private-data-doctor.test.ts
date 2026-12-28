import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ignoreLinesCheck, ignoreLinesFixed } from "../src/cli/ignore-lines.ts";
import { FACTORY_GITIGNORE } from "../src/core/factory.ts";
import { renderAudienceResolution } from "../src/core/audience-resolution.ts";
import { hideFilter } from "../src/core/kept-filter.ts";
import { hideClay, hideCredentials } from "../src/core/private-data.ts";
import type { AudienceRole } from "../src/core/schemas.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

/** What `gw doctor` says about private data in a factory's git repository, and what `--fix` does (ORCHID-765). */
setDefaultTimeout(60_000);

const TOKEN = ["sk", "ant", "api03", "q7Zp2Lx9Vb4Nc8Rt5Wm1Ks6Hd3".repeat(2)].join("-"); // planted and fake
let t: TempFactory;
afterEach(() => t?.cleanup());

const git = (...args: string[]) => Bun.spawnSync(["git", "-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd: t.f.root }).stdout.toString();
const write = (path: string, text: string) => (mkdirSync(dirname(join(t.f.root, path)), { recursive: true }), writeFileSync(join(t.f.root, path), text));
const staged = () => git("diff", "--cached", "--name-only").trim().split("\n");
const sh = (command: string) => Bun.spawnSync(["bash", "-c", command.replaceAll("commit -m", "-c user.name=t -c user.email=t@example.com commit -m")]).exitCode;
const LIST = `domain\n${Array.from({ length: 6 }, (_, i) => `co${i}.example`).join("\n")}\n`;

describe("lists of people and companies outside plays/", () => {
  const LISTS = ["customers.csv", "LEADS.CSV", "leads.csv.bak", "leads.numbers", "clients/acme/closed-won.csv", "clients/acme/research/people.json", "out/accounts.json", "out/results-2026-12.json"];

  test("a new factory never stages one; a file with an ordinary name stays", () => {
    t = tempFactory();
    for (const path of LISTS) write(path, LIST);
    const ordinary = ["plays/acme/p-01/deliverables/named-accounts-tiering.json", "clients/acme/research/deal-stages.json", "plays/acme/p-01/people-scoring.md"];
    for (const path of ordinary) write(path, "{}");
    git("init", "-q");
    git("add", "-A");
    expect(LISTS.filter((path) => staged().includes(path))).toEqual([]);
    expect(ordinary.filter((path) => !staged().includes(path))).toEqual([]);
    expect(ignoreLinesCheck(t.f)).toBeNull();
  });

  test("one that git tracks already is named, and the command untracks it", () => {
    t = tempFactory();
    git("init", "-q");
    for (const path of LISTS) write(path, LIST);
    git("add", "-A");
    git("add", "-f", "--", ...LISTS);
    git("commit", "-qm", "x");
    const check = ignoreLinesCheck(t.f)!;
    expect(check.detail).toContain(`git already has ${LISTS.length} files with private data in`);
    for (let i = 0; i < 2; i++) expect(sh(ignoreLinesCheck(t.f)!.fix!)).toBe(0); // five at a time
    expect(ignoreLinesCheck(t.f)).toBeNull();
    for (const path of LISTS) expect(existsSync(join(t.f.root, path))).toBe(true);
  });

  test("one with a name no line covers is named before it is committed, and the command gives it a line", () => {
    t = tempFactory();
    git("init", "-q");
    write("notes/who to call.txt", Array.from({ length: 6 }, (_, i) => `lead${i}@northwind.example`).join("\n"));
    write("clients/acme/crm.json", JSON.stringify(Array.from({ length: 6 }, (_, i) => ({ domain: `co${i}.example` }))));
    const check = ignoreLinesCheck(t.f)!;
    expect(check.ok).toBeNull();
    expect(check.detail).toContain("notes/who to call.txt (people's contacts)");
    expect(check.detail).toContain("clients/acme/crm.json (a list of companies)");
    expect(sh(check.fix!)).toBe(0);
    git("add", "-A");
    expect(staged().filter((path) => /who|crm/.test(path))).toEqual([]);
    expect(ignoreLinesCheck(t.f)).toBeNull();
  });
});

test("a key in a file gw signed: doctor says to revoke it, never to edit the file", () => {
  t = tempFactory();
  git("init", "-q");
  const { id } = createPlay(t.f, "acme", "lookalikes off closed won", { id: "p-01" });
  for (const path of [`plays/acme/${id}/snapshot.json`]) write(path, JSON.stringify({ triggerSettings: { trg_1: { inputs: { note: TOKEN } } }, mac: "x" }));
  git("add", "-A");
  const check = ignoreLinesCheck(t.f)!;
  expect(check.ok).toBe(false);
  expect(check.detail).toStartWith(`a file holds a key git has or would commit: plays/acme/${id}/snapshot.json. `);
  expect(check.fix).toStartWith("revoke the key where it was made and put a new one in Clay; leave plays/acme/p-01/snapshot.json as it is");
  expect(JSON.stringify(check)).not.toContain(TOKEN);
});

describe("what an older gw wrote in a play's files", () => {
  const PLAIN = "winter-horses"; // a key with no shape of its own: only the setting it stands in says so
  const SNAPSHOT = { triggerSettings: { trg_1: { inputs: { headers: { "X-Acme-Thing": PLAIN }, source: "website" } } }, mac: "x" };
  const filter = (value: unknown) => ({ type: "GroupOp", combinationMode: "And", items: [{ type: "BinOp", key: "industry", dataPath: ["industry"], operator: "Equal", value: "Software" }, { type: "BinOp", key: "domain", dataPath: ["domain"], operator: "NotContain", value }] });
  const role = (target: unknown) => ({ role: "suppression", entityType: "companies", target, expected: 10, candidates: [{ id: null, name: "new", verdict: "new", rank: 1, missing: [], extra: [], count: null, expected: 10, delta: null, standards: [], usedBy: [], pinnedBy: [] }], chosen: "new" }) as unknown as AudienceRole;

  test("a key a snapshot holds under its name fails, with the advice to revoke it", () => {
    t = tempFactory();
    git("init", "-q");
    expect(hideCredentials(JSON.stringify(SNAPSHOT))).toContain(PLAIN); // reading it as text finds nothing
    write("plays/acme/p-01/snapshot.json", JSON.stringify(SNAPSHOT));
    git("add", "-A");
    ignoreLinesFixed(t.f.root);
    const check = ignoreLinesCheck(t.f)!;
    expect(check.ok).toBe(false);
    expect(check.detail).toStartWith("a file holds a key git has or would commit: plays/acme/p-01/snapshot.json. ");
    expect(check.fix).toStartWith("revoke the key where it was made");
    expect(JSON.stringify(check)).not.toContain(PLAIN);
    write("plays/acme/p-01/snapshot.json", JSON.stringify(hideClay(SNAPSHOT)));
    expect(ignoreLinesCheck(t.f)).toBeNull(); // as gw writes it now
  });

  test("an id in research.md is a note to check, never a key to revoke; the same value under a key's name is one", () => {
    t = tempFactory();
    git("init", "-q");
    const IDS = ["appZk7Qw9Lm2Xv5Rt", "5f8b2c3d4e5f60718293a4b5", "1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgVE2upms", "9f8b2c3d4e5f60718293a4b5c6d7e8f9", "cam_Zk7Qw9Lm2Xv5Rt8Yp"];
    for (const id of IDS) {
      write("plays/acme/p-01/research.md", `# Research\n\nThe list is ${id}, kept by sales.\n`);
      git("add", "-A");
      const check = ignoreLinesCheck(t.f);
      expect([id, check?.ok ?? null]).toEqual([id, null]);
      expect(JSON.stringify(check) ?? "").not.toMatch(/revoke|holds a key/);
    }
    expect(ignoreLinesCheck(t.f)!.detail).toBe("a file has a value that looks generated: check whether it's a key: plays/acme/p-01/research.md");
    expect(ignoreLinesCheck(t.f)!.fix).toStartWith("open the file and look at its long mixed values");
    // As long as a hash, it is one unless a service or an API is named beside it. Neither is a key for certain.
    for (const hex of ["9f8b2c3d4e5f60718293a4b5c6d7e8f901234567", "9f8b2c3d4e5f60718293a4b5c6d7e8f99f8b2c3d4e5f60718293a4b5c6d7e8f9"]) {
      for (const [line, noted] of [[`Clearbit: ${hex}`, true], [`${hex} is for the Smartlead account`, true], [`the API one is ${hex}`, true], [`GitHub commit ${hex}`, false], [`Clay snapshot ${hex}`, false], [`make it clear: ${hex}`, false], [`built from ${hex}`, false]] as const) {
        write("plays/acme/p-01/research.md", `# Research\n\n${line}\n`);
        const check = ignoreLinesCheck(t.f);
        expect([line, check?.ok ?? null, check?.detail.includes("looks generated") ?? false]).toEqual([line, null, noted]);
      }
    }
    // A UUID under a service's bare name may be its key or an id there.
    write("plays/acme/p-01/research.md", "# Research\n");
    write("clients/acme/crm.json", JSON.stringify({ Lusha: "6f1c2b3a-4d5e-4f60-8a7b-9c0d1e2f3a4b" }));
    expect([ignoreLinesCheck(t.f)!.ok, ignoreLinesCheck(t.f)!.detail]).toEqual([null, "a file has a value that looks generated: check whether it's a key: clients/acme/crm.json"]);
    write("plays/acme/p-01/research.md", `The Lusha API key is ${IDS[4]}\n`);
    expect(ignoreLinesCheck(t.f)!.ok).toBe(false);
    expect(ignoreLinesCheck(t.f)!.fix).toStartWith("revoke the key");
  });

  test("files that name who a play reaches or leaves out are named as such: a note, and git keeps them", () => {
    t = tempFactory();
    git("init", "-q");
    const target = filter(["globex.example", "initech.example"]);
    write("plays/acme/p-02/audiences.json", JSON.stringify({ roles: [role(hideFilter(target))] }));
    write("plays/acme/p-02/research.md", `# Research\n\n${renderAudienceResolution({ roles: [role(target)] })}\n`);
    // As gw writes them with the factory's secret, and as Spec writes a segment that names nobody.
    const MARK = "[hidden-by-greenware: 2 opt-out values, 3f9c0d1e2a4b5c6d]";
    write("plays/acme/p-02/setup.json", JSON.stringify({ audienceFilters: { Fit: filter([MARK]) }, mac: "x" }));
    write("plays/acme/p-02/segment.json", JSON.stringify({ query: `count from companies where domain != "${MARK}"`, filter: filter(MARK) }));
    write("plays/acme/p-02/search.json", JSON.stringify({ query: 'select from companies where industry = "Software"' }));
    write("plays/acme/p-02/plan.md", "# Plan\n\nSoftware companies over 200 people.\n");
    git("add", "-A");
    expect(ignoreLinesCheck(t.f)).toBeNull(); // they count, or name nobody
    const NAMED: Record<string, string> = {
      "clients/acme/workspace.json": JSON.stringify({ audiences: { companies: [{ id: "audseg_1", name: "Fit", filter: target }] } }),
      "plays/acme/p-01/audiences.json": JSON.stringify({ roles: [role(target)] }),
      "plays/acme/p-01/plan.md": `Leaves out ${Array.from({ length: 9 }, (_, i) => `no${i}@northwind.example`).join(", ")}.`,
      "plays/acme/p-03/plan.md": '```\ncount from companies where not opportunities.exists(\n  account_name in (\n    "Northwind (UK) Ltd",\n    "Globex"\n  )\n)\n```\n',
      "plays/acme/p-01/prereqs.json": JSON.stringify({ audiences: [{ name: "Fit", filter: target }] }),
      "plays/acme/p-01/research.md": `# Research\n\n${renderAudienceResolution({ roles: [role(target)] }, "before")}\n`,
      ...Object.fromEntries(["spec.md", "contract.json", "golive.md"].map((name) => [`plays/acme/p-01/${name}`, JSON.stringify({ owners: Array.from({ length: 6 }, (_, i) => `ae${i}@acme.example`) })])),
      "plays/acme/p-01/segment.json": JSON.stringify({ query: "count from companies", filter: target }),
      "plays/acme/p-03/segment.json": JSON.stringify({ query: 'count from companies where org_name != "Northwind"' }),
      "plays/acme/p-01/search.json": JSON.stringify({ query: 'select from companies where not (org_name in ("Northwind", "Globex"))' }),
      "plays/acme/p-01/setup.json": JSON.stringify({ audienceFilters: { Fit: target }, mac: "x" }),
    };
    for (const [path, text] of Object.entries(NAMED)) {
      write(path, text);
      git("add", "-A");
      const check = ignoreLinesCheck(t.f)!;
      expect([path, check.ok]).toEqual([path, null]);
      expect(check.detail).toBe(`a file can name people or companies a play reaches or leaves out, so this repository has to be private: ${path}`);
      expect(check.fix).toStartWith("nothing to change in the files: keep the repository private");
      git("rm", "-q", "-f", "--cached", path);
      expect(ignoreLinesCheck(t.f)!.detail).toContain(path); // before its first commit too
      Bun.spawnSync(["rm", join(t.f.root, path)]);
    }
  });

  test("keys come first and every file is listed, however many there are and whatever else is", () => {
    t = tempFactory();
    git("init", "-q");
    for (const path of ["customers.csv", "LEADS.CSV"]) write(path, LIST);
    write("plays/acme/p-01/prereqs.json", JSON.stringify({ audiences: [{ filter: filter(["globex.example"]) }] }));
    const keyed = [...Array.from({ length: 8 }, (_, i) => `plays/acme/p-0${i}/snapshot.json`), "clients/acme/CLAUDE.md", "exports/leads.csv", "plays/acme/p-09/events.jsonl"];
    for (const path of keyed.slice(0, 8)) write(path, JSON.stringify(SNAPSHOT));
    write(keyed[8]!, `Use ${TOKEN}`);
    write(keyed[9]!, `${LIST}${TOKEN}\n`);
    write(keyed[10]!, `${JSON.stringify({ ts: "2026-12-01T00:00:00.000Z", play: "acme/p-09", stage: "build", type: "agent.text", data: { text: TOKEN } })}\n`);
    git("add", "-A");
    git("add", "-f", "--", "customers.csv", "LEADS.CSV", keyed[9]!);
    write("notes/mine.txt", TOKEN); // not in git yet
    const check = ignoreLinesCheck(t.f)!;
    expect(check.ok).toBe(false);
    const first = check.detail.split(". Whoever can read")[0]!;
    expect(first).toStartWith("12 files hold a key git has or would commit: ");
    for (const path of [...keyed, "notes/mine.txt"]) expect(first).toContain(path);
    expect(check.detail.indexOf("customers.csv")).toBeGreaterThan(first.length);
    expect(check.detail).toContain("can name people or companies");
    expect(JSON.stringify(check)).not.toContain(TOKEN);
  });
});

test("a person's own build/ line that keeps the record of what was built out of git is named", () => {
  t = tempFactory();
  writeFileSync(join(t.f.root, ".gitignore"), `${FACTORY_GITIGNORE}build/\n`);
  git("init", "-q");
  const check = ignoreLinesCheck(t.f)!;
  const line = FACTORY_GITIGNORE.split("\n").length;
  expect(check.ok).toBeNull();
  expect(check.detail).toContain(`line ${line} of .gitignore (build/) keeps each play's build/graph.json`);
  expect(check.fix).toContain("such as /build/");
  writeFileSync(join(t.f.root, ".gitignore"), `${FACTORY_GITIGNORE}/build/\n`);
  expect(ignoreLinesCheck(t.f)).toBeNull();
});

describe("gw doctor --fix", () => {
  test("names every line it adds, and what it took out of a log", () => {
    t = tempFactory();
    const drop = ["*.numbers", "*people.json", "plays/*/*/evidence/"];
    writeFileSync(join(t.f.root, ".gitignore"), FACTORY_GITIGNORE.split("\n").filter((line) => !drop.includes(line)).join("\n"));
    const log = join(playDir(t.f, createPlay(t.f, "acme", "lookalikes off closed won", { id: "p-01" })), "events.jsonl");
    appendFileSync(log, `${JSON.stringify({ ts: "2026-12-01T00:00:00.000Z", play: "acme/p-01", stage: "build", type: "agent.text", data: { text: `mail jo@northwind.example with ${TOKEN}` } })}\n`);
    git("init", "-q");
    git("add", "-A");
    const before = readFileSync(join(t.f.root, ".gitignore"), "utf8").split("\n");
    const said = ignoreLinesFixed(t.f.root)!;
    const added = readFileSync(join(t.f.root, ".gitignore"), "utf8").split("\n").filter((line) => line && !line.startsWith("#") && !before.includes(line));
    expect(added.sort()).toEqual([...drop].sort());
    for (const line of added) expect(said).toContain(line);
    expect(said).toMatch(/Took private data out of 1 line of plays\/acme\/p-01\/events\.jsonl: .*email/);
  });

  test("keeps every line another process appends while it runs, by the log's path or a file it had open", async () => {
    t = tempFactory();
    const log = join(playDir(t.f, createPlay(t.f, "acme", "lookalikes off closed won", { id: "p-01" })), "events.jsonl");
    const line = (n: number, text: string) => JSON.stringify({ ts: "2026-12-01T00:00:00.000Z", play: "acme/p-01", stage: "build", type: "agent.text", data: { text, n } });
    const OLD = 5000;
    appendFileSync(log, `${Array.from({ length: OLD }, (_, n) => line(n, "mail jo@northwind.example")).join("\n")}\n`);
    git("init", "-q");
    git("add", "-A");
    const go = join(t.f.root, ".greenware", "go");
    const writers = [
      // A gw command: opens the log for each line it adds.
      `const line = (n) => JSON.stringify({ ts: "2026-12-01T00:00:00.000Z", play: "acme/p-01", type: "note", data: { by: "path", n } }) + "\\n"; for (let n = 0; !fs.existsSync(${JSON.stringify(go)}); n++) { fs.appendFileSync(${JSON.stringify(log)}, line(n)); console.log(n); Bun.sleepSync(1); }`,
      // One that had it open: a few lines, soon after it was replaced.
      `const fd = fs.openSync(${JSON.stringify(log)}, "a"); const ino = fs.fstatSync(fd).ino; const line = (n) => JSON.stringify({ ts: "2026-12-01T00:00:00.000Z", play: "acme/p-01", type: "note", data: { by: "open", n } }) + "\\n"; console.log("open"); while (fs.statSync(${JSON.stringify(log)}).ino === ino) Bun.sleepSync(1); for (let n = 0; n < 5; n++) { fs.writeSync(fd, line(n)); console.log(n); Bun.sleepSync(5); }`,
    ].map((code) => Bun.spawn([process.execPath, "-e", `const fs = require("node:fs"); ${code}`], { stdout: "pipe" }));
    // Both have started once they have said so.
    const outs = writers.map((w) => w.stdout.tee());
    for (const [first] of outs) await first.getReader().read();
    // In a process of its own, as `gw doctor --fix` is.
    const fix = Bun.spawn([process.execPath, "-e", `const { ignoreLinesFixed } = await import(${JSON.stringify(join(import.meta.dir, "../src/cli/ignore-lines.ts"))}); console.log(ignoreLinesFixed(${JSON.stringify(t.f.root)}))`], { stdout: "pipe" });
    expect(await new Response(fix.stdout).text()).toContain(`Took private data out of ${OLD} lines`);
    writeFileSync(go, "");
    const [byPath, byOpen] = await Promise.all(outs.map(([, rest]) => new Response(rest).text()));
    const text = readFileSync(log, "utf8");
    expect(text).not.toContain("northwind");
    const events = text.trim().split("\n").map((l) => JSON.parse(l) as { type: string; data: { by?: string; n?: number } });
    const of = (by: string) => events.filter((e) => e.data.by === by).map((e) => e.data.n!).sort((a, b) => a - b);
    expect(events.filter((e) => e.type === "agent.text").length).toBe(OLD);
    expect(of("path")).toEqual(byPath!.trim().split("\n").map(Number));
    expect(of("open")).toEqual(byOpen!.trim().split("\n").slice(1).map(Number));
    expect(of("path").length).toBeGreaterThan(5);
  });
});
