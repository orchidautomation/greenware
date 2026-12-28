import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clientDir, FACTORY_GITIGNORE } from "../src/core/factory.ts";
import { importGoldCsv } from "../src/core/gold.ts";
import { createPlay } from "../src/core/play.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import { isOlderCode, listFingerprint, listIdentity, MAX_SUPPRESSION_ENTRIES, readSuppressionCsv, readValue, refreshListCode, saveSuppressionList, suppressionCode, suppressionListHash, suppressionLists, suppressionListSince, unsavedStandardsLists } from "../src/core/suppression.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

// Tests here run real subprocesses; bun's 5 s default is too tight when the machine is busy.
setDefaultTimeout(30_000);

let t: TempFactory;
afterEach(() => t?.cleanup());

function csv(name: string, text: string): string {
  const p = join(t.f.root, name);
  writeFileSync(p, text);
  return p;
}

test("a CRM export becomes a normalized, deduplicated domain list; unusable rows are counted, not kept", () => {
  t = tempFactory();
  const file = csv("customers.csv", 'Name,Website,Owner\n"Acme, Inc.",https://www.Acme.com/pricing,sam\nBeta,beta.io,kim\nAcme again,acme.com,sam\nNo site,,kim\nBad,not a domain,kim\n');
  const list = readSuppressionCsv("customers", file);
  expect(list).toMatchObject({ kind: "domain", values: ["acme.com", "beta.io"], skipped: 2, source: "customers.csv" });
  const emails = readSuppressionCsv("dnc", csv("dnc.csv", "Email Address\nJane@Acme.com\nmailto:bob@beta.io\njane@acme.com\n"));
  expect(emails).toMatchObject({ kind: "email", values: ["bob@beta.io", "jane@acme.com"] });
  expect(readSuppressionCsv("sites", csv("x.csv", "Account,Site\nA,a.com\n"), { column: "site" }).values).toEqual(["a.com"]);
});

test("lists are refused without a usable column, with a bad name, or past the code-node cap", () => {
  t = tempFactory();
  expect(() => readSuppressionCsv("customers", csv("a.csv", "Name,Owner\nAcme,sam\n"))).toThrow(/no domain or email column/);
  expect(() => readSuppressionCsv("Customers!", csv("b.csv", "domain\na.com\n"))).toThrow(/lowercase/);
  const many = Array.from({ length: MAX_SUPPRESSION_ENTRIES + 1 }, (_, i) => `d${i}.com`).join("\n");
  expect(() => readSuppressionCsv("big", csv("c.csv", `domain\n${many}\n`))).toThrow(/more than a code node should hold/);
});

test("a saved list becomes the code node Build uses verbatim, and the handler matches like the normalizer", () => {
  t = tempFactory();
  const list = readSuppressionCsv("customers", csv("customers.csv", "domain\nacme.com\nbeta.io\n"));
  const saved = saveSuppressionList(t.f, "acme", list, "sam");
  expect(readFileSync(saved.csv, "utf8")).toBe("domain\nacme.com\nbeta.io\n");
  expect(suppressionLists(t.f, "acme")).toEqual(["customers"]);
  expect(JSON.parse(readFileSync(join(clientDir(t.f, "acme"), "suppression", "customers.json"), "utf8"))).toMatchObject({ entries: 2, by: "sam" });
  const code = readFileSync(saved.code, "utf8");
  expect(code).toContain("# [GREENWARE] suppress: customers");
  expect(code).toContain("def handler(context):");
  // Run the handler the way a Clay code node would (Python, standard library only).
  const harness = `${code}\nclass C:\n    def __init__(s, v): s.v = v\n    def get_input(s, k): return s.v if k == "domain" else None\nimport json\nprint(json.dumps([handler(C(v)) for v in ["https://www.ACME.com/x", "gamma.dev", "beta.io:443", None]]))\n`;
  const py = Bun.spawnSync(["python3", "-I", "-c", harness]);
  expect(py.exitCode).toBe(0);
  expect(JSON.parse(py.stdout.toString())).toEqual([
    { clear: false, suppressed: true, reason: "on the list", key: "acme.com" },
    { clear: true, suppressed: false, reason: "", key: "gamma.dev" },
    { clear: false, suppressed: true, reason: "on the list", key: "beta.io" },
    { clear: false, suppressed: false, reason: "no domain or work email", key: "" },
  ]);
  // Client data: the factory's .gitignore keeps suppression lists out of git.
  expect(FACTORY_GITIGNORE).toContain("clients/*/suppression/");
  expect(readFileSync(join(clientDir(t.f, "acme"), "suppression", ".gitignore"), "utf8")).toBe("*\n"); // older factories too
});

