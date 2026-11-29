import { readFileSync, writeFileSync } from "node:fs";
import { parseRef } from "../../../../src/core/play.ts";

const { id } = parseRef(process.env.GW_PLAY ?? "");
for (const file of ["plan.md", "prereqs.json"]) {
  writeFileSync(file, readFileSync(file, "utf8").replaceAll("{{ledgerPlay}}", id));
}
