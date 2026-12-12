import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clientDir, type Factory } from "../src/core/factory.ts";
import { refreshWorkspace } from "../src/core/workspace.ts";

/** Workspace fields a client might already have, in the shape `gw client refresh` writes (ORCHID-286 tests). */
export const FIELD_FACTS = {
  companies: [
    { id: "f_fit_score", name: "Fit Score (Salesforce)", dataType: "number" },
    { id: "f_tier", name: "Account Tier", dataType: "text" },
    { id: "f_owner_co", name: "Account Owner", dataType: "text" },
    { id: "f_gw_status", name: "[GREENWARE] Play Status", dataType: "text" },
  ],
  people: [{ id: "f_owner_pe", name: "Account Owner", dataType: "text" }],
};

/** The twin's workspace facts, as `gw client refresh` collects them, plus those fields. */
export async function withClientFields(f: Factory): Promise<void> {
  await refreshWorkspace(f, "acme");
  const path = join(clientDir(f, "acme"), "workspace.json");
  const facts = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
  writeFileSync(path, JSON.stringify({ ...facts, fields: FIELD_FACTS }));
}
