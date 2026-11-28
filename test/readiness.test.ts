import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { clientDir } from "../src/core/factory.ts";
import { clientReadiness } from "../src/core/readiness.ts";
import { acceptProposedStandards, loadStandards } from "../src/core/standards.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

test("a fresh client isn't ready, and each missing item names its next command", () => {
  t = tempFactory();
  const r = clientReadiness(t.f, "acme");
  expect(r.ready).toBe(false);
  const byKey = Object.fromEntries(r.items.map((i) => [i.key, i]));
  expect(byKey.standards!.state).toBe("missing");
  // Never researched: one command fills context, workspace facts, functions and proposed standards.
  for (const k of ["context", "workspace", "functions", "standards"]) expect(byKey[k]!.next).toBe("gw client research acme");
  // After research, each gap names its own command.
  writeFileSync(join(clientDir(t.f, "acme"), "CLAUDE.md"), "# Acme: client context\n\nResearched.\n");
  const after = Object.fromEntries(clientReadiness(t.f, "acme").items.map((i) => [i.key, i]));
  expect(after.standards!.next).toContain("gw client standard acme customer.definition");
  expect(after.functions!.next).toBe("gw client functions acme");
});

test("onboarding's proposed standards are pending until accepted, then versioned and authored", () => {
  t = tempFactory();
  writeFileSync(
    join(clientDir(t.f, "acme"), "standards.proposed.json"),
    JSON.stringify({ standards: [{ key: "customer.definition", rule: "Active on Acme or Beta (confirm)", implementation: "Account.Active__c" }] }),
  );
  expect(clientReadiness(t.f, "acme").items.find((i) => i.key === "standards")!.state).toBe("pending");
  const adopted = acceptProposedStandards(t.f, "acme", "sam");
  expect(adopted[0]).toMatchObject({ key: "customer.definition", version: 1, by: "sam" });
  expect(loadStandards(t.f, "acme").length).toBe(1);
  expect(() => acceptProposedStandards(t.f, "acme")).toThrow(/no standards.proposed.json/);
});

test("gw init's factory .gitignore keeps logins, holdouts, ledgers and the secret out of git", () => {
  t = tempFactory();
  const { FACTORY_GITIGNORE } = require("../src/core/factory.ts") as typeof import("../src/core/factory.ts");
  for (const p of ["clients/*/.clay/", "clients/*/gold/", "clients/*/ledger.jsonl", ".greenware/", "plays/*/*/.greenware/", ".env"]) {
    expect(FACTORY_GITIGNORE).toContain(p);
  }
});
