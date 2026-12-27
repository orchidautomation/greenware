/** ORCHID-763: what an approval would save is worked out on a copy, and nothing done there reaches the client's own files. */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { reviewSheet } from "../src/cli/client-sheet.ts";
import { onCopy } from "../src/core/client-copy.ts";
import { approveSheet, buildSheet, collectSheet, previewSheet } from "../src/core/client-sheet.ts";
import { clientDir, type Factory } from "../src/core/factory.ts";
import { appendJsonl, writeJson } from "../src/core/fsutil.ts";
import { hostName, procStartTime } from "../src/core/lease.ts";
import { loadStandards, setStandard } from "../src/core/standards.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

setDefaultTimeout(60_000);
let t: TempFactory;
let elsewhere: string;
beforeEach(() => { t = tempFactory(); elsewhere = mkdtempSync(join(tmpdir(), "gw-elsewhere-")); });
afterEach(() => { t.cleanup(); rmSync(elsewhere, { recursive: true, force: true }); });

const client = () => clientDir(t.f, "acme");
const file = (name: string) => join(client(), name);
const copies = () => readdirSync(join(t.f.root, ".greenware")).filter((x) => x.startsWith("preview-"));
/** Every file under a folder with its text, links and all. */
const texts = (dir: string): Record<string, string> => Object.fromEntries((readdirSync(dir, { recursive: true, withFileTypes: true })).filter((e) => e.isFile()).map((e) => [relative(dir, join(e.parentPath, e.name)), readFileSync(join(e.parentPath, e.name), "utf8")]));
/** What a yes saves: the same without what was read from Clay and when, since a page that is shown may read again. */
const saved = (dir: string) => Object.fromEntries(Object.entries(texts(dir)).flatMap(([name, text]) => {
  if (/(?:^|\/)(?:ledger\.jsonl|icp\.proposed\.json)$/.test(name)) return [];
  if (!name.endsWith("reps/reps.json")) return [[name, text]];
  const { reps, versions } = JSON.parse(text);
  return [[name, JSON.stringify({ reps, versions })]];
}));
const move = (name: string) => { renameSync(file(name), join(elsewhere, name)); symlinkSync(join(elsewhere, name), file(name)); };

describe("typing a correction and then no saves nothing", () => {
  const LINKED: Record<string, () => void> = {
    "a plain folder": () => {},
    "the client's folder is a link": () => { renameSync(client(), join(elsewhere, "acme")); symlinkSync(join(elsewhere, "acme"), client()); },
    "the approvals are a link": () => { writeFileSync(file("sheet-approvals.jsonl"), ""); move("sheet-approvals.jsonl"); },
    "the standards are a link": () => move("standards.json"),
    "the clients folder is a link": () => { renameSync(join(t.f.root, "clients"), join(elsewhere, "clients")); symlinkSync(join(elsewhere, "clients"), join(t.f.root, "clients")); },
  };
  for (const [name, link] of Object.entries(LINKED)) test(name, async () => {
    setStandard(t.f, "acme", { key: "persona.default", rule: "VP Sales" });
    link();
    await collectSheet(t.f, "acme");
    const before = [saved(client() + "/"), saved(elsewhere)];
    const answers = ["persona.default=CFO", "n"];
    const said: string[] = [];
    expect(await reviewSheet(t.f, "acme", async () => answers.shift() ?? null, (l) => said.push(l))).toBe(false);
    expect(said.join("\n")).toContain("CFO");
    expect([saved(client() + "/"), saved(elsewhere)]).toEqual(before);
    expect(copies()).toEqual([]);
    // And the yes still saves it, through the link.
    expect(previewSheet(t.f, "acme", { expect: buildSheet(t.f, "acme").hash, corrections: ["persona.default=CFO"] }).kind).toBe("approved");
    expect(approveSheet(t.f, "acme", { expect: buildSheet(t.f, "acme").hash, corrections: ["persona.default=CFO"], by: "dana" }).kind).toBe("approved");
    expect(loadStandards(t.f, "acme").find((s) => s.key === "persona.default")!.rule).toBe("CFO");
    expect(readFileSync(file("sheet-approvals.jsonl"), "utf8").trim().split("\n")).toHaveLength(1);
  });
});