test("holdouts from a CRM CSV when the plan has no Audiences: one line per row, contact details dropped", () => {
  t = tempFactory();
  const r = importGoldCsv(t.f, "acme", "closed_won", csv("won.csv", "domain,name,email\nacme.com,Acme,jane@acme.com\nbeta.io,Beta,\n"));
  expect(r.records).toBe(2);
  const lines = readFileSync(r.path, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(lines).toEqual([{ domain: "acme.com", name: "Acme" }, { domain: "beta.io", name: "Beta" }]);
  expect(existsSync(join(clientDir(t.f, "acme"), "gold", "closed_won.source.json"))).toBe(true);
  expect(() => importGoldCsv(t.f, "acme", "Bad Name", r.path)).toThrow(/lowercase/);
});

test("messy CRM cells still suppress their customers: several domains in one cell, a trailing dot, any scheme; the handler agrees", () => {
  t = tempFactory();
  const file = csv("crm.csv", '\uFEFFAccount Name,Website\r\nGlobex,globex.com.\r\nInitech,"initech.io, initech.com"\r\nUmbrella,ftp://umbrella.com\r\nNo site,\r\nBad,see notes\r\n');
  const list = readSuppressionCsv("customers", file);
  expect(list).toMatchObject({ kind: "domain", values: ["globex.com", "initech.com", "initech.io", "umbrella.com"], skipped: 2 });
  // The person confirming the list sees what it leaves out, not just a count.
  expect(list.skippedExamples).toEqual(["(empty)", "see notes"]);
  const emails = readSuppressionCsv("dnc", csv("dnc.csv", "Email\njane@acme.com; Bob@Beta.io\n"));
  expect(emails.values).toEqual(["bob@beta.io", "jane@acme.com"]);
  const code = readFileSync(saveSuppressionList(t.f, "acme", list, "sam").code, "utf8");
  const harness = `${code}\nclass C:\n    def __init__(s, v): s.v = v\n    def get_input(s, k): return s.v if k == "domain" else None\nimport json\nprint(json.dumps([handler(C(v))["suppressed"] for v in ["Globex.com.", "initech.com", "ftp://umbrella.com/x", "hooli.com"]]))\n`;
  const py = Bun.spawnSync(["python3", "-I", "-c", harness]);
  expect(py.exitCode).toBe(0);
  expect(JSON.parse(py.stdout.toString())).toEqual([true, true, true, false]);
});

/** A list step's answers, by its own code: what it looked up when it cleared somebody, else why it didn't. A value is the list's own kind, or every input by name. */
function answers(kind: "email" | "domain", listed: string[], values: unknown[], named = false): string[] {
  const code = suppressionCode({ name: "x", kind, values: listed, skipped: 0, source: "x.csv" });
  const py = Bun.spawnSync(["python3", "-I", "-c", `${code}\nimport json\nclass C:\n    def __init__(s, v): s.v = v\n    def get_input(s, k): return s.v.get(k)\nprint(json.dumps([handler(C(v)) for v in json.loads(${JSON.stringify(JSON.stringify(named ? values : values.map((v) => ({ [kind]: v }))))})]))\n`]);
  expect(py.stderr.toString()).toBe("");
  const said = JSON.parse(py.stdout.toString()) as Array<{ clear: boolean; suppressed: boolean; reason: string; key: string }>;
  // One of three: cleared, on the list, or not checked, which has a reason and no value.
  for (const x of said) expect([x.clear && x.suppressed, x.clear === (x.reason === ""), !x.key === (!x.clear && !x.suppressed)]).toEqual([false, true, true]);
  return said.map((x) => (x.clear ? `clear ${x.key}` : x.reason));
}

test("the list step clears only somebody it looked up: a blank, missing or unreadable address is neither on the list nor off it", () => {
  const on = ["ann@old.example", " ANN@Old.Example ", "Ann <ann@old.example>", '"Ann Lee" <Ann@old.example>', "<ann@old.example>", "'ann@old.example'", '"ann@old.example"', "mailto:ann@old.example", "mailto:ann@old.example?subject=Hi", "<mailto:ann@old.example>", "ann@old.example."];
  expect(answers("email", ["ann@old.example"], on)).toEqual(on.map(() => "on the list"));
  expect(answers("email", ["ann@old.example"], [null, "", "  ", "\t"])).toEqual(Array(4).fill("no email"));
  const unread = ["ann@old.example, bob@new.example", "ann@old.example bob@new.example", "Ann ann@old.example", "ann(at)old.example", "ann@", "ann@old", "n/a", "`ann@old.example`", "ann@old.example\u200b", "\u0430nn@old.example", "ann@old.example (work)", ["ann@old.example"], { email: "ann@old.example" }, 7, false, "Ann@old.example <bob@new.example>"];
  expect(answers("email", ["ann@old.example"], unread)).toEqual(unread.map(() => "not one readable email"));
  expect(answers("email", ["ann@old.example"], ["bob@new.example", "o'brien+news@new.example"])).toEqual(["clear bob@new.example", "clear o'brien+news@new.example"]);
  // What it misses, as the guide says: another spelling of the same mailbox or company is another value.
  expect(answers("email", ["ann@old.example"], ["ann+news@old.example", "ann@mail.old.example"])).toEqual(["clear ann+news@old.example", "clear ann@mail.old.example"]);
  expect(answers("domain", ["old.example"], ["https://www.Old.example/x?y", "old.example.", '"old.example"', "old.example:443"])).toEqual(Array(4).fill("on the list"));
  expect(answers("domain", ["old.example"], [null, " ", "old", "ann@old.example", "old.example, new.example", "old.example (HQ)", "https://"])).toEqual(["no domain or work email", "no domain or work email", ...Array(5).fill("not one readable domain or work email")]);
  expect(answers("domain", ["old.example"], ["new.example", "mail.old.example"])).toEqual(["clear new.example", "clear mail.old.example"]);
});

test("a list of companies finds a company by its own domain and by a work email, in any capitals and with www, and holds a row with neither", () => {
  const says = (...rows: Array<{ domain?: unknown; email?: unknown }>) => answers("domain", ["acme.com"], rows, true);
  expect(says({ domain: "WWW.Acme.COM" }, { email: "Ann <Ann@ACME.com>" }, { domain: "good.example", email: "ann@acme.com" }, { domain: "https://www.acme.com/x", email: "ann@good.example" }, { domain: "acme.com", email: "ann@gmail.com" })).toEqual(Array(5).fill("on the list"));
  // On the list by one of them, whatever the other holds.
  expect(says({ domain: "n/a", email: "ann@acme.com" }, { domain: "acme.com", email: "?" })).toEqual(Array(2).fill("on the list"));
  expect(says({ domain: "good.example" }, { email: "ann@good.example" }, { domain: "good.example", email: "ann@gmail.com" }, { domain: "good.example", email: "ann@other.example" })).toEqual(["clear good.example", "clear good.example", "clear good.example", "clear good.example"]);
  // Neither, or only an address that says nothing of where somebody works.
  expect(says({}, { domain: "", email: null }, { email: "ann@gmail.com" }, { domain: " ", email: "ann@OUTLOOK.com" })).toEqual(Array(4).fill("no domain or work email"));
  // A mail provider or a shared site in the company's place says nothing of the company either.
  expect(says({ domain: "gmail.com" }, { domain: "https://www.linkedin.com/company/acme" }, { domain: "uk.linkedin.com", email: "ann@gmail.com" })).toEqual(Array(3).fill("no domain or work email"));
  expect(says({ domain: "linkedin.com", email: "ann@good.example" }, { domain: "notlinkedin.com" })).toEqual(["clear good.example", "clear notlinkedin.com"]);
  expect(answers("domain", ["linkedin.com"], [{ domain: "linkedin.com" }], true)).toEqual(["on the list"]);
  // What it can't read may be the one on the list.
  expect(says({ domain: "good.example", email: "ann@acme.com, bob@good.example" }, { domain: "Acme Inc", email: "ann@good.example" })).toEqual(Array(2).fill("not one readable domain or work email"));
  // Somebody put the provider itself on the list.
  expect(answers("domain", ["gmail.com"], [{ email: "ann@gmail.com" }], true)).toEqual(["on the list"]);
});

test("saving a list and looking somebody up in it read every value alike", () => {
  const values = {
    domain: ["acme.com", "https://www.Acme.com/pricing", "HTTP://acme.com", "www.acme.com", "acme.com.", "acme.com:443", "acme.com:", "acme.com/?r=https://good.example", "https://acme.com/?r=https://good.example", "acme.com#https://good.example", "acme.com/https://good.example",
      "https://https://acme.com", "https://good.example:x@acme.com/", "https://good.example@acme.com", "acme.com://good.example", "//acme.com", "https:/acme.com", "acme.com\\@good.example", "<acme.com>", "'acme.com'", '"https://acme.com/a b"', "acme", "ann@acme.com", "acme..com", "-acme.com", "acme_1.com", "acme.com, good.example", "acme.com good.example", "acme.com/\nhttps://good.example", "acm\u0435.com", "acme.com\u200b", "\u212acme.com", "", " ", "https://"],
    email: ["ann@acme.com", " ANN@Acme.com ", "Ann <ann@acme.com>", "<ann@acme.com>", "ann@acme.com.", "mailto:ann@acme.com", "mailto:ann@acme.com?cc=bob@good.example", "<mailto:ann@acme.com?subject=Hi>", "ann@acme.com <bob@good.example>", "Ann <ann@acme.com> <bob@good.example>", "ann@acme.com?x=<bob@good.example>", "'ann@acme.com'", "ann@acme.com>", "o'brien+news@acme.com", "ann@@acme.com", "ann", "ann@acme", "ann@acme.com\nbob@good.example", "\u0430nn@acme.com", "ann!@acme.com", "ann@acme.com;bob@good.example", "\"ann@acme.com\" <bob@good.example>"],
  };
  for (const kind of ["domain", "email"] as const) {
    const step = answers(kind, [kind === "domain" ? "other.example" : "x@other.example"], values[kind]).map((x) => (x.startsWith("clear ") ? x.slice(6) : null));
    expect(values[kind].map((v, i) => [v, step[i]])).toEqual(values[kind].map((v) => [v, readValue(kind, v)]));
  }
  // A link further on in an address is no other company's.
  const links = ["old.example/?r=https://good.example", "https://old.example/?r=https://good.example", "old.example#https://good.example", "https://old.example:8443/pricing"];
  expect(answers("domain", ["old.example"], links)).toEqual(links.map(() => "on the list"));
  expect(answers("domain", ["old.example"], ["https://good.example:x@old.example/", "https://good.example@old.example"])).toEqual(Array(2).fill("not one readable domain or work email"));
});

test("a saved list reads names and quotes around an address as the list step does", () => {
  t = tempFactory();
  const list = readSuppressionCsv("dnc", csv("dnc.csv", 'Email\n"Ann Lee <Ann@old.example>"\n"""bob@old.example"""\nmailto:cy@old.example?subject=x\n<dee@old.example>\n'));
  expect(list).toMatchObject({ values: ["ann@old.example", "bob@old.example", "cy@old.example", "dee@old.example"], skipped: 0 });
});

test("the code an earlier gw saved is the same list, and is brought up to date before Build copies it", () => {
  t = tempFactory();
  createPlay(t.f, "acme", "x"); // the first play makes the secret a list's recorded hash is keyed with
  for (const [name, kind, value] of [["a", "email", "ann@old.example"], ["b", "domain", "old.example"]] as const) {
    const older = readFileSync(join(import.meta.dir, `../fixtures/suppression-older/${kind}.py`), "utf8");
    const list = { name, kind, values: [value], skipped: 0, source: "c.csv" };
    const file = saveSuppressionList(t.f, "acme", list).code;
    const now = readFileSync(file, "utf8");
    const hash = suppressionListHash(t.f, "acme", name);
    expect([isOlderCode(now), isOlderCode(older)]).toEqual([false, true]);
    writeFileSync(file, older);
    utimesSync(file, 1_700_000_000, 1_700_000_000);
    // A play that is live with it holds the current list, and one with other entries doesn't.
    expect([suppressionListHash(t.f, "acme", name), listFingerprint(t.f, now), listFingerprint(t.f, older)]).toEqual([hash, hash, hash]);
    expect(listFingerprint(t.f, older.replace(value, `x${value}`))).not.toBe(hash!);
    expect(listFingerprint(t.f, now.replace(/listed = key in SUPPRESSED|if x in SUPPRESSED/, "if False"))).not.toBe(hash!);
    // An earlier gw recorded a plain hash, which is answered in kind.
    expect(suppressionListHash(t.f, "acme", name, listIdentity(now))).toBe(listIdentity(older));
    refreshListCode(t.f, "acme");
    expect(readFileSync(file, "utf8")).toBe(now);
    // The list didn't change, so nobody is told that it did.
    expect(suppressionListSince(t.f, "acme", name)).toBe(new Date(1_700_000_000_000).toISOString());
  }
});

test("standards that name suppression lists no one has saved are caught before Plan, only where Audiences can't hold them", () => {
  t = tempFactory();
  const dir = clientDir(t.f, "acme");
  writeFileSync(join(dir, "standards.md"), "- Never contact `[GREENWARE] suppression: customers`, `[GREENWARE] suppression: partners-investors` or suppression/competitors. Suppression: every list we own.\n");
  expect(unsavedStandardsLists(t.f, "acme")).toEqual([]); // no workspace facts: Audiences presumed available
  writeFileSync(join(dir, "workspace.json"), JSON.stringify({ audiencesAvailable: true }));
  expect(unsavedStandardsLists(t.f, "acme")).toEqual([]);
  writeFileSync(join(dir, "workspace.json"), JSON.stringify({ audiencesAvailable: false }));
  expect(unsavedStandardsLists(t.f, "acme")).toEqual(["competitors", "customers", "partners-investors"]);
  saveSuppressionList(t.f, "acme", readSuppressionCsv("customers", csv("c.csv", "domain\na.com\n")));
  expect(unsavedStandardsLists(t.f, "acme")).toEqual(["competitors", "partners-investors"]);
});

test("Clarify's prompt tells the agent to ask for the unsaved lists; other stages' prompts don't", () => {
  t = tempFactory();
  const dir = clientDir(t.f, "acme");
  writeFileSync(join(dir, "standards.md"), "- Apply `[GREENWARE] suppression: customers`.\n");
  writeFileSync(join(dir, "workspace.json"), JSON.stringify({ audiencesAvailable: false }));
  const play = createPlay(t.f, "acme", "tiered TAM");
  const clarify = renderStagePrompt(t.f, play, "clarify", []);
  expect(clarify).toContain("`suppression/customers`");
  expect(clarify).toContain("gw client suppression acme <name> --csv <file>");
  expect(renderStagePrompt(t.f, play, "decompose", [])).not.toContain("aren't saved yet");
});
