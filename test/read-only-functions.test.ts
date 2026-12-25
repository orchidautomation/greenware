/** A person says once that a table function only reads; every later play of the client uses it (ORCHID-739). */
import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { declareReadOnly, loadReadOnly, readOnlyIds, undeclaredFunctions } from "../src/core/read-only-functions.ts";
import { createPlay, playDir } from "../src/core/play.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());
const file = () => join(t.f.root, "clients", "acme", "read-only-functions.json");
const catalog = () => writeFileSync(join(t.f.root, "clients", "acme", "functions.json"), JSON.stringify({ functions: [{ id: "function:t_suppress", name: "Suppression check" }, { id: "t_other", name: "Other" }] }));

test("declared once, it holds for every play of that client and no other, until it is taken back", () => {
  t = tempFactory();
  catalog();
  expect(declareReadOnly(t.f, "acme", "function:t_suppress", { note: "a lookup", by: "pat" })).toEqual({ id: "t_suppress", name: "Suppression check", changed: true });
  expect(declareReadOnly(t.f, "acme", "t_suppress").changed).toBe(false);
  expect(loadReadOnly(t.f, "acme").functions).toMatchObject([{ id: "t_suppress", name: "Suppression check", note: "a lookup", by: "pat" }]);
  const play = createPlay(t.f, "acme", "lookalikes", { id: "later" });
  writeFileSync(join(playDir(t.f, play), "plan.md"), "# Plan\n\n## Function reuse\n\n| suppression | `function:t_suppress` |\n| other | t_other |\n\n## Graph\n\nt_graph_only\n");
  expect(undeclaredFunctions(t.f, play)).toEqual([{ id: "t_other", name: "Other" }]);
  expect(declareReadOnly(t.f, "acme", "t_suppress", { revoke: true }).changed).toBe(true);
  expect(readOnlyIds(t.f, "acme").size).toBe(0);
});

test("only a person can say it, only of a function that is there, and an edited file says nothing", () => {
  t = tempFactory();
  catalog();
  for (const key of ["GW_STAGE", "GW_PLAY", "GW_STAGE_PROOF"]) {
    process.env[key] = "x";
    try {
      expect(() => declareReadOnly(t.f, "acme", "t_suppress")).toThrow("a person's to decide");
    } finally {
      delete process.env[key];
    }
  }
  expect(existsSync(file())).toBe(false);
  expect(() => declareReadOnly(t.f, "acme", "wf_1")).toThrow("reads its steps itself");
  expect(() => declareReadOnly(t.f, "acme", "t_nope")).toThrow("isn't in acme's function catalog");
  for (const bad of ["A name", "", "wf_"]) expect(() => declareReadOnly(t.f, "acme", bad)).toThrow();
  expect(() => declareReadOnly(t.f, "acme", "../x")).toThrow("isn't a table function's id");
  declareReadOnly(t.f, "acme", "t_suppress");
  writeFileSync(file(), readFileSync(file(), "utf8").replace("t_suppress", "t_other"));
  expect(readOnlyIds(t.f, "acme").size).toBe(0);
  expect(() => declareReadOnly(t.f, "acme", "t_other")).toThrow("edited by hand");
});

test("a Claygent Clay doesn't show in full is declared the same way, by the id the refusal names (ORCHID-752)", () => {
  t = tempFactory();
  expect(declareReadOnly(t.f, "acme", "cg_label", { by: "pat" })).toEqual({ id: "cg_label", changed: true });
  expect([...readOnlyIds(t.f, "acme")]).toEqual(["cg_label"]);
  expect(loadReadOnly(t.f, "acme").problem).toBeNull();
});
