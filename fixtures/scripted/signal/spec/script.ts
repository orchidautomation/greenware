// The sample spec plus one golden-record assertion, run on test rows like the others (GitHub #196).
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { standardsIn } from "../../../../src/core/standards.ts";

const sample = join(import.meta.dir, "../../lookalikes/spec");
for (const file of ["contract.json", "spec.md"]) writeFileSync(file, readFileSync(join(sample, file), "utf8"));
const contract = JSON.parse(readFileSync("contract.json", "utf8"));
for (const s of standardsIn(".").filter((x) => x.golden.length)) {
  const golden = s.golden.map((g) => `${g.entityType} ${g.recordId}`).join(", ");
  contract.assertions.push({
    id: `A${contract.assertions.length + 1}`,
    pathNode: "Suppression check",
    statement: `std:${s.key}: ${golden} comes out as the standard expects`,
    kind: "deterministic",
    evidence: `std:${s.key} run over ${golden} as a signal event`,
    tool: "gw clay workflows test-data run",
    status: "pending",
  });
}
writeFileSync("contract.json", JSON.stringify(contract, null, 2) + "\n");
await import("../../lookalikes/spec/script.ts");