describe("in setup, a correction gw can't show the result of yet", () => {
  const loose = () => { mkdirSync(file("signin"), { recursive: true }); writeFileSync(file("signin/token"), "a login"); const was = readFileSync(file("client.yaml"), "utf8"); writeFileSync(file("client.yaml"), `${was.replace(/^clayConfigHome:.*\n/m, "")}clayConfigHome: .\n`); return () => writeFileSync(file("client.yaml"), was); };
  const review = async (answers: Array<string | null | (() => string)>) => {
    const said: string[] = [];
    const asked: string[] = [];
    const done = await reviewSheet(t.f, "acme", async (q) => { asked.push(q); const x = answers.shift() ?? null; return typeof x === "function" ? x() : x; }, (l) => said.push(l));
    return { done, asked, said: said.join(" ").replace(/\s+/g, " ") };
  };
  const rule = () => loadStandards(t.f, "acme").find((s) => s.key === "persona.default")!.rule;
  beforeEach(async () => { setStandard(t.f, "acme", { key: "persona.default", rule: "VP Sales" }); await collectSheet(t.f, "acme"); });

  test("is kept, and Enter approves nothing while it waits", async () => {
    loose();
    const { done, asked, said } = await review(["persona.default=CFO", "", "", "n"]);
    expect(done).toBe(false);
    expect(asked.slice(1)).toEqual(Array(3).fill("Press Enter to try it again, type drop to leave it out, or fix a line › "));
    expect(said).toContain("Kept, but nothing can be approved yet: gw can't show what 1 correction would save. clients/acme/client.yaml keeps the client's Clay login among its other files");
    expect(said).toContain("persona.default=CFO");
    expect(said.replaceAll(" \\", "")).toContain('--correct "persona.default=CFO"');
    expect([existsSync(file("sheet-approvals.jsonl")), rule()]).toEqual([false, "VP Sales"]);
  });
  test("is tried again on Enter, and saved once it can be shown", async () => {
    const fix = loose();
    const { done, said } = await review(["persona.default=CFO", () => { fix(); return ""; }, ""]);
    expect(said).toContain("On Enter this will be saved");
    expect([done, rule()]).toEqual([true, "CFO"]);
  });
  test("is left out only when the person says so, and typing the line again replaces it", async () => {
    loose();
    const { done, said } = await review(["persona.default=CFO", "persona.default=COO", "drop", ""]);
    expect(said).toContain("Left out: persona.default=COO ");
    expect([done, rule()]).toEqual([true, "VP Sales"]);
  });
  test("a line that is wrong is refused, not kept, and so is a password before anything repeats it", async () => {
    loose();
    const { said } = await review(["nonsense", `persona.default=Use the password: Hunter2-goodbye`, "n"]);
    expect(said).toContain("Not taken: Owner 005SIM000000001AAA: the work email is");
    expect(said).not.toContain("Kept, but");
    expect(said.slice(said.lastIndexOf("Not taken"))).not.toContain("Hunter2");
  });
  test("an Enter right after a refused line asks once more before it approves the page without it", async () => {
    const first = await review(["persona.default=<what is right>", "", null]);
    expect(first.said).toContain("What you typed last wasn't taken");
    expect([first.done, existsSync(file("sheet-approvals.jsonl"))]).toEqual([false, false]);
    expect((await review(["persona.default=<what is right>", "", ""])).done).toBe(true);
  });
});

test("the copy holds what links point to, and never a login, a link to nothing or a folder inside itself", () => {
  mkdirSync(join(elsewhere, "lists"));
  writeFileSync(join(elsewhere, "lists", "one.csv"), "a.example");
  symlinkSync(join(elsewhere, "lists"), file("lists"));
  mkdirSync(file(".clay")); writeFileSync(file(".clay/login"), "a login");
  symlinkSync(file(".clay"), file("clay-link"));
  symlinkSync(file(".clay/login"), file("login-link"));
  symlinkSync(join(elsewhere, "gone"), file("dead"));
  symlinkSync(client(), file("again"));
  symlinkSync(t.f.root, join(elsewhere, "lists", "factory"));
  const held = onCopy(t.f, "acme", [], (copy) => texts(clientDir(copy, "acme")));
  expect(held["lists/one.csv"]).toBe("a.example");
  expect(held["client.yaml"]).toBe(readFileSync(file("client.yaml"), "utf8"));
  expect(JSON.stringify(held)).not.toContain("a login");
  expect(Object.keys(held).filter((x) => /dead|again|factory|login|clay-link/.test(x))).toEqual([]);
  // A login folder with a name of its own, and one that is the client's folder itself.
  mkdirSync(file("signin")); writeFileSync(file("signin/token"), "a login");
  const yaml = readFileSync(file("client.yaml"), "utf8").replace(/^clayConfigHome:.*\n/m, "");
  writeFileSync(file("client.yaml"), `${yaml}clayConfigHome: signin\n`);
  expect(JSON.stringify(onCopy(t.f, "acme", [], (copy) => texts(clientDir(copy, "acme"))))).not.toContain("a login");
  writeFileSync(file("client.yaml"), `${yaml}clayConfigHome: "."\n`);
  expect(() => onCopy(t.f, "acme", [], () => 1)).toThrow("Give the login a folder of its own");
});

