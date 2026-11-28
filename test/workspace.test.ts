import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clientDir } from "../src/core/factory.ts";
import { refreshWorkspace } from "../src/core/workspace.ts";
import { type TempFactory, tempFactory } from "./helpers.ts";

let t: TempFactory;
afterEach(() => t?.cleanup());

test("refresh writes workspace facts: counts, saved audiences and field ids", async () => {
  t = tempFactory();
  const w = await refreshWorkspace(t.f, "acme");
  expect(w.recordCounts).toEqual({ companies: 3, people: 3, deals: 3 });
  expect(w.audiences.companies?.[0]).toMatchObject({ id: "seg_closed_won_45d" });
  expect(w.fields.companies).toContainEqual({ id: "audf_customer", name: "Active Customer", dataType: "boolean" });
  expect(JSON.parse(readFileSync(join(clientDir(t.f, "acme"), "workspace.json"), "utf8")).workspaceId).toBe("ws_demo");
});
