import { afterEach, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { clientDir } from "../src/core/factory.ts";
import { exportGold, stripContact } from "../src/core/gold.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

test("gold export writes an audience's records to gold/<name>.jsonl with its source", () => {
  t = tempFactory();
  const r = exportGold(t.f, "acme", "closed_won", { audienceId: "audseg_closedwon45d" });
  expect(r).toMatchObject({ records: 3, entityType: "companies", total: 3 });
  const lines = readFileSync(join(clientDir(t.f, "acme"), "gold", "closed_won.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(lines[0]).toMatchObject({ recordId: 101, org_name: "Northwind", domain: "northwind.example" });
  const source = JSON.parse(readFileSync(join(clientDir(t.f, "acme"), "gold", "closed_won.source.json"), "utf8"));
  expect(source).toMatchObject({ audienceId: "audseg_closedwon45d", records: 3, contactFields: "removed" });
});

test("the export respects --limit", () => {
  t = tempFactory();
  expect(exportGold(t.f, "acme", "sample", { audienceId: "audseg_closedwon45d", limit: 2 }).records).toBe(2);
});

test("a gold name can't escape the gold folder", () => {
  t = tempFactory();
  expect(() => exportGold(t.f, "acme", "../CLAUDE", { audienceId: "audseg_closedwon45d" })).toThrow("must be lowercase");
  expect(existsSync(join(clientDir(t.f, "acme"), "CLAUDE.jsonl"))).toBe(false);
});

test("contact details are removed unless kept on purpose", () => {
  expect(
    stripContact({ name: "Ada", email: "ada@x.io", normalized_email: "ada@x.io", phone: "555", audf_1: "ada@x.io", title: "VP", linkedin_url: "https://linkedin.com/in/ada" }),
  ).toEqual({ name: "Ada", title: "VP", linkedin_url: "https://linkedin.com/in/ada" });
});
