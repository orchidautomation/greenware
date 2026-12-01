import { afterEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { holdoutGoldGaps } from "../src/core/coverage.ts";
import { clientDir } from "../src/core/factory.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

const A2 = [{ id: "A2", kind: "holdout" as const, evidence: "verification over gold/closed_won.csv" }];

test("a missing holdout names the gw client gold command that writes it, under the name the contract asks for", () => {
  t = tempFactory();
  const [gap] = holdoutGoldGaps(clientDir(t.f, "acme"), A2);
  expect(gap).toContain("A2: provide gold/closed_won.csv");
  expect(gap).toContain("import it with gw client gold acme closed_won --csv <file> (or --audience <id>)");
});

test("the hint goes away once the file exists, and a file that exists but is unusable gets its own message, not the hint", () => {
  t = tempFactory();
  const gold = join(clientDir(t.f, "acme"), "gold");
  writeFileSync(join(gold, "closed_won.csv"), "domain\n");
  const [gap] = holdoutGoldGaps(clientDir(t.f, "acme"), A2);
  expect(gap).toContain("with a named CSV header and at least one data row");
  expect(gap).not.toContain("import it with");
  writeFileSync(join(gold, "closed_won.jsonl"), '{"domain":"northbeam.io"}\n');
  expect(holdoutGoldGaps(clientDir(t.f, "acme"), A2)).toEqual([]);
});
