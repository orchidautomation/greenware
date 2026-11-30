// Spec + Contract for many-p0s: the lookalikes spec, with the person's similarity threshold (Q5) written into
// the holdout assertion, so a changed answer visibly reaches contract.json.
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { citeAnswersInSpec } from "../../cite-answers.ts";

const base = join(import.meta.dir, "..", "..", "lookalikes", "spec");
for (const name of ["spec.md", "contract.json"]) cpSync(join(base, name), name);
const threshold = JSON.parse(readFileSync("questions.json", "utf8")).questions.find((x: { id: string }) => x.id === "Q5");
const contract = JSON.parse(readFileSync("contract.json", "utf8"));
const holdout = contract.assertions.find((a: { id: string }) => a.id === "A2");
holdout.statement = `${holdout.statement}; every lookalike scores ${threshold.answer}`;
writeFileSync("contract.json", JSON.stringify(contract, null, 2));
citeAnswersInSpec();
