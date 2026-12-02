import { afterEach, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clientDir, FACTORY_GITIGNORE } from "../src/core/factory.ts";
import { importGoldCsv } from "../src/core/gold.ts";
import { createPlay } from "../src/core/play.ts";
import { renderStagePrompt } from "../src/runner/prompt.ts";
import { MAX_SUPPRESSION_ENTRIES, readSuppressionCsv, saveSuppressionList, suppressionLists, unsavedStandardsLists } from "../src/core/suppression.ts";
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
  const harness = `${code}\nclass C:\n    def __init__(s, v): s.v = v\n    def get_input(s, k): return s.v\nimport json\nprint(json.dumps([handler(C(v)) for v in ["https://www.ACME.com/x", "gamma.dev", "beta.io:443", None]]))\n`;
  const py = Bun.spawnSync(["python3", "-I", "-c", harness]);
  expect(py.exitCode).toBe(0);
  expect(JSON.parse(py.stdout.toString())).toEqual([
    { suppressed: true, key: "acme.com" },
    { suppressed: false, key: "gamma.dev" },
    { suppressed: true, key: "beta.io" },
    { suppressed: false, key: "" },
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
  const harness = `${code}\nclass C:\n    def __init__(s, v): s.v = v\n    def get_input(s, k): return s.v\nimport json\nprint(json.dumps([handler(C(v))["suppressed"] for v in ["Globex.com.", "initech.com", "ftp://umbrella.com/x", "hooli.com"]]))\n`;
  const py = Bun.spawnSync(["python3", "-I", "-c", harness]);
  expect(py.exitCode).toBe(0);
  expect(JSON.parse(py.stdout.toString())).toEqual([true, true, true, false]);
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