test("a write that would land outside the copy is refused, whatever leads there", () => {
  const out = join(elsewhere, "out.json");
  writeFileSync(out, "{}");
  const tries: Array<(copy: Factory) => void> = [
    () => writeJson(out, { saved: true }),
    (copy) => { symlinkSync(elsewhere, join(copy.root, "clients", "link")); writeJson(join(copy.root, "clients", "link", "out.json"), { saved: true }); },
    (copy) => { symlinkSync(out, join(copy.root, "a.jsonl")); appendJsonl(join(copy.root, "a.jsonl"), { saved: true }); },
    (copy) => { symlinkSync(join(elsewhere, "new.jsonl"), join(copy.root, "a.jsonl")); appendJsonl(join(copy.root, "a.jsonl"), { saved: true }); },
    (copy) => writeJson(join(copy.root, "..", "..", "out.json"), { saved: true }),
  ];
  for (const go of tries) expect(() => onCopy(t.f, "acme", [], go)).toThrow("Nothing was written");
  expect(texts(elsewhere)).toEqual({ "out.json": "{}" });
  expect(existsSync(join(t.f.root, "out.json"))).toBe(false);
  // Afterwards the client's files can be written again.
  writeJson(out, { saved: true });
  expect(readFileSync(out, "utf8")).toContain("saved");
});

test("a copy left by a gw that is gone is removed by the next one, and nothing else is", async () => {
  const dead = spawnSync("true").pid;
  const scratch = join(t.f.root, ".greenware");
  const left = (name: string, owner?: object) => { mkdirSync(join(scratch, name, "clients/acme/gold"), { recursive: true }); writeFileSync(join(scratch, name, "clients/acme/gold/holdout.jsonl"), "{}"); if (owner) writeFileSync(join(scratch, name, "preview.json"), JSON.stringify(owner)); return name; };
  const host = hostName();
  const gone = [left(`preview-${dead}-aB3xYz`, { pid: dead, host, start: "1" }), left(`preview-${process.pid}-aB3xYz`, { pid: process.pid, host, start: `${procStartTime(process.pid)}0` })];
  const kept = [
    left(`preview-${process.pid}-Running`.slice(0, -1), { pid: process.pid, host, start: procStartTime(process.pid) }),
    left(`preview-${dead}-onHost`, { pid: dead, host: "another-machine", start: "1" }),
    left(`preview-${dead}-noOwnr`),
    left("preview-notes", { pid: dead, host, start: "1" }),
    left(`preview-${dead}-aB3xYz.bak`, { pid: dead, host, start: "1" }),
  ];
  mkdirSync(join(elsewhere, "mine")); writeFileSync(join(elsewhere, "mine", "preview.json"), JSON.stringify({ pid: dead, host, start: "1" }));
  symlinkSync(join(elsewhere, "mine"), join(scratch, `preview-${dead}-linked`));
  await collectSheet(t.f, "acme");
  expect(copies().filter((x) => gone.includes(x))).toEqual([]);
  expect(copies().sort()).toEqual([...kept, `preview-${dead}-linked`].sort());
  expect(existsSync(join(elsewhere, "mine", "preview.json"))).toBe(true);
  left(gone[0]!, { pid: dead, host, start: "1" });
  previewSheet(t.f, "acme", { expect: buildSheet(t.f, "acme").hash });
  expect(copies()).not.toContain(gone[0]);
});
